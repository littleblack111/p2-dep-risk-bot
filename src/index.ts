import { Hono } from "hono";
import { verifyGitHubSignature } from "./crypto.js";
import {
  getEntitlement,
  recordWebhookDelivery,
  upsertMarketplaceSubscription
} from "./db.js";
import {
  formatStickyComment,
  getInstallationToken,
  getRepoFileContent,
  listPullRequestFiles,
  listRepoTreePaths,
  upsertStickyComment,
  type GitHubClientOptions,
  type StickyCommentResult
} from "./github.js";
import { synthesizeWithLlm } from "./llm.js";
import { fetchReleaseNotes } from "./registry.js";
import {
  analyzeDeterministicRisk,
  isSourceFileForEcosystem,
  scanRepositoryCallsites,
  type SourceFileInput
} from "./scanner.js";
import {
  classifyDependencyFile,
  classifyDependencyScope,
  extractPrBumps,
  isDependencyBotPr,
  parseManifestDirectDeps
} from "./triage.js";
import type {
  DependencyBump,
  Ecosystem,
  Env,
  MarketplaceAction,
  MarketplacePurchasePayload,
  PullRequestWebhookPayload,
  RiskVerdict
} from "./types.js";

const HANDLED_PR_ACTIONS = new Set(["opened", "synchronize", "reopened"]);
const MARKETPLACE_ACTIONS = new Set<MarketplaceAction>([
  "purchased",
  "changed",
  "cancelled",
  "pending_change",
  "pending_change_cancelled"
]);
const MAX_SOURCE_FILES_TO_SCAN = 15;
const MAX_SOURCE_FILE_BYTES = 200_000;

export interface AppDeps {
  fetchFn?: typeof fetch;
  now?: () => Date;
  githubApiBaseUrl?: string;
}

export interface PullRequestEvaluationOutcome {
  status: "commented" | "superseded" | "skipped";
  reason?: string;
  commentResult?: StickyCommentResult;
  verdict: RiskVerdict | null;
}

function selectManifestPaths(
  treePaths: Array<{ path: string; size?: number }>,
  bumps: DependencyBump[]
): Array<{ path: string; ecosystem: Ecosystem }> {
  const neededEcosystems = new Set<Ecosystem>(bumps.map((b) => b.ecosystem));
  const preferredDirs = new Set<string>(bumps.map((b) => b.manifestDir));
  preferredDirs.add("");

  const candidates: Array<{ path: string; ecosystem: Ecosystem; priority: number }> = [];
  for (const item of treePaths) {
    const classified = classifyDependencyFile(item.path);
    if (!classified || classified.kind !== "manifest" || !neededEcosystems.has(classified.ecosystem)) {
      continue;
    }
    const priority = preferredDirs.has(classified.manifestDir) ? 0 : 1;
    candidates.push({ path: item.path, ecosystem: classified.ecosystem, priority });
  }

  candidates.sort((a, b) => a.priority - b.priority || a.path.localeCompare(b.path));
  return candidates.slice(0, 12).map(({ path, ecosystem }) => ({ path, ecosystem }));
}

function selectSourcePaths(
  treePaths: Array<{ path: string; size?: number }>,
  ecosystem: Ecosystem,
  manifestDir: string
): string[] {
  const scored: Array<{ path: string; score: number }> = [];
  for (const item of treePaths) {
    if (!isSourceFileForEcosystem(ecosystem, item.path)) {
      continue;
    }
    if (item.size !== undefined && item.size > MAX_SOURCE_FILE_BYTES) {
      continue;
    }
    let score = 10;
    if (manifestDir && item.path.startsWith(`${manifestDir}/`)) {
      score -= 4;
    }
    if (/^(?:src|lib|app|pkg|cmd)\//i.test(item.path)) {
      score -= 2;
    }
    if (/(?:test|spec|__tests__)/i.test(item.path)) {
      score += 5;
    }
    scored.push({ path: item.path, score });
  }

  scored.sort((a, b) => a.score - b.score || a.path.localeCompare(b.path));
  return scored.slice(0, MAX_SOURCE_FILES_TO_SCAN).map((s) => s.path);
}

