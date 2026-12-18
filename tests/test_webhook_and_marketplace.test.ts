import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { computeGitHubSignature, createGitHubAppJwt, verifyGitHubSignature } from "../src/crypto.js";
import { getEntitlement, recordWebhookDelivery } from "../src/db.js";
import { createApp } from "../src/index.js";
import type { Env } from "../src/types.js";
import { createTestD1, type MockD1Database } from "./helpers/mock_d1.js";

const WEBHOOK_SECRET = "whsec_test_secret_12345";

function makeExecutionCtx(): {
  ctx: ExecutionContext;
  waitForAll: () => Promise<void>;
  scheduledCount: () => number;
} {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
    props: {}
  } as unknown as ExecutionContext;
  return {
    ctx,
    waitForAll: async () => {
      await Promise.all(pending);
    },
    scheduledCount: () => pending.length
  };
}

function makeEnv(db: D1Database, privateKeyPem = "unused"): Env {
  return {
    DB: db,
    GITHUB_APP_ID: "98765",
    GITHUB_PRIVATE_KEY: privateKeyPem,
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    MONTHLY_LLM_BUDGET_USD: "10.0"
  };
}

describe("Webhook security, JWT crypto, D1 mock & Marketplace entitlements", () => {
  const openDbs: MockD1Database[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  it("verifies HMAC-SHA256 over exact raw body before JSON parsing", async () => {
    const db = createTestD1();
    openDbs.push(db);
    const app = createApp();
    const env = makeEnv(db);

    const malformedRaw = "{ this is not valid json !! ";
    const badReq = new Request("https://bot.example/webhooks/github", {
      method: "POST",
      headers: {
        "X-GitHub-Event": "ping",
        "X-GitHub-Delivery": "deliv-1",
        "X-Hub-Signature-256": "sha256=" + "0".repeat(64)
      },
      body: malformedRaw
    });
    const { ctx } = makeExecutionCtx();
    const badRes = await app.fetch(badReq, env, ctx);
    // Must fail with 401 signature error BEFORE attempting JSON.parse (which would be 400).
    expect(badRes.status).toBe(401);

    // Valid signature on pretty-printed JSON must succeed even with whitespace preserved.
    const prettyBody = JSON.stringify({ zen: "Keep it logically awesome." }, null, 2);
    const sig = await computeGitHubSignature(prettyBody, WEBHOOK_SECRET);
    expect(await verifyGitHubSignature(prettyBody, sig, WEBHOOK_SECRET)).toBe(true);
    expect(await verifyGitHubSignature(prettyBody + " ", sig, WEBHOOK_SECRET)).toBe(false);

    const okReq = new Request("https://bot.example/webhooks/github", {
      method: "POST",
      headers: {
        "X-GitHub-Event": "ping",
        "X-GitHub-Delivery": "deliv-ping-1",
        "X-Hub-Signature-256": sig
      },
      body: prettyBody
    });
    const okRes = await app.fetch(okReq, env, ctx);
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, event: "ping" });
  });

  it("returns 200 on GET /health and deduplicates X-GitHub-Delivery", async () => {
    const db = createTestD1();
    openDbs.push(db);
    const app = createApp();
    const env = makeEnv(db);
    const { ctx } = makeExecutionCtx();

    const healthRes = await app.fetch(new Request("https://bot.example/health"), env, ctx);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true, service: "p2-dep-risk-bot" });

    expect(await recordWebhookDelivery(db, "dedup-1")).toBe(true);
    expect(await recordWebhookDelivery(db, "dedup-1")).toBe(false);

    const body = JSON.stringify({ zen: "Design for failure." });
    const sig = await computeGitHubSignature(body, WEBHOOK_SECRET);

    const firstRes = await app.fetch(
      new Request("https://bot.example/webhooks/github", {
        method: "POST",
        headers: {
          "X-GitHub-Event": "ping",
          "X-GitHub-Delivery": "deliv-dup-http",
          "X-Hub-Signature-256": sig
        },
        body
      }),
      env,
      ctx
    );
    expect(firstRes.status).toBe(200);
    expect(await firstRes.json()).toEqual({ ok: true, event: "ping" });

    const secondRes = await app.fetch(
      new Request("https://bot.example/webhooks/github", {
        method: "POST",
        headers: {
          "X-GitHub-Event": "ping",
          "X-GitHub-Delivery": "deliv-dup-http",
          "X-Hub-Signature-256": sig
        },
        body
      }),
      env,
      ctx
    );
    expect(secondRes.status).toBe(200);
    expect(await secondRes.json()).toEqual({
      ok: true,
      duplicate: true,
      delivery_id: "deliv-dup-http"
    });
  });

  it("generates valid RS256 GitHub App JWTs from PKCS#8 and PKCS#1 keys using Web Crypto", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pkcs8Pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pkcs1Pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const spkiDer = publicKey.export({ type: "spki", format: "der" });

    const verifyKey = await crypto.subtle.importKey(
      "spki",
      new Uint8Array(spkiDer),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );

    for (const pem of [pkcs8Pem, pkcs1Pem]) {
      const jwt = await createGitHubAppJwt("424242", pem, 1_766_060_000);
      const parts = jwt.split(".");
      expect(parts).toHaveLength(3);
      const [hdr, pay, sig] = parts as [string, string, string];
      const payloadJson = JSON.parse(Buffer.from(pay, "base64url").toString("utf8")) as {
        iss: string;
        iat: number;
        exp: number;
      };
      expect(payloadJson.iss).toBe("424242");
      expect(payloadJson.exp - payloadJson.iat).toBeLessThanOrEqual(600);

      const sigBytes = Buffer.from(sig, "base64url");
      const ok = await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        verifyKey,
        sigBytes,
        new TextEncoder().encode(`${hdr}.${pay}`)
      );
      expect(ok).toBe(true);
    }
  });

  it("handles all marketplace_purchase actions and enforces entitlement states in D1", async () => {
    const db = createTestD1();
    openDbs.push(db);
    const app = createApp();
    const env = makeEnv(db);
    const { ctx } = makeExecutionCtx();

    const sendMarketplaceEvent = async (
      deliveryId: string,
      action: string,
      planId: number,
      planName: string,
      prevPlan?: { id: number; name: string }
    ) => {
      const payload = {
        action,
        effective_date: "2026-12-31T00:00:00Z",
        marketplace_purchase: {
          account: { id: 777, login: "acme-corp", type: "Organization" },
          plan: { id: planId, name: planName }
        },
        ...(prevPlan
          ? {
              previous_marketplace_purchase: {
                account: { id: 777, login: "acme-corp", type: "Organization" },
                plan: prevPlan
              }
            }
          : {})
      };
      const raw = JSON.stringify(payload);
      const sig = await computeGitHubSignature(raw, WEBHOOK_SECRET);
      return app.fetch(
        new Request("https://bot.example/webhooks/github", {
          method: "POST",
          headers: {
            "X-GitHub-Event": "marketplace_purchase",
            "X-GitHub-Delivery": deliveryId,
            "X-Hub-Signature-256": sig
          },
          body: raw
        }),
        env,
        ctx
      );
    };

    const r1 = await sendMarketplaceEvent("mp-1", "purchased", 10, "Pro");
    expect(r1.status).toBe(200);
    let ent = await getEntitlement(db, 777);
    expect(ent.active).toBe(true);
    expect(ent.is_paid).toBe(true);
    expect(ent.status).toBe("active");
    expect(ent.plan_name).toBe("Pro");

    const r2 = await sendMarketplaceEvent("mp-2", "changed", 20, "Enterprise");
    expect(r2.status).toBe(200);
    ent = await getEntitlement(db, 777);
    expect(ent.active).toBe(true);
    expect(ent.plan_id).toBe(20);
    expect(ent.plan_name).toBe("Enterprise");

    const r3 = await sendMarketplaceEvent("mp-3", "pending_change", 1, "Free", {
      id: 20,
      name: "Enterprise"
    });
    expect(r3.status).toBe(200);
    ent = await getEntitlement(db, 777);
    expect(ent.status).toBe("pending_change");
    expect(ent.active).toBe(true);
    expect(ent.plan_name).toBe("Enterprise");

    const r4 = await sendMarketplaceEvent("mp-4", "pending_change_cancelled", 20, "Enterprise");
    expect(r4.status).toBe(200);
    ent = await getEntitlement(db, 777);
    expect(ent.status).toBe("active");
    expect(ent.active).toBe(true);

    const r5 = await sendMarketplaceEvent("mp-5", "cancelled", 20, "Enterprise");
    expect(r5.status).toBe(200);
    ent = await getEntitlement(db, 777);
    expect(ent.status).toBe("cancelled");
    expect(ent.active).toBe(false);
    expect(ent.is_paid).toBe(false);
    expect(db.sessionConstraints.every((c) => c === "first-primary")).toBe(true);
  });

  it("returns 202 immediately and schedules waitUntil for dependency bots while skipping human PRs", async () => {
    const db = createTestD1();
    openDbs.push(db);
    const mockFetch: typeof fetch = async () => new Response("{}", { status: 404 });
    const app = createApp({ fetchFn: mockFetch });
    const env = makeEnv(db);

    const humanBody = JSON.stringify({
      action: "opened",
      pull_request: {
        number: 5,
        state: "open",
        title: "feat: add readme",
        user: { login: "alice", type: "User" },
        head: { sha: "aaaaaaa", ref: "feat/readme" },
        base: { sha: "bbbbbbb", ref: "main" }
      },
      repository: {
        name: "app",
        full_name: "acme/app",
        private: false,
        owner: { id: 1, login: "acme" }
      },
      installation: { id: 10 }
    });
    const humanSig = await computeGitHubSignature(humanBody, WEBHOOK_SECRET);
    const humanExec = makeExecutionCtx();
    const humanRes = await app.fetch(
      new Request("https://bot.example/webhooks/github", {
        method: "POST",
        headers: {
          "X-GitHub-Event": "pull_request",
          "X-GitHub-Delivery": "pr-human-1",
          "X-Hub-Signature-256": humanSig
        },
        body: humanBody
      }),
      env,
      humanExec.ctx
    );
    expect(humanRes.status).toBe(200);
    expect(humanExec.scheduledCount()).toBe(0);

    const botBody = JSON.stringify({
      action: "opened",
      pull_request: {
        number: 6,
        state: "open",
        title: "Bump lodash from 4.17.20 to 4.17.21",
        user: { login: "dependabot[bot]", type: "Bot" },
        head: { sha: "ccccccc", ref: "dependabot/npm_and_yarn/lodash-4.17.21" },
        base: { sha: "ddddddd", ref: "main" }
      },
      repository: {
        name: "app",
        full_name: "acme/app",
        private: false,
        owner: { id: 1, login: "acme" }
      }
    });
    const botSig = await computeGitHubSignature(botBody, WEBHOOK_SECRET);
    const botExec = makeExecutionCtx();
    const botRes = await app.fetch(
      new Request("https://bot.example/webhooks/github", {
        method: "POST",
        headers: {
          "X-GitHub-Event": "pull_request",
          "X-GitHub-Delivery": "pr-bot-1",
          "X-Hub-Signature-256": botSig
        },
        body: botBody
      }),
      env,
      botExec.ctx
    );
    expect(botRes.status).toBe(202);
    expect(botExec.scheduledCount()).toBe(1);
    await botExec.waitForAll();
  });

  it("enforces D1 100-param limit and row cloning in MockD1Database", async () => {
    const db = createTestD1();
    openDbs.push(db);

    const placeholders = Array.from({ length: 101 }, () => "?").join(",");
    const vals = Array.from({ length: 101 }, (_, i) => i);
    expect(() => db.prepare(`SELECT ${placeholders}`).bind(...vals)).toThrow(/100/);

    await db
      .prepare("INSERT INTO webhook_deliveries (delivery_id, received_at) VALUES (?, ?)")
      .bind("row-clone-1", "2026-12-18T00:00:00Z")
      .run();

    const firstRead = await db
      .prepare("SELECT delivery_id, received_at FROM webhook_deliveries WHERE delivery_id = ?")
      .bind("row-clone-1")
      .first<{ delivery_id: string; received_at: string }>();
    expect(firstRead).not.toBeNull();
    firstRead!.received_at = "MUTATED";

    const secondRead = await db
      .prepare("SELECT delivery_id, received_at FROM webhook_deliveries WHERE delivery_id = ?")
      .bind("row-clone-1")
      .first<{ delivery_id: string; received_at: string }>();
    expect(secondRead?.received_at).toBe("2026-12-18T00:00:00Z");
  });
});
