// Integration tests for the dashboard login.
//
// The real handler runs against a stub of global fetch that stands in for the
// PostgREST read of `team_registrations`. The HMAC check of Telegram's initData,
// the roster lookup and the signed session cookie all execute as they do in
// production; only the network boundary is stubbed.
//
// Telegram is the only way in, so the last tests pin that Google sign-in really
// is gone - from the API and from the dashboard source.

import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const BOT_TOKEN = "123456:test-token-for-sessions";
process.env.TELEGRAM_BOT_TOKEN = BOT_TOKEN;
process.env.SESSION_SECRET = "test-session-secret";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";

let registrations = [];
let authCalls = [];

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return data; },
    async text() { return JSON.stringify(data); }
  };
}

global.fetch = async (input) => {
  const url = new URL(typeof input === "string" ? input : input.url);

  if (url.pathname.startsWith("/auth/v1/")) {
    authCalls.push(url.pathname);
    return jsonResponse({ error: "unexpected auth call" }, 500);
  }

  if (url.host === "api.telegram.org" && url.pathname.endsWith("/getMe")) {
    return jsonResponse({ ok: true, result: { id: 123456, username: "gimt_team_bot", is_bot: true } });
  }

  if (url.pathname === "/rest/v1/team_registrations") {
    const wanted = url.searchParams.get("telegram_user_id");
    const rows = wanted?.startsWith("eq.")
      ? registrations.filter((row) => String(row.telegram_user_id) === wanted.slice(3))
      : registrations;
    return jsonResponse(rows.slice(0, Number(url.searchParams.get("limit") || rows.length)));
  }

  throw new Error(`unexpected fetch ${url.href}`);
};

const { SESSION_COOKIE } = await import("../.test-build/src/lib/telegram-auth.js");
const handler = (await import("../.test-build/api/web/members.js")).default;

// ----------------------------------------------------------------- helpers --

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

/** Signs `fields` exactly as the Telegram client does. */
function initData(fields, { botToken = BOT_TOKEN } = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) params.set(key, String(value));
  const dataCheckString = [...params.entries()]
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join("\n");
  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  params.set("hash", hash);
  return params.toString();
}

/** Signs a Login Widget payload: key = SHA-256(bot token), fields sorted. */
function widgetPayload(fields, { botToken = BOT_TOKEN } = {}) {
  const dataCheckString = Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join("\n");
  const secretKey = createHash("sha256").update(botToken).digest();
  return { ...fields, hash: createHmac("sha256", secretKey).update(dataCheckString).digest("hex") };
}

const WIDGET_USER = { id: 555001, first_name: "Betz", username: "betz", auth_date: 0 };

function freshWidgetPayload(overrides = {}) {
  return widgetPayload({ ...WIDGET_USER, auth_date: Math.floor(Date.now() / 1000), ...overrides });
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

function freshInitData(user, overrides = {}) {
  return initData({
    query_id: "AAExampleQuery",
    user: JSON.stringify(user),
    auth_date: nowSeconds(),
    ...overrides
  });
}

const MEMBER = { id: 555001, first_name: "Betz", username: "betz" };

function register(memberId = "betz", memberName = "Betz") {
  registrations = [
    { telegram_user_id: MEMBER.id, telegram_username: "betz", member_id: memberId, member_name: memberName }
  ];
}

/** The `gimt_session=...` pair out of a Set-Cookie header. */
function sessionPair(response) {
  const header = response.getHeader("set-cookie");
  const value = Array.isArray(header) ? header[0] : header;
  assert.ok(value, "expected a Set-Cookie header");
  return value.split(";")[0];
}

// -------------------------------------------------------------------- tests --

test("a signed Telegram payload logs a registered member in", async () => {
  register();
  const response = await call("/api/web/members?auth=login", {
    method: "POST",
    body: { initData: freshInitData(MEMBER) }
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().connected, { member_id: "betz", member_name: "Betz" });
  const header = response.getHeader("set-cookie");
  const raw = Array.isArray(header) ? header[0] : header;
  assert.match(raw, new RegExp(`^${SESSION_COOKIE}=`));
  assert.match(raw, /HttpOnly/);
  assert.match(raw, /Max-Age=43200/);
});

test("the session cookie answers ?auth=me with the same member", async () => {
  register();
  const login = await call("/api/web/members?auth=login", {
    method: "POST",
    body: { initData: freshInitData(MEMBER) }
  });

  const me = await call("/api/web/members?auth=me", { cookie: sessionPair(login) });
  assert.equal(me.statusCode, 200);
  assert.deepEqual(me.json().connected, { member_id: "betz", member_name: "Betz" });
});

test("without a cookie ?auth=me is simply not connected", async () => {
  const me = await call("/api/web/members?auth=me");
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().connected, null);
});

test("a payload signed with another bot token is refused", async () => {
  register();
  const forged = initData(
    { user: JSON.stringify(MEMBER), auth_date: nowSeconds() },
    { botToken: "999999:someone-elses-bot" }
  );
  const response = await call("/api/web/members?auth=login", { method: "POST", body: { initData: forged } });
  assert.equal(response.statusCode, 401);
  assert.equal(response.getHeader("set-cookie"), undefined);
});

test("a payload older than an hour is refused", async () => {
  register();
  const stale = freshInitData(MEMBER, { auth_date: nowSeconds() - 7200 });
  const response = await call("/api/web/members?auth=login", { method: "POST", body: { initData: stale } });
  assert.equal(response.statusCode, 401);
});

test("a Telegram account that is not on the roster is refused", async () => {
  registrations = [];
  const response = await call("/api/web/members?auth=login", {
    method: "POST",
    body: { initData: freshInitData(MEMBER) }
  });
  assert.equal(response.statusCode, 403);
  assert.equal(response.getHeader("set-cookie"), undefined);
});

test("logout clears the cookie", async () => {
  const response = await call("/api/web/members?auth=logout", { method: "POST" });
  assert.equal(response.statusCode, 200);
  const header = response.getHeader("set-cookie");
  const raw = Array.isArray(header) ? header[0] : header;
  assert.match(raw, new RegExp(`^${SESSION_COOKIE}=;`));
  assert.match(raw, /Max-Age=0/);
});

test("the Login Widget signs a browser visitor in", async () => {
  register();
  const response = await call("/api/web/members?auth=widget", { method: "POST", body: freshWidgetPayload() });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().connected, { member_id: "betz", member_name: "Betz" });
  const header = response.getHeader("set-cookie");
  const raw = Array.isArray(header) ? header[0] : header;
  assert.match(raw, new RegExp(`^${SESSION_COOKIE}=`));
  assert.match(raw, /HttpOnly/);
});

