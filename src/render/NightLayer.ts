// Day and night on the satellite map, from the real sun.
//
// Every pixel's spot on the Earth (flat map or globe) gets the sun's elevation there at
// the displayed time, so the terminator lies where it really does (or did: archive
// views use the scan's time) wherever the camera is. Day keeps the imagery, dimmer and
// warmer as the sun gets low; through twilight it hands over to night: NASA's Black
// Marble (VIIRS night lights, to zoom 8: closer in it's stretched, smoothly) over a
// faint moonlit trace of the day imagery.
//
// Layers, right above the imagery: "night-pre" captures the screen (the lit day map),
// "night-lights" draws Black Marble over it, and "night" captures that and composites
// the two by the sun. Where the whole view is in daylight the lights layer is hidden
// and the pass is a cheap multiply instead (no captures).

import { flatUnproject } from './flatUnproject.ts';
import type { CustomLayerInterface, CustomRenderMethodInput, Map as MlMap } from 'maplibre-gl';
import * as maplibregl from 'maplibre-gl';
import { GLOBE_MODE_T, GLSL_SEA, globeView, invert, mul, setMorph } from './globe.ts';
import { sunEcef } from '../sun.ts';

export const NIGHT_LIGHTS_SOURCE = {
  type: 'raster' as const,
  tiles: ['https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/2016-01-01/GoogleMapsCompatible_Level8/{z}/{y}/{x}.png'],
  tileSize: 256,
  maxzoom: 8,
  attribution: '<a href="https://earthdata.nasa.gov/gibs" target="_blank">NASA Black Marble</a>',
};

const VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_day;     // the map before the night lights (capture mode)
uniform sampler2D u_lights;  // the same with Black Marble drawn over it
uniform int u_capture;       // 1: composite the captures; 0: multiply only (all day)
uniform vec3 u_sunE;         // toward the sun, Earth-centred (x → 0°,0°; z → north pole)
uniform float u_gain;        // night-lights brightness
uniform vec2 u_px;           // one screen pixel in uv
uniform float u_stretch;     // screen pixels per Black Marble pixel (> 1: stretched past its zoom 8)
out vec4 frag;
${GLSL_SEA}
float h2(vec2 p) {
  uvec2 q = uvec2(ivec2(p) + 100000) * uvec2(1597334673u, 3812015801u);
  uint n = (q.x ^ q.y) * 1597334673u;
  return float((n ^ (n >> 16)) & 0xffffffu) / 16777215.0;
}
/** smooth from one spot to the next, 0…1 */
float quarter(vec2 p) {
  vec2 i = floor(p), f = p - i;
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h2(i), h2(i + vec2(1.0, 0.0)), f.x), mix(h2(i + vec2(0.0, 1.0)), h2(i + 1.0), f.x), f.y);
}

