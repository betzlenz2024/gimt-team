// Report assistant: a command box above the Pages editor.
//
// The flow is deliberately two-step. "Generate draft" asks the server to build
// page content from a plain-language instruction and stores it as a draft; the
// page is only written after "Proceed", and the browser sends nothing but the
// draft id. That keeps the preview and the write the same content.

import { state } from "./state.js";
import { $, escapeHtml, fetchJson, postJson } from "./utils.js";
import { loadPages, openPage } from "./pages.js";

const AI_API = "/api/web/members?resource=ai";

let panel = null;
let status = null;
let draft = null;
let busy = false;
let instructionText = "";
let errorMessage = "";
let targetPageId = "";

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
  const select = $("#pg-ai-target");
  if (!select) return;
  const pages = editablePages();
  const options = [
    `<option value="">Auto (from my instruction)</option>`,
    ...pages.map((page) => `<option value="${escapeHtml(page.id)}">${escapeHtml(pageTitle(page))}</option>`)
  ];
  select.innerHTML = options.join("");
  select.value = pages.some((page) => page.id === targetPageId) ? targetPageId : "";
  targetPageId = select.value;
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
      return `<li class="pg-ai-op"><span class="pg-ai-op-tag pg-ai-op-insert">insert after</span>
        <span class="pg-ai-op-anchor">${escapeHtml(operation.before || "(top of page)")}</span>
        <div class="pg-ai-blocks">${renderBlocks(operation.blocks || [])}</div></li>`;
    })
    .join("");
}

function render() {
  if (!panel || !status) return;

  if (!status.admin) {
    panel.hidden = true;
    panel.innerHTML = "";
    return;
  }
  panel.hidden = false;

  const header = `
    <div class="pg-ai-head">
      <h3>✨ Report assistant</h3>
      <span class="pg-ai-chip">${escapeHtml(status.model || "model")}</span>
    </div>
    <div class="pg-ai-target-row">
      <label class="pg-ai-target-label" for="pg-ai-target">Write into</label>
      <select id="pg-ai-target" class="pg-ai-select"></select>
    </div>
    <p class="pg-ai-target">${targetLabel()}</p>
  `;

  if (!status.configured) {
    panel.innerHTML = `${header}
      <p class="pg-ai-note">Not configured. Add <code>OPENAI_API_KEY</code> to the deployment environment to turn it on.</p>`;
    return;
  }

  const error = errorMessage
    ? `<p class="pg-ai-error">${escapeHtml(errorMessage)}</p>`
    : "";

  const form = `
    <textarea id="pg-ai-instruction" class="pg-ai-input" rows="4"
      placeholder="Example: Do my report for week 4 of November. Handled 40 support tickets. 2 banned-wallet faucet bugs still waiting on the team.">${escapeHtml(instructionText)}</textarea>
    <div class="pg-ai-actions">
      <button type="button" id="pg-ai-generate" class="pg-btn pg-btn-primary" ${busy ? "disabled" : ""}>
        ${busy ? "Thinking…" : "✨ Generate draft"}
      </button>
      <span class="pg-ai-hint">Figures you did not type are flagged before anything is saved.</span>
    </div>
  `;

  panel.innerHTML = header + error + form + (draft ? renderDraft(draft) : "");

  renderTargetOptions();

  const select = $("#pg-ai-target");
  if (select) {
    select.addEventListener("change", () => {
      targetPageId = select.value;
      const target = panel.querySelector(".pg-ai-target");
      if (target) target.innerHTML = targetLabel();
    });
  }

  const input = $("#pg-ai-instruction");
  if (input) {
    input.addEventListener("input", () => {
      instructionText = input.value;
    });
  }
  $("#pg-ai-generate")?.addEventListener("click", () => generate().catch(showError));
  $("#pg-ai-apply")?.addEventListener("click", () => apply().catch(showError));
  $("#pg-ai-discard")?.addEventListener("click", () => {
    draft = null;
    render();
  });
}

function renderDraft(value) {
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

  const where = value.mode === "create"
    ? `Create a new page${value.parentPath ? ` under “${escapeHtml(value.parentPath)}”` : ""}`
    : value.mode === "patch"
      ? `Edit ${value.operations.length} line${value.operations.length === 1 ? "" : "s"} in “${escapeHtml(value.pagePath || value.pageTitle || "")}”`
      : value.mode === "append"
        ? `Append ${value.blocks.length} block${value.blocks.length === 1 ? "" : "s"} to “${escapeHtml(value.pagePath || value.pageTitle || "")}”`
        : `Replace the content of “${escapeHtml(value.pagePath || value.pageTitle || "")}”`;

  const body = value.mode === "patch"
    ? `<ul class="pg-ai-ops">${renderOperations(value.operations || [])}</ul>`
    : `<div class="pg-ai-blocks">${renderBlocks(value.blocks || [])}</div>`;

  const reference = value.referencePath
    ? `<p class="pg-ai-preview-meta">Shape copied from “${escapeHtml(value.referencePath)}” (read-only — its lines were not touched)</p>`
    : "";

  return `
    <div class="pg-ai-preview">
      <p class="pg-ai-preview-summary">${escapeHtml(value.summary || "")}</p>
      <p class="pg-ai-preview-meta">${where} · draft expires ${escapeHtml(new Date(value.expiresAt).toLocaleTimeString())}</p>
      ${reference}
      ${warnings}
      ${body}
      <div class="pg-ai-actions">
        <button type="button" id="pg-ai-apply" class="pg-btn pg-btn-primary">Proceed — apply this draft</button>
        <button type="button" id="pg-ai-discard" class="pg-btn">Cancel</button>
      </div>
    </div>
  `;
}

function showError(error) {
  errorMessage = error instanceof Error ? error.message : String(error);
  render();
}

async function generate() {
  const instruction = instructionText.trim();
  if (!instruction) {
    showError(new Error("Write what the report should say first."));
    return;
  }

  busy = true;
  draft = null;
  errorMessage = "";
  render();
  try {
    const page = currentPage();
    const data = await postJson(`${AI_API}&action=draft`, {
      instruction,
      pageId: targetPageId || null,
      openPageId: page ? page.id : null
    });
    draft = data.needsInput
      ? { questions: data.questions || [], blocks: [], operations: [], warnings: [], mode: "replace", summary: "" }
      : data.draft;
  } finally {
    busy = false;
    render();
  }
}

async function apply() {
  if (!draft?.id) return;
  const data = await postJson(`${AI_API}&action=apply`, { draftId: draft.id });
  draft = null;
  instructionText = "";
  await loadPages();
  if (data.page?.id) await openPage(data.page.id);
  render();
}

export async function initAiAssistant() {
  panel = $("#pages-ai");
  if (!panel) return;

  try {
    status = await fetchJson(`${AI_API}&action=status`);
  } catch (_error) {
    panel.hidden = true;
    return;
  }

  render();
  // The page list and the open page both change without notifying this module,
  // so the target picker is refreshed whenever the panel is used.
  panel.addEventListener("focusin", () => {
    const target = panel.querySelector(".pg-ai-target");
    if (target) target.innerHTML = targetLabel();
    if (!draft) renderTargetOptions();
  });
}
