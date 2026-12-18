import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { SignJWT, type JWTPayload } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp, type AppOptions } from "../src/app.js";
import { resolveCallerByUsername, type Caller } from "../src/auth/caller.js";
import { DevPasswordLogin } from "../src/auth/login.js";
import { DATA_ACCESS_EXPIRED_REPLY } from "../src/chat/agent.js";
import { pool } from "../src/db/pool.js";
import { todayLocal, yearStartLocal } from "../src/db/time.js";
import { PosReports } from "../src/pos/adapter.js";
import { EXPIRED_MESSAGE, PosApiError, PosDataApi } from "../src/pos/data-api.js";
import { ALL_TOOLS } from "../src/server.js";
import { runReadTool } from "../src/tools/framework.js";
import { USER_A } from "./helpers.js";

// The report tools reading through the Saada Hisaab POS data API (ai-tools.openapi.yaml) instead of SQL, when the
// POS sends a data token (X-POS-Data-Token) with the question. General searches and lists keep using database
// queries. A fake POS server stands in for the real one.

const DATA_TOKEN = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXIifQ.ZmFrZS1zaWduYXR1cmUtZm9yLXRlc3Rz";
const SECRET = "test-ai-service-secret-0123456789abcdef";
const PASSWORD = "test-password-123";

// ---------- the fake POS ----------
type PosReply = { status?: number; body?: unknown; raw?: string; delayMs?: number; headers?: Record<string, string> };
const ok = (data: unknown): PosReply => ({ body: { success: true, message: "OK", data } });
const refuse = (status: number, message: string): PosReply => ({ status, body: { success: false, message } });

let posServer: http.Server;
let posUrl = "";
/** Replies by "METHOD /path"; a list is used one reply per call. */
let posReplies: Record<string, PosReply | PosReply[]> = {};
let posRequests: { method: string; path: string; query: Record<string, string>; auth?: string; body: any }[] = [];

// ---------- the fake AI (scripted replies, streamed when asked) ----------
type AiReply = { body: any };
let aiServer: http.Server;
let aiUrl = "";
let aiReplies: AiReply[] = [];
let aiRequests: string[] = [];
const aiText = (content: string): AiReply => ({ body: { choices: [{ message: { role: "assistant", content } }] } });
const aiToolCall = (name: string, args: unknown): AiReply => ({
  body: { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] },
});
function toSse(body: any): string {
  const msg = body.choices[0].message;
  const first: Record<string, unknown> = { role: "assistant" };
  if (msg.tool_calls) first.tool_calls = msg.tool_calls.map((c: object, index: number) => ({ index, ...c }));
  const chunks: unknown[] = [{ choices: [{ delta: first }] }];
  if (typeof msg.content === "string") chunks.push({ choices: [{ delta: { content: msg.content } }] });
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
}

// ---------- our app ----------
let appServer: http.Server;
let base = "";
let handler: http.RequestListener = () => {};
const useApp = (options: Partial<AppOptions> = {}) => {
  handler = createApp({
    publicBaseUrl: base,
    loginVerifier: new DevPasswordLogin(PASSWORD),
    ai: { provider: "custom", baseUrl: aiUrl, model: "fake-model", fallbackModels: [], apiKey: "test-ai-key-123456", timeoutMs: 2_000 },
    aiServiceSecret: SECRET,
    posApiUrl: posUrl,
    ...options,
  });
};

let admin: Caller;
let cashier: Caller;

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return (server.address() as AddressInfo).port;
}

