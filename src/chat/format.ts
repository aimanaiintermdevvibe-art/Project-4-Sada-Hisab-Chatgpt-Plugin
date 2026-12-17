/**
 * format.ts: turns the AI's answer into a proper chat message, safely. Served as /chat/format.js.
 *
 * The AI writes Markdown plus three special blocks (asked for in agent.ts):
 *   ```kpi      1 to 4 headline figures        -> figure cards
 *   ```chart    a "line", "bar" or "share" chart -> drawn here as SVG (no outside library: the page allows no
 *                                                  outside scripts), with hover details and a "Show data" table
 *   ```suggest  follow-up questions             -> buttons the user can tap
 * Tables get right-aligned numbers and a bold Total row; "> ⚠️" lines become warning boxes.
 * Everything the AI writes is escaped first, so an answer can never add its own HTML or scripts.
 *
 * Charts follow the dataviz method: one axis, thin marks (bars <= 24px, 4px rounded data end, 2px lines),
 * hairline grid, a legend for 2+ series, selective direct labels, tooltips on hover and keyboard focus,
 * a table view for every chart. Colours: the reference categorical palette, validated (scripts/validate_palette.js)
 * against this page's card colours, light #ffffff and dark #1b2029: all checks pass. Three light-mode
 * colours are below 3:1 contrast, which is why the legend and the "Show data" table are always there.
 */

const SLOTS = {
  light: ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300"],
  dark: ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#008300"],
};
const vars = (colors: string[]) => colors.map((c, i) => `--c${i + 1}:${c};`).join(" ");
const slotRules = SLOTS.light
  .map(
    (_, i) =>
      `.chart .mark.s${i + 1}, .chart .dot.s${i + 1}, .chart .area.s${i + 1} { fill:var(--c${i + 1}); }
  .chart .line.s${i + 1} { stroke:var(--c${i + 1}); }
  .chart .key-box.s${i + 1}, .chart .key-line.s${i + 1}, .chart-tip .key-line.s${i + 1} { background:var(--c${i + 1}); }`,
  )
  .join("\n  ");

/** Styles for everything inside an answer (tables, cards, charts, callouts, follow-up buttons). */
export const FORMAT_CSS = `
  .msg.has-visuals { width:min(700px, 92%); }
  .msg p { margin:0 0 8px; }
  .msg p:last-child { margin-bottom:0; }
  .msg ul, .msg ol { margin:4px 0 8px; padding-left:22px; }
  .msg h3 { font-size:1rem; margin:10px 0 4px; }
  .msg h3:first-child { margin-top:0; }
  .msg code { font-family:ui-monospace, Consolas, monospace; font-size:.9em; }
  .msg pre { overflow-x:auto; background:var(--bg); padding:8px 10px; border-radius:6px; }
  .msg hr { border:0; border-top:1px solid var(--line); margin:12px 0; }
  .muted-note { color:var(--muted); font-size:.85rem; }

  .tablewrap { overflow-x:auto; margin:6px 0 10px; }
  .msg table { border-collapse:collapse; font-size:.9rem; }
  .msg th, .msg td { padding:6px 10px; text-align:left; white-space:nowrap; border-bottom:1px solid var(--line); }
  .msg th { font-weight:600; color:var(--muted); font-size:.8rem; border-bottom:1.5px solid var(--muted); }
  .msg th.num, .msg td.num { text-align:right; font-variant-numeric:tabular-nums; }
  .msg th.center, .msg td.center { text-align:center; }
  .msg tr.total td { font-weight:600; border-top:1.5px solid var(--muted); border-bottom:0; }

  .kpis { display:grid; grid-template-columns:repeat(auto-fill, minmax(min(100%, 200px), 1fr)); gap:8px; margin:6px 0 10px; }
  .kpi { border:1px solid var(--line); border-radius:10px; padding:10px 12px; background:var(--bg); min-width:0; }
  .kpi-label { color:var(--muted); font-size:.8rem; }
  .kpi-value { font-size:1.3rem; font-weight:600; line-height:1.25; margin-top:2px; overflow-wrap:anywhere; }
  .kpi-note { color:var(--muted); font-size:.78rem; margin-top:4px; display:flex; gap:6px; align-items:baseline; }
  .kpi-mark { flex:none; display:inline-grid; place-items:center; width:15px; height:15px; border-radius:50%;
              font-size:10px; font-weight:700; color:#fff; transform:translateY(2px); }
  .kpi-mark.good { background:#0ca30c; }
  .kpi-mark.bad { background:#d03b3b; }

  .callout { display:flex; gap:8px; align-items:flex-start; margin:8px 0; padding:8px 10px; border-radius:8px; font-size:.92rem; }
  .callout.note { background:var(--bg); border-left:3px solid var(--brand); }
  .callout.warn { background:var(--warn-bg); border-left:3px solid #fab219; }
  .callout-icon { flex:none; width:18px; height:18px; border-radius:50%; background:#fab219; color:#0b0b0b;
                  font-weight:700; font-size:12px; display:grid; place-items:center; margin-top:1px; }

  .suggest { display:flex; flex-wrap:wrap; gap:6px; margin-top:12px; }

  .chart { position:relative; margin:8px 0 12px; ${vars(SLOTS.light)} --grid:#e1e0d9; --axis:#c3c2b7; --tick:#898781; }
  @media (prefers-color-scheme: dark) { .chart { ${vars(SLOTS.dark)} --grid:#2c2c2a; --axis:#4a4a46; } }
  .chart-title { font-weight:600; font-size:.92rem; margin:0 0 6px; }
  .chart-plot { width:100%; min-height:28px; }
  .chart svg { display:block; overflow:visible; font-family:inherit; }
  .chart .grid { stroke:var(--grid); stroke-width:1; }
  .chart .axis { stroke:var(--axis); stroke-width:1; }
  .chart .tick { fill:var(--tick); font-size:11px; font-variant-numeric:tabular-nums; }
  .chart .label { fill:var(--muted); font-size:12px; }
  .chart .val { fill:var(--text); font-size:11px; font-weight:600; paint-order:stroke; stroke:var(--card); stroke-width:3px; stroke-linejoin:round; }
  .chart .line { fill:none; stroke-width:2; stroke-linejoin:round; stroke-linecap:round; }
  .chart .area { opacity:.1; }
  .chart .dot { stroke:var(--card); stroke-width:2; }
  .chart .cross { stroke:var(--axis); stroke-width:1; visibility:hidden; }
  .chart .hit { fill:transparent; outline:none; }
  .chart rect.hit:focus-visible { stroke:var(--brand); stroke-width:2; }
  .chart .mark.hit:focus-visible { stroke:var(--text); stroke-width:2; }
  .chart .mark.on { filter:brightness(1.15) saturate(1.1); }
  .chart .seg-label { fill:#fff; font-size:12px; font-weight:600; pointer-events:none; }
  .chart .seg-label.s4 { fill:#0b0b0b; }
  @media (prefers-color-scheme: dark) { .chart .seg-label.s4 { fill:#fff; } }
  ${slotRules}
  .chart-legend { display:flex; flex-wrap:wrap; gap:4px 14px; margin-top:8px; font-size:.82rem; color:var(--muted); }
  .legend-item { display:inline-flex; align-items:center; gap:6px; }
  .key-box { display:inline-block; width:10px; height:10px; border-radius:2px; }
  .key-line { display:inline-block; width:14px; height:2px; border-radius:1px; }
  .chart-tip { position:absolute; z-index:3; pointer-events:none; background:var(--card); color:var(--text);
               border:1px solid var(--line); border-radius:8px; padding:6px 10px; font-size:.82rem; line-height:1.4;
               box-shadow:0 4px 14px rgba(0,0,0,.14); white-space:nowrap; }
  .tip-head { color:var(--muted); font-size:.78rem; }
  .tip-row { display:flex; align-items:center; gap:6px; }
  .tip-row strong { font-variant-numeric:tabular-nums; }
  .tip-name { color:var(--muted); }
  .chart-data summary { cursor:pointer; color:var(--muted); font-size:.8rem; margin-top:6px; width:max-content; }
  .chart-data[open] summary { margin-bottom:4px; }`;

