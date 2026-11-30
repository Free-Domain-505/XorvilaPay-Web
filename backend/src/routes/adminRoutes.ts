import { Router } from 'express';
import { getDb, parseJsonField, toBool } from '../database/db.ts';
import {
  getClientIp,
  requireAdminAuth,
  requireCsrfCheck,
  requireRole,
  type XorvilaRequest,
} from '../middleware/auth.ts';
import {
  adminRefundFundSchema,
  createApiKeySchema,
  createPaymentSchema,
  deepScanImapSchema,
  detectPaymentSchema,
  emailSettingsSchema,
  manualReviewSchema,
  merchantSettingsSchema,
  paymentSettingsSchema,
  providerConfirmationSchema,
  qrPreviewSchema,
  quickConnectImapSchema,
  sampleEmailIngestSchema,
  updateUserRoleSchema,
  upsertPayLinkSchema,
  webhookSettingsSchema,
} from '../validators/schemas.ts';
import {
  listAdminFundRequests,
  listAdminOrders,
  processFundRefund,
  processVerifiedProviderPayment,
} from '../services/fundWalletService.ts';
import {
  getDecryptedMerchantUpiId,
  getPrimaryMerchantId,
  getSafeSettings,
  updateEmailSettings,
  updateMerchantSettings,
  updatePaymentSettings,
  updateWebhookSettings,
} from '../services/settingsService.ts';
import {
  applyAuthoritativeProviderSettlement,
  applyManualReview,
  createPayment,
  detectPaymentStatus,
  expireOverduePayments,
  formatPaymentRow,
  getPaymentDetectionRadar,
  ingestEmailObservation,
  reconcileUnmatchedObservations,
  regenerateExpiredSandboxQr,
} from '../services/paymentService.ts';
import { generatePaymentQr } from '../services/qrService.ts';
import { computePaymentAnalytics } from '../services/analyticsService.ts';
import {
  deletePayLink,
  generateUniversalLinkQrDataUrl,
  listAdminPayLinks,
  revealPayLinkVpa,
  upsertPayLink,
} from '../services/payLinkService.ts';
import { generateApiKeyPair, isMasterEncryptionKeyConfigured } from '../security/crypto.ts';
import { uuidv7 } from '../utils/uuidv7.ts';
import { appendAuditLog } from '../services/auditService.ts';
import { deliverWebhookEventById, sendTestWebhookEvent } from '../services/webhookService.ts';
import {
  deepScanAuthorizedMailbox,
  getRealtimeWatcherStatus,
  pollAuthorizedMailbox,
  restartRealtimeImapWatcher,
  testImapConnection,
} from '../services/imapObserverService.ts';
import { getWorkerSupervisor } from '../workers/backgroundWorkers.ts';
import {
  emitLiveDbChange,
  getLiveDbSnapshot,
  subscribeLiveDbChanges,
} from '../services/liveSyncService.ts';

export const adminRouter = Router();

adminRouter.use(requireAdminAuth);
adminRouter.use(requireCsrfCheck);

