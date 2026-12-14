# Working Management Telegram Bot

A Vercel-ready Telegram attendance bot for the team's UTC schedule. The bot is buttons-first: team members use inline Telegram buttons for registration, Time In, Time Out, activity logs, excuses, absences, shift swaps, and dashboard refreshes.

Alongside the bot, the same Vercel deployment serves a read-only dashboard at the deployment root (`https://YOUR-VERCEL-DOMAIN.vercel.app/`) with three tabs:

- **Activity History** — sortable spreadsheet view of `activity_logs` (Time In, Time Out, Proof Submitted, Excuse, Absent, Shift Swap, etc.) with member + action filters and a search box.
- **Stats** — group message stats per member (`group_message_stats`) with date-range filters and totals.
- **Proof of Work** — saved weekly/monthly report summaries plus the full content of every proof-of-work submission (`proof_of_work_submissions`).

The dashboard is public read-only; all attendance actions (Time In, Time Out, Proof of Work, Excuse, Absent, Shift Swap) continue to be performed in the Telegram bot itself.

### Opening the dashboard from the bot (Mini App)

When `PUBLIC_BASE_URL` is set, the bot's DM dashboard keyboard gains an **🌐 Open Dashboard** row. It is a `web_app` button, so the dashboard opens inside Telegram as a Mini App instead of in an external browser.

Telegram only allows `web_app` buttons in **private chats**, so the row is added to the DM keyboard only. Group keyboards (`groupTimeInKeyboard`, `groupTimeOutKeyboard`, `groupProofOfWorkKeyboard`) never carry it; every `dashboardKeyboard()` call site is a DM.

For the Mini App to open on Telegram Web and Desktop, the domain must be registered with BotFather: `/setdomain` → your deployment host (for example `gimtteam.vercel.app`). Mobile works without it. The same registration is what makes the browser login widget accept the site, so it is set once for both.

### Telegram login (identity only)

Telegram is the only way in: no second identity provider, no password, no OAuth client to publish. There are two entry points, and both end at the same signed session cookie.

**Inside the Mini App.** The header shows a **Log in with Telegram** button when the page is opened from a bot button that uses `web_app`. Clicking it sends `initData` to `/api/web/members?auth=login`, which:

1. verifies the payload against the bot token with HMAC-SHA-256 (`secret_key = HMAC_SHA256(bot_token, "WebAppData")`),
2. rejects payloads older than one hour (replay protection),
3. requires the Telegram user to be a registered team member (`team_registrations`), and
4. sets an `HttpOnly` signed session cookie (`gimt_session`, 12 hours).

**In a normal browser.** Nothing is typed: `auth.js` renders Telegram's own **Login Widget** in the header. `GET /api/web/members?auth=widget-config` reports the bot's `@username` (fetched once per instance through `getMe` and cached, so the token never reaches the page); the widget then hands its signed payload to the page, which posts it to `POST /api/web/members?auth=widget`. That payload is keyed with `SHA-256(bot_token)` instead of the Mini App's key, carries flat fields instead of a `user` JSON blob, and stays valid for a day. The roster check and the cookie are identical in both flows.

The cookie is `SameSite=None; Secure` on HTTPS hosts. Telegram Web and Desktop render the Mini App inside a cross-site iframe, and a `Lax` cookie is not sent there, so login would appear to succeed and every later call would return 401. Because a `None` cookie also travels on cross-site requests, mutating calls (anything but GET/HEAD/OPTIONS) are refused with 403 when their `Origin` does not match the request host.

`GET /api/web/members?auth=me` returns the connected member, and `POST /api/web/members?auth=logout` clears the cookie. Everything is served from the existing members function, so Vercel stays at 12 functions.

This is **identity only**: it proves which member is viewing the dashboard. It does not change the public read access of the data, and it is not a substitute for protecting the dashboard.

Optional: set `SESSION_SECRET` to sign the session cookie with a key other than the bot token. If it is unset, the bot token is used.

## Team schedule

| Member | UTC Shift | Local timezone |
| --- | --- | --- |
| Betz | 00:00–05:00 UTC | Asia/Manila |
| Omar | 05:00–10:00 UTC | Africa/Lagos |
| Moh | 10:00–15:00 UTC | Africa/Lagos |
| Pablo | 15:00–20:00 UTC | America/Argentina/Buenos_Aires |
| Dany | 20:00–01:00 UTC | America/Bogota |

Dany's shift crosses midnight, so the timekeeping logic treats the UTC end time as the next day.

## Vercel environment variables

```env
TELEGRAM_BOT_TOKEN=
TELEGRAM_WEBHOOK_SECRET=
SUPABASE_URL=
SUPABASE_SERVICE_ROLE_KEY=
CRON_SECRET=
# Optional. Deployment base URL. Enables the bot's "Open Dashboard" Mini App button
# and the shareable profile links. Falls back to CRON_BASE_URL when unset.
PUBLIC_BASE_URL=
# Optional primary group notifications
TEAM_GROUP_CHAT_ID=
# Optional public stats allowlist for multiple Telegram groups (comma- or space-separated)
TEAM_STATS_GROUP_CHAT_IDS=
# Optional support flow switch: old or ai
SUPPORT_MODE=old
# Optional spam reporting switch: on (default) or off
SPAM_REPORTS_ENABLED=on
# Optional timekeeping-cron watchdog: minutes without a successful run before /api/cron/health reports stale
CRON_STALE_AFTER_MINUTES=45
# Optional timekeeping-cron watchdog: minimum hours between repeated stale alerts
CRON_STALE_REALERT_HOURS=6
# Optional object storage backend for photo attachments: supabase (default) or r2
STORAGE_DRIVER=supabase
# Required only when STORAGE_DRIVER=r2 (Cloudflare R2, S3-compatible)
R2_ACCOUNT_ID=
R2_BUCKET=
R2_ACCESS_KEY_ID=
R2_SECRET_ACCESS_KEY=
R2_PUBLIC_BASE_URL=
# Optional report assistant (Pages tab): OpenAI-compatible key, model and endpoint.
OPENAI_API_KEY=
AI_MODEL=
AI_BASE_URL=
# Optional comma-separated member ids allowed to use the assistant (default: betz)
AI_ASSISTANT_ADMINS=betz
```

`SUPABASE_ANON_KEY` is supported only as a fallback, but `SUPABASE_SERVICE_ROLE_KEY` is recommended because the bot runs server-side and performs trusted writes.

No Telegram personal chat ID environment variable is required. The bot saves each user's personal `telegram_chat_id` automatically when they open the bot and register.

`TEAM_GROUP_CHAT_ID` is optional. Set it to your primary Telegram group chat ID if you want the bot to also post team-wide 1-hour and 10-minute pre-shift, shift-start, late-alert, Time Out reminder, missing-Time-Out, and blocked-early-attendance warnings in that group. With this variable set, the primary group also receives a live broadcast each time someone uses the bot's private DM buttons for Time In, Time Out, Proof of Work submission, Excuse, Absent, or Shift Swap — so reminders are not the only messages the group sees.

`TEAM_STATS_GROUP_CHAT_IDS` is optional and controls public message-stat tracking when the bot is present in multiple Telegram groups. Set it to comma- or space-separated chat IDs, for example `TEAM_STATS_GROUP_CHAT_IDS=-1001111111111,-1002222222222`. When this env var is set, only those groups are counted in `group_message_stats` and shown on the dashboard. It also enables a public welcome message when a non-bot user joins one of those configured groups. When it is not set, the bot keeps the previous permissive behavior and counts registered-member messages from any group where the bot receives messages, but does not send automatic welcomes.

Changing `TEAM_GROUP_CHAT_ID` or adding IDs to `TEAM_STATS_GROUP_CHAT_IDS` does not reset Time In, Time Out, Activity History, or Proof of Work submissions. Those records stay member-based; only public message stats are separated by Telegram group chat ID.

If `TEAM_GROUP_CHAT_ID` is not set or its value is wrong, the bot also keeps a stored fallback chat ID in `public.app_settings` (key `team_group_chat_id`). The fallback is populated silently the first time the bot is added to a group (via the `my_chat_member` event) or, when no primary env var is set, the first time a registered member sends any message in a counted group. When `sendTeamGroupMessage` cannot post to the env-var chat (or no env var is set), it transparently retries against the stored fallback and logs a clear warning telling the operator which value to put in Vercel.

## Supabase setup

Run the SQL in [`supabase/schema.sql`](supabase/schema.sql) in your Supabase SQL editor before deploying. The script is idempotent (`create table if not exists`), so it is safe to re-run when new tables or indexes are added.

