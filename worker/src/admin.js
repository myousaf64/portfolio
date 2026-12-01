// admin.js - password login, signed session cookie, dashboard page and admin API.
// Every check is on the server. The page holds no secret.

import { json, limited, logEvent, verifyTurnstile, readJson, onlyKeys, str, clearCaches, today } from "./index.js";

const SESSION_S = 8 * 60 * 60; // 8 hours
const enc = new TextEncoder();

function b64url(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

// Constant-time compare of two strings of any length: hash both first.
async function sameText(a, b) {
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(x, y);
}

export async function makeSession(env, now = Date.now()) {
  const exp = Math.floor(now / 1000) + SESSION_S;
  return `${exp}.${await hmac(env.SESSION_SECRET, `admin.${exp}`)}`;
}

export async function validSession(env, request) {
  if (!env.SESSION_SECRET) return false;
  const cookie = request.headers.get("cookie") || "";
  const m = cookie.match(/(?:^|;\s*)s=(\d{10})\.([A-Za-z0-9_-]{43})(?:;|$)/);
  if (!m) return false;
  if (Number(m[1]) < Math.floor(Date.now() / 1000)) return false;
  return sameText(m[2], await hmac(env.SESSION_SECRET, `admin.${m[1]}`));
}

const cookie = (value, maxAge) =>
  `s=${value}; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

// CSRF: a state change must come from the admin page itself.
const sameOrigin = (request) => request.headers.get("origin") === new URL(request.url).origin;

export async function adminRoute(request, env, ip, path) {
  if (path === "/admin") return page(env);

  if (request.method === "POST" && !sameOrigin(request)) {
    await logEvent(env, ip, "csrf", path);
    return json({ error: "forbidden" }, 403);
  }

  if (path === "/admin/login") {
    if (await limited(env.RL_LOGIN, ip, 5)) {
      await logEvent(env, ip, "rate_limit", path);
      return json({ error: "rate_limited" }, 429);
    }
    const body = await readJson(request, 2048);
    if (!body || !onlyKeys(body, ["password", "token"]) || typeof body.password !== "string") {
      return json({ error: "bad_request" }, 400);
    }
    if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 16) return json({ error: "not_configured" }, 503);
    if (!(await verifyTurnstile(env, body.token, ip))) {
      await logEvent(env, ip, "turnstile_fail", path);
      return json({ error: "verification_failed" }, 400);
    }
    if (!(await sameText(body.password, env.ADMIN_PASSWORD))) {
      await logEvent(env, ip, "login_fail", path);
      return json({ error: "unauthorized" }, 401);
    }
    return json(null, 204, { "set-cookie": cookie(await makeSession(env), SESSION_S) });
  }

  if (path === "/admin/logout") return json(null, 204, { "set-cookie": cookie("", 0) });

  // Everything below needs a valid session.
  if (!(await validSession(env, request))) return json({ error: "unauthorized" }, 401);

  if (path === "/admin/api/stats") return stats(env, new URL(request.url).searchParams.get("days"));
  if (path === "/admin/api/action") return action(request, env);
  return json({ error: "not_found" }, 404);
}

// ---------- read ----------

async function stats(env, daysParam) {
  const days = [1, 7, 30, 90].includes(Number(daysParam)) ? Number(daysParam) : 7;
  const since = today(Date.now() - (days - 1) * 86_400_000);
  const db = env.DB;
  const group = (col) =>
    db
      .prepare(`SELECT ${col} AS k, COUNT(*) AS n FROM visits WHERE day >= ? GROUP BY ${col} ORDER BY n DESC LIMIT 20`)
      .bind(since);
  // ponytail: each load scans `days` of visits. Fine at portfolio traffic; add a daily rollup table if reads climb.
  const [totals, perDay, recent, countries, referrers, browsers, oses, devices, pages, events, blocked, contacts, usage, settings] =
    await db.batch([
      db
        .prepare(
          "SELECT COUNT(*) AS visits, COUNT(DISTINCT visitor_hash) AS uniques, COUNT(DISTINCT session_id) AS sessions FROM visits WHERE day >= ?",
        )
        .bind(since),
      db
        .prepare("SELECT day AS k, COUNT(*) AS n, COUNT(DISTINCT visitor_hash) AS u FROM visits WHERE day >= ? GROUP BY day ORDER BY day")
        .bind(since),
      db
        .prepare(
          "SELECT ts, page, referrer_host, country, region, browser, os, device, ip, session_id FROM visits ORDER BY ts DESC LIMIT 50",
        ),
      group("country"),
      group("referrer_host"),
      group("browser"),
      group("os"),
      group("device"),
      group("page"),
      db.prepare("SELECT id, ts, ip, kind, path, detail FROM security_events ORDER BY ts DESC LIMIT 50"),
      db.prepare("SELECT ip, ts, reason FROM blocked_ips ORDER BY ts DESC LIMIT 500"),
      db.prepare("SELECT id, ts, name, email, subject, message, ip, read FROM contacts ORDER BY ts DESC LIMIT 100"),
      db.prepare("SELECT bucket AS k, n FROM usage_daily WHERE day = ?").bind(today()),
      db.prepare("SELECT key AS k, value AS n FROM settings"),
    ]);
  const r = (x) => x.results;
  return json({
    days,
    totals: r(totals)[0],
    perDay: r(perDay),
    recent: r(recent),
    countries: r(countries),
    referrers: r(referrers),
    browsers: r(browsers),
    oses: r(oses),
    devices: r(devices),
    pages: r(pages),
    events: r(events),
    blocked: r(blocked),
    contacts: r(contacts),
    usage: r(usage),
    settings: r(settings),
    caps: { hit: Number(env.DAILY_HIT_CAP), form: Number(env.DAILY_FORM_CAP), event: Number(env.DAILY_EVENT_CAP) },
  });
}

// ---------- write ----------

const IP = /^[0-9A-Fa-f:.]{2,45}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

async function action(request, env) {
  const body = await readJson(request, 2048);
  if (!body || typeof body.action !== "string") return json({ error: "bad_request" }, 400);
  const db = env.DB;
  const id = Number.isInteger(body.id) && body.id > 0 ? body.id : null;
  let stmt;

  switch (body.action) {
    case "block": {
      const reason = body.reason === undefined ? "" : str(body.reason, 0, 200);
      if (!onlyKeys(body, ["action", "ip", "reason"]) || !IP.test(body.ip ?? "") || reason === null) break;
      stmt = db
        .prepare("INSERT INTO blocked_ips (ip, ts, reason) VALUES (?, ?, ?) ON CONFLICT (ip) DO UPDATE SET reason = excluded.reason")
        .bind(body.ip, Date.now(), reason);
      break;
    }
    case "unblock":
      if (onlyKeys(body, ["action", "ip"]) && IP.test(body.ip ?? "")) {
        stmt = db.prepare("DELETE FROM blocked_ips WHERE ip = ?").bind(body.ip);
      }
      break;
    case "delete_contact":
      if (onlyKeys(body, ["action", "id"]) && id) stmt = db.prepare("DELETE FROM contacts WHERE id = ?").bind(id);
      break;
    case "mark_read":
      if (onlyKeys(body, ["action", "id"]) && id) stmt = db.prepare("UPDATE contacts SET read = 1 WHERE id = ?").bind(id);
      break;
    case "delete_visits_before":
      if (onlyKeys(body, ["action", "day"]) && DAY.test(body.day ?? "")) {
        stmt = db.prepare("DELETE FROM visits WHERE day < ?").bind(body.day);
      }
      break;
    case "delete_all_visits":
      if (onlyKeys(body, ["action"])) stmt = db.prepare("DELETE FROM visits");
      break;
    case "purge_ips":
      if (onlyKeys(body, ["action"])) {
        await db.batch([
          db.prepare("UPDATE visits SET ip = NULL WHERE ip IS NOT NULL"),
          db.prepare("UPDATE contacts SET ip = NULL WHERE ip IS NOT NULL"),
          db.prepare("UPDATE security_events SET ip = NULL WHERE ip IS NOT NULL"),
        ]);
        return json({ ok: true });
      }
      break;
    case "delete_events":
      if (onlyKeys(body, ["action"])) stmt = db.prepare("DELETE FROM security_events");
      break;
    case "set":
      if (
        onlyKeys(body, ["action", "key", "value"]) &&
        ["kill", "analytics"].includes(body.key) &&
        ["on", "off"].includes(body.value)
      ) {
        stmt = db
          .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
          .bind(body.key, body.value);
      }
      break;
  }
  if (!stmt) return json({ error: "bad_request" }, 400);
  await stmt.run();
  clearCaches(); // this isolate sees the change now, others within 60 s
  return json({ ok: true });
}

// ---------- page ----------

const escAttr = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(env) {
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' https://challenges.cloudflare.com`,
    `style-src 'nonce-${nonce}'`,
    "frame-src https://challenges.cloudflare.com",
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
  return new Response(PAGE.replaceAll("__NONCE__", nonce).replace("__SITEKEY__", escAttr(env.TURNSTILE_SITEKEY || "")), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": csp,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light dark">
<title>Portfolio admin</title>
<link rel="icon" href="data:,">
<style nonce="__NONCE__">
:root{--bg:#fbfbf9;--text:#141414;--muted:#5a5a5a;--line:rgba(0,0,0,.12);--accent:#2631cc;--ink:#fff;--warn:#a1260d}
@media (prefers-color-scheme:dark){:root{--bg:#0f0f10;--text:#f2f2f0;--muted:#9a9a9a;--line:rgba(255,255,255,.14);--accent:#8e97ff;--ink:#0f0f10;--warn:#ff8a70}}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--text)}
main{max-width:1120px;margin:0 auto;padding:16px}h1{font-size:1.4rem}h2{font-size:1.05rem;margin:0 0 8px}
section{border:1px solid var(--line);border-radius:10px;padding:12px;margin:12px 0;overflow-x:auto}
.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(240px,1fr))}.grid section{margin:0}
.kpi{display:flex;gap:24px;flex-wrap:wrap}.kpi b{display:block;font-size:1.6rem}
table{border-collapse:collapse;width:100%;font-size:.85rem}th,td{text-align:left;padding:4px 6px;border-bottom:1px solid var(--line);vertical-align:top}
td.msg{white-space:pre-wrap;max-width:40ch;overflow-wrap:anywhere}
progress{width:100%;min-width:6rem;accent-color:var(--accent)}td:has(progress){width:40%}.ts{margin:12px 0}
button,input,select{font:inherit;padding:6px 10px;border:1px solid var(--line);border-radius:6px;background:transparent;color:inherit}
button{cursor:pointer}button.primary{background:var(--accent);color:var(--ink);border-color:var(--accent)}button.danger{color:var(--warn);border-color:var(--warn)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.muted{color:var(--muted)}[hidden]{display:none!important}
#status{min-height:1.5em}.unread{font-weight:600}
</style>
</head>
<body>
<main>
<h1>Portfolio admin</h1>
<p id="status" role="status" aria-live="polite"></p>

<form id="login" hidden>
  <div class="row">
    <label for="pw">Password</label>
    <input id="pw" type="password" autocomplete="current-password" required maxlength="512">
  </div>
  <div class="cf-turnstile ts" data-sitekey="__SITEKEY__"></div>
  <button class="primary" type="submit">Sign in</button>
</form>

<div id="app" hidden>
  <div class="row">
    <label for="days">Range</label>
    <select id="days"><option value="1">Today</option><option value="7" selected>7 days</option><option value="30">30 days</option><option value="90">90 days</option></select>
    <button id="refresh">Refresh</button>
    <button id="logout">Sign out</button>
  </div>
  <section><h2>Overview</h2><div class="kpi" id="kpi"></div></section>
  <section><h2>Controls</h2>
    <div class="row" id="switches"></div>
    <p class="muted">Kill switch stops /v1/* in at most 60 s. Analytics off stops new visit rows. Usage today: <span id="usage"></span></p>
  </section>
  <section><h2>Visits per day</h2><div id="perDay"></div></section>
  <div class="grid">
    <section><h2>Countries</h2><div id="countries"></div></section>
    <section><h2>Referrers</h2><div id="referrers"></div></section>
    <section><h2>Pages</h2><div id="pages"></div></section>
    <section><h2>Browsers</h2><div id="browsers"></div></section>
    <section><h2>Operating systems</h2><div id="oses"></div></section>
    <section><h2>Devices</h2><div id="devices"></div></section>
  </div>
  <section><h2>Contact submissions</h2><div id="contacts"></div></section>
  <section><h2>Recent visits</h2><div id="recent"></div></section>
  <section><h2>Security events</h2><div id="events"></div><p><button class="danger" data-act="delete_events">Delete all events</button></p></section>
  <section><h2>Blocked IPs</h2>
    <form class="row" id="blockForm"><input id="blockIp" placeholder="IP address" required maxlength="45" aria-label="IP address"><input id="blockReason" placeholder="Reason" maxlength="200" aria-label="Reason"><button class="primary">Block</button></form>
    <div id="blocked"></div>
  </section>
  <section><h2>Data deletion</h2>
    <div class="row">
      <button class="danger" data-act="purge_ips">Delete all stored IPs now</button>
      <label for="before">Delete visits before</label><input id="before" type="date"><button class="danger" id="deleteBefore">Delete</button>
      <button class="danger" data-act="delete_all_visits">Delete all visits</button>
    </div>
  </section>
</div>
</main>
<script nonce="__NONCE__" src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
<script nonce="__NONCE__">
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
const when = (ts) => new Date(ts).toISOString().replace("T", " ").slice(0, 16);
const say = (t) => ($("status").textContent = t);

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (res.status === 401) { show(false); throw new Error("Signed out"); }
  if (!res.ok) throw new Error("Request failed: " + res.status);
  return res.status === 204 ? null : res.json();
}

function show(signedIn) { $("login").hidden = signedIn; $("app").hidden = !signedIn; }

function table(rows, cols) {
  if (!rows.length) return '<p class="muted">Nothing yet.</p>';
  return "<table><thead><tr>" + cols.map((c) => "<th>" + esc(c[0]) + "</th>").join("") + "</tr></thead><tbody>" +
    rows.map((r) => "<tr>" + cols.map((c) => c[1](r)).join("") + "</tr>").join("") + "</tbody></table>";
}
const td = (v, cls) => "<td" + (cls ? ' class="' + cls + '"' : "") + ">" + esc(v) + "</td>";
function bars(rows) {
  const max = Math.max(1, ...rows.map((r) => r.n));
  return table(rows, [["Value", (r) => td(r.k ?? "(none)")], ["Count", (r) => td(r.n)],
    ["", (r) => '<td><progress max="' + max + '" value="' + Number(r.n) + '"></progress></td>']]);
}

async function load() {
  say("Loading...");
  const d = await api("/admin/api/stats?days=" + $("days").value);
  const t = d.totals || {};
  $("kpi").innerHTML = [["Visits", t.visits], ["Unique visitors (est.)", t.uniques], ["Sessions", t.sessions],
    ["Unread messages", d.contacts.filter((c) => !c.read).length], ["Blocked IPs", d.blocked.length]]
    .map(([k, v]) => "<div><b>" + esc(v ?? 0) + "</b>" + esc(k) + "</div>").join("");
  const s = Object.fromEntries(d.settings.map((r) => [r.k, r.n]));
  const kill = s.kill || "off", analytics = s.analytics || "on";
  $("switches").innerHTML =
    '<button class="' + (kill === "on" ? "primary" : "danger") + '" data-set="kill" data-value="' + (kill === "on" ? "off" : "on") + '">' +
      (kill === "on" ? "Kill switch is ON - turn off" : "Turn kill switch on") + "</button>" +
    '<button data-set="analytics" data-value="' + (analytics === "on" ? "off" : "on") + '">' +
      (analytics === "on" ? "Analytics on - turn off" : "Analytics off - turn on") + "</button>";
  const u = Object.fromEntries(d.usage.map((r) => [r.k, r.n]));
  $("usage").textContent = "hits " + (u.hit || 0) + "/" + d.caps.hit + ", forms " + (u.form || 0) + "/" + d.caps.form +
    ", events " + (u.event || 0) + "/" + d.caps.event;
  $("perDay").innerHTML = table(d.perDay, [["Day", (r) => td(r.k)], ["Visits", (r) => td(r.n)], ["Uniques (est.)", (r) => td(r.u)]]);
  for (const k of ["countries", "referrers", "pages", "browsers", "oses", "devices"]) $(k).innerHTML = bars(d[k]);
  $("contacts").innerHTML = table(d.contacts, [
    ["When", (r) => td(when(r.ts), r.read ? "" : "unread")], ["From", (r) => td(r.name + " <" + r.email + ">")],
    ["Subject", (r) => td(r.subject)], ["Message", (r) => td(r.message, "msg")], ["IP", (r) => td(r.ip ?? "deleted")],
    ["", (r) => "<td>" + (r.read ? "" : '<button data-act="mark_read" data-id="' + r.id + '">Mark read</button> ') +
      '<button class="danger" data-act="delete_contact" data-id="' + r.id + '">Delete</button></td>']]);
  $("recent").innerHTML = table(d.recent, [["When", (r) => td(when(r.ts))], ["Page", (r) => td(r.page)],
    ["Referrer", (r) => td(r.referrer_host ?? "direct")], ["Place", (r) => td([r.country, r.region].filter(Boolean).join(", "))],
    ["Client", (r) => td(r.browser + " / " + r.os + " / " + r.device)], ["IP", (r) => td(r.ip ?? "deleted")],
    ["", (r) => r.ip ? '<td><button class="danger" data-block="' + esc(r.ip) + '">Block</button></td>' : "<td></td>"]]);
  $("events").innerHTML = table(d.events, [["When", (r) => td(when(r.ts))], ["Kind", (r) => td(r.kind)], ["Path", (r) => td(r.path)],
    ["Detail", (r) => td(r.detail)], ["IP", (r) => td(r.ip ?? "deleted")],
    ["", (r) => r.ip ? '<td><button class="danger" data-block="' + esc(r.ip) + '">Block</button></td>' : "<td></td>"]]);
  $("blocked").innerHTML = table(d.blocked, [["IP", (r) => td(r.ip)], ["Since", (r) => td(when(r.ts))], ["Reason", (r) => td(r.reason)],
    ["", (r) => '<td><button data-act="unblock" data-ip="' + esc(r.ip) + '">Unblock</button></td>']]);
  say("Updated " + new Date().toLocaleTimeString());
}

async function run(body, confirmText) {
  if (confirmText && !confirm(confirmText)) return;
  try { await api("/admin/api/action", body); await load(); } catch (e) { say(e.message); }
}

document.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.set) return run({ action: "set", key: b.dataset.set, value: b.dataset.value });
  if (b.dataset.block) return run({ action: "block", ip: b.dataset.block, reason: "from dashboard" }, "Block " + b.dataset.block + "?");
  const act = b.dataset.act;
  if (!act) return;
  if (act === "unblock") return run({ action: act, ip: b.dataset.ip });
  if (b.dataset.id) return run({ action: act, id: Number(b.dataset.id) }, act === "delete_contact" ? "Delete this message?" : "");
  run({ action: act }, "This cannot be undone. Continue?");
});

$("deleteBefore").addEventListener("click", () => {
  if ($("before").value) run({ action: "delete_visits_before", day: $("before").value }, "Delete visits before " + $("before").value + "?");
});
$("blockForm").addEventListener("submit", (e) => {
  e.preventDefault();
  run({ action: "block", ip: $("blockIp").value.trim(), reason: $("blockReason").value.trim() });
});
$("days").addEventListener("change", () => load().catch((e) => say(e.message)));
$("refresh").addEventListener("click", () => load().catch((e) => say(e.message)));
$("logout").addEventListener("click", async () => { await fetch("/admin/logout", { method: "POST" }); show(false); say("Signed out."); });

$("login").addEventListener("submit", async (e) => {
  e.preventDefault();
  const token = document.querySelector('[name="cf-turnstile-response"]')?.value || "";
  const res = await fetch("/admin/login", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: $("pw").value, token }) });
  $("pw").value = "";
  if (window.turnstile) turnstile.reset();
  if (res.status === 204) { show(true); load().catch((err) => say(err.message)); }
  else say(res.status === 429 ? "Too many attempts. Wait a minute." : "Sign in failed.");
});

// A valid cookie shows the dashboard, a 401 shows the login form.
load().then(() => show(true)).catch(() => { show(false); say(""); });
</script>
</body>
</html>`;
