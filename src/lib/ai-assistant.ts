import { optionalEnv } from "./config.js";
import { fetchWithRetry } from "./http.js";
import { sanitizeBlocks } from "./pages.js";
import type { Page, PageBlock } from "./supabase.js";

/**
 * The reporting assistant: a moderator writes what happened, the model turns it
 * into page blocks (headings, paragraphs, tables), and the server keeps that
 * draft until the same moderator confirms it. The model never writes to a page
 * directly, and the client never sends the blocks that get stored — `apply`
 * reads them back from the draft row, so nothing can be written that the
 * moderator did not see in the preview.
 */

export type AiDraftMode = "replace" | "append" | "create";

export type AiDraftPayload = {
  mode: AiDraftMode;
  title: string | null;
  blocks: PageBlock[];
  summary: string;
  questions: string[];
};

export class AiAssistantError extends Error {}

/** Drafts are single-use and short-lived: a stale preview must not be applied. */
export const AI_DRAFT_TTL_SECONDS = 3600;
export const AI_MAX_INSTRUCTION_LENGTH = 6000;

const DEFAULT_MODEL = "gpt-4o-mini";
const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const MAX_SUMMARY_LENGTH = 300;
const MAX_QUESTIONS = 5;
const MAX_CONTEXT_LENGTH = 6000;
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
    'Schema: {"mode":"replace|append|create","title":string|null,"blocks":[],"summary":string,"questions":[]}',
    "",
    "Allowed blocks:",
    '{"type":"heading","level":2,"text":"..."}',
    '{"type":"paragraph","text":"..."}',
    '{"type":"table","header":true,"rows":[["Metric","Value"],["Total claims","6710"]]}',
    "",
    "Rules:",
    "1. Write in English.",
    "2. Never invent numbers, names, dates, links or achievements. Use only what the instruction states.",
    '3. If a figure or fact the report needs is missing, do not guess: put the question in "questions", return an empty "blocks" array, and set "summary" to "".',
    '4. Put metrics in a table with two columns (Metric | Value) unless the instruction asks for something else.',
    '5. Stay faithful to the instruction. Do not upgrade "reported" to "resolved", and do not add work that was not mentioned.',
    '6. Use mode "replace" when the instruction rewrites the report, "append" when it adds to an existing report.',
    '7. "summary" is one sentence describing what the blocks contain.',
    '8. Use heading level 2 for the report title and level 3 for sections.'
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

export function buildAiUserPrompt(input: { instruction: string; page: Page | null }): string {
  const context = pagePlainText(input.page);
  return [
    input.page ? `Current page title: ${input.page.title}` : "No page is open: the report becomes a new page.",
    context ? `Current page content:\n${context}` : "Current page content: (empty)",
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

/**
 * Validate the model's reply into something the pages layer already accepts.
 * `sanitizeBlocks` is the same normaliser the editor uses, so a bad block is
 * dropped here exactly as it would be dropped on a manual save.
 */
export function parseAiDraftPayload(raw: string, options: { hasPage: boolean }): AiDraftPayload {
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
  const rawMode = candidate.mode;
  let mode: AiDraftMode = rawMode === "append" || rawMode === "replace" ? rawMode : "replace";
  if (!options.hasPage) mode = "create";

  const questions = Array.isArray(candidate.questions)
    ? candidate.questions.map((value) => asString(value, 300)).filter(Boolean).slice(0, MAX_QUESTIONS)
    : [];

  const blocks = sanitizeBlocks(normaliseModelBlocks(candidate.blocks));

  return {
    mode,
    title: asString(candidate.title, 300) || null,
    blocks,
    summary: asString(candidate.summary, MAX_SUMMARY_LENGTH),
    questions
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
export function findUnverifiedNumbers(blocks: PageBlock[], allowedText: string): string[] {
  const allowed = collectNumbers(allowedText);
  const texts: string[] = [];
  blockTextForNumbers(blocks, texts);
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

type ChatCompletionResponse = {
  choices?: Array<{ message?: { content?: string } }>;
};

export async function requestAiDraft(input: {
  instruction: string;
  page: Page | null;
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

  return parseAiDraftPayload(content, { hasPage: Boolean(input.page) });
}
