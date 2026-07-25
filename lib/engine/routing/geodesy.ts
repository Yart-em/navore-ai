/**
 * Spherical geodesy. Single source of truth for distance math — the bakery
 * imports this same module, so a calibration fitted offline cannot drift from
 * the distances the runtime reports (Sea-Routing-Spec §3 B5).
 */

/** Earth mean radius in nautical miles (1 nm = 1852 m exactly, R = 6371.0088 km). */
export const EARTH_RADIUS_NM = 6371.0088 / 1.852; // ≈ 3440.0647

const DEG = Math.PI / 180;

export type LatLon = [lat: number, lon: number];

/** Great-circle distance in nautical miles (haversine — stable for short legs). */
export function greatCircleNm(a: LatLon, b: LatLon): number {
  const lat1 = a[0] * DEG;
  const lat2 = b[0] * DEG;
  const dLat = lat2 - lat1;
  const dLon = (b[1] - a[1]) * DEG;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Signed shortest longitude delta from `from` to `to`, in (-180, 180]. */
export function lonDelta(from: number, to: number): number {
  let d = (to - from) % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

/** Normalize longitude into [-180, 180). */
export function normalizeLon(lon: number): number {
  let l = ((lon + 180) % 360 + 360) % 360 - 180;
  // guard the -180/+180 boundary against fp drift
  if (l >= 180) l -= 360;
  return l;
}

/**
 * Point at fraction `f` along the great circle from a to b.
 * Used to densify polylines for the land-crossing property test — a long
 * open-ocean edge must be checked along its true path, not just its endpoints.
 */
export function interpolateGc(a: LatLon, b: LatLon, f: number): LatLon {
  const lat1 = a[0] * DEG;
  const lon1 = a[1] * DEG;
  const lat2 = b[0] * DEG;
  const lon2 = b[1] * DEG;
  const dLat = lat2 - lat1;
  const dLon = lon2 - lon1;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  const d = 2 * Math.asin(Math.min(1, Math.sqrt(h)));
  if (d < 1e-12) return [a[0], a[1]];
  const sd = Math.sin(d);
  const A = Math.sin((1 - f) * d) / sd;
  const B = Math.sin(f * d) / sd;
  const x = A * Math.cos(lat1) * Math.cos(lon1) + B * Math.cos(lat2) * Math.cos(lon2);
  const y = A * Math.cos(lat1) * Math.sin(lon1) + B * Math.cos(lat2) * Math.sin(lon2);
  const z = A * Math.sin(lat1) + B * Math.sin(lat2);
  return [
    Math.atan2(z, Math.sqrt(x * x + y * y)) / DEG,
    Math.atan2(y, x) / DEG,
  ];
}

/**
 * Densify a polyline so that no segment exceeds `maxSegNm`, following great
 * circles. Contracted edges store their geometry, but open-ocean legs still
 * need sampling for the land-intersection check and for weather sampling.
 */
export function densify(path: LatLon[], maxSegNm: number): LatLon[] {
  if (path.length < 2) return path.slice();
  const out: LatLon[] = [path[0]];
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    const d = greatCircleNm(a, b);
    const steps = Math.max(1, Math.ceil(d / maxSegNm));
    for (let s = 1; s <= steps; s++) out.push(s === steps ? b : interpolateGc(a, b, s / steps));
  }
  return out;
}

/** Total great-circle length of a polyline, in nm. */
export function polylineNm(path: LatLon[]): number {
  let t = 0;
  for (let i = 1; i < path.length; i++) t += greatCircleNm(path[i - 1], path[i]);
  return t;
}
