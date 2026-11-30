import { getDb, parseJsonField } from '../database/db.ts';
import { generatePaymentId, generateTransactionRef, uuidv7 } from '../utils/uuidv7.ts';
import { buildQrPayload, generatePaymentQr } from './qrService.ts';
import { getDecryptedMerchantUpiId, getPrimaryMerchantId, getSafeSettings } from './settingsService.ts';
import { deliverWebhookEventById, enqueueWebhookEventTx } from './webhookService.ts';
import { appendAuditLog } from './auditService.ts';
import { parseFamPayEmail, type RawEmailNotification } from './emailParserService.ts';
import {
  type CandidatePayment,
  evaluateObservationAgainstCandidates,
  type PaymentStatusType,
} from './reconciliationLogic.ts';
import {
  evaluatePaymentDetection,
  type DetectionObservationRecord,
  type DetectionPaymentRecord,
  type PaymentDetectionReport,
} from './paymentDetectionEngine.ts';
import { emitLiveDbChange } from './liveSyncService.ts';

export interface CreatePaymentInput {
  amount: number;
  currency: string;
  order_id: string;
  customer_reference?: string;
  description?: string;
  callback_url?: string;
  metadata?: Record<string, unknown>;
  environment?: 'SANDBOX' | 'LIVE';
  expiry_seconds?: number;
  idempotencyKey?: string;
  payLinkId?: string | null;
  actorUserId?: string | null;
  ipAddress?: string | null;
}

