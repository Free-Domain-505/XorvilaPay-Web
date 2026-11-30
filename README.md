# Xorvila Pay — Automatic UPI Payment Gateway & Fund Verification System

Xorvila Pay is a TypeScript/Node.js + React UPI payment gateway and automated fund verification console designed around read-only FamApp/FamPay email detection and authoritative payment-provider UTR reconciliation.

## Core Architecture

1. **Dynamic NPCI UPI QR Generation**: Every fund request generates a unique `order_id` (`XVP-YYYYMMDD-XXXXX`), `request_id` (`REQ-...`), `transaction_ref`, expiration timer, and standard `upi://pay` QR (`pa`, `pn`, `am`, `cu=INR`, `tr`, `tn`)—without requiring payers to type manual payment notes, UTR codes, or upload screenshots.
2. **Continuous FamApp Email Observer (`no-reply@famapp.in` / `alerts@fampay.in`)**: Read-only IMAP IDLE + polling observer with HTML/MIME decoding, duplicate Message-ID suppression, malformed-email telemetry, and 8-field extraction (`receiverName`, `senderName`, `receivedAmount`, `famappTransactionId`, leading-zero-preserving `utr`, `paymentDate`, `paymentTime`, `updatedBalance`).
3. **UTR Correlation & Atomic Wallet Ledger**:
   - Maps `order_id ↔ gateway_id ↔ bank_utr` in `payment_mappings`.
   - Verifies signed payment-provider callbacks (`HMAC-SHA256`, `±300s` timestamp window, `event_id` replay protection, `UNIQUE(utr)` duplicate-UTR blocking).
   - Settles orders inside **one atomic database transaction**: marks `fund_requests`, `payment_orders`, `payments`, and `transactions` as `PAID`, and credits `wallet_balances` + `wallet_ledger` idempotently.
   - Strict trust boundary: email observations (`OBSERVED` / `PAYMENT_DETECTED`) and customer-entered UTRs (`UNVERIFIED`) **never** mark orders `PAID` or credit funds on their own, and simultaneous identical-amount orders are never settled by amount alone.
4. **Live Updates**: Server-Sent Events (`/api/funds/stream/:orderId`, `/api/admin/sync/stream`) paired with 3-second polling fallback update checkout and wallet views immediately when verification completes.

## Quick Start (Local Development)

```bash
npm install
cp .env.example .env
# Edit .env and set MASTER_ENCRYPTION_KEY & PROVIDER_SETTLEMENT_SECRET
npm run dev
```

Default admin credentials seeded on first boot (`ensurePermanentAdmin`):
- **Username**: `admin` (Role: `SUPER_ADMIN`)
- **Password**: `admin123` (override via `PERMANENT_ADMIN_USERNAME` / `PERMANENT_ADMIN_PASSWORD`)

## Running Tests & Verification

```bash
# Run core security & gateway tests + 15 Fund/UTR engine scenarios
npx tsx --test backend/src/tests/xorvila.test.ts backend/src/tests/fundEngine.test.ts

# Typecheck & Lint
npm run lint
npm run build
```

## Documentation

- [REST API & Webhook Reference](./docs/API.md)
- [Production Deployment Guide (PostgreSQL, Prisma, Nginx, PM2, systemd)](./docs/DEPLOYMENT.md)
