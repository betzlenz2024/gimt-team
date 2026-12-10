import { optionalEnv } from "./config.js";
import { fetchWithRetry } from "./http.js";
import { sanitizeBlocks } from "./pages.js";
import { blockIds, type BlockOperation } from "./page-blocks.js";
import type { Page, PageBlock } from "./supabase.js";

/**
 * The reporting assistant: a moderator writes what happened, the model turns it
 * into page content (blocks, or edits to existing blocks), and the server keeps
 * that draft until the same moderator confirms it. The model never writes to a
 * page directly, and the client never sends the content that gets stored —
 * `apply` reads it back from the draft row, so nothing can be written that the
 * moderator did not see in the preview.
 */

export type AiDraftMode = "replace" | "append" | "create" | "patch";

export type AiDraftPayload = {
  mode: AiDraftMode;
  targetPageId: string | null;
  newPageParentId: string | null;
  title: string | null;
  blocks: PageBlock[];
  operations: BlockOperation[];
  summary: string;
  questions: string[];
};

/** A page the moderator may write to, offered to the model by id. */
export type PageCandidate = { id: string; title: string; path: string };

export type DraftTarget = { pageId: string | null; parentId: string | null; mode: AiDraftMode };

export class AiAssistantError extends Error {}

/** Drafts are single-use and short-lived: a stale preview must not be applied. */
export const AI_DRAFT_TTL_SECONDS = 3600;
export const AI_MAX_INSTRUCTION_LENGTH = 6000;

const DEFAULT_MODEL = "gpt-4o-mini";
const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const MAX_SUMMARY_LENGTH = 300;
const MAX_QUESTIONS = 5;
const MAX_CONTEXT_LENGTH = 6000;
const MAX_OUTLINE_BLOCKS = 120;
const MAX_OUTLINE_TEXT = 240;
const MAX_OPERATIONS = 40;
const REQUEST_TIMEOUT_MS = 60000;

export function getAiApiKey(): string | undefined {
  return optionalEnv("OPENAI_API_KEY") || optionalEnv("AI_API_KEY");
}

export function isAiConfigured(): boolean {
  return Boolean(getAiApiKey());
}

export function getAiModel(): string {
  return optionalEnv("AI_MODEL") || DEFAULT_MODEL;
}

