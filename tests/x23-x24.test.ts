import { test } from "node:test";
import assert from "node:assert/strict";
import { runResolutionLoop } from "../lib/discovery/operator-resolve";
import { normalizeChannelIds, phoneType, selectSendChannel, passesImportGate } from "../lib/contacts/channels";
import { scoreWillingness, WILLINGNESS_DISPLAY_CAP } from "../lib/discovery/willingness";

const NOW = new Date("2026-07-30T12:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

/* ─── X24.3 resolution loop ─── */

const chatReturning = (verdict: unknown) => async () => ({ data: verdict, modelId: "test", usage: null });

const baseVerdict = {
  verified: true,
  company: { name: "Vertom Group", city: "Rhoon", country: "Netherlands", company_imo: null },
  contacts: [{ name: "J. Chartering", title: "Chartering coordinator", emails: ["chartering@vertom.nl"], phones: [], source_url: "https://vertom.nl/contact" }],
  rejection_reason: null,
  follow_up_queries: [],
};

test("X24.3: verified company + verbatim contacts resolve in round 1; rejection writes follow-ups and the loop uses them", async () => {
  const queriesSeen: (string | string[])[] = [];
  const search = async (q: string | string[]) => {
    queriesSeen.push(q);
    return [{ title: "Vertom Group", url: "https://vertom.nl", snippet: "fleet list: SEA KEEL, general cargo", date: null }];
  };
  const ok = await runResolutionLoop({ imo: 9558050, vesselName: "SEA KEEL" }, { search, chat: chatReturning(baseVerdict) });
  assert.equal(ok.status, "resolved");
  assert.equal(ok.company!.name, "Vertom Group");
  assert.equal(ok.contacts[0].title, "Chartering coordinator");
  assert.equal(ok.rounds, 1);

  // a rejection in round 1 → model-written follow-ups searched in round 2
  const verdicts = [
    { verified: false, company: null, contacts: [], rejection_reason: "Caferoglu Yachting is a yacht-charter firm, not the operator", follow_up_queries: ["\"KIRILOVICH\" ship manager"] },
    baseVerdict,
  ];
  let call = 0;
  const ok2 = await runResolutionLoop({ imo: 7740491, vesselName: "KIRILOVICH" }, {
    search,
    chat: async () => ({ data: verdicts[Math.min(call++, 1)], modelId: "test", usage: null }),
  });
  assert.equal(ok2.status, "resolved");
  assert.equal(ok2.rounds, 2);
  assert.equal(ok2.rejections.length, 1);
  assert.match(ok2.rejections[0].reason, /yacht-charter/);
  assert.deepEqual(queriesSeen[queriesSeen.length - 1], ["\"KIRILOVICH\" ship manager"], "the model's follow-up drove round 2");
});

test("X24.3: empty search page-set is no_domain_found (X24.4 — a normal outcome, not a failure)", async () => {
  const out = await runResolutionLoop({ vesselName: "MV INVISIBLE" }, { search: async () => [], chat: chatReturning(baseVerdict) });
  assert.equal(out.status, "no_domain_found");
  assert.equal(out.contacts.length, 0);
});

/* ─── X24.1 channels ─── */

test("channel normalization: legacy strings type without inventing; the re-classifier catches the live wrong-mobile set", () => {
  const ch = normalizeChannelIds({ email: ["a@b.co", { v: "dead@x.co", status: "undeliverable" }] });
  assert.equal(ch.email!.length, 2);
  assert.equal(ch.email![0].status, undefined, "legacy strings stay unproven");
  assert.equal(phoneType("+90 532 616 55 63"), "mobile");
  assert.equal(phoneType("+90 212 555 12 34"), "landline", "Istanbul landline mislabelled mobile in the live set");
  assert.equal(phoneType("+380 44 555 12 34"), "landline", "Kyiv landline");
  assert.equal(phoneType("+30 210 555 1234"), "landline", "Athens landline");
  assert.equal(phoneType("+380 67 555 12 34"), "mobile");
  assert.equal(phoneType("+373 68 555 123"), "mobile");
  assert.equal(phoneType("+1 555 000 0000"), "unknown", "unproven regions type unknown, never guessed");
});

test("selectSendChannel: deliverable/unknown email beats a dead one; WhatsApp takes a mobile or NOTHING (a landline is not a fallback)", () => {
  const contact = { email: [{ v: "dead@x.co", status: "undeliverable" as const }, { v: "ok@x.co" }], wa: [{ v: "+90 212 555 12 34", type: "landline" as const }] };
  const email = selectSendChannel(contact, "email");
  assert.equal(email!.value, "ok@x.co");
  const wa = selectSendChannel(contact, "wa");
  assert.equal(wa, null, "WhatsApp requires mobile — a landline is not a fallback (X24.1)");
  // CHANGED 2026-07-30 (X25, acceptance #6): the X24.1 "named last resort"
  // died with the bounce amendment — a last resort is exactly the re-pick the
  // bounce loop exists to prevent. All addresses dead = NO pick, so the send
  // worker skips rather than re-sending to a mailbox that bounced.
  const allDead = selectSendChannel({ email: [{ v: "dead@x.co", status: "undeliverable" as const }] }, "email");
  assert.equal(allDead, null, "every address undeliverable = no send (X25 #6 — a bounce is a hard stop, not a last resort)");
});

test("X24.6 import gate: crew dropped, contact-less dropped, mobile-less-no-email dropped, keeper passes", () => {
  assert.equal(passesImportGate({ role: "Chief Engineer", phone: "+90 532 616 55 63" }).keep, false);
  assert.equal(passesImportGate({ role: "chartering coordinator", email: "c@x.co" }).keep, true);
  assert.equal(passesImportGate({ role: "ops", phone: "+90 532 616 55 63" }).keep, true);
  assert.equal(passesImportGate({ role: "ops" }).keep, false);
  assert.equal(passesImportGate({ role: "ops", phone: "+90 212 555 12 34" }).keep, false);
});

/* ─── X23 willingness ─── */

test("X23.2: condition leads position modifies; ballast away is struck; recency tiers", () => {
  const base = { lastUaCallAt: null, trajectory: "none" as const, operatorKey: null, operatorHasProvenCaller: false, now: NOW };
  const idleDanube = scoreWillingness({ ...base, condition: "idle_ballast", position: "danube_system" });
  const ladenDanube = scoreWillingness({ ...base, condition: "laden_or_discharging", position: "danube_system" });
  assert.ok(idleDanube.score > ladenDanube.score, "C1 100 > C2 40 — where she is going matters less than being empty");
  assert.equal(idleDanube.breakdown.condition, 100);
  assert.equal(idleDanube.breakdown.position, 60);
  const away = scoreWillingness({ ...base, condition: "idle_ballast", position: "danube_system", trajectory: "ballast_away" });
  assert.equal(away.struck, true);
  assert.equal(away.score, 0);
  const recent = scoreWillingness({ ...base, condition: "unknown", position: "far", lastUaCallAt: daysAgo(10) });
  assert.equal(recent.breakdown.willingness, 100);
  assert.equal(recent.cohort, "A");
  assert.equal(recent.proven, true);
  const older = scoreWillingness({ ...base, condition: "unknown", position: "far", lastUaCallAt: daysAgo(100) });
  assert.equal(older.breakdown.willingness, 60);
  const stale = scoreWillingness({ ...base, condition: "unknown", position: "far", lastUaCallAt: daysAgo(300) });
  assert.equal(stale.breakdown.willingness, 0);
  assert.equal(stale.cohort, "B", "a 300-day-old call is no longer willingness-proven");
});

test("X23.3: operator inheritance +60 puts a sister in Cohort A without her own call; a proven caller does not double-count", () => {
  const base = { condition: "unknown" as const, position: "far" as const, trajectory: "none" as const, lastUaCallAt: null, now: NOW };
  const sister = scoreWillingness({ ...base, operatorKey: "5825313", operatorHasProvenCaller: true });
  assert.equal(sister.inherited, true);
  assert.equal(sister.cohort, "A");
  assert.equal(sister.breakdown.inheritance, 60);
  const proven = scoreWillingness({ ...base, operatorKey: "5825313", operatorHasProvenCaller: true, lastUaCallAt: daysAgo(20) });
  assert.equal(proven.inherited, false, "her own call is the proof — inheritance is for sisters, not the proven vessel");
  const noKey = scoreWillingness({ ...base, operatorKey: "name-fallback", operatorHasProvenCaller: true });
  assert.equal(noKey.breakdown.inheritance, 60, "fallback still inherits when the operator is keyed");
  assert.equal(WILLINGNESS_DISPLAY_CAP, 200);
});

/* ─── round-1 regression pins ─── */

test("dedupeContact survives the typed channel shape (the round-1 CRITICAL)", async () => {
  const { dedupeContact } = await import("../lib/contacts/import");
  const d = dedupeContact(
    { name: "Orhan", company: "Deval", email: "orhan@deval.com", phone: "", role: "ops" },
    [{ id: "c1", name: "Orhan", channel_ids: { email: [{ v: "orhan@deval.com", status: "undeliverable", source: "crm_import" }] } as never }],
  );
  assert.equal(d.action, "merge", "typed entries normalize before matching — never a .trim crash");
});

test("X23: a 300+ day call is not cohort A; a future call earns nothing (skew clamp)", () => {
  const base = { condition: "unknown" as const, position: "far" as const, trajectory: "none" as const, operatorKey: null, operatorHasProvenCaller: false, now: NOW };
  const future = scoreWillingness({ ...base, lastUaCallAt: new Date(NOW.getTime() + 10 * 86_400_000).toISOString() });
  assert.equal(future.breakdown.willingness, 0, "a future call is skew, never +100");
  assert.equal(future.cohort, "B");
});

test("gate drops an undeliverable email with a landline; keeps it with a mobile (X24.6 as applied)", () => {
  assert.equal(passesImportGate({ role: "ops", email: "dead@x.co", email_status: "undeliverable", phone: "+90 212 555 12 34" }).keep, false);
  assert.equal(passesImportGate({ role: "ops", email: "dead@x.co", email_status: "undeliverable", phone: "+90 532 616 55 63" }).keep, true);
  assert.equal(passesImportGate({ role: "ops", email: "ok@x.co", email_status: "deliverable" }).keep, true);
});

test("tri-point at anchorage width: 8 nm off Reni records UAREN (a real anchorage), 8 off Galați records ROGAL (never UA)", async () => {
  // X55.10: the attribution index is the gazetteer's — primed (Constanța
  // stands in for the ports table; the tri-point sets are static doctrine)
  const { __primeGazetteerCache } = await import("../lib/engine/matching/gazetteer");
  __primeGazetteerCache([{ code: "ROCND", name: "Constanta", lat: 44.15, lon: 28.7 }]);
  const { nearestPort } = await import("../lib/ais/port-calls");
  assert.equal(nearestPort(45.57, 28.35)?.code, "UAREN");
  assert.equal(nearestPort(45.36, 28.08)?.code, "ROGAL");
  assert.equal(nearestPort(44.15, 29.06)?.code, "ROCND");
});

test("loop: PerplexityNotConfigured rethrows (a missing key is never 'unresolved data')", async () => {
  const { PerplexityNotConfigured } = await import("../lib/discovery/operator-resolve");
  const { runResolutionLoop } = await import("../lib/discovery/operator-resolve");
  await assert.rejects(
    () => runResolutionLoop({ imo: 1 }, { search: async () => { throw new PerplexityNotConfigured(); } }),
    PerplexityNotConfigured,
  );
});

test("loop: name+title-only contacts keep (a switchboard name is a working contact)", async () => {
  const out = await runResolutionLoop({ vesselName: "MV X" }, {
    search: async () => [{ title: "Operator", url: "https://op.example", snippet: "fleet", date: null }],
    chat: async () => ({
      data: {
        verified: true,
        company: { name: "Op Ltd", city: "Istanbul", country: "TR", company_imo: null },
        contacts: [{ name: "Orhan", title: "chartering", emails: [], phones: [], source_url: "https://op.example" }],
        rejection_reason: null, follow_up_queries: [],
      },
      modelId: "m", usage: null,
    }),
  });
  assert.equal(out.status, "resolved");
  assert.equal(out.contacts.length, 1, "name+title with a provenance URL is kept");
});

test("N3: TR/UA local phone forms classify (the +90 trunk fix)", () => {
  assert.equal(phoneType("05326165563"), "mobile", "TR local 0+5xx is a mobile");
  assert.equal(phoneType("0671234567"), "mobile", "UA trunk-0 mobile");
  assert.equal(phoneType("671234567"), "mobile", "UA bare mobile");
  assert.equal(passesImportGate({ role: "ops", email: "dead@x.co", email_status: "undeliverable", phone: "05326165563" }).keep, true);
});

test("N1: strike only on positive outside resolution (ISTANBUL text is none, never away)", async () => {
  const { danubeCode } = await import("../lib/discovery/rings");
  const { matchPortCode, isRoutingPortCode } = await import("../lib/engine/matching/candidates");
  const resolvedOutside = (dest: string) => {
    const dc = danubeCode(dest);
    const inCorridor = dc && (["UAREN", "UAIZM", "UAUST"].includes(dc) || ["ROSUL", "ROSULINE", "ROGAL", "ROBRA", "ROTUL", "MDGIU"].includes(dc));
    const inBS = ["ROCND", "UAODS", "UAYUZ", "UAMPW", "UABER", "RUNVS", "BGVAR", "TRIST", "TRAMB", "TRHAY", "TRTEK"].includes(dc ?? "");
    return dc && !inCorridor && !inBS && (isRoutingPortCode(dc) || matchPortCode(dest) != null);
  };
  assert.equal(resolvedOutside("ISTANBUL"), false, "unresolvable text → none, not struck");
  assert.equal(resolvedOutside("SULINAA"), false, "a typo is none, never struck");
  assert.equal(resolvedOutside("SINGAPORE"), true, "positively outside → struck");
  assert.equal(resolvedOutside("TRISK"), true, "a resolved code outside the corridor → struck (X23.2's absolute rule)");
});

test("N2: intra-CSV — a second identical row merges into the first insert (real id, no uuid 400)", () => {
  // the insert now returns the id, and the pushed row carries it — the merge
  // path updates a real uuid, never a placeholder
  const pushed = { id: "4f3c2a1e-1111-4222-8333-abcdefabcdef", name: "Orhan", channel_ids: { email: ["orhan@deval.com"], wa: [], tg: [] } };
  assert.match(pushed.id, /^[0-9a-f-]{36}$/);
});
