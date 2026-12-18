import type {
  DependencyBump,
  DependencyScope,
  Ecosystem,
  GitHubPullRequest,
  GitHubPullRequestFile
} from "./types.js";

const BOT_LOGINS = new Set([
  "dependabot[bot]",
  "dependabot-preview[bot]",
  "renovate[bot]",
  "mend-renovate[bot]"
]);

export const ALLOWED_ECOSYSTEMS: ReadonlySet<Ecosystem> = new Set([
  "npm",
  "pypi",
  "cargo",
  "gomod"
]);

export interface ClassifiedDepFile {
  ecosystem: Ecosystem;
  kind: "manifest" | "lockfile";
  manifestDir: string;
  basename: string;
}

/**
 * Returns `true` if the PR was authored by Dependabot or Renovate.
 */
export function isDependencyBotPr(pr: GitHubPullRequest): boolean {
  const login = pr.user?.login?.trim().toLowerCase() ?? "";
  return BOT_LOGINS.has(login);
}

/**
 * Normalizes a package name according to ecosystem rules for reliable manifest/lockfile matching.
 */
export function normalizePackageName(ecosystem: Ecosystem, name: string): string {
  const trimmed = name.trim();
  switch (ecosystem) {
    case "npm":
      return trimmed.toLowerCase();
    case "pypi":
      return trimmed.toLowerCase().replace(/[-_.]+/g, "-");
    case "cargo":
      return trimmed.toLowerCase().replace(/_/g, "-");
    case "gomod":
      return trimmed;
  }
}

/**
 * Classifies a repository file path into one of the whitelisted ecosystems (`npm`, `pypi`, `cargo`, `gomod`).
 */
export function classifyDependencyFile(filepath: string): ClassifiedDepFile | null {
  const normalized = filepath.replace(/\\/g, "/");
  if (
    normalized.includes("node_modules/") ||
    normalized.includes("/.venv/") ||
    normalized.startsWith(".venv/") ||
    normalized.includes("/target/") ||
    normalized.startsWith("target/") ||
    normalized.includes("/vendor/") ||
    normalized.startsWith("vendor/")
  ) {
    return null;
  }

  const lastSlash = normalized.lastIndexOf("/");
  const manifestDir = lastSlash >= 0 ? normalized.slice(0, lastSlash) : "";
  const basename = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const lower = basename.toLowerCase();

  if (lower === "package.json") {
    return { ecosystem: "npm", kind: "manifest", manifestDir, basename };
  }
  if (
    lower === "package-lock.json" ||
    lower === "npm-shrinkwrap.json" ||
    lower === "pnpm-lock.yaml" ||
    lower === "yarn.lock"
  ) {
    return { ecosystem: "npm", kind: "lockfile", manifestDir, basename };
  }
  if (
    lower === "pyproject.toml" ||
    /^requirements(?:[-_.].+)?\.txt$/i.test(lower) ||
    /(?:^|\/)requirements\/[^/]+\.txt$/i.test(normalized)
  ) {
    const reqDir =
      /(?:^|\/)requirements\/[^/]+\.txt$/i.test(normalized) && manifestDir.endsWith("requirements")
        ? manifestDir.slice(0, Math.max(0, manifestDir.lastIndexOf("/")))
        : manifestDir;
    return { ecosystem: "pypi", kind: "manifest", manifestDir: reqDir, basename };
  }
  if (lower === "poetry.lock" || lower === "uv.lock") {
    return { ecosystem: "pypi", kind: "lockfile", manifestDir, basename };
  }
  if (lower === "cargo.toml") {
    return { ecosystem: "cargo", kind: "manifest", manifestDir, basename };
  }
  if (lower === "cargo.lock") {
    return { ecosystem: "cargo", kind: "lockfile", manifestDir, basename };
  }
  if (lower === "go.mod") {
    return { ecosystem: "gomod", kind: "manifest", manifestDir, basename };
  }
  if (lower === "go.sum") {
    return { ecosystem: "gomod", kind: "lockfile", manifestDir, basename };
  }

  return null;
}

function stripTomlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "#" && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function extractPep508Name(spec: string): string | null {
  const cleaned = spec.split(";")[0]?.trim() ?? "";
  if (!cleaned) {
    return null;
  }
  const match = cleaned.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/);
  return match?.[1] ? normalizePackageName("pypi", match[1]) : null;
}

function extractTomlStringLiterals(raw: string): string[] {
  const values: string[] = [];
  const regex = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    const val = match[1] ?? match[2];
    if (val !== undefined) {
      values.push(val);
    }
  }
  return values;
}

/**
 * Extracts direct package names from `package.json`.
 */
export function parsePackageJsonDirectDeps(content: string): Set<string> {
  const deps = new Set<string>();
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(content) as Record<string, unknown>;
  } catch {
    return deps;
  }
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies"
  ]) {
    const block = parsed[field];
    if (block && typeof block === "object" && !Array.isArray(block)) {
      for (const key of Object.keys(block)) {
        deps.add(normalizePackageName("npm", key));
      }
    }
  }
  return deps;
}

/**
 * Extracts direct package names from `requirements*.txt`.
 */
export function parseRequirementsTxtDirectDeps(content: string): Set<string> {
  const deps = new Set<string>();
  const rawLines = content.replace(/\\\r?\n/g, " ").split(/\r?\n/);
  for (const rawLine of rawLines) {
    const line = stripTomlComment(rawLine).trim();
    if (!line || line.startsWith("-r ") || line.startsWith("--") || line.startsWith("-c ")) {
      continue;
    }
    if (line.startsWith("-e ") || line.startsWith("--editable")) {
      const eggMatch = line.match(/#egg=([A-Za-z0-9._-]+)/);
      if (eggMatch?.[1]) {
        deps.add(normalizePackageName("pypi", eggMatch[1]));
      }
      continue;
    }
    const name = extractPep508Name(line);
    if (name) {
      deps.add(name);
    }
  }
  return deps;
}

function countUnquotedBrackets(fragment: string, initialDepth: number): number {
  let depth = initialDepth;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < fragment.length; i++) {
    const ch = fragment[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "[") depth++;
      else if (ch === "]") depth--;
    }
  }
  return depth;
}

/**
 * Extracts direct package names from `pyproject.toml` (PEP 621, optional-dependencies, dependency-groups, Poetry).
 */
export function parsePyprojectTomlDirectDeps(content: string): Set<string> {
  const deps = new Set<string>();
  const lines = content.split(/\r?\n/);
  let currentSection = "";
  let collectingArray = false;
  let bracketDepth = 0;
  let arrayBuffer = "";

  const flushArray = () => {
    for (const item of extractTomlStringLiterals(arrayBuffer)) {
      const pkg = extractPep508Name(item);
      if (pkg) {
        deps.add(pkg);
      }
    }
    collectingArray = false;
    bracketDepth = 0;
    arrayBuffer = "";
  };

  for (const rawLine of lines) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) {
      continue;
    }

    if (collectingArray) {
      arrayBuffer += " " + line;
      bracketDepth = countUnquotedBrackets(line, bracketDepth);
      if (bracketDepth <= 0) {
        flushArray();
      }
      continue;
    }

    const sectionMatch = line.match(/^\[([^\]]+)\]$/);
    if (sectionMatch?.[1]) {
      currentSection = sectionMatch[1].trim().toLowerCase();
      continue;
    }

    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = line.slice(0, eqIdx).trim().replace(/^["']|["']$/g, "");
    const rhs = line.slice(eqIdx + 1).trim();

    const isArraySection =
      (currentSection === "project" && key.toLowerCase() === "dependencies") ||
      currentSection === "project.optional-dependencies" ||
      currentSection === "dependency-groups";

    if (isArraySection && rhs.startsWith("[")) {
      arrayBuffer = rhs;
      bracketDepth = countUnquotedBrackets(rhs, 0);
      if (bracketDepth <= 0) {
        flushArray();
      } else {
        collectingArray = true;
      }
      continue;
    }

    const isPoetryDepsSection =
      currentSection === "tool.poetry.dependencies" ||
      currentSection === "tool.poetry.dev-dependencies" ||
      /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(currentSection);

    if (isPoetryDepsSection && key.toLowerCase() !== "python") {
      deps.add(normalizePackageName("pypi", key));
    }
  }

  return deps;
}

