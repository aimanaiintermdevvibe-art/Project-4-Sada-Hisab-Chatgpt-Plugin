/**
 * ai-client.ts: the PHONE to the AI company (Gemini, Groq, DeepSeek, OpenAI, ...).
 *
 * All of them understand the same "OpenAI Chat Completions" format, so one phone works for all.
 * Only the address (base URL), the model name and the API key change, and those come from .env.
 * The AI never touches the database: it can only ASK us to run one of the 16 questions (a "tool call").
 *
 * Free AI models are often busy. So the phone:
 *   - tries again once after a short wait when the model says it is overloaded (HTTP 5xx),
 *   - then calls the backup models (AI_FALLBACK_MODELS), which also have their own free quota,
 *   - gives up on one model after `timeoutMs` (a stuck model must not keep the customer waiting).
 */
import type { AiSettings } from "../config.js";

/** The AI asking us to run one tool. Extra fields (e.g. Gemini's thought signature) are kept and sent back. */
export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  [extra: string]: unknown;
}

/** One message in the conversation we send to the AI. */
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  [extra: string]: unknown;
}

/** One of the 16 questions, described the way the AI expects (JSON Schema for its details). */
export interface ToolDefinition {
  type: "function";
  function: { name: string; description: string; parameters?: Record<string, unknown> };
}

/**
 * What went wrong:
 *   bad_key   = the API key was refused (Groq/OpenAI say 401; Gemini says 400 "Please pass a valid API key")
 *   limit     = free quota used up (429)
 *   busy      = the model is overloaded or not reachable (5xx, network)
 *   timeout   = no answer in time
 *   not_found = the model name does not exist (404)
 *   other     = the AI refused the request for another reason
 */
export type AiProblem = "bad_key" | "limit" | "busy" | "timeout" | "not_found" | "other";

export class AiError extends Error {
  constructor(
    message: string,
    readonly kind: AiProblem,
    readonly status?: number,
  ) {
    super(message);
  }
}

const DEFAULT_TIMEOUT_MS = 35_000;
const RETRY_DELAY_MS = 1_500;

/** One call to one model. */
async function callModel(ai: AiSettings, model: string, messages: ChatMessage[], tools: ToolDefinition[]): Promise<ChatMessage> {
  let res: Response;
  try {
    res = await fetch(`${ai.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ai.apiKey}` },
      body: JSON.stringify({
        model,
        messages,
        tools,
        ...(ai.reasoningEffort ? { reasoning_effort: ai.reasoningEffort } : {}),
      }),
      signal: AbortSignal.timeout(ai.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = (err as Error).name === "TimeoutError";
    throw new AiError(`${model}: ${timedOut ? "no answer in time" : `request failed: ${(err as Error).message}`}`, timedOut ? "timeout" : "busy");
  }

  if (!res.ok) {
    // Keep a short piece of their explanation for our diary (it never contains the API key).
    const detail = (await res.text().catch(() => "")).slice(0, 500);
    const s = res.status;
    const kind: AiProblem =
      s === 401 || s === 403 || (s === 400 && /api[ _-]?key/i.test(detail))
        ? "bad_key"
        : s === 429
          ? "limit"
          : s === 404
            ? "not_found"
            : s >= 500
              ? "busy"
              : "other";
    throw new AiError(`${model} answered ${s}: ${detail}`, kind, s);
  }

  const body = (await res.json().catch(() => null)) as { choices?: { message?: unknown }[] } | null;
  const message = body?.choices?.[0]?.message;
  if (!message || typeof message !== "object") throw new AiError(`${model}: empty answer`, "busy");
  return message as ChatMessage;
}

/**
 * Sends the conversation and the menu of tools; returns the AI's next message (an answer or tool calls)
 * and the model that gave it. Tries the main model, then the backups.
 */
export async function chatCompletion(
  ai: AiSettings,
  messages: ChatMessage[],
  tools: ToolDefinition[],
): Promise<{ message: ChatMessage; model: string }> {
  let last: AiError | undefined;
  for (const model of [ai.model, ...ai.fallbackModels]) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return { message: await callModel(ai, model, messages, tools), model };
      } catch (err) {
        if (!(err instanceof AiError)) throw err;
        last = err;
        // A wrong key or a refused request is the same for every model: stop.
        if (err.kind === "bad_key" || err.kind === "other") throw err;
        // Overloaded: one more try after a short wait. Out of quota, stuck or unknown: next model straight away.
        if (err.kind !== "busy" || attempt === 2) break;
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
  }
  throw last!;
}
