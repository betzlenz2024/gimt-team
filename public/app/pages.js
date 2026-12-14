// Hierarchical pages: a Notion-style tree of pages and nested subpages.
//
// Editing needs a login and is limited to the member who created the
// page. A single page can also be opened by anyone holding its share link
// (?page=<token>), which the server resolves without a session.

import { state } from "./state.js";
import { PROTECTED_ATTR, initContentProtection } from "./content-protection.js";
import { renderInlineMarkdown, renderMarkdown } from "./markdown.js";
import { $, $all, copyTextToButton, debounce, escapeHtml, fetchJson, postJson, safeImageUrl } from "./utils.js";
import { normalizeReportPageTitle, parseReportWeekTitles } from "./report-structure.js";

const PAGES_API = "/api/web/members?resource=pages";

const SLASH_COMMANDS = [
  { command: "page", label: "Subpage", hint: "Create a nested subpage", icon: "📄" },
  { command: "image", label: "Image", hint: "Upload an image from your device", icon: "🖼" },
  { command: "table", label: "Table", hint: "Grid for metrics and figures", icon: "▦" },
  { command: "heading", label: "Toggle heading", hint: "Collapsible section", icon: "▸" },
  { command: "h1", label: "Heading 1", hint: "Large heading", icon: "H1" },
  { command: "h2", label: "Heading 2", hint: "Medium heading", icon: "H2" },
  { command: "h3", label: "Heading 3", hint: "Small heading", icon: "H3" }
];

const IMAGE_WIDTHS = ["small", "medium", "large", "full"];
const IMAGE_ALIGNS = ["left", "center", "right"];

/** Kept in step with the server ceilings in `src/lib/pages.ts`. */
const TABLE_MAX_ROWS = 100;
const TABLE_MAX_COLUMNS = 20;

const IMAGE_WIDTH_LABEL = { small: "S", medium: "M", large: "L", full: "Full" };
const IMAGE_ALIGN_ICON = { left: "⇤", center: "↔", right: "⇥" };

/** Longest edge (px) an upload is downscaled to before it leaves the browser. */
const IMAGE_MAX_EDGE = 1600;
/** Client-side ceiling, kept under the server's decoded-byte limit. */
const IMAGE_MAX_BYTES = 2.5 * 1024 * 1024;

function pagesState() {
  return state.pages;
}

/** The list came back 401: reading needs a session, editing needs a login. */
let signedOut = false;

function isSignInError(error) {
  if (error?.status === 401) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /sign in/i.test(message);
}

/**
 * The Pages tab is visible to everyone now, so a visitor without a session has
 * to be told how to get one instead of staring at "Could not load pages: 401".
 */
function renderSignedOut() {
  signedOut = true;
  const sidebar = $("#pages-sidebar-tree");
  if (sidebar) {
    sidebar.innerHTML = '<p class="pg-sidebar-empty">Sign in with Telegram from the bot to see and create pages here. A shared page still opens from its own link.</p>';
  }
  const newPage = $("#pages-new-root");
  if (newPage) newPage.classList.add("hidden");
  const monthStructure = $("#pages-create-month-structure");
  if (monthStructure) monthStructure.classList.add("hidden");
  renderEditor();
}

function clearSignedOut() {
  signedOut = false;
  const newPage = $("#pages-new-root");
  if (newPage) newPage.classList.remove("hidden");
  const monthStructure = $("#pages-create-month-structure");
  if (monthStructure) monthStructure.classList.remove("hidden");
}

function newBlock(type, extra = {}) {
  return { id: crypto.randomUUID(), type, text: "", ...extra };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Depth-first lookup returning the block and the array that holds it. */
function findBlock(blocks, id) {
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (block.id === id) return { block, list: blocks, index };
    if (block.children?.length) {
      const found = findBlock(block.children, id);
      if (found) return found;
    }
  }
  return null;
}

function findPage(id) {
  const local = pagesState().pages.find((page) => page.id === id);
  if (local) return local;
  // A shared page is viewed without the page list, so subpage titles come from
  // the linkedPages the shared endpoint returns.
  const linked = pagesState().shared?.linkedPages;
  return (linked && linked.find((page) => page.id === id)) || null;
}

/**
 * The share token for a subpage, which only the shared endpoint exposes. The
 * sidebar list deliberately omits it, so a logged-in reader of a share link
 * would find the subpage in `pages` and lose the link; read it from
 * `linkedPages` regardless of which page list is loaded.
 */
function findPageShareToken(id) {
  const linked = pagesState().shared?.linkedPages;
  return (linked && linked.find((page) => page.id === id)?.share_token) || "";
}

/** Depth-first search of the nested sidebar tree. */
function findTreeNode(nodes, id) {
  for (const node of nodes) {
    if (node.id === id) return node;
    const hit = findTreeNode(node.children || [], id);
    if (hit) return hit;
  }
  return null;
}

/**
 * Record new metadata for a page. The sidebar renders the nested `tree` while
 * lookups use the flat `pages` list, and the two hold separate objects, so both
 * have to be updated or the sidebar keeps showing the old title.
 */
function applyPageMetadata(id, { title, updatedAt }) {
  const listed = findPage(id);
  if (listed) { listed.title = title; listed.updated_at = updatedAt; }
  const node = findTreeNode(pagesState().tree, id);
  if (node) { node.title = title; node.updated_at = updatedAt; }
}

function canEdit(page) {
  return Boolean(page) && page.created_by_member_id === pagesState().memberId;
}

/**
 * Build a page's share link. The query is replaced and the hash dropped: inside
 * a Telegram Mini App the URL carries `#tgWebAppData=…`, which is Telegram's
 * signed init payload, so keeping the hash made the copied link hundreds of
 * characters long and pasted Telegram's login data into every chat.
 */
function buildShareUrl(shareToken) {
  const url = new URL(window.location.href);
  url.search = "";
  url.hash = "";
  url.searchParams.set("page", shareToken);
  return url;
}

