import type { CallsiteMatch, DependencyScope, Ecosystem, VerdictLevel } from "./types.js";

const MAX_SNIPPET_LENGTH = 200;

export interface SourceFileInput {
  path: string;
  content: string;
}

export interface SemverInfo {
  major: number;
  minor: number;
  patch: number;
}

export interface DeterministicRiskAnalysis {
  verdict: VerdictLevel;
  summary: string;
  breakingSignals: string[];
  symbolHits: string[];
  isMajorBump: boolean;
  isPreOneMinorBump: boolean;
}

/**
 * Checks whether a repository file path is a source file for the given ecosystem.
 */
export function isSourceFileForEcosystem(ecosystem: Ecosystem, filepath: string): boolean {
  const lower = filepath.replace(/\\/g, "/").toLowerCase();
  if (
    lower.includes("node_modules/") ||
    lower.includes("/dist/") ||
    lower.startsWith("dist/") ||
    lower.includes("/.venv/") ||
    lower.startsWith(".venv/") ||
    lower.includes("/__pycache__/") ||
    lower.includes("/target/") ||
    lower.startsWith("target/") ||
    lower.includes("/vendor/") ||
    lower.startsWith("vendor/") ||
    lower.endsWith(".min.js")
  ) {
    return false;
  }

  switch (ecosystem) {
    case "npm":
      return /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(lower);
    case "pypi":
      return /\.(?:py|pyi)$/.test(lower);
    case "cargo":
      return lower.endsWith(".rs");
    case "gomod":
      return lower.endsWith(".go");
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isCommentOnlyLine(line: string, ecosystem: Ecosystem): boolean {
  const trimmed = line.trim();
  if (!trimmed) {
    return true;
  }
  if (ecosystem === "pypi") {
    return trimmed.startsWith("#");
  }
  return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*");
}

function cleanSnippet(line: string): string {
  const trimmed = line.trim();
  return trimmed.length > MAX_SNIPPET_LENGTH
    ? `${trimmed.slice(0, MAX_SNIPPET_LENGTH - 3)}...`
    : trimmed;
}

function parseNamedBindings(rawSpecList: string, separator: "as" | ":"): string[] {
  const locals: string[] = [];
  for (const part of rawSpecList.split(",")) {
    const cleaned = part.replace(/^\s*type\s+/, "").trim();
    if (!cleaned) {
      continue;
    }
    if (separator === "as") {
      const asMatch = cleaned.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      locals.push(asMatch?.[2] ?? cleaned.split(/\s+/)[0]!);
    } else {
      const colonMatch = cleaned.match(/^([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)$/);
      locals.push(colonMatch?.[2] ?? cleaned.split(/\s+/)[0]!);
    }
  }
  return locals.filter((id) => /^[A-Za-z_$][\w$]*$/.test(id));
}

function scanCallsiteUsages(
  lines: string[],
  ecosystem: Ecosystem,
  filePath: string,
  identifiers: Set<string>,
  importLines: Set<number>,
  matches: CallsiteMatch[]
): void {
  if (identifiers.size === 0) {
    return;
  }
  const idList = Array.from(identifiers).map(escapeRegExp).join("|");
  const usageRegex = new RegExp(`\\b(${idList})(?:\\.([A-Za-z_][\\w]*))?\\s*(?:\\(|::|\\.)`, "g");
  const newRegex = new RegExp(`\\bnew\\s+(${idList})\\b`, "g");

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    if (importLines.has(lineNum)) {
      continue;
    }
    const raw = lines[idx]!;
    if (isCommentOnlyLine(raw, ecosystem)) {
      continue;
    }

    usageRegex.lastIndex = 0;
    const usageMatch = usageRegex.exec(raw);
    if (usageMatch?.[1]) {
      const symbol = usageMatch[2] ? `${usageMatch[1]}.${usageMatch[2]}` : usageMatch[1];
      matches.push({
        file: filePath,
        line: lineNum,
        snippet: cleanSnippet(raw),
        matched_symbol: symbol
      });
      continue;
    }

    newRegex.lastIndex = 0;
    const newMatch = newRegex.exec(raw);
    if (newMatch?.[1]) {
      matches.push({
        file: filePath,
        line: lineNum,
        snippet: cleanSnippet(raw),
        matched_symbol: newMatch[1]
      });
    }
  }
}

function scanTsJsFile(packageName: string, filePath: string, content: string): CallsiteMatch[] {
  const lines = content.split(/\r?\n/);
  const matches: CallsiteMatch[] = [];
  const importLines = new Set<number>();
  const boundIdentifiers = new Set<string>();
  const pkgPattern = escapeRegExp(packageName);
  const specMatcher = new RegExp(`["']${pkgPattern}(?:/[^"']*)?["']`);

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx]!;
    if (isCommentOnlyLine(raw, "npm") || !specMatcher.test(raw)) {
      continue;
    }
    const lineNum = idx + 1;
    const isImport = /\bimport\b/.test(raw) || /\brequire\s*\(/.test(raw);
    if (!isImport) {
      continue;
    }
    importLines.add(lineNum);

    let matchedSymbol: string | null = packageName;

    const esImport = raw.match(
      /^\s*import\s+(?:type\s+)?([\s\S]+?)\s+from\s+["']([^"']+)["']/
    );
    if (esImport?.[1]) {
      const clause = esImport[1].trim();
      const nsMatch = clause.match(/^\*\s+as\s+([A-Za-z_$][\w$]*)$/);
      const braceMatch = clause.match(/\{([^}]+)\}/);
      const beforeBrace = clause.replace(/\{[^}]*\}/, "").replace(/,/g, "").trim();

      const symbols: string[] = [];
      if (nsMatch?.[1]) {
        boundIdentifiers.add(nsMatch[1]);
        symbols.push(nsMatch[1]);
      } else {
        if (beforeBrace && /^[A-Za-z_$][\w$]*$/.test(beforeBrace)) {
          boundIdentifiers.add(beforeBrace);
          symbols.push(beforeBrace);
        }
        if (braceMatch?.[1]) {
          for (const local of parseNamedBindings(braceMatch[1], "as")) {
            boundIdentifiers.add(local);
            symbols.push(local);
          }
        }
      }
      if (symbols.length > 0) {
        matchedSymbol = symbols[0]!;
      }
    } else {
      const reqDefault = raw.match(
        /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(/
      );
      const reqDestruct = raw.match(
        /(?:const|let|var)\s*\{([^}]+)\}\s*=\s*require\s*\(/
      );
      if (reqDefault?.[1]) {
        boundIdentifiers.add(reqDefault[1]);
        matchedSymbol = reqDefault[1];
      } else if (reqDestruct?.[1]) {
        const locals = parseNamedBindings(reqDestruct[1], ":");
        for (const local of locals) {
          boundIdentifiers.add(local);
        }
        if (locals[0]) {
          matchedSymbol = locals[0];
        }
      }
    }

    matches.push({
      file: filePath,
      line: lineNum,
      snippet: cleanSnippet(raw),
      matched_symbol: matchedSymbol
    });
  }

  scanCallsiteUsages(lines, "npm", filePath, boundIdentifiers, importLines, matches);
  return matches;
}

