import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  ExternalLink,
  History,
  Lock,
  Mail,
  Play,
  Radar,
  Radio,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  XCircle,
  Zap,
} from 'lucide-react';
import { apiRequest, formatCurrency, formatTimestamp } from '../services/apiClient';
import { EmptyState, PaymentStatusText, SkeletonRows } from '../components/StatusIndicator';
import type { AdminUser, PaymentDetectionReport, PaymentDetectionVerdict } from '../types/xorvila';

interface EmailObserverPageProps {
  currentUser?: AdminUser | null;
  syncRevision?: number;
  onOpenCheckout?: (paymentId: string) => void;
}

type WorkspaceTab = 'radar' | 'logs' | 'emails' | 'bench';
type LogFilter = 'ALL' | 'MATCHED' | 'UNMATCHED' | 'REVIEW';

function verdictStyle(verdict: PaymentDetectionVerdict): {
  text: string;
  border: string;
  bg: string;
  icon: 'check' | 'warn' | 'fail' | 'clock';
} {
  switch (verdict) {
    case 'SETTLED_PAID':
      return {
        text: 'text-emerald-700 dark:text-emerald-300',
        border: 'border-emerald-300/80 dark:border-emerald-700/60',
        bg: 'bg-emerald-50/70 dark:bg-emerald-950/30',
        icon: 'check',
      };
    case 'PAYMENT_DETECTED':
      return {
        text: 'text-violet-700 dark:text-violet-300',
        border: 'border-violet-300/80 dark:border-violet-600/60',
        bg: 'bg-violet-50/70 dark:bg-violet-950/30',
        icon: 'check',
      };
    case 'LIKELY_MATCH_NEEDS_REVIEW':
      return {
        text: 'text-amber-700 dark:text-amber-300',
        border: 'border-amber-300/80 dark:border-amber-700/60',
        bg: 'bg-amber-50/70 dark:bg-amber-950/30',
        icon: 'warn',
      };
    case 'CONFLICT_REVIEW_REQUIRED':
      return {
        text: 'text-rose-700 dark:text-rose-300',
        border: 'border-rose-300/80 dark:border-rose-700/60',
        bg: 'bg-rose-50/70 dark:bg-rose-950/30',
        icon: 'fail',
      };
    case 'EXPIRED_UNPAID':
      return {
        text: 'text-slate-600 dark:text-slate-400',
        border: 'border-slate-300/80 dark:border-slate-700',
        bg: 'bg-slate-50/70 dark:bg-slate-900/40',
        icon: 'clock',
      };
    default:
      return {
        text: 'text-slate-700 dark:text-slate-300',
        border: 'border-slate-300/80 dark:border-slate-700',
        bg: 'bg-slate-50/70 dark:bg-slate-900/40',
        icon: 'clock',
      };
  }
}

