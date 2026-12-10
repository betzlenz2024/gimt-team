import { eq, inList, limit, order, params, type SupabaseRestClient } from "./supabase.js";

// The reports the assistant wrote, kept in `ai_messages`. Not the conversation:
// questions like "alin ang wala pang report" and the answers to them are not
// logged, because the log has to answer one thing later — what was written, and
// on whose instruction. Chit-chat would bury that and grow without limit.

/** Messages returned to the browser: enough to scroll back, not a whole archive. */
export const AI_HISTORY_LIMIT = 100;

/** Rows kept per member. Older ones are dropped as new ones arrive. */
export const AI_HISTORY_KEEP = 200;

/** A report longer than this is logged truncated; the page keeps the full text. */
export const AI_REPORT_TEXT_LIMIT = 60000;

export type StoredAiMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  summary: string | null;
  page_id: string | null;
  draft_id: string | null;
  created_at: string;
};

/** The conversation so far, oldest first. */
export async function listAiMessages(
  db: SupabaseRestClient,
  memberId: string,
  count = AI_HISTORY_LIMIT
): Promise<StoredAiMessage[]> {
  const rows = await db.select<StoredAiMessage>("ai_messages", params(
    ["select", "id,role,content,summary,page_id,draft_id,created_at"],
    eq("member_id", memberId),
    order("created_at", false),
    limit(count)
  ));
  return rows.reverse();
}

/**
 * Log one report: the instruction that asked for it and the report itself, as
 * text. Both rows are written together so a half-exchange is never replayed to
 * the model.
 */
export async function recordAiReport(
  db: SupabaseRestClient,
  input: {
    memberId: string;
    instruction: string;
    /** The report as plain text — what was actually drafted, not a reply about it. */
    report: string;
    summary?: string | null;
    pageId?: string | null;
    draftId?: string | null;
  }
): Promise<void> {
  const instruction = input.instruction.trim().slice(0, 4000);
  const report = input.report.trim().slice(0, AI_REPORT_TEXT_LIMIT);
  if (!instruction || !report) return;

  // PostgREST refuses a bulk insert whose rows do not share the same keys
  // (PGRST102), so both rows carry every column, null where it does not apply.
  const row = {
    member_id: input.memberId,
    summary: input.summary?.trim() || null,
    page_id: input.pageId ?? null,
    draft_id: input.draftId ?? null
  };
  await db.insert("ai_messages", [
    { ...row, role: "user", content: instruction },
    { ...row, role: "assistant", content: report }
  ]);

  await pruneAiMessages(db, input.memberId);
}

/** Drop everything past the keep limit, oldest first. */
async function pruneAiMessages(db: SupabaseRestClient, memberId: string): Promise<void> {
  const rows = await db.select<{ id: string }>("ai_messages", params(
    ["select", "id"],
    eq("member_id", memberId),
    order("created_at", false),
    limit(AI_HISTORY_KEEP + 50)
  ));
  const stale = rows.slice(AI_HISTORY_KEEP).map((row) => row.id);
  if (stale.length === 0) return;
  await db.delete("ai_messages", params(inList("id", stale)));
}

export async function clearAiMessages(db: SupabaseRestClient, memberId: string): Promise<void> {
  await db.delete("ai_messages", params(eq("member_id", memberId)));
}
