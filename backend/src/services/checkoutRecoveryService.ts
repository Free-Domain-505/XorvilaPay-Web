import { getDb, type DbClient } from '../database/db.ts';
import { generateTransactionRef, uuidv7 } from '../utils/uuidv7.ts';
import { buildQrPayload, buildUpiAppDeepLink, generatePaymentQr } from './qrService.ts';
import { getDecryptedMerchantUpiId, getSafeSettings } from './settingsService.ts';
import { appendAuditLog } from './auditService.ts';
import { emitLiveDbChange } from './liveSyncService.ts';
import { amountsEqual } from './reconciliationLogic.ts';

export const MAX_CHECKOUT_QR_RETRIES = 3;

export type CheckoutRecoveryStatus =
  | 'PAYMENT_SUCCESSFUL'
  | 'PAYMENT_DETECTED'
  | 'VERIFICATION_IN_PROGRESS'
  | 'PAYMENT_NEEDS_INVESTIGATION'
  | 'NO_PAYMENT_RECEIVED';

export interface PaymentAttemptDto {
  id: string;
  attempt_number: number;
  transaction_reference: string;
  payment_status: string;
  retry_created_at: string;
  expires_at: string;
  matched_utr: string | null;
  verified_at: string | null;
}

export interface CheckoutRecoveryReport {
  recovery_status: CheckoutRecoveryStatus;
  headline: string;
  message: string;
  checked_at: string;
  payment_session_id: string;
  original_order_id: string;
  retry_count: number;
  max_retries: number;
  retries_remaining: number;
  can_regenerate: boolean;
  matched_attempt_number: number | null;
  duplicate_charge_detected: boolean;
  attempts: PaymentAttemptDto[];
}

export function formatAttemptRow(row: any): PaymentAttemptDto {
  return {
    id: row.id,
    attempt_number: Number(row.attempt_number ?? 0),
    transaction_reference: row.transaction_reference,
    payment_status: row.payment_status,
    retry_created_at: row.retry_created_at,
    expires_at: row.expires_at,
    matched_utr: row.matched_utr ?? null,
    verified_at: row.verified_at ?? null,
  };
}

/**
 * Ensures Attempt 0 exists for a payment row (idempotent backfill for older rows).
 */
export async function ensureInitialAttemptTx(tx: DbClient, payment: any): Promise<void> {
  const existing = await tx.queryOne<any>(
    `SELECT id FROM payment_attempts WHERE payment_id = $1 AND attempt_number = 0`,
    [payment.id]
  );
  if (existing) return;

  const nowIso = payment.created_at || new Date().toISOString();
  const initialStatus =
    payment.status === 'PAID'
      ? 'PAID'
      : payment.status === 'EXPIRED'
      ? 'EXPIRED'
      : payment.status === 'REVIEW_REQUIRED' || payment.status === 'MANUAL_REVIEW'
      ? 'NEEDS_INVESTIGATION'
      : 'ACTIVE';

  try {
    await tx.execute(
      `INSERT INTO payment_attempts (
        id, payment_id, payment_session_id, original_order_id, merchant_id,
        attempt_number, transaction_reference, idempotency_key, qr_payload,
        expires_at, retry_created_at, payment_status, matched_utr, verified_at, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        uuidv7(),
        payment.id,
        payment.payment_session_id || payment.payment_id,
        payment.order_id,
        payment.merchant_id,
        0,
        payment.transaction_ref,
        null,
        payment.qr_payload ?? null,
        payment.expires_at,
        nowIso,
        initialStatus,
        payment.provider_reference ?? null,
        payment.paid_at ?? null,
        nowIso,
        nowIso,
      ]
    );
  } catch {
    // Ignore concurrent unique insertion if already created
  }
}

export async function listPaymentAttempts(paymentDbId: string): Promise<PaymentAttemptDto[]> {
  const db = getDb();
  const rows = await db.query<any>(
    `SELECT * FROM payment_attempts WHERE payment_id = $1 ORDER BY attempt_number ASC`,
    [paymentDbId]
  );
  return rows.map(formatAttemptRow);
}

/**
 * Builds UPI launch targets (Android package intent + iOS/native deep links) without exposing raw VPA labels in UI cards.
 * Note: The underlying NPCI URI retains `pa=` internally so native UPI apps display the genuine beneficiary.
 */
export function buildCheckoutUpiLaunchTargets(params: {
  merchantUpiId: string;
  merchantName: string;
  amount: number;
  currency: string;
  transactionRef: string;
  description?: string;
}) {
  const generic = buildUpiAppDeepLink(params);
  const phonepe = buildUpiAppDeepLink(params, 'phonepe');
  const gpay = buildUpiAppDeepLink(params, 'gpay');
  const paytm = buildUpiAppDeepLink(params, 'paytm');
  const bhim = buildUpiAppDeepLink(params, 'bhim');

  const queryIdx = generic.indexOf('?');
  const npciQuery = queryIdx >= 0 ? generic.slice(queryIdx + 1) : '';

  return {
    generic,
    phonepe,
    gpay,
    paytm,
    bhim,
    android_intents: {
      generic,
      phonepe: `intent://pay?${npciQuery}#Intent;scheme=upi;package=com.phonepe.app;end`,
      gpay: `intent://pay?${npciQuery}#Intent;scheme=upi;package=com.google.android.apps.nbu.paisa.user;end`,
      paytm: `intent://pay?${npciQuery}#Intent;scheme=upi;package=net.one97.paytm;end`,
      bhim: `intent://pay?${npciQuery}#Intent;scheme=upi;package=in.org.npci.upiapp;end`,
    },
  };
}

