import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { invoiceBalance } from "@/lib/billing/ledger";
import { buildInvoicePdf, type InvoiceLine } from "@/lib/pdf/invoice-pdf";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * GET /api/billing/invoice/pdf?invoice_ref=&tenant_id= — the branded
 * commission invoice document from the ledger (SOW F13). Every figure comes
 * from commission_ledger; nothing is re-derived for the document.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const invoiceRef = req.nextUrl.searchParams.get("invoice_ref");
  const tenantId = req.nextUrl.searchParams.get("tenant_id");
  if (!invoiceRef || !tenantId) {
    return NextResponse.json({ error: "invoice_ref + tenant_id required" }, { status: 400 });
  }

  const db = supabaseAdmin();
  const { data: rows, error } = await db
    .from("commission_ledger")
    .select("kind, amount_usd, invoice_ref, basis, fixture_id, meta, created_at")
    .eq("tenant_id", tenantId)
    .eq("invoice_ref", invoiceRef);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!rows?.length) return NextResponse.json({ error: "invoice not found" }, { status: 404 });

  const invoiceRow = rows.find((r) => r.kind === "invoice");
  if (!invoiceRow) return NextResponse.json({ error: "no invoice row for that ref" }, { status: 404 });
  const accrualIds = ((invoiceRow as { meta?: { accrual_ids?: string[] } }).meta?.accrual_ids ?? []) as string[];
  const { data: accruals } = await db
    .from("commission_ledger")
    .select("id, amount_usd, basis, fixture_id")
    .in("id", accrualIds);

  const lines: InvoiceLine[] = (accruals ?? []).map((a) => {
    const basis = (a.basis ?? {}) as { freight_usd?: number; brokerage_pct?: number; fixture_ref?: string };
    return {
      label: `fixture ${String(a.fixture_id ?? basis.fixture_ref ?? a.id).slice(0, 8)}…`,
      freight_usd: basis.freight_usd ?? null,
      brokerage_pct: basis.brokerage_pct ?? null,
      amount_usd: a.amount_usd as number,
    };
  });
  const bal = invoiceBalance(rows as never, invoiceRef);

  const pdf = buildInvoicePdf({
    invoice_ref: invoiceRef,
    date: String(invoiceRow.created_at).slice(0, 10),
    lines,
    total_usd: bal.invoiced,
    paid_usd: bal.paid,
    credited_usd: bal.credited,
    outstanding_usd: bal.outstanding,
  });
  return new NextResponse(Buffer.from(pdf), {
    headers: { "content-type": "application/pdf", "content-disposition": `inline; filename="navore-${invoiceRef}.pdf"`, "cache-control": "no-store" },
  });
}
