import { createGitHubAppJwt } from "./crypto.js";
import type { GitHubPullRequest, GitHubPullRequestFile, RiskVerdict } from "./types.js";

export const STICKY_COMMENT_MARKER = "<!-- dep-risk-bot:v1 -->";
const GITHUB_API_BASE = "https://api.github.com";
const DEFAULT_TIMEOUT_MS = 10_000;
const USER_AGENT = "p2-dep-risk-bot/0.1.0";

export interface GitHubClientOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  apiBaseUrl?: string;
}

export interface StickyCommentResult {
  status: "created" | "updated" | "superseded";
  commentId: number | null;
}

function buildGitHubHeaders(token: string, accept = "application/vnd.github+json"): Record<string, string> {
  return {
    Accept: accept,
    Authorization: `Bearer ${token}`,
    "User-Agent": USER_AGENT,
    "X-GitHub-Api-Version": "2022-11-28"
  };
}

function encodeRepoPath(path: string): string {
  return path
    .split("/")
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function decodeBase64Utf8(base64: string): string {
  const cleaned = base64.replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

async function githubFetch(
  url: string,
  init: RequestInit,
  options: GitHubClientOptions = {}
): Promise<Response> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return fetchFn(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs)
  });
}

/**
 * Exchanges a GitHub App RS256 JWT for an installation access token.
 */
export async function getInstallationToken(
  appId: string,
  privateKeyPem: string,
  installationId: number,
  options: GitHubClientOptions = {}
): Promise<string> {
  const baseUrl = options.apiBaseUrl ?? GITHUB_API_BASE;
  const jwt = await createGitHubAppJwt(appId, privateKeyPem);
  const res = await githubFetch(
    `${baseUrl}/app/installations/${installationId}/access_tokens`,
    {
      method: "POST",
      headers: buildGitHubHeaders(jwt)
    },
    options
  );
  if (!res.ok) {
    throw new Error(`GitHub installation token exchange failed (${res.status})`);
  }
  const data = (await res.json()) as { token?: string };
  if (!data.token) {
    throw new Error("GitHub installation token response missing token");
  }
  return data.token;
}

/**
 * Fetches current Pull Request metadata (used to verify head SHA before commenting).
 */
export async function getPullRequest(
  owner: string,
  repo: string,
  pullNumber: number,
  token: string,
  options: GitHubClientOptions = {}
): Promise<GitHubPullRequest> {
  const baseUrl = options.apiBaseUrl ?? GITHUB_API_BASE;
  const res = await githubFetch(
    `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}`,
    {
      method: "GET",
      headers: buildGitHubHeaders(token)
    },
    options
  );
  if (!res.ok) {
    throw new Error(`GitHub getPullRequest failed (${res.status})`);
  }
  return (await res.json()) as GitHubPullRequest;
}

/**
 * Lists files changed in a Pull Request.
 */
export async function listPullRequestFiles(
  owner: string,
  repo: string,
  pullNumber: number,
  token: string,
  options: GitHubClientOptions = {}
): Promise<GitHubPullRequestFile[]> {
  const baseUrl = options.apiBaseUrl ?? GITHUB_API_BASE;
  const res = await githubFetch(
    `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/files?per_page=100`,
    {
      method: "GET",
      headers: buildGitHubHeaders(token)
    },
    options
  );
  if (!res.ok) {
    throw new Error(`GitHub listPullRequestFiles failed (${res.status})`);
  }
  return (await res.json()) as GitHubPullRequestFile[];
}

/**
 * Lists repository blob paths at `ref` via Git Trees API.
 */
