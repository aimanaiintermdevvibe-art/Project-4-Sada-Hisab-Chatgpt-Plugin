/**
 * agent.ts: the CHAT CLERK of our own chat page.
 *
 * For every question typed on /chat it:
 *   1. writes a briefing for the AI: who is asking, today's date, which dates have data, the rules,
 *   2. sends the conversation and the menu of 16 questions (tools) to the AI,
 *   3. when the AI asks for data, runs that question with the SAME code as the ChatGPT/Claude plugin
 *      (runReadTool): from the locked drawer, or from the POS head office when the POS sent the customer's
 *      pass (data token) with the question, so the AI only ever sees this customer's business,
 *   4. repeats until the AI writes its final answer (at most MAX_ROUNDS times).
 * The business is always taken from the customer's sign-in, never from what the AI sends.
 */
import { z } from "zod";
import type { Caller } from "../auth/caller.js";
import { config, type AiSettings } from "../config.js";
import { Params, withTenant } from "../db/tenant.js";
import { localDate, todayLocal } from "../db/time.js";
import type { PosReports } from "../pos/adapter.js";
import { ALL_TOOLS, INSTRUCTIONS, toolsFor } from "../server.js";
import { accessSummary, onlyOwn, seesWholeBusiness } from "../tools/access.js";
import { runReadTool } from "../tools/framework.js";
import { AiError, chatCompletion, type ChatMessage, type ToolCall, type ToolDefinition } from "./ai-client.js";

/** Most AI calls for one question (each tool round is one call). Keeps free quota safe from loops. */
const MAX_ROUNDS = 6;
/** Longest tool result handed to the AI (characters). Very long lists are cut. */
const MAX_TOOL_RESULT_CHARS = 40_000;

/** One line of the conversation as the chat page sends it. */
export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface ChatAnswer {
  reply: string;
  /** The questions (tools) that were run to answer, e.g. ["get_sales_summary"]. */
  toolsUsed: string[];
  /** The model that gave the last answer (the main one, or a backup when it was busy). */
  model: string;
}

const TOOL_BY_NAME = new Map(ALL_TOOLS.map((t) => [t.name, t]));

// ---------- The menu of 16 questions, in the format the AI expects ----------

/** JSON Schema parts every provider accepts (Gemini is the strictest). Everything else is left out. */
const SCHEMA_KEYS = ["type", "description", "enum", "minimum", "maximum", "minLength", "maxLength", "required"];

/** Keeps only the portable parts of a JSON Schema; a default value is moved into the description. */
function portableSchema(node: unknown): unknown {
  if (!node || typeof node !== "object" || Array.isArray(node)) return node;
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of SCHEMA_KEYS) if (src[key] !== undefined) out[key] = src[key];
  if (src.properties && typeof src.properties === "object") {
    out.properties = Object.fromEntries(Object.entries(src.properties).map(([k, v]) => [k, portableSchema(v)]));
  }
  if (src.items) out.items = portableSchema(src.items);
  if (src.default !== undefined) {
    const description = typeof out.description === "string" ? out.description : "";
    if (!/default/i.test(description)) out.description = `${description} Default: ${JSON.stringify(src.default)}.`.trim();
  }
  return out;
}

export const TOOL_DEFINITIONS: ToolDefinition[] = ALL_TOOLS.map((tool) => {
  // io: "input" = fields with a default value are optional for the AI.
  const schema = portableSchema(z.toJSONSchema(z.object(tool.input), { io: "input" })) as { properties?: object };
  const hasDetails = Object.keys(schema.properties ?? {}).length > 0;
  return {
    type: "function",
    function: { name: tool.name, description: tool.description, ...(hasDetails ? { parameters: schema } : {}) },
  };
});

/** The menu for this user: all 16 for an admin; other roles do not get the admins-only reports. */
const definitionsFor = (caller: Caller): ToolDefinition[] => {
  const allowed = new Set(toolsFor(caller).map((t) => t.name));
  return TOOL_DEFINITIONS.filter((d) => allowed.has(d.function.name));
};

// ---------- The briefing ----------

interface Coverage {
  salesFrom: string | null;
  salesTo: string | null;
  booksFrom: string | null;
  booksTo: string | null;
}

/**
 * Which dates have data, so the AI picks sensible periods without an extra call. For non-admins: only the
 * invoices they created (and no accounting dates: the books are for admins).
 */
async function dataCoverage(caller: Caller): Promise<Coverage> {
  const p = new Params();
  const own = onlyOwn(caller, '"userId"', (v) => p.add(v)).map((c) => ` AND ${c}`).join("");
  const [row] = await withTenant(caller.tenantId, (db) =>
    db.query<Coverage>(
      `SELECT (SELECT min(${localDate('"createdAt"')}) FROM "Invoice" WHERE "tenantId" = $1 AND NOT "isDeleted"${own}) AS "salesFrom",
              (SELECT max(${localDate('"createdAt"')}) FROM "Invoice" WHERE "tenantId" = $1 AND NOT "isDeleted"${own}) AS "salesTo",
              (SELECT min(${localDate('"postedAt"')}) FROM "JournalEntry" WHERE "tenantId" = $1) AS "booksFrom",
              (SELECT max(${localDate('"postedAt"')}) FROM "JournalEntry" WHERE "tenantId" = $1) AS "booksTo"`,
      p.values,
    ),
  );
  return row ?? { salesFrom: null, salesTo: null, booksFrom: null, booksTo: null };
}

