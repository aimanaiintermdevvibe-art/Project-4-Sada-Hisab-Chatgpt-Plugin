/**
 * page.ts: what the customer sees at /chat. A sign-in card, then a chat window.
 *
 * Plain HTML, CSS and JavaScript (no framework, nothing loaded from other websites).
 * The script is served separately at /chat/app.js, so the page can forbid every other script (CSP).
 * The AI's answer is escaped before it is formatted (bold, lists, tables), so it can never inject HTML.
 */

const STYLE = `
  :root { color-scheme: light dark; --bg:#f4f6f8; --card:#fff; --text:#1d2433; --muted:#5b6475; --line:#d7dce3;
          --brand:#0f766e; --brand-text:#fff; --user:#0f766e; --user-text:#fff; --chip:#e3f1ee;
          --error-bg:#fdecec; --error:#9f1d1d; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#12151b; --card:#1b2029; --text:#e8ebf0; --muted:#a3abb8; --line:#323a47;
            --brand:#2dd4bf; --brand-text:#06201d; --user:#115e56; --user-text:#effffc; --chip:#173a36;
            --error-bg:#3a1d1d; --error:#fca5a5; }
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body { margin:0; background:var(--bg); color:var(--text); font:16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  [hidden] { display:none !important; }
  button { font:inherit; font-weight:600; border:0; border-radius:8px; background:var(--brand); color:var(--brand-text);
           cursor:pointer; padding:10px 16px; }
  button:disabled { opacity:.6; cursor:default; }
  input, textarea { width:100%; padding:10px 12px; font:inherit; color:inherit; background:var(--card);
                    border:1px solid var(--line); border-radius:8px; }
  input:focus, textarea:focus, button:focus-visible { outline:2px solid var(--brand); outline-offset:1px; }

  .login { min-height:100%; display:grid; place-items:center; padding:16px; }
  .card { width:100%; max-width:400px; background:var(--card); border:1px solid var(--line); border-radius:12px; padding:28px; }
  .card h1 { font-size:1.35rem; margin:0 0 4px; }
  .lede { margin:0 0 8px; color:var(--muted); font-size:.95rem; }
  label { display:block; font-weight:600; font-size:.9rem; margin:14px 0 6px; }
  .wide { width:100%; margin-top:22px; padding:11px; }
  .error { background:var(--error-bg); color:var(--error); padding:10px 12px; border-radius:8px; font-size:.9rem; margin-top:14px; }

  .app { height:100%; height:100dvh; max-width:880px; margin:0 auto; display:grid; grid-template-rows:auto minmax(0,1fr) auto; }
  header { display:flex; align-items:center; gap:12px; padding:12px 16px; border-bottom:1px solid var(--line); }
  .who { flex:1; min-width:0; }
  .who b { display:block; }
  .who span { display:block; color:var(--muted); font-size:.85rem; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .ghost { background:transparent; color:var(--muted); border:1px solid var(--line); padding:6px 12px; font-weight:500; }
  #messages { overflow-y:auto; padding:16px; display:flex; flex-direction:column; gap:12px; }
  .msg { max-width:min(700px, 92%); padding:10px 14px; border-radius:12px; overflow-wrap:anywhere; }
  .msg.user { align-self:flex-end; background:var(--user); color:var(--user-text); white-space:pre-wrap; }
  .msg.assistant { align-self:flex-start; background:var(--card); border:1px solid var(--line); }
  .msg.error { align-self:center; background:var(--error-bg); color:var(--error); font-size:.9rem; }
  .msg p { margin:0 0 8px; }
  .msg p:last-child { margin-bottom:0; }
  .msg ul, .msg ol { margin:4px 0 8px; padding-left:22px; }
  .msg h3 { font-size:1rem; margin:8px 0 4px; }
  .msg code { font-family:ui-monospace, Consolas, monospace; font-size:.9em; }
  .msg hr { border:0; border-top:1px solid var(--line); margin:10px 0; }
  .msg blockquote { margin:6px 0 8px; padding:6px 10px; border-left:3px solid var(--brand); background:var(--bg); border-radius:4px; }
  .tablewrap { overflow-x:auto; margin:6px 0 8px; }
  table { border-collapse:collapse; font-size:.92rem; }
  th, td { border:1px solid var(--line); padding:5px 9px; text-align:left; white-space:nowrap; }
  th { background:var(--bg); }
  .used { margin-top:8px; font-size:.78rem; color:var(--muted); }
  .typing { align-self:flex-start; color:var(--muted); font-size:.9rem; }
  .chips { display:flex; flex-wrap:wrap; gap:8px; }
  .chip { background:var(--chip); color:var(--text); font-weight:500; padding:6px 12px; border-radius:999px; font-size:.9rem; }
  .bottom { border-top:1px solid var(--line); }
  form.ask { display:flex; gap:8px; align-items:flex-end; padding:12px 16px 6px; }
  form.ask textarea { resize:none; min-height:46px; max-height:160px; }
  .fine { margin:0; padding:0 16px 12px; color:var(--muted); font-size:.78rem; text-align:center; }`;

