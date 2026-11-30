-- Xorvila Pay Migration: Fund Requests, Payment Orders, UTR Mapping Engine, Wallet Balances & Immutable Ledger
-- Preserves UTR as VARCHAR/TEXT to retain leading zeros (e.g. "007573198601")

ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'CREATED';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'PROCESSING';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'PAYMENT_DETECTED';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'REFUNDED';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'MANUAL_REVIEW';

CREATE TYPE "LedgerEntryType" AS ENUM ('CREDIT', 'DEBIT', 'REFUND');

ALTER TABLE "email_observer_state"
  ADD COLUMN IF NOT EXISTS "parse_errors_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "connection_failures_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "last_processed_email_at" TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS "last_processed_subject" TEXT;

CREATE TABLE IF NOT EXISTS "fund_requests" (
  "id" UUID PRIMARY KEY,
  "request_id" TEXT NOT NULL UNIQUE,
  "order_id" TEXT NOT NULL UNIQUE,
  "user_id" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "payment_id" TEXT NOT NULL UNIQUE,
  "transaction_ref" TEXT NOT NULL UNIQUE,
  "idempotency_key" TEXT UNIQUE,
  "amount" NUMERIC(14, 2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
  "qr_payload" TEXT,
  "gateway_txn_id" TEXT,
  "bank_utr" TEXT,
  "verification_note" TEXT,
  "expires_at" TIMESTAMPTZ NOT NULL,
  "paid_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS "payment_orders" (
  "id" UUID PRIMARY KEY,
  "order_id" TEXT NOT NULL UNIQUE,
  "user_id" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "fund_request_id" UUID REFERENCES "fund_requests"("id") ON DELETE SET NULL,
  "amount" NUMERIC(14, 2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "upi_reference" TEXT NOT NULL,
  "gateway_transaction_id" TEXT,
  "bank_utr" TEXT,
  "payment_timestamp" TIMESTAMPTZ,
  "verification_status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS "transactions" (
  "id" UUID PRIMARY KEY,
  "order_id" TEXT NOT NULL,
  "fund_request_id" UUID REFERENCES "fund_requests"("id") ON DELETE SET NULL,
  "user_id" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "amount" NUMERIC(14, 2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "gateway_txn_id" TEXT NOT NULL UNIQUE,
  "famapp_txn_id" TEXT,
  "utr" TEXT NOT NULL UNIQUE,
  "payer_name" TEXT,
  "receiver_name" TEXT,
  "receiving_account" TEXT,
  "status" "PaymentStatus" NOT NULL DEFAULT 'PAID',
  "credited_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS "payment_emails" (
  "id" UUID PRIMARY KEY,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "external_message_id" TEXT NOT NULL UNIQUE,
  "sender_address" TEXT NOT NULL,
  "receiver_name" TEXT,
  "sender_name" TEXT,
  "received_amount" NUMERIC(14, 2),
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "famapp_transaction_id" TEXT,
  "utr" TEXT,
  "payment_date" TEXT,
  "payment_time" TEXT,
  "updated_balance" NUMERIC(14, 2),
  "subject" TEXT,
  "verification_status" TEXT NOT NULL DEFAULT 'OBSERVED',
  "parse_error" TEXT,
  "is_duplicate" BOOLEAN NOT NULL DEFAULT FALSE,
  "raw_metadata" JSONB,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS "payment_provider_events" (
  "id" UUID PRIMARY KEY,
  "event_id" TEXT NOT NULL UNIQUE,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "order_id" TEXT NOT NULL,
  "gateway_id" TEXT NOT NULL,
  "bank_utr" TEXT NOT NULL,
  "amount" NUMERIC(14, 2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "receiving_account" TEXT,
  "event_type" TEXT NOT NULL DEFAULT 'payment.settled',
  "signature_valid" BOOLEAN NOT NULL DEFAULT TRUE,
  "event_timestamp" TIMESTAMPTZ NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PROCESSED',
  "raw_payload" JSONB NOT NULL,
  "processed_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS "payment_mappings" (
  "id" UUID PRIMARY KEY,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "order_id" TEXT NOT NULL UNIQUE,
  "gateway_id" TEXT NOT NULL UNIQUE,
  "bank_utr" TEXT NOT NULL UNIQUE,
  "receiving_account" TEXT,
  "amount" NUMERIC(14, 2) NOT NULL,
  "status" "PaymentStatus" NOT NULL DEFAULT 'VERIFYING',
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS "wallet_balances" (
  "id" UUID PRIMARY KEY,
  "user_id" UUID NOT NULL UNIQUE REFERENCES "users"("id") ON DELETE CASCADE,
  "available_balance" NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
  "pending_balance" NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
  "total_credited" NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS "wallet_ledger" (
  "id" UUID PRIMARY KEY,
  "user_id" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "fund_request_id" UUID REFERENCES "fund_requests"("id") ON DELETE SET NULL,
  "order_id" TEXT NOT NULL,
  "entry_type" "LedgerEntryType" NOT NULL,
  "amount" NUMERIC(14, 2) NOT NULL,
  "balance_before" NUMERIC(14, 2) NOT NULL,
  "balance_after" NUMERIC(14, 2) NOT NULL,
  "utr" TEXT,
  "idempotency_key" TEXT NOT NULL UNIQUE,
  "note" TEXT NOT NULL DEFAULT '',
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS "system_settings" (
  "id" UUID PRIMARY KEY,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "setting_key" TEXT NOT NULL,
  "value_plain" TEXT,
  "value_encrypted" TEXT,
  "is_secret" BOOLEAN NOT NULL DEFAULT FALSE,
  "updated_by" TEXT,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE ("merchant_id", "setting_key")
);

CREATE INDEX IF NOT EXISTS "idx_fund_requests_user_created" ON "fund_requests"("user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "idx_fund_requests_status" ON "fund_requests"("status", "expires_at");
CREATE INDEX IF NOT EXISTS "idx_payment_orders_utr" ON "payment_orders"("bank_utr");
CREATE INDEX IF NOT EXISTS "idx_payment_emails_utr" ON "payment_emails"("utr");
CREATE INDEX IF NOT EXISTS "idx_payment_emails_famapp_id" ON "payment_emails"("famapp_transaction_id");
CREATE INDEX IF NOT EXISTS "idx_wallet_ledger_user_created" ON "wallet_ledger"("user_id", "created_at" DESC);
