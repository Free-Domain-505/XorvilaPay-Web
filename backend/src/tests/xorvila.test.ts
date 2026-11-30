import test from 'node:test';
import assert from 'node:assert/strict';
import {
  constantTimeHashEqual,
  decryptSecret,
  encryptSecret,
  generateApiKeyPair,
  hashPasswordArgon2id,
  sha256Hex,
  signWebhookPayload,
  validateSafeOutboundUrl,
  verifyPasswordArgon2id,
  verifyWebhookSignature,
} from '../security/crypto.ts';
import { parseFamPayEmail } from '../services/emailParserService.ts';
import { validateSafeImapHost } from '../services/imapObserverService.ts';
import { evaluateObservationAgainstCandidates, type CandidatePayment } from '../services/reconciliationLogic.ts';
import { computeBackoffSeconds } from '../services/webhookService.ts';
import { buildQrPayload, buildUpiAppDeepLink, generatePaymentQr } from '../services/qrService.ts';
import { ensureDefaultMerchantAndSeed, ensurePermanentAdmin, setDbForTesting, toBool, XorvilaDatabase } from '../database/db.ts';
import {
  applyAuthoritativeProviderSettlement,
  applyManualReview,
  createPayment,
  detectPaymentStatus,
  expireOverduePayments,
  ingestEmailObservation,
  reconcileUnmatchedObservations,
  recordUnverifiedCustomerUtr,
} from '../services/paymentService.ts';
import {
  evaluatePaymentDetection,
  type DetectionObservationRecord,
  type DetectionPaymentRecord,
} from '../services/paymentDetectionEngine.ts';
import { getDecryptedImapConfig, getPrimaryMerchantId, getSafeSettings, updateEmailSettings, updateMerchantSettings } from '../services/settingsService.ts';
import { uuidv7 } from '../utils/uuidv7.ts';
import { requireCsrfCheck, requireRole } from '../middleware/auth.ts';
import { adminLoginSchema, userRegisterSchema } from '../validators/schemas.ts';
import { getLiveDbSnapshot } from '../services/liveSyncService.ts';
import { computePaymentAnalytics } from '../services/analyticsService.ts';
import {
  createOrderFromPayLink,
  getPublicPayLinkBySlug,
  listAdminPayLinks,
  maskUpiVpa,
  revealPayLinkVpa,
  upsertPayLink,
} from '../services/payLinkService.ts';
import {
  parseEnvFileContent,
  sanitizeEnvValue,
  upsertEnvLocalVars,
} from '../security/envLocalStore.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('1. Argon2id password hashing and verification', async () => {
  const hash = await hashPasswordArgon2id('XorvilaSecure2026!');
  assert.ok(hash.startsWith('$argon2id$'));
  assert.equal(await verifyPasswordArgon2id('XorvilaSecure2026!', hash), true);
  assert.equal(await verifyPasswordArgon2id('WrongPassword123', hash), false);
});

test('2. AES-256-GCM settings encryption round-trip and tamper resistance', () => {
  const testKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const secret = 'imap-app-password-super-secret';
  const encrypted = encryptSecret(secret, testKey);
  assert.ok(encrypted.startsWith('v1:'));
  assert.notEqual(encrypted, secret);
  assert.equal(decryptSecret(encrypted, testKey), secret);

  // Tampered ciphertext must throw
  const tampered = encrypted.slice(0, -4) + 'AAAA';
  assert.throws(() => decryptSecret(tampered, testKey));
});

test('3. API key generation, SHA-256 hashing, and constant-time validation', () => {
  const pair = generateApiKeyPair('SANDBOX');
  assert.ok(pair.plaintext.startsWith('xrv_sbx_'));
  assert.equal(pair.hash, sha256Hex(pair.plaintext));
  assert.equal(constantTimeHashEqual(pair.hash, sha256Hex(pair.plaintext)), true);
  assert.equal(constantTimeHashEqual(pair.hash, sha256Hex('xrv_sbx_wrong_key')), false);
});

test('4. Webhook HMAC-SHA256 signing, verification, and exponential backoff', () => {
  const secret = 'whsec_test_signing_secret_2026';
  const eventId = 'evt_test_12345';
  const payload = JSON.stringify({ event_id: eventId, type: 'payment.paid', amount: 500 });
  const ts = Math.floor(Date.now() / 1000);

  const signature = signWebhookPayload(payload, secret, ts, eventId);
  assert.equal(verifyWebhookSignature(payload, signature, secret, eventId), true);
  assert.equal(verifyWebhookSignature(payload + ' ', signature, secret, eventId), false);
  assert.equal(verifyWebhookSignature(payload, signature, 'wrong_secret', eventId), false);

  // Exponential backoff progression
  assert.equal(computeBackoffSeconds(30, 1), 30);
  assert.equal(computeBackoffSeconds(30, 2), 60);
  assert.equal(computeBackoffSeconds(30, 3), 120);
  assert.equal(computeBackoffSeconds(30, 10), 3600);
});

test('5. SSRF outbound URL validator blocks private/metadata hosts and permits public & sandbox sink', () => {
  assert.equal(validateSafeOutboundUrl('https://merchant.example.com/webhooks').valid, true);
  assert.equal(validateSafeOutboundUrl('/api/sandbox/webhook-sink').valid, true);
  assert.equal(validateSafeOutboundUrl('http://127.0.0.1:8080/hook').valid, false);
  assert.equal(validateSafeOutboundUrl('http://169.254.169.254/latest/meta-data/').valid, false);
  assert.equal(validateSafeOutboundUrl('http://10.0.0.5/internal').valid, false);
  assert.equal(validateSafeOutboundUrl('javascript:alert(1)').valid, false);
});

test('6. FamPay email parser enforces sender allowlist and NEVER emits PAID', () => {
  const allowlist = ['alerts@fampay.in', 'no-reply@fampay.in'];

  const validEmail = parseFamPayEmail(
    {
      messageId: '<msg-001@fampay.in>',
      from: 'FamPay Alerts <alerts@fampay.in>',
      subject: 'FamPay UPI Alert: Received ₹1,250.50',
      body: 'You received Rs. 1,250.50 for Ref XRV-261128-AB12CD. UTR: 433290184512.',
    },
    allowlist,
    'XRV'
  );

  assert.equal(validEmail.accepted, true);
  assert.equal(validEmail.extractedAmount, 1250.5);
  assert.equal(validEmail.extractedReference, 'XRV-261128-AB12CD');
  assert.equal(validEmail.extractedUtr, '433290184512');
  assert.equal(validEmail.verificationStatus, 'OBSERVED');

  const spoofedEmail = parseFamPayEmail(
    {
      messageId: '<msg-002@evil.example>',
      from: 'spoof@evil.example',
      subject: 'FamPay UPI Alert: Received ₹1,250.50',
      body: 'Ref XRV-261128-AB12CD UTR 433290184512',
    },
    allowlist,
    'XRV'
  );
  assert.equal(spoofedEmail.accepted, false);
});