/**
 * Extracts direct crate names from `Cargo.toml`.
 */
export function parseCargoTomlDirectDeps(content: string): Set<string> {
  const deps = new Set<string>();
  const lines = content.split(/\r?\n/);
  let currentSection = "";

  const isDirectTable = (sec: string) =>
    sec === "dependencies" ||
    sec === "dev-dependencies" ||
    sec === "build-dependencies" ||
    sec === "workspace.dependencies" ||
    /^target\.[^.]+\.(?:dependencies|dev-dependencies|build-dependencies)$/.test(sec);

  const subtableMatch = (sec: string): string | null => {
    const m = sec.match(
      /^(?:workspace\.|target\.[^.]+\.)?(?:dependencies|dev-dependencies|build-dependencies)\.([A-Za-z0-9_-]+)$/
    );
    return m?.[1] ?? null;
  };

  for (const rawLine of lines) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) {
      continue;
    }
    const sectionMatch = line.match(/^\[([^\]]+)\]$/);
    if (sectionMatch?.[1]) {
      currentSection = sectionMatch[1].trim().toLowerCase();
      const subCrate = subtableMatch(currentSection);
      if (subCrate) {
        deps.add(normalizePackageName("cargo", subCrate));
      }
      continue;
    }

    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = line.slice(0, eqIdx).trim().replace(/^["']|["']$/g, "");
    const rhs = line.slice(eqIdx + 1).trim();

    if (isDirectTable(currentSection)) {
      deps.add(normalizePackageName("cargo", key));
      const pkgAlias = rhs.match(/\bpackage\s*=\s*["']([^"']+)["']/);
      if (pkgAlias?.[1]) {
        deps.add(normalizePackageName("cargo", pkgAlias[1]));
      }
    } else if (subtableMatch(currentSection) && key.toLowerCase() === "package") {
      const pkgName = rhs.match(/^["']([^"']+)["']/);
      if (pkgName?.[1]) {
        deps.add(normalizePackageName("cargo", pkgName[1]));
      }
    }
  }

  return deps;
}

/**
 * Extracts direct and indirect Go modules from `go.mod`.
 * Modules annotated with `// indirect` are excluded from `direct`.
 */
