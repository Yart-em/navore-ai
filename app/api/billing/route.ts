import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { accrueCommission, applyCredit, buildInvoice, invoiceBalance } from "@/lib/billing/ledger";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * /api/billing — commission ledger (SOW F13). Deterministic, append-only.
 *   POST {action:"accrue", tenant_id, fixture_id}      — accrue from a fixture
 *   POST {action:"invoice", tenant_id, accrual_ids}    — group into an invoice
 *   POST {action:"pay", tenant_id, invoice_ref, amount}
 *   POST {action:"credit", tenant_id, amount}          — Phase B: subscription fees credit open invoices
 *   GET  ?tenant_id=&invoice_ref=                      — balance
 * Secret-gated (same convention as the other engine routes).
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const Body = z.object({
    tenant_id: z.string().uuid(),
    action: z.enum(["accrue", "invoice", "pay", "credit"]),
    fixture_id: z.string().uuid().optional(),
    freight_usd: z.number().positive().optional(),
    brokerage_pct: z.number().positive().optional(),
    accrual_ids: z.array(z.string().uuid()).optional(),
    invoice_ref: z.string().optional(),
    amount: z.number().positive().optional(),
  });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid input" }, { status: 400 });
  const b = parsed.data;
  const db = supabaseAdmin();

  try {
    if (b.action === "accrue") {
      const row = accrueCommission({ id: b.fixture_id!, freight_usd: b.freight_usd, brokerage_pct: b.brokerage_pct });
      if (!row) return NextResponse.json({ error: "no commission basis (freight × brokerage) — never invented" }, { status: 400 });
      const { error } = await db.from("commission_ledger").insert({ tenant_id: b.tenant_id, ...row });
      if (error) throw new Error(error.message);
      await appendAuditLog(db, "billing:accrue", { tenant_id: b.tenant_id, ...row });
      return NextResponse.json({ status: "ok", accrual: row });
    }

    if (b.action === "invoice") {
      const { data: accruals, error } = await db
        .from("commission_ledger")
        .select("id, amount_usd")
        .eq("tenant_id", b.tenant_id)
        .eq("kind", "accrual")
        .eq("status", "posted")
        .in("id", b.accrual_ids ?? []);
      if (error) throw new Error(error.message);
      if (!accruals?.length) return NextResponse.json({ error: "no posted accruals to invoice" }, { status: 400 });
      const ref = `INV-${Date.now().toString(36).toUpperCase()}`;
      const invoice = buildInvoice(accruals as { id: string; amount_usd: number }[], ref);
      const { error: invErr } = await db.from("commission_ledger").insert({ tenant_id: b.tenant_id, ...invoice });
      if (invErr) throw new Error(invErr.message);
      const { error: linkErr } = await db.from("commission_ledger").update({ status: "invoiced", invoice_ref: ref }).in("id", b.accrual_ids ?? []);
      if (linkErr) throw new Error(linkErr.message);
      await appendAuditLog(db, "billing:invoice", { tenant_id: b.tenant_id, invoice_ref: ref, total: invoice.amount_usd, accruals: accruals.length });
      return NextResponse.json({ status: "ok", invoice_ref: ref, total_usd: invoice.amount_usd });
    }

    if (b.action === "pay") {
      const { error } = await db.from("commission_ledger").insert({
        tenant_id: b.tenant_id, kind: "payment", amount_usd: b.amount, invoice_ref: b.invoice_ref,
      });
      if (error) throw new Error(error.message);
      await appendAuditLog(db, "billing:pay", { tenant_id: b.tenant_id, invoice_ref: b.invoice_ref, amount: b.amount });
      return NextResponse.json({ status: "ok" });
    }

    // credit: Phase B — subscription fees deduct from open invoices, oldest first
    const { data: rows, error } = await db
      .from("commission_ledger")
      .select("kind, amount_usd, invoice_ref")
      .eq("tenant_id", b.tenant_id)
      .not("invoice_ref", "is", null);
    if (error) throw new Error(error.message);
    const refs = [...new Set((rows ?? []).map((r) => r.invoice_ref as string))];
    const balances = refs.map((ref) => invoiceBalance(rows as never, ref));
    const applications = applyCredit(b.amount!, balances);
    for (const app of applications) {
      const { error: crErr } = await db.from("commission_ledger").insert({
        tenant_id: b.tenant_id, kind: "credit", amount_usd: app.applied, invoice_ref: app.invoice_ref,
        meta: { source: "subscription_fee_credit" },
      });
      if (crErr) throw new Error(crErr.message);
    }
    await appendAuditLog(db, "billing:credit", { tenant_id: b.tenant_id, amount: b.amount, applications });
    return NextResponse.json({ status: "ok", applications });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const tenantId = req.nextUrl.searchParams.get("tenant_id");
  const invoiceRef = req.nextUrl.searchParams.get("invoice_ref");
  if (!tenantId) return NextResponse.json({ error: "tenant_id required" }, { status: 400 });
  const db = supabaseAdmin();
  const { data: rows, error } = await db.from("commission_ledger").select("kind, amount_usd, invoice_ref").eq("tenant_id", tenantId);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (invoiceRef) {
    return NextResponse.json(invoiceBalance(rows as never, invoiceRef));
  }
  const refs = [...new Set((rows ?? []).map((r) => r.invoice_ref as string))];
  const balances = refs.map((ref) => invoiceBalance(rows as never, ref));
  const accrued = (rows ?? []).filter((r) => r.kind === "accrual").reduce((a, r) => a + (r.amount_usd as number), 0);
  return NextResponse.json({ invoices: balances, accrued_posted: Math.round(accrued * 100) / 100 });
}