/** Ancestor links (root first) so a subpage can navigate back to its parent. */
function parentTrail(page) {
  const byId = new Map(pagesState().pages.map((entry) => [entry.id, entry]));
  const chain = [];
  let cursor = page.parent_id ? byId.get(page.parent_id) : null;
  const seen = new Set([page.id]);
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    chain.unshift(cursor);
    cursor = cursor.parent_id ? byId.get(cursor.parent_id) : null;
  }
  if (chain.length === 0) return "";
  return chain
    .map((ancestor) => `<button type="button" class="pg-trail-link" data-pg-open="${escapeHtml(ancestor.id)}">${escapeHtml(ancestor.title || "Untitled")}</button>`)
    .join('<span class="pg-trail-sep">›</span>');
}

function autosize(el) {
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight}px`;
}

function autosizeAll(root = document) {
  for (const el of $all("textarea.pg-text-input", root)) autosize(el);
}

// ---------------------------------------------------------------- data ----

let pagesLoadInFlight = null;
// Bumped whenever a page is created or deleted. A list request that started
// before such a change can return a snapshot that predates it, which would show
// a sidebar missing the new page, so that response is discarded and refetched.
let pagesRevision = 0;

/** Note that the set of pages changed, so any in-flight list response is stale. */
function markPagesChanged() {
  pagesRevision += 1;
}

async function fetchAndApplyPages() {
  const container = $("#pages-sidebar-tree");
  for (;;) {
    const revision = pagesRevision;
    try {
      const data = await fetchJson(`${PAGES_API}&action=list`);
      // A page was created or deleted while this was in flight, so the response
      // may not include it. Fetch again instead of rendering a stale list.
      if (revision !== pagesRevision) continue;
      pagesState().memberId = data.member?.member_id || "";
      pagesState().pages = data.pages || [];
      pagesState().tree = data.tree || [];
      pagesState().loaded = true;
      clearSignedOut();
      renderSidebar();
      return;
    } catch (error) {
      pagesState().loaded = false;
      if (isSignInError(error)) {
        renderSignedOut();
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (container) {
        container.innerHTML =
          `<p class="pg-sidebar-empty">Could not load pages: ${escapeHtml(message)}</p>` +
          '<button type="button" id="pages-retry" class="pg-btn pg-retry">Try again</button>';
      }
      return;
    }
  }
}

export function loadPages() {
  const container = $("#pages-sidebar-tree");
  if (!container) return Promise.resolve();
  if (pagesLoadInFlight) return pagesLoadInFlight;

  container.innerHTML = '<p class="pg-sidebar-empty">Loading pages…</p>';
  pagesLoadInFlight = fetchAndApplyPages().finally(() => {
    pagesLoadInFlight = null;
  });
  return pagesLoadInFlight;
}

export async function openPage(id, options = {}) {
  // Save any pending edits on the current page before switching, otherwise the
  // debounced save would fire against the newly opened page and drop them.
  await flushPendingSave();
  const data = await fetchJson(`${PAGES_API}&action=get&id=${encodeURIComponent(id)}`);
  const page = data.page;
  syncEditorPageHistory(page.id, options.history || "push");
  pagesState().currentId = page.id;
  pagesState().current = page;
  pagesState().working = clone(page.content || []);
  pagesState().dirty = false;
  if (pagesState().working.length === 0) pagesState().working = [newBlock("paragraph")];
  renderSidebar();
  renderEditor();
}

/** A private editor route uses the database page id, not a public share token. */
export function getEditorPageIdFromPath(pathname = globalThis.location?.pathname || "") {
  const match = /^\/pages\/([^/]+)\/?$/.exec(pathname);
  if (!match) return null;
  try {
    const id = decodeURIComponent(match[1]);
    return id && !id.includes("/") ? id : null;
  } catch {
    return null;
  }
}

function syncEditorPageHistory(id, mode) {
  if (mode === "none") return;
  const history = globalThis.window?.history;
  if (!history) return;
  const url = new URL(globalThis.window.location.href);
  url.pathname = `/pages/${encodeURIComponent(id)}`;
  url.search = "";
  url.hash = "";
  if (`${globalThis.window.location.pathname}${globalThis.window.location.search}` === url.pathname) return;
  const nextState = { pgEditorPage: id };
  if (mode === "replace") history.replaceState(nextState, "", url);
  else history.pushState(nextState, "", url);
}

/** Restore the editor page reached through a direct route or browser history. */
export function handleEditorPagePopState() {
  const id = getEditorPageIdFromPath();
  if (!id) return false;
  openPage(id, { history: "none" }).catch(showError);
  return true;
}

/**
 * The tokens of the shared pages the reader has walked through, most recent
 * last. A shared view has no sidebar, so this is the only record of where the
 * reader came from and `← Back` steps through it. It is mirrored into browser
 * history, so the device back gesture and a refresh keep the reader in place
 * instead of dropping them out of the page.
 */
let sharedTrail = [];

/** The walk so far, for the browser history entry of the current page. */
function sharedHistoryState() {
  const token = sharedTrail[sharedTrail.length - 1];
  return token ? { pgShared: { token, trail: sharedTrail.slice() } } : null;
}

function syncSharedHistory(mode, token) {
  const history = globalThis.window?.history;
  if (!history || mode === "none") return;
  const url = `/?page=${encodeURIComponent(token)}`;
  if (mode === "replace") history.replaceState(sharedHistoryState(), "", url);
  else history.pushState(sharedHistoryState(), "", url);
}

/**
 * Open a shared page by token. `history` decides how the walk is recorded:
 * `replace` starts a fresh walk (the entry page of a share link), `push` adds a
 * step (a subpage link or a breadcrumb), and `none` restores a page the browser
 * already navigated to. A subpage link and a breadcrumb step both go through
 * here, so the trail is a true history.
 */
export async function openPageByToken(token, options = {}) {
  const data = await fetchJson(`${PAGES_API}&action=shared&token=${encodeURIComponent(token)}`);
  pagesState().shared = { page: data.page, breadcrumb: data.breadcrumb || [], linkedPages: data.linkedPages || [] };
  const mode = options.history || "push";
  if (mode === "replace") sharedTrail = [token];
  else if (mode === "push" && sharedTrail[sharedTrail.length - 1] !== token) sharedTrail.push(token);
  syncSharedHistory(mode, token);
  return data;
}

/** Open the one server-allowlisted page ID as a guest read-only page. */
export async function openPublicPageById(id) {
  const data = await fetchJson(`${PAGES_API}&action=public-id&id=${encodeURIComponent(id)}`);
  pagesState().shared = { page: data.page, breadcrumb: data.breadcrumb || [], linkedPages: data.linkedPages || [] };
  sharedTrail = data.page.share_token ? [data.page.share_token] : [];
  const history = globalThis.window?.history;
  if (history?.replaceState) history.replaceState(sharedHistoryState(), "", globalThis.window.location.href);
  return data;
}

/** True when the reader reached the current page from another one. */
export function canGoBackShared() {
  return sharedTrail.length > 1;
}

async function reopenSharedPage(token) {
  await openPageByToken(token, { history: "none" });
  renderSharedPage();
}

/** Step back to the page the reader came from, if there is one. */
export async function goBackShared() {
  if (sharedTrail.length <= 1) return;
  const history = globalThis.window?.history;
  // Handing the step to the browser keeps its history in sync with the trail;
  // `handleSharedPopState` reopens the page it lands on.
  if (history && typeof history.back === "function") {
    history.back();
    return;
  }
  sharedTrail.pop();
  await reopenSharedPage(sharedTrail[sharedTrail.length - 1]);
}

/** Reopen the page the browser navigated back (or forward) to. */
export function handleSharedPopState(event) {
  if (state.currentTab !== "pages-shared") return;
  const shared = event?.state?.pgShared;
  const token = shared?.token || new URLSearchParams(globalThis.location?.search || "").get("page");
  if (!token) return;
  if (Array.isArray(shared?.trail) && shared.trail.length) sharedTrail = shared.trail.slice();
  reopenSharedPage(token).catch(showError);
}

async function createPage(parentId) {
  const data = await postJson(`${PAGES_API}&action=create`, {
    parentId,
    title: parentId ? "Untitled subpage" : "Untitled page",
    content: []
  });
  markPagesChanged();
  await loadPages();
  await openPage(data.page.id);
  return data.page;
}

function reportParentLabel(page) {
  const byId = new Map(pagesState().pages.map((entry) => [entry.id, entry]));
  const labels = [page.title || "Untitled"];
  let cursor = page.parent_id ? byId.get(page.parent_id) : null;
  const seen = new Set([page.id]);
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    labels.unshift(cursor.title || "Untitled");
    cursor = cursor.parent_id ? byId.get(cursor.parent_id) : null;
  }
  return labels.join(" / ");
}

function refreshReportParentOptions() {
  const select = $("#pages-report-parent");
  if (!select) return;
  const previous = select.value;
  const pages = [...pagesState().pages].sort((a, b) => reportParentLabel(a).localeCompare(reportParentLabel(b)));
  select.innerHTML = '<option value="">No parent (top level)</option>' + pages
    .map((page) => `<option value="${escapeHtml(page.id)}">${escapeHtml(reportParentLabel(page))}</option>`)
    .join("");
  if (pages.some((page) => page.id === previous)) select.value = previous;
}

function openReportStructureDialog() {
  const dialog = $("#pages-report-structure-dialog");
  if (!dialog || signedOut) return;
  refreshReportParentOptions();
  const status = $("#pages-report-structure-status");
  if (status) status.textContent = "";
  dialog.showModal();
  $("#pages-report-month-title")?.focus();
}

async function createReportStructure(event) {
  event.preventDefault();
  const monthTitle = $("#pages-report-month-title")?.value.trim() || "";
  const parentId = $("#pages-report-parent")?.value || null;
  const status = $("#pages-report-structure-status");
  const submit = $("#pages-report-structure-submit");
  const dialog = $("#pages-report-structure-dialog");
  const setStatus = (message) => { if (status) status.textContent = message; };

  if (!monthTitle || monthTitle.length > 120) {
    setStatus("Enter a Month page title of 1–120 characters.");
    return;
  }
  let weekTitles;
  try {
    weekTitles = parseReportWeekTitles($("#pages-report-week-titles")?.value || "");
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
    return;
  }

  submit.disabled = true;
  setStatus("Preparing the report pages…");
  let monthPage = null;
  let addedWeeks = 0;
  let alreadyPresent = 0;
  try {
    const normalizedMonth = normalizeReportPageTitle(monthTitle);
    monthPage = pagesState().pages.find((page) =>
      (page.parent_id || null) === parentId && normalizeReportPageTitle(page.title) === normalizedMonth
    ) || null;

    if (monthPage && !canEdit(monthPage)) {
      setStatus("A Month page with this title already exists under that parent and belongs to another member. No pages were changed.");
      return;
    }
    if (!monthPage) {
      const data = await postJson(`${PAGES_API}&action=create`, {
        parentId,
        title: monthTitle,
        content: []
      });
      monthPage = data.page;
      pagesState().pages.push(monthPage);
      markPagesChanged();
    }

    for (const weekTitle of weekTitles) {
      const normalizedWeek = normalizeReportPageTitle(weekTitle);
      const existingWeek = pagesState().pages.find((page) =>
        page.parent_id === monthPage.id && normalizeReportPageTitle(page.title) === normalizedWeek
      );
      if (existingWeek) {
        alreadyPresent += 1;
        continue;
      }
      const data = await postJson(`${PAGES_API}&action=create`, {
        parentId: monthPage.id,
        title: weekTitle,
        content: []
      });
      pagesState().pages.push(data.page);
      markPagesChanged();
      addedWeeks += 1;
    }

    pagesState().expanded.add(monthPage.id);
    await loadPages();
    await openPage(monthPage.id);
    dialog?.close();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    setStatus(`Setup stopped after adding ${addedWeeks} of ${weekTitles.length} week page(s). ${detail} Reopen this form and submit again to add any missing titles; existing pages will be kept.`);
    if (monthPage) {
      pagesState().expanded.add(monthPage.id);
      await loadPages();
      await openPage(monthPage.id).catch(() => {});
    }
  } finally {
    if (submit) submit.disabled = false;
  }
  if (status && monthPage && !dialog?.open) {
    status.textContent = `Done: ${addedWeeks} new Week page(s) added; ${alreadyPresent} matching page(s) already existed.`;
  }
}

async function createChildPageForBlock(parentPageId) {
  const data = await postJson(`${PAGES_API}&action=create`, {
    parentId: parentPageId,
    title: "Untitled subpage",
    content: []
  });
  pagesState().pages.push(data.page);
  markPagesChanged();
  return data.page;
}

// Tracks the in-flight save so overlapping saves cannot drop edits.
let saveInFlight = null;

export async function saveCurrentPage() {
  const current = pagesState().current;
  if (!current || !pagesState().dirty || saveInFlight) return;
  setSaveStatus("Saving…");
  // Snapshot before awaiting: a keystroke during the request must not be lost
  // when the response clears the dirty flag.
  const title = current.title;
  const content = clone(pagesState().working);
  pagesState().dirty = false;
  saveInFlight = postJson(`${PAGES_API}&action=update&id=${encodeURIComponent(current.id)}`, { title, content })
    .then((data) => {
      current.title = data.page.title;
      current.updated_at = data.page.updated_at;
      applyPageMetadata(current.id, { title: data.page.title, updatedAt: data.page.updated_at });
      renderSidebar();
      setSaveStatus("Saved");
    })
    .catch((error) => {
      pagesState().dirty = true;
      showError(error);
    })
    .finally(() => {
      saveInFlight = null;
      // Edits made while the request was in flight were skipped by the guard
      // above, so queue one more save to pick them up.
      if (pagesState().dirty) scheduleSave();
    });
  await saveInFlight;
}

const scheduleSave = debounce(() => { saveCurrentPage().catch(showError); }, 900);

/** Save immediately, e.g. before leaving the tab or closing the page. */
export async function flushPendingSave() {
  if (saveInFlight) await saveInFlight;
  if (pagesState().dirty) await saveCurrentPage();
}

async function removeCurrentPage() {
  const current = pagesState().current;
  if (!current) return;
  const hasChildren = pagesState().pages.some((page) => page.parent_id === current.id);
  const message = hasChildren
    ? `Delete “${current.title}” and all of its subpages? This cannot be undone.`
    : `Delete “${current.title}”? This cannot be undone.`;
  if (!window.confirm(message)) return;
  await postJson(`${PAGES_API}&action=delete&id=${encodeURIComponent(current.id)}`, {});
  pagesState().current = null;
  pagesState().currentId = null;
  pagesState().working = [];
  markPagesChanged();
  await loadPages();
  renderEditor();
}

function setSaveStatus(text) {
  const el = $("#pages-save-status");
  if (el) el.textContent = text;
}

function showError(error) {
  setSaveStatus(error instanceof Error ? error.message : String(error));
}

// ------------------------------------------------------------- sidebar ----

function renderSidebar() {
  const container = $("#pages-sidebar-tree");
  if (!container) return;
  const tree = pagesState().tree;
  if (!tree.length) {
    container.innerHTML = '<p class="pg-sidebar-empty">No pages yet. Create the first one.</p>';
    return;
  }
  const expanded = pagesState().expanded;
  container.innerHTML = tree.map((node) => renderNode(node, 0, expanded)).join("");
}

function renderNode(node, depth, expanded) {
  const isOpen = expanded.has(node.id);
  const hasChildren = node.children?.length > 0;
  const active = node.id === pagesState().currentId;
  const chevron = hasChildren
    ? `<button type="button" class="pg-chevron" data-pg-toggle="${escapeHtml(node.id)}" aria-expanded="${isOpen}">${isOpen ? "▾" : "▸"}</button>`
    : '<span class="pg-chevron pg-chevron-empty" aria-hidden="true"></span>';
  const children = hasChildren && isOpen
    ? `<div class="pg-children">${node.children.map((child) => renderNode(child, depth + 1, expanded)).join("")}</div>`
    : "";
  return `
    <div class="pg-node" style="--pg-depth:${depth}">
      <div class="pg-node-row ${active ? "is-active" : ""}">
        ${chevron}
        <button type="button" class="pg-node-link" data-pg-open="${escapeHtml(node.id)}">
          <span class="pg-node-icon">${depth === 0 ? "📁" : "📄"}</span>
          <span class="pg-node-title">${escapeHtml(node.title || "Untitled")}</span>
        </button>
        <button type="button" class="pg-node-add" data-pg-add-child="${escapeHtml(node.id)}" title="Add subpage">＋</button>
      </div>
      ${children}
    </div>
  `;
}

// -------------------------------------------------------------- editor ----

function renderEditor() {
  const container = $("#pages-editor");
  if (!container) return;
  const current = pagesState().current;
  if (!current) {
    container.innerHTML = signedOut
      ? '<div class="pg-empty">Pages are read-only here until you sign in from the Telegram bot. Open the dashboard from the bot to create or edit a page.</div>'
      : '<div class="pg-empty">Select a page on the left, or create a new one.</div>';
    return;
  }

  const editable = canEdit(current);
  const trail = parentTrail(current);
  const shareUrl = buildShareUrl(current.share_token);

  container.innerHTML = `
    ${trail ? `<p class="pg-editor-trail">${trail}</p>` : ""}
    <div class="pg-editor-head">
      <input id="pages-title" class="pg-title" type="text" value="${escapeHtml(current.title)}"
        placeholder="Untitled" ${editable ? "" : "readonly"} />
      <div class="pg-editor-actions">
        <span id="pages-save-status" class="pg-save-status">${editable ? "All changes saved" : `By ${escapeHtml(current.created_by_member_name)}`}</span>
        <button type="button" id="pages-share-btn" class="pg-btn">🔗 Copy link</button>
        ${editable ? '<button type="button" id="pages-delete-btn" class="pg-btn pg-btn-danger">Delete</button>' : ""}
      </div>
    </div>
    ${editable ? "" : '<p class="pg-readonly-note">Only the member who created this page can edit it.</p>'}
    <div class="pg-blocks" id="pages-blocks" contenteditable="false"></div>
    ${editable ? '<button type="button" id="pages-add-block" class="pg-add-block">＋ Add a block</button>' : ""}
  `;

  renderBlocks();
  autosizeAll(container);

  $("#pages-share-btn")?.addEventListener("click", (event) => copyTextToButton(shareUrl.href, event.currentTarget));
  $("#pages-delete-btn")?.addEventListener("click", () => removeCurrentPage().catch(showError));
  $("#pages-add-block")?.addEventListener("click", () => {
    pagesState().working.push(newBlock("paragraph"));
    pagesState().dirty = true;
    renderBlocks();
    scheduleSave();
  });
  const titleEl = $("#pages-title");
  if (titleEl && editable) {
    titleEl.addEventListener("input", () => {
      // Keep the in-memory page in sync so a save triggered after leaving the
      // tab (when the input is gone) still carries the new title.
      pagesState().current.title = titleEl.value;
      pagesState().dirty = true;
      scheduleSave();
    });
  }
}

function renderBlocks() {
  const container = $("#pages-blocks");
  if (!container) return;
  const editable = canEdit(pagesState().current);
  container.innerHTML = pagesState().working.map((block) => renderBlock(block, editable)).join("");
  autosizeAll(container);
}

function blockText(block, editable, placeholder) {
  const cls = block.type === "heading" ? `pg-h pg-h${block.level || 1}` : "pg-text";
  if (!editable) {
    // Page bodies are authored as Markdown, so the read-only view renders it
    // instead of printing the source (tables, bold and links were showing raw).
    // A heading block is one line, so it gets inline formatting with no <p>.
    const body = block.type === "heading" ? renderInlineMarkdown(block.text || "") : renderMarkdown(block.text || "");
    return `<div class="${cls} pg-readonly-text pg-markdown">${body}</div>`;
  }
  const hint = placeholder || (block.type === "heading" ? "Heading" : "Write something — type / for commands");
  return `<textarea class="${cls} pg-text-input" rows="1" data-pg-text="${escapeHtml(block.id)}"
    placeholder="${hint}">${escapeHtml(block.text || "")}</textarea>`;
}

/**
 * The subpage block as a read-only link. A shared page is opened with no
 * session, so the subpage cannot be fetched by id the way the editor does; it
 * opens through its own share link instead, which `linkedPages` now carries.
 */
function renderReadonlySubpageLink(block, child, title) {
  const token = findPageShareToken(block.pageId) || child?.share_token;
  if (!token) return `<span class="pg-subpage-link pg-subpage-static">${escapeHtml(title)}</span>`;
  // `data-pg-shared-token` lets the shared view open the subpage in place and
  // remember the page it came from, so "← Back" works. The href keeps plain
  // navigation (and open-in-new-tab) working without JavaScript.
  return `<a class="pg-subpage-link" href="/?page=${encodeURIComponent(token)}" data-pg-shared-token="${escapeHtml(token)}">${escapeHtml(title)}</a>`;
}

function renderBlock(block, editable) {
  if (block.type === "subpage") {
    const child = findPage(block.pageId);
    const title = child ? child.title : "Missing subpage";
    const label = editable
      ? `<button type="button" class="pg-subpage-link" data-pg-open="${escapeHtml(block.pageId || "")}">${escapeHtml(title)}</button>`
      : renderReadonlySubpageLink(block, child, title);
    return `
      <div class="pg-block pg-block-subpage" data-pg-block="${escapeHtml(block.id)}">
        <span class="pg-subpage-icon">📄</span>
        ${label}
        ${editable ? `<button type="button" class="pg-block-remove" data-pg-remove="${escapeHtml(block.id)}" title="Remove">✕</button>` : ""}
      </div>`;
  }

  if (block.type === "toggle") {
    const collapsed = block.collapsed === true;
    const children = collapsed ? "" : `<div class="pg-toggle-children">${(block.children || []).map((child) => renderBlock(child, editable)).join("")}</div>`;
    return `
      <div class="pg-block pg-block-toggle" data-pg-block="${escapeHtml(block.id)}">
        <div class="pg-toggle-head">
          <button type="button" class="pg-toggle-chevron" data-pg-collapse="${escapeHtml(block.id)}" aria-expanded="${!collapsed}">${collapsed ? "▸" : "▾"}</button>
          ${blockText({ ...block, type: "heading", level: block.level || 2 }, editable, "Toggle heading")}
          ${editable ? `<button type="button" class="pg-block-remove" data-pg-remove="${escapeHtml(block.id)}" title="Remove">✕</button>` : ""}
        </div>
        ${children}
      </div>`;
  }

  if (block.type === "image") {
    return renderImageBlock(block, editable);
  }

  if (block.type === "table") {
    return renderTableBlock(block, editable);
  }

  return `
    <div class="pg-block" data-pg-block="${escapeHtml(block.id)}">
      ${blockText(block, editable)}
      ${editable ? `<button type="button" class="pg-block-remove" data-pg-remove="${escapeHtml(block.id)}" title="Remove">✕</button>` : ""}
    </div>`;
}

function renderImageBlock(block, editable) {
  const image = block.image || {};
  const url = safeImageUrl(image.url);
  const width = IMAGE_WIDTHS.includes(image.width) ? image.width : "medium";
  const align = IMAGE_ALIGNS.includes(image.align) ? image.align : "center";
  const alt = escapeHtml(image.alt || block.text || "Page image");
  const id = escapeHtml(block.id);

  const figure = url
    ? `<img class="pg-image" src="${escapeHtml(url)}" alt="${alt}" loading="lazy" />`
    : '<div class="pg-image pg-image-missing">Image unavailable</div>';

  const caption = editable
    ? `<textarea class="pg-image-caption pg-text-input" rows="1" data-pg-caption="${id}"
         placeholder="Add a caption (optional)">${escapeHtml(block.text || "")}</textarea>`
    : (block.text ? `<figcaption class="pg-image-caption pg-readonly-text">${escapeHtml(block.text)}</figcaption>` : "");

  const toolbar = editable
    ? `<div class="pg-image-toolbar">
        <div class="pg-image-group" role="group" aria-label="Image size">
          ${IMAGE_WIDTHS.map((value) => `<button type="button" class="pg-image-btn${value === width ? " is-active" : ""}"
            data-pg-img-width="${value}" data-pg-block-id="${id}" title="Size: ${value}">${IMAGE_WIDTH_LABEL[value]}</button>`).join("")}
        </div>
        <div class="pg-image-group" role="group" aria-label="Image alignment">
          ${IMAGE_ALIGNS.map((value) => `<button type="button" class="pg-image-btn${value === align ? " is-active" : ""}"
            data-pg-img-align="${value}" data-pg-block-id="${id}" title="Align: ${value}">${IMAGE_ALIGN_ICON[value]}</button>`).join("")}
        </div>
        <div class="pg-image-group">
          <button type="button" class="pg-image-btn" data-pg-img-replace="${id}" title="Replace image">Replace</button>
          <button type="button" class="pg-image-btn pg-image-btn-danger" data-pg-remove="${id}" title="Delete image">✕</button>
        </div>
      </div>`
    : "";

  return `
    <div class="pg-block pg-block-image" data-pg-block="${id}">
      <figure class="pg-figure pg-img-w-${width} pg-img-a-${align}">
        ${figure}
        ${caption}
      </figure>
      ${toolbar}
    </div>`;
}

// ------------------------------------------------------------ table block ----

/**
 * A rectangular view of a table block's grid. A block being edited in the
 * browser can be momentarily ragged (a column was just added), so every row is
 * padded to the widest one before rendering.
 */
function tableGrid(block) {
  const rows = Array.isArray(block.table?.rows) ? block.table.rows : [];
  const width = rows.reduce((max, row) => Math.max(max, Array.isArray(row) ? row.length : 0), 0);
  return {
    header: block.table?.header === true,
    width,
    rows: rows.map((row) => {
      const cells = Array.isArray(row) ? row.map((cell) => (typeof cell === "string" ? cell : "")) : [];
      while (cells.length < width) cells.push("");
      return cells;
    })
  };
}

function renderTableBlock(block, editable) {
  const id = escapeHtml(block.id);
  const { header, rows } = tableGrid(block);

  if (!editable) {
    const head = header && rows.length
      ? `<thead><tr>${rows[0].map((cell) => `<th>${escapeHtml(cell)}</th>`).join("")}</tr></thead>`
      : "";
    const bodyRows = header ? rows.slice(1) : rows;
    const body = `<tbody>${bodyRows.map((row) =>
      `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`).join("")}</tbody>`;
    return `
      <div class="pg-block pg-block-table" data-pg-block="${id}">
        <div class="pg-table-wrap"><table class="pg-table">${head}${body}</table></div>
      </div>`;
  }

  const body = rows.map((row, r) =>
    `<tr>${row.map((cell, c) =>
      `<td><input class="pg-table-input" type="text" value="${escapeHtml(cell)}"
        data-pg-cell="${id}:${r}:${c}" aria-label="Row ${r + 1}, column ${c + 1}" /></td>`).join("")}</tr>`
  ).join("");

  return `
    <div class="pg-block pg-block-table" data-pg-block="${id}">
      <div class="pg-table-wrap"><table class="pg-table pg-table-editing">${body}</table></div>
      <div class="pg-table-toolbar">
        <button type="button" class="pg-table-btn" data-pg-table-row="${id}" title="Add a row">＋ Row</button>
        <button type="button" class="pg-table-btn" data-pg-table-col="${id}" title="Add a column">＋ Column</button>
        <button type="button" class="pg-table-btn${header ? " is-active" : ""}" data-pg-table-header="${id}"
          aria-pressed="${header}" title="Toggle header row">Header</button>
        <button type="button" class="pg-table-btn pg-table-btn-danger" data-pg-remove="${id}" title="Delete table">✕</button>
      </div>
    </div>`;
}

// ------------------------------------------------------------ image upload ----

/** Hidden file input reused for both "add image" and "replace image". */
let imagePicker = null;
let imagePickerTarget = null;

function pickImage(blockId) {
  if (!imagePicker) {
    imagePicker = document.createElement("input");
    imagePicker.type = "file";
    imagePicker.accept = "image/png,image/jpeg,image/gif,image/webp";
    imagePicker.style.display = "none";
    imagePicker.addEventListener("change", () => {
      const file = imagePicker.files?.[0];
      const target = imagePickerTarget;
      imagePicker.value = "";
      imagePickerTarget = null;
      if (file && target) uploadImageIntoBlock(target, file).catch(showError);
    });
    document.body.appendChild(imagePicker);
  }
  imagePickerTarget = blockId;
  imagePicker.click();
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Could not read that file."));
    reader.readAsDataURL(file);
  });
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("That file is not a readable image."));
    img.src = dataUrl;
  });
}

/**
 * Downscale in the browser so a photo straight off a phone fits under the
 * upload limit. Keeps the original when it is already small or when the canvas
 * round-trip would only make it bigger (e.g. an optimised PNG).
 */
async function toUploadDataUrl(file) {
  const original = await readFileAsDataUrl(file);
  if (original.length <= IMAGE_MAX_BYTES) return original;

  const img = await loadImage(original);
  const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(img.width, img.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);

  const resized = canvas.toDataURL("image/jpeg", 0.85);
  return resized.length < original.length ? resized : original;
}

async function uploadImageIntoBlock(blockId, file) {
  const found = findBlock(pagesState().working, blockId);
  if (!found) return;
  setSaveStatus("Uploading image…");

  const data = await toUploadDataUrl(file);
  const pageId = pagesState().current?.id || "";
  const result = await postJson(`${PAGES_API}&action=upload-image&id=${encodeURIComponent(pageId)}`, { data });
  const image = result?.image;
  if (!image?.url) throw new Error("The upload did not return an image URL.");

  const existing = found.block.image || {};
  found.block.type = "image";
  found.block.image = {
    url: image.url,
    bucket: image.bucket || "",
    path: image.path || "",
    width: IMAGE_WIDTHS.includes(existing.width) ? existing.width : "medium",
    align: IMAGE_ALIGNS.includes(existing.align) ? existing.align : "center"
  };
  pagesState().dirty = true;
  renderBlocks();
  renderSidebar();
  await saveCurrentPage();
}

// -------------------------------------------------------- slash commands ----

function hideSlashMenu() {
  $("#pg-slash-menu")?.remove();
}

function showSlashMenu(textarea, blockId) {
  const query = textarea.value.replace(/^\//, "").toLowerCase();
  const matches = SLASH_COMMANDS.filter((item) => item.command.startsWith(query));
  hideSlashMenu();
  if (!matches.length) return;

  const menu = document.createElement("div");
  menu.id = "pg-slash-menu";
  menu.className = "pg-slash-menu";
  menu.innerHTML = matches
    .map((item) => `
      <button type="button" class="pg-slash-item" data-pg-slash="${item.command}">
        <span class="pg-slash-icon">${item.icon}</span>
        <span class="pg-slash-text"><strong>/${item.command}</strong><small>${escapeHtml(item.hint)}</small></span>
      </button>`)
    .join("");

  const rect = textarea.getBoundingClientRect();
  menu.style.left = `${rect.left + window.scrollX}px`;
  menu.style.top = `${rect.bottom + window.scrollY + 4}px`;
  document.body.appendChild(menu);

  menu.addEventListener("click", (event) => {
    const button = event.target.closest("[data-pg-slash]");
    if (!button) return;
    event.preventDefault();
    hideSlashMenu();
    applySlashCommand(blockId, button.dataset.pgSlash).catch(showError);
  });
}

async function applySlashCommand(blockId, command) {
  const found = findBlock(pagesState().working, blockId);
  if (!found) return;
  const { block } = found;

  if (command === "page") {
    const current = pagesState().current;
    const child = await createChildPageForBlock(current.id);
    block.type = "subpage";
    block.text = "";
    block.pageId = child.id;
    delete block.children;
    pagesState().expanded.add(current.id);
    pagesState().dirty = true;
    renderBlocks();
    renderSidebar();
    // Persist the parent's new subpage block before leaving it, so the link
    // survives even if the user never comes back to this page.
    await flushPendingSave();
    await loadPages();
    // Land the user on the new subpage so they can name it right away. Its
    // title then shows on the parent's block, and the same holds for every
    // page created this way.
    await openPage(child.id);
    const titleEl = $("#pages-title");
    if (titleEl instanceof HTMLInputElement) {
      titleEl.focus();
      titleEl.select();
    }
    return;
  } else if (command === "image") {
    // The file dialog is async; the picker resolves the block once a file is
    // chosen, so nothing else to do here.
    block.text = "";
    pagesState().dirty = true;
    renderBlocks();
    pickImage(blockId);
    return;
  } else if (command === "table") {
    block.type = "table";
    block.text = "";
    block.table = { rows: [["", ""], ["", ""]], header: true };
    delete block.children;
  } else if (command === "heading") {
    block.type = "toggle";
    block.level = 2;
    block.text = "";
    block.collapsed = false;
    if (!block.children) block.children = [];
  } else if (command === "h1" || command === "h2" || command === "h3") {
    block.type = "heading";
    block.level = Number(command.slice(1));
    block.text = "";
  }

  pagesState().dirty = true;
  renderBlocks();
  renderSidebar();
  scheduleSave();
}

// ------------------------------------------------------------- events ----

function initSidebarEvents() {
  const sidebar = $("#pages-sidebar");
  if (!sidebar) return;

  sidebar.addEventListener("click", (event) => {
    const retry = event.target.closest("#pages-retry");
    if (retry) {
      loadPages().catch(showError);
      return;
    }
    const toggle = event.target.closest("[data-pg-toggle]");
    if (toggle) {
      const id = toggle.dataset.pgToggle;
      if (pagesState().expanded.has(id)) pagesState().expanded.delete(id);
      else pagesState().expanded.add(id);
      renderSidebar();
      return;
    }
    const addChild = event.target.closest("[data-pg-add-child]");
    if (addChild) {
      event.stopPropagation();
      const id = addChild.dataset.pgAddChild;
      pagesState().expanded.add(id);
      createPage(id).catch(showError);
      return;
    }
    const open = event.target.closest("[data-pg-open]");
    if (open) {
      const id = open.dataset.pgOpen;
      if (id) openPage(id).catch(showError);
    }
  });

  $("#pages-new-root")?.addEventListener("click", () => createPage(null).catch(showError));
  $("#pages-create-month-structure")?.addEventListener("click", openReportStructureDialog);
  $("#pages-report-structure-form")?.addEventListener("submit", createReportStructure);
  $("#pages-report-structure-cancel")?.addEventListener("click", () => $("#pages-report-structure-dialog")?.close());
}

function initEditorEvents() {
  const editor = $("#pages-editor");
  if (!editor) return;

  editor.addEventListener("input", (event) => {
    const target = event.target;

    // A table cell is a plain input, keyed "<blockId>:<row>:<column>".
    const cellKey = target instanceof HTMLInputElement ? target.dataset.pgCell : undefined;
    if (cellKey) {
      const [blockId, row, column] = cellKey.split(":");
      const found = findBlock(pagesState().working, blockId);
      const cell = found?.block.table?.rows?.[Number(row)];
      if (!cell) return;
      cell[Number(column)] = target.value;
      pagesState().dirty = true;
      scheduleSave();
      return;
    }

    if (!(target instanceof HTMLTextAreaElement)) return;

    const captionId = target.dataset.pgCaption;
    if (captionId) {
      const found = findBlock(pagesState().working, captionId);
      if (!found) return;
      found.block.text = target.value;
      pagesState().dirty = true;
      autosize(target);
      scheduleSave();
      return;
    }

    const blockId = target.dataset.pgText;
    const found = findBlock(pagesState().working, blockId);
    if (!found) return;
    found.block.text = target.value;
    pagesState().dirty = true;
    autosize(target);

    if (target.value.startsWith("/") && !target.value.includes("\n")) {
      showSlashMenu(target, blockId);
    } else {
      hideSlashMenu();
    }
    scheduleSave();
  });

  editor.addEventListener("keydown", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLTextAreaElement)) return;
    if (event.key === "Escape") { hideSlashMenu(); return; }
    if (event.key !== "Enter" || event.shiftKey) return;

    // Enter commits the line: a new paragraph goes right after the current block.
    const blockId = target.dataset.pgText;
    const found = findBlock(pagesState().working, blockId);
    if (!found) return;
    if (found.block.type === "heading") return; // headings stay single-line
    event.preventDefault();
    const list = found.block.type === "toggle" ? (found.block.children ??= []) : found.list;
    const at = found.block.type === "toggle" ? list.length : found.index + 1;
    list.splice(at, 0, newBlock("paragraph"));
    pagesState().dirty = true;
    renderBlocks();
    scheduleSave();
    const next = $(`[data-pg-text="${list[at].id}"]`);
    next?.focus();
  });

  editor.addEventListener("click", (event) => {
    const addRow = event.target.closest("[data-pg-table-row]");
    if (addRow) {
      const found = findBlock(pagesState().working, addRow.dataset.pgTableRow);
      const table = found?.block.table;
      if (table && table.rows.length < TABLE_MAX_ROWS) {
        table.rows.push(new Array(table.rows[0]?.length || 1).fill(""));
        pagesState().dirty = true;
        renderBlocks();
        scheduleSave();
      }
      return;
    }
    const addCol = event.target.closest("[data-pg-table-col]");
    if (addCol) {
      const found = findBlock(pagesState().working, addCol.dataset.pgTableCol);
      const table = found?.block.table;
      if (table && (table.rows[0]?.length || 0) < TABLE_MAX_COLUMNS) {
        for (const row of table.rows) row.push("");
        pagesState().dirty = true;
        renderBlocks();
        scheduleSave();
      }
      return;
    }
    const headerBtn = event.target.closest("[data-pg-table-header]");
    if (headerBtn) {
      const found = findBlock(pagesState().working, headerBtn.dataset.pgTableHeader);
      if (found?.block.table) {
        found.block.table.header = !found.block.table.header;
        pagesState().dirty = true;
        renderBlocks();
        scheduleSave();
      }
      return;
    }
    const widthBtn = event.target.closest("[data-pg-img-width]");
    if (widthBtn) {
      const found = findBlock(pagesState().working, widthBtn.dataset.pgBlockId);
      if (found?.block.image) {
        found.block.image.width = widthBtn.dataset.pgImgWidth;
        pagesState().dirty = true;
        renderBlocks();
        scheduleSave();
      }
      return;
    }
    const alignBtn = event.target.closest("[data-pg-img-align]");
    if (alignBtn) {
      const found = findBlock(pagesState().working, alignBtn.dataset.pgBlockId);
      if (found?.block.image) {
        found.block.image.align = alignBtn.dataset.pgImgAlign;
        pagesState().dirty = true;
        renderBlocks();
        scheduleSave();
      }
      return;
    }
    const replaceBtn = event.target.closest("[data-pg-img-replace]");
    if (replaceBtn) {
      pickImage(replaceBtn.dataset.pgImgReplace);
      return;
    }
    const collapse = event.target.closest("[data-pg-collapse]");
    if (collapse) {
      const found = findBlock(pagesState().working, collapse.dataset.pgCollapse);
      if (found) {
        found.block.collapsed = !found.block.collapsed;
        pagesState().dirty = true;
        renderBlocks();
        scheduleSave();
      }
      return;
    }
    const remove = event.target.closest("[data-pg-remove]");
    if (remove) {
      const found = findBlock(pagesState().working, remove.dataset.pgRemove);
      if (found) {
        found.list.splice(found.index, 1);
        if (pagesState().working.length === 0) pagesState().working.push(newBlock("paragraph"));
        pagesState().dirty = true;
        renderBlocks();
        scheduleSave();
      }
      return;
    }
    const open = event.target.closest("[data-pg-open]");
    if (open && open.dataset.pgOpen) openPage(open.dataset.pgOpen).catch(showError);
  });

  document.addEventListener("click", (event) => {
    if (!event.target.closest("#pg-slash-menu") && !event.target.closest("[data-pg-text]")) hideSlashMenu();
  });
}

export function initPages() {
  pagesState().expanded = pagesState().expanded || new Set();
  initSidebarEvents();
  initEditorEvents();
  // Published content is locked down globally: the shared page view is the only
  // surface marked with the protected attribute, so the editor is unaffected.
  initContentProtection();
  // Best-effort save if the tab is closed mid-edit.
  window.addEventListener("beforeunload", () => { flushPendingSave(); });
}

// -------------------------------------------------------- shared view ----

/** Read-only rendering of a page opened by its share link (?page=<token>). */
export function renderSharedPage() {
  const container = $("#pages-shared");
  if (!container) return;
  const shared = pagesState().shared;
  if (!shared?.page) {
    container.innerHTML = '<div class="pg-empty">This shared page could not be found.</div>';
    return;
  }
  const { page, breadcrumb } = shared;
  // The trail is the reader's only route back to a parent: each step above the
  // current page carries its own share token, so it becomes a link. A crumb with
  // no token (or the current page, which is the last one) stays plain text.
  const trail = breadcrumb.length > 1
    ? `<p class="pg-shared-trail">${breadcrumb.map((crumb, index) => {
        const isCurrent = index === breadcrumb.length - 1;
        const label = escapeHtml(crumb.title || "Untitled");
        if (isCurrent || !crumb.share_token) return `<span class="pg-shared-crumb">${label}</span>`;
        return `<a class="pg-shared-crumb pg-shared-crumb-link" href="/?page=${encodeURIComponent(crumb.share_token)}" data-pg-shared-token="${escapeHtml(crumb.share_token)}">${label}</a>`;
      }).join('<span class="pg-shared-crumb-sep" aria-hidden="true"> › </span>')}</p>`
    : "";
  const back = canGoBackShared()
    ? `<button type="button" class="pg-shared-back" id="pg-shared-back">← Back</button>`
    : "";
  container.innerHTML = `
    <article class="pg-shared-card" ${PROTECTED_ATTR}="true">
      ${back}
      ${trail}
      <h2 class="pg-shared-title">${escapeHtml(page.title || "Untitled")}</h2>
      <p class="pg-shared-meta">Shared by ${escapeHtml(page.created_by_member_name)} · read-only</p>
      <div class="pg-blocks">${(page.content || []).map((block) => renderBlock(block, false)).join("")}</div>
    </article>
  `;
  if (!container.dataset.pgBound) {
    container.dataset.pgBound = "true";
    container.addEventListener("click", (event) => {
      const back = event.target.closest("#pg-shared-back");
      if (back) {
        goBackShared().catch(showError);
        return;
      }
      const crumb = event.target.closest("[data-pg-shared-token]");
      if (crumb) {
        // Let a modifier-click open a new tab the way a plain link would.
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        // A trail step or a subpage link is a page change, not a full reload, so
        // the trail keeps the pages the reader passed through.
        event.preventDefault();
        openPageByToken(crumb.dataset.pgSharedToken, { history: "push" })
          .then(renderSharedPage)
          .catch(showError);
        return;
      }
      const collapse = event.target.closest("[data-pg-collapse]");
      if (!collapse) return;
      const found = findBlock(pagesState().shared?.page?.content || [], collapse.dataset.pgCollapse);
      if (!found) return;
      found.block.collapsed = !found.block.collapsed;
      renderSharedPage();
    });
  }
}