beforeAll(async () => {
  [admin, cashier] = [await resolveCallerByUsername(USER_A), await resolveCallerByUsername("cashier")];

  posServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c)).on("end", () => {
      const url = new URL(req.url ?? "/", "http://fake");
      const path = url.pathname.replace(/^\/api\/ai\/data/, "");
      posRequests.push({ method: req.method ?? "", path, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined });
      const key = `${req.method} ${path}`;
      const planned = posReplies[key];
      const reply = (Array.isArray(planned) ? planned.shift() : planned) ?? refuse(404, `no fake reply for ${key}`);
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(reply.status ?? 200, { "Content-Type": "application/json", ...reply.headers }).end(reply.raw ?? JSON.stringify(reply.body));
      }, reply.delayMs ?? 0);
    });
  });
  posUrl = `http://127.0.0.1:${await listen(posServer)}/api/ai/data`;

  aiServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c)).on("end", () => {
      aiRequests.push(raw);
      const next = aiReplies.shift() ?? aiText("(no scripted reply)");
      if (JSON.parse(raw || "{}").stream) res.writeHead(200, { "Content-Type": "text/event-stream" }).end(toSse(next.body));
      else res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(next.body));
    });
  });
  aiUrl = `http://127.0.0.1:${await listen(aiServer)}/v1`;

  appServer = http.createServer((req, res) => handler(req, res));
  base = `http://127.0.0.1:${await listen(appServer)}`;
});
beforeEach(() => {
  posReplies = {};
  posRequests = [];
  aiReplies = [];
  aiRequests = [];
  useApp();
});
afterAll(async () => {
  for (const s of [appServer, aiServer, posServer]) await new Promise<void>((resolve) => s.close(() => resolve()));
  await pool.end();
});

// ---------- helpers ----------
const api = () => new PosDataApi(posUrl, DATA_TOKEN, { retryAfterMs: 10, timeoutMs: 1_000 });

/** Runs a tool the way the chat does (input checked, defaults filled in), with the POS data API. */
async function run(name: string, args: Record<string, unknown> = {}, caller: Caller = admin) {
  const spec = ALL_TOOLS.find((t) => t.name === name);
  if (!spec) throw new Error(`no tool ${name}`);
  const r = await runReadTool(spec, caller, z.object(spec.input).parse(args), new PosReports(api()));
  const text = r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
  return { isError: Boolean(r.isError), text, data: r.structuredContent as any };
}

// ---------- sample POS data (shapes from ai-tools.openapi.yaml) ----------
const TRIAL_BALANCE = [
  { id: "a1", parentId: null, code: "101", name: "Current Assets", type: "ASSET", isLedger: false, balance: 5000, balanceType: "DEBIT" },
  { id: "cash", parentId: "a1", code: "10101", name: "Cash", type: "ASSET", isLedger: true, balance: 3000, balanceType: "DEBIT" },
  { id: "banks", parentId: "a1", code: "10103", name: "Banks", type: "ASSET", isLedger: false, balance: 2000, balanceType: "DEBIT" },
  { id: "b1", parentId: "banks", code: "1010301", name: "Meezan Bank", type: "ASSET", isLedger: true, balance: 2500, balanceType: "DEBIT" },
  { id: "b2", parentId: "banks", code: "1010302", name: "HBL", type: "ASSET", isLedger: true, balance: 500, balanceType: "CREDIT" },
  { id: "cap", parentId: null, code: "301", name: "Capital", type: "EQUITY", isLedger: true, balance: 5000, balanceType: "CREDIT" },
];

