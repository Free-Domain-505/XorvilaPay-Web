import React, { useCallback, useEffect, useState } from 'react';
import { KeyRound, Plus, Copy, Check, RotateCw, Ban, ShieldAlert } from 'lucide-react';
import { apiRequest, formatTimestamp } from '../services/apiClient';
import { EmptyState, SkeletonRows } from '../components/StatusIndicator';
import type { ApiKeyItem } from '../types/xorvila';

const ALL_SCOPES = [
  { id: 'payments:write', label: 'Create Payments (payments:write)' },
  { id: 'payments:read', label: 'Read Payments (payments:read)' },
  { id: 'webhooks:read', label: 'Read Webhooks (webhooks:read)' },
  { id: 'reconciliation:read', label: 'Read Reconciliation (reconciliation:read)' },
  { id: 'reconciliation:write', label: 'Write Reconciliation (reconciliation:write)' },
  { id: 'settings:read', label: 'Read Safe Settings (settings:read)' },
] as const;

export function ApiKeysPage() {
  const [keys, setKeys] = useState<ApiKeyItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Create form state
  const [name, setName] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<string[]>(['payments:write', 'payments:read']);
  const [expiresDays, setExpiresDays] = useState<string>('90');
  const [creating, setCreating] = useState(false);

  // One-time reveal secret
  const [revealedKey, setRevealedKey] = useState<{ key: string; name: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const loadKeys = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ api_keys: ApiKeyItem[] }>('/api/admin/api-keys');
      setKeys(res.api_keys);
      setError(null);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to load API keys');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadKeys();
  }, [loadKeys]);

  const toggleScope = (scope: string) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]
    );
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setCreating(true);
    try {
      const res = await apiRequest<{ plaintext_key: string; api_key: ApiKeyItem }>('/api/admin/api-keys', {
        method: 'POST',
        body: {
          name: name.trim(),
          scopes: selectedScopes,
          expires_in_days: expiresDays ? Number(expiresDays) : null,
        },
      });
      setRevealedKey({ key: res.plaintext_key, name: res.api_key.name });
      setName('');
      await loadKeys();
    } catch (err: any) {
      setError(err?.message ?? 'Failed to create API key');
    } finally {
      setCreating(false);
    }
  };

  const handleRotate = async (item: ApiKeyItem) => {
    setError(null);
    try {
      const res = await apiRequest<{ plaintext_key: string; api_key: ApiKeyItem }>(
        `/api/admin/api-keys/${encodeURIComponent(item.id)}/rotate`,
        { method: 'POST' }
      );
      setRevealedKey({ key: res.plaintext_key, name: `${res.api_key.name} (Rotated)` });
      await loadKeys();
    } catch (err: any) {
      setError(err?.message ?? 'Failed to rotate API key');
    }
  };

  const handleRevoke = async (item: ApiKeyItem) => {
    setError(null);
    try {
      await apiRequest(`/api/admin/api-keys/${encodeURIComponent(item.id)}/revoke`, { method: 'POST' });
      await loadKeys();
    } catch (err: any) {
      setError(err?.message ?? 'Failed to revoke API key');
    }
  };

  const handleCopyRevealed = async () => {
    if (!revealedKey) return;
    await navigator.clipboard.writeText(revealedKey.key);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
          API Key Management
        </h2>
        <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
          Issue scoped, SHA-256 hashed server-to-server API keys for POST /api/v1/payments with rotation and revocation
        </p>
      </div>

      {/* One-time reveal banner */}
      {revealedKey && (
        <section
          role="alert"
          className="p-5 rounded-xl bg-violet-50 dark:bg-violet-950/50 border border-violet-300 dark:border-violet-700 space-y-3"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="font-display text-sm font-bold text-violet-950 dark:text-violet-100">
                Copy Your New API Key Now — Displayed Once Only
              </p>
              <p className="text-xs text-violet-800 dark:text-violet-300 mt-0.5">
                Key <strong>{revealedKey.name}</strong> is stored strictly as a SHA-256 hash. Xorvila Pay cannot
                display this secret again once dismissed.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setRevealedKey(null)}
              className="text-xs font-medium text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
            >
              Dismiss
            </button>
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <code className="flex-1 px-3.5 py-2.5 rounded-lg bg-white dark:bg-[#0F0D1C] border border-violet-200 dark:border-violet-800 font-mono text-xs text-slate-900 dark:text-violet-100 break-all">
              {revealedKey.key}
            </code>
            <button
              type="button"
              onClick={handleCopyRevealed}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-lg whitespace-nowrap cursor-pointer"
            >
              {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied ? 'Copied' : 'Copy Key'}</span>
            </button>
          </div>
        </section>
      )}

      {error && (
        <div role="alert" className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Create Key Form */}
        <section className="lg:col-span-5 glass-panel rounded-xl p-6">
          <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white mb-4">
            Generate Scoped API Key
          </h3>
          <form onSubmit={handleCreate} className="space-y-4">
            <div>
              <label htmlFor="key-name" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Key Name
              </label>
              <input
                id="key-name"
                type="text"
                required
                minLength={2}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Storefront Backend Sandbox"
                className="w-full px-3.5 py-2 text-sm rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label htmlFor="key-expiry" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Optional Expiry (Days — blank for no expiry)
              </label>
              <input
                id="key-expiry"
                type="number"
                min="1"
                max="365"
                value={expiresDays}
                onChange={(e) => setExpiresDays(e.target.value)}
                className="w-full px-3.5 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <fieldset>
              <legend className="text-xs font-medium text-slate-700 dark:text-slate-200 mb-2">
                Permission Scopes
              </legend>
              <div className="space-y-2">
                {ALL_SCOPES.map((s) => (
                  <label key={s.id} className="flex items-center gap-2.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={selectedScopes.includes(s.id)}
                      onChange={() => toggleScope(s.id)}
                      className="rounded border-slate-300 text-violet-700 focus:ring-violet-600"
                    />
                    <span>{s.label}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <button
              type="submit"
              disabled={creating || selectedScopes.length === 0}
              className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 disabled:opacity-60 rounded-lg cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{creating ? 'Generating…' : 'Generate API Key'}</span>
            </button>
          </form>

          <div className="mt-5 pt-4 border-t border-slate-200/80 dark:border-violet-500/15 flex items-start gap-2 text-[11px] text-slate-500 dark:text-slate-400">
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-violet-600 dark:text-violet-400" aria-hidden="true" />
            <p>Never place API keys in browser bundles or public repositories. Pass via server-side X-API-Key header.</p>
          </div>
        </section>

        {/* Active Keys List */}
        <section className="lg:col-span-7 glass-panel rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200/80 dark:border-violet-500/15">
            <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
              Issued API Keys ({keys.length})
            </h3>
          </div>
          {loading ? (
            <div className="p-6">
              <SkeletonRows rows={4} />
            </div>
          ) : keys.length === 0 ? (
            <EmptyState
              title="No API keys issued yet"
              description="Generate a scoped server-side key to authenticate POST /api/v1/payments requests."
            />
          ) : (
            <div className="divide-y divide-slate-200/60 dark:divide-violet-500/10">
              {keys.map((item) => (
                <div key={item.id} className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2.5">
                      <KeyRound className="w-3.5 h-3.5 text-violet-700 dark:text-violet-400 shrink-0" aria-hidden="true" />
                      <span className="font-semibold text-sm text-slate-900 dark:text-white truncate">{item.name}</span>
                      <span
                        className={`font-mono text-[11px] font-semibold ${
                          item.status === 'ACTIVE'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-rose-700 dark:text-rose-400'
                        }`}
                      >
                        {item.status}
                      </span>
                    </div>
                    <p className="font-mono text-xs text-slate-600 dark:text-slate-400">
                      {item.key_prefix}••••••••••••
                    </p>
                    <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      Scopes: {item.scopes.join(', ')}
                    </p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                      Created: {formatTimestamp(item.created_at)} · Last used: {formatTimestamp(item.last_used_at)}
                    </p>
                  </div>

                  {item.status === 'ACTIVE' && (
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleRotate(item)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        <RotateCw className="w-3 h-3" aria-hidden="true" />
                        <span>Rotate</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRevoke(item)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-rose-700 dark:text-rose-400 border border-rose-300 dark:border-rose-800 rounded-lg hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                      >
                        <Ban className="w-3 h-3" aria-hidden="true" />
                        <span>Revoke</span>
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