const span = (from: string | null, to: string | null) => (from && to ? `${from} to ${to}` : "no data yet");

/**
 * How answers are laid out. The chat page (format.ts) turns the three special blocks into figure cards,
 * charts and buttons. Only for our chat page: ChatGPT and Claude format answers themselves.
 */
const FENCE = "```";
const FORMAT_RULES = `How to format your answer (the chat page turns the blocks below into cards, charts and buttons):
- Start with the direct answer in one short sentence, with the key figure in **bold**.
- Money: "PKR 172,029.24" (thousands separators). Dates: "15 Dec 2026"; months: "Jan 2026".
- For 1 to 4 headline figures (a total, profit, cash, amount owed), add a kpi block. Set "tone" only when the
  figure is clearly good or bad for the business (a profit is "good"; a loss or overdue money is "bad"). Never set a
  tone on plain totals such as sales, expenses, purchases or balances:
${FENCE}kpi
[{"label": "Net profit", "value": "PKR -229,327.74", "note": "Net loss, 1 Jan to 15 Dec 2026", "tone": "bad"}]
${FENCE}
- For 3 or more rows (invoices, customers, products, accounts, months), use a Markdown table with a header row.
  Put a "Total" row last when it helps.
- Add one chart only when it makes the answer clearer:
  "line" = a trend over time with 3 or more points (days, weeks or months);
  "bar" = comparing amounts across months, customers, products or accounts;
  "share" = how one total splits into 2 to 6 parts (expenses by account, sales by payment mode). Never a pie.
${FENCE}chart
{"type": "bar", "title": "Net sales by month, 2026 (PKR)", "labels": ["2026-01", "2026-02", "2026-03"], "series": [{"name": "Net sales", "values": [30029.02, 24799.97, 3197]}]}
${FENCE}
  Copy every number exactly from the tool results, as plain numbers (no commas, no currency). Use months as
  "YYYY-MM" and days as "YYYY-MM-DD". At most 3 series, only when they share the same unit. Never chart one or two numbers.
  A chart comes with its own "Show data" table, so do not also write a table with the same numbers.
- Turn a "warning" from a tool into one line starting with "> ⚠️".
- End with up to 3 short follow-up questions the user may want to ask next:
${FENCE}suggest
["Show my expenses by account", "Who are my top 5 customers?"]
${FENCE}
- Keep the words short. Do not repeat in sentences what a table or chart already shows.`;

async function briefing(caller: Caller): Promise<string> {
  const c = await dataCoverage(caller);
  const admin = seesWholeBusiness(caller);
  return `You are the Saada Hisaab assistant, a chat helper inside Saada Hisaab.
You are talking to ${caller.fullName} (${caller.role}) of the business "${caller.businessName}"${caller.branchName ? `, branch "${caller.branchName}"` : ""}.
${accessSummary(caller)}
Today is ${todayLocal()} (${config.BUSINESS_TIMEZONE}).
${admin ? "Sales invoices" : `Sales invoices created by ${caller.fullName}`} exist from ${span(c.salesFrom, c.salesTo)}.${
    admin ? ` Accounting entries exist from ${span(c.booksFrom, c.booksTo)}.` : ""
  }

${INSTRUCTIONS}

Rules for this chat:
- Take every number from the tools. Never guess or invent figures.
- Turn words like "today", "yesterday", "this week", "this month", "last month" or "this year" into exact
  dates (YYYY-MM-DD) from today's date, and pass them to the tools as from/to.
- If a period has no data, say so and mention the dates that do have data.
- When asked to analyse, compare periods, point out the biggest items and the biggest changes,
  and explain what they mean in simple words.
- Reply in the user's language (English, Urdu or Roman Urdu). Keep answers short and clear.
- You can only read data. If asked to create, change or delete anything, explain that this chat is
  read-only and it must be done in Saada Hisaab.
- Only help with this business and its data. Politely decline unrelated requests.

${FORMAT_RULES}`;
}

// ---------- Running the tools the AI asks for ----------

