/**
 * page.ts: what the customer sees at /chat. A sign-in card, then a chat window.
 *
 * Plain HTML, CSS and JavaScript (no framework, nothing loaded from other websites).
 * Two scripts from our own address, so the page can forbid every other script (CSP):
 *   /chat/format.js  turns an answer into tables, figure cards, charts and buttons (format.ts)
 *   /chat/app.js     sign-in, sending questions, showing answers (below)
 */
import { FORMAT_CSS } from "./format.js";

const STYLE = `
  :root { color-scheme: light dark; --bg:#f4f6f8; --card:#fff; --text:#1d2433; --muted:#5b6475; --line:#d7dce3;
          --brand:#0f766e; --brand-text:#fff; --user:#0f766e; --user-text:#fff; --chip:#e3f1ee;
          --error-bg:#fdecec; --error:#9f1d1d; --warn-bg:#fdf3dc; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#12151b; --card:#1b2029; --text:#e8ebf0; --muted:#a3abb8; --line:#323a47;
            --brand:#2dd4bf; --brand-text:#06201d; --user:#115e56; --user-text:#effffc; --chip:#173a36;
            --error-bg:#3a1d1d; --error:#fca5a5; --warn-bg:#3a2e12; }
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
  .msg { max-width:min(700px, 92%); padding:10px 14px; border-radius:12px; overflow-wrap:anywhere; min-width:0; }
  .msg.user { align-self:flex-end; background:var(--user); color:var(--user-text); white-space:pre-wrap; }
  .msg.assistant { align-self:flex-start; background:var(--card); border:1px solid var(--line); }
  .msg.error { align-self:center; background:var(--error-bg); color:var(--error); font-size:.9rem; }
  .used { margin-top:8px; font-size:.78rem; color:var(--muted); }
  .typing { align-self:flex-start; color:var(--muted); font-size:.9rem; }
  .msg.live { min-width:180px; }
  .working { color:var(--muted); font-size:.9rem; }
  @media (prefers-reduced-motion: no-preference) {
    .working { animation:pulse 1.4s ease-in-out infinite; }
    @keyframes pulse { 0%, 100% { opacity:.45; } 50% { opacity:1; } }
  }
  .chips { display:flex; flex-wrap:wrap; gap:8px; }
  .chip { background:var(--chip); color:var(--text); font-weight:500; padding:6px 12px; border-radius:999px; font-size:.9rem; text-align:left; }
  .bottom { border-top:1px solid var(--line); }
  form.ask { display:flex; gap:8px; align-items:flex-end; padding:12px 16px 6px; }
  form.ask textarea { resize:none; min-height:46px; max-height:160px; }
  .fine { margin:0; padding:0 16px 12px; color:var(--muted); font-size:.78rem; text-align:center; }
  ${FORMAT_CSS}`;

export const CHAT_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Saada Hisaab Assistant</title><style>${STYLE}</style>
<script src="/chat/format.js" defer></script><script src="/chat/app.js" defer></script></head>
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