// =====================================================================================================
describe("the POS data API client", () => {
  it("sends the data token as a Bearer token, JSON bodies and query filters, and returns data", async () => {
    posReplies["POST /report/profit-loss"] = ok({ netProfit: 1 });
    posReplies["GET /account/search"] = ok({ accounts: [] });
    const pos = api();
    expect(await pos.post("/report/profit-loss", { dateFrom: "2026-12-01", dateTo: "2026-12-18" })).toEqual({ netProfit: 1 });
    await pos.get("/account/search", { search: "cash", isLedger: undefined, page: 1, accountId: null, limit: "" });
    expect(posRequests.map((r) => r.auth)).toEqual([`Bearer ${DATA_TOKEN}`, `Bearer ${DATA_TOKEN}`]);
    expect(posRequests[0]!.body).toEqual({ dateFrom: "2026-12-01", dateTo: "2026-12-18" });
    expect(posRequests[1]!.query).toEqual({ search: "cash", page: "1" }); // empty filters are left out
  });

  const refusals: [string, PosReply, number, RegExp][] = [
    ["400: the AI may correct its input", refuse(400, "dateFrom is required"), 400, /dateFrom is required.*Correct the input/],
    ["403: the POS's message", refuse(403, "Reports are turned off for this business"), 403, /refused: Reports are turned off/],
    ["404: the POS's message", refuse(404, "Invoice not found"), 404, /Not found in the POS: Invoice not found/],
    ["500: unavailable, never guess", refuse(500, "boom"), 500, /unavailable; never guess/],
    ["503: unavailable", refuse(503, "down"), 503, /unavailable/],
    ["not JSON: unavailable", { status: 502, raw: "<html>Bad gateway</html>" }, 502, /unavailable/],
    ["success: false: unavailable", { status: 200, body: { success: false, message: "x" } }, 200, /unavailable/],
  ];
  it.each(refusals)("%s", async (_name, reply, status, message) => {
    posReplies["GET /branch"] = reply;
    const err = await api().get("/branch").catch((e) => e);
    expect(err).toBeInstanceOf(PosApiError);
    expect(err.status).toBe(status);
    expect(err.message).toMatch(message);
  });

  it("401: the token is spent: this call and every later one stop, without asking the POS again", async () => {
    posReplies["GET /branch"] = refuse(401, "Invalid or expired data token.");
    const pos = api();
    await expect(pos.get("/branch")).rejects.toThrow(EXPIRED_MESSAGE);
    expect(pos.expired).toBe(true);
    await expect(pos.get("/branch")).rejects.toThrow(EXPIRED_MESSAGE);
    expect(posRequests).toHaveLength(1);
  });

  it("429: waits and tries once more", async () => {
    posReplies["POST /report/trending-products"] = [refuse(429, "busy"), ok({ groups: [] })];
    expect(await api().post("/report/trending-products", {})).toEqual({ groups: [] });
    expect(posRequests).toHaveLength(2);
  });

  it("429 twice: busy, try again later", async () => {
    posReplies["POST /report/trending-products"] = [refuse(429, "busy"), refuse(429, "busy")];
    await expect(api().post("/report/trending-products", {})).rejects.toThrow(/busy/);
    expect(posRequests).toHaveLength(2);
  });

  it("no answer in time: unavailable", async () => {
    posReplies["GET /branch"] = { ...ok({}), delayMs: 1_500 };
    const err = await api().get("/branch").catch((e) => e);
    expect(err.message).toMatch(/unavailable/);
    expect(err.detail).toBe("no answer in time");
  });

  it("a redirect is not followed (the token only goes to POS_API_URL)", async () => {
    let elsewhere = 0;
    const other = http.createServer((_req, res) => {
      elsewhere++;
      res.end("{}");
    });
    const port = await listen(other);
    posReplies["GET /branch"] = { status: 302, headers: { Location: `http://127.0.0.1:${port}/steal` }, body: {} };
    const err = await api().get("/branch").catch((e) => e);
    await new Promise<void>((resolve) => other.close(() => resolve()));
    expect(err.message).toMatch(/unavailable/);
    expect(elsewhere).toBe(0);
  });
});