When upgrading an existing deployment, re-running `supabase/schema.sql` will add the `public.group_action_messages` table that tracks team-group prompt and ack message IDs so old prompts can be cleaned up automatically. It will also add `public.telegram_groups`, which stores each tracked Telegram group's actual title so the web dashboard can show names such as GIMT, GoodDollar, or Support instead of only numeric chat IDs.

Re-run `supabase/schema.sql` after deploying the support-ticket workflow as well. It adds `public.support_tickets`, `public.support_ticket_messages`, and `public.support_ticket_events`; these tables are separate from `activity_logs`, `time_logs`, `proof_of_work_submissions`, and `group_message_stats`.

Re-run `supabase/schema.sql` again to enable member bio-link profiles. It adds `public.member_profiles` (one row per member with `headline`, `bio`, `avatar`, and a JSONB `links` array). The statement is `create table if not exists`, so re-running the whole file is safe.

## Member bio-link profiles

Each team member gets a public bio-link page: photo, headline, short bio, and an unlimited stack of links. Members edit it from the bot's **👤 My Profile** button (set/update photo, edit headline, edit bio, add link, remove link, view public link). The dashboard shows the same content — a **Team Directory** of profile cards on Home and a bio-link hero at the top of each member page, with anchor chips to jump between tickets, proof, activity, and group messages.

Profile photos upload through the same storage abstraction, into the `member-profile-avatars` logical bucket (Supabase bucket or R2 key prefix, depending on `STORAGE_DRIVER`).

The dashboard reads a member's profile through the existing `/api/web/members` endpoint by passing `?member_id=<id>`, which returns `{ profile }` instead of the member list. Reusing that function keeps the project within Vercel Hobby's 12-function limit.

## Object storage (photo attachments)

Proof-of-work and support-ticket photos are stored through a small storage abstraction (`src/lib/storage.ts`) so the backend can be swapped without touching the bot code. `STORAGE_DRIVER` selects it:

- `supabase` (default) — objects go to Supabase Storage buckets (`proof-of-work-attachments`, `support-ticket-attachments`). No extra setup beyond `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`.
- `r2` — objects go to Cloudflare R2 (S3-compatible). The logical buckets are mapped to key prefixes inside the single `R2_BUCKET`, and public URLs are served from `R2_PUBLIC_BASE_URL`.

### Enabling R2

1. Create an R2 bucket in the Cloudflare dashboard and note the account ID.
2. Create an R2 API token (Access Key ID + Secret Access Key) with object read/write on that bucket.
3. Make the bucket publicly readable: either enable the `r2.dev` public bucket URL or attach a custom domain. Use that as `R2_PUBLIC_BASE_URL`.
4. Set `STORAGE_DRIVER=r2` plus `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `R2_PUBLIC_BASE_URL` in Vercel (and Netlify if you use it).

Requests are signed with AWS Signature V4 in `src/lib/sigv4.ts` using WebCrypto, so no runtime dependency is added. Switching the driver only affects new uploads; existing attachments keep working because each record stores its own absolute `url`.

## Telegram setup

After deployment, set the Telegram webhook:

```bash
curl -X POST "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://YOUR-VERCEL-DOMAIN.vercel.app/api/telegram/webhook","secret_token":"YOUR_TELEGRAM_WEBHOOK_SECRET","allowed_updates":["message","callback_query","my_chat_member","chat_member"]}'
```

Include `chat_member` in `allowed_updates`. The bot welcomes new group members from the `chat_member` join event, which is the reliable join signal; the `new_chat_members` service message that arrives under `message` is a fallback because admin/captcha bots (Group Help, Shieldy) often delete it before Telegram delivers it. The bot must be an administrator in the group to receive `chat_member`.

You do not have to run `setWebhook` by hand to fix this: on the next incoming update (or when the diagnostics URL below is opened) the bot checks its webhook and, if `chat_member` is missing from `allowed_updates`, re-registers the existing webhook URL with it added. The diagnostics endpoint reports `telegram.webhook.chat_member_subscribed` and, per configured group, `telegram.stats_groups[].bot_status` with `receives_join_updates`, so you can confirm both the subscription and that the bot is an admin where members join.

If Telegram says `Webhook is already set` but the bot still does not reply, first open the deployed webhook endpoint in a browser:

```text
https://YOUR-VERCEL-DOMAIN.vercel.app/api/telegram/webhook
```

It should return JSON showing that the endpoint is deployed and which required environment variables are present. For detailed Telegram diagnostics, pass either `TELEGRAM_WEBHOOK_SECRET` or `CRON_SECRET` as `?secret=`:

```text
https://YOUR-VERCEL-DOMAIN.vercel.app/api/telegram/webhook?secret=YOUR_TELEGRAM_WEBHOOK_SECRET
```

Check the returned `telegram.webhook.last_error_message` and `telegram.webhook.pending_update_count`. A common cause of a silent bot is a secret mismatch: if `TELEGRAM_WEBHOOK_SECRET` is configured in the deployment, the `setWebhook` call must include the exact same value as `secret_token`; otherwise this app will reject Telegram's POST requests with `401 Unauthorized`.


### Netlify dashboard API routes

On Vercel, files under [`api/`](api) become serverless routes automatically. Netlify does not serve Vercel-style `api/` files directly, so this repository includes [`netlify.toml`](netlify.toml) redirects plus thin wrappers under [`netlify/functions/`](netlify/functions) that forward Netlify Function events to the same API handlers used by Vercel.

If the dashboard loads on Netlify but a table shows an error such as `Failed to load: /api/web/activity?limit=200 → 404`, the static files deployed but the Netlify functions/redirects were not included in that deploy.

Netlify fix checklist:

1. Set the Netlify site base directory to the repository root, not `public/`.
2. Let Netlify use this repo's `netlify.toml`; it sets `publish = "public"` and `functions = "netlify/functions"`.
3. Add the same environment variables in Netlify that you use in Vercel (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, Telegram secrets, and optional group/cron variables).
4. Redeploy the latest commit, then open `https://YOUR-NETLIFY-SITE.netlify.app/api/web/activity?limit=1`; it should return JSON.

## Bot workflow

1. User sends `/start`.
2. Bot saves Telegram user/chat metadata and asks the user to select their name using buttons.
3. User sees the dashboard with UTC and local shift time.
4. User taps buttons for Time In, Time Out, Activity, Excuse, Absent, Shift Swap, Submit Proof, or Refresh.
5. Vercel cron routes send private shift reminders using the saved personal chat IDs, including 1-hour and 10-minute Time In reminders, a shift-start reminder, a 1-hour proof-of-work reminder, a 10-minute Time Out reminder, a shift-end reminder, and missing-Time-Out alerts. Time In and Time Out are gated in both DMs and group action buttons: Time In opens at the scheduled start and closes at the scheduled end, and Time Out opens at the scheduled end, preventing early or post-shift attendance records. When `TEAM_GROUP_CHAT_ID` is configured, blocked DM attempts also post a team-wide warning. Once a member’s shift is active, the bot also sends each member a one-time private shift-greeting nudge with a suggested intro message to post in the groups, so everyone knows who’s on support that day. It also posts a public "assistant today" intro in every group listed in `TEAM_STATS_GROUP_CHAT_IDS` — mentioning the on-duty member by `@username` (or a clickable name link when no username is registered) so the community knows who can help them with GoodDollar, face verification, swap, bridge,and more. The intro is deduplicated per group per member per day via `cron_events` (`support_intro:{chatId}:{memberId}:{workDateUtc}`), so it is sent at most once per shift even if the cron reruns. Proof-of-work reminders are sent only while the member has an active Time In and has not timed out, but proof submission remains available after scheduled Time Out and is marked Late when submitted late.
6. When `TEAM_GROUP_CHAT_ID` is configured, the bot also broadcasts each completed DM action (Time In, Time Out, Proof of Work, Excuse, Absent, Shift Swap requests and responses) to the team group so everyone can see attendance status in real time.
7. Group prompts with "Time In Now", "Time Out Now", or "Submit Proof of Work" buttons are tracked by `public.group_action_messages`. As soon as the assigned member completes the action (from either the DM dashboard or the group button), the bot automatically deletes the stale prompts in the group and posts a single unified success summary. The success summary is short-lived: every 5 minutes the timekeeping cron sweeps and removes acknowledgements older than 5 minutes so the group stays uncluttered.
8. When a member who is not the scheduled owner taps a group action button, the bot replies with a Telegram callback alert popup (visible only to that user) instead of posting a noisy "Only X can press this button." line to the group.

The primary UX is buttons. `/start`, `/menu`, and `/help` are kept only as fallback commands to reopen the dashboard.

## Community concerns daily summary

The dashboard includes a **Community Concerns** tab that shows a dated summary of user questions grouped by the existing support categories. Each generated record includes the UTC date, total questions, open and resolved counts, moderator-review count, the main concern categories, and sanitized example summaries. Sensitive wallet credentials, wallet addresses, email addresses, and phone numbers are redacted from examples.

