export type PaymentStatusType =
  | 'PENDING'
  | 'OBSERVED'
  | 'VERIFYING'
  | 'PAID'
  | 'FAILED'
  | 'EXPIRED'
  | 'CANCELLED'
  | 'REVIEW_REQUIRED';

export type ReconciliationOutcomeType =
  | 'MATCHED_OBSERVED'
  | 'UNMATCHED'
  | 'AMOUNT_MISMATCH'
  | 'DUPLICATE_REFERENCE'
  | 'EXPIRED_OBSERVATION'
  | 'AMBIGUOUS_MULTIPLE_MATCHES'
  | 'MANUAL_OVERRIDE_RECORDED'
  | 'AUTHORITATIVE_SETTLED';

export interface CandidatePayment {
  id: string;
  paymentId: string;
  orderId: string;
  transactionRef: string;
  attemptRefs?: string[];
  amount: number;
  currency: string;
  status: PaymentStatusType;
  unverifiedCustomerUtr?: string | null;
  providerReference?: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface ObservationInput {
  source: 'FAMPAY_EMAIL' | 'CUSTOMER_UTR_UNVERIFIED' | 'AUTHORITATIVE_PROVIDER';
  extractedAmount: number | null;
  extractedCurrency: string;
  extractedReference: string | null;
  extractedUtr: string | null;
  observedAt: string;
}

export interface ReconciliationDecision {
  outcome: ReconciliationOutcomeType;
  matchedPaymentId: string | null;
  matchedAttemptRef?: string | null;
  previousStatus: PaymentStatusType | null;
  newStatus: PaymentStatusType | null;
  amountMatches: boolean | null;
  referenceMatches: boolean | null;
  withinExpiryWindow: boolean | null;
  candidateCount: number;
  notes: string;
  webhookEventType: string | null;
}

const AMOUNT_EPSILON = 0.005;

export function amountsEqual(a: number, b: number): boolean {
  return Math.abs(Number(a) - Number(b)) < AMOUNT_EPSILON;
}

/**
 * Pure reconciliation evaluation engine.
 * CRITICAL SECURITY INVARIANTS:
 * 1. FAMPAY_EMAIL observations NEVER transition a payment to PAID (only OBSERVED or REVIEW_REQUIRED).
 * 2. CUSTOMER_UTR_UNVERIFIED NEVER transitions a payment to PAID.
 * 3. Ambiguous, duplicate, mismatched, or expired observations transition to REVIEW_REQUIRED.
 * 4. ONLY AUTHORITATIVE_PROVIDER confirmation can transition a payment to PAID.
 */
export function evaluateObservationAgainstCandidates(
  observation: ObservationInput,
  candidates: CandidatePayment[],
  duplicateUtrDetected: boolean
): ReconciliationDecision {
  // Rule: Customer-submitted UTR is strictly UNVERIFIED
  if (observation.source === 'CUSTOMER_UTR_UNVERIFIED') {
    const target = candidates[0] ?? null;
    return {
      outcome: 'UNMATCHED',
      matchedPaymentId: target?.id ?? null,
      matchedAttemptRef: null,
      previousStatus: target?.status ?? null,
      newStatus: target?.status ?? null,
      amountMatches: null,
      referenceMatches: null,
      withinExpiryWindow: null,
      candidateCount: candidates.length,
      notes: 'Customer-provided UTR stored as UNVERIFIED reference only. Cannot confirm payment.',
      webhookEventType: null,
    };
  }

  // Filter candidates by explicit reference (transactionRef, any prior attemptRef, orderId, paymentId) OR cross-verified customer UTR
  let refCandidates: CandidatePayment[] = [];
  let matchedAttemptRef: string | null = null;
  if (observation.extractedReference) {
    const normRef = observation.extractedReference.trim().toUpperCase();
    refCandidates = candidates.filter((c) => {
      if (
        c.transactionRef.toUpperCase() === normRef ||
        c.orderId.toUpperCase() === normRef ||
        c.paymentId.toUpperCase() === normRef
      ) {
        return true;
      }
      if (Array.isArray(c.attemptRefs) && c.attemptRefs.some((r) => r.toUpperCase() === normRef)) {
        matchedAttemptRef = observation.extractedReference!.trim();
        return true;
      }
      return false;
    });
  }
  if (refCandidates.length === 0 && observation.extractedUtr) {
    const normUtr = observation.extractedUtr.trim().toUpperCase();
    refCandidates = candidates.filter(
      (c) => Boolean(c.unverifiedCustomerUtr && c.unverifiedCustomerUtr.trim().toUpperCase() === normUtr)
    );
  }

  // Check duplicate UTR/reference across already processed observations
  if (duplicateUtrDetected) {
    const target = refCandidates[0] ?? null;
    return {
      outcome: 'DUPLICATE_REFERENCE',
      matchedPaymentId: target?.id ?? null,
      previousStatus: target?.status ?? null,
      newStatus: target && target.status !== 'PAID' ? 'REVIEW_REQUIRED' : target?.status ?? null,
      amountMatches: target && observation.extractedAmount !== null ? amountsEqual(target.amount, observation.extractedAmount) : null,
      referenceMatches: refCandidates.length > 0,
      withinExpiryWindow: null,
      candidateCount: refCandidates.length,
      notes: `Duplicate UTR/reference detected (${observation.extractedUtr || observation.extractedReference}). Flagged as REVIEW_REQUIRED.`,
      webhookEventType: target && target.status !== 'PAID' ? 'payment.review_required' : null,
    };
  }

  // If no explicit reference match, check if multiple pending orders share the same amount -> AMBIGUOUS
  if (refCandidates.length === 0) {
    const amountOnlyCandidates =
      observation.extractedAmount !== null
        ? candidates.filter(
            (c) =>
              (c.status === 'PENDING' || c.status === 'VERIFYING') &&
              amountsEqual(c.amount, observation.extractedAmount!)
          )
        : [];

    if (amountOnlyCandidates.length > 1) {
      return {
        outcome: 'AMBIGUOUS_MULTIPLE_MATCHES',
        matchedPaymentId: null,
        previousStatus: null,
        newStatus: null,
        amountMatches: true,
        referenceMatches: false,
        withinExpiryWindow: null,
        candidateCount: amountOnlyCandidates.length,
        notes: `Multiple (${amountOnlyCandidates.length}) pending payments match amount ₹${observation.extractedAmount?.toFixed(2)} with no unique transaction reference. Manual review required.`,
        webhookEventType: null,
      };
    }

    if (amountOnlyCandidates.length === 1) {
      // Single amount-only match without transaction reference is still ambiguous for email observation!
      const only = amountOnlyCandidates[0];
      return {
        outcome: 'AMBIGUOUS_MULTIPLE_MATCHES',
        matchedPaymentId: only.id,
        previousStatus: only.status,
        newStatus: 'REVIEW_REQUIRED',
        amountMatches: true,
        referenceMatches: false,
        withinExpiryWindow: new Date(observation.observedAt).getTime() <= new Date(only.expiresAt).getTime(),
        candidateCount: 1,
        notes: `Amount ₹${observation.extractedAmount?.toFixed(2)} matches ${only.paymentId}, but transaction reference is missing. Marked REVIEW_REQUIRED.`,
        webhookEventType: 'payment.review_required',
      };
    }

    return {
      outcome: 'UNMATCHED',
      matchedPaymentId: null,
      previousStatus: null,
      newStatus: null,
      amountMatches: false,
      referenceMatches: false,
      withinExpiryWindow: null,
      candidateCount: 0,
      notes: 'No pending payment matched the extracted reference or amount.',
      webhookEventType: null,
    };
  }

  if (refCandidates.length > 1) {
    return {
      outcome: 'AMBIGUOUS_MULTIPLE_MATCHES',
      matchedPaymentId: null,
      previousStatus: null,
      newStatus: null,
      amountMatches: null,
      referenceMatches: true,
      withinExpiryWindow: null,
      candidateCount: refCandidates.length,
      notes: `Ambiguous: ${refCandidates.length} candidate payments matched reference ${observation.extractedReference}.`,
      webhookEventType: null,
    };
  }

  // Unique reference match
  const matched = refCandidates[0];
  const obsTime = new Date(observation.observedAt).getTime();
  const expTime = new Date(matched.expiresAt).getTime();
  const withinExpiryWindow = obsTime <= expTime && matched.status !== 'EXPIRED';
  const amountMatches =
    observation.extractedAmount !== null ? amountsEqual(matched.amount, observation.extractedAmount) : false;

  // Duplicate charge across attempts check: parent already PAID with a DIFFERENT UTR
  if (
    matched.status === 'PAID' &&
    matched.providerReference &&
    observation.extractedUtr &&
    matched.providerReference.trim().toUpperCase() !== observation.extractedUtr.trim().toUpperCase()
  ) {
    return {
      outcome: 'DUPLICATE_REFERENCE',
      matchedPaymentId: matched.id,
      matchedAttemptRef,
      previousStatus: matched.status,
      newStatus: 'PAID',
      amountMatches,
      referenceMatches: true,
      withinExpiryWindow,
      candidateCount: 1,
      notes: `Second distinct UTR (${observation.extractedUtr}) received for already settled order ${matched.orderId} (settled UTR: ${matched.providerReference}). Flagged for refund/reconciliation review.`,
      webhookEventType: 'payment.review_required',
    };
  }

  if (!amountMatches) {
    return {
      outcome: 'AMOUNT_MISMATCH',
      matchedPaymentId: matched.id,
      matchedAttemptRef,
      previousStatus: matched.status,
      newStatus: matched.status === 'PAID' ? 'PAID' : 'REVIEW_REQUIRED',
      amountMatches: false,
      referenceMatches: true,
      withinExpiryWindow,
      candidateCount: 1,
      notes: `Amount mismatch for ${matched.transactionRef}: expected ${matched.currency} ${matched.amount.toFixed(2)}, observed ${observation.extractedAmount !== null ? observation.extractedAmount.toFixed(2) : 'N/A'}.`,
      webhookEventType: matched.status === 'PAID' ? null : 'payment.review_required',
    };
  }

  if (!withinExpiryWindow) {
    return {
      outcome: 'EXPIRED_OBSERVATION',
      matchedPaymentId: matched.id,
      matchedAttemptRef,
      previousStatus: matched.status,
      newStatus: matched.status === 'PAID' ? 'PAID' : 'REVIEW_REQUIRED',
      amountMatches: true,
      referenceMatches: true,
      withinExpiryWindow: false,
      candidateCount: 1,
      notes: `Observation arrived after payment expiry (${matched.expiresAt}). Marked REVIEW_REQUIRED.`,
      webhookEventType: matched.status === 'PAID' ? null : 'payment.review_required',
    };
  }

  // Authoritative provider settlement is the ONLY path eligible for PAID
  if (observation.source === 'AUTHORITATIVE_PROVIDER') {
    return {
      outcome: 'AUTHORITATIVE_SETTLED',
      matchedPaymentId: matched.id,
      matchedAttemptRef,
      previousStatus: matched.status,
      newStatus: 'PAID',
      amountMatches: true,
      referenceMatches: true,
      withinExpiryWindow: true,
      candidateCount: 1,
      notes: `Authoritative provider confirmation verified for ${matched.transactionRef} (${matched.currency} ${matched.amount.toFixed(2)}).`,
      webhookEventType: 'payment.paid',
    };
  }

  // FamPay email observation: strictly OBSERVED (NEVER PAID)
  const nextStatus: PaymentStatusType = matched.status === 'PAID' ? 'PAID' : 'OBSERVED';
  return {
    outcome: 'MATCHED_OBSERVED',
    matchedPaymentId: matched.id,
    matchedAttemptRef,
    previousStatus: matched.status,
    newStatus: nextStatus,
    amountMatches: true,
    referenceMatches: true,
    withinExpiryWindow: true,
    candidateCount: 1,
    notes: `Read-only FamPay email matched ${matchedAttemptRef || matched.transactionRef} (${matched.currency} ${matched.amount.toFixed(2)}). Status set to OBSERVED — awaiting authoritative provider confirmation.`,
    webhookEventType: matched.status === 'PAID' ? null : 'payment.observed',
  };
}