export const CHAT_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Saada Hisaab Assistant</title><style>${STYLE}</style><script src="/chat/app.js" defer></script></head>
<body>
<main id="login" class="login" hidden>
  <div class="card">
    <h1>Saada Hisaab Assistant</h1>
    <p class="lede">Sign in with your Saada Hisaab account and ask about your business: sales, profit, expenses, stock and more.
    The assistant can only read your data. It cannot change anything.</p>
    <form id="login-form" autocomplete="on">
      <label for="username">Username</label>
      <input id="username" name="username" autocomplete="username" required>
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required>
      <button id="login-btn" class="wide" type="submit">Sign in</button>
      <div id="login-error" class="error" role="alert" hidden></div>
    </form>
  </div>
</main>
<div id="chat" class="app" hidden>
  <header>
    <div class="who"><b>Saada Hisaab Assistant</b><span id="who"></span></div>
    <button id="logout" class="ghost" type="button">Sign out</button>
  </header>
  <section id="messages" aria-live="polite"></section>
  <div class="bottom">
    <form id="ask" class="ask">
      <textarea id="question" rows="1" maxlength="4000" placeholder="Ask about your business..." aria-label="Your question"></textarea>
      <button id="send" type="submit">Send</button>
    </form>
    <p class="fine">Answers come from your Saada Hisaab data. The AI can make mistakes, so check important figures.</p>
  </div>
