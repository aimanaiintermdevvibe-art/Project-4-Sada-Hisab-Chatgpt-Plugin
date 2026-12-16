import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppOptions } from "../src/app.js";
import { DevPasswordLogin } from "../src/auth/login.js";
import { FORMAT_JS } from "../src/chat/format.js";
import { CHAT_JS } from "../src/chat/page.js";
import { pool } from "../src/db/pool.js";
import { todayLocal } from "../src/db/time.js";
import { USER_A, USER_B } from "./helpers.js";

// Our own chat page (/chat), with a fake AI provider that answers in the OpenAI Chat Completions format
// (the format Gemini, Groq, DeepSeek and OpenAI all accept). No real AI, API key or quota is used.

const PASSWORD = "test-password-123";
const API_KEY = "test-ai-key-123456";

// ---------- the fake AI ----------
/** A scripted reply. A 200 is streamed (like Gemini) unless json is set; sse = exact stream chunks to send. */
type FakeReply = { status?: number; body: unknown; delayMs?: number; json?: boolean; sse?: string };

const sseOf = (chunks: unknown[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
/** A scripted answer as a provider streams it: tool calls (with an index) first, then the text in small pieces. */
function toSse(body: any): string {
  const msg = body?.choices?.[0]?.message ?? {};
  const first: Record<string, unknown> = { role: "assistant" };
  if (msg.extra_content) first.extra_content = msg.extra_content;
  if (msg.tool_calls) first.tool_calls = msg.tool_calls.map((c: object, index: number) => ({ index, ...c }));
  const chunks: unknown[] = [{ choices: [{ delta: first }] }];
  const content = typeof msg.content === "string" ? msg.content : "";
  for (let i = 0; i < content.length; i += 8) chunks.push({ choices: [{ delta: { content: content.slice(i, i + 8) } }] });
  return sseOf(chunks);
}
let aiServer: http.Server;
let aiUrl = "";
let replies: FakeReply[] = [];
let aiRequests: { path?: string; auth?: string; body: any }[] = [];

const toolCall = (id: string, name: string, args: unknown, extra: Record<string, unknown> = {}): FakeReply => ({
  body: {
    choices: [
      { message: { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) }, ...extra }] } },
    ],
  },
});
const text = (content: string): FakeReply => ({ body: { choices: [{ message: { role: "assistant", content } }] } });

// ---------- our app ----------
let appServer: http.Server;
let base = "";
let handler: http.RequestListener = () => {};
const fakeAi = (fallbackModels: string[] = []) => ({
  provider: "custom",
  baseUrl: aiUrl,
  model: "fake-model",
  fallbackModels,
  apiKey: API_KEY,
  timeoutMs: 2_000,
});
const useApp = (options: Partial<AppOptions> = {}) => {
  handler = createApp({ publicBaseUrl: base, loginVerifier: new DevPasswordLogin(PASSWORD), ai: fakeAi(), ...options });
};
const busy = (): FakeReply => ({ status: 503, body: [{ error: { code: 503, message: "This model is currently experiencing high demand.", status: "UNAVAILABLE" } }] });
/** The model named in each call to the fake AI, in order. */
const modelsCalled = () => aiRequests.map((r) => r.body.model as string);

beforeAll(async () => {
  aiServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c)).on("end", () => {
      aiRequests.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(raw || "{}") });
      const next = replies.shift() ?? text("(no scripted reply)");
      const streamed = Boolean(JSON.parse(raw || "{}").stream);
      setTimeout(() => {
        if (res.destroyed) return;
        const status = next.status ?? 200;
        if (status === 200 && streamed && !next.json) {
          res.writeHead(200, { "Content-Type": "text/event-stream" }).end(next.sse ?? toSse(next.body));
        } else res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(next.body));
      }, next.delayMs ?? 0);
    });
  });
  await new Promise<void>((resolve) => aiServer.listen(0, "127.0.0.1", () => resolve()));
  aiUrl = `http://127.0.0.1:${(aiServer.address() as AddressInfo).port}/v1`;

  appServer = http.createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve) => appServer.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
});
beforeEach(() => {
  replies = [];
  aiRequests = [];
  useApp();
});
afterAll(async () => {
  await new Promise<void>((resolve) => appServer.close(() => resolve()));
  await new Promise<void>((resolve) => aiServer.close(() => resolve()));
  await pool.end();
});

