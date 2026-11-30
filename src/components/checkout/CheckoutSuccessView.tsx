import React, { useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Download,
  Lock,
  ShieldCheck,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { XorvilaSymbol } from '../UpiAppIcons';
import { formatCurrency, formatTimestamp } from '../../services/apiClient';
import { downloadPngPaymentReceipt } from '../../utils/receiptGenerator';
import { isSafeRedirectUrl } from '../../utils/upiLauncher';
import type { CheckoutSession } from './types';

interface CheckoutSuccessViewProps {
  checkout: CheckoutSession;
  redirectCountdown: number | null;
  soundMuted: boolean;
  autoplayBlocked: boolean;
  onToggleSoundMute: () => void;
  onPlaySoundManual: () => void;
  onReturnNow: () => void;
  onReceiptDownloaded: (ok: boolean) => void;
}

const PARTICLES = [
  { tx: '-56px', ty: '-44px', color: 'bg-emerald-400', delay: '0ms' },
  { tx: '58px', ty: '-42px', color: 'bg-teal-400', delay: '60ms' },
  { tx: '-68px', ty: '10px', color: 'bg-emerald-300', delay: '90ms' },
  { tx: '68px', ty: '14px', color: 'bg-lime-400', delay: '110ms' },
  { tx: '-34px', ty: '-66px', color: 'bg-emerald-500', delay: '140ms' },
  { tx: '34px', ty: '-64px', color: 'bg-teal-500', delay: '160ms' },
  { tx: '-42px', ty: '48px', color: 'bg-emerald-400', delay: '180ms' },
  { tx: '44px', ty: '46px', color: 'bg-teal-300', delay: '200ms' },
];

export function CheckoutSuccessView({
  checkout,
  redirectCountdown,
  soundMuted,
  autoplayBlocked,
  onToggleSoundMute,
  onPlaySoundManual,
  onReturnNow,
  onReceiptDownloaded,
}: CheckoutSuccessViewProps) {
  const [downloading, setDownloading] = useState(false);

  const hasSafeReturn = isSafeRedirectUrl(checkout.return_url);
  const amountFormatted = formatCurrency(checkout.amount, checkout.currency);
  const paidTimeFormatted = formatTimestamp(checkout.paid_at || checkout.created_at);

  const handleDownload = async () => {
    setDownloading(true);
    try {
      const ok = await downloadPngPaymentReceipt({
        merchantName: checkout.merchant.display_name,
        amountFormatted,
        orderId: checkout.order_id,
        transactionRef: checkout.transaction_ref,
        gatewayTxnId: checkout.gateway_txn_id || checkout.transaction_ref,
        bankUtr: checkout.provider_reference || 'Confirmed',
        paidAtFormatted: paidTimeFormatted,
        paymentMethod: checkout.payment_method || 'UPI',
        verificationStatus: 'VERIFIED & SETTLED',
      });
      onReceiptDownloaded(ok);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div
      data-testid="checkout-success-view"
      className="animate-checkout-enter bg-white rounded-3xl shadow-[0_24px_64px_rgba(6,78,59,0.22)] border border-emerald-200/90 overflow-hidden w-full max-w-[540px] mx-auto"
    >
      {/* Emerald Header Banner */}
      <div className="bg-gradient-to-br from-emerald-600 via-emerald-600 to-teal-700 px-5 sm:px-7 py-6 text-white relative overflow-hidden">
        <div className="flex items-center justify-between gap-3 relative z-10">
          <div className="flex items-center gap-2.5 min-w-0">
            <XorvilaSymbol className="w-10 h-10 rounded-xl ring-white/30" />
            <div className="min-w-0">
              <p className="font-display text-base font-extrabold tracking-tight leading-tight truncate">
                Xorvila Pay
              </p>
              <p className="text-xs text-emerald-100 truncate">{checkout.merchant.display_name}</p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {autoplayBlocked && !soundMuted && (
              <button
                type="button"
                onClick={onPlaySoundManual}
                className="min-h-[36px] px-3 py-1.5 rounded-xl bg-white/20 hover:bg-white/30 text-white text-xs font-bold inline-flex items-center gap-1.5 transition cursor-pointer"
              >
                <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Play Sound</span>
              </button>
            )}
            <button
              type="button"
              onClick={onToggleSoundMute}
              aria-label={soundMuted ? 'Unmute confirmation sound' : 'Mute confirmation sound'}
              title={soundMuted ? 'Unmute sound' : 'Mute sound'}
              className="w-9 h-9 rounded-xl bg-white/15 hover:bg-white/25 text-white flex items-center justify-center transition cursor-pointer"
            >
              {soundMuted ? (
                <VolumeX className="w-4 h-4" aria-hidden="true" />
              ) : (
                <Volume2 className="w-4 h-4" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        {/* Animated Checkmark + Subtle Celebration Particles */}
        <div className="mt-6 mb-2 flex flex-col items-center text-center relative z-10">
          <div className="relative w-20 h-20 flex items-center justify-center">
            {PARTICLES.map((p, idx) => (
              <span
                key={idx}
                aria-hidden="true"
                style={
                  {
                    '--tx': p.tx,
                    '--ty': p.ty,
                    animationDelay: p.delay,
                  } as React.CSSProperties
                }
                className={`animate-burst-particle absolute w-2 h-2 rounded-full ${p.color} pointer-events-none`}
              />
            ))}
            <div className="w-20 h-20 rounded-full bg-white text-emerald-600 shadow-lg flex items-center justify-center">
              <svg viewBox="0 0 52 52" className="w-12 h-12" fill="none" aria-hidden="true">
                <circle
                  cx="26"
                  cy="26"
                  r="23"
                  stroke="#059669"
                  strokeWidth="3.2"
                  className="animate-check-circle"
                />
                <path
                  d="M15.5 26.5L22.5 33.5L36.5 19.5"
                  stroke="#059669"
                  strokeWidth="3.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="animate-check-tick"
                />
              </svg>
            </div>
          </div>

          <h1 className="font-display text-xl sm:text-2xl font-extrabold tracking-tight mt-4 uppercase">
            PAYMENT SUCCESSFUL!
          </h1>
          <p className="text-sm text-emerald-50 font-medium mt-1">
            Your payment has been securely verified.
          </p>
        </div>
      </div>

      {/* Receipt Body */}
      <div className="p-5 sm:p-7 space-y-5">
        {/* Highlighted Amount */}
        <div className="bg-emerald-50/80 border border-emerald-200 rounded-2xl p-4 text-center">
          <span className="text-[11px] font-bold uppercase tracking-widest text-emerald-700 block">
            Amount Paid
          </span>
          <div className="font-mono text-3xl sm:text-4xl font-extrabold text-slate-900 tabular-nums mt-1">
            {amountFormatted}
          </div>
        </div>

        {/* Receipt Fields (Zero VPA exposed) */}
        <div className="bg-slate-50 border border-slate-200/90 rounded-2xl divide-y divide-slate-200/80 text-xs sm:text-sm">
          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <span className="text-slate-500 font-medium shrink-0">Order ID</span>
            <span className="font-mono font-bold text-slate-900 truncate text-right">{checkout.order_id}</span>
          </div>
          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <span className="text-slate-500 font-medium shrink-0">Gateway Transaction ID</span>
            <span className="font-mono font-semibold text-slate-800 truncate text-right">
              {checkout.gateway_txn_id || checkout.transaction_ref}
            </span>
          </div>
          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <span className="text-slate-500 font-medium shrink-0">Bank UTR</span>
            <span className="font-mono font-bold text-emerald-700 truncate text-right">
              {checkout.provider_reference || 'Confirmed'}
            </span>
          </div>
          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <span className="text-slate-500 font-medium shrink-0">Payment Time</span>
            <span className="font-mono text-slate-800 text-right">{paidTimeFormatted}</span>
          </div>
          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <span className="text-slate-500 font-medium shrink-0">Payment Method</span>
            <span className="font-semibold text-slate-900">{checkout.payment_method || 'UPI'}</span>
          </div>
          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <span className="text-slate-500 font-medium shrink-0">Verification Status</span>
            <span className="inline-flex items-center gap-1.5 font-bold text-emerald-700">
              <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>Verified</span>
            </span>
          </div>
        </div>

        {/* Auto-Redirect Notice */}
        {hasSafeReturn && redirectCountdown !== null && (
          <div
            data-testid="redirect-countdown-banner"
            className="bg-emerald-50 border border-emerald-200 rounded-2xl px-4 py-3 flex items-center justify-between gap-3"
          >
            <span className="text-xs sm:text-sm font-semibold text-emerald-900">
              Returning to merchant website in{' '}
              <strong className="font-mono tabular-nums text-emerald-700">{redirectCountdown}s</strong>…
            </span>
            <span className="text-[11px] font-bold text-emerald-700 uppercase tracking-wider shrink-0">
              Auto Redirect
            </span>
          </div>
        )}

        {/* Actions */}
        <div className="flex flex-col sm:flex-row gap-2.5">
          <button
            type="button"
            onClick={handleDownload}
            disabled={downloading}
            className="flex-1 min-h-[46px] py-3 px-4 bg-slate-100 hover:bg-slate-200 text-slate-900 rounded-xl text-sm font-bold inline-flex items-center justify-center gap-2 transition cursor-pointer disabled:opacity-60"
          >
            <Download className="w-4 h-4 text-emerald-700" aria-hidden="true" />
            <span>{downloading ? 'Preparing PNG…' : 'Download Receipt'}</span>
          </button>

          <button
            type="button"
            onClick={onReturnNow}
            className="flex-1 min-h-[46px] py-3 px-4 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-sm font-bold inline-flex items-center justify-center gap-2 shadow-md shadow-emerald-600/20 transition cursor-pointer"
          >
            <span>{hasSafeReturn ? 'Return to Website' : 'Continue'}</span>
            <ArrowRight className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Clean Footer */}
        <div className="pt-2 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <Lock className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
            <span>Secured by Xorvila Pay</span>
          </span>
          <span className="inline-flex items-center gap-1 text-emerald-700 font-semibold">
            <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Automatic Bank Verification</span>
          </span>
        </div>
      </div>
    </div>
  );
}