export async function createPayment(input: CreatePaymentInput) {
  const db = getDb();
  const merchantId = await getPrimaryMerchantId();
  const settings = await getSafeSettings(merchantId);

  const envMode: 'SANDBOX' | 'LIVE' = input.environment ?? settings.merchant.environment ?? 'SANDBOX';
  if (envMode === 'SANDBOX' && !settings.payment.sandbox_checkout_enabled) {
    throw Object.assign(new Error('Sandbox checkout is currently disabled in Payment Settings'), { statusCode: 403 });
  }
  if (envMode === 'LIVE') {
    throw Object.assign(
      new Error('Live payment processing requires an authorised payment-provider integration. Use SANDBOX mode.'),
      { statusCode: 400 }
    );
  }

  // Enforce configured transaction amount limits
  if (input.amount < settings.payment.min_transaction_amount) {
    throw Object.assign(
      new Error(`Amount must be at least ${input.currency} ${settings.payment.min_transaction_amount}`),
      { statusCode: 400 }
    );
  }
  if (input.amount > settings.payment.max_transaction_amount) {
    throw Object.assign(
      new Error(`Amount exceeds configured limit of ${input.currency} ${settings.payment.max_transaction_amount}`),
      { statusCode: 400 }
    );
  }

  // Idempotency key check
  if (input.idempotencyKey) {
    const existingByIdem = await db.queryOne<any>(
      'SELECT * FROM payments WHERE merchant_id = $1 AND idempotency_key = $2',
      [merchantId, input.idempotencyKey]
    );
    if (existingByIdem) {
      return {
        replayed: true,
        payment: existingByIdem,
        checkout_url: `/checkout/${existingByIdem.payment_id}`,
      };
    }
  }

  // Prevent duplicate order processing in same environment
  const existingOrder = await db.queryOne<any>(
    'SELECT * FROM payments WHERE merchant_id = $1 AND order_id = $2 AND environment = $3',
    [merchantId, input.order_id, envMode]
  );
  if (existingOrder) {
    throw Object.assign(
      new Error(`Order "${input.order_id}" already exists in ${envMode} environment (${existingOrder.payment_id})`),
      { statusCode: 409 }
    );
  }

  const dbId = uuidv7();
  const paymentId = generatePaymentId(envMode);
  const transactionRef = generateTransactionRef(settings.payment.transaction_reference_prefix);
  const expirySeconds =
    input.expiry_seconds || settings.payment.payment_expiry_duration || settings.merchant.default_payment_expiry || 900;
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + expirySeconds * 1000).toISOString();

  const decryptedMerchantUpi = (await getDecryptedMerchantUpiId(merchantId)) || '7667021900@fam';
  const hideUpiId = settings.merchant.hide_upi_id_from_qr === true;

  const qrPayload = settings.payment.qr_generation_enabled
    ? buildQrPayload({
        paymentId,
        transactionRef,
        amount: input.amount,
        currency: input.currency,
        merchantDisplayName: settings.merchant.display_name,
        environment: envMode,
        hideUpiId,
        merchantUpiId: decryptedMerchantUpi,
        description: input.description,
      })
    : null;

  let queuedWebhookIds: string[] = [];

  await db.transaction(async (tx) => {
    await tx.execute(
      `INSERT INTO payments (
        id, payment_id, merchant_id, pay_link_id, order_id, transaction_ref, idempotency_key,
        amount, currency, status, environment, customer_reference, description,
        callback_url, metadata, qr_payload, expires_at, retry_count, max_retries, payment_session_id,
        created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
      [
        dbId,
        paymentId,
        merchantId,
        input.payLinkId ?? null,
        input.order_id,
        transactionRef,
        input.idempotencyKey ?? null,
        Number(input.amount),
        input.currency,
        'PENDING',
        envMode,
        input.customer_reference || null,
        input.description || '',
        input.callback_url || null,
        input.metadata ? JSON.stringify(input.metadata) : null,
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
        dbId,
        paymentId,
        input.order_id,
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

    const createdEvtIds = await enqueueWebhookEventTx(tx, {
      merchantId,
      paymentDbId: dbId,
      eventType: 'payment.created',
      data: {
        payment_id: paymentId,
        order_id: input.order_id,
        transaction_ref: transactionRef,
        amount: Number(input.amount),
        currency: input.currency,
        status: 'PENDING',
        environment: envMode,
        expires_at: expiresAt,
      },
    });

    const pendingEvtIds = await enqueueWebhookEventTx(tx, {
      merchantId,
      paymentDbId: dbId,
      eventType: 'payment.pending',
      data: {
        payment_id: paymentId,
        order_id: input.order_id,
        transaction_ref: transactionRef,
        amount: Number(input.amount),
        currency: input.currency,
        status: 'PENDING',
        environment: envMode,
      },
    });

    queuedWebhookIds = [...createdEvtIds, ...pendingEvtIds];

    await appendAuditLog(
      {
        merchantId,
        userId: input.actorUserId ?? null,
        category: 'PAYMENT_EVENTS',
        severity: 'INFO',
        action: 'PAYMENT_CREATED',
        entityType: 'Payment',
        entityId: paymentId,
        ipAddress: input.ipAddress ?? null,
        details: {
          order_id: input.order_id,
          transaction_ref: transactionRef,
          amount: Number(input.amount),
          currency: input.currency,
          environment: envMode,
        },
      },
      tx
    );
  });

  // Deliver outbox webhooks asynchronously outside the transaction
  for (const evtRowId of queuedWebhookIds) {
    deliverWebhookEventById(evtRowId).catch(() => {});
  }

  const created = await db.queryOne<any>('SELECT * FROM payments WHERE id = $1', [dbId]);
  const qr = qrPayload
    ? await generatePaymentQr({
        paymentId,
        transactionRef,
        amount: Number(input.amount),
        currency: input.currency,
        merchantDisplayName: settings.merchant.display_name,
        environment: envMode,
        hideUpiId,
        merchantUpiId: decryptedMerchantUpi,
        description: input.description,
      })
    : null;

  return {
    replayed: false,
    payment: created,
    qr,
    checkout_url: `/checkout/${paymentId}`,
  };
}

export async function regenerateExpiredSandboxQr(
  paymentId: string,
  actor: { userId: string; email: string; ip?: string }
) {
  const db = getDb();
  const payment = await db.queryOne<any>('SELECT * FROM payments WHERE payment_id = $1', [paymentId]);
  if (!payment) {
    throw Object.assign(new Error('Payment not found'), { statusCode: 404 });
  }
  if (payment.environment !== 'SANDBOX') {
    throw Object.assign(new Error('QR regeneration is restricted to SANDBOX payments'), { statusCode: 400 });
  }
  if (payment.status === 'PAID' || payment.status === 'CANCELLED') {
    throw Object.assign(new Error(`Cannot regenerate QR for ${payment.status} payment`), { statusCode: 400 });
  }

  const settings = await getSafeSettings(payment.merchant_id);
  const decryptedMerchantUpi = (await getDecryptedMerchantUpiId(payment.merchant_id)) || '7667021900@fam';
  const hideUpiId = settings.merchant.hide_upi_id_from_qr === true;
  const expirySeconds = settings.payment.payment_expiry_duration || 900;
  const nowIso = new Date().toISOString();
  const newExpiresAt = new Date(Date.now() + expirySeconds * 1000).toISOString();
  const newQrPayload = buildQrPayload({
    paymentId: payment.payment_id,
    transactionRef: payment.transaction_ref,
    amount: Number(payment.amount),
    currency: payment.currency,
    merchantDisplayName: settings.merchant.display_name,
    environment: 'SANDBOX',
    hideUpiId,
    merchantUpiId: decryptedMerchantUpi,
    description: payment.description,
  });

  await db.transaction(async (tx) => {
    await tx.execute(
      `UPDATE payments
       SET status = 'PENDING', qr_payload = $1, expires_at = $2, updated_at = $3
       WHERE id = $4`,
      [newQrPayload, newExpiresAt, nowIso, payment.id]
    );

    await appendAuditLog(
      {
        merchantId: payment.merchant_id,
        userId: actor.userId,
        category: 'PAYMENT_EVENTS',
        severity: 'INFO',
        action: 'SANDBOX_QR_REGENERATED',
        entityType: 'Payment',
        entityId: payment.payment_id,
        ipAddress: actor.ip ?? null,
        details: { previousStatus: payment.status, newExpiresAt },
      },
      tx
    );
  });

  const updated = await db.queryOne<any>('SELECT * FROM payments WHERE id = $1', [payment.id]);
  const qr = await generatePaymentQr({
    paymentId: updated.payment_id,
    transactionRef: updated.transaction_ref,
    amount: Number(updated.amount),
    currency: updated.currency,
    merchantDisplayName: settings.merchant.display_name,
    environment: 'SANDBOX',
    hideUpiId,
    merchantUpiId: decryptedMerchantUpi,
    description: updated.description,
  });

  return { payment: updated, qr };
}

export async function expireOverduePayments(): Promise<number> {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const overdue = await db.query<any>(
    `SELECT * FROM payments WHERE status = 'PENDING' AND expires_at < $1`,
    [nowIso]
  );

  let expiredCount = 0;
  const webhookIdsToDeliver: string[] = [];

  for (const p of overdue) {
    await db.transaction(async (tx) => {
      const res = await tx.execute(
        `UPDATE payments SET status = 'EXPIRED', updated_at = $1 WHERE id = $2 AND status = 'PENDING'`,
        [nowIso, p.id]
      );
      if (res.changes > 0) {
        await tx.execute(
          `UPDATE payment_attempts SET payment_status = 'EXPIRED', updated_at = $1 WHERE payment_id = $2 AND payment_status = 'ACTIVE'`,
          [nowIso, p.id]
        );
        expiredCount += 1;
        const ids = await enqueueWebhookEventTx(tx, {
          merchantId: p.merchant_id,
          paymentDbId: p.id,
          eventType: 'payment.expired',
          data: {
            payment_id: p.payment_id,
            order_id: p.order_id,
            transaction_ref: p.transaction_ref,
            amount: Number(p.amount),
            currency: p.currency,
            status: 'EXPIRED',
            environment: p.environment,
          },
        });
        webhookIdsToDeliver.push(...ids);

        await appendAuditLog(
          {
            merchantId: p.merchant_id,
            category: 'PAYMENT_EVENTS',
            severity: 'INFO',
            action: 'PAYMENT_EXPIRED',
            entityType: 'Payment',
            entityId: p.payment_id,
            details: { expires_at: p.expires_at },
          },
          tx
        );
      }
    });
  }

  // Also expire any overdue PENDING/CREATED/PAYMENT_DETECTED fund_requests
  const overdueFunds = await db.query<any>(
    `SELECT * FROM fund_requests WHERE status IN ('CREATED', 'PENDING', 'PAYMENT_DETECTED') AND expires_at < $1`,
    [nowIso]
  );
  for (const fr of overdueFunds) {
    await db.transaction(async (tx) => {
      const upd = await tx.execute(
        `UPDATE fund_requests SET status = 'EXPIRED', updated_at = $1
         WHERE id = $2 AND status IN ('CREATED', 'PENDING', 'PAYMENT_DETECTED')`,
        [nowIso, fr.id]
      );
      if (upd.changes > 0) {
        await tx.execute(
          `UPDATE payment_orders SET verification_status = 'EXPIRED', updated_at = $1 WHERE fund_request_id = $2`,
          [nowIso, fr.id]
        );
        await tx.execute(
          `UPDATE wallet_balances
           SET pending_balance = CASE WHEN pending_balance >= $1 THEN pending_balance - $1 ELSE 0 END,
               updated_at = $2
           WHERE user_id = $3`,
          [Number(fr.amount), nowIso, fr.user_id]
        );
      }
    });
  }

  for (const id of webhookIdsToDeliver) {
    deliverWebhookEventById(id).catch(() => {});
  }

  return expiredCount;
}

export async function ingestEmailObservation(
  rawEmail: RawEmailNotification,
  options?: { merchantId?: string; actorUserId?: string | null; ipAddress?: string | null }
) {
  const db = getDb();
  const merchantId = options?.merchantId ?? (await getPrimaryMerchantId());
  const settings = await getSafeSettings(merchantId);

  // Duplicate email message ID check across both payment_observations and payment_emails
  const extMsgId = (rawEmail.messageId || '').trim();
  const existingMsg = await db.queryOne<any>(
    'SELECT id FROM payment_observations WHERE external_message_id = $1',
    [extMsgId]
  );
  const existingEmailRow = await db.queryOne<any>(
    'SELECT id FROM payment_emails WHERE external_message_id = $1',
    [extMsgId]
  );
  if (existingMsg || existingEmailRow) {
    const nowIso = new Date().toISOString();
    await db.execute(
      `UPDATE email_observer_state SET duplicate_skipped = duplicate_skipped + 1, updated_at = $1 WHERE merchant_id = $2`,
      [nowIso, merchantId]
    );
    return {
      duplicate: true,
      accepted: false,
      reason: 'Duplicate email message ID already processed',
      observationId: existingMsg?.id ?? existingEmailRow?.id,
    };
  }

  const parsed = parseFamPayEmail(
    rawEmail,
    settings.email.allowed_sender_addresses,
    settings.payment.transaction_reference_prefix
  );

  if (!parsed.accepted) {
    const nowIso = new Date().toISOString();
    if (parsed.isParseError) {
      await db.execute(
        `UPDATE email_observer_state SET parse_errors_count = parse_errors_count + 1, updated_at = $1 WHERE merchant_id = $2`,
        [nowIso, merchantId]
      );
      try {
        await db.execute(
          `INSERT INTO payment_emails (
            id, merchant_id, external_message_id, sender_address, receiver_name, sender_name,
            received_amount, currency, famapp_transaction_id, utr, payment_date, payment_time,
            updated_balance, subject, verification_status, parse_error, is_duplicate, raw_metadata, created_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
          [
            uuidv7(),
            merchantId,
            parsed.externalMessageId || `parseerr-${uuidv7()}`,
            parsed.senderAddress || 'unknown',
            parsed.receiverName,
            parsed.extractedPayerName,
            null,
            'INR',
            parsed.famappTransactionId,
            parsed.extractedUtr,
            parsed.paymentDate,
            parsed.paymentTime,
            parsed.updatedBalance,
            parsed.subject,
            'PARSE_ERROR',
            parsed.rejectionReason ?? 'Malformed payment email',
            false,
            JSON.stringify(parsed.sanitizedMetadata),
            nowIso,
          ]
        );
      } catch {
        // ignore unique collision on malformed message id
      }
    }
    await appendAuditLog({
      merchantId,
      userId: options?.actorUserId ?? null,
      category: 'EMAIL_OBSERVER',
      severity: 'WARNING',
      action: parsed.isParseError ? 'EMAIL_PARSE_ERROR' : 'EMAIL_REJECTED',
      entityType: 'EmailNotification',
      entityId: parsed.externalMessageId,
      ipAddress: options?.ipAddress ?? null,
      details: { sender: parsed.senderAddress, reason: parsed.rejectionReason, isParseError: Boolean(parsed.isParseError) },
    });
    return {
      duplicate: false,
      accepted: false,
      isParseError: Boolean(parsed.isParseError),
      reason: parsed.rejectionReason,
      parsed,
    };
  }

  // Check duplicate UTR in previous allowlisted email observations (ignore unverified customer UTR rows)
  let duplicateUtr = false;
  if (parsed.extractedUtr) {
    const dupRow = await db.queryOne<any>(
      `SELECT id FROM payment_observations WHERE merchant_id = $1 AND source = 'FAMPAY_EMAIL' AND extracted_utr = $2 LIMIT 1`,
      [merchantId, parsed.extractedUtr]
    );
    duplicateUtr = Boolean(dupRow);
  }

  // Fetch candidate payments & all prior QR attempt references
  const [paymentRows, attemptRows] = await Promise.all([
    db.query<any>(
      `SELECT id, payment_id, order_id, transaction_ref, amount, currency, status, unverified_customer_utr, provider_reference, expires_at, created_at
       FROM payments WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 200`,
      [merchantId]
    ),
    db.query<any>(
      `SELECT payment_id, transaction_reference FROM payment_attempts WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 600`,
      [merchantId]
    ),
  ]);

  const attemptRefsMap = new Map<string, string[]>();
  for (const a of attemptRows) {
    const list = attemptRefsMap.get(a.payment_id) ?? [];
    list.push(a.transaction_reference);
    attemptRefsMap.set(a.payment_id, list);
  }

  const candidates: CandidatePayment[] = paymentRows.map((r) => ({
    id: r.id,
    paymentId: r.payment_id,
    orderId: r.order_id,
    transactionRef: r.transaction_ref,
    attemptRefs: attemptRefsMap.get(r.id) ?? [],
    amount: Number(r.amount),
    currency: r.currency,
    status: r.status as PaymentStatusType,
    unverifiedCustomerUtr: r.unverified_customer_utr ?? null,
    providerReference: r.provider_reference ?? null,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
  }));

  const decision = evaluateObservationAgainstCandidates(
    {
      source: 'FAMPAY_EMAIL',
      extractedAmount: parsed.extractedAmount,
      extractedCurrency: parsed.extractedCurrency,
      extractedReference: parsed.extractedReference,
      extractedUtr: parsed.extractedUtr,
      observedAt: parsed.emailDate,
    },
    candidates,
    duplicateUtr
  );

  const observationId = uuidv7();
  const reconciliationId = uuidv7();
  const nowIso = new Date().toISOString();
  let webhookIds: string[] = [];

  await db.transaction(async (tx) => {
    const obsStatus = decision.outcome === 'MATCHED_OBSERVED' ? 'OBSERVED' : decision.newStatus ?? 'UNMATCHED';

    await tx.execute(
      `INSERT INTO payment_observations (
        id, merchant_id, payment_id, source, external_message_id, sender_address, subject,
        extracted_amount, extracted_currency, extracted_reference, extracted_utr,
        email_date, verification_status, raw_metadata, matched_at, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        observationId,
        merchantId,
        decision.matchedPaymentId,
        'FAMPAY_EMAIL',
        parsed.externalMessageId,
        parsed.senderAddress,
        parsed.subject,
        parsed.extractedAmount,
        parsed.extractedCurrency,
        parsed.extractedReference,
        parsed.extractedUtr,
        parsed.emailDate,
        obsStatus,
        JSON.stringify(parsed.sanitizedMetadata),
        decision.matchedPaymentId ? nowIso : null,
        nowIso,
      ]
    );

    // Update payment status if matched (STRICTLY NEVER 'PAID' from email!)
    if (decision.matchedPaymentId && decision.newStatus && decision.newStatus !== 'PAID') {
      await tx.execute(
        `UPDATE payments SET status = $1, updated_at = $2 WHERE id = $3 AND status != 'PAID'`,
        [decision.newStatus, nowIso, decision.matchedPaymentId]
      );
    }

    if (decision.matchedPaymentId && decision.matchedAttemptRef) {
      const attemptNext =
        decision.outcome === 'DUPLICATE_REFERENCE'
          ? 'DUPLICATE_FLAGGED'
          : decision.outcome === 'MATCHED_OBSERVED'
          ? 'DETECTED'
          : 'NEEDS_INVESTIGATION';
      await tx.execute(
        `UPDATE payment_attempts
         SET payment_status = CASE WHEN payment_status = 'PAID' THEN 'PAID' ELSE $1 END,
             matched_utr = COALESCE(matched_utr, $2),
             updated_at = $3
         WHERE payment_id = $4 AND UPPER(transaction_reference) = UPPER($5)`,
        [attemptNext, parsed.extractedUtr ?? null, nowIso, decision.matchedPaymentId, decision.matchedAttemptRef]
      );
    }

    if (decision.matchedPaymentId && decision.outcome === 'DUPLICATE_REFERENCE' && decision.previousStatus === 'PAID') {
      await tx.execute(
        `UPDATE payments SET reconciliation_state = 'PAYMENT_NEEDS_INVESTIGATION', updated_at = $1 WHERE id = $2`,
        [nowIso, decision.matchedPaymentId]
      );
    }

    await tx.execute(
      `INSERT INTO reconciliations (
        id, merchant_id, payment_id, observation_id, outcome, previous_status, new_status,
        amount_matches, reference_matches, within_expiry_window, candidate_count,
        is_manual_override, reviewed_by_user_id, notes, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        reconciliationId,
        merchantId,
        decision.matchedPaymentId,
        observationId,
        decision.outcome,
        decision.previousStatus,
        decision.newStatus,
        decision.amountMatches,
        decision.referenceMatches,
        decision.withinExpiryWindow,
        decision.candidateCount,
        false,
        null,
        decision.notes,
        nowIso,
      ]
    );

    await tx.execute(
      `INSERT INTO payment_emails (
        id, merchant_id, external_message_id, sender_address, receiver_name, sender_name,
        received_amount, currency, famapp_transaction_id, utr, payment_date, payment_time,
        updated_balance, subject, verification_status, parse_error, is_duplicate, raw_metadata, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [
        uuidv7(),
        merchantId,
        parsed.externalMessageId,
        parsed.senderAddress,
        parsed.receiverName,
        parsed.extractedPayerName,
        parsed.extractedAmount,
        parsed.extractedCurrency,
        parsed.famappTransactionId,
        parsed.extractedUtr,
        parsed.paymentDate,
        parsed.paymentTime,
        parsed.updatedBalance,
        parsed.subject,
        obsStatus,
        null,
        duplicateUtr,
        JSON.stringify(parsed.sanitizedMetadata),
        nowIso,
      ]
    );

    // If UTR matches an existing verified mapping or fund request order, mark PAYMENT_DETECTED (NEVER PAID from email!)
    if (parsed.extractedUtr) {
      const mapping = await tx.queryOne<any>(
        `SELECT order_id FROM payment_mappings WHERE merchant_id = $1 AND bank_utr = $2 LIMIT 1`,
        [merchantId, parsed.extractedUtr]
      );
      if (mapping?.order_id) {
        await tx.execute(
          `UPDATE fund_requests
           SET status = 'PAYMENT_DETECTED', updated_at = $1
           WHERE order_id = $2 AND status IN ('CREATED', 'PENDING', 'PROCESSING')`,
          [nowIso, mapping.order_id]
        );
        await tx.execute(
          `UPDATE payment_orders
           SET verification_status = 'PAYMENT_DETECTED', updated_at = $1
           WHERE order_id = $2 AND verification_status IN ('CREATED', 'PENDING', 'PROCESSING')`,
          [nowIso, mapping.order_id]
        );
      }
    }

    await tx.execute(
      `UPDATE email_observer_state
       SET processed_count = processed_count + 1,
           duplicate_skipped = duplicate_skipped + $1,
           last_poll_at = $2,
           last_success_at = $3,
           last_processed_email_at = $4,
           last_processed_subject = $5,
           updated_at = $6
       WHERE merchant_id = $7`,
      [duplicateUtr ? 1 : 0, nowIso, nowIso, nowIso, parsed.subject.slice(0, 180), nowIso, merchantId]
    );

    if (decision.matchedPaymentId && decision.webhookEventType) {
      const matchedPayment = paymentRows.find((r) => r.id === decision.matchedPaymentId);
      if (matchedPayment) {
        webhookIds = await enqueueWebhookEventTx(tx, {
          merchantId,
          paymentDbId: matchedPayment.id,
          eventType: decision.webhookEventType,
          data: {
            payment_id: matchedPayment.payment_id,
            order_id: matchedPayment.order_id,
            transaction_ref: matchedPayment.transaction_ref,
            amount: Number(matchedPayment.amount),
            currency: matchedPayment.currency,
            status: decision.newStatus,
            observation_id: observationId,
            reconciliation_outcome: decision.outcome,
            environment: matchedPayment.environment ?? 'SANDBOX',
          },
        });
      }
    }

    await appendAuditLog(
      {
        merchantId,
        userId: options?.actorUserId ?? null,
        category: 'EMAIL_OBSERVER',
        severity: decision.outcome === 'MATCHED_OBSERVED' ? 'INFO' : 'WARNING',
        action: `EMAIL_OBSERVATION_${decision.outcome}`,
        entityType: 'PaymentObservation',
        entityId: observationId,
        ipAddress: options?.ipAddress ?? null,
        details: {
          sender: parsed.senderAddress,
          extractedAmount: parsed.extractedAmount,
          extractedReference: parsed.extractedReference,
          outcome: decision.outcome,
          newStatus: decision.newStatus,
        },
      },
      tx
    );
  });

  for (const id of webhookIds) {
    deliverWebhookEventById(id).catch(() => {});
  }

  const matchedPaymentRow = decision.matchedPaymentId
    ? paymentRows.find((r) => r.id === decision.matchedPaymentId)
    : null;
  const matchedExtPaymentId = matchedPaymentRow?.payment_id ?? null;

  emitLiveDbChange({
    type: 'OBSERVATION_INGESTED',
    entity: 'PaymentObservation',
    entityId: observationId,
    actor: parsed.senderAddress,
    summary:
      parsed.extractedAmount !== null
        ? `Received ₹${parsed.extractedAmount} via ${parsed.inferredUpiApp || 'UPI'}${parsed.extractedPayerName ? ` from ${parsed.extractedPayerName}` : ''}`
        : `Incoming payment alert from ${parsed.senderAddress}`,
    alert: {
      observationId,
      amount: parsed.extractedAmount,
      currency: parsed.extractedCurrency,
      payerName: parsed.extractedPayerName,
      payerVpa: parsed.extractedPayerVpa,
      upiApp: parsed.inferredUpiApp,
      utr: parsed.extractedUtr,
      reference: parsed.extractedReference,
      sender: parsed.senderAddress,
      subject: parsed.subject,
      linkedPaymentId: matchedExtPaymentId,
      outcome: decision.outcome,
      receivedAt: nowIso,
    },
  });

  return {
    duplicate: false,
    accepted: true,
    observationId,
    reconciliationId,
    parsed,
    decision,
  };
}

/**
 * Customer-submitted UTR is recorded ONLY as UNVERIFIED reference metadata.
 * NEVER transitions a payment to PAID.
 */
export async function recordUnverifiedCustomerUtr(paymentId: string, utr: string, ipAddress?: string | null) {
  const db = getDb();
  const payment = await db.queryOne<any>('SELECT * FROM payments WHERE payment_id = $1', [paymentId]);
  if (!payment) {
    throw Object.assign(new Error('Payment not found'), { statusCode: 404 });
  }
  if (payment.status === 'PAID' || payment.status === 'CANCELLED' || payment.status === 'EXPIRED') {
    throw Object.assign(new Error(`Cannot attach reference to ${payment.status} payment`), { statusCode: 400 });
  }

  const nowIso = new Date().toISOString();
  const obsId = uuidv7();

  await db.transaction(async (tx) => {
    await tx.execute(
      `UPDATE payments SET unverified_customer_utr = $1, updated_at = $2 WHERE id = $3`,
      [utr, nowIso, payment.id]
    );

    await tx.execute(
      `INSERT INTO payment_observations (
        id, merchant_id, payment_id, source, external_message_id, sender_address, subject,
        extracted_amount, extracted_currency, extracted_reference, extracted_utr,
        email_date, verification_status, raw_metadata, matched_at, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        obsId,
        payment.merchant_id,
        payment.id,
        'CUSTOMER_UTR_UNVERIFIED',
        null,
        null,
        'Customer-submitted UTR (UNVERIFIED)',
        null,
        payment.currency,
        payment.transaction_ref,
        utr,
        nowIso,
        'UNVERIFIED',
        JSON.stringify({ warning: 'Customer-supplied UTR is never proof of payment' }),
        null,
        nowIso,
      ]
    );

    await appendAuditLog(
      {
        merchantId: payment.merchant_id,
        category: 'PAYMENT_EVENTS',
        severity: 'INFO',
        action: 'CUSTOMER_UTR_RECORDED_UNVERIFIED',
        entityType: 'Payment',
        entityId: payment.payment_id,
        ipAddress: ipAddress ?? null,
        details: { utr, statusUnchanged: payment.status },
      },
      tx
    );
  });

  return {
    payment_id: payment.payment_id,
    status: payment.status,
    verification_status: 'UNVERIFIED',
    message:
      'Reference recorded as UNVERIFIED. Customer-provided UTRs cannot confirm payment; awaiting authoritative bank/provider settlement.',
  };
}

