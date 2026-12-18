/**
 * app.ts: the FRONT DESK of the shop.
 *
 * Every request from outside (ChatGPT, Render, a browser) arrives here first.
 * The front desk decides, in this order:
 *   1. "Are you open?"            -> /health answers Render's check
 *   2. "Is this letter for us?"   -> Allowed hosts check
 *   3. "Do you need to sign in?"  -> OAuth sign-in office (/register, /authorize, /login, /token)
 *   4. "Show me your ticket"      -> ticket check, then the clerk answers at /mcp
 *   5. Our own chat page          -> /chat (only if AI_API_KEY is set)
 *   6. Test back door             -> /mcp/<DEV_ACCESS_KEY> (only if turned on)
 *   7. Anything else              -> "Not found"
 * Order matters: like checkpoints at a building entrance, each request passes them top to bottom.
 */

// Tools to make a "fingerprint" of a key and compare two fingerprints safely
import { createHash, timingSafeEqual } from "node:crypto";
// The ticket checker (checks the sign-in ticket on every question)
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
// The ready-made sign-in office doors, and the address of our "information board"
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
// The Allowed hosts check (address on the envelope)
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
// The "phone line" between ChatGPT and the clerk for one question
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
// Express = the building itself (receives web requests and sends them to the right door)
import express, { type NextFunction, type Request, type Response } from "express";
// Limits how many tries someone gets (stops password guessing)
import { rateLimit } from "express-rate-limit";
// Find the customer's ID card (by user id from the ticket, or by username for the back door)
import { AuthError, resolveCallerById, resolveCallerByUsername, type Caller } from "./auth/caller.js";
// The password checker (the Saada Hisaab login API)
import { createLoginVerifier, type LoginVerifier } from "./auth/login.js";
// Our sign-in office (issues registrations, codes and tickets)
import { SaadaOAuthProvider } from "./auth/oauth-provider.js";
// The ticket type "read"
import { SCOPE_READ, SUPPORTED_SCOPES } from "./auth/scopes.js";
// Checks the token the Saada Hisaab POS server sends with every chat message
import { SERVICE_TOKEN, ServiceTokenVerifier } from "./auth/service-token.js";
// Our own chat page (src/chat/): sign-in, the page, and questions answered by an AI
import { chatRoutes } from "./chat/routes.js";
// Settings from .env
import { config, type AiSettings } from "./config.js";
// Prepares a fresh clerk (server.ts)
import { buildServer } from "./server.js";

// Settings the tests can swap (real use takes them from .env)
export interface AppOptions {
  /** Public address of this server (the OAuth issuer). Defaults to config; tests pass their own. */
  publicBaseUrl?: string;
  /** How sign-in passwords are checked. Defaults to LOGIN_MODE; tests pass their own. */
  loginVerifier?: LoginVerifier;
  /** The chat page's AI. Defaults to the AI_* settings; null turns the chat page off; tests pass a fake one. */
  ai?: AiSettings | null;
  /** The secret the POS server signs chat tokens with. Defaults to AI_SERVICE_SECRET; tests pass their own. */
  aiServiceSecret?: string | null;
  /** The POS data API the tools call (with the question's data token). Defaults to POS_API_URL; null = SQL only. */
  posApiUrl?: string | null;
}

// The front desk's diary: writes one line into the server logs (Render: Logs tab)
const log = (entry: Record<string, unknown>) => console.error(JSON.stringify(entry));

// A standard "sorry" note in the format MCP clients understand.
// status = the problem number (e.g. 404 = not found), message = short reason.
function jsonRpcError(res: Response, status: number, message: string): void {
  res.status(status).json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });
}

/**
 * The counter procedure for ONE question.
 * getCaller = how to find out who the customer is (from the ticket, or from the back door).
 * A fresh clerk is made for every question and sent home afterwards ("stateless").
 */
function mcpHandler(getCaller: (req: Request) => Promise<Caller>) {
  return async (req: Request, res: Response) => {
    // Step 1: find the customer's ID card
    let caller: Caller;
    try {
      caller = await getCaller(req);
    } catch (err) {
      // Known problem (e.g. "This account is disabled") -> 403 = not allowed
      if (err instanceof AuthError) return jsonRpcError(res, 403, err.message);
      // Unexpected problem (e.g. database not reachable) -> note it, tell the customer 503 = try later
      log({ level: "error", msg: "caller lookup failed", error: (err as Error).message });
      return jsonRpcError(res, 503, "Saada Hisaab is temporarily unavailable.");
    }

    // Step 2: prepare a fresh clerk for this customer (server.ts)
    const server = buildServer(caller);
    // Step 3: open a phone line for this one question (no session is kept afterwards)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    // When the call ends: hang up the line and send the clerk home
    res.on("close", () => {
      void transport.close();
      void server.close();
    });

    // Step 4: connect the clerk to the line and let him answer
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      // Something broke while answering -> note it, reply 500 = our fault
      log({ level: "error", msg: "MCP request failed", error: (err as Error).message });
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  };
}

