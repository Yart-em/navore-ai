"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/ui/client";
import { Age, Empty, ErrorBanner } from "@/components/Primitives";
import { MARKET_TERMS_SUMMARY } from "@/lib/market/terms";
import s from "@/components/ConnectView.module.css";

/**
 * Account connection (SOW F1). The front door for `channel_accounts` — every
 * consumer of that table already existed, nothing ever wrote to it, so nothing
 * could ingest.
 *
 * The copy on this page is deliberate, not decoration. A broker is being asked
 * to attach the mailbox their business runs on, and the two questions they will
 * actually have are "what do you read?" and "can you send as me?". Both are
 * answered on the page, next to the button, rather than in a policy elsewhere.
 */

type Provider = "gmail" | "outlook" | "whatsapp" | "telegram";

interface Account {
  id: string;
  provider: string;
  channel: string;
  provider_account_id: string;
  status: string;
  connected_at: string;
  identity: { emails?: string[]; handles?: string[]; hosted_provider?: string } | null;
}
interface Traffic {
  /** Tenant-wide, not per account: `messages` carries no account column. */
  messages: number | null;
  last_received_at: string | null;
  unavailable: boolean;
}

const CHANNELS: {
  provider: Provider;
  label: string;
  channel: string;
  how: string;
  caution?: string;
}[] = [
  {
    provider: "gmail",
    label: "Gmail",
    channel: "email",
    how: "Google sign-in on Unipile's page. We never see your password.",
  },
  {
    provider: "outlook",
    label: "Outlook",
    channel: "email",
    how: "Microsoft sign-in on Unipile's page. We never see your password.",
  },
  {
    provider: "whatsapp",
    label: "WhatsApp",
    channel: "whatsapp",
    how: "Scan a QR code with your phone, the same way WhatsApp Web works.",
    // Said before the QR, not after. A broker connecting a personal number is
    // taking a real risk and should be told while they can still decline.
    caution:
      "Personal WhatsApp is read-and-draft only — Navore will never send from it. Automated activity on a personal number carries a ban risk from WhatsApp.",
  },
  {
    provider: "telegram",
    label: "Telegram",
    channel: "telegram",
    how: "Phone number and the code Telegram sends you.",
  },
];

const PROVIDERS_IN_UI = CHANNELS.map((c) => c.provider);
function isKnownProvider(v: string): v is Provider {
  return (PROVIDERS_IN_UI as string[]).includes(v);
}

const LABELS: Record<string, string> = Object.fromEntries(
  CHANNELS.map((c) => [c.provider, c.label]),
);

/**
 * What to call an account in the table and in a confirm dialog.
 *
 * `identity.emails`/`handles` is the shape `lib/ingest/store.ts` reads for
 * own-origin detection; nothing populates it yet, so the sign-in label is the
 * useful fallback and the opaque Unipile id is the last resort.
 */
function accountLabel(a: Account): string {
  return (
    a.identity?.emails?.[0] ??
    a.identity?.handles?.[0] ??
    LABELS[a.identity?.hosted_provider ?? ""] ??
    a.provider_account_id
  );
}

