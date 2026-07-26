"use client";

/**
 * Navore voyage estimator (Voyage-Estimator-Spec §4 Estimate Card, desk slice).
 *
 * The isomorphic engine contract: THIS page recomputes with the very module
 * the server prices with (lib/engine/voyage-v2/engine.ts — pure, no routing
 * dependency in the client bundle). Editing any field recomputes instantly;
 * the ribbon diffs you against the original and quotes the TCE delta.
 */

import { useMemo, useState } from "react";
import {
  cash as runCash,
  intake as runIntake,
  modes as runModes,
  runMode,
  sweep as runSweep,
} from "@/lib/engine/voyage-v2/engine";
import { alicia, baltic, ecsa, suez } from "@/lib/engine/voyage-v2/fixtures";
import type { EstimateInput, PriceResult, Purpose } from "@/lib/engine/voyage-v2/types";
import { ENGINE_VERSION } from "@/lib/engine/voyage-v2/types";
import { GRAPH_VERSION_ID } from "@/lib/engine/routing";
import "./estimate.css";

const FIXTURES: Record<string, () => EstimateInput> = { ecsa, suez, baltic, alicia };

/* Field → provenance family (sourced | assumed). Edited fields flip to "user". */
const PV: Record<string, "src" | "asm"> = {
  "v.dwt": "src", "v.draftDes": "src", "v.draftAllow": "src", "v.tpc": "src", "v.grain": "src",
  "v.sf": "src", "v.rob": "src", "v.constants": "asm", "v.fw": "asm",
  "c.qty": "src", "c.freight": "src", "c.lumpsum": "asm", "c.addcom": "src", "c.brokerage": "src", "c.ftax": "asm",
  "b.pFo": "src", "b.pMgo": "src", "m.lsgoSea": "asm", "m.lsgoPort": "asm",
  "m.portWorkFo": "src", "m.portIdleFo": "src",
  "t.hire": "src", "t.bonus": "src", "t.acHire": "src", "t.cve": "src",
  "t.ilohc": "asm", "t.surveys": "asm", "t.insDay": "asm", "t.wxr": "asm", "t.misc": "asm",
  "t.opexOwner": "asm", "t.altTce": "asm", "t.bankDays": "asm", "t.recvPct": "asm",
  "x.canal": "asm", "x.warAp": "asm", "x.crewWar": "asm", "x.guards": "asm", "x.otherSec": "asm",
  "e.eua": "src", "e.eurUsd": "src", "e.uplift": "asm", "e.ghgi": "asm", "e.ghgTarget": "src", "e.fuelEuPool": "asm",
};

function getPath(obj: unknown, path: string): unknown {
  let o = obj as Record<string, unknown>;
  for (const k of path.split(".")) o = o?.[k] as Record<string, unknown>;
  return o;
}
function setPath(obj: unknown, path: string, value: unknown): void {
  const keys = path.split(".");
  let o = obj as Record<string, unknown>;
  for (let i = 0; i < keys.length - 1; i++) o = o[keys[i]] as Record<string, unknown>;
  o[keys[keys.length - 1]] = value;
}

const fm = (n: number, d = 0) =>
  (isFinite(n) ? n : 0).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const $m = (n: number | null, d = 0) => (n == null ? "n/a" : (n < 0 ? "−$" : "$") + fm(Math.abs(n), d));
const $k = (n: number) => {
  const a = Math.abs(n);
  return (n < 0 ? "−$" : "$") + (a >= 1000 ? fm(a / 1000, a >= 10000 ? 0 : 1) + "k" : fm(a, 0));
};

interface FieldDef {
  k: string;
  lb: string;
  u?: string;
  dec?: number;
}

function Num({ st, setSt, orig, f }: { st: EstimateInput; setSt: (s: EstimateInput) => void; orig: EstimateInput; f: FieldDef }) {
  const v = Number(getPath(st, f.k));
  const edited = String(v) !== String(Number(getPath(orig, f.k)));
  const pv = edited ? "you" : (PV[f.k] ?? "asm");
  return (
    <div className={`ef${edited ? " edited" : ""}`}>
      <label>
        {f.lb}
        {f.u ? <span className="u">{f.u}</span> : null}
        <i className={`pv ${pv}`} title={pv === "src" ? "Sourced" : pv === "you" ? "Your value" : "Assumed"} />
      </label>
      <input
        inputMode="decimal"
        value={fm(v, f.dec ?? 0)}
        onChange={(e) => {
          const n = Number(e.target.value.replace(/[,\s$]/g, ""));
          if (isNaN(Number(e.target.value.replace(/[,\s$]/g, ""))) && e.target.value !== "") return;
          const next = JSON.parse(JSON.stringify(st)) as EstimateInput;
          setPath(next, f.k, e.target.value === "" ? 0 : n);
          setSt(next);
        }}
      />
    </div>
  );
}

