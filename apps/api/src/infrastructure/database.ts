import pg from 'pg';
import type { ApiConfig } from '../config.js';

const { Pool } = pg;

export type DatabasePool = pg.Pool;

export function createDatabase(config: ApiConfig): DatabasePool {
  return new Pool({
    connectionString: config.DATABASE_URL,
    max: config.NODE_ENV === 'test' ? 4 : 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: 'ai-voice-gateway-api',
  });
}

export async function databaseHealth(pool: DatabasePool): Promise<boolean> {
  try {
    const result = await pool.query<{ ok: number }>('SELECT 1 AS ok');
    return result.rows[0]?.ok === 1;
  } catch {
    return false;
  }
}
