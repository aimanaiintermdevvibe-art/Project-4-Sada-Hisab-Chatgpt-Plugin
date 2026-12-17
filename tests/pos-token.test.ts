import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { SignJWT, type JWTPayload } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppOptions } from "../src/app.js";
import { resolveCallerByUsername, type Caller } from "../src/auth/caller.js";
import { DevPasswordLogin } from "../src/auth/login.js";
import { pool } from "../src/db/pool.js";
import { USER_A, USER_B } from "./helpers.js";

// The chat API as the Saada Hisaab POS server calls it: every message carries
//   Authorization: Bearer <HS256 JWT, kid "v1", iss "sadahisab-pos", aud "sadahisab-ai", sub, tid, jti, iat, exp = iat + 60>
// signed with AI_SERVICE_SECRET. Every token is checked; anything wrong gets an error reply.

const SECRET = "test-ai-service-secret-0123456789abcdef";
const PASSWORD = "test-password-123";

let A: Caller;
let B: Caller;
let aiServer: http.Server;
let aiUrl = "";
let aiRequests: any[] = [];
/** What the fake AI answers (streamed in 5-character pieces). */
let aiAnswer = "ok";
let appServer: http.Server;
let base = "";
let handler: http.RequestListener = () => {};

const useApp = (options: Partial<AppOptions> = {}) => {
  handler = createApp({
    publicBaseUrl: base,
    loginVerifier: new DevPasswordLogin(PASSWORD),
    ai: { provider: "custom", baseUrl: aiUrl, model: "fake-model", fallbackModels: [], apiKey: "test-ai-key-123456", timeoutMs: 2_000 },
    aiServiceSecret: SECRET,
    ...options,
  });
};

beforeAll(async () => {
  [A, B] = [await resolveCallerByUsername(USER_A), await resolveCallerByUsername(USER_B)];
  // A fake AI that answers aiAnswer ("ok" unless a test changes it), streamed in 5-character pieces when asked.
  aiServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c)).on("end", () => {
      const body = JSON.parse(raw || "{}");
      aiRequests.push(body);
      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const pieces = aiAnswer.match(/[\s\S]{1,5}/g) ?? [];
        res.end(pieces.map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`).join("") + "data: [DONE]\n\n");
      } else res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { role: "assistant", content: aiAnswer } }] }));
    });
  });
  await new Promise<void>((resolve) => aiServer.listen(0, "127.0.0.1", () => resolve()));
  aiUrl = `http://127.0.0.1:${(aiServer.address() as AddressInfo).port}/v1`;
  appServer = http.createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve) => appServer.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
});
beforeEach(() => {
  aiRequests = [];
  aiAnswer = "ok";
  useApp();
});
afterAll(async () => {
  await new Promise<void>((resolve) => appServer.close(() => resolve()));
  await new Promise<void>((resolve) => aiServer.close(() => resolve()));
  await pool.end();
});

/** A token as the POS server makes it. Pass a claim or header field as undefined to leave it out. */
async function posToken(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, secret = SECRET) {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    iss: "sadahisab-pos", aud: "sadahisab-ai", sub: A.userId, tid: A.tenantId, jti: randomUUID(), iat: now, exp: now + 60, ...claims,
  };
  for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k];
  return new SignJWT(payload as JWTPayload).setProtectedHeader({ alg: "HS256", kid: "v1", ...header } as { alg: string }).sign(new TextEncoder().encode(secret));
}