/** Runs one tool call for this customer and returns the text handed back to the AI. pos = the POS reports, if any. */
async function runTool(caller: Caller, call: ToolCall, pos?: PosReports): Promise<string> {
  const spec = TOOL_BY_NAME.get(call.function?.name);
  if (!spec) return `Error: there is no tool named ${call.function?.name}.`;

  let args: unknown;
  try {
    args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
  } catch {
    return "Error: the tool arguments were not valid JSON.";
  }
  // The form checker: the same rules the plugin uses (real dates, limits in range, defaults filled in).
  const parsed = z.object(spec.input).safeParse(args ?? {});
  if (!parsed.success) return `Error: invalid input.\n${z.prettifyError(parsed.error)}`;

  const result = await runReadTool(spec, caller, parsed.data, pos);
  const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
  const out = result.isError ? `Error: ${text}` : text;
  return out.length > MAX_TOOL_RESULT_CHARS
    ? `${out.slice(0, MAX_TOOL_RESULT_CHARS)} ... (cut short: ask for a shorter period or a lower limit)`
    : out;
}

/**
 * The AI's tool request, to put back into the conversation. Its tool calls are kept exactly as received
 * (Gemini 3+ rejects the next request if its thought signatures are missing); other extra fields are left
 * out, because some providers reject fields they did not expect.
 */
function replayable(message: ChatMessage, calls: ToolCall[]): ChatMessage {
  return {
    role: "assistant",
    content: typeof message.content === "string" && message.content ? message.content : null,
    tool_calls: calls,
    ...(message.extra_content ? { extra_content: message.extra_content } : {}),
  };
}

// ---------- One question, start to finish ----------

/** For a streamed answer: what to do as the answer is being written. All optional. */
export interface AnswerEvents {
  /** A piece of the answer text, as the AI writes it. */
  onText?: (piece: string) => void;
  /** Forget the text passed on so far (it was not the answer: the AI went on to ask for data, or a model failed). */
  onRestart?: () => void;
  /** A tool is about to run, e.g. "get_sales_summary" (to show "Checking sales summary..."). */
  onTool?: (name: string) => void;
  /** Stops the work (the customer closed the page), so no free quota is wasted. */
  signal?: AbortSignal;
}

/** Said when the POS refused the data token (401): the user sends the question again and the POS sends a new one. */
export const DATA_ACCESS_EXPIRED_REPLY = "Access to your business data for this question has expired. Please send your question again.";

/**
 * Answers one question. pos = the POS reports with this question's data token (only for questions from the POS);
 * without it the tools read the database (SQL).
 */
export async function answer(
  settings: AiSettings,
  caller: Caller,
  turns: ChatTurn[],
  events: AnswerEvents = {},
  pos?: PosReports,
): Promise<ChatAnswer> {
  // For this one question: once a model has answered, keep using it (its thought signatures are in the conversation).
  let ai = settings;
  const messages: ChatMessage[] = [
    { role: "system", content: await briefing(caller) },
    // Only role and text are passed on from the chat page.
    ...turns.map((t): ChatMessage => ({ role: t.role, content: t.content })),
  ];
  const toolsUsed: string[] = [];

  for (let round = 0; round < MAX_ROUNDS; round++) {
    if (events.signal?.aborted) throw new AiError("cancelled by the customer", "cancelled");
    let shown = false; // has text from this round been passed on?
    const { message: reply, model } = await chatCompletion(ai, messages, definitionsFor(caller), {
      signal: events.signal,
      onText: (piece) => {
        shown = true;
        events.onText?.(piece);
      },
      onRestart: () => {
        if (shown) events.onRestart?.();
        shown = false;
      },
    });
    if (model !== ai.model) {
      const others = [settings.model, ...settings.fallbackModels].filter((m) => m !== model);
      ai = { ...settings, model, fallbackModels: others };
    }
    const calls = Array.isArray(reply.tool_calls) ? reply.tool_calls : [];

    // No tool requests = the AI has written its answer.
    if (calls.length === 0) {
      const text = typeof reply.content === "string" ? reply.content.trim() : "";
      return {
        reply: text || "Sorry, I could not find an answer. Please ask in a different way.",
        toolsUsed: [...new Set(toolsUsed)],
        model,
      };
    }

    // Words written before asking for data ("Let me check...") are not the answer: clear them.
    if (shown) events.onRestart?.();

    // Some providers leave out ids; the tool's answer must point at its request.
    calls.forEach((call, i) => {
      if (!call.id) call.id = `call_${round}_${i}`;
    });
    messages.push(replayable(reply, calls));
    for (const call of calls) {
      toolsUsed.push(call.function?.name);
      events.onTool?.(call.function?.name);
      messages.push({ role: "tool", tool_call_id: call.id, content: await runTool(caller, call, pos) });
    }

    // The POS refused the data token (missing, wrong or expired): stop here, without asking the AI again.
    if (pos?.expired) {
      events.onText?.(DATA_ACCESS_EXPIRED_REPLY);
      return { reply: DATA_ACCESS_EXPIRED_REPLY, toolsUsed: [...new Set(toolsUsed)], model };
    }
  }

  return {
    reply: "This question needed too many steps. Please ask something more specific, for example one period at a time.",
    toolsUsed: [...new Set(toolsUsed)],
    model: ai.model,
  };
}