// ---------- helpers ----------
async function post(path: string, body: unknown, cookie?: string, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: JSON.stringify(body),
  });
  return { res, body: (await res.json().catch(() => ({}))) as any };
}

/** Signs in on the chat page; returns the cookie to send back ("sh_chat=..."). */
async function signIn(username: string): Promise<string> {
  const { res, body } = await post("/chat/api/login", { username, password: PASSWORD });
  expect(res.status, JSON.stringify(body)).toBe(200);
  return res.headers.getSetCookie().find((c) => c.startsWith("sh_chat="))!.split(";")[0]!;
}

const ask = (cookie: string | undefined, question: string) =>
  post("/chat/api/message", { messages: [{ role: "user", content: question }] }, cookie);

/** The messages our server sent to the AI in its n-th call. */
const sent = (n: number) => aiRequests[n]!.body.messages as any[];

/** Asks on the streaming API (as the chat page does) and collects the events in order. */
async function askStream(cookie: string | undefined, question: string, signal?: AbortSignal) {
  const res = await fetch(`${base}/chat/api/message`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify({ messages: [{ role: "user", content: question }] }),
    signal,
  });
  const raw = await res.text();
  const events = raw
    .split("\n\n")
    .filter((block) => block.startsWith("event: "))
    .map((block) => {
      const [event, data] = block.split("\n");
      return { event: event!.slice(7), data: JSON.parse(data!.slice(6)) };
    });
  const deltas = events.filter((e) => e.event === "delta").map((e) => e.data.text as string);
  return { res, events, names: events.map((e) => e.event), deltas, done: events.find((e) => e.event === "done")?.data };
}

// ---------- tests ----------

describe("chat page", () => {
  it("serves the page and its script, allowing scripts only from our own address", async () => {
    const page = await fetch(`${base}/chat`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await page.text()).toContain('<script src="/chat/app.js"');

    for (const path of ["/chat/app.js", "/chat/format.js"]) {
      const script = await fetch(`${base}${path}`);
      expect(script.status, path).toBe(200);
      expect(script.headers.get("content-type")).toContain("javascript");
    }
  });

  it("the page scripts are valid JavaScript", () => {
    expect(() => new Function(CHAT_JS)).not.toThrow();
    expect(() => new Function(FORMAT_JS)).not.toThrow();
    expect(FORMAT_JS).toContain(String.raw`/^\s*\|.*\|\s*$/`); // backslashes kept (String.raw)
  });

  it("is off without an AI key (the plugin is unaffected)", async () => {
    useApp({ ai: null });
    const page = await fetch(`${base}/chat`);
    expect(page.status).toBe(503);
    expect(await page.text()).toContain("not set up");
    expect((await ask(undefined, "hi")).res.status).toBe(503);
  });
});