function getAiBaseUrl(): string {
  return (optionalEnv("AI_BASE_URL") || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

/**
 * Only these members may drive the assistant. Defaults to `betz` so the feature
 * works out of the box; widen it with a comma-separated AI_ASSISTANT_ADMINS.
 */
export function getAiAdminMemberIds(): string[] {
  const raw = optionalEnv("AI_ASSISTANT_ADMINS") || "betz";
  return raw
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

export function isAiAdmin(memberId: string | null | undefined): boolean {
  if (!memberId) return false;
  return getAiAdminMemberIds().includes(String(memberId).trim().toLowerCase());
}

export function buildAiSystemPrompt(): string {
  return [
    "You are the reporting assistant for the GIMT / KwentoFi community team.",
    "You turn a moderator's plain-language instruction into content for a team page.",
    "",
    "Return ONLY a JSON object. No markdown, no code fences, no commentary.",
    "",
    "Schema:",
    '{"mode":"create|replace|append|patch","targetPageId":string|null,"newPageParentId":string|null,',
    ' "title":string|null,"blocks":[],"operations":[],"summary":string,"questions":[]}',
    "",
    "Blocks:",
    '{"type":"heading","level":2,"text":"..."}',
    '{"type":"paragraph","text":"..."}',
    '{"type":"table","header":true,"rows":[["Metric","Value"],["Total claims","6710"]]}',
    "",
    "Operations (mode \"patch\" only), each referring to a block id from the page outline:",
    '{"op":"update","id":"<block id>","text":"new text"}',
    '{"op":"delete","id":"<block id>"}',
    '{"op":"insert_after","id":"<block id>","blocks":[...]}',
    "",
    "Choosing a page:",
    "- If the instruction names one of the listed pages, set targetPageId to that id.",
    "- If the instruction asks for a new page, use mode \"create\" and set newPageParentId when it names a parent page.",
    "- Otherwise leave targetPageId null; the page that is open is used.",
    "",
    "Choosing a mode:",
    '- "patch": the instruction changes specific lines of the page you were shown. Use the block ids from the outline.',
    '- "replace": the instruction rewrites the page. Send the complete content in "blocks".',
    '- "append": the instruction adds a section at the end. Send only the new blocks.',
    '- "create": a new page.',
    'You are only shown the blocks of one page. If you target a different page you cannot patch it: use "replace" with the complete content.',
    "",
    "Rules:",
    "1. Write in English.",
    "2. Never invent numbers, names, dates, links or achievements. Use only what the instruction states.",
    '3. If a figure or fact the report needs is missing, do not guess: put the question in "questions", return an empty "blocks" and "operations", and set "summary" to "".',
    '4. Put metrics in a table with two columns (Metric | Value) unless the instruction asks for something else.',
    '5. Stay faithful to the instruction. Do not upgrade "reported" to "resolved", and do not add work that was not mentioned.',
    '6. "summary" is one sentence describing what changes.',
    '7. Use heading level 2 for a report title and level 3 for sections.',
    '8. For "patch", never use an id that is not in the outline, and never send an empty "text" — use "delete" instead.'
  ].join("\n");
}

/** Flatten a page's blocks to plain text so the model can see what is already there. */
export function pagePlainText(page: Page | null, limit = MAX_CONTEXT_LENGTH): string {
  if (!page) return "";
  const lines: string[] = [];
  const walk = (blocks: PageBlock[]) => {
    for (const block of blocks) {
      if (block.type === "table" && block.table) {
        for (const row of block.table.rows) lines.push(`| ${row.join(" | ")} |`);
      } else if (block.text) {
        lines.push(block.text);
      }
      if (block.children?.length) walk(block.children);
    }
  };
  walk(page.content);
  const text = lines.join("\n").trim();
  return text.length > limit ? `${text.slice(0, limit)}\n[truncated]` : text;
}

function clip(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

/** The page's blocks with their ids, so the model can address a line to edit. */
export function pageBlockOutline(page: Page | null): string {
  if (!page || page.content.length === 0) return "";
  const lines: string[] = [];
  let count = 0;

  const walk = (blocks: PageBlock[], depth: number) => {
    for (const block of blocks) {
      if (count >= MAX_OUTLINE_BLOCKS) return;
      count += 1;
      const indent = "  ".repeat(Math.min(depth, 4));
      const id = `[id=${block.id}]`;
      if (block.type === "table" && block.table) {
        const cells = block.table.rows.map((row) => row.join(" | ")).join("; ");
        lines.push(`${indent}${id} TABLE ${block.table.rows.length}x${block.table.rows[0]?.length ?? 0}: ${clip(cells, MAX_OUTLINE_TEXT)}`);
      } else if (block.type === "heading") {
        lines.push(`${indent}${id} H${block.level ?? 2}: ${clip(block.text, MAX_OUTLINE_TEXT)}`);
      } else {
        lines.push(`${indent}${id} ${block.type.toUpperCase()}: ${clip(block.text, MAX_OUTLINE_TEXT)}`);
      }
      if (block.children?.length) walk(block.children, depth + 1);
    }
  };
  walk(page.content, 0);
  return lines.join("\n");
}

export function buildAiUserPrompt(input: {
  instruction: string;
  page: Page | null;
  candidates: PageCandidate[];
  openPageId: string | null;
}): string {
  const outline = pageBlockOutline(input.page);
  const candidates = input.candidates.length
    ? input.candidates
        .map((page) => `- ${page.id} — ${page.path}${page.id === input.openPageId ? " (currently open)" : ""}`)
        .join("\n")
    : "- (none)";

  return [
    "Pages you can write to:",
    candidates,
    "",
    input.page
      ? `Blocks of the page you were shown (${input.page.title}):`
      : 'No page is open, so you cannot patch. Use "replace" or "append" on one of the listed pages, or "create".',
    outline || "(empty page)",
    "",
    "Instruction:",
    input.instruction.trim()
  ].join("\n");
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return (fenced ? fenced[1] : trimmed).trim();
}

function asString(value: unknown, limit: number): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

/**
 * The model is asked for a flat table (`{type:"table", header, rows}`) because
 * that is easier to get right than the editor's nested shape. Convert it before
 * `sanitizeBlocks`, which expects `table: { rows, header }`.
 */
function normaliseModelBlocks(input: unknown): unknown {
  if (!Array.isArray(input)) return input;
  return input.map((block) => {
    if (!block || typeof block !== "object") return block;
    const candidate = block as Record<string, unknown>;
    if (candidate.type === "table" && !candidate.table && Array.isArray(candidate.rows)) {
      return { type: "table", table: { rows: candidate.rows, header: candidate.header === true } };
    }
    if (Array.isArray(candidate.children)) {
      return { ...candidate, children: normaliseModelBlocks(candidate.children) };
    }
    return block;
  });
}

function parseOperations(input: unknown): BlockOperation[] {
  if (!Array.isArray(input)) return [];
  const operations: BlockOperation[] = [];

  for (const raw of input.slice(0, MAX_OPERATIONS)) {
    if (!raw || typeof raw !== "object") continue;
    const candidate = raw as Record<string, unknown>;
    const id = asString(candidate.id, 64);
    if (!id) continue;

    if (candidate.op === "delete") {
      operations.push({ op: "delete", id });
      continue;
    }
    if (candidate.op === "update") {
      const text = typeof candidate.text === "string" ? candidate.text.slice(0, 20000) : "";
      const level = candidate.level === 1 || candidate.level === 2 || candidate.level === 3 ? candidate.level : undefined;
      operations.push(level ? { op: "update", id, text, level } : { op: "update", id, text });
      continue;
    }
    if (candidate.op === "insert_after") {
      operations.push({ op: "insert_after", id, blocks: sanitizeBlocks(normaliseModelBlocks(candidate.blocks)) });
    }
  }
  return operations;
}

/**
 * Validate the model's reply into something the pages layer already accepts.
 * `sanitizeBlocks` is the same normaliser the editor uses, so a bad block is
 * dropped here exactly as it would be dropped on a manual save.
 */
export function parseAiDraftPayload(raw: string): AiDraftPayload {
  const body = stripCodeFences(raw);
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) {
    throw new AiAssistantError("The assistant did not return a JSON object.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    throw new AiAssistantError("The assistant returned invalid JSON.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new AiAssistantError("The assistant returned an unexpected payload.");
  }

  const candidate = parsed as Record<string, unknown>;
  const modes: AiDraftMode[] = ["create", "replace", "append", "patch"];
  const mode = modes.includes(candidate.mode as AiDraftMode) ? (candidate.mode as AiDraftMode) : "replace";

  const questions = Array.isArray(candidate.questions)
    ? candidate.questions.map((value) => asString(value, 300)).filter(Boolean).slice(0, MAX_QUESTIONS)
    : [];

  return {
    mode,
    targetPageId: asString(candidate.targetPageId, 64) || null,
    newPageParentId: asString(candidate.newPageParentId, 64) || null,
    title: asString(candidate.title, 300) || null,
    blocks: sanitizeBlocks(normaliseModelBlocks(candidate.blocks)),
    operations: parseOperations(candidate.operations),
    summary: asString(candidate.summary, MAX_SUMMARY_LENGTH),
    questions
  };
}

/**
 * Decide which page the draft is for.
 *
 * An explicit choice from the panel always wins. Otherwise the model may name
 * one of the pages the member owns, and failing that the page that is open is
 * used. Patching is only allowed on the page the model was actually shown, so a
 * patch aimed at any other page becomes a replace.
 */
export function resolveDraftTarget(
  payload: AiDraftPayload,
  options: {
    explicitPageId: string | null;
    openPageId: string | null;
    outlinedPageId: string | null;
    allowedPageIds: Set<string>;
  }
): DraftTarget {
  const allowedParent = payload.newPageParentId && options.allowedPageIds.has(payload.newPageParentId)
    ? payload.newPageParentId
    : null;

  if (payload.mode === "create") {
    return { pageId: null, parentId: allowedParent, mode: "create" };
  }

  const pageId = options.explicitPageId
    ?? (payload.targetPageId && options.allowedPageIds.has(payload.targetPageId) ? payload.targetPageId : null)
    ?? (options.openPageId && options.allowedPageIds.has(options.openPageId) ? options.openPageId : null);

  if (!pageId) {
    return { pageId: null, parentId: allowedParent, mode: "create" };
  }

  const canPatch = payload.mode === "patch" && pageId === options.outlinedPageId;
  return {
    pageId,
    parentId: null,
    mode: canPatch ? "patch" : payload.mode === "patch" ? "replace" : payload.mode
  };
}

const NUMBER_PATTERN = /\d[\d,]*(?:\.\d+)?/g;
const URL_PATTERN = /https?:\/\/\S+/gi;

function normaliseNumber(value: string): string {
  const stripped = value.replace(/,/g, "");
  const asNumber = Number(stripped);
  return Number.isFinite(asNumber) ? String(asNumber) : stripped;
}

export function collectNumbers(text: string): Set<string> {
  const withoutUrls = text.replace(URL_PATTERN, " ");
  const found = new Set<string>();
  for (const match of withoutUrls.match(NUMBER_PATTERN) ?? []) found.add(normaliseNumber(match));
  return found;
}

function blockTextForNumbers(blocks: PageBlock[], into: string[]): void {
  for (const block of blocks) {
    if (block.text) into.push(block.text);
    if (block.table) {
      for (const row of block.table.rows) into.push(row.join(" "));
    }
    if (block.children?.length) blockTextForNumbers(block.children, into);
  }
}

/**
 * Every figure in the draft must already exist in the instruction (or on the
 * page it is written into). Anything else is reported to the moderator as a
 * warning — the model is told not to invent numbers, and this is the check that
 * catches it when it does.
 */
export function findUnverifiedNumbers(
  blocks: PageBlock[],
  operations: BlockOperation[],
  allowedText: string
): string[] {
  const allowed = collectNumbers(allowedText);
  const texts: string[] = [];
  blockTextForNumbers(blocks, texts);
  for (const operation of operations) {
    if (operation.op === "update") texts.push(operation.text);
    if (operation.op === "insert_after") blockTextForNumbers(operation.blocks, texts);
  }

  const seen = new Set<string>();
  const warnings: string[] = [];
  for (const text of texts) {
    for (const value of collectNumbers(text)) {
      if (allowed.has(value) || seen.has(value)) continue;
      seen.add(value);
      warnings.push(value);
    }
  }

  if (warnings.length === 0) return [];
  const shown = warnings.slice(0, 10).join(", ");
  const more = warnings.length > 10 ? ` and ${warnings.length - 10} more` : "";
  return [`These figures are not in your instruction: ${shown}${more}. Check them before applying.`];
}

/** Operations whose target block is not on the page, so the moderator can see them dropped. */
export function findUnknownBlockIds(operations: BlockOperation[], blocks: PageBlock[]): string[] {
  const known = blockIds(blocks);
  const missing: string[] = [];
  for (const operation of operations) {
    if (!known.has(operation.id) && !missing.includes(operation.id)) missing.push(operation.id);
  }
  return missing;
}

type ChatCompletionResponse = {
  choices?: Array<{ message?: { content?: string } }>;
};

export async function requestAiDraft(input: {
  instruction: string;
  page: Page | null;
  candidates: PageCandidate[];
  openPageId: string | null;
}): Promise<AiDraftPayload> {
  const apiKey = getAiApiKey();
  if (!apiKey) throw new AiAssistantError("The report assistant is not configured.");

  let response: Response;
  try {
    response = await fetchWithRetry(
      `${getAiBaseUrl()}/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model: getAiModel(),
          temperature: 0.2,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: buildAiSystemPrompt() },
            { role: "user", content: buildAiUserPrompt(input) }
          ]
        })
      },
      { timeoutMs: REQUEST_TIMEOUT_MS, retries: 1 }
    );
  } catch (error) {
    throw new AiAssistantError(
      `Could not reach the assistant: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new AiAssistantError(
      `The assistant rejected the request (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}.`
    );
  }

  const data = (await response.json().catch(() => null)) as ChatCompletionResponse | null;
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new AiAssistantError("The assistant returned an empty reply.");
  }

  return parseAiDraftPayload(content);
}
