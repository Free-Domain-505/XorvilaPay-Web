# Xorvila Pay — REST API & Webhook Reference

Base URL: `https://<your-xorvila-domain>`

## Authentication & Security

- **Merchant API (`/api/v1/*`)**: Pass a scoped API key in `X-API-Key: xrv_sbx_...` (or `Authorization: Bearer xrv_sbx_...`). Keys are stored strictly as SHA-256 hashes and verified in constant time.
- **Session & CSRF (`/api/wallet/*`, `/api/funds/*`, `/api/admin/*`)**: Uses `HttpOnly` session cookies (`xorvila_session`) plus `X-Requested-With: Xorvila-Admin` header.
- **Public Checkout (`/api/public/checkout/:paymentId`)**: Read-only sanitized checkout state without merchant credentials.
- **Provider Webhooks (`/api/webhooks/*`)**: Verified via HMAC-SHA256 (`X-Xorvila-Provider-Signature: t=<unixSec>,v1=<hex>` + `X-Xorvila-Event-Id`, or `X-Webhook-Signature` + `X-Webhook-Timestamp`) against `PROVIDER_SETTLEMENT_SECRET` within a `±300s` replay window.

---

## Wallet & Add Funds Endpoints

### 1. Get Wallet Balance & Ledger
`GET /api/wallet/balance`

Returns the signed-in user's real-time `wallet` (`available_balance`, `pending_balance`, `total_credited`, `currency`) and recent `ledger` entries (`CREDIT` / `REFUND` with `balance_before`, `balance_after`, and `utr`).

### 2. Create Fund Request & Dynamic UPI QR
`POST /api/funds/create`

Headers:
- `Idempotency-Key: <unique-uuid>` (optional, strongly recommended)

Body:
```json
{
  "amount": 100.00,
  "currency": "INR",
  "description": "Add Funds to Wallet"
}
```
Response (`201 Created`, or `200 OK` on idempotent replay):
- `fund_request`: `order_id` (`XVP-YYYYMMDD-...`), `request_id` (`REQ-...`), `payment_id`, `transaction_ref`, `amount`, `status` (`PENDING`), `expires_at`
- `qr`: `payload` (`upi://pay?pa=...&pn=...&am=...&cu=INR&tr=...&tn=...` or masked launch URL), `dataUrl`, `upiAppLinks`

### 3. Fund History
`GET /api/funds/history`

Returns the signed-in user's fund requests joined with settled `utr`, `gateway_txn_id`, `famapp_txn_id`, `payer_name`, and `credited_at`.

### 4. Real-Time Fund Order Status & SSE Stream
- `GET /api/funds/status/:orderId` — Returns `fundRequest`, `paymentOrder`, `transaction`, `mapping`, `matchedEmail` (all 8 parsed FamApp fields), `qr`, and sanitized merchant display metadata.
- `GET /api/funds/stream/:orderId` — Server-Sent Events (`event: fund_status`) pushing instant state updates (`PENDING`, `VERIFYING`, `PAYMENT_DETECTED`, `PAID`, `EXPIRED`, `REFUNDED`, `MANUAL_REVIEW`).

---

## Authoritative Payment Provider Webhooks

### 5. Verified Payment Settlement / UTR Mapping
`POST /api/webhooks/payment`

Required headers:
- `X-Xorvila-Event-Id: <unique-event-id>`
- `X-Xorvila-Provider-Signature: t=<unixSec>,v1=<hmacSha256Hex>`

Body:
```json
{
  "order_id": "XVP-20261201-10001",
  "gateway_id": "GW-F1-1193",
  "bank_utr": "007573198601",
  "amount": 100.00,
  "currency": "INR",
  "receiving_account": "7667021900@fam",
  "status": "PAID",
  "payer_name": "Example Sender"
}
```
Behavior:
- `status: "VERIFYING"` creates/updates `payment_mappings` (`order_id ↔ gateway_id ↔ bank_utr`) without crediting funds.
- `status: "PAID"` atomically marks the order `PAID`, inserts `transactions` (`UNIQUE(utr)`), credits `wallet_balances`, and appends a `wallet_ledger` `CREDIT` entry.
- Duplicate UTR reuse across different orders is rejected (`409 Conflict`), audit-logged (`DUPLICATE_UTR_ATTEMPT`), and flagged `MANUAL_REVIEW`.
- Amount or receiving VPA mismatches return `422` and move the order to `MANUAL_REVIEW`.

### 6. Signed Refund Webhook
`POST /api/webhooks/refund`

Body: `{ "order_id": "XVP-20261201-10001", "refund_id": "ref_991", "amount": 100.00, "reason": "Reversal" }`

Atomically marks the order `REFUNDED`, deducts `wallet_balances.available_balance`, and records a `REFUND` ledger entry idempotently.

---

## Merchant API & Checkout Endpoints

- `POST /api/v1/payments` — Create payment (scope `payments:write`, `Idempotency-Key` supported).
- `GET /api/v1/payments/:paymentId` — Fetch payment (scope `payments:read`).
- `GET /api/public/checkout/:paymentId` — Sanitized public checkout session.
- `POST /api/public/checkout/:paymentId/utr` — Records customer-entered UTR strictly as `UNVERIFIED` support metadata (never settles `PAID`).
- `POST /api/webhooks/provider-settlement` — Legacy authoritative settlement endpoint for Merchant `/api/v1/payments` orders.

---

## Admin Console Endpoints (`/api/admin/*`)

- `GET /api/admin/dashboard` — KPIs (`total_funds_added`, `pending_count`, `unmatched_count`, `duplicate_utr_attempts`), payment provider & email observer status.
- `GET /api/admin/funds` — Search/filter fund requests across users (`search`, `status`, `limit`).
- `POST /api/admin/funds/:orderId/refund` — Admin-initiated full refund (`SUPER_ADMIN` / `ADMIN`).
- `POST /api/admin/funds/:orderId/sandbox-verify` — Sandbox-only (`environment === 'SANDBOX'`) simulated provider UTR settlement (`SUPER_ADMIN` / `ADMIN`).
- `GET /api/admin/orders` — List `payment_orders` with `upi_reference`, `gateway_transaction_id`, and `bank_utr`.
- `GET /api/admin/emails` & `GET /api/admin/email-observer` — Email observer telemetry (`processed_emails_count`, `parsing_errors_count`, `duplicate_emails_count`, `connection_failures_count`, `last_successful_fetch`, `last_processed_email`) plus parsed 8-field `payment_emails`.
- `GET /api/admin/settings` & `PUT /api/admin/settings/*` — Merchant UPI VPA, QR privacy shield, payment limits, and encrypted IMAP observer settings.