function csvEscape(val: unknown): string {
  const str = val === null || val === undefined ? '' : String(val);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * GET /api/admin/dashboard
 * Real SQL aggregations, daily/monthly charts, system health, and recent transactions.
 */
adminRouter.get('/dashboard', async (_req, res) => {
  try {
    await expireOverduePayments();
    const db = getDb();
    const merchantId = await getPrimaryMerchantId();
    const settings = await getSafeSettings(merchantId);

    const [allPayments, allObservations, payLinksRows, emailState, webhookQueueRow, fundStatsRows, unmatchedObsRow, dupAttemptRow] = await Promise.all([
      db.query<any>('SELECT * FROM payments WHERE merchant_id = $1 ORDER BY created_at DESC', [merchantId]),
      db.query<any>(
        'SELECT source, extracted_amount, raw_metadata, created_at FROM payment_observations WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 500',
        [merchantId]
      ),
      db.query<any>('SELECT id, is_active FROM pay_links WHERE merchant_id = $1', [merchantId]),
      db.queryOne<any>('SELECT * FROM email_observer_state WHERE merchant_id = $1', [merchantId]),
      db.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM webhook_events WHERE merchant_id = $1 AND status IN ('PENDING', 'RETRYING')`,
        [merchantId]
      ),
      db.query<any>('SELECT status, amount FROM fund_requests WHERE merchant_id = $1', [merchantId]),
      db.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM payment_observations WHERE merchant_id = $1 AND payment_id IS NULL`,
        [merchantId]
      ),
      db.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM audit_logs WHERE merchant_id = $1 AND action = 'DUPLICATE_UTR_ATTEMPT'`,
        [merchantId]
      ),
    ]);

    const todayDateStr = new Date().toISOString().slice(0, 10);

    let totalSuccess = 0;
    let totalPending = 0;
    let totalFailed = 0;
    let totalReview = 0;
    let totalObserved = 0;
    let totalExpired = 0;
    let todayCount = 0;
    let totalSettledVolume = 0;

    for (const p of allPayments) {
      const amt = Number(p.amount);
      const dayKey = String(p.created_at).slice(0, 10);

      if (dayKey === todayDateStr) todayCount += 1;
      if (p.status === 'PAID') {
        totalSuccess += 1;
        totalSettledVolume += amt;
      } else if (['PENDING', 'VERIFYING', 'CREATED', 'PROCESSING', 'PAYMENT_DETECTED'].includes(p.status)) {
        totalPending += 1;
      } else if (p.status === 'FAILED') {
        totalFailed += 1;
      } else if (p.status === 'OBSERVED') {
        totalObserved += 1;
      } else if (p.status === 'REVIEW_REQUIRED' || p.status === 'MANUAL_REVIEW') {
        totalReview += 1;
      } else if (p.status === 'EXPIRED') {
        totalExpired += 1;
      }
    }

    let totalFundsAdded = 0;
    let pendingFundRequests = 0;
    let manualReviewFunds = 0;
    for (const fr of fundStatsRows) {
      if (fr.status === 'PAID') totalFundsAdded += Number(fr.amount);
      else if (['CREATED', 'PENDING', 'PROCESSING', 'PAYMENT_DETECTED', 'VERIFYING'].includes(fr.status)) pendingFundRequests += 1;
      else if (fr.status === 'MANUAL_REVIEW') manualReviewFunds += 1;
    }

    const analytics = computePaymentAnalytics({
      payments: allPayments.map((p) => ({
        amount: Number(p.amount),
        status: p.status,
        created_at: p.created_at,
        paid_at: p.paid_at,
        pay_link_id: p.pay_link_id ?? null,
      })),
      observations: allObservations.map((o) => {
        const meta = parseJsonField<Record<string, any>>(o.raw_metadata, {});
        return {
          source: o.source,
          extracted_amount: o.extracted_amount !== null ? Number(o.extracted_amount) : null,
          upiApp: meta?.upiApp ?? null,
          created_at: o.created_at,
        };
      }),
      payLinksSummary: {
        activeLinks: payLinksRows.filter((r) => toBool(r.is_active)).length,
        totalLinks: payLinksRows.length,
      },
    });

    const totalTransactions = allPayments.length;
    const finalizedCount = totalSuccess + totalFailed + totalExpired;
    const successRate = finalizedCount > 0 ? Number(((totalSuccess / finalizedCount) * 100).toFixed(1)) : 0;

    const dbHealth = await db.healthCheck();
    const workers = getWorkerSupervisor().getHealthSnapshot();
    const watcherStatus = getRealtimeWatcherStatus();
    const effectiveListenerStatus = settings.email.imap_password_needs_reentry
      ? 'NEEDS_PASSWORD_REENTRY'
      : watcherStatus.state === 'LISTENING'
      ? 'LISTENING'
      : emailState?.status ?? 'IDLE';

    return res.json({
      success: true,
      environment: settings.merchant.environment,
      merchant_name: settings.merchant.display_name,
      kpis: {
        total_transactions: totalTransactions,
        successful_payments: totalSuccess,
        pending_transactions: totalPending,
        failed_transactions: totalFailed,
        observed_payments: totalObserved,
        review_required_transactions: totalReview + manualReviewFunds,
        expired_transactions: totalExpired,
        total_observed_notifications: allObservations.length,
        today_transactions: todayCount,
        success_rate: successRate,
        settled_volume: Number(totalSettledVolume.toFixed(2)),
        total_funds_added: Number((totalFundsAdded > 0 ? totalFundsAdded : totalSettledVolume).toFixed(2)),
        pending_fund_requests: pendingFundRequests || totalPending,
        unmatched_transactions: Number(unmatchedObsRow?.cnt ?? 0) + manualReviewFunds,
        duplicate_transaction_attempts: Number(dupAttemptRow?.cnt ?? 0) + Number(emailState?.duplicate_skipped ?? 0),
        email_listener_status: effectiveListenerStatus,
        payment_provider_status: process.env.PROVIDER_SETTLEMENT_SECRET?.trim() ? 'WEBHOOK_ARMED' : 'SANDBOX_STANDBY',
        currency: settings.merchant.default_currency,
      },
      charts: {
        daily: analytics.daily_7d.map((d) => ({
          date: d.date,
          total: d.total,
          paid: d.paid,
          observed: d.observed,
          failed: d.failed,
          volume: d.volume,
        })),
        monthly: analytics.monthly.map((m) => ({
          month: m.month,
          total: m.total,
          paid: m.paid,
          volume: m.volume,
        })),
      },
      analytics,
      health_summary: {
        api: { status: 'HEALTHY', uptimeSeconds: Math.floor(process.uptime()) },
        database: dbHealth,
        email_observer: {
          status: effectiveListenerStatus,
          imap_configured: Boolean(settings.email.imap_hostname && settings.email.has_imap_password),
          last_poll_at: emailState?.last_poll_at ?? null,
          last_success_at: emailState?.last_success_at ?? null,
          last_processed_email_at: emailState?.last_processed_email_at ?? null,
          processed_count: Number(emailState?.processed_count ?? 0),
          parse_errors_count: Number(emailState?.parse_errors_count ?? 0),
          duplicate_skipped: Number(emailState?.duplicate_skipped ?? 0),
          connection_failures_count: Number(emailState?.connection_failures_count ?? 0),
        },
        webhook_worker: {
          status: workers.webhookDelivery.status,
          queue_length: Number(webhookQueueRow?.cnt ?? 0),
          last_success_at: workers.webhookDelivery.lastSuccessAt,
        },
      },
      recent_transactions: allPayments.slice(0, 8).map(formatPaymentRow),
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load dashboard overview' });
  }
});

/**
 * GET /api/admin/transactions
 */
adminRouter.get('/transactions', async (req, res) => {
  try {
    await expireOverduePayments();
    const db = getDb();
    const merchantId = await getPrimaryMerchantId();

    const search = String(req.query.search ?? '').trim().toLowerCase();
    const status = String(req.query.status ?? '').trim().toUpperCase();
    const dateFrom = String(req.query.dateFrom ?? '').trim();
    const dateTo = String(req.query.dateTo ?? '').trim();
    const minAmount = req.query.minAmount ? Number(req.query.minAmount) : null;
    const maxAmount = req.query.maxAmount ? Number(req.query.maxAmount) : null;
    const sortBy = String(req.query.sortBy ?? 'created_at');
    const sortDir = String(req.query.sortDir ?? 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';

    let rows = await db.query<any>(
      `SELECT p.*, f.user_id AS fund_user_id, f.gateway_txn_id AS fund_gateway_txn_id, f.bank_utr AS fund_bank_utr
       FROM payments p
       LEFT JOIN fund_requests f ON f.payment_id = p.payment_id
       WHERE p.merchant_id = $1
       ORDER BY p.created_at DESC`,
      [merchantId]
    );

    if (search) {
      rows = rows.filter(
        (r) =>
          String(r.payment_id).toLowerCase().includes(search) ||
          String(r.order_id).toLowerCase().includes(search) ||
          String(r.transaction_ref).toLowerCase().includes(search) ||
          String(r.provider_reference ?? '').toLowerCase().includes(search) ||
          String(r.fund_bank_utr ?? '').toLowerCase().includes(search) ||
          String(r.fund_gateway_txn_id ?? '').toLowerCase().includes(search) ||
          String(r.unverified_customer_utr ?? '').toLowerCase().includes(search) ||
          String(r.description ?? '').toLowerCase().includes(search)
      );
    }
    if (status && status !== 'ALL') {
      rows = rows.filter((r) => r.status === status);
    }
    if (dateFrom) {
      rows = rows.filter((r) => String(r.created_at).slice(0, 10) >= dateFrom);
    }
    if (dateTo) {
      rows = rows.filter((r) => String(r.created_at).slice(0, 10) <= dateTo);
    }
    if (minAmount !== null && Number.isFinite(minAmount)) {
      rows = rows.filter((r) => Number(r.amount) >= minAmount);
    }
    if (maxAmount !== null && Number.isFinite(maxAmount)) {
      rows = rows.filter((r) => Number(r.amount) <= maxAmount);
    }

    rows.sort((a, b) => {
      let cmp = 0;
      if (sortBy === 'amount') {
        cmp = Number(a.amount) - Number(b.amount);
      } else if (sortBy === 'status') {
        cmp = String(a.status).localeCompare(String(b.status));
      } else if (sortBy === 'order_id') {
        cmp = String(a.order_id).localeCompare(String(b.order_id));
      } else {
        cmp = String(a.created_at).localeCompare(String(b.created_at));
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });

    return res.json({
      success: true,
      total: rows.length,
      transactions: rows.map((r) => ({
        ...formatPaymentRow(r),
        user_id: r.fund_user_id ?? null,
        gateway_txn_id: r.fund_gateway_txn_id ?? null,
        bank_utr: r.fund_bank_utr ?? r.provider_reference ?? null,
      })),
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load transactions' });
  }
});

/**
 * GET /api/admin/transactions/export
 */
adminRouter.get('/transactions/export', async (_req, res) => {
  try {
    const db = getDb();
    const merchantId = await getPrimaryMerchantId();
    const rows = await db.query<any>(
      'SELECT * FROM payments WHERE merchant_id = $1 ORDER BY created_at DESC',
      [merchantId]
    );

    const headers = [
      'payment_id',
      'order_id',
      'transaction_ref',
      'amount',
      'currency',
      'status',
      'environment',
      'provider_reference',
      'created_at',
      'expires_at',
      'updated_at',
    ];
    const lines = [
      headers.join(','),
      ...rows.map((r) => headers.map((h) => csvEscape(r[h])).join(',')),
    ];

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="xorvila-pay-transactions.csv"');
    return res.send(lines.join('\n'));
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to export CSV' });
  }
});

/**
 * GET /api/admin/transactions/:paymentId
 */
adminRouter.get('/transactions/:paymentId', async (req, res) => {
  try {
    const db = getDb();
    const payment = await db.queryOne<any>('SELECT * FROM payments WHERE payment_id = $1', [req.params.paymentId]);
    if (!payment) {
      return res.status(404).json({ success: false, error: 'Transaction not found' });
    }

    const [observations, reconciliations, webhookEvents, auditLogs] = await Promise.all([
      db.query<any>('SELECT * FROM payment_observations WHERE payment_id = $1 ORDER BY created_at DESC', [payment.id]),
      db.query<any>(
        `SELECT r.*, u.email AS reviewed_by_email
         FROM reconciliations r
         LEFT JOIN users u ON u.id = r.reviewed_by_user_id
         WHERE r.payment_id = $1 ORDER BY r.created_at DESC`,
        [payment.id]
      ),
      db.query<any>('SELECT * FROM webhook_events WHERE payment_id = $1 ORDER BY created_at DESC', [payment.id]),
      db.query<any>(
        'SELECT * FROM audit_logs WHERE entity_id = $1 ORDER BY created_at DESC LIMIT 30',
        [payment.payment_id]
      ),
    ]);

    const settings = await getSafeSettings(payment.merchant_id);
    const hideUpiId = settings.merchant.hide_upi_id_from_qr === true;
    const merchantUpiId = hideUpiId ? null : ((await getDecryptedMerchantUpiId(payment.merchant_id)) || '7667021900@fam');
    const qr =
      payment.qr_payload && settings.payment.qr_generation_enabled
        ? await generatePaymentQr({
            paymentId: payment.payment_id,
            transactionRef: payment.transaction_ref,
            amount: Number(payment.amount),
            currency: payment.currency,
            merchantDisplayName: settings.merchant.display_name,
            environment: payment.environment === 'LIVE' ? 'LIVE' : 'SANDBOX',
            hideUpiId,
            merchantUpiId,
            description: payment.description,
          })
        : null;

    return res.json({
      success: true,
      transaction: formatPaymentRow(payment),
      qr,
      observations: observations.map((o) => ({
        ...o,
        extracted_amount: o.extracted_amount !== null ? Number(o.extracted_amount) : null,
        raw_metadata: parseJsonField(o.raw_metadata, null),
      })),
      reconciliations: reconciliations.map((r) => ({
        ...r,
        amount_matches: r.amount_matches === null ? null : toBool(r.amount_matches),
        reference_matches: r.reference_matches === null ? null : toBool(r.reference_matches),
        within_expiry_window: r.within_expiry_window === null ? null : toBool(r.within_expiry_window),
        is_manual_override: toBool(r.is_manual_override),
      })),
      webhook_events: webhookEvents.map((w) => ({
        ...w,
        payload: parseJsonField(w.payload, null),
      })),
      audit_logs: auditLogs.map((a) => ({
        ...a,
        details: parseJsonField(a.details, null),
      })),
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load transaction details' });
  }
});

/**
 * POST /api/admin/payments (Used by QR Generator & Dashboard Payment Creator)
 */
adminRouter.post(
  '/payments',
  requireRole(['SUPER_ADMIN', 'ADMIN', 'OPERATOR']),
  async (req: XorvilaRequest, res) => {
    const parsed = createPaymentSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: parsed.error.issues[0]?.message ?? 'Invalid payment parameters',
      });
    }

    const idempotencyKey = (req.headers['idempotency-key'] as string | undefined)?.trim();

    try {
      const result = await createPayment({
        ...parsed.data,
        idempotencyKey: idempotencyKey || undefined,
        actorUserId: req.adminUser!.id,
        ipAddress: getClientIp(req),
      });

      if (!result.replayed) {
        emitLiveDbChange({
          type: 'PAYMENT_CREATED',
          entity: 'Payment',
          entityId: result.payment.payment_id,
          actor: req.adminUser!.username,
          summary: `Created ${result.payment.currency} ${result.payment.amount} (${result.payment.order_id})`,
        });
      }

      return res.status(result.replayed ? 200 : 201).json({
        success: true,
        replayed: result.replayed,
        payment: formatPaymentRow(result.payment),
        qr: result.qr,
        checkout_url: result.checkout_url,
      });
    } catch (err: any) {
      return res.status(err?.statusCode ?? 500).json({
        success: false,
        error: err?.message ?? 'Failed to create sandbox payment',
      });
    }
  }
);

/**
 * POST /api/admin/payments/:paymentId/regenerate-qr
 */
adminRouter.post(
  '/payments/:paymentId/regenerate-qr',
  requireRole(['SUPER_ADMIN', 'ADMIN', 'OPERATOR']),
  async (req: XorvilaRequest, res) => {
    try {
      const result = await regenerateExpiredSandboxQr(req.params.paymentId, {
        userId: req.adminUser!.id,
        email: req.adminUser!.email,
        ip: getClientIp(req),
      });
      emitLiveDbChange({
        type: 'PAYMENT_UPDATED',
        entity: 'Payment',
        entityId: result.payment.payment_id,
        actor: req.adminUser!.username,
        summary: `Regenerated QR for ${result.payment.payment_id}`,
      });
      return res.json({
        success: true,
        payment: formatPaymentRow(result.payment),
        qr: result.qr,
      });
    } catch (err: any) {
      return res.status(err?.statusCode ?? 500).json({
        success: false,
        error: err?.message ?? 'Failed to regenerate QR',
      });
    }
  }
);

/**
 * POST /api/admin/payments/:paymentId/provider-settle
 * Simulates an authoritative payment-provider settlement callback strictly in SANDBOX mode.
 */
adminRouter.post(
  '/payments/:paymentId/provider-settle',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    const db = getDb();
    const payment = await db.queryOne<any>('SELECT * FROM payments WHERE payment_id = $1', [req.params.paymentId]);
    if (!payment) {
      return res.status(404).json({ success: false, error: 'Payment not found' });
    }
    if (payment.environment !== 'SANDBOX') {
      return res.status(403).json({
        success: false,
        error: 'Live payments can only be settled via signed bank/provider webhooks, never from the dashboard.',
      });
    }

    const parsed = providerConfirmationSchema.safeParse({
      payment_id: payment.payment_id,
      provider_reference: req.body?.provider_reference || `NPCI-SBX-${Date.now().toString().slice(-7)}`,
      settlement_status: req.body?.settlement_status || 'PAID',
      amount: Number(payment.amount),
      currency: payment.currency,
    });
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Invalid input' });
    }

    try {
      const result = await applyAuthoritativeProviderSettlement(parsed.data, {
        source: `SANDBOX_AUTHORITATIVE_SIMULATOR (${req.adminUser!.email})`,
        userId: req.adminUser!.id,
        ip: getClientIp(req),
      });
      emitLiveDbChange({
        type: 'PAYMENT_UPDATED',
        entity: 'Payment',
        entityId: result.payment.payment_id,
        actor: req.adminUser!.username,
        summary: `Settled ${result.payment.payment_id} -> ${result.payment.status}`,
      });
      return res.json({
        success: true,
        payment: formatPaymentRow(result.payment),
      });
    } catch (err: any) {
      return res.status(err?.statusCode ?? 500).json({
        success: false,
        error: err?.message ?? 'Authoritative settlement failed',
      });
    }
  }
);

/**
 * Settings Manager endpoints
 */
adminRouter.get('/settings', async (_req, res) => {
  try {
    const settings = await getSafeSettings();
    return res.json({ success: true, settings });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load settings' });
  }
});

adminRouter.put(
  '/settings/merchant',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    const parsed = merchantSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Invalid merchant settings' });
    }
    try {
      const merchantId = await getPrimaryMerchantId();
      const settings = await updateMerchantSettings(merchantId, parsed.data, {
        userId: req.adminUser!.id,
        email: req.adminUser!.email,
        ip: getClientIp(req),
      });
      emitLiveDbChange({
        type: 'SETTINGS_UPDATED',
        entity: 'MerchantSettings',
        actor: req.adminUser!.username,
        summary: 'Updated merchant settings',
      });
      return res.json({ success: true, settings });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message ?? 'Failed to save merchant settings' });
    }
  }
);

adminRouter.put(
  '/settings/payment',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    const parsed = paymentSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Invalid payment settings' });
    }
    try {
      const merchantId = await getPrimaryMerchantId();
      const settings = await updatePaymentSettings(merchantId, parsed.data, {
        userId: req.adminUser!.id,
        email: req.adminUser!.email,
        ip: getClientIp(req),
      });
      emitLiveDbChange({
        type: 'SETTINGS_UPDATED',
        entity: 'PaymentSettings',
        actor: req.adminUser!.username,
        summary: 'Updated payment settings',
      });
      return res.json({ success: true, settings });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message ?? 'Failed to save payment settings' });
    }
  }
);

adminRouter.put(
  '/settings/email',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    const parsed = emailSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Invalid email settings' });
    }
    try {
      const merchantId = await getPrimaryMerchantId();
      const settings = await updateEmailSettings(merchantId, parsed.data, {
        userId: req.adminUser!.id,
        email: req.adminUser!.email,
        ip: getClientIp(req),
      });
      void restartRealtimeImapWatcher();
      emitLiveDbChange({
        type: 'SETTINGS_UPDATED',
        entity: 'EmailSettings',
        actor: req.adminUser!.username,
        summary: 'Updated IMAP observer settings & restarted live listener',
      });
      return res.json({ success: true, settings, realtime_watcher: getRealtimeWatcherStatus() });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message ?? 'Failed to save email settings' });
    }
  }
);

adminRouter.put(
  '/settings/webhook',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    const parsed = webhookSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Invalid webhook settings' });
    }
    try {
      const merchantId = await getPrimaryMerchantId();
      const settings = await updateWebhookSettings(merchantId, parsed.data, {
        userId: req.adminUser!.id,
        email: req.adminUser!.email,
        ip: getClientIp(req),
      });
      emitLiveDbChange({
        type: 'SETTINGS_UPDATED',
        entity: 'WebhookSettings',
        actor: req.adminUser!.username,
        summary: 'Updated webhook settings',
      });
      return res.json({ success: true, settings });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message ?? 'Failed to save webhook settings' });
    }
  }
);

adminRouter.put(
  '/settings',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    try {
      const merchantId = await getPrimaryMerchantId();
      const body = req.body ?? {};
      const actor = { userId: req.adminUser!.id, email: req.adminUser!.email, ip: getClientIp(req) };
      let updated = await getSafeSettings(merchantId);

      if (body.merchant) {
        const p = merchantSettingsSchema.safeParse(body.merchant);
        if (!p.success) {
          return res.status(400).json({ success: false, error: p.error.issues[0]?.message ?? 'Invalid merchant settings' });
        }
        updated = await updateMerchantSettings(merchantId, p.data, actor);
      }
      if (body.payment) {
        const p = paymentSettingsSchema.safeParse(body.payment);
        if (!p.success) {
          return res.status(400).json({ success: false, error: p.error.issues[0]?.message ?? 'Invalid payment settings' });
        }
        updated = await updatePaymentSettings(merchantId, p.data, actor);
      }
      if (body.email) {
        const p = emailSettingsSchema.safeParse(body.email);
        if (!p.success) {
          return res.status(400).json({ success: false, error: p.error.issues[0]?.message ?? 'Invalid email settings' });
        }
        updated = await updateEmailSettings(merchantId, p.data, actor);
        void restartRealtimeImapWatcher();
      }
      if (body.webhook) {
        const p = webhookSettingsSchema.safeParse(body.webhook);
        if (!p.success) {
          return res.status(400).json({ success: false, error: p.error.issues[0]?.message ?? 'Invalid webhook settings' });
        }
        updated = await updateWebhookSettings(merchantId, p.data, actor);
      }

      emitLiveDbChange({
        type: 'SETTINGS_UPDATED',
        entity: 'SystemSettings',
        actor: req.adminUser!.username,
        summary: 'Updated unified gateway settings',
      });
      return res.json({ success: true, settings: updated });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message ?? 'Failed to update settings' });
    }
  }
);

/**
 * Fund Requests, Orders & Parsed Email Monitor Admin Endpoints
 */
adminRouter.get('/funds', async (req, res) => {
  try {
    await expireOverduePayments();
    const funds = await listAdminFundRequests({
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    return res.json({ success: true, total: funds.length, funds });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load admin fund requests' });
  }
});

adminRouter.post(
  '/funds/:orderId/refund',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    const parsed = adminRefundFundSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Invalid refund payload' });
    }
    try {
      const result = await processFundRefund({
        orderId: req.params.orderId,
        refundId: `adm_ref_${Date.now()}`,
        reason: parsed.data.reason,
        actorUserId: req.adminUser!.id,
        ipAddress: getClientIp(req),
      });
      return res.json({ success: true, idempotent: result.idempotent, fund_request: result.fundRequest });
    } catch (err: any) {
      return res.status(err?.statusCode ?? 500).json({ success: false, error: err?.message ?? 'Refund failed' });
    }
  }
);

adminRouter.post(
  '/funds/:orderId/sandbox-verify',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    try {
      const db = getDb();
      const merchantId = await getPrimaryMerchantId();
      const settings = await getSafeSettings(merchantId);
      if (settings.merchant.environment !== 'SANDBOX') {
        return res.status(403).json({
          success: false,
          error: 'Sandbox verification simulation is strictly disabled in LIVE mode.',
        });
      }
      const fundReq = await db.queryOne<any>('SELECT * FROM fund_requests WHERE order_id = $1', [req.params.orderId]);
      if (!fundReq) {
        return res.status(404).json({ success: false, error: 'Fund request not found' });
      }
      const gatewayId = String(req.body?.gateway_id || `GW-SBX-${Date.now().toString().slice(-6)}`).trim();
      const bankUtr = String(req.body?.bank_utr || `007573${Math.floor(100000 + Math.random() * 899999)}`).trim();
      const payload = {
        order_id: fundReq.order_id,
        gateway_id: gatewayId,
        bank_utr: bankUtr,
        amount: Number(fundReq.amount),
        currency: fundReq.currency,
        status: 'PAID',
      };
      const result = await processVerifiedProviderPayment({
        eventId: `sbx_evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        eventTimestampIso: new Date().toISOString(),
        orderId: payload.order_id,
        gatewayId: payload.gateway_id,
        bankUtr: payload.bank_utr,
        amount: payload.amount,
        currency: payload.currency,
        status: 'PAID',
        rawPayload: JSON.stringify(payload),
        source: `SANDBOX_UTR_VERIFIER (${req.adminUser!.email})`,
        ipAddress: getClientIp(req),
      });
      return res.json({ success: true, ...result });
    } catch (err: any) {
      return res.status(err?.statusCode ?? 500).json({
        success: false,
        error: err?.message ?? 'Sandbox UTR verification failed',
      });
    }
  }
);

