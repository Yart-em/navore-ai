/**
 * Minimal branded PDF writer — no dependencies (SOW F12 client-facing artifacts).
 * PDF 1.4, Helvetica family, absolute-positioned text and rules. Enough for a
 * clean one-page desk artifact; anything heavier belongs to a renderer later.
 */

export interface PdfText {
  x: number;
  y: number;
  text: string;
  size?: number;
  font?: "regular" | "bold" | "italic";
  /** 0..1 grayscale. */
  gray?: number;
  /** [r,g,b] 0..1 — overrides gray. */
  rgb?: [number, number, number];
}

export interface PdfRule {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  width?: number;
  gray?: number;
}

const PAGE_W = 595.28; // A4
const PAGE_H = 841.89;

function esc(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/** WinAnsi-safe: replace characters outside the base encoding with ASCII. */
function winAnsi(s: string): string {
  return s
    .replace(/[−–]/g, "-")
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/→/g, "->")
    .replace(/·/g, "-")
    .replace(/€/g, "EUR")
    .replace(/…/g, "...")
    .replace(/[^\x20-\x7E]/g, "");
}

export function renderPdf(texts: PdfText[], rules: PdfRule[] = []): Uint8Array {
  const content: string[] = [];
  for (const r of rules) {
    const g = (r.gray ?? 0.8).toFixed(3);
    content.push(`${g} G ${(r.width ?? 0.7).toFixed(2)} w ${r.x1.toFixed(2)} ${(PAGE_H - r.y1).toFixed(2)} m ${r.x2.toFixed(2)} ${(PAGE_H - r.y2).toFixed(2)} l S`);
  }
  for (const t of texts) {
    const font = t.font === "bold" ? "F2" : t.font === "italic" ? "F3" : "F1";
    const size = t.size ?? 9;
    const color = t.rgb ? `${t.rgb.map((c) => c.toFixed(3)).join(" ")} rg` : `${(t.gray ?? 0).toFixed(3)} g`;
    content.push(`BT /${font} ${size.toFixed(1)} Tf ${color} ${t.x.toFixed(2)} ${(PAGE_H - t.y).toFixed(2)} Td (${esc(winAnsi(t.text))}) Tj ET`);
  }
  const stream = content.join("\n");

  const objects: string[] = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Kids [3 0 R] /Count 1 >>";
  objects[3] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R >> >> /Contents 7 0 R >>`;
  objects[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  objects[5] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>";
  objects[6] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique >>";
  objects[7] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (let i = 1; i <= 7; i++) {
    offsets[i] = pdf.length;
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefAt = pdf.length;
  pdf += `xref\n0 8\n0000000000 65535 f \n`;
  for (let i = 1; i <= 7; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

/** Greedy word wrap to a max width in points at a given size (approx metrics). */
export function wrap(text: string, size: number, maxWidth: number): string[] {
  const approx = (s: string) => s.length * size * 0.52;
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (approx(next) > maxWidth && cur) {
      lines.push(cur);
      cur = w;
    } else {
      cur = next;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

export const A4 = { W: PAGE_W, H: PAGE_H, MARGIN: 42 };

/** Approximate text width in points (Helvetica average advance ≈ 0.52 em). */
export function textWidth(s: string, size: number): number {
  return s.length * size * 0.52;
}

/** Right-aligned PdfText: x is the RIGHT edge. */
export function rightText(xRight: number, y: number, text: string, opts?: Omit<PdfText, "x" | "y" | "text">): PdfText {
  return { x: xRight - textWidth(text, opts?.size ?? 9), y, text, ...opts };
}
