import { Router, type Request } from 'express';
import { getDb, parseJsonField, toBool } from '../database/db.ts';
import {
  createPaymentSchema,
  createPayLinkOrderSchema,
  customerUtrSubmitSchema,
  providerConfirmationSchema,
  providerWebhookPaymentSchema,
  providerWebhookRefundSchema,
  regenerateQrSchema,
} from '../validators/schemas.ts';
import {
  applyAuthoritativeProviderSettlement,
  createPayment,
  expireOverduePayments,
  formatPaymentRow,
  recordUnverifiedCustomerUtr,
} from '../services/paymentService.ts';
import {
  processFundRefund,
  processVerifiedProviderPayment,
  verifyProviderWebhookAuth,
} from '../services/fundWalletService.ts';
import { buildUpiAppDeepLink, generatePaymentQr, type UpiAppVariant } from '../services/qrService.ts';
import { createOrderFromPayLink, getPublicPayLinkBySlug } from '../services/payLinkService.ts';
import { getDecryptedMerchantUpiId, getSafeSettings } from '../services/settingsService.ts';
import { decryptSecret, verifyWebhookSignature } from '../security/crypto.ts';
import {
  buildCheckoutUpiLaunchTargets,
  ensureInitialAttemptTx,
  listPaymentAttempts,
  MAX_CHECKOUT_QR_RETRIES,
  reconcileCheckoutSession,
  regenerateCheckoutQr,
} from '../services/checkoutRecoveryService.ts';
import { subscribeLiveDbChanges } from '../services/liveSyncService.ts';
import {
  apiV1RateLimiter,
  getClientIp,
  requireApiKey,
  type XorvilaRequest,
} from '../middleware/auth.ts';

export const publicV1Router = Router();

const ALLOWED_UPI_APPS: ReadonlySet<UpiAppVariant> = new Set(['phonepe', 'gpay', 'paytm', 'bhim']);

async function resolveCheckoutUpiConfig(payment: any) {
  const db = getDb();
  const settings = await getSafeSettings(payment.merchant_id);
  const metadata = parseJsonField<Record<string, any> | null>(payment.metadata, null);

  let payLink: any = null;
  if (payment.pay_link_id) {
    payLink = await db.queryOne<any>(
      'SELECT slug, hide_upi_id, upi_id_encrypted, merchant_name FROM pay_links WHERE id = $1',
      [payment.pay_link_id]
    );
  }

  let effectiveUpiId: string | null = null;
  if (payLink?.upi_id_encrypted) {
    try {
      const dec = decryptSecret(payLink.upi_id_encrypted);
      if (dec.trim()) effectiveUpiId = dec.trim();
    } catch {
      effectiveUpiId = null;
    }
  }
  if (!effectiveUpiId) {
    effectiveUpiId = (await getDecryptedMerchantUpiId(payment.merchant_id)) || '7667021900@fam';
  }

  const payLinkSlug: string | null =
    payLink?.slug || (typeof metadata?.payLinkSlug === 'string' ? metadata.payLinkSlug : null);

  return {
    settings,
    metadata,
    effectiveUpiId,
    payLinkSlug,
    merchantDisplayName: payLink?.merchant_name || settings.merchant.display_name,
  };
}