adminRouter.get('/orders', async (req, res) => {
  try {
    await expireOverduePayments();
    const orders = await listAdminOrders({
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    return res.json({ success: true, total: orders.length, orders });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load payment orders' });
  }
});

adminRouter.get('/emails', async (_req, res) => {
  try {
    const db = getDb();
    const merchantId = await getPrimaryMerchantId();
    const [state, emails] = await Promise.all([
      db.queryOne<any>('SELECT * FROM email_observer_state WHERE merchant_id = $1', [merchantId]),
      db.query<any>(
        `SELECT * FROM payment_emails WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 100`,
        [merchantId]
      ),
    ]);
    return res.json({
      success: true,
      telemetry: {
        status: state?.status ?? 'IDLE',
        last_successful_fetch: state?.last_success_at ?? null,
        last_processed_email: state?.last_processed_email_at ?? null,
        last_processed_subject: state?.last_processed_subject ?? null,
        processed_emails_count: Number(state?.processed_count ?? 0),
        parsing_errors_count: Number(state?.parse_errors_count ?? 0),
        duplicate_emails_count: Number(state?.duplicate_skipped ?? 0),
        connection_failures_count: Number(state?.connection_failures_count ?? 0),
        last_error: state?.last_error ?? null,
      },
      emails: emails.map((e) => ({
        ...e,
        received_amount: e.received_amount !== null ? Number(e.received_amount) : null,
        updated_balance: e.updated_balance !== null ? Number(e.updated_balance) : null,
        is_duplicate: toBool(e.is_duplicate),
        raw_metadata: parseJsonField(e.raw_metadata, null),
      })),
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load parsed payment emails' });
  }
});

/**
 * FamPay Email Observer endpoints
 */
adminRouter.get('/email-observer', async (_req, res) => {
  try {
    const db = getDb();
    const merchantId = await getPrimaryMerchantId();
    const [settings, state, observations, parsedEmails, detectionRadar] = await Promise.all([
      getSafeSettings(merchantId),
      db.queryOne<any>('SELECT * FROM email_observer_state WHERE merchant_id = $1', [merchantId]),
      db.query<any>(
        `SELECT o.*, p.payment_id AS linked_payment_id, p.order_id AS linked_order_id, p.status AS linked_payment_status
         FROM payment_observations o
         LEFT JOIN payments p ON p.id = o.payment_id
         WHERE o.merchant_id = $1
         ORDER BY o.created_at DESC LIMIT 80`,
        [merchantId]
      ),
      db.query<any>(
        `SELECT * FROM payment_emails WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 60`,
        [merchantId]
      ),
      getPaymentDetectionRadar(merchantId),
    ]);

    const effectiveStatus = settings.email.imap_password_needs_reentry
      ? 'NEEDS_PASSWORD_REENTRY'
      : state?.status ?? 'IDLE';

    return res.json({
      success: true,
      config: settings.email,
      state: {
        ...(state ?? {
          processed_count: 0,
          duplicate_skipped: 0,
          parse_errors_count: 0,
          connection_failures_count: 0,
        }),
        status: effectiveStatus,
      },
      realtime_watcher: getRealtimeWatcherStatus(),
      detection_radar: detectionRadar,
      parsed_emails: parsedEmails.map((e) => ({
        ...e,
        received_amount: e.received_amount !== null ? Number(e.received_amount) : null,
        updated_balance: e.updated_balance !== null ? Number(e.updated_balance) : null,
        is_duplicate: toBool(e.is_duplicate),
        raw_metadata: parseJsonField(e.raw_metadata, null),
      })),
      observations: observations.map((o) => ({
        ...o,
        extracted_amount: o.extracted_amount !== null ? Number(o.extracted_amount) : null,
        raw_metadata: parseJsonField(o.raw_metadata, null),
      })),
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load email observer state' });
  }
});

/**
 * POST /api/admin/email-observer/quick-connect
 * 1-click encrypted Gmail/IMAP setup for instant FamApp (no-reply@famapp.in) incoming payment alerts.
 */
adminRouter.post(
  '/email-observer/quick-connect',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    const parsed = quickConnectImapSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: parsed.error.issues[0]?.message ?? 'Invalid IMAP quick-connect details',
      });
    }

    try {
      const merchantId = await getPrimaryMerchantId();
      const current = await getSafeSettings(merchantId);
      const mergedSenders = Array.from(
        new Set([
          parsed.data.allowed_sender.toLowerCase(),
          'no-reply@famapp.in',
          'alerts@famapp.in',
          ...current.email.allowed_sender_addresses,
        ])
      );

      const settings = await updateEmailSettings(
        merchantId,
        {
          imap_hostname: parsed.data.imap_hostname,
          imap_port: parsed.data.imap_port,
          imap_username: parsed.data.imap_username,
          imap_password: parsed.data.imap_password,
          imap_encryption_mode: 'TLS',
          mailbox_folder: parsed.data.mailbox_folder,
          polling_interval_seconds: parsed.data.polling_interval_seconds,
          allowed_sender_addresses: mergedSenders,
        },
        {
          userId: req.adminUser!.id,
          email: req.adminUser!.email,
          ip: getClientIp(req),
        }
      );

      const testResult = await testImapConnection(merchantId);
      let pollResult = null;
      if (testResult.connected) {
        await restartRealtimeImapWatcher();
        pollResult = await pollAuthorizedMailbox(merchantId);
      }

      emitLiveDbChange({
        type: 'SETTINGS_UPDATED',
        entity: 'EmailObserver',
        actor: req.adminUser!.username,
        summary: testResult.connected
          ? `Connected read-only IMAP (${parsed.data.imap_username}) for instant alerts`
          : `Saved encrypted IMAP credentials (${parsed.data.imap_username})`,
      });

      return res.json({
        success: testResult.connected,
        connected: testResult.connected,
        test_result: testResult,
        poll_result: pollResult,
        realtime_watcher: getRealtimeWatcherStatus(),
        config: settings.email,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message ?? 'Failed to configure Gmail IMAP quick-connect',
      });
    }
  }
);

adminRouter.post(
  '/email-observer/test-connection',
  requireRole(['SUPER_ADMIN', 'ADMIN', 'OPERATOR']),
  async (_req, res) => {
    const result = await testImapConnection();
    return res.json({ success: result.connected, result });
  }
);

adminRouter.post(
  '/email-observer/poll',
  requireRole(['SUPER_ADMIN', 'ADMIN', 'OPERATOR']),
  async (_req, res) => {
    const result = await pollAuthorizedMailbox();
    return res.json({ success: !result.error, result });
  }
);

adminRouter.post(
  '/email-observer/ingest-sample',
  requireRole(['SUPER_ADMIN', 'ADMIN', 'OPERATOR']),
  async (req: XorvilaRequest, res) => {
    const parsed = sampleEmailIngestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Invalid email payload' });
    }
    try {
      const result = await ingestEmailObservation(
        {
          messageId: parsed.data.message_id,
          from: parsed.data.from,
          subject: parsed.data.subject,
          body: parsed.data.body,
          date: parsed.data.date,
        },
        { actorUserId: req.adminUser!.id, ipAddress: getClientIp(req) }
      );
      return res.json({ success: true, result });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message ?? 'Email observation ingestion failed' });
    }
  }
);

