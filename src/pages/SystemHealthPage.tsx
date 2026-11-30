import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { apiRequest, formatTimestamp } from '../services/apiClient';
import { SkeletonRows } from '../components/StatusIndicator';

export function SystemHealthPage() {
  const [health, setHealth] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadHealth = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ health: any }>('/api/admin/health');
      setHealth(res.health);
      setError(null);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to fetch system health');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadHealth();
  }, [loadHealth]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
            System Health &amp; Worker Telemetry
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
            Live runtime status directly from the Express API, SQL connection pool, and background worker supervisor
          </p>
        </div>
        <button
          type="button"
          onClick={loadHealth}
          className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 glass-panel rounded-lg hover:border-violet-400 self-start sm:self-auto cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>Refresh Checks</span>
        </button>
      </div>

      {error && (
        <div role="alert" className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200">
          {error}
        </div>
      )}

      {loading || !health ? (
        <div className="glass-panel rounded-xl p-6">
          <SkeletonRows rows={6} />
        </div>
      ) : (
        <>
          {!health.master_encryption_key_env_configured && (
            <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 flex items-start gap-2.5 text-xs text-amber-900 dark:text-amber-200">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <p>
                <strong>Environment Notice:</strong> <span className="font-mono">MASTER_ENCRYPTION_KEY</span> is not
                yet set in your hosting platform secrets; an ephemeral in-memory AES-256-GCM key is active for this
                sandbox process. Configure <span className="font-mono">MASTER_ENCRYPTION_KEY</span> and{' '}
                <span className="font-mono">DATABASE_URL</span> privately before production deployment.
              </p>
            </div>
          )}

          {/* Core Runtime Strip */}
          <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="glass-panel rounded-xl p-5">
              <p className="text-xs text-slate-500 dark:text-slate-400">API Server</p>
              <p className="mt-2 font-mono text-base font-bold text-emerald-700 dark:text-emerald-400 inline-flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                <span>{health.api.status}</span>
              </p>
              <p className="mt-1 font-mono text-[11px] text-slate-500">
                Uptime: {health.uptime_seconds}s · Node {health.node_version}
              </p>
            </div>

            <div className="glass-panel rounded-xl p-5">
              <p className="text-xs text-slate-500 dark:text-slate-400">Database Health</p>
              <p
                className={`mt-2 font-mono text-base font-bold ${
                  health.database.connected
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-rose-700 dark:text-rose-400'
                }`}
              >
                {health.database.connected ? 'CONNECTED' : 'ERROR'}
              </p>
              <p className="mt-1 font-mono text-[11px] text-slate-500">
                Latency: {health.database.latencyMs}ms · {health.database.engine}
              </p>
            </div>

            <div className="glass-panel rounded-xl p-5">
              <p className="text-xs text-slate-500 dark:text-slate-400">Webhook Outbox Queue</p>
              <p className="mt-2 font-mono text-base font-bold text-slate-900 dark:text-white tabular-nums">
                {health.webhook_worker.queue_length} Pending
              </p>
              <p className="mt-1 font-mono text-[11px] text-slate-500">
                Last delivery: {formatTimestamp(health.webhook_worker.last_successful_delivery_at)}
              </p>
            </div>

            <div className="glass-panel rounded-xl p-5">
              <p className="text-xs text-slate-500 dark:text-slate-400">Application &amp; Mode</p>
              <p className="mt-2 font-mono text-base font-bold text-violet-700 dark:text-violet-300">
                v{health.version} · {health.environment}
              </p>
              <p className="mt-1 font-mono text-[11px] text-slate-500">
                Last email poll: {formatTimestamp(health.email_observer.last_successful_poll_at)}
              </p>
            </div>
          </section>

          {/* Workers Table */}
          <section className="glass-panel rounded-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200/80 dark:border-violet-500/15">
              <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                Background Workers Status
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200/80 dark:border-violet-500/15 text-xs text-slate-500 dark:text-slate-400">
                    <th className="py-3 px-6 font-medium">Worker</th>
                    <th className="py-3 px-4 font-medium">Status</th>
                    <th className="py-3 px-4 font-medium">Cadence</th>
                    <th className="py-3 px-4 font-medium text-right">Runs / Items</th>
                    <th className="py-3 px-4 font-medium">Last Run</th>
                    <th className="py-3 px-6 font-medium">Last Error</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/60 dark:divide-violet-500/10 text-xs font-mono">
                  {[
                    health.email_observer.worker,
                    health.webhook_worker.worker,
                    health.reconciliation_worker.worker,
                    health.payment_expiry_worker,
                    health.cleanup_worker,
                  ].map((w: any) => (
                    <tr key={w.name}>
                      <td className="py-3 px-6 font-semibold text-slate-900 dark:text-white">{w.name}</td>
                      <td className="py-3 px-4">
                        <span
                          className={
                            w.status === 'RUNNING'
                              ? 'text-emerald-700 dark:text-emerald-400 font-semibold'
                              : w.status === 'DEGRADED'
                              ? 'text-rose-700 dark:text-rose-400 font-semibold'
                              : 'text-slate-500'
                          }
                        >
                          {w.status}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-slate-600 dark:text-slate-400">{Math.round(w.intervalMs / 1000)}s</td>
                      <td className="py-3 px-4 text-right tabular-nums text-slate-900 dark:text-slate-100">
                        {w.runsCompleted} / {w.itemsProcessed}
                      </td>
                      <td className="py-3 px-4 text-slate-600 dark:text-slate-400 whitespace-nowrap">
                        {formatTimestamp(w.lastRunAt)}
                      </td>
                      <td className="py-3 px-6 text-rose-600 dark:text-rose-400">{w.lastError || 'None'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
