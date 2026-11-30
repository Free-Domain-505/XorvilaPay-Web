import React, { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import {
  ArrowLeft,
  ArrowRight,
  Lock,
  Moon,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import { BrandMark } from '../components/BrandMark';
import { apiRequest, formatCurrency } from '../services/apiClient';
import type { PublicPayLink } from '../types/xorvila';

interface UniversalPayLinkPageProps {
  slug: string;
  darkMode: boolean;
  onToggleTheme: () => void;
  onBackToConsole: () => void;
  onOpenCheckout: (paymentId: string) => void;
}

export function UniversalPayLinkPage({
  slug,
  darkMode,
  onToggleTheme,
  onBackToConsole,
  onOpenCheckout,
}: UniversalPayLinkPageProps) {
  const [payLink, setPayLink] = useState<PublicPayLink | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [amountInput, setAmountInput] = useState('');
  const [payerName, setPayerName] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    const load = async () => {
      setLoading(true);
      try {
        const res = await apiRequest<{ payLink: PublicPayLink }>(
          `/api/pay-links/${encodeURIComponent(slug)}`,
          { skipUnauthorizedHandler: true }
        );
        if (!mounted) return;
        setPayLink(res.payLink);
        if (res.payLink.suggestedAmounts.length > 0) {
          setAmountInput(String(res.payLink.suggestedAmounts[1] ?? res.payLink.suggestedAmounts[0]));
        }
        setError(null);
      } catch (err: any) {
        if (!mounted) return;
        setError(err?.message ?? 'Universal payment QR link not found.');
      } finally {
        if (mounted) setLoading(false);
      }
    };
    load();
    return () => {
      mounted = false;
    };
  }, [slug]);

  const handleProceed = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!payLink) return;
    setFormError(null);

    const amount = Number(amountInput);
    if (!Number.isFinite(amount) || amount < payLink.minAmount || amount > payLink.maxAmount) {
      setFormError(
        `Enter an amount between ${formatCurrency(payLink.minAmount, payLink.currency)} and ${formatCurrency(payLink.maxAmount, payLink.currency)}.`
      );
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiRequest<{ paymentId: string; orderId: string; checkoutUrl: string }>(
        `/api/pay-links/${encodeURIComponent(slug)}/create-order`,
        {
          method: 'POST',
          body: {
            amount,
            payerName: payerName.trim() || undefined,
            note: note.trim() || undefined,
          },
          skipUnauthorizedHandler: true,
        }
      );
      onOpenCheckout(res.paymentId || res.orderId);
    } catch (err: any) {
      setFormError(err?.message ?? 'Could not initialize payment session.');
    } finally {
      setSubmitting(false);
    }
  };

  const parsedAmount = Number(amountInput);
  const validAmount = Number.isFinite(parsedAmount) && parsedAmount > 0 ? parsedAmount : 0;

  return (
    <div className="min-h-screen flex flex-col bg-[#F8F8FC] dark:bg-[#0B0A14] text-slate-900 dark:text-slate-100 xorvila-ambient-bg">
      <header className="h-16 px-6 flex items-center justify-between border-b border-slate-200/80 dark:border-violet-500/15 bg-white/90 dark:bg-[#0F0D1C]/85 backdrop-blur-md">
        <BrandMark />
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={darkMode ? 'Switch to light theme' : 'Switch to dark theme'}
            className="p-2 rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
          <button
            type="button"
            onClick={onBackToConsole}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Console</span>
          </button>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center px-4 py-10">
        {loading ? (
          <div className="w-full max-w-md glass-panel rounded-2xl p-10 text-center space-y-3">
            <RefreshCw className="w-7 h-7 text-violet-600 animate-spin mx-auto" aria-hidden="true" />
            <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
              Loading Private Payment Portal…
            </p>
          </div>
        ) : error || !payLink ? (
          <div className="w-full max-w-md glass-panel rounded-2xl p-8 text-center space-y-3">
            <ShieldAlert className="w-10 h-10 text-rose-600 mx-auto" aria-hidden="true" />
            <h1 className="font-display text-lg font-bold text-slate-900 dark:text-white">
              Payment Link Unavailable
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-400">
              {error || 'This universal QR link does not exist or has been removed.'}
            </p>
          </div>
        ) : (
          <motion.div
            initial={{ opacity: 0, y: 12, scale: 0.99 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className="w-full max-w-md glass-panel rounded-2xl overflow-hidden"
          >
            {/* Branded Purple Portal Header */}
            <div className="bg-gradient-to-br from-violet-700 via-indigo-700 to-purple-800 px-6 py-6 text-white">
              <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-violet-100 mb-3">
                <span className="inline-flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-300" aria-hidden="true" />
                  <span>VPA PRIVACY SHIELD ACTIVE</span>
                </span>
                <span>{payLink.environment}</span>
              </div>
              <h1 className="font-display text-2xl font-bold tracking-tight">{payLink.title}</h1>
              <p className="text-xs text-violet-100/90 mt-1">
                {payLink.description || `Pay ${payLink.merchantName} securely via Xorvila Pay`}
              </p>
            </div>

            {/* Form Content */}
            <div className="p-6 space-y-5">
              {!payLink.isActive ? (
                <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-center space-y-1">
                  <p className="text-sm font-semibold text-amber-900 dark:text-amber-200">
                    Payments Temporarily Paused
                  </p>
                  <p className="text-xs text-amber-800 dark:text-amber-300">
                    {payLink.merchantName} has paused new payments on <span className="font-mono">/q/{payLink.slug}</span>.
                  </p>
                </div>
              ) : (
                <form onSubmit={handleProceed} className="space-y-4">
                  {formError && (
                    <div
                      role="alert"
                      className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200"
                    >
                      {formError}
                    </div>
                  )}

                  <div>
                    <label
                      htmlFor="uqr-amount"
                      className="block text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300 mb-1.5"
                    >
                      Enter Amount ({payLink.currency})
                    </label>
                    <div className="relative">
                      <span className="absolute left-3.5 top-1/2 -translate-y-1/2 font-mono text-2xl font-bold text-violet-700 dark:text-violet-400">
                        ₹
                      </span>
                      <input
                        id="uqr-amount"
                        type="number"
                        step="0.01"
                        min={payLink.minAmount}
                        max={payLink.maxAmount}
                        required
                        value={amountInput}
                        onChange={(e) => setAmountInput(e.target.value)}
                        placeholder="0.00"
                        className="w-full pl-9 pr-4 py-3 rounded-xl bg-slate-50 dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 font-mono text-2xl font-bold tabular-nums text-slate-900 dark:text-white focus:bg-white dark:focus:bg-[#17142B] focus:outline-none focus:ring-2 focus:ring-violet-600"
                      />
                    </div>
                    <div className="flex items-center justify-between mt-1.5 text-[11px] font-mono text-slate-500 dark:text-slate-400">
                      <span>Min {formatCurrency(payLink.minAmount, payLink.currency)}</span>
                      <span>Max {formatCurrency(payLink.maxAmount, payLink.currency)}</span>
                    </div>
                  </div>

                  {/* Quick Suggested Amounts */}
                  {payLink.suggestedAmounts.length > 0 && (
                    <div className="grid grid-cols-4 gap-2">
                      {payLink.suggestedAmounts.map((amt) => (
                        <button
                          key={amt}
                          type="button"
                          onClick={() => setAmountInput(String(amt))}
                          className={`py-2 text-xs font-mono font-semibold rounded-xl border transition-colors cursor-pointer ${
                            Number(amountInput) === amt
                              ? 'bg-violet-700 border-violet-700 text-white'
                              : 'bg-slate-50 dark:bg-[#19162E] border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:border-violet-400'
                          }`}
                        >
                          ₹{amt.toLocaleString('en-IN')}
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label
                        htmlFor="uqr-name"
                        className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                      >
                        Your Name (Optional)
                      </label>
                      <input
                        id="uqr-name"
                        type="text"
                        value={payerName}
                        onChange={(e) => setPayerName(e.target.value)}
                        placeholder="e.g. Aarav"
                        className="w-full px-3 py-2 text-sm rounded-xl bg-slate-50 dark:bg-[#17142B] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-violet-600"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="uqr-note"
                        className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                      >
                        Payment Note (Optional)
                      </label>
                      <input
                        id="uqr-note"
                        type="text"
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                        placeholder="Order / Reference"
                        className="w-full px-3 py-2 text-sm rounded-xl bg-slate-50 dark:bg-[#17142B] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-violet-600"
                      />
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={submitting || validAmount <= 0}
                    className="w-full py-3 px-4 bg-violet-700 hover:bg-violet-800 disabled:opacity-50 text-white font-semibold text-sm rounded-xl inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
                  >
                    <span>
                      {submitting
                        ? 'Creating Secure Session…'
                        : `Proceed to Pay ${validAmount > 0 ? formatCurrency(validAmount, payLink.currency) : ''}`}
                    </span>
                    <ArrowRight className="w-4 h-4" aria-hidden="true" />
                  </button>
                </form>
              )}

              {/* Privacy & Security Footer */}
              <div className="pt-4 border-t border-slate-200/80 dark:border-violet-500/15 flex items-start gap-2.5 text-[11px] text-slate-500 dark:text-slate-400">
                <Lock className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" aria-hidden="true" />
                <p>
                  Merchant UPI ID &amp; phone number are protected server-side and never embedded in this QR code or
                  public portal. Final payment settlement requires authoritative provider confirmation.
                </p>
              </div>
            </div>
          </motion.div>
        )}
      </main>
    </div>
  );
}