export async function buildCheckoutResponsePayload(payment: any, req?: Request) {
  const db = getDb();
  await db.transaction(async (tx) => {
    await ensureInitialAttemptTx(tx, payment);
  });

  const [{ settings, metadata, effectiveUpiId, payLinkSlug, merchantDisplayName }, attempts, txnRow, fundRow] =
    await Promise.all([
      resolveCheckoutUpiConfig(payment),
      listPaymentAttempts(payment.id),
      db.queryOne<any>('SELECT gateway_txn_id, utr, famapp_txn_id FROM transactions WHERE order_id = $1 LIMIT 1', [
        payment.order_id,
      ]),
      db.queryOne<any>('SELECT gateway_txn_id, bank_utr FROM fund_requests WHERE order_id = $1 OR payment_id = $2 LIMIT 1', [
        payment.order_id,
        payment.payment_id,
      ]),
    ]);

  const qrEnabled =
    settings.payment.sandbox_checkout_enabled &&
    settings.payment.qr_generation_enabled &&
    payment.environment === 'SANDBOX' &&
    ['PENDING', 'OBSERVED', 'VERIFYING', 'REVIEW_REQUIRED'].includes(payment.status);

  const hostHeader = req?.get('host');
  const inferredBaseUrl = hostHeader ? `${req!.protocol}://${hostHeader}` : undefined;

  // Keep genuine `pa=` inside the NPCI upi:// QR payload & app launch URIs while NEVER returning raw VPA text in UI JSON
  const qr = qrEnabled
    ? await generatePaymentQr({
        paymentId: payment.payment_id,
        transactionRef: payment.transaction_ref,
        amount: Number(payment.amount),
        currency: payment.currency,
        merchantDisplayName,
        environment: payment.environment === 'LIVE' ? 'LIVE' : 'SANDBOX',
        hideUpiId: false,
        merchantUpiId: effectiveUpiId,
        description: payment.description,
        publicBaseUrl: inferredBaseUrl,
      })
    : null;

  const launchTargets = effectiveUpiId
    ? buildCheckoutUpiLaunchTargets({
        merchantUpiId: effectiveUpiId,
        merchantName: merchantDisplayName,
        amount: Number(payment.amount),
        currency: payment.currency,
        transactionRef: payment.transaction_ref,
        description: payment.description,
      })
    : null;

  const retryCount = Number(payment.retry_count ?? 0);
  const maxRetries = Math.max(1, Number(payment.max_retries ?? MAX_CHECKOUT_QR_RETRIES));
  const retriesRemaining = Math.max(0, maxRetries - retryCount);

  return {
    payment_id: payment.payment_id,
    payment_session_id: payment.payment_session_id || payment.payment_id,
    order_id: payment.order_id,
    transaction_ref: payment.transaction_ref,
    amount: Number(payment.amount),
    currency: payment.currency,
    description: payment.description,
    status: payment.status,
    environment: payment.environment,
    expires_at: payment.expires_at,
    paid_at: payment.paid_at,
    created_at: payment.created_at,
    provider_reference: payment.provider_reference || txnRow?.utr || fundRow?.bank_utr || null,
    gateway_txn_id: txnRow?.gateway_txn_id || fundRow?.gateway_txn_id || txnRow?.famapp_txn_id || null,
    payment_method: 'UPI',
    unverified_customer_utr: payment.unverified_customer_utr,
    // Always suppress customer-facing merchant VPA string
    vpa_privacy_shield: true,
    merchant_upi_id: null,
    upi_intent_uri: launchTargets?.generic ?? null,
    upi_launch_targets: launchTargets,
    upi_configured: Boolean(effectiveUpiId),
    retry_count: retryCount,
    max_retries: maxRetries,
    retries_remaining: retriesRemaining,
    reconciliation_state: payment.reconciliation_state ?? null,
    attempts,
    pay_link_slug: payLinkSlug,
    return_url:
      typeof metadata?.returnUrl === 'string'
        ? metadata.returnUrl
        : typeof payment.callback_url === 'string'
        ? payment.callback_url
        : null,
    merchant: {
      display_name: merchantDisplayName,
      support_email: settings.merchant.support_email,
      support_contact: settings.merchant.support_contact,
    },
    sandbox_mode_enabled: settings.payment.sandbox_checkout_enabled,
    qr,
    security_notice:
      'Payments are verified automatically against live bank notifications. Never close or pay twice while verification is running.',
  };
}

/**
 * POST /api/v1/payments
 * Public merchant API protected by scoped API key (`payments:write`).
 * Supports `Idempotency-Key` header and duplicate order prevention.
 */
