// Aircraft models: real dimensions by ICAO type designator (what ADS-B exchanges report
// as "t"), built procedurally to the type's layout (engines on the wings or the tail,
// T-tail or not, high or low wing, props, rotors). Not detailed replicas: the right
// size, proportions and configuration, so a 737 reads as a 737 and a CRJ as a CRJ.

import { M, MeshBuilder, circle, type Mesh } from './mesh.ts';

type Layout =
  | 'jet2' // twin jets under the wings (A320, 737, 777…)
  | 'jet4' // four under the wings (747, A340, A380)
  | 'jet3' // two under the wings and one through the tail (MD-11, DC-10)
  | 'tail2' // twin jets on the rear fuselage, T-tail (CRJ, ERJ-145, MD-80, bizjets)
  | 'tail3' // three at the tail (Falcon 900/7X/8X)
  | 'tprop2' // twin turboprops (Dash 8 / ATR high wing, King Air low wing: see `high`)
  | 'tprop4' // four turboprops, high wing (C-130)
  | 'prop1' // single piston / turboprop (high or low wing)
  | 'prop2' // light piston twin
  | 'jet4h' // high wing, four jets, T-tail (C-17)
  | 'heli'
  | 'fighter';

interface Spec {
  /** length, wingspan (rotor diameter for helicopters), height (m) */
  L: number;
  S: number;
  H: number;
  lay: Layout;
  /** high wing */
  high?: boolean;
  /** fuselage diameter (m), when the default (from the length) is off */
  D?: number;
  /** wing sweep at the quarter chord (deg) */
  sweep?: number;
  /** T-tail */
  tee?: boolean;
}

