import { afterEach, describe, expect, it } from "vitest";
import {
  buildReleaseTagCandidates,
  fetchReleaseNotes,
  normalizeRepoUrl,
  resolveCanonicalRepoUrl
} from "../src/registry.js";
import {
  classifyDependencyFile,
  classifyDependencyScope,
  extractPrBumps,
  isDependencyBotPr,
  parseCargoTomlDirectDeps,
  parseGoModDirectDeps,
  parsePackageJsonDirectDeps,
  parsePyprojectTomlDirectDeps,
  parseRequirementsTxtDirectDeps
} from "../src/triage.js";
import type { Ecosystem, GitHubPullRequest } from "../src/types.js";
import { createTestD1, type MockD1Database } from "./helpers/mock_d1.js";

function makePr(overrides: Partial<GitHubPullRequest> = {}): GitHubPullRequest {
  return {
    number: 1,
    state: "open",
    title: "Bump zod from 3.22.0 to 3.23.8",
    body: null,
    user: { login: "dependabot[bot]", type: "Bot" },
    head: { sha: "1111111", ref: "dependabot/npm/zod" },
    base: { sha: "2222222", ref: "main" },
    ...overrides
  };
}

describe("Triage parsers, ecosystem whitelist, direct/transitive classification & registry", () => {
  const openDbs: MockD1Database[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  it("identifies Dependabot/Renovate PRs and enforces ecosystem whitelist", () => {
    expect(isDependencyBotPr(makePr({ user: { login: "dependabot[bot]" } }))).toBe(true);
    expect(isDependencyBotPr(makePr({ user: { login: "renovate[bot]" } }))).toBe(true);
    expect(isDependencyBotPr(makePr({ user: { login: "octocat" } }))).toBe(false);

    expect(classifyDependencyFile("package.json")?.ecosystem).toBe("npm");
    expect(classifyDependencyFile("apps/web/pnpm-lock.yaml")?.ecosystem).toBe("npm");
    expect(classifyDependencyFile("requirements-dev.txt")?.ecosystem).toBe("pypi");
    expect(classifyDependencyFile("pyproject.toml")?.ecosystem).toBe("pypi");
    expect(classifyDependencyFile("Cargo.lock")?.ecosystem).toBe("cargo");
    expect(classifyDependencyFile("go.mod")?.ecosystem).toBe("gomod");

    // Non-whitelisted ecosystems must return null
    expect(classifyDependencyFile(".github/workflows/ci.yml")).toBeNull();
    expect(classifyDependencyFile("Dockerfile")).toBeNull();
    expect(classifyDependencyFile("Gemfile.lock")).toBeNull();

    const nonWhitelisted = extractPrBumps(
      makePr({ title: "Bump actions/checkout from 3 to 4" }),
      [{ filename: ".github/workflows/ci.yml", status: "modified", patch: "-uses: actions/checkout@v3\n+uses: actions/checkout@v4" }]
    );
    expect(nonWhitelisted).toEqual([]);
  });

  it("parses direct manifests across npm, pypi, cargo, and gomod (excluding // indirect)", () => {
    const npmDeps = parsePackageJsonDirectDeps(
      JSON.stringify({
        dependencies: { zod: "^3.22.0" },
        devDependencies: { "@types/node": "^22.0.0" }
      })
    );
    expect(npmDeps.has("zod")).toBe(true);
    expect(npmDeps.has("@types/node")).toBe(true);

    const pyprojectDeps = parsePyprojectTomlDirectDeps(`
[project]
name = "svc"
dependencies = [
  "requests[socks]>=2.31.0",
  "pydantic>=2.0,<3.0; python_version >= '3.10'"
]
[project.optional-dependencies]
dev = ["pytest>=8.0"]
[tool.poetry.dependencies]
python = "^3.11"
scikit_learn = "^1.4.0"
`);
    expect(pyprojectDeps.has("requests")).toBe(true);
    expect(pyprojectDeps.has("pydantic")).toBe(true);
    expect(pyprojectDeps.has("pytest")).toBe(true);
    expect(pyprojectDeps.has("scikit-learn")).toBe(true);
    expect(pyprojectDeps.has("python")).toBe(false);

    const reqDeps = parseRequirementsTxtDirectDeps(`
# comment
-r base.txt
urllib3==2.2.1 ; python_version >= "3.8"
Flask_CORS>=4.0.0
`);
    expect(reqDeps.has("urllib3")).toBe(true);
    expect(reqDeps.has("flask-cors")).toBe(true);

    const cargoDeps = parseCargoTomlDirectDeps(`
[dependencies]
serde = { version = "1.0", features = ["derive"] }
my_http = { package = "reqwest", version = "0.12" }

[dev-dependencies.tokio]
version = "1.38"
`);
    expect(cargoDeps.has("serde")).toBe(true);
    expect(cargoDeps.has("reqwest")).toBe(true);
    expect(cargoDeps.has("tokio")).toBe(true);

    const goMod = parseGoModDirectDeps(`
module example.com/svc
go 1.23

require github.com/gin-gonic/gin v1.9.1

require (
  github.com/jackc/pgx/v5 v5.5.0
  golang.org/x/net v0.21.0 // indirect
)
`);
    expect(goMod.direct.has("github.com/gin-gonic/gin")).toBe(true);
    expect(goMod.direct.has("github.com/jackc/pgx/v5")).toBe(true);
    expect(goMod.direct.has("golang.org/x/net")).toBe(false);
    expect(goMod.indirect.has("golang.org/x/net")).toBe(true);
  });

  it("extracts bumps from all supported lockfile diffs and classifies direct vs transitive", () => {
    const npmLockBumps = extractPrBumps(
      makePr({ title: "Bump follow-redirects from 1.15.4 to 1.15.9" }),
      [
        {
          filename: "package-lock.json",
          status: "modified",
          patch: [
            '@@ -100,4 +100,4 @@',
            '     "node_modules/follow-redirects": {',
            '-      "version": "1.15.4",',
            '+      "version": "1.15.9",'
          ].join("\n")
        }
      ]
    );
    expect(npmLockBumps).toHaveLength(1);
    expect(npmLockBumps[0]).toMatchObject({
      packageName: "follow-redirects",
      ecosystem: "npm",
      fromVersion: "1.15.4",
      toVersion: "1.15.9"
    });

    const pnpmBumps = extractPrBumps(
      makePr({ title: "Update dependency lodash to 4.17.21", user: { login: "renovate[bot]" } }),
      [
        {
          filename: "pnpm-lock.yaml",
          status: "modified",
          patch: "-  /lodash@4.17.20:\n+  /lodash@4.17.21:"
        }
      ]
    );
    expect(pnpmBumps[0]).toMatchObject({
      packageName: "lodash",
      fromVersion: "4.17.20",
      toVersion: "4.17.21"
    });

    const yarnBumps = extractPrBumps(
      makePr({ title: "Bump axios from 1.6.0 to 1.7.2" }),
      [
        {
          filename: "yarn.lock",
          status: "modified",
          patch: '@@ -1,4 +1,4 @@\n axios@^1.6.0:\n-  version "1.6.0"\n+  version "1.7.2"'
        }
      ]
    );
    expect(yarnBumps[0]).toMatchObject({
      packageName: "axios",
      fromVersion: "1.6.0",
      toVersion: "1.7.2"
    });

    const cargoBumps = extractPrBumps(
      makePr({ title: "Bump serde from 1.0.190 to 1.0.210" }),
      [
        {
          filename: "Cargo.lock",
          status: "modified",
          patch: '@@ -10,4 +10,4 @@\n [[package]]\n name = "serde"\n-version = "1.0.190"\n+version = "1.0.210"'
        }
      ]
    );
    expect(cargoBumps[0]).toMatchObject({
      packageName: "serde",
      ecosystem: "cargo",
      fromVersion: "1.0.190",
      toVersion: "1.0.210"
    });

    const uvBumps = extractPrBumps(
      makePr({ title: "Bump idna from 3.6 to 3.7" }),
      [
        {
          filename: "uv.lock",
          status: "modified",
          patch: '@@ -20,4 +20,4 @@\n [[package]]\n name = "idna"\n-version = "3.6"\n+version = "3.7"'
        }
      ]
    );
    expect(uvBumps[0]).toMatchObject({
      packageName: "idna",
      ecosystem: "pypi",
      fromVersion: "3.6",
      toVersion: "3.7"
    });

    const goSumBumps = extractPrBumps(
      makePr({ title: "Bump golang.org/x/net from 0.21.0 to 0.23.0" }),
      [
        {
          filename: "go.sum",
          status: "modified",
          patch: [
            "-golang.org/x/net v0.21.0 h1:aaa",
            "-golang.org/x/net v0.21.0/go.mod h1:bbb",
            "+golang.org/x/net v0.23.0 h1:ccc",
            "+golang.org/x/net v0.23.0/go.mod h1:ddd"
          ].join("\n")
        }
      ]
    );
    expect(goSumBumps[0]).toMatchObject({
      packageName: "golang.org/x/net",
      ecosystem: "gomod",
      fromVersion: "0.21.0",
      toVersion: "0.23.0"
    });

    const poetryBumps = extractPrBumps(
      makePr({ title: "Bump httpx from 0.27.0 to 0.28.0" }),
      [
        {
          filename: "poetry.lock",
          status: "modified",
          patch: '@@ -15,4 +15,4 @@\n [[package]]\n name = "httpx"\n-version = "0.27.0"\n+version = "0.28.0"'
        }
      ]
    );
    expect(poetryBumps[0]).toMatchObject({
      packageName: "httpx",
      ecosystem: "pypi",
      fromVersion: "0.27.0",
      toVersion: "0.28.0"
    });

    const cargoTomlBumps = extractPrBumps(
      makePr({ title: "Update tokio requirement from 1.38.0 to 1.40.0" }),
      [
        {
          filename: "Cargo.toml",
          status: "modified",
          patch: '-tokio = { version = "1.38.0", features = ["full"] }\n+tokio = { version = "1.40.0", features = ["full"] }'
        }
      ]
    );
    expect(cargoTomlBumps[0]).toMatchObject({
      packageName: "tokio",
      ecosystem: "cargo",
      fromVersion: "1.38.0",
      toVersion: "1.40.0"
    });

    const renovateTableFallback = extractPrBumps(
      makePr({
        title: "chore(deps): update dependency express to 4.21.1",
        body: "| Package | Change |\n| --- | --- |\n| express | `4.19.2` -> `4.21.1` |",
        user: { login: "renovate[bot]" }
      }),
      [{ filename: "package-lock.json", status: "modified" }]
    );
    expect(renovateTableFallback[0]).toMatchObject({
      packageName: "express",
      ecosystem: "npm",
      fromVersion: "4.19.2",
      toVersion: "4.21.1"
    });

    const directMap = new Map<Ecosystem, Set<string>>([
      ["npm", new Set(["lodash"])],
      ["gomod", new Set(["github.com/gin-gonic/gin"])]
    ]);
    const loaded = new Set<Ecosystem>(["npm", "gomod"]);
    expect(classifyDependencyScope("npm", "lodash", directMap, loaded)).toBe("direct");
    expect(classifyDependencyScope("npm", "follow-redirects", directMap, loaded)).toBe("transitive");
    expect(classifyDependencyScope("gomod", "golang.org/x/net", directMap, loaded)).toBe(
      "transitive"
    );
    expect(classifyDependencyScope("cargo", "serde", directMap, loaded)).toBe("unknown");
  });

  it("normalizes repo URLs, generates tag variants, caches with ETags, and guards 404 changelogs", async () => {
    expect(normalizeRepoUrl("git+https://github.com/colinhacks/zod.git")?.repoUrl).toBe(
      "https://github.com/colinhacks/zod"
    );
    expect(normalizeRepoUrl("git@github.com:psf/requests.git")?.repoUrl).toBe(
      "https://github.com/psf/requests"
    );
    expect(normalizeRepoUrl("github:serde-rs/serde")?.repoUrl).toBe(
      "https://github.com/serde-rs/serde"
    );

    const tags = buildReleaseTagCandidates("@acme/ui", "2.1.0", "packages/ui");
    expect(tags).toContain("v2.1.0");
    expect(tags).toContain("2.1.0");
    expect(tags).toContain("@acme/ui@2.1.0");
    expect(tags).toContain("@acme/ui-v2.1.0");
    expect(tags).toContain("packages/ui/v2.1.0");

    const db = createTestD1();
    openDbs.push(db);

    let etagObservedOnSecondCall: string | null = null;
    let releaseCalls = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);

      if (url === "https://registry.npmjs.org/%40acme%2Fui" || url === "https://registry.npmjs.org/@acme%2Fui") {
        return new Response(
          JSON.stringify({ repository: { url: "git+https://github.com/acme/mono.git" } }),
          { status: 200, headers: { etag: '"npm-etag-1"' } }
        );
      }

      if (url.includes("/releases/tags/%40acme%2Fui%402.1.0")) {
        releaseCalls++;
        const inm = headers.get("If-None-Match");
        if (inm === '"rel-etag-1"') {
          etagObservedOnSecondCall = inm;
          return new Response(null, { status: 304 });
        }
        return new Response(
          JSON.stringify({
            html_url: "https://github.com/acme/mono/releases/tag/@acme/ui@2.1.0",
            body: "## Breaking\n- Removed legacy API"
          }),
          { status: 200, headers: { etag: '"rel-etag-1"' } }
        );
      }

      if (url === "https://pypi.org/pypi/mysterypkg/json") {
        return new Response(
          JSON.stringify({ info: { project_urls: { Source: "https://github.com/acme/missing-notes" } } }),
          { status: 200 }
        );
      }

      return new Response("Not Found", { status: 404 });
    };

    const firstNotes = await fetchReleaseNotes("npm", "@acme/ui", "2.1.0", {
      db,
      fetchFn: mockFetch
    });
    expect(firstNotes.changelogMissing).toBe(false);
    expect(firstNotes.changelogText).toContain("Removed legacy API");

    const secondNotes = await fetchReleaseNotes("npm", "@acme/ui", "2.1.0", {
      db,
      fetchFn: mockFetch
    });
    expect(secondNotes.changelogMissing).toBe(false);
    expect(secondNotes.changelogText).toContain("Removed legacy API");
    expect(etagObservedOnSecondCall).toBe('"rel-etag-1"');
    expect(releaseCalls).toBe(2);

    // Changelog 404 Guard
    const missingNotes = await fetchReleaseNotes("pypi", "mysterypkg", "1.0.0", {
      db,
      fetchFn: mockFetch
    });
    expect(missingNotes.resolvedRepoUrl).toBe("https://github.com/acme/missing-notes");
    expect(missingNotes.changelogMissing).toBe(true);
    expect(missingNotes.changelogText).toBe("");

    // Go module proxy canonical resolution
    const goFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://proxy.golang.org/go.uber.org/zap/@v/v1.27.0.info") {
        return new Response(
          JSON.stringify({ Origin: { URL: "https://github.com/uber-go/zap" } }),
          { status: 200 }
        );
      }
      return new Response("", { status: 404 });
    };
    const goMeta = await resolveCanonicalRepoUrl("gomod", "go.uber.org/zap", "1.27.0", {
      db,
      fetchFn: goFetch
    });
    expect(goMeta.resolvedRepoUrl).toBe("https://github.com/uber-go/zap");

    // CHANGELOG.md fallback when GitHub Releases API returns 404
    const changelogFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://crates.io/api/v1/crates/anyhow") {
        return new Response(
          JSON.stringify({ crate: { repository: "https://github.com/dtolnay/anyhow" } }),
          { status: 200 }
        );
      }
      if (url === "https://raw.githubusercontent.com/dtolnay/anyhow/HEAD/CHANGELOG.md") {
        return new Response(
          [
            "# Changelog",
            "",
            "## [1.0.95] - 2026-12-01",
            "- Improved backtrace capture.",
            "",
            "## [1.0.94] - 2026-11-01",
            "- Older fix."
          ].join("\n"),
          { status: 200, headers: { etag: '"cl-etag"' } }
        );
      }
      return new Response("Not Found", { status: 404 });
    };
    const changelogFallback = await fetchReleaseNotes("cargo", "anyhow", "1.0.95", {
      db,
      fetchFn: changelogFetch
    });
    expect(changelogFallback.changelogMissing).toBe(false);
    expect(changelogFallback.changelogText).toContain("Improved backtrace capture");
    expect(changelogFallback.changelogText).not.toContain("Older fix");
    expect(changelogFallback.releaseUrl).toBe(
      "https://github.com/dtolnay/anyhow/blob/HEAD/CHANGELOG.md"
    );
  });
});
