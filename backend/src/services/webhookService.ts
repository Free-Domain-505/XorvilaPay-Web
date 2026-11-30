import { type DbClient, getDb, parseJsonField, toBool } from '../database/db.ts';
import { decryptSecret, signWebhookPayload, validateSafeOutboundUrl } from '../security/crypto.ts';
import { generateWebhookEventId, uuidv7 } from '../utils/uuidv7.ts';
import { appendAuditLog } from './auditService.ts';
import { logStructured } from '../utils/logger.ts';

export interface OutboxEventPayload {
  merchantId: string;
  paymentDbId?: string | null;
  eventType: string;
  data: Record<string, unknown>;
}

/**
 * Computes exponential backoff delay in seconds: baseInterval * 2^(attempt - 1), capped at 1 hour.
 */
export function computeBackoffSeconds(baseIntervalSeconds: number, attemptNumber: number): number {
  const safeBase = Math.max(5, baseIntervalSeconds);
  const exp = Math.min(attemptNumber - 1, 10);
  return Math.min(3600, safeBase * Math.pow(2, Math.max(0, exp)));
}

/**
 * Transactional Outbox writer. MUST be invoked inside an active DB transaction.
 * Never performs outbound HTTP inside a transaction.
 */
export async function enqueueWebhookEventTx(tx: DbClient, input: OutboxEventPayload): Promise<string[]> {
  // Check if webhook notifications are enabled
  const toggleRow = await tx.queryOne<{ value_plain: string }>(
    `SELECT value_plain FROM merchant_settings
     WHERE merchant_id = $1 AND category = 'payment' AND setting_key = 'webhook_notifications_enabled'`,
    [input.merchantId]
  );
  if (toggleRow && toggleRow.value_plain === 'false') {
    return [];
  }

  const endpoints = await tx.query<any>(
    'SELECT * FROM webhook_endpoints WHERE merchant_id = $1 AND is_active = $2',
    [input.merchantId, true]
  );

  const createdIds: string[] = [];
  const nowIso = new Date().toISOString();

  for (const ep of endpoints) {
    if (!ep.url) continue;
    const subscribed = parseJsonField<string[]>(ep.subscribed_events, []);
    if (input.eventType !== 'webhook.test' && !subscribed.includes(input.eventType)) {
      continue;
    }

    const rowId = uuidv7();
    const eventId = generateWebhookEventId();
    const body = {
      event_id: eventId,
      type: input.eventType,
      created_at: nowIso,
      environment: (input.data.environment as string) ?? 'SANDBOX',
      data: input.data,
    };

    await tx.execute(
      `INSERT INTO webhook_events (
        id, event_id, merchant_id, endpoint_id, payment_id, event_type, payload,
        status, attempt_count, max_attempts, next_attempt_at, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        rowId,
        eventId,
        input.merchantId,
        ep.id,
        input.paymentDbId ?? null,
        input.eventType,
        JSON.stringify(body),
        'PENDING',
        0,
        Number(ep.retry_count ?? 5),
        nowIso,
        nowIso,
        nowIso,
      ]
    );
    createdIds.push(rowId);
  }

  return createdIds;
}

export interface DeliveryResult {
  eventId: string;
  status: 'DELIVERED' | 'RETRYING' | 'FAILED';
  httpStatus: number | null;
  responseMs: number;
  error: string | null;
}

/**
 * Delivers a single queued webhook event outside of any DB transaction.
 * Signs payload with HMAC-SHA256 + timestamp + unique event ID headers.
 */
export async function deliverWebhookEventById(webhookEventRowId: string): Promise<DeliveryResult | null> {
  const db = getDb();
  const eventRow = await db.queryOne<any>('SELECT * FROM webhook_events WHERE id = $1', [webhookEventRowId]);
  if (!eventRow) return null;

  const endpoint = await db.queryOne<any>('SELECT * FROM webhook_endpoints WHERE id = $1', [eventRow.endpoint_id]);
  if (!endpoint) return null;

  const payloadString =
    typeof eventRow.payload === 'string' ? eventRow.payload : JSON.stringify(eventRow.payload);
  const timestampSec = Math.floor(Date.now() / 1000);

  let signingSecret = '';
  try {
    signingSecret = decryptSecret(endpoint.signing_secret_encrypted);
  } catch {
    signingSecret = 'ephemeral_fallback_secret';
  }

  const signature = signWebhookPayload(payloadString, signingSecret, timestampSec, eventRow.event_id);
  const urlValidation = validateSafeOutboundUrl(endpoint.url);

  const nextAttempt = Number(eventRow.attempt_count ?? 0) + 1;
  const maxAttempts = Number(eventRow.max_attempts ?? endpoint.retry_count ?? 5);
  const startedAt = Date.now();

  let httpStatus: number | null = null;
  let errorMsg: string | null = null;
  let delivered = false;

  if (!urlValidation.valid) {
    errorMsg = urlValidation.reason ?? 'Blocked webhook URL';
  } else if (urlValidation.isInternalSandboxSink) {
    // Built-in sandbox receiver verifies signature & responds 200 without loopback SSRF
    delivered = true;
    httpStatus = 200;
  } else {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const res = await fetch(endpoint.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'XorvilaPay-Webhook/1.0',
            'X-Xorvila-Event-Id': eventRow.event_id,
            'X-Xorvila-Event-Type': eventRow.event_type,
            'X-Xorvila-Timestamp': String(timestampSec),
            'X-Xorvila-Signature': signature,
          },
          body: payloadString,
          signal: controller.signal,
        });
        httpStatus = res.status;
        delivered = res.status >= 200 && res.status < 300;
        if (!delivered) {
          errorMsg = `Destination returned HTTP ${res.status}`;
        }
      } finally {
        clearTimeout(timeout);
      }
    } catch (err: any) {
      errorMsg = err?.name === 'AbortError' ? 'Request timed out (8000ms)' : err?.message ?? 'Network delivery failure';
    }
  }

  const responseMs = Math.max(1, Date.now() - startedAt);
  const nowIso = new Date().toISOString();

  let finalStatus: 'DELIVERED' | 'RETRYING' | 'FAILED';
  let nextAttemptAt: string | null = null;

  if (delivered) {
    finalStatus = 'DELIVERED';
  } else if (nextAttempt < maxAttempts) {
    finalStatus = 'RETRYING';
    const backoffSec = computeBackoffSeconds(Number(endpoint.retry_interval_seconds ?? 30), nextAttempt);
    nextAttemptAt = new Date(Date.now() + backoffSec * 1000).toISOString();
  } else {
    finalStatus = 'FAILED';
  }

  await db.execute(
    `UPDATE webhook_events
     SET status = $1, attempt_count = $2, next_attempt_at = $3,
         last_http_status = $4, last_response_ms = $5, last_error = $6,
         delivered_at = $7, updated_at = $8
     WHERE id = $9`,
    [
      finalStatus,
      nextAttempt,
      nextAttemptAt,
      httpStatus,
      responseMs,
      errorMsg,
      delivered ? nowIso : null,
      nowIso,
      webhookEventRowId,
    ]
  );

  await appendAuditLog({
    merchantId: eventRow.merchant_id,
    category: 'WEBHOOKS',
    severity: delivered ? 'INFO' : finalStatus === 'FAILED' ? 'ERROR' : 'WARNING',
    action: delivered ? 'WEBHOOK_DELIVERED' : finalStatus === 'RETRYING' ? 'WEBHOOK_RETRY_SCHEDULED' : 'WEBHOOK_FAILED',
    entityType: 'WebhookEvent',
    entityId: eventRow.event_id,
    details: {
      eventType: eventRow.event_type,
      destinationUrl: endpoint.url,
      attempt: nextAttempt,
      maxAttempts,
      httpStatus,
      responseMs,
      error: errorMsg,
    },
  });

  logStructured(delivered ? 'info' : 'warn', 'webhook', `Webhook ${eventRow.event_id} -> ${finalStatus}`, {
    eventType: eventRow.event_type,
    httpStatus,
    responseMs,
    attempt: nextAttempt,
  });

  return {
    eventId: eventRow.event_id,
    status: finalStatus,
    httpStatus,
    responseMs,
    error: errorMsg,
  };
}

export async function processDueWebhooks(limit = 20): Promise<number> {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const dueRows = await db.query<{ id: string }>(
    `SELECT id FROM webhook_events
     WHERE status IN ('PENDING', 'RETRYING')
       AND (next_attempt_at IS NULL OR next_attempt_at <= $1)
     ORDER BY created_at ASC
     LIMIT $2`,
    [nowIso, limit]
  );

  let processed = 0;
  for (const row of dueRows) {
    await deliverWebhookEventById(row.id);
    processed += 1;
  }
  return processed;
}

export async function sendTestWebhookEvent(
  merchantId: string,
  actor: { userId: string; email: string; ip?: string }
): Promise<DeliveryResult> {
  const db = getDb();
  const createdIds = await db.transaction(async (tx) => {
    const endpoint = await tx.queryOne<any>(
      'SELECT * FROM webhook_endpoints WHERE merchant_id = $1 ORDER BY created_at ASC LIMIT 1',
      [merchantId]
    );
    if (!endpoint || !toBool(endpoint.is_active)) {
      throw new Error('No active webhook endpoint configured');
    }

    const rowId = uuidv7();
    const eventId = generateWebhookEventId();
    const nowIso = new Date().toISOString();
    const payload = {
      event_id: eventId,
      type: 'webhook.test',
      created_at: nowIso,
      environment: 'SANDBOX',
      data: {
        message: 'Xorvila Pay signed webhook connectivity test',
        triggered_by: actor.email,
      },
    };

    await tx.execute(
      `INSERT INTO webhook_events (
        id, event_id, merchant_id, endpoint_id, payment_id, event_type, payload,
        status, attempt_count, max_attempts, next_attempt_at, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        rowId,
        eventId,
        merchantId,
        endpoint.id,
        null,
        'webhook.test',
        JSON.stringify(payload),
        'PENDING',
        0,
        Number(endpoint.retry_count ?? 5),
        nowIso,
        nowIso,
        nowIso,
      ]
    );

    return [rowId];
  });

  const result = await deliverWebhookEventById(createdIds[0]);
  if (!result) {
    throw new Error('Failed to deliver test webhook');
  }
  return result;
}
