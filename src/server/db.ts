import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Pool, type PoolClient } from 'pg';

export type DbDialect = 'sqlite' | 'postgres';
export type SqlParam = string | number | null;

export interface DbRunResult {
  changes: number;
  lastInsertRowid: number;
}

export interface DbExecutor {
  readonly dialect: DbDialect;
  queryAll<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>;
  queryOne<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T | undefined>;
  execute(sql: string, params?: SqlParam[]): Promise<DbRunResult>;
  insertReturningId(sql: string, params?: SqlParam[]): Promise<number>;
}

export interface DbClient extends DbExecutor {
  withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface CreateDatabaseOptions {
  dbPath?: string;
  databaseUrl?: string;
}

export function utcNowString(date = new Date()): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function toPgPlaceholders(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => {
    index += 1;
    return `$${index}`;
  });
}

function createSqliteExecutor(rawDb: DatabaseSync): DbExecutor {
  return {
    dialect: 'sqlite',
    async queryAll<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
      return rawDb.prepare(sql).all(...params) as T[];
    },
    async queryOne<T = Record<string, unknown>>(
      sql: string,
      params: SqlParam[] = [],
    ): Promise<T | undefined> {
      return rawDb.prepare(sql).get(...params) as T | undefined;
    },
    async execute(sql: string, params: SqlParam[] = []): Promise<DbRunResult> {
      const result = rawDb.prepare(sql).run(...params);
      return {
        changes: Number(result.changes ?? 0),
        lastInsertRowid: Number(result.lastInsertRowid ?? 0),
      };
    },
    async insertReturningId(sql: string, params: SqlParam[] = []): Promise<number> {
      const result = rawDb.prepare(sql).run(...params);
      return Number(result.lastInsertRowid ?? 0);
    },
  };
}

function createPgExecutor(runner: Pool | PoolClient): DbExecutor {
  return {
    dialect: 'postgres',
    async queryAll<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
      const res = await runner.query(toPgPlaceholders(sql), params);
      return res.rows as T[];
    },
    async queryOne<T = Record<string, unknown>>(
      sql: string,
      params: SqlParam[] = [],
    ): Promise<T | undefined> {
      const res = await runner.query(toPgPlaceholders(sql), params);
      return (res.rows[0] as T | undefined) ?? undefined;
    },
    async execute(sql: string, params: SqlParam[] = []): Promise<DbRunResult> {
      const res = await runner.query(toPgPlaceholders(sql), params);
      return {
        changes: Number(res.rowCount ?? 0),
        lastInsertRowid: 0,
      };
    },
    async insertReturningId(sql: string, params: SqlParam[] = []): Promise<number> {
      const trimmed = sql.trim().replace(/;+$/, '');
      const withReturning = /\bRETURNING\b/i.test(trimmed) ? trimmed : `${trimmed} RETURNING id`;
      const res = await runner.query(toPgPlaceholders(withReturning), params);
      return Number((res.rows[0] as { id?: number | string } | undefined)?.id ?? 0);
    },
  };
}

