import { inflateSync } from "node:zlib";

/**
 * Minimal PDF text extraction for the file-drop lane (Artem's thread drop).
 * No dependency: broker recaps/lists are overwhelmingly GENERATED PDFs with a
 * real text layer — flate streams + Tj/TJ operators. A scanned or encrypted
 * PDF yields no text layer and this reports exactly that (the caller degrades
 * loudly with the named reason, never a silent empty).
 *
 * What this deliberately does NOT do: CMaps for non-Latin encodings (a Cyrillic
 * CP-recap would garble — a named limitation, the OCR lane's job), object
 * streams beyond plain flate, image rendering.
 */

/** Unescape a PDF literal string: octal codes, backslash escapes, balanced parens. */
function unescapePdfString(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== "\\") { out += c; continue; }
    const n = s[++i];
    if (n == null) break;
    if (/[0-7]/.test(n)) {
      // up to TWO more octal digits AFTER the first — the first is `n` itself
      const rest = s.slice(i + 1, i + 3).match(/^[0-7]{1,2}/);
      if (rest) {
        out += String.fromCharCode(parseInt(n + rest[0], 8));
        i += rest[0].length;
      } else {
        out += String.fromCharCode(parseInt(n, 8));
      }
    } else if (n === "n") out += "\n";
    else if (n === "r") out += "\r";
    else if (n === "t") out += "\t";
    else if (n === "b") out += "\b";
    else if (n === "f") out += "\f";
    else if (n === "(") out += "(";
    else if (n === ")") out += ")";
    else if (n === "\\") out += "\\";
    else if (n === "\n" || n === "\r") { /* a bare backslash-newline is a line continuation: swallowed */ }
    else out += n; // spec: backslash before any other char yields that char (\] → ])
  }
  return out;
}

/** Extract ( … ) groups honoring escapes and one level of nesting. */
function literalStrings(s: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "(") continue;
    let depth = 1, cur = "";
    i++;
    while (i < s.length && depth > 0) {
      const c = s[i];
      if (c === "\\") { cur += c + (s[i + 1] ?? ""); i += 2; continue; }
      if (c === "(") { depth++; cur += c; }
      else if (c === ")") { depth--; if (depth > 0) cur += c; }
      else cur += c;
      i++;
    }
    if (depth === 0) out.push(cur);
  }
  return out;
}

// the stream data ends at EOL + endstream — a bare "endstream" INSIDE the
// content (a sentence about endstream, or deflate bytes with the sequence)
// must not truncate the capture; bare-CR delimiters are spec-legal on BOTH
// ends (\r\n is tried first so a CRLF terminator never splits)
const STREAM_RE = /stream(?:\r\n|\r|\n)([\s\S]*?)(?:\r\n|\r|\n)endstream/g;

export interface PdfTextResult {
  text: string;
  /** how the text was obtained — the caller names the lane */
  method: "flate_tj" | "raw_tj";
  streams_read: number;
}

/**
 * Extract the text layer of a generated PDF, or null when none is readable
 * (scanned image, encrypted, or an encoding this lane does not cover).
 */
export function extractPdfText(buf: Buffer): PdfTextResult | null {
  const head = buf.slice(0, 1024).toString("latin1");
  if (!head.startsWith("%PDF")) return null;
  if (/^\/Encrypt\b/m.test(buf.toString("latin1", 0, Math.min(buf.length, 65_536)))) return null;

  const parts: string[] = [];
  let streams = 0;
  let sawFlate = false;
  for (const m of buf.toString("latin1").matchAll(STREAM_RE)) {
    let data = Buffer.from(m[1], "latin1");
    let method: PdfTextResult["method"] = "raw_tj";
    try {
      data = inflateSync(data);
      method = "flate_tj";
    } catch {
      // not a flate stream — image or raw; try the raw content for Tj ops anyway
    }
    const content = data.toString("latin1");
    if (!/Tj|TJ|'|"/.test(content)) continue;
    // one op ≈ one line in generated docs — join with \n so a 200-line
    // position list stays a list (chunkText is line-bounded; a mega-line
    // defeats it). TJ arrays are parsed paren-aware (a ] inside a string is
    // not the array's end); ' and " quote operators are line-shows. The
    // escaped-pair matcher is `\\[\s\S]` (not `\\.`) so a backslash-EOL — the
    // spec's line-continuation — matches without needing the /s flag (the
    // tsconfig target predates es2018); without it a wrapped string loses
    // the whole op.
    const opRe = /\[(?:\\[\s\S]|[^\[\]\\]|\((?:\\[\s\S]|[^()\\])*\))*\]\s*TJ|\((?:\\[\s\S]|[^()\\]|\([^()]*\))*\)\s*Tj|\((?:\\[\s\S]|[^()\\]|\([^()]*\))*\)\s*'|\((?:\\[\s\S]|[^()\\]|\([^()]*\))*\)\s*"/g;
    const lines: string[] = [];
    for (const seg of content.matchAll(opRe)) {
      const parts = literalStrings(seg[0]).map(unescapePdfString);
      const line = parts.join("").replace(/[ \t]+/g, " ").trim();
      if (line) lines.push(line);
    }
    const t = lines.join("\n").trim();
    if (t.length > 3) { parts.push(t); streams++; if (method === "flate_tj") sawFlate = true; }
  }
  if (streams === 0) return null;
  const text = parts.join("\n").replace(/\n{3,}/g, "\n\n");
  return { text, method: sawFlate ? "flate_tj" : "raw_tj", streams_read: streams };
}
