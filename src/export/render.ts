// The timeline as a video or a GIF: every frame drawn at full quality on the app's own map
// (sized to the video for the while, behind the render dialog), waited for, and encoded.

import type { Map as MlMap } from 'maplibre-gl';
import { mp4, webm, type Sample } from './mux.ts';
import { sleep } from './wait.ts';
import type { GifRequest } from './gif.worker.ts';
import { CloudTracer } from '../render/CloudTracer.ts';
import { drawStamp, type Credits, type Stamp } from './stamp.ts';
import type { VolumeLayer } from '../render/VolumeLayer.ts';
import type { VolumePlayer } from '../level2/player.ts';

export type Encoding = 'h264' | 'h265' | 'vp9' | 'av1' | 'gif';

export interface RenderOptions {
  encoding: Encoding;
  width: number;
  height: number;
  /** the map's size in CSS px: what the picture takes in */
  view: [number, number];
  fps: number;
  seconds: number;
  /** …and then the last frame held, s */
  hold: number;
  /** bits per pixel */
  bpp: number;
  labels: boolean;
  /** written on the picture */
  stamp: { time: boolean; place: boolean; legend: boolean };
  /** NWS warnings in force at each moment */
  warnings: boolean;
  /** radar scans to prepare at once, a processor core each */
  cpu: number;
  /** ray-traced clouds: samples per pixel (0: the usual ones) */
  samples: number;
  /** a promo clip: the only video Google allows of its map (PROMO_SECONDS at most, marked as one) */
  promo: boolean;
}
/** https://developers.google.com/maps/documentation/tile/policies */
export const PROMO_SECONDS = 30;

/** what the app does for a render (src/main.ts) */
export interface RenderHost {
  map: MlMap;
  volume: VolumeLayer;
  player: VolumePlayer;
  /** the timeline's frames that can be shown */
  frames(): { index: number; time: number; ready: boolean }[];
  /** 3D volume on: it moves smoothly through time instead of stepping */
  volumeOn(): boolean;
  /** everything off that isn't the scene, quality up, clocks stopped */
  begin(labels: boolean): void;
  end(): void;
  /** put a frame, its time of day and the sea's clock (s) on the map */
  show(index: number, time: number, clock: number): void;
  /** all of what's on the map has loaded */
  loaded(): boolean;
  /** what to write on the frame shown last */
  stamp(time: number, want: RenderOptions['stamp']): Stamp;
  /** the map on screen is Google's */
  google(): boolean;
  /** whose map it is, as it stands */
  credits(): Credits;
  /** put the warnings of the timeline's hours on the map, or take them off */
  warnings(on: boolean): Promise<void>;
  density(): number;
  /** have the water ready for the ray tracer to reflect in, or not any more */
  mirror(on: boolean): void;
  /** …and as last drawn, with the buildings in front of it */
  water(): { water?: WebGLTexture; solid?: WebGLTexture };
  baseKm(): number;
}

export interface Progress {
  frame: number;
  total: number;
  /** 0…1 through this frame */
  part: number;
  note?: string;
  /** how long the last frame took, s */
  took?: number;
}
export interface Rendered {
  blob: Blob;
  ext: string;
  /** frames that went in without all their map tiles */
  missed: number;
}

export class Cancelled extends Error {}

// ---------- encoders ----------

const CODECS: Record<Exclude<Encoding, 'gif'>, string[]> = {
  h264: ['avc1.640034', 'avc1.640033', 'avc1.64002a', 'avc1.640028', 'avc1.4d0028', 'avc1.42e01f'],
  h265: ['hvc1.1.6.L156.B0', 'hvc1.1.6.L153.B0', 'hvc1.1.6.L123.B0'],
  vp9: ['vp09.00.51.08'],
  av1: ['av01.0.13M.08', 'av01.0.09M.08'],
};

function config(o: Pick<RenderOptions, 'width' | 'height' | 'fps' | 'bpp'>, enc: Exclude<Encoding, 'gif'>, codec: string): VideoEncoderConfig {
  return {
    codec,
    width: o.width,
    height: o.height,
    framerate: o.fps,
    bitrate: Math.round(Math.max(1e6, o.width * o.height * o.fps * o.bpp * (enc === 'h264' ? 1 : 0.65))),
    latencyMode: 'quality',
    ...(enc === 'h264' ? { avc: { format: 'avc' as const } } : {}),
    ...(enc === 'h265' ? ({ hevc: { format: 'hevc' } } as object) : {}),
  };
}

