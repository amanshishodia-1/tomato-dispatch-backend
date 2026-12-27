import { Pool, PoolConfig } from 'pg';
import { config } from '../config';

export function createPool(databaseUrl: string): Pool {
  const poolConfig: PoolConfig = {
    connectionString: databaseUrl,
    max: 15,
  };

  if (databaseUrl.includes('sslmode=require')) {
    poolConfig.ssl = { rejectUnauthorized: false };
  }

  return new Pool(poolConfig);
}

export const pool = createPool(config.DATABASE_URL);

export async function closePool(): Promise<void> {
  await pool.end();
}
