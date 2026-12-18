# Saada Hisaab for ChatGPT

A ChatGPT app that lets Saada Hisaab users ask questions about their own business in ChatGPT:
"How were sales last month?", "Who owes me money?", "Show my cash book", "Did I make a profit this year?".

It is an **MCP server** (Model Context Protocol, the protocol behind OpenAI's Apps SDK). ChatGPT calls its tools,
and the tools query the Saada Hisaab database, always scoped to the signed-in user's business (tenant).

**Phase 1 (this version): read-only.** No tool can create, change or delete data.

```
ChatGPT ──HTTPS / MCP──▶ this server (Node + TypeScript) ──read-only login──▶ PostgreSQL (sadahisab_db)
```

## Tenant isolation (how one business can never see another's data)

1. **Who is calling** comes from the OAuth access token the user got by signing in, never from ChatGPT's
   tool arguments. The token names the Saada Hisaab user; the server looks up that user's tenant.
2. Every tool query goes through `withTenant()` ([src/db/tenant.ts](src/db/tenant.ts)): `$1` is always bound to
   the caller's tenant id, and any SQL that does not use `$1` is rejected before it runs.
3. Queries run in a **read-only transaction** as `sh_mcp_readonly`, a login that can only `SELECT`, cannot see
   password hashes, FBR API/terminal tokens or internal logs, and has a 15-second query limit.
4. Tests prove it: each tool returns exactly its own tenant's rows, and opening another tenant's invoice fails.

## Who sees what (role and branch)

On every request the user's **role** and **branch** are read from the database ([src/auth/caller.ts](src/auth/caller.ts));
a branch that does not belong to the user's business is refused. The rules ([src/tools/access.ts](src/tools/access.ts))
are applied inside each tool's SQL, not left to the AI:

| Role | Sees |
|---|---|
| `ADMIN` | the whole business: all 16 tools |
| `MANAGER`, `CASHIER` | only the records **they created** (`userId`): sales invoices and returns, purchases, expenses, outstanding invoices, customer and vendor totals. Products and stock are shared. |
| Business-wide accounting (`list_accounts`, `get_account_ledger`, `get_cash_and_bank_balances`, `get_trial_balance`, `get_profit_and_loss`, `get_balance_sheet`) | admins only: not offered to other roles, and refused if called |

For non-admins, results carry a `scope` note so the AI says the figures are the user's own
([tests/roles.test.ts](tests/roles.test.ts) checks every rule against the database).

## Setup

Requires PostgreSQL 17 and Node 22+.

```powershell
copy .env.example .env          # then fill in the empty values (see Settings below)
npm install
npm run db:setup -- -BackupPath C:\path\to\sh_db.backup   # only for a NEW database (see below)
npm test                         # 203 tests against the restored database (incl. the full OAuth flow and the chat page)
npm run dev                      # http://localhost:3000, MCP endpoint /mcp (sign-in required)
```

**Creating a new database (`db:setup`):** the setup script creates the database, restores the backup and creates the
read-only login `sh_mcp_readonly`. It needs the database **admin** login, which the server never uses: add
`PG_ADMIN_USER=postgres` and `PG_ADMIN_PASSWORD=<admin password>` to `.env` for this step only (not on Render or OCI).
If the database already exists, skip this step. `db:setup` never overwrites an existing database. To re-apply only the
read-only login's permissions: `npm run db:setup -- -RolesOnly`.

### Settings

`.env` locally; environment variables on Render or OCI. Empty = not set.

| Setting | What it is |
|---|---|
| `DATABASE_URL` | One connection string for the database (the read-only login), e.g. `postgresql://sh_mcp_readonly:<password>@<host>:5432/<database>?sslmode=require`. When set, it replaces the five settings below. %-encode special characters in the password (`@` = `%40`). |
| `PG_HOST`, `PG_PORT`, `DB_NAME` | Where the database is (also read by `db:setup`). |
| `DB_READONLY_USER`, `DB_READONLY_PASSWORD` | The read-only login (`sh_mcp_readonly`; on Supabase's pooler `sh_mcp_readonly.<project-ref>`). The server warns at startup if the login can write. |
| `PG_SSL` | `disable` (local), `require` (Supabase, cloud) or `verify` (with `PG_SSL_CA_FILE`). |
| `AI_SERVICE_URL` | Public address of this service, e.g. `https://demoai.sadahisab.com/` (the OAuth issuer and an allowed host). Empty on your PC; on Render the Render address is used. |
| `AI_SERVICE_SECRET` | Shared with the POS server; signs its chat tokens (HS256, kid `v1`). At least 32 characters. Empty = POS tokens refused. |
| `POS_API_URL` | The POS data API, ending in `/api/ai/data` (the POS team gives the address). The report tools call it for questions that bring an `X-POS-Data-Token`. Empty = every tool uses SQL. Use `https` outside your own network. |
| `PORT`, `HOST` | Where the server listens. `HOST=127.0.0.1` = this PC only; use `0.0.0.0` on a server such as OCI (Render does this itself). |
| `AI_PROVIDER`, `AI_API_KEY` | The AI that answers: `gemini` (free tier, key from Google AI Studio), `groq`, `deepseek`, `openai` or `custom`. Empty key = chat off. |
| `OAUTH_SECRET` | Signs sign-in tokens for the ChatGPT / Claude plugin and the chat page (32+ random characters). Changing it signs everyone out. |
| `LOGIN_MODE`, `SAADA_LOGIN_API_URL` | `api` = passwords checked by the Saada Hisaab login API; `dev` = any username + `DEV_LOGIN_PASSWORD` (dummy data only). |
| `LOGIN_MATCH_BY` | `username` (demo: the login API uses another copy of the database) or `id` (same database as the login API). |
| `DEV_USERNAME`, `DEV_ACCESS_KEY` | Testing back door: `/mcp/<DEV_ACCESS_KEY>` acts as `DEV_USERNAME` without sign-in. Keep both empty on public servers. |

Optional, with defaults: `TRUST_PROXY` (`0`; `1` behind one load balancer, e.g. on OCI), `ALLOWED_HOSTS`
(`localhost,127.0.0.1`), `AI_MODEL` and `AI_FALLBACK_MODELS` (gemini: `gemini-3.5-flash-lite`, then
`gemini-3.1-flash-lite,gemini-3.6-flash`; `none` = no backup), `AI_BASE_URL` (only for `custom`),
`AI_REASONING_EFFORT`, `CHAT_MESSAGES_PER_HOUR` (`30`), `CHAT_SESSION_HOURS` (`12`), `BUSINESS_TIMEZONE`
(`Asia/Karachi`), `CURRENCY` (`PKR`).

Random values for `DB_READONLY_PASSWORD`, `OAUTH_SECRET`, `DEV_ACCESS_KEY`:
`node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`

## Sign-in (OAuth 2.1)

ChatGPT never sees the user's password or the Saada Hisaab login API. The server is its own OAuth
authorization server ([src/auth/oauth-provider.ts](src/auth/oauth-provider.ts)):

1. ChatGPT reads `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`,
   then registers itself (`/register`, dynamic client registration).
2. The user clicks Connect and lands on our `/authorize` page: **Sign in to Saada Hisaab**.
3. `/login` checks the username and password with the Saada Hisaab login API (server to server),
   then sends the browser back to ChatGPT with a one-time code.
4. ChatGPT exchanges the code (PKCE S256) at `/token` for a 1-hour access token and a 30-day refresh token.
5. Every `/mcp` request needs the access token; the server resolves the user and their tenant from it.

Everything is a signed token (`OAUTH_SECRET`), so registrations and sign-ins survive restarts and Render's sleep.
Redirect targets are limited to `OAUTH_REDIRECT_HOSTS` (default: chatgpt.com, claude.ai, localhost).

**Sign-in modes** (`LOGIN_MODE`):
- `api` (default for the demo): `SAADA_LOGIN_API_URL` = `POST {username, password}`. 200 with
  `data.user {id, tenantId}` = signed in; 400 / 404 = wrong password / username (one generic message shown).
  `LOGIN_MATCH_BY` decides how that user is found in our database:
  - `id` (production): the API's user id, and its tenant must match ours, or sign-in is refused.
  - `username` (demo only): the demo login API runs on a different database than the `sh_db` copy, so the
    same username has different ids there.
- `dev`: any username with the shared `DEV_LOGIN_PASSWORD`, no API call. Dummy data only.

## Try it

- **MCP Inspector:** `npm run inspect`, choose *Streamable HTTP*, URL `http://localhost:3000/mcp`, and use its
  OAuth settings to sign in (or use the dev shortcut URL below without sign-in).
- **With an AI chat, no ChatGPT plan needed (Claude Code):** run `npm run dev`, then start a new Claude Code
  conversation in this folder and approve the `saada-hisaab` server from `.mcp.json`. Ask questions in plain English.
  This uses the **dev shortcut** `/mcp/<DEV_ACCESS_KEY>` (no sign-in; acts as `DEV_USERNAME`). `.mcp.json` holds
  the key and is git-ignored. To recreate it:
  `{"mcpServers":{"saada-hisaab":{"type":"http","url":"http://localhost:3000/mcp/<DEV_ACCESS_KEY>"}}}`
- **Inside ChatGPT (developer mode):** use the deployed server (below). In ChatGPT settings, turn on
  **Developer mode**, create an app with URL `https://<service>.onrender.com/mcp` and authentication **OAuth**.
  ChatGPT registers itself; click Connect and sign in with a Saada Hisaab account.

## Chat page (our own chatbot)

Besides the ChatGPT / Claude plugin, the server has its own chat page at `/chat`, for users without a
ChatGPT or Claude account. Users sign in with their Saada Hisaab username and password (the same login API),
then ask in plain words: "What is today's sale?", "What is my net profit this year?", "Who owes me money?".

- **The AI is chosen in settings** (`AI_PROVIDER`, `AI_API_KEY`, optional `AI_MODEL`). Every supported provider
  speaks the OpenAI Chat Completions format, so no code changes are needed to switch:
  `gemini` (default, free tier, key from Google AI Studio), `groq` (free tier), `deepseek`, `openai`, or
  `custom` (any OpenAI-compatible API, e.g. OpenRouter, with `AI_BASE_URL`).
- **Same tools, same safety:** the AI can only ask the server to run the 16 read-only tools; they run with the
  same code as the plugin (`runReadTool`), locked to the signed-in user's business. The business comes from the
  sign-in, never from the AI.
- **Busy free models:** a model that is overloaded is tried once more, then the backup models
  (`AI_FALLBACK_MODELS`) are used; a stuck model is given up after 35 seconds. Free limits are per model, so
  backups also help when one model's daily quota is used up. Gemini default: `gemini-3.5-flash-lite`, then
  `gemini-3.1-flash-lite`, then `gemini-3.6-flash`.
- **Free quota protection:** `CHAT_MESSAGES_PER_HOUR` per user (default 30), at most 6 AI rounds per question.
- **Privacy:** questions and the figures the tools return are sent to the chosen AI provider. Free tiers may use
  them to improve the provider's products (Gemini's free tier says so); a paid tier avoids that.
- **Streaming:** the answer appears word by word as the AI writes it, with "Checking sales summary..." while a tool
  runs. `POST /chat/api/message` with `Accept: text/event-stream` answers with Server-Sent Events (`status`, `delta`,
  `reset`, `done`, `error`); without that header it returns one JSON reply `{ reply, toolsUsed }`. Closing the page
  stops the AI call.
- **Formatted answers:** the AI adds headline figure cards, Markdown tables (numbers right-aligned, bold Total row),
  charts (line for trends, bar for comparisons, a share bar for parts of a whole) and follow-up question buttons
  when they help. The page draws them itself ([src/chat/format.ts](src/chat/format.ts), no outside library):
  every chart has hover/keyboard details and a "Show data" table, works in dark mode, and everything the AI
  writes is escaped, so an answer cannot inject HTML.
- Without `AI_API_KEY` the page says it is not set up; the plugin is not affected.

### Chat API for the Saada Hisaab POS server

The POS server's endpoints (a POS token on every call, no other sign-in):

| Endpoint | Answer |
|---|---|
| `POST {AI_SERVICE_URL}/api/agent/message` | one JSON reply `{ "reply": "<markdown>", "toolsUsed": [...], "suggestions": [...] }` |
| `POST {AI_SERVICE_URL}/api/agent/message/stream` | always streamed (Server-Sent Events): `status` `{tool}`, `delta` `{text}`, `reset`, `done` `{reply, toolsUsed, suggestions}`, `error` `{error, status}` |

`suggestions` = up to 3 follow-up questions, taken out of the answer text (they are never in `reply` or the streamed
text). Show each as a button that sends its text as the next question ([src/chat/suggestions.ts](src/chat/suggestions.ts)).

Body: the conversation so far, `{ "messages": [{ "role": "user", "content": "..." }, ...] }` (the last one is the
question), or one question `{ "message": "...", "history": [...] }`. `POST /chat/api/message` also accepts a POS token
(streamed with `Accept: text/event-stream`). Every request carries `Authorization: Bearer <jwt>`, checked on every call
([src/auth/service-token.ts](src/auth/service-token.ts)):

| Part | Must be |
|---|---|
| Header | `alg` HS256, `kid` `"v1"` (the key id picks the secret, so it can be changed later) |
| Signature | HS256 with `AI_SERVICE_SECRET` (shared with the POS server, 32+ characters) |
| Claims | `iss` `"sadahisab-pos"`, `aud` `"sadahisab-ai"`, `sub` user id, `tid` tenant id, `jti` uuid, `iat`, `exp` (at most 60 s after `iat`) |
| Use | once: a `jti` already seen is refused |

Then the user (`sub`) must exist and be active in this database, and belong to the tenant `tid`. Anything wrong gets an
error reply and never reaches the AI: `401` for a missing or invalid token (with `WWW-Authenticate`), `403` for an
unknown or disabled user or a `tid` that does not match, `503` when `AI_SERVICE_SECRET` is not set. A request with an
`Authorization` header is judged only by its token; our own chat page keeps using its sign-in cookie.
User ids come from the POS database, so this service must read the same database (see `DATABASE_URL`).

### Data from the POS data API (the data token)

With each question the POS can also send `X-POS-Data-Token: <token>` ("you may read this user's business data").
We do not check this token. We send it back to the POS as `Authorization: Bearer <token>` on every call the report
tools make while answering that one question ([src/pos/data-api.ts](src/pos/data-api.ts)). The token is kept in memory
for that question only. It is never saved, logged or shown to the AI. The address comes only from `POS_API_URL`;
redirects are refused.

**The adapter** ([src/pos/adapter.ts](src/pos/adapter.ts)) sits between the POS and the report tools. The tools never
read a raw POS answer; they get only the adapter's clean data:
- only the fields the reports use are kept; ids, flags, references and any other fields are dropped;
- amounts sent as text become numbers, times become local time, journal codes become words (`CRV` = Cash receipt
  voucher);
- an answer of the wrong shape (e.g. a missing `netProfit`) becomes "data unavailable" for the AI, and the reason goes
  into the diary;
- account ids are used only to link rows (the banks under 10103) and never reach the AI.

Which tools use what:
- **POS APIs: the 6 report tools.** Their figures follow accounting rules, so they must match the POS reports:
  profit and loss, balance sheet, trial balance, cash and bank balances, account ledger, chart of accounts.
  They are admin-only, and a non-admin is refused before the POS is asked.
- **Database queries: general searches and lists** (no hidden rules): purchase invoices, customers and vendors,
  expenses.
- **Database queries for now:**
  - sales invoices: they include FBR failed and invalid invoices, and the POS developer will build their API;
  - product search: left for later;
  - sales summary, outstanding invoices and business profile: the POS has no API for them yet.
- **No data token** (ChatGPT, Claude, our own `/chat` page, or a POS call without the header), or no `POS_API_URL`:
  every tool uses database queries, as before.
- **When the POS refuses:** `400`: the AI is told what was wrong. `401`: the answer stops and asks the user to send
  the question again (no further AI call). `403`/`404`: the POS's message. `429`: one retry after 2 seconds.
  `500`/`503`/no answer within 20 s: "data unavailable"; the AI is told never to guess a figure.
  `400` is sent back if `X-POS-Data-Token` is not token-shaped.

**Try the real POS API with a test token:** put `POS_API_URL` and `POS_TEST_TOKEN` (from the POS team, valid up to
8 hours) in `.env`. Then `npm run pos:check` shows each report tool's answer through the POS. `npm run pos:check -- --raw`
shows the field names and types the POS sends, without the values. The token is never printed. The token must be for
an active ADMIN user of a business with reporting on (otherwise the POS answers 403). In Postman, import the
POS team's `ai-tools.openapi.yaml` and set the test token as the collection's Bearer token.

Code: [src/chat/](src/chat/) (`routes.ts` sign-in and API, `agent.ts` the AI loop and its instructions,
`ai-client.ts` the provider call, `page.ts` the page, `format.ts` tables, cards and charts). Tests use a fake AI
([tests/chat.test.ts](tests/chat.test.ts)) and run the formatter directly ([tests/chat-format.test.ts](tests/chat-format.test.ts)),
so they need no key.

## Deploy (demo): Supabase + Render

Same code everywhere; only settings differ (`.env` locally, `.env.supabase` for the cloud database,
environment variables on Render).

1. **Database (Supabase):** create a project (region Singapore), copy the *Session pooler* details into
   `.env.supabase` (git-ignored), then restore:
   `.\db\setup-db.ps1 -EnvFile .env.supabase -BackupPath C:\path\to\sh_db.backup`.
   The script restores into the empty `postgres` database, creates the read-only login and removes the
   Supabase Data API's access (`anon`, `authenticated`) to the restored tables.
2. **Server (Render):** New > Blueprint > this repository. `render.yaml` defines the service; enter `PG_HOST`,
   `DB_READONLY_USER` and `DB_READONLY_PASSWORD` from `.env.supabase` when asked.
   Render generates `OAUTH_SECRET`; the public URL (OAuth issuer) comes from Render. The dev shortcut stays off there
   (no `DEV_USERNAME` / `DEV_ACCESS_KEY`).
3. MCP endpoint: `https://<service>.onrender.com/mcp` (OAuth sign-in). The free plan sleeps after 15 idle
   minutes; the first request then takes up to a minute.

Run the app locally against Supabase (PowerShell): `$env:ENV_FILE=".env.supabase"; npm run dev`.

## Tools

| Tool | Answers | With a POS data token |
|---|---|---|
| `get_business_profile` | Business details, branches, user, and the date range that has data | SQL (no POS API yet) |
| `list_sales_invoices` | Find invoices by date, customer, payment/FBR status, amount | SQL for now (POS API to come) |
| `get_sales_invoice` | One invoice with items, payments, returns, FBR status | SQL for now (POS API to come) |
| `get_sales_summary` | Sales by day/week/month/customer/product/payment mode/branch | SQL (no POS API yet) |
| `list_purchase_invoices` | Find vendor bills | SQL |
| `get_purchase_invoice` | One bill with items and payments | SQL |
| `search_parties` | Customers/vendors with totals and outstanding amounts | SQL |
| `get_outstanding_invoices` | Receivables (who owes me) or payables (whom I owe), with age | SQL (no POS API yet) |
| `list_accounts` | Chart of accounts with balances | `GET /account/search` + `POST /report/trial-balance` |
| `get_account_ledger` | Any account's ledger with running balance | `GET /account/search`, `POST /account/ledger/{id}` |
| `get_cash_and_bank_balances` | Cash and bank balances | `POST /report/trial-balance` |
| `get_trial_balance` | Trial balance | `POST /report/trial-balance` |
| `get_profit_and_loss` | Income, COGS, gross profit, expenses, net profit | `POST /report/profit-loss` |
| `get_balance_sheet` | Assets, liabilities, equity | `POST /report/balance-sheet` |
| `list_expenses` | Expense-module entries by account | SQL |
| `search_products` | Products, prices and stock on hand | SQL for now |

Sales tools count **invoices**; accounting reports use **journal entries**. They can differ (see
[docs/data-notes.md](docs/data-notes.md)), and each result says which basis it used.

## Project layout

```
db/setup-db.ps1            create DB, restore backup, create read-only login
db/sql/readonly-role.sql   read-only login and its permissions
src/index.ts               starts the HTTP server
src/app.ts                 Express app: every endpoint and check, one MCP server per request, dev shortcut
src/server.ts              MCP server: instructions for ChatGPT + tool registration
src/chat/                  our own chat page /chat: sign-in, AI provider call, tool loop
src/pos/data-api.ts        the POS data API client (data token, refusals, retry)
src/pos/adapter.ts         cleans every POS answer before the report tools see it
src/auth/caller.ts         who is calling -> tenant
src/db/                    pool, tenant guard (withTenant), time-zone helpers
src/tools/                 the tools, grouped by area (`run` = SQL; the reports also have `api` = the POS data API)
scripts/check-pos-api.ts   tries the report tools against the real POS API with a test token (npm run pos:check)
tests/                     smoke, tenant-isolation, accounting-correctness and POS data API tests
docs/data-notes.md         data issues found in sh_db, for DevVibe
```

## Next steps

1. Test in ChatGPT developer mode with real questions; tune tool descriptions from what ChatGPT gets wrong.
2. OAuth 2.1 account linking (replaces `DEV_USERNAME` / `DEV_ACCESS_KEY`). Needs Saada Hisaab's login details.
3. Optional in-chat widgets (invoice, ledger, charts) with the Apps SDK.
4. Write tools (create invoice, record expense) with user confirmation, after DevVibe sign-off.
5. Deploy (HTTPS host, secrets, CI) and submit to the ChatGPT app directory.

Decided: non-admins see only their own records and no business-wide reports (see "Who sees what").