test('7. Pure reconciliation rules: email -> OBSERVED, mismatch/duplicate/expired/ambiguous -> REVIEW_REQUIRED, only provider -> PAID', () => {
  const future = new Date(Date.now() + 600_000).toISOString();
  const past = new Date(Date.now() - 600_000).toISOString();
  const now = new Date().toISOString();

  const pendingPayment: CandidatePayment = {
    id: uuidv7(),
    paymentId: 'pay_sbx_test001',
    orderId: 'ORD-TEST-1',
    transactionRef: 'XRV-261128-TEST01',
    amount: 500,
    currency: 'INR',
    status: 'PENDING',
    expiresAt: future,
    createdAt: now,
  };

  // Exact email match -> OBSERVED (NEVER PAID)
  const exactEmail = evaluateObservationAgainstCandidates(
    {
      source: 'FAMPAY_EMAIL',
      extractedAmount: 500,
      extractedCurrency: 'INR',
      extractedReference: 'XRV-261128-TEST01',
      extractedUtr: '433211112222',
      observedAt: now,
    },
    [pendingPayment],
    false
  );
  assert.equal(exactEmail.outcome, 'MATCHED_OBSERVED');
  assert.equal(exactEmail.newStatus, 'OBSERVED');

  // Amount mismatch -> REVIEW_REQUIRED
  const mismatch = evaluateObservationAgainstCandidates(
    {
      source: 'FAMPAY_EMAIL',
      extractedAmount: 450,
      extractedCurrency: 'INR',
      extractedReference: 'XRV-261128-TEST01',
      extractedUtr: '433211112223',
      observedAt: now,
    },
    [pendingPayment],
    false
  );
  assert.equal(mismatch.outcome, 'AMOUNT_MISMATCH');
  assert.equal(mismatch.newStatus, 'REVIEW_REQUIRED');

  // Duplicate UTR -> REVIEW_REQUIRED
  const duplicate = evaluateObservationAgainstCandidates(
    {
      source: 'FAMPAY_EMAIL',
      extractedAmount: 500,
      extractedCurrency: 'INR',
      extractedReference: 'XRV-261128-TEST01',
      extractedUtr: '433211112222',
      observedAt: now,
    },
    [pendingPayment],
    true
  );
  assert.equal(duplicate.outcome, 'DUPLICATE_REFERENCE');
  assert.equal(duplicate.newStatus, 'REVIEW_REQUIRED');

  // Expired payment observation -> REVIEW_REQUIRED
  const expiredPayment: CandidatePayment = { ...pendingPayment, status: 'EXPIRED', expiresAt: past };
  const lateObs = evaluateObservationAgainstCandidates(
    {
      source: 'FAMPAY_EMAIL',
      extractedAmount: 500,
      extractedCurrency: 'INR',
      extractedReference: 'XRV-261128-TEST01',
      extractedUtr: '433211112229',
      observedAt: now,
    },
    [expiredPayment],
    false
  );
  assert.equal(lateObs.outcome, 'EXPIRED_OBSERVATION');
  assert.equal(lateObs.newStatus, 'REVIEW_REQUIRED');

  // Customer UTR -> UNVERIFIED, never changes status to PAID
  const custUtr = evaluateObservationAgainstCandidates(
    {
      source: 'CUSTOMER_UTR_UNVERIFIED',
      extractedAmount: 500,
      extractedCurrency: 'INR',
      extractedReference: 'XRV-261128-TEST01',
      extractedUtr: '999988887777',
      observedAt: now,
    },
    [pendingPayment],
    false
  );
  assert.notEqual(custUtr.newStatus, 'PAID');

  // Authoritative provider -> PAID
  const providerConfirm = evaluateObservationAgainstCandidates(
    {
      source: 'AUTHORITATIVE_PROVIDER',
      extractedAmount: 500,
      extractedCurrency: 'INR',
      extractedReference: 'XRV-261128-TEST01',
      extractedUtr: 'NPCI-AUTH-9910',
      observedAt: now,
    },
    [pendingPayment],
    false
  );
  assert.equal(providerConfirm.outcome, 'AUTHORITATIVE_SETTLED');
  assert.equal(providerConfirm.newStatus, 'PAID');
});

test('8. Sandbox QR generation clearly labels sandbox and never exposes private credentials', async () => {
  const qr = await generatePaymentQr({
    paymentId: 'pay_sbx_qr001',
    transactionRef: 'XRV-261128-QR01',
    amount: 250,
    currency: 'INR',
    merchantDisplayName: 'Xorvila Test',
    environment: 'SANDBOX',
  });
  assert.equal(qr.isSandbox, true);
  assert.ok(qr.label.includes('SANDBOX'));
  assert.ok(qr.payload.startsWith('xorvila-sandbox://pay?'));
  assert.ok(qr.dataUrl.startsWith('data:image/png;base64,'));
});

test('9. RBAC permission middleware blocks unauthorized roles', () => {
  const guard = requireRole(['SUPER_ADMIN', 'ADMIN']);
  let statusCode = 200;
  let nextCalled = false;
  const mockRes: any = {
    status(code: number) {
      statusCode = code;
      return { json: () => {} };
    },
  };

  guard({ adminUser: { id: '1', email: 'a@b.com', name: 'A', role: 'AUDITOR', sessionId: 's1' } } as any, mockRes, () => {
    nextCalled = true;
  });
  assert.equal(statusCode, 403);
  assert.equal(nextCalled, false);

  guard({ adminUser: { id: '2', email: 'b@b.com', name: 'B', role: 'ADMIN', sessionId: 's2' } } as any, mockRes, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, true);
});