describe("chat sign-in", () => {
  it("questions need a sign-in", async () => {
    const r = await ask(undefined, "What is today's sale?");
    expect(r.res.status).toBe(401);
    expect(aiRequests).toHaveLength(0);
  });

  it("wrong password: refused, no cookie", async () => {
    const { res, body } = await post("/chat/api/login", { username: USER_A, password: "wrong-password" });
    expect(res.status).toBe(401);
    expect(body.error).toBe("Incorrect username or password.");
    expect(res.headers.getSetCookie()).toHaveLength(0);
  });

  it("signs in with an HttpOnly, SameSite=Strict cookie and remembers the user", async () => {
    const { res, body } = await post("/chat/api/login", { username: USER_A, password: PASSWORD });
    expect(body.user.businessName).toBe("Demo Account");
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith("sh_chat="))!;
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/chat");

    const me = await fetch(`${base}/chat/api/me`, { headers: { Cookie: cookie.split(";")[0]! } });
    expect(((await me.json()) as any).user.businessName).toBe("Demo Account");
  });

  it("rejects a tampered cookie", async () => {
    const cookie = await signIn(USER_A);
    const me = await fetch(`${base}/chat/api/me`, { headers: { Cookie: `${cookie}x` } });
    expect(me.status).toBe(401);
  });

  it("refuses requests sent from another website", async () => {
    const r = await post("/chat/api/login", { username: USER_A, password: PASSWORD }, undefined, { Origin: "https://evil.example.com" });
    expect(r.res.status).toBe(403);
  });

  it("sign-out clears the cookie", async () => {
    const { res } = await post("/chat/api/logout", {}, await signIn(USER_A));
    expect(res.headers.getSetCookie().find((c) => c.startsWith("sh_chat=;"))).toBeTruthy();
  });
});