async function ask(authorization?: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/chat/api/message`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(authorization !== undefined ? { Authorization: authorization } : {}), ...headers },
    body: JSON.stringify({ messages: [{ role: "user", content: "Tell me about my business" }] }),
  });
  const text = await res.text();
  let body: any = {};
  try { body = JSON.parse(text); } catch {}
  return { res, body, text };
}

describe("a valid POS token", () => {
  it("answers as the token's user, for that user's business", async () => {
    const r = await ask(`Bearer ${await posToken()}`);
    expect(r.res.status, r.text).toBe(200);
    expect(r.body.reply).toBe("ok");
    expect(aiRequests[0].messages[0].content).toContain("Demo Account");
  });

  it("another user's token reaches only their business", async () => {
    const r = await ask(`Bearer ${await posToken({ sub: B.userId, tid: B.tenantId })}`);
    expect(r.res.status).toBe(200);
    expect(aiRequests[0].messages[0].content).toContain("ABC Traders");
    expect(aiRequests[0].messages[0].content).not.toContain("Demo Account");
  });

  it("works with streaming too", async () => {
    const r = await ask(`Bearer ${await posToken()}`, { Accept: "text/event-stream" });
    expect(r.res.headers.get("content-type")).toContain("text/event-stream");
    expect(r.text).toContain("event: done");
  });
});

describe("every bad token gets an error reply (and never reaches the AI)", () => {
  const cases: [string, () => Promise<string | undefined>, number, RegExp][] = [
    ["no Authorization header and no sign-in", async () => undefined, 401, /sign in/],
    ["not a Bearer token", async () => "Basic dXNlcjpwYXNz", 401, /Authorization: Bearer/],
    ["not a JWT", async () => "Bearer not-a-jwt", 401, /Invalid token/],
    ["signed with another secret", async () => `Bearer ${await posToken({}, {}, "some-other-secret-0123456789abcdefghij")}`, 401, /Invalid token/],
    ["expired", async () => { const t = Math.floor(Date.now() / 1000) - 120; return `Bearer ${await posToken({ iat: t, exp: t + 60 })}`; }, 401, /expired/],
    ["wrong issuer", async () => `Bearer ${await posToken({ iss: "someone-else" })}`, 401, /Invalid token/],
    ["wrong audience", async () => `Bearer ${await posToken({ aud: "another-service" })}`, 401, /Invalid token/],
    ["no kid", async () => `Bearer ${await posToken({}, { kid: undefined })}`, 401, /Invalid token/],
    ["unknown kid", async () => `Bearer ${await posToken({}, { kid: "v2" })}`, 401, /Invalid token/],
    ["lives longer than 60 seconds", async () => { const t = Math.floor(Date.now() / 1000); return `Bearer ${await posToken({ iat: t, exp: t + 3600 })}`; }, 401, /Invalid token/],
    ["issued in the future", async () => { const t = Math.floor(Date.now() / 1000) + 120; return `Bearer ${await posToken({ iat: t, exp: t + 60 })}`; }, 401, /Invalid token/],
    ["no tid", async () => `Bearer ${await posToken({ tid: undefined })}`, 401, /Invalid token/],
    ["no jti", async () => `Bearer ${await posToken({ jti: undefined })}`, 401, /Invalid token/],
    ["no sub", async () => `Bearer ${await posToken({ sub: undefined })}`, 401, /Invalid token/],
    ["tid of another business", async () => `Bearer ${await posToken({ tid: B.tenantId })}`, 403, /does not match/],
    ["unknown user", async () => `Bearer ${await posToken({ sub: "no-such-user" })}`, 403, /Unknown Saada Hisaab user/],
  ];
  it.each(cases)("%s", async (_name, make, status, error) => {
    const r = await ask(await make());
    expect(r.res.status, r.text).toBe(status);
    expect(r.body.error).toMatch(error);
    expect(aiRequests).toHaveLength(0);
  });

  it("a 401 says why in WWW-Authenticate", async () => {
    const r = await ask("Bearer not-a-jwt");
    expect(r.res.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("only HS256 is accepted (alg none or HS512 are refused)", async () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const t = Math.floor(Date.now() / 1000);
    const claims = { iss: "sadahisab-pos", aud: "sadahisab-ai", sub: A.userId, tid: A.tenantId, jti: randomUUID(), iat: t, exp: t + 60 };
    expect((await ask(`Bearer ${b64({ alg: "none", kid: "v1" })}.${b64(claims)}.`)).res.status).toBe(401);
    const hs512 = await new SignJWT({ ...claims, jti: randomUUID() }).setProtectedHeader({ alg: "HS512", kid: "v1" }).sign(new TextEncoder().encode(SECRET));
    expect((await ask(`Bearer ${hs512}`)).res.status).toBe(401);
    expect(aiRequests).toHaveLength(0);
  });

  it("a token works once (a copied token is refused)", async () => {
    const token = await posToken();
    expect((await ask(`Bearer ${token}`)).res.status).toBe(200);
    const again = await ask(`Bearer ${token}`);
    expect(again.res.status).toBe(401);
    expect(again.body.error).toBe("Token already used.");
  });

  it("a bad token is refused even with a valid chat page cookie (no fallback)", async () => {
    const login = await fetch(`${base}/chat/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER_A, password: PASSWORD }),
    });
    const cookie = login.headers.getSetCookie().find((c) => c.startsWith("sh_chat="))!.split(";")[0]!;
    expect((await ask(undefined, { Cookie: cookie })).res.status).toBe(200); // the page itself still works
    expect((await ask("Bearer not-a-jwt", { Cookie: cookie })).res.status).toBe(401);
  });

  it("without AI_SERVICE_SECRET every token is refused with 503", async () => {
    useApp({ aiServiceSecret: null });
    const r = await ask(`Bearer ${await posToken()}`);
    expect(r.res.status).toBe(503);
    expect(r.body.error).toContain("AI_SERVICE_SECRET");
  });
});

