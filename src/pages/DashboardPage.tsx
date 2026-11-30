import React, { useCallback, useEffect, useState } from 'react';
import { motion } from 'motion/react';
import {
  ResponsiveContainer,
  ComposedChart,
  Area,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from 'recharts';
import {
  Activity,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Database,
  IndianRupee,
  Mail,
  QrCode,
  RefreshCw,
  ShieldCheck,
  TrendingUp,
  Wallet,
  Webhook,
} from 'lucide-react';
import { apiRequest, formatCurrency, formatTimestamp } from '../services/apiClient';
import { PaymentStatusText, SkeletonCard, SkeletonRows } from '../components/StatusIndicator';
import type { DashboardResponse, NavSection } from '../types/xorvila';

interface DashboardPageProps {
  darkMode: boolean;
  syncRevision?: number;
  onNavigate: (section: NavSection) => void;
  onOpenCheckout: (paymentId: string) => void;
}

type AnalyticsTab = '7d' | '30d' | 'monthly' | 'channels';

const STATUS_BAR_COLORS: Record<string, string> = {
  PAID: 'bg-emerald-600 dark:bg-emerald-500',
  OBSERVED: 'bg-sky-500',
  PENDING: 'bg-violet-600 dark:bg-violet-500',
  VERIFYING: 'bg-indigo-500',
  REVIEW_REQUIRED: 'bg-amber-500',
  EXPIRED: 'bg-slate-400 dark:bg-slate-600',
  FAILED: 'bg-rose-500',
  CANCELLED: 'bg-slate-400',
};

function CustomAnalyticsTooltip({
  active,
  payload,
  label,
  currency,
}: {
  active?: boolean;
  payload?: any[];
  label?: string;
  currency: string;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const row = payload[0]?.payload ?? {};
  return (
    <div className="rounded-xl border border-slate-200 dark:border-violet-500/30 bg-white/95 dark:bg-[#131024]/95 backdrop-blur-md px-3.5 py-2.5 shadow-lg text-xs space-y-1.5 min-w-[180px]">
      <p className="font-mono font-semibold text-slate-900 dark:text-white border-b border-slate-200/80 dark:border-slate-800 pb-1">
        {row.date || row.month || label}
      </p>
      <div className="flex items-center justify-between gap-4">
        <span className="text-slate-500 dark:text-slate-400">Settled Volume</span>
        <span className="font-mono font-bold tabular-nums text-violet-700 dark:text-violet-300">
          {formatCurrency(Number(row.volume ?? 0), currency)}
        </span>
      </div>
      {row.attemptedVolume !== undefined && (
        <div className="flex items-center justify-between gap-4">
          <span className="text-slate-500 dark:text-slate-400">Attempted Volume</span>
          <span className="font-mono font-medium tabular-nums text-slate-700 dark:text-slate-300">
            {formatCurrency(Number(row.attemptedVolume ?? 0), currency)}
          </span>
        </div>
      )}
      <div className="flex items-center justify-between gap-4">
        <span className="text-slate-500 dark:text-slate-400">Settled / Total</span>
        <span className="font-mono font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
          {row.paid ?? 0} / {row.total ?? 0}
        </span>
      </div>
      {row.observed !== undefined && (
        <div className="flex items-center justify-between gap-4">
          <span className="text-slate-500 dark:text-slate-400">IMAP Observed</span>
          <span className="font-mono font-semibold tabular-nums text-sky-600 dark:text-sky-400">
            {row.observed ?? 0}
          </span>
        </div>
      )}
      <div className="flex items-center justify-between gap-4 pt-1 border-t border-slate-200/70 dark:border-slate-800">
        <span className="text-slate-500 dark:text-slate-400">Conversion</span>
        <span className="font-mono font-bold tabular-nums text-slate-900 dark:text-white">
          {row.conversionPct ?? 0}%
        </span>
      </div>
    </div>
  );
}

export function DashboardPage({ darkMode, syncRevision = 0, onNavigate, onOpenCheckout }: DashboardPageProps) {
  const [data, setData] = useState<DashboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [analyticsTab, setAnalyticsTab] = useState<AnalyticsTab>('7d');

  const fetchOverview = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    try {
      const res = await apiRequest<DashboardResponse>('/api/admin/dashboard');
      setData(res);
      setError(null);
    } catch (err: any) {
      setError(err?.message ?? 'Unable to fetch dashboard analytics');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchOverview(syncRevision > 0);
  }, [fetchOverview, syncRevision]);

  const axisColor = darkMode ? '#94A3B8' : '#64748B';
  const gridColor = darkMode ? 'rgba(139, 92, 246, 0.14)' : 'rgba(15, 23, 42, 0.08)';

  if (loading && !data) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <SkeletonCard />
          <SkeletonCard />
          <SkeletonCard />
          <SkeletonCard />
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-8 glass-panel rounded-2xl p-6 h-80 animate-pulse" />
          <div className="lg:col-span-4 glass-panel rounded-2xl p-6 h-80 animate-pulse" />
        </div>
        <div className="glass-panel rounded-2xl p-6">
          <SkeletonRows rows={5} />
        </div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="glass-panel rounded-2xl p-8 text-center">
        <p className="text-sm font-medium text-rose-700 dark:text-rose-300">{error || 'Dashboard unavailable'}</p>
        <button
          type="button"
          onClick={() => fetchOverview(false)}
          className="mt-4 px-4 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-xl cursor-pointer"
        >
          Retry
        </button>
      </div>
    );
  }

  const { kpis, health_summary } = data;
  const analytics = data.analytics;
  const currency = kpis.currency || 'INR';

  const chartSeries =
    analyticsTab === '7d'
      ? (analytics?.daily_7d ?? []).map((d) => ({
          label: d.label,
          total: d.total,
          paid: d.paid,
          observed: d.observed,
          volume: d.volume,
          conversionPct: d.conversionPct,
        }))
      : analyticsTab === '30d'
        ? (analytics?.daily_30d ?? []).map((d) => ({
            label: d.label,
            total: d.total,
            paid: d.paid,
            observed: d.observed,
            volume: d.volume,
            conversionPct: d.conversionPct,
          }))
        : (analytics?.monthly ?? []).map((m) => ({
            label: m.month,
            total: m.total,
            paid: m.paid,
            observed: m.observed,
            volume: m.volume,
            conversionPct: m.conversionPct,
          }));

  const funnel = analytics?.funnel ?? {
    created: kpis.total_transactions,
    observed_or_beyond: kpis.observed_payments + kpis.successful_payments + kpis.review_required_transactions,
    settled_paid: kpis.successful_payments,
    review_or_verifying: kpis.review_required_transactions,
    expired_or_failed: kpis.failed_transactions + kpis.expired_transactions,
  };

  const funnelBase = Math.max(funnel.created, 1);

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Payment Intelligence &amp; Overview
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
            Live SQL payment analytics, IMAP observation velocity, and conversion funnel for {data.merchant_name}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => onNavigate('wallet')}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-xl shadow-xs shadow-violet-700/20 whitespace-nowrap cursor-pointer"
          >
            <Wallet className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Add Funds</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('qr')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-violet-700 dark:text-violet-300 bg-white dark:bg-[#17142B] border border-violet-300 dark:border-violet-500/35 hover:bg-violet-50 dark:hover:bg-violet-500/10 rounded-xl whitespace-nowrap cursor-pointer"
          >
            <QrCode className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Universal Private QR</span>
          </button>
          <button
            type="button"
            onClick={() => fetchOverview(true)}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#17142B] border border-slate-200 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Executive 4-Card KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <motion.div
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.18 }}
          className="glass-panel rounded-2xl p-5 flex flex-col justify-between"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Total Funds Added</span>
            <IndianRupee className="w-4 h-4 text-violet-700 dark:text-violet-400" aria-hidden="true" />
          </div>
          <p className="mt-2 font-mono text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
            {formatCurrency(kpis.total_funds_added ?? kpis.settled_volume, currency)}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            Avg ticket {formatCurrency(analytics?.avg_ticket_size ?? 0, currency)} · Attempted{' '}
            {formatCurrency(analytics?.total_attempted_volume ?? 0, currency)}
          </p>
        </motion.div>

        <motion.div
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.18, delay: 0.04 }}
          className="glass-panel rounded-2xl p-5 flex flex-col justify-between"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Settlement Rate</span>
            <TrendingUp className="w-4 h-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
          </div>
          <p className="mt-2 font-mono text-2xl font-bold tabular-nums text-emerald-700 dark:text-emerald-400">
            {kpis.success_rate}%
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {kpis.successful_payments} settled PAID · {kpis.failed_transactions + kpis.expired_transactions} failed/expired
          </p>
        </motion.div>

        <motion.div
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.18, delay: 0.08 }}
          className="glass-panel rounded-2xl p-5 flex flex-col justify-between"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Pending &amp; Unmatched</span>
            <Clock className="w-4 h-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
          </div>
          <p className="mt-2 font-mono text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
            {kpis.pending_fund_requests ?? kpis.pending_transactions}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {kpis.today_transactions} today · {kpis.unmatched_transactions ?? 0} unmatched · {kpis.duplicate_transaction_attempts ?? 0} dup UTR
          </p>
        </motion.div>

        <motion.div
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.18, delay: 0.12 }}
          className="glass-panel rounded-2xl p-5 flex flex-col justify-between"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">FamApp Emails &amp; Provider</span>
            <Mail className="w-4 h-4 text-sky-600 dark:text-sky-400" aria-hidden="true" />
          </div>
          <p className="mt-2 font-mono text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
            {kpis.total_observed_notifications}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono">
            {kpis.payment_provider_status ?? 'SANDBOX_STANDBY'} · {analytics?.universal_qr.active_links ?? 0} QR(s)
          </p>
        </motion.div>
      </div>

      {/* Main Payment Intelligence Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Left (8 cols): Interactive Multi-View Payment Analysis Chart */}
        <section className="lg:col-span-8 glass-panel rounded-2xl p-6 flex flex-col justify-between">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-5">
            <div>
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Payment Flow &amp; Volume Analysis
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Interactive settled volume ({currency}) overlaid with transaction &amp; IMAP observation velocity
              </p>
            </div>

            <div
              className="inline-flex items-center p-1 rounded-xl bg-slate-100 dark:bg-[#161328] self-start sm:self-auto"
              role="tablist"
              aria-label="Payment Analytics Timeframe"
            >
              {(
                [
                  { id: '7d', label: '7D Velocity' },
                  { id: '30d', label: '30D Trend' },
                  { id: 'monthly', label: 'Monthly' },
                  { id: 'channels', label: 'UPI Apps' },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={analyticsTab === item.id}
                  onClick={() => setAnalyticsTab(item.id)}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                    analyticsTab === item.id
                      ? 'bg-white dark:bg-violet-700 text-slate-900 dark:text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          {analyticsTab === 'channels' ? (
            <div className="min-h-[260px] flex flex-col justify-center space-y-4">
              {analytics && analytics.upi_app_breakdown.length > 0 ? (
                <div className="space-y-3.5">
                  {analytics.upi_app_breakdown.map((item) => (
                    <div key={item.app} className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">{item.app}</span>
                        <span className="font-mono text-slate-600 dark:text-slate-300 tabular-nums">
                          {item.count} alert{item.count === 1 ? '' : 's'} · {formatCurrency(item.volume, currency)} (
                          {item.sharePct}%)
                        </span>
                      </div>
                      <div className="h-2.5 w-full rounded-full bg-slate-100 dark:bg-[#1A1730] overflow-hidden">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-violet-600 to-indigo-500 transition-all duration-500"
                          style={{ width: `${Math.max(4, item.sharePct)}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-center py-10 space-y-2">
                  <Mail className="w-8 h-8 text-violet-400 mx-auto" aria-hidden="true" />
                  <p className="text-sm font-semibold text-slate-900 dark:text-white">
                    No UPI App Observations Recorded Yet
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                    As read-only FamApp / UPI notifications arrive via IMAP, Xorvila Pay automatically classifies Google
                    Pay, PhonePe, Paytm, BHIM, and FamApp inflows here.
                  </p>
                  <button
                    type="button"
                    onClick={() => onNavigate('email-observer')}
                    className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
                  >
                    <span>Open Email Observer</span>
                    <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="h-[268px] w-full">
              {chartSeries.length > 0 ? (
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={chartSeries} margin={{ top: 8, right: 8, left: -12, bottom: 0 }}>
                    <defs>
                      <linearGradient id="xorvilaVolGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#7C3AED" stopOpacity={0.34} />
                        <stop offset="95%" stopColor="#7C3AED" stopOpacity={0.02} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                    <XAxis
                      dataKey="label"
                      stroke={axisColor}
                      fontSize={11}
                      tickLine={false}
                      axisLine={false}
                      minTickGap={16}
                    />
                    <YAxis
                      yAxisId="left"
                      stroke={axisColor}
                      fontSize={11}
                      tickLine={false}
                      axisLine={false}
                      tickFormatter={(v) => (v >= 1000 ? `₹${(v / 1000).toFixed(1)}k` : `₹${v}`)}
                    />
                    <YAxis
                      yAxisId="right"
                      orientation="right"
                      stroke={axisColor}
                      fontSize={11}
                      tickLine={false}
                      axisLine={false}
                      allowDecimals={false}
                    />
                    <Tooltip content={<CustomAnalyticsTooltip currency={currency} />} />
                    <Area
                      yAxisId="left"
                      type="monotone"
                      dataKey="volume"
                      name="Settled Volume"
                      stroke="#7C3AED"
                      strokeWidth={2.2}
                      fill="url(#xorvilaVolGrad)"
                    />
                    <Bar
                      yAxisId="right"
                      dataKey="paid"
                      name="Settled PAID"
                      fill="#10B981"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={20}
                    />
                    <Bar
                      yAxisId="right"
                      dataKey="observed"
                      name="IMAP Observed"
                      fill="#0EA5E9"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={20}
                    />
                  </ComposedChart>
                </ResponsiveContainer>
              ) : (
                <div className="h-full flex flex-col items-center justify-center text-center space-y-2">
                  <Activity className="w-7 h-7 text-slate-400" aria-hidden="true" />
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Create a payment or Universal Private QR order to populate live trend curves.
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Legend Footer */}
          {analyticsTab !== 'channels' && (
            <div className="mt-4 pt-3 border-t border-slate-200/70 dark:border-violet-500/15 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
              <div className="flex items-center gap-4">
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-xs bg-violet-600" aria-hidden="true" />
                  Settled Volume ({currency})
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-xs bg-emerald-500" aria-hidden="true" />
                  Settled PAID
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-xs bg-sky-500" aria-hidden="true" />
                  IMAP Observed
                </span>
              </div>
              <span className="font-mono">Real-time SQL aggregation</span>
            </div>
          )}
        </section>

        {/* Right (4 cols): Payment Conversion Funnel & Status Breakdown */}
        <section className="lg:col-span-4 glass-panel rounded-2xl p-6 flex flex-col justify-between space-y-5">
          <div>
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Conversion Funnel
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Order lifecycle from intent to settlement
                </p>
              </div>
              <span className="font-mono text-xs font-semibold text-violet-700 dark:text-violet-300 tabular-nums">
                {analytics?.observed_to_paid_rate ?? 0}% Obs→Paid
              </span>
            </div>

            <div className="space-y-3.5">
              {[
                {
                  label: '1. Orders Created',
                  count: funnel.created,
                  pct: funnel.created > 0 ? 100 : 0,
                  barClass: 'bg-violet-600 dark:bg-violet-500',
                },
                {
                  label: '2. IMAP Observed / Review',
                  count: funnel.observed_or_beyond,
                  pct: Math.round((funnel.observed_or_beyond / funnelBase) * 100),
                  barClass: 'bg-sky-500',
                },
                {
                  label: '3. Authoritatively Settled PAID',
                  count: funnel.settled_paid,
                  pct: Math.round((funnel.settled_paid / funnelBase) * 100),
                  barClass: 'bg-emerald-600 dark:bg-emerald-500',
                },
              ].map((step) => (
                <div key={step.label} className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-700 dark:text-slate-200">{step.label}</span>
                    <span className="font-mono font-semibold tabular-nums text-slate-900 dark:text-white">
                      {step.count} ({step.pct}%)
                    </span>
                  </div>
                  <div className="h-2 w-full rounded-full bg-slate-100 dark:bg-[#19162E] overflow-hidden">
                    <div
                      className={`h-full rounded-full ${step.barClass} transition-all duration-500`}
                      style={{ width: `${step.count > 0 ? Math.max(6, step.pct) : 0}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Status Distribution Breakdown */}
          <div className="pt-4 border-t border-slate-200/80 dark:border-violet-500/15 space-y-2.5">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Status Breakdown
            </p>
            {analytics && analytics.status_breakdown.length > 0 ? (
              <div className="space-y-2">
                {analytics.status_breakdown.slice(0, 5).map((item) => (
                  <div key={item.status} className="flex items-center justify-between text-xs gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`w-2 h-2 rounded-xs shrink-0 ${STATUS_BAR_COLORS[item.status] || 'bg-slate-400'}`}
                        aria-hidden="true"
                      />
                      <span className="text-slate-700 dark:text-slate-300 truncate">{item.label}</span>
                    </div>
                    <span className="font-mono text-slate-900 dark:text-slate-100 tabular-nums shrink-0">
                      {item.count} · {formatCurrency(item.amount, currency)}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                No transactions recorded yet. All metrics reflect live database rows.
              </p>
            )}
          </div>
        </section>
      </div>

      {/* Live Infrastructure Health Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="glass-panel rounded-xl px-4 py-3 flex items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
            <Activity className="w-4 h-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            <span className="font-medium">Gateway API</span>
          </div>
          <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-400">
            {health_summary.api.status}
          </span>
        </div>

        <div className="glass-panel rounded-xl px-4 py-3 flex items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
            <Database className="w-4 h-4 text-violet-700 dark:text-violet-400" aria-hidden="true" />
            <span className="font-medium">Database</span>
          </div>
          <span className="font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
            {health_summary.database.connected ? `ONLINE · ${health_summary.database.latencyMs}ms` : 'OFFLINE'}
          </span>
        </div>

        <button
          type="button"
          onClick={() => onNavigate('email-observer')}
          className="glass-panel rounded-xl px-4 py-3 flex items-center justify-between gap-2 text-xs text-left hover:border-violet-400/60 transition-colors cursor-pointer min-w-0"
        >
          <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300 shrink-0">
            <Mail className="w-4 h-4 text-sky-600 dark:text-sky-400" aria-hidden="true" />
            <span className="font-medium">Email Observer</span>
          </div>
          {(() => {
            const raw = health_summary.email_observer.status;
            const labelMap: Record<string, string> = {
              LIVE_IDLE_LISTENING: 'LIVE IDLE',
              LIVE_CONNECTED: 'CONNECTED',
              CONFIGURED: 'CONFIGURED',
              ACTIVE: 'ACTIVE',
              NEEDS_PASSWORD_REENTRY: 'RE-ENTER PWD',
              NOT_CONFIGURED: 'STANDBY',
              STANDBY_IMAP_NOT_CONFIGURED: 'STANDBY',
            };
            const label = labelMap[raw] ?? raw.replace(/_/g, ' ');
            const isHealthy =
              raw === 'LIVE_IDLE_LISTENING' ||
              raw === 'LIVE_CONNECTED' ||
              raw === 'CONFIGURED' ||
              raw === 'ACTIVE';
            const isWarn = raw === 'NEEDS_PASSWORD_REENTRY';
            return (
              <span
                title={label}
                className={`font-mono font-semibold truncate min-w-0 ${
                  isHealthy
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : isWarn
                      ? 'text-amber-700 dark:text-amber-400'
                      : 'text-slate-700 dark:text-slate-300'
                }`}
              >
                {label}
              </span>
            );
          })()}
        </button>

        <button
          type="button"
          onClick={() => onNavigate('webhooks')}
          className="glass-panel rounded-xl px-4 py-3 flex items-center justify-between gap-2 text-xs text-left hover:border-violet-400/60 transition-colors cursor-pointer"
        >
          <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
            <Webhook className="w-4 h-4 text-violet-700 dark:text-violet-400" aria-hidden="true" />
            <span className="font-medium">Webhook Outbox</span>
          </div>
          <span className="font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
            {health_summary.webhook_worker.queue_length} queued
          </span>
        </button>
      </div>

      {/* Recent Transactions Table */}
      <section className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200/80 dark:border-violet-500/15 flex items-center justify-between gap-2">
          <div>
            <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white">
              Recent Transactions
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Latest payment intents created via API, Single-Order QR, or Universal Private QR
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('transactions')}
            className="text-xs font-semibold text-violet-700 dark:text-violet-300 hover:underline inline-flex items-center gap-1 cursor-pointer"
          >
            <span>View Full Ledger</span>
            <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>

        {data.recent_transactions.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <ShieldCheck className="w-8 h-8 text-violet-400 mx-auto" aria-hidden="true" />
            <p className="text-sm font-semibold text-slate-900 dark:text-white">No transactions yet</p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Open Universal Private QR or Single-Order QR to create your first live tracked transaction.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200/80 dark:border-violet-500/15 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-[#141126]">
                  <th className="py-3 px-6 font-semibold">Payment / Order</th>
                  <th className="py-3 px-4 font-semibold">Amount</th>
                  <th className="py-3 px-4 font-semibold">Status</th>
                  <th className="py-3 px-4 font-semibold">Created</th>
                  <th className="py-3 px-6 font-semibold text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-violet-500/10 text-xs">
                {data.recent_transactions.map((tx) => (
                  <tr
                    key={tx.payment_id}
                    className="hover:bg-violet-50/40 dark:hover:bg-violet-500/5 transition-colors"
                  >
                    <td className="py-3.5 px-6">
                      <p className="font-mono font-semibold text-slate-900 dark:text-white">{tx.order_id}</p>
                      <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        {tx.payment_id} · {tx.transaction_ref}
                      </p>
                    </td>
                    <td className="py-3.5 px-4 font-mono font-semibold tabular-nums text-slate-900 dark:text-white">
                      {formatCurrency(tx.amount, tx.currency)}
                    </td>
                    <td className="py-3.5 px-4">
                      <PaymentStatusText status={tx.status} />
                    </td>
                    <td className="py-3.5 px-4 text-slate-500 dark:text-slate-400 font-mono text-[11px]">
                      {formatTimestamp(tx.created_at)}
                    </td>
                    <td className="py-3.5 px-6 text-right">
                      <button
                        type="button"
                        onClick={() => onOpenCheckout(tx.payment_id)}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
                      >
                        <span>Checkout</span>
                        <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Non-Settlement Trust Footnote */}
      <div className="glass-panel rounded-xl px-4 py-3 flex items-center gap-2.5 text-xs text-slate-600 dark:text-slate-400">
        <CheckCircle2 className="w-4 h-4 text-violet-700 dark:text-violet-400 shrink-0" aria-hidden="true" />
        <p>
          All figures above are computed directly from SQL records. Email alerts transition payments to{' '}
          <span className="font-mono font-semibold">OBSERVED</span> only; authoritative bank/provider settlement marks{' '}
          <span className="font-mono font-semibold">PAID</span>.
        </p>
      </div>
    </div>
  );
}
