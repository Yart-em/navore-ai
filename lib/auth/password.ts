/**
 * Password policy, as a pure function.
 *
 * Pure and shared on purpose: the sign-up form, the change-password form and
 * the tests all read the SAME rules. A policy duplicated between a form and a
 * validator drifts, and the direction it drifts is always "the form is stricter
 * than the check", which teaches users a rule the system does not actually
 * hold.
 *
 * The shape follows what the reference flows do (Manus, Grammarly, Skiff,
 * Tango): show the requirements as a live checklist while typing, rather than
 * rejecting after submit with one sentence. So this returns EVERY rule with its
 * state, not a single boolean — the caller renders the list.
 *
 * ── On the rules themselves ──────────────────────────────────────────────
 *
 * NIST SP 800-63B is the reference, and it is deliberately unfashionable:
 * length beats composition. No "must contain a symbol" rule here, because that
 * demonstrably produces `Password1!` — a password that satisfies every
 * composition rule and is on every cracking list. Length, a blocklist of the
 * obvious, and no arbitrary ceiling is the guidance.
 */

/** Minimum length. 12, not 8: 8 is inside commodity GPU brute-force range. */
export const MIN_PASSWORD_LENGTH = 12;

/**
 * Maximum length, in BYTES, and the one rule here that is not about guessing.
 *
 * Supabase hashes with bcrypt, and bcrypt silently truncates at 72 BYTES. A
 * 100-character passphrase is therefore not a 100-character passphrase — every
 * byte past 72 is ignored, so two different passwords sharing a 72-byte prefix
 * both open the account. Left unchecked it is also a support nightmare: the
 * user's manager stores the full string, bcrypt compares the prefix, and
 * everything works until the day something re-encodes it.
 *
 * BYTES, not characters, because the truncation is on the encoded form: "é" is
 * two bytes, an emoji is four. A 40-character password can exceed 72 bytes.
 */
export const MAX_PASSWORD_BYTES = 72;

/**
 * The obvious ones, lowercased. Deliberately SHORT.
 *
 * This is not a breach corpus and must not pretend to be — a real
 * have-i-been-pwned k-anonymity check is the right tool and belongs server
 * side. What this catches is the password someone types to get past a form
 * they resent, which is a different and very common failure.
 */
const BLOCKLIST = new Set([
  "password", "passw0rd", "password1", "password123", "passwordpassword",
  "123456789012", "1234567890123", "qwertyuiop12", "letmein12345",
  "iloveyou1234", "administrator", "welcome12345", "navore123456",
  "changeme1234", "trustno1trustno1", "qwerty123456", "abc123456789",
]);

export interface PasswordRule {
  id: string;
  /** Shown to the user, as a requirement — phrased as the goal, not the failure. */
  label: string;
  ok: boolean;
}

export interface PasswordCheck {
  ok: boolean;
  rules: PasswordRule[];
  /** The first unmet rule's label, for a single-line summary. */
  firstProblem: string | null;
}

/** UTF-8 byte length — what bcrypt actually counts. */
export function passwordBytes(password: string): number {
  return new TextEncoder().encode(password).length;
}

/**
 * Check a password against the policy.
 *
 * `email` is optional and only used for the "not your email" rule — a password
 * equal to the account it protects is a single point of failure, and it is one
 * of the most common choices when a form demands one.
 */
export function checkPassword(password: string, email?: string | null): PasswordCheck {
  const pw = password ?? "";
  const bytes = passwordBytes(pw);
  const local = (email ?? "").trim().toLowerCase().split("@")[0] ?? "";

  const rules: PasswordRule[] = [
    {
      id: "length",
      label: `At least ${MIN_PASSWORD_LENGTH} characters`,
      ok: pw.length >= MIN_PASSWORD_LENGTH,
    },
    {
      id: "bytes",
      // Phrased in characters because bytes are not a thing users think in.
      // The rule is on bytes; the explanation is in the docstring above.
      label: `Not longer than ${MAX_PASSWORD_BYTES} bytes (about ${MAX_PASSWORD_BYTES} characters)`,
      ok: bytes > 0 && bytes <= MAX_PASSWORD_BYTES,
    },
    {
      id: "not-blank",
      // A password of spaces passes a naive length check. Supabase would store
      // it, and the user would then have to reproduce invisible characters.
      label: "Not only spaces",
      ok: pw.trim().length > 0,
    },
    {
      id: "not-common",
      label: "Not a commonly used password",
      ok: !BLOCKLIST.has(pw.toLowerCase()),
    },
    {
      id: "not-email",
      label: "Different from your email address",
      /*
       * Five characters, not three. At three this is a substring test against
       * a fragment, and it rejected ordinary passphrases for reasons it would
       * not explain: `ops@…` refused "chops-and-changes", `art@…` refused
       * "laycan-charterparty" and "quarterly-tonnage-list", `man@…` refused
       * "management-review". In this domain "chart", "charter" and "cargo" are
       * exactly what people reach for, and the message only says "different
       * from your email address" — leaving them to guess which fragment
       * offends.
       *
       * What the rule is actually for is the password that IS the account name.
       * Five characters keeps that and drops the false positives.
       */
      ok: local.length < 5 || !pw.toLowerCase().includes(local),
    },
  ];

  const firstUnmet = rules.find((r) => !r.ok) ?? null;
  return { ok: rules.every((r) => r.ok), rules, firstProblem: firstUnmet?.label ?? null };
}

/**
 * A desk name we are willing to store, or null.
 *
 * Untrusted input on a service-role write path, so it is constrained here
 * rather than at the call site: control characters stripped (a name with a
 * newline in it breaks every log line and CSV export that ever touches it),
 * collapsed whitespace, and a hard cap. Returns null for "nothing usable",
 * which the caller turns into a default rather than storing an empty string.
 */
export function cleanDeskName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    // C0 and DEL, plus the C1 block — the same reasoning as the newline: a name
    // with these in it breaks every log line, CSV and ops roster it touches.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    /*
     * Zero-width and bidi controls. U+200B..U+200D and U+FEFF are INVISIBLE, so
     * a name made only of them passed the non-empty check and stored as a
     * "name" nobody can see or type. U+202A..U+202E are bidi overrides: a
     * single U+202E reverses the rendering of every line it appears in, so one
     * desk name could scramble an entire ops roster.
     */
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  /*
   * Cut by CODE POINT, not by UTF-16 unit. `.slice(80)` splits a surrogate
   * pair, and the lone half degrades to U+FFFD by the time it is stored — the
   * name comes back with a replacement character the user never typed.
   */
  const capped = [...cleaned].slice(0, 80).join("");
  return capped.length ? capped : null;
}

/**
 * The desk name to use when the user gave none.
 *
 * Their email domain, which is nearly always the firm — "oldendorff.com"
 * becomes "Oldendorff". Better than "My desk" because it is the name they will
 * recognise in a list, and it costs nothing to derive.
 */
export function deskNameFromEmail(email: string | null | undefined): string {
  const domain = (email ?? "").split("@")[1]?.trim().toLowerCase() ?? "";
  const label = domain.split(".")[0] ?? "";
  // Public mailbox providers say nothing about the firm; do not pretend.
  const GENERIC = new Set(["gmail", "outlook", "hotmail", "yahoo", "icloud", "proton", "protonmail", "gmx", "mail", "me", "live", "msn", "aol", "yandex", "qq", "163"]);
  if (!label || GENERIC.has(label)) return "My desk";
  return label.charAt(0).toUpperCase() + label.slice(1);
}
