-- Xorvila Pay PostgreSQL Initial Migration
-- Compatible with PostgreSQL 15+ and Prisma Migrate

CREATE TYPE "UserRole" AS ENUM ('SUPER_ADMIN', 'ADMIN', 'OPERATOR', 'AUDITOR');
CREATE TYPE "EnvironmentMode" AS ENUM ('SANDBOX', 'LIVE');
CREATE TYPE "PaymentStatus" AS ENUM (
  'PENDING',
  'OBSERVED',
  'VERIFYING',
  'PAID',
  'FAILED',
  'EXPIRED',
  'CANCELLED',
  'REVIEW_REQUIRED'
);
CREATE TYPE "ObservationSource" AS ENUM (
  'FAMPAY_EMAIL',
  'CUSTOMER_UTR_UNVERIFIED',
  'AUTHORITATIVE_PROVIDER'
);
CREATE TYPE "ReconciliationOutcome" AS ENUM (
  'MATCHED_OBSERVED',
  'UNMATCHED',
  'AMOUNT_MISMATCH',
  'DUPLICATE_REFERENCE',
  'EXPIRED_OBSERVATION',
  'AMBIGUOUS_MULTIPLE_MATCHES',
  'MANUAL_OVERRIDE_RECORDED',
  'AUTHORITATIVE_SETTLED'
);
CREATE TYPE "WebhookDeliveryStatus" AS ENUM ('PENDING', 'DELIVERED', 'RETRYING', 'FAILED');
CREATE TYPE "AuditSeverity" AS ENUM ('INFO', 'WARNING', 'ERROR', 'CRITICAL');

