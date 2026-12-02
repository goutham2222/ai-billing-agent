import { Pool, PoolClient, QueryResultRow } from 'pg';
import { env } from '../config/env.js';
import { normalizeDatabaseUrl, deriveReadonlyDatabaseUrl } from './db-url.js';

export { normalizeDatabaseUrl };

let poolInstance: Pool | null = null;

export function getReadonlyPool(): Pool {
  if (poolInstance) {
    return poolInstance;
  }

  const rawUrl = env.READONLY_DATABASE_URL?.trim();
  const connectionString = rawUrl
    ? normalizeDatabaseUrl(rawUrl)
    : env.ADMIN_DATABASE_URL?.trim() && env.READONLY_DB_PASSWORD?.trim()
      ? deriveReadonlyDatabaseUrl(env.ADMIN_DATABASE_URL.trim(), env.READONLY_DB_PASSWORD.trim())
      : undefined;

  if (!connectionString) {
    throw new Error(
      'READONLY_DATABASE_URL (or ADMIN_DATABASE_URL + READONLY_DB_PASSWORD) is not configured'
    );
  }

  poolInstance = new Pool({
    connectionString,
    ssl: {
      rejectUnauthorized: false,
    },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  });

  poolInstance.on('error', (err) => {
    console.error('[DB Readonly Pool] Unexpected error on idle client:', err);
  });

  return poolInstance;
}

/**
 * Executes a strictly read-only SQL query against the database with
 * session-level read-only mode and 3000ms statement timeout.
 */
export async function executeReadonlyQuery<T extends QueryResultRow = QueryResultRow>(
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const pool = getReadonlyPool();
    let client: PoolClient | null = null;

    try {
      client = await pool.connect();
      // Enforce read-only transaction and strict 3s statement timeout on session
      await client.query(
        'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY; SET statement_timeout = 3000;'
      );
      const result = await client.query<T>(sql, params);
      return result.rows;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      // Supavisor (Supabase Shared Pooler) can briefly cache stale auth after ALTER ROLE on boot;
      // reset the pool and retry once so the refreshed auth succeeds transparently.
      if (attempt === 0 && msg.includes('password authentication failed')) {
        poolInstance = null;
        await pool.end().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 400));
        continue;
      }
      throw err;
    } finally {
      if (client) {
        client.release();
      }
    }
  }

  throw new Error('Failed to execute read-only query after auth retry');
}
