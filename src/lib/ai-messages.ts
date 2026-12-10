import { eq, inList, limit, order, params, type SupabaseRestClient } from "./supabase.js";

// The assistant's conversation, kept in `ai_messages`. The model is stateless:
// every request carries the recent turns, so what the moderator sees on screen
// and what the model is told are the same list — and it survives a refresh.

/** Messages returned to the browser: enough to scroll back, not a whole archive. */
export const AI_HISTORY_LIMIT = 100;

/** Rows kept per member. Older ones are dropped as new ones arrive. */
export const AI_HISTORY_KEEP = 200;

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
 * Store one turn: what the moderator asked and what came back. Both rows are
 * written together so a half-exchange can never be replayed to the model.
 */
export async function recordAiExchange(
  db: SupabaseRestClient,
  input: {
    memberId: string;
    instruction: string;
    reply: string;
    summary?: string | null;
    pageId?: string | null;
    draftId?: string | null;
  }
): Promise<void> {
  const instruction = input.instruction.trim().slice(0, 4000);
  const reply = input.reply.trim().slice(0, 4000);
  if (!instruction || !reply) return;

  await db.insert("ai_messages", [
    { member_id: input.memberId, role: "user", content: instruction },
    {
      member_id: input.memberId,
      role: "assistant",
      content: reply,
      summary: input.summary?.trim() || null,
      page_id: input.pageId ?? null,
      draft_id: input.draftId ?? null
    }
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