const PURPOSES: Purpose[] = ["dely", "load", "disch", "bunker", "canal", "transit", "redely"];

export default function Estimator() {
  const [fixture, setFixture] = useState<string>("ecsa");
  const [st, setSt] = useState<EstimateInput>(() => ecsa());
  const [orig, setOrig] = useState<EstimateInput>(() => JSON.parse(JSON.stringify(ecsa())) as EstimateInput);

  const out = useMemo(() => {
    const m = runModes(st);
    const runF = runMode(st, { balKn: st.m.balKnF, balFo: st.m.balFoF, ladKn: st.m.ladKnF, ladFo: st.m.ladFoF });
    return { m, intake: runIntake(st), sweep: runSweep(st), cash: runCash(st, runF, m.F) };
  }, [st]);
  const origOut = useMemo(() => runModes(orig), [orig]);

  const diff = useMemo(() => {
    const changes: string[] = [];
    const walk = (a: unknown, b: unknown, path: string) => {
      if (typeof a === "number" && typeof b === "number") {
        if (a !== b) changes.push(path);
        return;
      }
      if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
        for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
          walk((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], path ? `${path}.${k}` : k);
        }
      }
    };
    walk(st, orig, "");
    return changes;
  }, [st, orig]);

  const best = out.m[out.m.best];
  const bestOrig = origOut[out.m.best];
  const tceDelta = best.tce - bestOrig.tce;

  const load = (key: string) => {
    setFixture(key);
    const fresh = FIXTURES[key]();
    setSt(fresh);
    setOrig(JSON.parse(JSON.stringify(fresh)) as EstimateInput);
  };

  const modeCol = (label: string, f: (p: PriceResult) => number | null, dec = 0) => (
    <tr>
      <td>{label}</td>
      <td>{$m(f(out.m.F), dec)}</td>
      <td>{$m(f(out.m.E), dec)}</td>
    </tr>
  );

  return (
    <div className="est">
      <header className="hdr">
        <span className="brand">
          Navore <i>· voyage estimator</i>
        </span>
        <span className="chip">{ENGINE_VERSION}</span>
        <span className="chip">{GRAPH_VERSION_ID}</span>
        <span className="hdr-r">
          <select className="case" value={fixture} onChange={(e) => load(e.target.value)}>
            <option value="ecsa">ECSA grain · supramax</option>
            <option value="suez">Med→Far East · ultramax (Suez, war risk)</option>
            <option value="baltic">Baltic→Continent · handysize (SECA)</option>
            <option value="alicia">ALICIA · golden fixture</option>
          </select>
          <button className="btn ghost" onClick={() => load(fixture)}>
            Reset edits
          </button>
        </span>
      </header>

      {diff.length > 0 && (
        <div className="ribbon">
          <b>{diff.length} edited</b>
          <span>{diff.slice(0, 5).join(", ")}{diff.length > 5 ? "…" : ""}</span>
          <span className="delta">
            TCE {tceDelta >= 0 ? "+" : "−"}${fm(Math.abs(tceDelta))}/day vs original
          </span>
        </div>
      )}

      <div className="kpis">
        <div className="kpi hero">
          <div className="k">TCE · {out.m.best === "E" ? "eco" : "full"}</div>
          <div className="v">{$m(best.tce)}</div>
          <div className="s">per day · {fm(best.days, 1)} days</div>
        </div>
        <div className="kpi">
          <div className="k">Result {out.m.best === "E" ? "eco" : "full"}</div>
          <div className="v">{$k(best.result)}</div>
          <div className="s">{$m(best.perDay)}/day</div>
        </div>
        <div className="kpi">
          <div className="k">eco vs full</div>
          <div className="v">
            {$k(out.m.E.result - out.m.F.result)}
          </div>
          <div className="s">{out.m.E.days >= out.m.F.days ? "+" : "−"}{fm(Math.abs(out.m.E.days - out.m.F.days), 1)} days</div>
        </div>
        <div className="kpi">
          <div className="k">Intake</div>
          <div className="v">{fm(out.intake.max)}</div>
          <div className="s">mt · {out.intake.binding}</div>
        </div>
        <div className="kpi">
          <div className="k">Optimal speed</div>
          <div className="v">{fm(out.sweep.best.kn, 2)} kn</div>
          <div className="s">sweep best · {$m(out.sweep.best.tce)}</div>
        </div>
        <div className="kpi">
          <div className="k">Max exposure</div>
          <div className="v">{$k(out.cash.peak)}</div>
          <div className="s">day {fm(out.cash.peakD, 0)} · cash ledger</div>
        </div>
      </div>

      <div className="cols">
        <main>
          <section className="card">
            <h2>Itinerary</h2>
            <div className="scroll">
              <table className="it">
                <thead>
                  <tr>
                    <th>Port</th><th>Purpose</th><th>EU</th><th>ECA</th><th>Miles</th><th>ECA nm</th>
                    <th>WF%</th><th>Qty</th><th>Rate</th><th>Terms</th><th>Turn h</th><th>Extra d</th><th>DA $</th>
                  </tr>
                </thead>
                <tbody>
                  {st.rows.map((r, i) => (
                    <tr key={i}>
                      <td>
                        <input className="t" value={r.port} onChange={(e) => { const n = JSON.parse(JSON.stringify(st)) as EstimateInput; n.rows[i].port = e.target.value; setSt(n); }} />
                      </td>
                      <td>
                        <select value={r.purpose} onChange={(e) => { const n = JSON.parse(JSON.stringify(st)) as EstimateInput; n.rows[i].purpose = e.target.value as Purpose; setSt(n); }}>
                          {PURPOSES.map((p) => <option key={p} value={p}>{p}</option>)}
                        </select>
                      </td>
                      {(["eu", "ecaPort"] as const).map((f) => (
                        <td key={f} className="c">
                          <input type="checkbox" checked={r[f]} onChange={(e) => { const n = JSON.parse(JSON.stringify(st)) as EstimateInput; n.rows[i][f] = e.target.checked; setSt(n); }} />
                        </td>
                      ))}
                      {(["nm", "eca", "wf", "qty", "rate", "terms", "turn", "extra", "da"] as const).map((f) => (
                        <td key={f}>
                          <input
                            inputMode="decimal"
                            value={fm(r[f] ?? 0, f === "terms" ? 2 : f === "extra" ? 2 : 0)}
                            onChange={(e) => {
                              const v = Number(e.target.value.replace(/[,\s$]/g, ""));
                              if (e.target.value !== "" && isNaN(v)) return;
                              const n = JSON.parse(JSON.stringify(st)) as EstimateInput;
                              (n.rows[i] as unknown as Record<string, unknown>)[f] = e.target.value === "" ? 0 : v;
                              setSt(n);
                            }}
                          />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="note">Ballast/laden derives from cargo on board. Legs with a UN/LOCODE route through navore-routing/v1 server-side; edit miles here to test a scenario — scenario edits never touch sources.</p>
          </section>

          <section className="card">
            <h2>Income & P&L · full vs eco</h2>
            <table className="pl">
              <thead><tr><th></th><th>Full</th><th>Eco</th></tr></thead>
              <tbody>
                {modeCol("Gross freight", (p) => p.gross)}
                {modeCol("Net after commission", (p) => p.net)}
                {modeCol("Bunkers", (p) => -p.bunkers)}
                {modeCol("Port DAs", (p) => -p.das)}
                {modeCol("Canal & transit", (p) => -p.transit)}
                {modeCol("Security stack", (p) => -p.security)}
                {modeCol("EU emissions (ETS+FuelEU)", (p) => -(p.ets + p.fueleu))}
                {modeCol("Opex & misc", (p) => -p.opex)}
                {modeCol("Hire & terms", (p) => -p.hire)}
                <tr className="tot"><td>Voyage result</td><td>{$m(out.m.F.result)}</td><td>{$m(out.m.E.result)}</td></tr>
                {modeCol("TCE", (p) => p.tce)}
                {modeCol("Breakeven hire (charterer max)", (p) => p.beHire)}
                {modeCol("Min hire (owner floor)", (p) => p.minHire)}
                {modeCol("Negotiation window", (p) => p.window)}
              </tbody>
            </table>
          </section>

          <section className="card">
            <h2>Optimal-speed sweep</h2>
            <Sweep pts={out.sweep.pts} best={out.sweep.best.kn} />
          </section>

          <section className="card">
            <h2>Cash ledger</h2>
            <Cash pts={out.cash.pts} />
            <p className="note">
              Max exposure {$k(out.cash.peak)} on day {fm(out.cash.peakD)} · ends {$k(out.cash.end)} after emissions settlement.
            </p>
          </section>
        </main>

        <aside className="rail">
          <section className="card">
            <h2>Vessel & matrix</h2>
            <div className="grid">
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "v.dwt", lb: "Dwt", u: "mt" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "v.draftDes", lb: "Draft design", u: "m", dec: 2 }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "v.draftAllow", lb: "Draft allowed", u: "m", dec: 2 }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "v.tpc", lb: "TPC" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "v.grain", lb: "Grain", u: "cft" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "v.sf", lb: "Stowage", u: "cft/mt", dec: 1 }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "v.constants", lb: "Constants", u: "mt" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "v.fw", lb: "Fresh water", u: "mt" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "v.rob", lb: "Bunkers ROB", u: "mt" }} />
            </div>
            <table className="mx">
              <thead><tr><th></th><th>Full kn</th><th>Full FO</th><th>Eco kn</th><th>Eco FO</th></tr></thead>
              <tbody>
                <tr><td>Ballast</td><Cell st={st} setSt={setSt} k="m.balKnF" dec={1} /><Cell st={st} setSt={setSt} k="m.balFoF" dec={1} /><Cell st={st} setSt={setSt} k="m.balKnE" dec={1} /><Cell st={st} setSt={setSt} k="m.balFoE" dec={1} /></tr>
                <tr><td>Laden</td><Cell st={st} setSt={setSt} k="m.ladKnF" dec={1} /><Cell st={st} setSt={setSt} k="m.ladFoF" dec={1} /><Cell st={st} setSt={setSt} k="m.ladKnE" dec={1} /><Cell st={st} setSt={setSt} k="m.ladFoE" dec={1} /></tr>
              </tbody>
            </table>
          </section>

          <section className="card">
            <h2>Cargo & freight</h2>
            <div className="grid">
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "c.qty", lb: "Quantity", u: "mt" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "c.freight", lb: "Freight", u: "$/mt", dec: 2 }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "c.lumpsum", lb: "Lumpsum", u: "$" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "c.addcom", lb: "Address com", u: "%", dec: 2 }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "c.brokerage", lb: "Brokerage", u: "%", dec: 2 }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "c.ftax", lb: "Freight tax", u: "%", dec: 2 }} />
            </div>
          </section>

          <section className="card">
            <h2>Bunkers</h2>
            <div className="grid">
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "b.pFo", lb: "VLSFO", u: "$/mt" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "b.pMgo", lb: "LSMGO", u: "$/mt" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "m.lsgoSea", lb: "Aux MGO sea", u: "mt/d", dec: 2 }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "m.lsgoPort", lb: "Aux MGO port", u: "mt/d", dec: 2 }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "m.portWorkFo", lb: "Port working", u: "mt/d", dec: 1 }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "m.portIdleFo", lb: "Port idle", u: "mt/d", dec: 1 }} />
            </div>
          </section>

          <section className="card">
            <h2>Hire & owner terms</h2>
            <div className="grid">
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "t.hire", lb: "Hire asked", u: "$/d" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "t.bonus", lb: "Ballast bonus", u: "$" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "t.acHire", lb: "Comm on hire", u: "%", dec: 2 }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "t.cve", lb: "CVE", u: "$/mth" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "t.ilohc", lb: "ILOHC", u: "$" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "t.surveys", lb: "Surveys", u: "$" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "t.insDay", lb: "Extra insurance", u: "$/d" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "t.wxr", lb: "Weather routing", u: "$" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "t.misc", lb: "Misc ops", u: "$" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "t.opexOwner", lb: "Owner daily opex", u: "$/d" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "t.altTce", lb: "Owner next-best", u: "$/d" }} />
            </div>
          </section>

          <section className="card">
            <h2>Transit & security</h2>
            <div className="grid">
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "x.canal", lb: "Canal package", u: "$" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "x.warAp", lb: "War risk AP", u: "$" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "x.crewWar", lb: "Crew war bonus", u: "$" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "x.guards", lb: "Armed guards", u: "$" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "x.otherSec", lb: "K&R / other", u: "$" }} />
            </div>
          </section>

          <section className="card">
            <h2>Emissions & regulation</h2>
            <div className="grid">
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "e.eua", lb: "EUA price", u: "€/t" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "e.eurUsd", lb: "EUR/USD", dec: 3 }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "e.uplift", lb: "CH₄/N₂O uplift", dec: 3 }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "e.ghgi", lb: "Fuel GHG intensity", u: "g/MJ", dec: 2 }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "e.ghgTarget", lb: "FuelEU target", u: "g/MJ", dec: 2 }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "e.fuelEuPool", lb: "FuelEU pooled", u: "%" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "t.bankDays", lb: "Freight bank days", u: "d" }} />
              <Num st={st} setSt={setSt} orig={orig} f={{ k: "t.recvPct", lb: "Receivable at B/L", u: "%" }} />
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}

