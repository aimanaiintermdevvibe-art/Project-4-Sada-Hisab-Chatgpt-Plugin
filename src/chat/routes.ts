/**
 * routes.ts: the CHAT COUNTER, our own chat page (no ChatGPT or Claude account needed).
 *
 *   GET  /chat              the chat page
 *   GET  /chat/format.js    turns answers into tables, figure cards and charts (format.ts)
 *   GET  /chat/app.js       the page's script
 *   POST /chat/api/login    username + password, checked by the Saada Hisaab login API -> chat ticket (cookie)
 *   GET  /chat/api/me       "am I still signed in?"
 *   POST /chat/api/logout   throws the chat ticket away
 *   POST /chat/api/message  the conversation -> the AI answers, using the 16 questions (agent.ts)
 *   POST /api/agent/message          the POS server: one JSON reply      (POS token on every call)
 *   POST /api/agent/message/stream   the POS server: a streamed answer   (POS token on every call)
 *
 * Who may ask (POST /chat/api/message):
 *   - the Saada Hisaab POS server, for its users: "Authorization: Bearer <token>", a 60-second, single-use token
 *     signed with AI_SERVICE_SECRET, checked on EVERY call (auth/service-token.ts). Any problem = an error reply.
 *   - our own chat page: the chat ticket, a signed token (OAUTH_SECRET) in an HttpOnly cookie, so the page's script
 *     can never read it, and SameSite=Strict, so other websites cannot use it.
 * Like the plugin, nothing is stored on the server.
 *
 * The customer's pass for the POS head office: with a POS token, the POS also sends "X-POS-Data-Token". It is not
 * checked here; the report tools hand it back to the POS data API (POS_API_URL) to read the records (pos/data-api.ts).
 * It lives in memory for this one question only. Without it (or without POS_API_URL), the tools use SQL.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { AuthError, resolveCallerById, type Caller } from "../auth/caller.js";
import { signToken, verifyToken } from "../auth/jwt.js";
import type { LoginVerifier } from "../auth/login.js";
import { messagePage, sendPage } from "../auth/login-page.js";
import type { ServiceTokenVerifier } from "../auth/service-token.js";
import type { AiSettings } from "../config.js";
import { PosReports } from "../pos/adapter.js";
import { DATA_TOKEN_HEADER, isDataTokenShaped, PosDataApi } from "../pos/data-api.js";
import { answer, type ChatTurn } from "./agent.js";
import { AiError, type AiProblem } from "./ai-client.js";
import { FORMAT_JS } from "./format.js";
import { CHAT_JS, CHAT_PAGE } from "./page.js";
import { splitSuggestions, SuggestionFilter } from "./suggestions.js";

export interface ChatOptions {
  /** Our public address (e.g. https://saada-hisaab-mcp.onrender.com). Chat tickets are stamped with it. */
  issuer: string;
  /** Which AI answers. Missing = the chat page says it is not set up. */
  ai?: AiSettings;
  /** The password checker (the same one the ChatGPT/Claude sign-in uses). */
  loginVerifier: LoginVerifier;
  /** How long a chat sign-in lasts, in hours. */
  sessionHours: number;
  /** Questions per user per hour (keeps the free AI quota from running out). */
  messagesPerHour: number;
  /** Checks the POS server's token on every chat message that carries one (AI_SERVICE_SECRET). */
  serviceTokens: ServiceTokenVerifier;
  /** The POS data API (POS_API_URL). Missing = the tools always use SQL, even when a data token comes. */
  posApiUrl?: string;
}

const COOKIE = "sh_chat";
/** Conversation lines sent to the AI with each question (older ones are dropped to save quota). */
const MAX_TURNS = 20;

const log = (entry: Record<string, unknown>) => console.error(JSON.stringify(entry));

/** Page headers: scripts only from our own address, no framing, no referrer. */
const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; " +
    "form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

const LoginBody = z.object({
  username: z.string().trim().min(1).max(100),
  password: z.string().min(1).max(200),
});

const Turn = z.object({ role: z.enum(["user", "assistant"]), content: z.string().trim().min(1).max(12_000) });
/** The conversation so far, ending with the user's question. */
const MessageBody = z.object({ messages: z.array(Turn).min(1).max(60) });
/** Or one question, with the conversation before it (optional). */
const SingleBody = z.object({ message: z.string().trim().min(1).max(12_000), history: z.array(Turn).max(60).optional() });

/** The conversation to answer, from either body shape; empty when there is no question. */
function questionTurns(body: unknown): ChatTurn[] {
  const full = MessageBody.safeParse(body);
  if (full.success) return recentTurns(full.data.messages);
  const single = SingleBody.safeParse(body);
  if (single.success) return recentTurns([...(single.data.history ?? []), { role: "user", content: single.data.message }]);
  return [];
}

