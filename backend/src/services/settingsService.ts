import { getDb, parseJsonField, toBool } from '../database/db.ts';
import { decryptSecret, encryptSecret, maskSecretDisplay } from '../security/crypto.ts';
import {
  getEnvLocalCredentialSummary,
  upsertEnvLocalVars,
  type EnvLocalCredentialSummary,
} from '../security/envLocalStore.ts';
import { uuidv7 } from '../utils/uuidv7.ts';
import { appendAuditLog } from './auditService.ts';
import { WEBHOOK_EVENTS } from '../validators/schemas.ts';

function maskVpaForSettings(vpa: string | null, hideUpiId = false): string {
  const clean = (vpa ?? '').trim();
  if (!clean) return '';
  if (!hideUpiId) return clean;
  const atIdx = clean.indexOf('@');
  if (atIdx <= 0) return '••••••••••';
  return `••••••••••@${clean.slice(atIdx + 1)}`;
}

export interface SafeSettingsBundle {
  merchant: {
    id: string;
    display_name: string;
    merchant_identifier: string;
    business_description: string;
    support_email: string;
    support_contact: string;
    website_url: string;
    default_currency: string;
    default_payment_expiry: number;
    environment: 'SANDBOX' | 'LIVE';
    has_merchant_upi_id: boolean;
    merchant_upi_id_masked: string;
    hide_upi_id_from_qr: boolean;
  };
  credentials_storage: EnvLocalCredentialSummary;
  payment: {
    sandbox_checkout_enabled: boolean;
    min_transaction_amount: number;
    max_transaction_amount: number;
    payment_expiry_duration: number;
    qr_generation_enabled: boolean;
    webhook_notifications_enabled: boolean;
    email_observation_enabled: boolean;
    transaction_reference_prefix: string;
  };
  email: {
    imap_hostname: string;
    imap_port: number;
    imap_username: string;
    has_imap_password: boolean;
    imap_password_needs_reentry: boolean;
    imap_password_masked: string;
    imap_encryption_mode: 'TLS' | 'STARTTLS' | 'NONE';
    mailbox_folder: string;
    polling_interval_seconds: number;
    allowed_sender_addresses: string[];
  };
  webhook: {
    endpoint_id: string | null;
    destination_url: string;
    has_signing_secret: boolean;
    signing_secret_masked: string;
    retry_count: number;
    retry_interval_seconds: number;
    subscribed_events: string[];
    is_active: boolean;
  };
}

export async function getPrimaryMerchantId(): Promise<string> {
  const db = getDb();
  const row = await db.queryOne<{ id: string }>('SELECT id FROM merchants LIMIT 1');
  if (!row) {
    throw new Error('Merchant workspace not initialized');
  }
  return row.id;
}