function ensureSqliteColumn(rawDb: DatabaseSync, table: string, columnDef: string, columnName: string): void {
  const cols = rawDb.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === columnName)) {
    rawDb.exec(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`);
  }
}

function initSqliteSchema(rawDb: DatabaseSync): void {
  rawDb.exec(`
    CREATE TABLE IF NOT EXISTS workspaces (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'staff')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      sku TEXT NOT NULL,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      unit_price REAL NOT NULL CHECK(unit_price > 0),
      cost_price REAL NOT NULL CHECK(cost_price >= 0),
      stock INTEGER NOT NULL CHECK(stock >= 0),
      reorder_level INTEGER NOT NULL DEFAULT 10 CHECK(reorder_level >= 0),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(workspace_id, sku)
    );

    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      company TEXT NOT NULL DEFAULT '',
      credit_limit REAL NOT NULL DEFAULT 5000 CHECK(credit_limit >= 0),
      total_due REAL NOT NULL DEFAULT 0 CHECK(total_due >= 0),
      total_spent REAL NOT NULL DEFAULT 0 CHECK(total_spent >= 0),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      invoice_number TEXT NOT NULL,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      subtotal REAL NOT NULL CHECK(subtotal >= 0),
      discount_amount REAL NOT NULL DEFAULT 0 CHECK(discount_amount >= 0),
      total_amount REAL NOT NULL CHECK(total_amount >= 0),
      paid_amount REAL NOT NULL DEFAULT 0 CHECK(paid_amount >= 0),
      due_amount REAL NOT NULL DEFAULT 0 CHECK(due_amount >= 0),
      payment_status TEXT NOT NULL CHECK(payment_status IN ('paid', 'partial', 'due')),
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(workspace_id, invoice_number)
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      product_id INTEGER NOT NULL REFERENCES products(id),
      sku TEXT NOT NULL,
      product_name TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      unit_price REAL NOT NULL CHECK(unit_price > 0),
      line_total REAL NOT NULL CHECK(line_total >= 0)
    );

    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      order_id INTEGER REFERENCES orders(id),
      amount REAL NOT NULL CHECK(amount > 0),
      payment_method TEXT NOT NULL CHECK(payment_method IN ('cash', 'bank_transfer', 'mobile_banking', 'card')),
      note TEXT NOT NULL DEFAULT '',
      recorded_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_label TEXT NOT NULL,
      details TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Backward-compatible migration if tables existed without workspace_id
  const userCols = rawDb.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>;
  if (!userCols.some((c) => c.name === 'workspace_id')) {
    const wsCount = rawDb.prepare('SELECT COUNT(*) as count FROM workspaces').get() as { count: number };
    if (Number(wsCount.count) === 0) {
      rawDb.prepare('INSERT INTO workspaces (id, name, created_at) VALUES (1, ?, ?)').run(
        'Default Workspace',
        utcNowString(),
      );
    }
    for (const table of ['users', 'products', 'customers', 'orders', 'payments', 'audit_logs']) {
      ensureSqliteColumn(rawDb, table, 'workspace_id INTEGER NOT NULL DEFAULT 1', 'workspace_id');
    }
  }

  rawDb.exec(`
    CREATE INDEX IF NOT EXISTS idx_users_workspace ON users(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_products_workspace ON products(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_customers_workspace ON customers(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_orders_workspace ON orders(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
    CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at);
    CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
    CREATE INDEX IF NOT EXISTS idx_payments_workspace ON payments(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_payments_customer ON payments(customer_id);
    CREATE INDEX IF NOT EXISTS idx_audit_workspace ON audit_logs(workspace_id);
  `);
}