</div>
<noscript>This page needs JavaScript.</noscript>
</body></html>`;

// String.raw keeps the backslashes in the regular expressions below exactly as written.
// (So this script must not contain backticks or a dollar sign followed by a brace.)
export const CHAT_JS = String.raw`(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const KEY = "sh-chat-history";
  const SUGGESTIONS = [
    "What is today's sale?",
    "What is my net profit this year?",
    "Who owes me money?",
    "Show my sales by month this year",
    "Which products are low on stock?",
    "How much cash and bank balance do I have?",
  ];
  const box = $("messages");
  const q = $("question");
  let user = null;
  let history = [];
  let busy = false;

  // ---------- Talking to our server ----------
  async function api(path, body) {
    const init = body === undefined
      ? { method: "GET" }
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    init.credentials = "same-origin";
    init.cache = "no-store";
    try {
      const res = await fetch("/chat/api/" + path, init);
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data: data || {} };
    } catch (e) {
      return { ok: false, status: 0, data: { error: "Could not reach the server. Check your internet connection and try again." } };
    }
  }

  // ---------- The conversation, kept in this browser tab only ----------
  function loadHistory() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(KEY) || "null");
      return saved && saved.owner === user.username && Array.isArray(saved.messages) ? saved.messages : [];
    } catch (e) {
      return [];
    }
  }
  function saveHistory() {
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ owner: user.username, messages: history.slice(-40) }));
    } catch (e) {}
  }
  function clearHistory() {
    history = [];
    try {
      sessionStorage.removeItem(KEY);
    } catch (e) {}
  }

  // ---------- Safe formatting of the AI's answer (bold, lists, tables) ----------
  // Everything is escaped first, so an answer can never add its own HTML or scripts.
  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const inline = (s) => esc(s)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*(?!\s)([^*]+?)\*(?![*\w])/g, "$1<em>$2</em>")
    .replace(/\x60([^\x60]+)\x60/g, "<code>$1</code>");
  const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
  const QUOTE = /^\s*>\s?/;
  const BULLET = /^\s*[-*•]\s+/;
  const NUMBER = /^\s*\d+[.)]\s+/;
  const HEADING = /^\s*#{1,6}\s+/;
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const isSeparator = (l) => /^[\s|:-]+$/.test(l) && l.indexOf("-") !== -1;
  const isPlain = (l) => l.trim() !== "" && !RULE.test(l) && !QUOTE.test(l) && !isRow(l) &&
    !BULLET.test(l) && !NUMBER.test(l) && !HEADING.test(l);
  const cells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

  function table(rows) {
    const hasHeader = rows.length > 1 && isSeparator(rows[1]);
    const head = hasHeader
      ? "<thead><tr>" + cells(rows[0]).map((c) => "<th>" + inline(c) + "</th>").join("") + "</tr></thead>"
      : "";
    const body = rows.slice(hasHeader ? 2 : 0).filter((r) => !isSeparator(r))
      .map((r) => "<tr>" + cells(r).map((c) => "<td>" + inline(c) + "</td>").join("") + "</tr>").join("");
    return '<div class="tablewrap"><table>' + head + "<tbody>" + body + "</tbody></table></div>";
  }
  function items(lines, tag, marker) {
    return "<" + tag + ">" + lines.map((l) => "<li>" + inline(l.replace(marker, "")) + "</li>").join("") + "</" + tag + ">";
  }
  function render(md) {
    const lines = String(md).replace(/\r/g, "").split("\n");
    const out = [];
    let i = 0;
    const take = (test) => {
      const block = [];
      while (i < lines.length && test(lines[i])) block.push(lines[i++]);
      return block;
    };
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) i++;
      else if (RULE.test(line)) {
        out.push("<hr>");
        i++;
      } else if (QUOTE.test(line)) {
        const quoted = take((l) => QUOTE.test(l)).map((l) => inline(l.replace(QUOTE, "")));
        out.push("<blockquote>" + quoted.join("<br>") + "</blockquote>");
      } else if (isRow(line)) out.push(table(take(isRow)));
      else if (BULLET.test(line)) out.push(items(take((l) => BULLET.test(l)), "ul", BULLET));
      else if (NUMBER.test(line)) out.push(items(take((l) => NUMBER.test(l)), "ol", NUMBER));
      else if (HEADING.test(line)) {
        out.push("<h3>" + inline(line.replace(HEADING, "")) + "</h3>");
        i++;
      } else out.push("<p>" + take(isPlain).map(inline).join("<br>") + "</p>");
    }
    return out.join("");
  }

  // ---------- The chat window ----------
  const label = (name) => String(name).replace(/^(get|list|search)_/, "").replace(/_/g, " ");
  function scrollDown() {
    box.scrollTop = box.scrollHeight;
  }
  function addMessage(role, text, tools) {
    const div = document.createElement("div");
    div.className = "msg " + role;
    if (role === "assistant") div.innerHTML = render(text);
    else div.textContent = text;
    if (tools && tools.length) {
      const used = document.createElement("div");
      used.className = "used";
      used.textContent = "Checked: " + tools.map(label).join(", ");
      div.appendChild(used);
    }
    box.appendChild(div);
    scrollDown();
    return div;
  }
  function addNote(className, text) {
    const div = document.createElement("div");
    div.className = className;
    div.textContent = text;
    box.appendChild(div);
    scrollDown();
    return div;
  }
  function welcome() {
    addMessage("assistant", "Assalam o Alaikum, **" + user.name + "**! Ask me anything about **" + user.businessName +
      "**: sales, profit, expenses, stock, or who owes you money. I can only read your data, never change it.");
    if (history.length) return;
    const chips = document.createElement("div");
    chips.className = "chips";
    chips.id = "chips";
    SUGGESTIONS.forEach((s) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip";
      b.textContent = s;
      b.addEventListener("click", () => ask(s));
      chips.appendChild(b);
    });
    box.appendChild(chips);
  }
  function showLogin(message) {
    user = null;
    $("chat").hidden = true;
    $("login").hidden = false;
    const err = $("login-error");
    err.hidden = !message;
    err.textContent = message || "";
    $("username").focus();
  }
  function showChat(u) {
    user = u;
    $("login").hidden = true;
    $("chat").hidden = false;
    $("who").textContent = u.businessName + " · " + u.name;
    history = loadHistory();
    box.replaceChildren();
    welcome();
    history.forEach((m) => addMessage(m.role, m.content));
    q.focus();
  }
  function grow() {
    q.style.height = "auto";
    q.style.height = Math.min(q.scrollHeight, 160) + "px";
  }

  // ---------- Asking a question ----------
  async function ask(text) {
    text = String(text || "").trim();
    if (busy || !text || !user) return;
    busy = true;
    $("send").disabled = true;
    const chips = $("chips");
    if (chips) chips.remove();
    q.value = "";
    grow();
    addMessage("user", text);
    history.push({ role: "user", content: text });
    const typing = addNote("typing", "Checking your data… this can take up to a minute.");
    const r = await api("message", { messages: history.slice(-20) });
    typing.remove();
    if (r.ok && typeof r.data.reply === "string") {
      history.push({ role: "assistant", content: r.data.reply });
      saveHistory();
      addMessage("assistant", r.data.reply, r.data.toolsUsed);
    } else if (r.status === 401) {
      history.pop();
      showLogin("Your sign-in has ended. Please sign in again.");
    } else {
      history.pop();
      addNote("msg error", r.data.error || "Something went wrong. Please try again.");
      q.value = text;
      grow();
    }
    busy = false;
    $("send").disabled = false;
    if (user) q.focus();
  }

  // ---------- Buttons and keys ----------
  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("login-btn");
    btn.disabled = true;
    btn.textContent = "Signing in…";
    const r = await api("login", { username: $("username").value.trim(), password: $("password").value });
    btn.disabled = false;
    btn.textContent = "Sign in";
    if (r.ok && r.data.user) {
      $("password").value = "";
      clearHistory();
      showChat(r.data.user);
    } else {
      const err = $("login-error");
      err.hidden = false;
      err.textContent = r.data.error || "Sign-in failed. Please try again.";
    }
  });
  $("logout").addEventListener("click", async () => {
    await api("logout", {});
    clearHistory();
    box.replaceChildren();
    showLogin();
  });
  $("ask").addEventListener("submit", (e) => {
    e.preventDefault();
    ask(q.value);
  });
  q.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      ask(q.value);
    }
  });
  q.addEventListener("input", grow);

  // Start: still signed in from before (the chat ticket cookie)?
  api("me").then((r) => (r.ok && r.data.user ? showChat(r.data.user) : showLogin(r.status === 401 ? "" : r.data.error)));
})();
`;