export function ConnectView() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  /**
   * The latest accounts, readable from callbacks that must not re-create.
   *
   * `connect` is a `useCallback` with an empty dep array, so it captured the
   * FIRST render's `accounts` — the initial `[]`. The baseline it wrote before
   * navigating away was therefore always the string "[]", which made the
   * arrival check "any active row of this provider" and re-created, for the
   * third time, the false "Gmail connected." after a refused flow. Moving the
   * baseline from a ref to sessionStorage fixed the storage and left the read
   * stale.
   */
  const accountsRef = useRef<Account[]>([]);
  const [traffic, setTraffic] = useState<Traffic | null>(null);
  // Two error slots. A poll must never erase the message from a failed
  // Connect or Disconnect — the action failed and stays failed; the poll
  // succeeding says nothing about it.
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Provider | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  // Which provider we came back from Unipile expecting. The callback lands
  // out-of-band, so "waiting" has to be resolved by the poll — a notice that
  // says "Waiting for confirmation…" after the account is visibly connected is
  // just as wrong as one that never appears.
  const awaiting = useRef<string | null>(null);
  /**
   * The account ids that already existed when a connection flow started.
   *
   * In sessionStorage, not a ref, because the flow leaves this origin: `connect`
   * sets `window.location.href` to Unipile, and the return leg is a FRESH PAGE
   * LOAD. A ref initialised to an empty Set was therefore always empty at the
   * moment it was consulted — the query-param effect set `awaiting` first, so
   * the populate branch inside `load` never ran — and every pre-existing row
   * matched. A desk with Gmail already connected, whose "Connect another Gmail"
   * had just been refused with a 409, was told "Gmail connected."
   *
   * Written BEFORE navigating away, which is the only moment the baseline is
   * both known and still on this origin.
   */
  const BASELINE_KEY = "navore.connect.baseline";
  const readBaseline = (): Set<string> | null => {
    try {
      const raw = sessionStorage.getItem(BASELINE_KEY);
      // ABSENT is not EMPTY. sessionStorage is per-tab, so a flow started in
      // one tab and returned in another finds nothing here — and private mode
      // writes nothing at all. Treating that as "no accounts existed before"
      // is what turns a refused connection into "Gmail connected."
      return raw === null ? null : new Set(JSON.parse(raw) as string[]);
    } catch {
      return null;
    }
  };

  // Monotonic sequence: a slow poll issued before a disconnect must not land
  // after it and resurrect the row it deleted.
  const seq = useRef(0);
  const live = useRef(true);
  useEffect(() => {
    // Set on mount, not only cleared on unmount. React StrictMode runs
    // effect → cleanup → effect on the SAME instance, so a ref that is only
    // ever set to false latches: every load() returns early, `loading` never
    // clears, and the page shows "Loading…" forever while Disconnect still
    // reports success. app/connect/page.tsx uses the plain `let live = true`
    // form for this reason; hoisting it to a ref is what broke it.
    live.current = true;
    return () => { live.current = false; };
  }, []);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const r = await api<{ accounts: Account[]; traffic: Traffic }>("/api/accounts");
      if (!live.current || mine !== seq.current) return; // superseded
      if (awaiting.current) {
        const baseline = readBaseline();
        const arrived = baseline
          ? r.accounts.find(
              (a) =>
                a.status === "active" &&
                a.identity?.hosted_provider === awaiting.current &&
                !baseline.has(a.id),
            )
          : null;
        if (!baseline) {
          // We cannot prove anything arrived, so we claim nothing.
          setNotice(
            `${LABELS[awaiting.current] ?? awaiting.current} sign-in finished. Check the list below — ` +
              `this tab could not tell which accounts were already connected.`,
          );
          awaiting.current = null;
        } else if (arrived) {
          setNotice(`${LABELS[awaiting.current] ?? awaiting.current} connected.`);
          awaiting.current = null;
          try { sessionStorage.removeItem(BASELINE_KEY); } catch { /* nothing to clean up */ }
        }
      }
      accountsRef.current = r.accounts;
      setAccounts(r.accounts);
      setTraffic(r.traffic);
      setLoadError(null);
    } catch (e) {
      if (!live.current || mine !== seq.current) return;
      setLoadError(e instanceof ApiError ? e.message : "could not load connected accounts");
    } finally {
      if (live.current) setLoading(false);
    }
  }, []);

  // The redirect back from Unipile is the only signal we get for a failed or
  // abandoned flow — without reading it, a cancelled sign-in is indistinguishable
  // from a slow callback, and the page just sits there looking unchanged.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const failed = q.get("failed");
    const connected = q.get("connected");
    if (failed) {
      setActionError(
        `${LABELS[failed] ?? failed} was not connected — the sign-in was cancelled or did not complete. Nothing was saved.`,
      );
    } else if (connected) {
      // Cleared HERE, not after the branch: the `connected` path returns its
      // timeout cleanup below, so the shared clean-up line was unreachable on
      // the one branch that names it. A refresh re-entered "Waiting for
      // confirmation…" and re-announced a connection made hours earlier.
      window.history.replaceState(null, "", window.location.pathname);
      awaiting.current = connected;
      setNotice(`${LABELS[connected] ?? connected} sign-in finished. Waiting for confirmation…`);
      /*
       * The callback answers UNIPILE, not this browser — the redirect happens
       * because their hosted page finished, whatever the notify POST returned.
       * So every designed failure (409 already connected elsewhere, 400 unknown
       * account, 500, 502) presented as a permanent "Waiting for confirmation…".
       * The one outcome the design phrases most carefully was the one the broker
       * could never learn about.
       */
      const timer = window.setTimeout(() => {
        if (awaiting.current !== connected) return;
        // One last look before accusing the callback of failing. The poll is
        // gated on tab visibility, and switching tabs while waiting is the
        // normal thing to do — without this, a connection sitting happily in
        // the table below was reported as refused.
        void (async () => {
          await load();
          if (awaiting.current !== connected) return;
          awaiting.current = null;
          setNotice(null);
          setActionError(
          `${LABELS[connected] ?? connected} signed in, but no account arrived. It may already be ` +
            `connected to another desk, or the provider callback did not reach us. Try again, and ` +
            `if it keeps happening the connection was refused rather than lost.`,
          );
        })();
      }, 90_000);
      return () => window.clearTimeout(timer);
    }
    if (failed || connected) {
      // Clear the query so a refresh does not replay a stale outcome.
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, []);

  useEffect(() => {
    void load();
    // The hosted-auth flow completes elsewhere and lands via the callback, so
    // the list is polled rather than waiting for a page event we do not get.
    // Hidden tabs do not poll: this endpoint counts a partitioned table, and a
    // desk leaves tabs open all day.
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (timer === null) timer = setInterval(() => void load(), 15_000);
    };
    const stop = () => {
      if (timer !== null) { clearInterval(timer); timer = null; }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") { void load(); start(); } else stop();
    };
    // Back from Unipile via bfcache restores React state as it was, including a
    // `busy` that will never clear on its own — every button would stay dead.
    const onPageShow = (e: PageTransitionEvent) => {
      // Only a bfcache restore. The ordinary first pageshow would double the
      // initial fetch, and this endpoint counts a partitioned table.
      if (!e.persisted) return;
      setBusy(null);
      void load();
      if (document.visibilityState === "visible") start();
    };
    if (document.visibilityState === "visible") start();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pageshow", onPageShow as EventListener);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pageshow", onPageShow as EventListener);
    };
  }, [load]);

  const connect = useCallback(async (provider: Provider) => {
    setBusy(provider);
    setActionError(null);
    setNotice(null);
    awaiting.current = null;
    // The last moment the baseline is knowable AND we are still on this origin.
    try {
      // ACTIVE ids only. A reconnect reuses the row id — `decideBind` returns
      // `reactivate` and the callback updates in place — so a baseline of every
      // id could never see a reconnect arrive, and every successful reconnect
      // would end in the 90s "no account arrived" banner with the mailbox
      // visibly working in the table below.
      sessionStorage.setItem(
        BASELINE_KEY,
        JSON.stringify(accountsRef.current.filter((a) => a.status === "active").map((a) => a.id)),
      );
    } catch {
      /* private mode: the notice degrades to optimistic, never to wrong data */
    }
    try {
      const { url } = await api<{ url: string }>("/api/accounts/connect", {
        method: "POST",
        body: JSON.stringify({ provider }),
      });
      // Unipile's page, not ours: the credential never touches this origin.
      window.location.href = url;
    } catch (e) {
      setActionError(e instanceof ApiError ? e.message : "could not start the connection");
      setBusy(null);
    }
  }, []);

  const [revoking, setRevoking] = useState<string | null>(null);
  const disconnect = useCallback(
    async (account: Account) => {
      const label = accountLabel(account);
      // Destructive and immediate: it stops ingestion for that mailbox. One tap
      // should not do that silently.
      if (
        !window.confirm(
          `Disconnect ${label}? Navore stops reading it into your board immediately. We also ask ` +
            `the provider to stop sending — if that fails you will see a note, and mail may keep ` +
            `arriving until you remove the connection at the provider.`,
        )
      ) {
        return;
      }
      setRevoking(account.id);
      setActionError(null);
      setNotice(null);
      try {
        const r = await api<{ provider_detached: boolean }>(
          `/api/accounts?id=${encodeURIComponent(account.id)}`,
          { method: "DELETE" },
        );
        setNotice(
          r.provider_detached
            ? `${label} disconnected.`
            : `${label} disconnected here, but the provider could not be told to stop — it may keep delivering. Retry, or remove it in Unipile.`,
        );
        await load();
      } catch (e) {
        setActionError(e instanceof ApiError ? e.message : "could not disconnect");
      } finally {
        setRevoking(null);
      }
    },
    [load],
  );

  const connected = accounts.filter((a) => a.status === "active");
  /*
   * Unipile tells us when a mailbox's credentials expire (the account-status
   * webhook writes `needs_reconnect`). Surfacing that is the entire point of
   * receiving it: an expired Google token is indistinguishable from a quiet
   * week, and the only other symptom is a traffic figure that stops moving —
   * which nobody watches for absence.
   */
  const stalled = accounts.filter((a) => a.status === "needs_reconnect");

  return (
    <div className={s.connect}>
      <header className={s.head}>
        <h1>Connect a channel</h1>
        <p>
          Navore reads the traffic you connect and turns it into positions, cargoes and fixtures.
          It drafts replies, and <strong>a draft only leaves once a person approves it</strong>. Approved
          email is then sent by an hourly worker from the mailbox you connect — there is no
          self-serve send in the app, and approval today is an operator action taken outside it, so
          connecting email is what makes sending possible rather than something you can trigger here.
          Connecting an inbox also makes
          your desk a contributor to the shared market view, on the terms below — read them before
          you connect, not after.
        </p>
      </header>

      {actionError ? <ErrorBanner error={actionError} /> : null}
      {loadError ? <ErrorBanner error={loadError} /> : null}
      {notice ? (
        <p className={s.notice} role="status">
          {notice}
        </p>
      ) : null}

      {stalled.length > 0 ? (
        <section className={s.stalled} role="alert">
          <h2>Reconnection needed</h2>
          <p>
            {stalled.length === 1 ? "A mailbox has" : `${stalled.length} mailboxes have`} stopped
            delivering — the provider is asking for sign-in again. Reconnect below. Anything that
            still arrives is read normally, but the provider will stop sending, and{" "}
            <strong>nothing is fetched retroactively</strong> — so the longer this sits, the larger
            the gap in your board. While no mailbox is active your desk also stops seeing the shared
            market view, which is only open to desks that are contributing.
          </p>
          <ul>
            {stalled.map((a) => {
              // The provider that opened it, so Reconnect re-runs the SAME
              // hosted-auth flow rather than making the broker guess which card
              // to press. A panel that names a problem and offers no way out is
              // an alert nobody can clear.
              const prov = (a.identity?.hosted_provider ?? "") as Provider;
              return (
                <li key={a.id}>
                  {accountLabel(a)} <span className={s.mono}>({a.channel})</span> — last connected{" "}
                  <Age iso={a.connected_at} />
                  {isKnownProvider(prov) ? (
                    <>
                      {" · "}
                      <button
                        className="btn quiet"
                        disabled={busy !== null}
                        onClick={() => void connect(prov)}
                      >
                        Reconnect
                      </button>
                    </>
                  ) : null}
                  {" · "}
                  {/* Disconnect belonged here too. It was rendered only inside
                      the active table, so a stalled mailbox — the row a broker
                      is most likely to want gone, e.g. the wrong Google account
                      or a colleague who left — could be neither fixed nor
                      removed, while ingest kept attributing its mail. */}
                  <button
                    className="btn quiet"
                    disabled={revoking !== null}
                    aria-label={`Disconnect ${accountLabel(a)}`}
                    onClick={() => void disconnect(a)}
                  >
                    {revoking === a.id ? "Disconnecting…" : "Disconnect"}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <section className={s.grid}>
        {CHANNELS.map((c) => {
          // By sign-in, not by channel: Gmail and Outlook are both `email`,
          // and marking Outlook connected because Gmail is would be a lie.
          const existing = connected.find((a) => a.identity?.hosted_provider === c.provider);
          return (
            <article key={c.provider} className={s.card}>
              <div className={s.cardHead}>
                <h2>{c.label}</h2>
                {existing ? <span className={s.pill}>connected</span> : null}
              </div>
              <p className={s.how}>{c.how}</p>
              {c.caution ? <p className={s.caution}>{c.caution}</p> : null}
              <button
                className="btn primary"
                disabled={busy !== null}
                onClick={() => void connect(c.provider)}
              >
                {busy === c.provider
                  ? "Opening…"
                  : existing
                    ? `Connect another ${c.label}`
                    : `Connect ${c.label}`}
              </button>
            </article>
          );
        })}
      </section>

      <section className={s.list}>
        <h2>Connected</h2>
        {loading ? (
          <p className={s.muted}>Loading…</p>
        ) : loadError && accounts.length === 0 ? (
          // We could not read the list, so we must not assert that it is empty.
          <p className={s.muted}>Could not load your connected accounts — retrying.</p>
        ) : connected.length === 0 ? (
          <Empty title="Nothing connected yet">
            Connect a mailbox above and the tonnage board starts filling from the next message that
            arrives. Nothing is read retroactively until historical import is switched on.
          </Empty>
        ) : (
          <div className={s.tableWrap} role="region" aria-label="Connected accounts" tabIndex={0}>
          <table className={s.table}>
            <caption className={s.caption}>
              Traffic is counted across the whole desk, not per mailbox — messages carry no account
              of their own. Sent and received are both counted.
            </caption>
            <thead>
              <tr>
                <th scope="col">Channel</th>
                <th scope="col">Identity</th>
                <th scope="col">Connected</th>
                <th scope="col">
                  <span aria-hidden="true">Desk traffic</span>
                  <span className={s.srOnly}>Messages recorded across the whole desk, sent and received</span>
                </th>
                <th scope="col">Last message</th>
                <th scope="col"><span className={s.srOnly}>Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {connected.map((a) => (
                <tr key={a.id}>
                  <td>{a.channel}</td>
                  <td className={s.mono}>{accountLabel(a)}</td>
                  <td><Age iso={a.connected_at} /></td>
                  {/* Deliberately the same number in every row, and said so in the
                      caption. A per-account figure would be invented: `messages`
                      has no account column. */}
                  <td>
                    {traffic?.unavailable
                      ? "unknown"
                      : traffic?.messages == null
                        ? "—"
                        : traffic.messages.toLocaleString()}
                  </td>
                  <td>
                    {traffic?.last_received_at ? <Age iso={traffic.last_received_at} /> : "none yet"}
                  </td>
                  <td>
                    <button
                      className="btn quiet"
                      disabled={revoking !== null}
                      aria-label={`Disconnect ${accountLabel(a)}`}
                      onClick={() => void disconnect(a)}
                    >
                      {revoking === a.id ? "Disconnecting…" : "Disconnect"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </section>

      <section className={s.note}>
        <h2>What happens to what you connect</h2>
        <ul>
          <li>
            <strong>Read.</strong> Message text becomes typed evidence — vessel positions, cargoes,
            rates — each linked back to the message it came from. Attachments are not read yet.
          </li>
          <li>
            <strong>Outbound needs a release, and email outbound is live.</strong> A draft sits in the
            log until it is explicitly approved — today by an operator using a machine credential,
            not through any screen in the app — and an hourly worker then sends the approved ones
            from this mailbox. There is no self-serve send in the app yet, so you
            cannot trigger one from here — but connecting an email account is what gives that worker
            a mailbox to send from. WhatsApp and Telegram are read-and-draft only.
            {/* X25.7 — changing what we DO without changing what we PROMISED is
                the failure mode X8 exists to prevent: the tracking disclosure
                ships in the same change as the tracking. */}
            Mail Navore sends on your behalf carries open tracking (a one-pixel
            image that tells us the message was opened) — never link rewriting on
            negotiation mail, and never any pixel in mail you read or forward.
            The switch is per-desk: ask us and we turn it off for yours —
            untracked sends stay possible either way.
          </li>
          <li>
            {/* The canonical sentence, imported rather than paraphrased. This page
                and the participation agreement must never describe the deal
                differently — a consent record is worth nothing if the page that
                led to it said something else. */}
            <strong>What your inbox contributes.</strong> {MARKET_TERMS_SUMMARY} The full embargo
            ladder — what releases immediately, what waits 3 hours, what waits 12 — is in the
            participation agreement you accept before the market view opens.
          </li>
          <li>
            <strong>Historical import is off.</strong> Reading your archive only switches on once
            extraction has been measured against a labelled sample of your own traffic — until then
            Navore reads forward from the moment you connect.
          </li>
        </ul>
      </section>
    </div>
  );
}