function readCookie(req: Request, name: string): string {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return decodeURIComponent(value.join("="));
  }
  return "";
}

/** Refuses requests sent by another website (browsers add an Origin header to them). */
function sameSiteOnly(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;
  if (origin) {
    let host = "";
    try {
      host = new URL(origin).host;
    } catch {
      // not a URL: refused below
    }
    if (host !== req.headers.host) {
      res.status(403).json({ error: "Not allowed." });
      return;
    }
  }
  next();
}

/** The last MAX_TURNS lines, starting with a question from the user. */
function recentTurns(turns: ChatTurn[]): ChatTurn[] {
  const recent = turns.slice(-MAX_TURNS);
  const firstQuestion = recent.findIndex((t) => t.role === "user");
  return firstQuestion === -1 ? [] : recent.slice(firstQuestion);
}

const publicUser = (c: Caller) => ({ name: c.fullName, username: c.username, role: c.role, businessName: c.businessName });

/** What the customer is told for each kind of problem (the real details go only into our diary). */
const AI_PROBLEM_REPLIES: Record<AiProblem | "server", [status: number, message: string]> = {
  limit: [429, "The free AI limit has been reached for now. Please wait a minute and try again."],
  busy: [503, "The free AI is very busy right now. Please try again in a minute."],
  timeout: [504, "The AI took too long to answer. Please try again, or ask a shorter question."],
  bad_key: [502, "The AI service refused our API key. The administrator should check AI_API_KEY."],
  not_found: [502, "The AI model in the settings was not found. The administrator should check AI_MODEL."],
  other: [502, "The AI service could not answer this question. Please try again."],
  cancelled: [499, "The question was cancelled."],
  server: [500, "Something went wrong while answering. Please try again."],
};

/**
 * Two counters that share the same rules, limits and answering code:
 *   chat   mounted at /chat        our chat page and its API (cookie sign-in, or a POS token)
 *   agent  mounted at /api/agent   the POS server's API (a POS token on every call, nothing else):
 *            POST /api/agent/message          one JSON reply   { reply, toolsUsed }
 *            POST /api/agent/message/stream   always streamed  (status, delta, reset, done, error events)
 */