/**
 * Authorised manual review action.
 * SECURITY: Manual review MUST NOT falsely claim bank settlement or transition directly to PAID.
 */
export async function applyManualReview(
  input: {
    payment_id: string;
    observation_id?: string;
    decision: 'MARK_VERIFYING' | 'KEEP_REVIEW_REQUIRED' | 'MARK_FAILED' | 'MANUAL_OVERRIDE_NOTE';
    notes: string;
  },
  actor: { userId: string; email: string; ip?: string }
) {
  const db = getDb();
  const payment = await db.queryOne<any>('SELECT * FROM payments WHERE payment_id = $1', [input.payment_id]);
  if (!payment) {
    throw Object.assign(new Error('Payment not found'), { statusCode: 404 });
  }
  if (payment.status === 'PAID') {
    throw Object.assign(new Error('Payment is already authoritatively settled as PAID'), { statusCode: 400 });
  }

  let nextStatus: PaymentStatusType = payment.status;
  let webhookType: string | null = null;

  if (input.decision === 'MARK_VERIFYING') {
    nextStatus = 'VERIFYING';
  } else if (input.decision === 'KEEP_REVIEW_REQUIRED') {
    nextStatus = 'REVIEW_REQUIRED';
    webhookType = 'payment.review_required';
  } else if (input.decision === 'MARK_FAILED') {
    nextStatus = 'FAILED';
    webhookType = 'payment.failed';
  }

  const nowIso = new Date().toISOString();
  const recId = uuidv7();
  const overrideLabel = `[MANUAL REVIEW BY ${actor.email} — NOT BANK SETTLEMENT] ${input.notes}`;
  let webhookIds: string[] = [];

  await db.transaction(async (tx) => {
    await tx.execute(
      `UPDATE payments SET status = $1, manual_override_note = $2, updated_at = $3 WHERE id = $4`,
      [nextStatus, overrideLabel, nowIso, payment.id]
    );

    await tx.execute(
      `INSERT INTO reconciliations (
        id, merchant_id, payment_id, observation_id, outcome, previous_status, new_status,
        candidate_count, is_manual_override, reviewed_by_user_id, notes, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        recId,
        payment.merchant_id,
        payment.id,
        input.observation_id ?? null,
        'MANUAL_OVERRIDE_RECORDED',
        payment.status,
        nextStatus,
        1,
        true,
        actor.userId,
        overrideLabel,
        nowIso,
      ]
    );

    if (webhookType) {
      webhookIds = await enqueueWebhookEventTx(tx, {
        merchantId: payment.merchant_id,
        paymentDbId: payment.id,
        eventType: webhookType,
        data: {
          payment_id: payment.payment_id,
          order_id: payment.order_id,
          status: nextStatus,
          manual_override: true,
          note: overrideLabel,
          environment: payment.environment,
        },
      });
    }

    await appendAuditLog(
      {
        merchantId: payment.merchant_id,
        userId: actor.userId,
        category: 'RECONCILIATION',
        severity: 'WARNING',
        action: `MANUAL_REVIEW_${input.decision}`,
        entityType: 'Payment',
        entityId: payment.payment_id,
        ipAddress: actor.ip ?? null,
        details: {
          previousStatus: payment.status,
          newStatus: nextStatus,
          isManualOverride: true,
          notes: input.notes,
        },
      },
      tx
    );
  });

  for (const id of webhookIds) {
    deliverWebhookEventById(id).catch(() => {});
  }

  return {
    reconciliation_id: recId,
    payment_id: payment.payment_id,
    previous_status: payment.status,
    status: nextStatus,
    is_manual_override: true,
    note: overrideLabel,
  };
}

/**
 * Authoritative Payment-Provider / Bank Confirmation Handler.
 * This is the SOLE code path permitted to transition a payment to PAID.
 */
export async function applyAuthoritativeProviderSettlement(
  input: {
    payment_id: string;
    provider_reference: string;
    settlement_status: 'PAID' | 'FAILED';
    amount: number;
    currency: string;
  },
  actor: { source: string; userId?: string | null; ip?: string | null }
) {
  const db = getDb();
  const payment = await db.queryOne<any>('SELECT * FROM payments WHERE payment_id = $1', [input.payment_id]);
  if (!payment) {
    throw Object.assign(new Error('Payment not found'), { statusCode: 404 });
  }
  if (Math.abs(Number(payment.amount) - Number(input.amount)) >= 0.005 || payment.currency !== input.currency) {
    throw Object.assign(
      new Error(`Authoritative settlement mismatch: expected ${payment.currency} ${payment.amount}`),
      { statusCode: 422 }
    );
  }
  if (payment.status === 'PAID') {
    const existingRef = (payment.provider_reference || '').trim().toUpperCase();
    const incomingRef = input.provider_reference.trim().toUpperCase();
    if (!existingRef || existingRef === incomingRef) {
      return { payment, alreadySettled: true };
    }
    const nowDupIso = new Date().toISOString();
    await db.transaction(async (tx) => {
      await tx.execute(
        `UPDATE payments SET reconciliation_state = 'PAYMENT_NEEDS_INVESTIGATION', updated_at = $1 WHERE id = $2`,
        [nowDupIso, payment.id]
      );
      await tx.execute(
        `INSERT INTO payment_observations (
          id, merchant_id, payment_id, source, sender_address, subject,
          extracted_amount, extracted_currency, extracted_reference, extracted_utr,
          email_date, verification_status, raw_metadata, matched_at, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [
          uuidv7(),
          payment.merchant_id,
          payment.id,
          'AUTHORITATIVE_PROVIDER',
          actor.source,
          'Duplicate payment settlement attempt detected',
          Number(input.amount),
          input.currency,
          payment.transaction_ref,
          input.provider_reference,
          nowDupIso,
          'DUPLICATE_FLAGGED',
          JSON.stringify({ duplicateAttempt: true, settledRef: payment.provider_reference, incomingRef: input.provider_reference }),
          nowDupIso,
          nowDupIso,
        ]
      );
      await appendAuditLog(
        {
          merchantId: payment.merchant_id,
          userId: actor.userId ?? null,
          category: 'RECONCILIATION',
          severity: 'WARNING',
          action: 'DUPLICATE_ATTEMPT_CHARGE_DETECTED',
          entityType: 'Payment',
          entityId: payment.payment_id,
          ipAddress: actor.ip ?? null,
          details: {
            settledRef: payment.provider_reference,
            incomingRef: input.provider_reference,
            amount: Number(input.amount),
          },
        },
        tx
      );
    });
    emitLiveDbChange({
      type: 'PAYMENT_UPDATED',
      entity: 'Payment',
      entityId: payment.payment_id,
      summary: `Duplicate charge flagged on ${payment.order_id} (existing ${payment.provider_reference} vs ${input.provider_reference})`,
    });
    throw Object.assign(
      new Error(`Order already settled (${payment.provider_reference}); duplicate charge ${input.provider_reference} flagged for investigation/refund`),
      { statusCode: 409 }
    );
  }

  const nowIso = new Date().toISOString();
  const obsId = uuidv7();
  const recId = uuidv7();
  let webhookIds: string[] = [];

  await db.transaction(async (tx) => {
    await tx.execute(
      `UPDATE payments
       SET status = $1, provider_reference = $2, paid_at = $3,
           reconciliation_state = CASE WHEN $1 = 'PAID' THEN 'PAYMENT_SUCCESSFUL' ELSE 'NO_PAYMENT_RECEIVED' END,
           updated_at = $4
       WHERE id = $5`,
      [
        input.settlement_status,
        input.provider_reference,
        input.settlement_status === 'PAID' ? nowIso : null,
        nowIso,
        payment.id,
      ]
    );

    if (input.settlement_status === 'PAID') {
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
        [payment.transaction_ref, input.provider_reference, nowIso, payment.id]
      );
    }

    await tx.execute(
      `INSERT INTO payment_observations (
        id, merchant_id, payment_id, source, sender_address, subject,
        extracted_amount, extracted_currency, extracted_reference, extracted_utr,
        email_date, verification_status, raw_metadata, matched_at, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        obsId,
        payment.merchant_id,
        payment.id,
        'AUTHORITATIVE_PROVIDER',
        actor.source,
        `Authoritative provider confirmation (${input.settlement_status})`,
        Number(input.amount),
        input.currency,
        payment.transaction_ref,
        input.provider_reference,
        nowIso,
        input.settlement_status,
        JSON.stringify({ authoritative: true, providerReference: input.provider_reference }),
        nowIso,
        nowIso,
      ]
    );

    await tx.execute(
      `INSERT INTO reconciliations (
        id, merchant_id, payment_id, observation_id, outcome, previous_status, new_status,
        amount_matches, reference_matches, within_expiry_window, candidate_count,
        is_manual_override, reviewed_by_user_id, notes, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        recId,
        payment.merchant_id,
        payment.id,
        obsId,
        'AUTHORITATIVE_SETTLED',
        payment.status,
        input.settlement_status,
        true,
        true,
        true,
        1,
        false,
        actor.userId ?? null,
        `Authoritative provider confirmation (${input.provider_reference}) transitioned payment to ${input.settlement_status}.`,
        nowIso,
      ]
    );

    webhookIds = await enqueueWebhookEventTx(tx, {
      merchantId: payment.merchant_id,
      paymentDbId: payment.id,
      eventType: input.settlement_status === 'PAID' ? 'payment.paid' : 'payment.failed',
      data: {
        payment_id: payment.payment_id,
        order_id: payment.order_id,
        transaction_ref: payment.transaction_ref,
        amount: Number(payment.amount),
        currency: payment.currency,
        status: input.settlement_status,
        provider_reference: input.provider_reference,
        environment: payment.environment,
      },
    });

    await appendAuditLog(
      {
        merchantId: payment.merchant_id,
        userId: actor.userId ?? null,
        category: 'PAYMENT_EVENTS',
        severity: 'INFO',
        action: `AUTHORITATIVE_PROVIDER_${input.settlement_status}`,
        entityType: 'Payment',
        entityId: payment.payment_id,
        ipAddress: actor.ip ?? null,
        details: {
          providerReference: input.provider_reference,
          amount: Number(input.amount),
          currency: input.currency,
          source: actor.source,
        },
      },
      tx
    );
  });

  for (const id of webhookIds) {
    deliverWebhookEventById(id).catch(() => {});
  }

  emitLiveDbChange({
    type: 'PAYMENT_UPDATED',
    entity: 'Payment',
    entityId: payment.payment_id,
    summary: `Payment ${payment.order_id} marked ${input.settlement_status} (${input.provider_reference})`,
  });

  const updated = await db.queryOne<any>('SELECT * FROM payments WHERE id = $1', [payment.id]);
  return { payment: updated, alreadySettled: false };
}

