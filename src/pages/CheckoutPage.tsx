import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Lock,
  Maximize2,
  QrCode,
  Receipt,
  RefreshCw,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  X,
} from 'lucide-react';
import {
  BhimIcon,
  GPayIcon,
  PaytmIcon,
  PhonePeIcon,
  XorvilaSymbol,
} from '../components/UpiAppIcons';
import { CheckoutSuccessView } from '../components/checkout/CheckoutSuccessView';
import { CheckoutRecoveryView } from '../components/checkout/CheckoutRecoveryView';
import { CheckoutFullQrModal } from '../components/checkout/CheckoutFullQrModal';
import type { CheckoutRecoveryReport, CheckoutSession } from '../components/checkout/types';
import { apiRequest, formatCurrency } from '../services/apiClient';
import {
  detectPlatformContext,
  getUpiAppLabel,
  isSafeRedirectUrl,
  selectUpiLaunchUrl,
  type UpiAppKey,
} from '../utils/upiLauncher';
import {
  playSuccessPaymentSound,
  readSoundMutedPreference,
  saveSoundMutedPreference,
} from '../utils/paymentAudio';

interface ToastMessage {
  id: string;
  message: string;
  type: 'success' | 'error' | 'info';
}

interface CheckoutPageProps {
  paymentId: string;
  darkMode: boolean;
  onToggleTheme: () => void;
  onBackToConsole: () => void;
}

const ACTIVE_STATUSES = new Set(['PENDING', 'OBSERVED', 'VERIFYING', 'REVIEW_REQUIRED']);
const TERMINAL_STATUSES = new Set(['PAID', 'FAILED', 'CANCELLED', 'REFUNDED']);