export function chatRoutes(o: ChatOptions): { chat: Router; agent: Router } {
  const router = Router();
  const agent = Router();

  // No AI key: the page explains that the chat is off; the plugin keeps working.
  if (!o.ai) {
    router.get("/", (_req, res) => {
      sendPage(
        res,
        503,
        messagePage("Chat is not set up", "The Saada Hisaab chat page is turned off. The administrator can turn it on by adding an AI API key (AI_API_KEY)."),
      );
    });
    router.use("/api", (_req, res) => {
      res.status(503).json({ error: "The chat is not set up yet." });
    });
    agent.use((_req, res) => {
      res.status(503).json({ error: "The AI service is not set up yet (AI_API_KEY)." });
    });
    return { chat: router, agent };
  }
  const ai = o.ai;
  const audience = `${o.issuer}/chat`;
  const cookieOptions = { httpOnly: true, sameSite: "strict", secure: o.issuer.startsWith("https://"), path: "/chat" } as const;

  // ---------- The page ----------
  router.get("/", (_req, res) => {
    res.status(200).set(PAGE_HEADERS).send(CHAT_PAGE);
  });
  const script = (js: string) => (_req: Request, res: Response) => {
    res
      .status(200)
      .set({ "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" })
      .send(js);
  };
  router.get("/format.js", script(FORMAT_JS));
  router.get("/app.js", script(CHAT_JS));

  // ---------- Signing in and out ----------
  // Same limit as the ChatGPT/Claude sign-in page: 20 tries per 15 minutes per visitor.
  const loginLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: "Too many sign-in attempts. Please wait a few minutes and try again." });
    },
  });

  router.post("/api/login", sameSiteOnly, loginLimiter, async (req, res) => {
    const body = LoginBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: "Enter your username and password." });
      return;
    }
    const result = await o.loginVerifier.verify(body.data.username, body.data.password);
    if (!result.ok) {
      res.status(401).json({ error: result.message });
      return;
    }
    const caller = await resolveCallerById(result.userId);
    const ttlSeconds = o.sessionHours * 3600;
    const ticket = await signToken("chat", {}, { issuer: o.issuer, subject: caller.userId, audience, ttlSeconds });
    res.cookie(COOKIE, ticket, { ...cookieOptions, maxAge: ttlSeconds * 1000 });
    res.json({ user: publicUser(caller) });
  });

  router.post("/api/logout", sameSiteOnly, (_req, res) => {
    res.clearCookie(COOKIE, cookieOptions);
    res.json({ ok: true });
  });

  /** Checks the chat ticket and finds the customer (still active?) -> res.locals.caller. */
  async function requireUser(req: Request, res: Response, next: NextFunction): Promise<void> {
    const payload = await verifyToken(readCookie(req, COOKIE), "chat", { issuer: o.issuer, audience });
    if (!payload?.sub) {
      res.status(401).json({ error: "Please sign in." });
      return;
    }
    try {
      res.locals.caller = await resolveCallerById(payload.sub);
    } catch (err) {
      if (err instanceof AuthError) {
        res.clearCookie(COOKIE, cookieOptions);
        res.status(403).json({ error: err.message });
        return;
      }
      log({ level: "error", msg: "chat caller lookup failed", error: (err as Error).message });
      res.status(503).json({ error: "Saada Hisaab is temporarily unavailable." });
      return;
    }
    next();
  }

  router.get("/api/me", requireUser, (_req, res) => {
    res.json({ user: publicUser(res.locals.caller as Caller) });
  });

  /**
   * Who is asking a question on /chat/api/message. With an Authorization header it is the POS server, and ONLY
   * its token counts (no falling back to a cookie). Without the header it is our chat page (the cookie).
   */
  async function requireAsker(req: Request, res: Response, next: NextFunction): Promise<void> {
    if (req.headers.authorization === undefined) return requireUser(req, res, next);
    return requirePosToken(req, res, next);
  }

  /**
   * The POS server's token (auth/service-token.ts), checked on every call: missing or invalid = 401. Then its user
   * must exist and be active (else 403) and belong to the business named in the token, tid (else 403).
   */
  async function requirePosToken(req: Request, res: Response, next: NextFunction): Promise<void> {
    const check = await o.serviceTokens.verify(req.headers.authorization);
    if (!check.ok) {
      log({ level: "warn", msg: "chat token refused", reason: check.reason });
      if (check.status === 401) res.set("WWW-Authenticate", `Bearer realm="sadahisab-ai", error="invalid_token", error_description="${check.error}"`);
      res.status(check.status).json({ error: check.error });
      return;
    }
    let caller: Caller;
    try {
      caller = await resolveCallerById(check.userId);
    } catch (err) {
      if (err instanceof AuthError) {
        log({ level: "warn", msg: "chat token refused", reason: `user: ${err.message}` });
        res.status(403).json({ error: err.message });
        return;
      }
      log({ level: "error", msg: "chat caller lookup failed", error: (err as Error).message });
      res.status(503).json({ error: "Saada Hisaab is temporarily unavailable." });
      return;
    }
    if (caller.tenantId !== check.tenantId) {
      log({ level: "warn", msg: "chat token refused", reason: "tid does not match the user's business" });
      res.status(403).json({ error: "The token's business (tid) does not match this user." });
      return;
    }
    // The pass for the POS data API (only with a valid POS token). Kept in memory for this question only.
    const dataToken = req.get(DATA_TOKEN_HEADER)?.trim();
    if (dataToken) {
      if (!isDataTokenShaped(dataToken)) {
        log({ level: "warn", msg: "data token refused", reason: "not token-shaped" });
        res.status(400).json({ error: "The X-POS-Data-Token header is not a valid token." });
        return;
      }
      // The tools get the translator (pos/adapter.ts) around the POS client: clean data only, never raw answers
      if (o.posApiUrl) res.locals.pos = new PosReports(new PosDataApi(o.posApiUrl, dataToken));
      else log({ level: "warn", msg: "data token received, but POS_API_URL is not set: the tools use SQL" });
    }
    res.locals.caller = caller;
    res.locals.via = "pos";
    next();
  }

  // ---------- Questions ----------
  // Per signed-in user, so one busy user cannot use up everyone's free AI quota.
  const messageLimiter = rateLimit({
    windowMs: 60 * 60_000,
    limit: o.messagesPerHour,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (_req, res) => (res.locals.caller as Caller).userId,
    handler: (_req, res) => {
      res.status(429).json({ error: `You have asked ${o.messagesPerHour} questions in the last hour. Please wait a while and try again.` });
    },
  });

  // The chat page's API: a stream when the client asks for one (Accept: text/event-stream), else one JSON reply.
  router.post("/api/message", sameSiteOnly, requireAsker, messageLimiter, (req, res) => respond(req, res, "auto"));

  // ---------- The POS server's API (/api/agent): a POS token on every call ----------
  // The follow-up questions come as a separate "suggestions" list (the POS app shows them as buttons).
  agent.post("/message", requirePosToken, messageLimiter, (req, res) => respond(req, res, "json", true));
  agent.post("/message/stream", requirePosToken, messageLimiter, (req, res) => respond(req, res, "stream", true));
  agent.all(["/message", "/message/stream"], (_req, res) => {
    res.status(405).json({ error: "Use POST." });
  });

  /**
   * Answers one question: as one JSON reply, or streamed as Server-Sent Events.
   * separateSuggestions: take the follow-up questions out of the text and send them as a "suggestions" list.
   */
  async function respond(req: Request, res: Response, mode: "auto" | "json" | "stream", separateSuggestions = false): Promise<void> {
    const final = (reply: string) => {
      if (!separateSuggestions) return { reply };
      const { reply: text, suggestions } = splitSuggestions(reply);
      return { reply: text, suggestions };
    };
    const caller = res.locals.caller as Caller;
    const turns = questionTurns(req.body);
    if (turns.at(-1)?.role !== "user") {
      res.status(400).json({ error: "Please type a question." });
      return;
    }

    const started = Date.now();
    // The POS head office window for this question (only when the POS sent a data token), else undefined = SQL
    const pos = res.locals.pos as PosReports | undefined;
    const diary = { msg: "chat", via: res.locals.via ?? "page", data: pos ? "pos_api" : "sql", tenant: caller.tenantId.slice(0, 8), provider: ai.provider };
    // The customer closed the page: stop asking the AI (saves free quota).
    const stop = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) stop.abort();
    });
    const finished = (result: { model: string; toolsUsed: string[] }, streamed: boolean) =>
      log({ level: "info", ...diary, model: result.model, ms: Date.now() - started, tools: result.toolsUsed.length, streamed, outcome: "ok" });
    const failed = (err: unknown): [number, string] => {
      const problem = err instanceof AiError ? err.kind : "server";
      const outcome = problem === "cancelled" ? "cancelled" : "error";
      log({ level: outcome === "error" ? "error" : "info", ...diary, ms: Date.now() - started, outcome, problem, error: (err as Error).message });
      return AI_PROBLEM_REPLIES[problem];
    };

    // ---- Plain answer (one JSON reply) ----
    const stream = mode === "stream" || (mode === "auto" && String(req.headers.accept ?? "").includes("text/event-stream"));
    if (!stream) {
      try {
        const result = await answer(ai, caller, turns, { signal: stop.signal }, pos);
        finished(result, false);
        const { reply, suggestions } = final(result.reply);
        res.json({ reply, toolsUsed: result.toolsUsed, ...(suggestions ? { suggestions } : {}) });
      } catch (err) {
        const [status, message] = failed(err);
        if (!res.writableEnded) res.status(status).json({ error: message });
      }
      return;
    }

    // ---- Streamed answer (Server-Sent Events): the words appear as the AI writes them ----
    //   event: status  {"tool": "get_sales_summary"}   a tool is running
    //   event: delta   {"text": "Your sales..."}        the next piece of the answer
    //   event: reset   {}                              forget the text so far (not the answer after all)
    //   event: done    {"reply": "...", "toolsUsed": [...]}   the whole answer (+ "suggestions": [...] on /api/agent)
    //   event: error   {"error": "...", "status": 503}  what went wrong
    res.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no", // tells proxies such as nginx not to hold the stream back
    });
    res.flushHeaders();
    const send = (event: string, data: unknown) => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    // A comment line every 15 s keeps proxies from closing a quiet connection while the AI thinks.
    const ping = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, 15_000);
    // With separate suggestions, the follow-up block is held back from the stream (it comes in "done").
    let filter = new SuggestionFilter();
    const pass = (text: string) => {
      const shown = separateSuggestions ? filter.push(text) : text;
      if (shown) send("delta", { text: shown });
    };
    try {
      const result = await answer(ai, caller, turns, {
        signal: stop.signal,
        onText: pass,
        onRestart: () => {
          filter = new SuggestionFilter();
          send("reset", {});
        },
        onTool: (tool) => send("status", { tool }),
      }, pos);
      finished(result, true);
      if (separateSuggestions) {
        const tail = filter.end();
        if (tail) send("delta", { text: tail });
      }
      const { reply, suggestions } = final(result.reply);
      send("done", { reply, toolsUsed: result.toolsUsed, ...(suggestions ? { suggestions } : {}) });
    } catch (err) {
      const [status, message] = failed(err);
      send("error", { error: message, status });
    } finally {
      clearInterval(ping);
      res.end();
    }
  }

  return { chat: router, agent };
}
