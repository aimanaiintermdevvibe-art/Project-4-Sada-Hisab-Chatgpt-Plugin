/**
 * check-pos-api.ts: tries our REPORT tools against the real POS data API, with the test token from the POS team.
 * (Only the reports use the POS API; general searches and lists use database queries.)
 *
 *   1. In .env:  POS_API_URL=http://<POS API address>/api/ai/data
 *                POS_TEST_TOKEN=<the test token>   (lasts up to 8 hours; never commit it)
 *   2. npm run pos:check            each report tool's answer through the POS, shortened
 *      npm run pos:check -- --raw   the field names and types the POS sends (no values), to check that the
 *                                   tools read the right fields
 *
 * The token is never printed.
 */
import { z } from "zod";
import type { Caller } from "../src/auth/caller.js";
import { config } from "../src/config.js";
import { todayLocal } from "../src/db/time.js";
import { PosReports } from "../src/pos/adapter.js";
import { PosApiError, PosDataApi } from "../src/pos/data-api.js";
import { ALL_TOOLS } from "../src/server.js";

const token = process.env.POS_TEST_TOKEN?.trim();
if (!config.POS_API_URL || !token) {
  console.error("Set POS_API_URL and POS_TEST_TOKEN in .env first.");
  process.exit(1);
}
const pos = new PosDataApi(config.POS_API_URL, token);
const today = todayLocal();
const monthStart = `${today.slice(0, 8)}01`;

// The POS reads the real user from the token. The report tools are for admins, so we act as one.
const caller: Caller = {
  userId: "pos-check",
  username: "pos-check",
  fullName: "POS check",
  role: "ADMIN",
  tenantId: "pos-check",
  businessName: "(from the token)",
  branchId: null,
  branchName: null,
};

/** Field names and types, without values: { totalIncome: number, income: [12 × { code: string, ... }] } */
function shape(value: unknown, depth = 0): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return value.length ? `[${value.length} × ${shape(value[0], depth + 1)}]` : "[]";
  if (typeof value !== "object") return typeof value;
  if (depth >= 4) return "{...}";
  const fields = Object.entries(value as Record<string, unknown>).map(([k, v]) => `${k}: ${shape(v, depth + 1)}`);
  return `{ ${fields.join(", ")} }`;
}

const problem = (err: unknown) =>
  err instanceof PosApiError ? `${err.status || "no answer"}: ${err.detail || err.message}` : (err as Error).message;

async function raw(): Promise<void> {
  const calls: ["GET" | "POST", string, Record<string, unknown>][] = [
    ["POST", "/report/profit-loss", { dateFrom: monthStart, dateTo: today }],
    ["POST", "/report/balance-sheet", { date: today }],
    ["POST", "/report/trial-balance", { date: today }],
    ["GET", "/account/search", { search: "10101", limit: 3 }],
  ];
  for (const [method, path, input] of calls) {
    try {
      const data = method === "GET" ? await pos.get(path, input as Record<string, string>) : await pos.post(path, input);
      console.log(`\n${method} ${path}\n  ${shape(data)}`);
      // The ledger of the first account found (Cash)
      const first = (data as { accounts?: { id?: string }[] })?.accounts?.[0]?.id;
      if (first) {
        const ledger = await pos.post(`/account/ledger/${encodeURIComponent(first)}`, { dateFrom: monthStart, dateTo: today, isOpeningBalance: true });
        console.log(`POST /account/ledger/{id}\n  ${shape(ledger)}`);
      }
    } catch (err) {
      console.log(`\n${method} ${path}\n  FAILED ${problem(err)}`);
    }
  }
}

async function tools(): Promise<void> {
  const checks: [string, Record<string, unknown>][] = [
    ["get_profit_and_loss", { from: monthStart, to: today }],
    ["get_balance_sheet", {}],
    ["get_trial_balance", {}],
    ["get_cash_and_bank_balances", {}],
    ["list_accounts", { only_with_balance: true }],
    ["get_account_ledger", { account: "10101", from: monthStart, limit: 5 }],
  ];
  for (const [name, input] of checks) {
    const spec = ALL_TOOLS.find((t) => t.name === name);
    if (!spec?.api) continue;
    const started = Date.now();
    try {
      // Exactly what the AI would get: the POS answer cleaned by the adapter, then the tool's answer
      const result = await spec.api(z.object(spec.input).parse(input), new PosReports(pos), caller);
      const text = JSON.stringify(result);
      console.log(`\nOK ${name} (${Date.now() - started} ms)\n  ${text.length > 600 ? `${text.slice(0, 600)} ...` : text}`);
    } catch (err) {
      console.log(`\nFAILED ${name}: ${problem(err)}`);
    }
  }
}

console.log(`POS data API: ${config.POS_API_URL}`);
await (process.argv.includes("--raw") ? raw() : tools());