publicV1Router.post(
  '/v1/payments',
  apiV1RateLimiter,
  requireApiKey('payments:write'),
  async (req: XorvilaRequest, res) => {
    const parsed = createPaymentSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: parsed.error.issues[0]?.message ?? 'Invalid payment request',
        issues: parsed.error.issues,
      });
    }

    const idempotencyKey = (req.headers['idempotency-key'] as string | undefined)?.trim();

    try {
      const result = await createPayment({
        ...parsed.data,
        idempotencyKey: idempotencyKey || undefined,
        ipAddress: getClientIp(req),
      });

      return res.status(result.replayed ? 200 : 201).json({
        success: true,
        replayed: result.replayed,
        payment_id: result.payment.payment_id,
        transaction_ref: result.payment.transaction_ref,
        order_id: result.payment.order_id,
        status: result.payment.status,
        environment: result.payment.environment,
        amount: Number(result.payment.amount),
        currency: result.payment.currency,
        expires_at: result.payment.expires_at,
        checkout_url: result.checkout_url,
      });
    } catch (err: any) {
      return res.status(err?.statusCode ?? 500).json({
        success: false,
        error: err?.message ?? 'Payment creation failed',
      });
    }
  }
);

/**
 * GET /api/v1/payments/:paymentId
 */
publicV1Router.get(
  '/v1/payments/:paymentId',
  apiV1RateLimiter,
  requireApiKey('payments:read'),
  async (req: XorvilaRequest, res) => {
    await expireOverduePayments();
    const db = getDb();
    const row = await db.queryOne<any>('SELECT * FROM payments WHERE payment_id = $1', [req.params.paymentId]);
    if (!row) {
      return res.status(404).json({ success: false, error: 'Payment not found' });
    }
    return res.json({ success: true, payment: formatPaymentRow(row) });
  }
);

/**
 * GET /api/public/checkout/:paymentId
 * Customer-facing checkout endpoint.
 * Never returns raw receiving VPA text (`merchant_upi_id: null`) in UI payload while keeping genuine NPCI UPI URIs & QR.
 */
publicV1Router.get('/public/checkout/:paymentId', apiV1RateLimiter, async (req, res) => {
  try {
    await expireOverduePayments();
    const db = getDb();
    const payment = await db.queryOne<any>('SELECT * FROM payments WHERE payment_id = $1', [req.params.paymentId]);
    if (!payment) {
      return res.status(404).json({ success: false, error: 'Checkout session not found' });
    }

    const checkout = await buildCheckoutResponsePayload(payment, req);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      checkout,
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load checkout session' });
  }
});

/**
 * POST /api/public/checkout/:paymentId/regenerate
 * Real backend-backed QR regeneration (max 3 retries) with atomic DB transaction & idempotency protection.
 */
publicV1Router.post('/public/checkout/:paymentId/regenerate', apiV1RateLimiter, async (req, res) => {
  const parsed = regenerateQrSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? 'Invalid regenerate QR payload',
    });
  }

  const idempotencyKey =
    (req.headers['idempotency-key'] as string | undefined)?.trim() || parsed.data.idempotency_key || null;

  const hostHeader = req.get('host');
  const inferredBaseUrl = hostHeader ? `${req.protocol}://${hostHeader}` : undefined;

  try {
    const result = await regenerateCheckoutQr({
      paymentId: req.params.paymentId,
      idempotencyKey,
      publicBaseUrl: inferredBaseUrl,
      ipAddress: getClientIp(req),
    });

    const checkout = await buildCheckoutResponsePayload(result.payment, req);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      replayed: result.replayed,
      attempt: result.attempt,
      checkout,
    });
  } catch (err: any) {
    return res.status(err?.statusCode ?? 500).json({
      success: false,
      code: err?.code ?? 'REGENERATE_FAILED',
      error: err?.message ?? 'Failed to regenerate QR code',
    });
  }
});

/**
 * POST /api/public/checkout/:paymentId/reconcile
 * Inspects observations, email alerts, mappings, and transactions across ALL QR attempts for this order.
 */
publicV1Router.post('/public/checkout/:paymentId/reconcile', apiV1RateLimiter, async (req, res) => {
  try {
    const result = await reconcileCheckoutSession({
      paymentId: req.params.paymentId,
      ipAddress: getClientIp(req),
    });
    const checkout = await buildCheckoutResponsePayload(result.payment, req);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      recovery: result.recovery,
      checkout,
    });
  } catch (err: any) {
    return res.status(err?.statusCode ?? 500).json({
      success: false,
      error: err?.message ?? 'Unable to check payment status right now',
    });
  }
});

