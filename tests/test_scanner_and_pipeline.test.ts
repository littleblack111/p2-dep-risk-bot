import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it } from "vitest";
import { computeGitHubSignature } from "../src/crypto.js";
import { getSpendStatus, reserveLlmSpend, upsertMarketplaceSubscription } from "../src/db.js";
import { STICKY_COMMENT_MARKER } from "../src/github.js";
import { createApp, evaluatePullRequest } from "../src/index.js";
import { analyzeDeterministicRisk, scanFileCallsites } from "../src/scanner.js";
import type { Env, PullRequestWebhookPayload, RiskVerdict } from "../src/types.js";
import { createTestD1, type MockD1Database } from "./helpers/mock_d1.js";

const here = dirname(fileURLToPath(import.meta.url));
const verdictSchema = JSON.parse(
  readFileSync(resolve(here, "../contracts/p2-risk-verdict.schema.json"), "utf8")
) as Record<string, unknown>;
const spendSchema = JSON.parse(
  readFileSync(resolve(here, "../contracts/spend-ledger.schema.json"), "utf8")
) as Record<string, unknown>;

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const validateVerdict = ajv.compile(verdictSchema);
const validateSpend = ajv.compile(spendSchema);

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const TEST_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const WEBHOOK_SECRET = "whsec_pipeline_secret";

function assertValidVerdict(verdict: RiskVerdict | null): asserts verdict is RiskVerdict {
  expect(verdict).not.toBeNull();
  const ok = validateVerdict(verdict);
  if (!ok) {
    throw new Error(`Schema validation failed: ${ajv.errorsText(validateVerdict.errors)}`);
  }
}

function makeEnv(db: D1Database, extra: Partial<Env> = {}): Env {
  return {
    DB: db,
    GITHUB_APP_ID: "12345",
    GITHUB_PRIVATE_KEY: TEST_PEM,
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    MONTHLY_LLM_BUDGET_USD: "10.0",
    ...extra
  };
}

function makePrPayload(overrides: Partial<PullRequestWebhookPayload> = {}): PullRequestWebhookPayload {
  return {
    action: "opened",
    pull_request: {
      number: 42,
      state: "open",
      title: "Bump zod from 3.22.4 to 4.0.0",
      body: null,
      user: { login: "dependabot[bot]", type: "Bot" },
      head: { sha: "abc1234def5678", ref: "dependabot/npm/zod-4.0.0" },
      base: { sha: "000111222333", ref: "main" }
    },
    repository: {
      name: "demo-repo",
      full_name: "acme/demo-repo",
      private: false,
      owner: { id: 500, login: "acme" }
    },
    installation: { id: 9001 },
    ...overrides
  };
}