void main() {
  vec2 ndc = v_uv * 2.0 - 1.0;
  vec3 P, V;
  bool hit = seaPoint(ndc, P, V);
  vec3 B = u_capture == 1 ? texture(u_day, v_uv).rgb : vec3(1.0);
  if (!hit) {
    frag = vec4(B, 1.0);
    return;
  }
  // this pixel's spot on the Earth
  float mx = u_geoK.x + P.x * u_geoK.z;
  float my = u_geoK.y - P.y * u_geoK.z;
  float lo = (mx - 0.5) * 6.283185307;
  float la = atan(sinh(3.141592654 * (1.0 - 2.0 * my)));
  vec3 up = vec3(cos(la) * cos(lo), cos(la) * sin(lo), sin(la));
  float cz = dot(up, u_sunE);  // sine of the sun's elevation

  // day: imagery lit by a sun that dims and warms toward the horizon
  float lit = 0.45 + 0.55 * smoothstep(-0.02, 0.45, cz);
  float twi = exp(-pow((cz - 0.015) / 0.075, 2.0));
  vec3 dayF = lit * mix(vec3(1.0), vec3(1.0, 0.68, 0.48), 0.5 * twi);
  // civil twilight (sun 6° down) into night
  float dayK = smoothstep(-0.11, 0.035, cz);
  vec3 moon = vec3(0.035, 0.042, 0.06);

  if (u_capture == 0) {
    frag = vec4(mix(moon, dayF, dayK), 1.0);  // multiplied into the map
    return;
  }
  // Night lights. Stretched past their resolution (zoomed in beyond zoom 8) they're
  // smoothed over the stretch, hiding the blocks and the seams between stretched tiles
  vec3 lights = vec3(0.0);
  float wsum = 0.0;
  float r = clamp(0.6 * u_stretch, 0.0, 48.0);
  // (zoomed out the blur is under a pixel wide: the centre tap alone is the same picture)
  int taps = r < 0.75 ? 1 : 13;
  for (int i = 0; i < 13; i++) {
    if (i >= taps) break;
    // a centre tap and two rings of six (golden-angle offsets, so no visible pattern)
    float fi = float(i);
    float rr = i == 0 ? 0.0 : (i < 7 ? 0.5 : 1.0) * r;
    float a = fi * 2.39996;
    vec2 q = v_uv + vec2(cos(a), sin(a)) * rr * u_px;
    vec3 c = texture(u_lights, q).rgb, b = texture(u_day, q).rgb;
    // where no Black Marble tile has drawn yet the capture is unchanged: no lights there;
    // road key pixels aren't Black Marble either
    if (!any(greaterThan(abs(c - b), vec3(0.5 / 255.0)))) continue;
    if (c.g - max(c.r, c.b) > 0.12) continue;
    float w = i == 0 ? 1.0 : (i < 7 ? 0.8 : 0.5);
    lights += c * w;
    wsum += w;
  }
  lights = wsum > 0.0 ? lights / wsum : vec3(0.0);
  // Black Marble: city lights over a dim, blue, moonlit land. Split the two: the lights
  // keep their colour, the land becomes a faint, neutral-cool moonlight.
  float ll = dot(lights, vec3(0.3, 0.55, 0.15));
  float cityK = smoothstep(0.08, 0.32, ll);
  vec3 city = lights * cityK;
  vec3 land = vec3(ll) * vec3(0.5, 0.56, 0.7) * 0.45 * (1.0 - cityK);
  // Close up (the lights data stretched far past its ~3 km detail) the light goes where
  // it really is: along the streets (the basemap's roads, drawn in a green key between
  // the captures, brightness by class), lit in proportion to how urban Black Marble says
  // the place is (unlit country roads stay dark), with a faint glow off built-up ground
  // in the day imagery; dark blocks, fields, parks and water between.
  vec3 C0 = texture(u_lights, v_uv).rgb;
  float road = clamp((C0.g - max(C0.r, C0.b)) * 1.1, 0.0, 1.0);
  float lb = dot(B, vec3(0.3, 0.55, 0.15));
  float chroma = max(max(B.r, B.g), B.b) - min(min(B.r, B.g), B.b);
  float built = smoothstep(0.16, 0.42, lb) * (1.0 - smoothstep(0.05, 0.16, chroma));
  float detailK = smoothstep(3.0, 12.0, u_stretch);
  float urban = smoothstep(0.04, 0.35, ll);
  // (what lamps they have goes by the quarter, and within it street by street: old orange
  // sodium, amber, warm and cold white, here and there mercury's green)
  vec2 g = vec2(mx, my) * 40075.0;
  float was = quarter(g / 1.1) + (quarter(g / 0.24 + 40.0) - 0.5) * 0.7 - 0.12 * smoothstep(0.5, 0.9, road);
  vec3 lamp = mix(vec3(1.0, 0.5, 0.16), vec3(1.0, 0.72, 0.4), smoothstep(0.22, 0.42, was));
  lamp = mix(lamp, vec3(1.0, 0.92, 0.8), smoothstep(0.46, 0.6, was));
  lamp = mix(lamp, vec3(0.74, 0.88, 1.0), smoothstep(0.66, 0.84, was));
  lamp = mix(lamp, vec3(0.6, 1.0, 0.78), smoothstep(0.78, 0.86, quarter(g / 0.3 + 90.0)) * 0.8);
  vec3 streets = lamp * road * (0.15 + 1.6 * urban);
  vec3 close = streets + city * (0.025 + 0.12 * built);
  city = mix(city, close, detailK);
  // roll off instead of clipping: city centres stay warm, not flat white
  vec3 glow = 1.0 - exp(-city * u_gain * 1.5);
  vec3 night = glow + land + B * moon;
  frag = vec4(mix(night, B * dayF, dayK), 1.0);
}`;

/** Captures the screen just before the night lights: the day map. */
class Capture implements CustomLayerInterface {
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;
  constructor(
    readonly id: string,
    private owner: NightLayer,
  ) {}
  render(gl: WebGLRenderingContext | WebGL2RenderingContext) {
    this.owner.capture(gl as WebGL2RenderingContext, 'day');
  }
}

export class NightLayer implements CustomLayerInterface {
  readonly id = 'night';
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;
  readonly pre = new Capture('night-pre', this);
  readonly lightsId = 'night-lights';
  readonly lightsSource = 'night-lights';
  /** displayed time (ms) */
  time = Date.now();
  gain = 1.0;

  private visible = true;
  private map?: MlMap;
  private prog?: WebGLProgram;
  private vao?: WebGLVertexArrayObject;
  private vbo?: WebGLBuffer;
  private texDay?: WebGLTexture;
  private texLights?: WebGLTexture;
  private size = [0, 0];
  private dayOk = false;
  private needLights = true;
  private timer = 0;
  private loc = new Map<string, WebGLUniformLocation | null>();

  get on() {
    return this.visible;
  }
  set on(v: boolean) {
    this.visible = v;
    this.updateLights();
    this.map?.triggerRepaint();
  }

  readonly roadsId = 'night-roads';

  /**
   * Street lights for close-up nights: the basemap's roads drawn in a key green between
   * the captures (green level = brightness by road class); goes after the lights layer.
   */
  roadsLayer(source: string): maplibregl.LineLayerSpecification {
    const kind = ['get', 'kind'] as unknown as string;
    const by = (h: number | string, m: number | string, n: number | string) => ['match', kind, 'highway', h, 'major_road', m, n];
    return {
      id: this.roadsId,
      type: 'line',
      source,
      'source-layer': 'roads',
      minzoom: 9,
      filter: ['in', ['get', 'kind'], ['literal', ['highway', 'major_road', 'minor_road']]],
      layout: { visibility: this.visible && this.needLights ? 'visible' : 'none', 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': by('#00ff00', '#00d400', '#00a000') as unknown as string,
        'line-width': ['interpolate', ['exponential', 1.7], ['zoom'], 9, by(1.1, 0.7, 0.3), 16, by(14, 10, 5)] as unknown as number,
        'line-blur': ['interpolate', ['linear'], ['zoom'], 9, 0.6, 16, 3] as unknown as number,
      },
    };
  }

  /** The Black Marble raster layer; it goes between night-pre and night. */
  lightsLayer(): maplibregl.RasterLayerSpecification {
    return {
      id: this.lightsId,
      type: 'raster',
      source: this.lightsSource,
      layout: { visibility: this.visible && this.needLights ? 'visible' : 'none' },
      paint: { 'raster-fade-duration': 0, 'raster-resampling': 'linear' },
    };
  }

  onAdd(map: MlMap, gl: WebGLRenderingContext | WebGL2RenderingContext) {
    this.map = map;
    const g = gl as WebGL2RenderingContext;
    this.prog = compile(g, VS, FS);
    this.vao = g.createVertexArray()!;
    this.vbo = g.createBuffer()!;
    g.bindVertexArray(this.vao);
    g.bindBuffer(g.ARRAY_BUFFER, this.vbo);
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 2, g.FLOAT, false, 0, 0);
    g.bindVertexArray(null);
    this.texDay = g.createTexture()!;
    this.texLights = g.createTexture()!;
    this.size = [0, 0];
    this.loc.clear();
    map.on('moveend', this.updateLights);
    clearInterval(this.timer);
    this.timer = window.setInterval(this.updateLights, 2000);
    this.updateLights();
  }

  onRemove(map: MlMap, gl: WebGLRenderingContext | WebGL2RenderingContext) {
    const g = gl as WebGL2RenderingContext;
    map.off('moveend', this.updateLights);
    clearInterval(this.timer);
    if (this.prog) g.deleteProgram(this.prog);
    if (this.vao) g.deleteVertexArray(this.vao);
    if (this.vbo) g.deleteBuffer(this.vbo);
    for (const t of [this.texDay, this.texLights]) if (t) g.deleteTexture(t);
    this.map = undefined;
  }

  /**
   * Show the night lights only when some of the view is past sunset (a whole view in
   * daylight then skips the lights and both screen captures).
   */
  private updateLights = () => {
    const map = this.map;
    if (!map) return;
    const s = sunEcef(this.time);
    let need = false;
    const cv = map.getCanvas();
    const W = cv.clientWidth, H = cv.clientHeight;
    // on the flat ground, not the terrain: whether night is in view doesn't need the
    // hills, and with terrain on each unproject ray-casts it (49 of them every two
    // seconds were a visible hitch on phones in 3D)
    for (let j = 0; j <= 6 && !need; j++)
      for (let i = 0; i <= 6 && !need; i++) {
        let ll: maplibregl.LngLat;
        try {
          ll = flatUnproject(map, [(i / 6) * W, (j / 6) * H]);
        } catch {
          continue;
        }
        if (!Number.isFinite(ll.lat)) continue;
        const la = (ll.lat * Math.PI) / 180, lo = (ll.lng * Math.PI) / 180;
        const cz = Math.cos(la) * Math.cos(lo) * s[0] + Math.cos(la) * Math.sin(lo) * s[1] + Math.sin(la) * s[2];
        // generous: the sample grid is coarse, and the globe's limb is off the grid
        if (cz < 0.2) need = true;
      }
    // zoomed far out the globe's edge may hide night the grid misses
    if (map.getZoom() < 4) need = true;
    this.needLights = need;
    const vis = this.visible && need ? 'visible' : 'none';
    for (const id of [this.lightsId, this.roadsId])
      if (map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== vis) map.setLayoutProperty(id, 'visibility', vis);
  };

  private ensure(g: WebGL2RenderingContext, w: number, h: number) {
    if (this.size[0] === w && this.size[1] === h) return;
    this.size = [w, h];
    for (const t of [this.texDay!, this.texLights!]) {
      g.bindTexture(g.TEXTURE_2D, t);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGB8, w, h, 0, g.RGB, g.UNSIGNED_BYTE, null);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.NEAREST);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.NEAREST);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    }
  }

  capture(g: WebGL2RenderingContext, which: 'day' | 'lights') {
    if (!this.visible || !this.texDay || !this.needLights) return;
    const vp = g.getParameter(g.VIEWPORT) as Int32Array;
    this.ensure(g, vp[2], vp[3]);
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, which === 'day' ? this.texDay! : this.texLights!);
    g.copyTexSubImage2D(g.TEXTURE_2D, 0, 0, 0, vp[0], vp[1], vp[2], vp[3]);
    if (which === 'day') this.dayOk = true;
  }

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput) {
    const g = gl as WebGL2RenderingContext;
    const map = this.map;
    if (!this.visible || !map || !this.prog) return;
    const captureMode = this.needLights && this.dayOk;
    this.dayOk = false;
    if (captureMode) this.capture(g, 'lights');

    const c = map.getCenter();
    const mc = maplibregl.MercatorCoordinate.fromLngLat(c);
    const k = mc.meterInMercatorCoordinateUnits() * 1000;
    const model = [k, 0, 0, 0, 0, -k, 0, 0, 0, 0, k, 0, mc.x, mc.y, 0, 1];
    const gv = globeView(args);
    const gmode = gv.t > GLOBE_MODE_T ? 1 : 0;
    const inv = invert(mul(gv.flat, model));
    const invS = gmode ? invert(gv.sphere) : inv;
    if (!inv || !invS) return;

    const p = this.prog;
    const L = (n: string) => {
      if (!this.loc.has(n)) this.loc.set(n, g.getUniformLocation(p, n));
      return this.loc.get(n)!;
    };
    g.useProgram(p);
    g.uniformMatrix4fv(L('u_invP'), false, new Float32Array(inv));
    g.uniformMatrix4fv(L('u_invS'), false, new Float32Array(invS));
    g.uniform1i(L('u_gmode'), gmode);
    g.uniform3f(L('u_geoK'), mc.x, mc.y, k);
    setMorph(g, L, gv, !gmode);
    const s = sunEcef(this.time);
    g.uniform3f(L('u_sunE'), s[0], s[1], s[2]);
    g.uniform1f(L('u_gain'), this.gain);
    g.uniform2f(L('u_px'), 1 / Math.max(1, this.size[0]), 1 / Math.max(1, this.size[1]));
    // device pixels per Black Marble data pixel
    // (the tiles go to zoom 8, but the data under them is ~3 km: about zoom 5.5's pixels)
    g.uniform1f(L('u_stretch'), Math.pow(2, map.getZoom() - 5.5) * map.getPixelRatio());
    g.uniform1i(L('u_capture'), captureMode ? 1 : 0);
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, this.texDay!);
    g.uniform1i(L('u_day'), 0);
    g.activeTexture(g.TEXTURE1);
    g.bindTexture(g.TEXTURE_2D, this.texLights!);
    g.uniform1i(L('u_lights'), 1);
    g.disable(g.DEPTH_TEST);
    g.disable(g.STENCIL_TEST);
    g.disable(g.CULL_FACE);
    g.depthMask(false);
    g.enable(g.BLEND);
    if (captureMode) g.blendFunc(g.ONE, g.ZERO);
    else g.blendFunc(g.DST_COLOR, g.ZERO);
    g.bindVertexArray(this.vao!);
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    g.bindVertexArray(null);
    g.activeTexture(g.TEXTURE0);
    g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
  }
}

function compile(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const mk = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader error');
    return s;
  };
  const p = gl.createProgram()!;
  gl.attachShader(p, mk(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
  gl.bindAttribLocation(p, 0, 'a_pos');
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link error');
  return p;
}
