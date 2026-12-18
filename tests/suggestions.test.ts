import { describe, expect, it } from "vitest";
import { splitSuggestions, SuggestionFilter } from "../src/chat/suggestions.js";

// Taking the follow-up questions out of an answer, for apps that show them as buttons (the POS app).

const F = "```";
const BODY = "Your sales were **PKR 840**.\n\n| Month | Net |\n|---|---:|\n| 2026-05 | 840 |";

describe("splitSuggestions", () => {
  it.each([
    ["with backticks", `${BODY}\n\n${F}suggest\n["Show my expenses", "Top customers"]\n${F}`],
    ["suggestions with backticks, trailing comma", `${BODY}\n\n${F}suggestions\n["Show my expenses", "Top customers",]\n${F}`],
    ["one line, no backticks", `${BODY}\n\nsuggest ["Show my expenses", "Top customers"]`],
    ["one line, no backticks, no space (seen in the POS chat)", `${BODY}\n\nsuggest["Show my expenses", "Top customers"]`],
    ["own line, no backticks", `${BODY}\n\nsuggest\n["Show my expenses", "Top customers"]`],
    ["a plain list inside backticks", `${BODY}\n\n${F}suggest\n- Show my expenses\n- Top customers\n${F}`],
    ["unclosed block at the end", `${BODY}\n\n${F}suggest\n["Show my expenses", "Top customers"]`],
  ])("%s", (_name, text) => {
    expect(splitSuggestions(text)).toEqual({ reply: BODY, suggestions: ["Show my expenses", "Top customers"] });
  });

  it("keeps everything else, including kpi and chart blocks and the word 'suggest' in a sentence", () => {
    const text = `I suggest checking stock.\n\n${F}kpi\n[{"label":"Net sales","value":"PKR 840"}]\n${F}`;
    expect(splitSuggestions(text)).toEqual({ reply: text, suggestions: [] });
  });

  it("at most 3 questions, no duplicates, no very long ones", () => {
    const long = "x".repeat(200);
    const r = splitSuggestions(`${F}suggest\n["a", "b", "a", "${long}", "c", "d"]\n${F}`);
    expect(r.suggestions).toEqual(["a", "b", "c"]);
    expect(r.reply).toBe("");
  });
});

describe("SuggestionFilter (streaming)", () => {
  const texts = [
    `${BODY}\n\n${F}suggest\n["Show my expenses", "Top customers"]\n${F}`,
    `${BODY}\n\nsuggest ["Show my expenses", "Top customers"]`,
    `${BODY}\n\nsuggest["Show my expenses", "Top customers"]`,
    `${BODY}\n\nsuggest\n\n["Show my expenses", "Top customers"]`,
    `Suggested next step: check stock.\n${BODY}`,
    `${F}kpi\n[{"label":"Net","value":"840"}]\n${F}\n${BODY}`,
  ];
  it.each([1, 2, 3, 5, 8, 13])("pieces of %i characters: the block never shows, everything else does", (size) => {
    for (const text of texts) {
      const filter = new SuggestionFilter();
      let out = "";
      for (let i = 0; i < text.length; i += size) out += filter.push(text.slice(i, i + size));
      out += filter.end();
      expect(out).not.toMatch(/^\s*(`{3}\s*)?suggest(ions)?\s*:?\s*(\[|$)/im); // the block's first line
      expect(out).not.toContain("Top customers");
      expect(out.trim()).toBe(splitSuggestions(text).reply);
    }
  });

  it("ordinary lines are passed on at once (not held back)", () => {
    const filter = new SuggestionFilter();
    expect(filter.push("Your sales")).toBe("Your sales");
    expect(filter.push(" were good")).toBe(" were good");
    expect(filter.push("\nsug")).toBe("\n"); // could become "suggest": held for now
    expect(filter.push("ar is sweet")).toBe("sugar is sweet");
  });
});
