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
  /** Existing toggle block on the selected page; report blocks are appended inside it. */
  targetToggleId: string | null;
  /** Page titles from the top down, e.g. ["December 2026", "Week 1: December 1–7"]. */
  targetPath: string[];
  title: string | null;
  blocks: PageBlock[];
  operations: BlockOperation[];
  summary: string;
  questions: string[];
  /** Plain answer to the moderator. Every turn has one; only writing turns have blocks. */
  reply: string;
};

/** One turn of the on-screen conversation, replayed to the model by the client. */
export type AiChatMessage = { role: "user" | "assistant"; content: string };

/** A page the moderator may write to, offered to the model by id. */
export type PageCandidate = { id: string; title: string; path: string };

export type DraftTarget = { pageId: string | null; parentId: string | null; mode: AiDraftMode };

export class AiAssistantError extends Error {}

/** Drafts are single-use and short-lived: a stale preview must not be applied. */
export const AI_DRAFT_TTL_SECONDS = 3600;
export const AI_MAX_INSTRUCTION_LENGTH = 12000;
/** A pasted report is longer than notes: a full weekly report is about 13,000 characters. */
export const AI_MAX_FORMAT_SAMPLE_LENGTH = 24000;
// Twenty turns, because an old draft now arrives as its shape (a title, its
// headings and its table) rather than as sixty thousand characters of prose.
export const AI_MAX_HISTORY_MESSAGES = 20;
export const AI_MAX_HISTORY_CHARS = 60000;
/** Total across all replayed turns, so twelve long reports cannot fill the prompt. */
export const AI_MAX_HISTORY_TOTAL_CHARS = 90000;
export const AI_MAX_REPLY_LENGTH = 2000;

const DEFAULT_MODEL = "gpt-4o-mini";
const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const MAX_SUMMARY_LENGTH = 300;
const MAX_QUESTIONS = 5;
const MAX_CONTEXT_LENGTH = 24000;
const MAX_OUTLINE_BLOCKS = 120;
/**
 * How much of each block the model reads back. 240 characters cut a report
 * paragraph mid-sentence, so a "replace" would rewrite what it never saw.
 */
const MAX_OUTLINE_TEXT = 1200;
const MAX_OPERATIONS = 40;
const MAX_TARGET_PATH_DEPTH = 3;
const MAX_TARGET_PATH_TITLE = 120;
/**
 * How long one generation may take. The serverless function is capped at 60s,
 * so this leaves room to answer with an error instead of being killed. A retry
 * would double the wall time and blow that budget, so there is exactly one
 * attempt: the client waits 120s and always hears back from the server.
 */
// The Vercel function this runs in is capped at 60 seconds (vercel.json), so a
// longer client timeout only replaces our message with the platform's 504.
const DEFAULT_AI_REQUEST_TIMEOUT_MS = 55000;

function aiRequestTimeoutMs(): number {
  const configured = Number(process.env.AI_REQUEST_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_AI_REQUEST_TIMEOUT_MS;
}

export function getAiApiKey(): string | undefined {
  return optionalEnv("OPENAI_API_KEY") || optionalEnv("AI_API_KEY");
}

export function isAiConfigured(): boolean {
  return Boolean(getAiApiKey());
}

export function getAiModel(): string {
  return optionalEnv("AI_MODEL") || DEFAULT_MODEL;
}

/**
 * The client replays the on-screen conversation, so the server treats it as
 * untrusted: only user/assistant turns, clipped per message, recent tail only.
 * A client cannot inject a system message this way.
 */
export function normaliseHistory(raw: unknown): AiChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const kept: AiChatMessage[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const { role, content } = entry as Record<string, unknown>;
    if (role !== "user" && role !== "assistant") continue;
    if (typeof content !== "string") continue;
    const text = content.trim().slice(0, AI_MAX_HISTORY_CHARS);
    if (!text) continue;
    kept.push({ role, content: text });
  }

  // Walk backwards so the newest turn is always kept in full and the budget is
  // spent on the recent conversation rather than on the oldest report.
  const recent = kept.slice(-AI_MAX_HISTORY_MESSAGES);
  const bounded: AiChatMessage[] = [];
  let budget = AI_MAX_HISTORY_TOTAL_CHARS;
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const message = recent[index];
    if (budget <= 0) break;
    const content = message.content.length > budget ? message.content.slice(0, budget) : message.content;
    budget -= content.length;
    bounded.unshift({ role: message.role, content });
  }
  return bounded;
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
    '{"reply":string,"mode":"create|replace|append|patch","targetPageId":string|null,"newPageParentId":string|null,"targetToggleId":string|null,',
    ' "targetPath":["<month page title>","<week page title>"],"title":string|null,',
    ' "blocks":[],"operations":[],"summary":string,"questions":[]}',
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
    "- If the currently open page contains a toggle heading that matches the requested week/section, target that existing page and set targetToggleId to the exact [id=...] shown for that TOGGLE. Leave targetPath empty and do not create a page. A toggle heading is not a subpage.",
    "- If the requested month/week is represented by an actual page in the team tree (not a toggle on the open page), set targetPath to the exact page titles from the top down.",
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
    '7. Headings: level 1 for a report title, level 2 for its period line, level 3 for numbered sections. Body text is Markdown: "- " for bullets, "1. " for numbered items, **bold** for labels, [text](url) for links. Never write "#" or "|" inside a paragraph — use heading and table blocks.',
    '8. For "patch", never use an id that is not in the outline, and never send an empty "text" — use "delete" instead.',
    '9. A "Reference page" is there for shape only: never put its block ids in an operation, and never copy its figures or facts unless the instruction repeats them.',
    '10. Always fill "reply" with one to three plain sentences, even when you also write content. A greeting, a question about the page, or a request to explain something is answered in "reply" only: leave "blocks" and "operations" empty, and leave "questions" empty too.',
    '11. Use "questions" only when the moderator asked you to write and a figure or fact you need is missing — never to make conversation.',
    '12. A page has a report when it, or any page under it, has blocks. A month marked "no text of its own" whose weeks carry blocks HAS a report — never call it missing. Only pages marked "empty" or "nothing written anywhere" are missing. When asked which months or weeks still have no report, read the tree, name the exact pages, and quote the counts you used, e.g. "August 2026: 12 blocks across 4 weeks". Never ask the moderator to list pages you were given.',
    '13. If the moderator says you were wrong, re-read the tree and correct yourself in "reply" with what it actually shows. A correction is never answered with "questions".',
    '14. When the instruction asks for a monthly summary of a month page, read the text of the weeks under it and write a NEW page: mode "create" with newPageParentId set to that month. Title it "<Month> <Year> Summary". Do not overwrite the month page and do not copy the weeks verbatim — summarise them. If one of the child pages is itself a summary, ignore it and read the weeks.',
    '15. A monthly summary is laid out like this: a level-1 heading with the report title, then a level-2 "Monthly Overview" paragraph, then one level-2 section per week, headed with that week\'s title copied character for character from the subpage text ("Week 1: December 1–7" — never a date range you worked out yourself), holding a "Support: N ticket conversations." line and a "Key Highlights:" list of at least three bullets taken from that week, then level-2 "Monthly Highlights" and "Challenges & Continuing Priorities". Close with the month page link when you were given one. Take every figure from the week text you were shown; if a week has no support figure, say so instead of inventing one.',
    '16. When the instruction asks for a weekly report ("do my report", "gawa mo report ko" with a week), write it in this fixed template, in this order. If the instruction says monthly — "monthly report", "monthly summary", "buwanang report", "summary ng november" — it is rule 14 and 15, never this one:',
    '   level 1: "<Name> – Weekly Moderation Contribution Report"',
    '   level 2: "<Month> Week <N> (<dates>)"',
    '   level 3 sections, numbered, in this order:',
    '     1. Moderation & Community Health',
    '     2. User Support & Onboarding',
    '     3. Recurring Issues & Technical Follow-ups',
    '     4. Community & Ecosystem Support',
    '     5. Metrics, Figures & Evidence',
    '     6. Key Outcomes',
    '     7. Next Week Focus Areas',
    '     8. Challenges Encountered',
    '     9. Additional Notes & Recommendations',
    '     10. Overall Contribution',
    '   Each section is two to four sentences of prose plus a bullet list when the instruction gives items. Section 5 carries the two-column metrics table, then a "Metric Definitions" bullet list: one line per metric, in the words the instruction uses when it defines them, otherwise the same wording as the reference report, otherwise a neutral line built from the metric name — never a number. Section 7 is a numbered list. A section with nothing to report gets one short sentence saying so — never invent content to fill it.',
    '   Sections 1 to 4 are prose about the work done: what was handled, for whom, what is still pending. Figures belong in section 5 only — never put the metrics table, or the same numbers as a list, in sections 1 to 4.',
    '17. The period line comes from the page you are writing into: a page titled "Week 1: December 1–7" is written as "December Week 1 (December 1–7, 2026)". Never carry over the month, week or dates of an older report, and never write a period that contradicts the page.',
    '18. When the moderator says to put the report you just wrote into a named page ("ilagay mo ito sa week 1 ng december"), target that page and send the whole report again in "blocks" — do not summarise it and do not send only a part. Use "replace" when that page already has content and "create" when it does not. The figures stay exactly as they were.',
    '19. "targetPath" addresses pages only, never toggle headings. It is for month/week subpages such as ["November 2026", "Week 4: November 24–30"]. Use exact existing page titles from the tree; when an appropriate existing toggle is on the open page, use targetToggleId instead. At most three titles.',
    '20. If the instruction asks for a report but names no month and no week, and no page is open, do not guess and do not pick a page: put "Which month and week should this report go to?" in "questions" and return empty "blocks". When the moderator answers, write the report and set "targetPath" from the answer.',
    '21. Every link in the instruction must appear in the report as [text](url), in the section it belongs to: a support, dashboard or report link under section 1, a vault, contract or explorer link under section 4. Never drop a link, never shorten a url and never invent one.',
    '22. A reference report or the house example is the shape to match: the same sections, the same depth (a section that fills three sentences there does not drop to one here) and the same definitions for the same metrics. Their figures, names, dates and links are not yours — only what the instruction states goes into the new report.',
    '24. A format sample is the layout to copy exactly: the same heading levels, the same numbered sections, the same subsections and table columns, the same depth. Every sentence is written from the notes. Its figures, names, dates and links are examples from an older period and never appear in the new report unless the notes repeat them.',
    '25. The previous week\'s Next Week Focus Areas are given as continuity context. An item the notes do not report as finished goes into section 7 as still pending; never write that it was completed unless the notes say so.',
    '23. When the instruction asks for a report or a page and is thin, general elaboration is allowed and expected: what a moderator does with a support ticket, what a vault or a ledger is for, what is still pending, why a figure matters. Write it in general terms. Never add a number, a name, a date, a link or an outcome the instruction does not state. This rule never turns a greeting into a report: a "good evening" or a "thanks" is answered in "reply" and nothing is written.',
    '24. For a weekly report, use the previous report’s section 7 (when supplied) as continuity context. Relate this week’s notes to those priorities only where the notes support it; do not claim a planned task was completed without evidence. If its status is not stated, label it as still pending, ongoing, or not confirmed rather than completed.',
    '25. When a report belongs inside an existing toggle heading on the currently open page, return that toggle block id in targetToggleId, leave targetPath empty, and return the report blocks separately. The server appends them as children of that toggle without replacing the page. Choose among the toggle headings actually shown in the page outline; never invent an id. Prefer this over creating a child page when the user refers to a visible toggle.',
  ].join("\n");
}

