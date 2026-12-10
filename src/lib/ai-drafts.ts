import { eq, params, type SupabaseRestClient } from "./supabase.js";
import type { AiDraftMode } from "./ai-assistant.js";

/**
 * Server-held drafts. The model's output is stored here, not returned as the
 * thing to write: `apply` takes a draft id and reads the blocks back, so a
 * client cannot swap in its own content after the moderator has seen a preview.
 */

export type AiDraftRow = {
  id: string;
  member_id: string;
  member_name: string;
  instruction: string;
  page_id: string | null;
  parent_id: string | null;
  mode: AiDraftMode;
  title: string | null;
  path: unknown;
  blocks: unknown;
  operations: unknown;
  page_updated_at: string | null;
  summary: string;
  warnings: unknown;
  model: string | null;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
};

export type CreateAiDraftInput = {
  memberId: string;
  memberName: string;
  instruction: string;
  pageId: string | null;
  parentId: string | null;
  mode: AiDraftMode;
  title: string | null;
  /** Page titles to create, top down, when the target does not exist yet. */
  path: string[];
  blocks: unknown;
  operations: unknown;
  pageUpdatedAt: string | null;
  summary: string;
  warnings: string[];
  model: string;
  ttlSeconds: number;
};

export async function createAiDraft(db: SupabaseRestClient, input: CreateAiDraftInput): Promise<AiDraftRow> {
  const expiresAt = new Date(Date.now() + input.ttlSeconds * 1000).toISOString();
  const rows = await db.insert<AiDraftRow>("ai_drafts", {
    member_id: input.memberId,
    member_name: input.memberName,
    instruction: input.instruction,
    page_id: input.pageId,
    parent_id: input.parentId,
    mode: input.mode,
    title: input.title,
    path: input.path,
    blocks: input.blocks,
    operations: input.operations,
    page_updated_at: input.pageUpdatedAt,
    summary: input.summary,
    warnings: input.warnings,
    model: input.model,
    expires_at: expiresAt
  });
  if (!rows[0]) throw new Error("AI draft insert returned no row");
  return rows[0];
}

/** A draft belongs to the member who asked for it; anyone else gets null. */
export async function getAiDraft(
  db: SupabaseRestClient,
  id: string,
  memberId: string
): Promise<AiDraftRow | null> {
  const rows = await db.select<AiDraftRow>("ai_drafts", params(eq("id", id), eq("member_id", memberId)));
  return rows[0] ?? null;
}

export function isDraftExpired(row: AiDraftRow, now = Date.now()): boolean {
  const expires = new Date(row.expires_at).getTime();
  return !Number.isFinite(expires) || expires <= now;
}

export async function consumeAiDraft(db: SupabaseRestClient, id: string): Promise<void> {
  await db.update<AiDraftRow>(
    "ai_drafts",
    { consumed_at: new Date().toISOString() },
    params(eq("id", id))
  );
}