/**
 * POST /api/admin/email-observer/detect-payment
 * Runs 6-point forensic IMAP payment detection ("is payment done or not?") for any payment ID, order ID, amount, or UTR.
 * Optionally performs a live read-only IMAP scan first.
 */
adminRouter.post(
  '/email-observer/detect-payment',
  requireRole(['SUPER_ADMIN', 'ADMIN', 'OPERATOR', 'AUDITOR']),
  async (req: XorvilaRequest, res) => {
    const parsed = detectPaymentSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: parsed.error.issues[0]?.message ?? 'Invalid payment detection query',
      });
    }

    try {
      const merchantId = await getPrimaryMerchantId();
      let liveScan: { polled: boolean; processed: number; skipped: number; error?: string } | null = null;
      let reconcile: { evaluated: number; matchedCount: number } | null = null;

      if (parsed.data.scan_live_mailbox && req.adminUser!.role !== 'AUDITOR') {
        liveScan = await pollAuthorizedMailbox(merchantId);
        reconcile = await reconcileUnmatchedObservations(merchantId);
      }

      const report = await detectPaymentStatus({
        merchantId,
        payment_id: parsed.data.payment_id,
        order_id: parsed.data.order_id,
        amount: parsed.data.amount,
        utr: parsed.data.utr,
      });

      return res.json({
        success: true,
        report,
        live_scan: liveScan,
        reconcile,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message ?? 'Failed to run payment detection check',
      });
    }
  }
);