export function parseGoModDirectDeps(content: string): {
  direct: Set<string>;
  indirect: Set<string>;
} {
  const direct = new Set<string>();
  const indirect = new Set<string>();
  const lines = content.split(/\r?\n/);
  let inRequireBlock = false;

  const parseLine = (raw: string) => {
    const isIndirect = /\/\/\s*indirect\b/.test(raw);
    const code = raw.split("//")[0]?.trim() ?? "";
    if (!code) {
      return;
    }
    const match = code.match(/^(?:require\s+)?([A-Za-z0-9._~:/-]+)\s+v[^\s]+/);
    if (match?.[1]) {
      if (isIndirect) {
        indirect.add(match[1]);
      } else {
        direct.add(match[1]);
      }
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("//")) {
      continue;
    }
    if (!inRequireBlock && /^require\s*\($/.test(trimmed)) {
      inRequireBlock = true;
      continue;
    }
    if (inRequireBlock) {
      if (trimmed.startsWith(")")) {
        inRequireBlock = false;
        continue;
      }
      parseLine(rawLine);
      continue;
    }
    if (trimmed.startsWith("require ")) {
      parseLine(rawLine);
    }
  }

  return { direct, indirect };
}

/**
 * Dispatches manifest content to the appropriate ecosystem parser.
 */
export function parseManifestDirectDeps(
  ecosystem: Ecosystem,
  filename: string,
  content: string
): Set<string> {
  const lower = filename.toLowerCase();
  switch (ecosystem) {
    case "npm":
      return parsePackageJsonDirectDeps(content);
    case "pypi":
      return lower.endsWith("pyproject.toml")
        ? parsePyprojectTomlDirectDeps(content)
        : parseRequirementsTxtDirectDeps(content);
    case "cargo":
      return parseCargoTomlDirectDeps(content);
    case "gomod":
      return parseGoModDirectDeps(content).direct;
  }
}

function cleanVersionSpec(raw: string): string {
  return raw
    .trim()
    .replace(/^[\^~>=<v!]+/i, "")
    .replace(/["',;]/g, "")
    .trim();
}

function recordBumpPair(
  map: Map<string, { name: string; from: string | null; to: string | null }>,
  ecosystem: Ecosystem,
  name: string,
  side: "from" | "to",
  version: string
): void {
  const cleaned = version.trim().replace(/^v(?=\d)/i, "");
  if (!cleaned) {
    return;
  }
  const key = normalizePackageName(ecosystem, name);
  const existing = map.get(key) ?? { name, from: null, to: null };
  if (side === "from") {
    existing.from = existing.from ?? cleaned;
  } else {
    existing.to = cleaned;
  }
  map.set(key, existing);
}

function collectBumpsFromMap(
  map: Map<string, { name: string; from: string | null; to: string | null }>,
  ecosystem: Ecosystem,
  manifestDir: string,
  sourceFile: string
): DependencyBump[] {
  const bumps: DependencyBump[] = [];
  for (const entry of map.values()) {
    if (entry.to && entry.from !== entry.to) {
      bumps.push({
        packageName: entry.name,
        ecosystem,
        fromVersion: entry.from,
        toVersion: entry.to,
        manifestDir,
        sourceFile
      });
    }
  }
  return bumps;
}

function parsePackageJsonPatch(
  patch: string,
  manifestDir: string,
  filename: string
): DependencyBump[] {
  const map = new Map<string, { name: string; from: string | null; to: string | null }>();
  const ignoredKeys = new Set([
    "version",
    "name",
    "description",
    "license",
    "main",
    "module",
    "types",
    "packageManager",
    "node"
  ]);
  let inNonDepBlock = false;
  for (const line of patch.split(/\r?\n/)) {
    const body = line.startsWith("-") || line.startsWith("+") || line.startsWith(" ")
      ? line.slice(1)
      : line;
    const sectionHeader = body.match(/^\s*"(engines|scripts|dependencies|devDependencies|peerDependencies|optionalDependencies)"\s*:\s*\{/);
    if (sectionHeader?.[1]) {
      inNonDepBlock = sectionHeader[1] === "engines" || sectionHeader[1] === "scripts";
      continue;
    }
    if (/^\s*\},?\s*$/.test(body)) {
      inNonDepBlock = false;
      continue;
    }
    if (inNonDepBlock) {
      continue;
    }
    const sign = line[0];
    if (sign !== "-" && sign !== "+") {
      continue;
    }
    const m = body.match(/^\s*"([^"]+)"\s*:\s*"([^"]+)"/);
    if (!m?.[1] || !m[2] || ignoredKeys.has(m[1])) {
      continue;
    }
    const ver = cleanVersionSpec(m[2]);
    if (!/^\d+\.\d+/.test(ver)) {
      continue;
    }
    recordBumpPair(map, "npm", m[1], sign === "-" ? "from" : "to", ver);
  }
  return collectBumpsFromMap(map, "npm", manifestDir, filename);
}

function parsePackageLockPatch(
  patch: string,
  manifestDir: string,
  filename: string
): DependencyBump[] {
  const map = new Map<string, { name: string; from: string | null; to: string | null }>();
  let currentPkg: string | null = null;

  const extractPkgFromKey = (key: string): string | null => {
    const idx = key.lastIndexOf("node_modules/");
    if (idx >= 0) {
      return key.slice(idx + "node_modules/".length) || null;
    }
    if (!key.includes("/") || key.startsWith("@")) {
      if (key !== "packages" && key !== "dependencies") {
        return key;
      }
    }
    return null;
  };

  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("@@")) {
      const ctxMatch = line.match(/@@[^@]*@@\s*(.*)/);
      const keyMatch = ctxMatch?.[1]?.match(/"([^"]+)":\s*\{/);
      if (keyMatch?.[1]) {
        currentPkg = extractPkgFromKey(keyMatch[1]);
      }
      continue;
    }
    const sign = line[0];
    const body = sign === "-" || sign === "+" || sign === " " ? line.slice(1) : line;
    const keyMatch = body.match(/^\s*"([^"]+)"\s*:\s*\{/);
    if (keyMatch?.[1]) {
      const pkg = extractPkgFromKey(keyMatch[1]);
      if (pkg) {
        currentPkg = pkg;
      }
      continue;
    }
    if ((sign === "-" || sign === "+") && currentPkg) {
      const verMatch = body.match(/^\s*"version"\s*:\s*"([^"]+)"/);
      if (verMatch?.[1]) {
        recordBumpPair(map, "npm", currentPkg, sign === "-" ? "from" : "to", verMatch[1]);
      }
    }
  }
  return collectBumpsFromMap(map, "npm", manifestDir, filename);
}

