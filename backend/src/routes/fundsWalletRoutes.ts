import { Router } from 'express';
import {
  getClientIp,
  requireAdminAuth,
  requireCsrfCheck,
  type XorvilaRequest,
} from '../middleware/auth.ts';
import { createFundRequestSchema } from '../validators/schemas.ts';
import {
  createFundRequest,
  getFundRequestStatus,
  getWalletSummary,
  listUserFundHistory,
} from '../services/fundWalletService.ts';
import { subscribeLiveDbChanges } from '../services/liveSyncService.ts';
import { expireOverduePayments } from '../services/paymentService.ts';

export const fundsWalletRouter = Router();

fundsWalletRouter.use(requireAdminAuth);
fundsWalletRouter.use(requireCsrfCheck);

function inferBaseUrl(req: XorvilaRequest): string | undefined {
  const host = req.get('host');
  return host ? `${req.protocol}://${host}` : undefined;
}

/**
 * GET /api/wallet/balance
 * Returns authenticated user's real-time wallet balance + recent ledger entries.
 */
fundsWalletRouter.get('/wallet/balance', async (req: XorvilaRequest, res) => {
  try {
    await expireOverduePayments();
    const summary = await getWalletSummary(req.adminUser!.id);
    return res.json({
      success: true,
      ...summary,
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load wallet balance' });
  }
});

/**
 * POST /api/funds/create
 * Creates a unique fund request + payment order + dynamic NPCI UPI QR code.
 */
fundsWalletRouter.post('/funds/create', async (req: XorvilaRequest, res) => {
  const parsed = createFundRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? 'Invalid fund request payload',
      issues: parsed.error.issues,
    });
  }

  const idempotencyKey = (req.headers['idempotency-key'] as string | undefined)?.trim();

  try {
    const result = await createFundRequest({
      userId: req.adminUser!.id,
      amount: parsed.data.amount,
      currency: parsed.data.currency,
      description: parsed.data.description,
      idempotencyKey: idempotencyKey || undefined,
      publicBaseUrl: inferBaseUrl(req),
      ipAddress: getClientIp(req),
    });

    return res.status(result.replayed ? 200 : 201).json({
      success: true,
      replayed: result.replayed,
      fund_request: result.fundRequest,
      qr: result.qr,
    });
  } catch (err: any) {
    return res.status(err?.statusCode ?? 500).json({
      success: false,
      error: err?.message ?? 'Failed to create fund request',
    });
  }
});

/**
 * GET /api/funds/history
 * Returns fund request + UTR receipt history for the signed-in user.
 */
fundsWalletRouter.get('/funds/history', async (req: XorvilaRequest, res) => {
  try {
    await expireOverduePayments();
    const history = await listUserFundHistory(req.adminUser!.id);
    return res.json({
      success: true,
      total: history.length,
      history,
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to load fund history' });
  }
});

/**
 * GET /api/funds/status/:orderId
 * Returns real-time order verification status, mapped UTR, FamApp email correlation, and active QR.
 */
fundsWalletRouter.get('/funds/status/:orderId', async (req: XorvilaRequest, res) => {
  try {
    const isAdmin = ['SUPER_ADMIN', 'ADMIN'].includes(req.adminUser!.role);
    const details = await getFundRequestStatus({
      orderId: req.params.orderId,
      userId: req.adminUser!.id,
      isAdmin,
      publicBaseUrl: inferBaseUrl(req),
    });
    return res.json({
      success: true,
      ...details,
    });
  } catch (err: any) {
    return res.status(err?.statusCode ?? 500).json({
      success: false,
      error: err?.message ?? 'Failed to fetch fund order status',
    });
  }
});

/**
 * GET /api/funds/stream/:orderId
 * Server-Sent Events (SSE) stream pushing sub-second updates when UTR verification settles or email arrives.
 */
fundsWalletRouter.get('/funds/stream/:orderId', async (req: XorvilaRequest, res) => {
  const isAdmin = ['SUPER_ADMIN', 'ADMIN'].includes(req.adminUser!.role);
  const orderId = req.params.orderId;

  let initialDetails: Awaited<ReturnType<typeof getFundRequestStatus>>;
  try {
    initialDetails = await getFundRequestStatus({
      orderId,
      userId: req.adminUser!.id,
      isAdmin,
      publicBaseUrl: inferBaseUrl(req),
    });
  } catch (err: any) {
    return res.status(err?.statusCode ?? 404).json({
      success: false,
      error: err?.message ?? 'Order not found',
    });
  }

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

  sendEvent('fund_status', initialDetails);

  const unsubscribe = subscribeLiveDbChanges(async (evt) => {
    if (evt.entityId && evt.entityId !== orderId && evt.type !== 'OBSERVATION_INGESTED') {
      return;
    }
    try {
      const updated = await getFundRequestStatus({
        orderId,
        userId: req.adminUser!.id,
        isAdmin,
        publicBaseUrl: inferBaseUrl(req),
      });
      sendEvent('fund_status', updated);
    } catch {
      // ignore transient error
    }
  });

  const heartbeat = setInterval(async () => {
    try {
      const updated = await getFundRequestStatus({
        orderId,
        userId: req.adminUser!.id,
        isAdmin,
        publicBaseUrl: inferBaseUrl(req),
      });
      sendEvent('fund_status', updated);
    } catch {
      // ignore
    }
  }, 5_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
});
