// Report assistant: a toggle that opens a sheet over the dashboard.
//
// The flow is deliberately two-step. "Generate draft" asks the server to build
// page content from a plain-language instruction and stores it as a draft; the
// page is only written after "Proceed", and the browser sends nothing but the
// draft id. That keeps the preview and the write the same content.
//
// The transcript is display-only. The model is stateless — every request carries
// the instruction plus one page — so earlier turns are never re-sent to it.

import { state } from "./state.js";
import { $, copyTextToButton, escapeHtml, fetchJson, postJson } from "./utils.js";
import { loadPages, openPage } from "./pages.js";

const AI_API = "/api/web/members?resource=ai";

let overlay = null;
let fab = null;
let transcriptEl = null;
let inputEl = null;
let selectEl = null;
let status = null;
let busy = false;
/**
 * Writing a report takes far longer than a page read: the model streams a few
 * thousand tokens. The default 20s request timeout aborted it mid-generation.
 */
const AI_REQUEST_TIMEOUT_MS = 120000;
let targetPageId = "";
let lastFocus = null;
let turnSeq = 0;

/** The conversation, loaded from the server and kept in step as you talk. */
let turns = [];
/** The stored history is fetched once, on the first open. */
let historyLoaded = false;

function currentPage() {
  return state.pages.current;
}

/** Pages this member may write to, matching the creator-only rule. */
function editablePages() {
  const memberId = state.pages.memberId;
  return (state.pages.pages || []).filter((page) => page.created_by_member_id === memberId);
}

function pageTitle(page) {
  return page.title || "Untitled";
}

function targetLabel() {
  const chosen = targetPageId ? (state.pages.pages || []).find((page) => page.id === targetPageId) : null;
  if (chosen) return `Target page: ${escapeHtml(pageTitle(chosen))}`;
  const page = currentPage();
  if (page) return `Auto — the assistant may follow your instruction, otherwise it writes into “${escapeHtml(pageTitle(page))}”.`;
  return "Auto — the assistant picks the page from your instruction, or creates one.";
}

function renderTargetOptions() {
  if (!selectEl) return;
  const pages = editablePages();
  const options = [
    `<option value="">Auto (from my instruction)</option>`,
    ...pages.map((page) => `<option value="${escapeHtml(page.id)}">${escapeHtml(pageTitle(page))}</option>`)
  ];
  selectEl.innerHTML = options.join("");
  selectEl.value = pages.some((page) => page.id === targetPageId) ? targetPageId : "";
  targetPageId = selectEl.value;
}