export async function getSafeSettings(merchantId?: string): Promise<SafeSettingsBundle> {
  const db = getDb();
  const mId = merchantId ?? (await getPrimaryMerchantId());

  const merchant = await db.queryOne<any>('SELECT * FROM merchants WHERE id = $1', [mId]);
  if (!merchant) {
    throw new Error('Merchant not found');
  }

  const settingRows = await db.query<any>('SELECT * FROM merchant_settings WHERE merchant_id = $1', [mId]);
  const map = new Map<string, any>();
  for (const row of settingRows) {
    map.set(`${row.category}:${row.setting_key}`, row);
  }

  const getPlain = (cat: string, key: string, fallback: string) => map.get(`${cat}:${key}`)?.value_plain ?? fallback;
  const hasSecret = (cat: string, key: string) => Boolean(map.get(`${cat}:${key}`)?.value_encrypted);

  const webhookRow = await db.queryOne<any>(
    'SELECT * FROM webhook_endpoints WHERE merchant_id = $1 ORDER BY created_at ASC LIMIT 1',
    [mId]
  );

  const upiRow = map.get('merchant:merchant_upi_id');
  let decryptedUpi: string | null = null;
  if (upiRow?.value_encrypted) {
    try {
      decryptedUpi = decryptSecret(upiRow.value_encrypted);
    } catch {
      decryptedUpi = null;
    }
  }
  if (!decryptedUpi && process.env.MERCHANT_UPI_ID_ENC?.trim()) {
    try {
      decryptedUpi = decryptSecret(process.env.MERCHANT_UPI_ID_ENC.trim());
    } catch {
      decryptedUpi = null;
    }
  }
  const hideUpiIdFromQr = getPlain('merchant', 'hide_upi_id_from_qr', 'false') === 'true';

  return {
    merchant: {
      id: merchant.id,
      display_name: merchant.display_name,
      merchant_identifier: merchant.merchant_identifier,
      business_description: merchant.business_description ?? '',
      support_email: merchant.support_email ?? '',
      support_contact: merchant.support_contact ?? '',
      website_url: merchant.website_url ?? '',
      default_currency: merchant.default_currency ?? 'INR',
      default_payment_expiry: Number(merchant.default_expiry_seconds ?? 900),
      environment: merchant.environment === 'LIVE' ? 'LIVE' : 'SANDBOX',
      has_merchant_upi_id: Boolean(decryptedUpi),
      merchant_upi_id_masked: maskVpaForSettings(decryptedUpi, hideUpiIdFromQr),
      hide_upi_id_from_qr: hideUpiIdFromQr,
    },
    credentials_storage: getEnvLocalCredentialSummary(),
    payment: {
      sandbox_checkout_enabled: getPlain('payment', 'sandbox_checkout_enabled', 'true') === 'true',
      min_transaction_amount: Number(getPlain('payment', 'min_transaction_amount', '1')),
      max_transaction_amount: Number(getPlain('payment', 'max_transaction_amount', '100000')),
      payment_expiry_duration: Number(getPlain('payment', 'payment_expiry_duration', '900')),
      qr_generation_enabled: getPlain('payment', 'qr_generation_enabled', 'true') === 'true',
      webhook_notifications_enabled: getPlain('payment', 'webhook_notifications_enabled', 'true') === 'true',
      email_observation_enabled: getPlain('payment', 'email_observation_enabled', 'true') === 'true',
      transaction_reference_prefix: getPlain('payment', 'transaction_reference_prefix', 'XRV'),
    },
    email: (() => {
      const envHost = process.env.IMAP_HOSTNAME?.trim() || '';
      const envPort = process.env.IMAP_PORT ? Number(process.env.IMAP_PORT) : 993;
      const envUser = process.env.IMAP_USERNAME?.trim() || '';
      let envEncPwdDecryptable = false;
      if (process.env.IMAP_PASSWORD_ENC?.trim()) {
        try {
          decryptSecret(process.env.IMAP_PASSWORD_ENC.trim());
          envEncPwdDecryptable = true;
        } catch {
          envEncPwdDecryptable = false;
        }
      }
      const envHasPwd = Boolean(process.env.IMAP_PASSWORD?.trim()) || envEncPwdDecryptable;
      const envFolder = process.env.IMAP_MAILBOX_FOLDER?.trim() || 'INBOX';
      const envSenders = process.env.IMAP_ALLOWED_SENDERS
        ? process.env.IMAP_ALLOWED_SENDERS.split(',')
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
        : [];
      const defaultSenders = [
        'no-reply@famapp.in',
        'alerts@famapp.in',
        'payments@famapp.in',
        'no-reply@fampay.in',
        'alerts@fampay.in',
        'payments@fampay.in',
      ];
      const dbHost = getPlain('email', 'imap_hostname', '');
      const dbUser = getPlain('email', 'imap_username', '');
      const dbPwdRow = map.get('email:imap_password');
      const dbHasEncrypted = Boolean(dbPwdRow?.value_encrypted);
      let dbPwdDecryptable = false;
      if (dbHasEncrypted) {
        try {
          decryptSecret(dbPwdRow.value_encrypted);
          dbPwdDecryptable = true;
        } catch {
          dbPwdDecryptable = false;
        }
      }
      const dbSenders = parseJsonField<string[]>(
        getPlain('email', 'allowed_sender_addresses', JSON.stringify(defaultSenders)),
        defaultSenders
      );
      const mergedSenders = Array.from(new Set([...dbSenders, ...envSenders]));
      const effectiveHasPwd = dbPwdDecryptable || envHasPwd;
      const needsReentry = dbHasEncrypted && !dbPwdDecryptable && !envHasPwd;
      return {
        imap_hostname: dbHost || envHost || 'imap.gmail.com',
        imap_port: Number(getPlain('email', 'imap_port', String(Number.isFinite(envPort) ? envPort : 993))),
        imap_username: dbUser || envUser,
        has_imap_password: effectiveHasPwd,
        imap_password_needs_reentry: needsReentry,
        imap_password_masked: maskSecretDisplay(effectiveHasPwd),
        imap_encryption_mode: getPlain('email', 'imap_encryption_mode', 'TLS') as 'TLS' | 'STARTTLS' | 'NONE',
        mailbox_folder: getPlain('email', 'mailbox_folder', envFolder),
        polling_interval_seconds: Number(getPlain('email', 'polling_interval_seconds', '15')),
        allowed_sender_addresses: mergedSenders.length > 0 ? mergedSenders : defaultSenders,
      };
    })(),
    webhook: {
      endpoint_id: webhookRow?.id ?? null,
      destination_url: webhookRow?.url ?? '/api/sandbox/webhook-sink',
      has_signing_secret: Boolean(webhookRow?.signing_secret_encrypted),
      signing_secret_masked: maskSecretDisplay(Boolean(webhookRow?.signing_secret_encrypted)),
      retry_count: Number(webhookRow?.retry_count ?? 5),
      retry_interval_seconds: Number(webhookRow?.retry_interval_seconds ?? 30),
      subscribed_events: parseJsonField<string[]>(webhookRow?.subscribed_events, [...WEBHOOK_EVENTS]),
      is_active: webhookRow ? toBool(webhookRow.is_active) : true,
    },
  };
}

