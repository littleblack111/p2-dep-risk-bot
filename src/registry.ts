import { getCachedHttp, putCachedHttp } from "./db.js";
import type { Ecosystem, RegistryMetadata, ReleaseNotesResult } from "./types.js";

const DEFAULT_TIMEOUT_MS = 8000;
const MAX_CACHE_BODY_CHARS = 512_000;
const USER_AGENT = "p2-dep-risk-bot/0.1.0 (https://github.com/p2-dep-risk-bot)";

export interface RegistryClientOptions {
  db?: D1Database | null;
  fetchFn?: typeof fetch;
  githubToken?: string | null;
  timeoutMs?: number;
}

export interface NormalizedRepoInfo {
  repoUrl: string;
  owner: string | null;
  repo: string | null;
  directory: string | null;
}

/**
 * Normalizes messy registry repository URLs (`git+https://`, `git://`, `git@github.com:`, etc.)
 * into a canonical HTTPS repository URL and optional GitHub `owner`/`repo`/`directory`.
 */
export function normalizeRepoUrl(
  rawUrl: string | null | undefined,
  explicitDirectory?: string | null
): NormalizedRepoInfo | null {
  if (!rawUrl || typeof rawUrl !== "string") {
    return null;
  }
  let candidate = rawUrl.trim();
  if (!candidate) {
    return null;
  }

  if (candidate.startsWith("github:")) {
    candidate = `https://github.com/${candidate.slice("github:".length)}`;
  } else if (/^git@([^:]+):(.+)$/i.test(candidate)) {
    candidate = candidate.replace(/^git@([^:]+):(.+)$/i, "https://$1/$2");
  } else if (candidate.startsWith("git+ssh://git@")) {
    candidate = "https://" + candidate.slice("git+ssh://git@".length);
  } else if (candidate.startsWith("ssh://git@")) {
    candidate = "https://" + candidate.slice("ssh://git@".length);
  } else if (candidate.startsWith("git+https://") || candidate.startsWith("git+http://")) {
    candidate = candidate.slice("git+".length);
  } else if (candidate.startsWith("git://")) {
    candidate = "https://" + candidate.slice("git://".length);
  }

  if (candidate.startsWith("http://")) {
    candidate = "https://" + candidate.slice("http://".length);
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  let path = parsed.pathname.replace(/\/+$/g, "");
  if (path.endsWith(".git")) {
    path = path.slice(0, -4);
  }

  if (host === "github.com" || host === "www.github.com") {
    const segments = path.split("/").filter(Boolean);
    if (segments.length < 2) {
      return null;
    }
    const owner = segments[0]!;
    const repo = segments[1]!.replace(/\.git$/i, "");
    let directory = explicitDirectory?.replace(/^\/+|\/+$/g, "") || null;
    if (!directory && segments.length >= 4 && (segments[2] === "tree" || segments[2] === "blob")) {
      directory = segments.slice(4).join("/") || null;
    }
    return {
      repoUrl: `https://github.com/${owner}/${repo}`,
      owner,
      repo,
      directory
    };
  }

  if (host === "gitlab.com" || host === "bitbucket.org" || host === "codeberg.org") {
    const segments = path.split("/").filter(Boolean);
    if (segments.length >= 2) {
      return {
        repoUrl: `https://${host}/${segments[0]}/${segments[1]}`,
        owner: null,
        repo: null,
        directory: explicitDirectory ?? null
      };
    }
  }

  return {
    repoUrl: `https://${parsed.host}${path}`,
    owner: null,
    repo: null,
    directory: explicitDirectory ?? null
  };
}

interface CachedFetchResult {
  ok: boolean;
  status: number;
  body: string;
}

async function fetchWithEtagCache(
  url: string,
  options: RegistryClientOptions,
  extraHeaders: Record<string, string> = {}
): Promise<CachedFetchResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const db = options.db ?? null;

  const cached = db ? await getCachedHttp(db, url) : null;
  const headers: Record<string, string> = {
    "User-Agent": USER_AGENT,
    ...extraHeaders
  };
  if (cached?.etag) {
    headers["If-None-Match"] = cached.etag;
  }

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    return { ok: false, status: 0, body: "" };
  }

  if (res.status === 304 && cached) {
    return { ok: true, status: 200, body: cached.body };
  }

  if (!res.ok) {
    return { ok: false, status: res.status, body: "" };
  }

  const body = await res.text();
  if (db && body.length <= MAX_CACHE_BODY_CHARS) {
    const etag = res.headers.get("etag");
    await putCachedHttp(db, url, etag, body);
  }
  return { ok: true, status: res.status, body };
}

