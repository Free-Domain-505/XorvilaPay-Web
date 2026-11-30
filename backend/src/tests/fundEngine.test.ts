import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureDefaultMerchantAndSeed,
  setDbForTesting,
  XorvilaDatabase,
} from '../database/db.ts';
import {
  createFundRequest,
  generateFundOrderId,
  generateFundRequestId,
  getFundRequestStatus,
  getWalletSummary,
  processFundRefund,
  processVerifiedProviderPayment,
  verifyProviderWebhookAuth,
} from '../services/fundWalletService.ts';
import { parseFamPayEmail } from '../services/emailParserService.ts';
import {
  expireOverduePayments,
  ingestEmailObservation,
  recordUnverifiedCustomerUtr,
} from '../services/paymentService.ts';
import { signWebhookPayload } from '../security/crypto.ts';
import { uuidv7 } from '../utils/uuidv7.ts';
import { hashPasswordArgon2id } from '../security/crypto.ts';

async function setupFreshMemoryDb() {
  const memDb = new XorvilaDatabase({ sqlitePath: ':memory:' });
  setDbForTesting(memDb);
  const merchantId = await ensureDefaultMerchantAndSeed(memDb);
  const adminRow = await memDb.queryOne<any>('SELECT * FROM users WHERE LOWER(username) = $1', ['admin']);
  assert.ok(adminRow);
  return { memDb, merchantId, adminId: adminRow.id as string };
}

async function createTestUser(db: XorvilaDatabase, username: string, email: string) {
  const id = uuidv7();
  const nowIso = new Date().toISOString();
  const pwdHash = await hashPasswordArgon2id('TestUserPass123!');
  await db.execute(
    `INSERT INTO users (id, username, email, name, password_hash, role, is_active, is_permanent, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, username, email, username, pwdHash, 'OPERATOR', true, false, nowIso, nowIso]
  );
  return id;
}

test('1. Dynamic UPI QR URI and unique XVP/REQ identifier generation', async () => {
  const { memDb, adminId } = await setupFreshMemoryDb();
  try {
    const orderIdSample = generateFundOrderId();
    const reqIdSample = generateFundRequestId();
    assert.match(orderIdSample, /^XVP-\d{8}-[0-9A-Z]{7,12}$/);
    assert.match(reqIdSample, /^REQ-[0-9A-F]{12}$/);

    const created = await createFundRequest({
      userId: adminId,
      amount: 100,
      currency: 'INR',
      description: 'Wallet Topup',
    });

    assert.equal(created.replayed, false);
    assert.match(created.fundRequest.order_id, /^XVP-\d{8}-/);
    assert.match(created.fundRequest.request_id, /^REQ-/);
    assert.equal(created.fundRequest.status, 'PENDING');
    assert.equal(created.fundRequest.amount, 100);

    const payload = created.qr.payload;
    assert.ok(payload.startsWith('upi://pay?'), `Expected upi://pay URI, got: ${payload}`);
    assert.ok(payload.includes('pa=7667021900%40fam'));
    assert.ok(payload.includes('pn='));
    assert.ok(payload.includes('am=100.00'));
    assert.ok(payload.includes('cu=INR'));
    assert.ok(payload.includes(`tr=${encodeURIComponent(created.fundRequest.transaction_ref)}`));
    assert.ok(payload.includes('tn='));
    assert.ok(created.qr.dataUrl.startsWith('data:image/png;base64,'));
  } finally {
    memDb.close();
  }
});