// =====================================================================================================
describe("the adapter: the AI gets only clean data, never the POS's raw answer", () => {
  // A raw POS answer with everything a database record carries: ids, tenant, flags, timestamps, nested objects.
  const RAW_EXTRAS = {
    tenantId: "TENANT-SECRET-ID",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedById: "USER-INTERNAL-ID",
    meta: { internalFlag: true, note: "INTERNAL-NOTE" },
  };

  it("profit and loss: only code, name, amount (and heading) per row; ids, flags and extra fields dropped", async () => {
    posReplies["POST /report/profit-loss"] = ok({
      ...RAW_EXTRAS,
      income: [{ id: "ACC-ID-1", parentId: "ACC-ID-0", code: "30101", name: "Sales", type: "INCOME", nature: "CREDIT", isLedger: true, balance: "1000.50", ...RAW_EXTRAS }],
      expenses: [],
      totalIncome: "1000.50",
      totalExpense: 0,
      netProfit: "1000.50",
    });
    const r = await run("get_profit_and_loss", { from: "2026-12-01", to: "2026-12-18" });
    expect(r.data.income).toEqual([{ code: "30101", name: "Sales", amount: 1000.5 }]);
    expect(r.data).toMatchObject({ totalIncome: 1000.5, netProfit: 1000.5 }); // text amounts become numbers
    for (const hidden of ["ACC-ID", "TENANT-SECRET-ID", "USER-INTERNAL-ID", "INTERNAL-NOTE", "internalFlag", "isLedger", "parentId", "nature"]) {
      expect(r.text).not.toContain(hidden);
    }
  });

  it("ledger: user, branch and reference ids are dropped; journal codes become words; times local", async () => {
    posReplies["GET /account/search"] = ok({ accounts: [{ id: "cash", code: "10101", name: "Cash", nature: "DEBIT", ...RAW_EXTRAS }] });
    posReplies["POST /account/ledger/cash"] = ok({
      ...RAW_EXTRAS,
      accountCode: "10101",
      accountName: "Cash",
      openingBalance: "100",
      entries: [{ date: "2026-12-01T05:00:00.000Z", refId: "REF-ID-9", refType: "CRV", narration: "Received", debit: "50", credit: 0, balance: 150, branch: "Main", branchId: "BRANCH-ID-1", userId: "USER-ID-1", user: "Ali", ...RAW_EXTRAS }],
      totalDebit: 150,
      totalCredit: 0,
      closingBalance: "150",
    });
    const r = await run("get_account_ledger", { account: "10101", from: "2026-12-01", to: "2026-12-18" });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.lines).toEqual([{ date: expect.stringMatching(/^2026-12-01 \d\d:\d\d$/), type: "Cash receipt voucher", narration: "Received", debit: 50, credit: 0, balance: 150, branch: "Main", by: "Ali" }]);
    for (const hidden of ["REF-ID-9", "BRANCH-ID-1", "USER-ID-1", "TENANT-SECRET-ID", "INTERNAL-NOTE"]) expect(r.text).not.toContain(hidden);
  });

  it("cash and bank: account ids are used only to find the banks, and never reach the AI", async () => {
    posReplies["POST /report/trial-balance"] = ok([
      { id: "BANKS-ID", parentId: null, code: "10103", name: "Banks", isLedger: false, balance: 100, balanceType: "DEBIT", ...RAW_EXTRAS },
      { id: "MEEZAN-ID", parentId: "BANKS-ID", code: "1010301", name: "Meezan Bank", isLedger: true, balance: "100", balanceType: "DEBIT", ...RAW_EXTRAS },
    ]);
    const r = await run("get_cash_and_bank_balances");
    expect(r.data.banks).toEqual([{ code: "1010301", name: "Meezan Bank", balance: 100 }]);
    expect(r.text).not.toMatch(/BANKS-ID|MEEZAN-ID|TENANT-SECRET-ID/);
  });

  it.each([
    ["a figure that is not a number", { income: [], expenses: [], totalIncome: "abc", totalExpense: 0, netProfit: 0 }, /totalIncome/],
    ["rows that are not a list", { income: "oops", expenses: [], totalIncome: 0, totalExpense: 0, netProfit: 0 }, /income/],
    ["a row without a code", { income: [{ name: "Sales", balance: 1 }], expenses: [], totalIncome: 1, totalExpense: 0, netProfit: 1 }, /income\.0\.code/],
    ["no data at all", null, /\(answer\)/],
  ])("an answer of the wrong shape (%s) = data unavailable, the reason in our diary", async (_name, data, where) => {
    posReplies["POST /report/profit-loss"] = ok(data);
    const r = await run("get_profit_and_loss");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/unavailable; never guess/);
    const err = await new PosReports(api()).profitAndLoss("2026-12-01", "2026-12-18").catch((e) => e);
    expect(err).toBeInstanceOf(PosApiError);
    expect(err.detail).toMatch(where);
  });
});

