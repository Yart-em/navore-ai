import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getThread, recordOutcome } from "@/lib/chat/store";
import { putRawObject } from "@/lib/r2";
import { classifyDrop, dropText, processDrop, dropMessageBody, DropError, DROP_SUPPORTED } from "@/lib/chat/file-drop";

export const runtime = "nodejs";
export const maxDuration = 120;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// the rate cap keys on the deterministic drop-report marker (dropMessageBody)
// — BOTH the 📎 success and the ⛔ quarantine shapes carry `[file: `, so
// toxic-file spam counts toward the cap too (verify-round N1)
const DROP_MESSAGE_LIKE = "%[file: %";
const DROP_CAP_PER_HOUR = 20;

/**
 * POST /api/chat/threads/[id]/files — the thread file-drop. A broker drops a
 * list onto a thread; it is PROCESSED (injection screen → triage → chunked
 * extraction → evidence), the original lands in R2, a thread message reports
 * what happened, and a file_ingest stage outcome carries the report — so the
 * next ask sees the content in context through every normal lane.
 * Unsupported types are refused with the named list; a quarantined file
 * enters nothing; a processing failure says what partial state exists.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { id: threadId } = await params;
  if (!UUID_RE.test(threadId)) {
    return NextResponse.json({ error: "thread id must be a uuid" }, { status: 400 });
  }
  const thread = await getThread(auth.db, auth.tenantId, threadId);
  if (!thread) return NextResponse.json({ error: "thread not found for this tenant" }, { status: 404 });

  // soft rate cap — a thread takes at most DROP_CAP_PER_HOUR drops/hour; a
  // count failure fails open (soft guard, RLS scopes the blast radius anyway)
  const { count: recentDrops, error: countErr } = await auth.db
    .from("chat_messages")
    .select("id", { count: "exact", head: true })
    .eq("thread_id", threadId)
    .eq("role", "user")
    .like("content", DROP_MESSAGE_LIKE)
    .gte("created_at", new Date(Date.now() - 3_600_000).toISOString());
  if (countErr) {
    console.error(`[file-drop] rate-cap count failed (fail-open): ${countErr.message}`);
  } else if ((recentDrops ?? 0) >= DROP_CAP_PER_HOUR) {
    return NextResponse.json(
      { error: `file-drop rate cap: ${DROP_CAP_PER_HOUR} files per thread per hour — wait and retry` },
      { status: 429 },
    );
  }

  let file: File | null = null;
  try {
    const form = await req.formData();
    const f = form.get("file");
    file = f instanceof File ? f : null;
  } catch {
    return NextResponse.json({ error: "multipart form with a 'file' field required" }, { status: 400 });
  }
  if (!file) return NextResponse.json({ error: "multipart form with a 'file' field required" }, { status: 400 });

  let kind;
  try {
    kind = classifyDrop(file.name, file.type, file.size);
  } catch (e) {
    if (e instanceof DropError) {
      return NextResponse.json({ error: e.message, supported: DROP_SUPPORTED }, { status: 415 });
    }
    throw e;
  }

  const db = supabaseAdmin();
  const buf = Buffer.from(await file.arrayBuffer());
  let text: string, pdfMethod: string | null;
  try {
    ({ text, pdfMethod } = dropText(buf, kind, file.name));
  } catch (e) {
    if (e instanceof DropError) {
      return NextResponse.json({ error: e.message, supported: DROP_SUPPORTED }, { status: 415 });
    }
    throw e;
  }

  // the original rides R2 (verbatim raw — the house rule), metadata + content
  let rawKey: string | null = null;
  try {
    rawKey = await putRawObject(auth.tenantId, {
      channel: "file-drop",
      providerEventId: `${threadId}/${Date.now()}-${file.name}`,
      receivedAt: new Date().toISOString(),
      raw: {
        file_name: file.name, mime: file.type, size: file.size, kind,
        // verbatim bytes for EVERY kind (the house rule) — the decoded text
        // rides alongside for csv/txt so the archive stays greppable (N5)
        content: buf.toString("base64"),
        encoding: "base64",
        ...(kind === "pdf" ? {} : { text }),
      },
    });
  } catch (e) {
    // raw storage failing must not kill the drop — the content is in hand;
    // named in the report, never silent
    console.error(`[file-drop] R2 store failed: ${(e as Error).message}`);
  }

  const messageId = crypto.randomUUID();
  let report;
  try {
    report = await processDrop(db, {
      tenantId: auth.tenantId, fileName: file.name, kind, text, sourceMessageId: messageId, pdfMethod,
    });
  } catch (e) {
    // a mid-pipeline throw (model 500, zod parse) can leave evidence already
    // written against a message that will never land — sweep it, and name
    // the R2 original that stays archived with no ledger pointer (N2)
    await db.from("evidence").delete().eq("source_message_id", messageId);
    return NextResponse.json(
      { error: `processing failed mid-pipeline: ${(e as Error).message} — partial facts were swept` + (rawKey ? ` (the original is archived at ${rawKey} with no ledger pointer)` : "") },
      { status: 502 },
    );
  }

  // the thread message: the desk's drop, with the deterministic report body
  const { error: msgErr } = await db.from("chat_messages").insert({
    id: messageId,
    tenant_id: auth.tenantId,
    thread_id: threadId,
    role: "user",
    content: dropMessageBody(report) + (rawKey ? "" : " (original not archived — R2 store failed, named)"),
  });
  if (msgErr) {
    // evidence rows were already written against the pre-generated messageId
    // and carry no FK — without this sweep they would dangle at a message
    // that never landed
    await db.from("evidence").delete().eq("source_message_id", messageId);
    return NextResponse.json({ error: `thread message write failed: ${msgErr.message}` }, { status: 500 });
  }

  const outcome = await recordOutcome(db, {
    tenant_id: auth.tenantId,
    thread_id: threadId,
    kind: "file_ingest",
    payload: { ...report, raw_key: rawKey, mime: file.type, size: file.size } as unknown as Record<string, unknown>,
  });
  // the message cites its processing report
  await db.from("chat_messages").update({ outcome_ids: [outcome.id] }).eq("id", messageId);

  return NextResponse.json({
    status: report.quarantined ? "quarantined" : "ok",
    message_id: messageId,
    outcome_id: outcome.id,
    ...report,
  });
}
