# p2-dep-risk-bot

Cloudflare Workers + D1 GitHub App that evaluates Dependabot and Renovate pull requests and posts a single sticky risk verdict comment (`<!-- dep-risk-bot:v1 -->`).

## Architecture

- **Edge Webhook & Async Pipeline (`src/index.ts`)**:
  - `GET /health`: Lightweight liveness endpoint.
  - `POST /webhooks/github`:
    - Verifies `X-Hub-Signature-256` with Web Crypto constant-time HMAC-SHA256 over the exact raw request body (`await c.req.text()`) **before** `JSON.parse`.
    - Deduplicates `X-GitHub-Delivery` via `INSERT OR IGNORE` in D1 `webhook_deliveries`.
    - Tracks GitHub Marketplace entitlements (`marketplace_purchase` events: `purchased`, `changed`, `cancelled`, `pending_change`, `pending_change_cancelled`) in D1 `marketplace_subscriptions`.
    - Returns `202 Accepted` immediately for Dependabot/Renovate `pull_request` events and executes analysis inside `c.executionCtx.waitUntil(...)`.
- **Triage & Direct vs. Transitive Classification (`src/triage.ts`)**:
  - Whitelists `npm`, `pypi`, `cargo`, and `gomod`.
  - Parses direct manifests (`package.json`, `pyproject.toml`, `requirements*.txt`, `Cargo.toml`, `go.mod` excluding `// indirect`) and lockfile/patch bumps (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `poetry.lock`, `uv.lock`, `Cargo.lock`, `go.sum`).
  - Pure transitive bumps emit `INFO` (`dependency_scope: "transitive"`, `llm_used: false`, `est_llm_usd: 0`) without external registry or LLM calls.
- **Registry Resolution, ETag Cache & Changelog 404 Guard (`src/registry.ts`)**:
  - Resolves canonical upstream repository URLs via npm, PyPI, crates.io, and Go module proxy APIs.
  - Fetches GitHub Releases across tag variants (`vX.Y.Z`, `X.Y.Z`, `<pkg>@X.Y.Z`, `<pkg>-vX.Y.Z`) and falls back to `CHANGELOG.md` using D1-backed `If-None-Match` ETag caching (`http_cache`).
  - When upstream repo or changelog lookup fails (`404`/missing), sets `changelog_missing: true` and never emits `SAFE` (`CAUTION` minimum).
- **Multi-Language Scanner & Deterministic Heuristics (`src/scanner.ts`)**:
  - Scans TS/JS, Python, Rust, and Go source files for imports and callsites (`{ file, line, snippet, matched_symbol }`).
  - Evaluates semver major / `0.x` minor bumps and breaking-change release note signals.
- **Optional Spend-Capped Gemini Synthesis (`src/llm.ts`, `src/db.ts`)**:
  - Uses `env.DB.withSession("first-primary")` atomic SQL batching on `llm_spend_ledger` to enforce a `$10.00/mo` global spend cap across isolate recycles.
  - Never invoked for transitive bumps or when `GEMINI_API_KEY` is unset.
- **GitHub Client & Superseded PR Check (`src/github.ts`)**:
  - Exchanges pure Web Crypto PKCS#8/PKCS#1 RS256 App JWTs (`src/crypto.ts`) for installation access tokens.
  - Re-verifies PR `head.sha` and `state === "open"` immediately before posting, then creates or updates one sticky comment (`<!-- dep-risk-bot:v1 -->`) with `<= 5` summary lines above `<details>`.

## Contracts

- [`contracts/p2-risk-verdict.schema.json`](./contracts/p2-risk-verdict.schema.json)
- [`contracts/spend-ledger.schema.json`](./contracts/spend-ledger.schema.json)

## Setup & Verification

```bash
pnpm install
pnpm typecheck
pnpm test
RUN_LIVE_TESTS=1 pnpm test tests/test_live_registry.test.ts
npx wrangler deploy --dry-run --outdir .dist-dryrun && rm -rf .dist-dryrun
```

## Database Migration & Secrets

Apply D1 schema migrations before deploying:

```bash
npx wrangler d1 migrations apply p2-dep-risk-bot --remote
```

Required Worker secrets:
- `GITHUB_APP_ID`
- `GITHUB_PRIVATE_KEY`
- `GITHUB_WEBHOOK_SECRET`

Optional Worker secrets/vars:
- `GEMINI_API_KEY`
- `MONTHLY_LLM_BUDGET_USD` (defaults to `"10.0"`)
