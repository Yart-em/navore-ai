/**
 * X42.35(c) — the steady-state chain's ONE fire. The crons stay as
 * low-frequency safety nets; the real cadence is work-conditioned: a stage
 * that did work fires the next stage itself, a zero-work run fires nothing.
 *
 * Cascade doctrine (the drain chain's fireNext pattern, factored): the fetch
 * is AWAITED with a 5 s timeout — a timeout IS the dispatch confirmation (the
 * next invocation runs untethered on the platform); a real failure is
 * returned, named, so a broken chain never dies silently. A fire-and-forget
 * void fetch dies with the frozen instance, which is why this is awaited.
 */
export async function fireWorker(
  origin: string,
  secret: string,
  path: string,
  body: Record<string, unknown>,
): Promise<{ dispatched: boolean; detail: string }> {
  try {
    const res = await fetch(`${origin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ingest-secret": secret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
    return { dispatched: true, detail: `http ${res.status}` };
  } catch (e) {
    const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
    return timeout
      ? { dispatched: true, detail: "dispatch confirmed by timeout — the next stage runs untethered" }
      : { dispatched: false, detail: (e as Error).message.slice(0, 200) };
  }
}