export function formatPaymentRow(row: any) {
  return {
    id: row.id,
    payment_id: row.payment_id,
    pay_link_id: row.pay_link_id ?? null,
    order_id: row.order_id,
    transaction_ref: row.transaction_ref,
    amount: Number(row.amount),
    currency: row.currency,
    status: row.status,
    environment: row.environment,
    customer_reference: row.customer_reference,
    description: row.description,
    callback_url: row.callback_url,
    metadata: parseJsonField(row.metadata, null),
    qr_payload: row.qr_payload,
    provider_reference: row.provider_reference,
    unverified_customer_utr: row.unverified_customer_utr,
    manual_override_note: row.manual_override_note,
    expires_at: row.expires_at,
    paid_at: row.paid_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    checkout_url: `/checkout/${row.payment_id}`,
  };
}

function mapObservationForDetection(o: any): DetectionObservationRecord {
  const meta = parseJsonField<Record<string, any>>(o.raw_metadata, {});
  return {
    id: o.id,
    paymentId: o.payment_id ?? null,
    source: o.source,
    senderAddress: o.sender_address ?? null,
    subject: o.subject ?? null,
    extractedAmount: o.extracted_amount !== null ? Number(o.extracted_amount) : null,
    extractedCurrency: o.extracted_currency || 'INR',
    extractedReference: o.extracted_reference ?? null,
    extractedUtr: o.extracted_utr ?? null,
    emailDate: o.email_date ?? null,
    verificationStatus: o.verification_status,
    payerName: meta?.payerName ?? null,
    payerVpa: meta?.payerVpa ?? null,
    upiApp: meta?.upiApp ?? null,
    createdAt: o.created_at,
  };
}

