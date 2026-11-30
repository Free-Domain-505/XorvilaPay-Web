# Xorvila Pay — Security Architecture & Trust Boundaries

## Payment Verification Invariants

Xorvila Pay is strictly **sandbox-first** and enforces non-negotiable financial integrity rules:

- **QR Generation** -> `PENDING` (never proof of payment; sandbox QR clearly labelled `SANDBOX TEST QR — NOT PROOF OF PAYMENT`).
- **FamPay Read-Only Email Notification** -> `OBSERVED` (or `REVIEW_REQUIRED` on mismatch/duplicate/expiry/ambiguity). Never marks a payment `PAID`.
- **Customer-Provided UTR** -> Stored strictly as `UNVERIFIED`. Never marks a payment `PAID`.
- **Manual Admin Review** -> Recorded separately with `is_manual_override = true` and explicit audit note; cannot falsely claim bank settlement.
- **Authoritative Provider Confirmation** -> The **only** event eligible to transition a payment to `PAID`.

## Cryptography & Secret Handling

- **Admin Passwords**: Hashed with RFC 9106 **Argon2id** (`hash-wasm`) with 16-byte random salt. Zero hardcoded passwords; first-run admin setup claims the initial `SUPER_ADMIN` account and permanently locks afterward.
- **Settings Encryption**: Sensitive fields (`imap_password`, `webhook_signing_secret`) are encrypted at rest with **AES-256-GCM** using `MASTER_ENCRYPTION_KEY`. Decrypted values are never returned to the browser or written to logs.
- **API Keys**: Stored strictly as **SHA-256** hashes compared with `crypto.timingSafeEqual`. Plaintext keys are displayed once at creation/rotation.
- **Sessions & CSRF**: Random 256-bit tokens stored as SHA-256 hashes in DB, delivered via `HttpOnly` cookies (`SameSite=None; Secure; Partitioned` over HTTPS) with `X-Requested-With` / `Origin` CSRF validation.
- **SSRF Protection**: Outbound webhook and callback URLs reject loopback, private RFC1918, and cloud metadata IP ranges (`127.0.0.1`, `169.254.169.254`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`).
- **Prohibited Data**: Xorvila Pay never requests, accepts, or stores UPI PINs, OTPs, bank passwords, or customer banking credentials.
