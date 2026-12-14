import { TEAM_SCHEDULE } from "../../src/lib/team-schedule.js";
import { AI_REPORT_TEXT_LIMIT, clearAiMessages, listAiMessages, recordAiReport } from "../../src/lib/ai-messages.js";
import { findRegistrationByUser, getMemberProfile, listMemberProfiles, listRegistrations } from "../../src/lib/repository.js";
import {
  buildPageTree,
  collectDescendantIds,
  createPage,
  deletePage,
  getPageById,
  getPageByShareToken,
  isPublicGuestPageId,
  isValidShareToken,
  listPageContents,
  listPageShareLinks,
  listPageSummaries,
  sanitizeBlocks,
  updatePage,
  wouldCreateCycle
} from "../../src/lib/pages.js";
import { optionalEnv } from "../../src/lib/config.js";
import { getSupabase, type Page, type PageBlock, type SupabaseRestClient } from "../../src/lib/supabase.js";
import {
  AI_DRAFT_TTL_SECONDS,
  AI_MAX_FORMAT_SAMPLE_LENGTH,
  AI_MAX_INSTRUCTION_LENGTH,
  findPageNamedIn,
  AiAssistantError,
  findUnknownBlockIds,
  findUnusedNumbers,
  findUnverifiedNumbers,
  getAiModel,
  isAiAdmin,
  isAiConfigured,
  blocksToMarkdown,
  countContentBlocks,
  splitFormatSample,
  findWeekToggleByNumber,
  pageOutlineText,
  subpageContextText,
  prioritiseOutlineRows,
  blocksPlainText,
  pagePlainText,
  normaliseHistory,
  requestAiDraft,
  isConversationalInstruction,
  isInformationalQuestion,
  extractPreviousWeekFocus,
  selectPreviousWeekReport,
  monthNameOfTitle,
  parseReportPeriod,
  findPreviousReportPageId,
  resolveDraftPath,
  resolveDraftTarget,
  type DraftTarget,
  type PageCandidate
} from "../../src/lib/ai-assistant.js";
import { REPORT_EXAMPLE } from "../../src/lib/report-example.js";
import { applyBlockOperations, findBlockById, type BlockOperation } from "../../src/lib/page-blocks.js";
import {
  consumeAiDraft,
  createAiDraft,
  getAiDraft,
  isDraftExpired,
  type AiDraftRow
} from "../../src/lib/ai-drafts.js";
import { MAX_IMAGE_BYTES, decodeBase64Image, detectImageFormat, storePageImage } from "../../src/lib/page-images.js";
import { getStorage } from "../../src/lib/storage.js";
import {
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  createSessionCookie,
  getBotToken,
  getSessionSecret,
  readSessionCookie,
  verifyInitData,
  verifyLoginWidget,
  type Session
} from "../../src/lib/telegram-auth.js";

function sendJson(response: any, statusCode: number, payload: unknown) {
  response.statusCode = statusCode;
  response.setHeader("content-type", "application/json");
  response.setHeader("cache-control", "no-store");
  response.end(JSON.stringify(payload));
}

/**
 * Rejects a state-changing request whose Origin is another site.
 *
 * The session cookie is SameSite=None so it survives the Telegram Web/Desktop
 * iframe, and a None cookie is attached to cross-site requests too. That would
 * let a hostile page POST to these endpoints with the member's cookie. Browsers
 * send Origin on cross-site POSTs (and same-origin ones), so a mismatch is a
 * forgery. A missing Origin is allowed: non-browser callers and the test suite
 * send none, and they are not the CSRF threat.
 */
/**
 * The site the report will be read on. A link the model writes goes into a page
 * that gets pasted into Discourse, so a relative "/?page=" would not survive.
 */
function publicBaseUrl(request: any): string {
  const configured = (optionalEnv("PUBLIC_BASE_URL") || "").replace(/\/$/, "");
  if (configured) return configured;
  const host = request.headers?.["x-forwarded-host"] ?? request.headers?.host ?? request.headers?.Host;
  if (!host) return "";
  const proto = String(request.headers?.["x-forwarded-proto"] ?? "").split(",")[0].trim() || "https";
  return `${proto}://${String(host).split(",")[0].trim()}`;
}

function isCrossSite(request: any): boolean {
  const origin = request.headers?.origin ?? request.headers?.Origin;
  if (!origin) return false;
  const host = request.headers?.["x-forwarded-host"] ?? request.headers?.host ?? request.headers?.Host;
  if (!host) return false;
  try {
    return new URL(origin).host !== String(host).split(",")[0].trim();
  } catch {
    return true;
  }
}

