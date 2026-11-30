-- Xorvila Pay Migration: QR Retry Attempts & Payment Recovery Reconciliation

ALTER TABLE "payments"
  ADD COLUMN IF NOT EXISTS "retry_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "max_retries" INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS "payment_session_id" TEXT,
  ADD COLUMN IF NOT EXISTS "reconciliation_state" TEXT;

CREATE TABLE IF NOT EXISTS "payment_attempts" (
  "id" UUID PRIMARY KEY,
  "payment_id" UUID NOT NULL REFERENCES "payments"("id") ON DELETE CASCADE,
  "payment_session_id" TEXT NOT NULL,
  "original_order_id" TEXT NOT NULL,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "attempt_number" INTEGER NOT NULL,
  "transaction_reference" TEXT NOT NULL UNIQUE,
  "idempotency_key" TEXT,
  "qr_payload" TEXT,
  "expires_at" TIMESTAMPTZ NOT NULL,
  "retry_created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "payment_status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "matched_utr" TEXT,
  "verified_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE ("payment_id", "attempt_number"),
  UNIQUE ("payment_id", "idempotency_key")
);

CREATE INDEX IF NOT EXISTS "idx_payment_attempts_session" ON "payment_attempts"("payment_session_id");
CREATE INDEX IF NOT EXISTS "idx_payment_attempts_order" ON "payment_attempts"("original_order_id");
CREATE INDEX IF NOT EXISTS "idx_payment_attempts_ref" ON "payment_attempts"("transaction_reference");
