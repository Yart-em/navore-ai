/**
 * OpenSanctions API client (SOW F4/F5 — mandatory screening before outreach).
 * Fail-closed: without OPENSANCTIONS_API_KEY every call throws
 * SanctionsNotConfigured — loudly, never a silent pass.
 */

export class SanctionsNotConfigured extends Error {
  constructor() {
    super("OPENSANCTIONS_API_KEY not configured — screening cannot run (fail-closed)");
    this.name = "SanctionsNotConfigured";
  }
}

export interface ScreenCandidate {
  caption: string;
  schema: string;
  score: number;
  datasets: string[];
  properties?: { imo?: string[] };
}

export interface ScreenOutcome {
  best: ScreenCandidate | null;
  searched: string;
  checked_at: string;
}

export async function searchSanctions(name: string, opts: { limit?: number } = {}): Promise<ScreenOutcome> {
  const apiKey = process.env.OPENSANCTIONS_API_KEY;
  if (!apiKey) throw new SanctionsNotConfigured();
  const url = `https://api.opensanctions.org/search/default?q=${encodeURIComponent(name)}&limit=${opts.limit ?? 5}`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(20_000),
    headers: { authorization: `ApiKey ${apiKey}`, accept: "application/json" },
  });
  if (!res.ok) throw new Error(`OpenSanctions ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const payload = (await res.json()) as { results?: ScreenCandidate[] };
  const results = payload.results ?? [];
  results.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return { best: results[0] ?? null, searched: name, checked_at: new Date().toISOString() };
}