// String.raw keeps the backslashes in the regular expressions below exactly as written.
// (So this script must not contain backticks or a dollar sign followed by a brace.)
export const FORMAT_JS = String.raw`(() => {
  "use strict";
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  // ---------- Text: everything is escaped before any formatting ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const inline = (s) => esc(s)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*(?!\s)([^*]+?)\*(?![*\w])/g, "$1<em>$2</em>")
    .replace(/\x60([^\x60]+)\x60/g, "<code>$1</code>");
  const plain = (s) => String(s == null ? "" : s).replace(/\*\*/g, "").replace(/\x60/g, "").trim();

  // ---------- Numbers ----------
  function toNum(v) {
    if (typeof v === "number") return isFinite(v) ? v : null;
    if (typeof v !== "string") return null;
    let t = v.replace(/[,\s]/g, "").replace(/^(PKR|Rs\.?)/i, "").replace(/−/g, "-");
    if (/^\(.*\)$/.test(t)) t = "-" + t.slice(1, -1);
    return t !== "" && isFinite(Number(t)) ? Number(t) : null;
  }
  const full = (n) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  function compact(n) {
    const a = Math.abs(n);
    if (a < 10000) return n.toLocaleString("en-US", { maximumFractionDigits: a < 10 ? 1 : 0 });
    return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(n);
  }
  const pct = (r) => (r * 100 >= 10 ? Math.round(r * 100) : Math.round(r * 1000) / 10) + "%";
  /** A date label for people: 2026-05 -> May 2026, 2026-12-15 -> 15 Dec 2026 (charts keep the short form on the axis). */
  function pretty(l) {
    let m = /^(\d{4})-(\d{2})$/.exec(l);
    if (m && MONTHS[+m[2] - 1]) return MONTHS[+m[2] - 1] + " " + m[1];
    m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(l);
    if (m && MONTHS[+m[2] - 1]) return +m[3] + " " + MONTHS[+m[2] - 1] + " " + m[1];
    return l;
  }
  const isNumeric = (v) => /^[(+\-−]?\s*(PKR|Rs\.?)?\s*[+\-−]?\d[\d,]*(\.\d+)?\s*%?\)?$/i.test(plain(v));
  function niceTicks(min, max, count) {
    if (min === max) max = min + 1;
    const span = max - min;
    const mag = Math.pow(10, Math.floor(Math.log10(span / count)));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count) || 10 * mag;
    const ticks = [];
    const end = Math.ceil(max / step) * step + step / 2;
    for (let v = Math.floor(min / step) * step; v <= end; v += step) ticks.push(Number(v.toPrecision(12)) || 0);
    return ticks;
  }

  // ---------- Charts: checking what the AI sent ----------
  const TIME = /^(\d{4}(-\d{2}(-\d{2})?)?|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(\s*'?\d{2,4})?|\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(\s+\d{2,4})?|(w|wk|week)\s*\d+(\s+\d{4})?|q[1-4](\s*\d{4})?)$/i;

  function normalizeChart(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    let type = String(raw.type || "bar").toLowerCase();
    if (/^(pie|donut|doughnut|share|part)/.test(type)) type = "share";
    else if (/^(line|area|trend)/.test(type)) type = "line";
    else if (/^(bar|column|hbar|histogram)/.test(type)) type = "bar";
    else return null;
    const labels = (Array.isArray(raw.labels) ? raw.labels : []).slice(0, 40).map((l) => plain(l).slice(0, 60));
    const given = Array.isArray(raw.series) ? raw.series : Array.isArray(raw.values) ? [{ name: raw.name, values: raw.values }] : [];
    const series = given.filter((s) => s && Array.isArray(s.values)).slice(0, type === "share" ? 1 : 3)
      .map((s, i, list) => ({ name: plain(s.name).slice(0, 60) || (list.length > 1 ? "Series " + (i + 1) : ""), values: labels.map((_, j) => toNum(s.values[j])) }));
    if (labels.length < 2 || !series.length || series.some((s) => s.values.filter((v) => v !== null).length < 2)) return null;
    const title = plain(raw.title).slice(0, 120);
    if (type === "share") {
      let parts = labels.map((l, i) => ({ l: l, v: series[0].values[i] })).filter((p) => p.v !== null && p.v > 0).sort((a, b) => b.v - a.v);
      if (parts.length < 2) return null;
      if (parts.length > 6) parts = parts.slice(0, 5).concat([{ l: "Other", v: parts.slice(5).reduce((s, p) => s + p.v, 0) }]);
      return { type: "share", title: title, labels: parts.map((p) => p.l), series: [{ name: series[0].name, values: parts.map((p) => p.v) }] };
    }
    const spec = { type: type, title: title, labels: labels, series: series, horizontal: false };
    // Bars for names (customers, products, accounts) are horizontal and ranked; bars for dates stay upright.
    if (type === "bar" && !labels.every((l) => TIME.test(l))) {
      spec.horizontal = true;
      if (series.length === 1) {
        const v = series[0].values;
        const order = labels.map((_, i) => i).sort((a, b) => (v[b] === null ? -Infinity : v[b]) - (v[a] === null ? -Infinity : v[a]));
        spec.labels = order.map((i) => labels[i]);
        spec.series = [{ name: series[0].name, values: order.map((i) => v[i]) }];
      }
    }
    return spec;
  }

  // The chart's frame: title, an empty plot (drawn by attach(), which knows the width), legend, data table.
  function chartHtml(spec) {
    const share = spec.type === "share";
    const total = share ? spec.series[0].values.reduce((s, v) => s + v, 0) : 0;
    const names = share ? spec.labels : spec.series.length > 1 ? spec.series.map((s) => s.name) : [];
    const key = spec.type === "line" ? "key-line" : "key-box";
    const legend = names.length
      ? '<div class="chart-legend">' + names.map((n, i) => '<span class="legend-item"><span class="' + key + " s" + (i + 1) + '"></span>' + esc(n) + "</span>").join("") + "</div>"
      : "";
    const head = "<tr><th></th>" + spec.series.map((s) => '<th class="num">' + esc(s.name || "Value") + "</th>").join("") + (share ? '<th class="num">Share</th>' : "") + "</tr>";
    const rows = spec.labels.map((l, i) => "<tr><td>" + esc(pretty(l)) + "</td>" +
      spec.series.map((s) => '<td class="num">' + (s.values[i] === null ? "–" : esc(full(s.values[i]))) + "</td>").join("") +
      (share ? '<td class="num">' + pct(spec.series[0].values[i] / total) + "</td>" : "") + "</tr>").join("");
    return '<figure class="chart" data-spec="' + esc(JSON.stringify(spec)) + '">' +
      (spec.title ? '<figcaption class="chart-title">' + esc(spec.title) + "</figcaption>" : "") +
      '<div class="chart-plot"></div>' + legend +
      '<details class="chart-data"><summary>Show data</summary><div class="tablewrap"><table><thead>' + head +
      "</thead><tbody>" + rows + "</tbody></table></div></details></figure>";
  }

  // ---------- Figure cards and follow-up buttons ----------
  function kpiHtml(raw) {
    const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.items) ? raw.items : raw && typeof raw === "object" ? [raw] : [];
    const items = list.filter((k) => k && typeof k === "object" && (k.label || k.value != null)).slice(0, 4);
    if (!items.length) return "";
    return '<div class="kpis">' + items.map((k) => {
      const tone = k.tone === "good" || k.tone === "bad" ? k.tone : "";
      const value = typeof k.value === "number" ? (k.unit ? plain(k.unit) + " " : "") + full(k.value) : plain(k.value);
      const note = plain(k.note) || (tone === "good" ? "Good" : tone === "bad" ? "Needs attention" : "");
      const mark = tone ? '<span class="kpi-mark ' + tone + '" aria-hidden="true">' + (tone === "good" ? "✓" : "!") + "</span>" : "";
      return '<div class="kpi"><div class="kpi-label">' + esc(plain(k.label)) + '</div><div class="kpi-value">' + esc(value) + "</div>" +
        (note ? '<div class="kpi-note">' + mark + "<span>" + inline(note) + "</span></div>" : "") + "</div>";
    }).join("") + "</div>";
  }
  function suggestHtml(raw) {
    const list = (Array.isArray(raw) ? raw : []).map((s) => plain(typeof s === "object" && s ? s.text || s.question : s))
      .filter((s) => s && s.length <= 120).slice(0, 3);
    if (!list.length) return "";
    return '<div class="suggest">' + list.map((s) => '<button type="button" class="chip" data-ask="' + esc(s) + '">' + esc(s) + "</button>").join("") + "</div>";
  }
  function parseJson(body) {
    for (const text of [body, body.replace(/,\s*([\]}])/g, "$1")]) {
      try { return JSON.parse(text); } catch (e) {}
    }
    return undefined;
  }
  /** A fenced block: kpi / chart / suggest (or json that looks like one), else shown as code. */
  function block(lang, body) {
    const data = parseJson(body);
    if (lang === "json" && data && typeof data === "object") {
      if (!Array.isArray(data) && Array.isArray(data.labels)) lang = "chart";
      else if (Array.isArray(data) && data.length && data.every((d) => d && typeof d === "object" && "label" in d && "value" in d)) lang = "kpi";
    }
    if (lang === "chart") {
      const spec = normalizeChart(data);
      return spec ? chartHtml(spec) : '<p class="muted-note">(A chart could not be drawn for this answer.)</p>';
    }
    if (lang === "kpi" || lang === "kpis") return kpiHtml(data);
    if (lang === "suggest" || lang === "suggestions") {
      const list = Array.isArray(data) ? data : body.split("\n").map((l) => l.replace(/^\s*([-*•]|\d+[.)])\s*/, "").replace(/^"|",?$/g, "").trim()).filter(Boolean);
      return suggestHtml(list);
    }
    return "<pre><code>" + esc(body) + "</code></pre>";
  }

  // ---------- Markdown ----------
  const FENCE = /^\s*\x60{3,}\s*([\w-]*)\s*$/;
  const BARE = /^\s*(kpi|chart|suggest)\s*$/i;
  const BARE_INLINE = /^\s*(suggest)(?:ions)?\s*:?\s*(\[.*\])\s*$/i; // suggest ["...", "..."] on one line
  const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
  const QUOTE = /^\s*>\s?/;
  const WARN = /^\s*(⚠|\*\*\s*(data\s+)?warning|warning\b)/i;
  const BULLET = /^\s*[-*•]\s+/;
  const NUMBER = /^\s*\d+[.)]\s+/;
  const HEADING = /^\s*#{1,6}\s+/;
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const isSeparator = (l) => /^[\s|:-]+$/.test(l) && l.indexOf("-") !== -1;
  const isPlain = (l) => l.trim() !== "" && !FENCE.test(l) && !BARE.test(l) && !BARE_INLINE.test(l) && !RULE.test(l) && !QUOTE.test(l) && !isRow(l) &&
    !BULLET.test(l) && !NUMBER.test(l) && !HEADING.test(l);
  const cells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

  function table(rows) {
    const hasHeader = rows.length > 1 && isSeparator(rows[1]);
    const align = hasHeader ? cells(rows[1]).map((c) => (/^:-+:$/.test(c) ? "center" : /-+:$/.test(c) ? "num" : "")) : [];
    const head = hasHeader ? cells(rows[0]) : null;
    const body = rows.slice(hasHeader ? 2 : 0).filter((r) => !isSeparator(r)).map(cells);
    const cols = Math.max(head ? head.length : 0, ...body.map((r) => r.length));
    const cls = [];
    for (let c = 0; c < cols; c++) {
      const vals = body.map((r) => r[c]).filter((v) => v && !/^[-–—]$/.test(v.trim()));
      const numeric = vals.length > 0 && vals.filter(isNumeric).length >= Math.ceil(vals.length * 0.6);
      cls[c] = numeric || align[c] === "num" ? ' class="num"' : align[c] === "center" ? ' class="center"' : "";
    }
    const tr = (r, tag) => r.map((c, i) => "<" + tag + (cls[i] || "") + ">" + inline(c) + "</" + tag + ">").join("");
    return '<div class="tablewrap"><table>' + (head ? "<thead><tr>" + tr(head, "th") + "</tr></thead>" : "") + "<tbody>" +
      body.map((r) => "<tr" + (/^\s*(\*\*)?\s*(grand\s+)?total\b/i.test(r[0] || "") ? ' class="total"' : "") + ">" + tr(r, "td") + "</tr>").join("") +
      "</tbody></table></div>";
  }
  const items = (lines, tag, marker) =>
    "<" + tag + ">" + lines.map((l) => "<li>" + inline(l.replace(marker, "")) + "</li>").join("") + "</" + tag + ">";
  const callout = (lines) => {
    const warn = WARN.test(lines[0] || "");
    const text = lines.map((l, i) => inline(i === 0 ? l.replace(/^\s*⚠️?\s*/, "") : l)).join("<br>");
    return '<div class="callout ' + (warn ? "warn" : "note") + '" role="note">' +
      (warn ? '<span class="callout-icon" aria-hidden="true">!</span>' : "") + "<div>" + text + "</div></div>";
  };

  function render(md) {
    const lines = String(md == null ? "" : md).replace(/\r/g, "").split("\n");
    const out = [];
    let i = 0;
    const take = (test) => {
      const got = [];
      while (i < lines.length && test(lines[i])) got.push(lines[i++]);
      return got;
    };
    while (i < lines.length) {
      const line = lines[i];
      const fence = FENCE.exec(line);
      if (!line.trim()) i++;
      else if (fence) {
        i++;
        const body = take((l) => !/^\s*\x60{3,}\s*$/.test(l));
        i++; // the closing fence
        out.push(block(fence[1].toLowerCase(), body.join("\n")));
      } else if (BARE_INLINE.test(line) && parseJson(BARE_INLINE.exec(line)[2]) !== undefined) {
        out.push(block("suggest", BARE_INLINE.exec(line)[2]));
        i++;
      } else if (BARE.test(line) && i + 1 < lines.length && /^\s*[[{]/.test(lines[i + 1])) {
        // The AI sometimes forgets the backticks: "suggest" on its own line, then the JSON.
        const lang = line.trim().toLowerCase();
        i++;
        const body = take((l) => l.trim() !== "");
        out.push(parseJson(body.join("\n")) === undefined ? "<p>" + body.map(inline).join("<br>") + "</p>" : block(lang, body.join("\n")));
      } else if (RULE.test(line)) {
        out.push("<hr>");
        i++;
      } else if (QUOTE.test(line)) out.push(callout(take((l) => QUOTE.test(l)).map((l) => l.replace(QUOTE, ""))));
      else if (isRow(line)) out.push(table(take(isRow)));
      else if (BULLET.test(line)) out.push(items(take((l) => BULLET.test(l)), "ul", BULLET));
      else if (NUMBER.test(line)) out.push(items(take((l) => NUMBER.test(l)), "ol", NUMBER));
      else if (HEADING.test(line)) {
        out.push("<h3>" + inline(line.replace(HEADING, "")) + "</h3>");
        i++;
      } else {
        // This line always belongs to the paragraph (so the loop always moves on), then the plain lines after it.
        const para = [lines[i++]].concat(take(isPlain));
        out.push(/^\s*⚠/.test(para[0]) ? callout(para) : "<p>" + para.map(inline).join("<br>") + "</p>");
      }
    }
    return out.join("");
  }

  // ---------- Drawing charts (in the browser, at the real width) ----------
  const f = (n) => Math.round(n * 10) / 10;
  let ctx2d = null;
  function textW(s, size) {
    try {
      ctx2d = ctx2d || document.createElement("canvas").getContext("2d");
      ctx2d.font = size + "px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
      return ctx2d.measureText(String(s)).width;
    } catch (e) {
      return String(s).length * size * 0.56;
    }
  }
  function fit(s, size, max) {
    if (textW(s, size) <= max) return s;
    let t = s;
    while (t.length > 1 && textW(t + "…", size) > max) t = t.slice(0, -1);
    return t + "…";
  }
  const widest = (list, size) => Math.ceil(Math.max(0, ...list.map((t) => textW(t, size))));
  const svgOpen = (W, H, title) => '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '" role="group" aria-label="' + esc(title || "Chart") + '">';
  const hline = (cls, x1, x2, y) => '<line class="' + cls + '" x1="' + f(x1) + '" x2="' + f(x2) + '" y1="' + y + '" y2="' + y + '"/>';
  const vline = (cls, x, y1, y2) => '<line class="' + cls + '" x1="' + x + '" x2="' + x + '" y1="' + f(y1) + '" y2="' + f(y2) + '"/>';
  const tick = (x, y, anchor, text, dy) => '<text class="tick" x="' + f(x) + '" y="' + f(y) + '"' + (dy ? ' dy="' + dy + '"' : "") + ' text-anchor="' + anchor + '">' + esc(text) + "</text>";
  function scale(spec) {
    const all = [].concat(...spec.series.map((s) => s.values)).filter((v) => v !== null);
    const ticks = niceTicks(Math.min(0, ...all), Math.max(0, ...all), 4);
    return { ticks: ticks, lo: ticks[0], hi: ticks[ticks.length - 1] };
  }
  function axisLabels(labels) {
    const ym = labels.every((l) => /^\d{4}-\d{2}$/.test(l));
    const oneYear = ym && labels.every((l) => l.slice(0, 4) === labels[0].slice(0, 4));
    return labels.map((l) => {
      let m = /^(\d{4})-(\d{2})$/.exec(l);
      if (m && MONTHS[+m[2] - 1]) return MONTHS[+m[2] - 1] + (oneYear ? "" : " " + m[1].slice(2));
      m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(l);
      if (m && MONTHS[+m[2] - 1]) return +m[3] + " " + MONTHS[+m[2] - 1];
      return l;
    });
  }
  const aria = (spec, i) => pretty(spec.labels[i]) + ": " + spec.series.map((s) => (s.name ? s.name + " " : "") + (s.values[i] === null ? "no data" : full(s.values[i]))).join(", ");
  const maxIndex = (vals) => vals.reduce((m, v, i) => (v !== null && (m < 0 || v > vals[m]) ? i : m), -1);

  // Upright columns from one baseline: 4px rounded data end, square at the baseline.
  function colPath(x, w, y0, y1) {
    const h = Math.abs(y0 - y1), r = Math.min(4, w / 2, h);
    if (h < 0.5) return "M0,0";
    const d = y1 < y0 ? 1 : -1;
    return "M" + f(x) + "," + f(y0) + "V" + f(y1 + d * r) + "Q" + f(x) + "," + f(y1) + " " + f(x + r) + "," + f(y1) +
      "H" + f(x + w - r) + "Q" + f(x + w) + "," + f(y1) + " " + f(x + w) + "," + f(y1 + d * r) + "V" + f(y0) + "Z";
  }
  function rowPath(y, h, x0, x1) {
    const w = Math.abs(x1 - x0), r = Math.min(4, h / 2, w);
    if (w < 0.5) return "M0,0";
    const d = x1 > x0 ? -1 : 1;
    return "M" + f(x0) + "," + f(y) + "H" + f(x1 + d * r) + "Q" + f(x1) + "," + f(y) + " " + f(x1) + "," + f(y + r) +
      "V" + f(y + h - r) + "Q" + f(x1) + "," + f(y + h) + " " + f(x1 + d * r) + "," + f(y + h) + "H" + f(x0) + "Z";
  }

  function drawColumns(spec, W) {
    const H = 230, top = 18, bottom = 24, right = 6, n = spec.labels.length, k = spec.series.length;
    const sc = scale(spec), tl = sc.ticks.map(compact), left = widest(tl, 11) + 10;
    const pw = W - left - right, ph = H - top - bottom, band = pw / n;
    const y = (v) => top + ph - ((v - sc.lo) / (sc.hi - sc.lo)) * ph;
    const barW = Math.max(2, Math.min(24, (band - 4 - 2 * (k - 1)) / k)), groupW = barW * k + 2 * (k - 1);
    const ax = axisLabels(spec.labels), every = Math.max(1, Math.ceil((widest(ax, 11) + 10) / band));
    let s = svgOpen(W, H, spec.title);
    sc.ticks.forEach((t, j) => { s += hline(t === 0 ? "axis" : "grid", left, W - right, f(y(t)) + 0.5) + tick(left - 6, y(t), "end", tl[j], "0.32em"); });
    ax.forEach((l, i) => { if (i % every === 0) s += tick(left + band * (i + 0.5), H - 6, "middle", l); });
    spec.series.forEach((ser, si) => ser.values.forEach((v, i) => {
      if (v !== null) s += '<path class="mark s' + (si + 1) + '" data-i="' + i + '" d="' + colPath(left + band * (i + 0.5) - groupW / 2 + si * (barW + 2), barW, y(0), y(v)) + '"/>';
    }));
    if (k === 1) {
      const m = maxIndex(spec.series[0].values), v = spec.series[0].values[m];
      s += '<text class="val" x="' + f(left + band * (m + 0.5)) + '" y="' + f(v >= 0 ? y(v) - 6 : y(v) + 14) + '" text-anchor="middle">' + esc(compact(v)) + "</text>";
    }
    spec.labels.forEach((_, i) => {
      s += '<rect class="hit" data-i="' + i + '" tabindex="0" role="img" aria-label="' + esc(aria(spec, i)) + '" x="' + f(left + band * i) + '" y="' + top + '" width="' + f(band) + '" height="' + ph + '"/>';
    });
    return {
      svg: s + "</svg>",
      anchor: (i) => ({ x: left + band * (i + 0.5), y: y(Math.max(0, ...spec.series.map((ser) => (ser.values[i] === null ? 0 : ser.values[i])))) }),
    };
  }

  function drawRows(spec, W) {
    const n = spec.labels.length, k = spec.series.length;
    const thick = k > 1 ? 10 : 16, rowH = k > 1 ? thick * k + 2 * (k - 1) + 12 : 30;
    const sc = scale(spec), tl = sc.ticks.map(compact);
    // Room for the longest name (labels end 8px before the bars); very long names are shortened with "…".
    const left = Math.min(Math.floor(W * 0.38), widest(spec.labels, 12) + 16);
    const m = k === 1 ? maxIndex(spec.series[0].values) : -1;
    const right = Math.max(12, Math.ceil(textW(tl[tl.length - 1], 11) / 2) + 4, m >= 0 ? Math.ceil(textW(compact(spec.series[0].values[m]), 11)) + 10 : 0);
    const top = 2, bottom = 20, pw = W - left - right, H = top + n * rowH + bottom;
    const x = (v) => left + ((v - sc.lo) / (sc.hi - sc.lo)) * pw;
    let s = svgOpen(W, H, spec.title);
    sc.ticks.forEach((t, j) => { s += vline(t === 0 ? "axis" : "grid", f(x(t)) + 0.5, top, top + n * rowH) + tick(x(t), H - 5, "middle", tl[j]); });
    spec.labels.forEach((l, i) => {
      const yMid = top + i * rowH + rowH / 2;
      s += '<text class="label" x="' + (left - 8) + '" y="' + f(yMid) + '" dy="0.35em" text-anchor="end">' + esc(fit(l, 12, left - 12)) + "</text>";
      spec.series.forEach((ser, si) => {
        const v = ser.values[i];
        if (v !== null) s += '<path class="mark s' + (si + 1) + '" data-i="' + i + '" d="' + rowPath(top + i * rowH + (rowH - (thick * k + 2 * (k - 1))) / 2 + si * (thick + 2), thick, x(0), x(v)) + '"/>';
      });
      s += '<rect class="hit" data-i="' + i + '" tabindex="0" role="img" aria-label="' + esc(aria(spec, i)) + '" x="0" y="' + f(top + i * rowH) + '" width="' + W + '" height="' + rowH + '"/>';
    });
    if (m >= 0) {
      const v = spec.series[0].values[m];
      s += '<text class="val" x="' + f(v >= 0 ? x(v) + 6 : x(v) - 6) + '" y="' + f(top + m * rowH + rowH / 2) + '" dy="0.35em" text-anchor="' + (v >= 0 ? "start" : "end") + '">' + esc(compact(v)) + "</text>";
    }
    return {
      svg: s + "</svg>",
      anchor: (i) => ({ x: Math.max(...spec.series.map((ser) => (ser.values[i] === null ? x(0) : x(ser.values[i])))), y: top + i * rowH + rowH / 2 }),
    };
  }

  function drawLine(spec, W) {
    const H = 230, top = 18, bottom = 24, n = spec.labels.length, k = spec.series.length;
    const sc = scale(spec), tl = sc.ticks.map(compact), left = widest(tl, 11) + 10;
    const lastOf = (vals) => { for (let i = vals.length - 1; i >= 0; i--) if (vals[i] !== null) return i; return -1; };
    const end = lastOf(spec.series[0].values);
    const right = Math.max(12, k === 1 ? Math.ceil(textW(compact(spec.series[0].values[end]), 11)) + 12 : 0);
    const pw = W - left - right, ph = H - top - bottom;
    const xAt = (i) => left + (pw * i) / (n - 1);
    const y = (v) => top + ph - ((v - sc.lo) / (sc.hi - sc.lo)) * ph;
    const ax = axisLabels(spec.labels), every = Math.max(1, Math.ceil((widest(ax, 11) + 10) / (pw / (n - 1))));
    let s = svgOpen(W, H, spec.title);
    sc.ticks.forEach((t, j) => { s += hline(t === 0 ? "axis" : "grid", left, W - right, f(y(t)) + 0.5) + tick(left - 6, y(t), "end", tl[j], "0.32em"); });
    // Every n-th date (so labels never overlap), plus the last one when it is far enough from the one before.
    const lastShown = Math.floor((n - 1) / every) * every;
    ax.forEach((l, i) => {
      const show = i % every === 0 || (i === n - 1 && n - 1 - lastShown >= Math.ceil(every * 0.75));
      if (show) s += tick(xAt(i), H - 6, i === 0 ? "start" : i === n - 1 ? "end" : "middle", l);
    });
    const ys = spec.series.map((ser) => ser.values.map((v) => (v === null ? null : y(v))));
    spec.series.forEach((ser, si) => {
      let d = "", started = false;
      ys[si].forEach((yy, i) => { if (yy === null) { started = false; return; } d += (started ? "L" : "M") + f(xAt(i)) + "," + f(yy); started = true; });
      if (k === 1) {
        const pts = ys[si].map((yy, i) => (yy === null ? null : [xAt(i), yy])).filter(Boolean);
        s += '<path class="area s1" d="M' + f(pts[0][0]) + "," + f(y(0)) + pts.map((p) => "L" + f(p[0]) + "," + f(p[1])).join("") + "L" + f(pts[pts.length - 1][0]) + "," + f(y(0)) + 'Z"/>';
      }
      s += '<path class="line s' + (si + 1) + '" d="' + d + '"/>';
      const li = lastOf(ser.values);
      s += '<circle class="dot s' + (si + 1) + '" r="4" cx="' + f(xAt(li)) + '" cy="' + f(ys[si][li]) + '"/>';
    });
    if (k === 1) s += '<text class="val" x="' + f(xAt(end) + 8) + '" y="' + f(ys[0][end]) + '" dy="0.35em">' + esc(compact(spec.series[0].values[end])) + "</text>";
    s += vline("cross", 0, top, top + ph);
    spec.series.forEach((_, si) => { s += '<circle class="dot hover s' + (si + 1) + '" r="4" cx="-99" cy="-99"/>'; });
    s += '<rect class="hit" tabindex="0" role="img" aria-label="' + esc((spec.title || "Chart") + ". Use the arrow keys to read each point.") + '" x="' + left + '" y="' + top + '" width="' + f(pw) + '" height="' + ph + '"/>';
    return { svg: s + "</svg>", xAt: xAt, ys: ys, top: top, nearest: (px) => Math.max(0, Math.min(n - 1, Math.round(((px - left) / pw) * (n - 1)))) };
  }

  // One whole split into parts: a tall segmented bar (no pie), share printed inside where it fits.
  function drawShare(spec, W) {
    const vals = spec.series[0].values, total = vals.reduce((a, b) => a + b, 0), H = 28, gap = 2;
    const avail = W - gap * (vals.length - 1), mids = [];
    let x = 0, s = svgOpen(W, H, spec.title);
    vals.forEach((v, i) => {
      const w = Math.max(1, (avail * v) / total), label = pct(v / total);
      s += '<rect class="mark hit s' + (i + 1) + '" data-i="' + i + '" tabindex="0" role="img" aria-label="' + esc(spec.labels[i] + ": " + full(v) + ", " + label) + '" x="' + f(x) + '" y="0" width="' + f(w) + '" height="' + H + '" rx="4"/>';
      if (textW(label, 12) + 12 <= w) s += '<text class="seg-label s' + (i + 1) + '" x="' + f(x + 6) + '" y="' + H / 2 + '" dy="0.35em">' + esc(label) + "</text>";
      mids.push(x + w / 2);
      x += w + gap;
    });
    return { svg: s + "</svg>", anchor: (i) => ({ x: mids[i], y: 0 }) };
  }

  // ---------- Hover and keyboard details (text only through textContent) ----------
  function fillTip(tip, spec, i) {
    tip.replaceChildren();
    const el = (tag, cls, text, parent) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; parent.appendChild(e); return e; };
    el("div", "tip-head", pretty(spec.labels[i]), tip);
    if (spec.type === "share") {
      const vals = spec.series[0].values, total = vals.reduce((a, b) => a + b, 0), row = el("div", "tip-row", null, tip);
      el("strong", "", full(vals[i]), row);
      el("span", "tip-name", pct(vals[i] / total) + " of " + full(total), row);
      return;
    }
    spec.series.forEach((ser, si) => {
      const row = el("div", "tip-row", null, tip);
      if (spec.series.length > 1) el("span", "key-line s" + (si + 1), null, row);
      el("strong", "", ser.values[i] === null ? "no data" : full(ser.values[i]), row);
      if (ser.name) el("span", "tip-name", ser.name, row);
    });
  }
  function showTip(fig, tip, spec, i, px, py) {
    fillTip(tip, spec, i);
    tip.hidden = false;
    const fw = fig.clientWidth, tw = tip.offsetWidth, th = tip.offsetHeight;
    let left = px + 12;
    if (left + tw > fw) left = Math.max(0, px - 12 - tw);
    let top = py - th - 8;
    if (top < 0) top = py + 14;
    tip.style.left = Math.round(left) + "px";
    tip.style.top = Math.round(top) + "px";
  }
  function wire(fig, plot, tip, spec, geo) {
    const svg = plot.querySelector("svg");
    const at = (e) => { const r = fig.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    let current = -1;
    if (spec.type === "line") {
      const hit = svg.querySelector(".hit"), cross = svg.querySelector(".cross"), dots = svg.querySelectorAll(".dot.hover");
      const point = (i, pos) => {
        current = i;
        const xx = f(geo.xAt(i));
        cross.setAttribute("x1", xx); cross.setAttribute("x2", xx); cross.style.visibility = "visible";
        dots.forEach((d, si) => { const yy = geo.ys[si][i]; d.setAttribute("cx", yy === null ? -99 : xx); d.setAttribute("cy", yy === null ? -99 : f(yy)); });
        const ys = geo.ys.map((r) => r[i]).filter((v) => v !== null);
        showTip(fig, tip, spec, i, pos ? pos.x : plot.offsetLeft + geo.xAt(i), pos ? pos.y : plot.offsetTop + (ys.length ? Math.min(...ys) : geo.top));
      };
      const off = () => { tip.hidden = true; cross.style.visibility = "hidden"; dots.forEach((d) => d.setAttribute("cx", -99)); };
      const move = (e) => { const r = svg.getBoundingClientRect(); point(geo.nearest(e.clientX - r.left), at(e)); };
      hit.addEventListener("pointermove", move);
      hit.addEventListener("pointerdown", move);
      hit.addEventListener("pointerleave", off);
      hit.addEventListener("focus", () => point(current >= 0 ? current : spec.labels.length - 1));
      hit.addEventListener("blur", off);
      hit.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const n = spec.labels.length;
        point(Math.max(0, Math.min(n - 1, (current < 0 ? n - 1 : current) + (e.key === "ArrowLeft" ? -1 : 1))));
      });
      return;
    }
    const lift = (i, on) => svg.querySelectorAll('.mark[data-i="' + i + '"]').forEach((m) => m.classList.toggle("on", on));
    const off = () => { tip.hidden = true; if (current >= 0) lift(current, false); current = -1; };
    svg.querySelectorAll(".hit").forEach((h) => {
      const i = Number(h.getAttribute("data-i"));
      const on = (pos) => {
        if (current !== i) { if (current >= 0) lift(current, false); lift(i, true); current = i; }
        const a = geo.anchor(i);
        showTip(fig, tip, spec, i, pos ? pos.x : plot.offsetLeft + a.x, pos ? pos.y : plot.offsetTop + a.y);
      };
      h.addEventListener("pointermove", (e) => on(at(e)));
      h.addEventListener("pointerdown", (e) => on(at(e)));
      h.addEventListener("pointerleave", off);
      h.addEventListener("focus", () => on(null));
      h.addEventListener("blur", off);
    });
  }

  function draw(fig, plot, tip, spec, W) {
    const geo = spec.type === "line" ? drawLine(spec, W) : spec.type === "share" ? drawShare(spec, W) : spec.horizontal ? drawRows(spec, W) : drawColumns(spec, W);
    plot.innerHTML = geo.svg;
    tip.hidden = true;
    wire(fig, plot, tip, spec, geo);
  }

  /** Draws every chart inside root (call after the message is on the page) and redraws on resize. */
  function attach(root) {
    root.querySelectorAll("figure.chart").forEach((fig) => {
      if (fig.getAttribute("data-drawn")) return;
      fig.setAttribute("data-drawn", "1");
      let spec;
      try { spec = JSON.parse(fig.getAttribute("data-spec")); } catch (e) { return; }
      const plot = fig.querySelector(".chart-plot");
      const tip = document.createElement("div");
      tip.className = "chart-tip";
      tip.hidden = true;
      fig.appendChild(tip);
      let drawnAt = 0;
      const redraw = () => {
        const W = Math.floor(plot.clientWidth);
        if (W < 120 || Math.abs(W - drawnAt) < 4) return;
        drawnAt = W;
        draw(fig, plot, tip, spec, W);
      };
      redraw();
      if (typeof ResizeObserver !== "undefined") new ResizeObserver(redraw).observe(plot);
    });
  }

  window.SHFormat = { render: render, attach: attach, normalizeChart: normalizeChart };
})();
`;