/**
 * Reads the secret key from the back-door address /mcp/<key>.
 * Some keys contain "/", which splits them into pieces, so the pieces are joined back together.
 */
function accessKeyOf(req: Request): string {
  const raw: unknown = req.params.key;
  return Array.isArray(raw) ? raw.join("/") : String(raw ?? "");
}

// Makes a fixed-length "fingerprint" of a text (SHA-256), so two keys can be compared safely
const digest = (s: string) => createHash("sha256").update(s).digest();

/** Builds the whole front desk. index.ts then opens it on PORT. */
export function createApp(options: AppOptions = {}) {
  // ---------- Setup ----------
  // Our public address, e.g. https://saada-hisaab-mcp.onrender.com (any "/" at the end is removed)
  const base = (options.publicBaseUrl ?? config.PUBLIC_BASE_URL).replace(/\/+$/, "");
  // The clerk's counter address, e.g. https://saada-hisaab-mcp.onrender.com/mcp
  const mcpUrl = `${base}/mcp`;
  // Our sign-in office:
  //   issuer       = our name on every ticket
  //   resource     = tickets are only valid for our /mcp counter
  //   redirectHosts = places we may send the user back to after sign-in (chatgpt.com, claude.ai, localhost)
  //   last part    = the password checker (Saada Hisaab login API), shared with our own chat page
  const loginVerifier = options.loginVerifier ?? createLoginVerifier();
  const provider = new SaadaOAuthProvider(
    { issuer: base, resource: mcpUrl, redirectHosts: config.OAUTH_REDIRECT_HOSTS },
    loginVerifier,
  );

  // The building
  const app = express();
  // Don't advertise which software we use (gives attackers fewer clues)
  app.disable("x-powered-by");
  // On Render, a "doorman" (proxy) stands in front of us; trust his note about the visitor's real address.
  // Needed so the password-guessing limit counts each visitor separately.
  app.set("trust proxy", config.TRUST_PROXY || false);

  // ---------- Checkpoint 1: "Are you open?" ----------
  // Render asks this every few seconds. It comes before the Allowed hosts check,
  // because Render asks using its own internal address.
  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  // ---------- Checkpoint 2: "Is this letter for us?" (Allowed hosts) ----------
  // Only accept requests addressed to our own names (ALLOWED_HOSTS + our public address); others are rejected.
  app.use(hostHeaderValidation([...new Set([...config.ALLOWED_HOSTS, new URL(base).hostname])]));
  // Read letters written in JSON (the format ChatGPT uses); refuse huge letters over 1 MB
  app.use(express.json({ limit: "1mb" }));

  // ---------- Checkpoint 3: the sign-in office (OAuth) ----------
  // Opens these doors for ChatGPT:
  //   /.well-known/...  = information board: "here is where you sign in"
  //   /register         = ChatGPT registers itself as an app
  //   /authorize        = shows our "Sign in to Saada Hisaab" page
  //   /token            = swaps the one-time code for a ticket (and renews old tickets)
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(base),
      resourceServerUrl: new URL(mcpUrl),
      scopesSupported: SUPPORTED_SCOPES,
      resourceName: "Saada Hisaab",
      // Our office makes its own signed app IDs, and app passwords that never expire (see SaadaOAuthProvider).
      clientRegistrationOptions: { clientIdGeneration: false, clientSecretExpirySeconds: 0 },
    }),
  );
  // The same information board, also hung at the main door (some apps look for it there)
  const protectedResourceMetadata = {
    resource: mcpUrl, // what is protected: our /mcp counter
    authorization_servers: [new URL(base).href], // who gives the tickets: us
    scopes_supported: SUPPORTED_SCOPES, // ticket types: "read"
    resource_name: "Saada Hisaab",
  };
  app.get("/.well-known/oauth-protected-resource", (_req, res) => {
    res.json(protectedResourceMetadata);
  });

  // The sign-in form is sent here when the user clicks "Sign in".
  // Limit: 20 tries per 15 minutes per visitor (stops password guessing).
  const loginLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false });
  // Read the form (max 16 KB), then the sign-in office checks the password with the login API
  app.post("/login", loginLimiter, express.urlencoded({ extended: false, limit: "16kb" }), (req, res, next) => {
    provider.handleLogin((req.body ?? {}) as Record<string, unknown>, res).catch(next);
  });

  // ---------- Checkpoint 4: the clerk's counter /mcp (ticket needed) ----------
  // The ticket checker: the ticket must be real (our stamp), not expired, of type "read",
  // and made for our /mcp. No ticket -> 401 + "go to the information board to sign in".
  const requireToken = requireBearerAuth({
    verifier: provider,
    requiredScopes: [SCOPE_READ],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(new URL(mcpUrl)),
    expectedResource: new URL(mcpUrl),
  });
  // Questions arrive here: check the ticket, read the user id written on it, then the clerk answers
  app.post("/mcp", requireToken, mcpHandler((req) => resolveCallerById(String(req.auth?.extra?.userId ?? ""))));
  // Any other way of knocking (e.g. opening /mcp in a browser = GET) -> 405 "Method not allowed"
  app.all("/mcp", (_req, res) => jsonRpcError(res, 405, "Method not allowed"));

  // ---------- Checkpoint 5: our own chat page /chat, and the POS server's API /api/agent ----------
  // The customer signs in on our page and types questions, or the POS server sends its users' questions with a
  // signed token. An AI (Gemini, Groq, ...) answers using the same 16 questions and the same locked drawer.
  // Off until AI_API_KEY is set (see src/chat/).
  const chat = chatRoutes({
    issuer: base,
    ai: options.ai === undefined ? config.AI : (options.ai ?? undefined),
    loginVerifier,
    sessionHours: config.CHAT_SESSION_HOURS,
    messagesPerHour: config.CHAT_MESSAGES_PER_HOUR,
    // The POS server's token: checked on every call that carries one (kid "v1" = AI_SERVICE_SECRET)
    serviceTokens: new ServiceTokenVerifier({
      [SERVICE_TOKEN.currentKid]: options.aiServiceSecret === undefined ? config.AI_SERVICE_SECRET : (options.aiServiceSecret ?? undefined),
    }),
    // The POS head office: the tools ask it for the records when the POS sends a data token with the question
    posApiUrl: options.posApiUrl === undefined ? config.POS_API_URL : (options.posApiUrl ?? undefined),
  });
  app.use("/chat", chat.chat);
  // POST /api/agent/message (one JSON reply) and /api/agent/message/stream (streamed): a POS token on every call
  app.use("/api/agent", chat.agent);

  // ---------- Checkpoint 6: test back door /mcp/<DEV_ACCESS_KEY> (no sign-in) ----------
  // Only opened when BOTH DEV_ACCESS_KEY and DEV_USERNAME are set in .env.
  if (config.DEV_ACCESS_KEY && config.DEV_USERNAME) {
    // Fingerprint of the correct key
    const expectedKey = digest(config.DEV_ACCESS_KEY);
    // Whose business the back door shows (e.g. admin)
    const devUsername = config.DEV_USERNAME;
    // Compare fingerprints in a way that takes the same time either way (no clues for guessers).
    // Wrong key -> 404 "Not found" (pretend the door doesn't exist). Right key -> continue.
    const checkKey = (req: Request, res: Response, next: NextFunction) =>
      timingSafeEqual(digest(accessKeyOf(req)), expectedKey) ? next() : jsonRpcError(res, 404, "Not found");
    // Right key -> the clerk answers as DEV_USERNAME
    app.post("/mcp/*key", checkKey, mcpHandler(() => resolveCallerByUsername(devUsername)));
    // Browser or other way of knocking -> 405
    app.all("/mcp/*key", (_req, res) => jsonRpcError(res, 405, "Method not allowed"));
  }

  // ---------- Checkpoint 7: anything else ----------
  // Unknown address -> 404 "Not found"
  app.use((_req, res) => jsonRpcError(res, 404, "Not found"));
  // Last safety net: if anything above breaks unexpectedly, note it and reply 500 (no inside details shown)
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    log({ level: "error", msg: "unhandled error", error: err.message });
    if (!res.headersSent) jsonRpcError(res, 500, "Internal server error");
  });

  // The front desk is ready; index.ts opens it on PORT
  return app;
}
