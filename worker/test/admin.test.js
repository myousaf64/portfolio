import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { makeSession } from "../src/admin.js";
import { API, call, count, deny, fresh, turnstile } from "./helpers.js";

beforeEach(fresh);

const login = (password = env.ADMIN_PASSWORD, extra = {}) =>
  call("/admin/login", { body: { password, token: "XXXX.DUMMY.TOKEN.XXXX" }, headers: { origin: API }, ...extra });

const asAdmin = async (path, opts = {}) => {
  const cookie = `s=${await makeSession(env)}`;
  return call(path, { ...opts, headers: { origin: API, cookie, ...(opts.headers || {}) } });
};

describe("admin authentication", () => {
  it("serves the page with a strict CSP and no secret", async () => {
    const res = await call("/admin", { method: "GET" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const html = await res.text();
    expect(html).not.toContain(env.ADMIN_PASSWORD);
    expect(html).not.toContain(env.SESSION_SECRET);
  });

  it("rejects the API without a cookie", async () => {
    expect((await call("/admin/api/stats", { method: "GET" })).status).toBe(401);
  });

  it("rejects a wrong password and logs it", async () => {
    expect((await login("wrong-password")).status).toBe(401);
    expect(await count("security_events", "kind = 'login_fail'")).toBe(1);
  });

  it("rejects a login with a failed Turnstile check", async () => {
    turnstile(false);
    expect((await login()).status).toBe(400);
  });

  it("rejects a login from another origin", async () => {
    expect((await login(env.ADMIN_PASSWORD, { headers: { origin: "https://evil.example" } })).status).toBe(403);
  });

  it("rate limits logins", async () => {
    expect((await login(env.ADMIN_PASSWORD, { envOver: { RL_LOGIN: deny } })).status).toBe(429);
  });

  it("sets a locked-down cookie on a good login, and the cookie works", async () => {
    const res = await login();
    expect(res.status).toBe(204);
    const set = res.headers.get("set-cookie");
    for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/admin"]) expect(set).toContain(flag);
    const cookie = set.split(";")[0];
    expect((await call("/admin/api/stats", { method: "GET", headers: { cookie } })).status).toBe(200);
  });

  it("rejects a forged and an expired cookie", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const forged = `s=${exp}.${"A".repeat(43)}`;
    expect((await call("/admin/api/stats", { method: "GET", headers: { cookie: forged } })).status).toBe(401);
    const expired = `s=${await makeSession(env, Date.now() - 9 * 3600 * 1000)}`;
    expect((await call("/admin/api/stats", { method: "GET", headers: { cookie: expired } })).status).toBe(401);
  });

  it("refuses to sign in when the password secret is short or missing", async () => {
    expect((await login("x", { envOver: { ADMIN_PASSWORD: "" } })).status).toBe(503);
  });
});

describe("admin actions", () => {
  it("blocks a state change from another origin even with a valid cookie", async () => {
    const res = await asAdmin("/admin/api/action", { body: { action: "purge_ips" }, headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(403);
  });

  it("blocks and unblocks an IP", async () => {
    expect((await asAdmin("/admin/api/action", { body: { action: "block", ip: "198.51.100.9", reason: "test" } })).status).toBe(200);
    expect(await count("blocked_ips")).toBe(1);
    await asAdmin("/admin/api/action", { body: { action: "unblock", ip: "198.51.100.9" } });
    expect(await count("blocked_ips")).toBe(0);
  });

  it("rejects an invalid IP and an unknown action", async () => {
    expect((await asAdmin("/admin/api/action", { body: { action: "block", ip: "1.1.1.1; DROP" } })).status).toBe(400);
    expect((await asAdmin("/admin/api/action", { body: { action: "drop_db" } })).status).toBe(400);
  });

  it("turns the runtime kill switch on", async () => {
    await asAdmin("/admin/api/action", { body: { action: "set", key: "kill", value: "on" } });
    expect((await call("/v1/hit", { body: "{}" })).status).toBe(503);
  });

  it("returns stats", async () => {
    const res = await asAdmin("/admin/api/stats?days=30", { method: "GET" });
    const data = await res.json();
    expect(data.days).toBe(30);
    expect(data.totals.visits).toBe(0);
  });
});