// =====================================================================================================
describe("reports through the POS", () => {
  it("profit and loss: the POS's totals as given, rows converted, headings marked, zero rows left out", async () => {
    posReplies["POST /report/profit-loss"] = ok({
      income: [
        { id: "i1", parentId: null, code: "301", name: "Revenue", type: "INCOME", isLedger: false, balance: 1000.5 },
        { id: "i2", parentId: "i1", code: "30101", name: "Sales", type: "INCOME", isLedger: true, balance: "1000.5" },
        { id: "i3", parentId: "i1", code: "30102", name: "Other income", type: "INCOME", isLedger: true, balance: 0 },
      ],
      expenses: [{ id: "e1", parentId: null, code: "40101", name: "Rent", type: "EXPENSE", isLedger: true, balance: 1300 }],
      totalIncome: 1000.5,
      totalExpense: 1300,
      netProfit: -299.5,
    });
    const r = await run("get_profit_and_loss", { from: "2026-12-01", to: "2026-12-18" });
    expect(r.isError, r.text).toBe(false);
    expect(posRequests).toEqual([expect.objectContaining({ method: "POST", path: "/report/profit-loss", body: { dateFrom: "2026-12-01", dateTo: "2026-12-18" } })]);
    expect(r.data.income).toEqual([
      { code: "301", name: "Revenue", amount: 1000.5, heading: true },
      { code: "30101", name: "Sales", amount: 1000.5 },
    ]);
    expect(r.data).toMatchObject({ totalIncome: 1000.5, totalExpense: 1300, netProfit: -299.5, result: "loss", period: { from: "2026-12-01", to: "2026-12-18" } });
    expect(r.data.basis).toMatch(/POS/);
  });

  it("profit and loss: default dates are the start of the year to today", async () => {
    posReplies["POST /report/profit-loss"] = ok({ income: [], expenses: [], totalIncome: 0, totalExpense: 0, netProfit: 0 });
    await run("get_profit_and_loss");
    expect(posRequests[0]!.body).toEqual({ dateFrom: yearStartLocal(), dateTo: todayLocal() });
  });

  it("a missing headline figure is 'unavailable', never a made-up 0", async () => {
    posReplies["POST /report/profit-loss"] = ok({ income: [], expenses: [], totalIncome: 10, totalExpense: 5 });
    const r = await run("get_profit_and_loss");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/unavailable; never guess/);
    const err = await new PosReports(api()).profitAndLoss("2026-12-01", "2026-12-18").catch((e) => e);
    expect(err.detail).toMatch(/unexpected profit and loss answer: netProfit/); // for our diary
  });

  it("balance sheet: totals as given (equity includes retained earnings)", async () => {
    posReplies["POST /report/balance-sheet"] = ok({
      assets: [{ id: "x", code: "10101", name: "Cash", isLedger: true, balance: 3000 }],
      liabilities: [],
      equity: [{ id: "y", code: "301", name: "Capital", isLedger: true, balance: 2500 }],
      retainedEarnings: 500,
      totalAssets: 3000,
      totalLiabilities: 0,
      totalEquity: 3000,
    });
    const r = await run("get_balance_sheet", { as_of: "2026-12-18" });
    expect(posRequests[0]!.body).toEqual({ date: "2026-12-18" });
    expect(r.data).toMatchObject({ totalAssets: 3000, totalEquity: 3000, retainedEarnings: 500, totalLiabilitiesAndEquity: 3000, isBalanced: true });
  });

  it("trial balance: debit and credit columns; totals add up posting accounts only (not headings)", async () => {
    posReplies["POST /report/trial-balance"] = ok(TRIAL_BALANCE);
    const r = await run("get_trial_balance", { as_of: "2026-12-18" });
    expect(r.data.accounts.find((a: any) => a.code === "1010302")).toMatchObject({ debit: 0, credit: 500 });
    expect(r.data.accounts.find((a: any) => a.code === "101")).toMatchObject({ heading: true });
    expect(r.data).toMatchObject({ totalDebit: 5500, totalCredit: 5500, isBalanced: true });
  });

  it("cash and bank: account 10101, the accounts under 10103, a credit bank balance = overdrawn", async () => {
    posReplies["POST /report/trial-balance"] = ok(TRIAL_BALANCE);
    const r = await run("get_cash_and_bank_balances", { as_of: "2026-12-18" });
    expect(r.data.cash).toEqual([{ code: "10101", name: "Cash", balance: 3000 }]);
    expect(r.data.banks).toEqual([
      { code: "1010301", name: "Meezan Bank", balance: 2500 },
      { code: "1010302", name: "HBL", balance: -500, overdrawn: true },
    ]);
    expect(r.data).toMatchObject({ totalCash: 3000, totalBank: 2000, total: 5000 });
  });

  it("cash and bank: no cash row = a zero balance", async () => {
    posReplies["POST /report/trial-balance"] = ok([]);
    const r = await run("get_cash_and_bank_balances");
    expect(r.data).toMatchObject({ cash: [{ code: "10101", balance: 0 }], banks: [], total: 0 });
  });

  it("chart of accounts: nested accounts flattened, balances from the trial balance on each normal side", async () => {
    posReplies["GET /account/search"] = ok({
      accounts: [
        {
          id: "a1", code: "101", name: "Current Assets", type: "ASSET", nature: "DEBIT", isActive: true, isLedger: false,
          children: [{ id: "cash", code: "10101", name: "Cash", type: "ASSET", nature: "DEBIT", parentId: "a1", isActive: true, isLedger: true }],
        },
        { id: "cap", code: "301", name: "Capital", type: "EQUITY", nature: "CREDIT", isActive: true, isLedger: true },
        { id: "old", code: "999", name: "Closed", type: "ASSET", nature: "DEBIT", isActive: false, isLedger: true },
      ],
      pagination: { total: 3 },
    });
    posReplies["POST /report/trial-balance"] = ok(TRIAL_BALANCE);
    const r = await run("list_accounts", { as_of: "2026-12-18" });
    expect(r.data.accounts.map((a: any) => [a.code, a.balance, a.parentCode])).toEqual([
      ["101", 5000, null],
      ["10101", 3000, "101"],
      ["301", 5000, null],
    ]);
  });

  it("ledger: the account found by name, opening balance included, the most recent lines kept", async () => {
    posReplies["GET /account/search"] = ok({
      accounts: [
        { id: "cash", code: "10101", name: "Cash", type: "ASSET", nature: "DEBIT" },
        { id: "pc", code: "10104", name: "Petty Cash", type: "ASSET", nature: "DEBIT" },
      ],
    });
    posReplies["POST /account/ledger/cash"] = ok({
      accountName: "Cash",
      accountCode: "10101",
      accountNature: "DEBIT",
      openingBalance: 100,
      entries: [
        { date: "2026-12-01T05:00:00.000Z", refType: "S", narration: "Sale", debit: 50, credit: 0, balance: 150 },
        { date: "2026-12-02T05:00:00.000Z", refType: "EXP", narration: "Rent", debit: 0, credit: 30, balance: 120 },
        { date: "2026-12-03T05:00:00.000Z", refType: "S", narration: "Sale", debit: 80, credit: 0, balance: 200 },
      ],
      totalDebit: 230,
      totalCredit: 30,
      closingBalance: 200,
    });
    const r = await run("get_account_ledger", { account: "Cash", from: "2026-12-01", to: "2026-12-18", limit: 2 });
    expect(r.isError, r.text).toBe(false);
    expect(posRequests[1]).toMatchObject({ path: "/account/ledger/cash", body: { dateFrom: "2026-12-01", dateTo: "2026-12-18", isOpeningBalance: true } });
    expect(r.data).toMatchObject({ openingBalance: 100, closingBalance: 200, lineCount: 3, omittedEarlierLines: 1 });
    expect(r.data.lines.map((l: any) => [l.type, l.balance])).toEqual([["Expense", 120], ["Sale", 200]]);
  });

  it("ledger: several matching accounts = ask which one", async () => {
    posReplies["GET /account/search"] = ok({
      accounts: [
        { id: "b1", code: "1010301", name: "Meezan Bank" },
        { id: "b2", code: "1010302", name: "Bank Alfalah" },
      ],
    });
    const r = await run("get_account_ledger", { account: "bank" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Several accounts match "bank"/);
  });
});

