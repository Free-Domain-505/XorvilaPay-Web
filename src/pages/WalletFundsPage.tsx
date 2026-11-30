import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  Copy,
  Download,
  ExternalLink,
  QrCode,
  Receipt,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Wallet,
  X,
  AlertTriangle,
} from 'lucide-react';
import {
  apiRequest,
  formatCurrency,
  formatTimestamp,
  getMemorySessionToken,
} from '../services/apiClient';
import { EmptyState, PaymentStatusText, SkeletonCard, SkeletonRows } from '../components/StatusIndicator';
import type {
  AdminUser,
  FundRequestRecord,
  FundStatusDetailResponse,
  WalletBalanceSummary,
  WalletLedgerEntry,
} from '../types/xorvila';

interface WalletFundsPageProps {
  currentUser: AdminUser;
  syncRevision?: number;
  environment: 'SANDBOX' | 'LIVE';
}

const PRESET_AMOUNTS = [100, 500, 1000, 2000];

function formatCountdown(expiresAtIso: string, nowMs: number): { label: string; expired: boolean } {
  const diff = new Date(expiresAtIso).getTime() - nowMs;
  if (!Number.isFinite(diff) || diff <= 0) {
    return { label: '00:00', expired: true };
  }
  const totalSec = Math.floor(diff / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return {
    label: `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`,
    expired: false,
  };
}

export function WalletFundsPage({
  currentUser,
  syncRevision = 0,
  environment,
}: WalletFundsPageProps) {
  const [wallet, setWallet] = useState<WalletBalanceSummary | null>(null);
  const [ledger, setLedger] = useState<WalletLedgerEntry[]>([]);
  const [history, setHistory] = useState<FundRequestRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Add Funds Form
  const [amountInput, setAmountInput] = useState('100');
  const [descriptionInput, setDescriptionInput] = useState('Add Funds to Xorvila Pay');
  const [creating, setCreating] = useState(false);

  // Active Payment Order Flow
  const [activeOrderId, setActiveOrderId] = useState<string | null>(null);
  const [orderDetail, setOrderDetail] = useState<FundStatusDetailResponse | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Sandbox Test Verification (Admin only in SANDBOX)
  const [sandboxUtrInput, setSandboxUtrInput] = useState('');
  const [sandboxVerifying, setSandboxVerifying] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  // History Tabs & Receipt Modal
  const [historyTab, setHistoryTab] = useState<'requests' | 'ledger'>('requests');
  const [receiptDetail, setReceiptDetail] = useState<FundStatusDetailResponse | null>(null);
  const [receiptLoading, setReceiptLoading] = useState(false);

  const isAdmin = currentUser.role === 'SUPER_ADMIN' || currentUser.role === 'ADMIN';
  const sseAbortRef = useRef<AbortController | null>(null);

  const loadWalletAndHistory = useCallback(async (silent = false) => {
    if (silent) setRefreshing(true);
    else setLoading(true);
    try {
      const [balRes, histRes] = await Promise.all([
        apiRequest<{ wallet: WalletBalanceSummary; ledger: WalletLedgerEntry[] }>('/api/wallet/balance'),
        apiRequest<{ history: FundRequestRecord[] }>('/api/funds/history'),
      ]);
      setWallet(balRes.wallet);
      setLedger(balRes.ledger ?? []);
      setHistory(histRes.history ?? []);
      setError(null);
    } catch (err: any) {
      setError(err?.message ?? 'Unable to load wallet balance and fund history');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadWalletAndHistory(false);
  }, [loadWalletAndHistory]);

  useEffect(() => {
    if (syncRevision > 0) {
      loadWalletAndHistory(true);
    }
  }, [syncRevision, loadWalletAndHistory]);

  // Countdown clock every 1s while an order is active
  useEffect(() => {
    if (!activeOrderId) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activeOrderId]);

  const fetchOrderStatus = useCallback(async (orderId: string) => {
    try {
      const detail = await apiRequest<FundStatusDetailResponse & { success: boolean }>(
        `/api/funds/status/${encodeURIComponent(orderId)}`
      );
      setOrderDetail(detail);
      if (detail.fundRequest.status === 'PAID') {
        void loadWalletAndHistory(true);
      }
    } catch {
      // handled gracefully by SSE / retry
    }
  }, [loadWalletAndHistory]);

  // Real-time SSE + 3-second polling fallback for active order
  useEffect(() => {
    if (!activeOrderId) return;
    let cancelled = false;
    void fetchOrderStatus(activeOrderId);

    const openOrderSse = async () => {
      sseAbortRef.current?.abort();
      const ctrl = new AbortController();
      sseAbortRef.current = ctrl;
      const token = getMemorySessionToken();
      try {
        const res = await fetch(`/api/funds/stream/${encodeURIComponent(activeOrderId)}`, {
          method: 'GET',
          credentials: 'include',
          headers: {
            Accept: 'text/event-stream',
            'Cache-Control': 'no-cache',
            'X-Requested-With': 'Xorvila-Admin',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) {
          setSseConnected(false);
          return;
        }
        setSseConnected(true);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let currentEvent = 'message';
        let dataLines: string[] = [];

        while (!cancelled) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (line === '') {
              if (currentEvent === 'fund_status' && dataLines.length > 0) {
                try {
                  const parsed = JSON.parse(dataLines.join('\n')) as FundStatusDetailResponse;
                  setOrderDetail(parsed);
                  if (parsed.fundRequest?.status === 'PAID') {
                    void loadWalletAndHistory(true);
                  }
                } catch {
                  // ignore malformed frame
                }
              }
              currentEvent = 'message';
              dataLines = [];
            } else if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
        }
      } catch {
        // aborted or disconnected
      } finally {
        if (!cancelled) setSseConnected(false);
      }
    };

    void openOrderSse();

    const pollTimer = setInterval(() => {
      void fetchOrderStatus(activeOrderId);
    }, 3000);

    return () => {
      cancelled = true;
      sseAbortRef.current?.abort();
      clearInterval(pollTimer);
    };
  }, [activeOrderId, fetchOrderStatus, loadWalletAndHistory]);

  const handleCreateFundRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    const numericAmount = Number(amountInput);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      setError('Enter a valid amount greater than ₹0.');
      return;
    }

    setCreating(true);
    setError(null);
    setActionNotice(null);
    try {
      const idempotencyKey = `web_${currentUser.id}_${numericAmount.toFixed(2)}_${Date.now()}`;
      const res = await apiRequest<{
        fund_request: FundRequestRecord;
      }>('/api/funds/create', {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey },
        body: {
          amount: numericAmount,
          currency: wallet?.currency || 'INR',
          description: descriptionInput.trim() || 'Add Funds to Xorvila Pay',
        },
      });
      setActiveOrderId(res.fund_request.order_id);
      await Promise.all([
        fetchOrderStatus(res.fund_request.order_id),
        loadWalletAndHistory(true),
      ]);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to generate Dynamic UPI QR');
    } finally {
      setCreating(false);
    }
  };

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // clipboard blocked
    }
  };

  const handleSandboxVerify = async () => {
    if (!activeOrderId) return;
    setSandboxVerifying(true);
    setActionNotice(null);
    try {
      const customUtr = sandboxUtrInput.trim() || undefined;
      await apiRequest(`/api/admin/funds/${encodeURIComponent(activeOrderId)}/sandbox-verify`, {
        method: 'POST',
        body: customUtr ? { bank_utr: customUtr } : {},
      });
      setActionNotice('Sandbox provider UTR verified. Wallet credited atomically.');
      setSandboxUtrInput('');
      await Promise.all([fetchOrderStatus(activeOrderId), loadWalletAndHistory(true)]);
    } catch (err: any) {
      setActionNotice(err?.message ?? 'Sandbox verification failed');
    } finally {
      setSandboxVerifying(false);
    }
  };

  const openReceiptModal = async (orderId: string) => {
    setReceiptLoading(true);
    try {
      const res = await apiRequest<FundStatusDetailResponse & { success: boolean }>(
        `/api/funds/status/${encodeURIComponent(orderId)}`
      );
      setReceiptDetail(res);
    } catch (err: any) {
      setError(err?.message ?? 'Unable to load transaction receipt');
    } finally {
      setReceiptLoading(false);
    }
  };

  const activeFund = orderDetail?.fundRequest ?? null;
  const activeQr = orderDetail?.qr ?? null;
  const isWaiting = Boolean(
    activeFund && ['CREATED', 'PENDING', 'PROCESSING', 'PAYMENT_DETECTED', 'VERIFYING'].includes(activeFund.status)
  );
  const isPaid = activeFund?.status === 'PAID';
  const countdown = useMemo(
    () => (activeFund ? formatCountdown(activeFund.expires_at, nowMs) : { label: '00:00', expired: false }),
    [activeFund, nowMs]
  );

  const upiUri =
    activeQr?.payload && activeQr.payload.startsWith('upi://pay?')
      ? activeQr.payload
      : null;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Add Funds &amp; Automatic UPI Wallet
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
            Scan and pay via any UPI app with zero payment notes, zero manual UTR entry, and automatic verification.
          </p>
        </div>
        <button
          type="button"
          onClick={() => loadWalletAndHistory(true)}
          disabled={refreshing}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#17142B] border border-slate-200 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap self-start sm:self-auto cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>Sync Wallet</span>
        </button>
      </div>

      {/* Wallet KPI Strip */}
      {loading && !wallet ? (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <SkeletonCard />
          <SkeletonCard />
          <SkeletonCard />
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="glass-panel rounded-2xl p-5">
            <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
              <span>Available Wallet Balance</span>
              <Wallet className="w-4 h-4 text-violet-700 dark:text-violet-400" aria-hidden="true" />
            </div>
            <p className="mt-2 font-mono text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
              {formatCurrency(wallet?.available_balance ?? 0, wallet?.currency || 'INR')}
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Updated {formatTimestamp(wallet?.updated_at)}
            </p>
          </div>

          <div className="glass-panel rounded-2xl p-5">
            <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
              <span>Pending Add-Funds</span>
              <Clock className="w-4 h-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            </div>
            <p className="mt-2 font-mono text-2xl font-bold tabular-nums text-amber-700 dark:text-amber-300">
              {formatCurrency(wallet?.pending_balance ?? 0, wallet?.currency || 'INR')}
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Awaiting bank UTR confirmation
            </p>
          </div>

          <div className="glass-panel rounded-2xl p-5">
            <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
              <span>Total Credited Lifetime</span>
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            </div>
            <p className="mt-2 font-mono text-2xl font-bold tabular-nums text-emerald-700 dark:text-emerald-400">
              {formatCurrency(wallet?.total_credited ?? 0, wallet?.currency || 'INR')}
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Verified atomic ledger settlements
            </p>
          </div>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200 flex items-center justify-between gap-3"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="text-xs font-semibold underline cursor-pointer shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Interactive Add Funds Flow */}
      {!activeFund ? (
        <section className="glass-panel rounded-2xl p-6 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <form onSubmit={handleCreateFundRequest} className="lg:col-span-6 space-y-5">
            <div>
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Add Funds via Dynamic UPI QR
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-1">
                Enter the exact amount you want to add. Xorvila Pay generates a single-use order QR with automatic verification.
              </p>
            </div>

            <div>
              <label
                htmlFor="fund-amount"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5"
              >
                Amount (INR)
              </label>
              <div className="relative">
                <span className="absolute left-3.5 top-1/2 -translate-y-1/2 font-mono text-base font-bold text-slate-500">
                  ₹
                </span>
                <input
                  id="fund-amount"
                  type="number"
                  step="0.01"
                  min="1"
                  required
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value)}
                  className="w-full pl-9 pr-4 py-3 font-mono text-lg font-bold tabular-nums rounded-xl bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-violet-600"
                />
              </div>
              <div className="mt-2.5 flex flex-wrap gap-2">
                {PRESET_AMOUNTS.map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => setAmountInput(String(amt))}
                    className={`px-3 py-1.5 text-xs font-mono font-semibold rounded-lg border transition-colors cursor-pointer ${
                      Number(amountInput) === amt
                        ? 'bg-violet-700 text-white border-violet-700'
                        : 'bg-white dark:bg-[#17142B] text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:border-violet-400'
                    }`}
                  >
                    + ₹{amt.toLocaleString('en-IN')}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label
                htmlFor="fund-desc"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
              >
                Order Note (Internal)
              </label>
              <input
                id="fund-desc"
                type="text"
                maxLength={80}
                value={descriptionInput}
                onChange={(e) => setDescriptionInput(e.target.value)}
                className="w-full px-3.5 py-2.5 text-xs rounded-xl bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <button
              type="submit"
              disabled={creating}
              className="w-full inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-white bg-violet-700 hover:bg-violet-800 disabled:opacity-60 rounded-xl shadow-xs shadow-violet-700/20 transition-colors cursor-pointer"
            >
              <QrCode className="w-4 h-4" aria-hidden="true" />
              <span>{creating ? 'Generating Dynamic QR…' : 'Generate UPI QR & Continue'}</span>
            </button>
          </form>

          <div className="lg:col-span-6 space-y-4 pt-2 lg:pt-0 lg:pl-6 lg:border-l border-slate-200/80 dark:border-violet-500/15">
            <h4 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
              Automatic Verification Workflow
            </h4>
            <ol className="space-y-3 text-xs text-slate-600 dark:text-slate-300">
              <li className="flex items-start gap-2.5">
                <span className="font-mono font-bold text-violet-700 dark:text-violet-300 shrink-0">01.</span>
                <span>
                  Backend generates a unique Order ID (<span className="font-mono">XVP-…</span>), internal Request ID,
                  and dynamic UPI QR code locked to the exact amount.
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="font-mono font-bold text-violet-700 dark:text-violet-300 shrink-0">02.</span>
                <span>
                  Scan with Google Pay, PhonePe, Paytm, BHIM, or FamApp and complete payment normally —{' '}
                  <strong className="text-slate-900 dark:text-white">
                    no payment note, reference entry, or screenshot required
                  </strong>.
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="font-mono font-bold text-violet-700 dark:text-violet-300 shrink-0">03.</span>
                <span>
                  FamApp notification email + authoritative UTR verification match the transaction automatically and
                  credit your wallet atomically with duplicate-UTR protection.
                </span>
              </li>
            </ol>
          </div>
        </section>
      ) : isPaid ? (
        /* Screen 3: Payment Success Screen */
        <section className="glass-panel rounded-2xl p-6 space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-5 border-b border-slate-200/80 dark:border-violet-500/15">
            <div className="flex items-start gap-3">
              <div className="w-11 h-11 rounded-xl bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0">
                <CheckCircle2 className="w-6 h-6" aria-hidden="true" />
              </div>
              <div>
                <h3 className="font-display text-lg font-bold text-slate-900 dark:text-white">
                  Funds Credited Automatically
                </h3>
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                  Verified via bank UTR matching and recorded atomically to your wallet ledger.
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setReceiptDetail(orderDetail)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Receipt className="w-3.5 h-3.5" aria-hidden="true" />
                <span>View Receipt</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveOrderId(null);
                  setOrderDetail(null);
                  setActionNotice(null);
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-xl cursor-pointer"
              >
                <span>Add More Funds</span>
              </button>
            </div>
          </div>

          <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 text-xs">
            <div>
              <dt className="text-slate-500 dark:text-slate-400">Amount Received</dt>
              <dd className="mt-1 font-mono text-base font-bold tabular-nums text-emerald-700 dark:text-emerald-400">
                {formatCurrency(activeFund.amount, activeFund.currency)}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500 dark:text-slate-400">Order ID</dt>
              <dd className="mt-1 font-mono font-semibold text-slate-900 dark:text-white">{activeFund.order_id}</dd>
            </div>
            <div>
              <dt className="text-slate-500 dark:text-slate-400">Gateway Txn ID</dt>
              <dd className="mt-1 font-mono text-slate-900 dark:text-slate-100">
                {activeFund.gateway_txn_id || '—'}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500 dark:text-slate-400">Bank UTR</dt>
              <dd className="mt-1 font-mono font-semibold text-slate-900 dark:text-white">
                {activeFund.bank_utr || '—'}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500 dark:text-slate-400">Credited At</dt>
              <dd className="mt-1 font-mono text-slate-700 dark:text-slate-300">
                {formatTimestamp(activeFund.paid_at || activeFund.updated_at)}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500 dark:text-slate-400">Updated Balance</dt>
              <dd className="mt-1 font-mono font-bold tabular-nums text-slate-900 dark:text-white">
                {formatCurrency(wallet?.available_balance ?? 0, wallet?.currency || 'INR')}
              </dd>
            </div>
          </dl>
        </section>
      ) : (
        /* Screen 2 (Active QR & Automatic Processing) or Terminal Non-Paid State */
        <section className="glass-panel rounded-2xl p-6 space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-4 border-b border-slate-200/80 dark:border-violet-500/15">
            <div>
              <div className="flex items-center gap-3 flex-wrap">
                <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Order {activeFund.order_id}
                </h3>
                <PaymentStatusText status={activeFund.status} />
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 font-mono">
                Request {activeFund.request_id} · Ref {activeFund.transaction_ref}
              </p>
            </div>

            <div className="flex items-center gap-3">
              {isWaiting && (
                <span className="font-mono text-xs font-semibold tabular-nums text-slate-700 dark:text-slate-200">
                  Expires in {countdown.label}
                </span>
              )}
              <button
                type="button"
                onClick={() => {
                  setActiveOrderId(null);
                  setOrderDetail(null);
                  setActionNotice(null);
                }}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                New Request
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* Left: Dynamic UPI QR */}
            <div className="lg:col-span-5 flex flex-col items-center text-center space-y-3">
              {isWaiting && activeQr ? (
                <>
                  <div className="p-3 rounded-2xl bg-white border border-slate-200 shadow-xs inline-block">
                    <img
                      src={activeQr.dataUrl}
                      alt={`Dynamic UPI QR for order ${activeFund.order_id}`}
                      className="w-56 h-56 object-contain"
                    />
                  </div>
                  <div className="space-y-1">
                    <p className="font-mono text-xl font-bold tabular-nums text-slate-900 dark:text-white">
                      {formatCurrency(activeFund.amount, activeFund.currency)}
                    </p>
                    <p className="text-xs text-slate-600 dark:text-slate-300">
                      Payee: <span className="font-semibold">{orderDetail?.merchant.display_name}</span>
                      {' · '}
                      <span className="font-mono">
                        {orderDetail?.merchant.hide_upi_id
                          ? 'Protected Private VPA'
                          : orderDetail?.merchant.upi_id || orderDetail?.merchant.vpa_masked}
                      </span>
                    </p>
                  </div>

                  {upiUri && (
                    <div className="flex flex-wrap justify-center gap-2 pt-1">
                      <a
                        href={upiUri}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-xl"
                      >
                        <Smartphone className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Open UPI App</span>
                        <ExternalLink className="w-3 h-3" aria-hidden="true" />
                      </a>
                      <a
                        href={activeQr.dataUrl}
                        download={`xorvila-qr-${activeFund.order_id}.png`}
                        className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800"
                      >
                        <Download className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Save QR</span>
                      </a>
                    </div>
                  )}
                </>
              ) : (
                <div className="py-10 px-6 text-center space-y-2 border border-dashed border-slate-300 dark:border-slate-700 rounded-2xl w-full">
                  <AlertTriangle className="w-7 h-7 text-amber-600 dark:text-amber-400 mx-auto" aria-hidden="true" />
                  <p className="text-sm font-semibold text-slate-900 dark:text-white">
                    Order Status: {activeFund.status}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {activeFund.verification_note || 'This fund request is no longer accepting QR payments.'}
                  </p>
                </div>
              )}
            </div>

            {/* Right: Automatic Verification Live Tracker */}
            <div className="lg:col-span-7 space-y-5">
              <div className="rounded-xl p-4 bg-slate-50/90 dark:bg-[#17142B] border border-slate-200/80 dark:border-violet-500/20 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-900 dark:text-white">
                    Automatic Verification Status
                  </span>
                  <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    {sseConnected ? 'Live Stream + 3s Sync' : 'Polling every 3s'}
                  </span>
                </div>

                <div className="space-y-2.5 text-xs">
                  <div className="flex items-center gap-2.5">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
                    <span className="text-slate-800 dark:text-slate-200">
                      Order created &amp; Dynamic QR ready ({activeFund.order_id})
                    </span>
                  </div>
                  <div className="flex items-center gap-2.5">
                    {activeFund.status === 'PAYMENT_DETECTED' ||
                    activeFund.status === 'VERIFYING' ||
                    orderDetail?.matchedEmail ? (
                      <CheckCircle2 className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" aria-hidden="true" />
                    ) : (
                      <Clock className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
                    )}
                    <span className="text-slate-700 dark:text-slate-300">
                      {orderDetail?.matchedEmail
                        ? `FamApp alert detected (${orderDetail.matchedEmail.famapp_transaction_id || 'UPI'} · UTR ${orderDetail.matchedEmail.utr || '—'})`
                        : 'Waiting for scan & FamApp / payment provider signal…'}
                    </span>
                  </div>
                  <div className="flex items-center gap-2.5">
                    <Clock className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
                    <span className="text-slate-600 dark:text-slate-400">
                      Atomic UTR verification &amp; wallet balance credit (no screenshot or UTR entry needed)
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-start gap-2.5 text-xs text-slate-600 dark:text-slate-400">
                <ShieldCheck className="w-4 h-4 text-violet-700 dark:text-violet-400 shrink-0 mt-0.5" aria-hidden="true" />
                <p>
                  Pay normally from any UPI app using the QR code. Do not enter payment notes or upload screenshots —
                  funds credit automatically once verified.
                </p>
              </div>

              {actionNotice && (
                <div className="p-3 rounded-lg bg-violet-50 dark:bg-violet-950/40 border border-violet-200 dark:border-violet-800 text-xs text-violet-900 dark:text-violet-200">
                  {actionNotice}
                </div>
              )}

              {/* Sandbox Mode Admin Test Settlement Bar */}
              {environment === 'SANDBOX' && isAdmin && isWaiting && (
                <div className="pt-4 border-t border-slate-200/80 dark:border-violet-500/15 space-y-2.5">
                  <p className="text-xs font-semibold text-slate-900 dark:text-white">
                    Sandbox Mode UTR Verification Test (Admin)
                  </p>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      aria-label="Optional test bank UTR"
                      placeholder="Optional Bank UTR (e.g. 007573198601)"
                      value={sandboxUtrInput}
                      onChange={(e) => setSandboxUtrInput(e.target.value)}
                      className="flex-1 px-3 py-2 text-xs font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                    />
                    <button
                      type="button"
                      disabled={sandboxVerifying}
                      onClick={handleSandboxVerify}
                      className="px-4 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 rounded-lg whitespace-nowrap cursor-pointer"
                    >
                      {sandboxVerifying ? 'Verifying UTR…' : 'Verify Sandbox UTR & Credit Wallet'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Fund History & Wallet Ledger */}
      <section className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-6 pt-4 border-b border-slate-200/80 dark:border-violet-500/15 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-6" role="tablist" aria-label="Wallet history tabs">
            <button
              type="button"
              role="tab"
              aria-selected={historyTab === 'requests'}
              onClick={() => setHistoryTab('requests')}
              className={`pb-3 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                historyTab === 'requests'
                  ? 'border-violet-700 text-violet-700 dark:border-violet-400 dark:text-violet-300'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              Fund Requests ({history.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={historyTab === 'ledger'}
              onClick={() => setHistoryTab('ledger')}
              className={`pb-3 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                historyTab === 'ledger'
                  ? 'border-violet-700 text-violet-700 dark:border-violet-400 dark:text-violet-300'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              Wallet Ledger ({ledger.length})
            </button>
          </div>
        </div>

        {loading ? (
          <div className="p-6">
            <SkeletonRows rows={4} />
          </div>
        ) : historyTab === 'requests' ? (
          history.length === 0 ? (
            <EmptyState
              title="No fund requests yet"
              description="Generate a Dynamic UPI QR above to add funds to your wallet automatically."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200/80 dark:border-violet-500/15 text-xs text-slate-500 dark:text-slate-400">
                    <th className="py-3 px-6 font-medium">Order / Request ID</th>
                    <th className="py-3 px-4 font-medium text-right">Amount</th>
                    <th className="py-3 px-4 font-medium">Status</th>
                    <th className="py-3 px-4 font-medium">Bank UTR / Gateway ID</th>
                    <th className="py-3 px-4 font-medium">Created</th>
                    <th className="py-3 px-6 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/60 dark:divide-violet-500/10 text-xs">
                  {history.map((item) => {
                    const isOpen = ['CREATED', 'PENDING', 'PROCESSING', 'PAYMENT_DETECTED', 'VERIFYING'].includes(
                      item.status
                    );
                    return (
                      <tr key={item.id} className="hover:bg-violet-500/5 transition-colors">
                        <td className="py-3 px-6">
                          <div className="font-mono font-semibold text-slate-900 dark:text-white">{item.order_id}</div>
                          <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                            {item.request_id}
                          </div>
                        </td>
                        <td className="py-3 px-4 font-mono font-semibold text-right tabular-nums text-slate-900 dark:text-white whitespace-nowrap">
                          {formatCurrency(item.amount, item.currency)}
                        </td>
                        <td className="py-3 px-4">
                          <PaymentStatusText status={item.status} />
                        </td>
                        <td className="py-3 px-4 font-mono text-[11px] text-slate-700 dark:text-slate-300">
                          <div>UTR: {item.bank_utr || item.utr || '—'}</div>
                          <div className="text-slate-500">{item.gateway_txn_id || 'Awaiting gateway'}</div>
                        </td>
                        <td className="py-3 px-4 font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                          {formatTimestamp(item.created_at)}
                        </td>
                        <td className="py-3 px-6 text-right whitespace-nowrap space-x-3">
                          {isOpen && (
                            <button
                              type="button"
                              onClick={() => setActiveOrderId(item.order_id)}
                              className="text-xs font-semibold text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
                            >
                              Open QR
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => openReceiptModal(item.order_id)}
                            className="text-xs font-medium text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                          >
                            Receipt
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : ledger.length === 0 ? (
          <EmptyState
            title="No wallet ledger entries yet"
            description="Verified fund credits and refunds appear here with immutable before/after balances."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200/80 dark:border-violet-500/15 text-xs text-slate-500 dark:text-slate-400">
                  <th className="py-3 px-6 font-medium">Type</th>
                  <th className="py-3 px-4 font-medium">Order / UTR</th>
                  <th className="py-3 px-4 font-medium text-right">Amount</th>
                  <th className="py-3 px-4 font-medium text-right">Balance After</th>
                  <th className="py-3 px-4 font-medium">Note</th>
                  <th className="py-3 px-6 font-medium">Timestamp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/60 dark:divide-violet-500/10 text-xs">
                {ledger.map((entry) => (
                  <tr key={entry.id} className="hover:bg-violet-500/5">
                    <td className="py-3 px-6 font-mono font-semibold text-slate-900 dark:text-white">
                      {entry.entry_type}
                    </td>
                    <td className="py-3 px-4 font-mono">
                      <div className="text-slate-900 dark:text-slate-100">{entry.order_id}</div>
                      <div className="text-[11px] text-slate-500">UTR: {entry.utr || '—'}</div>
                    </td>
                    <td
                      className={`py-3 px-4 font-mono font-semibold text-right tabular-nums whitespace-nowrap ${
                        entry.entry_type === 'CREDIT'
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-rose-700 dark:text-rose-400'
                      }`}
                    >
                      {entry.entry_type === 'CREDIT' ? '+' : '-'}
                      {formatCurrency(entry.amount, wallet?.currency || 'INR')}
                    </td>
                    <td className="py-3 px-4 font-mono text-right tabular-nums text-slate-900 dark:text-white whitespace-nowrap">
                      {formatCurrency(entry.balance_after, wallet?.currency || 'INR')}
                    </td>
                    <td className="py-3 px-4 text-slate-600 dark:text-slate-300 max-w-xs truncate">
                      {entry.note || '—'}
                    </td>
                    <td className="py-3 px-6 font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {formatTimestamp(entry.created_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Transaction Receipt & Order Details Modal */}
      {(receiptDetail || receiptLoading) && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Fund transaction receipt"
        >
          <div
            className="fixed inset-0 bg-slate-950/50 backdrop-blur-xs"
            onClick={() => {
              setReceiptDetail(null);
              setReceiptLoading(false);
            }}
            aria-hidden="true"
          />
          <div className="relative w-full max-w-lg rounded-2xl bg-white dark:bg-[#110F21] border border-slate-200 dark:border-violet-500/25 p-6 z-10 shadow-2xl space-y-5">
            <div className="flex items-start justify-between gap-4 pb-3 border-b border-slate-200 dark:border-violet-500/15">
              <div>
                <p className="text-xs text-slate-500 dark:text-slate-400">Xorvila Pay Transaction Receipt</p>
                <h3 className="font-mono text-base font-bold text-slate-900 dark:text-white mt-0.5">
                  {receiptDetail?.fundRequest.order_id || 'Loading…'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setReceiptDetail(null);
                  setReceiptLoading(false);
                }}
                aria-label="Close receipt modal"
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {receiptLoading || !receiptDetail ? (
              <SkeletonRows rows={5} />
            ) : (
              <div className="space-y-4 text-xs">
                <dl className="grid grid-cols-2 gap-3.5">
                  <div>
                    <dt className="text-slate-500 dark:text-slate-400">Amount</dt>
                    <dd className="mt-0.5 font-mono text-base font-bold tabular-nums text-slate-900 dark:text-white">
                      {formatCurrency(receiptDetail.fundRequest.amount, receiptDetail.fundRequest.currency)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500 dark:text-slate-400">Status</dt>
                    <dd className="mt-1">
                      <PaymentStatusText status={receiptDetail.fundRequest.status} />
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500 dark:text-slate-400">Request ID</dt>
                    <dd className="mt-0.5 font-mono text-slate-900 dark:text-slate-100">
                      {receiptDetail.fundRequest.request_id}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500 dark:text-slate-400">Gateway Txn ID</dt>
                    <dd className="mt-0.5 font-mono text-slate-900 dark:text-slate-100">
                      {receiptDetail.fundRequest.gateway_txn_id || '—'}
                    </dd>
                  </div>
                  <div className="col-span-2">
                    <dt className="text-slate-500 dark:text-slate-400">Bank UTR</dt>
                    <dd className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                      <span>{receiptDetail.fundRequest.bank_utr || 'Pending verification'}</span>
                      {receiptDetail.fundRequest.bank_utr && (
                        <button
                          type="button"
                          onClick={() => handleCopy('receipt-utr', receiptDetail.fundRequest.bank_utr!)}
                          aria-label="Copy Bank UTR"
                          className="inline-flex items-center gap-1 text-[11px] text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
                        >
                          <Copy className="w-3 h-3" aria-hidden="true" />
                          <span>{copiedKey === 'receipt-utr' ? 'Copied' : 'Copy'}</span>
                        </button>
                      )}
                    </dd>
                  </div>
                  {receiptDetail.matchedEmail && (
                    <>
                      <div>
                        <dt className="text-slate-500 dark:text-slate-400">FamApp Txn ID</dt>
                        <dd className="mt-0.5 font-mono text-slate-900 dark:text-slate-100">
                          {receiptDetail.matchedEmail.famapp_transaction_id || '—'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-500 dark:text-slate-400">Sender (Email)</dt>
                        <dd className="mt-0.5 text-slate-900 dark:text-slate-100">
                          {receiptDetail.matchedEmail.sender_name || '—'}
                        </dd>
                      </div>
                    </>
                  )}
                  <div>
                    <dt className="text-slate-500 dark:text-slate-400">Created At</dt>
                    <dd className="mt-0.5 font-mono text-slate-700 dark:text-slate-300">
                      {formatTimestamp(receiptDetail.fundRequest.created_at)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500 dark:text-slate-400">Verified / Paid At</dt>
                    <dd className="mt-0.5 font-mono text-slate-700 dark:text-slate-300">
                      {formatTimestamp(receiptDetail.fundRequest.paid_at)}
                    </dd>
                  </div>
                </dl>

                {receiptDetail.fundRequest.verification_note && (
                  <p className="p-3 rounded-lg bg-slate-50 dark:bg-[#17142B] text-slate-700 dark:text-slate-300">
                    {receiptDetail.fundRequest.verification_note}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