/**
 * POST /api/admin/email-observer/deep-scan
 * Performs a read-only IMAP historical scan (1..168 hours) for allowlisted senders, deduplicated by Message-ID.
 */
adminRouter.post(
  '/email-observer/deep-scan',
  requireRole(['SUPER_ADMIN', 'ADMIN', 'OPERATOR']),
  async (req: XorvilaRequest, res) => {
    const parsed = deepScanImapSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: parsed.error.issues[0]?.message ?? 'Invalid deep scan parameters',
      });
    }

    try {
      const merchantId = await getPrimaryMerchantId();
      const scanResult = await deepScanAuthorizedMailbox({
        merchantId,
        lookbackHours: parsed.data.lookback_hours,
      });
      const reconcile = await reconcileUnmatchedObservations(merchantId);

      if (scanResult.processed > 0 || reconcile.matchedCount > 0) {
        emitLiveDbChange({
          type: 'PAYMENT_UPDATED',
          entity: 'EmailObserver',
          actor: req.adminUser!.username,
          summary: `Deep scan (${parsed.data.lookback_hours}h): ${scanResult.processed} new alert(s), ${reconcile.matchedCount} matched`,
        });
      }

      return res.json({
        success: scanResult.scanned,
        result: scanResult,
        reconcile,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message ?? 'Deep mailbox scan failed',
      });
    }
  }
);

/**
 * POST /api/admin/email-observer/reconcile-all
 * Re-evaluates previously unmatched incoming email alerts against open payments.
 */
adminRouter.post(
  '/email-observer/reconcile-all',
  requireRole(['SUPER_ADMIN', 'ADMIN', 'OPERATOR']),
  async (req: XorvilaRequest, res) => {
    try {
      const merchantId = await getPrimaryMerchantId();
      const result = await reconcileUnmatchedObservations(merchantId);
      if (result.matchedCount > 0) {
        emitLiveDbChange({
          type: 'PAYMENT_UPDATED',
          entity: 'Reconciliation',
          actor: req.adminUser!.username,
          summary: `Re-matched ${result.matchedCount} observation(s) to open payments`,
        });
      }
      return res.json({ success: true, result });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message ?? 'Failed to re-match observations',
      });
    }
  }
);

/**
 * Reconciliation endpoints
 */
adminRouter.get('/reconciliation', async (_req, res) => {
  try {
    const db = getDb();
    const merchantId = await getPrimaryMerchantId();

    const [history, unmatchedObservations, reviewPayments] = await Promise.all([
      db.query<any>(
        `SELECT r.*, p.payment_id AS ext_payment_id, p.order_id, p.transaction_ref, p.amount AS payment_amount, p.status AS current_status,
                o.extracted_amount, o.extracted_utr, o.sender_address, u.email AS reviewed_by_email
         FROM reconciliations r
         LEFT JOIN payments p ON p.id = r.payment_id
         LEFT JOIN payment_observations o ON o.id = r.observation_id
         LEFT JOIN users u ON u.id = r.reviewed_by_user_id
         WHERE r.merchant_id = $1
         ORDER BY r.created_at DESC LIMIT 100`,
        [merchantId]
      ),
      db.query<any>(
        `SELECT * FROM payment_observations
         WHERE merchant_id = $1 AND payment_id IS NULL
         ORDER BY created_at DESC LIMIT 50`,
        [merchantId]
      ),
      db.query<any>(
        `SELECT * FROM payments
         WHERE merchant_id = $1 AND status IN ('OBSERVED', 'REVIEW_REQUIRED', 'VERIFYING')
         ORDER BY updated_at DESC LIMIT 50`,
        [merchantId]
      ),
    ]);

    return res.json({
      success: true,
      history: history.map((r) => ({
        ...r,
        payment_amount: r.payment_amount !== null ? Number(r.payment_amount) : null,
        extracted_amount: r.extracted_amount !== null ? Number(r.extracted_amount) : null,
        amount_matches: r.amount_matches === null ? null : toBool(r.amount_matches),
        reference_matches: r.reference_matches === null ? null : toBool(r.reference_matches),
        within_expiry_window: r.within_expiry_window === null ? null : toBool(r.within_expiry_window),
        is_manual_override: toBool(r.is_manual_override),
      })),
      unmatched_observations: unmatchedObservations.map((o) => ({
        ...o,
        extracted_amount: o.extracted_amount !== null ? Number(o.extracted_amount) : null,
      })),
      pending_review_payments: reviewPayments.map(formatPaymentRow),
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load reconciliation data' });
  }
});

adminRouter.post(
  '/reconciliation/manual-review',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    const parsed = manualReviewSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Invalid review input' });
    }
    try {
      const result = await applyManualReview(parsed.data, {
        userId: req.adminUser!.id,
        email: req.adminUser!.email,
        ip: getClientIp(req),
      });
      emitLiveDbChange({
        type: 'PAYMENT_UPDATED',
        entity: 'Reconciliation',
        entityId: result.payment_id,
        actor: req.adminUser!.username,
        summary: `Manual review updated ${result.payment_id} -> ${result.status}`,
      });
      return res.json({ success: true, result });
    } catch (err: any) {
      return res.status(err?.statusCode ?? 500).json({ success: false, error: err?.message ?? 'Manual review failed' });
    }
  }
);

