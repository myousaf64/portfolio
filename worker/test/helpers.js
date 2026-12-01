import { env } from "cloudflare:test";
import { vi } from "vitest";
import worker, { clearCaches } from "../src/index.js";

export const SITE = "https://myousaf64.github.io";
export const API = "https://api.test";
export const IP = "203.0.113.7";
export const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
export const SESSION = "123e4567-e89b-42d3-a456-426614174000";
export const deny = { limit: async () => ({ success: false }) };
export const allow = { limit: async () => ({ success: true }) };

// Every test starts with empty tables, empty caches, permissive limiters and a passing Turnstile.
export async function fresh() {
  clearCaches();
  vi.restoreAllMocks();
  await env.DB.batch(
    ["visits", "contacts", "security_events", "blocked_ips", "usage_daily", "settings"].map((t) =>
      env.DB.prepare(`DELETE FROM ${t}`),
    ),
  );
  turnstile(true);
}

export function turnstile(success) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ success }));
}

export function call(path, { method = "POST", body, headers = {}, envOver = {} } = {}) {
  const text = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  const h = { "cf-connecting-ip": IP, "user-agent": UA, origin: SITE, ...headers };
  if (text !== undefined && !("content-length" in headers)) h["content-length"] = String(new TextEncoder().encode(text).length);
  const request = new Request(API + path, { method, body: text, headers: h });
  return worker.fetch(request, { ...env, RL_HIT: allow, RL_FORM: allow, RL_LOGIN: allow, ...envOver });
}

export const count = async (table, where = "1") =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).first()).n;

export const validContact = () => ({
  name: "Ada Recruiter",
  email: "ada@example.com",
  subject: "Role in Abu Dhabi",
  message: "Hello, I would like to talk about a role.",
  website: "",
  t: 8000,
  token: "XXXX.DUMMY.TOKEN.XXXX",
});
