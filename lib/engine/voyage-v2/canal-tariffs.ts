/**
 * Canal tariff tables (Voyage-Estimator-Spec §2.7, build-order E4).
 *
 * A canal "package" is tolls PLUS the components desks always pay and models
 * always forget: agency, pilotage, tugs, and at Panama the booking slot.
 * Figures are desk-grade approximations for dry-bulk tonnage, versioned with
 * the table — flagged `assumed` until the desk's own transits accumulate as
 * ground truth. A user-entered package (x.canal) always wins over the table.
 */

export interface CanalTariffLine {
  component: string;
  usd: number;
}

export interface CanalPackage {
  canal: "suez" | "panama" | "kiel";
  version: string;
  lines: CanalTariffLine[];
  total_usd: number;
  source: "assumed";
  note: string;
}

export const CANAL_TARIFF_VERSION = "canal-tariffs-2026.1";

export interface CanalVessel {
  dwt: number;
  draft_m?: number;
  beam_m?: number;
}

/**
 * Suez Canal, laden dry bulk, 2026 desk approximation.
 * Official tolls are computed on SCNT with cargo-type factors; the dry-bulk
 * desk rule of thumb lands at ≈ $6.0/NT with SCNT ≈ 0.9 × dwt, plus the
 * transit components every agent invoice carries.
 */
export function suezPackage(v: CanalVessel): CanalPackage {
  const scnt = v.dwt * 0.9;
  const lines: CanalTariffLine[] = [
    { component: "tolls (laden, ≈$6.0/NT on SCNT≈0.9×dwt)", usd: Math.round(scnt * 6.0) },
    { component: "agency & disbursements", usd: 12000 },
    { component: "pilotage & towage", usd: 9000 },
    { component: "convoy/misc dues", usd: 4000 },
  ];
  return {
    canal: "suez",
    version: CANAL_TARIFF_VERSION,
    lines,
    total_usd: lines.reduce((a, l) => a + l.usd, 0),
    source: "assumed",
    note: "dry-bulk approximation, not an SCA invoice — replace with the agent's actuals when paid",
  };
}

/**
 * Panama Canal, Neopanamax dry bulk, 2026 desk approximation.
 * Tolls on PC/UMS net tonnage (≈0.75 × dwt for bulkers) at ≈$5.2/NT, plus
 * the booking slot and the transit components.
 */
export function panamaPackage(v: CanalVessel): CanalPackage {
  const pcums = v.dwt * 0.75;
  const lines: CanalTariffLine[] = [
    { component: "tolls (≈$5.2/NT on PC/UMS≈0.75×dwt)", usd: Math.round(pcums * 5.2) },
    { component: "booking slot", usd: 45000 },
    { component: "agency & disbursements", usd: 14000 },
    { component: "pilotage & tugs", usd: 11000 },
  ];
  return {
    canal: "panama",
    version: CANAL_TARIFF_VERSION,
    lines,
    total_usd: lines.reduce((a, l) => a + l.usd, 0),
    source: "assumed",
    note: "booking slot is the volatile line — the desk's actual slot price replaces it",
  };
}

/** Kiel Canal, 2026 desk approximation (toll ≈ $1.1/NT + pilotage). */
export function kielPackage(v: CanalVessel): CanalPackage {
  const nt = v.dwt * 0.8;
  const lines: CanalTariffLine[] = [
    { component: "tolls (≈$1.1/NT)", usd: Math.round(nt * 1.1) },
    { component: "pilotage", usd: 4500 },
    { component: "agency & misc", usd: 3000 },
  ];
  return {
    canal: "kiel",
    version: CANAL_TARIFF_VERSION,
    lines,
    total_usd: lines.reduce((a, l) => a + l.usd, 0),
    source: "assumed",
    note: "desk approximation",
  };
}

const TABLE = { suez: suezPackage, panama: panamaPackage, kiel: kielPackage } as const;

export function priceCanal(canal: keyof typeof TABLE, vessel: CanalVessel): CanalPackage {
  return TABLE[canal](vessel);
}