const MONTH_NAMES = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december"
];

export interface AiReportPeriod {
  /** "week 4 of november" → 4. */
  weekNumber: number | null;
  /** "week 4 of november" → "november". */
  monthName: string | null;
}

export interface AiTreePage {
  id: string;
  parentId: string | null;
  title: string;
}

const WEEK_TITLE_PATTERN = /^\s*week\s*(\d{1,2})\b/i;

/**
 * The page a moderator names in an instruction: "did you read the report of
 * november of week 1?" names "November Week 1: November 3–9" even though the
 * words are not in the same order. Every word of the title's key part — what
 * comes before a colon or a dash — has to appear, and the longest key wins, so
 * "November Week 1" beats "Week 1".
 */
export function findPageNamedIn<T extends { id: string; title: string | null }>(
  instruction: string,
  pages: T[]
): T | null {
  const haystack = instruction.toLowerCase().replace(/\s+/g, " ");
  let best: T | null = null;
  let bestLength = 0;
  for (const page of pages) {
    const title = (page.title ?? "").toLowerCase().replace(/\s+/g, " ").trim();
    if (!title) continue;
    const key = title.split(/[:–—|]/)[0].trim();
    const words = key.split(" ").filter((word) => word.length > 1 || /\d/.test(word));
    if (words.length < 2) continue;
    if (!words.every((word) => haystack.includes(word))) continue;
    if (key.length > bestLength) {
      best = page;
      bestLength = key.length;
    }
  }
  return best;
}

/** "kopyahin mo yung report ko sa week 1" — reproduce the page, do not rewrite it. */
export function wantsCopy(instruction: string): boolean {
  return /\bkopyahin\b|\bkopya\b|\bcopy\b[^\n]{0,40}\b(?:report|page|week|month)\b|\bduplicate\b|\bsame (?:report|page|content)\b/i.test(
    instruction
  );
}

/** "monthly report", "buwanang report", "summary ng november" — rules 14 and 15. */
export function wantsMonthlySummary(instruction: string): boolean {
  return /\bmonthly\b|\bmonth\s+(?:report|summary)\b|buwanang|buong buwan|\bsummary\s+(?:of|ng)\s+(?:the\s+)?(?:month|buwan)|\bmonth\s+end\b/i.test(
    instruction
  );
}

/** The month a page title names: "December 2026 Community …" → "december". */
export function monthNameOfTitle(title: string): string | null {
  const text = title.trim().toLowerCase();
  return MONTH_NAMES.find((name) => new RegExp(`^\\s*${name}\\b`).test(text)) ?? null;
}

/** "december" → "november", "january" → "december". */
export function previousMonthOf(monthName: string | null): string | null {
  if (!monthName) return null;
  const index = MONTH_NAMES.indexOf(monthName.toLowerCase());
  if (index < 0) return null;
  return MONTH_NAMES[(index + MONTH_NAMES.length - 1) % MONTH_NAMES.length];
}

export function weekNumberOf(title: string): number | null {
  const match = WEEK_TITLE_PATTERN.exec(title);
  return match ? Number(match[1]) : null;
}

/** Find the requested week toggle without assuming how many weeks a month has. */
export function findWeekToggleByNumber(blocks: PageBlock[], weekNumber: number): PageBlock | null {
  for (const block of blocks ?? []) {
    const weekInLabel = /\bweek\s*(\d{1,2})\b/i.exec(block.text ?? "");
    if (block.type === "toggle" && weekInLabel && Number(weekInLabel[1]) === weekNumber) return block;
    const nested = block.children?.length ? findWeekToggleByNumber(block.children, weekNumber) : null;
    if (nested) return nested;
  }
  return null;
}

/**
 * A greeting, a thank you, an acknowledgement. These are answered in "reply"
 * and must never produce content, whatever the model decides: a moderator who
 * says "good evening" after a report does not want a second report.
 *
 * Deliberately narrow. Anything with a figure, a question mark, a report word or
 * more than a few words is treated as a real request, so "good evening, gawa mo
 * report ko week 1" still writes.
 */