export function CheckoutPage({ paymentId, onBackToConsole }: CheckoutPageProps) {
  const [checkout, setCheckout] = useState<CheckoutSession | null>(null);
  const [recovery, setRecovery] = useState<CheckoutRecoveryReport | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState<number>(0);

  const [showOrderDetails, setShowOrderDetails] = useState<boolean>(false);
  const [showFullQrView, setShowFullQrView] = useState<boolean>(false);
  const [showUtrAccordion, setShowUtrAccordion] = useState<boolean>(false);
  const [regeneratingQr, setRegeneratingQr] = useState<boolean>(false);
  const [checkingRecovery, setCheckingRecovery] = useState<boolean>(false);
  const [showExplicitRecovery, setShowExplicitRecovery] = useState<boolean>(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [launchingApp, setLaunchingApp] = useState<UpiAppKey | null>(null);
  const [launchNotice, setLaunchNotice] = useState<string | null>(null);

  const [utrInput, setUtrInput] = useState<string>('');
  const [utrSubmitting, setUtrSubmitting] = useState<boolean>(false);
  const [utrFeedback, setUtrFeedback] = useState<string | null>(null);

  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [redirectCountdown, setRedirectCountdown] = useState<number | null>(null);
  const [soundMuted, setSoundMuted] = useState<boolean>(() => readSoundMutedPreference());
  const [autoplayBlocked, setAutoplayBlocked] = useState<boolean>(false);

  const hasPlayedSoundRef = useRef<boolean>(false);
  const hasTriggeredRedirectRef = useRef<boolean>(false);
  const autoReconciledForExpiryRef = useRef<string | null>(null);
  const launchTimeoutRef = useRef<number | null>(null);

  const platform = detectPlatformContext();
  const isInIframe = platform.isInIframe;

  const addToast = useCallback((message: string, type: 'success' | 'error' | 'info' = 'info') => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-2), { id, message, type }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4200);
  }, []);

  const clearLaunchWatchers = useCallback(() => {
    if (launchTimeoutRef.current !== null) {
      window.clearTimeout(launchTimeoutRef.current);
      launchTimeoutRef.current = null;
    }
    setLaunchingApp(null);
  }, []);

  const loadCheckout = useCallback(
    async (silent = false) => {
      const start = Date.now();
      if (!silent) setLoading(true);
      try {
        const res = await apiRequest<{ checkout: CheckoutSession }>(
          `/api/public/checkout/${encodeURIComponent(paymentId)}`,
          { skipUnauthorizedHandler: true }
        );
        setCheckout(res.checkout);
        setError(null);
      } catch (err: any) {
        if (!silent) {
          setError(err?.message ?? 'Unable to retrieve checkout session from the server.');
        }
      } finally {
        if (!silent) {
          const elapsed = Date.now() - start;
          if (elapsed < 320) {
            await new Promise((r) => setTimeout(r, 320 - elapsed));
          }
          setLoading(false);
        }
      }
    },
    [paymentId]
  );

  const runRecoveryCheck = useCallback(
    async (silent = false) => {
      if (!silent) {
        setShowExplicitRecovery(true);
      }
      setCheckingRecovery(true);
      try {
        const res = await apiRequest<{ recovery: CheckoutRecoveryReport; checkout: CheckoutSession }>(
          `/api/public/checkout/${encodeURIComponent(paymentId)}/reconcile`,
          {
            method: 'POST',
            body: {},
            skipUnauthorizedHandler: true,
          }
        );
        setRecovery(res.recovery);
        setCheckout(res.checkout);
        if (!silent && res.recovery.recovery_status === 'NO_PAYMENT_RECEIVED') {
          addToast('Checked recent payment signals: no confirmed bank notification yet.', 'info');
        } else if (res.recovery.recovery_status === 'PAYMENT_DETECTED') {
          addToast('Incoming payment alert detected. Finalizing verification…', 'success');
        }
      } catch (err: any) {
        if (!silent) {
          addToast(err?.message ?? 'Unable to check recent payment status right now.', 'error');
        }
      } finally {
        setCheckingRecovery(false);
      }
    },
    [paymentId, addToast]
  );

  // Initial load
  useEffect(() => {
    hasPlayedSoundRef.current = false;
    hasTriggeredRedirectRef.current = false;
    autoReconciledForExpiryRef.current = null;
    setRecovery(null);
    setShowExplicitRecovery(false);
    setRedirectCountdown(null);
    setLaunchNotice(null);
    loadCheckout(false);
    return () => {
      clearLaunchWatchers();
    };
  }, [loadCheckout, clearLaunchWatchers]);

  // Real-time SSE + fallback polling + visibilitychange refresh (torn down cleanly on PAID or terminal status)
  const checkoutStatus = checkout?.status ?? null;
  const isTerminal = checkoutStatus !== null && TERMINAL_STATUSES.has(checkoutStatus);

  useEffect(() => {
    if (isTerminal) return;

    let es: EventSource | null = null;
    try {
      es = new EventSource(`/api/public/checkout/${encodeURIComponent(paymentId)}/stream`);
      es.addEventListener('checkout_update', (ev: MessageEvent) => {
        try {
          const data = JSON.parse(ev.data);
          if (data?.checkout) {
            setCheckout(data.checkout);
          }
        } catch {
          // ignore malformed SSE frame
        }
      });
    } catch {
      // Fallback polling below keeps updates working cleanly
    }

    const poll = window.setInterval(() => {
      void loadCheckout(true);
    }, 4500);

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        clearLaunchWatchers();
        void loadCheckout(true);
      }
    };
    const onWindowBlur = () => {
      // User switched out to a native UPI app -> clear pending failure notice timer cleanly
      clearLaunchWatchers();
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('blur', onWindowBlur);

    return () => {
      if (es) es.close();
      window.clearInterval(poll);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [paymentId, isTerminal, loadCheckout, clearLaunchWatchers]);

  // Countdown timer + honest automatic reconciliation when active QR expires
  useEffect(() => {
    if (!checkout?.expires_at || isTerminal) return;

    const tick = () => {
      const diff = Math.max(0, Math.floor((new Date(checkout.expires_at).getTime() - Date.now()) / 1000));
      setRemainingSeconds(diff);

      if (diff === 0 && checkout.status === 'PENDING' && autoReconciledForExpiryRef.current !== checkout.transaction_ref) {
        autoReconciledForExpiryRef.current = checkout.transaction_ref;
        void runRecoveryCheck(true);
      }
    };

    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [checkout?.expires_at, checkout?.status, checkout?.transaction_ref, isTerminal, runRecoveryCheck]);

  // Play success chime ONCE & initialize 3-second redirect countdown ONLY on verified PAID settlement
  useEffect(() => {
    if (checkout?.status !== 'PAID') return;

    clearLaunchWatchers();
    setShowFullQrView(false);

    if (!hasPlayedSoundRef.current) {
      hasPlayedSoundRef.current = true;
      void playSuccessPaymentSound(soundMuted).then((outcome) => {
        if (outcome === 'blocked') {
          setAutoplayBlocked(true);
        }
      });
    }

    if (!hasTriggeredRedirectRef.current) {
      hasTriggeredRedirectRef.current = true;
      try {
        window.parent.postMessage(
          {
            type: 'XORVILA_PAYMENT_VERIFIED',
            paymentId: checkout.payment_id,
            orderId: checkout.order_id,
            status: 'PAID',
            amount: checkout.amount,
            providerReference: checkout.provider_reference,
            returnUrl: isSafeRedirectUrl(checkout.return_url) ? checkout.return_url : null,
          },
          '*'
        );
      } catch {
        // ignore cross-origin restriction
      }

      if (isSafeRedirectUrl(checkout.return_url)) {
        setRedirectCountdown(3);
      }
    }
  }, [
    checkout?.status,
    checkout?.payment_id,
    checkout?.order_id,
    checkout?.amount,
    checkout?.provider_reference,
    checkout?.return_url,
    soundMuted,
    clearLaunchWatchers,
  ]);

  // Execute 3 -> 2 -> 1 countdown and navigate safely
  useEffect(() => {
    if (checkout?.status !== 'PAID') return;
    if (redirectCountdown === null || !isSafeRedirectUrl(checkout.return_url)) return;

    if (redirectCountdown <= 0) {
      window.location.href = checkout.return_url!;
      return;
    }

    const timer = window.setTimeout(() => {
      setRedirectCountdown((prev) => (prev !== null && prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [redirectCountdown, checkout?.status, checkout?.return_url]);

  const formatTimer = (sec: number) => {
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  };

  const handleReturnNow = () => {
    if (isSafeRedirectUrl(checkout?.return_url)) {
      window.location.href = checkout!.return_url!;
      return;
    }
    try {
      window.parent.postMessage(
        {
          type: 'XORVILA_CLOSE_PAYMENT_MODAL',
          paymentId: checkout?.payment_id,
          status: checkout?.status || 'PENDING',
          returnUrl: null,
        },
        '*'
      );
    } catch {
      // ignore
    }
    if (window.opener && !window.opener.closed) {
      window.close();
      return;
    }
    onBackToConsole();
  };

  const handleStartNewPayment = () => {
    if (checkout?.pay_link_slug) {
      window.location.href = `/q/${encodeURIComponent(checkout.pay_link_slug)}`;
      return;
    }
    handleReturnNow();
  };

  const handleCopy = async (text: string, field: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      addToast(`${field} copied to clipboard`, 'success');
      window.setTimeout(() => setCopiedField(null), 1800);
    } catch {
      addToast('Clipboard copy unavailable on this browser.', 'error');
    }
  };

  /**
   * Single clean top-level navigation to open the chosen UPI application directly.
   * - Never copies merchant VPA to clipboard as a side-effect.
   * - Never triggers competing `window.open(..., '_top')` + `window.location.href` calls.
   * - Detects iframe execution and prompts clean "Open in Browser" escape instead of looping blocked intents.
   */
  const handleUpiAppLaunch = (app: UpiAppKey) => {
    if (!checkout) return;
    if (!checkout.upi_configured) {
      addToast('Payment destination is not configured yet.', 'error');
      return;
    }

    const appName = getUpiAppLabel(app);
    setLaunchNotice(null);

    if (platform.isInIframe) {
      setLaunchNotice(
        `Direct ${appName} launch is blocked inside this embedded frame. Tap "Open in Browser" below or scan the QR code.`
      );
      addToast('Open checkout in a standalone browser tab to launch UPI apps directly.', 'info');
      return;
    }

    if (!platform.isMobile) {
      setLaunchNotice(
        `Desktop browser detected. Scan the QR code with ${appName} on your phone to complete ${formatCurrency(
          checkout.amount,
          checkout.currency
        )}.`
      );
      return;
    }

    const targetUrl = selectUpiLaunchUrl({
      paymentId: checkout.payment_id,
      app,
      targets: checkout.upi_launch_targets,
      upiIntentUri: checkout.upi_intent_uri,
      platform,
    });

    if (!targetUrl) {
      addToast(`Unable to prepare ${appName} payment link.`, 'error');
      return;
    }

    clearLaunchWatchers();
    setLaunchingApp(app);

    // Subtle timeout detection: if browser didn't switch away within 1800ms, show honest fallback guidance
    launchTimeoutRef.current = window.setTimeout(() => {
      if (document.visibilityState === 'visible') {
        setLaunchingApp(null);
        setLaunchNotice(
          `${appName} did not open automatically. Ensure ${appName} is installed, try another UPI app, or scan the QR code below.`
        );
      }
    }, 1800);

    // Exactly ONE user-initiated top-level navigation (zero clipboard copy side-effects)
    window.location.href = targetUrl;
  };

  const handleRegenerateQr = async () => {
    if (!checkout || regeneratingQr) return;
    setRegeneratingQr(true);
    setLaunchNotice(null);

    const idemKey =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `regen_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

    try {
      const res = await apiRequest<{ checkout: CheckoutSession }>(
        `/api/public/checkout/${encodeURIComponent(paymentId)}/regenerate`,
        {
          method: 'POST',
          headers: { 'Idempotency-Key': idemKey },
          body: { idempotency_key: idemKey },
          skipUnauthorizedHandler: true,
        }
      );
      setCheckout(res.checkout);
      setRecovery(null);
      setShowExplicitRecovery(false);
      autoReconciledForExpiryRef.current = null;
      const used = res.checkout.retry_count ?? 1;
      const max = res.checkout.max_retries ?? 3;
      addToast(`Fresh QR generated (Retry ${used} of ${max}).`, 'success');
    } catch (err: any) {
      addToast(err?.message ?? 'Could not regenerate QR code.', 'error');
      await runRecoveryCheck(true);
    } finally {
      setRegeneratingQr(false);
    }
  };

  const handleDownloadQr = () => {
    if (!checkout?.qr?.dataUrl) {
      addToast('QR code image is unavailable right now.', 'info');
      return;
    }
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(img, 0, 0);
        const pngUrl = canvas.toDataURL('image/png');
        const a = document.createElement('a');
        a.href = pngUrl;
        a.download = `Xorvila_UPI_Pay_${Number(checkout.amount).toFixed(2)}_QR.png`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        addToast('QR saved! Open your UPI app -> Scan -> Upload from Gallery.', 'success');
      }
    };
    img.onerror = () => {
      addToast('Could not export QR image.', 'error');
    };
    img.src = checkout.qr.dataUrl;
  };

  const handleShareSession = async () => {
    const fullUrl = window.location.href;
    if (navigator.share && checkout) {
      try {
        await navigator.share({
          title: `Pay ${formatCurrency(checkout.amount, checkout.currency)} - ${checkout.merchant.display_name}`,
          text: `Complete payment of ${formatCurrency(checkout.amount, checkout.currency)} on Xorvila Pay`,
          url: fullUrl,
        });
        return;
      } catch {
        // fallback to clipboard
      }
    }
    await handleCopy(fullUrl, 'Checkout Link');
  };

  const handleManualUtrSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = utrInput.trim();
    if (cleaned.length < 8) {
      addToast('Enter at least 8 alphanumeric characters (e.g. 12-digit UPI UTR).', 'error');
      return;
    }
    setUtrSubmitting(true);
    setUtrFeedback(null);
    try {
      const res = await apiRequest<{ message: string }>(
        `/api/public/checkout/${encodeURIComponent(paymentId)}/utr`,
        {
          method: 'POST',
          body: { utr: cleaned },
          skipUnauthorizedHandler: true,
        }
      );
      setUtrFeedback(res.message);
      setUtrInput('');
      addToast('Reference saved for verification lookup.', 'info');
      await loadCheckout(true);
    } catch (err: any) {
      const msg = err?.message ?? 'Could not attach UTR reference';
      setUtrFeedback(msg);
      addToast(msg, 'error');
    } finally {
      setUtrSubmitting(false);
    }
  };

  const handleToggleSoundMute = () => {
    setSoundMuted((prev) => {
      const next = !prev;
      saveSoundMutedPreference(next);
      return next;
    });
  };

  const handlePlaySoundManual = () => {
    setAutoplayBlocked(false);
    void playSuccessPaymentSound(false);
  };

  // LOADING SCREEN
  if (loading) {
    return (
      <div className="min-h-[100dvh] bg-[#070510] text-slate-900 flex items-center justify-center p-4 sm:p-6 relative overflow-x-hidden select-none">
        <div className="w-full max-w-[460px] bg-white rounded-3xl shadow-2xl border border-slate-200 flex flex-col items-center justify-center p-8 sm:p-12 relative z-10">
          <XorvilaSymbol className="w-20 h-20" glow />
          <h1 className="font-display text-2xl sm:text-3xl font-black text-slate-900 tracking-tight mt-4">
            Xorvila Pay
          </h1>
          <p className="text-xs sm:text-sm text-purple-700 font-semibold mt-1">
            Preparing Secure UPI Checkout…
          </p>

          <div className="mt-8 w-52 h-1.5 bg-slate-100 rounded-full overflow-hidden">
            <div className="h-full bg-gradient-to-r from-purple-600 via-indigo-600 to-purple-600 rounded-full w-1/2 animate-indeterminate" />
          </div>

          <div className="mt-4 flex items-center gap-1.5 text-xs text-slate-500 font-medium">
            <Lock className="w-3.5 h-3.5 text-purple-600" aria-hidden="true" />
            <span>Encrypted Payment Session</span>
          </div>
        </div>
      </div>
    );
  }

  // ERROR / MISSING SESSION SCREEN
  if (error || !checkout) {
    return (
      <div
        className={`min-h-[100dvh] ${
          isInIframe ? 'bg-slate-50' : 'bg-[#070510]'
        } flex items-center justify-center p-4 sm:p-6`}
      >
        <div className="max-w-md w-full bg-white rounded-3xl p-7 sm:p-8 text-center shadow-2xl border border-slate-200">
          <div className="inline-flex p-4 rounded-full bg-rose-50 text-rose-600 mb-4">
            <ShieldAlert className="h-8 w-8" aria-hidden="true" />
          </div>
          <h1 className="font-display text-xl font-bold text-slate-900 mb-2">Checkout Session Unavailable</h1>
          <p className="text-sm text-slate-600 mb-6 leading-relaxed">
            {error || 'This payment session could not be located or has been removed.'}
          </p>
          <button
            type="button"
            onClick={handleReturnNow}
            className="w-full min-h-[44px] py-3 px-4 bg-purple-600 hover:bg-purple-700 text-white font-bold rounded-xl transition text-xs tracking-wider uppercase cursor-pointer inline-flex items-center justify-center gap-2"
          >
            <ArrowLeft className="w-4 h-4" aria-hidden="true" />
            <span>Return</span>
          </button>
        </div>
      </div>
    );
  }

  const retryCount = checkout.retry_count ?? 0;
  const maxRetries = checkout.max_retries ?? 3;
  const retriesRemaining = Math.max(0, maxRetries - retryCount);
  const isActiveStatus = ACTIVE_STATUSES.has(checkout.status);
  const showRecoveryScreen =
    checkout.status === 'EXPIRED' ||
    checkingRecovery ||
    showExplicitRecovery ||
    (retriesRemaining === 0 && recovery !== null && recovery.recovery_status !== 'PAYMENT_SUCCESSFUL');

  // PAID SUCCESS SCREEN (Standalone focused emerald card)
  if (checkout.status === 'PAID') {
    return (
      <div
        className={`min-h-[100dvh] ${
          isInIframe ? 'bg-emerald-50/40' : 'bg-[#051812]'
        } text-slate-900 flex items-center justify-center px-3 py-5 sm:p-6 lg:p-10 pb-[max(1.25rem,env(safe-area-inset-bottom))] overflow-x-hidden`}
      >
        {toasts.length > 0 && (
          <div className="fixed top-4 right-4 z-50 space-y-2 max-w-xs w-full pointer-events-none">
            {toasts.map((t) => (
              <div
                key={t.id}
                className="pointer-events-auto px-3.5 py-2.5 rounded-xl shadow-lg border border-emerald-200 text-xs font-semibold bg-white text-emerald-900"
              >
                {t.message}
              </div>
            ))}
          </div>
        )}

        <CheckoutSuccessView
          checkout={checkout}
          redirectCountdown={redirectCountdown}
          soundMuted={soundMuted}
          autoplayBlocked={autoplayBlocked}
          onToggleSoundMute={handleToggleSoundMute}
          onPlaySoundManual={handlePlaySoundManual}
          onReturnNow={handleReturnNow}
          onReceiptDownloaded={(ok) =>
            addToast(
              ok ? 'Payment receipt saved to your device.' : 'Could not export receipt image.',
              ok ? 'success' : 'error'
            )
          }
        />
      </div>
    );
  }

  // MAIN CHECKOUT PAGE (Mobile-first 1-col + Desktop 2-col)
  return (
    <div
      className={`min-h-[100dvh] ${
        isInIframe ? 'bg-slate-100/80' : 'bg-[#070510]'
      } text-slate-900 flex items-start md:items-center justify-center px-3 py-4 sm:p-6 lg:p-10 pb-[max(1.25rem,env(safe-area-inset-bottom))] relative overflow-x-hidden`}
    >
      {/* Subtle Ambient Glow (desktop standalone) */}
      {!isInIframe && (
        <div className="fixed inset-0 pointer-events-none overflow-hidden z-0">
          <div className="absolute top-1/4 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[760px] h-[760px] bg-[radial-gradient(circle_at_center,rgba(124,58,237,0.16)_0%,transparent_70%)] blur-[90px]" />
        </div>
      )}

      {/* Floating Toasts */}
      {toasts.length > 0 && (
        <div className="fixed top-3 right-3 left-3 sm:left-auto z-50 space-y-2 sm:max-w-xs pointer-events-none">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`pointer-events-auto px-3.5 py-2.5 rounded-xl shadow-lg border text-xs font-semibold flex items-center gap-2 bg-white ${
                t.type === 'success'
                  ? 'border-emerald-200 text-emerald-800'
                  : t.type === 'error'
                  ? 'border-rose-200 text-rose-800'
                  : 'border-purple-200 text-purple-900'
              }`}
            >
              <span className="flex-1">{t.message}</span>
            </div>
          ))}
        </div>
      )}

      {/* Main Card Container */}
      <div className="w-full max-w-[920px] bg-white rounded-3xl shadow-[0_25px_70px_rgba(0,0,0,0.45)] border border-slate-200/90 overflow-hidden grid grid-cols-1 md:grid-cols-[380px_minmax(0,1fr)] items-stretch relative z-10">
        {/* LEFT COLUMN (Desktop summary) / TOP BRAND HERO (Mobile) */}
        <div className="bg-slate-50/80 border-b md:border-b-0 md:border-r border-slate-200/80 p-4 sm:p-5 flex flex-col justify-between min-w-0">
          <div className="space-y-3.5">
            {/* Hero Brand & Amount Card */}
            <div className="bg-gradient-to-br from-[#6D28D9] via-[#5B21B6] to-[#4338CA] rounded-2xl p-4 sm:p-5 text-white shadow-lg relative overflow-hidden">
              {/* Top Row */}
              <div className="flex items-center justify-between gap-2 mb-3">
                <button
                  type="button"
                  onClick={handleReturnNow}
                  aria-label="Close checkout"
                  className="w-10 h-10 rounded-xl bg-white/15 hover:bg-white/25 active:scale-95 transition flex items-center justify-center text-white cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>

                {isActiveStatus && !showRecoveryScreen && (
                  <div
                    data-testid="expiry-timer"
                    className="inline-flex items-center gap-1.5 bg-white/15 backdrop-blur-md border border-white/20 px-3 py-1.5 rounded-full text-xs font-bold font-mono tabular-nums"
                  >
                    <Clock className="w-3.5 h-3.5 text-amber-200" aria-hidden="true" />
                    <span>{remainingSeconds > 0 ? formatTimer(remainingSeconds) : '00:00'}</span>
                  </div>
                )}
              </div>

              {/* Brand Identity */}
              <div className="flex items-center gap-3">
                <XorvilaSymbol className="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl ring-white/30" />
                <div className="min-w-0">
                  <h1 className="font-display text-xl sm:text-2xl font-extrabold text-white tracking-tight leading-tight">
                    Xorvila Pay
                  </h1>
                  <p className="text-xs text-purple-100 font-medium truncate mt-0.5">
                    {checkout.merchant.display_name &&
                    checkout.merchant.display_name.trim().toLowerCase() !== 'xorvila pay'
                      ? checkout.merchant.display_name
                      : 'Instant UPI Checkout'}
                  </p>
                  <p className="text-[11px] font-mono text-purple-200/90 truncate mt-0.5">
                    Order: {checkout.order_id}
                  </p>
                </div>
              </div>

              {/* Payable Amount & Copy Amount */}
              <div className="mt-4 bg-white/15 border border-white/20 rounded-2xl p-3.5 flex items-center justify-between gap-2.5 flex-wrap">
                <div className="min-w-0">
                  <span className="text-[10px] font-bold uppercase tracking-widest text-purple-100 block">
                    Payable Amount
                  </span>
                  <div
                    data-testid="checkout-amount"
                    className="font-mono text-2xl sm:text-[26px] font-extrabold text-white tabular-nums leading-tight mt-0.5 whitespace-nowrap"
                  >
                    {formatCurrency(checkout.amount, checkout.currency)}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleCopy(Number(checkout.amount).toFixed(2), 'Amount')}
                  className="min-h-[38px] px-2.5 py-1.5 bg-white text-purple-900 hover:bg-purple-50 rounded-xl text-[11px] font-bold inline-flex items-center gap-1 transition cursor-pointer shrink-0 shadow-xs whitespace-nowrap"
                >
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{copiedField === 'Amount' ? 'Copied' : 'Copy Amount'}</span>
                </button>
              </div>

              {/* Non-sensitive Order Breakdown Disclosure */}
              <button
                type="button"
                onClick={() => setShowOrderDetails((v) => !v)}
                aria-expanded={showOrderDetails}
                className="w-full mt-2.5 min-h-[40px] px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-semibold text-purple-100 flex items-center justify-between cursor-pointer transition"
              >
                <span>Order Details</span>
                <ChevronDown
                  className={`w-4 h-4 transition-transform ${showOrderDetails ? 'rotate-180' : ''}`}
                  aria-hidden="true"
                />
              </button>

              {showOrderDetails && (
                <div className="mt-2 pt-2.5 border-t border-white/15 space-y-1.5 text-xs text-purple-100">
                  <div className="flex justify-between gap-2">
                    <span>Order ID</span>
                    <span className="font-mono font-semibold text-white truncate max-w-[180px]">
                      {checkout.order_id}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span>Payment Ref</span>
                    <span className="font-mono text-white truncate max-w-[180px]">
                      {checkout.transaction_ref}
                    </span>
                  </div>
                  {checkout.description && (
                    <div className="flex justify-between gap-2">
                      <span>Note</span>
                      <span className="text-white truncate max-w-[180px]">{checkout.description}</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Clean Payment Info Summary (Desktop + Tablet visible; compact on mobile) */}
            <div className="hidden md:block bg-white border border-slate-200 rounded-2xl p-3.5 space-y-2.5 text-xs">
              <div className="flex items-start gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-purple-50 border border-purple-200 text-purple-700 flex items-center justify-center shrink-0">
                  <ShieldCheck className="w-4 h-4" aria-hidden="true" />
                </div>
                <div>
                  <p className="font-bold text-slate-900">Automatic Bank Verification</p>
                  <p className="text-[11px] text-slate-600 mt-0.5 leading-relaxed">
                    No screenshot or confirmation step needed. Your order updates automatically after payment.
                  </p>
                </div>
              </div>

              <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-2 text-[11px] text-slate-600">
                <span className="shrink-0">Supported Apps</span>
                <div className="flex items-center gap-2">
                  <PhonePeIcon className="w-11 h-4" />
                  <GPayIcon className="w-9 h-4" />
                  <PaytmIcon className="w-10 h-4" />
                  <BhimIcon className="w-11 h-4" />
                </div>
              </div>
            </div>
          </div>

          <div className="hidden md:flex mt-5 pt-3 border-t border-slate-200/80 items-center justify-center gap-1.5 text-xs text-slate-600 font-semibold">
            <Lock className="w-3.5 h-3.5 text-purple-600" aria-hidden="true" />
            <span>
              Secured by <strong className="text-slate-900">Xorvila Pay</strong>
            </span>
          </div>
        </div>

        {/* RIGHT COLUMN: PAYMENT OPTIONS, UPI APPS, QR & VERIFICATION */}
        <div className="bg-white p-4 sm:p-6 lg:p-7 flex flex-col justify-between min-w-0">
          <div>
            {/* Header Actions Bar */}
            <div className="flex items-start justify-between gap-3 pb-3.5 border-b border-slate-100">
              <div className="min-w-0">
                <h2 className="font-display text-base sm:text-lg font-extrabold text-slate-900 tracking-tight">
                  {showRecoveryScreen ? 'Payment Status & Recovery' : 'Choose Payment Method'}
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  {showRecoveryScreen
                    ? 'Review recent attempts or refresh QR'
                    : 'Tap a UPI app or scan QR with any UPI camera'}
                </p>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {isInIframe && (
                  <button
                    type="button"
                    onClick={() => window.open(window.location.href, '_blank', 'noopener,noreferrer')}
                    className="min-h-[38px] inline-flex items-center gap-1.5 text-xs font-bold text-slate-800 hover:text-slate-950 bg-slate-100 hover:bg-slate-200 px-2.5 py-1.5 rounded-xl border border-slate-200 transition cursor-pointer"
                  >
                    <ExternalLink className="w-3.5 h-3.5 text-purple-600" aria-hidden="true" />
                    <span className="hidden sm:inline">Open in Browser</span>
                    <span className="sm:hidden">Browser</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleShareSession}
                  aria-label="Share checkout link"
                  className="min-h-[38px] inline-flex items-center gap-1.5 text-xs font-bold text-purple-700 hover:text-purple-900 bg-purple-50 hover:bg-purple-100 px-3 py-1.5 rounded-xl border border-purple-200 transition cursor-pointer"
                >
                  <Share2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Share</span>
                </button>
              </div>
            </div>

            {/* RECOVERY / EXPIRED VIEW */}
            {showRecoveryScreen && (
              <div className="mt-4">
                <CheckoutRecoveryView
                  checkout={checkout}
                  recovery={recovery}
                  checking={checkingRecovery}
                  regenerating={regeneratingQr}
                  onCheckStatus={() => void runRecoveryCheck(false)}
                  onRegenerateQr={() => void handleRegenerateQr()}
                  onStartNewPayment={handleStartNewPayment}
                />
              </div>
            )}

            {/* FAILED / CANCELLED VIEW */}
            {!showRecoveryScreen && (checkout.status === 'FAILED' || checkout.status === 'CANCELLED') && (
              <div className="py-10 text-center space-y-4">
                <div className="w-16 h-16 rounded-full bg-rose-50 border border-rose-200 text-rose-600 flex items-center justify-center mx-auto">
                  <ShieldAlert className="w-8 h-8" aria-hidden="true" />
                </div>
                <div>
                  <h3 className="font-display text-xl font-black text-slate-900 tracking-tight">
                    Payment {checkout.status === 'FAILED' ? 'Failed' : 'Cancelled'}
                  </h3>
                  <p className="text-xs text-slate-600 max-w-xs mx-auto leading-relaxed mt-1">
                    No settlement was confirmed for order <strong className="font-mono">{checkout.order_id}</strong>.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleStartNewPayment}
                  className="min-h-[44px] px-5 py-2.5 bg-purple-600 hover:bg-purple-700 text-white rounded-xl text-xs font-bold transition cursor-pointer"
                >
                  Start New Payment
                </button>
              </div>
            )}

            {/* ACTIVE CHECKOUT FLOW */}
            {!showRecoveryScreen && isActiveStatus && (
              <div className="mt-4 space-y-4">
                {/* Embedded Iframe Notice */}
                {isInIframe && (
                  <div
                    data-testid="iframe-browser-banner"
                    className="bg-purple-50 border border-purple-200 rounded-2xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs text-purple-950"
                  >
                    <div className="flex items-start sm:items-center gap-2 min-w-0">
                      <Smartphone className="w-4 h-4 text-purple-600 shrink-0 mt-0.5 sm:mt-0" aria-hidden="true" />
                      <span className="leading-snug">
                        Embedded preview detected. Open checkout in your browser for direct UPI app launch, or scan the
                        QR below.
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => window.open(window.location.href, '_blank', 'noopener,noreferrer')}
                      className="min-h-[40px] shrink-0 px-3.5 py-2 bg-purple-600 hover:bg-purple-700 text-white font-bold text-xs rounded-xl inline-flex items-center justify-center gap-1.5 cursor-pointer transition"
                    >
                      <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Open in Browser</span>
                    </button>
                  </div>
                )}

                {/* Honest Observation / Verifying / Manual Review Banners */}
                {checkout.status === 'OBSERVED' && (
                  <div className="p-3 rounded-2xl bg-sky-50 border border-sky-200 flex items-start gap-2.5 text-xs text-sky-950">
                    <Eye className="w-4 h-4 shrink-0 mt-0.5 text-sky-600" aria-hidden="true" />
                    <div>
                      <p className="font-bold">Payment Detected — Finalizing Verification</p>
                      <p className="mt-0.5 text-[11px] text-sky-800">
                        An incoming bank alert matched this order. Confirming final settlement automatically.
                      </p>
                    </div>
                  </div>
                )}

                {checkout.status === 'VERIFYING' && (
                  <div className="p-3 rounded-2xl bg-indigo-50 border border-indigo-200 flex items-start gap-2.5 text-xs text-indigo-950">
                    <RefreshCw className="w-4 h-4 shrink-0 mt-0.5 text-indigo-600 animate-spin" aria-hidden="true" />
                    <div>
                      <p className="font-bold">Verification in Progress</p>
                      <p className="mt-0.5 text-[11px] text-indigo-800">
                        Reconciling transaction reference with live bank settlement alerts.
                      </p>
                    </div>
                  </div>
                )}

                {checkout.status === 'REVIEW_REQUIRED' && (
                  <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 flex items-start gap-2.5 text-xs text-amber-950">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" aria-hidden="true" />
                    <div>
                      <p className="font-bold">Payment Needs Investigation</p>
                      <p className="mt-0.5 text-[11px] text-amber-800">
                        Please pause before retrying payment while our system checks this order signal.
                      </p>
                    </div>
                  </div>
                )}

                {showFullQrView ? (
                  <CheckoutFullQrModal
                    checkout={checkout}
                    copiedField={copiedField}
                    launchingApp={launchingApp}
                    onClose={() => setShowFullQrView(false)}
                    onCopyAmount={() => handleCopy(Number(checkout.amount).toFixed(2), 'Amount')}
                    onDownloadQr={handleDownloadQr}
                    onLaunchGenericUpi={() => handleUpiAppLaunch('generic')}
                  />
                ) : (
                  <div className="space-y-4">
                    {/* 1. UPI App Launcher Buttons */}
                    <div className="space-y-2.5">
                      <button
                        type="button"
                        onClick={() => handleUpiAppLaunch('generic')}
                        className="w-full min-h-[52px] py-3 px-4 bg-gradient-to-r from-[#6D28D9] via-[#7C3AED] to-[#5B21B6] hover:from-[#5B21B6] hover:to-[#4C1D95] active:scale-[0.98] text-white font-bold rounded-2xl shadow-md transition flex items-center justify-between gap-3 cursor-pointer select-none"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-9 h-9 rounded-xl bg-white/20 flex items-center justify-center shrink-0">
                            <Smartphone className="w-4 h-4 text-white" aria-hidden="true" />
                          </div>
                          <div className="text-left min-w-0">
                            <div className="text-sm font-extrabold tracking-tight flex items-center gap-1.5">
                              <span>{launchingApp === 'generic' ? 'Opening UPI App…' : 'Pay via UPI App'}</span>
                            </div>
                            <p className="text-[11px] text-purple-100 font-normal truncate">
                              Launch PhonePe, Google Pay, Paytm, or BHIM
                            </p>
                          </div>
                        </div>
                        <ArrowRight className="w-4 h-4 text-white shrink-0" aria-hidden="true" />
                      </button>

                      {/* 4 Official App Buttons */}
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        {(
                          [
                            { key: 'phonepe', label: 'PhonePe', Icon: PhonePeIcon, iconClass: 'w-20 h-6' },
                            { key: 'gpay', label: 'Google Pay', Icon: GPayIcon, iconClass: 'w-14 h-6' },
                            { key: 'paytm', label: 'Paytm', Icon: PaytmIcon, iconClass: 'w-16 h-6' },
                            { key: 'bhim', label: 'BHIM', Icon: BhimIcon, iconClass: 'w-20 h-6' },
                          ] as const
                        ).map(({ key, label, Icon, iconClass }) => {
                          const isLaunching = launchingApp === key;
                          return (
                            <button
                              key={key}
                              type="button"
                              onClick={() => handleUpiAppLaunch(key)}
                              aria-label={`Pay with ${label}`}
                              className="min-h-[72px] px-2.5 py-2.5 rounded-2xl bg-slate-50 hover:bg-purple-50/70 active:scale-[0.97] border border-slate-200 hover:border-purple-300 transition flex flex-col items-center justify-center gap-2 cursor-pointer select-none"
                            >
                              <div className="h-7 flex items-center justify-center">
                                <Icon className={iconClass} />
                              </div>
                              <span className="text-xs font-bold text-slate-800 leading-none">
                                {isLaunching ? 'Opening…' : label}
                              </span>
                            </button>
                          );
                        })}
                      </div>

                      {launchNotice && (
                        <div
                          role="status"
                          className="bg-amber-50 border border-amber-200 text-amber-900 rounded-xl px-3.5 py-2.5 text-xs font-medium leading-relaxed"
                        >
                          {launchNotice}
                        </div>
                      )}
                    </div>

                    {/* 2. Scannable UPI QR Card */}
                    {checkout.qr && checkout.sandbox_mode_enabled && (
                      <div className="bg-slate-50/70 border border-slate-200 rounded-2xl p-4 space-y-3.5">
                        <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-slate-200/80">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="p-1.5 rounded-lg bg-purple-100 text-purple-700 shrink-0">
                              <QrCode className="w-4 h-4" aria-hidden="true" />
                            </span>
                            <div className="min-w-0">
                              <span className="text-xs sm:text-sm font-bold text-slate-900 block">
                                Scan &amp; Pay via UPI QR
                              </span>
                              <span className="text-[11px] text-slate-500 block whitespace-nowrap">
                                Retry {retryCount} of {maxRetries}
                              </span>
                            </div>
                          </div>

                          <button
                            type="button"
                            onClick={() => setShowFullQrView(true)}
                            className="min-h-[36px] inline-flex items-center gap-1 text-xs font-bold text-purple-700 hover:text-purple-900 bg-white hover:bg-purple-50 px-2.5 py-1.5 rounded-xl border border-purple-200 transition cursor-pointer shrink-0"
                          >
                            <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Fullscreen</span>
                          </button>
                        </div>

                        <div className="flex flex-col sm:flex-row items-center gap-4">
                          {/* Crisp QR Box */}
                          <div className="w-44 h-44 sm:w-40 sm:h-40 rounded-2xl border border-slate-200 bg-white p-2.5 shadow-sm flex items-center justify-center shrink-0">
                            {regeneratingQr ? (
                              <div className="flex flex-col items-center gap-1.5 text-purple-700">
                                <RefreshCw className="w-6 h-6 animate-spin" aria-hidden="true" />
                                <span className="text-xs font-bold">Generating QR…</span>
                              </div>
                            ) : (
                              <img
                                src={checkout.qr.dataUrl}
                                alt={`UPI Payment QR for ${checkout.order_id}`}
                                className="w-full h-full object-contain select-none rounded-xl"
                              />
                            )}
                          </div>

                          {/* QR Right Controls */}
                          <div className="flex-1 w-full space-y-2.5 text-xs min-w-0">
                            <div className="bg-white border border-slate-200 rounded-xl p-3 flex items-center justify-between gap-2">
                              <div className="min-w-0">
                                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block">
                                  Order Reference
                                </span>
                                <span className="font-mono text-xs font-bold text-slate-900 truncate block mt-0.5">
                                  {checkout.order_id}
                                </span>
                              </div>
                              <span className="font-mono text-xs font-extrabold text-purple-700 tabular-nums shrink-0">
                                {formatCurrency(checkout.amount, checkout.currency)}
                              </span>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                              <button
                                type="button"
                                onClick={handleDownloadQr}
                                className="min-h-[44px] py-2 px-3 bg-purple-50 hover:bg-purple-100 border border-purple-200 text-purple-800 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition cursor-pointer"
                              >
                                <Download className="w-3.5 h-3.5 text-purple-600" aria-hidden="true" />
                                <span>Save QR to Gallery</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => void handleRegenerateQr()}
                                disabled={regeneratingQr || retriesRemaining === 0}
                                className="min-h-[44px] py-2 px-3 bg-white hover:bg-slate-100 border border-slate-200 text-slate-800 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                              >
                                <RefreshCw
                                  className={`w-3.5 h-3.5 text-purple-600 ${regeneratingQr ? 'animate-spin' : ''}`}
                                  aria-hidden="true"
                                />
                                <span>
                                  {retriesRemaining === 0
                                    ? 'Max Retries Used'
                                    : `Regenerate QR (${retriesRemaining} left)`}
                                </span>
                              </button>
                            </div>

                            {/* Real-time Verification Status */}
                            <div className="flex items-center justify-between gap-2 pt-0.5">
                              <div className="flex items-center gap-2 text-xs text-emerald-700 font-bold">
                                <span className="relative flex h-2.5 w-2.5 shrink-0">
                                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                                  <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500" />
                                </span>
                                <span>Waiting for automatic bank verification…</span>
                              </div>
                            </div>
                          </div>
                        </div>

                        {retriesRemaining === 0 && (
                          <div className="bg-amber-50 border border-amber-200 rounded-xl p-2.5 flex items-center justify-between gap-2 text-xs text-amber-900">
                            <span>All 3 QR regenerations used. Need recovery?</span>
                            <button
                              type="button"
                              onClick={() => void runRecoveryCheck(false)}
                              className="font-bold text-purple-700 underline cursor-pointer shrink-0"
                            >
                              Check Status
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* 3. Help / Optional Unverified UTR Lookup Accordion */}
                    <div className="border border-slate-200 rounded-2xl overflow-hidden bg-white">
                      <button
                        type="button"
                        onClick={() => setShowUtrAccordion((v) => !v)}
                        aria-expanded={showUtrAccordion}
                        className="w-full min-h-[44px] px-3.5 py-2.5 bg-slate-50 hover:bg-slate-100 flex items-center justify-between text-left text-xs font-bold text-slate-700 cursor-pointer transition"
                      >
                        <span className="flex items-center gap-2">
                          <Receipt className="w-4 h-4 text-purple-600 shrink-0" aria-hidden="true" />
                          <span>Paid already? Attach 12-Digit UTR Reference (Optional)</span>
                        </span>
                        <ChevronDown
                          className={`w-4 h-4 text-slate-400 transition-transform shrink-0 ${
                            showUtrAccordion ? 'rotate-180' : ''
                          }`}
                          aria-hidden="true"
                        />
                      </button>

                      {showUtrAccordion && (
                        <form
                          onSubmit={handleManualUtrSubmit}
                          className="p-3.5 border-t border-slate-200/80 bg-white space-y-2.5"
                        >
                          <p className="text-[11px] text-slate-600 leading-relaxed">
                            Saved strictly as an <strong>UNVERIFIED</strong> reference for reconciliation support.
                            Automatic verification requires incoming bank notification confirmation.
                          </p>
                          <div className="flex flex-col sm:flex-row gap-2">
                            <input
                              type="text"
                              maxLength={36}
                              placeholder="Enter 12-digit UTR (e.g. 427819283741)"
                              value={utrInput}
                              onChange={(e) => setUtrInput(e.target.value.replace(/[^A-Za-z0-9-]/g, ''))}
                              className="flex-1 min-h-[44px] px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-mono tracking-wider text-slate-900 focus:outline-none focus:ring-2 focus:ring-purple-500/20 focus:border-purple-600"
                            />
                            <button
                              type="submit"
                              disabled={utrSubmitting || utrInput.trim().length < 8}
                              className="min-h-[44px] px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white rounded-xl text-xs font-bold transition disabled:opacity-40 cursor-pointer shrink-0"
                            >
                              {utrSubmitting ? 'Saving…' : 'Attach Ref'}
                            </button>
                          </div>
                          {utrFeedback && <p className="text-[11px] text-amber-800 font-medium">{utrFeedback}</p>}
                          {checkout.unverified_customer_utr && (
                            <p className="text-[11px] font-mono text-slate-600">
                              Saved UNVERIFIED UTR: {checkout.unverified_customer_utr}
                            </p>
                          )}
                        </form>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Secure Checkout Footer */}
          <div className="pt-4 mt-5 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500 flex-wrap gap-2">
            <span className="flex items-center gap-1.5 font-semibold text-slate-700">
              <XorvilaSymbol className="w-4 h-4 rounded-md" />
              <span>Powered by Xorvila Pay</span>
            </span>
            <span className="flex items-center gap-1.5 text-slate-600">
              <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
              <span>Automatic UPI Verification</span>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
