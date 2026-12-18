import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

// Load <project root>/.env, or the file named by ENV_FILE (e.g. .env.supabase). Works from src/ and dist/.
// Real environment variables always win, so a host like Render needs no file at all.
const envFile = fileURLToPath(new URL(`../${process.env.ENV_FILE ?? ".env"}`, import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

function isValidTimeZone(tz: string): boolean {
  // The value is inlined into SQL, so allow only IANA-style names.
  if (!/^[A-Za-z0-9_+\-/]+$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * AI companies the chat page (/chat) can use. All of them accept the OpenAI "Chat Completions" format,
 * so only the address and the default model differ. gemini and groq have free tiers (checked December 2026).
 */
const AI_PROVIDER_NAMES = ["gemini", "groq", "deepseek", "openai", "custom"] as const;
type AiProvider = (typeof AI_PROVIDER_NAMES)[number];
const AI_PROVIDERS: Record<AiProvider, { baseUrl?: string; model?: string; fallbackModels?: string[]; reasoningEffort?: string }> = {
  // Free tier: Google AI Studio key. Gemini 3+ always "thinks"; "low" keeps answers quick and saves quota.
  // Flash-Lite first: tested 15 Dec 2026, the Lite models answered in 1-6 s while the bigger Flash models were
  // often overloaded (503 "high demand") or stuck. Free limits are per model, so backups also help when one
  // model's free quota runs out. For smarter (slower) answers set AI_MODEL=gemini-3.6-flash.
  gemini: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-3.5-flash-lite",
    fallbackModels: ["gemini-3.1-flash-lite", "gemini-3.6-flash"],
    reasoningEffort: "low",
  },
  // Free tier: Groq console key.
  groq: { baseUrl: "https://api.groq.com/openai/v1", model: "openai/gpt-oss-120b", fallbackModels: ["openai/gpt-oss-20b"] },
  // Paid (low cost).
  deepseek: { baseUrl: "https://api.deepseek.com", model: "deepseek-chat" },
  // Paid: set AI_MODEL.
  openai: { baseUrl: "https://api.openai.com/v1" },
  // Any other OpenAI-compatible API (e.g. OpenRouter): set AI_BASE_URL and AI_MODEL.
  custom: {},
};

/** The AI the chat page talks to (built from the AI_* settings). */
export interface AiSettings {
  provider: string;
  /** e.g. https://generativelanguage.googleapis.com/v1beta/openai (no trailing slash) */
  baseUrl: string;
  model: string;
  /** Tried in order when the model is busy, stuck, out of free quota or not found. */
  fallbackModels: string[];
  apiKey: string;
  /** Sent as reasoning_effort when set. */
  reasoningEffort?: string;
  /** How long one AI call may take before the next model is tried (default 35 seconds). */
  timeoutMs?: number;
}

const csv = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((s) => s.split(",").map((h) => h.trim()).filter(Boolean));

/** Other ways people write PG_SSL. */
const SSL_ALIASES: Record<string, string> = {
  true: "require", on: "require", "1": "require", yes: "require",
  false: "disable", off: "disable", "0": "disable", no: "disable",
  "verify-full": "verify", "verify-ca": "verify",
};

/** An optional setting where an empty value (`KEY=`) means "not set". */
const optional = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

const schema = z
  .object({
    NODE_ENV: z.string().default("development"),

    // ---------- Database ----------
    // One connection string for the whole database login (switch databases by changing only this), e.g.
    // postgresql://sh_mcp_readonly:<password>@<host>:5432/<database>?sslmode=require
    // When set, it wins over PG_HOST, PG_PORT, DB_NAME, DB_READONLY_USER and DB_READONLY_PASSWORD (and PG_SSL if
    // it has sslmode). Use the read-only login (db/sql/readonly-role.sql), never an admin login.
    DATABASE_URL: optional(z.string()),
    PG_HOST: z.string().default("localhost"),
    PG_PORT: z.coerce.number().int().positive().default(5432),
    DB_NAME: z.string().min(1),
    DB_READONLY_USER: z.string().min(1),
    DB_READONLY_PASSWORD: z.string().min(1),
    // disable: local PostgreSQL. require: encrypted (Supabase, cloud). verify: encrypted + certificate checked against
    // PG_SSL_CA_FILE. Also accepted: true/on/1 (= require), false/off/0 (= disable), verify-full/verify-ca (= verify).
    PG_SSL: z.preprocess(
      (v) => (typeof v === "string" ? (SSL_ALIASES[v.toLowerCase()] ?? v.toLowerCase()) : v),
      z.enum(["disable", "require", "verify"], { error: "use disable, require or verify" }).default("disable"),
    ),
    PG_SSL_CA_FILE: optional(z.string()),

    // ---------- HTTP ----------
    // Render must listen on all interfaces; locally only on this machine.
    HOST: z.string().default(process.env.RENDER ? "0.0.0.0" : "127.0.0.1"),
    PORT: z.coerce.number().int().positive().default(3000),
    ALLOWED_HOSTS: csv("localhost,127.0.0.1"),
    // Number of proxies in front of the app (Render: 1), so rate limits see the real client IP.
    TRUST_PROXY: z.coerce.number().int().min(0).default(process.env.RENDER ? 1 : 0),
    // Public address of this AI service (the same value the POS server calls), e.g. https://demoai.sadahisab.com/.
    // Used as the OAuth issuer and as an allowed host. Defaults to Render's URL, else localhost.
    AI_SERVICE_URL: optional(z.url()),
    RENDER_EXTERNAL_URL: optional(z.url()),
    RENDER_EXTERNAL_HOSTNAME: optional(z.string()),

    // ---------- Business ----------
    BUSINESS_TIMEZONE: z.string().default("Asia/Karachi").refine(isValidTimeZone, "must be a valid IANA time zone"),
    CURRENCY: z.string().regex(/^[A-Z]{3}$/, "must be a 3-letter ISO code").default("PKR"),

    // ---------- OAuth (how ChatGPT users sign in) ----------
    // Signs client IDs, authorization codes and tokens. Changing it signs everyone out.
    OAUTH_SECRET: z.string().min(32, "OAUTH_SECRET must be at least 32 random characters"),
    // Hosts allowed as OAuth redirect targets when clients register.
    OAUTH_REDIRECT_HOSTS: csv("chatgpt.com,chat.openai.com,claude.ai,localhost,127.0.0.1"),
    // dev: any Saada Hisaab username + DEV_LOGIN_PASSWORD (dummy data only). api: Saada Hisaab login API.
    LOGIN_MODE: z.enum(["dev", "api"]).default("dev"),
    DEV_LOGIN_PASSWORD: optional(z.string()),
    SAADA_LOGIN_API_URL: optional(z.url()),
    // How an API-verified user is found in our database. id (production): the API's user id, with the same
    // tenant. username: only when the login API and this database are different copies (the demo).
    LOGIN_MATCH_BY: z.enum(["id", "username"]).default("id"),

    // ---------- Dev shortcut without OAuth (optional) ----------
    // When both are set, /mcp/<DEV_ACCESS_KEY> acts as DEV_USERNAME. Leave empty to disable.
    DEV_USERNAME: optional(z.string().min(1)),
    DEV_ACCESS_KEY: optional(z.string().min(24, "DEV_ACCESS_KEY must be at least 24 random characters")),

    // ---------- Chat API called by the Saada Hisaab POS server ----------
    // Shared with the POS server: it signs a token (HS256, kid "v1") for every chat message with this secret.
    // Empty = chat requests with a POS token are refused (503); the chat page's own sign-in still works.
    AI_SERVICE_SECRET: optional(z.string().min(32, "AI_SERVICE_SECRET must be at least 32 characters")),
    // The POS data API the report tools call instead of SQL, e.g. https://<POS API address>/api/ai/data (given by the
    // POS team). Used only for questions that bring a data token (X-POS-Data-Token). Empty = every tool uses SQL.
    POS_API_URL: optional(z.url().refine((u) => /^https?:\/\//i.test(u), "must start with http:// or https://")),

    // ---------- Chat page /chat (our own chatbot, optional) ----------
    // Which AI answers in the chat page. Not needed for the ChatGPT/Claude plugin.
    AI_PROVIDER: z.enum(AI_PROVIDER_NAMES).default("gemini"),
    // The AI company's API key. Empty = the chat page is off.
    AI_API_KEY: optional(z.string().min(10, "AI_API_KEY looks too short")),
    // A different model than the provider's default (e.g. gemini-4-hydrogen).
    AI_MODEL: optional(z.string().min(1)),
    // Backup models, comma-separated, tried when the main one is busy or out of quota. "none" = no backup.
    AI_FALLBACK_MODELS: optional(z.string().min(1)),
    // Only for AI_PROVIDER=custom (or to override the provider's address).
    AI_BASE_URL: optional(z.url()),
    // low | medium | high ... or "off" to not send it. Default: the provider's setting above.
    AI_REASONING_EFFORT: optional(z.string().regex(/^[a-z]+$/, "use a word like low, medium, high or off")),
    // How long a chat sign-in lasts.
    CHAT_SESSION_HOURS: z.coerce.number().int().min(1).max(24 * 30).default(12),
    // Questions per user per hour (keeps the free AI quota from running out).
    CHAT_MESSAGES_PER_HOUR: z.coerce.number().int().min(1).max(1000).default(30),
  })
  .superRefine((c, ctx) => {
    const fail = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (c.PG_SSL === "verify" && !c.PG_SSL_CA_FILE) fail("PG_SSL_CA_FILE", "required when PG_SSL=verify");
    if (c.LOGIN_MODE === "dev" && (c.DEV_LOGIN_PASSWORD ?? "").length < 8) {
      fail("DEV_LOGIN_PASSWORD", "required (at least 8 characters) when LOGIN_MODE=dev");
    }
    if (c.LOGIN_MODE === "api" && !c.SAADA_LOGIN_API_URL) fail("SAADA_LOGIN_API_URL", "required when LOGIN_MODE=api");
    if (c.DEV_ACCESS_KEY && !c.DEV_USERNAME) fail("DEV_USERNAME", "required when DEV_ACCESS_KEY is set");
    if (c.AI_API_KEY) {
      const preset = AI_PROVIDERS[c.AI_PROVIDER];
      if (!(c.AI_BASE_URL ?? preset.baseUrl)) fail("AI_BASE_URL", `required when AI_PROVIDER=${c.AI_PROVIDER}`);
      if (!(c.AI_MODEL ?? preset.model)) fail("AI_MODEL", `required when AI_PROVIDER=${c.AI_PROVIDER}`);
    }
  });

/**
 * Splits a PostgreSQL connection string into the separate database settings.
 * postgresql://user:pass@host:5432/db?sslmode=require -> PG_HOST, PG_PORT, DB_NAME, DB_READONLY_USER,
 * DB_READONLY_PASSWORD, PG_SSL. Special characters in the user or password must be %-encoded (@ = %40).
 */
export function parseDatabaseUrl(raw: string): Record<string, string> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("not a valid connection string (expected postgresql://user:password@host:5432/database)");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new Error(`must start with postgresql:// (got ${url.protocol}//)`);
  }
  const out: Record<string, string> = {};
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1"); // IPv6 addresses come in [brackets]
  if (host) out.PG_HOST = decodeURIComponent(host);
  if (url.port) out.PG_PORT = url.port;
  const database = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
  if (database) out.DB_NAME = database;
  if (url.username) out.DB_READONLY_USER = decodeURIComponent(url.username);
  if (url.password) out.DB_READONLY_PASSWORD = decodeURIComponent(url.password);
  // sslmode as libpq names it; prefer/allow leave PG_SSL as configured.
  const sslmode = url.searchParams.get("sslmode");
  if (sslmode === "disable") out.PG_SSL = "disable";
  else if (sslmode === "require") out.PG_SSL = "require";
  else if (sslmode === "verify-ca" || sslmode === "verify-full") out.PG_SSL = "verify";
  return out;
}

let fromDatabaseUrl: Record<string, string> = {};
if (process.env.DATABASE_URL?.trim()) {
  try {
    fromDatabaseUrl = parseDatabaseUrl(process.env.DATABASE_URL);
  } catch (err) {
    throw new Error(`Invalid configuration:\n  - DATABASE_URL: ${(err as Error).message}`);
  }
}

// Spaces and Windows line ends around a value are ignored, and an empty value (KEY=) means "not set",
// so the default applies (e.g. an empty PG_SSL= is "disable", an empty PORT= is 3000).
const settings = Object.fromEntries(
  Object.entries({ ...process.env, ...fromDatabaseUrl })
    .map(([key, value]) => [key, typeof value === "string" ? value.trim() : value])
    .filter(([, value]) => value !== ""),
);
const parsed = schema.safeParse(settings);
if (!parsed.success) {
  const problems = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
  throw new Error(`Invalid configuration:\n${problems}`);
}

const c = parsed.data;
const publicBaseUrl = (c.AI_SERVICE_URL ?? c.RENDER_EXTERNAL_URL ?? `http://localhost:${c.PORT}`).replace(/\/+$/, "");
const extraHosts = [new URL(publicBaseUrl).hostname, ...(c.RENDER_EXTERNAL_HOSTNAME ? [c.RENDER_EXTERNAL_HOSTNAME] : [])];

const aiPreset = AI_PROVIDERS[c.AI_PROVIDER];
const aiEffort = c.AI_REASONING_EFFORT === "off" ? undefined : (c.AI_REASONING_EFFORT ?? aiPreset.reasoningEffort);
const aiModel = c.AI_MODEL ?? aiPreset.model!;
const aiFallbacks =
  c.AI_FALLBACK_MODELS === undefined
    ? (aiPreset.fallbackModels ?? [])
    : c.AI_FALLBACK_MODELS.trim().toLowerCase() === "none"
      ? []
      : c.AI_FALLBACK_MODELS.split(",").map((m) => m.trim()).filter(Boolean);
const ai: AiSettings | undefined = c.AI_API_KEY
  ? {
      provider: c.AI_PROVIDER,
      baseUrl: (c.AI_BASE_URL ?? aiPreset.baseUrl!).replace(/\/+$/, ""),
      model: aiModel,
      fallbackModels: [...new Set(aiFallbacks)].filter((m) => m !== aiModel),
      apiKey: c.AI_API_KEY,
      ...(aiEffort ? { reasoningEffort: aiEffort } : {}),
    }
  : undefined;

export const config = {
  ...c,
  /** e.g. https://saada-hisaab-mcp.onrender.com (no trailing slash). */
  PUBLIC_BASE_URL: publicBaseUrl,
  ALLOWED_HOSTS: [...new Set([...c.ALLOWED_HOSTS, ...extraHosts])],
  /** e.g. https://<POS API address>/api/ai/data (no trailing slash), or undefined (tools use SQL). */
  POS_API_URL: c.POS_API_URL?.replace(/\/+$/, ""),
  /** The chat page's AI, or undefined when AI_API_KEY is not set (chat page off). */
  AI: ai,
};