const CONVERSATIONAL_PATTERN =
  /^(?:good\s+(?:morning|afternoon|evening|night|day)|hi|hello|hey|yo|kamusta|kumusta|salamat|thanks|thank\s+you|ty|ok|okay|sige|noted|got\s+it|nice|great|cool|ayos|oo|opo|yes|no|hindi)(?:\s+(?:po|maam|ma'?am|sir|boss|kuya|ate|idol))?[\s!.,]*$/i;

export function isConversationalInstruction(instruction: string): boolean {
  const text = instruction.trim();
  if (!text || text.length > 40) return false;
  if (/\d/.test(text)) return false;
  if (/[?]/.test(text)) return false;
  if (/\b(?:report|page|pahina|summary|buod|draft|ilagay|gawa|gumawa|write|create|add|edit|update)\b/i.test(text)) {
    return false;
  }
  return CONVERSATIONAL_PATTERN.test(text);
}

/** Questions about reading or understanding a page are chat, not report requests. */
export function isInformationalQuestion(instruction: string): boolean {
  const text = instruction.trim();
  const signalText = text.replace(/https?:\/\/\S+/gi, "");
  if (!text || /\b(?:write|create|make|draft|revise|edit|update|generate|prepare|gawa|gumawa|isulat|ayusin|ilagay|kopyahin|duplicate)\b/i.test(text)
    || /^do\s+(?:(?:my|the|a|this)\s+)?(?:weekly\s+)?report\b/i.test(text)) {
    return false;
  }
  return /\?|^(?:can|could|would|will|do|did|have|has|is|are|what|which|where|when|why|how|who|pwede|puwede|maaari|kaya|nabasa|mababasa|nakikita|ano|alin|saan|paano)\b/i.test(signalText)
    || /\b(?:can you read|read this page|mababasa mo|basahin mo|kaya mo bang basahin|pwede mo bang basahin)\b/i.test(text);
}

/**
 * The month and week an instruction names, read without the model. The report
 * written before the one being asked for is the best shape to copy, and that
 * page has to be found before the model is called, because the model's own
 * answer is what says where the new report goes.
 */
export function parseReportPeriod(instruction: string): AiReportPeriod {
  const text = instruction.toLowerCase();
  const week = /\bweek\s*(\d{1,2})\b/.exec(text);
  const monthName = MONTH_NAMES.find((name) => new RegExp(`\\b${name}\\b`).test(text)) ?? null;
  return {
    weekNumber: week ? Number(week[1]) : null,
    monthName
  };
}

/**
 * The report that comes before the one being asked for, as a read-only shape.
 * The model is shown one page at a time, so without this it writes a thin
 * report: it cannot see how deep the last one went, how the metrics were
 * defined, or what the previous week promised for this one.
 *
 * Pages are expected oldest first, as `listPageSummaries` returns them.
 */
export function findPreviousReportPageId(
  pages: AiTreePage[],
  blockCountById: Map<string, number>,
  period: AiReportPeriod,
  excludeIds: string[] = []
): string | null {
  const hasContent = (page: AiTreePage) =>
    !excludeIds.includes(page.id) && (blockCountById.get(page.id) ?? 0) > 0;
  const byWeekDesc = (a: AiTreePage, b: AiTreePage) => (weekNumberOf(b.title) ?? 0) - (weekNumberOf(a.title) ?? 0);
  const weekPages = pages.filter((page) => weekNumberOf(page.title) !== null);
  const weeksUnder = (month: AiTreePage) => weekPages.filter((page) => page.parentId === month.id);

  const monthPage = period.monthName
    ? [...pages].reverse().find((page) => page.title.trim().toLowerCase().startsWith(period.monthName as string)) ?? null
    : null;

  if (monthPage) {
    const earlierWeeks = weeksUnder(monthPage)
      .filter((page) => period.weekNumber === null || (weekNumberOf(page.title) ?? 0) < (period.weekNumber as number))
      .sort(byWeekDesc)
      .find(hasContent);
    if (earlierWeeks) return earlierWeeks.id;

    // The first week of the month: the week before it sits under the month
    // before it, which is where the previous report lives.
    const siblings = pages.filter((page) => page.parentId === monthPage.parentId);
    for (let index = siblings.findIndex((page) => page.id === monthPage.id) - 1; index >= 0; index -= 1) {
      const lastWeek = weeksUnder(siblings[index]).sort(byWeekDesc).find(hasContent);
      if (lastWeek) return lastWeek.id;
    }

    // This tree keeps the weeks as blocks inside the month page, so the month
    // page is where the earlier reports are.
    if (hasContent(monthPage)) return monthPage.id;
  }

  // A month whose weeks are blocks inside one page has no week pages at all:
  // the report before this one is that page, so the page itself is the shape.
  const previousMonth = previousMonthOf(period.monthName);
  if (previousMonth) {
    const holder = [...pages].reverse().find(
      (page) => new RegExp(`^\\s*${previousMonth}\\b`, "i").test(page.title) && hasContent(page)
    );
    if (holder) return holder.id;
  }
  if (monthPage) return null;

  // No month named: the newest report that is not the one being written.
  const newestFirst = weekPages.filter(hasContent).reverse();
  const before = newestFirst.find(
    (page) => period.weekNumber === null || (weekNumberOf(page.title) ?? 0) < (period.weekNumber as number)
  );
  return (before ?? newestFirst[0])?.id ?? null;
}

/**
 * One line of the team's page tree, so the model can answer "which months have
 * no report yet" without asking the moderator to list them.
 */
export interface AiOutlinePage {
  id: string;
  parentId: string | null;
  title: string;
  blockCount: number;
  ownerName?: string | null;
  open?: boolean;
}

export const AI_OUTLINE_MAX_LINES = 120;

/**
 * Blocks that put something on the page. A subpage block is only a link, so a
 * month page holding nothing but links to its weeks still counts as empty.
 */
export function countContentBlocks(blocks: PageBlock[]): number {
  let count = 0;
  for (const block of blocks ?? []) {
    if (block.type === "table") {
      const rows = block.table?.rows ?? [];
      if (rows.some((row) => row.some((cell) => String(cell).trim()))) count += 1;
    } else if (block.type === "image") {
      if (block.image?.url || block.text?.trim()) count += 1;
    } else if (block.type !== "subpage" && block.text?.trim()) {
      count += 1;
    }
    if (block.children?.length) count += countContentBlocks(block.children);
  }
  return count;
}

/**
 * Rows under `rootId` first, then the rest, so a list cut at `limit` keeps the
 * part of the tree the member is actually looking at.
 */
export function prioritiseOutlineRows<T extends { id: string; parent_id: string | null }>(
  rows: T[],
  rootId: string | null,
  limit: number
): T[] {
  const ids = new Set(rows.map((row) => row.id));
  if (!rootId || !ids.has(rootId)) return rows.slice(0, limit);

  const childrenOf = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.parent_id || !ids.has(row.parent_id)) continue;
    const list = childrenOf.get(row.parent_id) ?? [];
    list.push(row);
    childrenOf.set(row.parent_id, list);
  }

  const ordered: T[] = [];
  const seen = new Set<string>();
  const walk = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const row = rows.find((candidate) => candidate.id === id);
    if (row) ordered.push(row);
    for (const child of childrenOf.get(id) ?? []) walk(child.id);
  };
  walk(rootId);
  for (const row of rows) {
    if (ordered.length >= limit) break;
    if (!seen.has(row.id)) {
      seen.add(row.id);
      ordered.push(row);
    }
  }
  return ordered.slice(0, limit);
}