test('2. FamApp HTML & plain-text parser extracts all 8 required fields cleanly', () => {
  const allowlist = ['no-reply@famapp.in', 'alerts@fampay.in'];

  const htmlParsed = parseFamPayEmail(
    {
      messageId: '<fam-html-8fields@famapp.in>',
      from: 'FamApp <no-reply@famapp.in>',
      subject: 'Payment Received: ₹100.00',
      body: `
        <html><body>
          <p>Receiver: Krish Merchant</p>
          <p>Sender: Example Sender</p>
          <p>Amount: ₹100.00</p>
          <p>Transaction ID: FMPIB7100422359</p>
          <p>UTR: 007573198601</p>
          <p>Date: 01 December 2026</p>
          <p>Time: 14:32:10 IST</p>
          <p>Updated Balance: ₹1,420.50</p>
        </body></html>
      `,
    },
    allowlist
  );

  assert.equal(htmlParsed.accepted, true);
  assert.equal(htmlParsed.receiverName, 'Krish Merchant');
  assert.equal(htmlParsed.extractedPayerName, 'Example Sender');
  assert.equal(htmlParsed.extractedAmount, 100);
  assert.equal(htmlParsed.famappTransactionId, 'FMPIB7100422359');
  assert.equal(htmlParsed.extractedUtr, '007573198601');
  assert.equal(htmlParsed.paymentDate, '01 December 2026');
  assert.equal(htmlParsed.paymentTime, '14:32:10 IST');
  assert.equal(htmlParsed.updatedBalance, 1420.5);
  assert.equal(htmlParsed.verificationStatus, 'OBSERVED');

  const textParsed = parseFamPayEmail(
    {
      messageId: '<fam-text-8fields@famapp.in>',
      from: 'alerts@fampay.in',
      subject: 'FamApp Money Received',
      body: [
        'Receiver: Xorvila Merchant',
        'Received from: Aarav Patel',
        'Received Amount: Rs. 250.75',
        'Transaction ID: FMPIB9988776655',
        'UTR: 004411223344',
        'Date: 2026-12-01',
        'Time: 09:15 AM',
        'Updated Balance: Rs. 2,500.00',
      ].join('\n'),
    },
    allowlist
  );

  assert.equal(textParsed.accepted, true);
  assert.equal(textParsed.receiverName, 'Xorvila Merchant');
  assert.equal(textParsed.extractedPayerName, 'Aarav Patel');
  assert.equal(textParsed.extractedAmount, 250.75);
  assert.equal(textParsed.famappTransactionId, 'FMPIB9988776655');
  assert.equal(textParsed.extractedUtr, '004411223344');
  assert.equal(textParsed.paymentDate, '2026-12-01');
  assert.equal(textParsed.paymentTime, '09:15 AM');
  assert.equal(textParsed.updatedBalance, 2500);
});

test('3. Duplicate email detection skips repeat Message-ID and increments duplicate_skipped', async () => {
  const { memDb, merchantId } = await setupFreshMemoryDb();
  try {
    const emailPayload = {
      messageId: '<dup-test-001@famapp.in>',
      from: 'no-reply@famapp.in',
      subject: 'FamApp Money Received',
      body: 'Amount: ₹150.00\nSender: Rohan\nUTR: 445566778899\nTransaction ID: FMPIB1234567890',
    };

    const first = await ingestEmailObservation(emailPayload, { merchantId });
    assert.equal(first.accepted, true);
    assert.equal(first.duplicate, false);

    const second = await ingestEmailObservation(emailPayload, { merchantId });
    assert.equal(second.duplicate, true);
    assert.equal(second.accepted, false);

    const state = await memDb.queryOne<any>('SELECT * FROM email_observer_state WHERE merchant_id = $1', [merchantId]);
    assert.equal(Number(state.processed_count), 1);
    assert.equal(Number(state.duplicate_skipped), 1);
  } finally {
    memDb.close();
  }
});

test('4. Malformed / incomplete FamApp emails are rejected and increment parse_errors_count', async () => {
  const { memDb, merchantId } = await setupFreshMemoryDb();
  try {
    const malformed = await ingestEmailObservation(
      {
        messageId: '<malformed-001@famapp.in>',
        from: 'no-reply@famapp.in',
        subject: 'FamApp Payment Received',
        body: 'Hi Krish, payment received via FamApp UPI. Please check your app for balance.',
      },
      { merchantId }
    );

    assert.equal(malformed.accepted, false);
    assert.equal(malformed.isParseError, true);

    const state = await memDb.queryOne<any>('SELECT * FROM email_observer_state WHERE merchant_id = $1', [merchantId]);
    assert.equal(Number(state.parse_errors_count), 1);

    const storedErr = await memDb.queryOne<any>(
      'SELECT verification_status, parse_error FROM payment_emails WHERE external_message_id = $1',
      ['<malformed-001@famapp.in>']
    );
    assert.equal(storedErr.verification_status, 'PARSE_ERROR');
    assert.ok(storedErr.parse_error);
  } finally {
    memDb.close();
  }
});

