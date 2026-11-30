import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dotenv from 'dotenv';

const ENV_LOCAL_FILENAME = '.env.local';
const LEGACY_MASTER_KEY_REL = path.join('.xorvila-data', '.master.key');

let envLocalLoaded = false;

export function getEnvLocalPath(baseDir = process.cwd()): string {
  return path.resolve(baseDir, ENV_LOCAL_FILENAME);
}

/**
 * Strips CR/LF and control characters to strictly prevent .env line-injection.
 */
export function sanitizeEnvValue(raw: string): string {
  const cleaned = String(raw ?? '').replace(/[\r\n\0]+/g, ' ').trim();
  if (/[\s#"']/.test(cleaned)) {
    return `"${cleaned.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return cleaned;
}

export function parseEnvFileContent(content: string): Map<string, string> {
  const parsed = dotenv.parse(content);
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(parsed)) {
    map.set(k, v);
  }
  return map;
}

/**
 * Loads `.env.local` into `process.env` (idempotent) and migrates any legacy
 * `.xorvila-data/.master.key` into `MASTER_ENCRYPTION_KEY` inside `.env.local`
 * with strict 0600 permissions so existing encrypted DB values stay decryptable.
 */
export function loadEnvLocal(baseDir = process.cwd()): {
  loaded: boolean;
  filePath: string;
  migratedMasterKey: boolean;
} {
  const envPath = getEnvLocalPath(baseDir);
  let migratedMasterKey = false;

  if (fs.existsSync(envPath)) {
    const result = dotenv.config({ path: envPath, override: false });
    if (result.parsed) {
      for (const [k, v] of Object.entries(result.parsed)) {
        if (!process.env[k] || process.env[k]?.trim() === '') {
          process.env[k] = v;
        }
      }
    }
  }

  // Migrate legacy .xorvila-data/.master.key -> .env.local MASTER_ENCRYPTION_KEY
  if (!process.env.MASTER_ENCRYPTION_KEY?.trim()) {
    const legacyPath = path.resolve(baseDir, LEGACY_MASTER_KEY_REL);
    if (fs.existsSync(legacyPath)) {
      try {
        const legacyHex = fs.readFileSync(legacyPath, 'utf8').trim();
        if (/^[0-9a-fA-F]{64}$/.test(legacyHex)) {
          process.env.MASTER_ENCRYPTION_KEY = legacyHex;
          upsertEnvLocalVars({ MASTER_ENCRYPTION_KEY: legacyHex }, baseDir);
          migratedMasterKey = true;
        }
      } catch {
        // ignore migration read errors
      }
    }
  }

  envLocalLoaded = true;
  return {
    loaded: envLocalLoaded,
    filePath: envPath,
    migratedMasterKey,
  };
}

/**
 * Ensures a persistent 32-byte hex MASTER_ENCRYPTION_KEY exists in `.env.local`
 * when not already supplied by hosting environment variables.
 */
export function ensureMasterKeyInEnvLocal(baseDir = process.cwd()): string {
  if (!envLocalLoaded) {
    loadEnvLocal(baseDir);
  }
  const existing = process.env.MASTER_ENCRYPTION_KEY?.trim();
  if (existing && existing.length >= 32) {
    return existing;
  }

  const generated = crypto.randomBytes(32).toString('hex');
  process.env.MASTER_ENCRYPTION_KEY = generated;
  upsertEnvLocalVars({ MASTER_ENCRYPTION_KEY: generated }, baseDir);
  return generated;
}

/**
 * Atomically merges and writes key=value updates into `.env.local` (mode 0600).
 * Sensitive values MUST be passed as AES-256-GCM ciphertext (`*_ENC`).
 */
export function upsertEnvLocalVars(
  updates: Record<string, string | null | undefined>,
  baseDir = process.cwd()
): { written: boolean; filePath: string; keysUpdated: string[] } {
  const envPath = getEnvLocalPath(baseDir);
  const existingMap = new Map<string, string>();
  const existingOrder: string[] = [];

  if (fs.existsSync(envPath)) {
    try {
      const raw = fs.readFileSync(envPath, 'utf8');
      const parsed = parseEnvFileContent(raw);
      for (const [k, v] of parsed.entries()) {
        existingMap.set(k, v);
        existingOrder.push(k);
      }
    } catch {
      // start fresh if unreadable
    }
  }

  const keysUpdated: string[] = [];
  for (const [key, value] of Object.entries(updates)) {
    if (!/^[A-Z][A-Z0-9_]{1,64}$/.test(key)) {
      continue;
    }
    if (value === undefined) continue;
    if (value === null || value === '') {
      existingMap.delete(key);
      delete process.env[key];
      keysUpdated.push(key);
      continue;
    }
    const cleanVal = String(value).replace(/[\r\n\0]+/g, ' ').trim();
    existingMap.set(key, cleanVal);
    process.env[key] = cleanVal;
    if (!existingOrder.includes(key)) {
      existingOrder.push(key);
    }
    keysUpdated.push(key);
  }

  const headerLines = [
    '# Xorvila Pay — Local Encrypted Runtime Credentials (.env.local)',
    '# Automatically synced by Xorvila Pay backend. Strictly gitignored via .env* rule.',
    '# Sensitive credentials (*_ENC) are stored as AES-256-GCM ciphertext, never raw plaintext.',
    '',
  ];

  const bodyLines: string[] = [];
  for (const k of existingOrder) {
    if (!existingMap.has(k)) continue;
    bodyLines.push(`${k}=${sanitizeEnvValue(existingMap.get(k)!)}`);
  }

  const output = `${headerLines.join('\n')}${bodyLines.join('\n')}\n`;
  const tmpPath = `${envPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, output, { mode: 0o600, encoding: 'utf8' });
  fs.renameSync(tmpPath, envPath);
  try {
    fs.chmodSync(envPath, 0o600);
  } catch {
    // ignore chmod failure on platforms that restrict it
  }

  return { written: true, filePath: envPath, keysUpdated };
}

export interface EnvLocalCredentialSummary {
  env_local_exists: boolean;
  storage_file: string;
  has_master_key: boolean;
  has_merchant_upi_enc: boolean;
  has_imap_password_enc: boolean;
  has_webhook_secret_enc: boolean;
  upi_privacy_shield_env: boolean;
}

/**
 * Returns non-sensitive sync status booleans for Settings UI display.
 * NEVER returns decrypted secrets or raw keys.
 */
export function getEnvLocalCredentialSummary(baseDir = process.cwd()): EnvLocalCredentialSummary {
  const envPath = getEnvLocalPath(baseDir);
  const exists = fs.existsSync(envPath);
  let fileMap = new Map<string, string>();
  if (exists) {
    try {
      fileMap = parseEnvFileContent(fs.readFileSync(envPath, 'utf8'));
    } catch {
      fileMap = new Map();
    }
  }

  return {
    env_local_exists: exists,
    storage_file: ENV_LOCAL_FILENAME,
    has_master_key: Boolean(fileMap.get('MASTER_ENCRYPTION_KEY') || process.env.MASTER_ENCRYPTION_KEY),
    has_merchant_upi_enc: Boolean(fileMap.get('MERCHANT_UPI_ID_ENC') || process.env.MERCHANT_UPI_ID_ENC),
    has_imap_password_enc: Boolean(fileMap.get('IMAP_PASSWORD_ENC') || process.env.IMAP_PASSWORD_ENC || process.env.IMAP_PASSWORD),
    has_webhook_secret_enc: Boolean(fileMap.get('WEBHOOK_SIGNING_SECRET_ENC') || process.env.WEBHOOK_SIGNING_SECRET_ENC),
    upi_privacy_shield_env: (fileMap.get('MERCHANT_UPI_PRIVACY_SHIELD') ?? process.env.MERCHANT_UPI_PRIVACY_SHIELD ?? 'false') === 'true',
  };
}