function escapeGoModulePath(modulePath: string): string {
  return modulePath.replace(/[A-Z]/g, (ch) => `!${ch.toLowerCase()}`);
}

function encodeNpmPackage(pkg: string): string {
  if (pkg.startsWith("@")) {
    return `@${encodeURIComponent(pkg.slice(1))}`;
  }
  return encodeURIComponent(pkg);
}

function pickPyPiRepoCandidate(info: Record<string, unknown>): string | null {
  const projectUrls = info["project_urls"];
  if (projectUrls && typeof projectUrls === "object" && !Array.isArray(projectUrls)) {
    const entries = Object.entries(projectUrls as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    );

    const priorityLabels = [
      "source",
      "source code",
      "repository",
      "code",
      "github",
      "homepage",
      "home",
      "bug tracker",
      "issues"
    ];
    for (const label of priorityLabels) {
      const hit = entries.find(([k]) => k.trim().toLowerCase() === label);
      if (hit) {
        const normalized = normalizeRepoUrl(hit[1]);
        if (normalized?.owner || normalized?.repoUrl.includes("gitlab.com")) {
          return hit[1];
        }
      }
    }

    for (const [, val] of entries) {
      const normalized = normalizeRepoUrl(val);
      if (normalized?.owner) {
        return val;
      }
    }
  }

  for (const field of ["home_page", "project_url"]) {
    const val = info[field];
    if (typeof val === "string") {
      const normalized = normalizeRepoUrl(val);
      if (normalized?.owner) {
        return val;
      }
    }
  }
  return null;
}

/**
 * Resolves the canonical source repository URL for a package across npm, PyPI, crates.io, or Go modules.
 */