function scanPythonFile(packageName: string, filePath: string, content: string): CallsiteMatch[] {
  const lines = content.split(/\r?\n/);
  const matches: CallsiteMatch[] = [];
  const importLines = new Set<number>();
  const boundIdentifiers = new Set<string>();
  const modBase = packageName.trim().toLowerCase().replace(/-/g, "_");
  const modPattern = escapeRegExp(modBase);
  const directImportRe = new RegExp(
    `^\\s*import\\s+(${modPattern}(?:\\.[A-Za-z0-9_]+)*)(?:\\s+as\\s+([A-Za-z_][\\w]*))?`,
    "i"
  );
  const fromImportRe = new RegExp(
    `^\\s*from\\s+${modPattern}(?:\\.[A-Za-z0-9_]+)*\\s+import\\s+(.+)$`,
    "i"
  );

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx]!;
    if (isCommentOnlyLine(raw, "pypi")) {
      continue;
    }
    const lineNum = idx + 1;

    const impMatch = raw.match(directImportRe);
    if (impMatch?.[1]) {
      importLines.add(lineNum);
      const local = impMatch[2] ?? impMatch[1].split(".")[0]!;
      boundIdentifiers.add(local);
      matches.push({
        file: filePath,
        line: lineNum,
        snippet: cleanSnippet(raw),
        matched_symbol: local
      });
      continue;
    }

    const fromMatch = raw.match(fromImportRe);
    if (fromMatch?.[1]) {
      importLines.add(lineNum);
      const cleanedList = fromMatch[1].replace(/[()]/g, "");
      const locals = parseNamedBindings(cleanedList, "as");
      for (const local of locals) {
        boundIdentifiers.add(local);
      }
      matches.push({
        file: filePath,
        line: lineNum,
        snippet: cleanSnippet(raw),
        matched_symbol: locals[0] ?? modBase
      });
    }
  }

  scanCallsiteUsages(lines, "pypi", filePath, boundIdentifiers, importLines, matches);
  return matches;
}

