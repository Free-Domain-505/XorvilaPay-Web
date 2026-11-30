import React, { useCallback, useEffect, useState } from 'react';
import { Download, Search } from 'lucide-react';
import { apiRequest, downloadCsvExport, formatTimestamp } from '../services/apiClient';
import { EmptyState, SeverityText, SkeletonRows } from '../components/StatusIndicator';
import type { AuditLogItem } from '../types/xorvila';

const CATEGORIES = [
  'ALL',
  'AUTHENTICATION',
  'API_REQUESTS',
  'PAYMENT_EVENTS',
  'EMAIL_OBSERVER',
  'RECONCILIATION',
  'WEBHOOKS',
  'SETTINGS_CHANGES',
  'API_KEY_CHANGES',
  'WORKER_ERRORS',
];

const SEVERITIES = ['ALL', 'INFO', 'WARNING', 'ERROR', 'CRITICAL'];

export function LogsPage() {
  const [logs, setLogs] = useState<AuditLogItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('ALL');
  const [severity, setSeverity] = useState('ALL');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [selected, setSelected] = useState<AuditLogItem | null>(null);

  const loadLogs = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (search.trim()) qs.set('search', search.trim());
      if (category !== 'ALL') qs.set('category', category);
      if (severity !== 'ALL') qs.set('severity', severity);
      if (dateFrom) qs.set('dateFrom', dateFrom);
      if (dateTo) qs.set('dateTo', dateTo);
      const res = await apiRequest<{ logs: AuditLogItem[] }>(`/api/admin/logs?${qs.toString()}`);
      setLogs(res.logs);
    } catch {
      setLogs([]);
    } finally {
      setLoading(false);
    }
  }, [search, category, severity, dateFrom, dateTo]);

  useEffect(() => {
    loadLogs();
  }, [loadLogs]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
            Logs &amp; Append-Only Audit Trail
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
            Immutable operational history with automatic secret redaction across auth, payments, email observer, and webhooks
          </p>
        </div>
        <button
          type="button"
          onClick={() => downloadCsvExport('/api/admin/logs/export', 'xorvila-pay-audit-logs.csv')}
          className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-lg self-start sm:self-auto cursor-pointer"
        >
          <Download className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Export Audit CSV</span>
        </button>
      </div>

      {/* Filters */}
      <section className="glass-panel rounded-xl p-4 grid grid-cols-1 md:grid-cols-12 gap-3">
        <div className="md:col-span-4 relative">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
          <input
            type="search"
            aria-label="Search audit logs"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search action, entity ID, or actor…"
            className="w-full pl-9 pr-3 py-2 text-xs rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
          />
        </div>
        <div className="md:col-span-3">
          <select
            aria-label="Filter by log category"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="w-full px-3 py-2 text-xs rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
          >
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c === 'ALL' ? 'All Categories' : c.replace(/_/g, ' ')}
              </option>
            ))}
          </select>
        </div>
        <div className="md:col-span-2">
          <select
            aria-label="Filter by severity"
            value={severity}
            onChange={(e) => setSeverity(e.target.value)}
            className="w-full px-3 py-2 text-xs rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
          >
            {SEVERITIES.map((s) => (
              <option key={s} value={s}>
                {s === 'ALL' ? 'All Severities' : s}
              </option>
            ))}
          </select>
        </div>
        <div className="md:col-span-3 grid grid-cols-2 gap-2">
          <input
            type="date"
            aria-label="Log date from"
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
            className="w-full px-2 py-2 text-xs rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
          />
          <input
            type="date"
            aria-label="Log date to"
            value={dateTo}
            onChange={(e) => setDateTo(e.target.value)}
            className="w-full px-2 py-2 text-xs rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
          />
        </div>
      </section>

      {/* Logs Table */}
      <section className="glass-panel rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-6">
            <SkeletonRows rows={6} />
          </div>
        ) : logs.length === 0 ? (
          <EmptyState
            title="No audit logs matched"
            description="Adjust the category, severity, or date filters to view recorded operational events."
            actionLabel="Clear Filters"
            onAction={() => {
              setSearch('');
              setCategory('ALL');
              setSeverity('ALL');
              setDateFrom('');
              setDateTo('');
            }}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200/80 dark:border-violet-500/15 text-xs text-slate-500 dark:text-slate-400">
                  <th className="py-3 px-5 font-medium">Timestamp</th>
                  <th className="py-3 px-4 font-medium">Category</th>
                  <th className="py-3 px-4 font-medium">Severity</th>
                  <th className="py-3 px-4 font-medium">Action &amp; Entity</th>
                  <th className="py-3 px-4 font-medium">Actor / IP</th>
                  <th className="py-3 px-5 font-medium text-right">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/60 dark:divide-violet-500/10 text-xs">
                {logs.map((log) => (
                  <tr key={log.id} className="hover:bg-violet-500/5">
                    <td className="py-3 px-5 font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {formatTimestamp(log.created_at)}
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-700 dark:text-slate-300 whitespace-nowrap">
                      {log.category}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">
                      <SeverityText severity={log.severity} />
                    </td>
                    <td className="py-3 px-4">
                      <div className="font-mono font-semibold text-slate-900 dark:text-white">{log.action}</div>
                      {log.entity_id && (
                        <div className="font-mono text-[11px] text-slate-500">
                          {log.entity_type}: {log.entity_id}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-600 dark:text-slate-400">
                      <div>{log.actor_email || 'system'}</div>
                      <div>{log.ip_address || '—'}</div>
                    </td>
                    <td className="py-3 px-5 text-right">
                      <button
                        type="button"
                        onClick={() => setSelected(log)}
                        className="text-xs font-medium text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
                      >
                        Inspect
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {selected && (
        <section className="glass-panel rounded-xl p-5 space-y-2">
          <div className="flex items-center justify-between">
            <h4 className="font-mono text-xs font-semibold text-slate-900 dark:text-white">
              Audit Event · {selected.action} ({selected.id})
            </h4>
            <button
              type="button"
              onClick={() => setSelected(null)}
              className="text-xs text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer"
            >
              Close
            </button>
          </div>
          <pre className="p-4 rounded-lg bg-slate-900 text-slate-100 font-mono text-xs overflow-x-auto">
            {JSON.stringify(selected, null, 2)}
          </pre>
        </section>
      )}
    </div>
  );
}
