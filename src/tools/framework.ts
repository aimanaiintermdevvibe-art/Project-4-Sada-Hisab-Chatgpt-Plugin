/**
 * framework.ts: the clerk's rulebook.
 *
 * All 16 questions follow the same rules, written here once:
 *   1. how a question must be described (its form),
 *   2. that it can only read, never change,
 *   3. that it only opens this business's drawer,
 *   4. what to say if something goes wrong,
 *   5. what to write in the diary (logs),
 *   6. where the records come from: the locked drawer (SQL), or the POS head office (the POS data API,
 *      src/pos/data-api.ts) when the POS sent the customer's pass (a data token) with the question.
 * The same rules serve both counters: the ChatGPT/Claude plugin and our own chat page (src/chat/).
 */

// The ready-made clerk from the MCP toolkit
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
// The standard shape of an answer the clerk gives back
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
// The form checker: makes sure the customer's details are correct (e.g. a real date) before any work starts
import { z } from "zod";
// The customer's ID card: who is asking and which business they belong to
import type { Caller } from "../auth/caller.js";
// The ticket type needed for these questions: "read"
import { SCOPE_READ } from "../auth/scopes.js";
// withTenant = the locked drawer that opens only one business's records; TenantDb = the key to that drawer
import { withTenant, type TenantDb } from "../db/tenant.js";
// The POS head office window, through its translator (used only when the POS sent a data token with the question)
import type { PosReports } from "../pos/adapter.js";
import type { PosApiError } from "../pos/data-api.js";
// Who may see what, by role: admins see the whole business, other roles only their own records
import { seesWholeBusiness } from "./access.js";

// A "polite" error: its message is safe to show the customer (e.g. "Invoice not found").
export class ToolError extends Error {}

// The form each of the 16 questions fills in. (S = this question's own input form.)
export interface ReadToolSpec<S extends z.ZodRawShape> {
  // Internal name, e.g. get_sales_summary
  name: string;
  // Name shown to people, e.g. "Sales summary"
  title: string;
  // What ChatGPT reads to decide WHEN to use this question: what it returns and when to use it
  description: string;
  // Details the customer must give, e.g. from date and to date
  input: S;
  // Business-wide figures (e.g. profit and loss): only an ADMIN may ask this question (see access.ts).
  // Other roles are not even offered it, and it refuses to run for them.
  adminOnly?: boolean;
  // The actual work: go to the drawer and fetch the records.
  // It receives: args = the customer's details (already checked), db = the drawer key, caller = who is asking.
  // It gives back the answer when done (Promise = "I'll reply when finished").
  run: (args: z.infer<z.ZodObject<S>>, db: TenantDb, caller: Caller) => Promise<Record<string, unknown>>;
  // The same work through the POS head office: ask the POS reports, with the customer's own pass.
  // `pos` is the translator (pos/adapter.ts): it hands over only clean data, never the POS's raw answers.
  // Only the reports have it (their figures follow accounting rules, so they must match the POS reports);
  // general searches and lists use `run`. Used only when the POS sent a data token with the question (its
  // chat). ChatGPT/Claude and our own chat page have no pass, so they always use `run`.
  api?: (args: z.infer<z.ZodObject<S>>, pos: PosReports, caller: Caller) => Promise<Record<string, unknown>>;
}

// Technical helper (safe to skip): while a question is being written, its form keeps every exact detail
// so mistakes are caught; then it is turned into a general form so all 16 fit into one list.
export function defineTool<S extends z.ZodRawShape>(spec: ReadToolSpec<S>): ReadToolSpec<z.ZodRawShape> {
  return spec as unknown as ReadToolSpec<z.ZodRawShape>;
}

// Four stickers that tell ChatGPT the question is harmless (so it doesn't need to ask "Are you sure?"):
//   readOnly: yes          = it only reads
//   destructive: no        = it never deletes or changes anything
//   idempotent: yes        = asking twice gives the same answer and does no harm
//   openWorld: no          = it only looks in our records, not the internet
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

// "Sign-in needed" sign: the user must sign in (OAuth) and hold a "read" ticket.
// This is why ChatGPT shows a Connect / Sign in button.
const SECURITY_META = { securitySchemes: [{ type: "oauth2", scopes: [SCOPE_READ] }] };