function parsePnpmLockPatch(
  patch: string,
  manifestDir: string,
  filename: string
): DependencyBump[] {
  const map = new Map<string, { name: string; from: string | null; to: string | null }>();
  let currentImporterPkg: string | null = null;

  for (const line of patch.split(/\r?\n/)) {
    const sign = line[0];
    const body = sign === "-" || sign === "+" || sign === " " ? line.slice(1) : line;

    const pkgKeyMatch = body.match(/^\s*['"]?\/?((?:@[^/@'"\s]+\/)?[^/@'"\s:(]+)@(\d[^'"()\s:]*)['"]?:/);
    if ((sign === "-" || sign === "+") && pkgKeyMatch?.[1] && pkgKeyMatch[2]) {
      recordBumpPair(map, "npm", pkgKeyMatch[1], sign === "-" ? "from" : "to", pkgKeyMatch[2]);
      continue;
    }

    const pkgNameHeader = body.match(/^\s{2,8}((?:@[^/\s:]+\/)?[A-Za-z0-9._-]+):\s*$/);
    if (pkgNameHeader?.[1] && pkgNameHeader[1] !== "dependencies" && pkgNameHeader[1] !== "devDependencies") {
      currentImporterPkg = pkgNameHeader[1];
      continue;
    }

    if ((sign === "-" || sign === "+") && currentImporterPkg) {
      const verMatch = body.match(/^\s+version:\s*['"]?(\d[^'"()\s]+)['"]?/);
      if (verMatch?.[1]) {
        recordBumpPair(map, "npm", currentImporterPkg, sign === "-" ? "from" : "to", verMatch[1]);
      }
    }
  }
  return collectBumpsFromMap(map, "npm", manifestDir, filename);
}

function parseYarnLockPatch(
  patch: string,
  manifestDir: string,
  filename: string
): DependencyBump[] {
  const map = new Map<string, { name: string; from: string | null; to: string | null }>();
  let currentPkg: string | null = null;

  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("@@")) {
      const ctxMatch = line.match(/@@[^@]*@@\s*(.*)/);
      const headerMatch = ctxMatch?.[1]?.match(/^"?((?:@[^/@\s"]+\/)?[^/@\s":]+)@/);
      if (headerMatch?.[1]) {
        currentPkg = headerMatch[1];
      }
      continue;
    }
    const sign = line[0];
    const body = sign === "-" || sign === "+" || sign === " " ? line.slice(1) : line;

    const headerMatch = body.match(/^"?((?:@[^/@\s"]+\/)?[^/@\s":]+)@[^:]+:\s*$/);
    if (headerMatch?.[1]) {
      currentPkg = headerMatch[1];
      continue;
    }
    if ((sign === "-" || sign === "+") && currentPkg) {
      const verMatch = body.match(/^\s+version(?:\s+|:)["']?(\d[^"'\s]+)["']?/);
      if (verMatch?.[1]) {
        recordBumpPair(map, "npm", currentPkg, sign === "-" ? "from" : "to", verMatch[1]);
      }
    }
  }
  return collectBumpsFromMap(map, "npm", manifestDir, filename);
}

function parseTomlLockPatch(
  patch: string,
  ecosystem: "pypi" | "cargo",
  manifestDir: string,
  filename: string
): DependencyBump[] {
  const map = new Map<string, { name: string; from: string | null; to: string | null }>();
  let currentPkg: string | null = null;

  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("@@")) {
      currentPkg = null;
      continue;
    }
    const sign = line[0];
    const body = sign === "-" || sign === "+" || sign === " " ? line.slice(1) : line;
    const trimmed = body.trim();

    if (trimmed === "[[package]]") {
      currentPkg = null;
      continue;
    }
    const nameMatch = trimmed.match(/^name\s*=\s*["']([^"']+)["']/);
    if (nameMatch?.[1]) {
      currentPkg = nameMatch[1];
      continue;
    }
    if ((sign === "-" || sign === "+") && currentPkg) {
      const verMatch = trimmed.match(/^version\s*=\s*["']([^"']+)["']/);
      if (verMatch?.[1]) {
        recordBumpPair(map, ecosystem, currentPkg, sign === "-" ? "from" : "to", verMatch[1]);
      }
    }
  }
  return collectBumpsFromMap(map, ecosystem, manifestDir, filename);
}