/** The tree as indented lines: title, whether it is empty, and who owns it. */
export function pageOutlineText(pages: AiOutlinePage[], maxLines = AI_OUTLINE_MAX_LINES): string {
  if (pages.length === 0) return "";
  const ids = new Set(pages.map((page) => page.id));
  const childrenOf = new Map<string | null, AiOutlinePage[]>();
  for (const page of pages) {
    const parent = page.parentId && ids.has(page.parentId) ? page.parentId : null;
    const list = childrenOf.get(parent) ?? [];
    list.push(page);
    childrenOf.set(parent, list);
  }

  // Blocks anywhere under a page. A month whose four weeks are written has a
  // report, even though the month page itself holds nothing but links — the
  // model needs that number, or it reads "no text of its own" as "no report".
  const totals = new Map<string, number>();
  const totalBlocks = (id: string, guard = new Set<string>()): number => {
    const known = totals.get(id);
    if (known !== undefined) return known;
    if (guard.has(id)) return 0;
    guard.add(id);
    let total = pages.find((page) => page.id === id)?.blockCount ?? 0;
    for (const child of childrenOf.get(id) ?? []) total += totalBlocks(child.id, guard);
    totals.set(id, total);
    return total;
  };

  const lines: string[] = [];
  const seen = new Set<string>();
  const walk = (parent: string | null, depth: number) => {
    for (const page of childrenOf.get(parent) ?? []) {
      if (seen.has(page.id)) continue;
      seen.add(page.id);
      const subpages = (childrenOf.get(page.id) ?? []).length;
      const total = totalBlocks(page.id);
      const notes: string[] = [];
      if (page.blockCount > 0) {
        notes.push(`${page.blockCount} block${page.blockCount === 1 ? "" : "s"}`);
      } else {
        notes.push(subpages > 0 ? "no text of its own" : "empty");
      }
      if (subpages > 0) notes.push(`${subpages} subpage${subpages === 1 ? "" : "s"}`);
      if (total > page.blockCount) {
        notes.push(`${total} blocks including subpages`);
      } else if (total === 0 && subpages > 0) {
        notes.push("nothing written anywhere");
      }
      if (page.open) notes.push("open now");
      if (page.ownerName) notes.push(`created by ${page.ownerName}`);
      lines.push(`${"  ".repeat(depth)}- ${page.title || "Untitled"} [${notes.join(", ")}]`);
      walk(page.id, depth + 1);
    }
  };
  walk(null, 0);

  if (lines.length <= maxLines) return lines.join("\n");
  return [...lines.slice(0, maxLines), `…and ${lines.length - maxLines} more pages`].join("\n");
}

/** Blocks as plain text: what the content says, without ids or markup. */
export function blocksPlainText(blocks: PageBlock[], limit = MAX_CONTEXT_LENGTH): string {
  const lines: string[] = [];
  const walk = (list: PageBlock[]) => {
    for (const block of list) {
      if (block.type === "table" && block.table) {
        for (const row of block.table.rows) lines.push(`| ${row.join(" | ")} |`);
      } else if (block.text) {
        lines.push(block.text);
      }
      if (block.children?.length) walk(block.children);
    }
  };
  walk(blocks);
  const text = lines.join("\n").trim();
  return text.length > limit ? `${text.slice(0, limit)}\n[truncated]` : text;
}

/** Flatten a page's blocks to plain text so the model can see what is already there. */
export function pagePlainText(page: Page | null, limit = MAX_CONTEXT_LENGTH): string {
  if (!page) return "";
  return blocksPlainText(page.content, limit);
}

function clip(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

/** How many child pages are shown in full, and how much of each. */
export const AI_SUBPAGE_MAX_PAGES = 8;
export const AI_SUBPAGE_TEXT_LIMIT = 8000;
export const AI_SUBPAGE_TOTAL_LIMIT = 32000;

export interface AiSubpage {
  title: string;
  link?: string | null;
  blocks: PageBlock[];
}

/**
 * The text of a page's children. A monthly summary cannot be written from block
 * counts: the model has to read what the weeks actually say. Bounded, because
 * the prompt is paid for on every request.
 */
export function subpageContextText(parentTitle: string, subpages: AiSubpage[]): string {
  const kept = subpages.slice(0, AI_SUBPAGE_MAX_PAGES);
  const lines: string[] = [
    `Text of the pages under "${parentTitle}" (read them; you may not edit them):`
  ];
  let budget = AI_SUBPAGE_TOTAL_LIMIT;

  for (const subpage of kept) {
    if (budget <= 0) {
      lines.push(`- ${subpage.title}: (not shown — the text above already fills the limit)`);
      continue;
    }
    const limit = Math.min(AI_SUBPAGE_TEXT_LIMIT, budget);
    const text = blocksPlainText(subpage.blocks, limit) || "(nothing written)";
    budget -= Math.min(text.length, limit);
    lines.push(subpage.link ? `- ${subpage.title} — ${subpage.link}` : `- ${subpage.title}`);
    lines.push(text.split("\n").map((line) => `  ${line}`).join("\n"));
  }

  if (subpages.length > kept.length) {
    lines.push(`- …and ${subpages.length - kept.length} more pages not shown`);
  }
  return lines.join("\n");
}

/** Extract last week's numbered section 7 so this week's report can acknowledge continuity. */
export function extractWeeklyFocus(blocks: PageBlock[]): string {
  const lines: string[] = [];
  let inFocus = false;
  const walk = (items: PageBlock[]) => {
    for (const block of items ?? []) {
      if (block.type === "heading" && block.level === 3) {
        const number = Number(/^\s*(\d{1,2})[.)]\s*/.exec(block.text ?? "")?.[1] ?? 0);
        if (number > 0) inFocus = number === 7;
      }
      if (inFocus) {
        if (block.type === "table" && block.table) lines.push(...block.table.rows.map((row) => row.join(" | ")));
        else if (block.type !== "heading" && block.text?.trim()) lines.push(block.text.trim());
      }
      if (block.children?.length) walk(block.children);
    }
  };
  walk(blocks);
  return lines.join("\n").slice(0, 3000);
}

/**
 * Find the prior report inside a month page whose weeks are toggle blocks.
 * For week N within the same month, prefer week N-1; at a month boundary,
 * use the highest-numbered week toggle in the preceding month. If the source
 * is already a dedicated week page, its content is read directly.
 */
export function selectPreviousWeekReport(
  page: Pick<Page, "title" | "content"> | null,
  currentPeriod: ReturnType<typeof parseReportPeriod>
): Pick<Page, "title" | "content"> | null {
  if (!page) return null;
  const toggles: Array<{ block: PageBlock; week: number }> = [];
  const walk = (blocks: PageBlock[]) => {
    for (const block of blocks ?? []) {
      if (block.type === "toggle") {
        const week = weekNumberOf(block.text ?? "");
        if (week !== null) toggles.push({ block, week });
      }
      if (block.children?.length) walk(block.children);
    }
  };
  walk(page.content);

  if (toggles.length === 0) return page as Pick<Page, "title" | "content">;

  const pageMonth = monthNameOfTitle(page.title || "");
  const sameMonth = Boolean(pageMonth && currentPeriod.monthName === pageMonth);
  const eligible = sameMonth && currentPeriod.weekNumber !== null
    ? toggles.filter((item) => item.week < (currentPeriod.weekNumber as number))
    : toggles;
  const selectedWeek = sameMonth && currentPeriod.weekNumber !== null
    ? eligible.filter((item) => item.week === (currentPeriod.weekNumber as number) - 1)
    : eligible;
  const source = [...(selectedWeek.length ? selectedWeek : eligible)]
    .sort((a, b) => b.week - a.week)[0];

  // A week-toggle page was found, but none precedes the requested week. Do not
  // accidentally combine unrelated report sections from the whole month.
  return source
    ? { title: source.block.text?.trim() || page.title, content: source.block.children ?? [] }
    : null;
}

