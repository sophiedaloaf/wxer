import type { LngLat, Map as MlMap, PointLike } from 'maplibre-gl';

/**
 * A screen point on the flat ground (sea level), not on the terrain. With terrain on,
 * `map.unproject` ray-casts the elevation tiles, which is slow (tens of ms for a few
 * dozen points on a phone); coarse questions (is night in view, which sea block is
 * this) don't need the hills. MapLibre 6 reads the terrain off its internal camera, so
 * that's set aside for the call. Falls back to the plain unproject if that changes.
 */
export function flatUnproject(map: MlMap, p: PointLike): LngLat {
  const cam = (map as unknown as { _camera?: { terrain?: unknown } })._camera;
  if (!cam || !('terrain' in cam) || !cam.terrain) return map.unproject(p);
  const terrain = cam.terrain;
  cam.terrain = null;
  try {
    return map.unproject(p);
  } finally {
    cam.terrain = terrain;
  }
}
