// SPDX-License-Identifier: MIT
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { mintKey, sha256Hex } from "../src/auth";
import { D1Storage } from "../src/storage/d1";

const adminHeaders = {
  Authorization: "Basic " + btoa("admin:test-admin-pw"),
  "Content-Type": "application/json",
};

describe("POST /admin/keys", () => {
  it("mints a key whose secret authenticates ingest", async () => {
    const res = await SELF.fetch("https://proof.test/admin/keys", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ label: "my classroom" }),
    });
    expect(res.status).toBe(201);
    const key = (await res.json()) as { id: string; secret: string; label: string; kind: string };
    expect(key.label).toBe("my classroom");
    expect(key.kind).toBe("ingest");
    expect(key.secret).toMatch(/^[0-9a-f]{64}$/);

    // Stored hashed, not in plaintext
    const stored = await new D1Storage(env.DB).findKey(key.id);
    expect(stored?.secretHash).toBe(await sha256Hex(key.secret));
    expect(stored?.secretHash).not.toBe(key.secret);

    // And it authenticates the ingest endpoint
    const ingest = await SELF.fetch("https://proof.test/xapi/statements", {
      method: "POST",
      headers: {
        Authorization: "Basic " + btoa(`${key.id}:${key.secret}`),
        "X-Experience-API-Version": "1.0.3",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        actor: { mbox: "mailto:dev@example.org" },
        verb: { id: "http://adlnet.gov/expapi/verbs/experienced" },
        object: { id: "https://example.org/act/page" },
      }),
    });
    expect(ingest.status).toBe(200);
  });

  it("mints read keys and rejects unknown key kinds", async () => {
    const read = await SELF.fetch("https://proof.test/admin/keys", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ label: "reader", kind: "read" }),
    });
    expect(read.status).toBe(201);
    expect(await read.json()).toMatchObject({ label: "reader", kind: "read" });

    const bad = await SELF.fetch("https://proof.test/admin/keys", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ label: "bad", kind: "banana" }),
    });
    expect(bad.status).toBe(400);
  });

  it("requires admin auth", async () => {
    const res = await SELF.fetch("https://proof.test/admin/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: "x" }),
    });
    expect(res.status).toBe(401);
  });

  it("400s on a missing label", async () => {
    const res = await SELF.fetch("https://proof.test/admin/keys", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });
});

