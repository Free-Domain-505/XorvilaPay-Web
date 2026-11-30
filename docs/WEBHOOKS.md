# Xorvila Pay — Signed Webhooks & Outbox Delivery

## Supported Events

- `payment.created`
- `payment.pending`
- `payment.observed`
- `payment.paid`
- `payment.failed`
- `payment.expired`
- `payment.review_required`

## Reliability Guarantees

- **Transactional Outbox**: Webhook events are persisted inside the same SQL transaction as the payment state transition (`webhook_events`). Outbound HTTP calls are **never** executed inside a database transaction.
- **Exponential Backoff**: Failed deliveries (non-2xx or timeout) retry at `retry_interval_seconds * 2^(attempt - 1)` up to `retry_count` attempts.
- **Idempotent Consumers**: Deduplicate incoming events using the unique `X-Xorvila-Event-Id` header.

## Verifying HMAC-SHA256 Signatures

Every webhook request includes:
- `X-Xorvila-Event-Id`: Unique event ID (`evt_...`)
- `X-Xorvila-Timestamp`: Unix epoch seconds
- `X-Xorvila-Signature`: `t=<timestamp>,v1=<hex-hmac-sha256>`

Signed string format:
```text
<timestamp>.<event_id>.<raw_json_body>
```

Node.js verification example:
```ts
import crypto from 'node:crypto';

export function verifyXorvilaWebhook(rawBody: string, headers: Record<string, string>, secret: string): boolean {
  const sigHeader = headers['x-xorvila-signature'];
  const eventId = headers['x-xorvila-event-id'];
  const parts = Object.fromEntries(sigHeader.split(',').map((p) => p.split('=')));
  const ts = Number(parts.t);
  if (Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${ts}.${eventId}.${rawBody}`).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(parts.v1), Buffer.from(expected));
}
```
