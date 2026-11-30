import crypto from 'node:crypto';
import { argon2id, argon2Verify } from 'hash-wasm';
import { ensureMasterKeyInEnvLocal, loadEnvLocal } from './envLocalStore.ts';

const AES_ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

let ephemeralKey: Buffer | null = null;
let ephemeralKeyInitialized = false;

export function isMasterEncryptionKeyConfigured(): boolean {
  loadEnvLocal();
  const envKey = process.env.MASTER_ENCRYPTION_KEY?.trim();
  return Boolean(envKey && envKey.length >= 32);
}

function loadOrCreateLocalMasterKey(): Buffer {
  try {
    const keyHex = ensureMasterKeyInEnvLocal();
    if (/^[0-9a-fA-F]{64}$/.test(keyHex)) {
      return Buffer.from(keyHex, 'hex');
    }
    return crypto.createHash('sha256').update(keyHex, 'utf8').digest();
  } catch {
    return crypto.randomBytes(32);
  }
}

/**
 * Derives a 32-byte AES-256 key from MASTER_ENCRYPTION_KEY (hex, base64, or passphrase via SHA-256).
 * Loads from environment variables or `.env.local` (auto-migrating any legacy `.xorvila-data/.master.key`)
 * so encrypted UPI/IMAP/webhook secrets remain decryptable across preview restarts.
 */
export function getMasterKey(overrideKey?: string): Buffer {
  if (!overrideKey && !process.env.MASTER_ENCRYPTION_KEY?.trim()) {
    loadEnvLocal();
  }
  const raw = (overrideKey ?? process.env.MASTER_ENCRYPTION_KEY ?? '').trim();
  if (raw) {
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      return Buffer.from(raw, 'hex');
    }
    const base64Buf = Buffer.from(raw, 'base64');
    if (base64Buf.length === 32) {
      return base64Buf;
    }
    return crypto.createHash('sha256').update(raw, 'utf8').digest();
  }

  if (!ephemeralKey) {
    ephemeralKey = loadOrCreateLocalMasterKey();
    ephemeralKeyInitialized = true;
  }
  return ephemeralKey;
}

export function isUsingEphemeralKey(): boolean {
  return ephemeralKeyInitialized && !isMasterEncryptionKeyConfigured();
}

export function encryptSecret(plaintext: string, overrideKey?: string): string {
  const key = getMasterKey(overrideKey);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(AES_ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${authTag.toString('base64')}:${ciphertext.toString('base64')}`;
}

export function decryptSecret(payload: string, overrideKey?: string): string {
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Unsupported encrypted payload format');
  }
  const key = getMasterKey(overrideKey);
  const iv = Buffer.from(parts[1], 'base64');
  const authTag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');

  const decipher = crypto.createDecipheriv(AES_ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

export function maskSecretDisplay(hasValue: boolean): string {
  return hasValue ? '••••••••••••••••' : '';
}

export async function hashPasswordArgon2id(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  return argon2id({
    password,
    salt,
    parallelism: 1,
    iterations: 3,
    memorySize: 16384, // 16 MiB balanced for fast container responsiveness while memory-hard
    hashLength: 32,
    outputType: 'encoded',
  });
}

export async function verifyPasswordArgon2id(password: string, encodedHash: string): Promise<boolean> {
  try {
    return await argon2Verify({ password, hash: encodedHash });
  } catch {
    return false;
  }
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function constantTimeHashEqual(aHex: string, bHex: string): boolean {
  const aBuf = Buffer.from(aHex, 'utf8');
  const bBuf = Buffer.from(bHex, 'utf8');
  if (aBuf.length !== bBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(aBuf, bBuf);
}

export function generateApiKeyPair(environment: 'SANDBOX' | 'LIVE' = 'SANDBOX'): {
  plaintext: string;
  prefix: string;
  hash: string;
} {
  const envTag = environment === 'SANDBOX' ? 'sbx' : 'live';
  const raw = crypto.randomBytes(24).toString('base64url');
  const plaintext = `xrv_${envTag}_${raw}`;
  const prefix = plaintext.slice(0, 14);
  const hash = sha256Hex(plaintext);
  return { plaintext, prefix, hash };
}

export function signWebhookPayload(
  payload: string,
  secret: string,
  timestampSeconds: number,
  eventId: string
): string {
  const signedMessage = `${timestampSeconds}.${eventId}.${payload}`;
  const digest = crypto.createHmac('sha256', secret).update(signedMessage, 'utf8').digest('hex');
  return `t=${timestampSeconds},v1=${digest}`;
}

export function verifyWebhookSignature(
  payload: string,
  signatureHeader: string,
  secret: string,
  eventId: string,
  toleranceSeconds = 300
): boolean {
  const parts = Object.fromEntries(
    signatureHeader.split(',').map((segment) => {
      const idx = segment.indexOf('=');
      return idx > 0 ? [segment.slice(0, idx).trim(), segment.slice(idx + 1).trim()] : ['', ''];
    })
  );
  const ts = Number(parts.t);
  const sig = parts.v1;
  if (!Number.isFinite(ts) || !sig) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > toleranceSeconds) return false;

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${ts}.${eventId}.${payload}`, 'utf8')
    .digest('hex');
  return constantTimeHashEqual(sig, expected);
}

const PRIVATE_IP_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^0\.0\.0\.0$/,
  /^::1$/,
  /^fc[0-9a-f]{2}:/i,
  /^fd[0-9a-f]{2}:/i,
  /^fe80:/i,
  /^172\.(1[6-9]|2[0-9]|3[0-1])\./,
  /\.local$/i,
  /\.internal$/i,
];

/**
 * Validates outbound webhook/callback URLs to prevent SSRF attacks.
 * Explicitly permits the built-in internal sandbox webhook receiver path `/api/sandbox/webhook-sink`.
 */
export function validateSafeOutboundUrl(rawUrl: string): { valid: boolean; reason?: string; isInternalSandboxSink?: boolean } {
  const trimmed = rawUrl.trim();
  if (trimmed === '/api/sandbox/webhook-sink') {
    return { valid: true, isInternalSandboxSink: true };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: 'Invalid URL format' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { valid: false, reason: 'Only http:// and https:// URLs are permitted' };
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) {
    return { valid: false, reason: 'URL must specify a valid hostname' };
  }
  for (const pattern of PRIVATE_IP_PATTERNS) {
    if (pattern.test(hostname)) {
      return { valid: false, reason: 'Loopback, private network, and metadata hostnames are blocked for SSRF safety' };
    }
  }
  return { valid: true };
}