function mapPaymentForDetection(p: any): DetectionPaymentRecord {
  return {
    id: p.id,
    paymentId: p.payment_id,
    orderId: p.order_id,
    transactionRef: p.transaction_ref,
    amount: Number(p.amount),
    currency: p.currency,
    status: p.status as PaymentStatusType,
    unverifiedCustomerUtr: p.unverified_customer_utr ?? null,
    providerReference: p.provider_reference ?? null,
    expiresAt: p.expires_at,
    paidAt: p.paid_at ?? null,
    createdAt: p.created_at,
  };
}

/**
 * Computes the live IMAP Payment Detection Radar for recent orders (last 25 payments),
 * answering "Detected via IMAP vs Not Yet Detected vs Review Required vs Settled PAID" at a glance.
 */
export async function getPaymentDetectionRadar(merchantId?: string): Promise<PaymentDetectionReport[]> {
  const db = getDb();
  const mId = merchantId ?? (await getPrimaryMerchantId());
  const [settings, paymentRows, obsRows] = await Promise.all([
    getSafeSettings(mId),
    db.query<any>('SELECT * FROM payments WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 25', [mId]),
    db.query<any>(
      'SELECT * FROM payment_observations WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 200',
      [mId]
    ),
  ]);

  const mappedObs = obsRows.map(mapObservationForDetection);
  return paymentRows.map((p) =>
    evaluatePaymentDetection({
      payment: mapPaymentForDetection(p),
      observations: mappedObs,
      allowedSenders: settings.email.allowed_sender_addresses,
    })
  );
}

