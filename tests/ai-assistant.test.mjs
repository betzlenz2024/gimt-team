// Integration tests for the reporting assistant.
//
// The real handler runs against a stub of global fetch that emulates both the
// Supabase PostgREST endpoints and the OpenAI chat-completions endpoint, so the
// admin gate, the creator-only rule, the draft lifecycle and the "the browser
// cannot swap the blocks" guarantee all execute as they do in production.

import assert from "node:assert/strict";
import { test } from "node:test";

process.env.TELEGRAM_BOT_TOKEN = "123456:test-token-for-sessions";
process.env.SESSION_SECRET = "test-session-secret";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";
process.env.OPENAI_API_KEY = "test-openai-key";
process.env.AI_ASSISTANT_ADMINS = "betz,omar";
delete process.env.AI_BASE_URL;

let store = {};
let idSeq = 0;
/** What the stubbed model replies with on the next call. */
let nextModelReply = null;
let modelCalls = 0;

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return data; },
    async text() { return typeof data === "string" ? data : JSON.stringify(data); }
  };
}

function matches(row, searchParams) {
  for (const [key, value] of searchParams.entries()) {
    if (["select", "order", "limit", "on_conflict"].includes(key)) continue;
    if (value.startsWith("eq.")) {
      if (String(row[key]) !== value.slice(3)) return false;
    } else if (value.startsWith("is.null")) {
      if (row[key] !== null && row[key] !== undefined) return false;
    } else if (value.startsWith("in.(")) {
      const list = value.slice(4, -1).split(",");
      if (!list.includes(String(row[key]))) return false;
    }
  }
  return true;
}

function newRow(payload) {
  idSeq += 1;
  return {
    id: payload.id || `00000000-0000-4000-9000-${String(idSeq).padStart(12, "0")}`,
    created_at: payload.created_at || new Date().toISOString(),
    ...payload
  };
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = (init.method || "GET").toUpperCase();

  if (url.host === "api.openai.com") {
    modelCalls += 1;
    if (!nextModelReply) return jsonResponse({ error: "no reply queued" }, 500);
    const content = typeof nextModelReply === "string" ? nextModelReply : JSON.stringify(nextModelReply);
    return jsonResponse({ choices: [{ message: { content } }] }, 200);
  }

  const table = url.pathname.replace("/rest/v1/", "");
  const rows = store[table] || (store[table] = []);
  const searchParams = url.searchParams;

  if (method === "GET") {
    let found = rows.filter((row) => matches(row, searchParams));
    const orderParam = searchParams.get("order");
    if (orderParam) {
      const [field, dir] = orderParam.split(".");
      found = [...found].sort((a, b) => (a[field] > b[field] ? 1 : a[field] < b[field] ? -1 : 0));
      if (dir === "desc") found.reverse();
    }
    return jsonResponse(found.map((row) => ({ ...row })));
  }

  if (method === "POST") {
    const payload = JSON.parse(init.body);
    const list = Array.isArray(payload) ? payload : [payload];
    const created = list.map((row) => newRow(row));
    rows.push(...created);
    return jsonResponse(created.map((row) => ({ ...row })), 201);
  }

  if (method === "PATCH") {
    const payload = JSON.parse(init.body);
    const touched = [];
    for (let i = 0; i < rows.length; i += 1) {
      if (matches(rows[i], searchParams)) {
        rows[i] = { ...rows[i], ...payload };
        touched.push({ ...rows[i] });
      }
    }
    return jsonResponse(touched);
  }

  if (method === "DELETE") {
    store[table] = rows.filter((row) => !matches(row, searchParams));
    return { ok: true, status: 204, async json() { return null; }, async text() { return ""; } };
  }

  throw new Error(`unexpected ${method} ${url.pathname}`);
};

const { createSessionCookie, SESSION_COOKIE } = await import("../.test-build/src/lib/telegram-auth.js");
const handler = (await import("../.test-build/api/web/members.js")).default;

function makeResponse() {
  const headers = {};
  return {
    statusCode: 200,
    body: "",
    setHeader(name, value) { headers[name.toLowerCase()] = value; },
    getHeader(name) { return headers[name.toLowerCase()]; },
    end(payload) { this.body = payload === undefined ? "" : String(payload); },
    json() { return JSON.parse(this.body); }
  };
}

function makeRequest(url, { method = "GET", body, cookie } = {}) {
  return {
    method,
    url,
    headers: cookie ? { cookie } : {},
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body));
    }
  };
}

async function call(url, options) {
  const response = makeResponse();
  await handler(makeRequest(url, options), response);
  return response;
}

