/**
 * suggestions.ts: takes the follow-up questions out of the AI's answer, for apps that show them as buttons
 * themselves (the POS app, via /api/agent). Our own chat page turns the block into buttons in the browser instead.
 *
 * The AI ends an answer with a block of up to 3 questions. It usually writes
 *     ```suggest
 *     ["Show my expenses by account", "Who are my top 5 customers?"]
 *     ```
 * but sometimes forgets the backticks ("suggest" on its own line, or "suggest [...]" on one line).
 * All three forms are recognised; the block is removed from the text and the questions returned as a list.
 */

const MAX_SUGGESTIONS = 3;
const MAX_LENGTH = 120;

// (?![\s\S]) = the very end of the answer (a block the AI did not close).
const FENCED = /^[ \t]*`{3,}[ \t]*suggest(?:ions)?[ \t]*\n([\s\S]*?)(?:\n[ \t]*`{3,}[ \t]*(?:\n|(?![\s\S]))|(?![\s\S]))/gim;
const BARE = /^[ \t]*suggest(?:ions)?[ \t]*:?\s*(\[[^\n]*\])[ \t]*$/gim;

function parseList(raw: string): string[] {
  for (const text of [raw, raw.replace(/,\s*\]/g, "]")]) {
    try {
      const value: unknown = JSON.parse(text.trim());
      if (Array.isArray(value)) {
        return value
          .map((s) => (typeof s === "string" ? s : s && typeof s === "object" ? String((s as Record<string, unknown>).text ?? (s as Record<string, unknown>).question ?? "") : ""))
          .map((s) => s.replace(/\*\*/g, "").trim())
          .filter((s) => s && s.length <= MAX_LENGTH);
      }
    } catch {
      // not JSON: try the next form
    }
  }
  // A plain list ("- Show my sales"), one question per line.
  return raw
    .split("\n")
    .map((l) => l.replace(/^\s*([-*•]|\d+[.)])\s*/, "").replace(/^"|",?$/g, "").trim())
    .filter((s) => s && s.length <= MAX_LENGTH && !s.startsWith("["));
}

/** The answer without its follow-up block, and the follow-up questions (at most 3). */
export function splitSuggestions(text: string): { reply: string; suggestions: string[] } {
  const found: string[] = [];
  const reply = text
    .replace(FENCED, (_m, body: string) => {
      found.push(...parseList(body));
      return "";
    })
    .replace(BARE, (_m, list: string) => {
      found.push(...parseList(list));
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { reply, suggestions: [...new Set(found)].slice(0, MAX_SUGGESTIONS) };
}

/**
 * While an answer streams, holds back the follow-up block so it never shows as text.
 * push() returns the part of the new text that is safe to show now. A line is only held back while it could
 * still turn out to be the start of the block ("```suggest" or "suggest"); everything else passes at once.
 */
export class SuggestionFilter {
  private line = ""; // the current, unfinished line
  private shown = 0; // how much of `line` has been passed on already
  private hiding: "no" | "fenced" | "bare" = "no";

  push(piece: string): string {
    let out = "";
    for (const ch of piece) {
      if (ch === "\n") {
        out += this.endLine();
      } else {
        this.line += ch;
      }
    }
    return out + this.partial();
  }

  /** The answer is complete: the last unfinished line, unless it is (part of) the block. */
  end(): string {
    const out = this.line ? this.endLine() : "";
    return out.endsWith("\n") ? out.slice(0, -1) : out;
  }

  /** A whole line is complete. */
  private endLine(): string {
    const line = this.line;
    const rest = line.slice(this.shown);
    this.line = "";
    this.shown = 0;
    if (this.hiding === "fenced") {
      if (/^\s*`{3,}\s*$/.test(line)) this.hiding = "no";
      return "";
    }
    if (this.hiding === "bare") {
      if (line.trim() !== "") this.hiding = "no"; // the list line itself (blank lines before it are skipped too)
      return "";
    }
    if (/^\s*`{3,}\s*suggest(ions)?\s*$/i.test(line)) {
      this.hiding = "fenced";
      return "";
    }
    if (/^\s*suggest(ions)?\s*:?\s*$/i.test(line)) {
      this.hiding = "bare"; // the list follows on the next line
      return "";
    }
    if (/^\s*suggest(ions)?\s*:?\s*\[.*\]\s*$/i.test(line)) return "";
    return rest + "\n";
  }

  /** The unfinished line: shown as it grows, unless it could still become the block's first line. */
  private partial(): string {
    if (this.hiding !== "no") return "";
    if (this.shown > 0 || !couldStartBlock(this.line)) {
      const out = this.line.slice(this.shown);
      this.shown = this.line.length;
      return out;
    }
    return "";
  }
}

/** Could this start of a line still become "```suggest", "suggest" or "suggest [...]"? */
function couldStartBlock(start: string): boolean {
  const t = start.trimStart().toLowerCase();
  if (!t) return true; // only spaces so far
  const forms = ["```suggest", "suggest"];
  return forms.some((f) => f.startsWith(t) || (t.startsWith(f) && /^(ions)?\s*:?\s*(\[.*)?$/.test(t.slice(f.length))));
}
