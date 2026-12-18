import { describe, expect, it } from "vitest";
import { resolveCanonicalRepoUrl } from "../src/registry.js";

const runLive = process.env.RUN_LIVE_TESTS === "1";

describe.skipIf(!runLive)("Live read-only public registry smoke tests", () => {
  it("resolves canonical GitHub repository on npm (zod)", async () => {
    const meta = await resolveCanonicalRepoUrl("npm", "zod", "3.23.8");
    expect(meta.resolvedRepoUrl).toBe("https://github.com/colinhacks/zod");
  });

  it("resolves canonical GitHub repository on PyPI (requests)", async () => {
    const meta = await resolveCanonicalRepoUrl("pypi", "requests", "2.32.3");
    expect(meta.resolvedRepoUrl).toBe("https://github.com/psf/requests");
  });

  it("resolves canonical GitHub repository on crates.io (serde)", async () => {
    const meta = await resolveCanonicalRepoUrl("cargo", "serde", "1.0.210");
    expect(meta.resolvedRepoUrl).toBe("https://github.com/serde-rs/serde");
  });
});