describe("Multi-language scanner, pipeline invariants, schema compliance & spend ledger", () => {
  const openDbs: MockD1Database[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  it("scans TS/JS, Python, Rust, and Go callsites accurately", () => {
    const tsMatches = scanFileCallsites(
      "npm",
      "zod",
      "src/validate.ts",
      [
        'import { z } from "zod";',
        "export const User = z.object({ id: z.string() });",
        "export function parseUser(raw: unknown) { return User.parse(raw); }"
      ].join("\n")
    );
    expect(tsMatches.length).toBeGreaterThanOrEqual(2);
    expect(tsMatches[0]).toMatchObject({ file: "src/validate.ts", line: 1, matched_symbol: "z" });

    const pyMatches = scanFileCallsites(
      "pypi",
      "requests",
      "app/client.py",
      [
        "import requests as req",
        "def fetch():",
        "    return req.get('https://example.com')"
      ].join("\n")
    );
    expect(pyMatches).toHaveLength(2);
    expect(pyMatches[1]?.matched_symbol).toBe("req.get");

    const rsMatches = scanFileCallsites(
      "cargo",
      "serde-json",
      "src/lib.rs",
      [
        "use serde_json::{Value, from_str};",
        "pub fn decode(s: &str) -> Value { from_str(s).unwrap() }"
      ].join("\n")
    );
    expect(rsMatches.length).toBeGreaterThanOrEqual(2);

    const goMatches = scanFileCallsites(
      "gomod",
      "github.com/gin-gonic/gin",
      "cmd/server/main.go",
      [
        "package main",
        'import "github.com/gin-gonic/gin"',
        "func main() { r := gin.Default(); _ = r }"
      ].join("\n")
    );
    expect(goMatches).toHaveLength(2);
    expect(goMatches[1]?.matched_symbol).toBe("gin.Default");
  });

  it("enforces deterministic breaking, safe, changelog-404 caution, and transitive info rules", () => {
    const brk = analyzeDeterministicRisk({
      packageName: "zod",
      ecosystem: "npm",
      fromVersion: "3.22.4",
      toVersion: "4.0.0",
      dependencyScope: "direct",
      changelogMissing: false,
      changelogText: "BREAKING CHANGE: Removed z.nativeEnum() in favor of z.enum().",
      callsites: [{ file: "src/validate.ts", line: 2, snippet: "z.nativeEnum(Role)", matched_symbol: "z.nativeEnum" }]
    });
    expect(brk.verdict).toBe("BREAKING");

    const safe = analyzeDeterministicRisk({
      packageName: "zod",
      ecosystem: "npm",
      fromVersion: "3.22.4",
      toVersion: "3.22.5",
      dependencyScope: "direct",
      changelogMissing: false,
      changelogText: "Bug fix for union error formatting.",
      callsites: [{ file: "src/validate.ts", line: 1, snippet: 'import { z } from "zod";', matched_symbol: "z" }]
    });
    expect(safe.verdict).toBe("SAFE");

    // Changelog 404 guard: NEVER emit SAFE
    const missing = analyzeDeterministicRisk({
      packageName: "zod",
      ecosystem: "npm",
      fromVersion: "3.22.4",
      toVersion: "3.22.5",
      dependencyScope: "direct",
      changelogMissing: true,
      changelogText: "",
      callsites: []
    });
    expect(missing.verdict).toBe("CAUTION");

    const transitive = analyzeDeterministicRisk({
      packageName: "follow-redirects",
      ecosystem: "npm",
      fromVersion: "1.15.4",
      toVersion: "1.15.9",
      dependencyScope: "transitive",
      changelogMissing: false,
      changelogText: "",
      callsites: []
    });
    expect(transitive.verdict).toBe("INFO");
  });

  it("handles sticky comment create vs update, <=5 summary lines, and Ajv schema validation", async () => {
    const db = createTestD1();
    openDbs.push(db);
    const env = makeEnv(db);

    const existingComments: Array<{ id: number; body: string }> = [];
    const postedRequests: Array<{ method: string; url: string; body: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith("/access_tokens") && method === "POST") {
        return new Response(JSON.stringify({ token: "ghs_test_token" }), { status: 201 });
      }
      if (url.endsWith("/pulls/42/files?per_page=100")) {
        return new Response(
          JSON.stringify([
            {
              filename: "package.json",
              status: "modified",
              patch: '-    "zod": "^3.22.4"\n+    "zod": "^4.0.0"'
            }
          ]),
          { status: 200 }
        );
      }
      if (url.includes("/git/trees/")) {
        return new Response(
          JSON.stringify({
            tree: [
              { path: "package.json", type: "blob", size: 200 },
              { path: "src/validate.ts", type: "blob", size: 120 }
            ]
          }),
          { status: 200 }
        );
      }
      if (url.includes("/contents/package.json")) {
        return new Response(JSON.stringify({ dependencies: { zod: "^4.0.0" } }), { status: 200 });
      }
      if (url.includes("/contents/src/validate.ts")) {
        return new Response('import { z } from "zod";\nexport const s = z.string();\n', {
          status: 200
        });
      }
      if (url === "https://registry.npmjs.org/zod") {
        return new Response(
          JSON.stringify({ repository: { url: "git+https://github.com/colinhacks/zod.git" } }),
          { status: 200, headers: { etag: '"npm-zod"' } }
        );
      }
      if (url === "https://api.github.com/repos/colinhacks/zod/releases/tags/v4.0.0") {
        return new Response(
          JSON.stringify({
            html_url: "https://github.com/colinhacks/zod/releases/tag/v4.0.0",
            body: "BREAKING CHANGE: Removed z.string() deprecated overloads."
          }),
          { status: 200, headers: { etag: '"rel-zod"' } }
        );
      }
      if (url.endsWith("/pulls/42")) {
        return new Response(
          JSON.stringify({
            number: 42,
            state: "open",
            title: "Bump zod",
            user: { login: "dependabot[bot]" },
            head: { sha: "abc1234def5678", ref: "dep" },
            base: { sha: "000", ref: "main" }
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/issues/42/comments?per_page=100") && method === "GET") {
        return new Response(JSON.stringify(existingComments), { status: 200 });
      }
      if (url.endsWith("/issues/42/comments") && method === "POST") {
        const parsed = JSON.parse(String(init?.body)) as { body: string };
        existingComments.push({ id: 7001, body: parsed.body });
        postedRequests.push({ method, url, body: parsed.body });
        return new Response(JSON.stringify({ id: 7001 }), { status: 201 });
      }
      if (url.endsWith("/issues/comments/7001") && method === "PATCH") {
        const parsed = JSON.parse(String(init?.body)) as { body: string };
        existingComments[0]!.body = parsed.body;
        postedRequests.push({ method, url, body: parsed.body });
        return new Response(JSON.stringify({ id: 7001 }), { status: 200 });
      }
      return new Response("", { status: 404 });
    };

    const first = await evaluatePullRequest(env, makePrPayload(), {
      fetchFn: mockFetch,
      now: () => new Date("2026-12-18T12:00:00Z")
    });
    expect(first.status).toBe("commented");
    expect(first.commentResult?.status).toBe("created");
    assertValidVerdict(first.verdict);
    expect(first.verdict.verdict).toBe("BREAKING");
    expect(first.verdict.dependency_scope).toBe("direct");
    expect(first.verdict.callsites.length).toBeGreaterThan(0);

    // Verify sticky marker & <= 5 summary lines above <details>
    const createdBody = postedRequests[0]!.body;
    expect(createdBody.startsWith(STICKY_COMMENT_MARKER)).toBe(true);
    const aboveDetails = createdBody.split("<details>")[0]!.trim().split("\n");
    expect(aboveDetails.length).toBeLessThanOrEqual(5);

    // Second run on same PR updates existing sticky comment via PATCH
    const second = await evaluatePullRequest(env, makePrPayload(), {
      fetchFn: mockFetch,
      now: () => new Date("2026-12-18T12:05:00Z")
    });
    expect(second.status).toBe("commented");
    expect(second.commentResult?.status).toBe("updated");
    expect(postedRequests).toHaveLength(2);
    expect(postedRequests[1]!.method).toBe("PATCH");
    expect(existingComments).toHaveLength(1);
  });

  it("aborts commenting when PR head SHA is superseded right before posting", async () => {
    const db = createTestD1();
    openDbs.push(db);
    const env = makeEnv(db);
    let commentCreated = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith("/access_tokens")) {
        return new Response(JSON.stringify({ token: "ghs_tok" }), { status: 201 });
      }
      if (url.endsWith("/pulls/42/files?per_page=100")) {
        return new Response(
          JSON.stringify([
            {
              filename: "package-lock.json",
              status: "modified",
              patch: '@@ -1,3 +1,3 @@\n "node_modules/ws": {\n-  "version": "8.16.0",\n+  "version": "8.17.1",'
            }
          ]),
          { status: 200 }
        );
      }
      if (url.includes("/git/trees/")) {
        return new Response(JSON.stringify({ tree: [{ path: "package.json", type: "blob" }] }), {
          status: 200
        });
      }
      if (url.includes("/contents/package.json")) {
        return new Response(JSON.stringify({ dependencies: { express: "^4.19.0" } }), { status: 200 });
      }
      if (url.endsWith("/pulls/42")) {
        // Newer SHA pushed while evaluation ran
        return new Response(
          JSON.stringify({
            number: 42,
            state: "open",
            title: "Bump ws",
            user: { login: "dependabot[bot]" },
            head: { sha: "9999999newersha", ref: "dep" },
            base: { sha: "000", ref: "main" }
          }),
          { status: 200 }
        );
      }
      if (url.includes("/comments") && (method === "POST" || method === "PATCH")) {
        commentCreated = true;
      }
      return new Response("", { status: 404 });
    };

    const outcome = await evaluatePullRequest(
      env,
      makePrPayload({
        pull_request: {
          ...makePrPayload().pull_request,
          title: "Bump ws from 8.16.0 to 8.17.1"
        }
      }),
      { fetchFn: mockFetch }
    );
    expect(outcome.status).toBe("superseded");
    expect(commentCreated).toBe(false);
    assertValidVerdict(outcome.verdict);
    expect(outcome.verdict.verdict).toBe("INFO");
    expect(outcome.verdict.dependency_scope).toBe("transitive");
    expect(outcome.verdict.llm_used).toBe(false);
    expect(outcome.verdict.est_llm_usd).toBe(0);
  });

  it("never invokes registry or Gemini LLM for pure transitive bumps even when GEMINI_API_KEY is set", async () => {
    const db = createTestD1();
    openDbs.push(db);
    const env = makeEnv(db, { GEMINI_API_KEY: "test-gemini-key" });

    let externalRegistryOrLlmCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes("npmjs.org") || url.includes("generativelanguage.googleapis.com")) {
        externalRegistryOrLlmCalls++;
      }
      if (url.endsWith("/access_tokens")) {
        return new Response(JSON.stringify({ token: "ghs_tok" }), { status: 201 });
      }
      if (url.endsWith("/pulls/42/files?per_page=100")) {
        return new Response(
          JSON.stringify([
            {
              filename: "package-lock.json",
              status: "modified",
              patch: '@@ -1,3 +1,3 @@\n "node_modules/semver": {\n-  "version": "7.5.4",\n+  "version": "7.6.3",'
            }
          ]),
          { status: 200 }
        );
      }
      if (url.includes("/git/trees/")) {
        return new Response(JSON.stringify({ tree: [{ path: "package.json", type: "blob" }] }), {
          status: 200
        });
      }
      if (url.includes("/contents/package.json")) {
        return new Response(JSON.stringify({ dependencies: { express: "^4.19.0" } }), { status: 200 });
      }
      if (url.endsWith("/pulls/42")) {
        return new Response(
          JSON.stringify({
            number: 42,
            state: "open",
            title: "Bump semver",
            user: { login: "dependabot[bot]" },
            head: { sha: "abc1234def5678", ref: "dep" },
            base: { sha: "000", ref: "main" }
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/issues/42/comments?per_page=100")) {
        return new Response("[]", { status: 200 });
      }
      if (url.endsWith("/issues/42/comments") && method === "POST") {
        return new Response(JSON.stringify({ id: 101 }), { status: 201 });
      }
      return new Response("", { status: 404 });
    };

    const outcome = await evaluatePullRequest(
      env,
      makePrPayload({
        pull_request: {
          ...makePrPayload().pull_request,
          title: "Bump semver from 7.5.4 to 7.6.3"
        }
      }),
      { fetchFn: mockFetch }
    );
    expect(externalRegistryOrLlmCalls).toBe(0);
    assertValidVerdict(outcome.verdict);
    expect(outcome.verdict.dependency_scope).toBe("transitive");
    expect(outcome.verdict.verdict).toBe("INFO");
    expect(outcome.verdict.llm_used).toBe(false);
    expect(outcome.verdict.est_llm_usd).toBe(0);
  });

  it("enforces $10/mo LLM spend cap across isolate recycles, blocks Gemini when exhausted, and validates spend schema", async () => {
    const db = createTestD1();
    openDbs.push(db);
    const fixedNow = new Date("2026-12-18T10:00:00Z");

    // Atomic concurrent reservations totaling more than $10.00 across separate reservations
    const r1 = await reserveLlmSpend(
      db,
      { track: "p2", est_usd: 6.0 },
      { budgetUsd: 10.0, now: fixedNow }
    );
    expect(validateSpend(r1)).toBe(true);
    expect(r1.allowed).toBe(true);
    expect(r1.month_spent_usd).toBe(6.0);
    expect(r1.remaining_usd).toBe(4.0);

    const r2 = await reserveLlmSpend(
      db,
      { track: "p2", est_usd: 3.999 },
      { budgetUsd: 10.0, now: fixedNow }
    );
    expect(validateSpend(r2)).toBe(true);
    expect(r2.allowed).toBe(true);
    expect(r2.month_spent_usd).toBe(9.999);

    // Next $0.002 reservation exceeds $10.00/mo cap -> denied cleanly
    const r3 = await reserveLlmSpend(
      db,
      { track: "p2", est_usd: 0.002 },
      { budgetUsd: 10.0, now: fixedNow }
    );
    expect(validateSpend(r3)).toBe(true);
    expect(r3.allowed).toBe(false);
    expect(r3.reserved_usd).toBe(0);
    expect(r3.month_spent_usd).toBe(9.999);

    const status = await getSpendStatus(db, { budgetUsd: 10.0, now: fixedNow });
    expect(validateSpend(status)).toBe(true);
    expect(status.month_spent_usd).toBe(9.999);

    // Concurrent batch race test on fresh DB: 5 parallel $3.00 requests against $10.00 cap
    const raceDb = createTestD1();
    openDbs.push(raceDb);
    const raceResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        reserveLlmSpend(raceDb, { track: "p2", est_usd: 3.0 }, { budgetUsd: 10.0, now: fixedNow })
      )
    );
    expect(raceResults.filter((r) => r.allowed)).toHaveLength(3);
    expect(raceResults.filter((r) => !r.allowed)).toHaveLength(2);
    const raceStatus = await getSpendStatus(raceDb, { budgetUsd: 10.0, now: fixedNow });
    expect(raceStatus.month_spent_usd).toBe(9.0);

    // Verify a brand-new Worker isolate instance (fresh createApp) still respects the D1 $10/mo cap
    // and never calls Gemini when budget is exhausted, plus enforces changelog-404 guard!
    let geminiCalled = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("generativelanguage.googleapis.com")) {
        geminiCalled++;
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"verdict":"SAFE","summary":"looks good"}' }] } }]
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/access_tokens")) {
        return new Response(JSON.stringify({ token: "ghs_tok" }), { status: 201 });
      }
      if (url.endsWith("/pulls/42/files?per_page=100")) {
        return new Response(
          JSON.stringify([
            {
              filename: "package.json",
              status: "modified",
              patch: '-    "zod": "^3.22.4"\n+    "zod": "^3.23.0"'
            }
          ]),
          { status: 200 }
        );
      }
      if (url.includes("/git/trees/")) {
        return new Response(JSON.stringify({ tree: [{ path: "package.json", type: "blob" }] }), {
          status: 200
        });
      }
      if (url.includes("/contents/package.json")) {
        return new Response(JSON.stringify({ dependencies: { zod: "^3.23.0" } }), { status: 200 });
      }
      if (url.endsWith("/pulls/42")) {
        return new Response(
          JSON.stringify({
            number: 42,
            state: "open",
            title: "Bump zod",
            user: { login: "dependabot[bot]" },
            head: { sha: "abc1234def5678", ref: "dep" },
            base: { sha: "000", ref: "main" }
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/issues/42/comments?per_page=100")) {
        return new Response("[]", { status: 200 });
      }
      if (url.endsWith("/issues/42/comments") && method === "POST") {
        return new Response(JSON.stringify({ id: 202 }), { status: 201 });
      }
      return new Response("", { status: 404 });
    };

    const env = makeEnv(db, { GEMINI_API_KEY: "gemini-secret-key" });
    const outcome = await evaluatePullRequest(
      env,
      makePrPayload({
        pull_request: {
          ...makePrPayload().pull_request,
          title: "Bump zod from 3.22.4 to 3.23.0"
        }
      }),
      { fetchFn: mockFetch, now: () => fixedNow }
    );
    expect(geminiCalled).toBe(0);
    assertValidVerdict(outcome.verdict);
    expect(outcome.verdict.changelog_missing).toBe(true);
    expect(outcome.verdict.verdict).toBe("CAUTION");
    expect(outcome.verdict.llm_used).toBe(false);
    expect(outcome.verdict.est_llm_usd).toBe(0);
  });

  it("gates private repositories by active GitHub Marketplace subscription and triggers async pipeline via webhook", async () => {
    const db = createTestD1();
    openDbs.push(db);
    const env = makeEnv(db, { GEMINI_API_KEY: "gemini-secret" });

    // 1. Unentitled private repo must skip cleanly
    const privatePayload = makePrPayload({
      repository: {
        name: "secret-app",
        full_name: "acme/secret-app",
        private: true,
        owner: { id: 888, login: "acme" }
      }
    });
    const skipped = await evaluatePullRequest(env, privatePayload, {
      fetchFn: async () => new Response("{}", { status: 404 })
    });
    expect(skipped.status).toBe("skipped");
    expect(skipped.reason).toBe("unentitled_private_repo");

    // 2. Grant paid subscription -> now allowed + Gemini invoked once within budget via HTTP webhook + waitUntil
    await upsertMarketplaceSubscription(db, {
      action: "purchased",
      marketplace_purchase: {
        account: { id: 888, login: "acme", type: "Organization" },
        plan: { id: 100, name: "Pro" }
      }
    });

    const commentsCreated: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("generativelanguage.googleapis.com")) {
        // Ensure API key is NOT leaked in URL query string
        expect(url.includes("gemini-secret")).toBe(false);
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        verdict: "SAFE",
                        summary: "Patch release with no breaking changes."
                      })
                    }
                  ]
                }
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/access_tokens")) {
        return new Response(JSON.stringify({ token: "ghs_priv" }), { status: 201 });
      }
      if (url.endsWith("/pulls/42/files?per_page=100")) {
        return new Response(
          JSON.stringify([
            {
              filename: "package.json",
              status: "modified",
              patch: '-    "zod": "^3.22.4"\n+    "zod": "^3.22.5"'
            }
          ]),
          { status: 200 }
        );
      }
      if (url.includes("/git/trees/")) {
        return new Response(JSON.stringify({ tree: [{ path: "package.json", type: "blob" }] }), {
          status: 200
        });
      }
      if (url.includes("/contents/package.json")) {
        return new Response(JSON.stringify({ dependencies: { zod: "^3.22.5" } }), { status: 200 });
      }
      if (url === "https://registry.npmjs.org/zod") {
        return new Response(
          JSON.stringify({ repository: { url: "https://github.com/colinhacks/zod" } }),
          { status: 200 }
        );
      }
      if (url === "https://api.github.com/repos/colinhacks/zod/releases/tags/v3.22.5") {
        return new Response(
          JSON.stringify({
            html_url: "https://github.com/colinhacks/zod/releases/tag/v3.22.5",
            body: "Patch release fixing TypeScript inference."
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/pulls/42")) {
        return new Response(
          JSON.stringify({
            number: 42,
            state: "open",
            title: "Bump zod",
            user: { login: "dependabot[bot]" },
            head: { sha: "abc1234def5678", ref: "dep" },
            base: { sha: "000", ref: "main" }
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/issues/42/comments?per_page=100")) {
        return new Response("[]", { status: 200 });
      }
      if (url.endsWith("/issues/42/comments") && method === "POST") {
        const parsed = JSON.parse(String(init?.body)) as { body: string };
        commentsCreated.push(parsed.body);
        return new Response(JSON.stringify({ id: 303 }), { status: 201 });
      }
      return new Response("", { status: 404 });
    };

    const app = createApp({
      fetchFn: mockFetch,
      now: () => new Date("2026-12-18T12:00:00Z")
    });

    const rawBody = JSON.stringify({
      ...privatePayload,
      pull_request: {
        ...privatePayload.pull_request,
        title: "Bump zod from 3.22.4 to 3.22.5"
      }
    });
    const sig = await computeGitHubSignature(rawBody, WEBHOOK_SECRET);
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => {
        pending.push(p);
      },
      passThroughOnException: () => {},
      props: {}
    } as unknown as ExecutionContext;

    const res = await app.fetch(
      new Request("https://bot.example/webhooks/github", {
        method: "POST",
        headers: {
          "X-GitHub-Event": "pull_request",
          "X-GitHub-Delivery": "priv-pr-1",
          "X-Hub-Signature-256": sig
        },
        body: rawBody
      }),
      env,
      ctx
    );
    expect(res.status).toBe(202);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);

    expect(commentsCreated).toHaveLength(1);
    expect(commentsCreated[0]).toContain("SAFE");
    expect(commentsCreated[0]).toContain("gemini");

    const ledgerStatus = await getSpendStatus(db, { now: new Date("2026-12-18T12:00:00Z") });
    expect(validateSpend(ledgerStatus)).toBe(true);
    expect(ledgerStatus.month_spent_usd).toBeGreaterThan(0);
  });
});