async function initPostgresSchema(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS workspaces (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    );

    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'staff')),
      created_at TEXT NOT NULL DEFAULT to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    );

    CREATE TABLE IF NOT EXISTS products (
      id SERIAL PRIMARY KEY,
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      sku TEXT NOT NULL,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      unit_price DOUBLE PRECISION NOT NULL CHECK(unit_price > 0),
      cost_price DOUBLE PRECISION NOT NULL CHECK(cost_price >= 0),
      stock INTEGER NOT NULL CHECK(stock >= 0),
      reorder_level INTEGER NOT NULL DEFAULT 10 CHECK(reorder_level >= 0),
      updated_at TEXT NOT NULL DEFAULT to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      UNIQUE(workspace_id, sku)
    );

    CREATE TABLE IF NOT EXISTS customers (
      id SERIAL PRIMARY KEY,
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      company TEXT NOT NULL DEFAULT '',
      credit_limit DOUBLE PRECISION NOT NULL DEFAULT 5000 CHECK(credit_limit >= 0),
      total_due DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK(total_due >= 0),
      total_spent DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK(total_spent >= 0),
      created_at TEXT NOT NULL DEFAULT to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    );

    CREATE TABLE IF NOT EXISTS orders (
      id SERIAL PRIMARY KEY,
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      invoice_number TEXT NOT NULL,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      subtotal DOUBLE PRECISION NOT NULL CHECK(subtotal >= 0),
      discount_amount DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK(discount_amount >= 0),
      total_amount DOUBLE PRECISION NOT NULL CHECK(total_amount >= 0),
      paid_amount DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK(paid_amount >= 0),
      due_amount DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK(due_amount >= 0),
      payment_status TEXT NOT NULL CHECK(payment_status IN ('paid', 'partial', 'due')),
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
      UNIQUE(workspace_id, invoice_number)
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id SERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      product_id INTEGER NOT NULL REFERENCES products(id),
      sku TEXT NOT NULL,
      product_name TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      unit_price DOUBLE PRECISION NOT NULL CHECK(unit_price > 0),
      line_total DOUBLE PRECISION NOT NULL CHECK(line_total >= 0)
    );

    CREATE TABLE IF NOT EXISTS payments (
      id SERIAL PRIMARY KEY,
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      order_id INTEGER REFERENCES orders(id),
      amount DOUBLE PRECISION NOT NULL CHECK(amount > 0),
      payment_method TEXT NOT NULL CHECK(payment_method IN ('cash', 'bank_transfer', 'mobile_banking', 'card')),
      note TEXT NOT NULL DEFAULT '',
      recorded_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id SERIAL PRIMARY KEY,
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_label TEXT NOT NULL,
      details TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
    );
  `);

  // Backward-compatible migration for pre-existing PostgreSQL databases
  await pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'workspace_id'
      ) THEN
        IF NOT EXISTS (SELECT 1 FROM workspaces) THEN
          INSERT INTO workspaces (name) VALUES ('Default Workspace');
        END IF;
        ALTER TABLE users ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES workspaces(id) ON DELETE CASCADE;
        ALTER TABLE products ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES workspaces(id) ON DELETE CASCADE;
        ALTER TABLE customers ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES workspaces(id) ON DELETE CASCADE;
        ALTER TABLE orders ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES workspaces(id) ON DELETE CASCADE;
        ALTER TABLE payments ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES workspaces(id) ON DELETE CASCADE;
        ALTER TABLE audit_logs ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1 REFERENCES workspaces(id) ON DELETE CASCADE;
        ALTER TABLE products DROP CONSTRAINT IF EXISTS products_sku_key;
        ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_invoice_number_key;
      END IF;
    END $$;
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_users_workspace ON users(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_products_workspace ON products(workspace_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_products_ws_sku ON products(workspace_id, sku);
    CREATE INDEX IF NOT EXISTS idx_customers_workspace ON customers(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_orders_workspace ON orders(workspace_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_ws_invoice ON orders(workspace_id, invoice_number);
    CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
    CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at);
    CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
    CREATE INDEX IF NOT EXISTS idx_payments_workspace ON payments(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_payments_customer ON payments(customer_id);
    CREATE INDEX IF NOT EXISTS idx_audit_workspace ON audit_logs(workspace_id);
  `);
}

function shouldUseSsl(connectionString: string): boolean {
  if (/sslmode=disable/i.test(connectionString)) return false;
  if (/localhost|127\.0\.0\.1/i.test(connectionString)) return false;
  return true;
}

export async function createDatabase(
  options: string | CreateDatabaseOptions = {},
): Promise<DbClient> {
  const normalized: CreateDatabaseOptions =
    typeof options === 'string' ? { dbPath: options } : options;
  const databaseUrl = (normalized.databaseUrl ?? process.env.DATABASE_URL ?? '').trim();

  if (databaseUrl) {
    const pool = new Pool({
      connectionString: databaseUrl,
      ssl: shouldUseSsl(databaseUrl) ? { rejectUnauthorized: false } : false,
      max: 10,
      idleTimeoutMillis: 30_000,
    });

    await initPostgresSchema(pool);
    const baseExecutor = createPgExecutor(pool);

    return {
      ...baseExecutor,
      async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const txExecutor = createPgExecutor(client);
          const result = await fn(txExecutor);
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }
      },
      async close(): Promise<void> {
        await pool.end();
      },
    };
  }

  const dbPath =
    normalized.dbPath ||
    process.env.DB_PATH ||
    path.resolve(process.cwd(), 'data', 'ledgerops.db');

  if (dbPath !== ':memory:') {
    const dir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(dir, { recursive: true });
  }

  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('PRAGMA journal_mode = WAL;');
  rawDb.exec('PRAGMA foreign_keys = ON;');
  rawDb.exec('PRAGMA busy_timeout = 5000;');
  initSqliteSchema(rawDb);

  const baseExecutor = createSqliteExecutor(rawDb);
  let txQueue: Promise<void> = Promise.resolve();

  return {
    ...baseExecutor,
    async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      let release!: () => void;
      const waitForTurn = txQueue;
      txQueue = new Promise<void>((resolve) => {
        release = resolve;
      });

      await waitForTurn;
      rawDb.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(baseExecutor);
        rawDb.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          rawDb.exec('ROLLBACK');
        } catch {
          // ignore if transaction already closed
        }
        throw err;
      } finally {
        release();
      }
    },
    async close(): Promise<void> {
      rawDb.close();
    },
  };
}

