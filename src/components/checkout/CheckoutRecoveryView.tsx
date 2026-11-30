import React from 'react';
import {
  AlertTriangle,
  Clock,
  LifeBuoy,
  RefreshCw,
  SearchCheck,
  ShieldAlert,
} from 'lucide-react';
import { XorvilaSymbol } from '../UpiAppIcons';
import { formatCurrency, formatTimestamp } from '../../services/apiClient';
import type { CheckoutRecoveryReport, CheckoutSession, PaymentAttemptInfo } from './types';

interface CheckoutRecoveryViewProps {
  checkout: CheckoutSession;
  recovery: CheckoutRecoveryReport | null;
  checking: boolean;
  regenerating: boolean;
  onCheckStatus: () => void;
  onRegenerateQr: () => void;
  onStartNewPayment: () => void;
}

function getAttemptBadge(status: string) {
  switch (status) {
    case 'PAID':
      return { text: 'Paid', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200' };
    case 'DETECTED':
      return { text: 'Payment Detected', cls: 'bg-sky-50 text-sky-800 border-sky-200' };
    case 'DUPLICATE_FLAGGED':
      return { text: 'Duplicate Flagged', cls: 'bg-rose-50 text-rose-800 border-rose-200' };
    case 'NEEDS_INVESTIGATION':
      return { text: 'Needs Review', cls: 'bg-amber-50 text-amber-800 border-amber-200' };
    case 'SUPERSEDED':
      return { text: 'Superseded', cls: 'bg-slate-100 text-slate-600 border-slate-200' };
    case 'EXPIRED':
      return { text: 'Expired', cls: 'bg-amber-50 text-amber-800 border-amber-200' };
    default:
      return { text: 'Active', cls: 'bg-purple-50 text-purple-800 border-purple-200' };
  }
}

export function CheckoutRecoveryView({
  checkout,
  recovery,
  checking,
  regenerating,
  onCheckStatus,
  onRegenerateQr,
  onStartNewPayment,
}: CheckoutRecoveryViewProps) {
  const attempts: PaymentAttemptInfo[] = recovery?.attempts ?? checkout.attempts ?? [];
  const retryCount = recovery?.retry_count ?? checkout.retry_count ?? 0;
  const maxRetries = recovery?.max_retries ?? checkout.max_retries ?? 3;
  const retriesRemaining = Math.max(0, maxRetries - retryCount);
  const exhausted = retriesRemaining === 0;

  const status = recovery?.recovery_status ?? checkout.reconciliation_state ?? 'NO_PAYMENT_RECEIVED';
  const needsInvestigation = status === 'PAYMENT_NEEDS_INVESTIGATION' || checkout.status === 'REVIEW_REQUIRED';
  const paymentDetected = status === 'PAYMENT_DETECTED' || status === 'VERIFICATION_IN_PROGRESS';

  return (
    <div data-testid="checkout-recovery-view" className="space-y-4 py-2">
      {/* Status Banner */}
      <div
        className={`rounded-2xl p-4 border ${
          checking
            ? 'bg-indigo-50 border-indigo-200 text-indigo-950'
            : needsInvestigation
            ? 'bg-rose-50 border-rose-200 text-rose-950'
            : paymentDetected
            ? 'bg-sky-50 border-sky-200 text-sky-950'
            : 'bg-amber-50 border-amber-200 text-amber-950'
        }`}
      >
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-white/90 border border-current/15 flex items-center justify-center shrink-0">
            {checking ? (
              <RefreshCw className="w-5 h-5 animate-spin text-indigo-600" aria-hidden="true" />
            ) : needsInvestigation ? (
              <ShieldAlert className="w-5 h-5 text-rose-600" aria-hidden="true" />
            ) : paymentDetected ? (
              <SearchCheck className="w-5 h-5 text-sky-600" aria-hidden="true" />
            ) : (
              <Clock className="w-5 h-5 text-amber-600" aria-hidden="true" />
            )}
          </div>

          <div className="min-w-0 flex-1">
            <h3 className="font-display text-base font-extrabold leading-snug">
              {checking
                ? 'Checking recent payment…'
                : recovery?.headline ||
                  (exhausted ? 'Maximum QR Retries Reached' : 'Payment Session Expired')}
            </h3>
            <p className="text-xs sm:text-[13px] mt-1 leading-relaxed opacity-90">
              {checking
                ? 'Inspecting all generated QR references and recent bank alert notifications before updating status.'
                : recovery?.message ||
                  (exhausted
                    ? 'You have used all 3 QR regenerations for this order. Check payment status below if you already transferred funds.'
                    : 'Your QR timer expired. Check whether a late payment arrived or generate a fresh QR code.')}
            </p>
          </div>
        </div>
      </div>

      {/* Order & Retry Summary */}
      <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 space-y-2.5 text-xs">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <XorvilaSymbol className="w-6 h-6 rounded-lg" />
            <span className="font-bold text-slate-900 truncate">Order Recovery Summary</span>
          </div>
          <span className="font-mono font-bold text-slate-900 tabular-nums">
            {formatCurrency(checkout.amount, checkout.currency)}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-200/80">
          <div>
            <span className="text-[10px] uppercase tracking-wider text-slate-500 font-bold block">Order ID</span>
            <span className="font-mono font-bold text-slate-900 break-all">{checkout.order_id}</span>
          </div>
          <div>
            <span className="text-[10px] uppercase tracking-wider text-slate-500 font-bold block">QR Retries Used</span>
            <span className="font-mono font-bold text-slate-900">
              {retryCount} of {maxRetries}
            </span>
          </div>
        </div>
      </div>

      {/* Attempt References & Statuses */}
      {attempts.length > 0 && (
        <div className="border border-slate-200 rounded-2xl overflow-hidden bg-white">
          <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
            <span className="text-xs font-bold text-slate-800">QR Attempt History</span>
            <span className="text-[11px] font-semibold text-slate-500">{attempts.length} recorded</span>
          </div>
          <div className="divide-y divide-slate-100 max-h-56 overflow-y-auto">
            {attempts.map((attempt) => {
              const badge = getAttemptBadge(attempt.payment_status);
              return (
                <div key={attempt.id} className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs">
                  <div className="min-w-0">
                    <div className="font-semibold text-slate-900">
                      {attempt.attempt_number === 0
                        ? 'Initial QR'
                        : `Retry ${attempt.attempt_number} of ${maxRetries}`}
                    </div>
                    <div className="font-mono text-[11px] text-slate-500 truncate">
                      {attempt.transaction_reference}
                    </div>
                    <div className="text-[10px] text-slate-400">
                      {formatTimestamp(attempt.retry_created_at)}
                    </div>
                  </div>
                  <div className="text-right shrink-0 space-y-1">
                    <span
                      className={`inline-block text-[10px] font-bold px-2 py-0.5 rounded-full border ${badge.cls}`}
                    >
                      {badge.text}
                    </span>
                    {attempt.matched_utr && (
                      <div className="font-mono text-[10px] text-slate-600">UTR: {attempt.matched_utr}</div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Recovery Actions */}
      <div className="space-y-2.5 pt-1">
        <button
          type="button"
          onClick={onCheckStatus}
          disabled={checking}
          className="w-full min-h-[46px] py-3 px-4 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-sm font-bold inline-flex items-center justify-center gap-2 transition cursor-pointer disabled:opacity-60"
        >
          <RefreshCw className={`w-4 h-4 ${checking ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>{checking ? 'Checking Payment Status…' : 'Check Payment Status'}</span>
        </button>

        {!exhausted && !needsInvestigation && !paymentDetected && (
          <button
            type="button"
            onClick={onRegenerateQr}
            disabled={regenerating || checking}
            className="w-full min-h-[46px] py-3 px-4 bg-gradient-to-r from-[#6D28D9] to-[#4F46E5] hover:from-[#5B21B6] hover:to-[#4338CA] text-white rounded-xl text-sm font-bold inline-flex items-center justify-center gap-2 shadow-md transition cursor-pointer disabled:opacity-60"
          >
            <RefreshCw className={`w-4 h-4 ${regenerating ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>
              {regenerating
                ? 'Generating Fresh QR…'
                : `Regenerate QR (Retry ${retryCount + 1} of ${maxRetries})`}
            </span>
          </button>
        )}

        <button
          type="button"
          onClick={onStartNewPayment}
          className="w-full min-h-[46px] py-3 px-4 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-xl text-sm font-bold inline-flex items-center justify-center gap-2 transition cursor-pointer"
        >
          <span>Start New Payment</span>
        </button>
      </div>

      {/* Merchant Support Contact */}
      {(checkout.merchant.support_email || checkout.merchant.support_contact) && (
        <div className="bg-slate-50 border border-slate-200/80 rounded-xl p-3 flex items-start gap-2.5 text-xs text-slate-600">
          <LifeBuoy className="w-4 h-4 text-purple-600 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="min-w-0">
            <p className="font-bold text-slate-800">Need help with this payment?</p>
            <p className="mt-0.5 break-words">
              Share Order ID <strong className="font-mono">{checkout.order_id}</strong> with{' '}
              {checkout.merchant.display_name}
              {checkout.merchant.support_email ? ` (${checkout.merchant.support_email})` : ''}
              {checkout.merchant.support_contact ? ` • ${checkout.merchant.support_contact}` : ''}.
            </p>
          </div>
        </div>
      )}

      {recovery?.duplicate_charge_detected && (
        <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 flex items-start gap-2 text-xs text-rose-900">
          <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" aria-hidden="true" />
          <span>
            Duplicate payment signal detected across attempts. Automatic verification has paused retries so no double
            charge occurs.
          </span>
        </div>
      )}
    </div>
  );
}