The summary is generated by a separate protected endpoint so it does not change the Time In/Time Out scheduler:

```text
GET https://<your-deployment>/api/cron/daily-report?community=1&secret=<CRON_SECRET>
```

Run this endpoint once per day from an external scheduler after the UTC day has enough data, for example at `23:55 UTC`. The endpoint stores the dated record in `activity_logs` with action `COMMUNITY_CONCERNS_DAILY_SUMMARY`; repeat calls for the same UTC date are skipped safely.

The dashboard reads the stored history through the existing `/api/web/activity` endpoint, filtered by action `COMMUNITY_CONCERNS_DAILY_SUMMARY`. This reuse keeps the project within Vercel Hobby's 12-function limit.

The existing 5-minute scheduler remains responsible only for `/api/cron/timekeeping` and the attendance reminders.

## Weekly and monthly Proof of Work reports

The Proof of Work dashboard includes an archive of weekly updates and monthly recaps. Open the dashboard with `?reports=1` to go directly to the Proof of Work tab; the normal welcome-to-member-review flow remains unchanged. Weekly periods are Monday through Sunday in `Asia/Manila`, grouped by each proof's `submitted_at_utc` converted to Manila time. The original `work_date_utc`, proof text, links, and image attachments remain visible when a report is expanded.

Use your external scheduler for the Proof of Work archive; these report calls are not scheduled in `vercel.json`. Call the existing protected endpoint at **11:05 PM Asia/Manila every Sunday** with `?report=weekly`, and at **12:05 AM Asia/Manila on the first day of each month** with `?report=monthly`. The weekly endpoint includes the Monday–Sunday Manila week that is closing; if a delayed request arrives just after midnight Monday, it still resolves to that completed week. The monthly recap covers the previous calendar month. Monthly weeks follow Monday–Sunday calendar weeks and are clipped to the month, so a month can contain partial weeks and up to six week buckets.

Example schedule targets (replace the deployment host):

```text
https://YOUR-VERCEL-DOMAIN.vercel.app/api/cron/daily-report?report=weekly
https://YOUR-VERCEL-DOMAIN.vercel.app/api/cron/daily-report?report=monthly
```

Configure the scheduler with `Authorization: Bearer <CRON_SECRET>` and set the same `CRON_SECRET` in the deployment. If your scheduler cannot send headers, append `&secret=<CRON_SECRET>` to each URL instead. Repeated calls are safe: each completed week/month is deduplicated through the existing `cron_events` key.

Reports are deterministic summaries of saved records: submission totals, members with submissions, late counts, and week-by-week totals. The original submissions are shown below the aggregate; no AI summary is generated. Snapshots are stored in `activity_logs` and deduplicated with the existing unique `cron_events` key. This reuses the current cron and proof-submission API routes; no new Vercel function or SQL table is required.

## Web dashboard

The dashboard lives in the [`public/`](public) folder and is served as a static site at the deployment root URL. It calls these read-only JSON endpoints under [`api/web/`](api/web):

