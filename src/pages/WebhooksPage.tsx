import React, { useCallback, useEffect, useState } from 'react';
import { Send, RefreshCw, RotateCcw } from 'lucide-react';
import { apiRequest, formatTimestamp } from '../services/apiClient';
import { EmptyState, SkeletonRows } from '../components/StatusIndicator';
import type { NavSection, WebhookEventItem } from '../types/xorvila';

interface WebhooksPageProps {
  onNavigate: (section: NavSection) => void;
}

export function WebhooksPage({ onNavigate }: WebhooksPageProps) {
  const [data, setData] = useState<{ config: any; events: WebhookEventItem[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [sendingTest, setSendingTest] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedEvent, setSelectedEvent] = useState<WebhookEventItem | null>(null);

  const loadWebhooks = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ config: any; events: WebhookEventItem[] }>('/api/admin/webhooks');
      setData(res);
      setError(null);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to load webhooks');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadWebhooks();
  }, [loadWebhooks]);

  const handleTestEvent = async () => {
    setSendingTest(true);
    setNotice(null);
    setError(null);
    try {
      const res = await apiRequest<{ delivery: any }>('/api/admin/webhooks/test', { method: 'POST' });
      setNotice(
        `Signed test event ${res.delivery.eventId} -> ${res.delivery.status} (HTTP ${res.delivery.httpStatus ?? 'N/A'}, ${res.delivery.responseMs}ms).`
      );
      await loadWebhooks();
    } catch (err: any) {
      setError(err?.message ?? 'Test webhook failed');
    } finally {
      setSendingTest(false);
    }
  };

  const handleManualRetry = async (eventRowId: string) => {
    setRetryingId(eventRowId);
    setNotice(null);
    try {
      const res = await apiRequest<{ delivery: any }>(`/api/admin/webhooks/${encodeURIComponent(eventRowId)}/retry`, {
        method: 'POST',
      });
      setNotice(`Retry for ${res.delivery.eventId} -> ${res.delivery.status} (HTTP ${res.delivery.httpStatus ?? 'N/A'}).`);
      await loadWebhooks();
    } catch (err: any) {
      setError(err?.message ?? 'Manual retry failed');
    } finally {
      setRetryingId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
            Webhook Delivery &amp; Outbox Queue
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
            Transactional outbox events signed with HMAC-SHA256, timestamp headers, and exponential backoff retries
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => onNavigate('settings')}
            className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 glass-panel rounded-lg hover:border-violet-400 cursor-pointer"
          >
            Configure Endpoint
          </button>
          <button
            type="button"
            onClick={handleTestEvent}
            disabled={sendingTest}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 disabled:opacity-60 rounded-lg cursor-pointer"
          >
            <Send className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{sendingTest ? 'Dispatching…' : 'Send Test Event'}</span>
          </button>
        </div>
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

      {/* Active Configuration Strip */}
      {data?.config && (
        <section className="glass-panel rounded-xl p-5 grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
          <div>
            <p className="text-slate-500 dark:text-slate-400">Destination URL</p>
            <p className="mt-1 font-mono font-semibold text-slate-900 dark:text-white break-all">
              {data.config.destination_url || 'Not configured'}
            </p>
          </div>
          <div>
            <p className="text-slate-500 dark:text-slate-400">Retry Policy</p>
            <p className="mt-1 font-mono text-slate-900 dark:text-slate-100">
              Max {data.config.retry_count} attempts · Base {data.config.retry_interval_seconds}s exponential backoff
            </p>
          </div>
          <div>
            <p className="text-slate-500 dark:text-slate-400">Signature Headers</p>
            <p className="mt-1 font-mono text-violet-700 dark:text-violet-300">
              X-Xorvila-Signature (HMAC-SHA256) · X-Xorvila-Timestamp · X-Xorvila-Event-Id
            </p>
          </div>
        </section>
      )}

      {/* Delivery Logs Table */}
      <section className="glass-panel rounded-xl overflow-hidden">
        <div className="px-6 py-4 flex items-center justify-between border-b border-slate-200/80 dark:border-violet-500/15">
          <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
            Delivery Logs &amp; Retry Queue
          </h3>
          <button
            type="button"
            onClick={loadWebhooks}
            className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-violet-700 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Refresh</span>
          </button>
        </div>

        {loading ? (
          <div className="p-6">
            <SkeletonRows rows={5} />
          </div>
        ) : !data?.events?.length ? (
          <EmptyState
            title="No webhook deliveries yet"
            description="Create a sandbox payment or send a signed test event to inspect HMAC-SHA256 webhook deliveries."
            actionLabel="Send Test Event"
            onAction={handleTestEvent}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200/80 dark:border-violet-500/15 text-xs text-slate-500 dark:text-slate-400">
                  <th className="py-3 px-5 font-medium">Event ID &amp; Type</th>
                  <th className="py-3 px-4 font-medium">Status</th>
                  <th className="py-3 px-4 font-medium">HTTP / Duration</th>
                  <th className="py-3 px-4 font-medium">Attempts</th>
                  <th className="py-3 px-4 font-medium">Timestamp</th>
                  <th className="py-3 px-5 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/60 dark:divide-violet-500/10 text-xs">
                {data.events.map((ev) => (
                  <tr key={ev.id} className="hover:bg-violet-500/5">
                    <td className="py-3 px-5">
                      <div className="font-mono font-semibold text-slate-900 dark:text-white">{ev.event_type}</div>
                      <div className="font-mono text-[11px] text-slate-500">{ev.event_id}</div>
                    </td>
                    <td className="py-3 px-4">
                      <span
                        className={`font-mono font-semibold ${
                          ev.status === 'DELIVERED'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : ev.status === 'FAILED'
                            ? 'text-rose-700 dark:text-rose-400'
                            : 'text-amber-700 dark:text-amber-400'
                        }`}
                      >
                        {ev.status}
                      </span>
                      {ev.last_error && (
                        <div className="text-[11px] text-rose-600 dark:text-rose-400 max-w-xs truncate">
                          {ev.last_error}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      {ev.last_http_status ?? '—'} · {ev.last_response_ms ? `${ev.last_response_ms}ms` : '—'}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      {ev.attempt_count} / {ev.max_attempts}
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {formatTimestamp(ev.created_at)}
                    </td>
                    <td className="py-3 px-5 text-right whitespace-nowrap space-x-3">
                      <button
                        type="button"
                        onClick={() => setSelectedEvent(ev)}
                        className="text-xs font-medium text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
                      >
                        Payload
                      </button>
                      <button
                        type="button"
                        disabled={retryingId === ev.id}
                        onClick={() => handleManualRetry(ev.id)}
                        className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" aria-hidden="true" />
                        <span>Retry</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {selectedEvent && (
        <section className="glass-panel rounded-xl p-5 space-y-2">
          <div className="flex items-center justify-between">
            <h4 className="font-mono text-xs font-semibold text-slate-900 dark:text-white">
              Payload · {selectedEvent.event_id} ({selectedEvent.event_type})
            </h4>
            <button
              type="button"
              onClick={() => setSelectedEvent(null)}
              className="text-xs text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer"
            >
              Close
            </button>
          </div>
          <pre className="p-4 rounded-lg bg-slate-900 text-slate-100 font-mono text-xs overflow-x-auto">
            {JSON.stringify(selectedEvent.payload, null, 2)}
          </pre>
        </section>
      )}
    </div>
  );
}