/**
 * Server-internal helper ONLY. Decrypts the merchant's default UPI VPA from SQL or `.env.local`.
 * NEVER return this value from public/unauthenticated endpoints when Privacy Shield is active.
 */
export async function getDecryptedMerchantUpiId(merchantId?: string): Promise<string | null> {
  const db = getDb();
  const mId = merchantId ?? (await getPrimaryMerchantId());
  const row = await db.queryOne<{ value_encrypted: string | null }>(
    `SELECT value_encrypted FROM merchant_settings
     WHERE merchant_id = $1 AND category = 'merchant' AND setting_key = 'merchant_upi_id'`,
    [mId]
  );
  if (row?.value_encrypted) {
    try {
      return decryptSecret(row.value_encrypted);
    } catch {
      // fall through to env.local
    }
  }
  if (process.env.MERCHANT_UPI_ID_ENC?.trim()) {
    try {
      return decryptSecret(process.env.MERCHANT_UPI_ID_ENC.trim());
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Server-internal helper ONLY. Never expose decrypted IMAP password outside backend IMAP worker.
 */
export async function getDecryptedImapConfig(merchantId?: string): Promise<{
  hostname: string;
  port: number;
  username: string;
  password: string | null;
  encryptionMode: 'TLS' | 'STARTTLS' | 'NONE';
  folder: string;
  pollingIntervalSeconds: number;
  allowedSenders: string[];
}> {
  const db = getDb();
  const mId = merchantId ?? (await getPrimaryMerchantId());
  const safe = await getSafeSettings(mId);
  const pwdRow = await db.queryOne<{ value_encrypted: string | null }>(
    `SELECT value_encrypted FROM merchant_settings
     WHERE merchant_id = $1 AND category = 'email' AND setting_key = 'imap_password'`,
    [mId]
  );

  let password: string | null = null;
  if (pwdRow?.value_encrypted) {
    try {
      password = decryptSecret(pwdRow.value_encrypted);
    } catch {
      password = null;
    }
  }
  if (!password && process.env.IMAP_PASSWORD_ENC?.trim()) {
    try {
      password = decryptSecret(process.env.IMAP_PASSWORD_ENC.trim());
    } catch {
      password = null;
    }
  }
  if (!password && process.env.IMAP_PASSWORD?.trim()) {
    const rawEnvPwd = process.env.IMAP_PASSWORD.trim();
    password = safe.email.imap_hostname.toLowerCase().includes('gmail.com')
      ? rawEnvPwd.replace(/\s+/g, '')
      : rawEnvPwd;
  }

  return {
    hostname: safe.email.imap_hostname,
    port: safe.email.imap_port,
    username: safe.email.imap_username,
    password,
    encryptionMode: safe.email.imap_encryption_mode,
    folder: safe.email.mailbox_folder,
    pollingIntervalSeconds: safe.email.polling_interval_seconds,
    allowedSenders: safe.email.allowed_sender_addresses,
  };
}

async function upsertSetting(
  tx: any,
  merchantId: string,
  category: string,
  key: string,
  valuePlain: string | null,
  valueEncrypted: string | null,
  isSecret: boolean,
  updatedBy: string
): Promise<void> {
  const nowIso = new Date().toISOString();
  const existing = await tx.queryOne(
    `SELECT id FROM merchant_settings WHERE merchant_id = $1 AND category = $2 AND setting_key = $3`,
    [merchantId, category, key]
  );
  if (existing) {
    await tx.execute(
      `UPDATE merchant_settings
       SET value_plain = $1, value_encrypted = $2, is_secret = $3, updated_by = $4, updated_at = $5
       WHERE id = $6`,
      [valuePlain, valueEncrypted, isSecret, updatedBy, nowIso, existing.id]
    );
  } else {
    await tx.execute(
      `INSERT INTO merchant_settings (
        id, merchant_id, category, setting_key, value_plain, value_encrypted, is_secret, updated_by, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [uuidv7(), merchantId, category, key, valuePlain, valueEncrypted, isSecret, updatedBy, nowIso, nowIso]
    );
  }
}

export async function updateMerchantSettings(
  merchantId: string,
  data: {
    display_name: string;
    merchant_identifier: string;
    business_description: string;
    support_email: string;
    support_contact: string;
    website_url?: string;
    default_currency: string;
    default_payment_expiry: number;
    merchant_upi_id?: string;
    hide_upi_id_from_qr?: boolean;
    sync_pay_links?: boolean;
  },
  actor: { userId: string; email: string; ip?: string }
): Promise<SafeSettingsBundle> {
  const db = getDb();
  const nowIso = new Date().toISOString();
  let encryptedNewUpi: string | null = null;
  const upiProvided = Boolean(data.merchant_upi_id?.trim() && !data.merchant_upi_id.includes('••••'));

  await db.transaction(async (tx) => {
    await tx.execute(
      `UPDATE merchants
       SET display_name = $1, merchant_identifier = $2, business_description = $3,
           support_email = $4, support_contact = $5, website_url = $6,
           default_currency = $7, default_expiry_seconds = $8, updated_at = $9
       WHERE id = $10`,
      [
        data.display_name,
        data.merchant_identifier,
        data.business_description,
        data.support_email,
        data.support_contact,
        data.website_url ?? '',
        data.default_currency,
        data.default_payment_expiry,
        nowIso,
        merchantId,
      ]
    );

    if (upiProvided && data.merchant_upi_id) {
      encryptedNewUpi = encryptSecret(data.merchant_upi_id.trim());
      await upsertSetting(tx, merchantId, 'merchant', 'merchant_upi_id', null, encryptedNewUpi, true, actor.email);
    }

    if (data.hide_upi_id_from_qr !== undefined) {
      await upsertSetting(
        tx,
        merchantId,
        'merchant',
        'hide_upi_id_from_qr',
        String(data.hide_upi_id_from_qr),
        null,
        false,
        actor.email
      );

      if (data.sync_pay_links) {
        await tx.execute(
          `UPDATE pay_links SET hide_upi_id = $1, updated_at = $2 WHERE merchant_id = $3`,
          [data.hide_upi_id_from_qr, nowIso, merchantId]
        );
      }
    }

    await appendAuditLog(
      {
        merchantId,
        userId: actor.userId,
        category: 'SETTINGS_CHANGES',
        severity: 'INFO',
        action: 'MERCHANT_SETTINGS_UPDATED',
        entityType: 'Merchant',
        entityId: merchantId,
        ipAddress: actor.ip ?? null,
        details: {
          updatedBy: actor.email,
          fields: Object.keys(data).filter((k) => k !== 'merchant_upi_id'),
          upiIdUpdated: upiProvided,
          hideUpiIdFromQr: data.hide_upi_id_from_qr,
          syncedPayLinks: Boolean(data.sync_pay_links),
        },
      },
      tx
    );
  });

  if (!db.isInMemory()) {
    const envUpdates: Record<string, string | undefined> = {};
    if (encryptedNewUpi) envUpdates.MERCHANT_UPI_ID_ENC = encryptedNewUpi;
    if (data.hide_upi_id_from_qr !== undefined) {
      envUpdates.MERCHANT_UPI_PRIVACY_SHIELD = String(data.hide_upi_id_from_qr);
    }
    if (Object.keys(envUpdates).length > 0) {
      try {
        upsertEnvLocalVars(envUpdates);
      } catch {
        // non-fatal
      }
    }
  }

  return getSafeSettings(merchantId);
}

export async function updatePaymentSettings(
  merchantId: string,
  data: {
    sandbox_checkout_enabled: boolean;
    min_transaction_amount: number;
    max_transaction_amount: number;
    payment_expiry_duration: number;
    qr_generation_enabled: boolean;
    webhook_notifications_enabled: boolean;
    email_observation_enabled: boolean;
    transaction_reference_prefix: string;
  },
  actor: { userId: string; email: string; ip?: string }
): Promise<SafeSettingsBundle> {
  const db = getDb();
  await db.transaction(async (tx) => {
    const entries: Array<[string, string]> = [
      ['sandbox_checkout_enabled', String(data.sandbox_checkout_enabled)],
      ['min_transaction_amount', String(data.min_transaction_amount)],
      ['max_transaction_amount', String(data.max_transaction_amount)],
      ['payment_expiry_duration', String(data.payment_expiry_duration)],
      ['qr_generation_enabled', String(data.qr_generation_enabled)],
      ['webhook_notifications_enabled', String(data.webhook_notifications_enabled)],
      ['email_observation_enabled', String(data.email_observation_enabled)],
      ['transaction_reference_prefix', data.transaction_reference_prefix],
    ];
    for (const [k, v] of entries) {
      await upsertSetting(tx, merchantId, 'payment', k, v, null, false, actor.email);
    }

    await appendAuditLog(
      {
        merchantId,
        userId: actor.userId,
        category: 'SETTINGS_CHANGES',
        severity: 'INFO',
        action: 'PAYMENT_SETTINGS_UPDATED',
        entityType: 'MerchantSetting',
        entityId: 'payment',
        ipAddress: actor.ip ?? null,
        details: { updatedBy: actor.email, settings: data },
      },
      tx
    );
  });

  return getSafeSettings(merchantId);
}

export async function updateEmailSettings(
  merchantId: string,
  data: {
    imap_hostname: string;
    imap_port: number;
    imap_username: string;
    imap_password?: string;
    imap_encryption_mode: 'TLS' | 'STARTTLS' | 'NONE';
    mailbox_folder: string;
    polling_interval_seconds: number;
    allowed_sender_addresses: string[];
  },
  actor: { userId: string; email: string; ip?: string }
): Promise<SafeSettingsBundle> {
  const db = getDb();
  let encryptedPasswordForEnv: string | undefined;

  await db.transaction(async (tx) => {
    await upsertSetting(tx, merchantId, 'email', 'imap_hostname', data.imap_hostname, null, false, actor.email);
    await upsertSetting(tx, merchantId, 'email', 'imap_port', String(data.imap_port), null, false, actor.email);
    await upsertSetting(tx, merchantId, 'email', 'imap_username', data.imap_username, null, false, actor.email);
    await upsertSetting(tx, merchantId, 'email', 'imap_encryption_mode', data.imap_encryption_mode, null, false, actor.email);
    await upsertSetting(tx, merchantId, 'email', 'mailbox_folder', data.mailbox_folder, null, false, actor.email);
    await upsertSetting(
      tx,
      merchantId,
      'email',
      'polling_interval_seconds',
      String(data.polling_interval_seconds),
      null,
      false,
      actor.email
    );
    await upsertSetting(
      tx,
      merchantId,
      'email',
      'allowed_sender_addresses',
      JSON.stringify(data.allowed_sender_addresses),
      null,
      false,
      actor.email
    );

    const passwordReplaced = Boolean(data.imap_password && data.imap_password.trim().length > 0);
    if (passwordReplaced && data.imap_password) {
      // Gmail 16-char App Passwords are often pasted with spaces (e.g. "xxxx xxxx xxxx xxxx"); strip spaces cleanly
      const normalizedPassword = data.imap_hostname.toLowerCase().includes('gmail.com')
        ? data.imap_password.replace(/\s+/g, '')
        : data.imap_password.trim();
      const encrypted = encryptSecret(normalizedPassword);
      encryptedPasswordForEnv = encrypted;
      await upsertSetting(tx, merchantId, 'email', 'imap_password', null, encrypted, true, actor.email);
    }

    await appendAuditLog(
      {
        merchantId,
        userId: actor.userId,
        category: 'SETTINGS_CHANGES',
        severity: 'INFO',
        action: 'EMAIL_OBSERVER_SETTINGS_UPDATED',
        entityType: 'MerchantSetting',
        entityId: 'email',
        ipAddress: actor.ip ?? null,
        details: {
          updatedBy: actor.email,
          imap_hostname: data.imap_hostname,
          imap_port: data.imap_port,
          mailbox_folder: data.mailbox_folder,
          passwordReplaced,
          allowlistCount: data.allowed_sender_addresses.length,
        },
      },
      tx
    );
  });

  // Sync encrypted IMAP credentials & config to gitignored `.env.local`
  if (!db.isInMemory()) {
    try {
      upsertEnvLocalVars({
        IMAP_HOSTNAME: data.imap_hostname,
        IMAP_PORT: String(data.imap_port),
        IMAP_USERNAME: data.imap_username,
        IMAP_MAILBOX_FOLDER: data.mailbox_folder,
        IMAP_ALLOWED_SENDERS: data.allowed_sender_addresses.join(','),
        ...(encryptedPasswordForEnv ? { IMAP_PASSWORD_ENC: encryptedPasswordForEnv } : {}),
      });
    } catch {
      // non-fatal
    }
  }

  return getSafeSettings(merchantId);
}

export async function updateWebhookSettings(
  merchantId: string,
  data: {
    destination_url: string;
    signing_secret?: string;
    retry_count: number;
    retry_interval_seconds: number;
    subscribed_events: string[];
    is_active: boolean;
  },
  actor: { userId: string; email: string; ip?: string }
): Promise<SafeSettingsBundle> {
  const db = getDb();
  const nowIso = new Date().toISOString();

  let finalEncryptedSecret: string | undefined;

  await db.transaction(async (tx) => {
    const existing = await tx.queryOne<any>(
      'SELECT * FROM webhook_endpoints WHERE merchant_id = $1 ORDER BY created_at ASC LIMIT 1',
      [merchantId]
    );

    const secretReplaced = Boolean(data.signing_secret && data.signing_secret.trim().length > 0);
    const encryptedSecret = secretReplaced
      ? encryptSecret(data.signing_secret!.trim())
      : existing?.signing_secret_encrypted ?? encryptSecret(`whsec_${uuidv7().replace(/-/g, '')}`);
    finalEncryptedSecret = encryptedSecret;

    if (existing) {
      await tx.execute(
        `UPDATE webhook_endpoints
         SET url = $1, signing_secret_encrypted = $2, subscribed_events = $3,
             retry_count = $4, retry_interval_seconds = $5, is_active = $6, updated_at = $7
         WHERE id = $8`,
        [
          data.destination_url,
          encryptedSecret,
          JSON.stringify(data.subscribed_events),
          data.retry_count,
          data.retry_interval_seconds,
          data.is_active,
          nowIso,
          existing.id,
        ]
      );
    } else {
      await tx.execute(
        `INSERT INTO webhook_endpoints (
          id, merchant_id, url, signing_secret_encrypted, subscribed_events,
          retry_count, retry_interval_seconds, is_active, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          uuidv7(),
          merchantId,
          data.destination_url,
          encryptedSecret,
          JSON.stringify(data.subscribed_events),
          data.retry_count,
          data.retry_interval_seconds,
          data.is_active,
          nowIso,
          nowIso,
        ]
      );
    }

    await appendAuditLog(
      {
        merchantId,
        userId: actor.userId,
        category: 'SETTINGS_CHANGES',
        severity: 'INFO',
        action: 'WEBHOOK_SETTINGS_UPDATED',
        entityType: 'WebhookEndpoint',
        entityId: existing?.id ?? 'primary',
        ipAddress: actor.ip ?? null,
        details: {
          updatedBy: actor.email,
          destination_url: data.destination_url,
          retry_count: data.retry_count,
          retry_interval_seconds: data.retry_interval_seconds,
          subscribed_events: data.subscribed_events,
          secretReplaced,
          is_active: data.is_active,
        },
      },
      tx
    );
  });

  if (!db.isInMemory() && finalEncryptedSecret) {
    try {
      upsertEnvLocalVars({ WEBHOOK_SIGNING_SECRET_ENC: finalEncryptedSecret });
    } catch {
      // non-fatal
    }
  }

  return getSafeSettings(merchantId);
}