// =====================================================================================================
describe("which tools use the POS API", () => {
  const REPORTS = ["get_profit_and_loss", "get_balance_sheet", "get_trial_balance", "get_cash_and_bank_balances", "get_account_ledger", "list_accounts"];

  it("only the 6 report tools (accounting rules) have a POS API version", () => {
    expect(ALL_TOOLS.filter((t) => t.api).map((t) => t.name).sort()).toEqual([...REPORTS].sort());
  });

  // General searches and lists, the tools left for later (sales invoices, products) and the ones with no POS API yet
  it.each([
    ["list_sales_invoices", {}],
    ["get_sales_invoice", { invoice_number: "1" }],
    ["list_purchase_invoices", {}],
    ["search_parties", { query: "a" }],
    ["search_products", { query: "a" }],
    ["list_expenses", {}],
    ["get_sales_summary", {}],
    ["get_outstanding_invoices", {}],
    ["get_business_profile", {}],
  ])("%s uses database queries, even with a data token", async (name, args) => {
    const r = await run(name, args);
    expect(posRequests).toHaveLength(0);
    expect(r.text).not.toMatch(/could not load/);
  });

  it("a cashier's searches still cover only their own records", async () => {
    const r = await run("list_sales_invoices", {}, cashier);
    expect(r.isError, r.text).toBe(false);
    expect(posRequests).toHaveLength(0);
    expect(r.data.scope).toMatch(/Only records created by/);
  });

  it("an admins-only report is still refused to a cashier before the POS is asked", async () => {
    const r = await run("get_profit_and_loss", {}, cashier);
    expect(r.isError).toBe(true);
    expect(posRequests).toHaveLength(0);
  });
});