export async function seedSampleBusinessData(db: DbClient): Promise<void> {
  const existing = await db.queryOne<{ count: number | string }>(
    'SELECT COUNT(*) as count FROM workspaces',
  );
  if (Number(existing?.count ?? 0) > 0) {
    return;
  }

  await db.withTransaction(async (tx) => {
    const doubleCheck = await tx.queryOne<{ count: number | string }>(
      'SELECT COUNT(*) as count FROM workspaces',
    );
    if (Number(doubleCheck?.count ?? 0) > 0) {
      return;
    }

    const today = utcNowString();
    const workspaceId = await tx.insertReturningId(
      'INSERT INTO workspaces (name, created_at) VALUES (?, ?)',
      ['Demo Business Ledger', today],
    );

    const products: Array<[string, string, string, number, number, number, number]> = [
      ['EL-401', 'Industrial LED Floodlight 100W', 'Electrical', 42.0, 29.5, 48, 12],
      ['EL-402', 'Circuit Breaker 32A Dual Pole', 'Electrical', 18.5, 11.0, 7, 15],
      ['PL-205', 'UPVC Pressure Pipe 2-Inch (6m)', 'Plumbing', 24.0, 16.5, 65, 20],
      ['PL-209', 'Brass Ball Valve 1-Inch', 'Plumbing', 14.75, 9.2, 4, 10],
      ['HW-108', 'Cordless Hammer Drill 20V', 'Power Tools', 135.0, 96.0, 14, 5],
      ['HW-112', 'Laser Distance Meter 60m', 'Power Tools', 68.0, 46.0, 0, 6],
      ['SF-301', 'Heavy-Duty Safety Helmet', 'Safety Gear', 12.5, 7.5, 82, 20],
      ['SF-304', 'Cut-Resistant Work Gloves (Pair)', 'Safety Gear', 8.0, 4.4, 9, 15],
    ];
    const productIds: number[] = [];
    for (const p of products) {
      const id = await tx.insertReturningId(
        `
        INSERT INTO products (workspace_id, sku, name, category, unit_price, cost_price, stock, reorder_level, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        [workspaceId, ...p, today],
      );
      productIds.push(id);
    }

    const customers: Array<[string, string, string, number, number, number]> = [
      ['Karim Uddin', '+880 1711-248910', 'Metro Builders Ltd.', 5000, 620.0, 2140.0],
      ['Farhana Rahman', '+880 1819-550132', 'Dhaka Electrical Works', 3500, 0.0, 1480.0],
      ['Tanvir Ahmed', '+880 1912-884021', 'Greenline Contractors', 2000, 415.0, 955.0],
      ['Walk-in Retail', '+880 1000-000000', 'Counter Sales', 0, 0.0, 520.0],
    ];
    const customerIds: number[] = [];
    for (const c of customers) {
      const id = await tx.insertReturningId(
        `
        INSERT INTO customers (workspace_id, name, phone, company, credit_limit, total_due, total_spent, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
        [workspaceId, ...c, today],
      );
      customerIds.push(id);
    }

    const insertOrderSql = `
      INSERT INTO orders (
        workspace_id, invoice_number, customer_id, subtotal, discount_amount,
        total_amount, paid_amount, due_amount, payment_status,
        notes, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
    const insertOrderItemSql = `
      INSERT INTO order_items (order_id, product_id, sku, product_name, quantity, unit_price, line_total)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `;
    const insertPaymentSql = `
      INSERT INTO payments (workspace_id, customer_id, order_id, amount, payment_method, note, recorded_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `;

    const day4 = utcNowString(new Date(Date.now() - 4 * 86400000));
    const day2 = utcNowString(new Date(Date.now() - 2 * 86400000));
    const day1 = utcNowString(new Date(Date.now() - 1 * 86400000));

    // Order 1 (4 days ago) - Paid
    const o1Id = await tx.insertReturningId(insertOrderSql, [
      workspaceId,
      'INV-2026-1001',
      customerIds[1],
      1480.0,
      0,
      1480.0,
      1480.0,
      0.0,
      'paid',
      'Full payment settled on delivery',
      'System Seed',
      day4,
    ]);
    await tx.execute(insertOrderItemSql, [o1Id, productIds[0], 'EL-401', 'Industrial LED Floodlight 100W', 20, 42.0, 840.0]);
    await tx.execute(insertOrderItemSql, [o1Id, productIds[4], 'HW-108', 'Cordless Hammer Drill 20V', 4, 135.0, 540.0]);
    await tx.execute(insertOrderItemSql, [o1Id, productIds[6], 'SF-301', 'Heavy-Duty Safety Helmet', 8, 12.5, 100.0]);
    await tx.execute(insertPaymentSql, [workspaceId, customerIds[1], o1Id, 1480.0, 'bank_transfer', 'Bank settlement', 'System Seed', day4]);

    // Order 2 (2 days ago) - Partial due
    const o2Id = await tx.insertReturningId(insertOrderSql, [
      workspaceId,
      'INV-2026-1002',
      customerIds[0],
      2160.0,
      20.0,
      2140.0,
      1520.0,
      620.0,
      'partial',
      'Balance scheduled for Friday',
      'System Seed',
      day2,
    ]);
    await tx.execute(insertOrderItemSql, [o2Id, productIds[0], 'EL-401', 'Industrial LED Floodlight 100W', 30, 42.0, 1260.0]);
    await tx.execute(insertOrderItemSql, [o2Id, productIds[2], 'PL-205', 'UPVC Pressure Pipe 2-Inch (6m)', 37.5, 24.0, 900.0]);
    await tx.execute(insertPaymentSql, [workspaceId, customerIds[0], o2Id, 1520.0, 'cash', 'Initial deposit', 'System Seed', day2]);

    // Order 3 (1 day ago) - Partial due
    const o3Id = await tx.insertReturningId(insertOrderSql, [
      workspaceId,
      'INV-2026-1003',
      customerIds[2],
      955.0,
      0,
      955.0,
      540.0,
      415.0,
      'partial',
      'Site supervisor pickup',
      'System Seed',
      day1,
    ]);
    await tx.execute(insertOrderItemSql, [o3Id, productIds[4], 'HW-108', 'Cordless Hammer Drill 20V', 5, 135.0, 675.0]);
    await tx.execute(insertOrderItemSql, [o3Id, productIds[2], 'PL-205', 'UPVC Pressure Pipe 2-Inch (6m)', 10, 24.0, 240.0]);
    await tx.execute(insertOrderItemSql, [o3Id, productIds[7], 'SF-304', 'Cut-Resistant Work Gloves (Pair)', 5, 8.0, 40.0]);
    await tx.execute(insertPaymentSql, [workspaceId, customerIds[2], o3Id, 540.0, 'mobile_banking', 'bKash merchant transfer', 'System Seed', day1]);

    // Order 4 (Today) - Paid
    const o4Id = await tx.insertReturningId(insertOrderSql, [
      workspaceId,
      'INV-2026-1004',
      customerIds[3],
      520.0,
      0,
      520.0,
      520.0,
      0.0,
      'paid',
      'Counter cash invoice',
      'System Seed',
      today,
    ]);
    await tx.execute(insertOrderItemSql, [o4Id, productIds[6], 'SF-301', 'Heavy-Duty Safety Helmet', 20, 12.5, 250.0]);
    await tx.execute(insertOrderItemSql, [o4Id, productIds[4], 'HW-108', 'Cordless Hammer Drill 20V', 2, 135.0, 270.0]);
    await tx.execute(insertPaymentSql, [workspaceId, customerIds[3], o4Id, 520.0, 'cash', 'Counter payment', 'System Seed', today]);

    await tx.execute(
      `
      INSERT INTO audit_logs (workspace_id, actor, action, entity_type, entity_label, details, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
      [
        workspaceId,
        'System',
        'SEED_WORKSPACE',
        'workspace',
        'LedgerOps Demo Dataset',
        'Initialized 8 products, 4 customer accounts, and 4 sample invoices.',
        today,
      ],
    );
  });
}