function parseRequirementsPatch(
  patch: string,
  manifestDir: string,
  filename: string
): DependencyBump[] {
  const map = new Map<string, { name: string; from: string | null; to: string | null }>();
  for (const line of patch.split(/\r?\n/)) {
    const sign = line[0];
    if (sign !== "-" && sign !== "+") {
      continue;
    }
    const body = stripTomlComment(line.slice(1)).trim();
    const m = body.match(/^([A-Za-z0-9._-]+)(?:\[[^\]]+\])?\s*(?:==|>=|~=)\s*([^\s;,#]+)/);
    if (m?.[1] && m[2]) {
      recordBumpPair(map, "pypi", m[1], sign === "-" ? "from" : "to", m[2]);
    }
  }
  return collectBumpsFromMap(map, "pypi", manifestDir, filename);
}

function parseCargoTomlPatch(
  patch: string,
  manifestDir: string,
  filename: string
): DependencyBump[] {
  const map = new Map<string, { name: string; from: string | null; to: string | null }>();
  for (const line of patch.split(/\r?\n/)) {
    const sign = line[0];
    if (sign !== "-" && sign !== "+") {
      continue;
    }
    const body = stripTomlComment(line.slice(1)).trim();
    const simpleMatch = body.match(/^([A-Za-z0-9_-]+)\s*=\s*["']([^"']+)["']/);
    if (simpleMatch?.[1] && simpleMatch[2] && /^\d/.test(cleanVersionSpec(simpleMatch[2]))) {
      recordBumpPair(
        map,
        "cargo",
        simpleMatch[1],
        sign === "-" ? "from" : "to",
        cleanVersionSpec(simpleMatch[2])
      );
      continue;
    }
    const tableMatch = body.match(/^([A-Za-z0-9_-]+)\s*=\s*\{[^}]*\bversion\s*=\s*["']([^"']+)["']/);
    if (tableMatch?.[1] && tableMatch[2]) {
      recordBumpPair(
        map,
        "cargo",
        tableMatch[1],
        sign === "-" ? "from" : "to",
        cleanVersionSpec(tableMatch[2])
      );
    }
  }
  return collectBumpsFromMap(map, "cargo", manifestDir, filename);
}

function parseGoModOrSumPatch(
  patch: string,
  manifestDir: string,
  filename: string
): DependencyBump[] {
  const map = new Map<string, { name: string; from: string | null; to: string | null }>();
  for (const line of patch.split(/\r?\n/)) {
    const sign = line[0];
    if (sign !== "-" && sign !== "+") {
      continue;
    }
    const body = line.slice(1).split("//")[0]?.trim() ?? "";
    const m = body.match(/^(?:require\s+)?([A-Za-z0-9._~:/-]+\.[A-Za-z0-9._~:/-]+)\s+(v[^\s/]+)(?:\/go\.mod)?/);
    if (m?.[1] && m[2]) {
      recordBumpPair(map, "gomod", m[1], sign === "-" ? "from" : "to", m[2]);
    }
  }
  return collectBumpsFromMap(map, "gomod", manifestDir, filename);
}

/**
 * Extracts dependency bumps from a single PR file patch across supported manifests and lockfiles.
 */
export function extractBumpsFromPrFile(file: GitHubPullRequestFile): DependencyBump[] {
  if (!file.patch) {
    return [];
  }
  const classified = classifyDependencyFile(file.filename);
  if (!classified || !ALLOWED_ECOSYSTEMS.has(classified.ecosystem)) {
    return [];
  }
  const lower = classified.basename.toLowerCase();

  if (classified.ecosystem === "npm") {
    if (lower === "package.json") {
      return parsePackageJsonPatch(file.patch, classified.manifestDir, file.filename);
    }
    if (lower === "package-lock.json" || lower === "npm-shrinkwrap.json") {
      return parsePackageLockPatch(file.patch, classified.manifestDir, file.filename);
    }
    if (lower === "pnpm-lock.yaml") {
      return parsePnpmLockPatch(file.patch, classified.manifestDir, file.filename);
    }
    if (lower === "yarn.lock") {
      return parseYarnLockPatch(file.patch, classified.manifestDir, file.filename);
    }
  }

  if (classified.ecosystem === "pypi") {
    if (lower === "poetry.lock" || lower === "uv.lock") {
      return parseTomlLockPatch(file.patch, "pypi", classified.manifestDir, file.filename);
    }
    if (lower.endsWith(".txt")) {
      return parseRequirementsPatch(file.patch, classified.manifestDir, file.filename);
    }
  }

  if (classified.ecosystem === "cargo") {
    if (lower === "cargo.lock") {
      return parseTomlLockPatch(file.patch, "cargo", classified.manifestDir, file.filename);
    }
    if (lower === "cargo.toml") {
      return parseCargoTomlPatch(file.patch, classified.manifestDir, file.filename);
    }
  }

  if (classified.ecosystem === "gomod") {
    return parseGoModOrSumPatch(file.patch, classified.manifestDir, file.filename);
  }

  return [];
}

/**
 * Extracts package name and version bumps from Dependabot / Renovate PR title or body as fallback/primary hint.
 */
export function extractBumpHintFromPrText(
  title: string,
  body: string | null | undefined,
  ecosystem: Ecosystem,
  manifestDir = ""
): DependencyBump | null {
  const dependabotTitle = title.match(
    /^(?:[a-z]+(?:\([^)]+\))?:\s*)?(?:bump|update)\s+([^\s]+)\s+(?:requirement\s+)?from\s+v?([^\s]+)\s+to\s+v?([^\s]+)/i
  );
  if (dependabotTitle?.[1] && dependabotTitle[2] && dependabotTitle[3]) {
    return {
      packageName: dependabotTitle[1],
      ecosystem,
      fromVersion: dependabotTitle[2].replace(/^v(?=\d)/i, ""),
      toVersion: dependabotTitle[3].replace(/^v(?=\d)/i, ""),
      manifestDir
    };
  }

  const renovateTitle = title.match(
    /^(?:[a-z]+(?:\([^)]+\))?:\s*)?update\s+(?:(?:dependency|rust crate|module|package)\s+)?([^\s]+)\s+to\s+v?([^\s]+)$/i
  );
  if (renovateTitle?.[1] && renovateTitle[2]) {
    let fromVersion: string | null = null;
    if (body) {
      const tableMatch = body.match(/`v?(\d[^`\s]*)`\s*->\s*`v?(\d[^`\s]*)`/);
      if (tableMatch?.[1]) {
        fromVersion = tableMatch[1];
      }
    }
    return {
      packageName: renovateTitle[1],
      ecosystem,
      fromVersion,
      toVersion: renovateTitle[2].replace(/^v(?=\d)/i, ""),
      manifestDir
    };
  }

  return null;
}

