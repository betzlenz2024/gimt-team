// Identity-only Telegram login for the dashboard, in two shapes.
//
// Inside a Telegram Mini App the page receives `Telegram.WebApp.initData` and
// posts it to `?auth=login`. In an ordinary browser it renders Telegram's own
// Login Widget, whose payload goes to `?auth=widget`. Both are signed with the
// bot token and re-verified on the server, so the identity cannot be forged and
// no OAuth client or password ever enters the picture.

import { $ } from "./utils.js";

const AUTH_ENDPOINT = "/api/web/members?auth=";
const TELEGRAM_SDK_URL = "https://telegram.org/js/telegram-web-app.js";
const TELEGRAM_WIDGET_URL = "https://telegram.org/js/telegram-widget.js?22";
/** Name the widget calls back into; it must exist on `window` before it loads. */
const WIDGET_CALLBACK = "__gimtTelegramAuth";

function tg() {
  return window.Telegram?.WebApp;
}

function hasInitData() {
  return Boolean(tg()?.initData);
}

let sdkPromise = null;

/**
 * Load the Telegram WebApp SDK on demand. It used to be a deferred script in the
 * document head, which placed it ahead of the module bundle in document order,
 * so a slow or unreachable telegram.org delayed the entire dashboard. Nothing on
 * the boot path needs it: only Mini App detection and login do.
 */
function loadTelegramSdk() {
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise((resolve) => {
    if (tg()) { resolve(tg()); return; }
    const script = document.createElement("script");
    script.src = TELEGRAM_SDK_URL;
    script.async = true;
    script.addEventListener("load", () => resolve(tg() ?? null));
    script.addEventListener("error", () => resolve(null));
    document.head.appendChild(script);
  });
  return sdkPromise;
}

/**
 * Telegram Web and Desktop hand init data to the iframe from the parent, so it
 * can arrive a moment after the SDK itself loads. Wait briefly for it instead of
 * concluding too early that this is an ordinary browser.
 */