describe("answering with the AI", () => {
  it("runs the tool the AI asks for, then returns the AI's answer", async () => {
    replies = [
      toolCall("call_1", "get_sales_summary", { from: "2025-10-01", to: "2026-08-31", group_by: "month" }, {
        extra_content: { google: { thought_signature: "sig-abc" } },
      }),
      text("Your net sales were **PKR 1,000**."),
    ];
    const cookie = await signIn(USER_A);
    const r = await ask(cookie, "How were my sales?");
    expect(r.res.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.reply).toBe("Your net sales were **PKR 1,000**.");
    expect(r.body.toolsUsed).toEqual(["get_sales_summary"]);

    // First call: our key, the model, the 16 tools, and a briefing with the business and today's date.
    const first = aiRequests[0]!;
    expect(first.path).toBe("/v1/chat/completions");
    expect(first.auth).toBe(`Bearer ${API_KEY}`);
    expect(first.body.model).toBe("fake-model");
    expect(first.body.tools).toHaveLength(16);
    expect(sent(0)[0].role).toBe("system");
    expect(sent(0)[0].content).toContain("Demo Account");
    expect(sent(0)[0].content).toContain(todayLocal());
    // The briefing tells the AI how to lay out answers (cards, charts, follow-up questions).
    for (const block of ["```kpi", "```chart", "```suggest"]) expect(sent(0)[0].content).toContain(block);
    expect(sent(0).at(-1)).toEqual({ role: "user", content: "How were my sales?" });

    // Second call: the AI's tool request replayed as received (signature kept), and the tool's result.
    const replay = sent(1).find((m) => m.role === "assistant");
    expect(replay.tool_calls[0].extra_content.google.thought_signature).toBe("sig-abc");
    const result = sent(1).find((m) => m.role === "tool");
    expect(result.tool_call_id).toBe("call_1");
    const data = JSON.parse(result.content);
    expect(data.totals.netAmount).toBeTypeOf("number");
    expect(data.basis).toMatch(/sales invoices/);
  });

  it("describes the tools in a form every provider accepts", async () => {
    replies = [text("Hello")];
    await ask(await signIn(USER_A), "hi");
    const tools = aiRequests[0]!.body.tools as any[];
    const json = JSON.stringify(tools);
    for (const key of ["$schema", "additionalProperties", "pattern"]) expect(json).not.toContain(`"${key}"`);
    const byName = new Map(tools.map((t) => [t.function.name, t.function]));
    expect(byName.get("get_business_profile").parameters).toBeUndefined();
    expect(byName.get("get_sales_invoice").parameters.required).toEqual(["invoice_number"]);
    expect(byName.get("get_sales_summary").parameters.properties.group_by.enum).toContain("day");
  });

  it("each user only gets their own business's data", async () => {
    replies = [toolCall("c1", "get_business_profile", {}), text("You are ABC Traders.")];
    const r = await ask(await signIn(USER_B), "Tell me about my business");
    expect(r.res.status).toBe(200);
    const result = sent(1).find((m) => m.role === "tool").content as string;
    expect(result).toContain("ABC Traders");
    expect(result).not.toContain("Demo Account");
    expect(sent(0)[0].content).toContain("ABC Traders");
  });

  it("bad tool input goes back to the AI as an error it can fix", async () => {
    replies = [
      toolCall("c1", "get_sales_summary", { group_by: "year" }),
      toolCall("c2", "no_such_tool", {}),
      toolCall("c3", "get_profit_and_loss", { from: "2026-05-01", to: "2026-04-01" }),
      text("Sorry, please give me a valid period."),
    ];
    const r = await ask(await signIn(USER_A), "Sales by year?");
    expect(r.res.status).toBe(200);
    const results = sent(3).filter((m) => m.role === "tool").map((m) => m.content as string);
    expect(results[0]).toMatch(/^Error: invalid input/);
    expect(results[1]).toMatch(/^Error: there is no tool named no_such_tool/);
    expect(results[2]).toMatch(/^Error: .*after the end date/);
  });

  it("stops after too many rounds", async () => {
    replies = Array.from({ length: 6 }, (_, i) => toolCall(`c${i}`, "get_business_profile", {}));
    const r = await ask(await signIn(USER_A), "Loop forever");
    expect(r.body.reply).toMatch(/too many steps/);
    expect(aiRequests).toHaveLength(6);
  });

  it("explains when the free AI limit is reached", async () => {
    replies = [{ status: 429, body: { error: { message: "quota exceeded" } } }];
    const r = await ask(await signIn(USER_A), "What is today's sale?");
    expect(r.res.status).toBe(429);
    expect(r.body.error).toMatch(/free AI limit/);
  });

  it.each([
    ["Groq/OpenAI style", { status: 401, body: { error: { message: "Invalid API Key", code: "invalid_api_key" } } }],
    // What Gemini really answers to a wrong key (checked against the live API).
    ["Gemini style", { status: 400, body: [{ error: { code: 400, message: "Please pass a valid API key", status: "INVALID_ARGUMENT" } }] }],
  ])("explains when the AI key is wrong (%s)", async (_style, reply) => {
    replies = [reply];
    const r = await ask(await signIn(USER_A), "What is today's sale?");
    expect(r.res.status).toBe(502);
    expect(r.body.error).toContain("AI_API_KEY");
  });

  it("a request the AI refuses gives a general message", async () => {
    replies = [{ status: 400, body: { error: { message: "Invalid argument" } } }];
    const r = await ask(await signIn(USER_A), "What is today's sale?");
    expect(r.res.status).toBe(502);
    expect(r.body.error).toMatch(/could not answer/);
  });

  it("sends only recent turns, starting with a question", async () => {
    replies = [text("ok")];
    const turns = Array.from({ length: 25 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `line ${i}` }));
    const r = await post("/chat/api/message", { messages: turns }, await signIn(USER_A));
    expect(r.res.status).toBe(200);
    const conversation = sent(0).slice(1); // after the briefing
    expect(conversation.length).toBeLessThanOrEqual(20);
    expect(conversation[0].role).toBe("user");
    expect(conversation.at(-1)).toEqual({ role: "user", content: "line 24" });
  });
});

