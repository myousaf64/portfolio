// index.js - portfolio API. Public routes /v1/*, admin routes in admin.js.
// Every guard runs before the database, cheapest first. See README "Backend".

import { adminRoute } from "./admin.js";

const DAY_MS = 86_400_000;
const CACHE_MS = 60_000; // per-isolate cache for settings and blocklist lookups
const LIMITS = { "/v1/hit": 1024, "/v1/contact": 8192, "/admin/login": 2048, "/admin/api/action": 2048 };

const ROUTES = new Set([
  "POST /v1/hit",
  "POST /v1/contact",
  "OPTIONS /v1/hit",
  "OPTIONS /v1/contact",
  "GET /admin",
  "POST /admin/login",
  "POST /admin/logout",
  "GET /admin/api/stats",
  "POST /admin/api/action",
]);

// ---------- per-isolate caches ----------

let settingsCache = { at: 0, kill: "off", analytics: "on" };
const blockCache = new Map(); // ip -> { at, blocked }
const eventSeen = new Map(); // `${ip}:${kind}` -> ts, samples security events
const memLimits = new Map(); // fallback rate limiter when a binding is missing

export function clearCaches() {
  settingsCache = { at: 0, kill: "off", analytics: "on" };
  blockCache.clear();
  eventSeen.clear();
  memLimits.clear();
}

export async function getSettings(env) {
  if (Date.now() - settingsCache.at < CACHE_MS) return settingsCache;
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all();
  const next = { at: Date.now(), kill: "off", analytics: "on" };
  for (const row of results) if (row.key in next) next[row.key] = row.value;
  settingsCache = next;
  return next;
}

async function isBlocked(env, ip) {
  const hit = blockCache.get(ip);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.blocked;
  const row = await env.DB.prepare("SELECT 1 FROM blocked_ips WHERE ip = ?").bind(ip).first();
  if (blockCache.size > 5000) blockCache.clear(); // ponytail: crude cap, an LRU if it ever matters
  blockCache.set(ip, { at: Date.now(), blocked: !!row });
  return !!row;
}

// ---------- shared helpers ----------

export const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

export function json(body, status = 200, headers = {}) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

export function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || "0.0.0.0";
}

// True when the caller is over the limit. Uses the Workers rate limit binding.
export async function limited(binding, key, max = 5) {
  if (binding) return !(await binding.limit({ key })).success;
  // ponytail: per-isolate fallback for a missing binding. Weaker: each isolate counts alone.
  const minute = Math.floor(Date.now() / 60_000);
  const k = `${key}:${minute}`;
  const n = (memLimits.get(k) || 0) + 1;
  if (memLimits.size > 5000) memLimits.clear();
  memLimits.set(k, n);
  return n > max;
}

// Add 1 to today's counter for a bucket and return the new value. One write.
export async function bump(env, bucket) {
  const row = await env.DB.prepare(
    "INSERT INTO usage_daily (day, bucket, n) VALUES (?, ?, 1) " +
      "ON CONFLICT (day, bucket) DO UPDATE SET n = n + 1 RETURNING n",
  )
    .bind(today(), bucket)
    .first();
  return row.n;
}

// Log a security event. At most one per IP and kind per minute, and capped per day,
// so an attack cannot spend the write budget through this log.
export async function logEvent(env, ip, kind, path, detail = "") {
  const k = `${ip}:${kind}`;
  const last = eventSeen.get(k) || 0;
  if (Date.now() - last < 60_000) return;
  if (eventSeen.size > 5000) eventSeen.clear();
  eventSeen.set(k, Date.now());
  try {
    if ((await bump(env, "event")) > Number(env.DAILY_EVENT_CAP)) return;
    await env.DB.prepare("INSERT INTO security_events (ts, ip, kind, path, detail) VALUES (?, ?, ?, ?, ?)")
      .bind(Date.now(), ip, kind, path, String(detail).slice(0, 200))
      .run();
  } catch {
    // Logging must never take a request down.
  }
}

