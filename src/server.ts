/**
 * server.ts: sets up the clerk (the MCP server).
 *
 * Every time a question arrives, this file prepares a fresh clerk who knows:
 *   1. who he is serving (the signed-in user and their business),
 *   2. what rules to follow (the instruction sheet for ChatGPT),
 *   3. which questions he can answer (16 questions, all read-only).
 *
 * After answering, the clerk is sent home, so customers never mix.
 */

// The ready-made clerk from the MCP toolkit (we give him a name, rules and questions below)
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
// The customer's ID card: who is asking and which business they belong to
import type { Caller } from "./auth/caller.js";
// Settings from .env (currency PKR, Pakistan time)
import { config } from "./config.js";
// Puts each question on the counter:
// read-only and locked to the customer's business
import { registerReadTool } from "./tools/framework.js";
// Who may see what, by role
import { seesWholeBusiness } from "./tools/access.js";
// The 8 folders of questions the clerk can answer
import { accountTools } from "./tools/accounts.js";
import { businessTools } from "./tools/business.js";
import { expenseTools } from "./tools/expenses.js";
import { partyTools } from "./tools/parties.js";
import { productTools } from "./tools/products.js";
import { purchaseTools } from "./tools/purchases.js";
import { reportTools } from "./tools/reports.js";
import { salesTools } from "./tools/sales.js";

// The menu: all 8 folders joined into one list of 16 questions
export const ALL_TOOLS = [
  ...businessTools, // 1: business profile
  ...salesTools, // 3: list invoices, one invoice, sales summary
  ...purchaseTools, // 2: list bills, one bill
  ...partyTools, // 2: customers/vendors, who owes whom
  ...accountTools, // 3: accounts, ledger, cash & bank
  ...reportTools, // 3: trial balance, profit & loss, balance sheet
  ...expenseTools, // 1: expenses
  ...productTools, // 1: products & stock
];

// The questions this customer may ask: everything for an ADMIN; other roles do not get the admins-only
// business-wide reports (accounts, ledger, cash & bank, trial balance, profit & loss, balance sheet).
export const toolsFor = (caller: Caller) => ALL_TOOLS.filter((tool) => !tool.adminOnly || seesWholeBusiness(caller));

// The instruction sheet the clerk hands to ChatGPT (a briefing for a new helper).
// It says: read-only, money in PKR, Pakistan dates, where to start, mention warnings, format money nicely.
// ${config.CURRENCY} and ${config.BUSINESS_TIMEZONE} are filled in from .env.
// Our own chat page (src/chat/agent.ts) gives the same sheet to its AI.
export const INSTRUCTIONS =`Saada Hisaab is an accounting, invoicing and inventory app for businesses in Pakistan (FBR digital invoicing).
These tools read the signed-in user's own business data. They are read-only: they cannot create, change or delete anything.
- Amounts are in ${config.CURRENCY}. Dates are YYYY-MM-DD in ${config.BUSINESS_TIMEZONE} time.
- If you do not know which period has data, call get_business_profile first; it returns the data date range.
- Sales tools (list_sales_invoices, get_sales_summary) count invoices. Accounting reports (get_profit_and_loss,
  get_balance_sheet, get_trial_balance, get_account_ledger) use journal entries. The two can differ; say which one you used.
- If a result contains "warning", tell the user about it in plain words.
- Present money with thousands separators and the currency. Keep invoice numbers exactly as returned.
- If a result contains "scope", the figures cover only the user's own records (their role is not admin): say so.`;

/**
 * Opens the counter for one customer (`caller`). 
 * Called by app.ts for every question,
 * after the sign-in ticket is checked.
 */
export function buildServer(caller: Caller): McpServer {
  // Step 1: create a clerk named "Saada Hisaab" (version 0.1.0) and give him the instruction sheet
  const server = new McpServer(
    { name: "saada-hisaab", title: "Saada Hisaab", version: "0.1.0" },
    { instructions: INSTRUCTIONS },
  );

  // Step 2: put the questions this customer may ask on his counter (all 16 for an admin), each read-only
  // and locked to this customer's business (and, for non-admins, to their own records)
  for (const tool of toolsFor(caller)) registerReadTool(server, caller, tool);

  // Step 3: hand the ready clerk back to app.ts, which lets him answer the question
  return server;
}
