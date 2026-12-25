// What's behind lit windows: photographs of real rooms (Poly Haven, CC0), 32 on a sheet, their
// own light's colour taken out so each takes on that of whatever lamp lights it here.
// Homes in the first two rows, then lobbies, offices and halls, then shops and bars.

const SIZE = 256, ACROSS = 8, DOWN = 4;
const made = new WeakMap<WebGL2RenderingContext, WebGLTexture>();

/** the photographs, a layer each (black until they've come) */
export function roomPictures(g: WebGL2RenderingContext, then: () => void): WebGLTexture {
  let t = made.get(g);
  if (t && g.isTexture(t)) return t;
  t = g.createTexture()!;
  made.set(g, t);
  g.activeTexture(g.TEXTURE0);
  g.bindTexture(g.TEXTURE_2D_ARRAY, t);
  g.texStorage3D(g.TEXTURE_2D_ARRAY, Math.log2(SIZE) + 1, g.SRGB8_ALPHA8, SIZE, SIZE, ACROSS * DOWN);
  g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
  g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
  g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
  g.bindTexture(g.TEXTURE_2D_ARRAY, null);
  void (async () => {
    const r = await fetch(new URL('textures/rooms.webp', document.baseURI));
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const b = await r.blob(), how: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
    const all = await Promise.all(Array.from({ length: ACROSS * DOWN }, (_, i) => createImageBitmap(b, (i % ACROSS) * SIZE, Math.floor(i / ACROSS) * SIZE, SIZE, SIZE, how)));
    if (g.isContextLost() || !g.isTexture(t)) return;
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D_ARRAY, t);
    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    all.forEach((m, i) => (g.texSubImage3D(g.TEXTURE_2D_ARRAY, 0, 0, 0, i, SIZE, SIZE, 1, g.RGBA, g.UNSIGNED_BYTE, m), m.close()));
    g.generateMipmap(g.TEXTURE_2D_ARRAY);
    g.bindTexture(g.TEXTURE_2D_ARRAY, null);
    then();
  })().catch((e) => console.warn('room pictures', e));
  return t;
}

export const GLSL_ROOMS = `
uniform mediump sampler2DArray u_rooms;
/** the light people have on. what: 0 homes, 1 offices and halls, 2 shops and bars */
vec3 bulbOf(int what, float r) {
  if (what == 0) return r < 0.4 ? vec3(1.0, 0.5, 0.2) : r < 0.68 ? vec3(1.0, 0.68, 0.38) : r < 0.84 ? vec3(1.0, 0.86, 0.68) : r < 0.92 ? vec3(0.4, 0.58, 1.0) : r < 0.96 ? vec3(0.95, 0.32, 0.75) : vec3(0.45, 1.0, 0.7);
  if (what == 1) return r < 0.42 ? vec3(1.0, 0.92, 0.78) : r < 0.74 ? vec3(0.82, 0.94, 1.0) : r < 0.88 ? vec3(0.8, 1.0, 0.84) : vec3(1.0, 0.74, 0.44);
  return r < 0.3 ? vec3(1.0, 0.62, 0.3) : r < 0.6 ? vec3(1.0, 0.94, 0.85) : r < 0.72 ? vec3(0.35, 0.75, 1.0) : r < 0.84 ? vec3(1.0, 0.25, 0.5) : r < 0.93 ? vec3(0.72, 0.4, 1.0) : vec3(0.4, 1.0, 0.55);
}
int roomFor(int what, float r) { return what == 0 ? int(r * 15.99) : what == 1 ? 17 + int(r * 6.99) : 24 + int(r * 7.99); }
/**
 * Into a room through its window. 'q': where on the front (m, from its left and floor), 's': the
 * room's width and height, 'd': the way in (along, up, inward), 'px': metres to a pixel. The
 * photograph lies on the room's back, sides, floor and ceiling as it would look from half a
 * room's width out, so it shifts as one goes past. About as bright, on the whole, as 1.
 */
vec3 roomLook(vec2 q, vec2 s, vec3 d, int id, float px) {
  d.z = max(d.z, 0.04);
  vec2 way = vec2(abs(d.x) < 1e-4 ? 1e-4 : d.x, abs(d.y) < 1e-4 ? 1e-4 : d.y);
  vec2 side = (step(0.0, way) * s - q) / way;
  float t = min(min(side.x, side.y), s.x * 0.6 / d.z);
  vec2 c = ((q + d.xy * t) / s - 0.5) / (1.0 + 2.0 * d.z * t / s.x);
  return textureLod(u_rooms, vec3(c.x + 0.5, 0.5 - c.y, float(id)), max(0.0, log2(115.0 * px / s.x))).rgb * 3.4;
}`;
