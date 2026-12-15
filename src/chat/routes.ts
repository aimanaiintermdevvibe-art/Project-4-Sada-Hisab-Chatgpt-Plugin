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
 *
 * The chat ticket is a signed token (OAUTH_SECRET) in an HttpOnly cookie, so the page's script can never read it,
 * and SameSite=Strict, so other websites cannot use it. Like the plugin, nothing is stored on the server.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { AuthError, resolveCallerById, type Caller } from "../auth/caller.js";
import { signToken, verifyToken } from "../auth/jwt.js";
import type { LoginVerifier } from "../auth/login.js";
import { messagePage, sendPage } from "../auth/login-page.js";
import type { AiSettings } from "../config.js";
import { answer, type ChatTurn } from "./agent.js";
import { AiError, type AiProblem } from "./ai-client.js";
import { FORMAT_JS } from "./format.js";
import { CHAT_JS, CHAT_PAGE } from "./page.js";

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

const MessageBody = z.object({
  messages: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().trim().min(1).max(12_000) }))
    .min(1)
    .max(60),
});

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
  server: [500, "Something went wrong while answering. Please try again."],
};

export function chatRouter(o: ChatOptions): Router {
  const router = Router();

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
    return router;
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

  router.post("/api/message", sameSiteOnly, requireUser, messageLimiter, async (req, res) => {
    const caller = res.locals.caller as Caller;
    const body = MessageBody.safeParse(req.body);
    const turns = body.success ? recentTurns(body.data.messages) : [];
    if (turns.at(-1)?.role !== "user") {
      res.status(400).json({ error: "Please type a question." });
      return;
    }

    const started = Date.now();
    const diary = { msg: "chat", tenant: caller.tenantId.slice(0, 8), provider: ai.provider };
    try {
      const result = await answer(ai, caller, turns);
      log({ level: "info", ...diary, model: result.model, ms: Date.now() - started, tools: result.toolsUsed.length, outcome: "ok" });
      res.json({ reply: result.reply, toolsUsed: result.toolsUsed });
    } catch (err) {
      const problem = err instanceof AiError ? err.kind : "server";
      log({ level: "error", ...diary, ms: Date.now() - started, outcome: "error", problem, error: (err as Error).message });
      const [status, message] = AI_PROBLEM_REPLIES[problem];
      res.status(status).json({ error: message });
    }
  });

  return router;
}