test('5. Leading-zero UTR strings (e.g. "007573198601") remain exact strings across parser, emails, orders, and transactions', async () => {
  const { memDb, merchantId, adminId } = await setupFreshMemoryDb();
  try {
    const leadingZeroUtr = '007573198601';
    const created = await createFundRequest({ userId: adminId, amount: 1 });
    const orderId = created.fundRequest.order_id;

    await ingestEmailObservation(
      {
        messageId: '<lead-zero-utr@famapp.in>',
        from: 'no-reply@famapp.in',
        subject: 'Received ₹1.00 on FamApp',
        body: `Transaction ID: FMPIB7100422359\nAmount: ₹1.00\nUTR: ${leadingZeroUtr}\nSender: Example Sender\nDate: 01 December 2026`,
      },
      { merchantId }
    );

    const settled = await processVerifiedProviderPayment({
      eventId: 'evt_lead_zero_1',
      eventTimestampIso: new Date().toISOString(),
      orderId,
      gatewayId: 'GW-F1-1193',
      bankUtr: leadingZeroUtr,
      amount: 1,
      currency: 'INR',
      receivingAccount: '7667021900@fam',
      status: 'PAID',
      rawPayload: '{}',
      source: 'TEST_WEBHOOK',
    });

    assert.ok(settled.fundRequest);
    assert.equal(settled.fundRequest.bank_utr, leadingZeroUtr);
    assert.strictEqual(typeof settled.fundRequest.bank_utr, 'string');

    const emailRow = await memDb.queryOne<any>('SELECT utr FROM payment_emails WHERE external_message_id = $1', [
      '<lead-zero-utr@famapp.in>',
    ]);
    assert.strictEqual(emailRow.utr, leadingZeroUtr);

    const txnRow = await memDb.queryOne<any>('SELECT utr, famapp_txn_id FROM transactions WHERE order_id = $1', [
      orderId,
    ]);
    assert.strictEqual(txnRow.utr, leadingZeroUtr);
    assert.strictEqual(txnRow.famapp_txn_id, 'FMPIB7100422359');
  } finally {
    memDb.close();
  }
});

test('6. Intermediate VERIFYING webhook maps order_id <-> gateway_id <-> bank_utr, then FamApp email correlates to PAYMENT_DETECTED (never PAID)', async () => {
  const { memDb, merchantId, adminId } = await setupFreshMemoryDb();
  try {
    const created = await createFundRequest({ userId: adminId, amount: 199 });
    const orderId = created.fundRequest.order_id;

    const verifying = await processVerifiedProviderPayment({
      eventId: 'evt_verify_map_1',
      eventTimestampIso: new Date().toISOString(),
      orderId,
      gatewayId: 'GW-F1-1193',
      bankUtr: '007573198601',
      amount: 199,
      currency: 'INR',
      receivingAccount: '7667021900@fam',
      status: 'VERIFYING',
      rawPayload: '{}',
      source: 'TEST_PROVIDER',
    });

    assert.equal(verifying.status, 'VERIFYING');
    assert.equal(verifying.credited, false);

    const mapRow = await memDb.queryOne<any>('SELECT * FROM payment_mappings WHERE order_id = $1', [orderId]);
    assert.equal(mapRow.gateway_id, 'GW-F1-1193');
    assert.equal(mapRow.bank_utr, '007573198601');

    // Reset fund_requests to PENDING to simulate email arriving against mapped UTR while order is awaiting settlement
    await memDb.execute(`UPDATE fund_requests SET status = 'PENDING' WHERE order_id = $1`, [orderId]);

    await ingestEmailObservation(
      {
        messageId: '<fam-utr-detect@famapp.in>',
        from: 'no-reply@famapp.in',
        subject: 'FamApp Money Received',
        body: 'Amount: ₹199.00\nTransaction ID: FMPIB7100422359\nUTR: 007573198601\nSender: Example Sender',
      },
      { merchantId }
    );

    const status = await getFundRequestStatus({ orderId, userId: adminId });
    assert.equal(status.fundRequest.status, 'PAYMENT_DETECTED');
    assert.ok(status.matchedEmail);
    assert.equal(status.matchedEmail?.utr, '007573198601');

    const wallet = await getWalletSummary(adminId);
    assert.equal(wallet.wallet.available_balance, 0);
  } finally {
    memDb.close();
  }
});