const T: Record<string, Spec> = {
  // Airbus narrowbodies
  A318: { L: 31.4, S: 34.1, H: 12.6, lay: 'jet2', D: 3.95 },
  A319: { L: 33.8, S: 35.8, H: 11.8, lay: 'jet2', D: 3.95 },
  A320: { L: 37.6, S: 35.8, H: 11.8, lay: 'jet2', D: 3.95 },
  A321: { L: 44.5, S: 35.8, H: 11.8, lay: 'jet2', D: 3.95 },
  A19N: { L: 33.8, S: 35.8, H: 11.8, lay: 'jet2', D: 3.95 },
  A20N: { L: 37.6, S: 35.8, H: 11.8, lay: 'jet2', D: 3.95 },
  A21N: { L: 44.5, S: 35.8, H: 11.8, lay: 'jet2', D: 3.95 },
  BCS1: { L: 35.0, S: 35.1, H: 11.5, lay: 'jet2', D: 3.7 },
  BCS3: { L: 38.7, S: 35.1, H: 11.5, lay: 'jet2', D: 3.7 },
  // Boeing narrowbodies
  B712: { L: 37.8, S: 28.4, H: 8.9, lay: 'tail2', D: 3.34, tee: true, sweep: 24 },
  B732: { L: 30.5, S: 28.4, H: 11.3, lay: 'jet2', D: 3.76 },
  B733: { L: 33.4, S: 28.9, H: 11.1, lay: 'jet2', D: 3.76 },
  B734: { L: 36.4, S: 28.9, H: 11.1, lay: 'jet2', D: 3.76 },
  B735: { L: 31.0, S: 28.9, H: 11.1, lay: 'jet2', D: 3.76 },
  B736: { L: 31.2, S: 34.3, H: 12.6, lay: 'jet2', D: 3.76 },
  B737: { L: 33.6, S: 35.8, H: 12.5, lay: 'jet2', D: 3.76 },
  B738: { L: 39.5, S: 35.8, H: 12.5, lay: 'jet2', D: 3.76 },
  B739: { L: 42.1, S: 35.8, H: 12.5, lay: 'jet2', D: 3.76 },
  B37M: { L: 35.6, S: 35.9, H: 12.3, lay: 'jet2', D: 3.76 },
  B38M: { L: 39.5, S: 35.9, H: 12.3, lay: 'jet2', D: 3.76 },
  B39M: { L: 42.2, S: 35.9, H: 12.3, lay: 'jet2', D: 3.76 },
  B3XM: { L: 43.8, S: 35.9, H: 12.3, lay: 'jet2', D: 3.76 },
  B752: { L: 47.3, S: 38.0, H: 13.6, lay: 'jet2', D: 3.76 },
  B753: { L: 54.4, S: 38.0, H: 13.6, lay: 'jet2', D: 3.76 },
  // MD / Douglas
  MD81: { L: 45.1, S: 32.9, H: 9.0, lay: 'tail2', D: 3.34, tee: true, sweep: 24 },
  MD82: { L: 45.1, S: 32.9, H: 9.0, lay: 'tail2', D: 3.34, tee: true, sweep: 24 },
  MD83: { L: 45.1, S: 32.9, H: 9.0, lay: 'tail2', D: 3.34, tee: true, sweep: 24 },
  MD88: { L: 45.1, S: 32.9, H: 9.0, lay: 'tail2', D: 3.34, tee: true, sweep: 24 },
  MD90: { L: 46.5, S: 32.9, H: 9.4, lay: 'tail2', D: 3.34, tee: true, sweep: 24 },
  DC93: { L: 36.4, S: 28.5, H: 8.4, lay: 'tail2', D: 3.34, tee: true, sweep: 24 },
  MD11: { L: 61.6, S: 51.7, H: 17.6, lay: 'jet3', D: 6.0 },
  DC10: { L: 55.5, S: 50.4, H: 17.7, lay: 'jet3', D: 6.0 },
  // widebodies
  B762: { L: 48.5, S: 47.6, H: 16.0, lay: 'jet2', D: 5.03 },
  B763: { L: 54.9, S: 47.6, H: 15.9, lay: 'jet2', D: 5.03 },
  B764: { L: 61.4, S: 51.9, H: 16.9, lay: 'jet2', D: 5.03 },
  B772: { L: 63.7, S: 60.9, H: 18.5, lay: 'jet2', D: 6.2 },
  B77L: { L: 63.7, S: 64.8, H: 18.6, lay: 'jet2', D: 6.2 },
  B773: { L: 73.9, S: 60.9, H: 18.5, lay: 'jet2', D: 6.2 },
  B77W: { L: 73.9, S: 64.8, H: 18.6, lay: 'jet2', D: 6.2 },
  B778: { L: 70.9, S: 71.8, H: 19.5, lay: 'jet2', D: 6.2 },
  B779: { L: 76.7, S: 71.8, H: 19.7, lay: 'jet2', D: 6.2 },
  B788: { L: 56.7, S: 60.1, H: 17.0, lay: 'jet2', D: 5.77 },
  B789: { L: 62.8, S: 60.1, H: 17.0, lay: 'jet2', D: 5.77 },
  B78X: { L: 68.3, S: 60.1, H: 17.0, lay: 'jet2', D: 5.77 },
  B744: { L: 70.7, S: 64.4, H: 19.4, lay: 'jet4', D: 6.5, sweep: 37.5 },
  B748: { L: 76.3, S: 68.4, H: 19.4, lay: 'jet4', D: 6.5, sweep: 37.5 },
  A306: { L: 54.1, S: 44.8, H: 16.5, lay: 'jet2', D: 5.64 },
  A310: { L: 46.7, S: 43.9, H: 15.8, lay: 'jet2', D: 5.64 },
  A332: { L: 58.8, S: 60.3, H: 17.4, lay: 'jet2', D: 5.64 },
  A333: { L: 63.7, S: 60.3, H: 16.8, lay: 'jet2', D: 5.64 },
  A338: { L: 58.8, S: 64.0, H: 17.4, lay: 'jet2', D: 5.64 },
  A339: { L: 63.7, S: 64.0, H: 16.8, lay: 'jet2', D: 5.64 },
  A342: { L: 59.4, S: 60.3, H: 16.9, lay: 'jet4', D: 5.64 },
  A343: { L: 63.7, S: 60.3, H: 16.9, lay: 'jet4', D: 5.64 },
  A345: { L: 67.9, S: 63.5, H: 17.1, lay: 'jet4', D: 5.64 },
  A346: { L: 75.4, S: 63.5, H: 17.8, lay: 'jet4', D: 5.64 },
  A359: { L: 66.8, S: 64.8, H: 17.1, lay: 'jet2', D: 5.96 },
  A35K: { L: 73.8, S: 64.8, H: 17.1, lay: 'jet2', D: 5.96 },
  A388: { L: 72.7, S: 79.8, H: 24.1, lay: 'jet4', D: 7.14 },
  // regional jets
  E170: { L: 29.9, S: 26.0, H: 9.7, lay: 'jet2', D: 3.0 },
  E75S: { L: 31.7, S: 26.0, H: 9.7, lay: 'jet2', D: 3.0 },
  E75L: { L: 31.7, S: 28.7, H: 9.7, lay: 'jet2', D: 3.0 },
  E190: { L: 36.2, S: 28.7, H: 10.6, lay: 'jet2', D: 3.0 },
  E195: { L: 38.7, S: 28.7, H: 10.6, lay: 'jet2', D: 3.0 },
  E290: { L: 36.2, S: 33.7, H: 11.0, lay: 'jet2', D: 3.0 },
  E295: { L: 41.5, S: 35.1, H: 10.9, lay: 'jet2', D: 3.0 },
  CRJ1: { L: 26.8, S: 21.2, H: 6.2, lay: 'tail2', D: 2.7, tee: true },
  CRJ2: { L: 26.8, S: 21.2, H: 6.2, lay: 'tail2', D: 2.7, tee: true },
  CRJ7: { L: 32.5, S: 23.2, H: 7.6, lay: 'tail2', D: 2.7, tee: true },
  CRJ9: { L: 36.2, S: 24.9, H: 7.5, lay: 'tail2', D: 2.7, tee: true },
  CRJX: { L: 39.1, S: 26.2, H: 7.5, lay: 'tail2', D: 2.7, tee: true },
  E135: { L: 26.3, S: 20.0, H: 6.8, lay: 'tail2', D: 2.28, tee: true, sweep: 22 },
  E145: { L: 29.9, S: 20.0, H: 6.8, lay: 'tail2', D: 2.28, tee: true, sweep: 22 },
  E45X: { L: 29.9, S: 20.0, H: 6.8, lay: 'tail2', D: 2.28, tee: true, sweep: 22 },
  // turboprops
  DH8A: { L: 22.3, S: 25.9, H: 7.5, lay: 'tprop2', high: true, D: 2.7, tee: true, sweep: 0 },
  DH8C: { L: 25.7, S: 27.4, H: 7.5, lay: 'tprop2', high: true, D: 2.7, tee: true, sweep: 0 },
  DH8D: { L: 32.8, S: 28.4, H: 8.3, lay: 'tprop2', high: true, D: 2.7, tee: true, sweep: 0 },
  AT43: { L: 22.7, S: 24.6, H: 7.6, lay: 'tprop2', high: true, D: 2.6, tee: true, sweep: 0 },
  AT45: { L: 22.7, S: 24.6, H: 7.6, lay: 'tprop2', high: true, D: 2.6, tee: true, sweep: 0 },
  AT72: { L: 27.2, S: 27.1, H: 7.7, lay: 'tprop2', high: true, D: 2.6, tee: true, sweep: 0 },
  AT75: { L: 27.2, S: 27.1, H: 7.7, lay: 'tprop2', high: true, D: 2.6, tee: true, sweep: 0 },
  AT76: { L: 27.2, S: 27.1, H: 7.7, lay: 'tprop2', high: true, D: 2.6, tee: true, sweep: 0 },
  SF34: { L: 19.7, S: 21.4, H: 6.9, lay: 'tprop2', D: 2.3, sweep: 0 },
  B190: { L: 17.6, S: 17.7, H: 4.7, lay: 'tprop2', D: 1.8, tee: true, sweep: 0 },
  SW4: { L: 18.1, S: 17.4, H: 5.1, lay: 'tprop2', D: 1.7, sweep: 0 },
  BE20: { L: 13.3, S: 16.6, H: 4.6, lay: 'tprop2', D: 1.6, tee: true, sweep: 0 },
  BE30: { L: 14.2, S: 17.7, H: 4.4, lay: 'tprop2', D: 1.6, tee: true, sweep: 0 },
  BE9L: { L: 10.8, S: 15.3, H: 4.3, lay: 'tprop2', D: 1.5, sweep: 0 },
  PC12: { L: 14.4, S: 16.3, H: 4.3, lay: 'prop1', D: 1.6, tee: true, sweep: 0 },
  C208: { L: 11.5, S: 15.9, H: 4.5, lay: 'prop1', high: true, D: 1.7, sweep: 0 },
  TBM7: { L: 10.7, S: 12.8, H: 4.4, lay: 'prop1', D: 1.4, sweep: 0 },
  TBM8: { L: 10.7, S: 12.8, H: 4.4, lay: 'prop1', D: 1.4, sweep: 0 },
  TBM9: { L: 10.7, S: 12.8, H: 4.4, lay: 'prop1', D: 1.4, sweep: 0 },
  C130: { L: 29.8, S: 40.4, H: 11.8, lay: 'tprop4', high: true, D: 4.3, sweep: 0 },
  C30J: { L: 29.8, S: 40.4, H: 11.8, lay: 'tprop4', high: true, D: 4.3, sweep: 0 },
  // business jets
  C510: { L: 12.4, S: 13.2, H: 4.4, lay: 'tail2', D: 1.5, sweep: 0 },
  C525: { L: 13.0, S: 14.3, H: 4.2, lay: 'tail2', D: 1.5, sweep: 0 },
  C25A: { L: 14.5, S: 15.1, H: 4.2, lay: 'tail2', D: 1.5, sweep: 0 },
  C25B: { L: 15.6, S: 16.3, H: 4.6, lay: 'tail2', D: 1.5, sweep: 0 },
  C25C: { L: 16.3, S: 15.5, H: 4.6, lay: 'tail2', D: 1.5, sweep: 0 },
  C550: { L: 14.4, S: 15.9, H: 4.6, lay: 'tail2', D: 1.6, sweep: 0 },
  C560: { L: 14.9, S: 16.5, H: 4.6, lay: 'tail2', D: 1.6, sweep: 0 },
  C56X: { L: 15.8, S: 17.2, H: 5.2, lay: 'tail2', D: 1.7, sweep: 15 },
  C680: { L: 19.4, S: 19.4, H: 6.2, lay: 'tail2', D: 1.9, tee: true, sweep: 25 },
  C68A: { L: 19.9, S: 22.0, H: 6.2, lay: 'tail2', D: 1.9, tee: true, sweep: 25 },
  C700: { L: 22.3, S: 21.0, H: 7.3, lay: 'tail2', D: 2.2, tee: true, sweep: 30 },
  C750: { L: 22.0, S: 19.4, H: 5.8, lay: 'tail2', D: 1.9, sweep: 37 },
  CL30: { L: 20.9, S: 19.5, H: 6.1, lay: 'tail2', D: 2.2, tee: true, sweep: 27 },
  CL35: { L: 20.9, S: 21.0, H: 6.1, lay: 'tail2', D: 2.2, tee: true, sweep: 27 },
  CL60: { L: 20.9, S: 19.6, H: 6.3, lay: 'tail2', D: 2.5, tee: true, sweep: 25 },
  GL5T: { L: 29.5, S: 28.7, H: 7.6, lay: 'tail2', D: 2.5, tee: true, sweep: 35 },
  GLEX: { L: 30.3, S: 28.7, H: 7.6, lay: 'tail2', D: 2.5, tee: true, sweep: 35 },
  GL7T: { L: 33.8, S: 31.7, H: 8.2, lay: 'tail2', D: 2.6, tee: true, sweep: 35 },
  GLF4: { L: 26.9, S: 23.7, H: 7.4, lay: 'tail2', D: 2.4, tee: true, sweep: 28 },
  GLF5: { L: 29.4, S: 28.5, H: 7.9, lay: 'tail2', D: 2.4, tee: true, sweep: 31 },
  GLF6: { L: 30.4, S: 30.4, H: 7.8, lay: 'tail2', D: 2.6, tee: true, sweep: 36 },
  GA5C: { L: 29.4, S: 26.3, H: 7.7, lay: 'tail2', D: 2.5, tee: true, sweep: 33 },
  GA6C: { L: 30.4, S: 30.4, H: 7.8, lay: 'tail2', D: 2.6, tee: true, sweep: 36 },
  G280: { L: 20.3, S: 19.2, H: 6.5, lay: 'tail2', D: 2.2, sweep: 27 },
  GALX: { L: 19.0, S: 17.7, H: 6.5, lay: 'tail2', D: 2.2, sweep: 27 },
  F2TH: { L: 20.2, S: 19.3, H: 7.6, lay: 'tail2', D: 2.3, sweep: 25 },
  F900: { L: 20.2, S: 19.3, H: 7.6, lay: 'tail3', D: 2.3, sweep: 25 },
  FA7X: { L: 23.2, S: 26.2, H: 7.9, lay: 'tail3', D: 2.3, sweep: 33 },
  FA8X: { L: 24.5, S: 26.3, H: 7.9, lay: 'tail3', D: 2.3, sweep: 33 },
  FA50: { L: 18.5, S: 18.9, H: 6.9, lay: 'tail3', D: 2.3, sweep: 25 },
  LJ35: { L: 14.8, S: 12.0, H: 3.7, lay: 'tail2', D: 1.5, tee: true, sweep: 13 },
  LJ45: { L: 17.7, S: 14.6, H: 4.3, lay: 'tail2', D: 1.6, tee: true, sweep: 13 },
  LJ60: { L: 17.9, S: 13.4, H: 4.5, lay: 'tail2', D: 1.7, tee: true, sweep: 13 },
  LJ75: { L: 17.7, S: 15.5, H: 4.3, lay: 'tail2', D: 1.6, tee: true, sweep: 13 },
  H25B: { L: 15.6, S: 15.7, H: 5.4, lay: 'tail2', D: 1.9, sweep: 20 },
  E55P: { L: 15.6, S: 16.2, H: 5.1, lay: 'tail2', D: 1.7, tee: true, sweep: 10 },
  E50P: { L: 12.8, S: 12.3, H: 4.4, lay: 'tail2', D: 1.6, tee: true, sweep: 0 },
  E545: { L: 19.7, S: 20.3, H: 6.4, lay: 'tail2', D: 2.1, tee: true, sweep: 27 },
  E550: { L: 20.7, S: 20.3, H: 6.4, lay: 'tail2', D: 2.1, tee: true, sweep: 27 },
  PC24: { L: 16.9, S: 17.0, H: 5.4, lay: 'tail2', D: 1.7, tee: true, sweep: 10 },
  HDJT: { L: 13.0, S: 12.1, H: 4.5, lay: 'tail2', D: 1.5, sweep: 0 },
  BE40: { L: 14.8, S: 13.3, H: 4.2, lay: 'tail2', D: 1.6, tee: true, sweep: 20 },
  PRM1: { L: 14.0, S: 13.6, H: 4.7, lay: 'tail2', D: 1.6, tee: true, sweep: 20 },
  SF50: { L: 9.4, S: 11.8, H: 3.3, lay: 'tail2', D: 1.4, sweep: 0 },
  // light aircraft
  C150: { L: 7.3, S: 10.1, H: 2.6, lay: 'prop1', high: true, D: 1.1, sweep: 0 },
  C152: { L: 7.3, S: 10.1, H: 2.6, lay: 'prop1', high: true, D: 1.1, sweep: 0 },
  C172: { L: 8.3, S: 11.0, H: 2.7, lay: 'prop1', high: true, D: 1.15, sweep: 0 },
  C182: { L: 8.8, S: 11.0, H: 2.8, lay: 'prop1', high: true, D: 1.2, sweep: 0 },
  C206: { L: 8.6, S: 11.0, H: 2.8, lay: 'prop1', high: true, D: 1.25, sweep: 0 },
  C210: { L: 8.6, S: 11.2, H: 2.9, lay: 'prop1', high: true, D: 1.25, sweep: 0 },
  P28A: { L: 7.3, S: 10.7, H: 2.2, lay: 'prop1', D: 1.15, sweep: 0 },
  P28B: { L: 7.3, S: 10.7, H: 2.2, lay: 'prop1', D: 1.15, sweep: 0 },
  P28R: { L: 7.6, S: 10.8, H: 2.4, lay: 'prop1', D: 1.15, sweep: 0 },
  PA32: { L: 8.4, S: 11.0, H: 2.6, lay: 'prop1', D: 1.25, sweep: 0 },
  PA46: { L: 8.8, S: 13.1, H: 3.4, lay: 'prop1', D: 1.3, sweep: 0 },
  SR20: { L: 7.9, S: 11.7, H: 2.7, lay: 'prop1', D: 1.25, sweep: 0 },
  SR22: { L: 7.9, S: 11.7, H: 2.7, lay: 'prop1', D: 1.25, sweep: 0 },
  S22T: { L: 7.9, S: 11.7, H: 2.7, lay: 'prop1', D: 1.25, sweep: 0 },
  BE33: { L: 8.4, S: 10.2, H: 2.6, lay: 'prop1', D: 1.2, sweep: 0 },
  BE35: { L: 8.1, S: 10.2, H: 2.3, lay: 'prop1', D: 1.2, sweep: 0 },
  BE36: { L: 8.4, S: 10.2, H: 2.6, lay: 'prop1', D: 1.2, sweep: 0 },
  M20P: { L: 7.5, S: 11.0, H: 2.5, lay: 'prop1', D: 1.1, sweep: 0 },
  M20T: { L: 7.5, S: 11.0, H: 2.5, lay: 'prop1', D: 1.1, sweep: 0 },
  DA40: { L: 8.1, S: 11.9, H: 2.0, lay: 'prop1', D: 1.15, tee: true, sweep: 0 },
  DA42: { L: 8.6, S: 13.4, H: 2.5, lay: 'prop2', D: 1.15, tee: true, sweep: 0 },
  DA62: { L: 9.2, S: 14.6, H: 2.8, lay: 'prop2', D: 1.25, tee: true, sweep: 0 },
  BE55: { L: 8.5, S: 11.5, H: 2.9, lay: 'prop2', D: 1.25, sweep: 0 },
  BE58: { L: 9.1, S: 11.5, H: 3.0, lay: 'prop2', D: 1.3, sweep: 0 },
  PA34: { L: 8.7, S: 11.9, H: 3.0, lay: 'prop2', D: 1.25, sweep: 0 },
  PA44: { L: 8.4, S: 11.8, H: 2.6, lay: 'prop2', D: 1.2, tee: true, sweep: 0 },
  P68: { L: 9.4, S: 12.0, H: 3.4, lay: 'prop2', high: true, D: 1.3, sweep: 0 },
  PA31: { L: 9.9, S: 12.4, H: 4.0, lay: 'prop2', D: 1.4, sweep: 0 },
  C310: { L: 9.7, S: 11.3, H: 3.2, lay: 'prop2', D: 1.3, sweep: 0 },
  C340: { L: 10.5, S: 11.6, H: 3.8, lay: 'prop2', D: 1.4, sweep: 0 },
  C402: { L: 11.1, S: 13.5, H: 3.5, lay: 'prop2', D: 1.4, sweep: 0 },
  C421: { L: 11.1, S: 12.5, H: 3.5, lay: 'prop2', D: 1.4, sweep: 0 },
  // helicopters (S = main rotor diameter)
  R22: { L: 8.8, S: 7.7, H: 2.7, lay: 'heli', D: 1.2 },
  R44: { L: 11.7, S: 10.1, H: 3.3, lay: 'heli', D: 1.4 },
  R66: { L: 11.7, S: 10.1, H: 3.5, lay: 'heli', D: 1.5 },
  B06: { L: 11.9, S: 10.2, H: 2.9, lay: 'heli', D: 1.5 },
  B407: { L: 12.7, S: 10.7, H: 3.6, lay: 'heli', D: 1.7 },
  B429: { L: 13.1, S: 11.0, H: 4.0, lay: 'heli', D: 1.8 },
  B412: { L: 17.1, S: 14.0, H: 4.6, lay: 'heli', D: 2.3 },
  B505: { L: 11.4, S: 11.3, H: 3.3, lay: 'heli', D: 1.5 },
  EC30: { L: 12.6, S: 10.8, H: 3.3, lay: 'heli', D: 1.7 },
  AS50: { L: 10.9, S: 10.7, H: 3.3, lay: 'heli', D: 1.6 },
  EC35: { L: 12.2, S: 10.2, H: 3.5, lay: 'heli', D: 1.6 },
  EC45: { L: 13.0, S: 11.0, H: 4.0, lay: 'heli', D: 1.7 },
  EC55: { L: 14.3, S: 12.0, H: 4.3, lay: 'heli', D: 1.9 },
  EC75: { L: 16.8, S: 14.8, H: 4.9, lay: 'heli', D: 2.3 },
  A109: { L: 13.0, S: 11.0, H: 3.5, lay: 'heli', D: 1.7 },
  A119: { L: 13.0, S: 10.8, H: 3.6, lay: 'heli', D: 1.7 },
  A139: { L: 16.7, S: 13.8, H: 5.0, lay: 'heli', D: 2.2 },
  AS65: { L: 13.7, S: 11.9, H: 4.1, lay: 'heli', D: 1.9 },
  S76: { L: 16.0, S: 13.4, H: 4.4, lay: 'heli', D: 2.0 },
  S92: { L: 20.9, S: 17.2, H: 5.5, lay: 'heli', D: 2.6 },
  H60: { L: 19.8, S: 16.4, H: 5.1, lay: 'heli', D: 2.4 },
  // military
  C17: { L: 53.0, S: 51.7, H: 16.8, lay: 'jet4h', high: true, D: 6.9, tee: true, sweep: 25 },
  K35R: { L: 41.5, S: 39.9, H: 12.7, lay: 'jet4', D: 3.76, sweep: 35 },
  KC46: { L: 50.5, S: 48.1, H: 15.9, lay: 'jet2', D: 5.03 },
  E3TF: { L: 46.6, S: 44.4, H: 12.7, lay: 'jet4', D: 3.76, sweep: 35 },
  P8: { L: 39.5, S: 37.6, H: 12.8, lay: 'jet2', D: 3.76 },
  F16: { L: 15.0, S: 9.8, H: 4.9, lay: 'fighter', D: 1.4 },
  F18S: { L: 18.3, S: 13.6, H: 4.9, lay: 'fighter', D: 1.6 },
  F35: { L: 15.7, S: 10.7, H: 4.4, lay: 'fighter', D: 1.7 },
  F15: { L: 19.4, S: 13.1, H: 5.6, lay: 'fighter', D: 1.7 },
  T38: { L: 14.1, S: 7.7, H: 3.9, lay: 'fighter', D: 1.2 },
  A10: { L: 16.3, S: 17.5, H: 4.5, lay: 'tail2', D: 1.6, sweep: 0 },
};

