import test from 'node:test';
import assert from 'node:assert/strict';

process.env.XORVILA_SECRET = 'test_secret_checkout_recovery_key_32_bytes_minimum';

const { XorvilaDatabase, setDbForTesting, ensureDefaultMerchantAndSeed, getDb } = await import('../database/db.ts');
const testDb = new XorvilaDatabase({ sqlitePath: ':memory:' });
setDbForTesting(testDb);
await ensureDefaultMerchantAndSeed(testDb);

const {
  createPayment,
  ingestEmailObservation,
  applyAuthoritativeProviderSettlement,
} = await import('../services/paymentService.ts');
const {
  regenerateCheckoutQr,
  reconcileCheckoutSession,
  MAX_CHECKOUT_QR_RETRIES,
} = await import('../services/checkoutRecoveryService.ts');
const { buildCheckoutResponsePayload } = await import('../routes/publicV1Routes.ts');

test.after(async () => {
  await testDb.close();
});

test('1. Checkout payload hides customer-facing merchant_upi_id while keeping valid upi:// QR & app launch targets', async () => {
  const created = await createPayment({
    amount: 250,
    currency: 'INR',
    order_id: 'ORD-CHECKOUT-SANITIZE-01',
    description: 'Checkout Test Order',
  });

  const payload = await buildCheckoutResponsePayload(created.payment);
  assert.equal(payload.merchant_upi_id, null);
  assert.equal(payload.vpa_privacy_shield, true);
  assert.ok(payload.qr?.payload.startsWith('upi://pay?pa='));
  assert.ok(payload.upi_launch_targets?.android_intents.phonepe.includes('package=com.phonepe.app'));
  assert.ok(payload.upi_launch_targets?.android_intents.paytm.includes('package=net.one97.paytm'));
  assert.ok(payload.upi_launch_targets?.android_intents.bhim.includes('package=in.org.npci.upiapp'));
  assert.ok(
    payload.upi_launch_targets?.android_intents.gpay.includes('package=com.google.android.apps.nbu.paisa.user')
  );
  assert.equal(payload.retry_count, 0);
  assert.equal(payload.max_retries, MAX_CHECKOUT_QR_RETRIES);
  assert.equal(payload.attempts.length, 1);
  assert.equal(payload.attempts[0].attempt_number, 0);
});

test('2. QR regeneration enforces max 3 retries, atomic idempotency replay, and preserves all prior attempt references', async () => {
  const created = await createPayment({
    amount: 499,
    currency: 'INR',
    order_id: 'ORD-RETRY-CAP-02',
    description: 'Retry Cap Order',
  });
  const paymentId = created.payment.payment_id;
  const initialRef = created.payment.transaction_ref;

  // Retry 1 with explicit idempotency key
  const r1 = await regenerateCheckoutQr({ paymentId, idempotencyKey: 'retry-idem-1' });
  assert.equal(r1.replayed, false);
  assert.equal(r1.payment.retry_count, 1);
  assert.notEqual(r1.payment.transaction_ref, initialRef);
  assert.equal(r1.attempts.length, 2);
  assert.equal(r1.attempts[0].payment_status, 'SUPERSEDED');
  assert.equal(r1.attempts[1].payment_status, 'ACTIVE');

  // Replaying same idempotency key does NOT consume retry #2
  const r1Replay = await regenerateCheckoutQr({ paymentId, idempotencyKey: 'retry-idem-1' });
  assert.equal(r1Replay.replayed, true);
  assert.equal(r1Replay.payment.retry_count, 1);
  assert.equal(r1Replay.attempts.length, 2);

  // Retry 2 & Retry 3
  const r2 = await regenerateCheckoutQr({ paymentId, idempotencyKey: 'retry-idem-2' });
  assert.equal(r2.payment.retry_count, 2);
  const r3 = await regenerateCheckoutQr({ paymentId, idempotencyKey: 'retry-idem-3' });
  assert.equal(r3.payment.retry_count, 3);
  assert.equal(r3.attempts.length, 4);

  // 4th retry must be rejected server-side with 429
  await assert.rejects(
    () => regenerateCheckoutQr({ paymentId, idempotencyKey: 'retry-idem-4' }),
    (err: any) => err?.statusCode === 429 && err?.code === 'MAX_RETRIES_EXCEEDED'
  );
});

