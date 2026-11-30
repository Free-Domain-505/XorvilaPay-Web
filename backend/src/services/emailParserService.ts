export interface RawEmailNotification {
  messageId: string;
  from: string;
  subject: string;
  body: string;
  date?: string | Date;
}

export interface ParsedFamPayObservation {
  accepted: boolean;
  isParseError?: boolean;
  rejectionReason?: string;
  externalMessageId: string;
  senderAddress: string;
  subject: string;
  isFamPayRelated: boolean;
  receiverName: string | null;
  extractedAmount: number | null;
  extractedCurrency: string;
  extractedReference: string | null;
  famappTransactionId: string | null;
  extractedUtr: string | null;
  extractedPayerName: string | null;
  extractedPayerVpa: string | null;
  paymentDate: string | null;
  paymentTime: string | null;
  updatedBalance: number | null;
  inferredUpiApp: string | null;
  emailDate: string;
  verificationStatus: 'OBSERVED';
  sanitizedMetadata: {
    allowlistMatched: boolean;
    hasAmount: boolean;
    hasReference: boolean;
    hasUtr: boolean;
    hasFamappTxnId: boolean;
    receiverName: string | null;
    payerName: string | null;
    payerVpa: string | null;
    famappTransactionId: string | null;
    paymentDate: string | null;
    paymentTime: string | null;
    updatedBalance: number | null;
    upiApp: string | null;
    parserVersion: string;
    note: string;
  };
}

function normalizeEmailAddress(rawFrom: string): string {
  const angleMatch = rawFrom.match(/<([^>]+)>/);
  return (angleMatch ? angleMatch[1] : rawFrom).trim().toLowerCase();
}

/**
 * Decodes quoted-printable MIME segments (including multi-byte UTF-8 sequences like =E2=82=B9 -> ₹).
 */
