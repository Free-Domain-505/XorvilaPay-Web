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

export interface ReconcilablePayment {
  id: string;
  paymentId: string;
  orderId: string;
  transactionRef: string;
  amount: number;
  currency: string;
  status: PaymentStatusType;
  expiresAt: string;
  createdAt: string;
}

export interface IncomingObservationInput {
  source: 'FAMPAY_EMAIL' | 'CUSTOMER_UTR_UNVERIFIED' | 'AUTHORITATIVE_PROVIDER';
  extractedAmount: number | null;
  extractedCurrency: string;
  extractedReference: string | null;
  extractedUtr: string | null;
  observedAt: string;
  duplicateUtrDetected?: boolean;
}

export interface ReconciliationDecision {
  outcome: ReconciliationOutcomeType;
  matchedPaymentId: string | null;
  newPaymentStatus: PaymentStatusType | null;
  amountMatches: boolean | null;
  referenceMatches: boolean | null;
  withinExpiryWindow: boolean | null;
  candidateCount: number;
  notes: string;
}

const AMOUNT_EPSILON = 0.005;

export function amountsEqual(a: number, b: number): boolean {
  return Math.abs(a - b) < AMOUNT_EPSILON;
}

/**
 * Pure deterministic reconciliation engine.
 *
 * Non-negotiable security invariants:
 * 1. FAMPAY_EMAIL observations NEVER transition a payment to PAID (only OBSERVED or REVIEW_REQUIRED).
 * 2. CUSTOMER_UTR_UNVERIFIED submissions NEVER transition a payment to PAID (stays UNVERIFIED / REVIEW_REQUIRED).
 * 3. Only AUTHORITATIVE_PROVIDER confirmation can transition a payment to PAID.
 */
