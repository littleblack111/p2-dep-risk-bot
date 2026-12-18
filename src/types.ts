export type Ecosystem = "npm" | "pypi" | "cargo" | "gomod";

export type DependencyScope = "direct" | "transitive" | "unknown";

export type VerdictLevel = "SAFE" | "CAUTION" | "BREAKING" | "INFO";

export type MarketplaceAction =
  | "purchased"
  | "changed"
  | "cancelled"
  | "pending_change"
  | "pending_change_cancelled";

export type MarketplaceStatus = "active" | "cancelled" | "pending_change";

export interface Env {
  DB: D1Database;
  GITHUB_APP_ID: string;
  GITHUB_PRIVATE_KEY: string;
  GITHUB_WEBHOOK_SECRET: string;
  GEMINI_API_KEY?: string;
  MONTHLY_LLM_BUDGET_USD?: string;
}

export interface CallsiteMatch {
  file: string;
  line: number;
  snippet: string;
  matched_symbol?: string | null;
}

export interface RiskVerdict {
  verdict: VerdictLevel;
  package_name: string;
  ecosystem: Ecosystem;
  from_version?: string | null;
  to_version: string;
  dependency_scope: DependencyScope;
  changelog_missing: boolean;
  resolved_repo_url?: string | null;
  release_url?: string | null;
  summary: string;
  callsites: CallsiteMatch[];
  llm_used: boolean;
  est_llm_usd: number;
  head_sha: string;
  evaluated_at: string;
}

export interface SpendLedgerResponse {
  allowed: boolean;
  month_utc: string;
  day_utc?: string;
  budget_usd?: number;
  month_spent_usd: number;
  remaining_usd: number;
  reserved_usd: number;
}

export interface ReserveSpendRequest {
  track: "p1" | "p2" | "p3";
  est_usd: number;
  day_utc?: string;
}

export interface MarketplacePlanInfo {
  id: number;
  name: string;
  monthly_price_in_cents?: number;
  yearly_price_in_cents?: number;
  price_model?: string;
}

export interface MarketplaceAccountInfo {
  id: number;
  login: string;
  type?: string;
}

export interface MarketplacePurchasePayload {
  action: MarketplaceAction;
  effective_date?: string | null;
  marketplace_purchase: {
    account: MarketplaceAccountInfo;
    plan: MarketplacePlanInfo;
    free_trial_ends_on?: string | null;
    next_billing_date?: string | null;
  };
  previous_marketplace_purchase?: {
    account?: MarketplaceAccountInfo;
    plan?: MarketplacePlanInfo;
  } | null;
}

export interface MarketplaceEntitlement {
  found: boolean;
  account_id: number;
  account_login: string | null;
  plan_id: number | null;
  plan_name: string | null;
  status: MarketplaceStatus | "none";
  effective_date: string | null;
  updated_at: string | null;
  active: boolean;
  is_paid: boolean;
}

export interface HttpCacheEntry {
  url: string;
  etag: string | null;
  body: string;
  updated_at: string;
}

export interface GitHubUser {
  login: string;
  type?: string;
}

export interface GitHubPullRequest {
  number: number;
  state: string;
  title: string;
  body?: string | null;
  user: GitHubUser | null;
  head: {
    sha: string;
    ref: string;
  };
  base: {
    sha: string;
    ref: string;
  };
}

export interface PullRequestWebhookPayload {
  action: string;
  number?: number;
  pull_request: GitHubPullRequest;
  repository: {
    name: string;
    full_name: string;
    private: boolean;
    owner: {
      id: number;
      login: string;
    };
  };
  installation?: {
    id: number;
  };
}

export interface GitHubPullRequestFile {
  filename: string;
  status: string;
  patch?: string;
}

export interface DependencyBump {
  packageName: string;
  ecosystem: Ecosystem;
  fromVersion: string | null;
  toVersion: string;
  manifestDir: string;
  sourceFile?: string;
}

export interface RegistryMetadata {
  ecosystem: Ecosystem;
  packageName: string;
  resolvedRepoUrl: string | null;
  repoDirectory: string | null;
}

export interface ReleaseNotesResult {
  resolvedRepoUrl: string | null;
  releaseUrl: string | null;
  changelogText: string;
  changelogMissing: boolean;
}

export interface LlmSynthesisResult {
  used: boolean;
  estUsd: number;
  verdict?: "SAFE" | "CAUTION" | "BREAKING";
  summary?: string;
  budgetExhausted?: boolean;
}