function pickPrimaryBump(
  bumps: DependencyBump[],
  scopes: Map<DependencyBump, "direct" | "transitive" | "unknown">
): DependencyBump {
  const firstDirect = bumps.find((b) => scopes.get(b) === "direct");
  return firstDirect ?? bumps[0]!;
}

/**
 * Executes the end-to-end dependency risk triage, registry lookup, callsite scan,
 * optional spend-capped Gemini synthesis, superseded head SHA check, and sticky comment upsert.
 */
export async function evaluatePullRequest(
  env: Env,
  payload: PullRequestWebhookPayload,
  deps: AppDeps = {}
): Promise<PullRequestEvaluationOutcome> {
  const nowFn = deps.now ?? (() => new Date());
  const ghOpts: GitHubClientOptions = {
    fetchFn: deps.fetchFn,
    apiBaseUrl: deps.githubApiBaseUrl
  };

  if (payload.repository.private) {
    const entitlement = await getEntitlement(env.DB, payload.repository.owner.id);
    if (!entitlement.active) {
      return { status: "skipped", reason: "unentitled_private_repo", verdict: null };
    }
  }

  const installationId = payload.installation?.id;
  if (!installationId) {
    return { status: "skipped", reason: "missing_installation", verdict: null };
  }

  const owner = payload.repository.owner.login;
  const repo = payload.repository.name;
  const pr = payload.pull_request;
  const headSha = pr.head.sha;

  const token = await getInstallationToken(
    env.GITHUB_APP_ID,
    env.GITHUB_PRIVATE_KEY,
    installationId,
    ghOpts
  );

  const prFiles = await listPullRequestFiles(owner, repo, pr.number, token, ghOpts);
  const bumps = extractPrBumps(pr, prFiles);
  if (bumps.length === 0) {
    return { status: "skipped", reason: "no_whitelisted_bumps", verdict: null };
  }

  const treePaths = await listRepoTreePaths(owner, repo, headSha, token, ghOpts);
  const manifestCandidates = selectManifestPaths(treePaths, bumps);

  // Also check canonical root manifest names if Git Trees API returned empty (e.g., compact test mocks)
  if (manifestCandidates.length === 0) {
    const fallbackNames: Record<Ecosystem, string[]> = {
      npm: ["package.json"],
      pypi: ["pyproject.toml", "requirements.txt"],
      cargo: ["Cargo.toml"],
      gomod: ["go.mod"]
    };
    const seen = new Set<string>();
    for (const bump of bumps) {
      for (const name of fallbackNames[bump.ecosystem]) {
        const path = bump.manifestDir ? `${bump.manifestDir}/${name}` : name;
        if (!seen.has(path)) {
          seen.add(path);
          manifestCandidates.push({ path, ecosystem: bump.ecosystem });
        }
      }
    }
  }

  const directDepsByEcosystem = new Map<Ecosystem, Set<string>>();
  const loadedEcosystems = new Set<Ecosystem>();

  const manifestContents = await Promise.all(
    manifestCandidates.map(async (entry) => ({
      ...entry,
      content: await getRepoFileContent(owner, repo, entry.path, headSha, token, ghOpts)
    }))
  );

  for (const item of manifestContents) {
    if (item.content === null) {
      continue;
    }
    loadedEcosystems.add(item.ecosystem);
    const parsed = parseManifestDirectDeps(item.ecosystem, item.path, item.content);
    const existing = directDepsByEcosystem.get(item.ecosystem) ?? new Set<string>();
    for (const dep of parsed) {
      existing.add(dep);
    }
    directDepsByEcosystem.set(item.ecosystem, existing);
  }

  const scopes = new Map<DependencyBump, "direct" | "transitive" | "unknown">();
  for (const bump of bumps) {
    scopes.set(
      bump,
      classifyDependencyScope(
        bump.ecosystem,
        bump.packageName,
        directDepsByEcosystem,
        loadedEcosystems
      )
    );
  }

  const primaryBump = pickPrimaryBump(bumps, scopes);
  const dependencyScope = scopes.get(primaryBump) ?? "unknown";
  const evaluatedAt = nowFn().toISOString();

  let riskVerdict: RiskVerdict;

  if (dependencyScope === "transitive") {
    const deterministic = analyzeDeterministicRisk({
      packageName: primaryBump.packageName,
      ecosystem: primaryBump.ecosystem,
      fromVersion: primaryBump.fromVersion,
      toVersion: primaryBump.toVersion,
      dependencyScope: "transitive",
      changelogMissing: false,
      changelogText: "",
      callsites: []
    });

    riskVerdict = {
      verdict: "INFO",
      package_name: primaryBump.packageName,
      ecosystem: primaryBump.ecosystem,
      from_version: primaryBump.fromVersion,
      to_version: primaryBump.toVersion,
      dependency_scope: "transitive",
      changelog_missing: false,
      resolved_repo_url: null,
      release_url: null,
      summary: deterministic.summary,
      callsites: [],
      llm_used: false,
      est_llm_usd: 0,
      head_sha: headSha,
      evaluated_at: evaluatedAt
    };
  } else {
    const releaseNotes = await fetchReleaseNotes(
      primaryBump.ecosystem,
      primaryBump.packageName,
      primaryBump.toVersion,
      {
        db: env.DB,
        fetchFn: deps.fetchFn,
        githubToken: token
      }
    );

    const sourcePaths = selectSourcePaths(
      treePaths,
      primaryBump.ecosystem,
      primaryBump.manifestDir
    );
    const sourceContents = await Promise.all(
      sourcePaths.map(async (path): Promise<SourceFileInput | null> => {
        const content = await getRepoFileContent(owner, repo, path, headSha, token, ghOpts);
        return content !== null ? { path, content } : null;
      })
    );
    const sourceFiles = sourceContents.filter((f): f is SourceFileInput => f !== null);
    const callsites = scanRepositoryCallsites(
      primaryBump.ecosystem,
      primaryBump.packageName,
      sourceFiles
    );

    const deterministic = analyzeDeterministicRisk({
      packageName: primaryBump.packageName,
      ecosystem: primaryBump.ecosystem,
      fromVersion: primaryBump.fromVersion,
      toVersion: primaryBump.toVersion,
      dependencyScope,
      changelogMissing: releaseNotes.changelogMissing,
      changelogText: releaseNotes.changelogText,
      callsites
    });

    const llmResult = await synthesizeWithLlm(
      env,
      {
        packageName: primaryBump.packageName,
        ecosystem: primaryBump.ecosystem,
        fromVersion: primaryBump.fromVersion,
        toVersion: primaryBump.toVersion,
        dependencyScope,
        changelogMissing: releaseNotes.changelogMissing,
        changelogText: releaseNotes.changelogText,
        callsites,
        deterministicVerdict: deterministic.verdict,
        deterministicSummary: deterministic.summary
      },
      {
        fetchFn: deps.fetchFn,
        now: nowFn()
      }
    );

    let finalVerdict =
      llmResult.used && llmResult.verdict ? llmResult.verdict : deterministic.verdict;
    if (releaseNotes.changelogMissing && finalVerdict === "SAFE") {
      finalVerdict = "CAUTION";
    }

    const finalSummary =
      llmResult.used && llmResult.summary ? llmResult.summary : deterministic.summary;

    riskVerdict = {
      verdict: finalVerdict,
      package_name: primaryBump.packageName,
      ecosystem: primaryBump.ecosystem,
      from_version: primaryBump.fromVersion,
      to_version: primaryBump.toVersion,
      dependency_scope: dependencyScope,
      changelog_missing: releaseNotes.changelogMissing,
      resolved_repo_url: releaseNotes.resolvedRepoUrl,
      release_url: releaseNotes.releaseUrl,
      summary: finalSummary,
      callsites,
      llm_used: llmResult.used,
      est_llm_usd: llmResult.estUsd,
      head_sha: headSha,
      evaluated_at: evaluatedAt
    };
  }

  const commentBody = formatStickyComment(riskVerdict);
  const commentResult = await upsertStickyComment(
    owner,
    repo,
    pr.number,
    token,
    headSha,
    commentBody,
    ghOpts
  );

  return {
    status: commentResult.status === "superseded" ? "superseded" : "commented",
    reason: commentResult.status === "superseded" ? "superseded_head_sha" : undefined,
    commentResult,
    verdict: riskVerdict
  };
}

