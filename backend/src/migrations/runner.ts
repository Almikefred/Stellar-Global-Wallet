import fs from 'fs';
import path from 'path';
import { Pool, PoolClient } from 'pg';

const MIGRATIONS_DIR = path.join(__dirname);
const LOCK_KEY = 727_418_001;

export interface Migration {
  id: string;
  name: string;
  upPath: string;
  downPath: string | null;
}

export interface RunnerOptions {
  dryRun?: boolean;
  direction?: 'up' | 'down';
  target?: string;
  logger?: (message: string) => void;
}

export interface MigrationResult {
  applied: string[];
  reverted: string[];
  dryRun: boolean;
  sql: Array<{ id: string; direction: 'up' | 'down'; sql: string }>;
}

function defaultLogger(message: string): void {
  // eslint-disable-next-line no-console
  console.log(message);
}

export function discoverMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  if (!fs.existsSync(dir)) {
    return [];
  }

  const files = fs
    .readdirSync(dir)
    .filter((file) => /\.(up|down)\.sql$/.test(file))
    .sort();

  const byId = new Map<string, Migration>();

  for (const file of files) {
    const match = file.match(/^(\d+)[_-](.+?)\.(up|down)\.sql$/);
    if (!match) {
      continue;
    }

    const [, id, name, direction] = match;
    const existing = byId.get(id) ?? {
      id,
      name,
      upPath: '',
      downPath: null,
    };

    if (direction === 'up') {
      existing.upPath = path.join(dir, file);
    } else {
      existing.downPath = path.join(dir, file);
    }

    byId.set(id, existing);
  }

  return Array.from(byId.values())
    .filter((migration) => migration.upPath !== '')
    .sort((a, b) => a.id.localeCompare(b.id));
}

async function ensureMigrationsTable(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function getAppliedMigrations(client: PoolClient): Promise<string[]> {
  const result = await client.query<{ id: string }>(
    'SELECT id FROM schema_migrations ORDER BY id ASC'
  );
  return result.rows.map((row) => row.id);
}

function readSql(filePath: string): string {
  return fs.readFileSync(filePath, 'utf8');
}

async function withLock<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    return await fn(client);
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
    } finally {
      client.release();
    }
  }
}

export async function runMigrations(
  pool: Pool,
  options: RunnerOptions = {}
): Promise<MigrationResult> {
  const { dryRun = false, direction = 'up', target, logger = defaultLogger } = options;
  const migrations = discoverMigrations();
  const result: MigrationResult = {
    applied: [],
    reverted: [],
    dryRun,
    sql: [],
  };

  if (dryRun) {
    const client = await pool.connect();
    try {
      await ensureMigrationsTable(client);
      const applied = await getAppliedMigrations(client);
      const appliedSet = new Set(applied);

      if (direction === 'up') {
        for (const migration of migrations) {
          if (appliedSet.has(migration.id)) {
            continue;
          }
          if (target && migration.id > target) {
            break;
          }
          const sql = readSql(migration.upPath);
          result.applied.push(migration.id);
          result.sql.push({ id: migration.id, direction: 'up', sql });
          logger(`[dry-run] would apply ${migration.id}_${migration.name}`);
          logger(sql);
        }
      } else {
        const toRevert = migrations
          .filter((migration) => appliedSet.has(migration.id))
          .reverse();

        for (const migration of toRevert) {
          if (target && migration.id <= target) {
            break;
          }
          if (!migration.downPath) {
            throw new Error(
              `Migration ${migration.id}_${migration.name} has no down script`
            );
          }
          const sql = readSql(migration.downPath);
          result.reverted.push(migration.id);
          result.sql.push({ id: migration.id, direction: 'down', sql });
          logger(`[dry-run] would revert ${migration.id}_${migration.name}`);
          logger(sql);
        }
      }

      return result;
    } finally {
      client.release();
    }
  }

  return withLock(pool, async (client) => {
    await ensureMigrationsTable(client);
    const applied = await getAppliedMigrations(client);
    const appliedSet = new Set(applied);

    if (direction === 'up') {
      for (const migration of migrations) {
        if (appliedSet.has(migration.id)) {
          continue;
        }
        if (target && migration.id > target) {
          break;
        }

        const sql = readSql(migration.upPath);
        logger(`Applying ${migration.id}_${migration.name}`);

        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query(
            'INSERT INTO schema_migrations (id, name) VALUES ($1, $2)',
            [migration.id, migration.name]
          );
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }

        result.applied.push(migration.id);
        result.sql.push({ id: migration.id, direction: 'up', sql });
      }
    } else {
      const toRevert = migrations
        .filter((migration) => appliedSet.has(migration.id))
        .reverse();

      for (const migration of toRevert) {
        if (target && migration.id <= target) {
          break;
        }
        if (!migration.downPath) {
          throw new Error(
            `Migration ${migration.id}_${migration.name} has no down script`
          );
        }

        const sql = readSql(migration.downPath);
        logger(`Reverting ${migration.id}_${migration.name}`);

        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('DELETE FROM schema_migrations WHERE id = $1', [
            migration.id,
          ]);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }

        result.reverted.push(migration.id);
        result.sql.push({ id: migration.id, direction: 'down', sql });
      }
    }

    return result;
  });
}

export async function rollbackMigrations(
  pool: Pool,
  options: Omit<RunnerOptions, 'direction'> = {}
): Promise<MigrationResult> {
  return runMigrations(pool, { ...options, direction: 'down' });
}

function parseCliArgs(argv: string[]): RunnerOptions {
  const options: RunnerOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--down' || arg === '--rollback') {
      options.direction = 'down';
    } else if (arg === '--up') {
      options.direction = 'up';
    } else if (arg === '--target' && argv[i + 1]) {
      options.target = argv[i + 1];
      i += 1;
    }
  }
  return options;
}

if (require.main === module) {
  const { Pool: PgPool } = require('pg');
  const pool = new PgPool({ connectionString: process.env.DATABASE_URL });
  const options = parseCliArgs(process.argv.slice(2));

  runMigrations(pool, options)
    .then((result) => {
      const verb = result.dryRun ? 'Dry-run complete' : 'Migrations complete';
      // eslint-disable-next-line no-console
      console.log(
        `${verb}: applied=${result.applied.length} reverted=${result.reverted.length}`
      );
    })
    .catch((error) => {
      // eslint-disable-next-line no-console
      console.error('Migration failed:', error);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
