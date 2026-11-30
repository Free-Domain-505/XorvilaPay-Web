import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Pool, type PoolClient } from 'pg';
import { uuidv7 } from '../utils/uuidv7.ts';
import { decryptSecret, encryptSecret, generateOpaqueToken, hashPasswordArgon2id } from '../security/crypto.ts';
import { upsertEnvLocalVars } from '../security/envLocalStore.ts';
import { logStructured } from '../utils/logger.ts';

export type DbRow = Record<string, any>;

export interface DbClient {
  query<T = DbRow>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T = DbRow>(sql: string, params?: unknown[]): Promise<T | null>;
  execute(sql: string, params?: unknown[]): Promise<{ changes: number }>;
}

const require = createRequire(import.meta.url);

class SqliteAdapter implements DbClient {
  private db: any;
  public readonly filePath: string;

  constructor(dbFilePath: string) {
    this.filePath = dbFilePath;
    if (dbFilePath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbFilePath), { recursive: true });
    }
    const { DatabaseSync } = require('node:sqlite');
    this.db = new DatabaseSync(dbFilePath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
  }

  private translateSql(sql: string, params: unknown[] = []): { sql: string; orderedParams: unknown[] } {
    const orderedParams: unknown[] = [];
    const converted = sql.replace(/\$(\d+)/g, (_match, numStr) => {
      const idx = Number(numStr) - 1;
      let val = params[idx];
      if (typeof val === 'boolean') val = val ? 1 : 0;
      else if (val instanceof Date) val = val.toISOString();
      else if (val !== null && val !== undefined && typeof val === 'object') val = JSON.stringify(val);
      orderedParams.push(val ?? null);
      return '?';
    });
    return { sql: converted, orderedParams };
  }

  async query<T = DbRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    const { sql: converted, orderedParams } = this.translateSql(sql, params);
    const stmt = this.db.prepare(converted);
    return stmt.all(...orderedParams) as T[];
  }

  async queryOne<T = DbRow>(sql: string, params: unknown[] = []): Promise<T | null> {
    const rows = await this.query<T>(sql, params);
    return rows[0] ?? null;
  }

  async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    const { sql: converted, orderedParams } = this.translateSql(sql, params);
    const stmt = this.db.prepare(converted);
    const res = stmt.run(...orderedParams);
    return { changes: Number(res?.changes ?? 0) };
  }

  async transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = await fn(this);
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore close errors
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'OPERATOR',
        is_active INTEGER NOT NULL DEFAULT 1,
        is_permanent INTEGER NOT NULL DEFAULT 0,
        reset_token_hash TEXT,
        reset_token_expires_at TEXT,
        last_login_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        ip_address TEXT,
        user_agent TEXT,
        last_seen_at TEXT,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS merchants (
        id TEXT PRIMARY KEY,
        merchant_identifier TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        business_description TEXT NOT NULL DEFAULT '',
        support_email TEXT NOT NULL DEFAULT '',
        support_contact TEXT NOT NULL DEFAULT '',
        website_url TEXT NOT NULL DEFAULT '',
        default_currency TEXT NOT NULL DEFAULT 'INR',
        default_expiry_seconds INTEGER NOT NULL DEFAULT 900,
        environment TEXT NOT NULL DEFAULT 'SANDBOX',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS merchant_settings (
        id TEXT PRIMARY KEY,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        setting_key TEXT NOT NULL,
        value_plain TEXT,
        value_encrypted TEXT,
        is_secret INTEGER NOT NULL DEFAULT 0,
        updated_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (merchant_id, category, setting_key)
      );

      CREATE TABLE IF NOT EXISTS payments (
        id TEXT PRIMARY KEY,
        payment_id TEXT NOT NULL UNIQUE,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        pay_link_id TEXT,
        order_id TEXT NOT NULL,
        transaction_ref TEXT NOT NULL UNIQUE,
        idempotency_key TEXT,
        amount REAL NOT NULL,
        currency TEXT NOT NULL DEFAULT 'INR',
        status TEXT NOT NULL DEFAULT 'PENDING',
        environment TEXT NOT NULL DEFAULT 'SANDBOX',
        customer_reference TEXT,
        description TEXT NOT NULL DEFAULT '',
        callback_url TEXT,
        metadata TEXT,
        qr_payload TEXT,
        provider_reference TEXT,
        unverified_customer_utr TEXT,
        manual_override_note TEXT,
        expires_at TEXT NOT NULL,
        paid_at TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 3,
        payment_session_id TEXT,
        reconciliation_state TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (merchant_id, order_id, environment),
        UNIQUE (merchant_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS payment_attempts (
        id TEXT PRIMARY KEY,
        payment_id TEXT NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
        payment_session_id TEXT NOT NULL,
        original_order_id TEXT NOT NULL,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        attempt_number INTEGER NOT NULL,
        transaction_reference TEXT NOT NULL UNIQUE,
        idempotency_key TEXT,
        qr_payload TEXT,
        expires_at TEXT NOT NULL,
        retry_created_at TEXT NOT NULL,
        payment_status TEXT NOT NULL DEFAULT 'ACTIVE',
        matched_utr TEXT,
        verified_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (payment_id, attempt_number),
        UNIQUE (payment_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS pay_links (
        id TEXT PRIMARY KEY,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        slug TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        merchant_name TEXT NOT NULL DEFAULT 'Xorvila Pay',
        description TEXT NOT NULL DEFAULT '',
        upi_id_encrypted TEXT,
        min_amount REAL NOT NULL DEFAULT 1,
        max_amount REAL NOT NULL DEFAULT 100000,
        suggested_amounts TEXT NOT NULL DEFAULT '[99,199,499,999]',
        hide_upi_id INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS payment_observations (
        id TEXT PRIMARY KEY,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        payment_id TEXT REFERENCES payments(id) ON DELETE SET NULL,
        source TEXT NOT NULL DEFAULT 'FAMPAY_EMAIL',
        external_message_id TEXT UNIQUE,
        sender_address TEXT,
        subject TEXT,
        extracted_amount REAL,
        extracted_currency TEXT NOT NULL DEFAULT 'INR',
        extracted_reference TEXT,
        extracted_utr TEXT,
        email_date TEXT,
        verification_status TEXT NOT NULL DEFAULT 'OBSERVED',
        raw_metadata TEXT,
        matched_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reconciliations (
        id TEXT PRIMARY KEY,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        payment_id TEXT REFERENCES payments(id) ON DELETE SET NULL,
        observation_id TEXT REFERENCES payment_observations(id) ON DELETE SET NULL,
        outcome TEXT NOT NULL,
        previous_status TEXT,
        new_status TEXT,
        amount_matches INTEGER,
        reference_matches INTEGER,
        within_expiry_window INTEGER,
        candidate_count INTEGER NOT NULL DEFAULT 0,
        is_manual_override INTEGER NOT NULL DEFAULT 0,
        reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        created_by_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        key_prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL DEFAULT '[]',
        is_revoked INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT,
        last_used_at TEXT,
        rotated_from_id TEXT,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS webhook_endpoints (
        id TEXT PRIMARY KEY,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        url TEXT NOT NULL,
        signing_secret_encrypted TEXT NOT NULL,
        subscribed_events TEXT NOT NULL DEFAULT '[]',
        retry_count INTEGER NOT NULL DEFAULT 5,
        retry_interval_seconds INTEGER NOT NULL DEFAULT 30,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_events (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        endpoint_id TEXT NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
        payment_id TEXT REFERENCES payments(id) ON DELETE SET NULL,
        event_type TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        attempt_count INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        next_attempt_at TEXT,
        last_http_status INTEGER,
        last_response_ms INTEGER,
        last_error TEXT,
        delivered_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'INFO',
        action TEXT NOT NULL,
        entity_type TEXT,
        entity_id TEXT,
        ip_address TEXT,
        details TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS email_observer_state (
        id TEXT PRIMARY KEY,
        merchant_id TEXT NOT NULL UNIQUE REFERENCES merchants(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'IDLE',
        last_uid_processed INTEGER NOT NULL DEFAULT 0,
        last_poll_at TEXT,
        last_success_at TEXT,
        last_error TEXT,
        processed_count INTEGER NOT NULL DEFAULT 0,
        duplicate_skipped INTEGER NOT NULL DEFAULT 0,
        parse_errors_count INTEGER NOT NULL DEFAULT 0,
        connection_failures_count INTEGER NOT NULL DEFAULT 0,
        last_processed_email_at TEXT,
        last_processed_subject TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fund_requests (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL UNIQUE,
        order_id TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        payment_id TEXT NOT NULL UNIQUE,
        transaction_ref TEXT NOT NULL UNIQUE,
        idempotency_key TEXT UNIQUE,
        amount REAL NOT NULL,
        currency TEXT NOT NULL DEFAULT 'INR',
        status TEXT NOT NULL DEFAULT 'PENDING',
        qr_payload TEXT,
        gateway_txn_id TEXT,
        bank_utr TEXT,
        verification_note TEXT,
        expires_at TEXT NOT NULL,
        paid_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS payment_orders (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        fund_request_id TEXT REFERENCES fund_requests(id) ON DELETE SET NULL,
        amount REAL NOT NULL,
        currency TEXT NOT NULL DEFAULT 'INR',
        upi_reference TEXT NOT NULL,
        gateway_transaction_id TEXT,
        bank_utr TEXT,
        payment_timestamp TEXT,
        verification_status TEXT NOT NULL DEFAULT 'PENDING',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        fund_request_id TEXT REFERENCES fund_requests(id) ON DELETE SET NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        amount REAL NOT NULL,
        currency TEXT NOT NULL DEFAULT 'INR',
        gateway_txn_id TEXT NOT NULL UNIQUE,
        famapp_txn_id TEXT,
        utr TEXT NOT NULL UNIQUE,
        payer_name TEXT,
        receiver_name TEXT,
        receiving_account TEXT,
        status TEXT NOT NULL DEFAULT 'PAID',
        credited_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS payment_emails (
        id TEXT PRIMARY KEY,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        external_message_id TEXT NOT NULL UNIQUE,
        sender_address TEXT NOT NULL,
        receiver_name TEXT,
        sender_name TEXT,
        received_amount REAL,
        currency TEXT NOT NULL DEFAULT 'INR',
        famapp_transaction_id TEXT,
        utr TEXT,
        payment_date TEXT,
        payment_time TEXT,
        updated_balance REAL,
        subject TEXT,
        verification_status TEXT NOT NULL DEFAULT 'OBSERVED',
        parse_error TEXT,
        is_duplicate INTEGER NOT NULL DEFAULT 0,
        raw_metadata TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS payment_provider_events (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        order_id TEXT NOT NULL,
        gateway_id TEXT NOT NULL,
        bank_utr TEXT NOT NULL,
        amount REAL NOT NULL,
        currency TEXT NOT NULL DEFAULT 'INR',
        receiving_account TEXT,
        event_type TEXT NOT NULL DEFAULT 'payment.settled',
        signature_valid INTEGER NOT NULL DEFAULT 1,
        event_timestamp TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PROCESSED',
        raw_payload TEXT NOT NULL,
        processed_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS payment_mappings (
        id TEXT PRIMARY KEY,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        order_id TEXT NOT NULL UNIQUE,
        gateway_id TEXT NOT NULL UNIQUE,
        bank_utr TEXT NOT NULL UNIQUE,
        receiving_account TEXT,
        amount REAL NOT NULL,
        status TEXT NOT NULL DEFAULT 'VERIFYING',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wallet_balances (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        available_balance REAL NOT NULL DEFAULT 0,
        pending_balance REAL NOT NULL DEFAULT 0,
        total_credited REAL NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'INR',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wallet_ledger (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        fund_request_id TEXT REFERENCES fund_requests(id) ON DELETE SET NULL,
        order_id TEXT NOT NULL,
        entry_type TEXT NOT NULL,
        amount REAL NOT NULL,
        balance_before REAL NOT NULL,
        balance_after REAL NOT NULL,
        utr TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS system_settings (
        id TEXT PRIMARY KEY,
        merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
        setting_key TEXT NOT NULL,
        value_plain TEXT,
        value_encrypted TEXT,
        is_secret INTEGER NOT NULL DEFAULT 0,
        updated_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (merchant_id, setting_key)
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_payments_merchant_status ON payments(merchant_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_payments_expires ON payments(status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_observations_merchant ON payment_observations(merchant_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_reconciliations_payment ON reconciliations(payment_id);
      CREATE INDEX IF NOT EXISTS idx_webhook_events_queue ON webhook_events(status, next_attempt_at);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_cat ON audit_logs(merchant_id, category, created_at);
      CREATE INDEX IF NOT EXISTS idx_pay_links_merchant ON pay_links(merchant_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_fund_requests_user ON fund_requests(user_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_fund_requests_status ON fund_requests(status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_payment_orders_utr ON payment_orders(bank_utr);
      CREATE INDEX IF NOT EXISTS idx_payment_emails_utr ON payment_emails(utr);
      CREATE INDEX IF NOT EXISTS idx_wallet_ledger_user ON wallet_ledger(user_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_payment_attempts_session ON payment_attempts(payment_session_id);
      CREATE INDEX IF NOT EXISTS idx_payment_attempts_order ON payment_attempts(original_order_id);
      CREATE INDEX IF NOT EXISTS idx_payment_attempts_ref ON payment_attempts(transaction_reference);
    `);

    this.ensureAdditiveColumns();
  }

  private ensureAdditiveColumns(): void {
    const userCols = (this.db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map((c) => c.name);
    if (!userCols.includes('username')) {
      this.db.exec('ALTER TABLE users ADD COLUMN username TEXT;');
    }
    if (!userCols.includes('is_permanent')) {
      this.db.exec('ALTER TABLE users ADD COLUMN is_permanent INTEGER NOT NULL DEFAULT 0;');
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_unique ON users(username);');

    const sessionCols = (this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(
      (c) => c.name
    );
    if (!sessionCols.includes('last_seen_at')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN last_seen_at TEXT;');
    }

    const paymentCols = (this.db.prepare('PRAGMA table_info(payments)').all() as Array<{ name: string }>).map(
      (c) => c.name
    );
    if (!paymentCols.includes('pay_link_id')) {
      this.db.exec('ALTER TABLE payments ADD COLUMN pay_link_id TEXT;');
    }
    if (!paymentCols.includes('retry_count')) {
      this.db.exec('ALTER TABLE payments ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;');
    }
    if (!paymentCols.includes('max_retries')) {
      this.db.exec('ALTER TABLE payments ADD COLUMN max_retries INTEGER NOT NULL DEFAULT 3;');
    }
    if (!paymentCols.includes('payment_session_id')) {
      this.db.exec('ALTER TABLE payments ADD COLUMN payment_session_id TEXT;');
    }
    if (!paymentCols.includes('reconciliation_state')) {
      this.db.exec('ALTER TABLE payments ADD COLUMN reconciliation_state TEXT;');
    }

    const emailStateCols = (this.db.prepare('PRAGMA table_info(email_observer_state)').all() as Array<{ name: string }>).map(
      (c) => c.name
    );
    if (!emailStateCols.includes('parse_errors_count')) {
      this.db.exec('ALTER TABLE email_observer_state ADD COLUMN parse_errors_count INTEGER NOT NULL DEFAULT 0;');
    }
    if (!emailStateCols.includes('connection_failures_count')) {
      this.db.exec('ALTER TABLE email_observer_state ADD COLUMN connection_failures_count INTEGER NOT NULL DEFAULT 0;');
    }
    if (!emailStateCols.includes('last_processed_email_at')) {
      this.db.exec('ALTER TABLE email_observer_state ADD COLUMN last_processed_email_at TEXT;');
    }
    if (!emailStateCols.includes('last_processed_subject')) {
      this.db.exec('ALTER TABLE email_observer_state ADD COLUMN last_processed_subject TEXT;');
    }
  }
}

class PostgresAdapter implements DbClient {
  private pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      max: 12,
      connectionTimeoutMillis: 15000,
    });
    this.pool.on('error', (err) => {
      logStructured('error', 'database', 'Idle PostgreSQL pool client error', { message: err.message });
    });
  }

  async query<T = DbRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.pool.query(sql, params);
    return res.rows as T[];
  }

  async queryOne<T = DbRow>(sql: string, params: unknown[] = []): Promise<T | null> {
    const res = await this.pool.query(sql, params);
    return (res.rows[0] as T) ?? null;
  }

  async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    const res = await this.pool.query(sql, params);
    return { changes: res.rowCount ?? 0 };
  }

  async transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const txClient: DbClient = {
        query: async <R = DbRow>(sql: string, params: unknown[] = []) => {
          const r = await client.query(sql, params);
          return r.rows as R[];
        },
        queryOne: async <R = DbRow>(sql: string, params: unknown[] = []) => {
          const r = await client.query(sql, params);
          return (r.rows[0] as R) ?? null;
        },
        execute: async (sql: string, params: unknown[] = []) => {
          const r = await client.query(sql, params);
          return { changes: r.rowCount ?? 0 };
        },
      };
      const result = await fn(txClient);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export class XorvilaDatabase implements DbClient {
  private adapter: SqliteAdapter | PostgresAdapter;
  public readonly engine: 'postgresql' | 'sqlite-embedded';

  constructor(options?: { sqlitePath?: string; forcePostgresUrl?: string }) {
    const pgUrl = options?.forcePostgresUrl ?? process.env.DATABASE_URL?.trim();
    if (pgUrl && !options?.sqlitePath) {
      this.adapter = new PostgresAdapter(pgUrl);
      this.engine = 'postgresql';
    } else {
      const targetPath = options?.sqlitePath ?? path.resolve(process.cwd(), '.xorvila-data', 'xorvila.db');
      this.adapter = new SqliteAdapter(targetPath);
      this.engine = 'sqlite-embedded';
    }
  }

  query<T = DbRow>(sql: string, params?: unknown[]): Promise<T[]> {
    return this.adapter.query<T>(sql, params);
  }

  queryOne<T = DbRow>(sql: string, params?: unknown[]): Promise<T | null> {
    return this.adapter.queryOne<T>(sql, params);
  }

  execute(sql: string, params?: unknown[]): Promise<{ changes: number }> {
    return this.adapter.execute(sql, params);
  }

  transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
    return this.adapter.transaction(fn);
  }

  async healthCheck(): Promise<{ connected: boolean; latencyMs: number; engine: string; error?: string }> {
    const started = Date.now();
    try {
      await this.queryOne('SELECT 1 AS ok');
      return {
        connected: true,
        latencyMs: Date.now() - started,
        engine: this.engine === 'postgresql' ? 'PostgreSQL' : 'SQLite (Local Preview — PostgreSQL Prisma Ready)',
      };
    } catch (err: any) {
      return {
        connected: false,
        latencyMs: Date.now() - started,
        engine: this.engine,
        error: err?.message ?? 'Database unavailable',
      };
    }
  }

  public isInMemory(): boolean {
    return this.adapter instanceof SqliteAdapter && this.adapter.filePath === ':memory:';
  }

  close(): void {
    this.adapter.close();
  }
}

let singletonDb: XorvilaDatabase | null = null;

export function getDb(): XorvilaDatabase {
  if (!singletonDb) {
    singletonDb = new XorvilaDatabase();
  }
  return singletonDb;
}

export function setDbForTesting(testDb: XorvilaDatabase): void {
  singletonDb = testDb;
}

export function parseJsonField<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val) as T;
    } catch {
      return fallback;
    }
  }
  return val as T;
}

export function toBool(val: unknown): boolean {
  return val === true || val === 1 || val === '1' || val === 'true';
}

/**
 * Ensures the permanent Super Admin account exists in the live database (idempotent on every boot).
 * Password is always stored strictly as an Argon2id hash and can be overridden via
 * server-side PERMANENT_ADMIN_USERNAME / PERMANENT_ADMIN_PASSWORD env vars.
 */
export async function ensurePermanentAdmin(db: XorvilaDatabase): Promise<{ id: string; username: string; email: string }> {
  const adminUsername = (process.env.PERMANENT_ADMIN_USERNAME?.trim() || 'admin').toLowerCase();
  const adminPassword = process.env.PERMANENT_ADMIN_PASSWORD || 'admin123';
  const adminEmail = `${adminUsername}@xorvilapay.local`;
  const nowIso = new Date().toISOString();

  const existing = await db.queryOne<any>(
    'SELECT id, username, email, role, is_active, is_permanent FROM users WHERE LOWER(username) = $1 OR is_permanent = 1 LIMIT 1',
    [adminUsername]
  );

  if (existing) {
    if (!existing.username || existing.role !== 'SUPER_ADMIN' || !toBool(existing.is_active) || !toBool(existing.is_permanent)) {
      await db.execute(
        `UPDATE users
         SET username = $1, role = 'SUPER_ADMIN', is_active = $2, is_permanent = $3, updated_at = $4
         WHERE id = $5`,
        [existing.username || adminUsername, true, true, nowIso, existing.id]
      );
    }
    // Ensure designated user mrkopiop123@gmail.com has ADMIN role if registered/present
    await db.execute(
      `UPDATE users
       SET role = 'ADMIN', is_active = 1, updated_at = $1
       WHERE LOWER(email) = 'mrkopiop123@gmail.com' AND role <> 'SUPER_ADMIN'`,
      [nowIso]
    );

    return {
      id: existing.id,
      username: existing.username || adminUsername,
      email: existing.email,
    };
  }

  const passwordHash = await hashPasswordArgon2id(adminPassword);
  const adminId = uuidv7();
  await db.execute(
    `INSERT INTO users (
      id, username, email, name, password_hash, role, is_active, is_permanent, created_at, updated_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [adminId, adminUsername, adminEmail, 'Xorvila Admin', passwordHash, 'SUPER_ADMIN', true, true, nowIso, nowIso]
  );

  await db.execute(
    `UPDATE users
     SET role = 'ADMIN', is_active = 1, updated_at = $1
     WHERE LOWER(email) = 'mrkopiop123@gmail.com' AND role <> 'SUPER_ADMIN'`,
    [nowIso]
  );

  return { id: adminId, username: adminUsername, email: adminEmail };
}

/**
 * Initializes the default merchant, settings, webhook sink endpoint, email observer state,
 * and permanent administrator account. Seeds zero dummy orders.
 */
/**
 * Ensures merchant UPI ID (defaulting to 7667021900@fam, encrypted via AES-256-GCM),
 * Privacy Shield (`hide_upi_id_from_qr = true`), default Universal Private QR (`/q/xorvila-pay`),
 * and encrypted `.env.local` credential sync are initialized idempotently for both new and existing workspaces.
 */
async function ensureMerchantUpiPrivacyAndEnvLocal(db: XorvilaDatabase, merchantId: string): Promise<void> {
  const nowIso = new Date().toISOString();
  const isMemory = db.isInMemory();
  const defaultUpiVpa = '7667021900@fam';

  const existingUpiRow = await db.queryOne<any>(
    `SELECT * FROM merchant_settings WHERE merchant_id = $1 AND category = 'merchant' AND setting_key = 'merchant_upi_id'`,
    [merchantId]
  );

  let effectiveEncryptedUpi = existingUpiRow?.value_encrypted ?? null;
  if (!effectiveEncryptedUpi) {
    // Hydrate from .env.local if already present and decryptable, else encrypt default VPA
    const envUpiEnc = process.env.MERCHANT_UPI_ID_ENC?.trim();
    if (envUpiEnc) {
      try {
        decryptSecret(envUpiEnc);
        effectiveEncryptedUpi = envUpiEnc;
      } catch {
        effectiveEncryptedUpi = encryptSecret(defaultUpiVpa);
      }
    } else {
      effectiveEncryptedUpi = encryptSecret(defaultUpiVpa);
    }

    if (existingUpiRow) {
      await db.execute(
        `UPDATE merchant_settings SET value_encrypted = $1, is_secret = $2, updated_at = $3 WHERE id = $4`,
        [effectiveEncryptedUpi, true, nowIso, existingUpiRow.id]
      );
    } else {
      await db.execute(
        `INSERT INTO merchant_settings (
          id, merchant_id, category, setting_key, value_plain, value_encrypted, is_secret, updated_by, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [uuidv7(), merchantId, 'merchant', 'merchant_upi_id', null, effectiveEncryptedUpi, true, 'system_init', nowIso, nowIso]
      );
    }
  }

  const existingShieldRow = await db.queryOne<any>(
    `SELECT * FROM merchant_settings WHERE merchant_id = $1 AND category = 'merchant' AND setting_key = 'hide_upi_id_from_qr'`,
    [merchantId]
  );
  const shieldVal = existingShieldRow?.value_plain ?? (process.env.MERCHANT_UPI_PRIVACY_SHIELD === 'true' ? 'true' : 'false');
  if (!existingShieldRow) {
    await db.execute(
      `INSERT INTO merchant_settings (
        id, merchant_id, category, setting_key, value_plain, value_encrypted, is_secret, updated_by, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [uuidv7(), merchantId, 'merchant', 'hide_upi_id_from_qr', shieldVal, null, false, 'system_init', nowIso, nowIso]
    );
  }

  // Ensure at least one default Universal Private QR exists
  const existingPayLinkCount = await db.queryOne<{ cnt: number }>(
    'SELECT COUNT(*) AS cnt FROM pay_links WHERE merchant_id = $1',
    [merchantId]
  );
  if (Number(existingPayLinkCount?.cnt ?? 0) === 0) {
    await db.execute(
      `INSERT INTO pay_links (
        id, merchant_id, slug, title, merchant_name, description,
        upi_id_encrypted, min_amount, max_amount, suggested_amounts,
        hide_upi_id, is_active, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        uuidv7(),
        merchantId,
        'xorvila-pay',
        'Xorvila Universal Pay',
        'Xorvila Pay',
        'Scan & pay any amount securely via any UPI app. Unlimited payments supported.',
        effectiveEncryptedUpi,
        1,
        100000,
        JSON.stringify([99, 199, 499, 999]),
        shieldVal === 'true',
        true,
        nowIso,
        nowIso,
      ]
    );
  }

  // Hydrate IMAP credentials from .env.local into SQL merchant_settings if DB values are blank (never wipe .env.local)
  const existingImapUserRow = await db.queryOne<any>(
    `SELECT * FROM merchant_settings WHERE merchant_id = $1 AND category = 'email' AND setting_key = 'imap_username'`,
    [merchantId]
  );
  const envImapUser = process.env.IMAP_USERNAME?.trim() || '';
  if (envImapUser && (!existingImapUserRow || !existingImapUserRow.value_plain)) {
    if (existingImapUserRow) {
      await db.execute(
        `UPDATE merchant_settings SET value_plain = $1, updated_at = $2 WHERE id = $3`,
        [envImapUser, nowIso, existingImapUserRow.id]
      );
    } else {
      await db.execute(
        `INSERT INTO merchant_settings (
          id, merchant_id, category, setting_key, value_plain, value_encrypted, is_secret, updated_by, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [uuidv7(), merchantId, 'email', 'imap_username', envImapUser, null, false, 'env_local_hydrate', nowIso, nowIso]
      );
    }
  }

  const existingImapPwdRow = await db.queryOne<any>(
    `SELECT * FROM merchant_settings WHERE merchant_id = $1 AND category = 'email' AND setting_key = 'imap_password'`,
    [merchantId]
  );
  const envImapPwdEnc = process.env.IMAP_PASSWORD_ENC?.trim() || '';
  if (envImapPwdEnc && (!existingImapPwdRow || !existingImapPwdRow.value_encrypted)) {
    let validEnvEnc = false;
    try {
      decryptSecret(envImapPwdEnc);
      validEnvEnc = true;
    } catch {
      validEnvEnc = false;
    }
    if (validEnvEnc) {
      if (existingImapPwdRow) {
        await db.execute(
          `UPDATE merchant_settings SET value_encrypted = $1, is_secret = $2, updated_at = $3 WHERE id = $4`,
          [envImapPwdEnc, true, nowIso, existingImapPwdRow.id]
        );
      } else {
        await db.execute(
          `INSERT INTO merchant_settings (
            id, merchant_id, category, setting_key, value_plain, value_encrypted, is_secret, updated_by, created_at, updated_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [uuidv7(), merchantId, 'email', 'imap_password', null, envImapPwdEnc, true, 'env_local_hydrate', nowIso, nowIso]
        );
      }
    }
  }

  // Sync encrypted credentials into gitignored `.env.local` (skip for ephemeral :memory: unit tests)
  if (!isMemory) {
    try {
      const emailRows = await db.query<any>(
        `SELECT setting_key, value_plain, value_encrypted FROM merchant_settings WHERE merchant_id = $1 AND category = 'email'`,
        [merchantId]
      );
      const emailMap = new Map<string, any>();
      for (const r of emailRows) emailMap.set(r.setting_key, r);

      const webhookRow = await db.queryOne<any>(
        'SELECT signing_secret_encrypted FROM webhook_endpoints WHERE merchant_id = $1 ORDER BY created_at ASC LIMIT 1',
        [merchantId]
      );

      const envUpdates: Record<string, string | undefined> = {
        MERCHANT_UPI_ID_ENC: effectiveEncryptedUpi || undefined,
        MERCHANT_UPI_PRIVACY_SHIELD: shieldVal,
      };
      const host = emailMap.get('imap_hostname')?.value_plain;
      const port = emailMap.get('imap_port')?.value_plain;
      const user = emailMap.get('imap_username')?.value_plain;
      const pwdEnc = emailMap.get('imap_password')?.value_encrypted;
      const folder = emailMap.get('mailbox_folder')?.value_plain;
      const sendersRaw = emailMap.get('allowed_sender_addresses')?.value_plain;

      if (host) envUpdates.IMAP_HOSTNAME = host;
      if (port) envUpdates.IMAP_PORT = String(port);
      if (user) envUpdates.IMAP_USERNAME = user;
      if (pwdEnc) envUpdates.IMAP_PASSWORD_ENC = pwdEnc;
      if (folder) envUpdates.IMAP_MAILBOX_FOLDER = folder;
      if (sendersRaw) {
        const parsedSenders = parseJsonField<string[]>(sendersRaw, []);
        if (parsedSenders.length > 0) envUpdates.IMAP_ALLOWED_SENDERS = parsedSenders.join(',');
      }
      if (webhookRow?.signing_secret_encrypted) {
        envUpdates.WEBHOOK_SIGNING_SECRET_ENC = webhookRow.signing_secret_encrypted;
      }

      upsertEnvLocalVars(envUpdates);
    } catch {
      // ignore non-fatal .env.local sync failures
    }
  }
}

export async function ensureDefaultMerchantAndSeed(db: XorvilaDatabase): Promise<string> {
  const existing = await db.queryOne<{ id: string }>('SELECT id FROM merchants LIMIT 1');
  if (existing) {
    await ensurePermanentAdmin(db);
    await ensureMerchantUpiPrivacyAndEnvLocal(db, existing.id);
    return existing.id;
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const merchantId = uuidv7();

  await db.transaction(async (tx) => {
    await tx.execute(
      `INSERT INTO merchants (
        id, merchant_identifier, display_name, business_description,
        support_email, support_contact, website_url, default_currency,
        default_expiry_seconds, environment, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        merchantId,
        'xorvila_merchant_sbx',
        'Xorvila Commerce Sandbox',
        'Sandbox-first UPI payment collection and reconciliation merchant workspace.',
        'support@xorvilapay.example',
        '+91-80-4000-0100',
        'https://xorvilapay.example',
        'INR',
        900,
        'SANDBOX',
        nowIso,
        nowIso,
      ]
    );

    const defaultSettings: Array<{ category: string; key: string; plain: string | null; encrypted: string | null; secret: boolean }> = [
      // Payment settings
      { category: 'payment', key: 'sandbox_checkout_enabled', plain: 'true', encrypted: null, secret: false },
      { category: 'payment', key: 'min_transaction_amount', plain: '1', encrypted: null, secret: false },
      { category: 'payment', key: 'max_transaction_amount', plain: '100000', encrypted: null, secret: false },
      { category: 'payment', key: 'payment_expiry_duration', plain: '900', encrypted: null, secret: false },
      { category: 'payment', key: 'qr_generation_enabled', plain: 'true', encrypted: null, secret: false },
      { category: 'payment', key: 'webhook_notifications_enabled', plain: 'true', encrypted: null, secret: false },
      { category: 'payment', key: 'email_observation_enabled', plain: 'true', encrypted: null, secret: false },
      { category: 'payment', key: 'transaction_reference_prefix', plain: 'XRV', encrypted: null, secret: false },
      // Email observer settings (read-only IMAP)
      { category: 'email', key: 'imap_hostname', plain: 'imap.gmail.com', encrypted: null, secret: false },
      { category: 'email', key: 'imap_port', plain: '993', encrypted: null, secret: false },
      { category: 'email', key: 'imap_username', plain: '', encrypted: null, secret: false },
      { category: 'email', key: 'imap_password', plain: null, encrypted: null, secret: true },
      { category: 'email', key: 'imap_encryption_mode', plain: 'TLS', encrypted: null, secret: false },
      { category: 'email', key: 'mailbox_folder', plain: 'INBOX', encrypted: null, secret: false },
      { category: 'email', key: 'polling_interval_seconds', plain: '15', encrypted: null, secret: false },
      {
        category: 'email',
        key: 'allowed_sender_addresses',
        plain: JSON.stringify([
          'no-reply@famapp.in',
          'alerts@famapp.in',
          'payments@famapp.in',
          'no-reply@fampay.in',
          'alerts@fampay.in',
          'payments@fampay.in',
        ]),
        encrypted: null,
        secret: false,
      },
    ];

    for (const s of defaultSettings) {
      await tx.execute(
        `INSERT INTO merchant_settings (
          id, merchant_id, category, setting_key, value_plain, value_encrypted, is_secret, updated_by, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [uuidv7(), merchantId, s.category, s.key, s.plain, s.encrypted, s.secret, 'system_init', nowIso, nowIso]
      );
    }

    // Default sandbox webhook endpoint pointing to internal echo sink with encrypted signing secret
    const webhookEndpointId = uuidv7();
    const initialWebhookSecret = `whsec_${generateOpaqueToken(24)}`;
    await tx.execute(
      `INSERT INTO webhook_endpoints (
        id, merchant_id, url, signing_secret_encrypted, subscribed_events,
        retry_count, retry_interval_seconds, is_active, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        webhookEndpointId,
        merchantId,
        '/api/sandbox/webhook-sink',
        encryptSecret(initialWebhookSecret),
        JSON.stringify([
          'payment.created',
          'payment.pending',
          'payment.observed',
          'payment.paid',
          'payment.failed',
          'payment.expired',
          'payment.review_required',
        ]),
        5,
        30,
        true,
        nowIso,
        nowIso,
      ]
    );

    // Email observer state row (clean zero-count start)
    await tx.execute(
      `INSERT INTO email_observer_state (
        id, merchant_id, status, last_uid_processed, last_poll_at, last_success_at,
        last_error, processed_count, duplicate_skipped, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        uuidv7(),
        merchantId,
        'STANDBY_IMAP_NOT_CONFIGURED',
        0,
        null,
        null,
        null,
        0,
        0,
        nowIso,
      ]
    );

    // Initial append-only workspace initialization audit entry (no dummy orders seeded)
    await tx.execute(
      `INSERT INTO audit_logs (
        id, merchant_id, user_id, category, severity, action, entity_type, entity_id, ip_address, details, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        uuidv7(),
        merchantId,
        null,
        'PAYMENT_EVENTS',
        'INFO',
        'SANDBOX_WORKSPACE_INITIALIZED',
        'Merchant',
        merchantId,
        '127.0.0.1',
        JSON.stringify({ environment: 'SANDBOX', engine: db.engine }),
        nowIso,
      ]
    );
  });

  await ensurePermanentAdmin(db);
  await ensureMerchantUpiPrivacyAndEnvLocal(db, merchantId);
  return merchantId;
}
