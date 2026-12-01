import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker, { purge } from "../src/index.js";
import { API, call, count, deny, fresh, IP, SESSION, SITE, turnstile, validContact } from "./helpers.js";

beforeEach(fresh);

describe("contact form", () => {
  it("stores a valid submission", async () => {
    const res = await call("/v1/contact", { body: validContact() });
    expect(res.status).toBe(201);
    expect(res.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(await count("contacts")).toBe(1);
  });

  it("rejects a failed Turnstile check", async () => {
    turnstile(false);
    const res = await call("/v1/contact", { body: validContact() });
    expect(res.status).toBe(400);
    expect(await count("contacts")).toBe(0);
  });

  it("accepts but drops a honeypot hit", async () => {
    const res = await call("/v1/contact", { body: { ...validContact(), website: "http://spam" } });
    expect(res.status).toBe(201);
    expect(await count("contacts")).toBe(0);
  });

  it("drops a submission sent faster than a human types", async () => {
    await call("/v1/contact", { body: { ...validContact(), t: 200 } });
    expect(await count("contacts")).toBe(0);
  });

  it("rejects unknown fields", async () => {
    const res = await call("/v1/contact", { body: { ...validContact(), admin: true } });
    expect(res.status).toBe(400);
  });

  it("rejects a bad email and a short message", async () => {
    expect((await call("/v1/contact", { body: { ...validContact(), email: "nope" } })).status).toBe(400);
    expect((await call("/v1/contact", { body: { ...validContact(), message: "hi" } })).status).toBe(400);
  });

  it("rejects an oversized payload before reading it", async () => {
    const res = await call("/v1/contact", { body: { ...validContact(), message: "x".repeat(9000) } });
    expect(res.status).toBe(413);
  });

  it("rejects a streamed body without a length", async () => {
    const stream = new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode("{}")), c.close()) });
    const req = new Request(API + "/v1/contact", { method: "POST", body: stream, headers: { origin: SITE } });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(411);
  });

  it("stores an injection attempt as plain text", async () => {
    const evil = "'); DROP TABLE contacts; --";
    const res = await call("/v1/contact", { body: { ...validContact(), subject: evil } });
    expect(res.status).toBe(201);
    const row = await env.DB.prepare("SELECT subject FROM contacts").first();
    expect(row.subject).toBe(evil);
  });

  it("returns 429 when the form limit is reached", async () => {
    const res = await call("/v1/contact", { body: validContact(), envOver: { RL_FORM: deny } });
    expect(res.status).toBe(429);
    expect(await count("security_events", "kind = 'rate_limit'")).toBe(1);
  });

  it("returns 503 over the daily form cap", async () => {
    const res = await call("/v1/contact", { body: validContact(), envOver: { DAILY_FORM_CAP: "0" } });
    expect(res.status).toBe(503);
    expect(await count("contacts")).toBe(0);
  });
});

describe("visit tracking", () => {
  const hit = (over = {}) => ({ p: "/portfolio/", r: "https://www.linkedin.com/feed/", s: SESSION, ...over });

  it("records a visit with derived fields", async () => {
    const res = await call("/v1/hit", { body: hit() });
    expect(res.status).toBe(204);
    const row = await env.DB.prepare("SELECT * FROM visits").first();
    expect(row).toMatchObject({ page: "/portfolio/", referrer_host: "www.linkedin.com", browser: "Chrome", os: "Windows", device: "desktop", ip: IP });
    expect(row.visitor_hash).toMatch(/^[0-9a-f]{32}$/);
  });

  it("ignores bots", async () => {
    await call("/v1/hit", { body: hit(), headers: { "user-agent": "Googlebot/2.1" } });
    expect(await count("visits")).toBe(0);
  });

  it("rejects a bad page path and a bad session id", async () => {
    expect((await call("/v1/hit", { body: hit({ p: "javascript:alert(1)" }) })).status).toBe(400);
    expect((await call("/v1/hit", { body: hit({ s: "x" }) })).status).toBe(400);
  });

  it("stops writing at the daily cap", async () => {
    const res = await call("/v1/hit", { body: hit(), envOver: { DAILY_HIT_CAP: "0" } });
    expect(res.status).toBe(204);
    expect(await count("visits")).toBe(0);
  });

  it("stops writing when analytics is off", async () => {
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('analytics', 'off')").run();
    await call("/v1/hit", { body: hit() });
    expect(await count("visits")).toBe(0);
  });

  it("returns 429 when the hit limit is reached", async () => {
    expect((await call("/v1/hit", { body: hit(), envOver: { RL_HIT: deny } })).status).toBe(429);
  });
});