export async function resolveCanonicalRepoUrl(
  ecosystem: Ecosystem,
  packageName: string,
  version: string,
  options: RegistryClientOptions = {}
): Promise<RegistryMetadata> {
  if (ecosystem === "npm") {
    const url = `https://registry.npmjs.org/${encodeNpmPackage(packageName)}`;
    const res = await fetchWithEtagCache(url, options, { Accept: "application/json" });
    if (!res.ok) {
      return { ecosystem, packageName, resolvedRepoUrl: null, repoDirectory: null };
    }
    try {
      const data = JSON.parse(res.body) as {
        repository?: string | { url?: string; directory?: string };
        homepage?: string;
        bugs?: { url?: string };
      };
      const rawRepo =
        typeof data.repository === "string"
          ? data.repository
          : data.repository?.url ?? data.bugs?.url ?? data.homepage ?? null;
      const dir = typeof data.repository === "object" ? data.repository?.directory ?? null : null;
      const norm = normalizeRepoUrl(rawRepo, dir);
      return {
        ecosystem,
        packageName,
        resolvedRepoUrl: norm?.repoUrl ?? null,
        repoDirectory: norm?.directory ?? null
      };
    } catch {
      return { ecosystem, packageName, resolvedRepoUrl: null, repoDirectory: null };
    }
  }

  if (ecosystem === "pypi") {
    const url = `https://pypi.org/pypi/${encodeURIComponent(packageName)}/json`;
    const res = await fetchWithEtagCache(url, options, { Accept: "application/json" });
    if (!res.ok) {
      return { ecosystem, packageName, resolvedRepoUrl: null, repoDirectory: null };
    }
    try {
      const data = JSON.parse(res.body) as { info?: Record<string, unknown> };
      const rawRepo = data.info ? pickPyPiRepoCandidate(data.info) : null;
      const norm = normalizeRepoUrl(rawRepo);
      return {
        ecosystem,
        packageName,
        resolvedRepoUrl: norm?.repoUrl ?? null,
        repoDirectory: norm?.directory ?? null
      };
    } catch {
      return { ecosystem, packageName, resolvedRepoUrl: null, repoDirectory: null };
    }
  }

  if (ecosystem === "cargo") {
    const url = `https://crates.io/api/v1/crates/${encodeURIComponent(packageName)}`;
    const res = await fetchWithEtagCache(url, options, { Accept: "application/json" });
    if (!res.ok) {
      return { ecosystem, packageName, resolvedRepoUrl: null, repoDirectory: null };
    }
    try {
      const data = JSON.parse(res.body) as {
        crate?: { repository?: string | null; homepage?: string | null };
      };
      const rawRepo = data.crate?.repository ?? data.crate?.homepage ?? null;
      const norm = normalizeRepoUrl(rawRepo);
      return {
        ecosystem,
        packageName,
        resolvedRepoUrl: norm?.repoUrl ?? null,
        repoDirectory: norm?.directory ?? null
      };
    } catch {
      return { ecosystem, packageName, resolvedRepoUrl: null, repoDirectory: null };
    }
  }

  // gomod
  const ghDirect = packageName.match(/^github\.com\/([^/]+)\/([^/]+)(?:\/(.*))?$/i);
  if (ghDirect?.[1] && ghDirect[2]) {
    const rest = ghDirect[3] ?? "";
    const subParts = rest.split("/").filter(Boolean);
    const nonMajor = subParts.filter((part) => !/^v\d+$/.test(part));
    return {
      ecosystem,
      packageName,
      resolvedRepoUrl: `https://github.com/${ghDirect[1]}/${ghDirect[2]}`,
      repoDirectory: nonMajor.length > 0 ? nonMajor.join("/") : null
    };
  }

  const goVer = version.startsWith("v") ? version : `v${version}`;
  const proxyUrl = `https://proxy.golang.org/${escapeGoModulePath(packageName)}/@v/${encodeURIComponent(goVer)}.info`;
  const proxyRes = await fetchWithEtagCache(proxyUrl, options, { Accept: "application/json" });
  if (proxyRes.ok) {
    try {
      const data = JSON.parse(proxyRes.body) as {
        Origin?: { URL?: string; Subdir?: string };
      };
      if (data.Origin?.URL) {
        const norm = normalizeRepoUrl(data.Origin.URL, data.Origin.Subdir ?? null);
        if (norm) {
          return {
            ecosystem,
            packageName,
            resolvedRepoUrl: norm.repoUrl,
            repoDirectory: norm.directory
          };
        }
      }
    } catch {
      // fall through
    }
  }

  return { ecosystem, packageName, resolvedRepoUrl: null, repoDirectory: null };
}

/**
 * Generates candidate Git release tag strings for a package bump.
 */