| Endpoint | Purpose |
| --- | --- |
| `GET /api/web/members` | Static team roster + registration state (used to populate the member filter). |
| `GET /api/web/members?auth=me` | The signed-in member, or `connected: null`. |
| `GET /api/web/members?auth=widget-config` | The bot's `@username` for the login widget. |
| `POST /api/web/members?auth=widget` | Verifies a login-widget payload and sets the session cookie. |
| `GET /api/web/members?resource=pages&action=…` | Hierarchical pages API. See [Hierarchical pages](#hierarchical-pages). |
| `GET /api/web/activity?member_id=&action=&limit=` | Paginated `activity_logs` rows, newest first. |
| `GET /api/web/group-stats?member_id=&telegram_chat_id=&from=&to=&limit=` | `group_message_stats` rows enriched with Telegram group names, group list, per-member totals, and per-group totals. |
| `GET /api/web/proof-submissions?member_id=&from=&to=&limit=` | `proof_of_work_submissions` rows, newest first. |

`/privacy.html` and `/terms.html` are static pages linked from the dashboard footer. They describe what the dashboard stores, the session cookie and how to have records removed.

The dashboard is mostly read-only and public. The exception is login
(`?auth=me|login|logout|widget|widget-config`) and the pages API: the list needs a signed session
cookie, and the pages API additionally limits edits to the page's creator. The
Pages tab stays visible without a session and says how to sign in, so the feature
never looks missing. Anything else sensitive should
stay in Supabase row-level security or be omitted from these endpoints.

The frontend is a plain ES-module SPA. `public/index.html` loads `public/styles.css`, `public/tailwind.css` and `public/app/main.js`; the rest of the UI lives in small modules under [`public/app/`](public/app) (state, shared utils, and one module per dashboard section).

Tailwind is compiled to [`public/tailwind.css`](public/tailwind.css) at build time and committed, so the site still deploys as static files with no build step on the host. This replaces the `cdn.tailwindcss.com` runtime compiler, which shipped ~400 KB of JavaScript, cost an extra redirect, and blocked first paint. The compiled sheet is ~22 KB (~5 KB gzipped).

Run `npm run build:css` after adding a Tailwind class to `public/index.html` or `public/app/**`. The [stylesheet workflow](.github/workflows/stylesheet.yml) rebuilds it on every push and pull request and fails if the committed file is stale.

## Hierarchical pages

A Notion-style tree of pages and nested subpages, for team members who are
signed in with the Telegram Mini App. Open it with the **📄 Open Pages** button
in the home directory; the Pages tab in the top bar shows the same view in the
dashboard archive. Both only appear once the member is authenticated.

- **Hierarchy.** A page has an optional parent (`pages.parent_id`), so a main
  page can hold any number of nested subpages. The sidebar shows the whole tree
  and a **New page** button creates a top-level page.
- **Visibility (Option B).** Every signed-in member sees every page in the
  sidebar. Only the member who created a page can rename, edit, move or delete
  it; the API rejects anyone else with `403`.
- **Unlisted share links.** Each page gets a 32-character random `share_token`
  at creation. `/?page=<token>` opens that one page read-only with no login, and
  it is never listed anywhere else. A page is therefore unlisted: it is only
  reachable by whoever holds the link. A share link is also **standalone**: the
  dashboard chrome (brand bar, Telegram login, nav tabs, Refresh, footer) is
  hidden, so a visitor who holds only the link sees the page content and nothing
  else.
- **One guest URL by page ID.** The page ID `8d0e424b-36de-4ea9-a0d3-b8a86c04761a`
  is explicitly allowlisted at the API for `GET` read-only access through
  `/pages/<id>`. Other page IDs remain private and use the authenticated editor.
- **Moving around a shared page.** A shared page has no sidebar, so its own
  links are the only way around it. A `subpage` block opens the child page, and
  a trail above the title — `Parent › Child` — is clickable, so a reader can
  step back up. A **← Back** control appears once the reader has moved and
  returns to the page they came from. Each step is pushed onto browser history
  with its own `?page=<token>` URL, so the device back gesture and a refresh
  keep the reader in place instead of dropping them out of the page. Every
  ancestor's share token is sent with the page, so the trail can always be
  walked back to the page the visitor was given.
- **Blocks and toggle headings.** The page body is a JSON array of blocks
  (`paragraph`, `heading`, `toggle`, `subpage`, `image`, `table`). A `toggle`
  owns the blocks nested beneath it and collapses on click. Plain text is the
  default: just type a caption or description into any line. The slash menu is
  optional — it only opens when a line starts with `/`. `/heading` turns a line
  into a toggle heading, `/h1`–`/h3` make plain headings, `/page` creates a
  nested subpage and links it into the body, `/image` uploads a picture, and
  `/table` drops in a grid. Creating a subpage takes you straight to it with its
  title selected, so you can name it right away; whatever title you give it is
  what the parent's block shows, and the same holds for every page created this
  way.
- **Tables.** `/table` on an empty line replaces it with a two-by-two grid for
  metrics and figures. Every cell is a plain text field; the toolbar adds a row
  or a column, toggles the first row as a header, or deletes the table. The grid
  is stored rectangular (ragged rows are padded) and bounded to 100 rows by 20
  columns of 500-character cells, so a crafted payload cannot blow up a page.
- **Images.** `/image` on an empty line opens the device file picker and drops
  the picture into the body, so a tutorial page can read "step 1: open the
  website and click signup" above the screenshot. Each image block carries an
  optional caption under it (small text), a size — **small**, **medium**,
  **large** or **full** width — and an alignment — **left**, **center** or
  **right**. The toolbar on the image offers **Replace** and **✕** (delete).
  Uploads are downscaled in the browser and stored in the `page-images` bucket
  through the same storage driver as proof-of-work photos, so the image stays
  put across refreshes and can be opened from a share link.
- **Content protection on published pages.** A published page (the standalone
  shared view, `/?page=<token>`) is locked down by default: text selection, copy
  and cut, the right-click menu and dragging are all cancelled, and the whole
  card is marked `data-content-protected` so every block — paragraphs, headings,
  tables, lists, images, captions — is covered at once. There is **no toggle**;
  it is part of how a published page renders, so existing and newly published
  pages get it alike. Protection is deliberately scoped to published content:
  the editor and the creation UI are never marked, so a creator keeps full
  selection, copy, paste and drag, and links and controls inside a page (the
  **← Back** control, subpage links, breadcrumbs) keep working. It is a
  deterrent, not a guarantee: it does not defeat screenshots, OCR, View Source,
  devtools, JavaScript being disabled, or a direct request to the page API.
  The module lives in
  [`public/app/content-protection.js`](public/app/content-protection.js).

### Pages API

All routes are served by `api/web/members.ts` under
`?resource=pages&action=…`, reusing the existing function so the project stays
within Vercel Hobby's 12-function limit.

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET ?resource=pages&action=shared&token=<token>` | none | One page by share token, plus its breadcrumb. |
| `GET ?resource=pages&action=public-id&id=<id>` | none | The single explicitly allowlisted guest page; read-only. |
| `GET ?resource=pages&action=list` | session | Every page (flat list) and the nested tree. |
| `GET ?resource=pages&action=get&id=<id>` | session | A single page. |
| `POST ?resource=pages&action=create` | session | Create a page or subpage. Body: `{ parentId, title, content }`. |
| `POST ?resource=pages&action=update&id=<id>` | creator | Rename, save content, or move a page. Body: `{ title?, content?, parentId? }`. |
| `POST ?resource=pages&action=delete&id=<id>` | creator | Delete a page; subpages cascade. |
| `POST ?resource=pages&action=upload-image&id=<id>` | creator | Store a page image. Body: `{ data }` (base64, optional data-URL prefix). Returns `{ image: { url, bucket, path } }`. |

The handler sanitises every incoming block tree (known types only, bounded depth
and length, and an image `url` must be plain `http(s)` — a `javascript:` or
`data:` payload is dropped; a table is clamped to 100×20 cells of 500 characters
and padded rectangular) and refuses to move a page inside its own descendant.

### Image uploads

`src/lib/page-images.ts` keeps the upload rules in one place. The API sniffs the
real format from the file's leading bytes (JPEG, PNG, GIF or WebP) rather than
trusting a declared content type, caps the decoded image at 3 MB, and writes it
to the `page-images` bucket under `<member>/<page>/<random>.<ext>` via
`getStorage()` — the same Supabase Storage / R2 driver the bot uses for proof
photos. Uploading to a page you did not create is rejected with `403`, matching
the edit rule for the body.

The browser downscales to a 1600 px longest edge before sending, so a phone
photo fits inside Vercel's request limit without the member doing anything.

### Report assistant (AI drafts)

An admin can describe a report in plain language and get page blocks back:

```
Write my report for week 4 of November.
Handled 40 support ticket conversations.
2 faucet-ban reports still waiting on the team.
```

The assistant picks the page from the instruction: name a page that already
exists ("do my report for week 4 of November") and it writes there; ask for a new
one ("create a week 4 report under Monthly reports") and it creates it under the
parent you named. The **Write into** picker overrides that when you want to be
explicit — "Auto" leaves the choice to the instruction.

A page the instruction names but that is not open gets a **second pass**: the
model is shown that page's blocks and asked again, so it can patch lines it could
not see and cannot replace a page blind.

The model only ever sees one page's blocks at a time, so "do this week's report
like last week's" is handled by a **reference page**: the page open in the panel,
when it is not the page being written, is appended read-only —

```
Reference page (read-only — copy the shape, never the figures): December 2026 / Week 4
[id=…] H2: Week 4 Report
[id=…] TABLE 3x2: Metric | Value; Claims | 6710; Tickets | 40
```

It carries block ids, but they are not on the page being written: an operation
that names one is dropped like any other unknown id, and a patch made only of
them is refused. The preview says where the shape came from, and a page owned by
someone else is never used as a reference.

The assistant opens from a **✨ Assistant** toggle on the Pages tab: a full-screen
sheet on a phone, a centred column on a desktop. `Esc`, the ✕, the backdrop and
the phone's back gesture all close it without losing the session.

It is a conversation, not a one-shot command. Every message is answered in
`reply`, and the last twelve turns are replayed as context, so "change the 40 to
55" refers to the draft above it. A turn that only talks stores nothing; a turn
that proposes page content returns a draft, which is still written only after
**Proceed**.

It is also given the whole page tree — every title, the blocks on that page, and
the blocks written under it including its subpages — so *"which months still
have no report?"* is answered from the tree instead of coming back as a question.
A month that holds only week pages is marked "no text of its own, 12 blocks
including subpages": the weeks count, so the month is not reported as missing.
Only a page marked "empty", or "nothing written anywhere", is actually blank.

It can also edit what is already on a page. If the instruction changes specific
lines, the draft is a **patch**: a list of `update`, `delete` and `insert_after`
operations against block ids from the page it was shown, previewed as
before/after lines. Otherwise the draft replaces the page or appends a section to
it. A patch needs the page's block ids, which is why a named page that is not
open is loaded first — a patch is never guessed at.

It is **two-step by design**:

1. `POST ?resource=ai&action=draft` — the model's blocks are stored in
   `public.ai_drafts` and returned only as a preview.
2. `POST ?resource=ai&action=apply` — the body carries the **draft id and
   nothing else**. The server reads the blocks back from the row, so the content
   that gets written is exactly the content that was previewed; a browser cannot
   swap in different blocks between the two calls.

Other rules worth knowing:

- **Admins only.** `AI_ASSISTANT_ADMINS` is a comma-separated member-id list
  (default `betz`). Everyone else gets `403`, and the panel stays hidden.
- **Creator only.** A draft can only target a page the same member created. That
  is checked when the draft is made (before the model call) and again on apply,
  so a page that changes owner in between is still protected.
- **Single use, one hour.** `expires_at` is `AI_DRAFT_TTL_SECONDS` ahead;
  applying twice returns `409`, an expired draft returns `410`.
- **Patches cannot hit a moved page.** A `patch` draft records the page's
  `updated_at`; if the page is saved in between, apply returns `409` and a fresh
  draft is needed, because the block ids it edits may now point somewhere else.
  An operation naming a block that is not on the page is dropped from the
  preview with a warning rather than guessed at.
- **Figures are checked both ways.** Every number in the draft must already
  appear in the instruction or on the page, or it is flagged as invented. And
  every figure the moderator typed must appear in a draft that is meant to be the
  whole page, or it is flagged as dropped — a report that quietly leaves out
  "49 participants" reads as complete and is not. Figures written as words
  ("forty", "two") count, query strings in a reference link count, and the digits
  inside a contract address do not.
- **A cut-off reply is an error.** If the model hits its output limit the request
  fails with a message asking for fewer sections, rather than storing half a
  report that looks finished.
- **Missing detail is asked for, not guessed.** If the model needs a figure it
  does not have, it returns questions and no draft is stored.
- **Output goes through the same sanitiser** as a manual save
  (`sanitizeBlocks`), so an oversized table or a bad block is dropped exactly as
  it would be from the editor.

Set `OPENAI_API_KEY` to turn it on (`AI_MODEL` defaults to `gpt-4o-mini`, and
`AI_BASE_URL` overrides the endpoint for a compatible provider). Without a key
the endpoint answers `503` and the sheet says it is not configured.

### Weekly reports

A weekly report follows one fixed template: a level-1 title, a level-2 period
line taken from the page being written into, then the ten numbered sections
(Moderation & Community Health, User Support & Onboarding, Recurring Issues,
Community & Ecosystem Support, Metrics, Key Outcomes, Next Week Focus Areas,
Challenges, Additional Notes, Overall Contribution). The period comes from the
page, so a report written into "Week 1: December 1–7" is never titled November.

Body text is Markdown — bullets, bold labels, links — because the published page
renders it. Headings stay heading blocks so the outline and the tree still work.

### Where a report goes

The model addresses a month and a week by title:

```json
"targetPath": ["December 2026", "Week 1: December 1–7"]
```

Existing titles are reused (matched case-insensitively under the right parent),
and the parts that do not exist yet are created on the way down, so a month page
and its week page appear without anyone making them by hand.

Nothing is written until **Proceed** is pressed. The report stays in the
conversation as a draft, and the page changes only on that click:

| Case | What happens |
|---|---|
| New page, or a page that is still empty | Preview, then **Proceed** |
| Replacing or patching a page that has content | Preview, then **Proceed** |
| Any warning (a figure that cannot be traced) | Preview, then **Proceed** |

**Copy as text** takes the same draft as Markdown, so it can be pasted into the
editor instead of applied.

"ilagay mo ito sa week 1 ng december" moves the report the assistant just wrote:
the draft goes back to the model in full (up to 60,000 characters) and it is
sent again as blocks for the named page.

Week numbers, dates and clock times are not treated as report figures, so
"week 4 of november" is no longer demanded back from the draft as a metric.
Neither are the section numbers of the template ("1. Moderation & Community
Health") or written dates ("November 24–30", "november 15 to 21").

### What the assistant reads before writing

A weekly report is written with the report before it in front of it: the week
before under the same month, or the last week of the month before when this is
week 1. That page is a **shape**, not a source — the sections, how deep each one
goes and the wording of the metric definitions come from it, while every figure
still has to come from the instruction. A copied number is caught by the
unverified-figure check and blocks the automatic save.

Three rules keep the result from coming out thin:

| Rule | What it prevents |
|---|---|
| Every link in the instruction appears as `[text](url)` in its section | The support, vault and contract links silently dropped |
| Section 5 holds the metrics table and a "Metric Definitions" list | Numbers scattered into sections 1–4 |
| Each section develops supplied facts with relevant explanation | A report with ten headings but only a sentence or fragment under each |
| Previous week's Section 7 is supplied as continuity context | Ignoring earlier priorities or claiming a plan was completed without evidence |
| Informational questions are answered without proposing content | "Can you read November Week 4?" unexpectedly creating a report |

After generation, the server checks for sections that are present but very short,
as well as sections that are missing. It asks the model to replace only those
sections, then merges them without duplicating headings. Explicit no-activity
statements are kept concise rather than padded. A pending preview is described
as a draft until the moderator applies it; the UI separately marks applied
drafts as applied.

A page the moderator opened and named explicitly still wins over the previous
report: that choice is deliberate.

A month whose weeks are **blocks inside one page** has no week pages at all, so
that month page — and, for the first week, the page of the month before — is the
shape instead. That is the common tree here: one page per month, the weekly
reports written inside it.

The open page is only a shape when it belongs to the month being written: with
the December page open, "week 4 of november" copies November, not December.

Two drafts are refused before they reach the panel:

| Draft | Answer |
|---|---|
| A November report onto a page titled for another month | A question, not a draft |
| A replace that would also drop subpages | Allowed, but the warning names the subpage count |

When the tree has no earlier report page to copy — a month whose weeks are
blocks inside one page has no week pages — the assistant falls back to a
**house example**: one finished report kept in `src/lib/report-example.ts`. It is
marked as another week's, so its figures, names, dates and links stay out of the
new report, but its depth and its metric definitions are always in front of the
model. Update that file when the house style changes.

Rule 23 is what makes the depth possible at all: general elaboration is allowed
(what a moderator does with a support ticket, what a vault or ledger is for,
what is still pending), as long as no number, name, date, link or outcome is
invented. Rule 24 carries forward the previous week's planned focus only as
context; a task is described as completed only when this week's notes support it.

### How long a report takes

Writing a report is a slow request — the model emits a few thousand tokens —
so the browser waits 120 seconds for it, while every other request still gives
up after 20.

The serverless function is capped at **60 seconds** (`vercel.json`), and one
generation is given 50 of them: enough to answer with an error before the
platform kills the function. There is no retry, because a second attempt would
run past the cap and the browser would hear nothing at all.

A generation that runs over returns a plain message instead of a hang:

> The assistant took longer than 50s and was stopped. Try again, or send a
> shorter instruction.

On a Netlify deployment the same call is impossible: synchronous functions there
are killed at 26 seconds, so long reports need a Vercel deployment (or a
background function).

### Limits

| What | Limit |
|---|---|
| Instruction (the notes) | 12,000 characters |
| Format sample (a pasted report to copy the shape of) | 24,000 characters |
| Reply text | 2,000 characters |
| Report (one response) | `max_tokens: 16384` — about 60,000 characters |
| Page text read back per block | 1,200 characters |
| Page text read back in total | 24,000 characters |
| One block | 20,000 characters |
| Replayed conversation | 60,000 per message, 90,000 in total |
| Logged report | 60,000 characters |

A reply that hits the output ceiling is rejected as cut off rather than saved
half-written.

### Monthly summaries

Ask for a monthly summary ("gumawa ka ng monthly summary ng December") and the
assistant writes a **new page under the month** instead of editing it. To make
that possible the prompt carries the text of the page's subpages — up to 8 pages,
3,000 characters each, 12,000 in total — plus their share links, so the summary
can quote the weeks and end with a real archive link. The same text is added to
the number check, so a figure copied from a week is not flagged as unsourced.

The summary is laid out as a title heading, `Monthly Overview`, one section per
week (`Support: N ticket conversations.` and `Key Highlights:`), then
`Monthly Highlights` and `Challenges & Continuing Priorities`.

If the moderator picks the month in the "Write into" panel the choice still wins,
so the draft would *replace* the month page — the preview says so before Proceed.

Two budgets per member per hour: 60 requests (every message is a model call) and
20 stored drafts. They are separate on purpose — a long conversation must not
use up the right to write a report.

What is kept in `public.ai_messages` is the **report log**, not the conversation:
each row pair is the instruction that asked for a report and the report itself,
as plain text (tables flattened, patch edits as `before → after`). Questions such
as "alin ang wala pang report", the answers to them, and anything that ends in
"tell me more" are never written — only a report that was actually drafted is.
A long report is stored up to 8,000 characters; the page keeps the full text.

Nothing clears the log automatically: the last 100 messages are replayed to the
browser, the last 200 are kept per member, and the **Clear** button in the sheet
header wipes the member's own log after a confirmation. The model is still
stateless; it sees only the turns the browser sends back, capped at 12.

### Running the tests

`tests/pages.test.mjs` exercises the real handler against a stub of the Supabase
REST endpoints, so the login check, the creator-only rule, share tokens,
sanitisation and the delete cascade all run as they do in production.
`tests/ai-assistant.test.mjs` does the same for the assistant, stubbing both
PostgREST and the OpenAI endpoint so the admin gate, page targeting, patch
operations, the stale-page guard, the draft lifecycle and the "apply by id only"
guarantee are covered.
`tests/telegram-login.test.mjs` does the same for the login endpoints, signing a
real `initData` payload with a test bot token.

```bash
npm test        # compiles to .test-build/ and runs node --test
npm run check   # tsc --noEmit
```

Apply the new tables with the rest of [`supabase/schema.sql`](supabase/schema.sql)
(`public.pages` and `public.ai_messages`).

## Cron routes

Vercel cron runs (via `vercel.json`, with no schedule more frequent than once per day):

- `/api/cron/daily-report` daily at 01:05 UTC to store a daily summary in activity logs.
- `/api/cron/repeated-issue-report` daily at 01:15 UTC.
- `/api/cron/daily-report?spam=weekly` Sundays at 16:05 UTC (Monday 00:05 Asia/Manila) to post the completed week's spam totals to the primary group. It reuses the daily-report function through the `spam=weekly` query so the project stays within Vercel Hobby's 12-function limit.

Weekly and monthly Proof of Work reports are triggered by the external scheduler described above; the existing Vercel daily report schedule remains only for the daily activity summary.

The every-5-minutes timekeeping job cannot run as a Vercel cron on the Hobby plan (Hobby accounts are limited to daily cron jobs), so it is triggered by a GitHub Actions workflow (`.github/workflows/timekeeping-cron.yml`) that pings `/api/cron/timekeeping` every 5 minutes. See [Timekeeping cron schedule](#timekeeping-cron-schedule) for the required repository secrets.

On Netlify, the same jobs run as scheduled functions declared in `netlify.toml` (`cron-timekeeping`, `cron-daily-report`, `cron-repeated-issue-report`, and `cron-weekly-spam-report`). The weekly spam wrapper calls the daily-report function with `?spam=weekly`, and `/api/cron/weekly-spam-report` is redirected to it so an external scheduler can call the same friendly URL.

Both endpoints accept either `Authorization: Bearer $CRON_SECRET` or `?secret=$CRON_SECRET` when `CRON_SECRET` is configured.

### Timekeeping cron health check

`GET /api/cron/health` reports whether the timekeeping cron is still running. It compares the current time with the heartbeat written by the last successful `/api/cron/timekeeping` run and returns:

- `200` with `status: "healthy"` when the last run is within `CRON_STALE_AFTER_MINUTES` (default `45`).
- `503` with `status: "stale"` when the heartbeat is missing or older than that threshold.

On a stale result the endpoint also posts a one-time team-group alert (at most once per `CRON_STALE_REALERT_HOURS`, default `6`) so the team learns that reminders stopped instead of the outage staying silent. Pass `?alert=0` to skip the group alert, and `?secret=<CRON_SECRET>` when `CRON_SECRET` is configured.

Point an uptime monitor (UptimeRobot, cron-job.org, or any HTTP checker) at this path and treat a `503` as down. This catches the exact failure mode seen in this repo: a locked GitHub account or billing issue stops every scheduled run before a single step executes, so reminders vanish with no error, while the health check still turns red because the heartbeat goes stale.

### Time In / Time Out reminders did not arrive

The reminder logic is driven entirely by the timekeeping cron (`/api/cron/timekeeping`), so if shift reminders, late alerts, or missing-Time-Out alerts are missing, check the scheduler before the code. On a Vercel deployment the every-5-minutes job runs from `.github/workflows/timekeeping-cron.yml`, not `vercel.json`, because Vercel Hobby only allows daily crons.

1. Call `GET /api/cron/health?secret=$CRON_SECRET`. A `503` with `reason: "no_heartbeat_recorded"` or `reason: "heartbeat_stale"` means no successful run has reached the endpoint — the scheduler is not firing, so no reminders were sent.
2. If it is stale, confirm the GitHub Actions secrets `CRON_BASE_URL` and `CRON_SECRET` are set and that `CRON_SECRET` matches the Vercel environment variable exactly. A missing `CRON_BASE_URL` makes the workflow exit before it calls the endpoint.
3. Confirm the member is registered (`public.team_registrations` has a `telegram_chat_id`). Reminders are private DMs, so an unregistered member receives none.
4. If the health check is `healthy` but reminders still do not arrive, hit `/api/cron/timekeeping` manually and inspect the response: `sent` should be greater than `0` when a member has an active or upcoming shift.

## Telegram group chat ID setup

To get `TEAM_GROUP_CHAT_ID`:

1. Deploy the latest bot code first, then add the bot to your Telegram group.
2. If you need to request it manually, send `/chatid@YourBotUsername` in the group. The aliases `/id@YourBotUsername`, `/groupid@YourBotUsername`, and `/start@YourBotUsername` also reply with the same chat ID.
3. If the bot was already in the group before this code was deployed, send `/chatid@YourBotUsername`.
4. Copy the `Chat ID` value from the bot reply. Group IDs are usually negative, for example `-1001234567890`.
5. Add the primary notification group value as `TEAM_GROUP_CHAT_ID` in your Vercel environment variables and redeploy.
6. If you want stats for multiple groups, add every stats group ID to `TEAM_STATS_GROUP_CHAT_IDS`, separated by commas or spaces. Example: `TEAM_STATS_GROUP_CHAT_IDS=-1001111111111,-1002222222222`.

After this is set, `/api/cron/timekeeping` can post group reminders 1 hour and 10 minutes before a member's shift starts, when the shift starts, when a member is late, 1 hour before a member's shift ends for proof-of-work submission, 10 minutes before a member's shift ends for Time Out, when the shift ends, and when a member is missing Time Out. Private DM attempts to Time In before the scheduled start or Time Out before the scheduled end also post a group warning when blocked.

### Timekeeping cron schedule

The reminders are only automatic when the host runs the timekeeping cron on a schedule. Because Vercel Hobby accounts only allow daily cron jobs, the every-5-minutes timekeeping job is triggered by the GitHub Actions workflow in `.github/workflows/timekeeping-cron.yml` instead of `vercel.json`. Netlify uses `netlify.toml` to run the `cron-timekeeping` scheduled function every 5 minutes; after deploy, confirm the function has a **Scheduled** badge in the Netlify Functions page. The daily report cron runs at 01:05 UTC in both hosts, and the repeated issue report cron runs at 01:15 UTC.

To enable the GitHub Actions timekeeping cron, add two repository secrets under **Settings → Secrets and variables → Actions**:

- `CRON_BASE_URL` — the deployment base URL, for example `https://your-project.vercel.app`.
- `CRON_SECRET` — the same value as the Vercel `CRON_SECRET` environment variable.

The workflow runs every 5 minutes and can also be started manually from the **Actions** tab (`workflow_dispatch`). GitHub may delay scheduled runs during peak load, so treat the 5-minute cadence as best-effort.

**Recommended: use an external scheduler instead of (or in addition to) GitHub Actions.** GitHub disables scheduled workflows after 60 days of repository inactivity and, as happened here, a locked account or billing issue silently stops every run before a single step executes — which halts all reminders even though manual Time In/Out keeps working. A dedicated scheduler is independent of the GitHub account state, so the reminders keep firing. Point any free cron service (for example cron-job.org or UptimeRobot) at the endpoint every 5 minutes:

```text
GET https://<your-deployment>/api/cron/timekeeping?secret=<CRON_SECRET>
```

The endpoint accepts either `Authorization: Bearer $CRON_SECRET` or `?secret=$CRON_SECRET`. Keep the GitHub Actions workflow as a backup if you like; both call the same endpoint and reminders are deduplicated per member per work date via `cron_events`, so running both will not double-send. Pair the scheduler with a monitor on `GET /api/cron/health` (see [Timekeeping cron health check](#timekeeping-cron-health-check)) so a stalled scheduler surfaces as a down alert and a team-group warning instead of silent missed reminders.

If the cron is not scheduled, manual Time In/Out and Proof of Work submissions can still work, but the group reminder messages will not be sent automatically, including the daily "assistant today" intros in the stats groups.

The "assistant today" intro fires while a member's shift is active and targets only the chat IDs listed in `TEAM_STATS_GROUP_CHAT_IDS`. It never targets `TEAM_GROUP_CHAT_ID` unless that same ID is explicitly included in `TEAM_STATS_GROUP_CHAT_IDS`. It is sent at most once per member per group per UTC work date — tracked by `cron_events` — so each of the 5 daily shift starts posts exactly one intro per group. Before each new intro, the bot deletes the previous shift's intro in that group (its message ID is tracked in `app_settings` under `support_intro_active:{chatId}`), so the group always shows only the current on-duty assistant instead of a stack of duplicate intros.

### Multiple group stats setup

Use `TEAM_GROUP_CHAT_ID` for the one group that should receive reminders and attendance broadcasts. Use `TEAM_STATS_GROUP_CHAT_IDS` for all groups whose message counts should appear publicly in the Stats dashboard.

Example with one primary notification group plus two additional stats groups:

```env
TEAM_GROUP_CHAT_ID=-1001111111111
TEAM_STATS_GROUP_CHAT_IDS=-1001111111111,-1002222222222,-1003333333333
```

In this example, reminders go to `-1001111111111`, while the dashboard can show separate stats for all three groups. The bot saves group titles from Telegram silently when it is added to a group or receives a registered member's message there, so the Stats tab can display actual group names.

Historical attendance data is not tied to these group IDs. You can move the primary notification group later by changing `TEAM_GROUP_CHAT_ID`; existing Time In, Time Out, Activity History, and Proof of Work rows remain unchanged. New message stats continue under the group chat ID where each message was sent.

### Diagnosing `Bad Request: chat not found` errors

If `/api/cron/timekeeping` logs `Failed to send team group message ... Bad Request: chat not found`, the bot configured by `TELEGRAM_BOT_TOKEN` cannot access the chat in `TEAM_GROUP_CHAT_ID`. Hit the debug endpoint to find out which side is wrong:

```
GET https://<your-deployment>/api/debug/group-chat?secret=<CRON_SECRET>
```

The response includes:

- `bot.username` — the username of the bot the deployment is actually using. Compare with the bot username inside your Telegram group. If they differ, `TELEGRAM_BOT_TOKEN` points to a different bot than the one in your group.
- `team_group_chat_id.configured` — the chat ID the deployment parsed from the env var. Compare with the value `/chatid@YourBotUsername` returns in the target group.
- `chat` — the result of calling Telegram's `getChat` against that chat ID. On success it includes the group's `title` and `type`. On failure it includes the exact Telegram error (`chat not found`, `bot was kicked`, etc.) and a hint.
- `stored_fallback_chat_id` — the chat ID the bot has remembered automatically (from `public.app_settings`). If `value` is null, the bot has not yet observed a registered member message in any group; ask such a member to send any message in the team group and the next call will return a value. When the env-var `getChat` call fails, the endpoint also calls `getChat` on the stored fallback and returns the result as `stored_fallback_chat` so you can confirm the fallback chat is reachable.
- `registrations.members` — the list of team members currently registered with the bot (one entry per row in `public.team_registrations`). Each entry has `member_id`, `member_name`, `telegram_user_id`, `telegram_username`, and `registered_at`. If a member is missing from this list, group messages from their Telegram account will be silently skipped by the per-day message counter — have them DM the bot and `/start` to register.

If `CRON_SECRET` is not set in Vercel, the endpoint is open; otherwise pass it as `?secret=...` or `Authorization: Bearer <CRON_SECRET>`.


## Support mode switch

Set `SUPPORT_MODE=old` to keep keyword-triggered in-group support ticket creation. Set `SUPPORT_MODE=ai` to classify every non-registered group message throughthe AI support flow instead. Both modes now record support tickets silently in the backend without automatic group replies, and switching the env var does not require a Supabase schema change.

Team inbox: when `TEAM_INBOX_MODE=on` (default), support messages from non-registered users in `TEAM_STATS_GROUP_CHAT_IDS` are forwarded via DM to every registered team member, who can tap "💬 Reply" and answer in the group with a clickable name signature. Every customer follow-up is forwarded, and pressing Reply always posts against that ticket's latest customer message rather than the original opening message. When a customer writes during a scheduled shift, only that scheduled responder can reply for the first 10 minutes; other registered members are allowed to cover only after the responder has not replied within that window, even if the scheduled responder has not yet timed in. The inbox sends the complete customer message; messages too long for Telegram's single-message limit continue in additional DMs rather than being shortened. Set `TEAM_INBOX_MODE=off` to disable the forwarding without changing `SUPPORT_MODE` or the AI background classification.

The `ai` flow uses the existing `public.support_tickets`, `public.support_ticket_messages`, and `public.support_ticket_events` tables only; it does not require a new Supabase table. AI cases are marked in ticket text/event metadata with `supportMode: "ai"`, the detected dashboard category, and the dashboard status for production tracking.

In `ai` mode, non-registered group users are classified silently in the backend for topics such as claiming G$, GoodWallet claiming failures, face verification failures, wallet connection issues, MiniPay GoodDapp swap failures, gas fee issues, importing wallets/G$ tokens, missing rewards, transaction failures, generic failures/errors, pending follow-ups, screenshots/errors, or unknown issues. The bot no longer posts AI support responses or solved/not-solved buttons in the group chat; it records the ticket, category metadata, attachments, and events so moderators can review the conversation in the dashboard.

The support dashboard also enriches each ticket with moderator-assist insights computed from the ticket history: a short conversation summary, suggested next action, evidence checklist, risk flags, and language/translation assist for common non-English messages. The support-ticket API returns `issue_stats` so the Support Tickets and Ticket Search views can show repeated issue counts by category, including open/needs-moderator/closed totals for the current filters. Each issue also carries its own report period (`period_from`/`period_to`) and a `daily_counts` breakdown, so the panel shows both the total reports and the exact date range the issue spans. Bot-authored support messages are filtered out of the dashboard conversation view. These insights are generated from existing ticket rows and do not require extra Supabase tables.

## Repeated issue report

The repeated issue monitor answers two questions: how many reports did each issue get, and over what period. Every category in the Support Tickets and Ticket Search panels shows:

- `count` — total tickets for that issue inside the current ticket filter.
- `period_from` / `period_to` — the issue's own first and last ticket date, rendered as e.g. `September 1, 2025 to September 2, 2025`.
- `daily_counts` — per-UTC-day ticket counts across that period, so a spike on a single day is visible.
- `open_count`, `needs_moderator_count`, `closed_count` — status split for the issue.

### Daily Telegram report

`/api/cron/repeated-issue-report` runs at 01:15 UTC and posts a plain-text summary to `TEAM_GROUP_CHAT_ID`. The default window is the report date plus the six preceding UTC days (a rolling 7-day report), and the message states the period explicitly:

```text
📊 Repeated Issue Report
Report date: September 7, 2025
Period: September 1, 2025 to September 7, 2025 (7 days)
Tickets in period: 42
Tickets today: 6

Issues by total reports:
• MiniPay GoodDapp Swap Failed — 12 total (2 today, 4 open)
   Report period: September 1, 2025 to September 7, 2025
   Busiest days: 2025-09-03: 4 · 2025-09-05: 3 · 2025-09-02: 2
• Swap Failed — 12 total (2 today, 4 open)
   Includes: MiniPay GoodDapp Swap Failed
   Report period: September 1, 2025 to September 7, 2025
   Busiest days: 2025-09-03: 4 · 2025-09-05: 3 · 2025-09-02: 2
```

The run is recorded in `activity_logs` as `REPEATED_ISSUE_REPORT`, and the last delivered report date is stored in `app_settings.repeated_issue_report_last_date` so the cron never double-posts on the same UTC day.

Manual runs:

```bash
# Send today's default 7-day report (re-sends even if already sent today)
curl "https://<your-deployment>/api/cron/repeated-issue-report?force=1&secret=<CRON_SECRET>"

# Report a specific window, e.g. September 1 to September 7
curl "https://<your-deployment>/api/cron/repeated-issue-report?from=2025-09-01&to=2025-09-07&secret=<CRON_SECRET>"
```

### Detection coverage

User reports about `swap`, generic `failed`/`error` messages, `verification failed`, and `cannot claim` are classified into the AI support categories before they reach the report. Common misspellings (`fialed`, `faild`, `eror`, `verificationfailed`) and Tagalog variants (`hindi maka swap`, `di maka claim`, `hindi ma verify`, `ayaw gumana`) map to the same categories as their correct-English equivalents. Generic failure text that does not match a specific category falls into `General Failure / Error` and is flagged for moderator review. Tickets created before the AI flow are classified with the same rules at report time, so historical rows appear in the report without backfilling.

### Rollup categories

`Swap Failed` is a reporting-only umbrella for the overall complaints view. It is not produced by the classifier; it aggregates the swap-specific categories it lists in `includes` (currently `MiniPay GoodDapp Swap Failed`). This is what keeps counting consistent:

- The classifier still files every swap ticket under `MiniPay GoodDapp Swap Failed`, so that category's own total, status split, report period, and `daily_counts` are exactly what they were before the rollup was added.
- The umbrella row counts the same tickets again under `Swap Failed`, so its total always equals the sum of its member categories and answers "how many swap-failed complaints overall".
- Rollup rows overlap leaf rows by design and are never added to the leaf totals; the number of tickets in the period is unchanged.

The umbrella is available everywhere a category is: the dashboard dropdown and per-issue report links (`/?issue=Swap+Failed&from=…&to=…`), the daily Telegram report, and `/api/web/issue-report?category=Swap%20Failed`. Rows carrying the rollup are marked with `is_rollup: true` and their member list in `includes`, and both the plain-text report and the dashboard card render an `Includes: MiniPay GoodDapp Swap Failed` line so a reader can tell the umbrella total from the leaf total. Adding another member category later is a one-line change to `SUPPORT_ROLLUPS` in `src/lib/ai-support.ts`.

## In-group support ticket workflow

The bot can open lightweight support tickets directly inside Telegram groups without mixing that history into attendance, activity, or proof-of-work records. When a non-registered group participant sends a support-style text such as `/support`, `/ticket`, `help`, `hello`, `hi`, `complaint`, `issue`, `problem`, or `not working`, the bot creates a row in `public.support_tickets`, records the opening message in `public.support_ticket_messages`, and records a `ticket_opened` event in `public.support_ticket_events` without posting an automatic support reply in the group.

Backend-only flow:

1. The requester sends a support-style message in a group.
2. The bot silently records the ticket and customer message for dashboard review.
3. If the scheduled support member is actively timed in, the ticket is automatically assigned to that member in the backend; otherwise it remains open for a registered support member to handle.
4. When a registered support member replies to an active ticket thread, the bot records the reply and connects the ticket to that responder in the backend. If a different member handles the ticket during another member's scheduled duty window, the scheduled-duty owner and coverage handoff are still saved for dashboard audit history.
5. Solved/not-solved resolution prompts are disabled. The dashboard conversation is the source of truth for review.
6. The timekeeping cron automatically closes active support tickets as `expired` with `closed_at` when the requester has not sent another message on that current ticket for 1 hour. The bot does not post a group notification for this auto-close.
7. If the requester messages again after that auto-close, there is no active ticket for that user/chat anymore, so the bot creates a new ticket and starts a new backend-only history.

Support ticket history is intentionally independent from attendance and activity history. Non-registered requesters are not counted in team stats, while registered team members’ ordinary group replies can still be counted in `group_message_stats` as normal team activity. The dashboard has a **Support Tickets** tab for reviewing assigned responders, scheduled-duty owners, and off-duty coverage handoffs.

## Self-service handled-ticket count

A registered member can ask the bot how many tickets they handled, and the bot answers in the main group (`TEAM_GROUP_CHAT_ID`) with the exact count from `public.support_tickets`. There is no new table, no schema change, and no language model involved — the answer is computed from real rows, so the numbers are verifiable.

Two ways to ask:

```text
/mystats
/mytickets
```

or plain language, in English or Tagalog:

```text
How many tickets did I handle today?
ilang ticket ang na-handle ko kahapon
how many tickets have I handled last week
/mytickets September 1 2025
```

Example reply:

```text
🎫 Handled Tickets — Pablo
Period: September 1, 2025
Total handled: 3
Open: 1 · Closed: 2

By issue:
• MiniPay GoodDapp Swap Failed — 2
• Cannot Claim G$ — 1

Counts tickets assigned to you (open date inside the period).
```

Accepted date expressions:

- `today`, `yesterday`, `kahapon`, `last 7 days`, `last week`, `this week`
- `September 1`, `Sep 1 2025`, `2025-09-01`
- ranges: `Sep 1 to 7 2025`, `September 1 to October 3 2025`, `2025-09-01 to 2025-09-07`

When no date is given the default is today. A bare month and day resolves to the current year, stepping back one year when that date would fall in the future. Ranges may cross the new year (`December 20 to January 5`).

How the count is defined:

- **Handled** means the ticket's assigned handler (`assigned_member_id`), which is the responder the dashboard shows. Tickets scheduled to a member but never picked up by anyone are not counted.
- The window filters on the ticket's **open date** (`created_at`), matching how the repeated-issue report scopes tickets, so the two views reconcile.
- `Open` counts statuses `open`, `accepted`, `pending_user_resolution`, and `pending_follow_up`. `Closed` counts `solved_closed`, `not_solved_closed`, `closed_by_team`, and `expired`.
- Issues are categorised with the same classifier the dashboard uses (`resolveTicketCategory`), and the reply lists up to 8 categories.

Scope and privacy:

- Members can only ask about **themselves**. Asking about a teammate (for example, *"how many tickets for Pablo"*) gets a short notice that only self-stats are available; no other member's numbers are shown.
- The answer is posted only in the **main group**. In other groups the explicit `/mystats` command replies that stats live in the main team group, and natural-language asks are ignored so public groups are unaffected.
- If `TEAM_GROUP_CHAT_ID` is unset, the bot falls back to the chat ID it stored in `public.app_settings` (key `team_group_chat_id`) to decide which group is the main one.

## Spam reporting (`/spam`)

A registered team member can report how much spam they removed with `/spam <count>`. Reports are accepted in the primary group (`TEAM_GROUP_CHAT_ID`) and in a DM, and can be sent any number of times per day. Each report is stored as one row in `public.spam_reports`, and a weekly summary is posted to the primary group.

```text
/spam 1
/spam 5
/spam@YourBotUsername 10
```

Example ack:

```text
🧹 Betz reported 5 removed spam.
This week (November 9, 2026 – November 15, 2026): 10 total
```

The ack always lands in the primary group, whether the report came from the group or from a DM. A DM report is therefore announced to the whole team instead of sitting in the member's private chat. It shows the count in that message plus the member's running total for the current `Asia/Manila` Monday–Sunday week and the dates of that week.

Behavior:

- Only a positive whole number is accepted; `/spam` alone, `/spam 0`, `/spam -2`, or `/spam five` replies with a short usage hint instead of storing anything. The command is deleted in every case, valid or not.
- The `/spam` command is deleted in the chat where it was sent (the group, or the member's DM). The ack is posted to the primary group and deleted on the next message in that group from any member, so the group shows at most one spam ack at a time. The live ack is tracked in `public.app_settings`, not in memory, so it is still removed when the serverless host handles the next message on a different instance. Deleting messages in a group requires the bot to be an **admin** in that group; without admin rights the message simply stays (the failure is logged), and in a DM the bot deletes the member's own `/spam` message.
- The weekly total is the sum of that member's reports in the current Monday–Sunday `Asia/Manila` week. It resets every Monday 00:00 Asia/Manila; the earlier weeks stay in `public.spam_reports` and are what the weekly report below sums, so nothing is lost when a new week starts.
- The member must be registered (has a row in `public.team_registrations`, created by `/start` in DM). Unregistered users get no reply.
- Set `SPAM_REPORTS_ENABLED=off` to disable the command entirely.

### Weekly spam report

The weekly summary is posted to the primary group by `/api/cron/weekly-spam-report` (Sundays 16:05 UTC = Monday 00:05 Asia/Manila), covering the Monday–Sunday `Asia/Manila` week that just closed. On Vercel this is the `/api/cron/daily-report?spam=weekly` schedule, and on Netlify the `cron-weekly-spam-report` scheduled function; both reach the same code. Example:

```text
🧹 Weekly Spam Report
November 2, 2026 – November 8, 2026 (Asia/Manila)
Total: 18 removed spam from 3 members

• Omar — 10
• Betz — 7
• Pablo — 1
```

- Members are listed from most to least reported; the total sums every report in the week.
- Each completed week is deduplicated through `cron_events`, so a retried or duplicated scheduler call is safe.
- When no spam was reported the message says so instead of listing an empty table.
- The endpoint accepts either `Authorization: Bearer $CRON_SECRET` or `?secret=$CRON_SECRET` when `CRON_SECRET` is configured.

### Monthly spam report

The same code posts a monthly summary for the calendar month that just closed. It runs on the 1st at 00:05 UTC (08:05 Asia/Manila), covering that previous month in `Asia/Manila`. On Vercel this is the `/api/cron/daily-report?spam=monthly` schedule, and on Netlify the `cron-monthly-spam-report` scheduled function. Example:

```text
🧹 Monthly Spam Report
November 1, 2026 – November 30, 2026 (Asia/Manila)
Total: 120 removed spam from 5 members

• Betz — 45
• Omar — 30
• Pablo — 25
• Wika — 12
• Renz — 8
```

It reuses the weekly report's sender, so the same rules apply: members ranked from most to least reported, one message per period, deduplicated through `cron_events` (event key `spam-report:month:<YYYY-MM>`), and an empty month says so instead of listing an empty table. Reports from earlier periods stay in `public.spam_reports`, so each period is summed independently and nothing is lost.

## Group chat activity analytics

When `TEAM_GROUP_CHAT_ID` is configured, the bot keeps a daily counter of how many messages each registered team member sends in the team group. Counts are stored in `public.group_message_stats` (one row per `(member_id, telegram_chat_id, work_date_utc)`) and incremented atomically via the SQL function `public.increment_group_message_count`. Rows are never deleted, so the table acts as a permanent, per-day activity log you can query directly in Supabase.

Example query — last 7 days of activity per member:

```sql
select member_name, work_date_utc, message_count, last_message_at_utc
from public.group_message_stats
where work_date_utc >= current_date - interval '7 days'
order by work_date_utc desc, message_count desc;
```

Behavior:

- Any message in a group from a registered team member is counted, and the bot remembers that chat as the team group fallback in `public.app_settings`. If `TEAM_GROUP_CHAT_ID` is set to a different chat, the bot still counts the message and logs a one-time warning so the operator can update the env var.
- Only messages from team members who have registered with the bot in DM are counted; messages from visitors / non-registered users are skipped silently.
- Slash commands (`/start`, `/menu`, `/help`, `/chatid*`, etc.) handled by the bot are NOT counted, since they are intercepted before the tracking step.
- Every other message type that Telegram delivers (text, photos, videos, stickers, GIFs, voice notes, etc.) increments the day's counter for that member.
- The day boundary is UTC, matching the rest of the timekeeping system.

**Important — bot must see group messages.** Telegram bots in Group Privacy mode only receive commands and direct mentions, so the message counter would always be zero. Disable Group Privacy in BotFather: open `@BotFather`, send `/setprivacy`, select the bot, then choose **Disable**. Alternatively, promote the bot to admin in the group — admin bots always receive every message regardless of the privacy setting. After changing the setting, remove the bot from the group and re-add it for the change to take effect.

## Proof of work reminders

The timekeeping cron sends proof-of-work reminders 1 hour before each member's scheduled out time, within the existing 5-minute cron window, but only when that member is already timed in and has not timed out. The reminder is sent to the member's personal Telegram chat and, when `TEAM_GROUP_CHAT_ID` is configured, to the team group.

Reminder text:

```text
Hi Betz, please attach your proof of work here. Links, notes, user/respondent links, screenshot links, or any valid proof are accepted.

⚠️ Important: one proof submission is accepted per work date. Proof sent after your scheduled Time Out will be marked Late.
```

Team members can tap **Submit Proof of Work** from the reminder or **Submit Proof** from the dashboard. Any non-empty text is accepted and saved to `proof_of_work_submissions` after the member has timed in for that work date, even if the scheduled out time or actual Time Out has already passed. Only one proof submission is accepted per team member per work date; submissions after the scheduled out time are stored with `status = late`, and sent reminder tracking is saved to `proof_of_work_reminders`.