/**
 * GET /api/public/checkout/:paymentId/stream
 * Real-time Server-Sent Events stream pushing immediate updates on settlement, observations, or QR retries.
 */
publicV1Router.get('/public/checkout/:paymentId/stream', async (req, res) => {
  const db = getDb();
  const initialPayment = await db.queryOne<any>('SELECT * FROM payments WHERE payment_id = $1', [req.params.paymentId]);
  if (!initialPayment) {
    return res.status(404).json({ success: false, error: 'Checkout session not found' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let closed = false;
  const pushUpdate = async () => {
    if (closed) return;
    try {
      const fresh = await db.queryOne<any>('SELECT * FROM payments WHERE payment_id = $1', [req.params.paymentId]);
      if (!fresh || closed) return;
      const checkout = await buildCheckoutResponsePayload(fresh, req);
      res.write(`event: checkout_update\ndata: ${JSON.stringify({ checkout })}\n\n`);
    } catch {
      // ignore transient push failure
    }
  };

  await pushUpdate();

  const unsubscribe = subscribeLiveDbChanges((evt) => {
    const matchesEntity =
      evt.entityId === initialPayment.payment_id ||
      evt.entityId === initialPayment.order_id ||
      evt.alert?.linkedPaymentId === initialPayment.payment_id ||
      evt.type === 'OBSERVATION_INGESTED';
    if (matchesEntity) {
      void pushUpdate();
    }
  });

  const keepAlive = setInterval(() => {
    if (!closed) {
      res.write(`: heartbeat ${Date.now()}\n\n`);
    }
  }, 15000);

  req.on('close', () => {
    closed = true;
    clearInterval(keepAlive);
    unsubscribe();
  });
});

/**
 * GET /api/public/checkout/:paymentId/upi-launch?app=phonepe|gpay|paytm|bhim
 * Server-side 302 launcher routing UPI app opens cleanly without exposing merchant VPA text in customer UI cards.
 */
publicV1Router.get('/public/checkout/:paymentId/upi-launch', apiV1RateLimiter, async (req, res) => {
  try {
    await expireOverduePayments();
    const db = getDb();
    const payment = await db.queryOne<any>('SELECT * FROM payments WHERE payment_id = $1', [req.params.paymentId]);
    if (!payment) {
      return res.status(404).json({ success: false, error: 'Checkout session not found' });
    }

    if (!['PENDING', 'OBSERVED', 'VERIFYING', 'REVIEW_REQUIRED'].includes(payment.status)) {
      return res.redirect(302, `/checkout/${encodeURIComponent(payment.payment_id)}`);
    }

    const { effectiveUpiId, merchantDisplayName } = await resolveCheckoutUpiConfig(payment);
    if (!effectiveUpiId) {
      return res.status(400).json({ success: false, error: 'Merchant receiving UPI ID is not configured.' });
    }

    const rawApp = typeof req.query.app === 'string' ? req.query.app.trim().toLowerCase() : '';
    const appVariant: UpiAppVariant | undefined = ALLOWED_UPI_APPS.has(rawApp as UpiAppVariant)
      ? (rawApp as UpiAppVariant)
      : undefined;

    const targetUrl = buildUpiAppDeepLink(
      {
        merchantUpiId: effectiveUpiId,
        merchantName: merchantDisplayName,
        amount: Number(payment.amount),
        currency: payment.currency,
        transactionRef: payment.transaction_ref,
        description: payment.description,
      },
      appVariant
    );

    res.setHeader('Cache-Control', 'no-store');
    return res.redirect(302, targetUrl);
  } catch {
    return res.status(500).json({ success: false, error: 'Unable to launch UPI payment intent' });
  }
});

/**
 * GET /api/pay-links/:slug
 * Public Universal Private QR portal metadata. NEVER exposes merchant UPI ID or phone number!
 */
publicV1Router.get('/pay-links/:slug', apiV1RateLimiter, async (req, res) => {
  try {
    const payLink = await getPublicPayLinkBySlug(req.params.slug);
    if (!payLink) {
      return res.status(404).json({ success: false, error: 'Universal payment QR link not found.' });
    }
    return res.json({ success: true, payLink });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load payment portal.' });
  }
});

/**
 * POST /api/pay-links/:slug/create-order
 * Creates a fresh PENDING sandbox payment order from a customer-entered custom amount on `/q/:slug`.
 */
publicV1Router.post('/pay-links/:slug/create-order', apiV1RateLimiter, async (req, res) => {
  const parsed = createPayLinkOrderSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? 'Invalid payment amount',
    });
  }
  try {
    const result = await createOrderFromPayLink(req.params.slug, parsed.data, getClientIp(req));
    return res.status(201).json({
      success: true,
      ...result,
    });
  } catch (err: any) {
    return res.status(err?.statusCode ?? 500).json({
      success: false,
      error: err?.message ?? 'Could not create payment session',
    });
  }
});