/**
 * Real backend-backed QR regeneration with atomic concurrency & idempotency protection.
 * Allows maximum 3 regenerations (Attempt 0 + Retry 1..3 = 4 total QRs max).
 * Preserves all prior attempts in `payment_attempts` so late payments on earlier QRs can still reconcile.
 */
export async function regenerateCheckoutQr(input: {
  paymentId: string;
  idempotencyKey?: string | null;
  publicBaseUrl?: string;
  ipAddress?: string | null;
}) {
  const db = getDb();
  const cleanIdem = input.idempotencyKey?.trim() || null;

  const result = await db.transaction(async (tx) => {
    const payment = await tx.queryOne<any>('SELECT * FROM payments WHERE payment_id = $1', [input.paymentId]);
    if (!payment) {
      throw Object.assign(new Error('Checkout session not found'), { statusCode: 404, code: 'NOT_FOUND' });
    }

    await ensureInitialAttemptTx(tx, payment);

    // Idempotent replay protection for double-clicks / transient network retries
    if (cleanIdem) {
      const replayedAttempt = await tx.queryOne<any>(
        `SELECT * FROM payment_attempts WHERE payment_id = $1 AND idempotency_key = $2`,
        [payment.id, cleanIdem]
      );
      if (replayedAttempt) {
        const allAttempts = await tx.query<any>(
          `SELECT * FROM payment_attempts WHERE payment_id = $1 ORDER BY attempt_number ASC`,
          [payment.id]
        );
        return {
          replayed: true,
          payment,
          attempt: replayedAttempt,
          attempts: allAttempts.map(formatAttemptRow),
        };
      }
    }

    if (payment.status === 'PAID') {
      throw Object.assign(new Error('Payment is already verified and completed.'), {
        statusCode: 409,
        code: 'ALREADY_PAID',
      });
    }
    if (payment.status === 'CANCELLED' || payment.status === 'FAILED' || payment.status === 'REFUNDED') {
      throw Object.assign(new Error(`Cannot regenerate QR for a ${payment.status} payment session.`), {
        statusCode: 400,
        code: 'INVALID_STATUS',
      });
    }

    // Check if an authoritative settlement or transaction already exists for this order_id
    const existingTxn = await tx.queryOne<any>('SELECT * FROM transactions WHERE order_id = $1 LIMIT 1', [
      payment.order_id,
    ]);
    if (existingTxn) {
      throw Object.assign(new Error('A verified transaction already exists for this order.'), {
        statusCode: 409,
        code: 'ALREADY_PAID',
      });
    }

    const maxRetries = Math.max(1, Number(payment.max_retries ?? MAX_CHECKOUT_QR_RETRIES));
    const currentRetryCount = Number(payment.retry_count ?? 0);

    if (currentRetryCount >= maxRetries) {
      throw Object.assign(
        new Error('Maximum 3 QR regenerations reached. Use payment status recovery or start a new payment.'),
        { statusCode: 429, code: 'MAX_RETRIES_EXCEEDED' }
      );
    }

    const settings = await getSafeSettings(payment.merchant_id);
    const decryptedUpi = (await getDecryptedMerchantUpiId(payment.merchant_id)) || '7667021900@fam';
    const expirySeconds =
      settings.payment.payment_expiry_duration || settings.merchant.default_payment_expiry || 900;

    const nowIso = new Date().toISOString();
    const newExpiresAt = new Date(Date.now() + expirySeconds * 1000).toISOString();
    const nextAttemptNum = currentRetryCount + 1;
    const newTransactionRef = generateTransactionRef(settings.payment.transaction_reference_prefix);
    const newQrPayload = buildQrPayload({
      paymentId: payment.payment_id,
      transactionRef: newTransactionRef,
      amount: Number(payment.amount),
      currency: payment.currency,
      merchantDisplayName: settings.merchant.display_name,
      environment: payment.environment === 'LIVE' ? 'LIVE' : 'SANDBOX',
      hideUpiId: false,
      merchantUpiId: decryptedUpi,
      description: payment.description,
      publicBaseUrl: input.publicBaseUrl,
    });

    // Supersede currently active attempts without deleting them so late payments still match
    await tx.execute(
      `UPDATE payment_attempts
       SET payment_status = CASE WHEN payment_status = 'ACTIVE' THEN 'SUPERSEDED' ELSE payment_status END,
           updated_at = $1
       WHERE payment_id = $2`,
      [nowIso, payment.id]
    );

    const attemptId = uuidv7();
    await tx.execute(
      `INSERT INTO payment_attempts (
        id, payment_id, payment_session_id, original_order_id, merchant_id,
        attempt_number, transaction_reference, idempotency_key, qr_payload,
        expires_at, retry_created_at, payment_status, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        attemptId,
        payment.id,
        payment.payment_session_id || payment.payment_id,
        payment.order_id,
        payment.merchant_id,
        nextAttemptNum,
        newTransactionRef,
        cleanIdem,
        newQrPayload,
        newExpiresAt,
        nowIso,
        'ACTIVE',
        nowIso,
        nowIso,
      ]
    );

    await tx.execute(
      `UPDATE payments
       SET status = 'PENDING',
           transaction_ref = $1,
           qr_payload = $2,
           expires_at = $3,
           retry_count = $4,
           max_retries = $5,
           payment_session_id = COALESCE(payment_session_id, payment_id),
           reconciliation_state = NULL,
           updated_at = $6
       WHERE id = $7`,
      [newTransactionRef, newQrPayload, newExpiresAt, nextAttemptNum, maxRetries, nowIso, payment.id]
    );

    // Keep linked fund_requests / payment_orders synchronized when present
    const linkedFund = await tx.queryOne<any>('SELECT * FROM fund_requests WHERE payment_id = $1', [payment.payment_id]);
    if (linkedFund && linkedFund.status !== 'PAID') {
      const wasExpired = linkedFund.status === 'EXPIRED';
      await tx.execute(
        `UPDATE fund_requests
         SET status = 'PENDING', transaction_ref = $1, qr_payload = $2, expires_at = $3, updated_at = $4
         WHERE id = $5`,
        [newTransactionRef, newQrPayload, newExpiresAt, nowIso, linkedFund.id]
      );
      await tx.execute(
        `UPDATE payment_orders
         SET verification_status = 'PENDING', upi_reference = $1, updated_at = $2
         WHERE order_id = $3`,
        [newTransactionRef, nowIso, linkedFund.order_id]
      );
      if (wasExpired) {
        await tx.execute(
          `UPDATE wallet_balances SET pending_balance = pending_balance + $1, updated_at = $2 WHERE user_id = $3`,
          [Number(linkedFund.amount), nowIso, linkedFund.user_id]
        );
      }
    }

    await appendAuditLog(
      {
        merchantId: payment.merchant_id,
        category: 'PAYMENT_EVENTS',
        severity: 'INFO',
        action: 'CHECKOUT_QR_REGENERATED',
        entityType: 'Payment',
        entityId: payment.payment_id,
        ipAddress: input.ipAddress ?? null,
        details: {
          order_id: payment.order_id,
          attempt_number: nextAttemptNum,
          max_retries: maxRetries,
          previous_transaction_ref: payment.transaction_ref,
          new_transaction_ref: newTransactionRef,
          expires_at: newExpiresAt,
        },
      },
      tx
    );

    const updatedPayment = await tx.queryOne<any>('SELECT * FROM payments WHERE id = $1', [payment.id]);
    const attemptRow = await tx.queryOne<any>('SELECT * FROM payment_attempts WHERE id = $1', [attemptId]);
    const allAttempts = await tx.query<any>(
      `SELECT * FROM payment_attempts WHERE payment_id = $1 ORDER BY attempt_number ASC`,
      [payment.id]
    );

    return {
      replayed: false,
      payment: updatedPayment,
      attempt: attemptRow,
      attempts: allAttempts.map(formatAttemptRow),
    };
  });

  const settings = await getSafeSettings(result.payment.merchant_id);
  const decryptedUpi = (await getDecryptedMerchantUpiId(result.payment.merchant_id)) || '7667021900@fam';
  const qr = await generatePaymentQr({
    paymentId: result.payment.payment_id,
    transactionRef: result.payment.transaction_ref,
    amount: Number(result.payment.amount),
    currency: result.payment.currency,
    merchantDisplayName: settings.merchant.display_name,
    environment: result.payment.environment === 'LIVE' ? 'LIVE' : 'SANDBOX',
    hideUpiId: false,
    merchantUpiId: decryptedUpi,
    description: result.payment.description,
    publicBaseUrl: input.publicBaseUrl,
  });

  emitLiveDbChange({
    type: 'PAYMENT_UPDATED',
    entity: 'Payment',
    entityId: result.payment.payment_id,
    summary: `QR regenerated (${result.payment.retry_count}/${result.payment.max_retries}) for ${result.payment.order_id}`,
  });

  return {
    ...result,
    qr,
  };
}

/**
 * Performs comprehensive reconciliation across the parent payment session and ALL prior QR attempts
 * whenever a QR expires or the customer triggers a recovery check.
 * Never claims "No money was deducted" blindly before inspecting observations, emails, mappings, and transactions.
 */
export async function reconcileCheckoutSession(input: {
  paymentId: string;
  ipAddress?: string | null;
}): Promise<{ payment: any; recovery: CheckoutRecoveryReport }> {
  const db = getDb();
  const nowIso = new Date().toISOString();

  return db.transaction(async (tx) => {
    const payment = await tx.queryOne<any>('SELECT * FROM payments WHERE payment_id = $1', [input.paymentId]);
    if (!payment) {
      throw Object.assign(new Error('Checkout session not found'), { statusCode: 404 });
    }

    await ensureInitialAttemptTx(tx, payment);

    const attemptRows = await tx.query<any>(
      `SELECT * FROM payment_attempts WHERE payment_id = $1 ORDER BY attempt_number ASC`,
      [payment.id]
    );
    const attemptRefs = attemptRows.map((a) => a.transaction_reference);

    const [linkedObs, unlinkedObs, txnRow, fundRow, mappingRow, dupAuditRows] = await Promise.all([
      tx.query<any>(
        `SELECT * FROM payment_observations WHERE payment_id = $1 ORDER BY created_at DESC`,
        [payment.id]
      ),
      tx.query<any>(
        `SELECT * FROM payment_observations WHERE merchant_id = $1 AND payment_id IS NULL ORDER BY created_at DESC LIMIT 100`,
        [payment.merchant_id]
      ),
      tx.queryOne<any>(`SELECT * FROM transactions WHERE order_id = $1 LIMIT 1`, [payment.order_id]),
      tx.queryOne<any>(`SELECT * FROM fund_requests WHERE order_id = $1 OR payment_id = $2 LIMIT 1`, [
        payment.order_id,
        payment.payment_id,
      ]),
      tx.queryOne<any>(`SELECT * FROM payment_mappings WHERE order_id = $1 LIMIT 1`, [payment.order_id]),
      tx.query<any>(
        `SELECT id FROM audit_logs WHERE merchant_id = $1 AND action IN ('DUPLICATE_UTR_ATTEMPT', 'DUPLICATE_ATTEMPT_CHARGE_DETECTED') AND entity_id IN ($2, $3)`,
        [payment.merchant_id, payment.payment_id, payment.order_id]
      ),
    ]);

    // Scan unlinked observations that match ANY QR attempt reference or attached customer UTR
    const matchedLateObs: any[] = [];
    for (const obs of unlinkedObs) {
      const obsRef = (obs.extracted_reference || '').trim().toUpperCase();
      const obsUtr = (obs.extracted_utr || '').trim().toUpperCase();
      const refMatch =
        obsRef &&
        (obsRef === payment.order_id.toUpperCase() ||
          obsRef === payment.payment_id.toUpperCase() ||
          attemptRefs.some((r) => r.toUpperCase() === obsRef));
      const utrMatch =
        obsUtr &&
        ((payment.unverified_customer_utr && payment.unverified_customer_utr.toUpperCase() === obsUtr) ||
          (mappingRow?.bank_utr && mappingRow.bank_utr.toUpperCase() === obsUtr));

      if (refMatch || utrMatch) {
        matchedLateObs.push(obs);
        const amountOk =
          obs.extracted_amount !== null && amountsEqual(Number(payment.amount), Number(obs.extracted_amount));
        const nextObsStatus = amountOk ? 'OBSERVED' : 'REVIEW_REQUIRED';
        await tx.execute(
          `UPDATE payment_observations SET payment_id = $1, verification_status = $2, matched_at = $3 WHERE id = $4`,
          [payment.id, nextObsStatus, nowIso, obs.id]
        );
        if (obsRef) {
          await tx.execute(
            `UPDATE payment_attempts
             SET payment_status = CASE WHEN payment_status IN ('ACTIVE','SUPERSEDED','EXPIRED') THEN 'DETECTED' ELSE payment_status END,
                 matched_utr = COALESCE(matched_utr, $1),
                 updated_at = $2
             WHERE payment_id = $3 AND UPPER(transaction_reference) = $4`,
            [obs.extracted_utr ?? null, nowIso, payment.id, obsRef]
          );
        }
      }
    }

    const allObs = [...linkedObs, ...matchedLateObs];
    const refreshedAttempts = await tx.query<any>(
      `SELECT * FROM payment_attempts WHERE payment_id = $1 ORDER BY attempt_number ASC`,
      [payment.id]
    );

    const retryCount = Number(payment.retry_count ?? 0);
    const maxRetries = Math.max(1, Number(payment.max_retries ?? MAX_CHECKOUT_QR_RETRIES));
    const retriesRemaining = Math.max(0, maxRetries - retryCount);

    const duplicateFlaggedAttempt = refreshedAttempts.some((a) => a.payment_status === 'DUPLICATE_FLAGGED');
    const duplicateChargeDetected =
      duplicateFlaggedAttempt ||
      dupAuditRows.length > 0 ||
      payment.reconciliation_state === 'PAYMENT_NEEDS_INVESTIGATION';

    let recoveryStatus: CheckoutRecoveryStatus = 'NO_PAYMENT_RECEIVED';
    let headline = 'No payment received yet';
    let message =
      retriesRemaining > 0
        ? 'We checked all QR attempts for this order and found no incoming bank notification yet. You can safely generate a new QR code.'
        : 'All QR retry attempts have been exhausted and no confirmed bank settlement has arrived yet. Use "Check Payment Status" if you recently paid.';
    let matchedAttemptNum: number | null = null;

    if (payment.status === 'PAID' || txnRow) {
      recoveryStatus = 'PAYMENT_SUCCESSFUL';
      headline = 'Payment Successful';
      message = 'Your payment was verified and securely settled.';
      const paidAttempt = refreshedAttempts.find((a) => a.payment_status === 'PAID');
      matchedAttemptNum = paidAttempt ? Number(paidAttempt.attempt_number) : retryCount;
    } else if (
      duplicateChargeDetected ||
      payment.status === 'REVIEW_REQUIRED' ||
      payment.status === 'MANUAL_REVIEW' ||
      fundRow?.status === 'MANUAL_REVIEW' ||
      allObs.some((o) => o.verification_status === 'REVIEW_REQUIRED' || o.verification_status === 'DUPLICATE_FLAGGED')
    ) {
      recoveryStatus = 'PAYMENT_NEEDS_INVESTIGATION';
      headline = 'Payment Needs Investigation';
      message =
        'A payment signal or duplicate reference was detected that requires reconciliation review. Do not pay again until verification completes.';
    } else if (
      payment.status === 'VERIFYING' ||
      mappingRow?.status === 'VERIFYING' ||
      fundRow?.status === 'VERIFYING'
    ) {
      recoveryStatus = 'VERIFICATION_IN_PROGRESS';
      headline = 'Verification in Progress';
      message = 'Your payment reference is currently being reconciled with bank confirmation records.';
    } else if (
      payment.status === 'OBSERVED' ||
      fundRow?.status === 'PAYMENT_DETECTED' ||
      allObs.some((o) => o.source === 'FAMPAY_EMAIL' && o.verification_status === 'OBSERVED')
    ) {
      recoveryStatus = 'PAYMENT_DETECTED';
      headline = 'Payment Detected — Finalizing Verification';
      message =
        'We detected an incoming payment notification matching this order. Waiting for final bank/provider confirmation.';
      const detectedAttempt = refreshedAttempts.find((a) => a.payment_status === 'DETECTED');
      matchedAttemptNum = detectedAttempt ? Number(detectedAttempt.attempt_number) : null;
    } else {
      // Transition expired active attempts / pending payment cleanly if past expiry
      const isPastExpiry = new Date(payment.expires_at).getTime() <= Date.now();
      if (isPastExpiry && payment.status === 'PENDING') {
        await tx.execute(
          `UPDATE payments SET status = 'EXPIRED', reconciliation_state = 'NO_PAYMENT_RECEIVED', updated_at = $1 WHERE id = $2 AND status = 'PENDING'`,
          [nowIso, payment.id]
        );
        await tx.execute(
          `UPDATE payment_attempts SET payment_status = 'EXPIRED', updated_at = $1 WHERE payment_id = $2 AND payment_status = 'ACTIVE'`,
          [nowIso, payment.id]
        );
        if (fundRow && ['CREATED', 'PENDING', 'PAYMENT_DETECTED'].includes(fundRow.status)) {
          await tx.execute(
            `UPDATE fund_requests SET status = 'EXPIRED', updated_at = $1 WHERE id = $2`,
            [nowIso, fundRow.id]
          );
          await tx.execute(
            `UPDATE payment_orders SET verification_status = 'EXPIRED', updated_at = $1 WHERE order_id = $2`,
            [nowIso, fundRow.order_id]
          );
          await tx.execute(
            `UPDATE wallet_balances SET pending_balance = CASE WHEN pending_balance >= $1 THEN pending_balance - $1 ELSE 0 END, updated_at = $2 WHERE user_id = $3`,
            [Number(fundRow.amount), nowIso, fundRow.user_id]
          );
        }
      } else if (payment.status === 'PENDING' && payment.unverified_customer_utr) {
        recoveryStatus = 'VERIFICATION_IN_PROGRESS';
        headline = 'Verification in Progress';
        message = 'Your submitted UTR reference is recorded and awaiting incoming bank alert matching.';
      }
    }

    // Also update payment reconciliation_state when non-PAID
    if (payment.status !== 'PAID' && recoveryStatus !== 'NO_PAYMENT_RECEIVED') {
      await tx.execute(
        `UPDATE payments SET reconciliation_state = $1, updated_at = $2 WHERE id = $3`,
        [recoveryStatus, nowIso, payment.id]
      );
    }

    const finalPayment = await tx.queryOne<any>('SELECT * FROM payments WHERE id = $1', [payment.id]);
    const finalAttempts = await tx.query<any>(
      `SELECT * FROM payment_attempts WHERE payment_id = $1 ORDER BY attempt_number ASC`,
      [payment.id]
    );

    const canRegenerate =
      retriesRemaining > 0 &&
      recoveryStatus === 'NO_PAYMENT_RECEIVED' &&
      !['PAID', 'CANCELLED', 'FAILED', 'REFUNDED'].includes(finalPayment.status);

    return {
      payment: finalPayment,
      recovery: {
        recovery_status: recoveryStatus,
        headline,
        message,
        checked_at: nowIso,
        payment_session_id: finalPayment.payment_session_id || finalPayment.payment_id,
        original_order_id: finalPayment.order_id,
        retry_count: retryCount,
        max_retries: maxRetries,
        retries_remaining: retriesRemaining,
        can_regenerate: canRegenerate,
        matched_attempt_number: matchedAttemptNum,
        duplicate_charge_detected: duplicateChargeDetected,
        attempts: finalAttempts.map(formatAttemptRow),
      },
    };
  });
}
