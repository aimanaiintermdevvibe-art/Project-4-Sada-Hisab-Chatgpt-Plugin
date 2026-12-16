/**
 * ai-client.ts: the PHONE to the AI company (Gemini, Groq, DeepSeek, OpenAI, ...).
 *
 * All of them understand the same "OpenAI Chat Completions" format, so one phone works for all.
 * Only the address (base URL), the model name and the API key change, and those come from .env.
 * The AI never touches the database: it can only ASK us to run one of the 16 questions (a "tool call").
 *
 * The answer is STREAMED: the AI sends it in small pieces as it writes, and each piece is passed on
 * (onText) so the customer sees the words appear. Tool requests arrive in pieces too and are put back together.
 *
 * Free AI models are often busy. So the phone:
 *   - tries again once after a short wait when the model says it is overloaded (HTTP 5xx),
 *   - then calls the backup models (AI_FALLBACK_MODELS), which also have their own free quota,
 *   - gives up on a model that sends nothing for `timeoutMs` (a stuck model must not keep the customer waiting).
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
 *   busy      = the model is overloaded, not reachable, or its answer broke off (5xx, network)
 *   timeout   = the model sent nothing for too long
 *   not_found = the model name does not exist (404)
 *   cancelled = the customer closed the page, so we stopped
 *   other     = the AI refused the request for another reason
 */
export type AiProblem = "bad_key" | "limit" | "busy" | "timeout" | "not_found" | "cancelled" | "other";