// =====================================================================================================
describe("the POS chat with a data token (/api/agent/message)", () => {
  async function posToken(caller: Caller = admin) {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: "sadahisab-pos", aud: "sadahisab-ai", sub: caller.userId, tid: caller.tenantId, jti: randomUUID(), iat: now, exp: now + 60 };
    return new SignJWT(claims as JWTPayload).setProtectedHeader({ alg: "HS256", kid: "v1" }).sign(new TextEncoder().encode(SECRET));
  }
  async function ask(headers: Record<string, string>, path = "/api/agent/message") {
    const res = await fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ message: "Did I make a profit this month?" }),
    });
    return { res, body: (await res.json().catch(() => ({}))) as any };
  }
  const PNL = ok({ income: [], expenses: [], totalIncome: 900, totalExpense: 400, netProfit: 500 });

  it("the tools ask the POS with the data token; the token never reaches the AI", async () => {
    aiReplies = [aiToolCall("get_profit_and_loss", { from: "2026-12-01", to: "2026-12-18" }), aiText("Yes, a profit of **PKR 500**.")];
    posReplies["POST /report/profit-loss"] = PNL;
    const r = await ask({ Authorization: `Bearer ${await posToken()}`, "X-POS-Data-Token": DATA_TOKEN });
    expect(r.res.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ reply: "Yes, a profit of **PKR 500**.", toolsUsed: ["get_profit_and_loss"] });
    expect(posRequests).toHaveLength(1);
    expect(posRequests[0]!.auth).toBe(`Bearer ${DATA_TOKEN}`);
    expect(aiRequests).toHaveLength(2);
    expect(aiRequests[1]).toContain('\\"netProfit\\":500'); // the POS's figure went to the AI
    for (const sent of aiRequests) expect(sent).not.toContain(DATA_TOKEN);
  });

  it("without a data token the tools use SQL, as before", async () => {
    aiReplies = [aiToolCall("get_profit_and_loss", { from: "2026-12-01", to: "2026-12-18" }), aiText("done")];
    const r = await ask({ Authorization: `Bearer ${await posToken()}` });
    expect(r.res.status).toBe(200);
    expect(posRequests).toHaveLength(0);
    expect(aiRequests[1]).toContain("journal entries"); // the SQL report's basis
  });

  it("POS_API_URL not set: a data token is ignored and the tools use SQL", async () => {
    useApp({ posApiUrl: null });
    aiReplies = [aiToolCall("get_profit_and_loss", {}), aiText("done")];
    const r = await ask({ Authorization: `Bearer ${await posToken()}`, "X-POS-Data-Token": DATA_TOKEN });
    expect(r.res.status).toBe(200);
    expect(posRequests).toHaveLength(0);
  });

  it("a data token that is not token-shaped is refused (400), before the AI is asked", async () => {
    const r = await ask({ Authorization: `Bearer ${await posToken()}`, "X-POS-Data-Token": "not a token; DROP" });
    expect(r.res.status).toBe(400);
    expect(r.body.error).toMatch(/X-POS-Data-Token/);
    expect(aiRequests).toHaveLength(0);
  });

  it("the POS refuses the data token (401): the user is asked to send the question again, the AI is not asked again", async () => {
    aiReplies = [aiToolCall("get_profit_and_loss", {}), aiText("should not be used")];
    posReplies["POST /report/profit-loss"] = refuse(401, "Invalid or expired data token.");
    const r = await ask({ Authorization: `Bearer ${await posToken()}`, "X-POS-Data-Token": DATA_TOKEN });
    expect(r.res.status).toBe(200);
    expect(r.body.reply).toBe(DATA_ACCESS_EXPIRED_REPLY);
    expect(aiRequests).toHaveLength(1);
  });

  it("streamed: the same, with the expired reply streamed as text", async () => {
    aiReplies = [aiToolCall("get_profit_and_loss", {})];
    posReplies["POST /report/profit-loss"] = refuse(401, "expired");
    const res = await fetch(`${base}/api/agent/message/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${await posToken()}`, "X-POS-Data-Token": DATA_TOKEN },
      body: JSON.stringify({ message: "profit?" }),
    });
    const text = await res.text();
    expect(text).toContain("event: delta");
    expect(text).toContain("event: done");
    expect(text).toContain("Please send your question again");
  });

  it("our own chat page (cookie sign-in) never uses a data token", async () => {
    const login = await fetch(`${base}/chat/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER_A, password: PASSWORD }),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    aiReplies = [aiToolCall("get_profit_and_loss", {}), aiText("done")];
    const r = await ask({ Cookie: cookie, "X-POS-Data-Token": DATA_TOKEN }, "/chat/api/message");
    expect(r.res.status, JSON.stringify(r.body)).toBe(200);
    expect(posRequests).toHaveLength(0);
  });
});