function scanRustFile(packageName: string, filePath: string, content: string): CallsiteMatch[] {
  const lines = content.split(/\r?\n/);
  const matches: CallsiteMatch[] = [];
  const importLines = new Set<number>();
  const boundIdentifiers = new Set<string>();
  const crateIdent = packageName.trim().replace(/-/g, "_");
  const cratePattern = escapeRegExp(crateIdent);
  const useRe = new RegExp(`^\\s*(?:pub\\s+)?use\\s+${cratePattern}::(.+?);\\s*$`);
  const externRe = new RegExp(`^\\s*extern\\s+crate\\s+${cratePattern}(?:\\s+as\\s+(\\w+))?;`);
  const pathCallRe = new RegExp(`\\b${cratePattern}::([A-Za-z_][\\w]*(?:::[A-Za-z_][\\w]*)*)`);

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx]!;
    if (isCommentOnlyLine(raw, "cargo")) {
      continue;
    }
    const lineNum = idx + 1;

    const useMatch = raw.match(useRe);
    if (useMatch?.[1]) {
      importLines.add(lineNum);
      const tail = useMatch[1].trim();
      const braceMatch = tail.match(/\{([^}]+)\}/);
      let firstSym = crateIdent;
      if (braceMatch?.[1]) {
        const locals = parseNamedBindings(braceMatch[1], "as");
        for (const local of locals) {
          boundIdentifiers.add(local);
        }
        if (locals[0]) {
          firstSym = locals[0];
        }
      } else {
        const seg = tail.split("::").pop() ?? "";
        const locals = parseNamedBindings(seg, "as");
        for (const local of locals) {
          boundIdentifiers.add(local);
        }
        if (locals[0]) {
          firstSym = locals[0];
        }
      }
      matches.push({
        file: filePath,
        line: lineNum,
        snippet: cleanSnippet(raw),
        matched_symbol: firstSym
      });
      continue;
    }

    const externMatch = raw.match(externRe);
    if (externMatch) {
      importLines.add(lineNum);
      const ident = externMatch[1] ?? crateIdent;
      boundIdentifiers.add(ident);
      matches.push({
        file: filePath,
        line: lineNum,
        snippet: cleanSnippet(raw),
        matched_symbol: ident
      });
      continue;
    }

    const pathMatch = raw.match(pathCallRe);
    if (pathMatch?.[1]) {
      importLines.add(lineNum);
      matches.push({
        file: filePath,
        line: lineNum,
        snippet: cleanSnippet(raw),
        matched_symbol: `${crateIdent}::${pathMatch[1]}`
      });
    }
  }

  scanCallsiteUsages(lines, "cargo", filePath, boundIdentifiers, importLines, matches);
  return matches;
}

function defaultGoPackageIdent(importPath: string): string {
  const parts = importPath.split("/").filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) {
    const seg = parts[i]!;
    if (!/^v\d+$/.test(seg)) {
      return seg.replace(/[^A-Za-z0-9_]/g, "");
    }
  }
  return parts[parts.length - 1] ?? importPath;
}

