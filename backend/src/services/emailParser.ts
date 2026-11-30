export interface RawObservedEmail {
  messageId: string;
  from: string;
  subject: string;
  body: string;
  date?: string | Date;
}

export interface ParsedEmailObservation {
  accepted: boolean;
  rejectionReason?: string;
  isFamPayPaymentNotification: boolean;
  externalMessageId: string;
  senderAddress: string;
  subject: string;
  extractedAmount: number | null;
  extractedCurrency: string;
  extractedReference: string | null;
  extractedUtr: string | null;
  emailDate: string;
  /**
   * Security invariant: an email observation NEVER proves settlement and NEVER sets status to PAID.
   */
  classification: 'OBSERVED' | 'REJECTED';
}

export function normalizeEmailAddress(raw: string): string {
  const angleMatch = raw.match(/<([^>]+)>/);
  const candidate = angleMatch ? angleMatch[1] : raw;
  return candidate.trim().toLowerCase();
}

export function parseFamPayEmail(
  email: RawObservedEmail,
  allowedSenders: string[],
  referencePrefix = 'XRV'
): ParsedEmailObservation {
  const senderAddress = normalizeEmailAddress(email.from || '');
  const normalizedAllowlist = allowedSenders.map((s) => normalizeEmailAddress(s)).filter(Boolean);
  const emailDate = email.date ? new Date(email.date).toISOString() : new Date().toISOString();

  if (normalizedAllowlist.length === 0 || !normalizedAllowlist.includes(senderAddress)) {
    return {
      accepted: false,
      rejectionReason: `Sender "${senderAddress || 'unknown'}" is not in the configured allowlist`,
      isFamPayPaymentNotification: false,
      externalMessageId: email.messageId.trim(),
      senderAddress,
      subject: email.subject.trim(),
      extractedAmount: null,
      extractedCurrency: 'INR',
      extractedReference: null,
      extractedUtr: null,
      emailDate,
      classification: 'REJECTED',
    };
  }

  const combinedText = `${email.subject}\n${email.body}`;
  const isFamPayPaymentNotification =
    /(fampay|upi|received|credited|payment\s+alert|paid\s+you)/i.test(combinedText);

  if (!isFamPayPaymentNotification) {
    return {
      accepted: false,
      rejectionReason: 'Email does not match FamPay UPI payment notification signatures',
      isFamPayPaymentNotification: false,
      externalMessageId: email.messageId.trim(),
      senderAddress,
      subject: email.subject.trim(),
      extractedAmount: null,
      extractedCurrency: 'INR',
      extractedReference: null,
      extractedUtr: null,
      emailDate,
      classification: 'REJECTED',
    };
  }

  // Extract INR amount: matches ₹1,250.00, Rs. 850, Rs 850.50, INR 1499.00
  let extractedAmount: number | null = null;
  const amountRegex = /(?:₹|Rs\.?|INR)\s*([0-9]{1,3}(?:,[0-9]{2,3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)/i;
  const amountMatch = combinedText.match(amountRegex);
  if (amountMatch) {
    const numeric = Number(amountMatch[1].replace(/,/g, ''));
    if (Number.isFinite(numeric) && numeric > 0) {
      extractedAmount = Math.round(numeric * 100) / 100;
    }
  }

  // Extract transaction reference matching configured prefix (e.g., XRV-261128-A1B2C3D4) or generic Ref:
  const escapedPrefix = referencePrefix.replace(/[^A-Z0-9]/gi, '').toUpperCase() || 'XRV';
  const refRegex = new RegExp(`\\b(${escapedPrefix}-[A-Z0-9]{4,12}-[A-Z0-9]{4,12})\\b`, 'i');
  const refMatch = combinedText.match(refRegex);
  let extractedReference: string | null = refMatch ? refMatch[1].toUpperCase() : null;

  if (!extractedReference) {
    const labeledRefMatch = combinedText.match(/(?:Ref(?:erence)?|Order(?:\s*ID)?|Txn\s*Ref)\s*[:#-]?\s*([A-Z0-9_-]{6,40})/i);
    if (labeledRefMatch && !/^(unknown|none|na|n\/a)$/i.test(labeledRefMatch[1])) {
      extractedReference = labeledRefMatch[1].toUpperCase();
    }
  }

  // Extract 12-digit UPI UTR / RRN number
  let extractedUtr: string | null = null;
  const utrLabeledMatch = combinedText.match(/(?:UTR|RRN|UPI\s*Ref(?:erence)?(?:\s*No\.?)?)\s*[:#-]?\s*([0-9]{12,18})\b/i);
  if (utrLabeledMatch) {
    extractedUtr = utrLabeledMatch[1];
  } else {
    const bare12Digit = combinedText.match(/\b([0-9]{12})\b/);
    if (bare12Digit) {
      extractedUtr = bare12Digit[1];
    }
  }

  return {
    accepted: true,
    isFamPayPaymentNotification: true,
    externalMessageId: email.messageId.trim(),
    senderAddress,
    subject: email.subject.trim(),
    extractedAmount,
    extractedCurrency: 'INR',
    extractedReference,
    extractedUtr,
    emailDate,
    classification: 'OBSERVED',
  };
}