/** emitter category (ADS-B) → a stand-in type */
const BY_CATEGORY: Record<string, string> = { A1: 'C172', A2: 'C56X', A3: 'A320', A4: 'B752', A5: 'B77W', A6: 'F16', A7: 'B407' };

/** the type to draw: the reported one if known, else by ADS-B category, else an A320 */
export function modelKey(t: string | undefined, category: string | undefined): string {
  if (t && T[t]) return t;
  if (t) {
    // close cousins: same family, other variant letters
    const near = Object.keys(T).find((k) => k.slice(0, 3) === t.slice(0, 3));
    if (near) return near;
  }
  return BY_CATEGORY[category ?? ''] ?? 'A320';
}

export function specOf(key: string): Spec {
  return T[key] ?? T.A320;
}

const cache = new Map<string, Mesh>();
export function aircraftMesh(key: string): Mesh {
  let m = cache.get(key);
  if (!m) cache.set(key, (m = build(specOf(key))));
  return m;
}

/** the height of the model's origin above its wheels (to sit it on the ground) */
export function gearHeight(key: string): number {
  const s = specOf(key);
  const D = s.D ?? s.L * 0.1;
  if (s.lay === 'heli') return D * 0.75;
  if (s.lay === 'prop1' || s.lay === 'prop2') return D * 0.9;
  return D * (s.high ? 0.6 : 0.95);
}