/**
 * Extracts all dependency bumps across whitelisted ecosystems from PR files and metadata.
 */
export function extractPrBumps(
  pr: GitHubPullRequest,
  files: GitHubPullRequestFile[]
): DependencyBump[] {
  const whitelistedFiles = files
    .map((file) => ({ file, classified: classifyDependencyFile(file.filename) }))
    .filter(
      (entry): entry is { file: GitHubPullRequestFile; classified: ClassifiedDepFile } =>
        entry.classified !== null && ALLOWED_ECOSYSTEMS.has(entry.classified.ecosystem)
    );

  if (whitelistedFiles.length === 0) {
    return [];
  }

  const deduped = new Map<string, DependencyBump>();
  for (const { file } of whitelistedFiles) {
    for (const bump of extractBumpsFromPrFile(file)) {
      const key = `${bump.ecosystem}:${normalizePackageName(bump.ecosystem, bump.packageName)}`;
      const existing = deduped.get(key);
      if (!existing || (!existing.fromVersion && bump.fromVersion)) {
        deduped.set(key, bump);
      }
    }
  }

  const primaryFile = whitelistedFiles[0]!.classified;
  const hint = extractBumpHintFromPrText(
    pr.title,
    pr.body,
    primaryFile.ecosystem,
    primaryFile.manifestDir
  );

  if (deduped.size === 0 && hint) {
    return [hint];
  }

  const bumps = Array.from(deduped.values());
  if (hint) {
    const hintKey = `${hint.ecosystem}:${normalizePackageName(hint.ecosystem, hint.packageName)}`;
    bumps.sort((a, b) => {
      const aKey = `${a.ecosystem}:${normalizePackageName(a.ecosystem, a.packageName)}`;
      const bKey = `${b.ecosystem}:${normalizePackageName(b.ecosystem, b.packageName)}`;
      if (aKey === hintKey && bKey !== hintKey) return -1;
      if (bKey === hintKey && aKey !== hintKey) return 1;
      return 0;
    });
  }

  return bumps;
}

/**
 * Classifies whether a bumped package is `direct`, `transitive`, or `unknown`
 * by cross-referencing direct dependency manifests loaded from the repository.
 */
export function classifyDependencyScope(
  ecosystem: Ecosystem,
  packageName: string,
  directDepsByEcosystem: Map<Ecosystem, Set<string>>,
  loadedEcosystems: Set<Ecosystem>
): DependencyScope {
  if (!loadedEcosystems.has(ecosystem)) {
    return "unknown";
  }
  const directSet = directDepsByEcosystem.get(ecosystem);
  if (!directSet) {
    return "unknown";
  }
  return directSet.has(normalizePackageName(ecosystem, packageName)) ? "direct" : "transitive";
}