/**
 * POST /api/public/checkout/:paymentId/utr
 * Records a customer-submitted UTR strictly as UNVERIFIED metadata; NEVER confirms payment.
 */
publicV1Router.post('/public/checkout/:paymentId/utr', apiV1RateLimiter, async (req, res) => {
  const parsed = customerUtrSubmitSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Invalid UTR format' });
  }
  try {
    const result = await recordUnverifiedCustomerUtr(req.params.paymentId, parsed.data.utr, getClientIp(req));
    return res.json({ success: true, ...result });
  } catch (err: any) {
    return res.status(err?.statusCode ?? 500).json({ success: false, error: err?.message ?? 'Failed to record UTR' });
  }
});

/**
 * POST /api/webhooks/provider-settlement
 * Authoritative bank/payment-provider settlement callback verified via HMAC-SHA256 using PROVIDER_SETTLEMENT_SECRET.
 */
publicV1Router.post('/webhooks/provider-settlement', apiV1RateLimiter, async (req, res) => {
  const providerSecret = process.env.PROVIDER_SETTLEMENT_SECRET?.trim();
  if (!providerSecret) {
    return res.status(503).json({
      success: false,
      error: 'Authoritative provider settlement secret is not configured in server environment variables.',
    });
  }

  const sigHeader = req.headers['x-xorvila-provider-signature'] as string | undefined;
  const eventId = (req.headers['x-xorvila-event-id'] as string | undefined) ?? '';
  const rawBody = JSON.stringify(req.body ?? {});

  if (!sigHeader || !verifyWebhookSignature(rawBody, sigHeader, providerSecret, eventId)) {
    return res.status(401).json({ success: false, error: 'Invalid authoritative provider signature' });
  }

  const parsed = providerConfirmationSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Invalid settlement payload' });
  }

  try {
    const result = await applyAuthoritativeProviderSettlement(parsed.data, {
      source: 'AUTHORITATIVE_PROVIDER_WEBHOOK',
      ip: getClientIp(req),
    });
    return res.json({
      success: true,
      already_settled: result.alreadySettled,
      payment: formatPaymentRow(result.payment),
    });
  } catch (err: any) {
    return res.status(err?.statusCode ?? 500).json({ success: false, error: err?.message ?? 'Settlement processing failed' });
  }
});

/**
 * POST /api/webhooks/payment
 * Authorized payment provider webhook with HMAC signature, timestamp replay window, and event_id idempotency.
 */