// Puts one question on the clerk's counter. Called 16 times by server.ts (once per question).
export function registerReadTool(server: McpServer, caller: Caller, spec: ReadToolSpec<z.ZodRawShape>): void {
  // ---- Part A: set the question up on the counter ----
  server.registerTool(
    spec.name, // question's internal name
    {
      title: spec.title, // question's title
      description: spec.description, // when ChatGPT should use it
      inputSchema: spec.input, // input form (the form checker uses it)
      annotations: { title: spec.title, ...READ_ONLY }, // the four "harmless" stickers
      _meta: SECURITY_META, // the "sign-in needed" sign
    },

    // ---- Part B: what happens each time a customer asks this question ----
    // args = the details ChatGPT sent (e.g. dates). The steps are written once in runReadTool below,
    // so our own chat page follows exactly the same steps.
    (args: unknown) => runReadTool(spec, caller, args),
  );
}

// Answers one question for one customer: fetch the records, do the work, write the diary.
// Used by the ChatGPT/Claude plugin (above) and by our own chat page (src/chat/agent.ts).
// args = the details the AI sent, already checked by the form checker.
// pos = the POS head office window, only when the POS sent a data token; otherwise the locked drawer is used.
export async function runReadTool(
  spec: ReadToolSpec<z.ZodRawShape>,
  caller: Caller,
  args: unknown,
  pos?: PosReports,
): Promise<CallToolResult> {
  // Start the stopwatch (to note how long the answer took)
  const started = Date.now();

  // An admins-only question asked by another role: refuse politely (a second safety net; it is not offered to them).
  if (spec.adminOnly && !seesWholeBusiness(caller)) {
    log(spec.name, caller, started, "not_allowed");
    return {
      isError: true,
      content: [{ type: "text", text: `Only an admin can see this business-wide report. ${caller.fullName} is a ${caller.role}.` }],
    };
  }

  // Where the records come from: the POS head office (the POS sent a pass and this question has `api`),
  // otherwise the locked drawer. Written in the diary as "pos_api" or "sql".
  const checked = args as z.infer<z.ZodObject<z.ZodRawShape>>;
  const source = pos && spec.api ? "pos_api" : "sql";

  // "try" = do the work; if anything breaks, jump to "catch" below
  try {
    const data =
      pos && spec.api
        ? await spec.api(checked, pos, caller)
        : // The locked drawer for THIS business only: caller.tenantId = which business; db = the drawer key.
          await withTenant(caller.tenantId, (db) => spec.run(checked, db, caller));
    // Success: write "ok" in the diary
    log(spec.name, caller, started, "ok", { source });
    // Give the answer twice: as text (for ChatGPT to read) and as a neat table (for in-chat screens later)
    return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
  } catch (err) {
    // Something went wrong. err = what went wrong.

    // Case 1: a polite error (e.g. "Invoice not found", or the POS refused), so tell the customer the real message
    if (err instanceof ToolError) {
      const posStatus = (err as Partial<PosApiError>).status;
      const extra = posStatus === undefined ? { source } : { source, posStatus, detail: (err as PosApiError).detail };
      log(spec.name, caller, started, posStatus === undefined ? "user_error" : "pos_refused", extra);
      return { isError: true, content: [{ type: "text", text: err.message }] };
    }

    // Case 2: an unexpected problem inside the shop.
    // Write the real details in OUR diary, but show the customer only a general message
    // (inside details stay hidden from outsiders, for security).
    log(spec.name, caller, started, "error", { source }, err);
    return {
      isError: true,
      content: [{ type: "text", text: "Saada Hisaab could not load this data right now. Please try again." }],
    };
  }
}

// The diary: writes one line after every question. It never writes the customer's data, and never the pass.
// tool = which question, caller = who asked, started = stopwatch start,
// outcome = ok / user_error / pos_refused / error, extra = e.g. where the records came from (source),
// err = what went wrong (only when there was a problem; "?" means it can be left out)
function log(tool: string, caller: Caller, started: number, outcome: string, extra: Record<string, unknown> = {}, err?: unknown): void {
  // One diary line:
  const entry: Record<string, unknown> = {
    level: outcome === "error" ? "error" : "info", // "error" for real problems, otherwise just "info"
    tool, // which question was asked
    tenant: caller.tenantId.slice(0, 8), // which business: only the first 8 characters of its ID (privacy)
    ms: Date.now() - started, // how long it took, in milliseconds (1000 ms = 1 second)
    outcome, // ok, user_error, pos_refused or error
    ...extra, // source = where the records came from (pos_api or sql); posStatus = the POS's refusal code
  };
  // If there was a problem, also note what went wrong
  if (err) entry.error = err instanceof Error ? err.message : String(err);
  // Write the line into the server's logs (on Render: the Logs tab).
  // "console.error" is just the diary channel; it does not mean every line is an error.
  console.error(JSON.stringify(entry));
}