export async function listRepoTreePaths(
  owner: string,
  repo: string,
  ref: string,
  token: string,
  options: GitHubClientOptions = {}
): Promise<Array<{ path: string; size?: number }>> {
  const baseUrl = options.apiBaseUrl ?? GITHUB_API_BASE;
  const res = await githubFetch(
    `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    {
      method: "GET",
      headers: buildGitHubHeaders(token)
    },
    options
  );
  if (!res.ok) {
    return [];
  }
  const data = (await res.json()) as {
    tree?: Array<{ path?: string; type?: string; size?: number }>;
  };
  return (data.tree ?? [])
    .filter((entry): entry is { path: string; type: string; size?: number } =>
      Boolean(entry.path && entry.type === "blob")
    )
    .map((entry) => ({ path: entry.path, size: entry.size }));
}

/**
 * Fetches a repository file blob as UTF-8 text (supports raw and base64 GitHub API responses).
 */
export async function getRepoFileContent(
  owner: string,
  repo: string,
  filePath: string,
  ref: string,
  token: string,
  options: GitHubClientOptions = {}
): Promise<string | null> {
  const baseUrl = options.apiBaseUrl ?? GITHUB_API_BASE;
  const url = `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodeRepoPath(filePath)}?ref=${encodeURIComponent(ref)}`;
  const res = await githubFetch(
    url,
    {
      method: "GET",
      headers: buildGitHubHeaders(token, "application/vnd.github.raw+json")
    },
    options
  );
  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    return null;
  }

  const text = await res.text();
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      const parsed = JSON.parse(text) as {
        type?: string;
        encoding?: string;
        content?: string;
      };
      if (parsed.encoding === "base64" && typeof parsed.content === "string") {
        return decodeBase64Utf8(parsed.content);
      }
    } catch {
      // return raw JSON text (e.g. package.json returned via raw header)
    }
  }
  return text;
}

/**
 * Formats a concise sticky PR comment (`<= 5` summary lines above `<details>`).
 */
export function formatStickyComment(verdict: RiskVerdict): string {
  const fromLabel = verdict.from_version ?? "unknown";
  const changelogNote = verdict.changelog_missing
    ? "missing (404)"
    : verdict.release_url
      ? `[Release Notes](${verdict.release_url})`
      : "checked";
  const llmNote = verdict.llm_used
    ? `gemini ($${verdict.est_llm_usd.toFixed(4)})`
    : "deterministic ($0.00)";
  const cleanSummary = verdict.summary
    .replace(/\r?\n+/g, " ")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .trim();

  const summaryLines = [
    STICKY_COMMENT_MARKER,
    `### Dep Risk Bot: **${verdict.verdict}** — \`${verdict.package_name}\` (\`${fromLabel}\` → \`${verdict.to_version}\`, \`${verdict.ecosystem}\`, \`${verdict.dependency_scope}\`)`,
    cleanSummary,
    `Scope: \`${verdict.dependency_scope}\` | Changelog: ${changelogNote} | Head: \`${verdict.head_sha.slice(0, 7)}\` | Cost: ${llmNote}`
  ];

  const callsiteRows =
    verdict.callsites.length > 0
      ? verdict.callsites
          .map(
            (cs) =>
              `- \`${cs.file}:${cs.line}\`${cs.matched_symbol ? ` (\`${cs.matched_symbol}\`)` : ""}: \`${cs.snippet.replace(/`/g, "'")}\``
          )
          .join("\n")
      : "- No direct callsites detected in scanned repository files.";

  const repoRow = verdict.resolved_repo_url
    ? `- Upstream repository: ${verdict.resolved_repo_url}`
    : "- Upstream repository: unresolved";

  return [
    ...summaryLines,
    "",
    "<details>",
    `<summary>Callsites (${verdict.callsites.length}) &amp; evaluation details</summary>`,
    "",
    repoRow,
    `- Evaluated at: ${verdict.evaluated_at}`,
    "",
    "**Callsites:**",
    callsiteRows,
    "</details>"
  ].join("\n");
}

/**
 * Verifies PR head SHA is not superseded, then creates or updates the single sticky comment.
 */
export async function upsertStickyComment(
  owner: string,
  repo: string,
  pullNumber: number,
  token: string,
  expectedHeadSha: string,
  body: string,
  options: GitHubClientOptions = {}
): Promise<StickyCommentResult> {
  const latestPr = await getPullRequest(owner, repo, pullNumber, token, options);
  if (latestPr.state !== "open" || latestPr.head.sha !== expectedHeadSha) {
    return { status: "superseded", commentId: null };
  }

  const baseUrl = options.apiBaseUrl ?? GITHUB_API_BASE;
  const listRes = await githubFetch(
    `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${pullNumber}/comments?per_page=100`,
    {
      method: "GET",
      headers: buildGitHubHeaders(token)
    },
    options
  );
  if (!listRes.ok) {
    throw new Error(`GitHub list comments failed (${listRes.status})`);
  }

  const comments = (await listRes.json()) as Array<{ id: number; body?: string }>;
  const existing = comments.find((c) => c.body?.includes(STICKY_COMMENT_MARKER));

  if (existing) {
    const patchRes = await githubFetch(
      `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${existing.id}`,
      {
        method: "PATCH",
        headers: {
          ...buildGitHubHeaders(token),
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ body })
      },
      options
    );
    if (!patchRes.ok) {
      throw new Error(`GitHub update comment failed (${patchRes.status})`);
    }
    return { status: "updated", commentId: existing.id };
  }

  const createRes = await githubFetch(
    `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${pullNumber}/comments`,
    {
      method: "POST",
      headers: {
        ...buildGitHubHeaders(token),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ body })
    },
    options
  );
  if (!createRes.ok) {
    throw new Error(`GitHub create comment failed (${createRes.status})`);
  }
  const created = (await createRes.json()) as { id?: number };
  return { status: "created", commentId: created.id ?? null };
}
