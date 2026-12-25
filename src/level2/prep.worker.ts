/// <reference lib="webworker" />
// Volume preparation off the main thread: smoothing, occupancy grids,
// composites, motion fields and the realistic-cloud mix volume.
import type { Moment } from './parse.ts';
import { findStorms, type StormInput } from './storms.ts';
import { buildMix, compositeRef, echoTopKm, motionBetween, polarOccupancy, smoothMoment, type Composite, type MixInput, type Site } from './prep.ts';

export type PrepRequest =
  | { op: 'base'; ref: Uint8Array; W: number; tilts: number[]; antKm: number; maxRangeKm: number }
  | { op: 'field'; m: Moment; data: Uint8Array; W: number; smooth: boolean; tilts: number[]; antKm: number; site: Site; R: number; top: number }
  | { op: 'mix'; input: MixInput; zdrRaw?: Uint8Array; rhoRaw?: Uint8Array }
  | { op: 'storms'; input: StormInput }
  | { op: 'motion'; a: Composite; b: Composite; dtMin: number };

const post = (msg: unknown, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(msg, transfer);

self.onmessage = (ev: MessageEvent<{ id: number; req: PrepRequest }>) => {
  const { id, req } = ev.data;
  try {
    if (req.op === 'base') {
      const T = req.tilts.length;
      const ref = smoothMoment(req.ref, req.W, T, 'REF');
      const top = echoTopKm(req.ref, req.W, req.tilts, req.antKm);
      const comp = compositeRef(ref, req.W, req.tilts, req.maxRangeKm);
      post({ id, res: { ref, top, comp } }, [ref.buffer, comp.grid.buffer]);
    } else if (req.op === 'field') {
      const T = req.tilts.length;
      const data = req.smooth ? smoothMoment(req.data, req.W, T, req.m) : req.data;
      const occ = polarOccupancy(data, req.W, req.tilts, req.antKm, req.site, req.R, req.top);
      post({ id, res: { data, occ } }, [data.buffer, occ.buffer]);
    } else if (req.op === 'mix') {
      const inp = req.input;
      const T = inp.tilts.length;
      if (req.zdrRaw) inp.zdr = smoothMoment(req.zdrRaw, inp.dopW, T, 'ZDR');
      if (req.rhoRaw) inp.rho = smoothMoment(req.rhoRaw, inp.dopW, T, 'RHO');
      const res = buildMix(inp);
      post({ id, res }, [res.rgba.buffer, res.occ.buffer, res.shadow.buffer]);
    } else if (req.op === 'storms') {
      post({ id, res: findStorms(req.input) });
    } else if (req.op === 'motion') {
      const res = motionBetween(req.a, req.b, req.dtMin);
      post({ id, res }, [res.field.buffer]);
    }
  } catch (e) {
    post({ id, error: String((e as Error).message ?? e) });
  }
};
