import vm from "node:vm";
import { beforeAll, describe, expect, it } from "vitest";
import { FORMAT_JS } from "../src/chat/format.js";
import { CHAT_JS } from "../src/chat/page.js";

// The chat page's answer formatter (/chat/format.js), run as the browser would run it.
// render() turns the AI's Markdown + kpi/chart/suggest blocks into HTML; drawing needs a browser (see attach()).

type Format = { render: (md: string) => string; normalizeChart: (raw: unknown) => any };
let fmt: Format;

beforeAll(() => {
  const window: { SHFormat?: Format } = {};
  vm.runInNewContext(FORMAT_JS, { window });
  fmt = window.SHFormat!;
});

const fence = (lang: string, body: unknown) => "```" + lang + "\n" + (typeof body === "string" ? body : JSON.stringify(body)) + "\n```";
/** The chart spec stored on the figure (what the browser will draw). */
const specOf = (html: string) => {
  const m = /data-spec="([^"]*)"/.exec(html);
  return m ? JSON.parse(m[1]!.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")) : null;
};

describe("page scripts", () => {
  it("are valid JavaScript", () => {
    expect(() => new Function(FORMAT_JS)).not.toThrow();
    expect(() => new Function(CHAT_JS)).not.toThrow();
  });
});

describe("tables", () => {
  const md = [
    "| Customer | Balance Due (PKR) | Invoices |",
    "| :--- | :--- | :--- |",
    "| **Ali** | 732.00 | 2 |",
    "| Ahmed | 1,439.75 | 1 |",
    "| **Total** | **2,171.75** | 3 |",
  ].join("\n");

  it("right-aligns number columns (even when the AI marks them :---) and bolds the Total row", () => {
    const html = fmt.render(md);
    expect(html).toContain("<th>Customer</th>");
    expect(html).toContain('<th class="num">Balance Due (PKR)</th>');
    expect(html).toContain('<td class="num">1,439.75</td>');
    expect(html).toContain('<tr class="total"><td><strong>Total</strong></td><td class="num"><strong>2,171.75</strong></td>');
  });

  it("keeps month labels left-aligned", () => {
    const html = fmt.render("| Month | Net |\n|---|---|\n| 2026-01 | 30,029.02 |\n| 2026-02 | 24,799.97 |");
    expect(html).toContain("<td>2026-01</td>");
    expect(html).toContain('<td class="num">30,029.02</td>');
  });
});

describe("charts", () => {
  it("monthly bars stay upright; names become ranked horizontal bars", () => {
    const months = specOf(fmt.render(fence("chart", { type: "bar", title: "Sales", labels: ["2026-01", "2026-02", "2026-03"], series: [{ name: "Net", values: [3, 9, 1] }] })));
    expect(months.horizontal).toBe(false);
    expect(months.labels).toEqual(["2026-01", "2026-02", "2026-03"]);

    const names = specOf(fmt.render(fence("chart", { type: "bar", labels: ["Ali", "Ahmed", "Sara"], series: [{ name: "Sales", values: [10, 30, 20] }] })));
    expect(names.horizontal).toBe(true);
    expect(names.labels).toEqual(["Ahmed", "Sara", "Ali"]); // largest first
    expect(names.series[0].values).toEqual([30, 20, 10]);
  });

  it("reads numbers written with commas or currency", () => {
    const spec = fmt.normalizeChart({ type: "line", labels: ["2026-01", "2026-02"], series: [{ name: "Net", values: ["30,029.02", "PKR 24,799.97"] }] });
    expect(spec.series[0].values).toEqual([30029.02, 24799.97]);
  });

  it("a pie becomes a share bar; more than 6 parts fold into Other; negatives are dropped", () => {
    const spec = fmt.normalizeChart({
      type: "pie",
      labels: ["Rent", "Salary", "Fuel", "Tea", "Tax", "Repairs", "Misc", "Refund"],
      series: [{ name: "Expenses", values: [55300, 164000, 900, 300, 700, 500, 200, -50] }],
    });
    expect(spec.type).toBe("share");
    expect(spec.labels).toEqual(["Salary", "Rent", "Fuel", "Tax", "Repairs", "Other"]);
    expect(spec.series[0].values.at(-1)).toBe(500); // Tea 300 + Misc 200
  });

  it("every chart has a title, a legend when needed, and a Show data table", () => {
    const html = fmt.render(fence("chart", {
      type: "line",
      title: "Income vs expenses",
      labels: ["2026-01", "2026-02", "2026-03"],
      series: [{ name: "Income", values: [5, 6, 7] }, { name: "Expenses", values: [4, 5, 9] }],
    }));
    expect(html).toContain('<figcaption class="chart-title">Income vs expenses</figcaption>');
    expect(html).toContain('<span class="key-line s1"></span>Income');
    expect(html).toContain('<span class="key-line s2"></span>Expenses');
    expect(html).toContain("<summary>Show data</summary>");
    expect(html).toContain('<td class="num">9</td>');
    expect(html).toContain("<td>Mar 2026</td>"); // readable dates in the data table
  });

  it("no legend for a single series (the title names it)", () => {
    const html = fmt.render(fence("chart", { type: "bar", title: "Sales", labels: ["2026-01", "2026-02"], series: [{ name: "Net", values: [1, 2] }] }));
    expect(html).not.toContain("chart-legend");
  });

  it("a broken or pointless chart becomes a short note, never an error", () => {
    expect(fmt.render(fence("chart", "{not json"))).toContain("could not be drawn");
    expect(fmt.render(fence("chart", { type: "bar", labels: ["Only one"], series: [{ values: [5] }] }))).toContain("could not be drawn");
    expect(fmt.render(fence("chart", { type: "radar", labels: ["a", "b"], series: [{ values: [1, 2] }] }))).toContain("could not be drawn");
  });

  it("accepts a trailing comma and a json block that is really a chart", () => {
    expect(specOf(fmt.render(fence("chart", '{"type": "bar", "labels": ["2026-01", "2026-02"], "series": [{"values": [1, 2]}],}')))).toBeTruthy();
    expect(specOf(fmt.render(fence("json", { type: "line", labels: ["2026-01", "2026-02"], series: [{ values: [1, 2] }] })))).toBeTruthy();
  });
});