/**
 * Runs a targeted 6-point forensic payment detection check for a specific Payment ID, Order ID,
 * Amount, or UTR against all ingested read-only IMAP observations.
 */
export async function detectPaymentStatus(query: {
  payment_id?: string;
  order_id?: string;
  amount?: number;
  utr?: string;
  merchantId?: string;
}): Promise<PaymentDetectionReport> {
  const db = getDb();
  const mId = query.merchantId ?? (await getPrimaryMerchantId());
  const settings = await getSafeSettings(mId);

  let paymentRow: any = null;
  if (query.payment_id) {
    paymentRow = await db.queryOne<any>(
      `SELECT * FROM payments
       WHERE merchant_id = $1 AND (UPPER(payment_id) = UPPER($2) OR UPPER(transaction_ref) = UPPER($2) OR UPPER(order_id) = UPPER($2))
       LIMIT 1`,
      [mId, query.payment_id.trim()]
    );
  } else if (query.order_id) {
    paymentRow = await db.queryOne<any>(
      `SELECT * FROM payments WHERE merchant_id = $1 AND UPPER(order_id) = UPPER($2) ORDER BY created_at DESC LIMIT 1`,
      [mId, query.order_id.trim()]
    );
  } else if (query.utr) {
    paymentRow = await db.queryOne<any>(
      `SELECT * FROM payments WHERE merchant_id = $1 AND UPPER(unverified_customer_utr) = UPPER($2) ORDER BY created_at DESC LIMIT 1`,
      [mId, query.utr.trim()]
    );
  }

  const obsRows = await db.query<any>(
    'SELECT * FROM payment_observations WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 250',
    [mId]
  );

  return evaluatePaymentDetection({
    payment: paymentRow ? mapPaymentForDetection(paymentRow) : null,
    observations: obsRows.map(mapObservationForDetection),
    allowedSenders: settings.email.allowed_sender_addresses,
    queryAmount: query.amount ?? null,
    queryUtr: query.utr ?? null,
    queryRef: query.order_id || query.payment_id || null,
  });
}