test("a widget payload signed with another bot token is refused", async () => {
  register();
  const forged = widgetPayload(
    { ...WIDGET_USER, auth_date: Math.floor(Date.now() / 1000) },
    { botToken: "999999:someone-elses-bot" }
  );
  const response = await call("/api/web/members?auth=widget", { method: "POST", body: forged });
  assert.equal(response.statusCode, 401);
  assert.equal(response.getHeader("set-cookie"), undefined);
});

test("a widget payload older than a day is refused", async () => {
  register();
  const stale = freshWidgetPayload({ auth_date: Math.floor(Date.now() / 1000) - 60 * 60 * 48 });
  const response = await call("/api/web/members?auth=widget", { method: "POST", body: stale });
  assert.equal(response.statusCode, 401);
});

test("a widget login from an account off the roster is refused", async () => {
  registrations = [];
  const response = await call("/api/web/members?auth=widget", { method: "POST", body: freshWidgetPayload() });
  assert.equal(response.statusCode, 403);
});

test("the widget config hands out the bot username, never the token", async () => {
  const response = await call("/api/web/members?auth=widget-config");
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.bot_username, "gimt_team_bot");
  assert.equal(JSON.stringify(body).includes(BOT_TOKEN), false);
});

test("the dashboard renders the Telegram widget in a browser", () => {
  const auth = readFileSync(new URL("../public/app/auth.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /id="telegram-widget-slot"/);
  assert.match(auth, /telegram-widget\.js/);
  assert.match(auth, /data-telegram-login/);
  assert.match(auth, /auth=widget/);
  assert.equal(/client_secret|access_token/i.test(auth), false);
});

test("Google sign-in is gone: no OAuth redirect, no Supabase auth call", async () => {
  authCalls = [];
  const response = await call("/api/web/members?auth=google&next=/pages");
  assert.notEqual(response.statusCode, 302);
  assert.equal(response.getHeader("location"), undefined);
  assert.deepEqual(authCalls, []);

  const callback = await call("/api/web/members?auth=google-callback&code=abc");
  assert.notEqual(callback.statusCode, 302);
  assert.equal(callback.getHeader("location"), undefined);
  assert.deepEqual(authCalls, []);
});

test("the dashboard offers no Google button or Google code path", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const auth = readFileSync(new URL("../public/app/auth.js", import.meta.url), "utf8");
  assert.equal(/google/i.test(html), false);
  assert.equal(/google/i.test(auth), false);
  assert.equal(/auth_error/.test(auth), false);
});

test("the Pages tab is not hidden behind the login any more", () => {
  const main = readFileSync(new URL("../public/app/main.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const pages = readFileSync(new URL("../public/app/pages.js", import.meta.url), "utf8");

  assert.equal(/pagesTab/.test(main), false, "main.js must not hide the Pages tab");
  assert.match(html, /id="pages-tab-btn"/);
  assert.equal(/class="tab-btn hidden"[^>]*id="pages-tab-btn"/.test(html), false);
  assert.equal(/class="home-pages-btn hidden"/.test(html), false);
  // A visitor without a session is told how to sign in instead of seeing a 401.
  assert.match(pages, /Sign in with Telegram from the bot/);
});
