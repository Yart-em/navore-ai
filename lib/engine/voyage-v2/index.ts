/**
 * voyage-v2 — public surface. The Estimate Card and the server share this
 * module (isomorphic engine, Voyage-Estimator-Spec §4): same JSON in, same
 * numbers out, same version stamps.
 */

export { ENGINE_VERSION, MONTH_DAYS } from "./types";
export * from "./types";
export * from "./engine";
export { estimate } from "./compose";
export { resolveLegs, ecaMilesOf, VoyageRouteError } from "./route";
export type { ResolvedLeg, ResolvedInput } from "./route";