async function waitForInitData(timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!hasInitData()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

async function postAuth(mode, body) {
  const response = await fetch(`${AUTH_ENDPOINT}${mode}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    credentials: "same-origin",
    body: JSON.stringify(body ?? {})
  });
  let payload = {};
  try {
    payload = await response.json();
  } catch (_error) {
    payload = {};
  }
  return { ok: response.ok, status: response.status, payload };
}

let lastIdentity;

function showIdentity(name) {
  const container = $("#telegram-auth");
  const loginBtn = $("#telegram-login-btn");
  const identity = $("#telegram-identity");
  const nameEl = $("#telegram-identity-name");
  if (!container || !identity || !nameEl) return;

  container.classList.remove("hidden");
  container.classList.add("flex");
  loginBtn?.classList.add("hidden");
  slot()?.classList.add("hidden");
  identity.classList.remove("hidden");
  identity.classList.add("inline-flex");
  nameEl.textContent = `✅ Connected as ${name}`;
  emitIdentity(name);
}

function showLogin() {
  const container = $("#telegram-auth");
  const loginBtn = $("#telegram-login-btn");
  const identity = $("#telegram-identity");
  if (!container || !loginBtn || !identity) return;

  container.classList.remove("hidden");
  container.classList.add("flex");
  identity.classList.add("hidden");
  identity.classList.remove("inline-flex");
  loginBtn.classList.remove("hidden");
  emitIdentity(null);
}

/**
 * A browser tab, after a sign-out, or when the Mini App path did not apply:
 * Telegram's widget is the whole login UI there, so the button that only works
 * inside the Mini App stays hidden.
 */
function showBrowserLogin() {
  const container = $("#telegram-auth");
  const loginBtn = $("#telegram-login-btn");
  const identity = $("#telegram-identity");
  if (!container || !loginBtn || !identity) return;

  container.classList.remove("hidden");
  container.classList.add("flex");
  identity.classList.add("hidden");
  identity.classList.remove("inline-flex");
  loginBtn.classList.add("hidden");
  if (widgetMounted) slot()?.classList.remove("hidden");
  emitIdentity(null);
}

function slot() {
  return $("#telegram-widget-slot");
}

let widgetMounted = false;

/**
 * Renders the Telegram Login Widget. The bot's username is not exposed to the
 * frontend anywhere else, so it is asked for. A missing username (no bot token,
 * or telegram.org unreachable) leaves the Mini App button as the fallback.
 */
async function mountWidget() {
  const slotEl = slot();
  if (!slotEl || widgetMounted) return widgetMounted;

  let username = null;
  try {
    const response = await fetch(`${AUTH_ENDPOINT}widget-config`, { headers: { accept: "application/json" }, credentials: "same-origin" });
    const payload = await response.json();
    username = payload?.bot_username ?? null;
  } catch (_error) {
    username = null;
  }

  if (!username) {
    showLogin();
    return false;
  }

  // The widget calls this by name from its iframe.
  window[WIDGET_CALLBACK] = (user) => { onWidgetAuth(user); };

  const script = document.createElement("script");
  script.async = true;
  script.src = TELEGRAM_WIDGET_URL;
  script.setAttribute("data-telegram-login", username);
  script.setAttribute("data-size", "medium");
  script.setAttribute("data-onauth", `${WIDGET_CALLBACK}(user)`);
  // telegram.org unreachable: an empty slot would leave the header with no
  // login UI at all, so fall back to the button that explains the bot route.
  script.addEventListener("error", () => {
    widgetMounted = false;
    slotEl.classList.add("hidden");
    showLogin();
  });
  slotEl.appendChild(script);

  widgetMounted = true;
  showBrowserLogin();
  return true;
}

/** The widget handed back a signed payload: swap it for a session cookie. */
async function onWidgetAuth(user) {
  if (!user) return;
  const { ok, payload } = await postAuth("widget", user);
  if (ok && payload?.connected) {
    showIdentity(payload.connected.member_name);
    return;
  }
  alert(payload?.error || "Telegram login failed. Try again.");
}

/** Subscribers hear about identity changes; `null` means signed out. */
const identityListeners = new Set();

export function onIdentityChange(listener) {
  identityListeners.add(listener);
}

function emitIdentity(name) {
  if (name === lastIdentity) return;
  lastIdentity = name;
  for (const listener of identityListeners) {
    try {
      listener(name);
    } catch (_error) {
      // A failing listener must not break the login flow.
    }
  }
}

/** The connected member's name, or null. */
async function loadSession() {
  try {
    const response = await fetch(`${AUTH_ENDPOINT}me`, { headers: { accept: "application/json" }, credentials: "same-origin" });
    const payload = await response.json();
    if (payload?.connected) return payload.connected.member_name;
  } catch (_error) {
    // Not connected or endpoint unavailable; fall through to the login button.
  }
  return null;
}

async function login() {
  const loginBtn = $("#telegram-login-btn");
  const original = loginBtn?.textContent;
  if (loginBtn) loginBtn.textContent = "Connecting…";

  await loadTelegramSdk();
  if (!(await waitForInitData())) {
    if (loginBtn) loginBtn.textContent = original;
    alert("Open this dashboard from the Telegram bot to sign in.");
    return;
  }

  const initData = tg()?.initData;
  if (!initData) {
    if (loginBtn) loginBtn.textContent = original;
    return;
  }

  const { ok, payload } = await postAuth("login", { initData });
  if (ok && payload?.connected) {
    showIdentity(payload.connected.member_name);
    return;
  }

  if (loginBtn) loginBtn.textContent = original;
  alert(payload?.error || "Telegram login failed. Open the dashboard from the bot and try again.");
}

async function logout() {
  await postAuth("logout");
  if (widgetMounted) showBrowserLogin();
  else showLogin();
}

export async function initAuth() {
  const container = $("#telegram-auth");
  if (!container) return;

  $("#telegram-login-btn")?.addEventListener("click", login);
  $("#telegram-logout-btn")?.addEventListener("click", logout);

  const name = await loadSession();
  if (name) {
    showIdentity(name);
    return;
  }

  // No session yet. The SDK is loaded on demand, so wait for it and for the
  // init data the Telegram client hands the iframe before deciding whether this
  // is a Mini App. In a plain browser, render the Login Widget instead.
  await loadTelegramSdk();
  if (await waitForInitData()) {
    showLogin();
    return;
  }
  await mountWidget();
}