export function EmailObserverPage({ currentUser, syncRevision = 0, onOpenCheckout }: EmailObserverPageProps) {
  const canManageImap = !currentUser || currentUser.role === 'SUPER_ADMIN' || currentUser.role === 'ADMIN';
  const canOperateImap = !currentUser || currentUser.role !== 'AUDITOR';
  const [data, setData] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [testingConn, setTestingConn] = useState(false);
  const [polling, setPolling] = useState(false);
  const [deepScanning, setDeepScanning] = useState(false);
  const [deepScanHours, setDeepScanHours] = useState<number>(24);
  const [reconciling, setReconciling] = useState(false);
  const [connResult, setConnResult] = useState<any | null>(null);
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('radar');

  // Quick Connect Gmail IMAP (Instant FamApp Alerts)
  const [qcEmail, setQcEmail] = useState('');
  const [qcPassword, setQcPassword] = useState('');
  const [qcSender, setQcSender] = useState('no-reply@famapp.in');
  const [qcSaving, setQcSaving] = useState(false);
  const [qcInitialized, setQcInitialized] = useState(false);

  // Advanced Payment Detection Checker ("Is Payment Done or Not?")
  const [selectedOrderKey, setSelectedOrderKey] = useState<string>('');
  const [checkQueryId, setCheckQueryId] = useState('');
  const [checkAmount, setCheckAmount] = useState('');
  const [checkUtr, setCheckUtr] = useState('');
  const [scanLiveBeforeCheck, setScanLiveBeforeCheck] = useState(false);
  const [checkingPayment, setCheckingPayment] = useState(false);
  const [activeReport, setActiveReport] = useState<PaymentDetectionReport | null>(null);
  const [checkNotice, setCheckNotice] = useState<string | null>(null);

  // Observation Logs filter & search
  const [logFilter, setLogFilter] = useState<LogFilter>('ALL');
  const [logSearch, setLogSearch] = useState('');

  // Sandbox Email Parser Test Bench (defaulting to no-reply@famapp.in)
  const [msgId, setMsgId] = useState(`<famapp-sbx-${Date.now()}@famapp.in>`);
  const [fromAddr, setFromAddr] = useState('no-reply@famapp.in');
  const [subject, setSubject] = useState('FamApp UPI Alert: You received ₹750.00 via UPI');
  const [body, setBody] = useState(
    'You received ₹750.00 from Rahul Verma (rahul@okaxis) via UPI. UTR: 433290184512.'
  );
  const [ingesting, setIngesting] = useState(false);
  const [ingestOutcome, setIngestOutcome] = useState<any | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadObserver = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await apiRequest('/api/admin/email-observer');
        setData(res);
        if (!qcInitialized && res?.config?.imap_username) {
          setQcEmail(res.config.imap_username);
          setQcInitialized(true);
        }
        // Keep active report refreshed if it belongs to a known payment in the updated radar
        setActiveReport((prev) => {
          if (!prev?.payment?.paymentId || !Array.isArray(res?.detection_radar)) return prev;
          const updated = (res.detection_radar as PaymentDetectionReport[]).find(
            (r) => r.payment?.paymentId === prev.payment?.paymentId
          );
          return updated ?? prev;
        });
        setError(null);
      } catch (err: any) {
        setError(err?.message ?? 'Failed to load email observer');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [qcInitialized]
  );

  useEffect(() => {
    loadObserver(false);
  }, [loadObserver]);

  useEffect(() => {
    if (syncRevision > 0) {
      loadObserver(true);
    }
  }, [syncRevision, loadObserver]);

  const radar: PaymentDetectionReport[] = useMemo(
    () => (Array.isArray(data?.detection_radar) ? data.detection_radar : []),
    [data]
  );

  const radarStats = useMemo(() => {
    let settled = 0;
    let detected = 0;
    let review = 0;
    let waiting = 0;
    for (const item of radar) {
      if (item.verdict === 'SETTLED_PAID') settled += 1;
      else if (item.verdict === 'PAYMENT_DETECTED') detected += 1;
      else if (item.verdict === 'LIKELY_MATCH_NEEDS_REVIEW' || item.verdict === 'CONFLICT_REVIEW_REQUIRED') {
        review += 1;
      } else {
        waiting += 1;
      }
    }
    return { total: radar.length, settled, detected, review, waiting };
  }, [radar]);

  const filteredObservations = useMemo(() => {
    const list: any[] = Array.isArray(data?.observations) ? data.observations : [];
    const q = logSearch.trim().toLowerCase();
    return list.filter((obs) => {
      if (logFilter === 'MATCHED' && !obs.linked_payment_id) return false;
      if (logFilter === 'UNMATCHED' && obs.linked_payment_id) return false;
      if (
        logFilter === 'REVIEW' &&
        obs.verification_status !== 'REVIEW_REQUIRED' &&
        obs.linked_payment_status !== 'REVIEW_REQUIRED'
      ) {
        return false;
      }
      if (!q) return true;
      const meta = obs.raw_metadata || {};
      const hay = [
        obs.sender_address,
        obs.extracted_reference,
        obs.extracted_utr,
        obs.linked_payment_id,
        obs.linked_order_id,
        meta.payerName,
        meta.payerVpa,
        meta.upiApp,
        obs.email_subject,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [data, logFilter, logSearch]);

  const handleQuickConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManageImap) {
      setConnResult({
        connected: false,
        error: `Signed in as @${currentUser?.username} (${currentUser?.role}). Only ADMIN / SUPER_ADMIN accounts can modify IMAP credentials.`,
      });
      return;
    }
    setQcSaving(true);
    setConnResult(null);
    try {
      const res = await apiRequest('/api/admin/email-observer/quick-connect', {
        method: 'POST',
        body: {
          imap_hostname: 'imap.gmail.com',
          imap_port: 993,
          imap_username: qcEmail.trim(),
          imap_password: qcPassword,
          allowed_sender: qcSender.trim() || 'no-reply@famapp.in',
          mailbox_folder: 'INBOX',
          polling_interval_seconds: 15,
        },
      });
      setQcPassword('');
      setConnResult({
        connected: Boolean(res.connected),
        folder: res.test_result?.folder ?? 'INBOX',
        messageCount: res.test_result?.messageCount,
        latencyMs: res.test_result?.latencyMs,
        info: res.connected
          ? `Instant IMAP IDLE push listener is active on INBOX (${res.test_result?.messageCount ?? 0} messages). Initial sync processed ${res.poll_result?.processed ?? 0} FamApp alerts.`
          : undefined,
        error: res.test_result?.error || res.error,
      });
      await loadObserver(true);
    } catch (err: any) {
      setConnResult({ connected: false, error: err?.message ?? 'Quick connect failed' });
    } finally {
      setQcSaving(false);
    }
  };

  const handleTestConnection = async () => {
    setTestingConn(true);
    setConnResult(null);
    try {
      const res = await apiRequest('/api/admin/email-observer/test-connection', { method: 'POST' });
      setConnResult(res.result);
      await loadObserver(true);
    } catch (err: any) {
      setConnResult({ connected: false, error: err?.message ?? 'Connection test failed' });
    } finally {
      setTestingConn(false);
    }
  };

  const handlePollNow = async () => {
    setPolling(true);
    try {
      const res = await apiRequest('/api/admin/email-observer/poll', { method: 'POST' });
      setConnResult({
        connected: !res.result?.error && Boolean(res.result?.polled),
        info: res.result?.polled
          ? `Polled mailbox: ${res.result.processed} new incoming alert(s) processed, ${res.result.skipped} skipped.`
          : res.result?.error || 'Configure Gmail IMAP credentials above to poll.',
      });
      await loadObserver(true);
    } catch (err: any) {
      setConnResult({ connected: false, error: err?.message ?? 'Poll failed' });
    } finally {
      setPolling(false);
    }
  };

  const handleDeepScan = async () => {
    setDeepScanning(true);
    setConnResult(null);
    try {
      const res = await apiRequest('/api/admin/email-observer/deep-scan', {
        method: 'POST',
        body: { lookback_hours: deepScanHours },
      });
      const r = res.result;
      const rec = res.reconcile;
      setConnResult({
        connected: Boolean(r?.scanned),
        info: r?.scanned
          ? `Deep Read-Only Scan (${deepScanHours}h): inspected ${r.examined} allowlisted email(s), ingested ${r.processed} new alert(s), skipped ${r.skipped} duplicates, matched ${rec?.matchedCount ?? 0} open payment(s).`
          : undefined,
        error: r?.error,
      });
      await loadObserver(true);
    } catch (err: any) {
      setConnResult({ connected: false, error: err?.message ?? 'Deep scan failed' });
    } finally {
      setDeepScanning(false);
    }
  };

  const handleReconcileAll = async () => {
    setReconciling(true);
    try {
      const res = await apiRequest('/api/admin/email-observer/reconcile-all', { method: 'POST' });
      setConnResult({
        connected: true,
        info: `Re-evaluated ${res.result?.evaluated ?? 0} unmatched alert(s): ${res.result?.matchedCount ?? 0} newly matched to open orders.`,
      });
      await loadObserver(true);
    } catch (err: any) {
      setConnResult({ connected: false, error: err?.message ?? 'Re-match failed' });
    } finally {
      setReconciling(false);
    }
  };

  const runDetectionCheck = async (overrides?: {
    payment_id?: string;
    order_id?: string;
    amount?: number;
    utr?: string;
    scan_live_mailbox?: boolean;
  }) => {
    setCheckingPayment(true);
    setCheckNotice(null);
    try {
      const trimmedId = (overrides?.payment_id ?? checkQueryId).trim();
      const parsedAmount =
        overrides?.amount !== undefined
          ? overrides.amount
          : checkAmount.trim()
          ? Number(checkAmount.trim())
          : undefined;
      const trimmedUtr = (overrides?.utr ?? checkUtr).trim();

      const payload: Record<string, unknown> = {
        scan_live_mailbox: overrides?.scan_live_mailbox ?? scanLiveBeforeCheck,
      };
      if (trimmedId) {
        if (trimmedId.startsWith('pay_')) {
          payload.payment_id = trimmedId;
        } else {
          payload.order_id = trimmedId;
        }
      }
      if (overrides?.order_id) {
        payload.order_id = overrides.order_id;
      }
      if (parsedAmount !== undefined && Number.isFinite(parsedAmount) && parsedAmount > 0) {
        payload.amount = parsedAmount;
      }
      if (trimmedUtr) {
        payload.utr = trimmedUtr;
      }

      const res = await apiRequest('/api/admin/email-observer/detect-payment', {
        method: 'POST',
        body: payload,
      });

      setActiveReport(res.report);
      if (res.live_scan) {
        if (res.live_scan.error) {
          setCheckNotice(`Checked stored observations (live IMAP scan skipped: ${res.live_scan.error})`);
        } else {
          setCheckNotice(
            `Live IMAP scan complete (${res.live_scan.processed} new alert(s)) · Forensic check updated.`
          );
        }
      }
      await loadObserver(true);
    } catch (err: any) {
      setCheckNotice(err?.message ?? 'Payment detection check failed');
    } finally {
      setCheckingPayment(false);
    }
  };

  const handleSelectOrderForCheck = (paymentId: string) => {
    setSelectedOrderKey(paymentId);
    if (!paymentId) return;
    const item = radar.find((r) => r.payment?.paymentId === paymentId);
    if (item?.payment) {
      setCheckQueryId(item.payment.paymentId);
      setCheckAmount(String(item.payment.amount));
      setCheckUtr(item.payment.unverifiedCustomerUtr || '');
      setActiveReport(item);
    }
  };

  const handleQuickRadarCheck = (item: PaymentDetectionReport) => {
    if (!item.payment) return;
    setSelectedOrderKey(item.payment.paymentId);
    setCheckQueryId(item.payment.paymentId);
    setCheckAmount(String(item.payment.amount));
    setCheckUtr(item.payment.unverifiedCustomerUtr || '');
    void runDetectionCheck({
      payment_id: item.payment.paymentId,
      scan_live_mailbox: scanLiveBeforeCheck,
    });
  };

  const applyBenchPreset = (preset: 'exact_ref' | 'utr_match' | 'amount_mismatch' | 'outgoing_debit') => {
    const target =
      radar.find((r) => r.payment?.paymentId === selectedOrderKey)?.payment ||
      radar.find((r) => r.payment && (r.payment.status === 'PENDING' || r.payment.status === 'OBSERVED'))
        ?.payment ||
      radar[0]?.payment;

    const amt = target ? target.amount.toFixed(2) : '750.00';
    const ref = target ? target.transactionRef : 'XRV2026TEST01';
    const utr = target?.unverifiedCustomerUtr || `4332${String(Date.now()).slice(-8)}`;
    setMsgId(`<famapp-sbx-${Date.now()}@famapp.in>`);
    setFromAddr('no-reply@famapp.in');

    if (preset === 'exact_ref') {
      setSubject(`FamApp UPI Alert: You received ₹${amt} via UPI`);
      setBody(
        `You received ₹${amt} from Aarav Sharma (aarav@okicici) via UPI. Ref: ${ref}. UTR: ${utr}.`
      );
    } else if (preset === 'utr_match') {
      setSubject(`Money received on FamApp: ₹${amt}`);
      setBody(`You received ₹${amt} from Priya Nair (priya@ybl) via PhonePe UPI. UTR: ${utr}.`);
    } else if (preset === 'amount_mismatch') {
      const wrongAmt = target ? Math.max(1, target.amount - 50).toFixed(2) : '500.00';
      setSubject(`FamApp UPI Alert: You received ₹${wrongAmt} via UPI`);
      setBody(
        `You received ₹${wrongAmt} from Kabir Mehta (kabir@paytm) via Paytm UPI. Ref: ${ref}. UTR: ${utr}.`
      );
    } else {
      setSubject(`Payment sent via FamApp: ₹${amt}`);
      setBody(`You paid ₹${amt} to Zomato via UPI. UTR: ${utr}.`);
    }
  };

  const handleIngestSample = async (e: React.FormEvent) => {
    e.preventDefault();
    setIngesting(true);
    setIngestOutcome(null);
    try {
      const res = await apiRequest('/api/admin/email-observer/ingest-sample', {
        method: 'POST',
        body: {
          message_id: msgId.trim(),
          from: fromAddr.trim(),
          subject: subject.trim(),
          body: body.trim(),
        },
      });
      setIngestOutcome(res.result);
      setMsgId(`<famapp-sbx-${Date.now()}@famapp.in>`);
      await loadObserver(true);
    } catch (err: any) {
      setIngestOutcome({ accepted: false, reason: err?.message ?? 'Failed to parse email' });
    } finally {
      setIngesting(false);
    }
  };

  const watcher = data?.realtime_watcher;
  const needsPasswordReentry = Boolean(data?.config?.imap_password_needs_reentry);
  const isLiveIdle = watcher?.state === 'LISTENING' && !needsPasswordReentry;
  const hasUsablePassword = Boolean(data?.config?.has_imap_password) && !needsPasswordReentry;

  const statusBadgeText = needsPasswordReentry
    ? 'RE-ENTER APP PASSWORD'
    : isLiveIdle
    ? 'IMAP IDLE LIVE'
    : watcher?.state || data?.state?.status || 'STANDBY';

  const statusTextColor = needsPasswordReentry
    ? 'text-amber-700 dark:text-amber-300'
    : isLiveIdle
    ? 'text-emerald-700 dark:text-emerald-300'
    : 'text-slate-600 dark:text-slate-400';

  return (
    <div className="space-y-6">
      {/* Header & Single-Line Action Bar */}
      <div className="flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
            Advanced IMAP Payment Detection System
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
            6-point forensic verification + read-only IMAP IDLE listener for{' '}
            <span className="font-mono">no-reply@famapp.in</span> UPI credits
          </p>
        </div>

        <div className="flex flex-wrap xl:flex-nowrap items-center gap-2 shrink-0">
          <div className="inline-flex items-center glass-panel rounded-lg overflow-hidden">
            <label htmlFor="deep-scan-hours" className="sr-only">
              Deep scan lookback window
            </label>
            <select
              id="deep-scan-hours"
              value={deepScanHours}
              onChange={(e) => setDeepScanHours(Number(e.target.value))}
              className="px-2.5 py-2 text-xs font-mono bg-transparent text-slate-700 dark:text-slate-200 border-r border-slate-200 dark:border-violet-500/20 focus:outline-none"
            >
              <option value={24}>24h</option>
              <option value={72}>72h</option>
              <option value={168}>7 Days</option>
            </select>
            <button
              type="button"
              onClick={handleDeepScan}
              disabled={deepScanning || !canOperateImap}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-violet-500/5 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <History className={`w-3.5 h-3.5 ${deepScanning ? 'animate-spin' : ''}`} aria-hidden="true" />
              <span>{deepScanning ? 'Scanning…' : 'Deep Scan'}</span>
            </button>
          </div>

          <button
            type="button"
            onClick={handleTestConnection}
            disabled={testingConn || !canOperateImap}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 glass-panel rounded-lg hover:border-violet-400 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            <Mail className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{testingConn ? 'Testing IMAP…' : 'Test Connection'}</span>
          </button>

          <button
            type="button"
            onClick={handlePollNow}
            disabled={polling || !canOperateImap}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 disabled:opacity-50 rounded-lg cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${polling ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Poll Mailbox Now</span>
          </button>
        </div>
      </div>

      {/* Quick Connect Gmail IMAP Card */}
      <section className="glass-panel rounded-xl p-5 border-violet-300/70 dark:border-violet-500/30">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3 pb-4 border-b border-slate-200/80 dark:border-violet-500/15">
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-lg bg-violet-100 dark:bg-violet-500/20 text-violet-700 dark:text-violet-300 flex items-center justify-center shrink-0">
              <Zap className="w-4 h-4" aria-hidden="true" />
            </div>
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                Read-Only Gmail IMAP Bridge (Instant Push + Historical Scan)
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                {needsPasswordReentry
                  ? 'Encryption key rotated since this password was stored — re-enter your 16-character Gmail App Password below to activate live detection.'
                  : 'Listens in strict readOnly: true mode for no-reply@famapp.in alerts from GPay, PhonePe, Paytm, BHIM, or FamApp.'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 text-xs font-mono shrink-0">
            <Radio
              className={`w-3.5 h-3.5 ${
                needsPasswordReentry
                  ? 'text-amber-600 dark:text-amber-400'
                  : isLiveIdle
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-slate-400'
              }`}
              aria-hidden="true"
            />
            <span className={`font-semibold ${statusTextColor}`}>{statusBadgeText}</span>
          </div>
        </div>

        {!canManageImap && (
          <div className="mt-4 p-3 rounded-lg bg-slate-50 dark:bg-[#17142B] border border-slate-200 dark:border-slate-700 text-xs text-slate-700 dark:text-slate-300 flex flex-wrap items-center justify-between gap-2">
            <span>
              Signed in as <span className="font-mono font-semibold">@{currentUser?.username}</span> ({currentUser?.role}).
              IMAP mailbox credentials are managed by <span className="font-semibold">ADMIN / SUPER_ADMIN</span> accounts;
              {canOperateImap
                ? ' live mailbox polling, deep scan, and 6-point payment detection remain enabled below.'
                : ' read-only 6-point payment detection remains enabled below.'}
            </span>
          </div>
        )}

        <form onSubmit={handleQuickConnect} className="mt-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
          <div className="md:col-span-4">
            <label htmlFor="qc-email" className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Gmail Address (IMAP Username)
            </label>
            <input
              id="qc-email"
              type="email"
              required
              disabled={!canManageImap}
              autoComplete="email"
              placeholder="your-mailbox@gmail.com"
              value={qcEmail}
              onChange={(e) => setQcEmail(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white disabled:opacity-60"
            />
          </div>

          <div className="md:col-span-4">
            <label htmlFor="qc-password" className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Gmail 16-Char App Password{' '}
              {needsPasswordReentry ? (
                <span className="text-amber-700 dark:text-amber-400 font-semibold">(Re-entry required)</span>
              ) : hasUsablePassword ? (
                <span className="text-emerald-700 dark:text-emerald-400 font-normal">(Encrypted saved)</span>
              ) : null}
            </label>
            <input
              id="qc-password"
              type="password"
              required={!hasUsablePassword}
              disabled={!canManageImap}
              autoComplete="new-password"
              placeholder={
                hasUsablePassword
                  ? 'Leave blank to keep encrypted password, or enter new'
                  : 'xxxx xxxx xxxx xxxx (spaces auto-stripped)'
              }
              value={qcPassword}
              onChange={(e) => setQcPassword(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white disabled:opacity-60"
            />
          </div>

          <div className="md:col-span-2">
            <label htmlFor="qc-sender" className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Alert Sender
            </label>
            <input
              id="qc-sender"
              type="email"
              required
              disabled={!canManageImap}
              value={qcSender}
              onChange={(e) => setQcSender(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white disabled:opacity-60"
            />
          </div>

          <div className="md:col-span-2">
            <button
              type="submit"
              disabled={qcSaving || !canManageImap}
              title={!canManageImap ? 'Requires ADMIN or SUPER_ADMIN role' : undefined}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 disabled:opacity-50 rounded-lg cursor-pointer whitespace-nowrap"
            >
              <Lock className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{qcSaving ? 'Connecting…' : canManageImap ? 'Connect Live' : 'Admin Only'}</span>
            </button>
          </div>
        </form>
      </section>

      {connResult && (
        <div
          className={`p-4 rounded-xl border text-xs flex items-start gap-2.5 ${
            connResult.connected
              ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
              : 'bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200'
          }`}
        >
          {connResult.connected ? (
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          ) : (
            <XCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          )}
          <div>
            <p className="font-semibold">
              {connResult.connected ? 'Read-Only IMAP Operation Complete' : 'IMAP Status Notice'}
            </p>
            <p className="mt-0.5">
              {connResult.info ||
                connResult.error ||
                `Connected to folder ${connResult.folder} (${connResult.messageCount ?? 0} messages, ${connResult.latencyMs}ms).`}
            </p>
          </div>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200"
        >
          {error}
        </div>
      )}

      {/* Email Monitor Telemetry Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3">
        <div className="lg:col-span-2 glass-panel rounded-xl px-4 py-3 text-xs">
          <span className="block text-slate-500 dark:text-slate-400">Last Successful Fetch</span>
          <span className="mt-1 block font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
            {formatTimestamp(data?.state?.last_success_at)}
          </span>
        </div>
        <div className="lg:col-span-2 glass-panel rounded-xl px-4 py-3 text-xs">
          <span className="block text-slate-500 dark:text-slate-400">Last Processed Email</span>
          <span className="mt-1 block font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
            {formatTimestamp(data?.state?.last_processed_email_at)}
          </span>
        </div>
        <div className="glass-panel rounded-xl px-4 py-3 text-xs">
          <span className="block text-slate-500 dark:text-slate-400">Processed Emails</span>
          <span className="mt-1 block font-mono text-base font-bold tabular-nums text-emerald-700 dark:text-emerald-400">
            {data?.state?.processed_count ?? 0}
          </span>
        </div>
        <div className="glass-panel rounded-xl px-4 py-3 text-xs">
          <span className="block text-slate-500 dark:text-slate-400">Parsing Errors</span>
          <span className="mt-1 block font-mono text-base font-bold tabular-nums text-amber-700 dark:text-amber-300">
            {data?.state?.parse_errors_count ?? 0}
          </span>
        </div>
        <div className="glass-panel rounded-xl px-4 py-3 text-xs">
          <span className="block text-slate-500 dark:text-slate-400">Duplicate Emails</span>
          <span className="mt-1 block font-mono text-base font-bold tabular-nums text-slate-900 dark:text-white">
            {data?.state?.duplicate_skipped ?? 0}
          </span>
        </div>
        <div className="glass-panel rounded-xl px-4 py-3 text-xs">
          <span className="block text-slate-500 dark:text-slate-400">Connection Failures</span>
          <span className="mt-1 block font-mono text-base font-bold tabular-nums text-rose-700 dark:text-rose-400">
            {data?.state?.connection_failures_count ?? 0}
          </span>
        </div>
      </div>

      {/* ADVANCED PAYMENT DETECTION CHECKER ("Is Payment Done or Not?") */}
      <section className="glass-panel rounded-xl p-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pb-4 border-b border-slate-200/80 dark:border-violet-500/15">
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-lg bg-violet-100 dark:bg-violet-500/20 text-violet-700 dark:text-violet-300 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-4 h-4" aria-hidden="true" />
            </div>
            <div>
              <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                Check If Payment Is Done (6-Point Forensic Detector)
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                Pick any order or enter a Payment ID, Order ID, Amount, or 12-digit UTR to inspect all 6 IMAP verification signals in real time.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-4 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
            <span>
              Detected:{' '}
              <strong className="text-violet-700 dark:text-violet-300">{radarStats.detected}</strong>
            </span>
            <span>
              Settled:{' '}
              <strong className="text-emerald-700 dark:text-emerald-300">{radarStats.settled}</strong>
            </span>
            <span>
              Review:{' '}
              <strong className="text-amber-700 dark:text-amber-300">{radarStats.review}</strong>
            </span>
          </div>
        </div>

        <div className="mt-5 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left: Detection Query Form */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void runDetectionCheck();
            }}
            className="lg:col-span-5 space-y-3"
          >
            <div>
              <label
                htmlFor="det-order-select"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                Quick-Select Recent Order
              </label>
              <select
                id="det-order-select"
                value={selectedOrderKey}
                onChange={(e) => handleSelectOrderForCheck(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              >
                <option value="">-- Manual lookup (Payment ID / Amount / UTR) --</option>
                {radar.map((item) =>
                  item.payment ? (
                    <option key={item.payment.paymentId} value={item.payment.paymentId}>
                      {item.payment.orderId} · {formatCurrency(item.payment.amount, item.payment.currency)} ·{' '}
                      {item.verdictLabel}
                    </option>
                  ) : null
                )}
              </select>
            </div>

            <div>
              <label
                htmlFor="det-payment-id"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                Payment ID or Order ID
              </label>
              <input
                id="det-payment-id"
                type="text"
                placeholder="pay_... or ORD-..."
                value={checkQueryId}
                onChange={(e) => {
                  setCheckQueryId(e.target.value);
                  setSelectedOrderKey('');
                }}
                className="w-full px-3 py-2 text-xs font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="det-amount"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                >
                  Expected Amount (₹)
                </label>
                <input
                  id="det-amount"
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="750.00"
                  value={checkAmount}
                  onChange={(e) => setCheckAmount(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                />
              </div>
              <div>
                <label
                  htmlFor="det-utr"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                >
                  12-Digit UTR (Optional)
                </label>
                <input
                  id="det-utr"
                  type="text"
                  placeholder="433290184512"
                  value={checkUtr}
                  onChange={(e) => setCheckUtr(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                />
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 pt-1 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={scanLiveBeforeCheck}
                onChange={(e) => setScanLiveBeforeCheck(e.target.checked)}
                className="rounded border-slate-300 dark:border-slate-600 text-violet-700 focus:ring-violet-600"
              />
              <span>Run live read-only IMAP scan before evaluating</span>
            </label>

            <button
              type="submit"
              disabled={checkingPayment || (!checkQueryId.trim() && !checkAmount.trim() && !checkUtr.trim())}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 disabled:opacity-50 rounded-lg cursor-pointer"
            >
              <Search className={`w-3.5 h-3.5 ${checkingPayment ? 'animate-spin' : ''}`} aria-hidden="true" />
              <span>{checkingPayment ? 'Running 6-Point Forensic Check…' : 'Check Payment Status'}</span>
            </button>

            {checkNotice && (
              <p className="text-[11px] font-mono text-slate-600 dark:text-slate-400">{checkNotice}</p>
            )}
          </form>

          {/* Right: Forensic Verdict + 6-Signal Checklist */}
          <div className="lg:col-span-7">
            {!activeReport ? (
              <div className="rounded-xl border border-dashed border-slate-300 dark:border-violet-500/25 p-6 text-center space-y-2">
                <Radar className="w-6 h-6 mx-auto text-violet-600 dark:text-violet-400" aria-hidden="true" />
                <p className="text-sm font-semibold text-slate-900 dark:text-white">
                  Select an order or click Check Now on Detection Radar
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                  The forensic engine cross-checks allowlisted sender, credit direction, exact amount, reference/UTR match, payment window, and duplicate UTR protection.
                </p>
              </div>
            ) : (
              <div
                className={`rounded-xl border p-5 space-y-4 ${verdictStyle(activeReport.verdict).border} ${
                  verdictStyle(activeReport.verdict).bg
                }`}
              >
                <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    {verdictStyle(activeReport.verdict).icon === 'check' && (
                      <CheckCircle2
                        className={`w-5 h-5 shrink-0 mt-0.5 ${verdictStyle(activeReport.verdict).text}`}
                        aria-hidden="true"
                      />
                    )}
                    {verdictStyle(activeReport.verdict).icon === 'warn' && (
                      <AlertTriangle
                        className={`w-5 h-5 shrink-0 mt-0.5 ${verdictStyle(activeReport.verdict).text}`}
                        aria-hidden="true"
                      />
                    )}
                    {verdictStyle(activeReport.verdict).icon === 'fail' && (
                      <XCircle
                        className={`w-5 h-5 shrink-0 mt-0.5 ${verdictStyle(activeReport.verdict).text}`}
                        aria-hidden="true"
                      />
                    )}
                    {verdictStyle(activeReport.verdict).icon === 'clock' && (
                      <Clock
                        className={`w-5 h-5 shrink-0 mt-0.5 ${verdictStyle(activeReport.verdict).text}`}
                        aria-hidden="true"
                      />
                    )}
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h4
                          className={`font-display text-sm font-bold ${verdictStyle(activeReport.verdict).text}`}
                        >
                          {activeReport.verdictLabel}
                        </h4>
                        <span className="font-mono text-xs font-semibold tabular-nums text-slate-700 dark:text-slate-200">
                          {activeReport.passedSignals}/{activeReport.totalSignals} signals passed
                        </span>
                      </div>
                      <p className="text-xs text-slate-700 dark:text-slate-300 mt-1">{activeReport.summary}</p>
                    </div>
                  </div>

                  {activeReport.payment && onOpenCheckout && (
                    <button
                      type="button"
                      onClick={() => onOpenCheckout(activeReport.payment!.paymentId)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-violet-700 dark:text-violet-300 bg-white/80 dark:bg-[#17142B] border border-violet-300 dark:border-violet-500/40 rounded-lg hover:border-violet-500 cursor-pointer shrink-0 whitespace-nowrap"
                    >
                      <span>Open Checkout</span>
                      <ExternalLink className="w-3 h-3" aria-hidden="true" />
                    </button>
                  )}
                </div>

                {/* 6-Point Forensic Signal Grid */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {activeReport.signals.map((sig) => (
                    <div
                      key={sig.key}
                      className="rounded-lg bg-white/90 dark:bg-[#141126] border border-slate-200/80 dark:border-violet-500/20 p-2.5 flex items-start gap-2"
                    >
                      {sig.state === 'PASS' ? (
                        <CheckCircle2
                          className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5"
                          aria-hidden="true"
                        />
                      ) : sig.state === 'FAIL' ? (
                        <XCircle
                          className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5"
                          aria-hidden="true"
                        />
                      ) : (
                        <Clock
                          className="w-4 h-4 text-slate-400 dark:text-slate-500 shrink-0 mt-0.5"
                          aria-hidden="true"
                        />
                      )}
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs font-semibold text-slate-900 dark:text-white">
                            {sig.label}
                          </span>
                          <span
                            className={`font-mono text-[10px] font-semibold ${
                              sig.state === 'PASS'
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : sig.state === 'FAIL'
                                ? 'text-rose-700 dark:text-rose-400'
                                : 'text-slate-500'
                            }`}
                          >
                            {sig.state}
                          </span>
                        </div>
                        <p className="text-[11px] font-mono text-slate-600 dark:text-slate-400 truncate mt-0.5">
                          {sig.detail}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Matched Email Metadata Strip */}
                {activeReport.matchedObservation && (
                  <div className="pt-3 border-t border-slate-200/80 dark:border-violet-500/20 grid grid-cols-2 sm:grid-cols-4 gap-3 text-[11px] font-mono">
                    <div>
                      <span className="block text-slate-500 dark:text-slate-400">Payer / App</span>
                      <span className="text-slate-900 dark:text-slate-100 font-semibold">
                        {activeReport.matchedObservation.payerName ||
                          activeReport.matchedObservation.payerVpa ||
                          'UPI Payer'}
                        {activeReport.matchedObservation.upiApp
                          ? ` · ${activeReport.matchedObservation.upiApp}`
                          : ''}
                      </span>
                    </div>
                    <div>
                      <span className="block text-slate-500 dark:text-slate-400">Email Amount</span>
                      <span className="text-slate-900 dark:text-slate-100 font-semibold tabular-nums">
                        {activeReport.matchedObservation.extractedAmount !== null
                          ? formatCurrency(
                              activeReport.matchedObservation.extractedAmount,
                              activeReport.matchedObservation.extractedCurrency
                            )
                          : '—'}
                      </span>
                    </div>
                    <div>
                      <span className="block text-slate-500 dark:text-slate-400">Extracted UTR</span>
                      <span className="text-slate-900 dark:text-slate-100 font-semibold">
                        {activeReport.matchedObservation.extractedUtr || '—'}
                      </span>
                    </div>
                    <div>
                      <span className="block text-slate-500 dark:text-slate-400">Observed At</span>
                      <span className="text-slate-900 dark:text-slate-100">
                        {formatTimestamp(
                          activeReport.matchedObservation.emailDate || activeReport.matchedObservation.createdAt
                        )}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* 3-TAB OPERATIONAL WORKSPACE */}
      <section className="glass-panel rounded-xl overflow-hidden">
        <div className="px-5 pt-4 border-b border-slate-200/80 dark:border-violet-500/15 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-6" role="tablist" aria-label="IMAP Detection Workspace">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'radar'}
              onClick={() => setActiveTab('radar')}
              className={`pb-3 text-xs font-semibold border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                activeTab === 'radar'
                  ? 'border-violet-700 text-violet-700 dark:border-violet-400 dark:text-violet-300'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              Detection Radar ({radar.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'logs'}
              onClick={() => setActiveTab('logs')}
              className={`pb-3 text-xs font-semibold border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                activeTab === 'logs'
                  ? 'border-violet-700 text-violet-700 dark:border-violet-400 dark:text-violet-300'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              Observation Logs ({data?.observations?.length ?? 0})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'emails'}
              onClick={() => setActiveTab('emails')}
              className={`pb-3 text-xs font-semibold border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                activeTab === 'emails'
                  ? 'border-violet-700 text-violet-700 dark:border-violet-400 dark:text-violet-300'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              FamApp Emails ({data?.parsed_emails?.length ?? 0})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'bench'}
              onClick={() => setActiveTab('bench')}
              className={`pb-3 text-xs font-semibold border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                activeTab === 'bench'
                  ? 'border-violet-700 text-violet-700 dark:border-violet-400 dark:text-violet-300'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              IMAP Config &amp; Test Bench
            </button>
          </div>

          {activeTab === 'radar' && (
            <div className="pb-3 flex items-center gap-2">
              <button
                type="button"
                onClick={handleReconcileAll}
                disabled={reconciling}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-violet-700 dark:text-violet-300 border border-violet-300 dark:border-violet-500/40 rounded-lg hover:bg-violet-500/5 cursor-pointer whitespace-nowrap"
              >
                <Sparkles className={`w-3.5 h-3.5 ${reconciling ? 'animate-spin' : ''}`} aria-hidden="true" />
                <span>{reconciling ? 'Re-Matching…' : 'Re-Match Unmatched'}</span>
              </button>
            </div>
          )}

          {activeTab === 'logs' && (
            <div className="pb-3 flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center border border-slate-300 dark:border-slate-700 rounded-lg overflow-hidden text-[11px] font-medium">
                {(['ALL', 'MATCHED', 'UNMATCHED', 'REVIEW'] as LogFilter[]).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setLogFilter(f)}
                    className={`px-2.5 py-1 cursor-pointer ${
                      logFilter === f
                        ? 'bg-violet-700 text-white'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-violet-500/5'
                    }`}
                  >
                    {f === 'ALL' ? 'All' : f === 'MATCHED' ? 'Matched' : f === 'UNMATCHED' ? 'Unmatched' : 'Review'}
                  </button>
                ))}
              </div>
              <input
                type="search"
                placeholder="Search UTR, payer, ref…"
                value={logSearch}
                onChange={(e) => setLogSearch(e.target.value)}
                className="px-2.5 py-1 text-xs rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white w-44"
              />
            </div>
          )}
        </div>

        {/* TAB 1: DETECTION RADAR */}
        {activeTab === 'radar' && (
          <div>
            {loading ? (
              <div className="p-6">
                <SkeletonRows rows={4} />
              </div>
            ) : radar.length === 0 ? (
              <EmptyState
                title="No payments in Detection Radar"
                description="Generate a sandbox QR or create a payment to watch live 6-point IMAP payment detection verdicts appear here."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200/80 dark:border-violet-500/15 text-xs text-slate-500 dark:text-slate-400">
                      <th className="py-3 px-5 font-medium">Order / Reference</th>
                      <th className="py-3 px-4 font-medium text-right">Amount</th>
                      <th className="py-3 px-4 font-medium">Gateway Status</th>
                      <th className="py-3 px-4 font-medium">IMAP Detection Verdict</th>
                      <th className="py-3 px-4 font-medium text-center">Signals</th>
                      <th className="py-3 px-4 font-medium">Matched Payer / UTR</th>
                      <th className="py-3 px-5 font-medium text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/60 dark:divide-violet-500/10 text-xs">
                    {radar.map((item) => {
                      if (!item.payment) return null;
                      const style = verdictStyle(item.verdict);
                      return (
                        <tr key={item.payment.paymentId} className="hover:bg-violet-500/5">
                          <td className="py-3 px-5">
                            <div className="font-semibold text-slate-900 dark:text-slate-100">
                              {item.payment.orderId}
                            </div>
                            <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                              {item.payment.transactionRef} · {item.payment.paymentId}
                            </div>
                          </td>
                          <td className="py-3 px-4 font-mono font-semibold text-right tabular-nums text-slate-900 dark:text-slate-100 whitespace-nowrap">
                            {formatCurrency(item.payment.amount, item.payment.currency)}
                          </td>
                          <td className="py-3 px-4">
                            <PaymentStatusText status={item.payment.status} />
                          </td>
                          <td className="py-3 px-4">
                            <span className={`font-semibold ${style.text}`}>{item.verdictLabel}</span>
                          </td>
                          <td className="py-3 px-4 font-mono text-center tabular-nums text-slate-700 dark:text-slate-200">
                            {item.passedSignals}/{item.totalSignals}
                          </td>
                          <td className="py-3 px-4 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                            {item.matchedObservation ? (
                              <div>
                                <div className="text-slate-900 dark:text-slate-100 font-sans font-medium">
                                  {item.matchedObservation.payerName ||
                                    item.matchedObservation.payerVpa ||
                                    item.matchedObservation.senderAddress}
                                </div>
                                <div>UTR: {item.matchedObservation.extractedUtr || '—'}</div>
                              </div>
                            ) : (
                              <span className="text-slate-400">No email match yet</span>
                            )}
                          </td>
                          <td className="py-3 px-5 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => handleQuickRadarCheck(item)}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-violet-700 dark:text-violet-300 border border-violet-300 dark:border-violet-500/40 rounded-lg hover:bg-violet-500/10 cursor-pointer"
                            >
                              <Search className="w-3 h-3" aria-hidden="true" />
                              <span>Check Now</span>
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* TAB 2: OBSERVATION LOGS */}
        {activeTab === 'logs' && (
          <div>
            {loading ? (
              <div className="p-6">
                <SkeletonRows rows={4} />
              </div>
            ) : filteredObservations.length === 0 ? (
              <EmptyState
                title="No matching payment observations"
                description="Connect your Gmail IMAP above, run a Deep Scan, or trigger a sample no-reply@famapp.in alert in the test bench."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200/80 dark:border-violet-500/15 text-xs text-slate-500 dark:text-slate-400">
                      <th className="py-3 px-5 font-medium">Sender &amp; Payer</th>
                      <th className="py-3 px-4 font-medium">UPI App / Ref &amp; UTR</th>
                      <th className="py-3 px-4 font-medium text-right">Amount</th>
                      <th className="py-3 px-4 font-medium">Linked Payment</th>
                      <th className="py-3 px-4 font-medium">State</th>
                      <th className="py-3 px-5 font-medium">Timestamp</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/60 dark:divide-violet-500/10 text-xs">
                    {filteredObservations.map((obs: any) => {
                      const meta = obs.raw_metadata || {};
                      return (
                        <tr key={obs.id} className="hover:bg-violet-500/5">
                          <td className="py-3 px-5">
                            <div className="font-semibold text-slate-900 dark:text-slate-100">
                              {meta.payerName || meta.payerVpa || obs.source}
                            </div>
                            <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                              {meta.payerVpa ? `${meta.payerVpa} · ` : ''}
                              {obs.sender_address || '—'}
                            </div>
                          </td>
                          <td className="py-3 px-4 font-mono">
                            <div className="text-slate-900 dark:text-slate-100">
                              {meta.upiApp ? `${meta.upiApp}` : 'UPI'}
                              {obs.extracted_reference ? ` · ${obs.extracted_reference}` : ''}
                            </div>
                            <div className="text-[11px] text-slate-500">UTR: {obs.extracted_utr || '—'}</div>
                          </td>
                          <td className="py-3 px-4 font-mono font-semibold text-right tabular-nums text-slate-900 dark:text-slate-100">
                            {obs.extracted_amount !== null
                              ? formatCurrency(obs.extracted_amount, obs.extracted_currency)
                              : '—'}
                          </td>
                          <td className="py-3 px-4 font-mono text-slate-700 dark:text-slate-300">
                            {obs.linked_payment_id ? (
                              <div>
                                {onOpenCheckout ? (
                                  <button
                                    type="button"
                                    onClick={() => onOpenCheckout(obs.linked_payment_id)}
                                    className="text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
                                  >
                                    {obs.linked_payment_id}
                                  </button>
                                ) : (
                                  <div>{obs.linked_payment_id}</div>
                                )}
                                <div className="mt-0.5">
                                  <PaymentStatusText status={obs.linked_payment_status} />
                                </div>
                              </div>
                            ) : (
                              <span className="text-slate-400">Unmatched</span>
                            )}
                          </td>
                          <td className="py-3 px-4 font-mono font-semibold text-violet-700 dark:text-violet-300">
                            {obs.verification_status}
                          </td>
                          <td className="py-3 px-5 font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                            {formatTimestamp(obs.created_at)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* TAB 3: PARSED FAMAPP EMAILS (ALL 8 FIELDS) */}
        {activeTab === 'emails' && (
          <div>
            {loading ? (
              <div className="p-6">
                <SkeletonRows rows={4} />
              </div>
            ) : !Array.isArray(data?.parsed_emails) || data.parsed_emails.length === 0 ? (
              <EmptyState
                title="No parsed FamApp payment emails yet"
                description="Incoming FamApp notifications extract Receiver, Sender, Amount, FamApp Txn ID, Bank UTR, Date, Time, and Updated Balance here."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200/80 dark:border-violet-500/15 text-xs text-slate-500 dark:text-slate-400">
                      <th className="py-3 px-5 font-medium">Receiver / Sender</th>
                      <th className="py-3 px-4 font-medium text-right">Received</th>
                      <th className="py-3 px-4 font-medium">FamApp Txn ID</th>
                      <th className="py-3 px-4 font-medium">Bank UTR</th>
                      <th className="py-3 px-4 font-medium">Date &amp; Time</th>
                      <th className="py-3 px-4 font-medium text-right">Updated Balance</th>
                      <th className="py-3 px-5 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/60 dark:divide-violet-500/10 text-xs">
                    {data.parsed_emails.map((em: any) => (
                      <tr key={em.id} className="hover:bg-violet-500/5">
                        <td className="py-3 px-5">
                          <div className="font-semibold text-slate-900 dark:text-white">
                            {em.sender_name || 'UPI Sender'}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            To: {em.receiver_name || 'Merchant'} · {em.sender_address}
                          </div>
                        </td>
                        <td className="py-3 px-4 font-mono font-semibold text-right tabular-nums text-slate-900 dark:text-white whitespace-nowrap">
                          {em.received_amount !== null ? formatCurrency(em.received_amount, 'INR') : '—'}
                        </td>
                        <td className="py-3 px-4 font-mono text-slate-700 dark:text-slate-300">
                          {em.famapp_transaction_id || '—'}
                        </td>
                        <td className="py-3 px-4 font-mono font-semibold text-slate-900 dark:text-white">
                          {em.utr || '—'}
                        </td>
                        <td className="py-3 px-4 font-mono text-slate-600 dark:text-slate-400 whitespace-nowrap">
                          {em.payment_date || '—'} {em.payment_time || ''}
                        </td>
                        <td className="py-3 px-4 font-mono text-right tabular-nums text-slate-700 dark:text-slate-300 whitespace-nowrap">
                          {em.updated_balance !== null ? formatCurrency(em.updated_balance, 'INR') : '—'}
                        </td>
                        <td className="py-3 px-5 font-mono font-semibold text-violet-700 dark:text-violet-300">
                          {em.verification_status}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* TAB 4: IMAP CONFIG & TEST BENCH */}
        {activeTab === 'bench' && (
          <div className="p-6 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* Observer Health & Config */}
            <div className="lg:col-span-5 space-y-3">
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                Mailbox Configuration &amp; Live Listener
              </h3>
              {loading || !data ? (
                <SkeletonRows rows={4} />
              ) : (
                <dl className="divide-y divide-slate-200/80 dark:divide-violet-500/15 text-xs">
                  <div className="py-2.5 flex justify-between gap-2">
                    <dt className="text-slate-500 dark:text-slate-400">Observer Status</dt>
                    <dd className={`font-mono font-semibold ${statusTextColor}`}>{data.state.status}</dd>
                  </div>
                  <div className="py-2.5 flex justify-between gap-2">
                    <dt className="text-slate-500 dark:text-slate-400">Real-Time Push (IMAP IDLE)</dt>
                    <dd className="font-mono text-slate-900 dark:text-slate-100 tabular-nums">
                      {watcher?.state ?? 'STANDBY'} · {watcher?.pushEventsReceived ?? 0} pushes
                    </dd>
                  </div>
                  <div className="py-2.5 flex justify-between gap-2">
                    <dt className="text-slate-500 dark:text-slate-400">IMAP Host &amp; Account</dt>
                    <dd className="font-mono text-slate-900 dark:text-slate-100 text-right truncate max-w-[60%]">
                      {data.config.imap_username
                        ? `${data.config.imap_username} (${data.config.imap_hostname}:${data.config.imap_port})`
                        : `${data.config.imap_hostname || 'imap.gmail.com'}:${data.config.imap_port}`}
                    </dd>
                  </div>
                  <div className="py-2.5 flex justify-between gap-2">
                    <dt className="text-slate-500 dark:text-slate-400">Folder / Fallback Poll</dt>
                    <dd className="font-mono text-slate-900 dark:text-slate-100">
                      {data.config.mailbox_folder} · {data.config.polling_interval_seconds}s · Read-Only
                    </dd>
                  </div>
                  <div className="py-2.5 flex justify-between gap-2">
                    <dt className="text-slate-500 dark:text-slate-400">Processed / Duplicates Skipped</dt>
                    <dd className="font-mono text-slate-900 dark:text-slate-100 tabular-nums">
                      {data.state.processed_count ?? 0} / {data.state.duplicate_skipped ?? 0}
                    </dd>
                  </div>
                  <div className="py-2.5 flex justify-between gap-2">
                    <dt className="text-slate-500 dark:text-slate-400">Last Successful Poll</dt>
                    <dd className="font-mono text-slate-900 dark:text-slate-100">
                      {formatTimestamp(data.state.last_success_at)}
                    </dd>
                  </div>
                  <div className="py-3">
                    <dt className="text-slate-500 dark:text-slate-400 mb-1.5">Allowlisted Senders</dt>
                    <dd className="font-mono text-[11px] text-violet-700 dark:text-violet-300 space-y-1">
                      {data.config.allowed_sender_addresses.length > 0
                        ? data.config.allowed_sender_addresses.map((addr: string) => <div key={addr}>{addr}</div>)
                        : 'No allowlisted senders configured'}
                    </dd>
                  </div>
                </dl>
              )}
            </div>

            {/* Parser Test Bench with Quick-Fill Scenario Presets */}
            <div className="lg:col-span-7 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <div>
                  <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                    Live Alert &amp; Parser Test Bench
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    Simulate incoming <span className="font-mono">no-reply@famapp.in</span> alerts against your latest order to test the 6-point forensic detector.
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => applyBenchPreset('exact_ref')}
                  className="px-2.5 py-1.5 text-[11px] font-medium text-violet-700 dark:text-violet-300 border border-violet-300 dark:border-violet-500/40 rounded-lg hover:bg-violet-500/5 cursor-pointer"
                >
                  Preset: Exact Ref Match
                </button>
                <button
                  type="button"
                  onClick={() => applyBenchPreset('utr_match')}
                  className="px-2.5 py-1.5 text-[11px] font-medium text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-violet-500/5 cursor-pointer"
                >
                  Preset: UTR + Amount
                </button>
                <button
                  type="button"
                  onClick={() => applyBenchPreset('amount_mismatch')}
                  className="px-2.5 py-1.5 text-[11px] font-medium text-amber-700 dark:text-amber-300 border border-amber-300 dark:border-amber-700/60 rounded-lg hover:bg-amber-500/5 cursor-pointer"
                >
                  Preset: Amount Mismatch
                </button>
                <button
                  type="button"
                  onClick={() => applyBenchPreset('outgoing_debit')}
                  className="px-2.5 py-1.5 text-[11px] font-medium text-slate-600 dark:text-slate-400 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-500/5 cursor-pointer"
                >
                  Preset: Outgoing Debit (Ignored)
                </button>
              </div>

              <form onSubmit={handleIngestSample} className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label
                      htmlFor="obs-from"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                    >
                      Sender Address
                    </label>
                    <input
                      id="obs-from"
                      type="email"
                      required
                      value={fromAddr}
                      onChange={(e) => setFromAddr(e.target.value)}
                      className="w-full px-3 py-2 text-xs font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="obs-msgid"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                    >
                      Message-ID (Duplicate Check)
                    </label>
                    <input
                      id="obs-msgid"
                      type="text"
                      required
                      value={msgId}
                      onChange={(e) => setMsgId(e.target.value)}
                      className="w-full px-3 py-2 text-xs font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="obs-subject"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                  >
                    Email Subject
                  </label>
                  <input
                    id="obs-subject"
                    type="text"
                    required
                    value={subject}
                    onChange={(e) => setSubject(e.target.value)}
                    className="w-full px-3 py-2 text-xs rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                  />
                </div>

                <div>
                  <label
                    htmlFor="obs-body"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                  >
                    Email Body Text
                  </label>
                  <textarea
                    id="obs-body"
                    rows={3}
                    required
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                    className="w-full px-3 py-2 text-xs font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                  />
                </div>

                <button
                  type="submit"
                  disabled={ingesting}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 disabled:opacity-60 rounded-lg cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>{ingesting ? 'Parsing & Broadcasting…' : 'Trigger Sample Incoming Payment Alert'}</span>
                </button>
              </form>

              {ingestOutcome && (
                <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-[#19162E] border border-slate-200 dark:border-violet-500/20 text-xs space-y-1">
                  <p className="font-semibold text-slate-900 dark:text-white">
                    {ingestOutcome.duplicate
                      ? 'Duplicate Message Ignored'
                      : ingestOutcome.accepted
                      ? `Observation Stored · Outcome: ${ingestOutcome.decision?.outcome}`
                      : 'Email Rejected'}
                  </p>
                  <p className="text-slate-600 dark:text-slate-300">
                    {ingestOutcome.reason || ingestOutcome.decision?.notes}
                  </p>
                  {ingestOutcome.parsed && (
                    <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      Amount={ingestOutcome.parsed.extractedAmount ?? '—'} · Payer=
                      {ingestOutcome.parsed.extractedPayerName ?? '—'} · App=
                      {ingestOutcome.parsed.inferredUpiApp ?? '—'} · UTR=
                      {ingestOutcome.parsed.extractedUtr ?? '—'}
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Observation-Only Security Boundary Notice */}
      <div className="glass-panel rounded-xl p-4 flex items-start gap-3 text-xs text-slate-700 dark:text-slate-300">
        <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
        <p>
          <strong className="text-slate-900 dark:text-white">Observation-Only Security Boundary:</strong> Mailboxes are
          opened exclusively in <span className="font-mono">readOnly: true</span> IMAP mode with AES-256-GCM encrypted
          credentials. Detected <span className="font-mono">no-reply@famapp.in</span> emails transition orders to{' '}
          <span className="font-mono font-semibold">OBSERVED</span> or{' '}
          <span className="font-mono font-semibold">REVIEW_REQUIRED</span> — they <strong>never</strong> mark a
          payment <span className="font-mono font-semibold">PAID</span> without authoritative bank/provider settlement.
        </p>
      </div>
    </div>
  );
}