function Cell({ st, setSt, k, dec }: { st: EstimateInput; setSt: (s: EstimateInput) => void; k: string; dec: number }) {
  return (
    <td>
      <input
        inputMode="decimal"
        value={fm(Number(getPath(st, k)), dec)}
        onChange={(e) => {
          const v = Number(e.target.value.replace(/[,\s$]/g, ""));
          if (e.target.value !== "" && isNaN(v)) return;
          const n = JSON.parse(JSON.stringify(st)) as EstimateInput;
          setPath(n, k, e.target.value === "" ? 0 : v);
          setSt(n);
        }}
      />
    </td>
  );
}

function Sweep({ pts, best }: { pts: { kn: number; result: number }[]; best: number }) {
  const W = 560, H = 150, P = 28;
  const xs = [Math.min(...pts.map((p) => p.kn)), Math.max(...pts.map((p) => p.kn))];
  const ys = [Math.min(...pts.map((p) => p.result)), Math.max(...pts.map((p) => p.result))];
  const X = (kn: number) => P + ((kn - xs[0]) / (xs[1] - xs[0])) * (W - 2 * P);
  const Y = (v: number) => H - P - ((v - ys[0]) / (ys[1] - ys[0] || 1)) * (H - 2 * P);
  const d = pts.map((p, i) => `${i === 0 ? "M" : "L"}${X(p.kn).toFixed(1)},${Y(p.result).toFixed(1)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label="Speed sweep">
      <path d={d} fill="none" stroke="url(#gild)" strokeWidth="1.6" />
      <defs>
        <linearGradient id="gild" x1="0" x2="1">
          <stop offset="0" stopColor="#ae9357" /><stop offset="1" stopColor="#fff0cc" />
        </linearGradient>
      </defs>
      <circle cx={X(best)} cy={Y(pts.reduce((a, b) => (b.result > a.result ? b : a)).result)} r="3.5" fill="#cc9166" />
      <text x={X(best)} y={Y(pts.reduce((a, b) => (b.result > a.result ? b : a)).result) - 8} className="ct" textAnchor="middle">
        {fm(best, 2)} kn
      </text>
      <text x={P} y={H - 6} className="cx">{fm(xs[0], 1)} kn</text>
      <text x={W - P} y={H - 6} className="cx" textAnchor="end">{fm(xs[1], 1)} kn</text>
    </svg>
  );
}

function Cash({ pts }: { pts: { d: number; v: number }[] }) {
  const W = 560, H = 150, P = 28;
  const xs = [Math.min(...pts.map((p) => p.d)), Math.max(...pts.map((p) => p.d))];
  const ys = [Math.min(...pts.map((p) => p.v)), Math.max(...pts.map((p) => p.v))];
  const X = (d: number) => P + ((d - xs[0]) / (xs[1] - xs[0] || 1)) * (W - 2 * P);
  const Y = (v: number) => H - P - ((v - ys[0]) / (ys[1] - ys[0] || 1)) * (H - 2 * P);
  const d = pts.map((p, i) => `${i === 0 ? "M" : "L"}${X(p.d).toFixed(1)},${Y(p.v).toFixed(1)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label="Cash ledger">
      <line x1={P} x2={W - P} y1={Y(0)} y2={Y(0)} stroke="#2e3038" strokeDasharray="3 3" />
      <path d={d} fill="none" stroke="#cc9166" strokeWidth="1.6" />
      <text x={P} y={H - 6} className="cx">day {fm(xs[0])}</text>
      <text x={W - P} y={H - 6} className="cx" textAnchor="end">day {fm(xs[1])}</text>
    </svg>
  );
}