/** the setup this machine can encode with, or null */
export async function encoderFor(o: Pick<RenderOptions, 'width' | 'height' | 'fps' | 'bpp'>, enc: Exclude<Encoding, 'gif'>): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === 'undefined') return null;
  for (const codec of CODECS[enc]) {
    const c = config(o, enc, codec);
    try {
      if ((await VideoEncoder.isConfigSupported(c)).supported) return c;
    } catch {
      /* not known here: the next */
    }
  }
  return null;
}

interface Sink {
  /** `n` frames of the picture on the canvas */
  add(canvas: HTMLCanvasElement, n: number): Promise<void>;
  finish(): Promise<{ blob: Blob; ext: string }>;
  close(): void;
}

async function videoSink(o: RenderOptions, enc: Exclude<Encoding, 'gif'>): Promise<Sink> {
  const cfg = await encoderFor(o, enc);
  if (!cfg) throw new Error('This computer can’t encode that kind of video at this size');
  const samples: Sample[] = [];
  let failed: Error | null = null;
  let desc: Uint8Array | undefined;
  let color: { primaries: number; transfer: number; matrix: number; full: boolean } | undefined;
  const us = 1e6 / o.fps;
  const encoder = new VideoEncoder({
    output(chunk, meta) {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      samples.push({ data, key: chunk.type === 'key', at: Math.round(chunk.timestamp / us) });
      const d = meta?.decoderConfig;
      if (d?.description && !desc) {
        const b = d.description;
        desc = new Uint8Array(ArrayBuffer.isView(b) ? b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) : b.slice(0)) as Uint8Array;
      }
      const cs = d?.colorSpace;
      if (cs?.primaries && !color) {
        const code = (v: string | null | undefined, t: Record<string, number>) => t[v ?? ''] ?? 2;
        color = {
          primaries: code(cs.primaries, { bt709: 1, bt470bg: 5, smpte170m: 6 }),
          transfer: code(cs.transfer, { bt709: 1, smpte170m: 6, 'iec61966-2-1': 13 }),
          matrix: code(cs.matrix, { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6 }),
          full: !!cs.fullRange,
        };
      }
    },
    error: (e) => (failed = e),
  });
  encoder.configure(cfg);
  let n = 0;
  const check = () => {
    if (failed) throw new Error(`The video encoder stopped: ${failed.message}`);
  };
  return {
    async add(canvas, count) {
      for (let i = 0; i < count; i++) {
        while (encoder.encodeQueueSize > 4 && !failed) await sleep(4);
        check();
        const f = new VideoFrame(canvas, { timestamp: Math.round(n * us), duration: Math.round(us), alpha: 'discard' });
        encoder.encode(f, { keyFrame: n % Math.round(o.fps * 2) === 0 });
        f.close();
        n++;
      }
    },
    async finish() {
      await encoder.flush();
      check();
      const track = { codec: cfg.codec, width: o.width, height: o.height, fps: o.fps, samples, config: desc, color };
      const isMp4 = enc === 'h264' || enc === 'h265';
      if (isMp4 && !desc) throw new Error('The video encoder gave no header');
      return { blob: isMp4 ? mp4(track) : webm(track), ext: isMp4 ? 'mp4' : 'webm' };
    },
    close() {
      if (encoder.state !== 'closed') encoder.close();
    },
  };
}

async function gifSink(o: RenderOptions): Promise<Sink> {
  const w = new Worker(new URL('./gif.worker.ts', import.meta.url), { type: 'module' });
  type Reply = { ok?: boolean; blob?: Blob; error?: string };
  let take: ((r: Reply) => void) | null = null;
  w.onmessage = (e: MessageEvent<Reply>) => take?.(e.data);
  w.onerror = (e) => take?.({ error: e.message });
  let last: Promise<Reply> = Promise.resolve({});
  const ask = async (m: GifRequest, transfer: Transferable[] = []) => {
    // (one at a time: the next frame is drawn while this one is encoded)
    const r = await last;
    if (r.error) throw new Error(`GIF: ${r.error}`);
    last = new Promise((ok) => (take = ok));
    w.postMessage(m, transfer);
  };
  await ask({ op: 'start', width: o.width, height: o.height });
  // delays are whole hundredths of a second: carry what's rounded off
  let shown = 0, frames = 0;
  return {
    async add(canvas, n) {
      frames += n;
      const delay = Math.max(2, Math.round((frames * 100) / o.fps) - shown);
      shown += delay;
      const px = canvas.getContext('2d')!.getImageData(0, 0, o.width, o.height).data;
      await ask({ op: 'frame', rgba: px as Uint8ClampedArray, delay }, [px.buffer]);
    },
    async finish() {
      await ask({ op: 'end' });
      const r = await last;
      if (!r.blob) throw new Error(`GIF: ${r.error ?? 'nothing came back'}`);
      return { blob: r.blob, ext: 'gif' };
    },
    close: () => w.terminate(),
  };
}