function readCookie(request: any, name: string): string | undefined {
  const header = request.headers?.cookie ?? request.headers?.Cookie ?? "";
  for (const part of String(header).split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

function isHttpsDeployment(): boolean {
  return Boolean(process.env.VERCEL || process.env.NETLIFY) || process.env.NODE_ENV === "production";
}

/**
 * Adds one Set-Cookie header without dropping the ones already set. The Netlify
 * adapter joins an array with ", ", so callers must not need two cookies on the
 * same response; every flow here sets at most one.
 */
function appendCookie(response: any, cookie: string) {
  const existing = response.getHeader?.("set-cookie");
  const cookies = Array.isArray(existing) ? [...existing] : existing ? [existing] : [];
  cookies.push(cookie);
  response.setHeader("set-cookie", cookies.length === 1 ? cookies[0] : cookies);
}

function setSessionCookie(response: any, value: string, maxAge: number) {
  // Telegram Web and Desktop render the Mini App inside a cross-site iframe, and
  // a Lax cookie is not sent there, so the login would appear to succeed and then
  // every authenticated call would 401. None is what an iframe needs, and None
  // demands Secure, which only holds over HTTPS. On a plain-HTTP dev host fall
  // back to Lax, because a browser rejects None without Secure outright.
  const sameSite = isHttpsDeployment() ? "None" : "Lax";
  const parts = [`${SESSION_COOKIE}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", `SameSite=${sameSite}`, `Max-Age=${maxAge}`];
  if (isHttpsDeployment()) parts.push("Secure");
  appendCookie(response, parts.join("; "));
}

async function readJsonBody(request: any): Promise<Record<string, unknown> | null> {
  if (request.body && typeof request.body === "object") return request.body as Record<string, unknown>;

  let raw = typeof request.body === "string" ? request.body : "";
  if (!raw && request[Symbol.asyncIterator]) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    raw = Buffer.concat(chunks).toString("utf8");
  }
  if (!raw) return null;

  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Identity-only Telegram login: verifies initData and sets a signed session cookie. */
async function handleAuth(request: any, response: any, mode: string): Promise<boolean> {
  const secret = getSessionSecret();

  if (mode === "logout") {
    setSessionCookie(response, "", 0);
    sendJson(response, 200, { ok: true, connected: null });
    return true;
  }

  if (mode === "me") {
    const session = secret ? await readSessionCookie(readCookie(request, SESSION_COOKIE), secret) : null;
    sendJson(response, 200, {
      ok: true,
      connected: session
        ? { member_id: session.memberId, member_name: session.memberName }
        : null
    });
    return true;
  }

  // The Login Widget renders in a browser and embeds the bot's public name,
  // which no frontend env var carries, so the server reports it.
  if (mode === "widget-config") {
    const botToken = getBotToken();
    const username = botToken ? await getBotUsername(botToken) : null;
    sendJson(response, 200, { ok: true, bot_username: username });
    return true;
  }

  if (mode === "login") {
    const botToken = getBotToken();
    if (!botToken || !secret) {
      sendJson(response, 503, { ok: false, error: "Login is not configured (missing TELEGRAM_BOT_TOKEN)." });
      return true;
    }

    const body = await readJsonBody(request);
    const initData = typeof body?.initData === "string" ? body.initData : "";
    const verified = await verifyInitData(initData, botToken);
    if (!verified) {
      sendJson(response, 401, { ok: false, error: "Telegram login could not be verified. Open the dashboard from the bot." });
      return true;
    }

    await grantSession(response, secret, verified.user.id);
    return true;
  }

  // Browser login: the Login Widget hands its signed payload to the page, which
  // forwards it here. Same roster check, same cookie as the Mini App.
  if (mode === "widget") {
    const botToken = getBotToken();
    if (!botToken || !secret) {
      sendJson(response, 503, { ok: false, error: "Login is not configured (missing TELEGRAM_BOT_TOKEN)." });
      return true;
    }

    const body = await readJsonBody(request);
    const verified = body ? await verifyLoginWidget(body, botToken) : null;
    if (!verified) {
      sendJson(response, 401, { ok: false, error: "Telegram login could not be verified. Try again." });
      return true;
    }

    await grantSession(response, secret, verified.user.id);
    return true;
  }

  return false;
}

/** Sets the session cookie for a verified Telegram account, or refuses it. */
async function grantSession(response: any, secret: string, telegramUserId: number): Promise<void> {
  const registration = await findRegistrationByUser(getSupabase(), telegramUserId);
  if (!registration) {
    sendJson(response, 403, { ok: false, error: "This Telegram account is not a registered team member." });
    return;
  }

  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const cookie = await createSessionCookie(
    {
      telegramUserId,
      memberId: registration.member_id,
      memberName: registration.member_name,
      exp
    },
    secret
  );
  setSessionCookie(response, cookie, SESSION_TTL_SECONDS);
  sendJson(response, 200, { ok: true, connected: { member_id: registration.member_id, member_name: registration.member_name } });
}

/**
 * The bot's `@username`, which the Login Widget embeds. Cached for the life of
 * the instance because it never changes. An empty string records a failed
 * lookup, so a broken token is not retried on every page load either.
 */
let cachedBotUsername: string | null = null;

async function getBotUsername(botToken: string): Promise<string | null> {
  if (cachedBotUsername !== null) return cachedBotUsername || null;
  try {
    const response = await fetch(`https://api.telegram.org/bot${botToken}/getMe`);
    const body = (await response.json()) as { ok?: boolean; result?: { username?: string } };
    cachedBotUsername = body?.ok && typeof body.result?.username === "string" ? body.result.username : "";
  } catch {
    cachedBotUsername = "";
  }
  return cachedBotUsername || null;
}

/** The signed session, or null when the request has no valid login. */
async function readSession(request: any): Promise<Session | null> {
  const secret = getSessionSecret();
  if (!secret) return null;
  return readSessionCookie(readCookie(request, SESSION_COOKIE), secret);
}

/**
 * Pages API, hosted here to stay within Vercel Hobby's 12-function limit.
 *
 * Reads of a shared page are public and keyed by the page's unguessable
 * `share_token` (an unlisted link). Everything else — listing the tree, creating,
 * renaming, saving, moving, deleting — requires a valid login, and only
 * the member who created a page may change or delete it.
 */
async function handlePages(request: any, response: any, url: URL): Promise<void> {
  const action = url.searchParams.get("action") || "list";
  const db = getSupabase();

  // Public: this explicitly allowlisted page ID is guest-readable, but never
  // writable. Other database IDs remain behind the authenticated editor API.
  if (action === "public-id") {
    const id = url.searchParams.get("id") || "";
    if (String(request.method ?? "GET").toUpperCase() !== "GET") {
      sendJson(response, 405, { ok: false, error: "Public pages are read-only." });
      return;
    }
    if (!isPublicGuestPageId(id)) {
      sendJson(response, 404, { ok: false, error: "Page not found." });
      return;
    }
    const page = await getPageById(db, id);
    if (!page) {
      sendJson(response, 404, { ok: false, error: "Page not found." });
      return;
    }
    const all = await listPageSummaries(db);
    const breadcrumb = buildBreadcrumb(all, page.id);
    const linkedIds = [...collectSubpageIds(page.content)];
    const trailIds = breadcrumb.slice(0, -1).map((crumb) => crumb.id);
    const withTokens = await listPageShareLinks(db, [...linkedIds, ...trailIds]);
    const byId = new Map(withTokens.map((row) => [row.id, row]));
    const linkedPages = linkedIds.map((linkedId) => byId.get(linkedId)).filter(Boolean);
    const trail = breadcrumb.map((crumb) => ({ ...crumb, share_token: byId.get(crumb.id)?.share_token }));
    sendJson(response, 200, { ok: true, page, breadcrumb: trail, linkedPages });
    return;
  }

  // Public: one page by share token. No login required so a shared link opens.
  if (action === "shared") {
    const token = url.searchParams.get("token") || "";
    if (!isValidShareToken(token)) {
      sendJson(response, 400, { ok: false, error: "Invalid share token." });
      return;
    }
    const page = await getPageByShareToken(db, token);
    if (!page) {
      sendJson(response, 404, { ok: false, error: "Page not found." });
      return;
    }
    const all = await listPageSummaries(db);
    const breadcrumb = buildBreadcrumb(all, page.id);
    // A subpage block carries only a page id, so the shared view needs the
    // linked subpages' own share links to open them, and the breadcrumb needs
    // its own so the trail can be walked back up. One query covers both: fetch
    // the tokens for every id the view can reach, then split them by role.
    const linkedIds = [...collectSubpageIds(page.content)];
    const trailIds = breadcrumb.slice(0, -1).map((crumb) => crumb.id);
    const withTokens = await listPageShareLinks(db, [...linkedIds, ...trailIds]);
    const byId = new Map(withTokens.map((row) => [row.id, row]));
    const linkedPages = linkedIds.map((id) => byId.get(id)).filter(Boolean);
    const trail = breadcrumb.map((crumb) => ({ ...crumb, share_token: byId.get(crumb.id)?.share_token }));
    sendJson(response, 200, { ok: true, page, breadcrumb: trail, linkedPages });
    return;
  }

  const session = await readSession(request);
  if (!session) {
    sendJson(response, 401, { ok: false, error: "Sign in to view team pages." });
    return;
  }

  if (action === "list") {
    const pages = await listPageSummaries(db);
    sendJson(response, 200, {
      ok: true,
      member: { member_id: session.memberId, member_name: session.memberName },
      tree: buildPageTree(pages),
      pages
    });
    return;
  }

  if (action === "get") {
    const id = url.searchParams.get("id") || "";
    const page = await getPageById(db, id);
    if (!page) {
      sendJson(response, 404, { ok: false, error: "Page not found." });
      return;
    }
    sendJson(response, 200, { ok: true, page });
    return;
  }

  if (action === "create") {
    const body = await readJsonBody(request);
    if (!body) {
      sendJson(response, 400, { ok: false, error: "Expected a JSON body." });
      return;
    }
    const parentId = typeof body.parentId === "string" && body.parentId ? body.parentId : null;
    if (parentId) {
      const parent = await getPageById(db, parentId);
      if (!parent) {
        sendJson(response, 404, { ok: false, error: "Parent page not found." });
        return;
      }
    }
    const page = await createPage(db, {
      parentId,
      title: typeof body.title === "string" ? body.title : "",
      content: sanitizeBlocks(body.content),
      memberId: session.memberId,
      memberName: session.memberName
    });
    sendJson(response, 201, { ok: true, page });
    return;
  }

  if (action === "update") {
    const id = url.searchParams.get("id") || "";
    const page = await getPageById(db, id);
    if (!page) {
      sendJson(response, 404, { ok: false, error: "Page not found." });
      return;
    }
    if (page.created_by_member_id !== session.memberId) {
      sendJson(response, 403, { ok: false, error: "Only the member who created this page can edit it." });
      return;
    }
    const body = await readJsonBody(request);
    if (!body) {
      sendJson(response, 400, { ok: false, error: "Expected a JSON body." });
      return;
    }

    let parentId: string | null | undefined;
    if (typeof body.parentId === "string" || body.parentId === null) {
      parentId = body.parentId === null || body.parentId === "" ? null : String(body.parentId);
      if (parentId && (await wouldCreateCycle(db, id, parentId))) {
        sendJson(response, 400, { ok: false, error: "A page cannot be moved inside itself." });
        return;
      }
      if (parentId && !(await getPageById(db, parentId))) {
        sendJson(response, 404, { ok: false, error: "Parent page not found." });
        return;
      }
    }

    const updated = await updatePage(db, id, {
      title: typeof body.title === "string" ? body.title : undefined,
      content: body.content === undefined ? undefined : sanitizeBlocks(body.content),
      parentId,
      memberId: session.memberId
    });
    sendJson(response, 200, { ok: true, page: updated });
    return;
  }

  if (action === "delete") {
    const id = url.searchParams.get("id") || "";
    const page = await getPageById(db, id);
    if (!page) {
      sendJson(response, 404, { ok: false, error: "Page not found." });
      return;
    }
    if (page.created_by_member_id !== session.memberId) {
      sendJson(response, 403, { ok: false, error: "Only the member who created this page can delete it." });
      return;
    }
    const all = await listPageSummaries(db);
    const removed = collectDescendantIds(all, id);
    await deletePage(db, id);
    sendJson(response, 200, { ok: true, deleted: removed.length });
    return;
  }

  if (action === "upload-image") {
    const body = await readJsonBody(request);
    if (!body) {
      sendJson(response, 400, { ok: false, error: "Expected a JSON body." });
      return;
    }
    const bytes = typeof body.data === "string" ? decodeBase64Image(body.data) : null;
    if (!bytes || bytes.length === 0) {
      sendJson(response, 400, { ok: false, error: "Expected base64 image data in `data`." });
      return;
    }
    if (bytes.length > MAX_IMAGE_BYTES) {
      sendJson(response, 413, {
        ok: false,
        error: `Image is too large. The limit is ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB after resizing.`
      });
      return;
    }
    const format = detectImageFormat(bytes);
    if (!format) {
      sendJson(response, 415, { ok: false, error: "Unsupported image format. Use JPEG, PNG, GIF or WebP." });
      return;
    }
    // Only the creator of the target page may attach images to it, mirroring the
    // edit rule for the page body.
    const pageId = url.searchParams.get("id") || "";
    if (pageId) {
      const page = await getPageById(db, pageId);
      if (!page) {
        sendJson(response, 404, { ok: false, error: "Page not found." });
        return;
      }
      if (page.created_by_member_id !== session.memberId) {
        sendJson(response, 403, { ok: false, error: "Only the member who created this page can add images to it." });
        return;
      }
    }

    const stored = await storePageImage(getStorage(), {
      bytes,
      format,
      memberId: session.memberId,
      pageId: pageId || "unassigned"
    });
    sendJson(response, 201, { ok: true, image: stored });
    return;
  }

  sendJson(response, 400, { ok: false, error: `Unknown pages action: ${action}` });
}

/** The chain of ancestors for a page, outermost first, for a shared-page header. */
function buildBreadcrumb(pages: { id: string; parent_id: string | null; title: string }[], pageId: string) {
  const byId = new Map(pages.map((page) => [page.id, page]));
  const chain: { id: string; title: string }[] = [];
  let cursor = byId.get(pageId);
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    chain.unshift({ id: cursor.id, title: cursor.title });
    cursor = cursor.parent_id ? byId.get(cursor.parent_id) : undefined;
  }
  return chain;
}

/** Ids referenced by `subpage` blocks anywhere in a page's block tree. */
function collectSubpageIds(blocks: PageBlock[]): Set<string> {
  const ids = new Set<string>();
  const visit = (list: PageBlock[]) => {
    for (const block of list) {
      if (block.type === "subpage" && block.pageId) ids.add(block.pageId);
      if (block.children?.length) visit(block.children);
    }
  };
  visit(blocks);
  return ids;
}

// ── Reporting assistant ──────────────────────────────────────────────────────
//
// Two steps, both admin-only: `draft` asks the model for blocks and stores them
// in `ai_drafts`; `apply` reads that row back and writes it to the page. The
// client only ever sends the draft id, so a preview cannot be swapped for
// different content between the confirmation and the write.

const AI_RATE_WINDOW_MS = 60 * 60 * 1000;
// Two budgets: every message costs a model call, but only a stored draft costs
// a review. A conversation must not use up the right to write a report.
const AI_RATE_MAX_REQUESTS = 60;
const AI_RATE_MAX_DRAFTS = 20;
const aiRequestTimes = new Map<string, number[]>();
const aiDraftTimes = new Map<string, number[]>();

/** Clears both buckets. Tests call it between cases; nothing else needs it. */
export function resetAiRateLimits(): void {
  aiRequestTimes.clear();
  aiDraftTimes.clear();
}

/** Counts this request against a bucket and says whether it was already full. */
function aiRateLimitExceeded(times: Map<string, number[]>, memberId: string, max: number): boolean {
  const now = Date.now();
  const recent = (times.get(memberId) ?? []).filter((at) => now - at < AI_RATE_WINDOW_MS);
  if (recent.length >= max) {
    times.set(memberId, recent);
    return true;
  }
  recent.push(now);
  times.set(memberId, recent);
  return false;
}

async function handleAiAssistant(request: any, response: any, url: URL): Promise<void> {
  const action = url.searchParams.get("action") || "status";

  if (action === "status") {
    const session = await readSession(request);
    sendJson(response, 200, {
      ok: true,
      configured: isAiConfigured(),
      model: getAiModel(),
      admin: isAiAdmin(session?.memberId)
    });
    return;
  }

  const session = await readSession(request);
  if (!session) {
    sendJson(response, 401, { ok: false, error: "Sign in to use the report assistant." });
    return;
  }
  if (!isAiAdmin(session.memberId)) {
    sendJson(response, 403, { ok: false, error: "The report assistant is limited to team admins." });
    return;
  }

  const db = getSupabase();

  if (action === "history") {
    const messages = await listAiMessages(db, session.memberId);
    sendJson(response, 200, {
      ok: true,
      messages: messages.map((message) => ({
        id: message.id,
        role: message.role,
        content: message.content,
        summary: message.summary,
        pageId: message.page_id,
        draftId: message.draft_id,
        createdAt: message.created_at
      }))
    });
    return;
  }

  if (action === "clear") {
    if (request.method !== "POST") {
      sendJson(response, 405, { ok: false, error: "Use POST to clear the conversation." });
      return;
    }
    await clearAiMessages(db, session.memberId);
    sendJson(response, 200, { ok: true });
    return;
  }

  if (action === "draft") {
    if (!isAiConfigured()) {
      sendJson(response, 503, { ok: false, error: "The report assistant is not configured yet." });
      return;
    }
    const body = await readJsonBody(request);
    if (!body) {
      sendJson(response, 400, { ok: false, error: "Expected a JSON body." });
      return;
    }
    // A pasted report is a format sample, not the period being written about:
    // its "November 15–23, 2026 | Week 3" line and its figures must not become
    // the target month and the supplied data.
    const { notes: instruction, sample: formatSample } = splitFormatSample(
      typeof body.instruction === "string" ? body.instruction.trim() : ""
    );
    if (!instruction) {
      sendJson(response, 400, { ok: false, error: "Write what the report should say." });
      return;
    }
    if (instruction.length > AI_MAX_INSTRUCTION_LENGTH) {
      sendJson(response, 400, { ok: false, error: `Keep the instruction under ${AI_MAX_INSTRUCTION_LENGTH} characters.` });
      return;
    }
    if (formatSample.length > AI_MAX_FORMAT_SAMPLE_LENGTH) {
      sendJson(response, 400, {
        ok: false,
        error: `The format sample is ${formatSample.length} characters; keep it under ${AI_MAX_FORMAT_SAMPLE_LENGTH}.`
      });
      return;
    }

    const history = normaliseHistory(body.history);
    // Only what the moderator typed counts as a source of figures; the model's
    // own earlier words must not become evidence for a later draft.
    const historyText = history
      .filter((message) => message.role === "user")
      .map((message) => message.content)
      .join("\n");
    const explicitPageId = typeof body.pageId === "string" && body.pageId ? body.pageId : null;
    const requestedOpenId = typeof body.openPageId === "string" && body.openPageId ? body.openPageId : null;
    const period = parseReportPeriod(instruction);
    const conversationOnly = isConversationalInstruction(instruction) || isInformationalQuestion(instruction);

    // Only pages this member created are offered to the model, so it can never
    // name a page the member could not edit anyway.
    const summaries = await listPageSummaries(db);
    const owned = summaries.filter((page) => page.created_by_member_id === session.memberId);
    const allowedPageIds = new Set(owned.map((page) => page.id));
    const pathOf = (id: string) =>
      buildBreadcrumb(summaries, id)
        .map((crumb) => crumb.title || "Untitled")
        .join(" / ");
    /**
     * The month a page belongs to: its own title, or the nearest ancestor that
     * carries one. "Week 1" says nothing about which month it is; the month
     * page above it does. Without the walk, a December request written into
     * November's "Week 1" looked like a page with no month at all.
     */
    const monthOf = (id: string): string | null => {
      let cursor: string | null = id;
      for (let depth = 0; cursor && depth < 6; depth += 1) {
        const row = summaries.find((candidate) => candidate.id === cursor);
        if (!row) return null;
        const month = monthNameOfTitle(row.title || "");
        if (month) return month;
        cursor = row.parent_id ?? null;
      }
      return null;
    };

    if (explicitPageId && !allowedPageIds.has(explicitPageId)) {
      sendJson(response, 403, { ok: false, error: "Only the member who created this page can edit it." });
      return;
    }

    // The page whose blocks the model may patch: the one the member picked, or
    // the one that is open. An open page owned by someone else is simply not
    // shown, rather than failing the request.
    let outlinedPageId = explicitPageId ?? (requestedOpenId && allowedPageIds.has(requestedOpenId) ? requestedOpenId : null);
    let automaticToggleTarget: { pageId: string; toggle: PageBlock } | null = null;
    if (!explicitPageId && !conversationOnly && period.monthName && period.weekNumber !== null) {
      const openSummary = owned.find((candidate) => candidate.id === outlinedPageId) ?? null;
      const monthPage = openSummary && monthNameOfTitle(openSummary.title || "") === period.monthName
        ? openSummary
        : [...owned].reverse().find((candidate) => monthNameOfTitle(candidate.title || "") === period.monthName) ?? null;
      if (monthPage) {
        const monthContent = await getPageById(db, monthPage.id);
        const toggle = monthContent ? findWeekToggleByNumber(monthContent.content, period.weekNumber) : null;
        if (toggle) {
          outlinedPageId = monthPage.id;
          automaticToggleTarget = { pageId: monthPage.id, toggle };
        }
      }
    }
    const page = outlinedPageId ? await getPageById(db, outlinedPageId) : null;
    if (outlinedPageId && !page) {
      sendJson(response, 404, { ok: false, error: "Page not found." });
      return;
    }

    // The page the moderator is looking at, when it is not the one being written
    // into, is offered as a read-only shape to copy: "do this week's report like
    // last week's" is the common case, and the model otherwise only ever sees one
    // page at a time.
    const referenceId =
      !automaticToggleTarget && requestedOpenId && requestedOpenId !== outlinedPageId && allowedPageIds.has(requestedOpenId)
        ? requestedOpenId
        : null;
    const openReferencePage = referenceId ? await getPageById(db, referenceId) : null;
    let referencePath = referenceId ? pathOf(referenceId) : null;

    // The whole tree goes to the model, not just the page that is open: "which
    // months still have no report" is a question about the structure, and the
    // model can only answer it if it can see the structure.
    const OUTLINE_MAX_PAGES = 150;
    const outlineRows = prioritiseOutlineRows(summaries, outlinedPageId, OUTLINE_MAX_PAGES);
    const contents = await listPageContents(db, outlineRows.map((row) => row.id));
    const blocksById = new Map(contents.map((row) => [row.id, countContentBlocks(row.content ?? [])]));
    const pageOutline = pageOutlineText(
      outlineRows.map((row) => ({
        id: row.id,
        parentId: row.parent_id,
        title: row.title,
        blockCount: blocksById.get(row.id) ?? 0,
        ownerName: row.created_by_member_id === session.memberId ? null : row.created_by_member_name,
        open: row.id === outlinedPageId
      }))
    );

    // A monthly summary cannot be written from counts: the model has to read the
    // weeks. Only the children of the page being written into are sent, so an
    // ordinary report costs the same as before.
    const contentById = new Map(contents.map((row) => [row.id, row.content ?? []]));
    const subpageTextFor = async (target: Page | null): Promise<string | null> => {
      if (!target) return null;
      const children = summaries.filter((row) => row.parent_id === target.id);
      if (children.length === 0) return null;
      const missing = children.filter((row) => !contentById.has(row.id)).map((row) => row.id);
      for (const row of await listPageContents(db, missing)) contentById.set(row.id, row.content ?? []);
      const links = await listPageShareLinks(db, [target.id, ...children.map((row) => row.id)]);
      const base = publicBaseUrl(request);
      const linkOf = new Map(links.map((row) => [row.id, `${base}/?page=${encodeURIComponent(row.share_token)}`]));
      const own = linkOf.get(target.id);
      return [
        own ? `This page's own link (use it for the archive line): ${own}` : "",
        subpageContextText(
          target.title || "Untitled",
          children.map((row) => ({
            title: row.title || "Untitled",
            link: linkOf.get(row.id) ?? null,
            blocks: contentById.get(row.id) ?? []
          }))
        )
      ].filter(Boolean).join("\n");
    };
    let subpageText = await subpageTextFor(page);

    const candidates: PageCandidate[] = owned
      .slice()
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
      .slice(0, 60)
      .map((candidate) => ({ id: candidate.id, title: candidate.title, path: pathOf(candidate.id) }));
    if (page && !candidates.some((candidate) => candidate.id === page.id)) {
      candidates.unshift({ id: page.id, title: page.title, path: pathOf(page.id) });
    }

    // "Good evening" after a report is a greeting, not a second report. The
    // model is told so, and whatever it sends back is dropped below: a chat turn
    // must never write, whatever the model decides.
    // The report written before this one is the shape to copy: how deep each
    // section goes, how the metrics were defined last time, what the previous
    // week promised for this one. The model sees one page at a time, so without
    // this it writes a thin report even when the instruction is thin.
    const previousReportId = findPreviousReportPageId(
      summaries.map((row) => ({ id: row.id, parentId: row.parent_id, title: row.title || "" })),
      blocksById,
      period,
      [outlinedPageId, explicitPageId].filter((id): id is string => Boolean(id))
    );
    const previousReportPage = previousReportId ? await getPageById(db, previousReportId) : null;
    const selectedPreviousReport = selectPreviousWeekReport(previousReportPage, period);
    const priorWeekFocus = previousReportPage ? extractPreviousWeekFocus(previousReportPage, period) : "";
    const previousWeekPage = previousReportPage && selectedPreviousReport
      ? { ...previousReportPage, ...selectedPreviousReport }
      : null;

    // The open page is a shape only when it belongs to the period being written.
    // "November week 4" with the December page open used to copy December.
    const openPageMonth = openReferencePage ? monthNameOfTitle(openReferencePage.title || "") : null;
    const openPageFits = !period.monthName || !openPageMonth || openPageMonth === period.monthName;
    const shapePage = (openPageFits ? openReferencePage : null) ?? previousWeekPage;
    if (shapePage) {
      referencePath = pathOf(shapePage.id);
      if (
        previousReportPage &&
        selectedPreviousReport &&
        selectedPreviousReport !== previousReportPage &&
        shapePage.id === previousReportPage.id
      ) {
        referencePath = `${referencePath} / ${selectedPreviousReport.title}`;
      }
    }

    if (aiRateLimitExceeded(aiRequestTimes, session.memberId, AI_RATE_MAX_REQUESTS)) {
      sendJson(response, 429, { ok: false, error: "Too many assistant requests in the last hour. Try again later." });
      return;
    }

    // "did you read the report of november week 1?" is a question about that
    // page. The model only had the tree, so it answered yes from the title and
    // then wrote a thin report from nothing. Put the page it names in front of
    // it, as a read-only reference.
    let readPage = conversationOnly ? null : shapePage;
    if (conversationOnly && /\b(?:did you|do you|have you|can you|read|nabasa|binasa|basahin|mababasa|makikita)\b/i.test(instruction)) {
      const named = findPageNamedIn(instruction, owned);
      if (named && named.id !== page?.id) {
        readPage = await getPageById(db, named.id);
        if (readPage) referencePath = pathOf(readPage.id);
      }
    }
    if (!conversationOnly && !readPage && /\b(?:did you|do you|have you|can you|read|nabasa|binasa|basahin|mababasa|makikita)\b/i.test(instruction)) {
      const named = findPageNamedIn(instruction, owned);
      if (named && named.id !== page?.id) {
        readPage = await getPageById(db, named.id);
        if (readPage) referencePath = pathOf(readPage.id);
      }
    }

    let payload;
    try {
      payload = await requestAiDraft({
        instruction,
        page,
        candidates,
        openPageId: outlinedPageId,
        referencePage: readPage,
        referencePath,
        // The tree does not always have week pages to copy: a month whose weeks
        // are blocks inside one page has nothing to read, so the house example
        // is what keeps the report from collapsing to a sentence per section.
        // Never on a greeting: the example is a report, and a report is not the
        // answer to "good evening".
        exampleReport: conversationOnly || readPage ? null : REPORT_EXAMPLE,
        conversationOnly,
        pageOutline,
        subpageText,
        priorWeekFocus: conversationOnly || !previousWeekPage ? null : priorWeekFocus,
        history,
        formatSample,
        // The panel asks for the notes before writing a report from nothing;
        // other clients keep the old behaviour unless they ask for it.
        askForNotes: body.askForNotes === true
      });
    } catch (error) {
      if (error instanceof AiAssistantError) {
        sendJson(response, 502, { ok: false, error: error.message });
        return;
      }
      throw error;
    }

    // Auto mode can infer the exact page and toggle from the request itself.
    // Do not let a model's mistaken "create" choice turn this into a new page.
    if (automaticToggleTarget && !conversationOnly) {
      payload = {
        ...payload,
        mode: "patch" as const,
        targetPageId: automaticToggleTarget.pageId,
        newPageParentId: null,
        targetToggleId: automaticToggleTarget.toggle.id,
        targetPath: [],
        title: null,
        operations: []
      };
    }

    if (conversationOnly) {
      payload = {
        ...payload,
        blocks: [],
        operations: [],
        questions: [],
        reply: payload.reply || "Sure. Ask me about a page or tell me what report you would like drafted."
      };
    }

    const pathTarget = resolveDraftPath(payload, {
      explicitPageId,
      openPageId: outlinedPageId,
      outlinedPageId,
      allowedPageIds,
      pages: summaries
    });
    let target: DraftTarget = pathTarget;
    let createTitles = pathTarget.createTitles;

    const targetPage = target.pageId
      ? target.pageId === page?.id
        ? page
        : await getPageById(db, target.pageId)
      : null;
    if (target.pageId && !targetPage) {
      sendJson(response, 404, { ok: false, error: "The target page no longer exists." });
      return;
    }

    // Second pass. The model named a page it was not shown, so it has no idea
    // what is already on it: it cannot patch it, and a "replace" would erase
    // work it never saw. Ask again with that page's blocks in front of it.
    if (payload.blocks.length > 0 && targetPage && target.pageId !== outlinedPageId) {
      const pinnedPath = pathOf(targetPage.id);
      // The page the model was just shown is the obvious thing to copy, so it
      // becomes the read-only reference for the page it actually wants.
      referencePath = page ? pathOf(page.id) : null;
      const targetSubpages = await subpageTextFor(targetPage);
      try {
        payload = await requestAiDraft({
          instruction,
          page: targetPage,
          candidates,
          openPageId: targetPage.id,
          pinnedPath,
          referencePage: page,
          referencePath,
          exampleReport: conversationOnly || readPage ? null : REPORT_EXAMPLE,
          conversationOnly,
          subpageText: targetSubpages,
          priorWeekFocus: conversationOnly || !previousWeekPage ? null : priorWeekFocus,
          history
        });
        subpageText = targetSubpages;
        target = resolveDraftTarget(payload, {
          explicitPageId: targetPage.id,
          openPageId: targetPage.id,
          outlinedPageId: targetPage.id,
          allowedPageIds
        });
        createTitles = [];
      } catch (error) {
        // The first reply is still a usable draft for that page, so a failed
        // second pass degrades the result instead of losing it.
        if (!(error instanceof AiAssistantError)) throw error;
      }
    }

    // A toggle id is valid only when it names a real toggle on the resolved
    // destination page. Refuse an unknown/stale id rather than creating a page
    // or writing the report at page level by accident.
    let targetToggle: PageBlock | null = null;
    if (payload.targetToggleId) {
      targetToggle = targetPage ? findBlockById(targetPage.content, payload.targetToggleId) : null;
      if (!targetToggle || targetToggle.type !== "toggle") {
        sendJson(response, 200, {
          ok: true,
          needsInput: true,
          questions: ["I couldn't match that toggle to the selected page. Please open the parent page and name the visible toggle heading."]
        });
        return;
      }
      target = { ...target, mode: "patch" };
    }

    // Two drafts that look right and are not. A page that holds subpages is a
    // container: replacing it would delete the tree under it. And a report for
    // November does not belong on a December page. Both are answered with a
    // question instead of a draft, so the moderator decides.
    let replaceDropsSubpages = 0;
    if (targetPage && payload.blocks.length > 0) {
      const targetMonth = monthOf(targetPage.id);
      const children = summaries.filter((row) => row.parent_id === targetPage.id).length;
      if (period.monthName && targetMonth && targetMonth !== period.monthName) {
        sendJson(response, 200, {
          ok: true,
          needsInput: true,
          questions: [
            `You asked for ${period.monthName}, but "${targetPage.title}" is a ${targetMonth} page. `
            + "Which page should this report go to?"
          ]
        });
        return;
      }
      if (target.mode === "replace" && children > 0) {
        // Allowed, because the moderator still has to press Proceed — but the
        // warning has to say what else goes with the content.
        replaceDropsSubpages = children;
      }
    }

    // A conversational turn: the model answered without proposing content, so
    // nothing is stored and nothing can be applied. This is the "just talk to
    // it" path, and it must run before the needs-input check below.
    if (
      payload.blocks.length === 0 &&
      payload.operations.length === 0 &&
      payload.questions.length === 0 &&
      payload.reply
    ) {
      sendJson(response, 200, { ok: true, needsInput: false, reply: payload.reply });
      return;
    }

    if (payload.questions.length > 0 || (target.mode !== "patch" && payload.blocks.length === 0)) {
      const questions = payload.questions.length > 0
        ? payload.questions
        : ["I need a little more detail before I can write this report."];
      sendJson(response, 200, { ok: true, needsInput: true, questions });
      return;
    }

    const warnings: string[] = [];
    if (replaceDropsSubpages > 0) {
      warnings.push(
        `This page holds ${replaceDropsSubpages} subpage${replaceDropsSubpages === 1 ? "" : "s"}: applying this removes them as well.`
      );
    }
    if (explicitPageId && payload.mode === "create" && target.mode === "replace") {
      warnings.push(
        "The assistant wanted to write a new page, but the page you picked is used instead: applying this replaces its content."
      );
    }
    let operations: BlockOperation[] = targetToggle
      ? [{ op: "append_children", id: targetToggle.id, blocks: payload.blocks }]
      : target.mode === "patch" ? payload.operations : [];

    if (target.mode === "patch") {
      const unknown = findUnknownBlockIds(operations, targetPage?.content ?? []);
      if (unknown.length > 0) {
        operations = operations.filter((operation) => !unknown.includes(operation.id));
        warnings.push(
          `I could not match ${unknown.length} line${unknown.length === 1 ? "" : "s"} on the page, so those edits were skipped.`
        );
      }
      if (operations.length === 0) {
        sendJson(response, 400, {
          ok: false,
          error: "The assistant's edits did not match any line on this page. Name the line you want changed."
        });
        return;
      }
    }

    warnings.push(
      ...findUnverifiedNumbers(
        payload.blocks,
        operations,
        `${instruction}\n${historyText}\n${subpageText ?? ""}\n${pagePlainText(page)}\n${pagePlainText(targetPage)}`
      )
    );

    // Only meaningful when the draft is the whole document. An append or a
    // patch carries one section on purpose, so "you did not use 2,099" would be
    // noise there rather than a finding.
    if (target.mode === "create" || target.mode === "replace") {
      warnings.push(...findUnusedNumbers(instruction, payload.blocks, operations));
    }

    if (aiRateLimitExceeded(aiDraftTimes, session.memberId, AI_RATE_MAX_DRAFTS)) {
      sendJson(response, 429, { ok: false, error: "Too many drafts in the last hour. Try again later." });
      return;
    }

    const row = await createAiDraft(db, {
      memberId: session.memberId,
      memberName: session.memberName,
      instruction,
      pageId: target.pageId,
      parentId: target.parentId,
      mode: target.mode,
      title: payload.title,
      path: createTitles,
      blocks: payload.blocks,
      operations,
      pageUpdatedAt: target.mode === "patch" ? targetPage?.updated_at ?? null : null,
      summary: payload.summary,
      warnings,
      model: getAiModel(),
      ttlSeconds: AI_DRAFT_TTL_SECONDS
    });

    // Nothing is written here. The report is a draft in the conversation and the
    // page changes only when the moderator presses Proceed; a new page used to
    // be written straight away because nothing could be lost, which put a report
    // nobody had read onto the page.

    const content = targetPage?.content ?? [];
    const previewOperations = operations.map((operation) => ({
      op: operation.op,
      id: operation.id,
      // For an insert the anchor text tells the moderator where the new
      // blocks land; for an update or delete it is the line being replaced.
      before: findBlockById(content, operation.id)?.text ?? "",
      after: operation.op === "update" ? operation.text : "",
      blocks: operation.op === "insert_after" || operation.op === "append_children" ? operation.blocks : []
    }));

    // Only a written report is logged, and what is logged is the report itself:
    // "ano yung ginawa mong report?" has to be answerable after the preview is gone.
    const reportText = target.mode === "patch"
      ? previewOperations
        .map((operation) => operation.op === "update"
          ? `${operation.before} → ${operation.after}`
          : operation.op === "delete"
            ? `Remove: ${operation.before}`
            : operation.op === "append_children"
              ? `Add inside toggle "${operation.before}":\n${blocksPlainText(operation.blocks)}`
              : `Insert after ${operation.before || "the top"}:\n${blocksPlainText(operation.blocks)}`)
        .join("\n")
      : blocksPlainText(payload.blocks, AI_REPORT_TEXT_LIMIT);

    // Bookkeeping: the draft is already stored and can be applied, so a failure
    // to log it must not throw the report away.
    await recordAiReportSafely(db, {
      memberId: session.memberId,
      instruction,
      report: reportText,
      summary: payload.summary || payload.title || null,
      // A created page has no id until the draft is applied, so the log keeps
      // the target page and the draft that will produce the new one.
      pageId: target.pageId ?? null,
      draftId: row.id
    });

    sendJson(response, 200, {
      ok: true,
      needsInput: false,
      reply: "Draft prepared for your review. Nothing has been applied yet.",
      applied: false,
      page: null,
      draft: {
        id: row.id,
        mode: target.mode,
        pathTitles: createTitles,
        title: payload.title,
        blocks: payload.blocks,
        operations: previewOperations,
        // The same draft as text, so the moderator can paste it into the editor
        // instead of applying it.
        markdown: blocksToMarkdown(payload.blocks),
        summary: payload.summary,
        warnings,
        pageId: target.pageId,
        pageTitle: targetPage ? targetPage.title : null,
        pagePath: target.pageId ? pathOf(target.pageId) : null,
        targetToggleTitle: targetToggle?.text ?? null,
        referencePath,
        parentId: target.parentId,
        parentPath: target.parentId ? pathOf(target.parentId) : null,
        expiresAt: row.expires_at
      }
    });
    return;
  }

  if (action === "apply") {
    const body = await readJsonBody(request);
    if (!body) {
      sendJson(response, 400, { ok: false, error: "Expected a JSON body." });
      return;
    }
    const draftId = typeof body.draftId === "string" ? body.draftId : "";
    if (!draftId) {
      sendJson(response, 400, { ok: false, error: "A draft id is required." });
      return;
    }

    const row = await getAiDraft(db, draftId, session.memberId);
    if (!row) {
      sendJson(response, 404, { ok: false, error: "Draft not found. Generate a new one." });
      return;
    }

    const result = await applyAiDraftRow(db, row, session);
    sendJson(response, result.status, result.body);
    return;
  }

  sendJson(response, 400, { ok: false, error: `Unknown AI action: ${action}` });
}

/**
 * Log the exchange, but never at the cost of the report: the draft is already
 * stored and applicable, and a log write can fail for reasons that have nothing
 * to do with the report.
 */
async function recordAiReportSafely(
  db: SupabaseRestClient,
  input: Parameters<typeof recordAiReport>[1]
): Promise<void> {
  try {
    await recordAiReport(db, input);
  } catch (error) {
    console.error("ai report log failed", error);
  }
}

/** Write a draft to its page, when the moderator presses Proceed. */
async function applyAiDraftRow(
  db: SupabaseRestClient,
  row: AiDraftRow,
  session: { memberId: string; memberName: string }
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (row.consumed_at) {
    return { status: 409, body: { ok: false, error: "This draft was already applied." } };
  }
  if (isDraftExpired(row)) {
    return { status: 410, body: { ok: false, error: "This draft expired. Generate a new one." } };
  }

  if (row.page_id) {
    const page = await getPageById(db, row.page_id);
    if (!page) {
      return { status: 404, body: { ok: false, error: "The target page no longer exists." } };
    }
    if (page.created_by_member_id !== session.memberId) {
      return { status: 403, body: { ok: false, error: "Only the member who created this page can edit it." } };
    }

    if (row.mode === "patch") {
      // The operations address block ids from a specific revision of the page.
      // If it has moved on, the ids may now mean something else.
      if (!row.page_updated_at || row.page_updated_at !== page.updated_at) {
        return {
          status: 409,
          body: { ok: false, error: "The page changed after this draft was made. Generate a new draft." }
        };
      }
      const result = applyBlockOperations(page.content, sanitizeOperations(row.operations));
      if (result.applied === 0 || result.dropped.length > 0) {
        return {
          status: 409,
          body: { ok: false, error: "The lines this draft edits are no longer on the page. Generate a new draft." }
        };
      }
      const updated = await updatePage(db, page.id, { content: result.blocks, memberId: session.memberId });
      await consumeAiDraft(db, row.id);
      return { status: 200, body: { ok: true, page: updated, mode: "patch" } };
    }

    const blocks = sanitizeBlocks(row.blocks);
    if (blocks.length === 0) {
      return { status: 400, body: { ok: false, error: "This draft has no content to apply." } };
    }
    const content = row.mode === "append" ? [...page.content, ...blocks] : blocks;
    const updated = await updatePage(db, page.id, { content, memberId: session.memberId });
    await consumeAiDraft(db, row.id);
    return { status: 200, body: { ok: true, page: updated, mode: row.mode } };
  }

  const blocks = sanitizeBlocks(row.blocks);
  if (blocks.length === 0) {
    return { status: 400, body: { ok: false, error: "This draft has no content to apply." } };
  }

  // A named month or week that does not exist yet is created on the way down,
  // so "ilagay mo sa week 1 ng december" works from an empty tree.
  const titles = Array.isArray(row.path)
    ? (row.path as unknown[]).filter((title): title is string => typeof title === "string" && title.trim() !== "")
    : [];
  let parentId = row.parent_id;
  const createdTitles: string[] = [];
  for (const title of titles.slice(0, -1)) {
    const existing = await findChildPage(db, parentId, title, session.memberId);
    if (existing) {
      parentId = existing.id;
      continue;
    }
    const created = await createPage(db, {
      parentId,
      title,
      content: [],
      memberId: session.memberId,
      memberName: session.memberName
    });
    parentId = created.id;
    createdTitles.push(title);
  }

  const title = titles.length > 0 ? titles[titles.length - 1] : row.title || "Untitled report";
  const created = await createPage(db, {
    parentId,
    title,
    content: blocks,
    memberId: session.memberId,
    memberName: session.memberName
  });
  await consumeAiDraft(db, row.id);
  return { status: 201, body: { ok: true, page: created, mode: "create", createdTitles } };
}

/** A page with this exact title under this parent, if the member already has one. */
async function findChildPage(
  db: SupabaseRestClient,
  parentId: string | null,
  title: string,
  memberId: string
): Promise<{ id: string } | null> {
  const rows = await listPageSummaries(db);
  const wanted = title.trim().toLowerCase();
  return rows.find((row) =>
    row.parent_id === parentId
    && row.created_by_member_id === memberId
    && String(row.title ?? "").trim().toLowerCase() === wanted
  ) ?? null;
}

/**
 * Operations come back from `jsonb`, so they are re-read as plain data. This
 * keeps a hand-edited row from introducing an operation shape the applier does
 * not handle.
 */
function sanitizeOperations(input: unknown): BlockOperation[] {
  if (!Array.isArray(input)) return [];
  const operations: BlockOperation[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const candidate = raw as Record<string, unknown>;
    const id = typeof candidate.id === "string" ? candidate.id : "";
    if (!id) continue;
    if (candidate.op === "delete") {
      operations.push({ op: "delete", id });
    } else if (candidate.op === "update" && typeof candidate.text === "string") {
      operations.push({ op: "update", id, text: candidate.text });
    } else if (candidate.op === "insert_after") {
      operations.push({ op: "insert_after", id, blocks: sanitizeBlocks(candidate.blocks) });
    } else if (candidate.op === "append_children") {
      operations.push({ op: "append_children", id, blocks: sanitizeBlocks(candidate.blocks) });
    }
  }
  return operations;
}

// Profile lookup lives here (rather than its own function) to stay within the
// Vercel Hobby plan limit of 12 serverless functions.
export default async function handler(request: any, response: any) {
  try {
    const url = new URL(request.url ?? "/", "https://example.com");

    const method = String(request.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && isCrossSite(request)) {
      sendJson(response, 403, { ok: false, error: "Cross-site request blocked." });
      return;
    }

    if (url.searchParams.get("resource") === "pages") {
      await handlePages(request, response, url);
      return;
    }

    if (url.searchParams.get("resource") === "ai") {
      await handleAiAssistant(request, response, url);
      return;
    }

    const authMode = url.searchParams.get("auth");
    if (
      authMode === "me" ||
      authMode === "logout" ||
      authMode === "login" ||
      authMode === "widget" ||
      authMode === "widget-config"
    ) {
      if (await handleAuth(request, response, authMode)) return;
    }

    const memberId = url.searchParams.get("member_id");
    const db = getSupabase();

    if (memberId) {
      const profile = await getMemberProfile(db, memberId);
      sendJson(response, 200, { ok: true, profile });
      return;
    }

    const [registrations, profiles] = await Promise.all([
      listRegistrations(db),
      listMemberProfiles(db).catch(() => [])
    ]);
    const registrationByMember = new Map(registrations.map((r) => [r.member_id, r]));
    const profileByMember = new Map(profiles.map((p) => [p.member_id, p]));

    const members = TEAM_SCHEDULE.map((member) => {
      const registration = registrationByMember.get(member.id);
      const profile = profileByMember.get(member.id);
      return {
        id: member.id,
        name: member.name,
        timezone: member.timezone,
        shift_start_utc: member.shiftStartUtc,
        shift_end_utc: member.shiftEndUtc,
        registered: Boolean(registration),
        telegram_username: registration?.telegram_username ?? null,
        telegram_user_id: registration?.telegram_user_id ?? null,
        headline: profile?.headline ?? null,
        avatar_url: profile?.avatar?.url ?? null,
        link_count: Array.isArray(profile?.links) ? profile.links.length : 0,
        has_profile: Boolean(profile)
      };
    });

    sendJson(response, 200, { ok: true, members });
  } catch (error) {
    sendJson(response, 500, {
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    });
  }
}
