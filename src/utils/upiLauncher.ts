export type UpiAppKey = 'phonepe' | 'gpay' | 'paytm' | 'bhim' | 'generic';

export interface UpiLaunchTargets {
  generic: string;
  phonepe: string;
  gpay: string;
  paytm: string;
  bhim: string;
  android_intents: {
    generic: string;
    phonepe: string;
    gpay: string;
    paytm: string;
    bhim: string;
  };
}

export interface PlatformContext {
  isAndroid: boolean;
  isIos: boolean;
  isMobile: boolean;
  isInIframe: boolean;
}

export function detectPlatformContext(userAgent?: string, inIframe?: boolean): PlatformContext {
  const ua = userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent || '' : '');
  const isAndroid = /Android/i.test(ua);
  const isIos = /iPhone|iPad|iPod/i.test(ua);
  const isMobile = isAndroid || isIos || /Mobi|Tablet|Mobile|Opera Mini/i.test(ua);
  const detectedIframe =
    typeof inIframe === 'boolean'
      ? inIframe
      : typeof window !== 'undefined' && (() => {
          try {
            return window.self !== window.top;
          } catch {
            return true;
          }
        })();

  return {
    isAndroid,
    isIos,
    isMobile,
    isInIframe: detectedIframe,
  };
}

export function getUpiAppLabel(app: UpiAppKey): string {
  switch (app) {
    case 'phonepe':
      return 'PhonePe';
    case 'gpay':
      return 'Google Pay';
    case 'paytm':
      return 'Paytm';
    case 'bhim':
      return 'BHIM';
    default:
      return 'UPI App';
  }
}

/**
 * Selects the exact single navigation URI for the active platform and chosen UPI app.
 * - Android uses explicit `intent://pay?...#Intent;scheme=upi;package=...;end` for PhonePe, GPay, Paytm, BHIM
 *   so Android always launches the target app directly instead of getting hijacked or copied.
 * - iOS / other mobile uses explicit app deep-link scheme (`phonepe://pay?`, `tez://upi/pay?`, `paytmmp://pay?`, `upi://pay?`).
 * - Generic defaults to `upi://pay?` or backend `/upi-launch` route if targets are absent.
 */
export function selectUpiLaunchUrl(input: {
  paymentId: string;
  app: UpiAppKey;
  targets?: UpiLaunchTargets | null;
  upiIntentUri?: string | null;
  platform: PlatformContext;
}): string | null {
  const { paymentId, app, targets, upiIntentUri, platform } = input;

  if (targets) {
    if (platform.isAndroid && app !== 'generic') {
      return targets.android_intents[app] || targets[app] || targets.generic;
    }
    if (app === 'generic') {
      return targets.generic;
    }
    return targets[app] || targets.generic;
  }

  if (upiIntentUri) {
    if (app === 'generic') return upiIntentUri;
    const qIdx = upiIntentUri.indexOf('?');
    const query = qIdx >= 0 ? upiIntentUri.slice(qIdx + 1) : '';
    if (!query) return upiIntentUri;
    if (platform.isAndroid) {
      const pkgMap: Record<Exclude<UpiAppKey, 'generic'>, string> = {
        phonepe: 'com.phonepe.app',
        gpay: 'com.google.android.apps.nbu.paisa.user',
        paytm: 'net.one97.paytm',
        bhim: 'in.org.npci.upiapp',
      };
      return `intent://pay?${query}#Intent;scheme=upi;package=${pkgMap[app]};end`;
    }
    if (app === 'phonepe') return `phonepe://pay?${query}`;
    if (app === 'gpay') return `tez://upi/pay?${query}`;
    if (app === 'paytm') return `paytmmp://pay?${query}`;
    return `upi://pay?${query}`;
  }

  const suffix = app === 'generic' ? '' : `?app=${encodeURIComponent(app)}`;
  return `/api/public/checkout/${encodeURIComponent(paymentId)}/upi-launch${suffix}`;
}

/**
 * Validates merchant redirect / return URLs strictly to prevent open-redirect XSS (`javascript:`, `data:`, `vbscript:`).
 * Allows only `http:`, `https:`, or clean same-origin paths starting with `/`.
 */
export function isSafeRedirectUrl(rawUrl?: string | null): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  if (/[\x00-\x1F\x7F]/.test(trimmed)) return false;

  // Allow safe relative routes like `/wallet` or `/orders/123` (disallow protocol-relative `//evil.com`)
  if (trimmed.startsWith('/')) {
    return !trimmed.startsWith('//');
  }

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}
