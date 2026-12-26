import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';

const MIGRATION_LOCK_KEY = 72748101;
const DEFAULT_MIGRATIONS_DIR = path.join(__dirname, 'migrations');

export async function runMigrations(
  pool: Pool,
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const entries = await fs.readdir(migrationsDir, { withFileTypes: true });
    const files = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
      .map((entry) => entry.name)
      .sort();

    const existingResult = await client.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations',
    );
    const existing = new Set(existingResult.rows.map((row) => row.filename));

    for (const filename of files) {
      if (existing.has(filename)) {
        continue;
      }

      const sqlPath = path.join(migrationsDir, filename);
      const sql = await fs.readFile(sqlPath, 'utf8');

      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (filename) VALUES ($1)',
          [filename],
        );
        await client.query('COMMIT');
        applied.push(filename);
        console.log(`[migrate] applied ${filename}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    if (applied.length === 0) {
      console.log('[migrate] no pending migrations');
    }

    return applied;
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    } catch {
      // ignore unlock errors if connection is broken
    }
    client.release();
  }
}

async function main(): Promise<void> {
  const { pool, closePool } = await import('./pool');
  try {
    await runMigrations(pool);
  } finally {
    await closePool();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[migrate] failed:', err);
    process.exit(1);
  });
}