test('3. Late incoming email matching an earlier superseded QR attempt reconciles to parent order and marks attempt DETECTED', async () => {
  const created = await createPayment({
    amount: 325,
    currency: 'INR',
    order_id: 'ORD-LATE-ATTEMPT-03',
    description: 'Late Attempt Test',
  });
  const paymentId = created.payment.payment_id;
  const attempt0Ref = created.payment.transaction_ref;

  // Customer regenerates QR twice
  await regenerateCheckoutQr({ paymentId, idempotencyKey: 'late-r1' });
  await regenerateCheckoutQr({ paymentId, idempotencyKey: 'late-r2' });

  // Bank/FamApp email arrives referencing Attempt 0!
  const obsResult = await ingestEmailObservation({
    messageId: 'msg-late-attempt-03',
    from: 'no-reply@famapp.in',
    subject: 'You received Rs 325.00 via UPI',
    body: `Received INR 325.00 reference ${attempt0Ref} UTR 612345678901`,
    date: new Date().toISOString(),
  });

  assert.equal(obsResult.accepted, true);
  assert.ok(obsResult.decision);
  assert.equal(obsResult.decision.outcome, 'MATCHED_OBSERVED');
  assert.equal(obsResult.decision.matchedAttemptRef, attempt0Ref);

  const reconciled = await reconcileCheckoutSession({ paymentId });
  assert.equal(reconciled.recovery.recovery_status, 'PAYMENT_DETECTED');
  assert.equal(reconciled.recovery.matched_attempt_number, 0);
  const attempt0 = reconciled.recovery.attempts.find((a) => a.attempt_number === 0);
  assert.equal(attempt0?.payment_status, 'DETECTED');
  assert.equal(attempt0?.matched_utr, '612345678901');
});

test('4. Authoritative settlement settles parent + attempt ONCE; second distinct UTR raises 409 & flags investigation', async () => {
  const created = await createPayment({
    amount: 650,
    currency: 'INR',
    order_id: 'ORD-DUP-CHARGE-04',
    description: 'Duplicate Charge Test',
  });
  const paymentId = created.payment.payment_id;
  await regenerateCheckoutQr({ paymentId, idempotencyKey: 'dup-r1' });

  // Authoritative settlement #1
  const settled = await applyAuthoritativeProviderSettlement(
    {
      payment_id: paymentId,
      provider_reference: '998877665544',
      settlement_status: 'PAID',
      amount: 650,
      currency: 'INR',
    },
    { source: 'TEST_PROVIDER' }
  );
  assert.equal(settled.payment.status, 'PAID');
  assert.equal(settled.alreadySettled, false);

  // Same UTR replay is idempotent
  const replay = await applyAuthoritativeProviderSettlement(
    {
      payment_id: paymentId,
      provider_reference: '998877665544',
      settlement_status: 'PAID',
      amount: 650,
      currency: 'INR',
    },
    { source: 'TEST_PROVIDER' }
  );
  assert.equal(replay.alreadySettled, true);

  // Distinct second UTR charge arrives (e.g. customer scanned old QR too)
  await assert.rejects(
    () =>
      applyAuthoritativeProviderSettlement(
        {
          payment_id: paymentId,
          provider_reference: '112233445566',
          settlement_status: 'PAID',
          amount: 650,
          currency: 'INR',
        },
        { source: 'TEST_PROVIDER' }
      ),
    (err: any) => err?.statusCode === 409
  );

  const db = getDb();
  const paymentAfter = await db.queryOne<any>('SELECT * FROM payments WHERE payment_id = $1', [paymentId]);
  assert.equal(paymentAfter.status, 'PAID');
  assert.equal(paymentAfter.reconciliation_state, 'PAYMENT_NEEDS_INVESTIGATION');

  const auditDup = await db.queryOne<any>(
    `SELECT * FROM audit_logs WHERE entity_id = $1 AND action = 'DUPLICATE_ATTEMPT_CHARGE_DETECTED'`,
    [paymentId]
  );
  assert.ok(auditDup);
});

test('5. Expired session reconciliation checks recent payments before transitioning to NO_PAYMENT_RECEIVED', async () => {
  const created = await createPayment({
    amount: 120,
    currency: 'INR',
    order_id: 'ORD-EXPIRED-CHECK-05',
    description: 'Expired Check Order',
    expiry_seconds: 60,
  });
  const paymentId = created.payment.payment_id;
  const db = getDb();
  const pastIso = new Date(Date.now() - 120_000).toISOString();
  await db.execute(`UPDATE payments SET expires_at = $1 WHERE payment_id = $2`, [pastIso, paymentId]);

  const report = await reconcileCheckoutSession({ paymentId });
  assert.equal(report.payment.status, 'EXPIRED');
  assert.equal(report.recovery.recovery_status, 'NO_PAYMENT_RECEIVED');
  assert.equal(report.recovery.can_regenerate, true);
  assert.equal(report.recovery.retries_remaining, 3);
});
