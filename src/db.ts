import type {
  HttpCacheEntry,
  MarketplaceEntitlement,
  MarketplacePurchasePayload,
  MarketplaceStatus,
  ReserveSpendRequest,
  SpendLedgerResponse
} from "./types.js";

export const DEFAULT_MONTHLY_LLM_BUDGET_USD = 10.0;

function roundUsd(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
}

function getPrimarySession(db: D1Database): D1DatabaseSession {
  return db.withSession("first-primary");
}

function formatDayUtc(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function isFreePlan(planName: string): boolean {
  return /^free(\s+tier)?$/i.test(planName.trim());
}

/**
 * Parses `MONTHLY_LLM_BUDGET_USD` safely, falling back to `$10.00/mo`.
 */
export function parseMonthlyBudgetUsd(raw?: string): number {
  if (!raw || raw.trim() === "") {
    return DEFAULT_MONTHLY_LLM_BUDGET_USD;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_MONTHLY_LLM_BUDGET_USD;
  }
  return roundUsd(parsed);
}

/**
 * Records a GitHub webhook delivery ID idempotently via `INSERT OR IGNORE`.
 * Returns `true` when this delivery is new, `false` when it is a duplicate.
 */
export async function recordWebhookDelivery(
  db: D1Database,
  deliveryId: string,
  now: Date = new Date()
): Promise<boolean> {
  if (!deliveryId) {
    return false;
  }
  const session = getPrimarySession(db);
  const result = await session
    .prepare("INSERT OR IGNORE INTO webhook_deliveries (delivery_id, received_at) VALUES (?, ?)")
    .bind(deliveryId, now.toISOString())
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

function resolveMarketplaceState(payload: MarketplacePurchasePayload): {
  status: MarketplaceStatus;
  planId: number;
  planName: string;
} {
  const currentPlan = payload.marketplace_purchase.plan;
  switch (payload.action) {
    case "cancelled":
      return {
        status: "cancelled",
        planId: currentPlan.id,
        planName: currentPlan.name
      };
    case "pending_change": {
      const activePlan = payload.previous_marketplace_purchase?.plan ?? currentPlan;
      return {
        status: "pending_change",
        planId: activePlan.id,
        planName: activePlan.name
      };
    }
    case "purchased":
    case "changed":
    case "pending_change_cancelled":
      return {
        status: "active",
        planId: currentPlan.id,
        planName: currentPlan.name
      };
  }
}

/**
 * Upserts GitHub Marketplace subscription state in D1 using primary session consistency.
 */
export async function upsertMarketplaceSubscription(
  db: D1Database,
  payload: MarketplacePurchasePayload,
  now: Date = new Date()
): Promise<MarketplaceEntitlement> {
  const account = payload.marketplace_purchase.account;
  const state = resolveMarketplaceState(payload);
  const effectiveDate = payload.effective_date ?? null;
  const updatedAt = now.toISOString();

  const session = getPrimarySession(db);
  await session
    .prepare(
      `INSERT INTO marketplace_subscriptions (
         account_id, account_login, plan_id, plan_name, status, effective_date, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET
         account_login = excluded.account_login,
         plan_id = excluded.plan_id,
         plan_name = excluded.plan_name,
         status = excluded.status,
         effective_date = excluded.effective_date,
         updated_at = excluded.updated_at`
    )
    .bind(
      account.id,
      account.login,
      state.planId,
      state.planName,
      state.status,
      effectiveDate,
      updatedAt
    )
    .run();

  return getEntitlement(db, account.id);
}

/**
 * Reads GitHub Marketplace entitlement for an account ID via `withSession("first-primary")`.
 */
export async function getEntitlement(
  db: D1Database,
  accountId: number
): Promise<MarketplaceEntitlement> {
  const session = getPrimarySession(db);
  const row = await session
    .prepare(
      `SELECT account_id, account_login, plan_id, plan_name, status, effective_date, updated_at
       FROM marketplace_subscriptions
       WHERE account_id = ?`
    )
    .bind(accountId)
    .first<{
      account_id: number;
      account_login: string;
      plan_id: number;
      plan_name: string;
      status: MarketplaceStatus;
      effective_date: string | null;
      updated_at: string;
    }>();

  if (!row) {
    return {
      found: false,
      account_id: accountId,
      account_login: null,
      plan_id: null,
      plan_name: null,
      status: "none",
      effective_date: null,
      updated_at: null,
      active: false,
      is_paid: false
    };
  }

  const active = row.status === "active" || row.status === "pending_change";
  return {
    found: true,
    account_id: row.account_id,
    account_login: row.account_login,
    plan_id: row.plan_id,
    plan_name: row.plan_name,
    status: row.status,
    effective_date: row.effective_date,
    updated_at: row.updated_at,
    active,
    is_paid: active && !isFreePlan(row.plan_name)
  };
}

/**
 * Retrieves an ETag-cached upstream HTTP payload from D1.
 */
export async function getCachedHttp(db: D1Database, url: string): Promise<HttpCacheEntry | null> {
  const session = getPrimarySession(db);
  return session
    .prepare("SELECT url, etag, body, updated_at FROM http_cache WHERE url = ?")
    .bind(url)
    .first<HttpCacheEntry>();
}

/**
 * Stores or updates an ETag-cached upstream HTTP payload in D1.
 */
export async function putCachedHttp(
  db: D1Database,
  url: string,
  etag: string | null,
  body: string,
  now: Date = new Date()
): Promise<void> {
  const session = getPrimarySession(db);
  await session
    .prepare(
      `INSERT INTO http_cache (url, etag, body, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(url) DO UPDATE SET
         etag = excluded.etag,
         body = excluded.body,
         updated_at = excluded.updated_at`
    )
    .bind(url, etag, body, now.toISOString())
    .run();
}

/**
 * Atomically reserves estimated LLM spend in `llm_spend_ledger` via `withSession("first-primary")`,
 * enforcing the monthly cap (`$10.00/mo` default) inside SQLite so concurrent/recycled isolates cannot overspend.
 */
export async function reserveLlmSpend(
  db: D1Database,
  request: ReserveSpendRequest,
  options: { budgetUsd?: number; now?: Date } = {}
): Promise<SpendLedgerResponse> {
  if (!Number.isFinite(request.est_usd) || request.est_usd < 0 || request.est_usd > 10) {
    throw new RangeError(`Invalid est_usd: ${request.est_usd}`);
  }

  const now = options.now ?? new Date();
  const dayUtc = request.day_utc ?? formatDayUtc(now);
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(dayUtc)) {
    throw new RangeError(`Invalid day_utc format: ${dayUtc}`);
  }

  const budgetUsd = roundUsd(options.budgetUsd ?? DEFAULT_MONTHLY_LLM_BUDGET_USD);
  if (!Number.isFinite(budgetUsd) || budgetUsd < 0) {
    throw new RangeError(`Invalid budgetUsd: ${budgetUsd}`);
  }

  const monthUtc = dayUtc.slice(0, 7);
  const monthStart = `${monthUtc}-01`;
  const monthEnd = `${monthUtc}-31`;
  const estUsd = roundUsd(request.est_usd);
  const updatedAt = now.toISOString();

  const session = getPrimarySession(db);
  const ensureStmt = session
    .prepare("INSERT OR IGNORE INTO llm_spend_ledger (day_utc, est_usd, updated_at) VALUES (?, 0.0, ?)")
    .bind(dayUtc, updatedAt);

  const reserveStmt = session
    .prepare(
      `UPDATE llm_spend_ledger
       SET est_usd = ROUND(est_usd + ?, 6), updated_at = ?
       WHERE day_utc = ?
         AND (
           SELECT COALESCE(SUM(est_usd), 0.0)
           FROM llm_spend_ledger
           WHERE day_utc >= ? AND day_utc <= ?
         ) + ? <= ? + 1e-9`
    )
    .bind(estUsd, updatedAt, dayUtc, monthStart, monthEnd, estUsd, budgetUsd);

  const sumStmt = session
    .prepare(
      "SELECT COALESCE(SUM(est_usd), 0.0) AS month_spent_usd FROM llm_spend_ledger WHERE day_utc >= ? AND day_utc <= ?"
    )
    .bind(monthStart, monthEnd);

  const results = await session.batch<{ month_spent_usd?: number }>([
    ensureStmt,
    reserveStmt,
    sumStmt
  ]);

  const allowed = (results[1]?.meta?.changes ?? 0) === 1;
  const rawSpent = Number(results[2]?.results?.[0]?.month_spent_usd ?? 0);
  const monthSpentUsd = roundUsd(Math.max(0, rawSpent));
  const remainingUsd = roundUsd(Math.max(0, budgetUsd - monthSpentUsd));

  return {
    allowed,
    month_utc: monthUtc,
    day_utc: dayUtc,
    budget_usd: budgetUsd,
    month_spent_usd: monthSpentUsd,
    remaining_usd: remainingUsd,
    reserved_usd: allowed ? estUsd : 0
  };
}

/**
 * Reads current monthly LLM spend status from D1 via `withSession("first-primary")`.
 */
export async function getSpendStatus(
  db: D1Database,
  options: { budgetUsd?: number; now?: Date; dayUtc?: string } = {}
): Promise<SpendLedgerResponse> {
  const now = options.now ?? new Date();
  const dayUtc = options.dayUtc ?? formatDayUtc(now);
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(dayUtc)) {
    throw new RangeError(`Invalid day_utc format: ${dayUtc}`);
  }

  const budgetUsd = roundUsd(options.budgetUsd ?? DEFAULT_MONTHLY_LLM_BUDGET_USD);
  const monthUtc = dayUtc.slice(0, 7);
  const monthStart = `${monthUtc}-01`;
  const monthEnd = `${monthUtc}-31`;

  const session = getPrimarySession(db);
  const row = await session
    .prepare(
      "SELECT COALESCE(SUM(est_usd), 0.0) AS month_spent_usd FROM llm_spend_ledger WHERE day_utc >= ? AND day_utc <= ?"
    )
    .bind(monthStart, monthEnd)
    .first<{ month_spent_usd: number }>();

  const monthSpentUsd = roundUsd(Math.max(0, Number(row?.month_spent_usd ?? 0)));
  const remainingUsd = roundUsd(Math.max(0, budgetUsd - monthSpentUsd));

  return {
    allowed: monthSpentUsd < budgetUsd,
    month_utc: monthUtc,
    day_utc: dayUtc,
    budget_usd: budgetUsd,
    month_spent_usd: monthSpentUsd,
    remaining_usd: remainingUsd,
    reserved_usd: 0
  };
}