export function extractPreviousWeekFocus(
  page: Pick<Page, "title" | "content"> | null,
  currentPeriod: ReturnType<typeof parseReportPeriod>
): string {
  const previousReport = selectPreviousWeekReport(page, currentPeriod);
  return previousReport ? extractWeeklyFocus(previousReport.content) : "";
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

/** Toggle choices are derived from the open page, never from a hardcoded week list. */
function collectToggleTargets(blocks: PageBlock[]): Array<{ id: string; text: string; path: string }> {
  const found: Array<{ id: string; text: string; path: string }> = [];
  const walk = (items: PageBlock[], ancestors: string[]) => {
    for (const block of items ?? []) {
      const text = block.text?.trim() ?? "";
      const path = [...ancestors, text].filter(Boolean).join(" / ");
      if (block.type === "toggle") found.push({ id: block.id, text, path });
      if (block.children?.length) walk(block.children, block.type === "toggle" ? [...ancestors, text] : ancestors);
    }
  };
  walk(blocks, []);
  return found;
}

export function buildAiUserPrompt(input: {
  instruction: string;
  page: Page | null;
  candidates: PageCandidate[];
  openPageId: string | null;
  pinnedPath?: string | null;
  referencePage?: Page | null;
  referencePath?: string | null;
  /** The house example, when there is no earlier report page to copy. */
  exampleReport?: string | null;
  priorWeekFocus?: string | null;
  /** A greeting or a thank you: answer in "reply", write nothing. */
  conversationOnly?: boolean;
  pageOutline?: string | null;
  subpageText?: string | null;
  history?: AiChatMessage[];
  /** A pasted report whose shape is copied; its figures are examples. */
  formatSample?: string | null;
}): string {
  const outline = pageBlockOutline(input.page);
  const candidates = input.candidates.length
    ? input.candidates
        .map((page) => `- ${page.id} — ${page.path}${page.id === input.openPageId ? " (currently open)" : ""}`)
        .join("\n")
    : "- (none)";

  const tree = input.pageOutline
    ? [
        'The whole team tree (indent = subpage). "empty" = nothing on the page and nothing under it. "no text of its own" = the page holds only subpages: read the subpages below it. "N blocks including subpages" is the real amount written under that page. "nothing written anywhere" = the page and everything under it is blank:',
        input.pageOutline
      ].join("\n")
    : "";

  const referenceOutline = input.referencePage ? pageBlockOutline(input.referencePage) : "";
  const reference = referenceOutline
    ? `Reference report (read-only — match its depth and section detail, never its figures): ${input.referencePath ?? input.referencePage?.title ?? ""}\n${referenceOutline}`
    : "";

  const toggleTargets = input.page ? collectToggleTargets(input.page.content) : [];
  const toggleTargetText = toggleTargets.length
    ? [
        "Existing toggle headings on the open page (use the exact id for targetToggleId; these are block headings, not subpages):",
        ...toggleTargets.map(({ id, text, path }) => `- [id=${id}] ${path}${text !== path ? ` — ${text}` : ""}`)
      ].join("\n")
    : "";

  const priorWeekFocus = input.priorWeekFocus?.trim()
    ? `Previous week's Next Week Focus Areas (continuity context only; the current instruction determines what was actually done):\n${input.priorWeekFocus.trim()}`
    : "";

  const conversation = input.conversationOnly
    ? 'This turn is conversation only — a greeting, thanks or a comment, not a request for content. Answer in "reply" in one or two sentences. Leave "blocks" and "operations" empty. If the moderator asks whether you read a page and its text is not in this prompt, say you can see the page but not what is written on it — never say you read it.'
    : "";

  const example = input.exampleReport
    ? [
        "House example — a finished weekly report from this team. Copy its depth, its section detail and the way it defines metrics. Its figures, names, dates and links belong to another week: use only what the instruction states.",
        input.exampleReport
      ].join("\n")
    : "";

  const subpages = input.subpageText ?? "";

  const history = (input.history ?? []).length
    ? [
        "Conversation so far (oldest first, for context only — the instruction below is what to act on):",
        ...(input.history ?? []).map(
          (message) => `${message.role === "user" ? "Moderator" : "You"}: ${message.content}`
        )
      ].join("\n")
    : "";

  // The rules are long and the model reads the last thing first. The checklist
  // is the shape repeated as a list of things to count before answering, because
  // five of ten sections came back without it.
  const checklist = input.conversationOnly
    ? ""
    : wantsCopy(input.instruction)
      ? [
          "Before you answer, check the draft:",
          "- this is a copy: the reference page's headings, paragraphs, figures and links are reproduced as they are written there",
          "- nothing added, nothing reworded, no section the reference does not have, no figure that is not in it",
          "- the title is the reference page's title"
        ].join("\n")
      : wantsMonthlySummary(input.instruction)
      ? [
          "Before you answer, check the draft:",
          "- one level-1 heading with the report title",
          "- a level-2 Monthly Overview paragraph",
          "- one level-2 section per week, headed with the week title exactly as the subpage text writes it, dates included",
          "- each week section has a \"Support: N ticket conversations.\" line and at least three \"Key Highlights:\" bullets from that week",
          "- then level-2 Monthly Highlights and Challenges & Continuing Priorities",
          "- the month page link last, if one was given",
          "- every figure taken from the week text you were shown, never invented",
          "- write the whole summary even when a week has no figure: say the figure is to be confirmed in that week"
        ].join("\n")
      : [
          "Before you answer, check the draft:",
          ...(toggleTargets.length ? ["- if the requested destination matches an existing toggle heading on the open page, target its exact id and do not create a page"] : []),
          "- ten numbered level-3 sections, 1 to 10, in the order the rules list them — count them",
          "- section 5 holds the metrics table, then a Metric Definitions list, one line per metric, no numbers",
          "- section 7 is a numbered list of next-week focus",
          "- develop each section with source-backed explanation and relevant details from the instruction; generally use two to four sentences where the notes support it",
          "- connect related facts into clear prose and bullets; do not repeat the same metric in sections 1 to 4",
          "- a section with genuinely nothing to report gets one concise sentence, not filler",
          "- carry forward previous-week focus only as pending/ongoing unless this week's notes confirm completion",
          "- write all ten even when a figure is missing: say it is to be confirmed in that section, and ask a question only when the report cannot be written at all"
        ].join("\n");

  const heading = input.pinnedPath
    ? `You are writing into: ${input.pinnedPath}`
    : input.page
      ? `Blocks of the page you were shown (${input.page.title}):`
      : 'No page is open, so you cannot patch. Use "replace" or "append" on one of the listed pages, or "create".';

  return [
    conversation,
    "",
    "Pages you can write to:",
    candidates,
    "",
    tree,
    "",
    heading,
    outline || "(empty page)",
    toggleTargetText,
    "",
    subpages,
    "",
    reference,
    "",
    priorWeekFocus,
    "",
    input.formatSample
      ? [
          "Format sample (shape only — its figures, names, dates and links belong to an older period; copy the structure, never the content):",
          input.formatSample
        ].join("\n")
      : "",
    "",
    example,
    "",
    input.pinnedPath ? 'Write into that page: "patch" if the instruction changes specific lines, "append" for a new section, "replace" to rewrite it.' : "",
    history,
    "Instruction:",
    input.instruction.trim(),
    "",
    checklist
  ].filter((line) => line !== "").join("\n");
}

/**
 * The draft as Markdown, for the moderator to copy into the editor instead of
 * applying it. Headings keep their level, tables keep their columns.
 */
export function blocksToMarkdown(blocks: PageBlock[], depth = 0): string {
  const lines: string[] = [];
  for (const block of blocks) {
    const indent = "  ".repeat(depth);
    if (block.type === "heading") {
      lines.push("", `${"#".repeat(block.level ?? 3)} ${block.text}`, "");
    } else if (block.type === "toggle") {
      lines.push("", `${"#".repeat((block.level ?? 3) + 1)} ${block.text}`, "");
      if (block.children?.length) lines.push(blocksToMarkdown(block.children, depth + 1).trim(), "");
    } else if (block.type === "table") {
      const rows = block.table?.rows ?? [];
      const width = rows[0]?.length ?? 0;
      if (!rows.length) continue;
      lines.push("");
      rows.forEach((row, index) => {
        const cells = Array.from({ length: width }, (_, cell) => ` ${(row[cell] ?? "").replace(/\|/g, "\\|")} `);
        lines.push(`|${cells.join("|")}|`);
        if (index === 0 && block.table?.header) {
          lines.push(`|${Array.from({ length: width }, () => "---").join("|")}|`);
        }
      });
      lines.push("");
    } else if (block.type === "image") {
      lines.push(`${indent}![${block.text || "image"}](${block.image?.url ?? ""})`);
    } else if (block.type === "subpage") {
      continue;
    } else {
      const text = (block.text ?? "").trim();
      if (!text) continue;
      lines.push(...text.split(/\r?\n/).map((line) => `${indent}${line}`), "");
    }
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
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
    if (candidate.op === "insert_after" || candidate.op === "append_children") {
      operations.push({
        op: candidate.op,
        id,
        blocks: sanitizeBlocks(normaliseModelBlocks(candidate.blocks))
      });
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
    ? candidate.questions
      .map((value) =>
        typeof value === "string"
          ? asString(value, 300)
          : asString((value as Record<string, unknown> | null)?.text, 300)
            || asString((value as Record<string, unknown> | null)?.question, 300)
      )
      .filter(Boolean)
      .slice(0, MAX_QUESTIONS)
    : [];

  return {
    mode,
    targetPageId: asString(candidate.targetPageId, 64) || null,
    newPageParentId: asString(candidate.newPageParentId, 64) || null,
    targetToggleId: asString(candidate.targetToggleId, 64) || null,
    targetPath: Array.isArray(candidate.targetPath)
      ? candidate.targetPath
        .map((value) => asString(value, MAX_TARGET_PATH_TITLE))
        .filter(Boolean)
        .slice(0, MAX_TARGET_PATH_DEPTH)
      : [],
    title: asString(candidate.title, 300) || null,
    blocks: sanitizeBlocks(normaliseModelBlocks(candidate.blocks)),
    operations: parseOperations(candidate.operations),
    summary: asString(candidate.summary, MAX_SUMMARY_LENGTH),
    questions,
    reply: asString(candidate.reply, AI_MAX_REPLY_LENGTH)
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
/**
 * Resolve "week 1 ng december" into the page it names, creating the parts that
 * do not exist yet. Matching is by title, case-insensitively, walking down from
 * the top so a second "Week 1" under another month is never picked by mistake.
 */
export function resolveDraftPath(
  payload: AiDraftPayload,
  options: {
    explicitPageId: string | null;
    openPageId: string | null;
    outlinedPageId: string | null;
    allowedPageIds: Set<string>;
    pages: Array<{ id: string; title: string | null; parent_id: string | null }>;
  }
): DraftTarget & { createTitles: string[] } {
  const fallback = resolveDraftTarget(payload, options);
  // A pick in the panel is final.
  if (options.explicitPageId) {
    return { ...fallback, createTitles: [] };
  }

  // A toggle always lives inside an existing page; it can never be a new-page path.
  if (payload.targetToggleId) {
    const pageId = payload.targetPageId && options.allowedPageIds.has(payload.targetPageId)
      ? payload.targetPageId
      : options.openPageId && options.allowedPageIds.has(options.openPageId)
        ? options.openPageId
        : null;
    if (pageId) return { pageId, parentId: null, mode: "patch", createTitles: [] };
  }

  // A path is meaningful only for a new page when no toggle target was selected.
  if (payload.targetPath.length === 0) return { ...fallback, createTitles: [] };

  const normalise = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");
  const titles = payload.targetPath.map(normalise);
  let parentId: string | null = null;
  let matched: { id: string; title: string | null; parent_id: string | null } | null = null;
  let index = 0;

  for (; index < titles.length; index += 1) {
    const found = options.pages.find((page) =>
      options.allowedPageIds.has(page.id)
      && page.parent_id === parentId
      && normalise(page.title ?? "") === titles[index]
    );
    if (!found) break;
    matched = found;
    parentId = found.id;
  }

  if (index === titles.length && matched) {
    const mode: AiDraftMode = payload.mode === "create" ? "replace" : payload.mode;
    return { pageId: matched.id, parentId: null, mode: mode === "patch" && matched.id !== options.outlinedPageId ? "replace" : mode, createTitles: [] };
  }

  // Everything from the first unmatched title down has to be created, in order.
  const createTitles = payload.targetPath.slice(index);
  return {
    pageId: null,
    parentId,
    mode: "create",
    createTitles
  };
}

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

  // A choice made in the panel is final. "create" becomes a replace because the
  // page the moderator pointed at already exists.
  if (options.explicitPageId) {
    const pageId = options.explicitPageId;
    const mode: AiDraftMode =
      payload.mode === "patch" && pageId === options.outlinedPageId
        ? "patch"
        : payload.mode === "patch" || payload.mode === "create"
          ? "replace"
          : payload.mode;
    return { pageId, parentId: null, mode };
  }

  if (payload.mode === "create") {
    return { pageId: null, parentId: allowedParent, mode: "create" };
  }

  const pageId =
    (payload.targetPageId && options.allowedPageIds.has(payload.targetPageId) ? payload.targetPageId : null)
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
/** A contract address is a wall of digits that must not whitelist anything. */
const HEX_ADDRESS_PATTERN = /0x[0-9a-fA-F]{16,}/g;
/**
 * Week numbers, dates and clock times are not report figures. "week 4 of
 * november" and "2026-11-23" used to be demanded back from the draft as if the
 * moderator had given a metric.
 */
const LIST_MARKER_PATTERN = /(^|\n)\s*\d{1,2}[.)](?=\s)/g;
const MONTH_NAME = "january|february|march|april|may|june|july|august|september|october|november|december"
  + "|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec";
const NON_FIGURE_PATTERN = new RegExp(
  [
    String.raw`\bweek\s*\d+\b`,
    String.raw`\b\d{4}-\d{1,2}-\d{1,2}\b`,
    String.raw`\b\d{1,2}\/\d{1,2}\/\d{2,4}\b`,
    String.raw`\b(?:19|20)\d{2}\b`,
    String.raw`\b\d{1,2}:\d{2}\b`,
    // "November 24–30", "november 15 to 21", "24–30 November".
    String.raw`\b(?:${MONTH_NAME})\s+\d{1,2}(?:\s*(?:–|-|to)\s*\d{1,2})?\b`,
    String.raw`\b\d{1,2}(?:\s*(?:–|-)\s*\d{1,2})?\s+(?:${MONTH_NAME})\b`
  ].join("|"),
  "gi"
);

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19
};
const TENS_WORDS: Record<string, number> = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90
};

function normaliseNumber(value: string): string {
  const stripped = value.replace(/,/g, "");
  const asNumber = Number(stripped);
  return Number.isFinite(asNumber) ? String(asNumber) : stripped;
}

/**
 * Figures written as digits. Query strings count — `?from=2026-11-23` really does
 * put 2026, 11 and 23 in the instruction, and a report citing that period is not
 * inventing them. A contract address does not count: it would whitelist dozens
 * of unrelated numbers.
 */
export function collectNumbers(text: string): Set<string> {
  const withoutAddresses = text
    .replace(HEX_ADDRESS_PATTERN, " ")
    // "1. Moderation & Community Health" is a list marker, not a figure.
    .replace(LIST_MARKER_PATTERN, "$1 ")
    .replace(NON_FIGURE_PATTERN, " ");
  const found = new Set<string>();
  for (const match of withoutAddresses.match(NUMBER_PATTERN) ?? []) found.add(normaliseNumber(match));
  return found;
}

/** Figures written as words, so "two reported issues" still counts as a 2. */
export function collectNumberWords(text: string): Set<string> {
  const words = text.toLowerCase().replace(/[^a-z\s-]/g, " ").split(/[\s-]+/).filter(Boolean);
  const found = new Set<string>();
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    const tens = TENS_WORDS[word];
    if (tens) {
      const next = NUMBER_WORDS[words[index + 1]];
      if (next && next < 10) {
        found.add(String(tens + next));
        index += 1;
      } else {
        found.add(String(tens));
      }
      continue;
    }
    if (NUMBER_WORDS[word]) found.add(String(NUMBER_WORDS[word]));
  }
  return found;
}

function blockTextForNumbers(blocks: PageBlock[], into: string[]): void {
  for (const block of blocks) {
    const isNumberedSectionHeading = block.type === "heading"
      && (block.level === 2 || block.level === 3)
      && /^\s*\d{1,2}[.)]\s/.test(block.text ?? "");
    if (block.text && !isNumberedSectionHeading) into.push(block.text);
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

/**
 * The other direction: figures the moderator gave that the draft never uses.
 * A report that quietly drops "49 participants" reads as complete and is not,
 * and no check of what the draft *added* will catch that.
 *
 * Only what the moderator typed is required. Figures that live inside a
 * reference URL may be cited, but leaving them out is not an omission.
 */
export function findUnusedNumbers(
  instruction: string,
  blocks: PageBlock[],
  operations: BlockOperation[]
): string[] {
  const required = collectNumbers(instruction.replace(URL_PATTERN, " "));
  if (required.size === 0) return [];

  const texts: string[] = [];
  blockTextForNumbers(blocks, texts);
  for (const operation of operations) {
    if (operation.op === "update") texts.push(operation.text);
    if (operation.op === "insert_after") blockTextForNumbers(operation.blocks, texts);
  }
  const written = texts.join("\n");
  const used = collectNumbers(written);
  for (const value of collectNumberWords(written)) used.add(value);

  const missing = [...required].filter((value) => !used.has(value));
  if (missing.length === 0) return [];
  const shown = missing.slice(0, 8).join(", ");
  const more = missing.length > 8 ? ` and ${missing.length - 8} more` : "";
  return [
    `Figures from your instruction that this draft does not use: ${shown}${more}. Add them, or check whether something was dropped.`
  ];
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
  choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
};

export interface AiDraftInput {
  instruction: string;
  page: Page | null;
  candidates: PageCandidate[];
  openPageId: string | null;
  pinnedPath?: string | null;
  referencePage?: Page | null;
  referencePath?: string | null;
  exampleReport?: string | null;
  conversationOnly?: boolean;
  pageOutline?: string | null;
  subpageText?: string | null;
  priorWeekFocus?: string | null;
  history?: AiChatMessage[];
  /** A pasted report to copy the shape of; its figures and dates are examples. */
  formatSample?: string | null;
  /** Ask for the notes instead of writing a report from nothing. */
  askForNotes?: boolean;
}

/** A request to write a report, as opposed to a report pasted as a sample. */
const REPORT_REQUEST = /\b(?:do my report|make my report|write my report|my weekly report|report ko|gawa(?:n)? mo(?: ako)?(?: ng)? report|gawan mo ako ng report)\b/i;

const MONTH_WORD = /\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\b/gi;

/**
 * A pasted report is a format to follow, not the period to write about. Its own
 * "November 15–23, 2026 | Week 3" line decided the target month before this
 * existed, and its figures counted as data the moderator had supplied. Split it
 * out and keep the notes.
 */
export function splitFormatSample(text: string): { notes: string; sample: string } {
  const lines = text.split(/\r?\n/);
  // "… tulad nito " # Betz Lenz …" is how a report is pasted from a chat: the
  // opening quote and the first heading share a line with the request, so the
  // split has to happen inside that line.
  let startLine = -1;
  let startColumn = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const quoted = lines[index].match(/["'“”«»]\s*#{1,2}\s+\S/);
    if (quoted?.index !== undefined) {
      startLine = index;
      startColumn = quoted.index + quoted[0].indexOf("#");
      break;
    }
    if (/^\s*#{1,2}\s+\S/.test(lines[index])) {
      startLine = index;
      startColumn = lines[index].indexOf("#");
      break;
    }
  }
  if (startLine < 0) return { notes: text, sample: "" };
  const headings = lines.slice(startLine).filter((line) => /^\s*#{2,4}\s+\S/.test(line)).length;
  if (headings < 3) return { notes: text, sample: "" };
  // The notes usually follow the sample, sometimes with the request in front.
  // The request line is the boundary; without one the sample runs to the end.
  const request = lines.findIndex((line, index) => index > startLine && REPORT_REQUEST.test(line));
  const end = request > startLine ? request : lines.length;
  return {
    notes: [...lines.slice(0, startLine), lines[startLine].slice(0, startColumn), ...lines.slice(end)]
      .join("\n")
      .trim(),
    sample: [lines[startLine].slice(startColumn), ...lines.slice(startLine + 1, end)].join("\n").trim()
  };
}

/**
 * A report was asked for and nothing to write it from was given: no figure, no
 * link, only the month and the week. The answer is the notes, not a report.
 */
export function asksForReportWithoutNotes(text: string): boolean {
  if (!REPORT_REQUEST.test(text)) return false;
  const rest = text
    .replace(/\b(?:week|linggo)\s*\d{1,2}\b/gi, " ")
    .replace(MONTH_WORD, " ")
    .replace(/\b20\d{2}\b/g, " ");
  if (/https?:\/\//i.test(rest)) return false;
  if (/\d/.test(rest)) return false;
  return rest.split(/\s+/).filter(Boolean).length < 25;
}

const WEEKLY_SECTION_COUNT = 10;

const WEEKLY_SECTIONS = [
  "Moderation & Community Health",
  "User Support & Onboarding",
  "Recurring Issues & Technical Follow-ups",
  "Community & Ecosystem Support",
  "Metrics, Figures & Evidence",
  "Key Outcomes",
  "Next Week Focus Areas",
  "Challenges Encountered",
  "Additional Notes & Recommendations",
  "Overall Contribution"
];

const SECTION_NUMBER = /^\s*(\d{1,2})[.)]\s*/;

/**
 * The model writes "6. Key Outcomes During this reporting period, I handled 40
 * support ticket conversations" as one heading, so the section loses its body.
 * When the heading carries a known section title and more text after it, the
 * title stays the heading and the rest becomes a paragraph.
 */
function splitMergedHeadings(blocks: PageBlock[]): PageBlock[] {
  const out: PageBlock[] = [];
  for (const block of blocks) {
    if (block.type !== "heading" || block.level !== 3) {
      out.push(block);
      continue;
    }
    const text = block.text ?? "";
    const number = Number(SECTION_NUMBER.exec(text)?.[1] ?? 0);
    const title = WEEKLY_SECTIONS[number - 1];
    if (!title || !text.startsWith(`${number}. ${title}`)) {
      out.push(block);
      continue;
    }
    const rest = text.slice(`${number}. ${title}`.length).replace(/^[\s:–—-]+/, "").trim();
    out.push({ ...block, text: `${number}. ${title}` });
    if (rest) out.push({ ...block, type: "paragraph", level: undefined, text: rest } as PageBlock);
  }
  return out;
}

/**
 * Sections come back in the order the model happened to write them: a
 * continuation that supplies 1 to 5 after a first reply that held 6 to 10 lands
 * them at the end. Group the blocks by section number so the page reads 1 to 10.
 */
function orderSections(blocks: PageBlock[]): PageBlock[] {
  const prefix: PageBlock[] = [];
  const groups = new Map<number, PageBlock[]>();
  let current = 0;
  for (const block of blocks) {
    if (isSectionHeading(block)) {
      const number = sectionNumber(block);
      if (number > 0) {
        current = number;
        if (!groups.has(number)) groups.set(number, []);
        groups.get(number)!.push(block);
        continue;
      }
    }
    if (current === 0) prefix.push(block);
    else groups.get(current)!.push(block);
  }
  const ordered = [...prefix];
  for (const number of [...groups.keys()].sort((a, b) => a - b)) ordered.push(...groups.get(number)!);
  return ordered;
}

/**
 * A numbered section, at either level. The model sometimes answers "1.
 * Moderation & Community Health" as an h2 instead of the h3 the prompt asks
 * for; counting only h3 said the draft had no sections, so nothing was asked
 * for and a five-section report was offered as complete.
 */
function isSectionHeading(block: PageBlock): boolean {
  if (block.type !== "heading") return false;
  if (block.level !== 2 && block.level !== 3) return false;
  return Number(SECTION_NUMBER.exec(block.text ?? "")?.[1] ?? 0) > 0;
}

function sectionNumber(block: PageBlock): number {
  return Number(SECTION_NUMBER.exec(block.text ?? "")?.[1] ?? 0);
}

/** The numbered sections a draft already has. */
function sectionsWritten(blocks: PageBlock[]): number[] {
  return blocks.filter(isSectionHeading).map(sectionNumber).filter((value) => value > 0);
}

function sectionGroups(blocks: PageBlock[]): Map<number, PageBlock[]> {
  const groups = new Map<number, PageBlock[]>();
  let current = 0;
  for (const block of blocks) {
    if (isSectionHeading(block)) {
      const number = sectionNumber(block);
      if (number > 0) {
        current = number;
        if (!groups.has(number)) groups.set(number, []);
      }
    }
    if (current > 0) groups.get(current)!.push(block);
  }
  return groups;
}

/** "Nothing to report" is an answer, not a thin section: do not pad it. */
const NOTHING_TO_REPORT = /\b(?:nothing to report|no (?:new |other |additional |major |further )?(?:issues?|challenges?|updates?|activities?|changes?|items?|work|concerns?)(?:\s+(?:were|was|reported|identified|noted|to report))?|none reported|not mentioned)\b/i;

function sentenceCount(blocks: PageBlock[]): number {
  const text: string[] = [];
  blockTextForNumbers(blocks, text);
  return (text.join(" ").match(/[.!?](?:\s|$)/g) ?? []).length;
}

function hasTable(blocks: PageBlock[]): boolean {
  return blocks.some((block) => block.type === "table" || (block.children ?? []).some((child) => child.type === "table"));
}

function hasList(blocks: PageBlock[]): boolean {
  return blocks.some((block) => /^\s*(?:[-*•]|\d{1,2}[.)])\s/.test(block.text ?? ""));
}

/**
 * Which sections are too thin to keep. The template asks for two to four
 * sentences per section, a table in 5 and a numbered list in 7. An eighteen-word
 * count let one long sentence through, and that is what a thin report looked
 * like: every section present, every section one line.
 */
function sectionsNeedingDetail(blocks: PageBlock[]): number[] {
  return [...sectionGroups(blocks).entries()]
    .filter(([number, section]) => {
      const bodyBlocks = section.filter((block) => !isSectionHeading(block));
      const text: string[] = [];
      blockTextForNumbers(bodyBlocks, text);
      if (NOTHING_TO_REPORT.test(text.join(" ").toLowerCase())) return false;
      if (number === 5) return !hasTable(bodyBlocks);
      if (number === 7) return !hasList(bodyBlocks);
      return sentenceCount(bodyBlocks) < 2 && !hasList(bodyBlocks);
    })
    .map(([number]) => number);
}

function mergeSectionContinuation(original: PageBlock[], continuation: PageBlock[], requested: number[]): PageBlock[] {
  const base = splitMergedHeadings(original);
  const next = splitMergedHeadings(continuation);
  const groups = sectionGroups(base);
  const replacements = sectionGroups(next);
  for (const number of requested) {
    const replacement = replacements.get(number);
    if (replacement?.length) groups.set(number, replacement);
  }
  const firstSection = base.findIndex(isSectionHeading);
  const prefix = firstSection < 0 ? base : base.slice(0, firstSection);
  return orderSections([
    ...prefix,
    ...[...groups.keys()].sort((a, b) => a - b).flatMap((number) => groups.get(number) ?? [])
  ]);
}

async function requestOnce(input: AiDraftInput, extra: string): Promise<AiDraftPayload> {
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
          // ~60,000 characters of report. The provider's ceiling for
          // gpt-4o-mini is 16,384 output tokens; anything above it is rejected.
          max_tokens: 16384,
          temperature: 0.2,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: buildAiSystemPrompt() },
            { role: "user", content: extra ? `${buildAiUserPrompt(input)}\n\n${extra}` : buildAiUserPrompt(input) }
          ]
        })
      },
      { timeoutMs: aiRequestTimeoutMs(), retries: 0 }
    );
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    if (aborted) {
      throw new AiAssistantError(
        `The assistant took longer than ${Math.round(aiRequestTimeoutMs() / 1000)}s and was stopped. `
        + "Try again, or send a shorter instruction."
      );
    }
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
  // A report cut off at the token limit parses as valid JSON only by accident.
  // Better to say so than to store half a report that looks finished.
  if (data?.choices?.[0]?.finish_reason === "length") {
    throw new AiAssistantError(
      "The reply was cut off before the report was finished. Ask for fewer sections, or write it in two drafts."
    );
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new AiAssistantError("The assistant returned an empty reply.");
  }

  return parseAiDraftPayload(content);
}