async function sessionCookie(memberId, memberName) {
  const value = await createSessionCookie(
    { telegramUserId: 900000 + memberId.length, memberId, memberName, exp: Math.floor(Date.now() / 1000) + 3600 },
    process.env.SESSION_SECRET
  );
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}`;
}

const AI = "/api/web/members?resource=ai";
const PAGES = "/api/web/members?resource=pages";
const reset = () => { store = {}; idSeq = 0; modelCalls = 0; nextModelReply = null; };

const REPORT_REPLY = {
  mode: "replace",
  title: "Weekly report",
  summary: "Adds a moderation report for the week.",
  questions: [],
  blocks: [
    { type: "heading", level: 2, text: "Weekly Moderation Report" },
    { type: "paragraph", text: "Handled 40 support ticket conversations." },
    { type: "table", header: true, rows: [["Metric", "Value"], ["Support tickets", "40"]] }
  ]
};

// -------------------------------------------------------------------- tests --

test("status hides the panel from visitors and non-admins", async () => {
  reset();
  const anonymous = await call(`${AI}&action=status`);
  assert.equal(anonymous.statusCode, 200);
  assert.equal(anonymous.json().admin, false);

  const member = await call(`${AI}&action=status`, { cookie: await sessionCookie("maria", "Maria") });
  assert.equal(member.json().admin, false);

  const admin = await call(`${AI}&action=status`, { cookie: await sessionCookie("betz", "Betz") });
  assert.equal(admin.json().admin, true);
  assert.equal(admin.json().configured, true);
});

test("drafting needs a session and an admin", async () => {
  reset();
  const anonymous = await call(`${AI}&action=draft`, { method: "POST", body: { instruction: "write a report" } });
  assert.equal(anonymous.statusCode, 401);

  const member = await call(`${AI}&action=draft`, {
    method: "POST",
    cookie: await sessionCookie("maria", "Maria"),
    body: { instruction: "write a report" }
  });
  assert.equal(member.statusCode, 403);
  assert.match(member.json().error, /admins/i);
  assert.equal(modelCalls, 0);
});

test("a draft is stored server-side and applied by id only", async () => {
  reset();
  const cookie = await sessionCookie("betz", "Betz");
  nextModelReply = REPORT_REPLY;

  const drafted = await call(`${AI}&action=draft`, {
    method: "POST",
    cookie,
    body: { instruction: "Write my report. Handled 40 support tickets." }
  });
  assert.equal(drafted.statusCode, 200);
  const draft = drafted.json().draft;
  assert.ok(draft.id);
  assert.equal(draft.mode, "create");
  assert.equal(draft.blocks.length, 3);
  assert.equal(store.ai_drafts.length, 1);
  assert.equal(store.ai_drafts[0].member_id, "betz");

  // The client tries to smuggle its own blocks along with the apply call.
  const applied = await call(`${AI}&action=apply`, {
    method: "POST",
    cookie,
    body: { draftId: draft.id, blocks: [{ type: "paragraph", text: "INJECTED" }] }
  });
  assert.equal(applied.statusCode, 201);

  const page = store.pages[0];
  const text = JSON.stringify(page.content);
  assert.match(text, /Handled 40 support ticket conversations/);
  assert.doesNotMatch(text, /INJECTED/);
  assert.equal(page.created_by_member_id, "betz");
  assert.ok(store.ai_drafts[0].consumed_at, "draft is marked used");

  const again = await call(`${AI}&action=apply`, { method: "POST", cookie, body: { draftId: draft.id } });
  assert.equal(again.statusCode, 409);
});

test("a draft cannot be applied to a page owned by someone else", async () => {
  reset();
  const betz = await sessionCookie("betz", "Betz");
  const omar = await sessionCookie("omar", "Omar");

  const created = await call(`${PAGES}&action=create`, {
    method: "POST",
    cookie: betz,
    body: { title: "Betz report", content: [{ type: "paragraph", text: "existing" }] }
  });
  const pageId = created.json().page.id;

  nextModelReply = REPORT_REPLY;
  const refused = await call(`${AI}&action=draft`, {
    method: "POST",
    cookie: omar,
    body: { instruction: "rewrite this", pageId }
  });
  assert.equal(refused.statusCode, 403);
  assert.match(refused.json().error, /created this page/i);
  assert.equal(modelCalls, 0, "no model call is spent on a page the member cannot edit");
});

test("apply re-checks ownership and refuses an expired draft", async () => {
  reset();
  const cookie = await sessionCookie("betz", "Betz");
  const created = await call(`${PAGES}&action=create`, {
    method: "POST",
    cookie,
    body: { title: "Week 4", content: [{ type: "paragraph", text: "old" }] }
  });
  const pageId = created.json().page.id;

  nextModelReply = { ...REPORT_REPLY, mode: "append" };
  const drafted = await call(`${AI}&action=draft`, {
    method: "POST",
    cookie,
    body: { instruction: "add the tickets section. Handled 40 support tickets.", pageId }
  });
  assert.equal(drafted.statusCode, 200);
  assert.equal(drafted.json().draft.mode, "append");

  // Ownership changed while the draft sat unapplied.
  const page = store.pages.find((row) => row.id === pageId);
  page.created_by_member_id = "omar";
  const denied = await call(`${AI}&action=apply`, {
    method: "POST",
    cookie,
    body: { draftId: drafted.json().draft.id }
  });
  assert.equal(denied.statusCode, 403);
  assert.ok(!store.ai_drafts[0].consumed_at, "an unapplied draft stays unused");

  // Give the page back and expire the draft instead.
  page.created_by_member_id = "betz";
  store.ai_drafts[0].expires_at = new Date(Date.now() - 1000).toISOString();
  const expired = await call(`${AI}&action=apply`, {
    method: "POST",
    cookie,
    body: { draftId: drafted.json().draft.id }
  });
  assert.equal(expired.statusCode, 410);
});

test("append keeps the existing blocks and replace drops them", async () => {
  reset();
  const cookie = await sessionCookie("betz", "Betz");
  const created = await call(`${PAGES}&action=create`, {
    method: "POST",
    cookie,
    body: { title: "Week 4", content: [{ type: "paragraph", text: "KEEP ME" }] }
  });
  const pageId = created.json().page.id;

  nextModelReply = { ...REPORT_REPLY, mode: "append" };
  const appended = await call(`${AI}&action=draft`, {
    method: "POST",
    cookie,
    body: { instruction: "add the section. Handled 40 support tickets.", pageId }
  });
  await call(`${AI}&action=apply`, { method: "POST", cookie, body: { draftId: appended.json().draft.id } });
  assert.match(JSON.stringify(store.pages[0].content), /KEEP ME/);

  nextModelReply = { ...REPORT_REPLY, mode: "replace" };
  const replaced = await call(`${AI}&action=draft`, {
    method: "POST",
    cookie,
    body: { instruction: "rewrite the whole report. Handled 40 support tickets.", pageId }
  });
  await call(`${AI}&action=apply`, { method: "POST", cookie, body: { draftId: replaced.json().draft.id } });
  assert.doesNotMatch(JSON.stringify(store.pages[0].content), /KEEP ME/);
});

test("figures the moderator never typed are flagged", async () => {
  reset();
  const cookie = await sessionCookie("betz", "Betz");
  nextModelReply = {
    mode: "create",
    title: "Report",
    summary: "Report.",
    questions: [],
    blocks: [
      { type: "paragraph", text: "Total confirmed claims: 6,710" },
      { type: "paragraph", text: "Handled 40 conversations." }
    ]
  };

  const drafted = await call(`${AI}&action=draft`, {
    method: "POST",
    cookie,
    body: { instruction: "Write the report. Handled 40 conversations." }
  });
  const warnings = drafted.json().draft.warnings;
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /6710/);
  assert.doesNotMatch(warnings[0], /40/);
});

test("a model that needs more detail asks instead of guessing", async () => {
  reset();
  const cookie = await sessionCookie("betz", "Betz");
  nextModelReply = {
    mode: "create",
    title: null,
    summary: "",
    questions: ["How many support tickets did you handle?"],
    blocks: []
  };

  const drafted = await call(`${AI}&action=draft`, {
    method: "POST",
    cookie,
    body: { instruction: "Write my weekly report." }
  });
  assert.equal(drafted.statusCode, 200);
  assert.equal(drafted.json().needsInput, true);
  assert.match(drafted.json().questions[0], /How many support tickets/);
  assert.equal((store.ai_drafts || []).length, 0, "no draft is stored until it is ready");
});

test("a malformed model reply is a 502, not a broken page", async () => {
  reset();
  const cookie = await sessionCookie("betz", "Betz");
  nextModelReply = "I'm sorry, I cannot do that.";

  const drafted = await call(`${AI}&action=draft`, {
    method: "POST",
    cookie,
    body: { instruction: "Write my weekly report." }
  });
  assert.equal(drafted.statusCode, 502);
  assert.match(drafted.json().error, /JSON/i);
  assert.equal((store.ai_drafts || []).length, 0);
});

test("drafting is refused when no API key is configured", async () => {
  reset();
  const cookie = await sessionCookie("betz", "Betz");
  const saved = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const drafted = await call(`${AI}&action=draft`, {
      method: "POST",
      cookie,
      body: { instruction: "Write my weekly report." }
    });
    assert.equal(drafted.statusCode, 503);
    assert.equal(modelCalls, 0);
  } finally {
    process.env.OPENAI_API_KEY = saved;
  }
});
