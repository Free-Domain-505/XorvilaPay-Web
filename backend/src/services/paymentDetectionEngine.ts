import { amountsEqual, type PaymentStatusType } from './reconciliationLogic.ts';

export type PaymentDetectionVerdict =
  | 'SETTLED_PAID'
  | 'PAYMENT_DETECTED'
  | 'LIKELY_MATCH_NEEDS_REVIEW'
  | 'CONFLICT_REVIEW_REQUIRED'
  | 'NOT_DETECTED'
  | 'EXPIRED_UNPAID';

export type SignalCheckState = 'PASS' | 'FAIL' | 'PENDING';

export interface ForensicSignalItem {
  key:
    | 'allowlistedSender'
    | 'creditDirection'
    | 'amountMatch'
    | 'referenceOrUtrMatch'
    | 'withinTimeWindow'
    | 'uniqueUtr';
  label: string;
  state: SignalCheckState;
  detail: string;
}

export interface DetectionObservationRecord {
  id: string;
  paymentId: string | null;
  source: string;
  senderAddress: string | null;
  subject: string | null;
  extractedAmount: number | null;
  extractedCurrency: string;
  extractedReference: string | null;
  extractedUtr: string | null;
  emailDate: string | null;
  verificationStatus: string;
  payerName: string | null;
  payerVpa: string | null;
  upiApp: string | null;
  createdAt: string;
}

export interface DetectionPaymentRecord {
  id: string;
  paymentId: string;
  orderId: string;
  transactionRef: string;
  amount: number;
  currency: string;
  status: PaymentStatusType;
  unverifiedCustomerUtr: string | null;
  providerReference: string | null;
  expiresAt: string;
  paidAt: string | null;
  createdAt: string;
}

export interface PaymentDetectionReport {
  verdict: PaymentDetectionVerdict;
  verdictLabel: string;
  isPaymentDetectedByEmail: boolean;
  isAuthoritativelySettled: boolean;
  summary: string;
  passedSignals: number;
  totalSignals: number;
  signals: ForensicSignalItem[];
  matchedObservation: DetectionObservationRecord | null;
  candidateObservations: DetectionObservationRecord[];
  payment: DetectionPaymentRecord | null;
}

/**
 * Pure, deterministic 6-point forensic IMAP payment detection engine.
 * Answers "Has this payment been detected in the read-only mailbox?" with full transparency,
 * while strictly maintaining the invariant that email observations NEVER constitute bank PAID settlement.
 */