function scanGoFile(packageName: string, filePath: string, content: string): CallsiteMatch[] {
  const lines = content.split(/\r?\n/);
  const matches: CallsiteMatch[] = [];
  const importLines = new Set<number>();
  const boundIdentifiers = new Set<string>();
  const pkgPattern = escapeRegExp(packageName);
  const importLineRe = new RegExp(
    `^\\s*(?:import\\s+)?(?:([A-Za-z_][\\w]*)\\s+)?["'](${pkgPattern}(?:/[^"']*)?)["']`
  );

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx]!;
    if (isCommentOnlyLine(raw, "gomod")) {
      continue;
    }
    const lineNum = idx + 1;
    const m = raw.match(importLineRe);
    if (m?.[2]) {
      importLines.add(lineNum);
      const ident = m[1] ?? defaultGoPackageIdent(m[2]);
      if (ident && ident !== "_" && ident !== ".") {
        boundIdentifiers.add(ident);
      }
      matches.push({
        file: filePath,
        line: lineNum,
        snippet: cleanSnippet(raw),
        matched_symbol: ident || packageName
      });
    }
  }

  scanCallsiteUsages(lines, "gomod", filePath, boundIdentifiers, importLines, matches);
  return matches;
}

/**
 * Scans a single source file for imports and callsites referencing `packageName`.
 */
export function scanFileCallsites(
  ecosystem: Ecosystem,
  packageName: string,
  filePath: string,
  content: string
): CallsiteMatch[] {
  let rawMatches: CallsiteMatch[];
  switch (ecosystem) {
    case "npm":
      rawMatches = scanTsJsFile(packageName, filePath, content);
      break;
    case "pypi":
      rawMatches = scanPythonFile(packageName, filePath, content);
      break;
    case "cargo":
      rawMatches = scanRustFile(packageName, filePath, content);
      break;
    case "gomod":
      rawMatches = scanGoFile(packageName, filePath, content);
      break;
  }

  const seen = new Set<string>();
  const deduped: CallsiteMatch[] = [];
  for (const m of rawMatches) {
    const key = `${m.file}:${m.line}`;
    if (!seen.has(key) && m.snippet.length > 0) {
      seen.add(key);
      deduped.push(m);
    }
  }
  return deduped;
}

/**
 * Scans a repository's source files for dependency callsites, capped to keep PR comments concise.
 */
export function scanRepositoryCallsites(
  ecosystem: Ecosystem,
  packageName: string,
  files: SourceFileInput[],
  maxCallsites = 20
): CallsiteMatch[] {
  const collected: CallsiteMatch[] = [];
  for (const file of files) {
    if (!isSourceFileForEcosystem(ecosystem, file.path)) {
      continue;
    }
    const matches = scanFileCallsites(ecosystem, packageName, file.path, file.content);
    for (const m of matches) {
      collected.push(m);
      if (collected.length >= maxCallsites) {
        return collected;
      }
    }
  }
  return collected;
}

/**
 * Parses a loose semver string (`v1.2.3`, `1.2`, etc.) into major/minor/patch integers.
 */
export function parseSemver(version: string | null | undefined): SemverInfo | null {
  if (!version) {
    return null;
  }
  const match = version.trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/i);
  if (!match?.[1]) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2] ?? "0"),
    patch: Number(match[3] ?? "0")
  };
}

const BREAKING_LINE_PATTERNS: RegExp[] = [
  /\bbreaking(?:\s+change(?:s)?)?\b/i,
  /\bno longer supported\b/i,
  /\bdropped?\s+support\b/i,
  /\bincompatible\b/i,
  /\bmigration\s+guide\b/i,
  /\bsignature\s+changed\b/i,
  /\brequires?\s+(?:node|python|rust|rustc|go)\s*>=?\s*\d/i,
  /\bmsrv\b/i,
  /(?:^|[-*•]\s*)\s*removed?\s+[`A-Za-z_]/i,
  /\brenamed\s+[`A-Za-z_]/i
];

/**
 * Runs deterministic semver + changelog keyword + callsite cross-reference risk heuristics.
 */
