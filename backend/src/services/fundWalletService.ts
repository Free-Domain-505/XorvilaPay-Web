import crypto from 'node:crypto';
import { getDb } from '../database/db.ts';
import { uuidv7, generatePaymentId, generateTransactionRef } from '../utils/uuidv7.ts';
import { getDecryptedMerchantUpiId, getPrimaryMerchantId, getSafeSettings } from './settingsService.ts';
import { buildQrPayload, generatePaymentQr } from './qrService.ts';
import { appendAuditLog } from './auditService.ts';
import { emitLiveDbChange } from './liveSyncService.ts';
import { amountsEqual } from './reconciliationLogic.ts';
import { enqueueWebhookEventTx, deliverWebhookEventById } from './webhookService.ts';
import { constantTimeHashEqual, verifyWebhookSignature } from '../security/crypto.ts';

export function generateFundOrderId(): string {
  const d = new Date();
  const yyyymmdd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(
    d.getUTCDate()
  ).padStart(2, '0')}`;
  const randNum = crypto.randomInt(10000, 99999);
  const randSuffix = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `XVP-${yyyymmdd}-${randNum}${randSuffix}`;
}

export function generateFundRequestId(): string {
  return `REQ-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
}

export async function ensureWalletBalanceRow(userId: string, currency = 'INR') {
  const db = getDb();
  const existing = await db.queryOne<any>('SELECT * FROM wallet_balances WHERE user_id = $1', [userId]);
  if (existing) return existing;

  const id = uuidv7();
  const nowIso = new Date().toISOString();
  try {
    await db.execute(
      `INSERT INTO wallet_balances (id, user_id, available_balance, pending_balance, total_credited, currency, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, userId, 0, 0, 0, currency, nowIso]
    );
  } catch {
    // concurrent insert handled cleanly by re-query
  }
  return (await db.queryOne<any>('SELECT * FROM wallet_balances WHERE user_id = $1', [userId]))!;
}

export async function getWalletSummary(userId: string) {
  const db = getDb();
  const balance = await ensureWalletBalanceRow(userId);
  const ledger = await db.query<any>(
    `SELECT * FROM wallet_ledger WHERE user_id = $1 ORDER BY created_at DESC LIMIT 30`,
    [userId]
  );
  return {
    wallet: {
      user_id: balance.user_id,
      available_balance: Number(balance.available_balance ?? 0),
      pending_balance: Number(balance.pending_balance ?? 0),
      total_credited: Number(balance.total_credited ?? 0),
      currency: balance.currency ?? 'INR',
      updated_at: balance.updated_at,
    },
    ledger: ledger.map((l) => ({
      id: l.id,
      order_id: l.order_id,
      fund_request_id: l.fund_request_id,
      entry_type: l.entry_type,
      amount: Number(l.amount),
      balance_before: Number(l.balance_before),
      balance_after: Number(l.balance_after),
      utr: l.utr,
      note: l.note,
      created_at: l.created_at,
    })),
  };
}

export async function createFundRequest(input: {
  userId: string;
  amount: number;
  currency?: string;
  description?: string;
  idempotencyKey?: string;
  publicBaseUrl?: string;
  ipAddress?: string | null;
}) {
  const db = getDb();
  const merchantId = await getPrimaryMerchantId();
  const settings = await getSafeSettings(merchantId);
  const currency = (input.currency || settings.merchant.default_currency || 'INR').toUpperCase();

  if (input.amount < settings.payment.min_transaction_amount) {
    throw Object.assign(
      new Error(`Amount must be at least ${currency} ${settings.payment.min_transaction_amount}`),
      { statusCode: 400 }
    );
  }
  if (input.amount > settings.payment.max_transaction_amount) {
    throw Object.assign(
      new Error(`Amount exceeds maximum configured limit of ${currency} ${settings.payment.max_transaction_amount}`),
      { statusCode: 400 }
    );
  }

  // Idempotency key replay check
  if (input.idempotencyKey) {
    const existing = await db.queryOne<any>(
      'SELECT * FROM fund_requests WHERE idempotency_key = $1 AND user_id = $2',
      [input.idempotencyKey, input.userId]
    );
    if (existing) {
      const decryptedUpi = (await getDecryptedMerchantUpiId(merchantId)) || '7667021900@fam';
      const hideUpiId = settings.merchant.hide_upi_id_from_qr === true;
      const qr = await generatePaymentQr({
        paymentId: existing.payment_id,
        transactionRef: existing.transaction_ref,
        amount: Number(existing.amount),
        currency: existing.currency,
        merchantDisplayName: settings.merchant.display_name,
        environment: settings.merchant.environment,
        hideUpiId,
        merchantUpiId: decryptedUpi,
        description: input.description || 'Add Funds to Xorvila Pay',
        publicBaseUrl: input.publicBaseUrl,
      });
      return {
        replayed: true,
        fundRequest: formatFundRequestRow(existing),
        qr,
      };
    }
  }

  await ensureWalletBalanceRow(input.userId, currency);

  const fundRequestId = uuidv7();
  const paymentOrderDbId = uuidv7();
  const paymentDbId = uuidv7();
  const requestId = generateFundRequestId();
  const orderId = generateFundOrderId();
  const paymentId = generatePaymentId(settings.merchant.environment);
  const transactionRef = generateTransactionRef(settings.payment.transaction_reference_prefix);
  const expirySeconds =
    settings.payment.payment_expiry_duration || settings.merchant.default_payment_expiry || 900;
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + expirySeconds * 1000).toISOString();

  const decryptedUpi = (await getDecryptedMerchantUpiId(merchantId)) || '7667021900@fam';
  const hideUpiId = settings.merchant.hide_upi_id_from_qr === true;
  const desc = input.description?.trim() || `Xorvila Fund ${orderId}`;

  const qrPayload = buildQrPayload({
    paymentId,
    transactionRef,
    amount: Number(input.amount),
    currency,
    merchantDisplayName: settings.merchant.display_name,
    environment: settings.merchant.environment,
    hideUpiId,
    merchantUpiId: decryptedUpi,
    description: desc,
    publicBaseUrl: input.publicBaseUrl,
  });

  await db.transaction(async (tx) => {
    await tx.execute(
      `INSERT INTO fund_requests (
        id, request_id, order_id, user_id, merchant_id, payment_id, transaction_ref,
        idempotency_key, amount, currency, status, qr_payload, expires_at, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        fundRequestId,
        requestId,
        orderId,
        input.userId,
        merchantId,
        paymentId,
        transactionRef,
        input.idempotencyKey ?? null,
        Number(input.amount),
        currency,
        'PENDING',
        qrPayload,
        expiresAt,
        nowIso,
        nowIso,
      ]
    );

    await tx.execute(
      `INSERT INTO payment_orders (
        id, order_id, user_id, merchant_id, fund_request_id, amount, currency,
        upi_reference, verification_status, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        paymentOrderDbId,
        orderId,
        input.userId,
        merchantId,
        fundRequestId,
        Number(input.amount),
        currency,
        transactionRef,
        'PENDING',
        nowIso,
        nowIso,
      ]
    );

    await tx.execute(
      `INSERT INTO payments (
        id, payment_id, merchant_id, order_id, transaction_ref, idempotency_key,
        amount, currency, status, environment, description, qr_payload, expires_at,
        retry_count, max_retries, payment_session_id, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        paymentDbId,
        paymentId,
        merchantId,
        orderId,
        transactionRef,
        input.idempotencyKey ? `fund_${input.idempotencyKey}` : null,
        Number(input.amount),
        currency,
        'PENDING',
        settings.merchant.environment,
        desc,
        qrPayload,
        expiresAt,
        0,
        3,
        paymentId,
        nowIso,
        nowIso,
      ]
    );

    await tx.execute(
      `INSERT INTO payment_attempts (
        id, payment_id, payment_session_id, original_order_id, merchant_id,
        attempt_number, transaction_reference, idempotency_key, qr_payload,
        expires_at, retry_created_at, payment_status, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        uuidv7(),
        paymentDbId,
        paymentId,
        orderId,
        merchantId,
        0,
        transactionRef,
        null,
        qrPayload,
        expiresAt,
        nowIso,
        'ACTIVE',
        nowIso,
        nowIso,
      ]
    );

    await tx.execute(
      `UPDATE wallet_balances
       SET pending_balance = pending_balance + $1, updated_at = $2
       WHERE user_id = $3`,
      [Number(input.amount), nowIso, input.userId]
    );

    await appendAuditLog(
      {
        merchantId,
        userId: input.userId,
        category: 'PAYMENT_EVENTS',
        severity: 'INFO',
        action: 'FUND_REQUEST_CREATED',
        entityType: 'FundRequest',
        entityId: orderId,
        ipAddress: input.ipAddress ?? null,
        details: {
          request_id: requestId,
          order_id: orderId,
          transaction_ref: transactionRef,
          amount: Number(input.amount),
          currency,
        },
      },
      tx
    );
  });

  const qr = await generatePaymentQr({
    paymentId,
    transactionRef,
    amount: Number(input.amount),
    currency,
    merchantDisplayName: settings.merchant.display_name,
    environment: settings.merchant.environment,
    hideUpiId,
    merchantUpiId: decryptedUpi,
    description: desc,
    publicBaseUrl: input.publicBaseUrl,
  });

  const createdRow = await db.queryOne<any>('SELECT * FROM fund_requests WHERE id = $1', [fundRequestId]);

  emitLiveDbChange({
    type: 'FUND_UPDATED',
    entity: 'FundRequest',
    entityId: orderId,
    summary: `New ₹${Number(input.amount).toFixed(2)} Add Funds request (${orderId})`,
  });

  return {
    replayed: false,
    fundRequest: formatFundRequestRow(createdRow),
    qr,
  };
}

export async function getFundRequestStatus(input: {
  orderId: string;
  userId?: string;
  isAdmin?: boolean;
  publicBaseUrl?: string;
}) {
  const db = getDb();
  const row = await db.queryOne<any>(
    'SELECT * FROM fund_requests WHERE order_id = $1 OR request_id = $1 LIMIT 1',
    [input.orderId.trim()]
  );
  if (!row) {
    throw Object.assign(new Error('Fund request not found'), { statusCode: 404 });
  }
  if (!input.isAdmin && input.userId && row.user_id !== input.userId) {
    throw Object.assign(new Error('Forbidden: you cannot access another user’s fund request'), { statusCode: 403 });
  }

  // Lazy expiry transition if expired while querying
  if (
    ['CREATED', 'PENDING', 'PAYMENT_DETECTED'].includes(row.status) &&
    new Date(row.expires_at).getTime() <= Date.now()
  ) {
    const nowIso = new Date().toISOString();
    await db.transaction(async (tx) => {
      const res = await tx.execute(
        `UPDATE fund_requests SET status = 'EXPIRED', updated_at = $1
         WHERE id = $2 AND status IN ('CREATED', 'PENDING', 'PAYMENT_DETECTED')`,
        [nowIso, row.id]
      );
      if (res.changes > 0) {
        await tx.execute(
          `UPDATE payment_orders SET verification_status = 'EXPIRED', updated_at = $1 WHERE order_id = $2`,
          [nowIso, row.order_id]
        );
        await tx.execute(
          `UPDATE payments SET status = 'EXPIRED', updated_at = $1 WHERE order_id = $2 AND status != 'PAID'`,
          [nowIso, row.order_id]
        );
        await tx.execute(
          `UPDATE wallet_balances
           SET pending_balance = CASE WHEN pending_balance >= $1 THEN pending_balance - $1 ELSE 0 END,
               updated_at = $2
           WHERE user_id = $3`,
          [Number(row.amount), nowIso, row.user_id]
        );
      }
    });
    const refreshed = await db.queryOne<any>('SELECT * FROM fund_requests WHERE id = $1', [row.id]);
    Object.assign(row, refreshed);
  }

  const [paymentOrder, txnRow, mappingRow, settings, decryptedUpi] = await Promise.all([
    db.queryOne<any>('SELECT * FROM payment_orders WHERE order_id = $1', [row.order_id]),
    db.queryOne<any>('SELECT * FROM transactions WHERE order_id = $1', [row.order_id]),
    db.queryOne<any>('SELECT * FROM payment_mappings WHERE order_id = $1', [row.order_id]),
    getSafeSettings(row.merchant_id),
    getDecryptedMerchantUpiId(row.merchant_id),
  ]);

  const effectiveUtr = row.bank_utr || txnRow?.utr || mappingRow?.bank_utr || null;
  const emailMatch = effectiveUtr
    ? await db.queryOne<any>('SELECT * FROM payment_emails WHERE utr = $1 ORDER BY created_at DESC LIMIT 1', [
        effectiveUtr,
      ])
    : null;

  const activeQr = ['CREATED', 'PENDING', 'PROCESSING', 'PAYMENT_DETECTED', 'VERIFYING'].includes(row.status);
  const hideUpiId = settings.merchant.hide_upi_id_from_qr === true;
  const qr = activeQr
    ? await generatePaymentQr({
        paymentId: row.payment_id,
        transactionRef: row.transaction_ref,
        amount: Number(row.amount),
        currency: row.currency,
        merchantDisplayName: settings.merchant.display_name,
        environment: settings.merchant.environment,
        hideUpiId,
        merchantUpiId: hideUpiId ? null : decryptedUpi || '7667021900@fam',
        description: `Xorvila Fund ${row.order_id}`,
        publicBaseUrl: input.publicBaseUrl,
      })
    : null;

  return {
    fundRequest: formatFundRequestRow(row),
    paymentOrder,
    transaction: txnRow
      ? {
          ...txnRow,
          amount: Number(txnRow.amount),
        }
      : null,
    mapping: mappingRow,
    matchedEmail: emailMatch
      ? {
          external_message_id: emailMatch.external_message_id,
          sender_name: emailMatch.sender_name,
          receiver_name: emailMatch.receiver_name,
          received_amount: emailMatch.received_amount !== null ? Number(emailMatch.received_amount) : null,
          famapp_transaction_id: emailMatch.famapp_transaction_id,
          utr: emailMatch.utr,
          payment_date: emailMatch.payment_date,
          payment_time: emailMatch.payment_time,
          updated_balance: emailMatch.updated_balance !== null ? Number(emailMatch.updated_balance) : null,
          verification_status: emailMatch.verification_status,
        }
      : null,
    qr,
    merchant: {
      display_name: settings.merchant.display_name,
      vpa_masked: settings.merchant.merchant_upi_id_masked,
      hide_upi_id: hideUpiId,
      upi_id: hideUpiId ? null : decryptedUpi || '7667021900@fam',
    },
  };
}

export async function listUserFundHistory(userId: string) {
  const db = getDb();
  const rows = await db.query<any>(
    `SELECT f.*, t.utr AS txn_utr, t.gateway_txn_id AS txn_gateway_id, t.famapp_txn_id, t.payer_name, t.credited_at
     FROM fund_requests f
     LEFT JOIN transactions t ON t.order_id = f.order_id
     WHERE f.user_id = $1
     ORDER BY f.created_at DESC
     LIMIT 100`,
    [userId]
  );
  return rows.map((r) => ({
    ...formatFundRequestRow(r),
    utr: r.bank_utr || r.txn_utr || null,
    gateway_txn_id: r.gateway_txn_id || r.txn_gateway_id || null,
    famapp_txn_id: r.famapp_txn_id || null,
    payer_name: r.payer_name || null,
    credited_at: r.credited_at || null,
  }));
}

export async function listAdminFundRequests(filter: { search?: string; status?: string; limit?: number }) {
  const db = getDb();
  const rows = await db.query<any>(
    `SELECT f.*, u.email AS user_email, u.username AS user_username, u.name AS user_name,
            t.utr AS txn_utr, t.gateway_txn_id AS txn_gateway_id, t.famapp_txn_id, t.payer_name, t.credited_at
     FROM fund_requests f
     LEFT JOIN users u ON u.id = f.user_id
     LEFT JOIN transactions t ON t.order_id = f.order_id
     ORDER BY f.created_at DESC
     LIMIT $1`,
    [Math.min(500, Math.max(1, filter.limit ?? 150))]
  );
  const s = (filter.search || '').trim().toLowerCase();
  const st = (filter.status || '').trim().toUpperCase();

  return rows
    .filter((r) => {
      if (st && st !== 'ALL' && r.status !== st) return false;
      if (!s) return true;
      return (
        String(r.order_id).toLowerCase().includes(s) ||
        String(r.request_id).toLowerCase().includes(s) ||
        String(r.bank_utr ?? r.txn_utr ?? '').toLowerCase().includes(s) ||
        String(r.gateway_txn_id ?? r.txn_gateway_id ?? '').toLowerCase().includes(s) ||
        String(r.user_email ?? '').toLowerCase().includes(s) ||
        String(r.user_username ?? '').toLowerCase().includes(s)
      );
    })
    .map((r) => ({
      ...formatFundRequestRow(r),
      user_email: r.user_email,
      user_username: r.user_username,
      user_name: r.user_name,
      utr: r.bank_utr || r.txn_utr || null,
      gateway_txn_id: r.gateway_txn_id || r.txn_gateway_id || null,
      famapp_txn_id: r.famapp_txn_id || null,
      payer_name: r.payer_name || null,
      credited_at: r.credited_at || null,
    }));
}

export async function listAdminOrders(filter: { search?: string; status?: string; limit?: number }) {
  const db = getDb();
  const rows = await db.query<any>(
    `SELECT o.*, u.email AS user_email, u.username AS user_username,
            f.request_id, f.status AS fund_status, f.expires_at, f.paid_at
     FROM payment_orders o
     LEFT JOIN users u ON u.id = o.user_id
     LEFT JOIN fund_requests f ON f.id = o.fund_request_id
     ORDER BY o.created_at DESC
     LIMIT $1`,
    [Math.min(500, Math.max(1, filter.limit ?? 150))]
  );
  const s = (filter.search || '').trim().toLowerCase();
  const st = (filter.status || '').trim().toUpperCase();

  return rows
    .filter((r) => {
      const effectiveStatus = r.verification_status || r.fund_status;
      if (st && st !== 'ALL' && effectiveStatus !== st) return false;
      if (!s) return true;
      return (
        String(r.order_id).toLowerCase().includes(s) ||
        String(r.upi_reference).toLowerCase().includes(s) ||
        String(r.bank_utr ?? '').toLowerCase().includes(s) ||
        String(r.gateway_transaction_id ?? '').toLowerCase().includes(s) ||
        String(r.user_email ?? '').toLowerCase().includes(s)
      );
    })
    .map((r) => ({
      ...r,
      amount: Number(r.amount),
    }));
}

/**
 * Verifies incoming provider webhook HMAC signature + timestamp window + replay protection.
 * Supports:
 * 1) `x-xorvila-provider-signature: t=<unixSec>,v1=<hmacSha256Hex>` with `x-xorvila-event-id`
 * 2) `x-webhook-signature: <hmacSha256Hex>` with `x-webhook-timestamp: <unixSec>`
 */
export function verifyProviderWebhookAuth(input: {
  rawBody: string;
  eventId: string;
  sigHeader?: string;
  webhookSigHeader?: string;
  timestampHeader?: string;
  secret: string;
  toleranceSeconds?: number;
}): { valid: boolean; reason?: string; eventTimestampIso: string } {
  const tolerance = input.toleranceSeconds ?? 300;
  const nowSec = Math.floor(Date.now() / 1000);

  if (input.sigHeader && input.sigHeader.includes('v1=')) {
    const ok = verifyWebhookSignature(input.rawBody, input.sigHeader, input.secret, input.eventId, tolerance);
    const tMatch = input.sigHeader.match(/t=(\d+)/);
    const tsSec = tMatch ? Number(tMatch[1]) : nowSec;
    return {
      valid: ok,
      reason: ok ? undefined : 'Invalid or expired provider signature',
      eventTimestampIso: new Date(tsSec * 1000).toISOString(),
    };
  }

  if (input.webhookSigHeader && input.timestampHeader) {
    const tsNum = Number(input.timestampHeader);
    if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > tolerance) {
      return {
        valid: false,
        reason: 'Webhook timestamp outside allowed replay tolerance window',
        eventTimestampIso: new Date().toISOString(),
      };
    }
    const cleanSig = input.webhookSigHeader.replace(/^sha256=/i, '').trim();
    const expected1 = crypto
      .createHmac('sha256', input.secret)
      .update(`${tsNum}.${input.eventId}.${input.rawBody}`, 'utf8')
      .digest('hex');
    const expected2 = crypto
      .createHmac('sha256', input.secret)
      .update(`${tsNum}.${input.rawBody}`, 'utf8')
      .digest('hex');
    const valid = constantTimeHashEqual(cleanSig, expected1) || constantTimeHashEqual(cleanSig, expected2);
    return {
      valid,
      reason: valid ? undefined : 'HMAC signature verification failed',
      eventTimestampIso: new Date(tsNum * 1000).toISOString(),
    };
  }

  return {
    valid: false,
    reason: 'Missing webhook signature headers',
    eventTimestampIso: new Date().toISOString(),
  };
}

/**
 * Core Automated UTR Matching & Atomic Wallet Credit Engine.
 * SECURITY INVARIANTS:
 * - Never credits wallet from email alone, screenshot, or unverified customer UTR.
 * - Never matches pending orders by amount alone when simultaneous same-amount orders exist.
 * - Enforces UNIQUE(utr) & idempotent wallet ledger crediting inside ONE atomic DB transaction.
 */
export async function processVerifiedProviderPayment(input: {
  eventId: string;
  eventTimestampIso: string;
  orderId: string;
  gatewayId: string;
  bankUtr: string;
  amount: number;
  currency: string;
  receivingAccount?: string;
  status: 'PAID' | 'FAILED' | 'VERIFYING';
  payerName?: string;
  receiverName?: string;
  famappTxnId?: string;
  paymentTimestamp?: string;
  rawPayload: string;
  source: string;
  ipAddress?: string | null;
}) {
  const db = getDb();
  const merchantId = await getPrimaryMerchantId();
  const nowIso = new Date().toISOString();
  const normalizedUtr = input.bankUtr.trim().toUpperCase();

  // 1. Event ID replay idempotency guard
  const existingEvent = await db.queryOne<any>(
    'SELECT * FROM payment_provider_events WHERE event_id = $1',
    [input.eventId]
  );
  if (existingEvent) {
    const existingFund = await db.queryOne<any>('SELECT * FROM fund_requests WHERE order_id = $1', [
      existingEvent.order_id,
    ]);
    return {
      idempotent: true,
      credited: false,
      status: existingEvent.status,
      fundRequest: existingFund ? formatFundRequestRow(existingFund) : null,
    };
  }

  // 2. Locate Fund Request / Payment Order
  const fundReq = await db.queryOne<any>('SELECT * FROM fund_requests WHERE order_id = $1', [input.orderId.trim()]);
  if (!fundReq) {
    await db.execute(
      `INSERT INTO payment_provider_events (
        id, event_id, merchant_id, order_id, gateway_id, bank_utr, amount, currency,
        receiving_account, event_type, signature_valid, event_timestamp, status, raw_payload, processed_at, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        uuidv7(),
        input.eventId,
        merchantId,
        input.orderId,
        input.gatewayId,
        normalizedUtr,
        Number(input.amount),
        input.currency,
        input.receivingAccount ?? null,
        `payment.${input.status.toLowerCase()}`,
        true,
        input.eventTimestampIso,
        'UNMATCHED_ORDER',
        input.rawPayload,
        nowIso,
        nowIso,
      ]
    );
    await appendAuditLog({
      merchantId,
      category: 'RECONCILIATION',
      severity: 'WARNING',
      action: 'PROVIDER_WEBHOOK_ORDER_NOT_FOUND',
      entityType: 'FundRequest',
      entityId: input.orderId,
      ipAddress: input.ipAddress ?? null,
      details: { eventId: input.eventId, gatewayId: input.gatewayId, bankUtr: normalizedUtr },
    });
    throw Object.assign(new Error(`Order "${input.orderId}" not found`), { statusCode: 404 });
  }

  // 3. Idempotent replay if order is already PAID with same UTR; flag second distinct UTR as duplicate charge
  if (fundReq.status === 'PAID' && fundReq.bank_utr === normalizedUtr) {
    await db.execute(
      `INSERT INTO payment_provider_events (
        id, event_id, merchant_id, order_id, gateway_id, bank_utr, amount, currency,
        receiving_account, event_type, signature_valid, event_timestamp, status, raw_payload, processed_at, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        uuidv7(),
        input.eventId,
        merchantId,
        fundReq.order_id,
        input.gatewayId,
        normalizedUtr,
        Number(input.amount),
        input.currency,
        input.receivingAccount ?? null,
        'payment.paid',
        true,
        input.eventTimestampIso,
        'IDEMPOTENT_REPLAY',
        input.rawPayload,
        nowIso,
        nowIso,
      ]
    );
    return {
      idempotent: true,
      credited: false,
      status: 'PAID',
      fundRequest: formatFundRequestRow(fundReq),
    };
  }

  if (fundReq.status === 'PAID' && fundReq.bank_utr && fundReq.bank_utr !== normalizedUtr) {
    await db.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO payment_provider_events (
          id, event_id, merchant_id, order_id, gateway_id, bank_utr, amount, currency,
          receiving_account, event_type, signature_valid, event_timestamp, status, raw_payload, processed_at, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          uuidv7(),
          input.eventId,
          merchantId,
          fundReq.order_id,
          input.gatewayId,
          normalizedUtr,
          Number(input.amount),
          input.currency,
          input.receivingAccount ?? null,
          'payment.duplicate_attempt_charge',
          true,
          input.eventTimestampIso,
          'DUPLICATE_CHARGE_FLAGGED',
          input.rawPayload,
          nowIso,
          nowIso,
        ]
      );
      await tx.execute(
        `UPDATE payments SET reconciliation_state = 'PAYMENT_NEEDS_INVESTIGATION', updated_at = $1 WHERE payment_id = $2`,
        [nowIso, fundReq.payment_id]
      );
      await tx.execute(
        `UPDATE payment_attempts
         SET payment_status = CASE WHEN payment_status = 'PAID' THEN 'PAID' ELSE 'DUPLICATE_FLAGGED' END,
             matched_utr = COALESCE(matched_utr, $1),
             updated_at = $2
         WHERE original_order_id = $3 AND payment_status IN ('ACTIVE', 'EXPIRED', 'SUPERSEDED', 'DETECTED')`,
        [normalizedUtr, nowIso, fundReq.order_id]
      );
      await appendAuditLog(
        {
          merchantId,
          userId: fundReq.user_id,
          category: 'RECONCILIATION',
          severity: 'WARNING',
          action: 'DUPLICATE_ATTEMPT_CHARGE_DETECTED',
          entityType: 'FundRequest',
          entityId: fundReq.order_id,
          ipAddress: input.ipAddress ?? null,
          details: {
            settledUtr: fundReq.bank_utr,
            incomingUtr: normalizedUtr,
            gatewayId: input.gatewayId,
            amount: Number(input.amount),
          },
        },
        tx
      );
    });
    emitLiveDbChange({
      type: 'PAYMENT_UPDATED',
      entity: 'Payment',
      entityId: fundReq.payment_id,
      summary: `Duplicate charge (${normalizedUtr}) flagged on already settled ${fundReq.order_id}`,
    });
    throw Object.assign(
      new Error(
        `Order ${fundReq.order_id} is already PAID (UTR ${fundReq.bank_utr}). Second charge ${normalizedUtr} flagged for investigation without double credit.`
      ),
      { statusCode: 409 }
    );
  }

  // 4. Duplicate UTR across DIFFERENT orders protection!
  const existingTxnByUtr = await db.queryOne<any>('SELECT * FROM transactions WHERE utr = $1', [normalizedUtr]);
  const existingMappingByUtr = await db.queryOne<any>('SELECT * FROM payment_mappings WHERE bank_utr = $1', [
    normalizedUtr,
  ]);
  if (
    (existingTxnByUtr && existingTxnByUtr.order_id !== fundReq.order_id) ||
    (existingMappingByUtr && existingMappingByUtr.order_id !== fundReq.order_id)
  ) {
    const conflictingOrderId = existingTxnByUtr?.order_id ?? existingMappingByUtr?.order_id;
    await db.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO payment_provider_events (
          id, event_id, merchant_id, order_id, gateway_id, bank_utr, amount, currency,
          receiving_account, event_type, signature_valid, event_timestamp, status, raw_payload, processed_at, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          uuidv7(),
          input.eventId,
          merchantId,
          fundReq.order_id,
          input.gatewayId,
          normalizedUtr,
          Number(input.amount),
          input.currency,
          input.receivingAccount ?? null,
          'payment.duplicate_utr',
          true,
          input.eventTimestampIso,
          'DUPLICATE_UTR_REJECTED',
          input.rawPayload,
          nowIso,
          nowIso,
        ]
      );
      await tx.execute(
        `UPDATE fund_requests
         SET status = 'MANUAL_REVIEW', verification_note = $1, updated_at = $2
         WHERE id = $3 AND status != 'PAID'`,
        [`Duplicate UTR ${normalizedUtr} already used by order ${conflictingOrderId}`, nowIso, fundReq.id]
      );
      await tx.execute(
        `UPDATE payment_orders SET verification_status = 'MANUAL_REVIEW', updated_at = $1 WHERE order_id = $2`,
        [nowIso, fundReq.order_id]
      );
      await appendAuditLog(
        {
          merchantId,
          userId: fundReq.user_id,
          category: 'RECONCILIATION',
          severity: 'WARNING',
          action: 'DUPLICATE_UTR_ATTEMPT',
          entityType: 'FundRequest',
          entityId: fundReq.order_id,
          ipAddress: input.ipAddress ?? null,
          details: {
            bankUtr: normalizedUtr,
            conflictingOrderId,
            gatewayId: input.gatewayId,
          },
        },
        tx
      );
    });
    emitLiveDbChange({
      type: 'FUND_UPDATED',
      entity: 'FundRequest',
      entityId: fundReq.order_id,
      summary: `Duplicate UTR ${normalizedUtr} blocked for ${fundReq.order_id}`,
    });
    throw Object.assign(
      new Error(`Duplicate UTR "${normalizedUtr}" already settled on order ${conflictingOrderId}`),
      { statusCode: 409 }
    );
  }

  // 5. Verify exact amount, currency, receiving account, and eligible status
  const configuredUpi = (await getDecryptedMerchantUpiId(merchantId))?.trim().toLowerCase();
  const receivingAccountClean = input.receivingAccount?.trim().toLowerCase() || null;
  const receivingMismatch = Boolean(receivingAccountClean && configuredUpi && receivingAccountClean !== configuredUpi);
  const amountMismatch = !amountsEqual(Number(fundReq.amount), Number(input.amount)) || fundReq.currency !== input.currency;
  const statusIneligible = ['EXPIRED', 'REFUNDED', 'CANCELLED'].includes(fundReq.status);

  if (amountMismatch || receivingMismatch || statusIneligible) {
    const reason = amountMismatch
      ? `Amount/currency mismatch: expected ${fundReq.currency} ${fundReq.amount}, got ${input.currency} ${input.amount}`
      : receivingMismatch
      ? `Receiving UPI account mismatch: expected ${configuredUpi}, got ${receivingAccountClean}`
      : `Order ${fundReq.order_id} is in ineligible status ${fundReq.status}`;

    await db.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO payment_provider_events (
          id, event_id, merchant_id, order_id, gateway_id, bank_utr, amount, currency,
          receiving_account, event_type, signature_valid, event_timestamp, status, raw_payload, processed_at, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          uuidv7(),
          input.eventId,
          merchantId,
          fundReq.order_id,
          input.gatewayId,
          normalizedUtr,
          Number(input.amount),
          input.currency,
          input.receivingAccount ?? null,
          'payment.review_required',
          true,
          input.eventTimestampIso,
          'MANUAL_REVIEW',
          input.rawPayload,
          nowIso,
          nowIso,
        ]
      );
      await tx.execute(
        `UPDATE fund_requests
         SET status = 'MANUAL_REVIEW', bank_utr = $1, gateway_txn_id = $2, verification_note = $3, updated_at = $4
         WHERE id = $5 AND status NOT IN ('PAID', 'REFUNDED')`,
        [normalizedUtr, input.gatewayId, reason, nowIso, fundReq.id]
      );
      await tx.execute(
        `UPDATE payment_orders
         SET verification_status = 'MANUAL_REVIEW', bank_utr = $1, gateway_transaction_id = $2, updated_at = $3
         WHERE order_id = $4`,
        [normalizedUtr, input.gatewayId, nowIso, fundReq.order_id]
      );
      await appendAuditLog(
        {
          merchantId,
          userId: fundReq.user_id,
          category: 'RECONCILIATION',
          severity: 'WARNING',
          action: 'FUND_FLAGGED_MANUAL_REVIEW',
          entityType: 'FundRequest',
          entityId: fundReq.order_id,
          ipAddress: input.ipAddress ?? null,
          details: { reason, bankUtr: normalizedUtr, gatewayId: input.gatewayId },
        },
        tx
      );
    });
    emitLiveDbChange({
      type: 'FUND_UPDATED',
      entity: 'FundRequest',
      entityId: fundReq.order_id,
      summary: `Order ${fundReq.order_id} moved to MANUAL_REVIEW`,
    });
    throw Object.assign(new Error(reason), { statusCode: 422 });
  }

  // 6. Intermediate VERIFYING mapping (links Order ID <-> Gateway ID <-> Bank UTR before/during FamApp email match)
  if (input.status === 'VERIFYING') {
    await db.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO payment_provider_events (
          id, event_id, merchant_id, order_id, gateway_id, bank_utr, amount, currency,
          receiving_account, event_type, signature_valid, event_timestamp, status, raw_payload, processed_at, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          uuidv7(),
          input.eventId,
          merchantId,
          fundReq.order_id,
          input.gatewayId,
          normalizedUtr,
          Number(input.amount),
          input.currency,
          input.receivingAccount ?? configuredUpi ?? null,
          'payment.verifying',
          true,
          input.eventTimestampIso,
          'VERIFYING',
          input.rawPayload,
          nowIso,
          nowIso,
        ]
      );

      const existingMap = await tx.queryOne<any>('SELECT id FROM payment_mappings WHERE order_id = $1', [
        fundReq.order_id,
      ]);
      if (existingMap) {
        await tx.execute(
          `UPDATE payment_mappings SET gateway_id = $1, bank_utr = $2, status = 'VERIFYING', updated_at = $3 WHERE id = $4`,
          [input.gatewayId, normalizedUtr, nowIso, existingMap.id]
        );
      } else {
        await tx.execute(
          `INSERT INTO payment_mappings (
            id, merchant_id, order_id, gateway_id, bank_utr, receiving_account, amount, status, created_at, updated_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            uuidv7(),
            merchantId,
            fundReq.order_id,
            input.gatewayId,
            normalizedUtr,
            input.receivingAccount ?? configuredUpi ?? null,
            Number(fundReq.amount),
            'VERIFYING',
            nowIso,
            nowIso,
          ]
        );
      }

      await tx.execute(
        `UPDATE fund_requests
         SET status = 'VERIFYING', gateway_txn_id = $1, bank_utr = $2, updated_at = $3
         WHERE id = $4 AND status != 'PAID'`,
        [input.gatewayId, normalizedUtr, nowIso, fundReq.id]
      );
      await tx.execute(
        `UPDATE payment_orders
         SET verification_status = 'VERIFYING', gateway_transaction_id = $1, bank_utr = $2, updated_at = $3
         WHERE order_id = $4`,
        [input.gatewayId, normalizedUtr, nowIso, fundReq.order_id]
      );
    });
    emitLiveDbChange({
      type: 'FUND_UPDATED',
      entity: 'FundRequest',
      entityId: fundReq.order_id,
      summary: `UTR ${normalizedUtr} mapped to ${fundReq.order_id} (VERIFYING)`,
    });
    const updated = await db.queryOne<any>('SELECT * FROM fund_requests WHERE id = $1', [fundReq.id]);
    return { idempotent: false, credited: false, status: 'VERIFYING', fundRequest: formatFundRequestRow(updated) };
  }

  // 7. Handle FAILED webhook
  if (input.status === 'FAILED') {
    await db.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO payment_provider_events (
          id, event_id, merchant_id, order_id, gateway_id, bank_utr, amount, currency,
          receiving_account, event_type, signature_valid, event_timestamp, status, raw_payload, processed_at, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          uuidv7(),
          input.eventId,
          merchantId,
          fundReq.order_id,
          input.gatewayId,
          normalizedUtr,
          Number(input.amount),
          input.currency,
          input.receivingAccount ?? null,
          'payment.failed',
          true,
          input.eventTimestampIso,
          'FAILED',
          input.rawPayload,
          nowIso,
          nowIso,
        ]
      );
      await tx.execute(
        `UPDATE fund_requests SET status = 'FAILED', gateway_txn_id = $1, bank_utr = $2, updated_at = $3 WHERE id = $4`,
        [input.gatewayId, normalizedUtr, nowIso, fundReq.id]
      );
      await tx.execute(
        `UPDATE payment_orders SET verification_status = 'FAILED', gateway_transaction_id = $1, bank_utr = $2, updated_at = $3 WHERE order_id = $4`,
        [input.gatewayId, normalizedUtr, nowIso, fundReq.order_id]
      );
      await tx.execute(
        `UPDATE payments SET status = 'FAILED', provider_reference = $1, updated_at = $2 WHERE payment_id = $3`,
        [normalizedUtr, nowIso, fundReq.payment_id]
      );
      await tx.execute(
        `UPDATE wallet_balances
         SET pending_balance = CASE WHEN pending_balance >= $1 THEN pending_balance - $1 ELSE 0 END,
             updated_at = $2
         WHERE user_id = $3`,
        [Number(fundReq.amount), nowIso, fundReq.user_id]
      );
    });
    emitLiveDbChange({
      type: 'FUND_UPDATED',
      entity: 'FundRequest',
      entityId: fundReq.order_id,
      summary: `Fund request ${fundReq.order_id} marked FAILED`,
    });
    const updated = await db.queryOne<any>('SELECT * FROM fund_requests WHERE id = $1', [fundReq.id]);
    return { idempotent: false, credited: false, status: 'FAILED', fundRequest: formatFundRequestRow(updated) };
  }

  // 8. Verified PAID Settlement -> Atomic DB transaction (mark PAID + record transaction + credit wallet + ledger)
  let queuedWebhookIds: string[] = [];

  await db.transaction(async (tx) => {
    const emailRow = await tx.queryOne<any>(
      `SELECT * FROM payment_emails WHERE utr = $1 ORDER BY created_at DESC LIMIT 1`,
      [normalizedUtr]
    );

    const famappTxnId = input.famappTxnId || emailRow?.famapp_transaction_id || null;
    const payerName = input.payerName || emailRow?.sender_name || null;
    const receiverName = input.receiverName || emailRow?.receiver_name || null;
    const receivingAcc = input.receivingAccount || configuredUpi || null;

    await tx.execute(
      `INSERT INTO payment_provider_events (
        id, event_id, merchant_id, order_id, gateway_id, bank_utr, amount, currency,
        receiving_account, event_type, signature_valid, event_timestamp, status, raw_payload, processed_at, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        uuidv7(),
        input.eventId,
        merchantId,
        fundReq.order_id,
        input.gatewayId,
        normalizedUtr,
        Number(input.amount),
        input.currency,
        receivingAcc,
        'payment.paid',
        true,
        input.eventTimestampIso,
        'PROCESSED',
        input.rawPayload,
        nowIso,
        nowIso,
      ]
    );

    const existingMap = await tx.queryOne<any>('SELECT id FROM payment_mappings WHERE order_id = $1', [
      fundReq.order_id,
    ]);
    if (existingMap) {
      await tx.execute(
        `UPDATE payment_mappings SET gateway_id = $1, bank_utr = $2, receiving_account = $3, status = 'PAID', updated_at = $4 WHERE id = $5`,
        [input.gatewayId, normalizedUtr, receivingAcc, nowIso, existingMap.id]
      );
    } else {
      await tx.execute(
        `INSERT INTO payment_mappings (
          id, merchant_id, order_id, gateway_id, bank_utr, receiving_account, amount, status, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          uuidv7(),
          merchantId,
          fundReq.order_id,
          input.gatewayId,
          normalizedUtr,
          receivingAcc,
          Number(fundReq.amount),
          'PAID',
          nowIso,
          nowIso,
        ]
      );
    }

    await tx.execute(
      `INSERT INTO transactions (
        id, order_id, fund_request_id, user_id, merchant_id, amount, currency,
        gateway_txn_id, famapp_txn_id, utr, payer_name, receiver_name, receiving_account,
        status, credited_at, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        uuidv7(),
        fundReq.order_id,
        fundReq.id,
        fundReq.user_id,
        merchantId,
        Number(fundReq.amount),
        fundReq.currency,
        input.gatewayId,
        famappTxnId,
        normalizedUtr,
        payerName,
        receiverName,
        receivingAcc,
        'PAID',
        nowIso,
        nowIso,
      ]
    );

    await tx.execute(
      `UPDATE fund_requests
       SET status = 'PAID', gateway_txn_id = $1, bank_utr = $2,
           verification_note = $3, paid_at = $4, updated_at = $5
       WHERE id = $6`,
      [
        input.gatewayId,
        normalizedUtr,
        `Verified via ${input.source} (UTR ${normalizedUtr})`,
        nowIso,
        nowIso,
        fundReq.id,
      ]
    );

    await tx.execute(
      `UPDATE payment_orders
       SET verification_status = 'PAID', gateway_transaction_id = $1, bank_utr = $2,
           payment_timestamp = $3, updated_at = $4
       WHERE order_id = $5`,
      [input.gatewayId, normalizedUtr, input.paymentTimestamp || nowIso, nowIso, fundReq.order_id]
    );

    const paymentRow = await tx.queryOne<any>('SELECT * FROM payments WHERE payment_id = $1', [fundReq.payment_id]);
    if (paymentRow) {
      await tx.execute(
        `UPDATE payments
         SET status = 'PAID', provider_reference = $1, paid_at = $2,
             reconciliation_state = 'PAYMENT_SUCCESSFUL', updated_at = $3
         WHERE id = $4`,
        [normalizedUtr, nowIso, nowIso, paymentRow.id]
      );
      await tx.execute(
        `UPDATE payment_attempts
         SET payment_status = CASE
               WHEN UPPER(transaction_reference) = UPPER($1) THEN 'PAID'
               WHEN payment_status IN ('ACTIVE', 'EXPIRED', 'DETECTED') THEN 'SUPERSEDED'
               ELSE payment_status
             END,
             matched_utr = CASE WHEN UPPER(transaction_reference) = UPPER($1) THEN $2 ELSE matched_utr END,
             verified_at = CASE WHEN UPPER(transaction_reference) = UPPER($1) THEN $3 ELSE verified_at END,
             updated_at = $3
         WHERE payment_id = $4`,
        [fundReq.transaction_ref, normalizedUtr, nowIso, paymentRow.id]
      );
      queuedWebhookIds = await enqueueWebhookEventTx(tx, {
        merchantId,
        paymentDbId: paymentRow.id,
        eventType: 'payment.paid',
        data: {
          order_id: fundReq.order_id,
          payment_id: fundReq.payment_id,
          gateway_id: input.gatewayId,
          bank_utr: normalizedUtr,
          amount: Number(fundReq.amount),
          currency: fundReq.currency,
          status: 'PAID',
        },
      });
    }

    if (emailRow) {
      await tx.execute(
        `UPDATE payment_emails SET verification_status = 'VERIFIED' WHERE utr = $1`,
        [normalizedUtr]
      );
    }

    let wallet = await tx.queryOne<any>('SELECT * FROM wallet_balances WHERE user_id = $1', [fundReq.user_id]);
    if (!wallet) {
      await tx.execute(
        `INSERT INTO wallet_balances (id, user_id, available_balance, pending_balance, total_credited, currency, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [uuidv7(), fundReq.user_id, 0, 0, 0, fundReq.currency, nowIso]
      );
      wallet = await tx.queryOne<any>('SELECT * FROM wallet_balances WHERE user_id = $1', [fundReq.user_id]);
    }

    const beforeBal = Number(wallet.available_balance ?? 0);
    const creditAmt = Number(fundReq.amount);
    const afterBal = Number((beforeBal + creditAmt).toFixed(2));
    const nextPending = Math.max(0, Number((Number(wallet.pending_balance ?? 0) - creditAmt).toFixed(2)));
    const nextCredited = Number((Number(wallet.total_credited ?? 0) + creditAmt).toFixed(2));

    await tx.execute(
      `UPDATE wallet_balances
       SET available_balance = $1, pending_balance = $2, total_credited = $3, updated_at = $4
       WHERE user_id = $5`,
      [afterBal, nextPending, nextCredited, nowIso, fundReq.user_id]
    );

    await tx.execute(
      `INSERT INTO wallet_ledger (
        id, user_id, fund_request_id, order_id, entry_type, amount,
        balance_before, balance_after, utr, idempotency_key, note, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        uuidv7(),
        fundReq.user_id,
        fundReq.id,
        fundReq.order_id,
        'CREDIT',
        creditAmt,
        beforeBal,
        afterBal,
        normalizedUtr,
        `fund_credit:${fundReq.order_id}:${normalizedUtr}`,
        `Automatic UTR match credit (${input.gatewayId})`,
        nowIso,
      ]
    );

    await appendAuditLog(
      {
        merchantId,
        userId: fundReq.user_id,
        category: 'PAYMENT_EVENTS',
        severity: 'INFO',
        action: 'FUND_CREDITED_VIA_UTR_MATCH',
        entityType: 'FundRequest',
        entityId: fundReq.order_id,
        ipAddress: input.ipAddress ?? null,
        details: {
          orderId: fundReq.order_id,
          gatewayId: input.gatewayId,
          utr: normalizedUtr,
          amount: creditAmt,
          balanceBefore: beforeBal,
          balanceAfter: afterBal,
          emailCorrelated: Boolean(emailRow),
        },
      },
      tx
    );
  });

  for (const wid of queuedWebhookIds) {
    deliverWebhookEventById(wid).catch(() => {});
  }

  emitLiveDbChange({
    type: 'FUND_UPDATED',
    entity: 'FundRequest',
    entityId: fundReq.order_id,
    summary: `₹${Number(fundReq.amount).toFixed(2)} credited to wallet (${fundReq.order_id} • UTR ${normalizedUtr})`,
  });

  const updatedFund = await db.queryOne<any>('SELECT * FROM fund_requests WHERE id = $1', [fundReq.id]);
  const updatedWallet = await db.queryOne<any>('SELECT * FROM wallet_balances WHERE user_id = $1', [fundReq.user_id]);

  return {
    idempotent: false,
    credited: true,
    status: 'PAID',
    fundRequest: formatFundRequestRow(updatedFund),
    walletBalance: updatedWallet ? Number(updatedWallet.available_balance) : null,
  };
}

export async function processFundRefund(input: {
  orderId: string;
  refundId: string;
  reason: string;
  amount?: number;
  actorUserId?: string | null;
  ipAddress?: string | null;
}) {
  const db = getDb();
  const merchantId = await getPrimaryMerchantId();
  const fundReq = await db.queryOne<any>('SELECT * FROM fund_requests WHERE order_id = $1', [input.orderId.trim()]);
  if (!fundReq) {
    throw Object.assign(new Error('Fund order not found'), { statusCode: 404 });
  }
  if (fundReq.status === 'REFUNDED') {
    return {
      idempotent: true,
      fundRequest: formatFundRequestRow(fundReq),
    };
  }
  if (fundReq.status !== 'PAID') {
    throw Object.assign(new Error(`Only PAID orders can be refunded (current status: ${fundReq.status})`), {
      statusCode: 400,
    });
  }

  const refundAmount = input.amount !== undefined ? Number(input.amount) : Number(fundReq.amount);
  if (!amountsEqual(refundAmount, Number(fundReq.amount))) {
    throw Object.assign(
      new Error(`Partial refunds not permitted; refund amount must equal ${fundReq.currency} ${fundReq.amount}`),
      { statusCode: 400 }
    );
  }

  const nowIso = new Date().toISOString();

  await db.transaction(async (tx) => {
    const wallet = await tx.queryOne<any>('SELECT * FROM wallet_balances WHERE user_id = $1', [fundReq.user_id]);
    const beforeBal = Number(wallet?.available_balance ?? 0);
    const afterBal = Math.max(0, Number((beforeBal - refundAmount).toFixed(2)));

    await tx.execute(
      `UPDATE fund_requests SET status = 'REFUNDED', verification_note = $1, updated_at = $2 WHERE id = $3`,
      [input.reason, nowIso, fundReq.id]
    );
    await tx.execute(
      `UPDATE payment_orders SET verification_status = 'REFUNDED', updated_at = $1 WHERE order_id = $2`,
      [nowIso, fundReq.order_id]
    );
    await tx.execute(
      `UPDATE payments SET status = 'REFUNDED', updated_at = $1 WHERE order_id = $2`,
      [nowIso, fundReq.order_id]
    );
    await tx.execute(
      `UPDATE transactions SET status = 'REFUNDED' WHERE order_id = $1`,
      [fundReq.order_id]
    );

    if (wallet) {
      await tx.execute(
        `UPDATE wallet_balances SET available_balance = $1, updated_at = $2 WHERE user_id = $3`,
        [afterBal, nowIso, fundReq.user_id]
      );
    }

    await tx.execute(
      `INSERT INTO wallet_ledger (
        id, user_id, fund_request_id, order_id, entry_type, amount,
        balance_before, balance_after, utr, idempotency_key, note, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        uuidv7(),
        fundReq.user_id,
        fundReq.id,
        fundReq.order_id,
        'REFUND',
        refundAmount,
        beforeBal,
        afterBal,
        fundReq.bank_utr ?? null,
        `fund_refund:${fundReq.order_id}:${input.refundId}`,
        input.reason,
        nowIso,
      ]
    );

    await appendAuditLog(
      {
        merchantId,
        userId: input.actorUserId ?? fundReq.user_id,
        category: 'PAYMENT_EVENTS',
        severity: 'WARNING',
        action: 'FUND_ORDER_REFUNDED',
        entityType: 'FundRequest',
        entityId: fundReq.order_id,
        ipAddress: input.ipAddress ?? null,
        details: {
          refundId: input.refundId,
          amount: refundAmount,
          reason: input.reason,
          balanceBefore: beforeBal,
          balanceAfter: afterBal,
        },
      },
      tx
    );
  });

  emitLiveDbChange({
    type: 'FUND_UPDATED',
    entity: 'FundRequest',
    entityId: fundReq.order_id,
    summary: `Refunded ₹${refundAmount.toFixed(2)} for ${fundReq.order_id}`,
  });

  const updated = await db.queryOne<any>('SELECT * FROM fund_requests WHERE id = $1', [fundReq.id]);
  return {
    idempotent: false,
    fundRequest: formatFundRequestRow(updated),
  };
}

export function formatFundRequestRow(row: any) {
  return {
    id: row.id,
    request_id: row.request_id,
    order_id: row.order_id,
    user_id: row.user_id,
    payment_id: row.payment_id,
    transaction_ref: row.transaction_ref,
    amount: Number(row.amount),
    currency: row.currency,
    status: row.status,
    qr_payload: row.qr_payload,
    gateway_txn_id: row.gateway_txn_id ?? null,
    bank_utr: row.bank_utr ?? null,
    verification_note: row.verification_note ?? null,
    expires_at: row.expires_at,
    paid_at: row.paid_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
