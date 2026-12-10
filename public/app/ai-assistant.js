// Report assistant: a command box above the Pages editor.
//
// The flow is deliberately two-step. "Generate draft" asks the server to build
// page blocks from a plain-language instruction and stores them as a draft; the
// page is only written after "Apply", and the browser sends nothing but the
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

function currentPage() {
  return state.pages.current;
}

function targetLabel() {
  const page = currentPage();
  if (!page) return "No page open — the report will be created as a new page.";
  return `Writing into: ${escapeHtml(page.title || "Untitled")}`;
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

function render() {
  if (!panel) return;
  if (!status) return;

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
      placeholder="Example: Write my report for week 4 of November. Handled 40 support tickets. 2 faucet ban reports still waiting for the team.">${escapeHtml(instructionText)}</textarea>
    <div class="pg-ai-actions">
      <button type="button" id="pg-ai-generate" class="pg-btn pg-btn-primary" ${busy ? "disabled" : ""}>
        ${busy ? "Thinking…" : "✨ Generate draft"}
      </button>
      <span class="pg-ai-hint">Figures you did not type are flagged before anything is saved.</span>
    </div>
  `;

  panel.innerHTML = header + error + form + (draft ? renderDraft(draft) : "");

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
  const warnings = Array.isArray(value.warnings) && value.warnings.length
    ? `<div class="pg-ai-warn">${value.warnings.map((w) => escapeHtml(w)).join("<br>")}</div>`
    : "";
  const questions = Array.isArray(value.questions) && value.questions.length
    ? `<div class="pg-ai-questions"><strong>The assistant needs more detail:</strong>
        <ul>${value.questions.map((q) => `<li>${escapeHtml(q)}</li>`).join("")}</ul></div>`
    : "";

  if (questions) {
    return `<div class="pg-ai-preview">${questions}</div>`;
  }

  const modeLabel = value.mode === "append"
    ? "Append to the page"
    : value.mode === "create"
      ? "Create a new page"
      : "Replace the page content";

  return `
    <div class="pg-ai-preview">
      <p class="pg-ai-preview-summary">${escapeHtml(value.summary || "")}</p>
      <p class="pg-ai-preview-meta">${modeLabel} · ${value.blocks.length} block${value.blocks.length === 1 ? "" : "s"}
        · draft expires ${escapeHtml(new Date(value.expiresAt).toLocaleTimeString())}</p>
      ${warnings}
      <div class="pg-ai-blocks">${renderBlocks(value.blocks)}</div>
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
      pageId: page ? page.id : null
    });
    draft = data.needsInput
      ? { questions: data.questions || [], blocks: [], warnings: [], mode: "replace", summary: "" }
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
  // The target line depends on which page is open, and pages are opened from
  // the sidebar without notifying this module.
  panel.addEventListener("focusin", () => {
    const target = panel.querySelector(".pg-ai-target");
    if (target) target.innerHTML = targetLabel();
  });
}