export function analyzeDeterministicRisk(input: {
  packageName: string;
  ecosystem: Ecosystem;
  fromVersion: string | null;
  toVersion: string;
  dependencyScope: DependencyScope;
  changelogMissing: boolean;
  changelogText: string;
  callsites: CallsiteMatch[];
}): DeterministicRiskAnalysis {
  if (input.dependencyScope === "transitive") {
    return {
      verdict: "INFO",
      summary: `Transitive ${input.ecosystem} bump for ${input.packageName} to ${input.toVersion} (no direct manifest entry); skipped changelog and LLM checks.`,
      breakingSignals: [],
      symbolHits: [],
      isMajorBump: false,
      isPreOneMinorBump: false
    };
  }

  const fromVer = parseSemver(input.fromVersion);
  const toVer = parseSemver(input.toVersion);
  const isMajorBump = Boolean(fromVer && toVer && toVer.major > fromVer.major);
  const isPreOneMinorBump = Boolean(
    fromVer && toVer && fromVer.major === 0 && toVer.major === 0 && toVer.minor > fromVer.minor
  );

  const breakingSignals: string[] = [];
  if (input.changelogText.trim()) {
    for (const rawLine of input.changelogText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      if (BREAKING_LINE_PATTERNS.some((re) => re.test(line))) {
        breakingSignals.push(cleanSnippet(line));
      }
      if (breakingSignals.length >= 10) {
        break;
      }
    }
  }

  const symbolHits: string[] = [];
  if (breakingSignals.length > 0 && input.callsites.length > 0) {
    const breakingJoined = breakingSignals.join("\n").toLowerCase();
    for (const cs of input.callsites) {
      if (!cs.matched_symbol) {
        continue;
      }
      const tokens = cs.matched_symbol.split(/[.:]+/).filter((t) => t.length >= 3);
      for (const tok of tokens) {
        if (breakingJoined.includes(tok.toLowerCase()) && !symbolHits.includes(cs.matched_symbol)) {
          symbolHits.push(cs.matched_symbol);
        }
      }
    }
  }

  if (
    breakingSignals.length > 0 &&
    (input.callsites.length > 0 || isMajorBump || isPreOneMinorBump || symbolHits.length > 0)
  ) {
    const hitNote =
      symbolHits.length > 0
        ? ` Matched repository symbol(s): ${symbolHits.slice(0, 3).join(", ")}.`
        : "";
    return {
      verdict: "BREAKING",
      summary: `Breaking change indicator(s) detected for ${input.packageName} (${input.fromVersion ?? "?"} -> ${input.toVersion}) with ${input.callsites.length} callsite(s).${hitNote}`,
      breakingSignals,
      symbolHits,
      isMajorBump,
      isPreOneMinorBump
    };
  }

  if (input.changelogMissing) {
    return {
      verdict: "CAUTION",
      summary: `Upstream changelog/release notes not found (404/missing) for ${input.packageName} ${input.toVersion}; manual verification recommended across ${input.callsites.length} callsite(s).`,
      breakingSignals,
      symbolHits,
      isMajorBump,
      isPreOneMinorBump
    };
  }

  if (isMajorBump || isPreOneMinorBump || breakingSignals.length > 0) {
    const reason = isMajorBump
      ? "major semver bump"
      : isPreOneMinorBump
        ? "0.x minor semver bump"
        : "potential breaking note in changelog";
    return {
      verdict: "CAUTION",
      summary: `Caution advised for ${input.packageName} (${input.fromVersion ?? "?"} -> ${input.toVersion}): ${reason} with ${input.callsites.length} repository callsite(s).`,
      breakingSignals,
      symbolHits,
      isMajorBump,
      isPreOneMinorBump
    };
  }

  return {
    verdict: "SAFE",
    summary: `No breaking change indicators found in release notes for ${input.packageName} (${input.fromVersion ?? "?"} -> ${input.toVersion}) across ${input.callsites.length} callsite(s).`,
    breakingSignals,
    symbolHits,
    isMajorBump,
    isPreOneMinorBump
  };
}