// String.raw keeps any backslashes exactly as written.
// (So this script must not contain backticks or a dollar sign followed by a brace.)
export const CHAT_JS = String.raw`(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const fmt = window.SHFormat;
  const KEY = "sh-chat-history";
  const SUGGESTIONS = [
    "What is today's sale?",
    "What is my net profit this year?",
    "Who owes me money?",
    "Show my sales by month this year",
    "What are my expenses by account this year?",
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

  // ---------- The chat window ----------
  const label = (name) => String(name).replace(/^(get|list|search)_/, "").replace(/_/g, " ");
  function scrollDown() {
    box.scrollTop = box.scrollHeight;
  }
  function addMessage(role, text, tools) {
    const div = document.createElement("div");
    div.className = "msg " + role;
    if (role === "assistant") {
      // Tables, figure cards and charts (format.js). Everything in the answer is escaped there.
      div.innerHTML = fmt.render(text);
      if (div.querySelector(".chart, .kpis, table")) div.classList.add("has-visuals");
    } else div.textContent = text;
    if (tools && tools.length) {
      const used = document.createElement("div");
      used.className = "used";
      used.textContent = "Checked: " + tools.map(label).join(", ");
      div.appendChild(used);
    }
    box.appendChild(div);
    if (role === "assistant") fmt.attach(div); // charts are drawn once they are on the page (they need the width)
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
  // Only the latest answer keeps its follow-up question buttons.
  function keepLastSuggestions() {
    const all = box.querySelectorAll(".suggest");
    all.forEach((el, i) => {
      if (i < all.length - 1) el.remove();
    });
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
      b.setAttribute("data-ask", s);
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
    keepLastSuggestions();
    q.focus();
  }
  function grow() {
    q.style.height = "auto";
    q.style.height = Math.min(q.scrollHeight, 160) + "px";
  }

  // ---------- The answer as it is being written (streaming) ----------
  // A half-written kpi/chart/suggest block would show as raw text: show "Preparing chart..." until it is complete.
  function hideOpenBlock(text) {
    const lines = text.split("\n");
    let open = -1;
    lines.forEach((l, i) => {
      if (/^\s*\x60{3,}/.test(l)) open = open === -1 ? i : -1;
    });
    if (open === -1) return text;
    const lang = ((/\x60{3,}\s*([\w-]*)/.exec(lines[open]) || [])[1] || "").toLowerCase();
    const what = { chart: "chart", kpi: "figures", suggest: "suggestions" }[lang] || "answer";
    return lines.slice(0, open).join("\n") + "\n\n*Preparing " + what + "…*";
  }
  // The bubble that fills in while the answer streams. Re-drawn at most once per screen frame.
  function liveBubble() {
    const div = document.createElement("div");
    div.className = "msg assistant live";
    const body = document.createElement("div");
    const status = document.createElement("div");
    status.className = "working";
    status.textContent = "Checking your data…";
    div.appendChild(body);
    div.appendChild(status);
    box.appendChild(div);
    scrollDown();
    let text = "";
    let queued = false;
    const paint = () => {
      queued = false;
      const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
      body.innerHTML = fmt.render(hideOpenBlock(text));
      if (body.querySelector(".chart, .kpis, table")) div.classList.add("has-visuals");
      fmt.attach(body);
      status.hidden = text.trim() !== "";
      if (atBottom) scrollDown();
    };
    const later = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(paint);
    };
    return {
      div: div,
      delta: (piece) => { text += piece; later(); },
      reset: () => { text = ""; later(); },
      status: (tool) => { status.textContent = "Checking " + label(tool) + "…"; status.hidden = false; },
    };
  }
  // Sends the question and reads the answer as it is written (Server-Sent Events over the response).
  async function streamAnswer(messages, live) {
    let res;
    try {
      res = await fetch("/chat/api/message", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ messages: messages }),
      });
    } catch (e) {
      return { ok: false, status: 0, error: "Could not reach the server. Check your internet connection and try again." };
    }
    // Sign-in, limit and input problems come back as a normal JSON reply.
    if ((res.headers.get("content-type") || "").indexOf("text/event-stream") === -1 || !res.body) {
      const data = await res.json().catch(() => ({}));
      return res.ok && typeof data.reply === "string"
        ? { ok: true, reply: data.reply, toolsUsed: data.toolsUsed || [] }
        : { ok: false, status: res.status, error: data.error };
    }
    let result = null;
    const handle = (block) => {
      let event = "message";
      let data = "";
      block.split("\n").forEach((line) => {
        if (line.indexOf("event:") === 0) event = line.slice(6).trim();
        else if (line.indexOf("data:") === 0) data += line.slice(5).trim();
      });
      if (!data) return; // a ": ping" keep-alive line
      let p;
      try {
        p = JSON.parse(data);
      } catch (e) {
        return;
      }
      if (event === "delta") live.delta(String(p.text || ""));
      else if (event === "reset") live.reset();
      else if (event === "status") live.status(String(p.tool || ""));
      else if (event === "done") result = { ok: true, reply: String(p.reply || ""), toolsUsed: p.toolsUsed || [] };
      else if (event === "error") result = { ok: false, status: p.status || 500, error: p.error };
    };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        buffer += decoder.decode(part.value, { stream: true }).replace(/\r/g, "");
        let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          handle(buffer.slice(0, end));
          buffer = buffer.slice(end + 2);
        }
      }
    } catch (e) {}
    if (buffer.trim()) handle(buffer);
    return result || { ok: false, status: 0, error: "The answer was cut off. Please try again." };
  }

  // ---------- Asking a question ----------
  async function ask(text) {
    text = String(text || "").trim();
    if (busy || !text || !user) return;
    busy = true;
    $("send").disabled = true;
    const chips = $("chips");
    if (chips) chips.remove();
    box.querySelectorAll(".suggest").forEach((el) => el.remove());
    q.value = "";
    grow();
    addMessage("user", text);
    history.push({ role: "user", content: text });
    const live = liveBubble();
    const r = await streamAnswer(history.slice(-20), live);
    live.div.remove();
    if (r.ok) {
      history.push({ role: "assistant", content: r.reply });
      saveHistory();
      addMessage("assistant", r.reply, r.toolsUsed); // the finished answer, drawn once more in full
    } else if (r.status === 401) {
      history.pop();
      showLogin("Your sign-in has ended. Please sign in again.");
    } else {
      history.pop();
      addNote("msg error", r.error || "Something went wrong. Please try again.");
      q.value = text;
      grow();
    }
    busy = false;
    $("send").disabled = false;
    if (user) q.focus();
  }

  // ---------- Buttons and keys ----------
  // Suggested questions (on the welcome message and under answers) are buttons with data-ask.
  box.addEventListener("click", (e) => {
    const b = e.target.closest("[data-ask]");
    if (b) ask(b.getAttribute("data-ask"));
  });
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