// Read the body as JSON, bounded. Returns null on any problem.
export async function readJson(request, max) {
  const text = await request.text();
  if (text.length > max) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// Keys must be a subset of `allowed`. Rejects extra fields outright.
export function onlyKeys(obj, allowed) {
  return Object.keys(obj).every((k) => allowed.includes(k));
}

export function str(v, min, max) {
  if (typeof v !== "string") return null;
  // Drop control characters except tab and newline, then trim.
  const s = v.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "").trim();
  return s.length >= min && s.length <= max ? s : null;
}

export async function verifyTurnstile(env, token, ip) {
  if (typeof token !== "string" || token.length < 1 || token.length > 2048) return false;
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json();
    return data.success === true;
  } catch {
    return false; // fail closed, no retry
  }
}

// ---------- user agent, no library ----------

const BOT = /bot|crawl|spider|slurp|headless|lighthouse|preview|curl|wget|python|httpclient/i;

export function parseUa(ua) {
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : "Other";
  const os = /Windows/.test(ua)
    ? "Windows"
    : /iPhone|iPad|iPod/.test(ua)
      ? "iOS"
      : /Android/.test(ua)
        ? "Android"
        : /Mac OS X/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : "Other";
  const device = /iPad|Tablet/.test(ua) ? "tablet" : /Mobi|iPhone|Android/.test(ua) ? "mobile" : "desktop";
  return { browser, os, device };
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- public routes ----------

const PAGE = /^\/[A-Za-z0-9/._-]{0,200}$/;
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function hit(request, env, ip) {
  if (await limited(env.RL_HIT, ip, 30)) {
    await logEvent(env, ip, "rate_limit", "/v1/hit");
    return json({ error: "rate_limited" }, 429);
  }
  const body = await readJson(request, LIMITS["/v1/hit"]);
  if (!body || !onlyKeys(body, ["p", "r", "s"])) return json({ error: "bad_request" }, 400);
  const page = typeof body.p === "string" && PAGE.test(body.p) ? body.p : null;
  const session = typeof body.s === "string" && SESSION.test(body.s) ? body.s : null;
  if (!page || !session) return json({ error: "bad_request" }, 400);
  let referrer = null;
  if (body.r !== undefined && body.r !== "") {
    const r = str(body.r, 1, 500);
    try {
      referrer = r ? new URL(r).hostname.slice(0, 100) : null;
    } catch {
      referrer = null;
    }
  }

  const ua = (request.headers.get("user-agent") || "").slice(0, 400);
  if (!ua || BOT.test(ua)) return json(null, 204); // bots do not count

  const settings = await getSettings(env);
  if (settings.analytics !== "on") return json(null, 204);
  if ((await bump(env, "hit")) > Number(env.DAILY_HIT_CAP)) return json(null, 204);

  const now = Date.now();
  const day = today(now);
  const { browser, os, device } = parseUa(ua);
  const cf = request.cf || {};
  const visitorHash = (await sha256Hex(`${env.IP_HASH_SALT}|${day}|${ip}|${ua}`)).slice(0, 32);
  await env.DB.prepare(
    "INSERT INTO visits (ts, day, page, referrer_host, country, region, browser, os, device, session_id, visitor_hash, ip) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(now, day, page, referrer, cf.country || null, cf.region || null, browser, os, device, session, visitorHash, ip)
    .run();
  return json(null, 204);
}

const EMAIL = /^[^\s@<>()",;:]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}$/;

async function contact(request, env, ip) {
  if (await limited(env.RL_FORM, ip, 3)) {
    await logEvent(env, ip, "rate_limit", "/v1/contact");
    return json({ error: "rate_limited" }, 429);
  }
  const body = await readJson(request, LIMITS["/v1/contact"]);
  const keys = ["name", "email", "subject", "message", "website", "t", "token"];
  if (!body || !onlyKeys(body, keys)) return json({ error: "bad_request" }, 400);

  // Honeypot or too fast: answer as if it worked, store nothing.
  if (body.website || typeof body.t !== "number" || body.t < 3000) {
    await logEvent(env, ip, "spam", "/v1/contact", body.website ? "honeypot" : "too_fast");
    return json({ ok: true }, 201);
  }

  const name = str(body.name, 1, 100);
  const email = str(body.email, 3, 254);
  const subject = str(body.subject, 1, 150);
  const message = str(body.message, 10, 4000);
  if (!name || !email || !EMAIL.test(email) || !subject || !message) {
    return json({ error: "invalid_fields" }, 400);
  }
  if (!(await verifyTurnstile(env, body.token, ip))) {
    await logEvent(env, ip, "turnstile_fail", "/v1/contact");
    return json({ error: "verification_failed" }, 400);
  }
  if ((await bump(env, "form")) > Number(env.DAILY_FORM_CAP)) return json({ error: "unavailable" }, 503);

  await env.DB.prepare("INSERT INTO contacts (ts, name, email, subject, message, ip) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(Date.now(), name, email, subject, message, ip)
    .run();
  return json({ ok: true }, 201);
}

// ---------- entry ----------

function corsHeaders(origin) {
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  // 1. Emergency kill switch from config. Needs no database.
  if (env.KILL_SWITCH === "on") return json({ error: "unavailable" }, 503);

  // 2. Route allowlist. Unknown routes never touch the database.
  if (!ROUTES.has(`${request.method} ${path}`)) return json({ error: "not_found" }, 404);

  // 3. Size, before the body is read.
  if (request.method === "POST") {
    const len = request.headers.get("content-length");
    if (len === null) return json({ error: "length_required" }, 411);
    if (Number(len) > (LIMITS[path] || 0)) return json({ error: "too_large" }, 413);
  }

  const ip = clientIp(request);
  const isPublic = path.startsWith("/v1/");

  // 4. CORS. Public routes accept only the exact listed origins.
  let cors = {};
  if (isPublic) {
    const origin = request.headers.get("origin") || "";
    const allowed = String(env.ALLOWED_ORIGINS).split(",").map((s) => s.trim());
    if (!allowed.includes(origin)) {
      await logEvent(env, ip, "bad_origin", path, origin);
      return json({ error: "forbidden" }, 403);
    }
    cors = corsHeaders(origin);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  }

  // 5. Runtime kill switch, set from /admin. Admin routes stay up so it can be turned off.
  if (isPublic && (await getSettings(env)).kill === "on") return json({ error: "unavailable" }, 503, cors);

  // 6. Blocklist.
  if (await isBlocked(env, ip)) return json({ error: "forbidden" }, 403, cors);

  let res;
  if (path === "/v1/hit") res = await hit(request, env, ip);
  else if (path === "/v1/contact") res = await contact(request, env, ip);
  else res = await adminRoute(request, env, ip, path);

  for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
  return res;
}

// Delete raw IPs after the retention window and prune old rows. Runs once a day.
export async function purge(env, now = Date.now()) {
  const ipCutoff = now - Number(env.IP_RETENTION_DAYS) * DAY_MS;
  const anonCutoff = now - Number(env.ANON_RETENTION_DAYS) * DAY_MS;
  const shortCutoff = now - 30 * DAY_MS;
  await env.DB.batch([
    env.DB.prepare("UPDATE visits SET ip = NULL WHERE ip IS NOT NULL AND ts < ?").bind(ipCutoff),
    env.DB.prepare("UPDATE contacts SET ip = NULL WHERE ip IS NOT NULL AND ts < ?").bind(ipCutoff),
    env.DB.prepare("UPDATE security_events SET ip = NULL WHERE ip IS NOT NULL AND ts < ?").bind(ipCutoff),
    env.DB.prepare("DELETE FROM visits WHERE ts < ?").bind(anonCutoff),
    env.DB.prepare("DELETE FROM security_events WHERE ts < ?").bind(shortCutoff),
    env.DB.prepare("DELETE FROM usage_daily WHERE day < ?").bind(today(shortCutoff)),
  ]);
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (err) {
      // D1 over its free quota lands here: the request fails, nothing is billed.
      console.error(err);
      return json({ error: "unavailable" }, 503);
    }
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(purge(env));
  },
};