export function evaluateReconciliation(
  observation: IncomingObservationInput,
  candidates: ReconcilablePayment[]
): ReconciliationDecision {
  // Rule: Customer-provided UTR can NEVER mark a payment PAID or OBSERVED as verified proof
  if (observation.source === 'CUSTOMER_UTR_UNVERIFIED') {
    return {
      outcome: 'UNMATCHED',
      matchedPaymentId: candidates.length === 1 ? candidates[0].id : null,
      newPaymentStatus: null,
      amountMatches: null,
      referenceMatches: null,
      withinExpiryWindow: null,
      candidateCount: candidates.length,
      notes: 'Customer-submitted UTR stored strictly as UNVERIFIED. Awaiting authoritative payment-provider confirmation.',
    };
  }

  // Rule: Authoritative payment provider settlement confirmation
  if (observation.source === 'AUTHORITATIVE_PROVIDER') {
    if (candidates.length !== 1) {
      return {
        outcome: candidates.length === 0 ? 'UNMATCHED' : 'AMBIGUOUS_MULTIPLE_MATCHES',
        matchedPaymentId: null,
        newPaymentStatus: candidates.length > 1 ? 'REVIEW_REQUIRED' : null,
        amountMatches: null,
        referenceMatches: false,
        withinExpiryWindow: null,
        candidateCount: candidates.length,
        notes:
          candidates.length === 0
            ? 'No matching payment found for provider settlement callback.'
            : 'Multiple payments matched provider confirmation reference; flagged REVIEW_REQUIRED.',
      };
    }

    const target = candidates[0];
    const amtOk = observation.extractedAmount !== null && amountsEqual(observation.extractedAmount, target.amount);
    if (!amtOk) {
      return {
        outcome: 'AMOUNT_MISMATCH',
        matchedPaymentId: target.id,
        newPaymentStatus: 'REVIEW_REQUIRED',
        amountMatches: false,
        referenceMatches: true,
        withinExpiryWindow: true,
        candidateCount: 1,
        notes: `Provider confirmation amount (${observation.extractedAmount}) mismatches order amount (${target.amount}). Flagged REVIEW_REQUIRED.`,
      };
    }

    return {
      outcome: 'AUTHORITATIVE_SETTLED',
      matchedPaymentId: target.id,
      newPaymentStatus: 'PAID',
      amountMatches: true,
      referenceMatches: true,
      withinExpiryWindow: true,
      candidateCount: 1,
      notes: 'Authoritative payment-provider confirmation verified. Transitioned to PAID.',
    };
  }

  // Rule: Read-only FamPay Email Observation (NEVER marks PAID)
  const observedMs = new Date(observation.observedAt).getTime();

  // First try exact reference match (transactionRef or orderId)
  let matchedCandidates = candidates;
  let matchedByReference = false;

  if (observation.extractedReference) {
    const normalizedRef = observation.extractedReference.trim().toUpperCase();
    const byRef = candidates.filter(
      (c) =>
        c.transactionRef.toUpperCase() === normalizedRef ||
        c.orderId.toUpperCase() === normalizedRef ||
        c.paymentId.toUpperCase() === normalizedRef
    );
    if (byRef.length > 0) {
      matchedCandidates = byRef;
      matchedByReference = true;
    } else {
      // Reference was extracted but did not match any known order
      return {
        outcome: 'UNMATCHED',
        matchedPaymentId: null,
        newPaymentStatus: null,
        amountMatches: null,
        referenceMatches: false,
        withinExpiryWindow: null,
        candidateCount: 0,
        notes: `Extracted reference "${observation.extractedReference}" did not match any payment record.`,
      };
    }
  } else if (observation.extractedAmount !== null) {
    // Fallback heuristic only among active PENDING orders with exact amount within window
    matchedCandidates = candidates.filter(
      (c) =>
        c.status === 'PENDING' &&
        amountsEqual(c.amount, observation.extractedAmount as number) &&
        observedMs >= new Date(c.createdAt).getTime() - 60_000 &&
        observedMs <= new Date(c.expiresAt).getTime() + 120_000
    );
  } else {
    matchedCandidates = [];
  }

  if (matchedCandidates.length === 0) {
    return {
      outcome: 'UNMATCHED',
      matchedPaymentId: null,
      newPaymentStatus: null,
      amountMatches: null,
      referenceMatches: false,
      withinExpiryWindow: null,
      candidateCount: 0,
      notes: 'No pending payment matched extracted observation fields.',
    };
  }

  if (matchedCandidates.length > 1) {
    return {
      outcome: 'AMBIGUOUS_MULTIPLE_MATCHES',
      matchedPaymentId: matchedCandidates[0].id,
      newPaymentStatus: 'REVIEW_REQUIRED',
      amountMatches: null,
      referenceMatches: matchedByReference,
      withinExpiryWindow: null,
      candidateCount: matchedCandidates.length,
      notes: `Ambiguous match across ${matchedCandidates.length} candidate payments. Marked REVIEW_REQUIRED.`,
    };
  }

  const target = matchedCandidates[0];
  const withinExpiry = observedMs <= new Date(target.expiresAt).getTime();
  const amountMatches =
    observation.extractedAmount !== null ? amountsEqual(observation.extractedAmount, target.amount) : false;

  if (observation.duplicateUtrDetected) {
    return {
      outcome: 'DUPLICATE_REFERENCE',
      matchedPaymentId: target.id,
      newPaymentStatus: 'REVIEW_REQUIRED',
      amountMatches,
      referenceMatches: matchedByReference,
      withinExpiryWindow: withinExpiry,
      candidateCount: 1,
      notes: `Duplicate UTR/reference detected (${observation.extractedUtr ?? observation.extractedReference}). Marked REVIEW_REQUIRED.`,
    };
  }

  if (!amountMatches) {
    return {
      outcome: 'AMOUNT_MISMATCH',
      matchedPaymentId: target.id,
      newPaymentStatus: 'REVIEW_REQUIRED',
      amountMatches: false,
      referenceMatches: matchedByReference,
      withinExpiryWindow: withinExpiry,
      candidateCount: 1,
      notes: `Observed amount (${observation.extractedAmount ?? 'missing'} ${observation.extractedCurrency}) does not match expected (${target.amount} ${target.currency}). Marked REVIEW_REQUIRED.`,
    };
  }

  if (!withinExpiry || target.status === 'EXPIRED') {
    return {
      outcome: 'EXPIRED_OBSERVATION',
      matchedPaymentId: target.id,
      newPaymentStatus: 'REVIEW_REQUIRED',
      amountMatches: true,
      referenceMatches: matchedByReference,
      withinExpiryWindow: false,
      candidateCount: 1,
      notes: 'Observation arrived after payment expiry window. Marked REVIEW_REQUIRED for operator review.',
    };
  }

  if (!matchedByReference) {
    return {
      outcome: 'AMBIGUOUS_MULTIPLE_MATCHES',
      matchedPaymentId: target.id,
      newPaymentStatus: 'REVIEW_REQUIRED',
      amountMatches: true,
      referenceMatches: false,
      withinExpiryWindow: true,
      candidateCount: 1,
      notes: 'Matched only by amount without explicit transaction reference. Marked REVIEW_REQUIRED.',
    };
  }

  return {
    outcome: 'MATCHED_OBSERVED',
    matchedPaymentId: target.id,
    newPaymentStatus: 'OBSERVED',
    amountMatches: true,
    referenceMatches: true,
    withinExpiryWindow: true,
    candidateCount: 1,
    notes: 'Read-only email observation matched pending payment by reference, amount, and expiry window. Status set to OBSERVED (awaiting authoritative provider confirmation for PAID).',
  };
}
