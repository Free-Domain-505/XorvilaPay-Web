# Xorvila Pay — Read-Only FamPay Email Observer Guide

## Purpose & Strict Security Boundaries

The FamPay Email Observer monitors an authorised mailbox strictly in **read-only IMAP mode** (`mailboxOpen(folder, { readOnly: true })`) to extract early payment notification signals for reconciliation.

### Rules Enforced in Code

1. **Sender Allowlist**: Emails from senders outside `allowed_sender_addresses` (e.g., `alerts@fampay.in`, `no-reply@fampay.in`) are rejected and logged.
2. **Duplicate Defense**: Every processed email is deduplicated by `external_message_id` and by extracted UTR/reference.
3. **Zero Auto-Settlement**: An email observation can **never** transition a payment to `PAID`. Exact matches set status to `OBSERVED`; mismatches, duplicates, expired payments, or missing references set status to `REVIEW_REQUIRED`.
4. **Encrypted Credentials**: IMAP app passwords are encrypted with AES-256-GCM in `merchant_settings` and never exposed in API responses or logs.
5. **Minimal Metadata Retention**: Only extracted amount, transaction reference, UTR, sender address, and audit flags are stored — personal customer email content is not unnecessarily persisted.

## Configuring in Settings Manager

1. Open **Settings -> Email / IMAP**.
2. Provide IMAP Hostname (e.g., `imap.gmail.com`), Port (`993`), Encryption (`TLS`), Folder (`INBOX`), Polling Interval (`60s`), and a dedicated read-only App Password.
3. Save and click **Test Connection** on the **Email Observer** page to confirm read-only mailbox access.
