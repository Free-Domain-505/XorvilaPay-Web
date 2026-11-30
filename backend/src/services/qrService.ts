import QRCode from 'qrcode';

export type UpiAppVariant = 'phonepe' | 'gpay' | 'paytm' | 'bhim';

export interface SandboxQrInput {
  paymentId: string;
  transactionRef: string;
  amount: number;
  currency: string;
  merchantDisplayName: string;
  environment: 'SANDBOX' | 'LIVE';
  hideUpiId?: boolean;
  merchantUpiId?: string | null;
  description?: string;
  publicBaseUrl?: string;
}

export interface GeneratedQrArtifact {
  payload: string;
  dataUrl: string;
  svg: string;
  label: string;
  isSandbox: boolean;
  privacyProtected: boolean;
}

/**
 * Builds an NPCI-compliant UPI query string (`pa`, `pn`, `mc`, `mode`, `purpose`, `orgid`, `am`, `cu`, `tr`, `tn`).
 */
export function buildNpciUpiQuery(params: {
  merchantUpiId: string;
  merchantName?: string;
  amount: number | string;
  currency?: string;
  transactionRef: string;
  description?: string;
}): string {
  const cleanVpa = params.merchantUpiId.trim().replace(/[\r\n]/g, '');
  const cleanAmount = Number(params.amount).toFixed(2);
  const cleanName = (params.merchantName || 'Xorvila Pay').trim().slice(0, 48).replace(/[\r\n]/g, '');
  const cleanRef = (params.transactionRef || 'XorvilaPay').trim().slice(0, 35).replace(/[\r\n]/g, '');
  const cleanNote = (params.description ? `Xorvila - ${params.description}` : `Payment to ${cleanName}`)
    .trim()
    .slice(0, 64)
    .replace(/[\r\n]/g, '');
  const cu = (params.currency || 'INR').trim().toUpperCase();

  return (
    `pa=${encodeURIComponent(cleanVpa)}` +
    `&pn=${encodeURIComponent(cleanName)}` +
    `&mc=0000&mode=02&purpose=00&orgid=000000` +
    `&am=${cleanAmount}&cu=${encodeURIComponent(cu)}` +
    `&tr=${encodeURIComponent(cleanRef)}` +
    `&tn=${encodeURIComponent(cleanNote)}`
  );
}

/**
 * Builds platform app-specific UPI deep-link URI (`phonepe://`, `tez://`, `paytmmp://`, or standard `upi://`).
 */
export function buildUpiAppDeepLink(
  params: {
    merchantUpiId: string;
    merchantName?: string;
    amount: number | string;
    currency?: string;
    transactionRef: string;
    description?: string;
  },
  appVariant?: UpiAppVariant
): string {
  const query = buildNpciUpiQuery(params);
  if (appVariant === 'phonepe') return `phonepe://pay?${query}`;
  if (appVariant === 'paytm') return `paytmmp://pay?${query}`;
  if (appVariant === 'gpay') return `tez://upi/pay?${query}`;
  return `upi://pay?${query}`;
}

/**
 * Generates a QR payload and rendered PNG data URL + SVG.
 * SECURITY & PRIVACY:
 * - When `hideUpiId` is true (default), NEVER embeds merchant UPI VPA / phone number or `upi://` inside the QR payload.
 *   Instead encodes the protected hosted `/upi-launch` (or non-settling sandbox preview) URL.
 * - When `hideUpiId` is false and a valid `merchantUpiId` is supplied, encodes a standard NPCI `upi://pay?pa=...` URI
 *   so any UPI app scanner pays the configured merchant VPA directly.
 * - Never represents a QR scan as proof of payment; only authoritative provider/admin settlement marks PAID.
 */
export function buildQrPayload(input: SandboxQrInput): string {
  const hideUpiId = input.hideUpiId === true;
  const targetVpa = (input.merchantUpiId || '').trim();

  if (!hideUpiId && targetVpa) {
    return buildUpiAppDeepLink({
      merchantUpiId: targetVpa,
      merchantName: input.merchantDisplayName,
      amount: input.amount,
      currency: input.currency,
      transactionRef: input.transactionRef,
      description: input.description,
    });
  }

  if (hideUpiId && input.publicBaseUrl) {
    const cleanBase = input.publicBaseUrl.trim().replace(/\/+$/, '');
    return `${cleanBase}/api/public/checkout/${encodeURIComponent(input.paymentId)}/upi-launch`;
  }

  const params = new URLSearchParams({
    pid: input.paymentId,
    ref: input.transactionRef,
    am: Number(input.amount).toFixed(2),
    cu: input.currency,
    pn: input.merchantDisplayName.slice(0, 48),
    env: input.environment,
  });

  if (input.environment === 'SANDBOX') {
    return `xorvila-sandbox://pay?${params.toString()}`;
  }
  return `xorvila-provider-pending://pay?${params.toString()}`;
}

export async function generatePaymentQr(input: SandboxQrInput): Promise<GeneratedQrArtifact> {
  const hideUpiId = input.hideUpiId === true;
  const targetVpa = (input.merchantUpiId || '').trim();
  const payload = buildQrPayload(input);
  const [dataUrl, svg] = await Promise.all([
    QRCode.toDataURL(payload, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 340,
      color: {
        dark: '#1E1038',
        light: '#FFFFFF',
      },
    }),
    QRCode.toString(payload, {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 2,
      color: {
        dark: '#1E1038',
        light: '#FFFFFF',
      },
    }),
  ]);

  let label = 'SANDBOX TEST QR — NOT PROOF OF PAYMENT';
  if (!hideUpiId && targetVpa) {
    label = 'DIRECT UPI QR (UNMASKED VPA) — VERIFIED SETTLEMENT REQUIRED';
  } else if (input.environment !== 'SANDBOX') {
    label = 'AUTHORISED PROVIDER QR REQUIRED FOR LIVE SETTLEMENT';
  }

  return {
    payload,
    dataUrl,
    svg,
    label,
    isSandbox: input.environment === 'SANDBOX',
    privacyProtected: hideUpiId,
  };
}