interface WaitUntilContext {
  waitUntil(promise: Promise<unknown>): void;
}

function scheduleBackgroundTask(
  executionCtx: WaitUntilContext | undefined,
  task: Promise<unknown>
): void {
  const safeTask = task.catch((err) => {
    console.error("Background PR evaluation failed:", err);
  });
  if (executionCtx && typeof executionCtx.waitUntil === "function") {
    executionCtx.waitUntil(safeTask);
  }
}

/**
 * Builds the Hono Cloudflare Worker application with injectable runtime dependencies for testing.
 */
export function createApp(deps: AppDeps = {}): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  const nowFn = deps.now ?? (() => new Date());

  app.get("/health", (c) => {
    return c.json({ ok: true, service: "p2-dep-risk-bot" }, 200);
  });

  app.post("/webhooks/github", async (c) => {
    const rawBody = await c.req.text();
    const sigHeader = c.req.header("X-Hub-Signature-256");

    const isValidSig = await verifyGitHubSignature(
      rawBody,
      sigHeader,
      c.env.GITHUB_WEBHOOK_SECRET
    );
    if (!isValidSig) {
      return c.json({ error: "Invalid webhook signature" }, 401);
    }

    const deliveryId = c.req.header("X-GitHub-Delivery")?.trim() ?? "";
    if (!deliveryId) {
      return c.json({ error: "Missing X-GitHub-Delivery header" }, 400);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return c.json({ error: "Malformed JSON payload" }, 400);
    }

    const isNewDelivery = await recordWebhookDelivery(c.env.DB, deliveryId, nowFn());
    if (!isNewDelivery) {
      return c.json({ ok: true, duplicate: true, delivery_id: deliveryId }, 200);
    }

    const event = c.req.header("X-GitHub-Event")?.trim() ?? "";

    if (event === "ping") {
      return c.json({ ok: true, event: "ping" }, 200);
    }

    if (event === "marketplace_purchase") {
      const mpPayload = payload as Partial<MarketplacePurchasePayload>;
      if (
        !mpPayload.action ||
        !MARKETPLACE_ACTIONS.has(mpPayload.action) ||
        !mpPayload.marketplace_purchase?.account?.id ||
        !mpPayload.marketplace_purchase?.plan?.id
      ) {
        return c.json({ error: "Invalid marketplace_purchase payload" }, 400);
      }

      const entitlement = await upsertMarketplaceSubscription(
        c.env.DB,
        mpPayload as MarketplacePurchasePayload,
        nowFn()
      );
      return c.json(
        {
          ok: true,
          event: "marketplace_purchase",
          action: mpPayload.action,
          entitlement
        },
        200
      );
    }

    if (event === "pull_request") {
      const prPayload = payload as Partial<PullRequestWebhookPayload>;
      if (!prPayload.action || !prPayload.pull_request || !prPayload.repository) {
        return c.json({ error: "Invalid pull_request payload" }, 400);
      }

      if (!HANDLED_PR_ACTIONS.has(prPayload.action)) {
        return c.json({ ok: true, skipped: true, reason: "ignored_action" }, 200);
      }

      if (!isDependencyBotPr(prPayload.pull_request)) {
        return c.json({ ok: true, skipped: true, reason: "not_dependency_bot" }, 200);
      }

      let ctx: WaitUntilContext | undefined;
      try {
        ctx = c.executionCtx;
      } catch {
        ctx = undefined;
      }

      scheduleBackgroundTask(
        ctx,
        evaluatePullRequest(c.env, prPayload as PullRequestWebhookPayload, deps)
      );

      return c.json(
        {
          ok: true,
          accepted: true,
          delivery_id: deliveryId
        },
        202
      );
    }

    return c.json({ ok: true, ignored: true, event }, 200);
  });

  return app;
}

const app = createApp();
export default app;