export function evaluatePaymentDetection(params: {
  payment: DetectionPaymentRecord | null;
  observations: DetectionObservationRecord[];
  allowedSenders: string[];
  queryAmount?: number | null;
  queryUtr?: string | null;
  queryRef?: string | null;
}): PaymentDetectionReport {
  const { payment, observations, allowedSenders } = params;
  const normalizedAllowlist = allowedSenders.map((s) => s.trim().toLowerCase()).filter(Boolean);
  const emailObservations = observations.filter((o) => o.source === 'FAMPAY_EMAIL');

  // Build UTR frequency map to detect duplicate UTR reuse across distinct observations/payments
  const utrUsageCount = new Map<string, number>();
  for (const obs of emailObservations) {
    if (obs.extractedUtr) {
      const k = obs.extractedUtr.trim().toUpperCase();
      utrUsageCount.set(k, (utrUsageCount.get(k) ?? 0) + 1);
    }
  }

  // Case A: Payment is already authoritatively settled as PAID
  if (payment && payment.status === 'PAID') {
    const linkedEmail = emailObservations.find((o) => o.paymentId === payment.id) ?? null;
    const signals: ForensicSignalItem[] = [
      {
        key: 'allowlistedSender',
        label: 'Allowlisted Sender',
        state: linkedEmail ? 'PASS' : 'PENDING',
        detail: linkedEmail?.senderAddress
          ? `Observed from ${linkedEmail.senderAddress}`
          : 'Settled directly via authoritative provider confirmation',
      },
      {
        key: 'creditDirection',
        label: 'Incoming Credit',
        state: 'PASS',
        detail: 'Authoritative credit settlement confirmed',
      },
      {
        key: 'amountMatch',
        label: 'Exact Amount Match',
        state: 'PASS',
        detail: `${payment.currency} ${payment.amount.toFixed(2)} verified`,
      },
      {
        key: 'referenceOrUtrMatch',
        label: 'Ref / UTR Match',
        state: 'PASS',
        detail: payment.providerReference || payment.transactionRef,
      },
      {
        key: 'withinTimeWindow',
        label: 'Payment Window',
        state: 'PASS',
        detail: `Settled ${payment.paidAt ? new Date(payment.paidAt).toISOString().slice(11, 19) + 'Z' : 'on time'}`,
      },
      {
        key: 'uniqueUtr',
        label: 'Unique UTR',
        state: 'PASS',
        detail: 'No duplicate settlement conflict',
      },
    ];
    return {
      verdict: 'SETTLED_PAID',
      verdictLabel: 'Settled & Confirmed (PAID)',
      isPaymentDetectedByEmail: Boolean(linkedEmail),
      isAuthoritativelySettled: true,
      summary: `Payment ${payment.paymentId} is authoritatively settled as PAID (Ref: ${payment.providerReference || payment.transactionRef}).`,
      passedSignals: signals.filter((s) => s.state === 'PASS').length,
      totalSignals: 6,
      signals,
      matchedObservation: linkedEmail,
      candidateObservations: linkedEmail ? [linkedEmail] : [],
      payment,
    };
  }

  // Filter & score candidate email observations against the payment or ad-hoc query
  const targetAmount = payment ? payment.amount : params.queryAmount ?? null;
  const targetUtr = (payment?.unverifiedCustomerUtr || params.queryUtr || '').trim().toUpperCase() || null;
  const targetRefs = [
    payment?.transactionRef,
    payment?.orderId,
    payment?.paymentId,
    params.queryRef,
  ]
    .filter((v): v is string => Boolean(v && v.trim()))
    .map((v) => v.trim().toUpperCase());

  const scored = emailObservations
    .map((obs) => {
      let score = 0;
      const linkedDirectly = Boolean(payment && obs.paymentId === payment.id);
      if (linkedDirectly) score += 60;

      const obsRef = obs.extractedReference?.trim().toUpperCase() || null;
      const obsUtr = obs.extractedUtr?.trim().toUpperCase() || null;
      const refMatched = Boolean(obsRef && targetRefs.includes(obsRef));
      const utrMatched = Boolean(obsUtr && targetUtr && obsUtr === targetUtr);
      const amountMatched =
        targetAmount !== null && obs.extractedAmount !== null ? amountsEqual(targetAmount, obs.extractedAmount) : false;

      if (refMatched) score += 50;
      if (utrMatched) score += 50;
      if (amountMatched) score += 30;

      // Time window check (5-minute clock skew allowance before creation, 5-minute grace after expiry)
      let inWindow = true;
      if (payment && obs.emailDate) {
        const emailTs = new Date(obs.emailDate).getTime();
        const createdTs = new Date(payment.createdAt).getTime() - 5 * 60_000;
        const expiresTs = new Date(payment.expiresAt).getTime() + 5 * 60_000;
        if (!Number.isNaN(emailTs)) {
          inWindow = emailTs >= createdTs && emailTs <= expiresTs;
        }
      }
      if (inWindow && score > 0) score += 10;

      return { obs, score, linkedDirectly, refMatched, utrMatched, amountMatched, inWindow };
    })
    .filter((item) => item.score >= 30)
    .sort((a, b) => b.score - a.score);

  const best = scored[0] ?? null;

  // Case B: No matching email observation found yet
  if (!best) {
    const isExpired = Boolean(
      payment && (payment.status === 'EXPIRED' || new Date(payment.expiresAt).getTime() <= Date.now())
    );
    const signals: ForensicSignalItem[] = [
      {
        key: 'allowlistedSender',
        label: 'Allowlisted Sender',
        state: 'PENDING',
        detail: `Listening for ${normalizedAllowlist[0] || 'no-reply@famapp.in'}`,
      },
      {
        key: 'creditDirection',
        label: 'Incoming Credit',
        state: 'PENDING',
        detail: 'No matching incoming UPI credit email yet',
      },
      {
        key: 'amountMatch',
        label: 'Exact Amount Match',
        state: 'PENDING',
        detail: targetAmount !== null ? `Waiting for ₹${targetAmount.toFixed(2)}` : 'No amount specified',
      },
      {
        key: 'referenceOrUtrMatch',
        label: 'Ref / UTR Match',
        state: 'PENDING',
        detail: targetUtr ? `Waiting for UTR ${targetUtr}` : targetRefs[0] || 'Waiting for matching Ref or UTR',
      },
      {
        key: 'withinTimeWindow',
        label: 'Payment Window',
        state: isExpired ? 'FAIL' : 'PENDING',
        detail: isExpired ? 'Payment window expired without email alert' : 'Payment window is active',
      },
      {
        key: 'uniqueUtr',
        label: 'Unique UTR',
        state: 'PENDING',
        detail: 'Pending incoming UTR',
      },
    ];

    return {
      verdict: isExpired ? 'EXPIRED_UNPAID' : 'NOT_DETECTED',
      verdictLabel: isExpired ? 'Expired — Not Detected' : 'Not Detected Yet',
      isPaymentDetectedByEmail: false,
      isAuthoritativelySettled: false,
      summary: isExpired
        ? 'Payment window expired and no matching incoming credit email was detected in the read-only mailbox.'
        : 'No matching incoming UPI credit alert has been detected in the read-only mailbox yet.',
      passedSignals: 0,
      totalSignals: 6,
      signals,
      matchedObservation: null,
      candidateObservations: [],
      payment,
    };
  }

  // Case C: Evaluate the 6 forensic signals for the best matching email observation
  const obs = best.obs;
  const senderLower = (obs.senderAddress || '').trim().toLowerCase();
  const senderAllowed = Boolean(senderLower && normalizedAllowlist.includes(senderLower));
  const duplicateUtr = Boolean(
    obs.extractedUtr && (utrUsageCount.get(obs.extractedUtr.trim().toUpperCase()) ?? 0) > 1
  );

  const amountState: SignalCheckState =
    targetAmount === null
      ? obs.extractedAmount !== null
        ? 'PASS'
        : 'PENDING'
      : best.amountMatched
      ? 'PASS'
      : 'FAIL';

  const refOrUtrState: SignalCheckState =
    best.refMatched || best.utrMatched
      ? 'PASS'
      : targetRefs.length === 0 && !targetUtr
      ? obs.extractedUtr
        ? 'PASS'
        : 'PENDING'
      : 'PENDING';

  const windowState: SignalCheckState = payment ? (best.inWindow ? 'PASS' : 'FAIL') : 'PASS';
  const uniqueUtrState: SignalCheckState = obs.extractedUtr ? (duplicateUtr ? 'FAIL' : 'PASS') : 'PENDING';

  const signals: ForensicSignalItem[] = [
    {
      key: 'allowlistedSender',
      label: 'Allowlisted Sender',
      state: senderAllowed ? 'PASS' : 'FAIL',
      detail: obs.senderAddress || 'Unknown sender',
    },
    {
      key: 'creditDirection',
      label: 'Incoming Credit',
      state: 'PASS',
      detail: `Credit alert${obs.upiApp ? ` via ${obs.upiApp}` : ''}${obs.payerName ? ` from ${obs.payerName}` : ''}`,
    },
    {
      key: 'amountMatch',
      label: 'Exact Amount Match',
      state: amountState,
      detail:
        obs.extractedAmount !== null
          ? targetAmount !== null
            ? best.amountMatched
              ? `₹${obs.extractedAmount.toFixed(2)} matches expected ₹${targetAmount.toFixed(2)}`
              : `Email ₹${obs.extractedAmount.toFixed(2)} ≠ expected ₹${targetAmount.toFixed(2)}`
            : `Observed ₹${obs.extractedAmount.toFixed(2)}`
          : 'No amount extracted',
    },
    {
      key: 'referenceOrUtrMatch',
      label: 'Ref / UTR Match',
      state: refOrUtrState,
      detail: best.refMatched
        ? `Matched reference ${obs.extractedReference}`
        : best.utrMatched
        ? `Matched UTR ${obs.extractedUtr}`
        : obs.extractedUtr
        ? `Amount-only match (Email UTR: ${obs.extractedUtr})`
        : 'No reference or UTR match',
    },
    {
      key: 'withinTimeWindow',
      label: 'Payment Window',
      state: windowState,
      detail:
        windowState === 'PASS'
          ? 'Arrived inside valid payment window'
          : 'Email arrived outside payment validity window',
    },
    {
      key: 'uniqueUtr',
      label: 'Unique UTR',
      state: uniqueUtrState,
      detail: duplicateUtr
        ? `Duplicate UTR ${obs.extractedUtr} detected across multiple alerts`
        : obs.extractedUtr
        ? `UTR ${obs.extractedUtr} is unique`
        : 'UTR not present in email',
    },
  ];

  const hasHardFailure = signals.some((s) => s.state === 'FAIL');
  const passedSignals = signals.filter((s) => s.state === 'PASS').length;

  let verdict: PaymentDetectionVerdict;
  let verdictLabel: string;
  let summary: string;

  if (hasHardFailure) {
    verdict = 'CONFLICT_REVIEW_REQUIRED';
    verdictLabel = 'Conflict — Review Required';
    summary = duplicateUtr
      ? `Duplicate UTR (${obs.extractedUtr}) detected. Flagged for manual review — cannot auto-verify.`
      : amountState === 'FAIL'
      ? `Amount mismatch: email reported ₹${obs.extractedAmount?.toFixed(2) ?? 'N/A'} vs expected ₹${targetAmount?.toFixed(2) ?? 'N/A'}.`
      : 'Incoming email failed time-window or sender verification. Manual review required.';
  } else if (
    senderAllowed &&
    amountState === 'PASS' &&
    refOrUtrState === 'PASS' &&
    windowState === 'PASS' &&
    uniqueUtrState !== 'FAIL'
  ) {
    verdict = 'PAYMENT_DETECTED';
    verdictLabel = 'Payment Detected (Observed)';
    summary = `Incoming ₹${obs.extractedAmount?.toFixed(2) ?? '—'} alert from ${obs.senderAddress}${obs.payerName ? ` (${obs.payerName})` : ''} matched all verification signals. Status is OBSERVED — awaiting authoritative provider settlement to mark PAID.`;
  } else {
    verdict = 'LIKELY_MATCH_NEEDS_REVIEW';
    verdictLabel = 'Likely Match — Review Required';
    summary = `Incoming ₹${obs.extractedAmount?.toFixed(2) ?? '—'} alert from ${obs.senderAddress} matches the amount${obs.payerName ? ` from ${obs.payerName}` : ''}, but lacks a unique order reference/UTR cross-match. Review before settlement.`;
  }

  return {
    verdict,
    verdictLabel,
    isPaymentDetectedByEmail: verdict === 'PAYMENT_DETECTED' || verdict === 'LIKELY_MATCH_NEEDS_REVIEW',
    isAuthoritativelySettled: false,
    summary,
    passedSignals,
    totalSignals: 6,
    signals,
    matchedObservation: obs,
    candidateObservations: scored.slice(0, 5).map((s) => s.obs),
    payment,
  };
}