function build(s: Spec): Mesh {
  const b = new MeshBuilder();
  const L = s.L, S = s.S;
  const D = s.D ?? Math.max(1.1, L * 0.1);
  const r = D / 2;
  const heli = s.lay === 'heli';
  const fighter = s.lay === 'fighter';
  const small = s.lay === 'prop1' || s.lay === 'prop2';
  const sweep = ((s.sweep ?? (fighter ? 40 : 25)) * Math.PI) / 180;

  // ---- fuselage: nose, cabin, upswept tail cone
  const nose = L / 2, tail = -L / 2;
  const noseLen = heli ? L * 0.12 : small ? L * 0.16 : fighter ? L * 0.25 : Math.min(D * 1.6, L * 0.14);
  const coneLen = heli ? L * 0.62 : small ? L * 0.45 : fighter ? L * 0.15 : Math.min(D * 2.6, L * 0.3);
  const cabin0 = nose - noseLen, cabin1 = tail + coneLen;
  const tipR = heli ? r * 0.12 : small ? r * 0.12 : fighter ? r * 0.7 : r * 0.14;
  const up = heli ? r * 0.35 : small ? r * 0.35 : fighter ? 0 : r * 0.65;
  // stations tail → nose
  const sta: { y: number; sx: number; sz: number; z: number }[] = [];
  const NC = 6, NS = 7;
  for (let i = NC; i >= 0; i--) {
    // the tail cone narrows and rises (the upsweep)
    const f = i / NC;
    const e = f * f * (3 - 2 * f);
    sta.push({ y: cabin1 - coneLen * f, sx: r + (tipR - r) * e, sz: r + (tipR - r) * e, z: up * f ** 1.4 });
  }
  for (let i = 1; i <= NS; i++) {
    // the nose: an ellipse closing to a point, slightly drooped
    const f = i / NS;
    const k = Math.sqrt(Math.max(0, 1 - f * f));
    // (a single prop's nose is a blunt cowl, the spinner ahead of it)
    const kk = s.lay === 'prop1' ? Math.max(0.42, k) : Math.max(0.04, k);
    sta.push({ y: cabin0 + noseLen * f, sx: r * kk, sz: r * kk, z: (s.lay === 'prop1' ? -0.15 : -0.25) * r * f });
  }
  const prof = circle(16);
  const winY0 = cabin1 + D * 0.3, winY1 = cabin0 - D * 0.1;
  b.loft(
    prof,
    sta,
    (_i, j, _x, z) => {
      const y = (sta[j].y + sta[j + 1].y) / 2;
      // cockpit glazing
      if (y > cabin0 && y < nose - noseLen * 0.35 && z > 0.25 && z < 0.8) return M.DARK;
      // the window line
      if (!fighter && !heli && y > winY0 && y < winY1 && z > 0.2 && z < 0.42 && L > 15) return M.DARK;
      if (heli && y > cabin1 && z > -0.2) return y > cabin0 - D ? M.DARK : M.BODY;
      return z < -0.25 ? M.BELLY : M.BODY;
    },
    { smooth: true, capStart: M.BODY, capEnd: M.BODY },
  );

  if (heli) {
    // rotor, mast, tail rotor, skids
    const zr = s.H - r * 1.6;
    b.box(0, 0.2, r + (zr - r) / 2, 0.3, 0.3, zr - r, M.ENGINE);
    b.disc([0, 0.2, zr], S / 2, 0.08, 'z', M.ROTOR);
    b.box(0, cabin1 - coneLen * 0.2, r * 0.7, r * 0.9, D * 1.4, r * 0.6, M.ENGINE);
    const ty = tail + 0.3;
    b.surface([0, ty + 0.9, up], [0, ty - 0.2, up], [0, ty - 0.4, up + 1.3], [0, ty + 0.3, up + 1.3], 0.12, 0.1, [1, 0, 0], M.TAIL);
    b.disc([0.25, ty, up + 0.4], S * 0.09, 0.05, 'x', M.ROTOR);
    for (const x of [-r * 0.9, r * 0.9]) {
      b.box(x, cabin0 - D * 0.4, -r * 1.05, 0.08, D * 2.4, 0.08, M.DARK);
      b.box(x, cabin0 - D * 0.1, -r * 0.7, 0.06, 0.06, r * 0.7, M.DARK);
      b.box(x, cabin1 + D * 0.2, -r * 0.7, 0.06, 0.06, r * 0.7, M.DARK);
    }
    return b.build();
  }

  // ---- wings
  const wingZ = s.high ? r * 0.82 : -r * 0.55;
  const chordRoot = fighter ? L * 0.42 : small ? S * 0.15 : Math.max(D * 1.4, S * 0.18);
  const chordTip = chordRoot * (fighter ? 0.15 : small ? 0.75 : 0.28);
  const wingY = fighter ? -L * 0.08 : small ? L * 0.12 : L * 0.04 + (s.lay === 'tail2' || s.lay === 'tail3' ? -L * 0.06 : 0);
  const dihedral = s.high ? -0.01 : fighter ? -0.03 : 0.08;
  const semi = S / 2;
  const tRoot = chordRoot * (fighter ? 0.05 : 0.13), tTip = chordTip * 0.11;
  const sw = Math.tan(sweep);
  const wingAt = (side: number) => {
    const x0 = side * r * 0.9, x1 = side * semi;
    const span = semi - r * 0.9;
    const le0: [number, number, number] = [x0, wingY + chordRoot * 0.25, wingZ];
    const te0: [number, number, number] = [x0, wingY - chordRoot * 0.75, wingZ];
    const yq = wingY - span * sw;
    const zt = wingZ + span * dihedral;
    const le1: [number, number, number] = [x1, yq + chordTip * 0.25, zt];
    const te1: [number, number, number] = [x1, yq - chordTip * 0.75, zt];
    b.surface(le0, te0, te1, le1, tRoot, tTip, [0, 0, 1], M.WING);
    // winglet on the big jets
    if (!fighter && !small && S > 25 && s.lay !== 'tprop2' && s.lay !== 'tprop4') {
      const wl = Math.min(2.5, S * 0.06);
      b.surface(le1, te1, [x1 + side * 0.15, te1[1] - wl * 0.3, zt + wl], [x1 + side * 0.15, le1[1] - wl * 0.6, zt + wl], tTip, tTip * 0.6, [1, 0, 0], M.TAIL);
    }
    return { yAt: (x: number) => wingY - (Math.abs(x) - r * 0.9) * sw, zAt: (x: number) => wingZ + (Math.abs(x) - r * 0.9) * dihedral, chordAt: (x: number) => chordRoot + ((chordTip - chordRoot) * (Math.abs(x) - r * 0.9)) / span };
  };
  const wing = wingAt(1);
  wingAt(-1);

  // ---- tail: horizontal stabiliser and fin
  const finH = Math.max(D * 0.6, s.H - D - (small ? 0.6 : D * 0.45));
  const finRoot = fighter ? L * 0.18 : Math.max(D * 1.1, L * 0.15);
  const finY = tail + finRoot * (fighter ? 0.9 : 0.75);
  const finSw = fighter ? 0.9 : small ? 0.5 : 0.75;
  const finTop = up + r * 0.6 + finH;
  b.surface(
    [0, finY + finRoot * 0.25, up + r * 0.5],
    [0, finY - finRoot * 0.75, up + r * 0.5],
    [0, finY - finRoot * 0.75 - finH * finSw + finRoot * 0.45, finTop],
    [0, finY + finRoot * 0.25 - finH * finSw, finTop],
    finRoot * 0.1,
    finRoot * 0.06,
    [1, 0, 0],
    M.TAIL,
  );
  const hs = fighter ? S * 0.6 : small ? S * 0.33 : S * 0.36;
  const hsChord = fighter ? L * 0.14 : finRoot * 0.65;
  const hsZ = s.tee ? finTop - 0.15 : up + r * 0.4;
  const hsY = s.tee ? finY - finH * finSw : tail + hsChord * 1.1;
  for (const side of [1, -1]) {
    const x0 = s.tee ? 0 : side * tipR, x1 = (side * hs) / 2;
    b.surface(
      [x0, hsY + hsChord * 0.25, hsZ],
      [x0, hsY - hsChord * 0.75, hsZ],
      [x1, hsY - hsChord * 0.75 - (hs / 2) * sw * 0.9 + hsChord * 0.4, hsZ + (hs / 2) * 0.05],
      [x1, hsY + hsChord * 0.25 - (hs / 2) * sw * 0.9, hsZ + (hs / 2) * 0.05],
      hsChord * 0.1,
      hsChord * 0.07,
      [0, 0, 1],
      fighter ? M.BODY : M.TAIL,
    );
  }

  // ---- engines (lofts are built on the y axis: each in its own builder, then shifted)
  const engineAt = (x: number, y: number, z: number, len: number, rad: number) => {
    const e = new MeshBuilder();
    e.loft(
      circle(12),
      [
        { y: -len / 2, sx: rad * 0.6, sz: rad * 0.6, z: 0 },
        { y: -len * 0.2, sx: rad * 0.95, sz: rad * 0.95, z: 0 },
        { y: len * 0.35, sx: rad, sz: rad, z: 0 },
        { y: len / 2, sx: rad * 0.9, sz: rad * 0.9, z: 0 },
      ],
      () => M.ENGINE,
      { smooth: true, capStart: M.DARK, capEnd: M.DARK },
    );
    merge(b, e.build(), x, y, z);
  };
  const jetR = Math.max(0.5, S * (s.lay === 'jet4' || s.lay === 'jet4h' ? 0.024 : 0.033));
  const jetLen = jetR * 4.4;
  const underWing = (x: number) => {
    const y = wing.yAt(x) + wing.chordAt(x) * 0.25 + jetLen * 0.35;
    const z = wing.zAt(x) - jetR * (s.high ? -0.2 : 1.05);
    engineAt(x, y, z, jetLen, jetR);
    // pylon
    b.box(x, y - jetLen * 0.15, z + jetR * (s.high ? -1 : 1) * 0.9, 0.25, jetLen * 0.7, jetR * 0.6, M.ENGINE);
  };
  if (s.lay === 'jet2' || s.lay === 'jet3') for (const x of [semi * 0.34, -semi * 0.34]) underWing(x);
  if (s.lay === 'jet4' || s.lay === 'jet4h') for (const x of [semi * 0.36, -semi * 0.36, semi * 0.66, -semi * 0.66]) underWing(x);
  if (s.lay === 'jet3') engineAt(0, finY - finRoot * 0.1, finTop * 0.35 + up, jetLen * 1.1, jetR * 0.9);
  if (s.lay === 'tail2' || s.lay === 'tail3') {
    const tr = Math.max(0.35, D * 0.26);
    const ty = tail + coneLen * 0.95;
    for (const side of [1, -1]) {
      engineAt(side * (r + tr * 1.25), ty, up * 0.5 + r * 0.35, tr * 4.2, tr);
      b.box(side * (r + tr * 0.4) * 0.8, ty, up * 0.5 + r * 0.35, tr * 1.2, tr * 2, tr * 0.5, M.ENGINE);
    }
    if (s.lay === 'tail3') engineAt(0, ty - tr, up + r * 0.7, tr * 3.6, tr * 0.85);
  }
  // propellers: a spinner and blades about each hub (they spin in the shader), and the
  // faint disc they sweep
  const hubs: [number, number, number][] = [];
  const blades = s.lay === 'tprop4' ? 6 : s.lay === 'tprop2' ? (L > 20 ? 6 : 4) : s.lay === 'prop1' ? (L >= 10 ? 4 : 2) : L > 9 ? 3 : 2;
  const propDisc = (x: number, y: number, z: number, rad: number, spin: number) => {
    const k = hubs.length;
    hubs.push([x, y, z]);
    propeller(b, [x, y, z], rad, blades, spin, M.PROP + k);
    b.disc([x, y + 0.02, z], rad, 0.02, 'y', M.PROPBLUR);
  };
  if (s.lay === 'tprop2' || s.lay === 'tprop4' || s.lay === 'prop2') {
    const xs = s.lay === 'tprop4' ? [semi * 0.3, -semi * 0.3, semi * 0.58, -semi * 0.58] : [semi * 0.3, -semi * 0.3];
    const nr = Math.max(0.35, D * (s.lay === 'prop2' ? 0.22 : 0.3));
    for (const x of xs) {
      const len = nr * 6;
      const y = wing.yAt(x) + wing.chordAt(x) * 0.25 + len * 0.35 - len * 0.15;
      const z = wing.zAt(x) + (s.high ? -nr * 0.2 : nr * 0.1);
      engineAt(x, y, z, len, nr);
      propDisc(x, y + len / 2 + nr * 0.25, z, Math.min(S * 0.085, (Math.abs(x) - r) * 0.9), nr * 0.5);
    }
  }
  if (s.lay === 'prop1') propDisc(0, nose + r * 0.2, -r * 0.15, Math.min(1.1, S * 0.095), r * 0.38);

  // landing gear (stubs; also what the model sits on)
  const g = gearHeight(keyOfSpec(s));
  if (!fighter) {
    b.box(0, nose - noseLen * 1.2, -(r + g) / 2, 0.15, 0.15, g - r, M.DARK);
    for (const side of [1, -1]) b.box(side * (small ? r * 1.4 : r * 0.9), wingY - chordRoot * 0.3, -(r + g) / 2, 0.25, 0.4, g - r, M.DARK);
  }
  const mesh = b.build();
  if (hubs.length) mesh.hubs = hubs;
  return mesh;
}

