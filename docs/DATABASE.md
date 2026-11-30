# Xorvila Pay — Database Architecture & Prisma Schema

Xorvila Pay uses **PostgreSQL** as the production source of truth via Prisma ORM (`prisma/schema.prisma` and `prisma/migrations/20261128000000_init/migration.sql`). When `DATABASE_URL` is configured in private environment variables, the backend connects automatically via `pg.Pool`; in unconfigured local sandbox previews, it runs against an identical relational SQL schema using Node 22's embedded `node:sqlite`.

## Core Models (12 Tables)

1. **`users`**: Admin accounts with UUIDv7 primary keys, Argon2id `password_hash`, RBAC `role` (`SUPER_ADMIN`, `ADMIN`, `OPERATOR`, `AUDITOR`), and hashed time-limited password reset tokens.
2. **`sessions`**: Server-side session registry storing SHA-256 `token_hash`, expiry, IP/user-agent metadata, and `revoked_at`.
3. **`merchants`**: Merchant identity, support contacts, default currency, expiry window, and `SANDBOX`/`LIVE` mode.
4. **`merchant_settings`**: Categorized key-value settings (`payment`, `email`) with `value_encrypted` (AES-256-GCM) for secrets.
5. **`payments`**: Payment intents with unique `payment_id`, unique `transaction_ref`, unique `(merchant_id, order_id, environment)`, unique `(merchant_id, idempotency_key)`, strict `PaymentStatus` enum, and `provider_reference`.
6. **`payment_observations`**: Read-only email notifications (`FAMPAY_EMAIL`), customer UTR lookups (`CUSTOMER_UTR_UNVERIFIED`), and provider settlements (`AUTHORITATIVE_PROVIDER`), deduplicated by unique `external_message_id`.
7. **`reconciliations`**: Full audit log of automated matches, mismatches, duplicate references, expired observations, manual review overrides (`is_manual_override`), and authoritative settlements.
8. **`api_keys`**: Stores only `key_prefix` and SHA-256 `key_hash`, scopes, expiry, rotation chain, and revocation timestamps.
9. **`webhook_endpoints`**: Destination URLs, AES-256-GCM encrypted signing secrets, subscribed event arrays, and retry policies.
10. **`webhook_events`**: Transactional outbox queue recording event payloads, attempt counts, exponential backoff timestamps, HTTP response status, and latency.
11. **`audit_logs`**: Append-only operational audit trail across 9 categories with automatic secret redaction.
12. **`email_observer_state`**: Tracks read-only IMAP UID watermarks, last poll/success timestamps, processed counts, and duplicate skips.

## Migrations

```bash
# Validate schema
npx prisma validate

# Apply migrations to PostgreSQL (requires private DATABASE_URL)
npx prisma migrate deploy
```