/**
 * API Key Management endpoints
 */
adminRouter.get('/api-keys', async (_req, res) => {
  try {
    const db = getDb();
    const merchantId = await getPrimaryMerchantId();
    const rows = await db.query<any>(
      `SELECT id, name, key_prefix, scopes, is_revoked, expires_at, last_used_at, created_at, revoked_at
       FROM api_keys WHERE merchant_id = $1 ORDER BY created_at DESC`,
      [merchantId]
    );
    return res.json({
      success: true,
      api_keys: rows.map((r) => {
        const isRevoked = toBool(r.is_revoked);
        const isExpired = Boolean(r.expires_at && new Date(r.expires_at).getTime() <= Date.now());
        return {
          ...r,
          scopes: parseJsonField<string[]>(r.scopes, []),
          is_revoked: isRevoked,
          status: isRevoked ? 'REVOKED' : isExpired ? 'EXPIRED' : 'ACTIVE',
        };
      }),
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load API keys' });
  }
});

adminRouter.post(
  '/api-keys',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    const parsed = createApiKeySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Invalid API key details' });
    }
    try {
      const db = getDb();
      const merchantId = await getPrimaryMerchantId();
      const settings = await getSafeSettings(merchantId);
      const { plaintext, prefix, hash } = generateApiKeyPair(settings.merchant.environment);
      const id = uuidv7();
      const nowIso = new Date().toISOString();
      const expiresAt = parsed.data.expires_in_days
        ? new Date(Date.now() + parsed.data.expires_in_days * 86400_000).toISOString()
        : null;

      await db.transaction(async (tx) => {
        await tx.execute(
          `INSERT INTO api_keys (
            id, merchant_id, created_by_id, name, key_prefix, key_hash, scopes, is_revoked, expires_at, created_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            id,
            merchantId,
            req.adminUser!.id,
            parsed.data.name,
            prefix,
            hash,
            JSON.stringify(parsed.data.scopes),
            false,
            expiresAt,
            nowIso,
          ]
        );

        await appendAuditLog(
          {
            merchantId,
            userId: req.adminUser!.id,
            category: 'API_KEY_CHANGES',
            severity: 'INFO',
            action: 'API_KEY_CREATED',
            entityType: 'ApiKey',
            entityId: prefix,
            ipAddress: getClientIp(req),
            details: { name: parsed.data.name, scopes: parsed.data.scopes, expiresAt },
          },
          tx
        );
      });

      // Plaintext key is returned ONCE here and NEVER stored in DB or logs
      return res.status(201).json({
        success: true,
        plaintext_key: plaintext,
        api_key: {
          id,
          name: parsed.data.name,
          key_prefix: prefix,
          scopes: parsed.data.scopes,
          is_revoked: false,
          status: 'ACTIVE',
          expires_at: expiresAt,
          created_at: nowIso,
        },
      });
    } catch {
      return res.status(500).json({ success: false, error: 'Failed to generate API key' });
    }
  }
);

adminRouter.post(
  '/api-keys/:id/rotate',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    try {
      const db = getDb();
      const existing = await db.queryOne<any>('SELECT * FROM api_keys WHERE id = $1', [req.params.id]);
      if (!existing) {
        return res.status(404).json({ success: false, error: 'API key not found' });
      }
      const settings = await getSafeSettings(existing.merchant_id);
      const { plaintext, prefix, hash } = generateApiKeyPair(settings.merchant.environment);
      const newId = uuidv7();
      const nowIso = new Date().toISOString();
      const scopes = parseJsonField<string[]>(existing.scopes, []);

      await db.transaction(async (tx) => {
        await tx.execute('UPDATE api_keys SET is_revoked = $1, revoked_at = $2 WHERE id = $3', [
          true,
          nowIso,
          existing.id,
        ]);
        await tx.execute(
          `INSERT INTO api_keys (
            id, merchant_id, created_by_id, name, key_prefix, key_hash, scopes, is_revoked, expires_at, rotated_from_id, created_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            newId,
            existing.merchant_id,
            req.adminUser!.id,
            existing.name,
            prefix,
            hash,
            JSON.stringify(scopes),
            false,
            existing.expires_at,
            existing.id,
            nowIso,
          ]
        );
        await appendAuditLog(
          {
            merchantId: existing.merchant_id,
            userId: req.adminUser!.id,
            category: 'API_KEY_CHANGES',
            severity: 'WARNING',
            action: 'API_KEY_ROTATED',
            entityType: 'ApiKey',
            entityId: prefix,
            ipAddress: getClientIp(req),
            details: { previousPrefix: existing.key_prefix, newPrefix: prefix, name: existing.name },
          },
          tx
        );
      });

      return res.json({
        success: true,
        plaintext_key: plaintext,
        api_key: {
          id: newId,
          name: existing.name,
          key_prefix: prefix,
          scopes,
          is_revoked: false,
          status: 'ACTIVE',
          expires_at: existing.expires_at,
          created_at: nowIso,
        },
      });
    } catch {
      return res.status(500).json({ success: false, error: 'Failed to rotate API key' });
    }
  }
);

adminRouter.post(
  '/api-keys/:id/revoke',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    try {
      const db = getDb();
      const existing = await db.queryOne<any>('SELECT * FROM api_keys WHERE id = $1', [req.params.id]);
      if (!existing) {
        return res.status(404).json({ success: false, error: 'API key not found' });
      }
      const nowIso = new Date().toISOString();
      await db.execute('UPDATE api_keys SET is_revoked = $1, revoked_at = $2 WHERE id = $3', [
        true,
        nowIso,
        existing.id,
      ]);
      await appendAuditLog({
        merchantId: existing.merchant_id,
        userId: req.adminUser!.id,
        category: 'API_KEY_CHANGES',
        severity: 'WARNING',
        action: 'API_KEY_REVOKED',
        entityType: 'ApiKey',
        entityId: existing.key_prefix,
        ipAddress: getClientIp(req),
        details: { name: existing.name },
      });
      return res.json({ success: true });
    } catch {
      return res.status(500).json({ success: false, error: 'Failed to revoke API key' });
    }
  }
);

/**
 * Webhook Management endpoints
 */
adminRouter.get('/webhooks', async (_req, res) => {
  try {
    const db = getDb();
    const merchantId = await getPrimaryMerchantId();
    const [settings, events] = await Promise.all([
      getSafeSettings(merchantId),
      db.query<any>(
        `SELECT w.*, p.payment_id AS ext_payment_id
         FROM webhook_events w
         LEFT JOIN payments p ON p.id = w.payment_id
         WHERE w.merchant_id = $1
         ORDER BY w.created_at DESC LIMIT 80`,
        [merchantId]
      ),
    ]);

    return res.json({
      success: true,
      config: settings.webhook,
      events: events.map((e) => ({
        ...e,
        payload: parseJsonField(e.payload, null),
      })),
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load webhook deliveries' });
  }
});

adminRouter.post(
  '/webhooks/test',
  requireRole(['SUPER_ADMIN', 'ADMIN', 'OPERATOR']),
  async (req: XorvilaRequest, res) => {
    try {
      const merchantId = await getPrimaryMerchantId();
      const result = await sendTestWebhookEvent(merchantId, {
        userId: req.adminUser!.id,
        email: req.adminUser!.email,
        ip: getClientIp(req),
      });
      return res.json({ success: true, delivery: result });
    } catch (err: any) {
      return res.status(400).json({ success: false, error: err?.message ?? 'Failed to dispatch test webhook' });
    }
  }
);

adminRouter.post(
  '/webhooks/:id/retry',
  requireRole(['SUPER_ADMIN', 'ADMIN', 'OPERATOR']),
  async (req: XorvilaRequest, res) => {
    try {
      const delivery = await deliverWebhookEventById(req.params.id);
      if (!delivery) {
        return res.status(404).json({ success: false, error: 'Webhook event not found' });
      }
      return res.json({ success: true, delivery });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message ?? 'Manual retry failed' });
    }
  }
);