/**
 * A propeller about a hub, axis forward (+y): a spinner (radius `spin`) and n blades of
 * radius R, each a thin twisted airfoil (wide near the root, coarse pitch there, finer
 * toward the tip), all in material m (one hub's spinning parts).
 */
function propeller(b: MeshBuilder, hub: [number, number, number], R: number, n: number, spin: number, m: number) {
  const [hx, hy, hz] = hub;
  // the spinner: a rounded cone
  const sl = spin * 2.2;
  const ring = 10;
  const spinner: { y: number; r: number }[] = [];
  for (let i = 0; i <= 5; i++) {
    const f = i / 5;
    spinner.push({ y: hy - sl * 0.3 + sl * f, r: spin * Math.sqrt(Math.max(0, 1 - f * f * f)) + (i === 5 ? 0 : 0.002) });
  }
  const at = (j: number, a: number): [number, number, number] => [hx + Math.cos(a) * spinner[j].r, spinner[j].y, hz + Math.sin(a) * spinner[j].r];
  const cen: [number, number, number] = [hx, hy, hz];
  for (let j = 0; j < spinner.length - 1; j++)
    for (let i = 0; i < ring; i++) {
      const a0 = (i / ring) * Math.PI * 2, a1 = ((i + 1) / ring) * Math.PI * 2;
      b.quad(at(j, a0), at(j, a1), at(j + 1, a1), at(j + 1, a0), m, cen);
    }
  for (let i = 0; i < ring; i++) {
    const a0 = (i / ring) * Math.PI * 2, a1 = ((i + 1) / ring) * Math.PI * 2;
    b.tri([hx, spinner[0].y, hz], at(0, a0), at(0, a1), m, [0, -1, 0], [hx, spinner[0].y + 1, hz]);
  }
  // the blades
  const yb = hy + sl * 0.05;
  const rs = [spin * 0.7, R * 0.3, R * 0.6, R * 0.85, R];
  const chord = [R * 0.11, R * 0.16, R * 0.14, R * 0.11, R * 0.06];
  const pitch = [55, 40, 28, 21, 17].map((d) => (d * Math.PI) / 180);
  for (let k = 0; k < n; k++) {
    const th = (k / n) * Math.PI * 2 + 0.3;
    const rd: [number, number, number] = [Math.cos(th), 0, Math.sin(th)]; // along the blade
    const tg: [number, number, number] = [-Math.sin(th), 0, Math.cos(th)]; // direction of travel
    // each station: leading edge, upper, trailing edge, lower
    const ring4 = rs.map((rr, i) => {
      const cb = Math.cos(pitch[i]), sb = Math.sin(pitch[i]);
      const ch: [number, number, number] = [tg[0] * cb, sb, tg[2] * cb]; // chord line, LE ahead
      const th2: [number, number, number] = [-tg[0] * sb, cb, -tg[2] * sb]; // across the chord (toward the front)
      const c = chord[i], t = c * 0.12;
      const o: [number, number, number] = [hx + rd[0] * rr, yb, hz + rd[2] * rr];
      const P = (u: number, v: number): [number, number, number] => [o[0] + ch[0] * u + th2[0] * v, o[1] + ch[1] * u + th2[1] * v, o[2] + ch[2] * u + th2[2] * v];
      return [P(c * 0.35, 0), P(-c * 0.05, t), P(-c * 0.65, 0), P(-c * 0.05, -t * 0.4)];
    });
    for (let i = 0; i < rs.length - 1; i++) {
      const mid: [number, number, number] = [hx + rd[0] * (rs[i] + rs[i + 1]) / 2, yb, hz + rd[2] * (rs[i] + rs[i + 1]) / 2];
      for (let e = 0; e < 4; e++) {
        const f = (e + 1) % 4;
        b.quad(ring4[i][e], ring4[i][f], ring4[i + 1][f], ring4[i + 1][e], m, mid);
      }
    }
    const tip = ring4[rs.length - 1];
    const tipMid: [number, number, number] = [hx + rd[0] * (R - 0.05), yb, hz + rd[2] * (R - 0.05)];
    b.quad(tip[0], tip[1], tip[2], tip[3], m, tipMid);
  }
}