describe("figure cards, warnings and follow-up questions", () => {
  it("kpi cards show label, value, note and a tone mark", () => {
    const html = fmt.render(fence("kpi", [
      { label: "Net profit", value: "PKR -229,327.74", note: "Net loss", tone: "bad" },
      { label: "Cash", value: 15000, unit: "PKR" },
    ]));
    expect(html).toContain('<div class="kpis">');
    expect(html).toContain('<div class="kpi-label">Net profit</div><div class="kpi-value">PKR -229,327.74</div>');
    expect(html).toContain('<span class="kpi-mark bad" aria-hidden="true">!</span><span>Net loss</span>');
    expect(html).toContain('<div class="kpi-value">PKR 15,000</div>');
  });

  it("warnings become a warning box", () => {
    expect(fmt.render("> ⚠️ **Data Warning:** 17 journal entries do not balance.")).toContain('<div class="callout warn" role="note">');
    expect(fmt.render("⚠️ Some invoices have no payment status.")).toContain('class="callout warn"');
    expect(fmt.render("> Just a note.")).toContain('class="callout note"');
  });

  it("follow-up questions become buttons (at most 3), also from a plain list", () => {
    const html = fmt.render(fence("suggest", ["Show expenses", "Top customers", "Cash balance", "One too many"]));
    expect(html.match(/data-ask=/g)).toHaveLength(3);
    expect(html).toContain('<button type="button" class="chip" data-ask="Show expenses">Show expenses</button>');
    expect(fmt.render(fence("suggest", "- Show expenses\n- Top customers"))).toContain('data-ask="Top customers"');
  });

  it("other code blocks are shown as code", () => {
    expect(fmt.render(fence("sql", "SELECT 1"))).toBe("<pre><code>SELECT 1</code></pre>");
  });
});

describe("nothing the AI writes can run as HTML", () => {
  const evil = '<img src=x onerror="alert(1)">';
  it.each([
    ["text", evil],
    ["table", `| a | b |\n|---|---|\n| ${evil} | 1 |`],
    ["chart", fence("chart", { type: "bar", title: evil, labels: [evil, "b"], series: [{ name: evil, values: [1, 2] }] })],
    ["kpi", fence("kpi", [{ label: evil, value: evil, note: evil }])],
    ["suggest", fence("suggest", [evil + '" data-x="1'])],
    ["warning", `> ⚠️ ${evil}`],
  ])("%s", (_kind, md) => {
    const html = fmt.render(md);
    expect(html).not.toContain("<img");
    expect(html).not.toMatch(/data-x="1"/);
  });
});

describe("blocks the AI wrote without backticks", () => {
  it('"suggest" on its own line followed by JSON still becomes buttons', () => {
    const html = fmt.render('Ask an admin for the profit.\nsuggest\n["Show my sales summary", "Who are my top customers?"]');
    expect(html).toContain('data-ask="Show my sales summary"');
    expect(html).not.toContain(">suggest<");
  });

  it("a bare kpi line followed by JSON becomes cards; ordinary text is left alone", () => {
    expect(fmt.render('kpi\n[{"label": "Net sales", "value": "PKR 840"}]')).toContain('<div class="kpis">');
    expect(fmt.render("suggest\nnot json at all")).toContain("<p>");
    expect(fmt.render("I suggest you check the ledger.")).toBe("<p>I suggest you check the ledger.</p>");
  });
});

describe("one-line suggest blocks on our chat page", () => {
  it('suggest ["...", "..."] on one line becomes buttons', () => {
    const html = fmt.render('Here is your list.\nsuggest ["Check low stock items", "Show my sales summary by product"]');
    expect(html).toContain('data-ask="Check low stock items"');
    expect(html).not.toMatch(/>suggest/);
  });
});