// ---------- the render ----------

/** wait for something, unless the render is cancelled first */
function orCancel<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((ok, no) => {
    const stop = () => no(new Cancelled());
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    p.then(ok, no).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** MapLibre remembers the GL state it set; tell it others have been at it. */
const forgetState = (map: MlMap) => (map as unknown as { painter: { context: { setDirty(): void } } }).painter.context.setDirty();

/** the map at the picture's shape and pixels; returns canvas pixels per CSS pixel */
function size(map: MlMap, view: [number, number], w: number, h: number): number {
  const box = map.getContainer();
  box.style.width = `${view[0]}px`;
  box.style.height = `${view[1]}px`;
  box.style.right = box.style.bottom = 'auto';
  // (a hair over, so rounding never leaves the canvas a pixel short)
  const ratio = Math.max(w / view[0], h / view[1]) + 2 / Math.min(view[0], view[1]);
  map.setPixelRatio(ratio);
  map.resize();
  return ratio;
}
function unsize(map: MlMap, ratio: number) {
  map.setPixelRatio(ratio);
  const s = map.getContainer().style;
  s.width = s.height = s.right = s.bottom = '';
  map.resize();
}

const stampOf = (host: RenderHost, o: Pick<RenderOptions, 'stamp' | 'promo'>, time: number): Stamp => ({
  ...host.stamp(time, o.stamp),
  credits: { ...host.credits(), notice: o.promo ? 'For promotional purposes only' : undefined },
});

/** The shot as it's framed, without a render: what's on the map now, minus the overlays. */
export function still(host: RenderHost, o: Pick<RenderOptions, 'view' | 'labels' | 'stamp' | 'promo'>, time: number, canvas: HTMLCanvasElement) {
  const { map } = host;
  const { view, labels } = o;
  const ratio = map.getPixelRatio();
  const k = Math.min(1, 1280 / Math.max(...view));
  canvas.width = Math.round(view[0] * k);
  canvas.height = Math.round(view[1] * k);
  const ctx = canvas.getContext('2d', { alpha: false })!;
  ctx.fillStyle = '#121212';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  host.begin(labels);
  try {
    size(map, view, canvas.width, canvas.height);
    map.redraw();
    ctx.drawImage(map.getCanvas(), 0, 0);
    drawStamp(ctx, canvas.width, canvas.height, stampOf(host, o, time));
  } finally {
    unsize(map, ratio);
    host.end();
  }
}

export async function renderTimeline(host: RenderHost, o: RenderOptions, canvas: HTMLCanvasElement, signal: AbortSignal, onProgress: (p: Progress) => void): Promise<Rendered> {
  const { map, volume, player } = host;
  const check = () => {
    if (signal.aborted) throw new Cancelled();
    if (host.google() && !o.promo) throw new Error('Google’s map can only be in promo clips');
  };
  check();
  if (o.promo) o = { ...o, seconds: Math.min(o.seconds, PROMO_SECONDS - o.hold) };
  canvas.width = o.width;
  canvas.height = o.height;
  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: o.encoding === 'gif' })!;
  ctx.fillStyle = '#121212';
  ctx.fillRect(0, 0, o.width, o.height);

  const total = Math.max(2, Math.round(o.seconds * o.fps));
  const vol = host.volumeOn();
  const sink = o.encoding === 'gif' ? await gifSink(o) : await videoSink(o, o.encoding);
  let tracer: CloudTracer | null = null;
  let missed = 0;
  const old = { quality: volume.quality, steps: volume.maxSteps, ratio: map.getPixelRatio() };
  try {
    host.begin(o.labels);
    // The map redraws when asked here, not by itself.
    map.triggerRepaint = () => {};
    const ratio = size(map, o.view, o.width, o.height);
    volume.quality = ratio;
    volume.maxSteps = 900;
    if (vol) player.beginExport(o.samples > 0, o.cpu);
    if (o.samples && vol) {
      tracer = new CloudTracer(map.getCanvas().getContext('webgl2')!);
      host.mirror(true);
    }

    onProgress({ frame: 0, total, part: 0, note: 'Loading the timeline…' });
    let frames = host.frames();
    for (const t0 = performance.now(); frames.some((f) => !f.ready) && performance.now() - t0 < 90000; frames = host.frames()) {
      check();
      await sleep(100);
    }
    frames = frames.filter((f) => f.ready);
    if (!frames.length) throw new Error('There’s nothing on the timeline to render');
    if (o.warnings) await orCancel(host.warnings(true), signal);
    const n = frames.length;
    const t0 = frames[0].time, t1 = frames[n - 1].time;

    /** draw until all of it is in */
    const settle = async (atLeast = 0, atMost = 25000) => {
      const from = performance.now();
      for (;;) {
        check();
        map.redraw();
        const dt = performance.now() - from;
        if (dt >= atLeast && host.loaded()) return;
        if (dt > atMost) return void missed++;
        await sleep(30);
      }
    };

    let shown = -1;
    for (let k = 0; k < total; ) {
      check();
      const began = performance.now();
      const u = total > 1 ? k / (total - 1) : 0;
      // a volume glides through time; anything else holds each step for its share
      let step = Math.min(n - 1, Math.floor((k * n) / total)), time = frames[step].time, count = 1;
      if (vol) {
        time = t0 + (t1 - t0) * u;
        step = 0;
        while (step < n - 1 && frames[step + 1].time <= time) step++;
      } else while (k + count < total && Math.floor(((k + count) * n) / total) === step) count++;
      const part = (p: number, note?: string) => onProgress({ frame: k, total, part: p, note });
      const clock = k / o.fps;

      if (vol) {
        if (!k) part(0, 'Loading radar volumes…');
        const at = await orCancel(player.exportAt(time), signal);
        host.show(frames[step].index, time, clock);
        volume.drift = at?.drift ?? null;
        if (tracer && at) {
          volume.hold = { site: at.slots[0].src, tex: null };
          await settle(k ? 0 : 1500);
          const view = (volume.hold as { view?: { inv: Float64Array; w: number; h: number } }).view;
          if (!view) throw new Error('The clouds only show closer in: zoom in on the radar, then render');
          const { slots, w } = at;
          const tex = await tracer.trace(
            { slots, w, time, baseKm: host.baseKm(), density: host.density(), exag: volume.exaggeration, drift: at.drift, clock, groundKm: volume.groundKm(at.slots[0].src), shadows: volume.shadows, ...host.water() },
            view,
            o.samples,
            (d) => {
              part(d / o.samples);
              return !signal.aborted;
            },
          );
          check();
          forgetState(map);
          volume.hold = { site: at.slots[0].src, tex };
          map.redraw();
        } else {
          volume.setSlots(at?.slots ?? [], at?.w ?? 0);
          volume.setTime(clock);
          volume.invalidate();
          await settle(k ? 0 : 1500);
          // (as many marches as the average holds, a breath between them for a slow machine)
          volume.invalidate();
          const passes = at?.slots[0].src.kind === 'cart' ? 16 : 1;
          for (let i = 0; i < passes; i++) {
            check();
            volume.again();
            map.redraw();
            if (i % 4 === 3 && i < passes - 1) {
              part((i + 1) / passes);
              await sleep(0);
            }
          }
        }
      } else {
        if (step !== shown) host.show(frames[step].index, time, clock);
        shown = step;
        await settle(k ? 0 : 1500);
      }
      // (straight after the draw: the map's canvas doesn't keep its picture)
      ctx.fillRect(0, 0, o.width, o.height);
      ctx.drawImage(map.getCanvas(), 0, 0);
      drawStamp(ctx, o.width, o.height, stampOf(host, o, time));
      await sink.add(canvas, count);
      k += count;
      onProgress({ frame: k, total, part: 0, took: (performance.now() - began) / 1000 });
      await sleep(0);
    }
    if (o.hold) await sink.add(canvas, Math.round(o.hold * o.fps));
    onProgress({ frame: total, total, part: 0, note: 'Finishing the file…' });
    return { ...(await sink.finish()), missed };
  } finally {
    sink.close();
    tracer?.dispose();
    host.mirror(false);
    volume.hold = volume.drift = null;
    volume.quality = old.quality;
    volume.maxSteps = old.steps;
    delete (map as unknown as { triggerRepaint?: unknown }).triggerRepaint;
    forgetState(map);
    if (vol) player.endExport();
    unsize(map, old.ratio);
    host.end();
    volume.invalidate();
  }
}