test('10. End-to-end SQL integration: payment creation, idempotency, duplicate order, expiry, email observation, duplicate email, customer UTR, manual review, settings masking, and authoritative PAID', async () => {
  const memDb = new XorvilaDatabase({ sqlitePath: ':memory:' });
  setDbForTesting(memDb);
  const merchantId = await ensureDefaultMerchantAndSeed(memDb);

  // Create payment with idempotency key
  const created1 = await createPayment({
    amount: 799,
    currency: 'INR',
    order_id: 'ORD-INT-9001',
    description: 'Integration Test Order',
    idempotencyKey: 'idem-key-9001',
  });
  assert.equal(created1.replayed, false);
  assert.equal(created1.payment.status, 'PENDING');

  // Replay with same idempotency key returns same payment
  const replayed = await createPayment({
    amount: 799,
    currency: 'INR',
    order_id: 'ORD-INT-9001',
    idempotencyKey: 'idem-key-9001',
  });
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.payment.payment_id, created1.payment.payment_id);

  // Duplicate order without same idempotency key is rejected (409)
  await assert.rejects(
    () =>
      createPayment({
        amount: 799,
        currency: 'INR',
        order_id: 'ORD-INT-9001',
        idempotencyKey: 'different-idem-key',
      }),
    (err: any) => err?.statusCode === 409
  );

  // Customer UTR never marks PAID
  const utrRes = await recordUnverifiedCustomerUtr(created1.payment.payment_id, '433200001111');
  assert.equal(utrRes.verification_status, 'UNVERIFIED');
  assert.equal(utrRes.status, 'PENDING');

  // FamPay email observation transitions PENDING -> OBSERVED (never PAID)
  const emailRes = await ingestEmailObservation(
    {
      messageId: '<int-fampay-001@fampay.in>',
      from: 'alerts@fampay.in',
      subject: `FamPay Alert: Received ₹799.00 Ref ${created1.payment.transaction_ref}`,
      body: `Credited ₹799.00 Ref ${created1.payment.transaction_ref} UTR 433200009999`,
    },
    { merchantId }
  );
  assert.equal(emailRes.accepted, true);
  assert.equal(emailRes.decision?.newStatus, 'OBSERVED');

  // Duplicate email message ID is rejected
  const dupEmailRes = await ingestEmailObservation(
    {
      messageId: '<int-fampay-001@fampay.in>',
      from: 'alerts@fampay.in',
      subject: `FamPay Alert: Received ₹799.00 Ref ${created1.payment.transaction_ref}`,
      body: `Credited ₹799.00 Ref ${created1.payment.transaction_ref} UTR 433200009999`,
    },
    { merchantId }
  );
  assert.equal(dupEmailRes.duplicate, true);

  // Manual review records override without setting PAID
  const adminUserId = uuidv7();
  await memDb.execute(
    `INSERT INTO users (id, email, name, password_hash, role, is_active, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [adminUserId, 'qa@xorvilapay.example', 'QA Admin', 'hash', 'ADMIN', true, new Date().toISOString(), new Date().toISOString()]
  );
  const reviewRes = await applyManualReview(
    {
      payment_id: created1.payment.payment_id,
      decision: 'MARK_VERIFYING',
      notes: 'Verified observation metadata, waiting on provider settlement.',
    },
    { userId: adminUserId, email: 'qa@xorvilapay.example' }
  );
  assert.equal(reviewRes.status, 'VERIFYING');
  assert.equal(reviewRes.is_manual_override, true);

  // Authoritative provider settlement transitions to PAID
  const settled = await applyAuthoritativeProviderSettlement(
    {
      payment_id: created1.payment.payment_id,
      provider_reference: 'NPCI-AUTH-INT-7741',
      settlement_status: 'PAID',
      amount: 799,
      currency: 'INR',
    },
    { source: 'TEST_PROVIDER', userId: adminUserId }
  );
  assert.equal(settled.payment.status, 'PAID');
  assert.equal(settled.payment.provider_reference, 'NPCI-AUTH-INT-7741');

  // Payment expiry test
  const expiringPayment = await createPayment({
    amount: 100,
    currency: 'INR',
    order_id: 'ORD-EXP-9002',
  });
  await memDb.execute('UPDATE payments SET expires_at = $1 WHERE payment_id = $2', [
    new Date(Date.now() - 60_000).toISOString(),
    expiringPayment.payment.payment_id,
  ]);
  const expiredCount = await expireOverduePayments();
  assert.ok(expiredCount >= 1);
  const afterExpiry = await memDb.queryOne<any>('SELECT status FROM payments WHERE payment_id = $1', [
    expiringPayment.payment.payment_id,
  ]);
  assert.equal(afterExpiry.status, 'EXPIRED');

  // Settings encryption masks secrets & preserves encrypted password on blank update
  const primaryMerchant = await getPrimaryMerchantId();
  await updateEmailSettings(
    primaryMerchant,
    {
      imap_hostname: 'imap.example.com',
      imap_port: 993,
      imap_username: 'observer@example.com',
      imap_password: 'super-secret-imap-password',
      imap_encryption_mode: 'TLS',
      mailbox_folder: 'INBOX',
      polling_interval_seconds: 60,
      allowed_sender_addresses: ['alerts@fampay.in'],
    },
    { userId: adminUserId, email: 'qa@xorvilapay.example' }
  );
  const safe = await getSafeSettings(primaryMerchant);
  assert.equal(safe.email.has_imap_password, true);
  assert.equal(safe.email.imap_password_masked, '••••••••••••••••');
  assert.equal(JSON.stringify(safe).includes('super-secret-imap-password'), false);

  memDb.close();
});

test('11. Permanent admin (admin / admin123) auto-provisions idempotently with Argon2id hash and SUPER_ADMIN role', async () => {
  const memDb = new XorvilaDatabase({ sqlitePath: ':memory:' });
  setDbForTesting(memDb);
  const merchantId = await ensureDefaultMerchantAndSeed(memDb);

  // Calling ensurePermanentAdmin again must remain idempotent
  const ensured = await ensurePermanentAdmin(memDb);
  assert.equal(ensured.username, 'admin');

  const adminRow = await memDb.queryOne<any>('SELECT * FROM users WHERE LOWER(username) = $1', ['admin']);
  assert.ok(adminRow);
  assert.equal(adminRow.role, 'SUPER_ADMIN');
  assert.equal(toBool(adminRow.is_permanent), true);
  assert.equal(toBool(adminRow.is_active), true);
  assert.ok(String(adminRow.password_hash).startsWith('$argon2id$'));
  assert.equal(await verifyPasswordArgon2id('admin123', adminRow.password_hash), true);
  assert.equal(await verifyPasswordArgon2id('wrongpass', adminRow.password_hash), false);

  // Login schema accepts username OR email identifier
  const byUsername = adminLoginSchema.safeParse({ identifier: 'admin', password: 'admin123' });
  assert.equal(byUsername.success, true);
  assert.equal(byUsername.data?.identifier, 'admin');

  const byEmail = adminLoginSchema.safeParse({ identifier: 'admin@xorvilapay.local', password: 'admin123' });
  assert.equal(byEmail.success, true);

  // Live DB snapshot reports permanent admin user and connected DB
  const snap = await getLiveDbSnapshot(memDb, merchantId, null);
  assert.equal(snap.connected, true);
  assert.equal(snap.counts.users, 1);
  assert.equal(snap.counts.payments, 0);

  memDb.close();
});

test('12. Registration schema & live DB session persistence and revocation sync', async () => {
  const memDb = new XorvilaDatabase({ sqlitePath: ':memory:' });
  setDbForTesting(memDb);
  const merchantId = await ensureDefaultMerchantAndSeed(memDb);

  // Validate registration input
  const parsed = userRegisterSchema.safeParse({
    name: 'Rohan Mehta',
    username: 'Rohan_Ops',
    email: 'ROHAN@xorvilapay.example',
    password: 'rohanPassword1',
  });
  assert.equal(parsed.success, true);
  assert.equal(parsed.data?.username, 'rohan_ops');
  assert.equal(parsed.data?.email, 'rohan@xorvilapay.example');

  const badUsername = userRegisterSchema.safeParse({
    name: 'Bad User',
    username: 'bad user with spaces!',
    email: 'bad@example.com',
    password: 'password123',
  });
  assert.equal(badUsername.success, false);

  // Persist user + live session in SQL
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  const userId = uuidv7();
  const sessionId = uuidv7();
  const pwdHash = await hashPasswordArgon2id('rohanPassword1');

  await memDb.execute(
    `INSERT INTO users (id, username, email, name, password_hash, role, is_active, is_permanent, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [userId, 'rohan_ops', 'rohan@xorvilapay.example', 'Rohan Mehta', pwdHash, 'OPERATOR', true, false, nowIso, nowIso]
  );
  await memDb.execute(
    `INSERT INTO sessions (id, user_id, token_hash, ip_address, user_agent, last_seen_at, expires_at, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [sessionId, userId, sha256Hex('test-session-token'), '127.0.0.1', 'TestRunner', nowIso, expiresAt, nowIso]
  );

  const snapActive = await getLiveDbSnapshot(memDb, merchantId, sessionId);
  assert.equal(snapActive.counts.users, 2);
  assert.equal(snapActive.counts.active_sessions, 1);
  assert.equal(snapActive.current_session?.id, sessionId);

  // Revoking session updates live DB snapshot immediately
  await memDb.execute('UPDATE sessions SET revoked_at = $1 WHERE id = $2', [nowIso, sessionId]);
  const snapRevoked = await getLiveDbSnapshot(memDb, merchantId, sessionId);
  assert.equal(snapRevoked.counts.active_sessions, 0);
  assert.equal(snapRevoked.current_session, null);

  memDb.close();
});

test('13. FamApp no-reply@famapp.in MIME quoted-printable email parser extracts amount, payer, UPI app, UTR, ignores outgoing debits, and NEVER emits PAID', () => {
  const allowlist = ['no-reply@famapp.in', 'alerts@famapp.in'];

  const rawMimeBody = [
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="fam-boundary-1"',
    '',
    '--fam-boundary-1',
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    '<div><p>You received =E2=82=B9750.00 from Rahul Verma (rahul@okaxis) via UPI.</p><p>UTR: 433290184512</p></div>',
    '--fam-boundary-1--',
  ].join('\r\n');

  const parsed = parseFamPayEmail(
    {
      messageId: '<famapp-mime-001@famapp.in>',
      from: 'FamApp <no-reply@famapp.in>',
      subject: 'Money received on FamApp',
      body: rawMimeBody,
    },
    allowlist,
    'XRV'
  );

  assert.equal(parsed.accepted, true);
  assert.equal(parsed.senderAddress, 'no-reply@famapp.in');
  assert.equal(parsed.extractedAmount, 750);
  assert.equal(parsed.extractedPayerName, 'Rahul Verma');
  assert.equal(parsed.extractedPayerVpa, 'rahul@okaxis');
  assert.equal(parsed.inferredUpiApp, 'Google Pay');
  assert.equal(parsed.extractedUtr, '433290184512');
  assert.equal(parsed.verificationStatus, 'OBSERVED');

  // Outgoing debit notification must be ignored so only incoming payments alert the user
  const outgoing = parseFamPayEmail(
    {
      messageId: '<famapp-debit-002@famapp.in>',
      from: 'no-reply@famapp.in',
      subject: 'Payment sent via FamApp',
      body: 'You paid ₹300.00 to Zomato via UPI. UTR: 433290189999.',
    },
    allowlist,
    'XRV'
  );
  assert.equal(outgoing.accepted, false);
});

test('14. IMAP host SSRF validator blocks private/loopback/metadata hosts and permits imap.gmail.com', () => {
  assert.equal(validateSafeImapHost('imap.gmail.com').valid, true);
  assert.equal(validateSafeImapHost('imap.mail.yahoo.com').valid, true);
  assert.equal(validateSafeImapHost('localhost').valid, false);
  assert.equal(validateSafeImapHost('127.0.0.1').valid, false);
  assert.equal(validateSafeImapHost('169.254.169.254').valid, false);
  assert.equal(validateSafeImapHost('10.0.0.5').valid, false);
  assert.equal(validateSafeImapHost('192.168.1.10').valid, false);
  assert.equal(validateSafeImapHost('172.16.0.1').valid, false);
  assert.equal(validateSafeImapHost('metadata.internal').valid, false);
});

test('15. 6-point forensic payment detection engine evaluates PAYMENT_DETECTED, LIKELY_MATCH, CONFLICT, NOT_DETECTED, EXPIRED, and SETTLED_PAID', () => {
  const now = Date.now();
  const basePayment: DetectionPaymentRecord = {
    id: 'pay-internal-1',
    paymentId: 'pay_det_001',
    orderId: 'ORD-DET-001',
    transactionRef: 'XRV2026DET01',
    amount: 499,
    currency: 'INR',
    status: 'PENDING',
    unverifiedCustomerUtr: '433290184512',
    providerReference: null,
    createdAt: new Date(now - 2 * 60_000).toISOString(),
    expiresAt: new Date(now + 13 * 60_000).toISOString(),
    paidAt: null,
  };

  const allowlist = ['no-reply@famapp.in', 'alerts@famapp.in'];
  const goodObs: DetectionObservationRecord = {
    id: 'obs-1',
    paymentId: null,
    source: 'FAMPAY_EMAIL',
    senderAddress: 'no-reply@famapp.in',
    subject: 'Money received on FamApp',
    extractedAmount: 499,
    extractedCurrency: 'INR',
    extractedReference: 'XRV2026DET01',
    extractedUtr: '433290184512',
    emailDate: new Date(now - 30_000).toISOString(),
    payerName: 'Aarav Sharma',
    payerVpa: 'aarav@okicici',
    upiApp: 'Google Pay',
    verificationStatus: 'OBSERVED',
    createdAt: new Date(now - 30_000).toISOString(),
  };

  // Case 1: Full 6/6 forensic match -> PAYMENT_DETECTED (still NEVER authoritatively settled!)
  const detected = evaluatePaymentDetection({
    payment: basePayment,
    observations: [goodObs],
    allowedSenders: allowlist,
  });
  assert.equal(detected.verdict, 'PAYMENT_DETECTED');
  assert.equal(detected.passedSignals, 6);
  assert.equal(detected.isPaymentDetectedByEmail, true);
  assert.equal(detected.isAuthoritativelySettled, false);

  // Case 2: Amount-only match without Ref/UTR -> LIKELY_MATCH_NEEDS_REVIEW
  const amountOnlyObs: DetectionObservationRecord = {
    ...goodObs,
    id: 'obs-2',
    extractedReference: null,
    extractedUtr: '433299998888',
  };
  const likely = evaluatePaymentDetection({
    payment: { ...basePayment, unverifiedCustomerUtr: null },
    observations: [amountOnlyObs],
    allowedSenders: allowlist,
  });
  assert.equal(likely.verdict, 'LIKELY_MATCH_NEEDS_REVIEW');
  assert.equal(likely.isAuthoritativelySettled, false);

  // Case 3: Amount mismatch on matching reference -> CONFLICT_REVIEW_REQUIRED
  const mismatchObs: DetectionObservationRecord = {
    ...goodObs,
    id: 'obs-3',
    extractedAmount: 350,
  };
  const conflictAmount = evaluatePaymentDetection({
    payment: basePayment,
    observations: [mismatchObs],
    allowedSenders: allowlist,
  });
  assert.equal(conflictAmount.verdict, 'CONFLICT_REVIEW_REQUIRED');
  assert.equal(conflictAmount.signals.find((s) => s.key === 'amountMatch')?.state, 'FAIL');

  // Case 4: Duplicate UTR across two observations -> CONFLICT_REVIEW_REQUIRED
  const dupConflict = evaluatePaymentDetection({
    payment: basePayment,
    observations: [goodObs, { ...goodObs, id: 'obs-dup' }],
    allowedSenders: allowlist,
  });
  assert.equal(dupConflict.verdict, 'CONFLICT_REVIEW_REQUIRED');
  assert.equal(dupConflict.signals.find((s) => s.key === 'uniqueUtr')?.state, 'FAIL');

  // Case 5: No observations -> NOT_DETECTED (or EXPIRED_UNPAID when expired)
  const nonePending = evaluatePaymentDetection({
    payment: basePayment,
    observations: [],
    allowedSenders: allowlist,
  });
  assert.equal(nonePending.verdict, 'NOT_DETECTED');
  assert.equal(nonePending.passedSignals, 0);

  const noneExpired = evaluatePaymentDetection({
    payment: { ...basePayment, status: 'EXPIRED' },
    observations: [],
    allowedSenders: allowlist,
  });
  assert.equal(noneExpired.verdict, 'EXPIRED_UNPAID');

  // Case 6: Authoritatively settled payment -> SETTLED_PAID
  const settled = evaluatePaymentDetection({
    payment: {
      ...basePayment,
      status: 'PAID',
      providerReference: 'NPCI-SET-9911',
      paidAt: new Date(now).toISOString(),
    },
    observations: [goodObs],
    allowedSenders: allowlist,
  });
  assert.equal(settled.verdict, 'SETTLED_PAID');
  assert.equal(settled.isAuthoritativelySettled, true);
});

test('16. Cross-signal customer UTR + no-reply@famapp.in email matches PENDING -> OBSERVED (never PAID) and reconciles unmatched observations', async () => {
  const memDb = new XorvilaDatabase({ sqlitePath: ':memory:' });
  setDbForTesting(memDb);
  const merchantId = await ensureDefaultMerchantAndSeed(memDb);

  // Create payment and simulate an incoming FamApp email arriving BEFORE customer submits UTR (no order ref in email body)
  const created = await createPayment({
    amount: 625,
    currency: 'INR',
    order_id: 'ORD-UTR-CROSS-1',
    description: 'Cross-signal UTR test',
  });

  // Ingest email containing only amount + UTR (no order ref yet)
  const obsRes = await ingestEmailObservation(
    {
      messageId: '<famapp-cross-utr-1@famapp.in>',
      from: 'FamApp <no-reply@famapp.in>',
      subject: 'You received ₹625.00 on FamApp',
      body: 'You received ₹625.00 from Priya Nair (priya@ybl) via UPI. UTR: 433211223344.',
    },
    { merchantId }
  );
  assert.equal(obsRes.accepted, true);
  // Without reference or customer UTR yet, amount-only email stays REVIEW_REQUIRED / UNMATCHED (never PAID)
  assert.notEqual(obsRes.decision?.newStatus, 'PAID');

  // Customer submits their 12-digit UTR on checkout (strictly UNVERIFIED by itself)
  const utrRes = await recordUnverifiedCustomerUtr(created.payment.payment_id, '433211223344');
  assert.equal(utrRes.verification_status, 'UNVERIFIED');

  // Re-evaluating unmatched observations now cross-matches UTR + exact amount -> OBSERVED (still never PAID!)
  await reconcileUnmatchedObservations(merchantId);

  const report = await detectPaymentStatus({
    merchantId,
    payment_id: created.payment.payment_id,
  });
  assert.equal(report.verdict, 'PAYMENT_DETECTED');
  assert.equal(report.passedSignals, 6);
  assert.equal(report.isPaymentDetectedByEmail, true);
  assert.equal(report.isAuthoritativelySettled, false);
  assert.equal(report.matchedObservation?.extractedUtr, '433211223344');
  assert.equal(report.payment?.status !== 'PAID', true);

  memDb.close();
});

test('17. .env.local credential store sanitizes line injection, merges atomically, and stores encrypted ciphertext', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xorvila-env-local-'));
  try {
    // Injection attempt via newline must be stripped into single-line quoted value
    const injected = sanitizeEnvValue('safe@fam\nEVIL_KEY=pwned');
    assert.equal(injected.includes('\n'), false);
    assert.equal(injected.includes('\r'), false);

    const testKey = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
    const encUpi = encryptSecret('7667021900@fam', testKey);
    const encImap = encryptSecret('acbk krxk yszy teat', testKey);

    const writeRes = upsertEnvLocalVars(
      {
        IMAP_USERNAME: 'fampaykrish@gmail.com',
        IMAP_PASSWORD_ENC: encImap,
        MERCHANT_UPI_ID_ENC: encUpi,
        MERCHANT_HIDE_UPI_ID_FROM_QR: 'true',
      },
      tmpDir
    );
    assert.equal(writeRes.written, true);

    const raw = fs.readFileSync(writeRes.filePath, 'utf8');
    // Plaintext secret and phone number MUST NEVER appear in .env.local
    assert.equal(raw.includes('7667021900'), false);
    assert.equal(raw.includes('acbk krxk yszy teat'), false);

    const parsed = parseEnvFileContent(raw);
    assert.equal(parsed.get('IMAP_USERNAME'), 'fampaykrish@gmail.com');
    assert.equal(decryptSecret(parsed.get('MERCHANT_UPI_ID_ENC')!, testKey), '7667021900@fam');
    assert.equal(decryptSecret(parsed.get('IMAP_PASSWORD_ENC')!, testKey), 'acbk krxk yszy teat');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('18. Payment analytics engine computes accurate KPIs, conversion funnel, timeframes, and UPI app split', () => {
  const now = Date.now();
  const todayIso = new Date(now).toISOString();
  const yesterdayIso = new Date(now - 86400_000).toISOString();

  const snapshot = computePaymentAnalytics({
    nowMs: now,
    payments: [
      { amount: 500, status: 'PAID', created_at: todayIso, paid_at: todayIso, pay_link_id: 'link-1' },
      { amount: 1500, status: 'PAID', created_at: yesterdayIso, paid_at: yesterdayIso, pay_link_id: null },
      { amount: 300, status: 'OBSERVED', created_at: todayIso, pay_link_id: 'link-1' },
      { amount: 200, status: 'PENDING', created_at: todayIso, pay_link_id: null },
      { amount: 100, status: 'EXPIRED', created_at: yesterdayIso, pay_link_id: null },
    ],
    observations: [
      { source: 'FAMPAY_EMAIL', extracted_amount: 500, upiApp: 'Google Pay', created_at: todayIso },
      { source: 'FAMPAY_EMAIL', extracted_amount: 1500, upiApp: 'PhonePe', created_at: yesterdayIso },
      { source: 'FAMPAY_EMAIL', extracted_amount: 300, upiApp: 'Google Pay', created_at: todayIso },
    ],
    payLinksSummary: { activeLinks: 1, totalLinks: 2 },
  });

  assert.equal(snapshot.avg_ticket_size, 1000);
  assert.equal(snapshot.total_attempted_volume, 2600);
  assert.equal(snapshot.funnel.created, 5);
  assert.equal(snapshot.funnel.settled_paid, 2);
  assert.equal(snapshot.funnel.observed_or_beyond, 3);
  assert.equal(snapshot.funnel.expired_or_failed, 1);
  assert.equal(snapshot.daily_7d.length, 7);
  assert.equal(snapshot.daily_30d.length, 30);
  assert.equal(snapshot.universal_qr.orders_created, 2);
  assert.equal(snapshot.universal_qr.settled_orders, 1);
  assert.equal(snapshot.universal_qr.collected_volume, 500);
  assert.equal(snapshot.upi_app_breakdown[0]?.app, 'Google Pay');
  assert.equal(snapshot.upi_app_breakdown[0]?.count, 2);
});

test('19. Universal Private QR & Merchant Settings strictly mask 7667021900@fam and NEVER leak phone number in QR payloads or public endpoints', async () => {
  const memDb = new XorvilaDatabase({ sqlitePath: ':memory:' });
  setDbForTesting(memDb);
  const merchantId = await ensureDefaultMerchantAndSeed(memDb);
  const adminRow = await memDb.queryOne<any>('SELECT * FROM users WHERE LOWER(username) = $1', ['admin']);
  assert.ok(adminRow);

  // Mask helper hides digits before @ when hideUpiId is true, returns clean VPA when false
  assert.equal(maskUpiVpa('7667021900@fam', true), '••••••••••@fam');
  assert.equal(maskUpiVpa('7667021900@fam', false), '7667021900@fam');

  // Merchant settings pre-seeds 7667021900@fam encrypted, with hide_upi_id_from_qr defaulting to false (unmasked)
  const safe = await getSafeSettings(merchantId);
  assert.equal(safe.merchant.has_merchant_upi_id, true);
  assert.equal(safe.merchant.hide_upi_id_from_qr, false);
  assert.equal(safe.merchant.merchant_upi_id_masked, '7667021900@fam');

  // Updating merchant settings with privacy shield enabled masks the UPI ID
  const updatedSafe = await updateMerchantSettings(
    merchantId,
    {
      display_name: safe.merchant.display_name,
      merchant_identifier: safe.merchant.merchant_identifier,
      business_description: safe.merchant.business_description,
      support_email: safe.merchant.support_email,
      support_contact: safe.merchant.support_contact,
      website_url: safe.merchant.website_url,
      default_currency: safe.merchant.default_currency,
      default_payment_expiry: safe.merchant.default_payment_expiry,
      merchant_upi_id: '7667021900@fam',
      hide_upi_id_from_qr: true,
    },
    { userId: adminRow.id, email: adminRow.email }
  );
  assert.equal(JSON.stringify(updatedSafe).includes('7667021900'), false);

  // Creating a Universal Private QR with 7667021900@fam never exposes phone number in admin list or public lookup
  const createdLink = await upsertPayLink(
    {
      title: 'Shop Privacy Counter',
      slug: 'shop-privacy-counter',
      upiId: '7667021900@fam',
      merchantName: 'Xorvila Merchant',
      description: 'Enter any amount to pay privately',
      minAmount: 10,
      maxAmount: 50000,
      suggestedAmounts: [99, 199, 499, 999],
      hideUpiId: true,
      isActive: true,
    },
    { userId: adminRow.id, email: adminRow.email, username: adminRow.username },
    { merchantId, baseUrl: 'http://localhost:3000' }
  );

  assert.equal(createdLink.payUrl, 'http://localhost:3000/q/shop-privacy-counter');
  assert.equal(createdLink.upiIdMasked, '••••••••••@fam');
  assert.equal(JSON.stringify(createdLink).includes('7667021900'), false);

  // Public lookup strictly omits any VPA or phone number
  const pub = await getPublicPayLinkBySlug('shop-privacy-counter');
  assert.ok(pub);
  assert.equal(pub.vpaPrivacyShield, true);
  assert.equal(JSON.stringify(pub).includes('7667021900'), false);
  assert.equal(JSON.stringify(pub).includes('@fam'), false);

  // Admin audited reveal returns exact VPA and writes audit log
  const revealed = await revealPayLinkVpa(createdLink.id, { userId: adminRow.id, email: adminRow.email }, merchantId);
  assert.equal(revealed, '7667021900@fam');

  // Customer creating an order from the Universal Private QR generates a PENDING order without leaking phone/VPA
  const customerOrder = await createOrderFromPayLink('shop-privacy-counter', {
    amount: 249,
    payerName: 'Customer One',
    note: 'Invoice #42',
  });
  assert.equal(customerOrder.status, 'PENDING');
  assert.equal(JSON.stringify(customerOrder).includes('7667021900'), false);

  // Single-order QR payload must NEVER embed phone number or upi://pay VPA
  const singleQr = await generatePaymentQr({
    paymentId: customerOrder.paymentId,
    transactionRef: 'XRVTESTPRIV01',
    amount: 249,
    currency: 'INR',
    merchantDisplayName: 'Xorvila Merchant',
    environment: 'SANDBOX',
    hideUpiId: true,
    publicBaseUrl: 'http://localhost:3000',
  });
  assert.equal(singleQr.privacyProtected, true);
  assert.equal(singleQr.payload.includes('7667021900'), false);
  assert.equal(singleQr.payload.includes('upi://'), false);

  const listAfter = await listAdminPayLinks({ merchantId, baseUrl: 'http://localhost:3000' });
  const linkStats = listAfter.find((l) => l.slug === 'shop-privacy-counter');
  assert.ok(linkStats);
  assert.equal(linkStats.paymentCount, 1);

  memDb.close();
});

test('20. Checkout Masked vs Not-Masked QR, UPI app deep links targeting 7667021900@fam, and sync_pay_links', async () => {
  const memDb = new XorvilaDatabase({ sqlitePath: ':memory:' });
  setDbForTesting(memDb);
  const merchantId = await ensureDefaultMerchantAndSeed(memDb);
  const safe = await getSafeSettings(merchantId);

  const adminRow = await memDb.queryOne<{ id: string; email: string; username: string }>(
    'SELECT id, email, username FROM users WHERE LOWER(username) = $1 LIMIT 1',
    ['admin']
  );
  assert.ok(adminRow);

  // Masked mode with publicBaseUrl uses /upi-launch and keeps 7667021900 & upi:// out of QR payload
  const maskedQr = await generatePaymentQr({
    paymentId: 'pay_test_mask_01',
    transactionRef: 'XRVTESTMASK01',
    amount: 149,
    currency: 'INR',
    merchantDisplayName: 'Xorvila Merchant',
    merchantUpiId: '7667021900@fam',
    environment: 'SANDBOX',
    hideUpiId: true,
    publicBaseUrl: 'http://localhost:3000',
  });
  assert.equal(maskedQr.privacyProtected, true);
  assert.equal(maskedQr.payload, 'http://localhost:3000/api/public/checkout/pay_test_mask_01/upi-launch');
  assert.equal(maskedQr.payload.includes('7667021900'), false);
  assert.equal(maskedQr.payload.includes('upi://'), false);

  // Not-Masked mode encodes direct NPCI upi://pay?pa=7667021900%40fam&...
  const unmaskedQr = await generatePaymentQr({
    paymentId: 'pay_test_mask_01',
    transactionRef: 'XRVTESTMASK01',
    amount: 149,
    currency: 'INR',
    merchantDisplayName: 'Xorvila Merchant',
    merchantUpiId: '7667021900@fam',
    description: 'Order Payment',
    environment: 'SANDBOX',
    hideUpiId: false,
    publicBaseUrl: 'http://localhost:3000',
  });
  assert.equal(unmaskedQr.privacyProtected, false);
  assert.ok(unmaskedQr.payload.startsWith('upi://pay?'));
  assert.ok(unmaskedQr.payload.includes('pa=7667021900%40fam'));
  assert.ok(unmaskedQr.payload.includes('am=149.00'));
  assert.ok(unmaskedQr.payload.includes('tr=XRVTESTMASK01'));

  // 1-Tap UPI App deep links route to 7667021900@fam for each supported UPI app
  const upiParams = {
    merchantUpiId: '7667021900@fam',
    merchantName: 'Xorvila Merchant',
    amount: 149,
    currency: 'INR',
    transactionRef: 'XRVTESTMASK01',
  };
  const phonePeUri = buildUpiAppDeepLink(upiParams, 'phonepe');
  const gpayUri = buildUpiAppDeepLink(upiParams, 'gpay');
  const paytmUri = buildUpiAppDeepLink(upiParams, 'paytm');
  const bhimUri = buildUpiAppDeepLink(upiParams, 'bhim');
  assert.ok(phonePeUri.startsWith('phonepe://pay?'));
  assert.ok(gpayUri.startsWith('tez://upi/pay?'));
  assert.ok(paytmUri.startsWith('paytmmp://pay?'));
  assert.ok(bhimUri.startsWith('upi://pay?'));
  for (const uri of [phonePeUri, gpayUri, paytmUri, bhimUri]) {
    assert.ok(uri.includes('pa=7667021900%40fam'));
    assert.ok(uri.includes('am=149.00'));
  }

  // Fallback check on buildQrPayload when hideUpiId is false without merchantUpiId -> never builds broken upi://
  const fallbackNoUpiPayload = buildQrPayload({
    paymentId: 'pay_fallback_01',
    transactionRef: 'XRVFALLBACK01',
    amount: 50,
    currency: 'INR',
    merchantDisplayName: 'Xorvila Merchant',
    merchantUpiId: null,
    environment: 'SANDBOX',
    hideUpiId: false,
    publicBaseUrl: 'http://localhost:3000',
  });
  assert.equal(fallbackNoUpiPayload.includes('upi://'), false);
  assert.ok(fallbackNoUpiPayload.includes('xorvila-sandbox://pay?'));

  // Create a masked Universal QR link, then sync hide_upi_id_from_qr=false with sync_pay_links=true
  await upsertPayLink(
    {
      title: 'Sync Target QR',
      slug: 'sync-target-qr',
      upiId: '7667021900@fam',
      merchantName: 'Xorvila Merchant',
      description: 'Test sync',
      minAmount: 10,
      maxAmount: 50000,
      suggestedAmounts: [100, 250],
      hideUpiId: true,
      isActive: true,
    },
    { userId: adminRow.id, email: adminRow.email, username: adminRow.username },
    { merchantId, baseUrl: 'http://localhost:3000' }
  );

  const updatedUnmasked = await updateMerchantSettings(
    merchantId,
    {
      display_name: safe.merchant.display_name,
      merchant_identifier: safe.merchant.merchant_identifier,
      business_description: safe.merchant.business_description,
      support_email: safe.merchant.support_email,
      support_contact: safe.merchant.support_contact,
      website_url: safe.merchant.website_url,
      default_currency: safe.merchant.default_currency,
      default_payment_expiry: safe.merchant.default_payment_expiry,
      merchant_upi_id: '7667021900@fam',
      hide_upi_id_from_qr: false,
      sync_pay_links: true,
    },
    { userId: adminRow.id, email: adminRow.email }
  );
  assert.equal(updatedUnmasked.merchant.hide_upi_id_from_qr, false);

  const linksAfterUnmask = await listAdminPayLinks({ merchantId, baseUrl: 'http://localhost:3000' });
  const targetLink = linksAfterUnmask.find((l) => l.slug === 'sync-target-qr');
  assert.ok(targetLink);
  assert.equal(targetLink.hideUpiId, false);

  // Public pay-link lookup updates hideUpiId and vpaPrivacyShield flags accordingly
  const pubUnmasked = await getPublicPayLinkBySlug('sync-target-qr');
  assert.ok(pubUnmasked);
  assert.equal(pubUnmasked.hideUpiId, false);
  assert.equal(pubUnmasked.vpaPrivacyShield, false);

  // Re-mask and sync back
  const updatedMasked = await updateMerchantSettings(
    merchantId,
    {
      display_name: safe.merchant.display_name,
      merchant_identifier: safe.merchant.merchant_identifier,
      business_description: safe.merchant.business_description,
      support_email: safe.merchant.support_email,
      support_contact: safe.merchant.support_contact,
      website_url: safe.merchant.website_url,
      default_currency: safe.merchant.default_currency,
      default_payment_expiry: safe.merchant.default_payment_expiry,
      hide_upi_id_from_qr: true,
      sync_pay_links: true,
    },
    { userId: adminRow.id, email: adminRow.email }
  );
  assert.equal(updatedMasked.merchant.hide_upi_id_from_qr, true);

  const pubMasked = await getPublicPayLinkBySlug('sync-target-qr');
  assert.ok(pubMasked);
  assert.equal(pubMasked.hideUpiId, true);
  assert.equal(pubMasked.vpaPrivacyShield, true);

  memDb.close();
});

test('21. Multi-hop CSRF host header validation and .env.local -> SQL IMAP credential hydration', async () => {
  // Multi-hop x-forwarded-host with matching origin succeeds; mismatched origin fails with 403
  let nextCalled = false;
  let statusCode = 200;
  const mockRes: any = {
    status(code: number) {
      statusCode = code;
      return { json: () => {} };
    },
  };

  requireCsrfCheck(
    {
      method: 'POST',
      headers: {
        origin: 'https://ais-dev-example.asia-east1.run.app',
        'x-forwarded-host': 'ais-dev-example.asia-east1.run.app, 127.0.0.1:3000',
      },
    } as any,
    mockRes,
    () => {
      nextCalled = true;
    }
  );
  assert.equal(nextCalled, true);

  let rejectedNext = false;
  requireCsrfCheck(
    {
      method: 'POST',
      headers: {
        origin: 'https://evil-attacker.example',
        'x-forwarded-host': 'ais-dev-example.asia-east1.run.app, 127.0.0.1:3000',
      },
    } as any,
    mockRes,
    () => {
      rejectedNext = true;
    }
  );
  assert.equal(rejectedNext, false);
  assert.equal(statusCode, 403);

  // Env -> SQL hydration populates blank merchant_settings IMAP rows from env vars
  const prevUser = process.env.IMAP_USERNAME;
  const prevEnc = process.env.IMAP_PASSWORD_ENC;
  process.env.IMAP_USERNAME = 'fampaykrish@gmail.com';
  process.env.IMAP_PASSWORD_ENC = encryptSecret('acbkkrxkyszyteat');

  const memDb = new XorvilaDatabase({ sqlitePath: ':memory:' });
  setDbForTesting(memDb);
  const merchantId = await ensureDefaultMerchantAndSeed(memDb);
  const cfg = await getDecryptedImapConfig(merchantId);
  assert.equal(cfg.username, 'fampaykrish@gmail.com');
  assert.equal(cfg.password, 'acbkkrxkyszyteat');

  if (prevUser === undefined) delete process.env.IMAP_USERNAME;
  else process.env.IMAP_USERNAME = prevUser;
  if (prevEnc === undefined) delete process.env.IMAP_PASSWORD_ENC;
  else process.env.IMAP_PASSWORD_ENC = prevEnc;

  memDb.close();
});