function keyOfSpec(s: Spec): string {
  for (const k in T) if (T[k] === s) return k;
  return 'A320';
}

/** append mesh m to builder b, shifted */
function merge(b: MeshBuilder, m: Mesh, dx: number, dy: number, dz: number) {
  const d = m.data;
  for (let i = 0; i < d.length; i += 21) {
    const p = (k: number): [number, number, number] => [d[i + k * 7] + dx, d[i + k * 7 + 1] + dy, d[i + k * 7 + 2] + dz];
    const n = (k: number): [number, number, number] => [d[i + k * 7 + 3], d[i + k * 7 + 4], d[i + k * 7 + 5]];
    b.triN(p(0), p(1), p(2), n(0), n(1), n(2), d[i + 6]);
  }
}

// ---- liveries: [body, belly, tail] by airline (ICAO callsign prefix)
type RGB = [number, number, number];
const hex = (h: string): RGB => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];
const LIVERY: Record<string, [string, string, string]> = {
  AAL: ['#c9ced3', '#8d949b', '#2f5fa8'],
  ENY: ['#c9ced3', '#8d949b', '#2f5fa8'],
  PDT: ['#c9ced3', '#8d949b', '#2f5fa8'],
  PSA: ['#c9ced3', '#8d949b', '#2f5fa8'],
  DAL: ['#f2f3f5', '#15265a', '#b3172b'],
  EDV: ['#f2f3f5', '#15265a', '#b3172b'],
  UAL: ['#f2f3f5', '#3f5f8f', '#13284f'],
  SWA: ['#1d3f8f', '#c8102e', '#1d3f8f'],
  JBU: ['#f2f3f5', '#1b2b5a', '#2a5fb4'],
  ASA: ['#f2f3f5', '#f2f3f5', '#01426a'],
  QXE: ['#f2f3f5', '#f2f3f5', '#01426a'],
  NKS: ['#f6e400', '#f6e400', '#111111'],
  FFT: ['#f2f3f5', '#2b7a3d', '#2b7a3d'],
  AAY: ['#f2f3f5', '#f2f3f5', '#f08a24'],
  SCX: ['#f2f3f5', '#f2f3f5', '#f08a24'],
  HAL: ['#f2f3f5', '#f2f3f5', '#5b2a86'],
  FDX: ['#f2f3f5', '#4d148c', '#4d148c'],
  UPS: ['#5b3a21', '#5b3a21', '#5b3a21'],
  GTI: ['#f2f3f5', '#f2f3f5', '#004a8f'],
  ACA: ['#f2f3f5', '#111111', '#111111'],
  JZA: ['#f2f3f5', '#111111', '#111111'],
  WJA: ['#f2f3f5', '#f2f3f5', '#00a3ad'],
  BAW: ['#f2f3f5', '#1c2d55', '#c8102e'],
  DLH: ['#f2f3f5', '#f2f3f5', '#05164d'],
  AFR: ['#f2f3f5', '#f2f3f5', '#002157'],
  KLM: ['#00a1de', '#f2f3f5', '#00a1de'],
  UAE: ['#f2f3f5', '#f2f3f5', '#c8102e'],
  QTR: ['#f2f3f5', '#f2f3f5', '#5c0632'],
  VIR: ['#f2f3f5', '#f2f3f5', '#c8102e'],
  AMX: ['#f2f3f5', '#0b2341', '#0b2341'],
  VOI: ['#f2f3f5', '#f2f3f5', '#a3238e'],
  VIV: ['#f2f3f5', '#f2f3f5', '#1ba84f'],
  SKW: ['#f2f3f5', '#8d949b', '#24395f'],
  RPA: ['#f2f3f5', '#8d949b', '#24395f'],
  MXY: ['#f2f3f5', '#f2f3f5', '#0a2240'],
  BRZ: ['#f2f3f5', '#f2f3f5', '#00a6e0'],
};
const PLAIN: [string, string, string] = ['#eceef1', '#c4c8cd', '#9aa1a9'];

/** livery colours (body, belly, tail) for a callsign */
export function livery(callsign: string | undefined): [RGB, RGB, RGB] {
  const l = LIVERY[(callsign ?? '').slice(0, 3)] ?? PLAIN;
  return [hex(l[0]), hex(l[1]), hex(l[2])];
}
