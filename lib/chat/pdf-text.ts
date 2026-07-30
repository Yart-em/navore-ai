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
      const oct = s.slice(i, i + 2).match(/^[0-7]{1,2}/);
      if (oct) { out += String.fromCharCode(parseInt(n + oct[0], 8)); i += oct[0].length; }
      else out += n;
    } else if (n === "n") out += "\n";
    else if (n === "r") out += "\r";
    else if (n === "t") out += "\t";
    else if (n === "b") out += "\b";
    else if (n === "f") out += "\f";
    else if (n === "(") out += "(";
    else if (n === ")") out += ")";
    else if (n === "\\") out += "\\";
    // a bare backslash-newline is a line continuation: swallowed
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

const STREAM_RE = /stream\r?\n([\s\S]*?)endstream/g;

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
    const chunk: string[] = [];
    // [ (a)(b) ] TJ arrays · (text) Tj singles · (text) ' quote operators —
    // the FULL match goes to literalStrings (it owns paren extraction)
    const opRe = /\[[^\]]*\]\s*TJ|\((?:\\.|[^()\\]|\([^()]*\))*\)\s*Tj|\((?:\\.|[^()\\])*\)\s*'/g;
    for (const seg of content.matchAll(opRe)) {
      for (const lit of literalStrings(seg[0])) chunk.push(unescapePdfString(lit));
      chunk.push(" ");
    }
    const t = chunk.join("").replace(/[ \t]+/g, " ").trim();
    if (t.length > 3) { parts.push(t); streams++; }
  }
  if (streams === 0) return null;
  const text = parts.join("\n").replace(/\n{3,}/g, "\n\n");
  return { text, method: "flate_tj", streams_read: streams };
}