describe("busy free AI models", () => {
  beforeEach(() => useApp({ ai: fakeAi(["backup-model"]) }));

  it("overloaded model: one retry, then the backup model", async () => {
    replies = [busy(), busy(), text("Answer from the backup.")];
    const r = await ask(await signIn(USER_A), "What is today's sale?");
    expect(r.res.status).toBe(200);
    expect(r.body.reply).toBe("Answer from the backup.");
    expect(modelsCalled()).toEqual(["fake-model", "fake-model", "backup-model"]);
  });

  it("out of free quota: straight to the backup model (it has its own quota)", async () => {
    replies = [{ status: 429, body: { error: { message: "quota" } } }, text("ok")];
    expect((await ask(await signIn(USER_A), "hi")).res.status).toBe(200);
    expect(modelsCalled()).toEqual(["fake-model", "backup-model"]);
  });

  it("stuck model: gives up after the time limit and asks the backup", async () => {
    replies = [{ ...text("too late"), delayMs: 5_000 }, text("ok")];
    const r = await ask(await signIn(USER_A), "hi");
    expect(r.body.reply).toBe("ok");
    expect(modelsCalled()).toEqual(["fake-model", "backup-model"]);
  });

  it("unknown model name: moves on to the backup", async () => {
    replies = [{ status: 404, body: { error: { message: "model not found" } } }, text("ok")];
    expect((await ask(await signIn(USER_A), "hi")).res.status).toBe(200);
    expect(modelsCalled()).toEqual(["fake-model", "backup-model"]);
  });

  it("keeps using the backup for the rest of the question", async () => {
    replies = [busy(), busy(), toolCall("c1", "get_business_profile", {}), text("ok")];
    expect((await ask(await signIn(USER_A), "Tell me about my business")).res.status).toBe(200);
    expect(modelsCalled()).toEqual(["fake-model", "fake-model", "backup-model", "backup-model"]);
  });

  it("all models busy: asks the user to try again in a minute", async () => {
    replies = [busy(), busy(), busy(), busy()];
    const r = await ask(await signIn(USER_A), "hi");
    expect(r.res.status).toBe(503);
    expect(r.body.error).toMatch(/very busy/);
    expect(aiRequests).toHaveLength(4);
  });

  it("a wrong API key stops at once (no backup calls)", async () => {
    replies = [{ status: 401, body: { error: { message: "Invalid API Key" } } }];
    const r = await ask(await signIn(USER_A), "hi");
    expect(r.body.error).toContain("AI_API_KEY");
    expect(aiRequests).toHaveLength(1);
  });
});