test('7. Verified PAID webhook executes single atomic transaction: marks PAID, records transaction, and credits wallet + ledger once', async () => {
  const { memDb, adminId } = await setupFreshMemoryDb();
  try {
    const created = await createFundRequest({ userId: adminId, amount: 500 });
    const orderId = created.fundRequest.order_id;

    const beforeWallet = await getWalletSummary(adminId);
    assert.equal(beforeWallet.wallet.available_balance, 0);
    assert.equal(beforeWallet.wallet.pending_balance, 500);

    const res = await processVerifiedProviderPayment({
      eventId: 'evt_atomic_paid_1',
      eventTimestampIso: new Date().toISOString(),
      orderId,
      gatewayId: 'GW-F1-5001',
      bankUtr: '551122334455',
      amount: 500,
      currency: 'INR',
      receivingAccount: '7667021900@fam',
      status: 'PAID',
      payerName: 'Siddharth Rao',
      rawPayload: '{}',
      source: 'TEST_PROVIDER',
    });

    assert.equal(res.credited, true);
    assert.equal(res.status, 'PAID');
    assert.equal(res.walletBalance, 500);

    const afterWallet = await getWalletSummary(adminId);
    assert.equal(afterWallet.wallet.available_balance, 500);
    assert.equal(afterWallet.wallet.pending_balance, 0);
    assert.equal(afterWallet.wallet.total_credited, 500);
    assert.equal(afterWallet.ledger.length, 1);
    assert.equal(afterWallet.ledger[0].entry_type, 'CREDIT');
    assert.equal(afterWallet.ledger[0].balance_before, 0);
    assert.equal(afterWallet.ledger[0].balance_after, 500);
    assert.equal(afterWallet.ledger[0].utr, '551122334455');

    const txn = await memDb.queryOne<any>('SELECT * FROM transactions WHERE order_id = $1', [orderId]);
    assert.equal(txn.status, 'PAID');
    assert.equal(txn.gateway_txn_id, 'GW-F1-5001');
    assert.equal(txn.utr, '551122334455');
  } finally {
    memDb.close();
  }
});

test('8. Email-only observations and CUSTOMER_UTR_UNVERIFIED never mark orders PAID or credit wallet balance', async () => {
  const { memDb, merchantId, adminId } = await setupFreshMemoryDb();
  try {
    const created = await createFundRequest({ userId: adminId, amount: 300 });
    const orderId = created.fundRequest.order_id;

    // Customer submits unverified UTR
    const custUtr = await recordUnverifiedCustomerUtr(created.fundRequest.payment_id, '998877665544');
    assert.equal(custUtr.verification_status, 'UNVERIFIED');
    assert.notEqual(custUtr.status, 'PAID');

    // FamApp email arrives matching transaction ref & amount
    const emailObs = await ingestEmailObservation(
      {
        messageId: '<email-only-never-paid@famapp.in>',
        from: 'no-reply@famapp.in',
        subject: `FamApp Received ₹300.00 Ref ${created.fundRequest.transaction_ref}`,
        body: `You received ₹300.00 Ref ${created.fundRequest.transaction_ref} UTR 998877665544`,
      },
      { merchantId }
    );
    assert.equal(emailObs.accepted, true);
    assert.notEqual(emailObs.decision?.newStatus, 'PAID');

    const status = await getFundRequestStatus({ orderId, userId: adminId });
    assert.notEqual(status.fundRequest.status, 'PAID');

    const wallet = await getWalletSummary(adminId);
    assert.equal(wallet.wallet.available_balance, 0);
    assert.equal(wallet.ledger.length, 0);
  } finally {
    memDb.close();
  }
});

test('9. Concurrent identical ₹100.00 fund requests across 3 users never miscredit across users', async () => {
  const { memDb } = await setupFreshMemoryDb();
  try {
    const u1 = await createTestUser(memDb, 'alice_upi', 'alice@example.com');
    const u2 = await createTestUser(memDb, 'bob_upi', 'bob@example.com');
    const u3 = await createTestUser(memDb, 'charlie_upi', 'charlie@example.com');

    const r1 = await createFundRequest({ userId: u1, amount: 100 });
    const r2 = await createFundRequest({ userId: u2, amount: 100 });
    const r3 = await createFundRequest({ userId: u3, amount: 100 });

    assert.notEqual(r1.fundRequest.order_id, r2.fundRequest.order_id);
    assert.notEqual(r2.fundRequest.order_id, r3.fundRequest.order_id);

    // Provider settles ONLY User 2's order using Bob's mapped Gateway ID + Bank UTR
    await processVerifiedProviderPayment({
      eventId: 'evt_concurrent_u2',
      eventTimestampIso: new Date().toISOString(),
      orderId: r2.fundRequest.order_id,
      gatewayId: 'GW-BOB-2002',
      bankUtr: '100200300400',
      amount: 100,
      currency: 'INR',
      receivingAccount: '7667021900@fam',
      status: 'PAID',
      rawPayload: '{}',
      source: 'TEST_PROVIDER',
    });

    const w1 = await getWalletSummary(u1);
    const w2 = await getWalletSummary(u2);
    const w3 = await getWalletSummary(u3);

    assert.equal(w1.wallet.available_balance, 0);
    assert.equal(w2.wallet.available_balance, 100);
    assert.equal(w3.wallet.available_balance, 0);
  } finally {
    memDb.close();
  }
});