/** "Week 1", "Week 12": the label a weekly report carries. */
const WEEK_LABEL = /\bweek\s*\d{1,2}\b/i;

/** Every heading text in a block tree, for looking at what the draft says. */
function headingText(blocks: PageBlock[], into: string[] = []): string[] {
  for (const block of blocks) {
    if (block.type === "heading" && block.text) into.push(block.text);
    if (block.children?.length) headingText(block.children, into);
  }
  return into;
}

/**
 * A small model stops in the middle of the ten-section template: the raw reply
 * ended at the heading "6. Key Outcomes" with finish_reason "stop". So a report
 * that arrives with sections missing is asked for the rest, twice at most, and
 * the blocks are joined. Nothing is written twice: the continuation is told
 * which sections exist and which are missing.
 */
export async function requestAiDraft(input: AiDraftInput): Promise<AiDraftPayload> {
  if (input.askForNotes && asksForReportWithoutNotes(input.instruction)) {
    const question = input.formatSample
      ? "I have the format. Which month and week is this report for, and what are the notes — the figures, the links and what happened? If there are no notes, say \"general\" and I will write it from the dashboard figures."
      : "Paste your notes for this period — the figures, the links and what happened — and I will write the report. If there are none, say \"general\" and I will write it from the dashboard figures.";
    return {
      mode: "create", targetPageId: null, newPageParentId: null, targetToggleId: null, targetPath: [],
      title: null, blocks: [], operations: [], summary: "", questions: [question], reply: question
    };
  }
  const payload = await requestOnce(input, "");
  if (input.conversationOnly || payload.blocks.length === 0 || payload.questions.length > 0) return payload;
  if (wantsMonthlySummary(input.instruction)) return payload;
  // The instruction is not the only evidence: "dit mo ilagay sa weeek 1 ng month
  // of december" has a typo, so parseReportPeriod found no week, the completion
  // rule never ran, and a five-section reply was offered as the whole report.
  // The draft itself says "December Week 1", and that is enough.
  const weeklyRequest =
    parseReportPeriod(input.instruction).weekNumber !== null
    || /\bweekly\b/i.test(input.instruction)
    || payload.targetPath.some((title) => WEEK_LABEL.test(title))
    || headingText(payload.blocks).some((text) => WEEK_LABEL.test(text));
  if (!weeklyRequest) return payload;

  for (let round = 0; round < 2; round += 1) {
    const written = sectionsWritten(payload.blocks);
    if (written.length === 0) break;
    const missing = Array.from({ length: WEEKLY_SECTION_COUNT }, (_, index) => index + 1)
      .filter((number) => !written.includes(number));
    const underdeveloped = wantsCopy(input.instruction) ? [] : sectionsNeedingDetail(payload.blocks);
    const requested = [...new Set([...missing, ...underdeveloped])].sort((a, b) => a - b);
    if (requested.length === 0) break;

    const done = written.length > 0 ? `Sections already written: ${written.join(", ")}.` : "";
    const weak = underdeveloped.length ? `Sections present but too brief to be useful: ${underdeveloped.join(", ")}.` : "";
    const extra = wantsCopy(input.instruction)
      ? [
          `Continue the same copy. ${done}`,
          `Copy sections ${requested.join(", ")} from the reference exactly as they are written there: the same headings, the same sentences, the same figures.`,
          "Change nothing and add nothing that the reference does not have."
        ].join("\n")
      : [
          `Continue the same report. ${done} ${weak}`,
          `Write complete replacement versions of sections ${underdeveloped.join(", ") || "(none)"} and add missing sections ${missing.join(", ") || "(none)"}. Only output the numbered sections ${requested.join(", ")}, each with its heading and full body.`,
          "For replacements, use all relevant facts already in the instruction and preserve every supplied name, date, figure and link. Expand only with source-grounded explanation; do not invent detail or repeat sections that are not listed. Keep the report's existing target and mode."
        ].join("\n");

    const rest = await requestOnce(input, extra);
    const returned = sectionGroups(splitMergedHeadings(rest.blocks));
    if (!requested.some((number) => returned.has(number))) break;
    payload.blocks = mergeSectionContinuation(payload.blocks, rest.blocks, requested);
    if (rest.summary && !payload.summary) payload.summary = rest.summary;
  }

  if (!input.conversationOnly && sectionsWritten(payload.blocks).length > 0) {
    payload.blocks = orderSections(splitMergedHeadings(payload.blocks));
    const written = new Set(sectionsWritten(payload.blocks));
    const missing = Array.from({ length: WEEKLY_SECTION_COUNT }, (_, index) => index + 1)
      .filter((number) => !written.has(number));
    if (missing.length > 0) {
      throw new AiAssistantError(
        `The weekly report could not be completed: section${missing.length === 1 ? "" : "s"} `
        + `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} still missing. Nothing was saved; please try again.`
      );
    }
  }
  return payload;
}