describe("key restrictions", () => {
  it.each([
    ["activityScope", ["https://learn.example/course"]],
    ["activityScope", 7],
    ["allowedOrigin", { origin: "https://learn.example" }],
    ["allowedOrigin", false],
    ["activityScope", ""],
    ["allowedOrigin", "  "],
  ])("refuses a %s that is not text or is blank instead of minting an open key", async (field, value) => {
    const res = await SELF.fetch("https://proof.test/admin/keys", {
      method: "POST",
      headers: { ...adminHeaders, "CF-Connecting-IP": "192.0.2.50" },
      body: JSON.stringify({ label: `restricted by ${field}`, [field]: value }),
    });
    expect(res.status).toBe(400);
    const stored = await env.DB.prepare("SELECT COUNT(*) AS n FROM keys WHERE label = ?")
      .bind(`restricted by ${field}`).first<{ n: number }>();
    expect(stored?.n).toBe(0);
  });

  it.each([
    ["identityMode", "name"],
    ["identityMode", 7],
    ["dailyLimit", "5000"],
  ])("refuses an invalid %s instead of replacing it with the default", async (field, value) => {
    const label = `invalid ${field} ${value}`;
    const res = await SELF.fetch("https://proof.test/admin/keys", {
      method: "POST",
      headers: { ...adminHeaders, "CF-Connecting-IP": "192.0.2.52" },
      body: JSON.stringify({ label, activityScope: "https://learn.example/named", [field]: value }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(field);
    const stored = await env.DB.prepare("SELECT COUNT(*) AS n FROM keys WHERE label = ?")
      .bind(label).first<{ n: number }>();
    expect(stored?.n).toBe(0);
  });

  it.each([
    [{}, { identityMode: "anonymous", dailyLimit: 10000 }],
    [{ identityMode: null, dailyLimit: null }, { identityMode: "anonymous", dailyLimit: 10000 }],
    [{ identityMode: "named", dailyLimit: 5000 }, { identityMode: "named", dailyLimit: 5000 }],
    [{ identityMode: "token" }, { identityMode: "token", dailyLimit: 10000 }],
  ])("mints a key from %j", async (input, expected) => {
    const res = await SELF.fetch("https://proof.test/admin/keys", {
      method: "POST",
      headers: { ...adminHeaders, "CF-Connecting-IP": "192.0.2.53" },
      body: JSON.stringify({ label: "valid settings", ...input }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject(expected);
  });

  it("still mints an open key when both restrictions are null", async () => {
    const res = await SELF.fetch("https://proof.test/admin/keys", {
      method: "POST",
      headers: { ...adminHeaders, "CF-Connecting-IP": "192.0.2.51" },
      body: JSON.stringify({ label: "open", activityScope: null, allowedOrigin: null }),
    });
    expect(res.status).toBe(201);
  });
});

describe("admin password attempts", { timeout: 30_000 }, () => {
  const attempt = (path: string, ip: string, password: string) =>
    SELF.fetch(`https://proof.test${path}`, {
      headers: { Authorization: "Basic " + btoa(`admin:${password}`), "CF-Connecting-IP": ip },
    });

  const guessUntilLimited = async (path: string, ip: (i: number) => string) => {
    for (let i = 0; i <= 120; i++) {
      const { status } = await attempt(path, ip(i), `guess-${i}`);
      if (status === 429) return i;
      expect(status).toBe(401);
    }
    throw new Error("never limited");
  };

  it.each([
    ["/dashboard", "192.0.2.1"],
    ["/dashboard/keys", "192.0.2.2"],
    ["/api/activities", "192.0.2.3"],
  ])("stops at 60 a minute on %s, even for the right password", async (path, ip) => {
    expect(await guessUntilLimited(path, () => ip)).toBeGreaterThanOrEqual(60);
    expect((await attempt(path, ip, "test-admin-pw")).status).toBe(429);
    expect((await attempt(path, "192.0.2.4", "test-admin-pw")).status).toBe(200);
  });

  it("counts one IPv6 network as one address", async () => {
    await guessUntilLimited("/api/activities", (i) => `2001:db8:0:1::${i.toString(16)}`);
    expect((await attempt("/api/activities", "2001:db8:0:1:ffff::1", "guess")).status).toBe(429);
    expect((await attempt("/api/activities", "2001:db8:0:2::1", "guess")).status).toBe(401);
  });

  it("leaves read keys out of the count", async () => {
    const key = await mintKey(env.DB, "busy reader", "read");
    const headers = { Authorization: `Bearer ${key.id}:${key.secret}`, "CF-Connecting-IP": "192.0.2.5" };
    const codes = new Set<number>();
    for (let i = 0; i < 65; i++) codes.add((await SELF.fetch("https://proof.test/api/activities", { headers })).status);
    expect(codes).toEqual(new Set([200]));
  });
});

describe("rate limiting", () => {
  it("429s after the per-key limit within a minute", async () => {
    const { rateLimit, resetRateLimiter } = await import("../src/ratelimit");
    const { Hono } = await import("hono");
    resetRateLimiter();
    const app = new Hono<{ Variables: { keyId: string } }>();
    app.use("*", async (c, next) => {
      c.set("keyId", "k1");
      await next();
    });
    app.get("/x", rateLimit(3), (c) => c.json({ ok: true }));
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await app.request("/x")).status);
    expect(codes).toEqual([200, 200, 200, 429, 429]);
  });
});

describe("admin requests from another website", () => {
  it.each([
    ["POST", "/admin/keys"],
    ["POST", "/admin/keys/some-key/revoke"],
    ["DELETE", "/admin/learners/some-learner"],
  ])("refuses %s %s", async (method, path) => {
    for (const origin of ["https://evil.example", "null"]) {
      const res = await SELF.fetch(`https://proof.test${path}`, {
        method,
        headers: { ...adminHeaders, Origin: origin },
        body: method === "POST" ? JSON.stringify({ label: "forged" }) : undefined,
      });
      expect(res.status).toBe(403);
    }
  });
});
