/**
 * data-api.ts: the POS HEAD OFFICE window.
 *
 * Instead of opening the locked drawer (the database), a clerk can ask the Saada Hisaab POS for the records.
 * The POS gives figures from its own report code, so the AI shows the same numbers as the POS app.
 *
 * The customer's PASS: with every question, the POS sends a data token (header X-POS-Data-Token). It says
 * "this user may read this business's data". We never check it ourselves; we hand it back to the POS
 * (Authorization: Bearer <token>) on every call made while answering that one question.
 *   - The POS address comes only from our settings (POS_API_URL), never from a request.
 *   - The pass is kept in memory for one question only: never saved, written in the diary, or shown to the AI.
 *   - The POS reads the user and the business from the pass, so we never send a user id or business id for that.
 *
 * What the POS may answer, and what we do (ai-service-integration.md):
 *   400 wrong input                 the AI is told what was wrong, so it can correct it
 *   401 pass missing/wrong/expired  stop: the user is asked to send the question again
 *   403 not allowed, 404 not found  the POS's message is passed on
 *   429 the report is busy          wait 2 seconds, try once more
 *   500, 503, no answer             "the data is unavailable": the AI must never guess a figure
 */
import { ToolError } from "../tools/framework.js";

/** The header the POS sends the data token in (Express reads header names in lower case). */
export const DATA_TOKEN_HEADER = "x-pos-data-token";

/** A token-shaped value (a JWT uses only these characters). Anything else is refused before it is sent anywhere. */
export const isDataTokenShaped = (value: string): boolean => /^[A-Za-z0-9\-_.~+/=]{16,4096}$/.test(value);

export type Query = Record<string, string | number | boolean | undefined | null>;

/** What a tool can ask the POS. */
export interface PosApi {
  get<T = unknown>(path: string, query?: Query): Promise<T>;
  post<T = unknown>(path: string, body: unknown): Promise<T>;
  /** True once the POS said the data token is missing, wrong or expired (401): every later call stops too. */
  readonly expired: boolean;
}

/** A refusal from the POS. Its message is safe to hand to the AI; `status` and `detail` are for our diary. */
export class PosApiError extends ToolError {
  constructor(
    message: string,
    readonly status: number,
    readonly detail?: string,
  ) {
    super(message);
  }
}

export const EXPIRED_MESSAGE =
  "Access to the business data for this question has expired. Stop, and ask the user to send the question again.";
export const UNAVAILABLE_MESSAGE =
  "The POS could not load this data right now. Tell the user the data is unavailable; never guess a figure.";
/** Longest POS message passed on to the AI. */
const MAX_MESSAGE = 300;

export interface PosApiOptions {
  /** Longest wait for one answer (default 20 seconds). */
  timeoutMs?: number;
  /** Wait before the one retry after "busy" (429), default 2 seconds. */
  retryAfterMs?: number;
}

export class PosDataApi implements PosApi {
  private readonly base: string;
  private gone = false;

  /** baseUrl = POS_API_URL, e.g. https://<POS API address>/api/ai/data. token = this question's data token. */
  constructor(
    baseUrl: string,
    private readonly token: string,
    private readonly options: PosApiOptions = {},
  ) {
    this.base = baseUrl.replace(/\/+$/, "");
  }

  get expired(): boolean {
    return this.gone;
  }

  get<T = unknown>(path: string, query: Query = {}): Promise<T> {
    return this.call<T>("GET", path, query, undefined);
  }

  post<T = unknown>(path: string, body: unknown): Promise<T> {
    return this.call<T>("POST", path, {}, body);
  }

  /** One call to the POS. `path` is a fixed path written in the tool (ids inside it are encoded by the tool). */
  private async call<T>(method: "GET" | "POST", path: string, query: Query, body: unknown, retried = false): Promise<T> {
    if (this.gone) throw new PosApiError(EXPIRED_MESSAGE, 401, "token already refused for this question");
    if (!path.startsWith("/") || path.includes("..")) throw new Error(`POS path must be a fixed path: ${path}`);

    const url = new URL(this.base + path);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        // The pass goes only to the address in our settings: a redirect to anywhere else is refused.
        redirect: "error",
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 20_000),
      });
    } catch (err) {
      const timedOut = (err as Error).name === "TimeoutError";
      throw new PosApiError(UNAVAILABLE_MESSAGE, 0, timedOut ? "no answer in time" : (err as Error).message);
    }

    const json = (await res.json().catch(() => null)) as { success?: boolean; message?: unknown; data?: unknown } | null;
    const said = typeof json?.message === "string" ? json.message.slice(0, MAX_MESSAGE) : "";

    if (res.ok && json && json.success !== false) return json.data as T;

    switch (res.status) {
      case 400:
        throw new PosApiError(`The POS refused the request: ${said || "missing or invalid input"}. Correct the input and try again.`, 400, said);
      case 401:
        this.gone = true;
        throw new PosApiError(EXPIRED_MESSAGE, 401, said);
      case 403:
        throw new PosApiError(`The POS refused: ${said || "this user may not see this data"}.`, 403, said);
      case 404:
        throw new PosApiError(`Not found in the POS: ${said || "no such record"}.`, 404, said);
      case 429:
        if (!retried) {
          await new Promise((resolve) => setTimeout(resolve, this.options.retryAfterMs ?? 2_000));
          return this.call<T>(method, path, query, body, true);
        }
        throw new PosApiError("The POS report is busy right now. Ask the user to try again in a minute.", 429, said);
      default:
        throw new PosApiError(UNAVAILABLE_MESSAGE, res.status, said || (json ? "success: false" : "not JSON"));
    }
  }
}