describe("POS API: /api/agent/message and /api/agent/message/stream", () => {
  const post = async (path: string, body: unknown, authorization?: string, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(authorization !== undefined ? { Authorization: authorization } : {}), ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = {};
    try { json = JSON.parse(text); } catch {}
    return { res, json, text };
  };
  const question = { messages: [{ role: "user", content: "Tell me about my business" }] };

  it("/api/agent/message answers with one JSON reply", async () => {
    const r = await post("/api/agent/message", question, `Bearer ${await posToken()}`);
    expect(r.res.status, r.text).toBe(200);
    expect(r.res.headers.get("content-type")).toContain("application/json");
    expect(r.json).toEqual({ reply: "ok", toolsUsed: [], suggestions: [] });
    expect(aiRequests[0].messages[0].content).toContain("Demo Account");
  });

  it("/api/agent/message/stream always streams (no Accept header needed)", async () => {
    const r = await post("/api/agent/message/stream", question, `Bearer ${await posToken()}`);
    expect(r.res.status).toBe(200);
    expect(r.res.headers.get("content-type")).toContain("text/event-stream");
    expect(r.text).toContain("event: delta");
    expect(r.text).toContain('event: done\ndata: {"reply":"ok","toolsUsed":[],"suggestions":[]}');
  });

  it("also accepts one question as { message, history }", async () => {
    const r = await post(
      "/api/agent/message",
      { message: "And this month?", history: [{ role: "user", content: "What is today's sale?" }, { role: "assistant", content: "PKR 0" }] },
      `Bearer ${await posToken()}`,
    );
    expect(r.res.status, r.text).toBe(200);
    expect(aiRequests[0].messages.slice(1)).toEqual([
      { role: "user", content: "What is today's sale?" },
      { role: "assistant", content: "PKR 0" },
      { role: "user", content: "And this month?" },
    ]);
  });

  it.each(["/api/agent/message", "/api/agent/message/stream"])("%s: no token = 401, even with a chat page cookie", async (path) => {
    const login = await fetch(`${base}/chat/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER_A, password: PASSWORD }),
    });
    const cookie = login.headers.getSetCookie().find((c) => c.startsWith("sh_chat="))!.split(";")[0]!;
    const r = await post(path, question, undefined, { Cookie: cookie });
    expect(r.res.status).toBe(401);
    expect(r.json.error).toMatch(/Authorization: Bearer/);
    expect(r.res.headers.get("www-authenticate")).toContain("invalid_token");
    expect(aiRequests).toHaveLength(0);
  });

  it.each(["/api/agent/message", "/api/agent/message/stream"])("%s: bad, reused or mismatched tokens are refused", async (path) => {
    expect((await post(path, question, "Bearer not-a-jwt")).res.status).toBe(401);
    const once = await posToken();
    expect((await post(path, question, `Bearer ${once}`)).res.status).toBe(200);
    expect((await post(path, question, `Bearer ${once}`)).json.error).toBe("Token already used.");
    expect((await post(path, question, `Bearer ${await posToken({ tid: B.tenantId })}`)).res.status).toBe(403);
  });

  it("a token used on one endpoint cannot be used on the other", async () => {
    const token = await posToken();
    expect((await post("/api/agent/message", question, `Bearer ${token}`)).res.status).toBe(200);
    expect((await post("/api/agent/message/stream", question, `Bearer ${token}`)).res.status).toBe(401);
  });

  it("no question = 400; GET = 405", async () => {
    expect((await post("/api/agent/message", { messages: [] }, `Bearer ${await posToken()}`)).res.status).toBe(400);
    expect((await fetch(`${base}/api/agent/message`)).status).toBe(405);
    expect((await fetch(`${base}/api/agent/message/stream`)).status).toBe(405);
  });

  it("without an AI key the endpoints say so (503)", async () => {
    useApp({ ai: null });
    const r = await post("/api/agent/message", question, `Bearer ${await posToken()}`);
    expect(r.res.status).toBe(503);
    expect(r.json.error).toContain("AI_API_KEY");
  });
});

describe("POS API: follow-up questions come as a separate list (for buttons)", () => {
  const F = "```";
  const answerWith = (block: string) => `Here is your product list.\n\n| Product | Stock |\n|---|---:|\n| Body Spray | 46 |\n\n${block}`;
  const forms: [string, string][] = [
    ["with backticks", `${F}suggest\n["Check low stock items", "Show my sales summary by product"]\n${F}`],
    ["on one line, no backticks", `suggest ["Check low stock items", "Show my sales summary by product"]`],
    ["on its own line, no backticks", `suggest\n["Check low stock items", "Show my sales summary by product"]`],
  ];
  const call = async (path: string) => {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${await posToken()}` },
      body: JSON.stringify({ message: "Show my product list" }),
    });
    return { res, text: await res.text() };
  };

  it.each(forms)("/api/agent/message, block %s", async (_name, block) => {
    aiAnswer = answerWith(block);
    const r = JSON.parse((await call("/api/agent/message")).text);
    expect(r.suggestions).toEqual(["Check low stock items", "Show my sales summary by product"]);
    expect(r.reply).not.toMatch(/suggest/i);
    expect(r.reply).toContain("| Body Spray | 46 |");
  });

  it.each(forms)("/api/agent/message/stream, block %s: never streamed as text, sent in done", async (_name, block) => {
    aiAnswer = answerWith(block);
    const { text } = await call("/api/agent/message/stream");
    const events = text.split("\n\n").filter((b) => b.startsWith("event: ")).map((b) => {
      const [event, data] = b.split("\n");
      return { event: event!.slice(7), data: JSON.parse(data!.slice(6)) };
    });
    const streamed = events.filter((e) => e.event === "delta").map((e) => e.data.text).join("");
    expect(streamed).not.toMatch(/suggest/i);
    expect(streamed).toContain("| Body Spray | 46 |");
    const done = events.find((e) => e.event === "done")!.data;
    expect(done.suggestions).toEqual(["Check low stock items", "Show my sales summary by product"]);
    expect(done.reply.trim()).toBe(streamed.trim());
  });

  it("no block: suggestions is an empty list, the reply is unchanged", async () => {
    aiAnswer = "I suggest you check the ledger.";
    const r = JSON.parse((await call("/api/agent/message")).text);
    expect(r).toEqual({ reply: "I suggest you check the ledger.", toolsUsed: [], suggestions: [] });
  });
});
