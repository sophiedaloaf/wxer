// The kinds of water there are, by what OpenStreetMap calls them.

import type { ExpressionSpecification } from 'maplibre-gl';

export const KINDS = { sea: 0, lake: 1, river: 2, pool: 3 } as const;

/** as far as the shore's distance is told (m), and the width at which water counts as open (m from its middle to the shore) */
export const FAR_SHORE = 2550, OPEN = 1500;

/** cells across, of the map of which kinds are where */
export const MIX = 256;

const SEA = ['ocean', 'sea', 'bay', 'strait', 'fjord'];
const RIVER = ['river', 'stream', 'canal', 'ditch', 'drain', 'riverbank'];
const POOL = ['swimming_pool', 'fountain'];
/** in the water's layer, and dry */
const DRY = ['reef', 'rock', 'dam', 'weir', 'pier', 'breakwater', 'groyne'];

export function kindOf(kind: unknown, detail: unknown): number {
  for (const k of [detail, kind] as string[]) {
    if (DRY.includes(k)) return -1;
    if (POOL.includes(k)) return KINDS.pool;
    if (RIVER.includes(k)) return KINDS.river;
    if (SEA.includes(k)) return KINDS.sea;
  }
  return KINDS.lake;
}

/** the kinds as colours of a fill: red and blue say there's water, green which */
export const KEY = (k: number) => `rgb(255,${k * 51},255)`;
export const keyColor: ExpressionSpecification = ((of: (list: string[]) => unknown) => [
  'case', of(POOL), KEY(KINDS.pool), of(RIVER), KEY(KINDS.river), of(SEA), KEY(KINDS.sea), KEY(KINDS.lake),
])((list) => ['any', ['in', ['get', 'kind'], ['literal', list]], ['in', ['get', 'kind_detail'], ['literal', list]]]) as unknown as ExpressionSpecification;
export const wetOnly: ExpressionSpecification = ['all', ['==', ['geometry-type'], 'Polygon'], ['!', ['in', ['get', 'kind'], ['literal', DRY]]]] as unknown as ExpressionSpecification;
