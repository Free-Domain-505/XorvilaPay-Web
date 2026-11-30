import React, { useCallback, useEffect, useState } from 'react';
import { Scale, ShieldCheck, X } from 'lucide-react';
import { apiRequest, formatCurrency, formatTimestamp } from '../services/apiClient';
import { EmptyState, PaymentStatusText, SkeletonRows } from '../components/StatusIndicator';
import type { PaymentRecord } from '../types/xorvila';

interface ReconciliationPageProps {
  syncRevision?: number;
}

export function ReconciliationPage({ syncRevision = 0 }: ReconciliationPageProps) {
  const [data, setData] = useState<{
    history: any[];
    unmatched_observations: any[];
    pending_review_payments: PaymentRecord[];
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Manual Review Modal state
  const [reviewPayment, setReviewPayment] = useState<PaymentRecord | null>(null);
  const [decision, setDecision] = useState<
    'MARK_VERIFYING' | 'KEEP_REVIEW_REQUIRED' | 'MARK_FAILED' | 'MANUAL_OVERRIDE_NOTE'
  >('MARK_VERIFYING');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const loadReconciliation = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await apiRequest<any>('/api/admin/reconciliation');
      setData(res);
      setError(null);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to load reconciliation queue');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadReconciliation(false);
  }, [loadReconciliation]);

  useEffect(() => {
    if (syncRevision > 0) {
      loadReconciliation(true);
    }
  }, [syncRevision, loadReconciliation]);

  const handleManualReview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reviewPayment) return;
    setSubmitting(true);
    setNotice(null);
    try {
      const res = await apiRequest('/api/admin/reconciliation/manual-review', {
        method: 'POST',
        body: {
          payment_id: reviewPayment.payment_id,
          decision,
          notes: notes.trim(),
        },
      });
      setNotice(`Manual review recorded for ${res.result.payment_id} -> ${res.result.status} (labelled as manual review, not bank settlement).`);
      setReviewPayment(null);
      setNotes('');
      await loadReconciliation();
    } catch (err: any) {
      setError(err?.message ?? 'Manual review failed');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSandboxProviderConfirm = async (payment: PaymentRecord) => {
    setNotice(null);
    try {
      await apiRequest(`/api/admin/payments/${encodeURIComponent(payment.payment_id)}/provider-settle`, {
        method: 'POST',
        body: {
          settlement_status: 'PAID',
          provider_reference: `NPCI-SBX-${Date.now().toString().slice(-8)}`,
        },
      });
      setNotice(`Authoritative sandbox provider confirmation settled ${payment.payment_id} to PAID.`);
      await loadReconciliation();
    } catch (err: any) {
      setError(err?.message ?? 'Authoritative confirmation failed');
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
          Payment Reconciliation
        </h2>
        <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
          Match observations against pending orders, flag discrepancies, and audit manual reviews separately from bank settlement
        </p>
      </div>

      {/* Mandatory Status Rules Bar */}
      <div className="glass-panel rounded-xl p-4 text-xs text-slate-700 dark:text-slate-300 flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="font-semibold text-slate-900 dark:text-white inline-flex items-center gap-1.5">
          <Scale className="w-3.5 h-3.5 text-violet-700 dark:text-violet-300" aria-hidden="true" />
          <span>Strict Status Rules:</span>
        </span>
        <span className="font-mono">Email = OBSERVED</span>
        <span aria-hidden="true">·</span>
        <span className="font-mono">Customer UTR = UNVERIFIED</span>
        <span aria-hidden="true">·</span>
        <span className="font-mono">QR = PENDING</span>
        <span aria-hidden="true">·</span>
        <span className="font-mono">Ambiguous = REVIEW_REQUIRED</span>
        <span aria-hidden="true">·</span>
        <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-400">
          Authoritative Provider = PAID
        </span>
      </div>

      {notice && (
        <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-900 dark:text-emerald-200">
          {notice}
        </div>
      )}
      {error && (
        <div role="alert" className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200">
          {error}
        </div>
      )}

      {/* Pending Review / Observed Orders */}
      <section className="glass-panel rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200/80 dark:border-violet-500/15">
          <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
            Payments Awaiting Review or Authoritative Settlement
          </h3>
        </div>
        {loading ? (
          <div className="p-6">
            <SkeletonRows rows={3} />
          </div>
        ) : !data?.pending_review_payments?.length ? (
          <EmptyState
            title="Reconciliation queue is clear"
            description="Payments marked OBSERVED, VERIFYING, or REVIEW_REQUIRED will appear here for authorised review."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200/80 dark:border-violet-500/15 text-xs text-slate-500 dark:text-slate-400">
                  <th className="py-3 px-5 font-medium">Payment / Order</th>
                  <th className="py-3 px-4 font-medium">Reference</th>
                  <th className="py-3 px-4 font-medium text-right">Amount</th>
                  <th className="py-3 px-4 font-medium">Status</th>
                  <th className="py-3 px-5 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/60 dark:divide-violet-500/10 text-xs">
                {data.pending_review_payments.map((p) => (
                  <tr key={p.payment_id} className="hover:bg-violet-500/5">
                    <td className="py-3 px-5">
                      <div className="font-mono font-semibold text-slate-900 dark:text-white">{p.payment_id}</div>
                      <div className="text-slate-500">{p.order_id}</div>
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-700 dark:text-slate-300">{p.transaction_ref}</td>
                    <td className="py-3 px-4 font-mono font-semibold text-right tabular-nums text-slate-900 dark:text-white">
                      {formatCurrency(p.amount, p.currency)}
                    </td>
                    <td className="py-3 px-4">
                      <PaymentStatusText status={p.status} />
                    </td>
                    <td className="py-3 px-5 text-right space-x-2 whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => {
                          setReviewPayment(p);
                          setDecision('MARK_VERIFYING');
                          setNotes('');
                        }}
                        className="px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        Manual Review
                      </button>
                      {p.environment === 'SANDBOX' && (
                        <button
                          type="button"
                          onClick={() => handleSandboxProviderConfirm(p)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg cursor-pointer"
                        >
                          <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>Simulate Provider PAID</span>
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Unmatched Observations */}
      <section className="glass-panel rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200/80 dark:border-violet-500/15">
          <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
            Unmatched Observations ({data?.unmatched_observations?.length ?? 0})
          </h3>
        </div>
        {!data?.unmatched_observations?.length ? (
          <p className="px-6 py-6 text-xs text-slate-500 dark:text-slate-400">
            No unmatched payment observations currently pending.
          </p>
        ) : (
          <div className="divide-y divide-slate-200/60 dark:divide-violet-500/10">
            {data.unmatched_observations.map((obs) => (
              <div key={obs.id} className="px-6 py-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div>
                  <p className="font-medium text-slate-900 dark:text-white">{obs.subject || obs.source}</p>
                  <p className="font-mono text-[11px] text-slate-500 mt-0.5">
                    Sender: {obs.sender_address || '—'} · Ref: {obs.extracted_reference || 'None'} · UTR: {obs.extracted_utr || 'None'}
                  </p>
                </div>
                <div className="text-right font-mono">
                  <p className="font-semibold text-slate-900 dark:text-white">
                    {obs.extracted_amount !== null ? formatCurrency(obs.extracted_amount, obs.extracted_currency) : '—'}
                  </p>
                  <p className="text-[11px] text-slate-500">{formatTimestamp(obs.created_at)}</p>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Reconciliation History */}
      <section className="glass-panel rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200/80 dark:border-violet-500/15">
          <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
            Reconciliation History
          </h3>
        </div>
        {loading ? (
          <div className="p-6">
            <SkeletonRows rows={4} />
          </div>
        ) : !data?.history?.length ? (
          <EmptyState
            title="No reconciliation history"
            description="Automated observation matches, discrepancies, and manual review records will appear here."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200/80 dark:border-violet-500/15 text-xs text-slate-500 dark:text-slate-400">
                  <th className="py-3 px-5 font-medium">Outcome</th>
                  <th className="py-3 px-4 font-medium">Payment</th>
                  <th className="py-3 px-4 font-medium">Checks</th>
                  <th className="py-3 px-4 font-medium">Notes</th>
                  <th className="py-3 px-5 font-medium">Timestamp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/60 dark:divide-violet-500/10 text-xs">
                {data.history.map((rec) => (
                  <tr key={rec.id} className="hover:bg-violet-500/5">
                    <td className="py-3 px-5 whitespace-nowrap">
                      <div className="font-mono font-semibold text-slate-900 dark:text-white">{rec.outcome}</div>
                      {rec.is_manual_override && (
                        <div className="font-mono text-[11px] text-amber-700 dark:text-amber-400">
                          Manual Override · {rec.reviewed_by_email}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-700 dark:text-slate-300 whitespace-nowrap">
                      {rec.ext_payment_id || 'Unmatched'}
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-600 dark:text-slate-400 whitespace-nowrap">
                      Amt: {rec.amount_matches === null ? '—' : rec.amount_matches ? 'OK' : 'DIFF'} · Ref:{' '}
                      {rec.reference_matches === null ? '—' : rec.reference_matches ? 'OK' : 'NO'} · Exp:{' '}
                      {rec.within_expiry_window === null ? '—' : rec.within_expiry_window ? 'OK' : 'LATE'}
                    </td>
                    <td className="py-3 px-4 text-slate-600 dark:text-slate-300 max-w-md">{rec.notes}</td>
                    <td className="py-3 px-5 font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {formatTimestamp(rec.created_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Authorised Manual Review Modal */}
      {reviewPayment && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Authorised manual review">
          <div className="fixed inset-0 bg-slate-950/60 backdrop-blur-xs" onClick={() => setReviewPayment(null)} />
          <form
            onSubmit={handleManualReview}
            className="relative w-full max-w-lg bg-white dark:bg-[#141224] border border-slate-200 dark:border-violet-500/20 rounded-2xl p-6 z-10 shadow-2xl space-y-4"
          >
            <div className="flex items-start justify-between">
              <div>
                <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Authorised Manual Review
                </h3>
                <p className="font-mono text-xs text-slate-500 mt-0.5">
                  {reviewPayment.payment_id} · {formatCurrency(reviewPayment.amount, reviewPayment.currency)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReviewPayment(null)}
                aria-label="Close modal"
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-lg p-3">
              Manual review actions are recorded separately as audited manual overrides and never falsely claim bank
              settlement or transition a payment directly to PAID.
            </p>

            <div>
              <label htmlFor="review-decision" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Review Decision
              </label>
              <select
                id="review-decision"
                value={decision}
                onChange={(e) => setDecision(e.target.value as any)}
                className="w-full px-3 py-2 text-sm rounded-lg bg-white dark:bg-[#19162E] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              >
                <option value="MARK_VERIFYING">Move to VERIFYING (Awaiting Provider Check)</option>
                <option value="KEEP_REVIEW_REQUIRED">Keep as REVIEW_REQUIRED</option>
                <option value="MARK_FAILED">Mark as FAILED</option>
                <option value="MANUAL_OVERRIDE_NOTE">Record Manual Audit Note Only</option>
              </select>
            </div>

            <div>
              <label htmlFor="review-notes" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Audit Justification (Required)
              </label>
              <textarea
                id="review-notes"
                required
                minLength={5}
                rows={3}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Explain why this manual decision is being recorded…"
                className="w-full px-3 py-2 text-sm rounded-lg bg-white dark:bg-[#19162E] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setReviewPayment(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 disabled:opacity-60 rounded-lg cursor-pointer"
              >
                {submitting ? 'Recording…' : 'Record Audited Review'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