export class AiError extends Error {
  /** Some of this model's answer had already been passed on before it failed. */
  streamed = false;
  constructor(
    message: string,
    readonly kind: AiProblem,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Who wants the answer as it is written, and how to stop. */
export interface StreamHandlers {
  /** A piece of the answer text, as the AI writes it. */
  onText?: (piece: string) => void;
  /** The text passed on so far is void: that model failed and another one is tried. */
  onRestart?: () => void;
  /** Stops the call (the customer closed the page). */
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 35_000;
const RETRY_DELAY_MS = 1_500;

/** Puts a streamed answer back together: its text, its tool requests (sent in pieces) and Gemini's signature. */
class StreamedMessage {
  private text = "";
  private calls: ToolCall[] = [];
  private extraContent: unknown;

  /** Adds one chunk; returns the new text in it (if any). */
  add(chunk: { choices?: { delta?: Record<string, unknown>; message?: Record<string, unknown> }[] }): string {
    const choice = chunk?.choices?.[0];
    const delta = choice?.delta ?? choice?.message;
    if (!delta || typeof delta !== "object") return "";
    if (delta.extra_content) this.extraContent = delta.extra_content;

    if (Array.isArray(delta.tool_calls)) {
      for (const piece of delta.tool_calls as Record<string, any>[]) {
        const i = typeof piece.index === "number" ? piece.index : this.calls.length;
        const call = (this.calls[i] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
        if (piece.id) call.id = piece.id;
        const name = piece.function?.name;
        if (typeof name === "string" && name && call.function.name !== name) call.function.name += name;
        const args = piece.function?.arguments;
        if (typeof args === "string") call.function.arguments += args;
        else if (args && typeof args === "object") call.function.arguments = JSON.stringify(args);
        // Anything else on the call (Gemini's extra_content with its thought signature) is kept as received.
        for (const [key, value] of Object.entries(piece)) {
          if (!["index", "id", "type", "function"].includes(key) && value != null) call[key] = value;
        }
      }
    }
    const text = typeof delta.content === "string" ? delta.content : "";
    this.text += text;
    return text;
  }

  message(): ChatMessage {
    const calls = this.calls.filter(Boolean);
    return {
      role: "assistant",
      content: this.text || null,
      ...(calls.length ? { tool_calls: calls } : {}),
      ...(this.extraContent ? { extra_content: this.extraContent } : {}),
    };
  }
}

/** One call to one model, read as a stream. */
async function callModel(
  ai: AiSettings,
  model: string,
  messages: ChatMessage[],
  tools: ToolDefinition[],
  h: StreamHandlers,
): Promise<ChatMessage> {
  // Gives up when the model sends nothing for `limit` ms (restarted by every piece that arrives).
  const idle = new AbortController();
  const limit = ai.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timer = setTimeout(() => idle.abort(), limit);
  const stillAlive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), limit);
  };
  const signal = h.signal ? AbortSignal.any([h.signal, idle.signal]) : idle.signal;
  const broken = (err: unknown) =>
    h.signal?.aborted
      ? new AiError(`${model}: cancelled by the customer`, "cancelled")
      : idle.signal.aborted
        ? new AiError(`${model}: no answer in time`, "timeout")
        : new AiError(`${model}: request failed: ${(err as Error).message}`, "busy");

  let streamed = false;
  try {
    let res: Response;
    try {
      res = await fetch(`${ai.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${ai.apiKey}` },
        body: JSON.stringify({
          model,
          messages,
          tools,
          stream: true,
          ...(ai.reasoningEffort ? { reasoning_effort: ai.reasoningEffort } : {}),
        }),
        signal,
      });
    } catch (err) {
      throw broken(err);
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
    stillAlive();

    const answer = new StreamedMessage();
    const pass = (text: string) => {
      if (!text) return;
      streamed = true;
      h.onText?.(text);
    };

    // A provider that ignored "stream": one normal answer.
    if (!(res.headers.get("content-type") ?? "").includes("text/event-stream") || !res.body) {
      const body = (await res.json().catch(() => null)) as Parameters<StreamedMessage["add"]>[0] | null;
      if (body) pass(answer.add(body));
    } else {
      // Server-Sent Events: lines "data: {chunk}", ending with "data: [DONE]".
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const line = (raw: string) => {
        const text = raw.trim();
        if (!text.startsWith("data:")) return;
        const data = text.slice(5).trim();
        if (!data || data === "[DONE]") return;
        let chunk: any;
        try {
          chunk = JSON.parse(data);
        } catch {
          return;
        }
        if (chunk?.error) throw new AiError(`${model} broke off: ${JSON.stringify(chunk.error).slice(0, 300)}`, "busy");
        pass(answer.add(chunk));
      };
      for (;;) {
        let part: Awaited<ReturnType<typeof reader.read>>;
        try {
          part = await reader.read();
        } catch (err) {
          throw broken(err);
        }
        if (part.done) break;
        stillAlive();
        buffer += decoder.decode(part.value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          line(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
        }
      }
      line(buffer);
    }

    const message = answer.message();
    if (!message.content && !message.tool_calls?.length) throw new AiError(`${model}: empty answer`, "busy");
    return message;
  } catch (err) {
    if (err instanceof AiError) err.streamed = streamed;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends the conversation and the menu of tools; returns the AI's next message (an answer or tool calls)
 * and the model that gave it. Tries the main model, then the backups. Text is passed on as it arrives.
 */
export async function chatCompletion(
  ai: AiSettings,
  messages: ChatMessage[],
  tools: ToolDefinition[],
  h: StreamHandlers = {},
): Promise<{ message: ChatMessage; model: string }> {
  let last: AiError | undefined;
  for (const model of [ai.model, ...ai.fallbackModels]) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return { message: await callModel(ai, model, messages, tools, h), model };
      } catch (err) {
        if (!(err instanceof AiError)) throw err;
        last = err;
        // The customer left, the key is wrong, or the request was refused: the same for every model, so stop.
        if (err.kind === "cancelled" || err.kind === "bad_key" || err.kind === "other") throw err;
        // Part of this failed answer was already shown: clear it before the next try.
        if (err.streamed) h.onRestart?.();
        // Overloaded: one more try after a short wait. Out of quota, stuck or unknown: next model straight away.
        if (err.kind !== "busy" || attempt === 2) break;
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
  }
  throw last!;
}