describe("streaming answers (what the chat page uses)", () => {
  it("streams: which tool is running, the words as they come, then the whole answer", async () => {
    replies = [
      toolCall("c1", "get_sales_summary", { from: "2025-10-01", to: "2026-08-31", group_by: "month" }),
      text("Your net sales were **PKR 1,000** this year."),
    ];
    const r = await askStream(await signIn(USER_A), "How were my sales?");
    expect(r.res.headers.get("content-type")).toContain("text/event-stream");
    expect(r.events[0]).toEqual({ event: "status", data: { tool: "get_sales_summary" } });
    expect(r.deltas.length).toBeGreaterThan(1); // in pieces, not all at once
    expect(r.deltas.join("")).toBe("Your net sales were **PKR 1,000** this year.");
    expect(r.names.at(-1)).toBe("done");
    expect(r.done).toEqual({ reply: "Your net sales were **PKR 1,000** this year.", toolsUsed: ["get_sales_summary"] });
    expect(aiRequests[0]!.body.stream).toBe(true);
  });

  it("words written before asking for data are cleared (reset)", async () => {
    const ask1 = toolCall("c1", "get_business_profile", {}) as { body: any };
    ask1.body.choices[0].message.content = "Let me check.";
    replies = [ask1, text("ok")];
    const r = await askStream(await signIn(USER_A), "Tell me about my business");
    const reset = r.names.indexOf("reset");
    expect(r.events.slice(0, reset).map((e) => e.data.text).join("")).toBe("Let me check."); // shown, then cleared
    expect(r.names.slice(reset)).toEqual(["reset", "status", "delta", "done"]);
    expect(r.done.reply).toBe("ok");
  });

  it("tool requests sent in pieces are put back together (and Gemini's signature kept)", async () => {
    replies = [
      {
        body: null,
        sse: sseOf([
          { choices: [{ delta: { role: "assistant", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "get_sales_summary", arguments: "" }, extra_content: { google: { thought_signature: "sig-1" } } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"group_by":' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"month"}' } }] } }] },
        ]),
      },
      text("ok"),
    ];
    const r = await askStream(await signIn(USER_A), "Sales by month?");
    expect(r.done.reply).toBe("ok");
    const replay = sent(1).find((m) => m.role === "assistant");
    expect(replay.tool_calls[0].function).toEqual({ name: "get_sales_summary", arguments: '{"group_by":"month"}' });
    expect(replay.tool_calls[0].extra_content.google.thought_signature).toBe("sig-1");
    expect(replay.tool_calls[0].index).toBeUndefined();
    expect(JSON.parse(sent(1).find((m) => m.role === "tool").content).groupBy).toBe("month");
  });

  it("a provider that ignores streaming still works", async () => {
    replies = [{ ...text("A plain answer."), json: true }];
    const r = await askStream(await signIn(USER_A), "hi");
    expect(r.deltas.join("")).toBe("A plain answer.");
    expect(r.done.reply).toBe("A plain answer.");
  });

  it("an AI problem arrives as an error event", async () => {
    replies = [{ status: 429, body: { error: { message: "quota" } } }];
    const r = await askStream(await signIn(USER_A), "hi");
    expect(r.names).toEqual(["error"]);
    expect(r.events[0]!.data.status).toBe(429);
    expect(r.events[0]!.data.error).toMatch(/free AI limit/);
  });

  it("sign-in problems stay a plain JSON reply", async () => {
    const r = await askStream(undefined, "hi");
    expect(r.res.status).toBe(401);
    expect(r.res.headers.get("content-type")).toContain("application/json");
  });

  it("a model that breaks off mid-answer: its text is cleared and the backup answers", async () => {
    useApp({ ai: fakeAi(["backup-model"]) });
    const broken = { body: null, sse: sseOf([{ choices: [{ delta: { content: "Half an ans" } }] }, { error: { code: 503, message: "overloaded" } }]) };
    replies = [broken, broken, text("The full answer.")];
    const r = await askStream(await signIn(USER_A), "hi");
    expect(r.names.filter((n) => n === "reset")).toHaveLength(2);
    expect(r.done.reply).toBe("The full answer.");
    expect(modelsCalled()).toEqual(["fake-model", "fake-model", "backup-model"]);
  });

  it("closing the page stops the AI work (no retries, no backup calls)", async () => {
    useApp({ ai: fakeAi(["backup-model"]) });
    replies = [{ ...text("too late"), delayMs: 1_500 }];
    const cookie = await signIn(USER_A);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 300);
    await expect(askStream(cookie, "hi", stop.signal)).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(aiRequests).toHaveLength(1);
  });
});

describe("the chat AI follows the user's role", () => {
  it("a cashier's AI is told the rules and offered only the questions a cashier may ask", async () => {
    replies = [text("ok")];
    await ask(await signIn("cashier"), "What is my net profit?");
    const tools = (aiRequests[0]!.body.tools as { function: { name: string } }[]).map((t) => t.function.name);
    expect(tools).toHaveLength(10);
    expect(tools).not.toContain("get_profit_and_loss");
    expect(tools).toContain("get_sales_summary");
    const briefing = sent(0)[0].content as string;
    expect(briefing).toContain("is a CASHIER");
    expect(briefing).toMatch(/only the records .* created/);
    expect(briefing).toContain("for admins only");
  });

  it("an admin's AI gets all 16 questions and the whole business", async () => {
    replies = [text("ok")];
    await ask(await signIn(USER_A), "hi");
    expect(aiRequests[0]!.body.tools).toHaveLength(16);
    expect(sent(0)[0].content).toContain("is an ADMIN");
  });
});
