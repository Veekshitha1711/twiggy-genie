import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { config } from "../config.js";

/**
 * Tiny DB facade over either node-postgres (Neon / any Postgres) or PGlite (embedded
 * Postgres compiled to WASM, used for local dev and tests). Same SQL runs on both.
 */
export interface Queryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

async function createPgDb(url: string): Promise<Db> {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    ssl: /sslmode=require|neon\.tech/.test(url) ? { rejectUnauthorized: false } : undefined,
  });
  const q: Queryable["query"] = async (sql, params) => (await pool.query(sql, params as any[])).rows;
  return {
    query: q,
    exec: async (sql) => void (await pool.query(sql)),
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn({ query: async (s, p) => (await client.query(s, p as any[])).rows });
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function createPgliteDb(dir: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const lite = dir === "memory://" ? new PGlite() : new PGlite(dir);
  await lite.waitReady;
  return {
    query: async (sql, params) => (await lite.query<any>(sql, params as any[])).rows,
    exec: async (sql) => void (await lite.exec(sql)),
    tx: (fn) => lite.transaction((t) => fn({ query: async (s, p) => (await t.query<any>(s, p as any[])).rows })),
    close: () => lite.close(),
  };
}

let instance: Db | undefined;

export async function initDb(opts: { url?: string; pgliteDir?: string } = {}): Promise<Db> {
  // An explicit pgliteDir (tests, evals) always means embedded PGlite, even if DATABASE_URL is set.
  const url = opts.url ?? (opts.pgliteDir ? "" : config.databaseUrl);
  instance = url ? await createPgDb(url) : await createPgliteDb(opts.pgliteDir ?? config.pgliteDir);
  const here = dirname(fileURLToPath(import.meta.url));
  await instance.exec(readFileSync(join(here, "schema.sql"), "utf8"));
  return instance;
}

export function db(): Db {
  if (!instance) throw new Error("DB not initialised; call initDb() first");
  return instance;
}
