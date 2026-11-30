import crypto from 'node:crypto';

let lastTimestamp = 0;
let sequence = 0;

/**
 * Generates an RFC 9562 compliant UUIDv7 (time-ordered, globally unique).
 */
export function uuidv7(): string {
  let now = Date.now();
  if (now === lastTimestamp) {
    sequence = (sequence + 1) & 0x0fff;
    if (sequence === 0) {
      now += 1;
    }
  } else {
    lastTimestamp = now;
    sequence = crypto.randomBytes(2).readUInt16BE(0) & 0x0fff;
  }

  const bytes = crypto.randomBytes(16);
  // 48-bit big-endian Unix timestamp in milliseconds
  bytes[0] = (now / 0x10000000000) & 0xff;
  bytes[1] = (now / 0x100000000) & 0xff;
  bytes[2] = (now / 0x1000000) & 0xff;
  bytes[3] = (now / 0x10000) & 0xff;
  bytes[4] = (now / 0x100) & 0xff;
  bytes[5] = now & 0xff;

  // Version 7 (0111) + 12-bit monotonic sequence
  bytes[6] = 0x70 | ((sequence >> 8) & 0x0f);
  bytes[7] = sequence & 0xff;

  // RFC 4122 / 9562 variant (10xx)
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

export function generatePaymentId(environment: 'SANDBOX' | 'LIVE' = 'SANDBOX'): string {
  const envTag = environment === 'SANDBOX' ? 'sbx' : 'live';
  const rand = crypto.randomBytes(9).toString('base64url').replace(/[_-]/g, 'x').slice(0, 12);
  return `pay_${envTag}_${rand}`;
}

export function generateTransactionRef(prefix = 'XRV'): string {
  const cleanPrefix = prefix.replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 8) || 'XRV';
  const datePart = new Date().toISOString().slice(2, 10).replace(/-/g, '');
  const randPart = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `${cleanPrefix}-${datePart}-${randPart}`;
}

export function generateWebhookEventId(): string {
  return `evt_${crypto.randomBytes(12).toString('hex')}`;
}