test('10. Amount mismatch or receiving UPI account mismatch flags MANUAL_REVIEW and does not credit wallet', async () => {
  const { memDb, adminId } = await setupFreshMemoryDb();
  try {
    const rAmount = await createFundRequest({ userId: adminId, amount: 499 });
    await assert.rejects(
      () =>
        processVerifiedProviderPayment({
          eventId: 'evt_mismatch_amt',
          eventTimestampIso: new Date().toISOString(),
          orderId: rAmount.fundRequest.order_id,
          gatewayId: 'GW-MISMATCH-1',
          bankUtr: '334455667788',
          amount: 250,
          currency: 'INR',
          receivingAccount: '7667021900@fam',
          status: 'PAID',
          rawPayload: '{}',
          source: 'TEST_PROVIDER',
        }),
      (err: any) => err?.statusCode === 422
    );

    const statusAmt = await getFundRequestStatus({ orderId: rAmount.fundRequest.order_id, userId: adminId });
    assert.equal(statusAmt.fundRequest.status, 'MANUAL_REVIEW');

    const rVpa = await createFundRequest({ userId: adminId, amount: 299 });
    await assert.rejects(
      () =>
        processVerifiedProviderPayment({
          eventId: 'evt_mismatch_vpa',
          eventTimestampIso: new Date().toISOString(),
          orderId: rVpa.fundRequest.order_id,
          gatewayId: 'GW-MISMATCH-2',
          bankUtr: '334455667799',
          amount: 299,
          currency: 'INR',
          receivingAccount: 'attacker@ybl',
          status: 'PAID',
          rawPayload: '{}',
          source: 'TEST_PROVIDER',
        }),
      (err: any) => err?.statusCode === 422
    );

    const statusVpa = await getFundRequestStatus({ orderId: rVpa.fundRequest.order_id, userId: adminId });
    assert.equal(statusVpa.fundRequest.status, 'MANUAL_REVIEW');

    const wallet = await getWalletSummary(adminId);
    assert.equal(wallet.wallet.available_balance, 0);
  } finally {
    memDb.close();
  }
});

test('11. Expired fund orders transition cleanly to EXPIRED, clear pending_balance, and block late settlement', async () => {
  const { memDb, adminId } = await setupFreshMemoryDb();
  try {
    const created = await createFundRequest({ userId: adminId, amount: 750 });
    const orderId = created.fundRequest.order_id;

    await memDb.execute('UPDATE fund_requests SET expires_at = $1 WHERE order_id = $2', [
      new Date(Date.now() - 120_000).toISOString(),
      orderId,
    ]);
    await memDb.execute('UPDATE payments SET expires_at = $1 WHERE order_id = $2', [
      new Date(Date.now() - 120_000).toISOString(),
      orderId,
    ]);

    await expireOverduePayments();

    const expiredCheck = await getFundRequestStatus({ orderId, userId: adminId });
    assert.equal(expiredCheck.fundRequest.status, 'EXPIRED');

    const wallet = await getWalletSummary(adminId);
    assert.equal(wallet.wallet.pending_balance, 0);

    // Late webhook against EXPIRED order must not credit wallet
    await assert.rejects(
      () =>
        processVerifiedProviderPayment({
          eventId: 'evt_late_expired_1',
          eventTimestampIso: new Date().toISOString(),
          orderId,
          gatewayId: 'GW-EXPIRED-1',
          bankUtr: '776655443322',
          amount: 750,
          currency: 'INR',
          receivingAccount: '7667021900@fam',
          status: 'PAID',
          rawPayload: '{}',
          source: 'TEST_PROVIDER',
        }),
      (err: any) => err?.statusCode === 422
    );
  } finally {
    memDb.close();
  }
});