/**
 * Re-evaluates previously unmatched read-only email observations against current open payments
 * (useful when a customer attaches a UTR after paying or an order was matched out-of-order).
 * Strictly preserves the invariant: email observations NEVER mark a payment PAID.
 */
export async function reconcileUnmatchedObservations(merchantId?: string): Promise<{
  evaluated: number;
  matchedCount: number;
}> {
  const db = getDb();
  const mId = merchantId ?? (await getPrimaryMerchantId());

  const [unmatchedObs, paymentRows, attemptRows] = await Promise.all([
    db.query<any>(
      `SELECT * FROM payment_observations
       WHERE merchant_id = $1 AND source = 'FAMPAY_EMAIL' AND payment_id IS NULL
       ORDER BY created_at DESC LIMIT 50`,
      [mId]
    ),
    db.query<any>(
      `SELECT id, payment_id, order_id, transaction_ref, amount, currency, status, unverified_customer_utr, provider_reference, expires_at, created_at
       FROM payments WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 200`,
      [mId]
    ),
    db.query<any>(
      `SELECT payment_id, transaction_reference FROM payment_attempts WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 600`,
      [mId]
    ),
  ]);

  const attemptRefsMap = new Map<string, string[]>();
  for (const a of attemptRows) {
    const list = attemptRefsMap.get(a.payment_id) ?? [];
    list.push(a.transaction_reference);
    attemptRefsMap.set(a.payment_id, list);
  }

  const candidates: CandidatePayment[] = paymentRows.map((r) => ({
    id: r.id,
    paymentId: r.payment_id,
    orderId: r.order_id,
    transactionRef: r.transaction_ref,
    attemptRefs: attemptRefsMap.get(r.id) ?? [],
    amount: Number(r.amount),
    currency: r.currency,
    status: r.status as PaymentStatusType,
    unverifiedCustomerUtr: r.unverified_customer_utr ?? null,
    providerReference: r.provider_reference ?? null,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
  }));

  let matchedCount = 0;
  const nowIso = new Date().toISOString();

  for (const obs of unmatchedObs) {
    let duplicateUtr = false;
    if (obs.extracted_utr) {
      const cntRow = await db.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM payment_observations WHERE merchant_id = $1 AND source = 'FAMPAY_EMAIL' AND extracted_utr = $2 AND id != $3`,
        [mId, obs.extracted_utr, obs.id]
      );
      duplicateUtr = Number(cntRow?.cnt ?? 0) > 0;
    }

    const decision = evaluateObservationAgainstCandidates(
      {
        source: 'FAMPAY_EMAIL',
        extractedAmount: obs.extracted_amount !== null ? Number(obs.extracted_amount) : null,
        extractedCurrency: obs.extracted_currency || 'INR',
        extractedReference: obs.extracted_reference ?? null,
        extractedUtr: obs.extracted_utr ?? null,
        observedAt: obs.email_date || obs.created_at,
      },
      candidates,
      duplicateUtr
    );

    if (decision.matchedPaymentId && decision.newStatus && decision.newStatus !== 'PAID') {
      matchedCount += 1;
      const recId = uuidv7();
      const obsStatus = decision.outcome === 'MATCHED_OBSERVED' ? 'OBSERVED' : decision.newStatus;

      await db.transaction(async (tx) => {
        await tx.execute(
          `UPDATE payment_observations SET payment_id = $1, verification_status = $2, matched_at = $3 WHERE id = $4`,
          [decision.matchedPaymentId, obsStatus, nowIso, obs.id]
        );
        await tx.execute(
          `UPDATE payments SET status = $1, updated_at = $2 WHERE id = $3 AND status != 'PAID'`,
          [decision.newStatus, nowIso, decision.matchedPaymentId]
        );
        await tx.execute(
          `INSERT INTO reconciliations (
            id, merchant_id, payment_id, observation_id, outcome, previous_status, new_status,
            amount_matches, reference_matches, within_expiry_window, candidate_count,
            is_manual_override, reviewed_by_user_id, notes, created_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [
            recId,
            mId,
            decision.matchedPaymentId,
            obs.id,
            decision.outcome,
            decision.previousStatus,
            decision.newStatus,
            decision.amountMatches,
            decision.referenceMatches,
            decision.withinExpiryWindow,
            decision.candidateCount,
            false,
            null,
            decision.notes,
            nowIso,
          ]
        );
      });

      // Keep local candidate state fresh for subsequent loop iterations
      const targetCand = candidates.find((c) => c.id === decision.matchedPaymentId);
      if (targetCand) targetCand.status = decision.newStatus;
    }
  }

  if (matchedCount > 0) {
    emitLiveDbChange({
      type: 'PAYMENT_UPDATED',
      entity: 'Reconciliation',
      summary: `Re-evaluated ${unmatchedObs.length} unmatched alert(s); matched ${matchedCount} payment(s)`,
    });
  }

  return { evaluated: unmatchedObs.length, matchedCount };
}