CREATE TABLE "users" (
  "id" UUID PRIMARY KEY,
  "email" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL,
  "password_hash" TEXT NOT NULL,
  "role" "UserRole" NOT NULL DEFAULT 'ADMIN',
  "is_active" BOOLEAN NOT NULL DEFAULT TRUE,
  "reset_token_hash" TEXT,
  "reset_token_expires_at" TIMESTAMPTZ,
  "last_login_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE "sessions" (
  "id" UUID PRIMARY KEY,
  "user_id" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "token_hash" TEXT NOT NULL UNIQUE,
  "ip_address" TEXT,
  "user_agent" TEXT,
  "expires_at" TIMESTAMPTZ NOT NULL,
  "revoked_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE "merchants" (
  "id" UUID PRIMARY KEY,
  "merchant_identifier" TEXT NOT NULL UNIQUE,
  "display_name" TEXT NOT NULL,
  "business_description" TEXT NOT NULL DEFAULT '',
  "support_email" TEXT NOT NULL DEFAULT '',
  "support_contact" TEXT NOT NULL DEFAULT '',
  "website_url" TEXT NOT NULL DEFAULT '',
  "default_currency" TEXT NOT NULL DEFAULT 'INR',
  "default_expiry_seconds" INTEGER NOT NULL DEFAULT 900,
  "environment" "EnvironmentMode" NOT NULL DEFAULT 'SANDBOX',
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE "merchant_settings" (
  "id" UUID PRIMARY KEY,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "category" TEXT NOT NULL,
  "setting_key" TEXT NOT NULL,
  "value_plain" TEXT,
  "value_encrypted" TEXT,
  "is_secret" BOOLEAN NOT NULL DEFAULT FALSE,
  "updated_by" TEXT,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE ("merchant_id", "category", "setting_key")
);

CREATE TABLE "payments" (
  "id" UUID PRIMARY KEY,
  "payment_id" TEXT NOT NULL UNIQUE,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "order_id" TEXT NOT NULL,
  "transaction_ref" TEXT NOT NULL UNIQUE,
  "idempotency_key" TEXT,
  "amount" NUMERIC(14, 2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
  "environment" "EnvironmentMode" NOT NULL DEFAULT 'SANDBOX',
  "customer_reference" TEXT,
  "description" TEXT NOT NULL DEFAULT '',
  "callback_url" TEXT,
  "metadata" JSONB,
  "qr_payload" TEXT,
  "provider_reference" TEXT,
  "unverified_customer_utr" TEXT,
  "manual_override_note" TEXT,
  "expires_at" TIMESTAMPTZ NOT NULL,
  "paid_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE ("merchant_id", "order_id", "environment"),
  UNIQUE ("merchant_id", "idempotency_key")
);

CREATE TABLE "payment_observations" (
  "id" UUID PRIMARY KEY,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "payment_id" UUID REFERENCES "payments"("id") ON DELETE SET NULL,
  "source" "ObservationSource" NOT NULL DEFAULT 'FAMPAY_EMAIL',
  "external_message_id" TEXT UNIQUE,
  "sender_address" TEXT,
  "subject" TEXT,
  "extracted_amount" NUMERIC(14, 2),
  "extracted_currency" TEXT NOT NULL DEFAULT 'INR',
  "extracted_reference" TEXT,
  "extracted_utr" TEXT,
  "email_date" TIMESTAMPTZ,
  "verification_status" TEXT NOT NULL DEFAULT 'OBSERVED',
  "raw_metadata" JSONB,
  "matched_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE "reconciliations" (
  "id" UUID PRIMARY KEY,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "payment_id" UUID REFERENCES "payments"("id") ON DELETE SET NULL,
  "observation_id" UUID REFERENCES "payment_observations"("id") ON DELETE SET NULL,
  "outcome" "ReconciliationOutcome" NOT NULL,
  "previous_status" "PaymentStatus",
  "new_status" "PaymentStatus",
  "amount_matches" BOOLEAN,
  "reference_matches" BOOLEAN,
  "within_expiry_window" BOOLEAN,
  "candidate_count" INTEGER NOT NULL DEFAULT 0,
  "is_manual_override" BOOLEAN NOT NULL DEFAULT FALSE,
  "reviewed_by_user_id" UUID REFERENCES "users"("id") ON DELETE SET NULL,
  "notes" TEXT NOT NULL DEFAULT '',
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE "api_keys" (
  "id" UUID PRIMARY KEY,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "created_by_id" UUID REFERENCES "users"("id") ON DELETE SET NULL,
  "name" TEXT NOT NULL,
  "key_prefix" TEXT NOT NULL,
  "key_hash" TEXT NOT NULL UNIQUE,
  "scopes" TEXT[] NOT NULL DEFAULT '{}',
  "is_revoked" BOOLEAN NOT NULL DEFAULT FALSE,
  "expires_at" TIMESTAMPTZ,
  "last_used_at" TIMESTAMPTZ,
  "rotated_from_id" UUID,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "revoked_at" TIMESTAMPTZ
);

CREATE TABLE "webhook_endpoints" (
  "id" UUID PRIMARY KEY,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "url" TEXT NOT NULL,
  "signing_secret_encrypted" TEXT NOT NULL,
  "subscribed_events" TEXT[] NOT NULL DEFAULT '{}',
  "retry_count" INTEGER NOT NULL DEFAULT 5,
  "retry_interval_seconds" INTEGER NOT NULL DEFAULT 30,
  "is_active" BOOLEAN NOT NULL DEFAULT TRUE,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE "webhook_events" (
  "id" UUID PRIMARY KEY,
  "event_id" TEXT NOT NULL UNIQUE,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "endpoint_id" UUID NOT NULL REFERENCES "webhook_endpoints"("id") ON DELETE CASCADE,
  "payment_id" UUID REFERENCES "payments"("id") ON DELETE SET NULL,
  "event_type" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "status" "WebhookDeliveryStatus" NOT NULL DEFAULT 'PENDING',
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "max_attempts" INTEGER NOT NULL DEFAULT 5,
  "next_attempt_at" TIMESTAMPTZ,
  "last_http_status" INTEGER,
  "last_response_ms" INTEGER,
  "last_error" TEXT,
  "delivered_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE "audit_logs" (
  "id" UUID PRIMARY KEY,
  "merchant_id" UUID NOT NULL REFERENCES "merchants"("id") ON DELETE CASCADE,
  "user_id" UUID REFERENCES "users"("id") ON DELETE SET NULL,
  "category" TEXT NOT NULL,
  "severity" "AuditSeverity" NOT NULL DEFAULT 'INFO',
  "action" TEXT NOT NULL,
  "entity_type" TEXT,
  "entity_id" TEXT,
  "ip_address" TEXT,
  "details" JSONB,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE "email_observer_state" (
  "id" UUID PRIMARY KEY,
  "merchant_id" UUID NOT NULL UNIQUE REFERENCES "merchants"("id") ON DELETE CASCADE,
  "status" TEXT NOT NULL DEFAULT 'IDLE',
  "last_uid_processed" INTEGER NOT NULL DEFAULT 0,
  "last_poll_at" TIMESTAMPTZ,
  "last_success_at" TIMESTAMPTZ,
  "last_error" TEXT,
  "processed_count" INTEGER NOT NULL DEFAULT 0,
  "duplicate_skipped" INTEGER NOT NULL DEFAULT 0,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX "idx_sessions_user" ON "sessions"("user_id");
CREATE INDEX "idx_sessions_expires" ON "sessions"("expires_at");
CREATE INDEX "idx_merchant_settings_cat" ON "merchant_settings"("merchant_id", "category");
CREATE INDEX "idx_payments_merchant_status_created" ON "payments"("merchant_id", "status", "created_at" DESC);
CREATE INDEX "idx_payments_status_expires" ON "payments"("status", "expires_at");
CREATE INDEX "idx_observations_merchant_created" ON "payment_observations"("merchant_id", "created_at" DESC);
CREATE INDEX "idx_observations_ref" ON "payment_observations"("extracted_reference");
CREATE INDEX "idx_observations_utr" ON "payment_observations"("extracted_utr");
CREATE INDEX "idx_reconciliations_merchant_created" ON "reconciliations"("merchant_id", "created_at" DESC);
CREATE INDEX "idx_reconciliations_payment" ON "reconciliations"("payment_id");
CREATE INDEX "idx_webhook_events_queue" ON "webhook_events"("status", "next_attempt_at");
CREATE INDEX "idx_audit_logs_cat_created" ON "audit_logs"("merchant_id", "category", "created_at" DESC);
CREATE INDEX "idx_audit_logs_severity" ON "audit_logs"("severity", "created_at" DESC);