test('12. Webhook HMAC verification enforces signature, rejects expired timestamps, and prevents event_id replay double-credit', async () => {
  const { memDb, adminId } = await setupFreshMemoryDb();
  try {
    const secret = 'whsec_provider_test_2026_secret';
    const created = await createFundRequest({ userId: adminId, amount: 400 });
    const eventId = 'evt_hmac_replay_01';
    const rawBody = JSON.stringify({
      event_id: eventId,
      order_id: created.fundRequest.order_id,
      gateway_id: 'GW-HMAC-01',
      bank_utr: '667788990011',
      amount: 400,
      currency: 'INR',
      status: 'PAID',
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const validSig = signWebhookPayload(rawBody, secret, nowSec, eventId);
    const expiredSig = signWebhookPayload(rawBody, secret, nowSec - 900, eventId);

    assert.equal(
      verifyProviderWebhookAuth({ rawBody, eventId, sigHeader: validSig, secret }).valid,
      true
    );
    assert.equal(
      verifyProviderWebhookAuth({ rawBody, eventId, sigHeader: validSig, secret: 'wrong-secret' }).valid,
      false
    );
    assert.equal(
      verifyProviderWebhookAuth({ rawBody, eventId, sigHeader: expiredSig, secret }).valid,
      false
    );

    // Process once -> credits ₹400
    const first = await processVerifiedProviderPayment({
      eventId,
      eventTimestampIso: new Date(nowSec * 1000).toISOString(),
      orderId: created.fundRequest.order_id,
      gatewayId: 'GW-HMAC-01',
      bankUtr: '667788990011',
      amount: 400,
      currency: 'INR',
      receivingAccount: '7667021900@fam',
      status: 'PAID',
      rawPayload: rawBody,
      source: 'TEST_WEBHOOK',
    });
    assert.equal(first.credited, true);
    assert.equal(first.idempotent, false);

    // Replay same event_id -> idempotent true, zero extra credit
    const replay = await processVerifiedProviderPayment({
      eventId,
      eventTimestampIso: new Date(nowSec * 1000).toISOString(),
      orderId: created.fundRequest.order_id,
      gatewayId: 'GW-HMAC-01',
      bankUtr: '667788990011',
      amount: 400,
      currency: 'INR',
      receivingAccount: '7667021900@fam',
      status: 'PAID',
      rawPayload: rawBody,
      source: 'TEST_WEBHOOK',
    });
    assert.equal(replay.idempotent, true);
    assert.equal(replay.credited, false);

    const wallet = await getWalletSummary(adminId);
    assert.equal(wallet.wallet.available_balance, 400);
    assert.equal(wallet.ledger.length, 1);
  } finally {
    memDb.close();
  }
});

test('13. Duplicate UTR reuse across two different orders is blocked (409), flagged MANUAL_REVIEW, and audit-logged', async () => {
  const { memDb, adminId } = await setupFreshMemoryDb();
  try {
    const ord1 = await createFundRequest({ userId: adminId, amount: 250 });
    const ord2 = await createFundRequest({ userId: adminId, amount: 250 });
    const sharedUtr = '112233445566';

    await processVerifiedProviderPayment({
      eventId: 'evt_dup_utr_1',
      eventTimestampIso: new Date().toISOString(),
      orderId: ord1.fundRequest.order_id,
      gatewayId: 'GW-DUP-001',
      bankUtr: sharedUtr,
      amount: 250,
      currency: 'INR',
      receivingAccount: '7667021900@fam',
      status: 'PAID',
      rawPayload: '{}',
      source: 'TEST_PROVIDER',
    });

    await assert.rejects(
      () =>
        processVerifiedProviderPayment({
          eventId: 'evt_dup_utr_2',
          eventTimestampIso: new Date().toISOString(),
          orderId: ord2.fundRequest.order_id,
          gatewayId: 'GW-DUP-002',
          bankUtr: sharedUtr,
          amount: 250,
          currency: 'INR',
          receivingAccount: '7667021900@fam',
          status: 'PAID',
          rawPayload: '{}',
          source: 'TEST_PROVIDER',
        }),
      (err: any) => err?.statusCode === 409
    );

    const ord2State = await getFundRequestStatus({ orderId: ord2.fundRequest.order_id, userId: adminId });
    assert.equal(ord2State.fundRequest.status, 'MANUAL_REVIEW');

    const dupAudit = await memDb.queryOne<any>(
      `SELECT * FROM audit_logs WHERE action = 'DUPLICATE_UTR_ATTEMPT' AND entity_id = $1`,
      [ord2.fundRequest.order_id]
    );
    assert.ok(dupAudit);

    const wallet = await getWalletSummary(adminId);
    assert.equal(wallet.wallet.available_balance, 250);
  } finally {
    memDb.close();
  }
});

test('14. Refund workflow marks REFUNDED, deducts wallet_balances, writes REFUND ledger entry, and is idempotent', async () => {
  const { memDb, adminId } = await setupFreshMemoryDb();
  try {
    const created = await createFundRequest({ userId: adminId, amount: 600 });
    const orderId = created.fundRequest.order_id;

    await processVerifiedProviderPayment({
      eventId: 'evt_refund_src_1',
      eventTimestampIso: new Date().toISOString(),
      orderId,
      gatewayId: 'GW-REF-900',
      bankUtr: '887766554433',
      amount: 600,
      currency: 'INR',
      receivingAccount: '7667021900@fam',
      status: 'PAID',
      rawPayload: '{}',
      source: 'TEST_PROVIDER',
    });

    const refunded1 = await processFundRefund({
      orderId,
      refundId: 'ref_001',
      reason: 'Customer requested reversal',
      amount: 600,
      actorUserId: adminId,
    });
    assert.equal(refunded1.idempotent, false);
    assert.equal(refunded1.fundRequest.status, 'REFUNDED');

    const walletAfterRefund = await getWalletSummary(adminId);
    assert.equal(walletAfterRefund.wallet.available_balance, 0);
    assert.equal(walletAfterRefund.ledger[0].entry_type, 'REFUND');
    assert.equal(walletAfterRefund.ledger[0].balance_before, 600);
    assert.equal(walletAfterRefund.ledger[0].balance_after, 0);

    // Second refund call must be idempotent
    const refunded2 = await processFundRefund({
      orderId,
      refundId: 'ref_002',
      reason: 'Duplicate refund webhook',
      amount: 600,
      actorUserId: adminId,
    });
    assert.equal(refunded2.idempotent, true);
    assert.equal(walletAfterRefund.ledger.length, 2);
  } finally {
    memDb.close();
  }
});

test('15. Idempotency-Key replay on createFundRequest and full state persistence across SQLite database reopen', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xorvila-fund-persist-'));
  const dbPath = path.join(tmpDir, 'xorvila-persist.db');
  try {
    const db1 = new XorvilaDatabase({ sqlitePath: dbPath });
    setDbForTesting(db1);
    await ensureDefaultMerchantAndSeed(db1);
    const adminRow = await db1.queryOne<any>('SELECT id FROM users WHERE LOWER(username) = $1', ['admin']);
    const adminId = adminRow.id as string;

    const firstCreate = await createFundRequest({
      userId: adminId,
      amount: 350,
      idempotencyKey: 'fund-idem-persist-1',
    });
    const replayCreate = await createFundRequest({
      userId: adminId,
      amount: 350,
      idempotencyKey: 'fund-idem-persist-1',
    });
    assert.equal(replayCreate.replayed, true);
    assert.equal(replayCreate.fundRequest.order_id, firstCreate.fundRequest.order_id);

    await processVerifiedProviderPayment({
      eventId: 'evt_persist_paid_1',
      eventTimestampIso: new Date().toISOString(),
      orderId: firstCreate.fundRequest.order_id,
      gatewayId: 'GW-PERSIST-1',
      bankUtr: '223344556677',
      amount: 350,
      currency: 'INR',
      receivingAccount: '7667021900@fam',
      status: 'PAID',
      rawPayload: '{}',
      source: 'TEST_PROVIDER',
    });

    db1.close();

    // Reopen fresh DB instance on same file
    const db2 = new XorvilaDatabase({ sqlitePath: dbPath });
    setDbForTesting(db2);

    const persistedWallet = await getWalletSummary(adminId);
    assert.equal(persistedWallet.wallet.available_balance, 350);
    assert.equal(persistedWallet.wallet.total_credited, 350);
    assert.equal(persistedWallet.ledger.length, 1);

    const persistedStatus = await getFundRequestStatus({
      orderId: firstCreate.fundRequest.order_id,
      userId: adminId,
    });
    assert.equal(persistedStatus.fundRequest.status, 'PAID');
    assert.equal(persistedStatus.fundRequest.bank_utr, '223344556677');

    db2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