export function buildReleaseTagCandidates(
  packageName: string,
  version: string,
  repoDirectory?: string | null
): string[] {
  const cleanVer = version.replace(/^v(?=\d)/i, "").replace(/\+incompatible$/i, "");
  const candidates = new Set<string>([
    `v${cleanVer}`,
    cleanVer,
    `${packageName}@${cleanVer}`,
    `${packageName}-v${cleanVer}`
  ]);

  if (packageName.startsWith("@") && packageName.includes("/")) {
    const unscoped = packageName.split("/")[1]!;
    candidates.add(`${unscoped}@${cleanVer}`);
    candidates.add(`${unscoped}-v${cleanVer}`);
  }

  if (repoDirectory) {
    const cleanDir = repoDirectory.replace(/^\/+|\/+$/g, "");
    if (cleanDir) {
      candidates.add(`${cleanDir}/v${cleanVer}`);
      candidates.add(`${cleanDir}-v${cleanVer}`);
    }
  }

  return Array.from(candidates);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Extracts the relevant version section from a Markdown CHANGELOG file.
 */
export function extractChangelogSection(markdown: string, version: string): string | null {
  const cleanVer = version.replace(/^v(?=\d)/i, "").replace(/\+incompatible$/i, "");
  const verPattern = escapeRegExp(cleanVer);
  const headingRegex = new RegExp(
    `^(#{1,4})\\s+.*?(?:\\[v?${verPattern}\\]|\\bv?${verPattern}\\b)(?:[^0-9.]|$)`,
    "i"
  );

  const lines = markdown.split(/\r?\n/);
  let startIdx = -1;
  let headingLevel = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = line.match(headingRegex);
    if (m?.[1]) {
      startIdx = i;
      headingLevel = m[1].length;
      break;
    }
  }

  if (startIdx < 0) {
    return null;
  }

  const collected: string[] = [lines[startIdx]!];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    const nextHeading = line.match(/^(#{1,4})\s+/);
    if (nextHeading?.[1] && nextHeading[1].length <= headingLevel) {
      break;
    }
    collected.push(line);
    if (collected.length >= 120) {
      break;
    }
  }

  const section = collected.join("\n").trim();
  return section.length > 0 ? section : null;
}

/**
 * Fetches upstream release notes or CHANGELOG.md entries using ETag caching.
 * Never fabricates release notes on 404: returns `changelogMissing: true` so the caller guards against emitting `SAFE`.
 */
export async function fetchReleaseNotes(
  ecosystem: Ecosystem,
  packageName: string,
  version: string,
  options: RegistryClientOptions = {}
): Promise<ReleaseNotesResult> {
  const metadata = await resolveCanonicalRepoUrl(ecosystem, packageName, version, options);
  const norm = normalizeRepoUrl(metadata.resolvedRepoUrl, metadata.repoDirectory);

  if (!norm || !norm.owner || !norm.repo) {
    return {
      resolvedRepoUrl: metadata.resolvedRepoUrl,
      releaseUrl: null,
      changelogText: "",
      changelogMissing: true
    };
  }

  const ghHeaders: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28"
  };
  if (options.githubToken) {
    ghHeaders["Authorization"] = `Bearer ${options.githubToken}`;
  }

  const tags = buildReleaseTagCandidates(packageName, version, norm.directory);
  let fallbackHtmlUrl: string | null = null;

  for (const tag of tags) {
    const releaseApiUrl = `https://api.github.com/repos/${norm.owner}/${norm.repo}/releases/tags/${encodeURIComponent(tag)}`;
    const res = await fetchWithEtagCache(releaseApiUrl, options, ghHeaders);
    if (!res.ok) {
      continue;
    }
    try {
      const release = JSON.parse(res.body) as { body?: string | null; html_url?: string | null };
      const notes = release.body?.trim() ?? "";
      if (release.html_url) {
        fallbackHtmlUrl = fallbackHtmlUrl ?? release.html_url;
      }
      if (notes.length > 0) {
        return {
          resolvedRepoUrl: norm.repoUrl,
          releaseUrl: release.html_url ?? fallbackHtmlUrl,
          changelogText: notes,
          changelogMissing: false
        };
      }
    } catch {
      // continue checking other tag variants
    }
  }

  const changelogPaths: string[] = [];
  if (norm.directory) {
    changelogPaths.push(`${norm.directory}/CHANGELOG.md`);
  }
  changelogPaths.push("CHANGELOG.md", "CHANGES.md");

  for (const path of changelogPaths) {
    const rawUrl = `https://raw.githubusercontent.com/${norm.owner}/${norm.repo}/HEAD/${path}`;
    const res = await fetchWithEtagCache(rawUrl, options);
    if (!res.ok) {
      continue;
    }
    const section = extractChangelogSection(res.body, version);
    if (section) {
      return {
        resolvedRepoUrl: norm.repoUrl,
        releaseUrl: fallbackHtmlUrl ?? `${norm.repoUrl}/blob/HEAD/${path}`,
        changelogText: section,
        changelogMissing: false
      };
    }
  }

  return {
    resolvedRepoUrl: norm.repoUrl,
    releaseUrl: fallbackHtmlUrl,
    changelogText: "",
    changelogMissing: true
  };
}