publicV1Router.post('/webhooks/payment', apiV1RateLimiter, async (req, res) => {
  const providerSecret = process.env.PROVIDER_SETTLEMENT_SECRET?.trim();
  if (!providerSecret) {
    return res.status(503).json({
      success: false,
      error: 'Provider webhook verification secret (PROVIDER_SETTLEMENT_SECRET) is not configured.',
    });
  }

  const rawBody = (req as any).rawBody || JSON.stringify(req.body ?? {});
  const eventId =
    (req.headers['x-xorvila-event-id'] as string | undefined)?.trim() ||
    (typeof req.body?.event_id === 'string' ? req.body.event_id.trim() : '');

  if (!eventId) {
    return res.status(400).json({ success: false, error: 'Missing event_id or X-Xorvila-Event-Id header' });
  }

  const authCheck = verifyProviderWebhookAuth({
    rawBody,
    eventId,
    sigHeader: req.headers['x-xorvila-provider-signature'] as string | undefined,
    webhookSigHeader: req.headers['x-webhook-signature'] as string | undefined,
    timestampHeader: req.headers['x-webhook-timestamp'] as string | undefined,
    secret: providerSecret,
  });
  if (!authCheck.valid) {
    return res.status(401).json({ success: false, error: authCheck.reason ?? 'Invalid webhook signature' });
  }

  const parsed = providerWebhookPaymentSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? 'Invalid payment webhook payload',
    });
  }

  try {
    const result = await processVerifiedProviderPayment({
      eventId,
      eventTimestampIso: authCheck.eventTimestampIso,
      orderId: parsed.data.order_id,
      gatewayId: parsed.data.gateway_id,
      bankUtr: parsed.data.bank_utr,
      amount: parsed.data.amount,
      currency: parsed.data.currency,
      receivingAccount: parsed.data.receiving_account,
      status: parsed.data.status,
      payerName: parsed.data.payer_name,
      receiverName: parsed.data.receiver_name,
      famappTxnId: parsed.data.famapp_txn_id,
      paymentTimestamp: parsed.data.payment_timestamp,
      rawPayload: rawBody,
      source: 'AUTHORIZED_PROVIDER_WEBHOOK',
      ipAddress: getClientIp(req),
    });

    return res.json({
      success: true,
      idempotent: result.idempotent,
      credited: result.credited,
      status: result.status,
      fund_request: result.fundRequest,
    });
  } catch (err: any) {
    return res.status(err?.statusCode ?? 500).json({
      success: false,
      error: err?.message ?? 'Payment webhook processing failed',
    });
  }
});

/**
 * POST /api/webhooks/refund
 * Signed provider refund notification webhook.
 */
publicV1Router.post('/webhooks/refund', apiV1RateLimiter, async (req, res) => {
  const providerSecret = process.env.PROVIDER_SETTLEMENT_SECRET?.trim();
  if (!providerSecret) {
    return res.status(503).json({
      success: false,
      error: 'Provider webhook verification secret (PROVIDER_SETTLEMENT_SECRET) is not configured.',
    });
  }

  const rawBody = (req as any).rawBody || JSON.stringify(req.body ?? {});
  const eventId =
    (req.headers['x-xorvila-event-id'] as string | undefined)?.trim() ||
    (typeof req.body?.event_id === 'string' ? req.body.event_id.trim() : '');
  if (!eventId) {
    return res.status(400).json({ success: false, error: 'Missing event_id or X-Xorvila-Event-Id header' });
  }

  const authCheck = verifyProviderWebhookAuth({
    rawBody,
    eventId,
    sigHeader: req.headers['x-xorvila-provider-signature'] as string | undefined,
    webhookSigHeader: req.headers['x-webhook-signature'] as string | undefined,
    timestampHeader: req.headers['x-webhook-timestamp'] as string | undefined,
    secret: providerSecret,
  });
  if (!authCheck.valid) {
    return res.status(401).json({ success: false, error: authCheck.reason ?? 'Invalid webhook signature' });
  }

  const parsed = providerWebhookRefundSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? 'Invalid refund webhook payload',
    });
  }

  try {
    const result = await processFundRefund({
      orderId: parsed.data.order_id,
      refundId: parsed.data.refund_id || eventId,
      amount: parsed.data.amount,
      reason: parsed.data.reason,
      ipAddress: getClientIp(req),
    });
    return res.json({
      success: true,
      idempotent: result.idempotent,
      fund_request: result.fundRequest,
    });
  } catch (err: any) {
    return res.status(err?.statusCode ?? 500).json({
      success: false,
      error: err?.message ?? 'Refund webhook processing failed',
    });
  }
});

/**
 * POST /api/sandbox/webhook-sink
 * Built-in sandbox webhook receiver for verifying outbound HMAC-SHA256 webhook deliveries.
 */
publicV1Router.post('/sandbox/webhook-sink', (req, res) => {
  return res.status(200).json({
    received: true,
    sink: 'xorvila-sandbox-receiver',
    event_id: req.headers['x-xorvila-event-id'] ?? null,
    timestamp: new Date().toISOString(),
  });
});