/**
 * Logs & Audit System endpoints
 */
adminRouter.get('/logs', async (req, res) => {
  try {
    const db = getDb();
    const merchantId = await getPrimaryMerchantId();
    const search = String(req.query.search ?? '').trim().toLowerCase();
    const category = String(req.query.category ?? '').trim().toUpperCase();
    const severity = String(req.query.severity ?? '').trim().toUpperCase();
    const dateFrom = String(req.query.dateFrom ?? '').trim();
    const dateTo = String(req.query.dateTo ?? '').trim();

    let rows = await db.query<any>(
      `SELECT a.*, u.email AS actor_email
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.user_id
       WHERE a.merchant_id = $1
       ORDER BY a.created_at DESC LIMIT 250`,
      [merchantId]
    );

    if (category && category !== 'ALL') {
      rows = rows.filter((r) => r.category === category);
    }
    if (severity && severity !== 'ALL') {
      rows = rows.filter((r) => r.severity === severity);
    }
    if (dateFrom) {
      rows = rows.filter((r) => String(r.created_at).slice(0, 10) >= dateFrom);
    }
    if (dateTo) {
      rows = rows.filter((r) => String(r.created_at).slice(0, 10) <= dateTo);
    }
    if (search) {
      rows = rows.filter(
        (r) =>
          String(r.action).toLowerCase().includes(search) ||
          String(r.entity_id ?? '').toLowerCase().includes(search) ||
          String(r.details ?? '').toLowerCase().includes(search) ||
          String(r.actor_email ?? '').toLowerCase().includes(search)
      );
    }

    return res.json({
      success: true,
      total: rows.length,
      logs: rows.map((r) => ({
        ...r,
        details: parseJsonField(r.details, null),
      })),
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load audit logs' });
  }
});

adminRouter.get('/logs/export', async (_req, res) => {
  try {
    const db = getDb();
    const merchantId = await getPrimaryMerchantId();
    const rows = await db.query<any>(
      'SELECT * FROM audit_logs WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 500',
      [merchantId]
    );
    const headers = ['id', 'created_at', 'category', 'severity', 'action', 'entity_type', 'entity_id', 'ip_address', 'details'];
    const lines = [
      headers.join(','),
      ...rows.map((r) => headers.map((h) => csvEscape(r[h])).join(',')),
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="xorvila-pay-audit-logs.csv"');
    return res.send(lines.join('\n'));
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to export logs' });
  }
});

/**
 * System Health endpoint — 100% real runtime metrics, zero fabricated figures.
 */
adminRouter.get('/health', async (_req, res) => {
  try {
    const db = getDb();
    const merchantId = await getPrimaryMerchantId();
    const [dbHealth, settings, emailState, queueRow, lastDeliveredRow] = await Promise.all([
      db.healthCheck(),
      getSafeSettings(merchantId),
      db.queryOne<any>('SELECT * FROM email_observer_state WHERE merchant_id = $1', [merchantId]),
      db.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM webhook_events WHERE merchant_id = $1 AND status IN ('PENDING', 'RETRYING')`,
        [merchantId]
      ),
      db.queryOne<{ delivered_at: string }>(
        `SELECT delivered_at FROM webhook_events WHERE merchant_id = $1 AND status = 'DELIVERED' ORDER BY delivered_at DESC LIMIT 1`,
        [merchantId]
      ),
    ]);

    const workers = getWorkerSupervisor().getHealthSnapshot();

    return res.json({
      success: true,
      health: {
        version: '1.0.0',
        environment: settings.merchant.environment,
        node_version: process.version,
        uptime_seconds: Math.floor(process.uptime()),
        master_encryption_key_env_configured: isMasterEncryptionKeyConfigured(),
        api: {
          status: 'HEALTHY',
          checked_at: new Date().toISOString(),
        },
        database: dbHealth,
        email_observer: {
          status: emailState?.status ?? 'IDLE',
          imap_configured: Boolean(settings.email.imap_hostname && settings.email.has_imap_password),
          last_poll_at: emailState?.last_poll_at ?? null,
          last_successful_poll_at: emailState?.last_success_at ?? null,
          processed_count: Number(emailState?.processed_count ?? 0),
          duplicate_skipped: Number(emailState?.duplicate_skipped ?? 0),
          last_error: emailState?.last_error ?? null,
          realtime_watcher: getRealtimeWatcherStatus(),
          worker: workers.emailObserver,
        },
        webhook_worker: {
          status: workers.webhookDelivery.status,
          queue_length: Number(queueRow?.cnt ?? 0),
          last_successful_delivery_at: lastDeliveredRow?.delivered_at ?? null,
          worker: workers.webhookDelivery,
        },
        reconciliation_worker: {
          status: workers.reconciliation.status,
          worker: workers.reconciliation,
        },
        payment_expiry_worker: workers.paymentExpiry,
        cleanup_worker: workers.cleanup,
      },
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to inspect system health' });
  }
});

/**
 * GET /api/admin/sync/state
 * Returns a fresh live database + active session snapshot.
 */
adminRouter.get('/sync/state', async (req: XorvilaRequest, res) => {
  try {
    const db = getDb();
    const merchantId = await getPrimaryMerchantId();
    const sync = await getLiveDbSnapshot(db, merchantId, req.adminUser?.sessionId);
    return res.json({ success: true, sync });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to fetch live DB sync state' });
  }
});

/**
 * GET /api/admin/sync/stream
 * Authenticated Server-Sent Events (SSE) stream for live DB changes and real-time session sync.
 */
adminRouter.get('/sync/stream', async (req: XorvilaRequest, res) => {
  const db = getDb();
  const merchantId = await getPrimaryMerchantId();
  const sessionId = req.adminUser!.sessionId;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const sendEvent = (eventName: string, data: unknown) => {
    try {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // client closed
    }
  };

  // Send immediate live DB snapshot upon connect
  try {
    const snapshot = await getLiveDbSnapshot(db, merchantId, sessionId);
    sendEvent('sync_snapshot', snapshot);
  } catch {
    // ignore initial error
  }

  const unsubscribe = subscribeLiveDbChanges(async (event) => {
    sendEvent('db_change', event);
    // If this session was revoked, notify immediately
    if (event.type === 'SESSION_REVOKED' && (event.entityId === sessionId || event.entityId === req.adminUser!.id)) {
      const check = await db.queryOne<{ revoked_at: string | null }>(
        'SELECT revoked_at FROM sessions WHERE id = $1',
        [sessionId]
      );
      if (!check || check.revoked_at) {
        sendEvent('session_revoked', { sessionId, timestamp: new Date().toISOString() });
        cleanup();
        res.end();
        return;
      }
    }
    try {
      const snapshot = await getLiveDbSnapshot(db, merchantId, sessionId);
      sendEvent('sync_snapshot', snapshot);
    } catch {
      // ignore
    }
  });

  const heartbeat = setInterval(async () => {
    try {
      const row = await db.queryOne<{ revoked_at: string | null; expires_at: string }>(
        'SELECT revoked_at, expires_at FROM sessions WHERE id = $1',
        [sessionId]
      );
      if (!row || row.revoked_at || new Date(row.expires_at).getTime() <= Date.now()) {
        sendEvent('session_revoked', { sessionId, timestamp: new Date().toISOString() });
        cleanup();
        res.end();
        return;
      }
      const nowIso = new Date().toISOString();
      await db.execute('UPDATE sessions SET last_seen_at = $1 WHERE id = $2', [nowIso, sessionId]);
      const snapshot = await getLiveDbSnapshot(db, merchantId, sessionId);
      sendEvent('heartbeat', snapshot);
    } catch {
      // ignore transient heartbeat error
    }
  }, 15_000);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeat);
    unsubscribe();
  };

  req.on('close', cleanup);
});

/**
 * GET /api/admin/users
 * Lists all accounts synced in the live SQL database (without password hashes).
 */
adminRouter.get('/users', async (_req, res) => {
  try {
    const db = getDb();
    const nowIso = new Date().toISOString();
    const rows = await db.query<any>(
      `SELECT u.id, u.username, u.email, u.name, u.role, u.is_active, u.is_permanent, u.last_login_at, u.created_at,
              (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > $1) AS active_sessions
       FROM users u
       ORDER BY u.is_permanent DESC, u.created_at ASC`,
      [nowIso]
    );
    return res.json({
      success: true,
      users: rows.map((u) => ({
        id: u.id,
        username: u.username || String(u.email).split('@')[0],
        email: u.email,
        name: u.name,
        role: u.role,
        is_active: toBool(u.is_active),
        is_permanent: toBool(u.is_permanent),
        active_sessions: Number(u.active_sessions ?? 0),
        last_login_at: u.last_login_at,
        created_at: u.created_at,
      })),
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load users' });
  }
});

/**
 * PATCH /api/admin/users/:id/role
 * Updates role or active status for a non-permanent user (SUPER_ADMIN only).
 */
adminRouter.patch(
  '/users/:id/role',
  requireRole(['SUPER_ADMIN']),
  async (req: XorvilaRequest, res) => {
    const parsed = updateUserRoleSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Invalid role update' });
    }

    const db = getDb();
    const merchantId = await getPrimaryMerchantId();
    const target = await db.queryOne<any>('SELECT * FROM users WHERE id = $1', [req.params.id]);
    if (!target) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }
    if (toBool(target.is_permanent)) {
      return res.status(403).json({
        success: false,
        error: 'The permanent Super Admin account cannot be modified or deactivated.',
      });
    }
    if (target.id === req.adminUser!.id) {
      return res.status(403).json({ success: false, error: 'You cannot modify your own role.' });
    }

    const nextRole = parsed.data.role ?? target.role;
    const nextActive = parsed.data.is_active !== undefined ? parsed.data.is_active : toBool(target.is_active);
    const nowIso = new Date().toISOString();

    await db.transaction(async (tx) => {
      await tx.execute('UPDATE users SET role = $1, is_active = $2, updated_at = $3 WHERE id = $4', [
        nextRole,
        nextActive,
        nowIso,
        target.id,
      ]);
      if (!nextActive) {
        await tx.execute('UPDATE sessions SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL', [
          nowIso,
          target.id,
        ]);
      }
      await appendAuditLog(
        {
          merchantId,
          userId: req.adminUser!.id,
          category: 'AUTHENTICATION',
          severity: 'INFO',
          action: 'USER_ACCESS_UPDATED',
          entityType: 'User',
          entityId: target.id,
          ipAddress: getClientIp(req),
          details: { targetUsername: target.username, role: nextRole, is_active: nextActive },
        },
        tx
      );
    });

    emitLiveDbChange({
      type: 'USER_UPDATED',
      entity: 'User',
      entityId: target.id,
      actor: req.adminUser!.username,
      summary: `Updated @${target.username} -> ${nextRole}`,
    });

    return res.json({ success: true });
  }
);

/**
 * DELETE /api/admin/users/:id
 * Deletes a non-permanent user and revokes/cascades their sessions (SUPER_ADMIN only).
 */
adminRouter.delete(
  '/users/:id',
  requireRole(['SUPER_ADMIN']),
  async (req: XorvilaRequest, res) => {
    const db = getDb();
    const merchantId = await getPrimaryMerchantId();
    const target = await db.queryOne<any>('SELECT * FROM users WHERE id = $1', [req.params.id]);
    if (!target) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }
    if (toBool(target.is_permanent)) {
      return res.status(403).json({
        success: false,
        error: 'The permanent Super Admin account cannot be deleted.',
      });
    }
    if (target.id === req.adminUser!.id) {
      return res.status(403).json({ success: false, error: 'You cannot delete your currently signed-in account.' });
    }

    await db.transaction(async (tx) => {
      await tx.execute('DELETE FROM users WHERE id = $1', [target.id]);
      await appendAuditLog(
        {
          merchantId,
          userId: req.adminUser!.id,
          category: 'AUTHENTICATION',
          severity: 'WARNING',
          action: 'USER_DELETED',
          entityType: 'User',
          entityId: target.id,
          ipAddress: getClientIp(req),
          details: { targetUsername: target.username, targetEmail: target.email },
        },
        tx
      );
    });

    emitLiveDbChange({
      type: 'USER_DELETED',
      entity: 'User',
      entityId: target.id,
      actor: req.adminUser!.username,
      summary: `Removed user @${target.username}`,
    });

    return res.json({ success: true });
  }
);

/**
 * GET /api/admin/settings/reveal-upi
 * Audited admin-only reveal of the merchant's encrypted UPI ID.
 */
adminRouter.get(
  '/settings/reveal-upi',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    try {
      const merchantId = await getPrimaryMerchantId();
      const upiId = await getDecryptedMerchantUpiId(merchantId);
      await appendAuditLog({
        merchantId,
        userId: req.adminUser!.id,
        category: 'SETTINGS_CHANGES',
        severity: 'INFO',
        action: 'MERCHANT_UPI_REVEALED',
        entityType: 'MerchantSetting',
        entityId: 'merchant_upi_id',
        ipAddress: getClientIp(req),
        details: { revealedBy: req.adminUser!.email },
      });
      return res.json({ success: true, merchant_upi_id: upiId || '' });
    } catch {
      return res.status(500).json({ success: false, error: 'Failed to reveal merchant UPI ID' });
    }
  }
);

/**
 * Universal Private QR (Pay Links) Management Endpoints
 * Encodes ONLY `/q/:slug` inside QR codes so phone numbers / UPI VPAs NEVER leak on scan.
 */
adminRouter.get('/pay-links', async (req, res) => {
  try {
    const requestedBase = typeof req.query.baseUrl === 'string' && req.query.baseUrl.trim() ? req.query.baseUrl.trim() : undefined;
    const inferredOrigin = `${req.protocol}://${req.get('host')}`;
    const payLinks = await listAdminPayLinks({ baseUrl: requestedBase || inferredOrigin });
    return res.json({ success: true, payLinks });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load Universal Private QRs' });
  }
});

adminRouter.post(
  '/pay-links',
  requireRole(['SUPER_ADMIN', 'ADMIN', 'OPERATOR']),
  async (req: XorvilaRequest, res) => {
    const parsed = upsertPayLinkSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: parsed.error.issues[0]?.message ?? 'Invalid Universal QR configuration',
      });
    }
    try {
      const inferredOrigin = `${req.protocol}://${req.get('host')}`;
      const payLink = await upsertPayLink(
        parsed.data,
        {
          userId: req.adminUser!.id,
          email: req.adminUser!.email,
          username: req.adminUser!.username,
          ip: getClientIp(req),
        },
        { baseUrl: inferredOrigin }
      );
      return res.status(parsed.data.id ? 200 : 201).json({
        success: true,
        message: parsed.data.id ? 'Universal Private QR updated.' : 'Universal Private QR created.',
        payLink,
      });
    } catch (err: any) {
      return res.status(err?.statusCode ?? 500).json({
        success: false,
        error: err?.message ?? 'Failed to save Universal Private QR',
      });
    }
  }
);

adminRouter.delete(
  '/pay-links/:id',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    try {
      const result = await deletePayLink(req.params.id, {
        userId: req.adminUser!.id,
        email: req.adminUser!.email,
        username: req.adminUser!.username,
        ip: getClientIp(req),
      });
      return res.json({ success: true, ...result });
    } catch (err: any) {
      return res.status(err?.statusCode ?? 500).json({
        success: false,
        error: err?.message ?? 'Failed to delete Universal Private QR',
      });
    }
  }
);

adminRouter.post(
  '/pay-links/qr-preview',
  requireRole(['SUPER_ADMIN', 'ADMIN', 'OPERATOR']),
  async (req, res) => {
    const parsed = qrPreviewSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: parsed.error.issues[0]?.message ?? 'Invalid QR preview URL',
      });
    }
    try {
      const qrDataUrl = await generateUniversalLinkQrDataUrl(parsed.data.url);
      return res.json({ success: true, qrDataUrl });
    } catch {
      return res.status(500).json({ success: false, error: 'Failed to generate QR image' });
    }
  }
);

adminRouter.get(
  '/pay-links/:id/reveal-vpa',
  requireRole(['SUPER_ADMIN', 'ADMIN']),
  async (req: XorvilaRequest, res) => {
    try {
      const upiId = await revealPayLinkVpa(req.params.id, {
        userId: req.adminUser!.id,
        email: req.adminUser!.email,
        ip: getClientIp(req),
      });
      return res.json({ success: true, upiId });
    } catch (err: any) {
      return res.status(err?.statusCode ?? 500).json({
        success: false,
        error: err?.message ?? 'Failed to reveal VPA',
      });
    }
  }
);