describe("api security", () => {
  it("rejects an unknown origin", async () => {
    const res = await call("/v1/contact", { body: validContact(), headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("answers the preflight for an allowed origin only", async () => {
    const ok = await call("/v1/contact", { method: "OPTIONS" });
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe(SITE);
    expect((await call("/v1/contact", { method: "OPTIONS", headers: { origin: "https://evil.example" } })).status).toBe(403);
  });

  it("blocks a listed IP", async () => {
    await env.DB.prepare("INSERT INTO blocked_ips (ip, ts) VALUES (?, 0)").bind(IP).run();
    expect((await call("/v1/contact", { body: validContact() })).status).toBe(403);
  });

  it("returns 404 for routes and methods not on the list", async () => {
    expect((await call("/v1/secret", { body: "{}" })).status).toBe(404);
    expect((await call("/v1/contact", { method: "GET" })).status).toBe(404);
    expect((await call("/admin/api/stats", { method: "DELETE" })).status).toBe(404);
  });

  it("rejects malformed JSON", async () => {
    expect((await call("/v1/contact", { body: "{not json" })).status).toBe(400);
    expect((await call("/v1/contact", { body: "[1,2]" })).status).toBe(400);
  });

  it("config kill switch stops everything", async () => {
    expect((await call("/v1/contact", { body: validContact(), envOver: { KILL_SWITCH: "on" } })).status).toBe(503);
    expect((await call("/admin", { method: "GET", envOver: { KILL_SWITCH: "on" } })).status).toBe(503);
  });

  it("runtime kill switch stops the public API", async () => {
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('kill', 'on')").run();
    expect((await call("/v1/contact", { body: validContact() })).status).toBe(503);
    expect(await count("contacts")).toBe(0);
  });

  it("samples security events: one per IP and kind per minute", async () => {
    for (let i = 0; i < 5; i++) await call("/v1/hit", { body: "{}", headers: { origin: "https://evil.example" } });
    expect(await count("security_events")).toBe(1);
  });
});

describe("retention job", () => {
  it("deletes raw IPs older than 7 days and keeps the anonymous row", async () => {
    const now = Date.now();
    const old = now - 8 * 86_400_000;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO visits (ts, day, page, ip) VALUES (?, '2000-01-01', '/', '1.1.1.1')").bind(old),
      env.DB.prepare("INSERT INTO visits (ts, day, page, ip) VALUES (?, '2000-01-01', '/', '2.2.2.2')").bind(now),
      env.DB.prepare("INSERT INTO contacts (ts, name, email, subject, message, ip) VALUES (?, 'a', 'a@b.co', 's', 'm', '1.1.1.1')").bind(old),
    ]);
    await purge(env, now);
    expect(await count("visits")).toBe(2);
    expect(await count("visits", "ip IS NOT NULL")).toBe(1);
    expect(await count("contacts", "ip IS NULL")).toBe(1);
  });

  it("deletes anonymous visits past the long retention", async () => {
    const now = Date.now();
    await env.DB.prepare("INSERT INTO visits (ts, day, page) VALUES (?, '2000-01-01', '/')").bind(now - 400 * 86_400_000).run();
    await purge(env, now);
    expect(await count("visits")).toBe(0);
  });
});