export function decodeQuotedPrintable(input: string): string {
  const unfolded = input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i++) {
    if (unfolded[i] === '=' && /^[0-9a-fA-F]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const charBuf = Buffer.from(unfolded[i], 'utf8');
      for (const b of charBuf) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripHtmlAndEntities(raw: string): string {
  return raw
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|li|h[1-6]|td)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#8377;|&#x20b9;|&inr;/gi, '₹')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extracts readable plain text from raw RFC-822 / MIME Gmail messages (handling multipart,
 * base64, quoted-printable, and HTML bodies) as well as plain text inputs.
 */
export function extractReadableEmailText(rawSource: string): string {
  if (!rawSource) return '';

  const hasMimeHeaders = /^(?:Delivered-To|Received|From|MIME-Version|Content-Type):/im.test(
    rawSource.slice(0, 1500)
  );
  if (!hasMimeHeaders) {
    const maybeQp = /=E2=82=B9|=[0-9A-F]{2}/i.test(rawSource) ? decodeQuotedPrintable(rawSource) : rawSource;
    return stripHtmlAndEntities(maybeQp);
  }

  const boundaryMatch = rawSource.match(/boundary=["']?([^"';\r\n]+)["']?/i);
  const partsToDecode: string[] = [];

  if (boundaryMatch) {
    const boundary = boundaryMatch[1];
    const sections = rawSource.split(`--${boundary}`);
    for (const section of sections) {
      if (!section.trim() || section.trim() === '--') continue;
      const splitIdx = section.search(/\r?\n\r?\n/);
      if (splitIdx === -1) continue;
      const partHeaders = section.slice(0, splitIdx);
      const partBody = section.slice(splitIdx).trim();

      if (!/content-type:\s*text\/(plain|html)/i.test(partHeaders)) continue;

      let decoded = partBody;
      if (/content-transfer-encoding:\s*base64/i.test(partHeaders)) {
        try {
          decoded = Buffer.from(partBody.replace(/\s+/g, ''), 'base64').toString('utf8');
        } catch {
          decoded = partBody;
        }
      } else if (/content-transfer-encoding:\s*quoted-printable/i.test(partHeaders)) {
        decoded = decodeQuotedPrintable(partBody);
      }
      partsToDecode.push(stripHtmlAndEntities(decoded));
    }
  } else {
    const splitIdx = rawSource.search(/\r?\n\r?\n/);
    const headers = splitIdx !== -1 ? rawSource.slice(0, splitIdx) : '';
    let body = splitIdx !== -1 ? rawSource.slice(splitIdx).trim() : rawSource;
    if (/content-transfer-encoding:\s*base64/i.test(headers)) {
      try {
        body = Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
      } catch {
        // fallback to raw
      }
    } else if (/content-transfer-encoding:\s*quoted-printable/i.test(headers)) {
      body = decodeQuotedPrintable(body);
    }
    partsToDecode.push(stripHtmlAndEntities(body));
  }

  return partsToDecode.join('\n').trim() || stripHtmlAndEntities(rawSource.slice(-4000));
}

function inferUpiApp(vpa: string | null, combinedText: string): string | null {
  const handle = (vpa?.split('@')[1] || '').toLowerCase();
  if (handle) {
    if (/^(okaxis|okhdfcbank|okicici|oksbi)$/.test(handle)) return 'Google Pay';
    if (/^(ybl|ibl|axl)$/.test(handle)) return 'PhonePe';
    if (/^(paytm|ptyes|ptaxis|pthdfc|ptsbi)$/.test(handle)) return 'Paytm';
    if (/^(fam|fampay|famx)$/.test(handle)) return 'FamApp';
    if (/^(apl|yapl|rapl)$/.test(handle)) return 'Amazon Pay';
    if (/^(axisb|cred)$/.test(handle)) return 'CRED';
    if (/^(upi)$/.test(handle)) return 'BHIM / UPI';
  }

  if (/\bgoogle\s*pay\b|\bgpay\b/i.test(combinedText)) return 'Google Pay';
  if (/\bphonepe\b/i.test(combinedText)) return 'PhonePe';
  if (/\bpaytm\b/i.test(combinedText)) return 'Paytm';
  if (/\bbhim\b/i.test(combinedText)) return 'BHIM UPI';
  if (/\bamazon\s*pay\b/i.test(combinedText)) return 'Amazon Pay';
  if (/\bfamapp\b|\bfampay\b|\bfamx\b/i.test(combinedText)) return 'FamApp / UPI';
  if (/\bupi\b/i.test(combinedText)) return 'UPI App';
  return null;
}

/**
 * Pure, deterministic parser for read-only FamApp / FamPay UPI notification emails
 * (including no-reply@famapp.in and no-reply@fampay.in).
 * Extracts all 8 FamApp incoming payment fields while preserving UTR leading zeros.
 * SECURITY INVARIANT: An email observation NEVER confirms settlement and ALWAYS
 * emits verificationStatus = 'OBSERVED'.
 */
export function parseFamPayEmail(
  email: RawEmailNotification,
  allowedSenders: string[],
  referencePrefix = 'XRV'
): ParsedFamPayObservation {
  const senderAddress = normalizeEmailAddress(email.from || '');
  const normalizedAllowlist = allowedSenders.map((s) => s.trim().toLowerCase()).filter(Boolean);
  const allowlistMatched = normalizedAllowlist.length > 0 && normalizedAllowlist.includes(senderAddress);

  const cleanBody = extractReadableEmailText(email.body || '');
  const cleanSubject = stripHtmlAndEntities(email.subject || '');
  const combinedText = `${cleanSubject}\n${cleanBody}`;

  const hasIncomingCreditKeywords =
    /received|credited|sent\s+you|paid\s+you|added\s+to\s+your|money\s+received|payment\s+received|deposited/i.test(
      combinedText
    );
  const hasPureOutgoingKeywords =
    /\b(?:you\s+paid|you\s+sent|debited\s+from|paid\s+to|sent\s+to|payment\s+of\s+.+\s+to)\b/i.test(combinedText) &&
    !hasIncomingCreditKeywords;

  const isFamPayRelated =
    !hasPureOutgoingKeywords &&
    (/famapp|fampay|famx|fmpib|upi/i.test(combinedText) ||
      senderAddress.endsWith('@famapp.in') ||
      senderAddress.endsWith('@fampay.in')) &&
    (hasIncomingCreditKeywords || /alert|payment|₹|rs\.?|inr|utr|transaction\s*id/i.test(combinedText));

  const emailDate = (() => {
    if (!email.date) return new Date().toISOString();
    const parsed = new Date(email.date);
    return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
  })();

  const makeRejected = (
    reason: string,
    isParseError: boolean,
    note: string,
    famRelated = isFamPayRelated
  ): ParsedFamPayObservation => ({
    accepted: false,
    isParseError,
    rejectionReason: reason,
    externalMessageId: (email.messageId || '').trim(),
    senderAddress,
    subject: cleanSubject.slice(0, 200),
    isFamPayRelated: famRelated,
    receiverName: null,
    extractedAmount: null,
    extractedCurrency: 'INR',
    extractedReference: null,
    famappTransactionId: null,
    extractedUtr: null,
    extractedPayerName: null,
    extractedPayerVpa: null,
    paymentDate: null,
    paymentTime: null,
    updatedBalance: null,
    inferredUpiApp: null,
    emailDate,
    verificationStatus: 'OBSERVED',
    sanitizedMetadata: {
      allowlistMatched,
      hasAmount: false,
      hasReference: false,
      hasUtr: false,
      hasFamappTxnId: false,
      receiverName: null,
      payerName: null,
      payerVpa: null,
      famappTransactionId: null,
      paymentDate: null,
      paymentTime: null,
      updatedBalance: null,
      upiApp: null,
      parserVersion: '3.0.0',
      note,
    },
  });

  if (!allowlistMatched) {
    return makeRejected(
      `Sender "${senderAddress}" is not in the configured allowlist`,
      false,
      'Rejected: sender not allowlisted'
    );
  }

  if (!isFamPayRelated) {
    return makeRejected(
      hasPureOutgoingKeywords
        ? 'Ignored outgoing debit notification (only incoming money alerts are tracked)'
        : 'Email does not match FamApp/FamPay incoming UPI notification patterns',
      false,
      hasPureOutgoingKeywords ? 'Ignored: outgoing debit alert' : 'Ignored: non-payment email',
      false
    );
  }

  // 1. Extract received amount (supports ₹1,250.50 | Rs. 850 | INR 100.00)
  // Prefer explicit labeled "Amount: ₹100" or "received ₹100" before falling back to any currency token (avoids picking up Updated Balance first).
  const labeledAmountMatch =
    combinedText.match(
      /(?:received\s*(?:amount)?|amount\s*(?:received)?|paid\s+you|sent\s+you|credited\s*(?:with)?)\s*[:\-]?\s*(?:₹|rs\.?|inr)\s*([0-9]{1,3}(?:,[0-9]{2,3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)/i
    ) ||
    combinedText.match(
      /(?:₹|rs\.?|inr)\s*([0-9]{1,3}(?:,[0-9]{2,3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)/i
    );
  const extractedAmount = labeledAmountMatch ? Number(labeledAmountMatch[1].replace(/,/g, '')) : null;

  if (extractedAmount === null || !Number.isFinite(extractedAmount) || extractedAmount <= 0) {
    return makeRejected(
      'Malformed or incomplete FamApp notification: missing valid received amount',
      true,
      'Parse error: missing positive received amount'
    );
  }

  // 2. Extract updated wallet balance in FamApp (e.g., "Updated Balance: ₹1,420.50" or "New Balance: Rs 500")
  const balanceMatch = combinedText.match(
    /(?:updated\s+balance|new\s+balance|available\s+balance|famapp\s+balance|wallet\s+balance|balance)\s*[:\-]?\s*(?:₹|rs\.?|inr)\s*([0-9]{1,3}(?:,[0-9]{2,3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)/i
  );
  const updatedBalance = balanceMatch ? Number(balanceMatch[1].replace(/,/g, '')) : null;

  // 3. Extract FamApp Transaction ID (e.g. FMPIB7100422359, Transaction ID: FMPIBXXXXXXXX)
  const famTxnMatch =
    combinedText.match(/\b(FMPIB[A-Z0-9]{4,24})\b/i) ||
    combinedText.match(/(?:famapp\s*txn\s*id|transaction\s*id)\s*[:#-]?\s*([A-Z0-9]{6,32})/i);
  const famappTransactionId = famTxnMatch ? famTxnMatch[1].toUpperCase() : null;

  // 4. Extract UTR / NPCI RRN strictly preserving leading zeros (e.g. "007573198601")
  const labeledUtrMatch = combinedText.match(
    /(?:bank\s*utr|utr(?:\s*(?:no|number|id))?|rrn|upi\s*ref(?:erence)?(?:\s*(?:no|id))?)\s*[:#-]?\s*([A-Z0-9]{10,22})/i
  );
  const twelveDigitMatch = combinedText.match(/\b([0-9]{12})\b/);
  const rawUtr = labeledUtrMatch?.[1] ?? twelveDigitMatch?.[1] ?? null;
  const extractedUtr = rawUtr ? rawUtr.trim().toUpperCase() : null;

  // 5. Extract transaction reference if present (e.g. XVP-20261201-10001, XRV-..., ORD-...)
  const safePrefix = referencePrefix.replace(/[^A-Z0-9]/gi, '').toUpperCase() || 'XRV';
  const refRegex = new RegExp(
    `\\b(XVP-[0-9]{8}-[A-Z0-9]{4,12}|${safePrefix}-[A-Z0-9]{4,12}-[A-Z0-9]{4,12}|${safePrefix}-[A-Z0-9-]{6,24}|ORD-[A-Z0-9-]{3,32}|fg_[A-Z0-9]{6,24})\\b`,
    'i'
  );
  const refMatch = combinedText.match(refRegex);
  const extractedReference = refMatch ? refMatch[1].toUpperCase() : null;

  // 6. Extract payer UPI VPA (excluding sender email addresses)
  const vpaMatches = Array.from(combinedText.matchAll(/\b([a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9.-]{2,24})\b/g))
    .map((m) => m[1].toLowerCase())
    .filter((v) => !v.endsWith('.com') && !v.endsWith('.in') && !v.endsWith('.org') && !v.endsWith('.net'));
  const extractedPayerVpa = vpaMatches[0] ?? null;

  // 7. Extract receiver name (e.g. "Hi Rahul,", "Receiver: Xorvila Merchant", "Credited to <Name>")
  const receiverMatch =
    combinedText.match(/(?:receiver(?:\s+name)?|payee|credited\s+to|hi|hello|dear)\s*[:,-]?\s*([A-Za-z][A-Za-z0-9 ._-]{1,42}?)(?=\s*(?:,|\n|$|you\s+have|your|via|on))/i);
  const rawReceiverName = receiverMatch?.[1]?.trim() ?? null;
  const receiverName =
    rawReceiverName && !/^(your|fampay|famapp|upi|bank|customer|user)$/i.test(rawReceiverName)
      ? rawReceiverName
      : null;

  // 8. Extract sender / payer name
  const fromNameMatch =
    combinedText.match(/(?:sender(?:\s+name)?|received\s+from|paid\s+by|from)\s*[:\-]?\s*([A-Za-z][A-Za-z0-9 ._-]{1,42}?)(?=\s*(?:\(|via|on|for|ref|utr|upi|date|time|transaction|\.|,|\n|$))/i) ||
    combinedText.match(/\b([A-Za-z][A-Za-z .]{1,36}?)\s+(?:sent\s+you|paid\s+you)\s+(?:₹|rs\.?|inr)/i);
  const rawPayerName = fromNameMatch?.[1]?.trim() ?? null;
  const extractedPayerName =
    rawPayerName && !/^(your|fampay|famapp|upi|bank)$/i.test(rawPayerName) ? rawPayerName : null;

  // 9. Extract payment date & payment time
  const labeledDateMatch =
    combinedText.match(/(?:payment\s*date|date)\s*[:\-]?\s*([0-9]{1,2}\s+[A-Za-z]{3,12}\s+[0-9]{4}|[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{2}[/-][0-9]{2}[/-][0-9]{2,4})/i) ||
    combinedText.match(/\b([0-9]{1,2}\s+(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+[0-9]{4})\b/i);
  const paymentDate = labeledDateMatch ? labeledDateMatch[1].trim() : emailDate.slice(0, 10);

  const labeledTimeMatch =
    combinedText.match(/(?:payment\s*time|time)\s*[:\-]?\s*([0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?(?:\s*(?:AM|PM|IST))?)/i) ||
    combinedText.match(/\b([0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?\s*(?:AM|PM|IST))\b/i);
  const paymentTime = labeledTimeMatch ? labeledTimeMatch[1].trim() : emailDate.slice(11, 19) + ' UTC';

  const inferredUpiApp = inferUpiApp(extractedPayerVpa, combinedText);

  return {
    accepted: true,
    isParseError: false,
    externalMessageId: (email.messageId || '').trim(),
    senderAddress,
    subject: cleanSubject.slice(0, 200),
    isFamPayRelated: true,
    receiverName,
    extractedAmount,
    extractedCurrency: 'INR',
    extractedReference,
    famappTransactionId,
    extractedUtr,
    extractedPayerName,
    extractedPayerVpa,
    paymentDate,
    paymentTime,
    updatedBalance: updatedBalance !== null && Number.isFinite(updatedBalance) ? updatedBalance : null,
    inferredUpiApp,
    emailDate,
    verificationStatus: 'OBSERVED',
    sanitizedMetadata: {
      allowlistMatched: true,
      hasAmount: true,
      hasReference: Boolean(extractedReference),
      hasUtr: Boolean(extractedUtr),
      hasFamappTxnId: Boolean(famappTransactionId),
      receiverName,
      payerName: extractedPayerName,
      payerVpa: extractedPayerVpa,
      famappTransactionId,
      paymentDate,
      paymentTime,
      updatedBalance: updatedBalance !== null && Number.isFinite(updatedBalance) ? updatedBalance : null,
      upiApp: inferredUpiApp,
      parserVersion: '3.0.0',
      note: 'Read-only email observation only; cannot settle payment to PAID without authoritative provider confirmation.',
    },
  };
}