function renderBlocks(blocks) {
  return blocks
    .map((block) => {
      if (block.type === "heading") {
        return `<p class="pg-ai-block pg-ai-block-heading">H${block.level || 2} · ${escapeHtml(block.text)}</p>`;
      }
      if (block.type === "table" && block.table) {
        const rows = block.table.rows
          .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`)
          .join("");
        return `<table class="pg-ai-table">${rows}</table>`;
      }
      return `<p class="pg-ai-block">${escapeHtml(block.text)}</p>`;
    })
    .join("");
}

function renderOperations(operations) {
  return operations
    .map((operation) => {
      if (operation.op === "update") {
        return `<li class="pg-ai-op"><span class="pg-ai-op-tag pg-ai-op-update">change</span>
          <span class="pg-ai-op-before">${escapeHtml(operation.before || "(empty)")}</span>
          <span class="pg-ai-op-arrow">→</span>
          <span class="pg-ai-op-after">${escapeHtml(operation.after)}</span></li>`;
      }
      if (operation.op === "delete") {
        return `<li class="pg-ai-op"><span class="pg-ai-op-tag pg-ai-op-delete">remove</span>
          <span class="pg-ai-op-before">${escapeHtml(operation.before || "(empty)")}</span></li>`;
      }
      if (operation.op === "append_children") {
        return `<li class="pg-ai-op"><span class="pg-ai-op-tag pg-ai-op-insert">add inside toggle</span>
          <span class="pg-ai-op-anchor">${escapeHtml(operation.before || "toggle")}</span>
          <div class="pg-ai-blocks">${renderBlocks(operation.blocks || [])}</div></li>`;
      }
      return `<li class="pg-ai-op"><span class="pg-ai-op-tag pg-ai-op-insert">insert after</span>
        <span class="pg-ai-op-anchor">${escapeHtml(operation.before || "(top of page)")}</span>
        <div class="pg-ai-blocks">${renderBlocks(operation.blocks || [])}</div></li>`;
    })
    .join("");
}

function draftFooter(turn) {
  if (turn.state === "pending") {
    return `<div class="pg-ai-actions">
      <button type="button" class="pg-btn pg-btn-primary" data-ai-apply="${turn.id}">Proceed — apply this draft</button>
      <button type="button" class="pg-btn" data-ai-copy="${turn.id}">Copy as text</button>
      <button type="button" class="pg-btn" data-ai-cancel="${turn.id}">Cancel</button>
    </div>`;
  }
  if (turn.state === "applied") {
    return `<p class="pg-ai-note">Applied${turn.appliedTo ? ` to “${escapeHtml(turn.appliedTo)}”` : ""}.</p>`;
  }
  if (turn.state === "cancelled") return `<p class="pg-ai-note">Cancelled.</p>`;
  if (turn.state === "superseded") return `<p class="pg-ai-note">Superseded by a newer draft.</p>`;
  return "";
}

function renderDraftPreview(value, turn) {
  if (Array.isArray(value.questions) && value.questions.length) {
    return `<div class="pg-ai-preview">
      <div class="pg-ai-questions"><strong>The assistant needs more detail:</strong>
        <ul>${value.questions.map((q) => `<li>${escapeHtml(q)}</li>`).join("")}</ul>
      </div>
    </div>`;
  }

  const warnings = Array.isArray(value.warnings) && value.warnings.length
    ? `<div class="pg-ai-warn">${value.warnings.map((w) => escapeHtml(w)).join("<br>")}</div>`
    : "";

  const pathTitles = Array.isArray(value.pathTitles) ? value.pathTitles.filter(Boolean) : [];
  const where = value.mode === "create"
    ? `Create ${pathTitles.length > 0 ? `“${pathTitles.map((title) => escapeHtml(title)).join("” → “")}”` : "a new page"}${value.parentPath ? ` under “${escapeHtml(value.parentPath)}”` : ""}`
    : value.mode === "patch" && value.targetToggleTitle
      ? `Add report inside “${escapeHtml(value.targetToggleTitle)}” on “${escapeHtml(value.pagePath || value.pageTitle || "") }”`
      : value.mode === "patch"
        ? `Edit ${value.operations.length} line${value.operations.length === 1 ? "" : "s"} in “${escapeHtml(value.pagePath || value.pageTitle || "") }”`
      : value.mode === "append"
        ? `Append ${value.blocks.length} block${value.blocks.length === 1 ? "" : "s"} to “${escapeHtml(value.pagePath || value.pageTitle || "")}”`
        : `Replace the content of “${escapeHtml(value.pagePath || value.pageTitle || "")}”`;

  const body = value.mode === "patch"
    ? `<ul class="pg-ai-ops">${renderOperations(value.operations || [])}</ul>`
    : `<div class="pg-ai-blocks">${renderBlocks(value.blocks || [])}</div>`;

  const reference = value.referencePath
    ? `<p class="pg-ai-preview-meta">Shape copied from “${escapeHtml(value.referencePath)}” (read-only — its lines were not touched)</p>`
    : "";

  const expiry = value.expiresAt
    ? ` · draft expires ${escapeHtml(new Date(value.expiresAt).toLocaleTimeString())}`
    : "";

  return `
    <div class="pg-ai-preview">
      <p class="pg-ai-preview-summary">${escapeHtml(value.summary || "")}</p>
      <p class="pg-ai-preview-meta">${where}${expiry}</p>
      ${reference}
      ${warnings}
      ${body}
      ${draftFooter(turn)}
    </div>
  `;
}

function renderTurn(turn) {
  if (turn.kind === "user") {
    return `<div class="pg-ai-turn pg-ai-turn-user"><p class="pg-ai-bubble">${escapeHtml(turn.text)}</p></div>`;
  }
  if (turn.kind === "error") {
    return `<div class="pg-ai-turn pg-ai-turn-ai"><p class="pg-ai-error">${escapeHtml(turn.message)}</p></div>`;
  }
  if (turn.kind === "reply") {
    const summary = turn.summary
      ? `<p class="pg-ai-note">Drafted: ${escapeHtml(turn.summary)}</p>`
      : "";
    return `<div class="pg-ai-turn pg-ai-turn-ai"><p class="pg-ai-bubble pg-ai-bubble-ai">${escapeHtml(turn.text)}</p>${summary}</div>`;
  }
  if (turn.kind === "note") {
    return `<div class="pg-ai-turn pg-ai-turn-ai"><p class="pg-ai-note">${turn.message}</p></div>`;
  }
  return `<div class="pg-ai-turn pg-ai-turn-ai">${renderDraftPreview(turn.draft, turn)}</div>`;
}

/**
 * Replay the conversation the server kept for this member, so a refresh does not
 * lose what was said — or which reports were drafted.
 */
async function loadStoredHistory() {
  if (historyLoaded) return;
  historyLoaded = true;
  try {
    const data = await fetchJson(`${AI_API}&action=history`);
    if (!Array.isArray(data?.messages)) return;
    turns = data.messages.map((message) => message.role === "user"
      ? { id: `turn-${++turnSeq}`, kind: "user", text: message.content }
      : { id: `turn-${++turnSeq}`, kind: "reply", text: message.content, summary: message.summary || "" });
    renderTranscript();
  } catch (_error) {
    // An unreachable history should not stop the sheet from opening.
    historyLoaded = false;
  }
}

function renderTranscript() {
  if (!transcriptEl) return;
  if (!turns.length) {
    transcriptEl.innerHTML = `<div class="pg-ai-empty">
      <strong>Talk to the assistant</strong>
      Ask a question, or describe the report you need. Nothing is written until you press Proceed.
    </div>`;
    return;
  }
  transcriptEl.innerHTML = turns.map(renderTurn).join("");
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
}

/**
 * A draft as plain text. It goes back to the model on the next turn, so
 * "ilagay mo ito sa week 1" has the whole report to move — not a summary of it.
 */
/**
 * Older drafts go into the conversation as their shape, not their prose: a
 * week of reports is 60,000 characters of text, and replaying all of it pushed
 * the newest turn out of the window. The text of an applied draft is on its
 * page, which the server sends separately.
 */
function draftShapeText(draft) {
  const headings = (draft.blocks || [])
    .filter((block) => block.type === "heading")
    .map((block) => block.text)
    .filter(Boolean);
  const figures = (draft.blocks || [])
    .filter((block) => block.type === "table" && block.table)
    .flatMap((block) => block.table.rows.map((row) => `| ${row.join(" | ")} |`));
  const parts = [draftLabel(draft).trim()];
  if (draft.title) parts.push(`Title: ${draft.title}`);
  if (headings.length) parts.push(`Sections: ${headings.join(" / ")}`);
  if (figures.length) parts.push(figures.slice(0, 12).join("\n"));
  return parts.join("\n").slice(0, 1200);
}

function draftHistoryText(draft, full) {
  if (!full) return draftShapeText(draft);
  const lines = [];
  for (const block of draft.blocks || []) {
    if (block.type === "table" && block.table) {
      for (const row of block.table.rows) lines.push(`| ${row.join(" | ")} |`);
    } else if (block.text) {
      lines.push(block.text);
    }
  }
  for (const operation of draft.operations || []) {
    lines.push(`${operation.op}: ${operation.after || operation.before || ""}`);
  }
  const text = lines.join("\n").trim().slice(0, 60000);
  if (!text) return "";
  return draftLabel(draft) + text;
}

function draftLabel(draft) {
  return draft.applied ? "The report I wrote, as applied:\n" : "The report I wrote, not applied yet:\n";

}

/** The conversation the server replays to the model. Capped by the server too. */
function buildHistory() {
  const messages = [];
  const drafts = turns.filter((turn) => turn.kind === "draft" && (turn.state === "pending" || turn.state === "applied"));
  // Only the newest draft is replayed in full: it is the one "continue that"
  // and "add section 7" are about. The rest are shape.
  const newest = drafts[drafts.length - 1];
  for (const turn of turns) {
    if (turn.kind === "user") messages.push({ role: "user", content: turn.text });
    else if (turn.kind === "reply") messages.push({ role: "assistant", content: turn.text });
    else if (turn.kind === "draft" && (turn.state === "pending" || turn.state === "applied")) {
      const text = draftHistoryText({ ...turn.draft, applied: turn.state === "applied" }, turn === newest);
      if (text) messages.push({ role: "assistant", content: text });
    }
  }
  return messages.slice(-20);
}

/** Grow the composer to fit what was typed; CSS caps the height and adds the scroll. */
function autoGrowInput() {
  if (!inputEl) return;
  inputEl.style.height = "auto";
  const border = inputEl.offsetHeight - inputEl.clientHeight;
  inputEl.style.height = `${inputEl.scrollHeight + border}px`;
}

function renderComposer() {
  const button = $("#pg-ai-send");
  const disabled = busy || !status?.configured;
  if (button) {
    button.disabled = disabled;
    button.textContent = busy ? "Writing…" : "Send";
  }
  if (inputEl) inputEl.disabled = disabled;
  if (selectEl) selectEl.disabled = busy;
  const note = $("#pg-ai-target-note");
  if (note) note.innerHTML = targetLabel();
  const chip = $("#pg-ai-chip");
  if (chip) chip.textContent = status?.model || "";
}

function pushTurn(turn) {
  turn.id = turn.id || `turn-${++turnSeq}`;
  turns.push(turn);
  renderTranscript();
  return turn;
}

function supersedePendingDrafts() {
  for (const turn of turns) {
    if (turn.state === "pending") turn.state = "superseded";
  }
}

function openAssistant() {
  if (!overlay || !status) return;
  renderTargetOptions();
  renderComposer();
  lastFocus = document.activeElement;
  overlay.hidden = false;
  loadStoredHistory();
  document.body.classList.add("pg-ai-open");
  fab?.setAttribute("aria-expanded", "true");
  // The back gesture on a phone should close the sheet, not leave the dashboard.
  if (!history.state?.pgAiOpen) history.pushState({ pgAiOpen: true }, "");
  window.setTimeout(() => inputEl?.focus(), 0);
}

function closeAssistant({ fromHistory = false } = {}) {
  if (!overlay || overlay.hidden) return;
  overlay.hidden = true;
  document.body.classList.remove("pg-ai-open");
  fab?.setAttribute("aria-expanded", "false");
  if (lastFocus && typeof lastFocus.focus === "function") lastFocus.focus();
  if (!fromHistory && history.state?.pgAiOpen) history.back();
}

async function generate() {
  const instruction = (inputEl?.value || "").trim();
  if (!instruction) {
    pushTurn({ kind: "error", message: "Write what the report should say first." });
    return;
  }

  // Built before the new turn is pushed, so the instruction is not sent twice.
  const history = buildHistory();
  pushTurn({ kind: "user", text: instruction });
  if (inputEl) {
    inputEl.value = "";
    inputEl.style.height = "";
  }
  busy = true;
  renderComposer();
  try {
    const page = currentPage();
    const data = await postJson(`${AI_API}&action=draft`, {
      instruction,
      pageId: targetPageId || null,
      openPageId: page ? page.id : null,
      history,
      // No notes, no report: the assistant asks for them instead of writing
      // ten sections of generalities.
      askForNotes: true
    }, { timeoutMs: AI_REQUEST_TIMEOUT_MS });
    if (data.reply) pushTurn({ kind: "reply", text: data.reply });
    if (data.needsInput) {
      pushTurn({ kind: "questions", draft: { questions: data.questions || [] } });
    } else if (data.draft) {
      supersedePendingDrafts();
      // The server writes a draft that cannot lose anything straight away: a
      // new page, or one that is still empty. Anything that would replace or
      // patch existing content still waits for Proceed.
      pushTurn({
        kind: "draft",
        state: data.applied ? "applied" : "pending",
        draft: data.draft,
        appliedTo: data.applied ? (data.page?.title || "") : ""
      });
    } else if (!data.reply) {
      pushTurn({ kind: "error", message: "The assistant returned nothing. Try again." });
    }
    if (data.applied) {
      await loadPages();
      if (data.page?.id) await openPage(data.page.id);
    }
  } catch (error) {
    pushTurn({ kind: "error", message: error instanceof Error ? error.message : String(error) });
  } finally {
    busy = false;
    renderComposer();
  }
}

async function applyDraft(turnId) {
  const turn = turns.find((item) => item.id === turnId);
  if (!turn?.draft?.id) return;
  try {
    const data = await postJson(`${AI_API}&action=apply`, { draftId: turn.draft.id }, {
      timeoutMs: AI_REQUEST_TIMEOUT_MS
    });
    turn.state = "applied";
    turn.appliedTo = turn.draft.pagePath || turn.draft.pageTitle || data.page?.title || "";
    if (inputEl) {
      inputEl.value = "";
      inputEl.style.height = "";
    }
    renderTranscript();
    await loadPages();
    if (data.page?.id) await openPage(data.page.id);
    closeAssistant();
  } catch (error) {
    pushTurn({ kind: "error", message: error instanceof Error ? error.message : String(error) });
  }
}

async function clearConversation() {
  if (!turns.length) return;
  if (!window.confirm("Clear the whole conversation? The assistant will forget it.")) return;
  try {
    await postJson(`${AI_API}&action=clear`, {});
    turns = [];
    historyLoaded = true;
    renderTranscript();
  } catch (error) {
    pushTurn({ kind: "error", message: error instanceof Error ? error.message : String(error) });
  }
}

function cancelDraft(turnId) {
  const turn = turns.find((item) => item.id === turnId);
  if (!turn) return;
  turn.state = "cancelled";
  renderTranscript();
}

function wireEvents() {
  fab?.addEventListener("click", () => openAssistant());
  $("#pg-ai-close")?.addEventListener("click", () => closeAssistant());
  overlay?.addEventListener("click", (event) => {
    if (event.target === overlay) closeAssistant();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && overlay && !overlay.hidden) closeAssistant();
  });
  window.addEventListener("popstate", () => {
    if (overlay && !overlay.hidden) closeAssistant({ fromHistory: true });
  });

  $("#pg-ai-send")?.addEventListener("click", () => generate());
  $("#pg-ai-clear")?.addEventListener("click", clearConversation);
  selectEl?.addEventListener("change", () => {
    targetPageId = selectEl.value;
    renderComposer();
  });
  inputEl?.addEventListener("input", () => autoGrowInput());
  inputEl?.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      generate();
    }
  });
  transcriptEl?.addEventListener("click", (event) => {
    const applyButton = event.target.closest("[data-ai-apply]");
    if (applyButton) {
      applyDraft(applyButton.dataset.aiApply);
      return;
    }
    const copyButton = event.target.closest("[data-ai-copy]");
    if (copyButton) {
      const turn = turns.find((item) => item.id === copyButton.dataset.aiCopy);
      copyTextToButton(turn?.draft?.markdown || "", copyButton, "Copied!");
      return;
    }
    const cancelButton = event.target.closest("[data-ai-cancel]");
    if (cancelButton) cancelDraft(cancelButton.dataset.aiCancel);
  });
}

export async function initAiAssistant() {
  overlay = $("#pages-ai");
  fab = $("#pages-ai-toggle");
  transcriptEl = $("#pg-ai-transcript");
  inputEl = $("#pg-ai-instruction");
  selectEl = $("#pg-ai-target");
  if (!overlay || !fab) return;

  try {
    status = await fetchJson(`${AI_API}&action=status`);
  } catch (_error) {
    return;
  }
  if (!status?.admin) return;

  fab.hidden = false;
  wireEvents();
  renderTargetOptions();
  renderComposer();
  if (!status.configured) {
    pushTurn({
      kind: "note",
      message: "Not configured. Add <code>OPENAI_API_KEY</code> to the deployment environment to turn it on."
    });
  }
  renderTranscript();
}
