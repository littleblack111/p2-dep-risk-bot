import { parseMonthlyBudgetUsd, reserveLlmSpend } from "./db.js";
import type {
  CallsiteMatch,
  DependencyScope,
  Ecosystem,
  Env,
  LlmSynthesisResult,
  VerdictLevel
} from "./types.js";

const GEMINI_MODEL = "gemini-2.5-flash-lite";
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const DEFAULT_GEMINI_TIMEOUT_MS = 10_000;
const DEFAULT_EST_CALL_USD = 0.002;

export interface LlmSynthesisInput {
  packageName: string;
  ecosystem: Ecosystem;
  fromVersion: string | null;
  toVersion: string;
  dependencyScope: DependencyScope;
  changelogMissing: boolean;
  changelogText: string;
  callsites: CallsiteMatch[];
  deterministicVerdict: VerdictLevel;
  deterministicSummary: string;
}

export interface LlmOptions {
  fetchFn?: typeof fetch;
  now?: Date;
  estUsd?: number;
  timeoutMs?: number;
}

function clampVerdict(
  candidate: unknown,
  changelogMissing: boolean,
  fallback: VerdictLevel
): "SAFE" | "CAUTION" | "BREAKING" {
  const valid =
    candidate === "SAFE" || candidate === "CAUTION" || candidate === "BREAKING"
      ? candidate
      : fallback === "INFO"
        ? "CAUTION"
        : fallback;

  if (changelogMissing && valid === "SAFE") {
    return "CAUTION";
  }
  return valid;
}

function buildPrompt(input: LlmSynthesisInput): string {
  const callsiteLines = input.callsites
    .slice(0, 10)
    .map((cs) => `- ${cs.file}:${cs.line} [${cs.matched_symbol ?? "import"}]: ${cs.snippet}`)
    .join("\n");

  const notes = input.changelogText.trim()
    ? input.changelogText.slice(0, 4000)
    : "(No upstream release notes found — changelog_missing=true)";

  return [
    "You are a dependency upgrade risk analyst. Respond ONLY with compact JSON: {\"verdict\":\"SAFE\"|\"CAUTION\"|\"BREAKING\",\"summary\":\"<= 220 chars concise summary\"}.",
    `Package: ${input.packageName} (${input.ecosystem}), ${input.fromVersion ?? "unknown"} -> ${input.toVersion}, scope=${input.dependencyScope}, changelog_missing=${input.changelogMissing}.`,
    `Deterministic pre-check: ${input.deterministicVerdict} (${input.deterministicSummary})`,
    "Rule: If changelog_missing is true, verdict MUST NOT be SAFE.",
    "Release Notes:",
    notes,
    "Repository Callsites:",
    callsiteLines || "(No callsites matched)"
  ].join("\n\n");
}

function parseGeminiJsonResponse(rawBody: string): { verdict?: string; summary?: string } | null {
  try {
    const outer = JSON.parse(rawBody) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };
    const text = outer.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!text) {
      return null;
    }
    const cleaned = text.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
    return JSON.parse(cleaned) as { verdict?: string; summary?: string };
  } catch {
    return null;
  }
}

/**
 * Runs optional Gemini Flash-Lite synthesis strictly gated by `GEMINI_API_KEY`,
 * non-transitive scope, and the atomic D1 `$10.00/mo` global spend ledger.
 */
export async function synthesizeWithLlm(
  env: Env,
  input: LlmSynthesisInput,
  options: LlmOptions = {}
): Promise<LlmSynthesisResult> {
  // Item 30 invariant: pure transitive bumps NEVER invoke LLM and ALWAYS cost $0.
  if (input.dependencyScope === "transitive") {
    return { used: false, estUsd: 0 };
  }

  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return { used: false, estUsd: 0 };
  }

  const estUsd = options.estUsd ?? DEFAULT_EST_CALL_USD;
  const budgetUsd = parseMonthlyBudgetUsd(env.MONTHLY_LLM_BUDGET_USD);
  const reservation = await reserveLlmSpend(
    env.DB,
    { track: "p2", est_usd: estUsd },
    { budgetUsd, now: options.now }
  );

  if (!reservation.allowed) {
    return { used: false, estUsd: 0, budgetExhausted: true };
  }

  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;
  const prompt = buildPrompt(input);

  let res: Response;
  try {
    res = await fetchFn(GEMINI_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 256,
          responseMimeType: "application/json"
        }
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    return { used: false, estUsd: reservation.reserved_usd };
  }

  if (!res.ok) {
    return { used: false, estUsd: reservation.reserved_usd };
  }

  const parsed = parseGeminiJsonResponse(await res.text());
  if (!parsed) {
    return { used: false, estUsd: reservation.reserved_usd };
  }

  const safeVerdict = clampVerdict(
    parsed.verdict,
    input.changelogMissing,
    input.deterministicVerdict
  );
  const summaryText =
    typeof parsed.summary === "string" && parsed.summary.trim().length > 0
      ? parsed.summary.trim().slice(0, 400)
      : input.deterministicSummary;

  return {
    used: true,
    estUsd: reservation.reserved_usd,
    verdict: safeVerdict,
    summary: summaryText
  };
}
