import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";

const MAX_D1_BOUND_PARAMS = 100;

function cloneRow<T>(row: Record<string, unknown>): T {
  return { ...row } as T;
}

function normalizeBoundParams(values: unknown[]): SQLInputValue[] {
  if (values.length > MAX_D1_BOUND_PARAMS) {
    throw new Error(
      `D1_ERROR: too many SQL variables (${values.length} > ${MAX_D1_BOUND_PARAMS})`
    );
  }
  return values.map((val, idx) => {
    if (val === undefined) {
      throw new TypeError(`D1_TYPE_ERROR: Type 'undefined' not supported for parameter #${idx + 1}`);
    }
    if (typeof val === "boolean") {
      return val ? 1 : 0;
    }
    return val as SQLInputValue;
  });
}

function buildMeta(
  changes = 0,
  lastRowId = 0,
  rowsRead = 0,
  rowsWritten = 0
): D1Meta & Record<string, unknown> {
  return {
    duration: 0,
    size_after: 0,
    rows_read: rowsRead,
    rows_written: rowsWritten,
    last_row_id: lastRowId,
    changed_db: changes > 0,
    changes
  };
}

class MockD1PreparedStatement implements D1PreparedStatement {
  private readonly db: DatabaseSync;
  private readonly sql: string;
  private readonly params: SQLInputValue[];

  constructor(db: DatabaseSync, sql: string, params: SQLInputValue[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new MockD1PreparedStatement(this.db, this.sql, normalizeBoundParams(values));
  }

  async first<T = unknown>(colName: string): Promise<T | null>;
  async first<T = Record<string, unknown>>(): Promise<T | null>;
  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.sql);
    const row = stmt.get(...this.params) as Record<string, unknown> | undefined;
    if (!row) {
      return null;
    }
    const cloned = cloneRow<Record<string, unknown>>(row);
    if (colName !== undefined) {
      return (cloned[colName] as T | undefined) ?? null;
    }
    return cloned as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.db.prepare(this.sql);
    if (stmt.columns().length === 0) {
      const info = stmt.run(...this.params);
      const changes = Number(info.changes);
      return {
        results: [] as T[],
        success: true,
        meta: buildMeta(changes, Number(info.lastInsertRowid), 0, changes)
      };
    }
    const rows = stmt.all(...this.params) as Record<string, unknown>[];
    return {
      results: rows.map((r) => cloneRow<T>(r)),
      success: true,
      meta: buildMeta(0, 0, rows.length, 0)
    };
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.db.prepare(this.sql);
    if (stmt.columns().length > 0) {
      const rows = stmt.all(...this.params) as Record<string, unknown>[];
      return {
        results: rows.map((r) => cloneRow<T>(r)),
        success: true,
        meta: buildMeta(0, 0, rows.length, 0)
      };
    }
    const info = stmt.run(...this.params);
    const changes = Number(info.changes);
    return {
      results: [] as T[],
      success: true,
      meta: buildMeta(changes, Number(info.lastInsertRowid), 0, changes)
    };
  }

  async raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  async raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<unknown> {
    const stmt = this.db.prepare(this.sql);
    const cols = stmt.columns().map((c) => c.name);
    const rows = stmt.all(...this.params) as Record<string, unknown>[];
    const tuples = rows.map((r) => cols.map((col) => r[col])) as T[];
    if (options?.columnNames) {
      return [cols, ...tuples];
    }
    return tuples;
  }

  executeSync<T = unknown>(): D1Result<T> {
    const stmt = this.db.prepare(this.sql);
    if (stmt.columns().length > 0) {
      const rows = stmt.all(...this.params) as Record<string, unknown>[];
      return {
        results: rows.map((r) => cloneRow<T>(r)),
        success: true,
        meta: buildMeta(0, 0, rows.length, 0)
      };
    }
    const info = stmt.run(...this.params);
    const changes = Number(info.changes);
    return {
      results: [] as T[],
      success: true,
      meta: buildMeta(changes, Number(info.lastInsertRowid), 0, changes)
    };
  }
}

class MockD1Session implements D1DatabaseSession {
  private readonly db: DatabaseSync;
  private bookmark: string | null;

  constructor(db: DatabaseSync, initialBookmark: string | null) {
    this.db = db;
    this.bookmark = initialBookmark;
  }

  prepare(query: string): D1PreparedStatement {
    return new MockD1PreparedStatement(this.db, query);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const results: D1Result<T>[] = [];
      for (const stmt of statements) {
        if (!(stmt instanceof MockD1PreparedStatement)) {
          throw new Error("Unsupported statement passed to MockD1Session.batch");
        }
        results.push(stmt.executeSync<T>());
      }
      this.db.exec("COMMIT");
      this.bookmark = "first-primary-committed";
      return results;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getBookmark(): string | null {
    return this.bookmark;
  }
}

export class MockD1Database implements D1Database {
  readonly sqlite: DatabaseSync;
  readonly sessionConstraints: Array<string | undefined> = [];

  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
  }

  prepare(query: string): D1PreparedStatement {
    return new MockD1PreparedStatement(this.sqlite, query);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    return this.withSession("first-primary").batch<T>(statements);
  }

  async exec(query: string): Promise<D1ExecResult> {
    this.sqlite.exec(query);
    return { count: 1, duration: 0 };
  }

  withSession(constraintOrBookmark?: D1SessionBookmark | D1SessionConstraint): D1DatabaseSession {
    this.sessionConstraints.push(constraintOrBookmark);
    return new MockD1Session(this.sqlite, constraintOrBookmark ?? null);
  }

  async dump(): Promise<ArrayBuffer> {
    return new ArrayBuffer(0);
  }

  close(): void {
    this.sqlite.close();
  }
}

/**
 * Creates a fresh SQLite-backed D1 mock initialized with `migrations/0001_init.sql`.
 */
export function createTestD1(): MockD1Database {
  const db = new MockD1Database();
  const here = dirname(fileURLToPath(import.meta.url));
  const migrationPath = resolve(here, "../../migrations/0001_init.sql");
  const sql = readFileSync(migrationPath, "utf8");
  db.sqlite.exec(sql);
  return db;
}
