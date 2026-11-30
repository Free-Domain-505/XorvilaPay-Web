import React, { useCallback, useEffect, useState } from 'react';
import { Download, Search, ExternalLink, X, ShieldCheck, ArrowUpDown } from 'lucide-react';
import { apiRequest, downloadCsvExport, formatCurrency, formatTimestamp } from '../services/apiClient';
import { EmptyState, PaymentStatusText, SkeletonRows } from '../components/StatusIndicator';
import type { PaymentRecord, PaymentStatus } from '../types/xorvila';

const STATUS_OPTIONS: Array<'ALL' | PaymentStatus> = [
  'ALL',
  'CREATED',
  'PENDING',
  'PROCESSING',
  'OBSERVED',
  'PAYMENT_DETECTED',
  'VERIFYING',
  'PAID',
  'REFUNDED',
  'REVIEW_REQUIRED',
  'MANUAL_REVIEW',
  'FAILED',
  'EXPIRED',
  'CANCELLED',
];

interface TransactionsPageProps {
  syncRevision?: number;
  onOpenCheckout: (paymentId: string) => void;
}

export function TransactionsPage({ syncRevision = 0, onOpenCheckout }: TransactionsPageProps) {
  const [transactions, setTransactions] = useState<PaymentRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Filters
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | PaymentStatus>('ALL');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [minAmount, setMinAmount] = useState('');
  const [maxAmount, setMaxAmount] = useState('');
  const [sortBy, setSortBy] = useState<'created_at' | 'amount' | 'status'>('created_at');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  // Detail Drawer
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailData, setDetailData] = useState<any | null>(null);
  const [settling, setSettling] = useState(false);
  const [refundReason, setRefundReason] = useState('Customer requested refund');
  const [refunding, setRefunding] = useState(false);
  const [detailNotice, setDetailNotice] = useState<string | null>(null);

  const loadTransactions = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (search.trim()) qs.set('search', search.trim());
      if (statusFilter !== 'ALL') qs.set('status', statusFilter);
      if (dateFrom) qs.set('dateFrom', dateFrom);
      if (dateTo) qs.set('dateTo', dateTo);
      if (minAmount) qs.set('minAmount', minAmount);
      if (maxAmount) qs.set('maxAmount', maxAmount);
      qs.set('sortBy', sortBy);
      qs.set('sortDir', sortDir);

      const res = await apiRequest<{ transactions: PaymentRecord[] }>(`/api/admin/transactions?${qs.toString()}`);
      setTransactions(res.transactions);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to load transactions');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [search, statusFilter, dateFrom, dateTo, minAmount, maxAmount, sortBy, sortDir]);

  useEffect(() => {
    loadTransactions(false);
  }, [loadTransactions]);

  useEffect(() => {
    if (syncRevision > 0) {
      loadTransactions(true);
    }
  }, [syncRevision, loadTransactions]);

  const openDetail = async (paymentId: string) => {
    setSelectedId(paymentId);
    setDetailLoading(true);
    setDetailNotice(null);
    try {
      const res = await apiRequest(`/api/admin/transactions/${encodeURIComponent(paymentId)}`);
      setDetailData(res);
    } catch (err: any) {
      setDetailNotice(err?.message ?? 'Failed to load details');
    } finally {
      setDetailLoading(false);
    }
  };

  const handleSandboxProviderSettle = async (paymentId: string, settlementStatus: 'PAID' | 'FAILED') => {
    setSettling(true);
    setDetailNotice(null);
    try {
      await apiRequest(`/api/admin/payments/${encodeURIComponent(paymentId)}/provider-settle`, {
        method: 'POST',
        body: {
          settlement_status: settlementStatus,
          provider_reference: `NPCI-SBX-${Date.now().toString().slice(-8)}`,
        },
      });
      setDetailNotice(`Authoritative sandbox provider confirmation applied (${settlementStatus}).`);
      await Promise.all([openDetail(paymentId), loadTransactions()]);
    } catch (err: any) {
      setDetailNotice(err?.message ?? 'Failed to apply settlement');
    } finally {
      setSettling(false);
    }
  };

  const handleSandboxFundVerify = async (orderId: string, paymentId: string) => {
    setSettling(true);
    setDetailNotice(null);
    try {
      await apiRequest(`/api/admin/funds/${encodeURIComponent(orderId)}/sandbox-verify`, {
        method: 'POST',
        body: {},
      });
      setDetailNotice(`Sandbox fund order ${orderId} verified via UTR matching and wallet credited.`);
      await Promise.all([openDetail(paymentId), loadTransactions()]);
    } catch (err: any) {
      setDetailNotice(err?.message ?? 'Sandbox UTR verification failed');
    } finally {
      setSettling(false);
    }
  };

  const handleFundRefund = async (orderId: string, paymentId: string) => {
    if (!refundReason.trim() || refundReason.trim().length < 3) {
      setDetailNotice('Please enter a refund reason (at least 3 characters).');
      return;
    }
    setRefunding(true);
    setDetailNotice(null);
    try {
      await apiRequest(`/api/admin/funds/${encodeURIComponent(orderId)}/refund`, {
        method: 'POST',
        body: { reason: refundReason.trim() },
      });
      setDetailNotice(`Fund order ${orderId} refunded and wallet debited atomically.`);
      await Promise.all([openDetail(paymentId), loadTransactions()]);
    } catch (err: any) {
      setDetailNotice(err?.message ?? 'Refund failed');
    } finally {
      setRefunding(false);
    }
  };

  const toggleSort = (col: 'created_at' | 'amount' | 'status') => {
    if (sortBy === col) {
      setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortBy(col);
      setSortDir('desc');
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
            Transaction Management
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
            Search, filter, audit, and export every payment intent and settlement history
          </p>
        </div>
        <button
          type="button"
          onClick={() => downloadCsvExport('/api/admin/transactions/export', 'xorvila-pay-transactions.csv')}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-lg transition-colors self-start sm:self-auto cursor-pointer"
        >
          <Download className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Export CSV</span>
        </button>
      </div>

      {/* Filter Bar */}
      <section className="glass-panel rounded-xl p-4 space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
          <div className="md:col-span-4 relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
            <input
              type="search"
              aria-label="Search by UTR, Gateway Txn ID, Order ID, or Payment ID"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search UTR, Gateway ID, Order ID, Payment ID…"
              className="w-full pl-9 pr-3 py-2 text-sm rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-violet-600"
            />
          </div>
          <div className="md:col-span-2">
            <input
              type="date"
              aria-label="Filter from date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className="w-full px-3 py-2 text-xs rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
            />
          </div>
          <div className="md:col-span-2">
            <input
              type="date"
              aria-label="Filter to date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="w-full px-3 py-2 text-xs rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
            />
          </div>
          <div className="md:col-span-2">
            <input
              type="number"
              aria-label="Minimum amount"
              value={minAmount}
              onChange={(e) => setMinAmount(e.target.value)}
              placeholder="Min ₹"
              className="w-full px-3 py-2 text-xs font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
            />
          </div>
          <div className="md:col-span-2">
            <input
              type="number"
              aria-label="Maximum amount"
              value={maxAmount}
              onChange={(e) => setMaxAmount(e.target.value)}
              placeholder="Max ₹"
              className="w-full px-3 py-2 text-xs font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
            />
          </div>
        </div>

        {/* Status Segmented Filter */}
        <div className="flex flex-wrap items-center gap-1.5">
          {STATUS_OPTIONS.map((st) => (
            <button
              key={st}
              type="button"
              onClick={() => setStatusFilter(st)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                statusFilter === st
                  ? 'bg-violet-700 text-white'
                  : 'bg-slate-100 dark:bg-[#19162E] text-slate-700 dark:text-slate-300 hover:bg-violet-500/15'
              }`}
            >
              {st === 'ALL' ? 'All Statuses' : st.replace('_', ' ')}
            </button>
          ))}
        </div>
      </section>

      {error && (
        <div role="alert" className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-sm text-rose-800 dark:text-rose-200">
          {error}
        </div>
      )}

      {/* Transactions Table */}
      <section className="glass-panel rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-6">
            <SkeletonRows rows={6} />
          </div>
        ) : transactions.length === 0 ? (
          <EmptyState
            title="No matching transactions"
            description="Adjust your search query, status filter, date range, or amount bounds to view matching payment intents."
            actionLabel="Reset Filters"
            onAction={() => {
              setSearch('');
              setStatusFilter('ALL');
              setDateFrom('');
              setDateTo('');
              setMinAmount('');
              setMaxAmount('');
            }}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200/80 dark:border-violet-500/15 text-xs text-slate-500 dark:text-slate-400">
                  <th className="py-3 px-5 font-medium">Payment ID</th>
                  <th className="py-3 px-4 font-medium">Order / Ref</th>
                  <th className="py-3 px-4 font-medium">Bank UTR / Gateway</th>
                  <th className="py-3 px-4 font-medium text-right">
                    <button
                      type="button"
                      onClick={() => toggleSort('amount')}
                      className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                    >
                      <span>Amount</span>
                      <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                    </button>
                  </th>
                  <th className="py-3 px-4 font-medium">
                    <button
                      type="button"
                      onClick={() => toggleSort('status')}
                      className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                    >
                      <span>Status</span>
                      <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                    </button>
                  </th>
                  <th className="py-3 px-4 font-medium">Environment</th>
                  <th className="py-3 px-4 font-medium">
                    <button
                      type="button"
                      onClick={() => toggleSort('created_at')}
                      className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                    >
                      <span>Created</span>
                      <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                    </button>
                  </th>
                  <th className="py-3 px-5 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/60 dark:divide-violet-500/10 text-sm">
                {transactions.map((tx) => (
                  <tr
                    key={tx.payment_id}
                    className="hover:bg-violet-500/5 dark:hover:bg-violet-500/10 transition-colors"
                  >
                    <td className="py-3 px-5 font-mono text-xs font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                      {tx.payment_id}
                    </td>
                    <td className="py-3 px-4">
                      <div className="text-xs font-medium text-slate-900 dark:text-slate-100">{tx.order_id}</div>
                      <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">{tx.transaction_ref}</div>
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-700 dark:text-slate-300">
                      <div>{tx.bank_utr || tx.provider_reference || '—'}</div>
                      {tx.gateway_txn_id && (
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">{tx.gateway_txn_id}</div>
                      )}
                    </td>
                    <td className="py-3 px-4 font-mono text-xs font-semibold tabular-nums text-right text-slate-900 dark:text-slate-100 whitespace-nowrap">
                      {formatCurrency(tx.amount, tx.currency)}
                    </td>
                    <td className="py-3 px-4">
                      <PaymentStatusText status={tx.status} />
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-600 dark:text-slate-400">
                      {tx.environment}
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap">
                      {formatTimestamp(tx.created_at)}
                    </td>
                    <td className="py-3 px-5 text-right whitespace-nowrap space-x-3">
                      <button
                        type="button"
                        onClick={() => openDetail(tx.payment_id)}
                        className="text-xs font-semibold text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
                      >
                        Inspect
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenCheckout(tx.payment_id)}
                        className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                      >
                        <span>Checkout</span>
                        <ExternalLink className="w-3 h-3" aria-hidden="true" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Slide-Over Transaction Detail Drawer */}
      {selectedId && (
        <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label="Transaction details">
          <div
            className="fixed inset-0 bg-slate-950/50 backdrop-blur-xs"
            onClick={() => setSelectedId(null)}
            aria-hidden="true"
          />
          <div className="relative w-full max-w-2xl bg-white dark:bg-[#110F21] border-l border-slate-200 dark:border-violet-500/20 h-full overflow-y-auto p-6 z-10 shadow-2xl">
            <div className="flex items-start justify-between gap-4 pb-4 border-b border-slate-200 dark:border-violet-500/15">
              <div>
                <p className="text-xs text-slate-500 dark:text-slate-400">Transaction Detail</p>
                <h3 className="font-mono text-base font-bold text-slate-900 dark:text-white mt-0.5">
                  {selectedId}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedId(null)}
                aria-label="Close transaction detail"
                className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {detailLoading || !detailData ? (
              <div className="mt-6">
                <SkeletonRows rows={6} />
              </div>
            ) : (
              <div className="mt-5 space-y-6">
                {detailNotice && (
                  <div className="p-3 rounded-lg bg-violet-50 dark:bg-violet-950/50 border border-violet-200 dark:border-violet-800 text-xs text-violet-900 dark:text-violet-200">
                    {detailNotice}
                  </div>
                )}

                <dl className="grid grid-cols-2 gap-4 text-sm">
                  <div>
                    <dt className="text-xs text-slate-500 dark:text-slate-400">Amount</dt>
                    <dd className="mt-1 font-mono font-bold text-lg text-slate-900 dark:text-white">
                      {formatCurrency(detailData.transaction.amount, detailData.transaction.currency)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-slate-500 dark:text-slate-400">Status</dt>
                    <dd className="mt-1.5">
                      <PaymentStatusText status={detailData.transaction.status} />
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-slate-500 dark:text-slate-400">Order ID</dt>
                    <dd className="mt-1 font-mono text-xs text-slate-900 dark:text-slate-100">
                      {detailData.transaction.order_id}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-slate-500 dark:text-slate-400">Transaction Reference</dt>
                    <dd className="mt-1 font-mono text-xs text-slate-900 dark:text-slate-100">
                      {detailData.transaction.transaction_ref}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-slate-500 dark:text-slate-400">Environment</dt>
                    <dd className="mt-1 font-mono text-xs text-amber-700 dark:text-amber-300">
                      {detailData.transaction.environment}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-slate-500 dark:text-slate-400">Provider Reference</dt>
                    <dd className="mt-1 font-mono text-xs text-slate-900 dark:text-slate-100">
                      {detailData.transaction.provider_reference || 'Awaiting provider settlement'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-slate-500 dark:text-slate-400">Created At</dt>
                    <dd className="mt-1 font-mono text-xs text-slate-700 dark:text-slate-300">
                      {formatTimestamp(detailData.transaction.created_at)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-slate-500 dark:text-slate-400">Expires At</dt>
                    <dd className="mt-1 font-mono text-xs text-slate-700 dark:text-slate-300">
                      {formatTimestamp(detailData.transaction.expires_at)}
                    </dd>
                  </div>
                </dl>

                {detailData.transaction.unverified_customer_utr && (
                  <div className="p-3.5 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs">
                    <p className="font-semibold text-amber-900 dark:text-amber-200">
                      Customer-Provided UTR (UNVERIFIED):{' '}
                      <span className="font-mono">{detailData.transaction.unverified_customer_utr}</span>
                    </p>
                    <p className="mt-1 text-amber-800 dark:text-amber-300">
                      Stored strictly for lookup; does not prove payment.
                    </p>
                  </div>
                )}

                {/* Sandbox Authoritative Provider Settlement Simulator */}
                {detailData.transaction.environment === 'SANDBOX' && detailData.transaction.status !== 'PAID' && detailData.transaction.status !== 'REFUNDED' && (
                  <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#19162E] border border-slate-200 dark:border-violet-500/20 space-y-3">
                    <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-white">
                      <ShieldCheck className="w-4 h-4 text-violet-700 dark:text-violet-300" aria-hidden="true" />
                      <span>Sandbox Authoritative Provider Webhook Simulator</span>
                    </div>
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      Simulates a signed bank/provider settlement event in SANDBOX mode. This is the only path that
                      transitions a payment to PAID.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {String(detailData.transaction.order_id).startsWith('XVP-') ? (
                        <button
                          type="button"
                          disabled={settling}
                          onClick={() => handleSandboxFundVerify(detailData.transaction.order_id, detailData.transaction.payment_id)}
                          className="px-3.5 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg cursor-pointer"
                        >
                          Verify Sandbox UTR &amp; Credit Wallet
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={settling}
                          onClick={() => handleSandboxProviderSettle(detailData.transaction.payment_id, 'PAID')}
                          className="px-3.5 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg cursor-pointer"
                        >
                          Simulate Authoritative PAID
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={settling}
                        onClick={() => handleSandboxProviderSettle(detailData.transaction.payment_id, 'FAILED')}
                        className="px-3.5 py-2 text-xs font-semibold text-rose-700 dark:text-rose-300 border border-rose-300 dark:border-rose-800 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg cursor-pointer"
                      >
                        Simulate Provider FAILED
                      </button>
                    </div>
                  </div>
                )}

                {/* Fund Order Refund Control (PAID XVP-* Orders) */}
                {String(detailData.transaction.order_id).startsWith('XVP-') && detailData.transaction.status === 'PAID' && (
                  <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#19162E] border border-slate-200 dark:border-violet-500/20 space-y-2.5">
                    <p className="text-xs font-semibold text-slate-900 dark:text-white">
                      Issue Wallet Refund for {detailData.transaction.order_id}
                    </p>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        aria-label="Refund reason"
                        value={refundReason}
                        onChange={(e) => setRefundReason(e.target.value)}
                        placeholder="Refund reason…"
                        className="flex-1 px-3 py-2 text-xs rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                      />
                      <button
                        type="button"
                        disabled={refunding}
                        onClick={() => handleFundRefund(detailData.transaction.order_id, detailData.transaction.payment_id)}
                        className="px-3.5 py-2 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-60 rounded-lg whitespace-nowrap cursor-pointer"
                      >
                        {refunding ? 'Refunding…' : 'Issue Refund'}
                      </button>
                    </div>
                  </div>
                )}

                {/* Associated Observations */}
                <div>
                  <h4 className="font-display text-sm font-semibold text-slate-900 dark:text-white mb-2">
                    Associated Observations ({detailData.observations.length})
                  </h4>
                  {detailData.observations.length === 0 ? (
                    <p className="text-xs text-slate-500 dark:text-slate-400">No email or provider observations recorded.</p>
                  ) : (
                    <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg">
                      {detailData.observations.map((o: any) => (
                        <div key={o.id} className="p-3 text-xs space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">{o.source}</span>
                            <span className="font-mono text-violet-700 dark:text-violet-300">{o.verification_status}</span>
                          </div>
                          <p className="text-slate-600 dark:text-slate-400">{o.subject || 'Observation record'}</p>
                          <p className="font-mono text-[11px] text-slate-500">
                            Amount: {o.extracted_amount ?? '—'} · UTR: {o.extracted_utr ?? '—'} · {formatTimestamp(o.created_at)}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Reconciliation History */}
                <div>
                  <h4 className="font-display text-sm font-semibold text-slate-900 dark:text-white mb-2">
                    Reconciliation History ({detailData.reconciliations.length})
                  </h4>
                  {detailData.reconciliations.length === 0 ? (
                    <p className="text-xs text-slate-500 dark:text-slate-400">No reconciliation entries yet.</p>
                  ) : (
                    <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg">
                      {detailData.reconciliations.map((r: any) => (
                        <div key={r.id} className="p-3 text-xs space-y-1">
                          <div className="flex items-center justify-between">
                            <span className="font-mono font-semibold text-slate-900 dark:text-white">{r.outcome}</span>
                            <span className="font-mono text-[11px] text-slate-500">{formatTimestamp(r.created_at)}</span>
                          </div>
                          <p className="text-slate-600 dark:text-slate-300">{r.notes}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Webhook Delivery History */}
                <div>
                  <h4 className="font-display text-sm font-semibold text-slate-900 dark:text-white mb-2">
                    Webhook Deliveries ({detailData.webhook_events.length})
                  </h4>
                  {detailData.webhook_events.length === 0 ? (
                    <p className="text-xs text-slate-500 dark:text-slate-400">No webhooks dispatched for this payment.</p>
                  ) : (
                    <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg">
                      {detailData.webhook_events.map((w: any) => (
                        <div key={w.id} className="p-3 text-xs flex items-center justify-between gap-2">
                          <div>
                            <p className="font-mono font-semibold text-slate-900 dark:text-white">{w.event_type}</p>
                            <p className="font-mono text-[11px] text-slate-500">{w.event_id}</p>
                          </div>
                          <div className="text-right font-mono text-[11px]">
                            <p className={w.status === 'DELIVERED' ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-amber-600'}>
                              {w.status} {w.last_http_status ? `(${w.last_http_status})` : ''}
                            </p>
                            <p className="text-slate-500">{w.last_response_ms ? `${w.last_response_ms}ms` : ''}</p>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
