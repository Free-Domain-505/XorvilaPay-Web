import React, { useCallback, useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { RefreshCw, ShieldCheck, Trash2, LogOut, Database, Users, KeyRound } from 'lucide-react';
import { apiRequest, formatTimestamp } from '../services/apiClient';
import { SkeletonRows } from '../components/StatusIndicator';
import type {
  AdminRole,
  AdminUser,
  LiveSyncSnapshot,
  RegisteredUserItem,
  SessionRecordItem,
} from '../types/xorvila';

interface AccountsSessionsPageProps {
  currentUser: AdminUser;
  liveSync: LiveSyncSnapshot | null;
  syncRevision: number;
  onSyncNow: () => Promise<void>;
}

export function AccountsSessionsPage({
  currentUser,
  liveSync,
  syncRevision,
  onSyncNow,
}: AccountsSessionsPageProps) {
  const [users, setUsers] = useState<RegisteredUserItem[]>([]);
  const [sessions, setSessions] = useState<SessionRecordItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const isSuperAdmin = currentUser.role === 'SUPER_ADMIN';

  const loadData = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const [usersRes, sessionsRes] = await Promise.all([
          apiRequest<{ users: RegisteredUserItem[] }>('/api/admin/users'),
          apiRequest<{ sessions: SessionRecordItem[] }>(
            `/api/auth/sessions${isSuperAdmin ? '?scope=all' : ''}`
          ),
        ]);
        setUsers(usersRes.users);
        setSessions(sessionsRes.sessions);
        setError(null);
      } catch (err: any) {
        setError(err?.message ?? 'Failed to load accounts and sessions');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [isSuperAdmin]
  );

  useEffect(() => {
    loadData(false);
  }, [loadData]);

  // Auto-refresh cleanly whenever live DB SSE stream reports a change
  useEffect(() => {
    if (syncRevision > 0) {
      loadData(true);
    }
  }, [syncRevision, loadData]);

  const handleSyncNow = async () => {
    setSyncing(true);
    setNotice(null);
    try {
      await Promise.all([onSyncNow(), loadData(true)]);
      setNotice('Live database state and active sessions synchronized.');
    } catch (err: any) {
      setError(err?.message ?? 'Sync failed');
    } finally {
      setSyncing(false);
    }
  };

  const handleRoleChange = async (userId: string, role: AdminRole) => {
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/admin/users/${encodeURIComponent(userId)}/role`, {
        method: 'PATCH',
        body: { role },
      });
      setNotice('Account role updated in live database.');
      await loadData(true);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to update role');
    }
  };

  const handleDeleteUser = async (userItem: RegisteredUserItem) => {
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/admin/users/${encodeURIComponent(userItem.id)}`, {
        method: 'DELETE',
      });
      setNotice(`Account @${userItem.username} removed and sessions revoked.`);
      await loadData(true);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to delete user');
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/auth/sessions/${encodeURIComponent(sessionId)}/revoke`, {
        method: 'POST',
      });
      setNotice('Session revoked immediately in live database.');
      await loadData(true);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to revoke session');
    }
  };

  const handleRevokeOtherSessions = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ revoked_count: number }>('/api/auth/sessions/revoke-others', {
        method: 'POST',
      });
      setNotice(`Revoked ${res.revoked_count} other active session(s).`);
      await loadData(true);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to revoke other sessions');
    }
  };

  const activeSessionCount = sessions.filter((s) => s.status === 'ACTIVE').length;

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Accounts &amp; Live Sessions
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
            Permanent administrator protection, registered accounts, and real-time database session synchronization
          </p>
        </div>
        <div className="flex items-center gap-2.5 self-start sm:self-auto">
          <motion.button
            whileTap={{ scale: 0.96 }}
            type="button"
            onClick={handleRevokeOtherSessions}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 glass-panel rounded-xl hover:border-rose-300 dark:hover:border-rose-700 cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Revoke Other Sessions</span>
          </motion.button>
          <motion.button
            whileTap={{ scale: 0.96 }}
            type="button"
            onClick={handleSyncNow}
            disabled={syncing}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-xl shadow-xs cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>{syncing ? 'Syncing…' : 'Sync Live DB'}</span>
          </motion.button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200"
        >
          {error}
        </div>
      )}
      {notice && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-900 dark:text-emerald-200">
          {notice}
        </div>
      )}

      {/* Live Sync Summary Strip */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4" aria-label="Live database and session summary">
        <div className="glass-panel rounded-2xl p-5">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Database Sync</span>
            <Database className="w-4 h-4 text-violet-600 dark:text-violet-400" aria-hidden="true" />
          </div>
          <p className="mt-2 font-mono text-lg font-bold text-emerald-700 dark:text-emerald-400">
            {liveSync?.connected !== false ? 'CONNECTED' : 'DEGRADED'}
          </p>
          <p className="mt-1 font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate">
            {liveSync ? `${liveSync.latency_ms}ms · Rev #${liveSync.revision}` : 'Syncing…'}
          </p>
        </div>

        <div className="glass-panel rounded-2xl p-5">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Registered Accounts</span>
            <Users className="w-4 h-4 text-violet-600 dark:text-violet-400" aria-hidden="true" />
          </div>
          <p className="mt-2 font-mono text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
            {users.length}
          </p>
          <p className="mt-1 font-mono text-[11px] text-slate-500 dark:text-slate-400">
            Permanent Admin + Operators
          </p>
        </div>

        <div className="glass-panel rounded-2xl p-5">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Active DB Sessions</span>
            <KeyRound className="w-4 h-4 text-violet-600 dark:text-violet-400" aria-hidden="true" />
          </div>
          <p className="mt-2 font-mono text-2xl font-bold tabular-nums text-violet-700 dark:text-violet-300">
            {liveSync?.counts.active_sessions ?? activeSessionCount}
          </p>
          <p className="mt-1 font-mono text-[11px] text-slate-500 dark:text-slate-400">
            HttpOnly cookie + SHA-256 hash
          </p>
        </div>

        <div className="glass-panel rounded-2xl p-5">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Current Session</span>
            <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
          </div>
          <p className="mt-2 font-mono text-sm font-bold text-slate-900 dark:text-white truncate">
            @{currentUser.username}
          </p>
          <p className="mt-1 font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate">
            Synced: {formatTimestamp(liveSync?.current_session?.last_seen_at ?? liveSync?.server_time)}
          </p>
        </div>
      </section>

      {/* Registered Accounts Table */}
      <section className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200/75 dark:border-violet-500/15 flex items-center justify-between">
          <div>
            <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
              Registered Accounts (Live DB)
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Permanent Super Admin is protected against deletion or demotion
            </p>
          </div>
        </div>

        {loading ? (
          <div className="p-6">
            <SkeletonRows rows={3} />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200/75 dark:border-violet-500/15 text-xs text-slate-500 dark:text-slate-400">
                  <th className="py-3 px-6 font-medium">Account</th>
                  <th className="py-3 px-4 font-medium">Username</th>
                  <th className="py-3 px-4 font-medium">Role</th>
                  <th className="py-3 px-4 font-medium text-right">Active Sessions</th>
                  <th className="py-3 px-4 font-medium">Last Login</th>
                  {isSuperAdmin && <th className="py-3 px-6 font-medium text-right">Manage</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/60 dark:divide-violet-500/10 text-sm">
                {users.map((u) => (
                  <tr key={u.id} className="hover:bg-violet-50/50 dark:hover:bg-violet-500/10 transition-colors">
                    <td className="py-3 px-6">
                      <div className="font-medium text-slate-900 dark:text-slate-100 text-xs">
                        {u.name}{' '}
                        {u.is_permanent && (
                          <span className="ml-1.5 font-mono text-[10px] font-semibold text-violet-700 dark:text-violet-300">
                            · Permanent Admin
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">{u.email}</div>
                    </td>
                    <td className="py-3 px-4 font-mono text-xs font-semibold text-slate-800 dark:text-slate-200">
                      @{u.username}
                    </td>
                    <td className="py-3 px-4">
                      {isSuperAdmin && !u.is_permanent && u.id !== currentUser.id ? (
                        <select
                          aria-label={`Role for ${u.username}`}
                          value={u.role}
                          onChange={(e) => handleRoleChange(u.id, e.target.value as AdminRole)}
                          className="px-2.5 py-1 text-xs font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                        >
                          <option value="ADMIN">ADMIN</option>
                          <option value="OPERATOR">OPERATOR</option>
                          <option value="AUDITOR">AUDITOR</option>
                        </select>
                      ) : (
                        <span className="font-mono text-xs font-semibold text-violet-700 dark:text-violet-300">
                          {u.role}
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-right tabular-nums text-slate-900 dark:text-slate-100">
                      {u.active_sessions}
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap">
                      {formatTimestamp(u.last_login_at)}
                    </td>
                    {isSuperAdmin && (
                      <td className="py-3 px-6 text-right">
                        {u.is_permanent || u.id === currentUser.id ? (
                          <span className="font-mono text-[11px] text-slate-400">Protected</span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleDeleteUser(u)}
                            aria-label={`Remove account ${u.username}`}
                            className="inline-flex items-center gap-1 text-xs font-medium text-rose-700 dark:text-rose-400 hover:underline cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Remove</span>
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Live Database Sessions Table */}
      <section className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200/75 dark:border-violet-500/15">
          <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
            Live Database Sessions
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {isSuperAdmin
              ? 'Viewing all persisted sessions across the workspace; revoking a session disconnects it in real time'
              : 'Viewing your persisted sessions; revoking a session disconnects it immediately'}
          </p>
        </div>

        {loading ? (
          <div className="p-6">
            <SkeletonRows rows={3} />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200/75 dark:border-violet-500/15 text-xs text-slate-500 dark:text-slate-400">
                  <th className="py-3 px-6 font-medium">User</th>
                  <th className="py-3 px-4 font-medium">Status</th>
                  <th className="py-3 px-4 font-medium">IP Address</th>
                  <th className="py-3 px-4 font-medium">Last Synced</th>
                  <th className="py-3 px-4 font-medium">Expires</th>
                  <th className="py-3 px-6 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/60 dark:divide-violet-500/10 text-xs">
                {sessions.map((s) => (
                  <tr key={s.id} className="hover:bg-violet-50/50 dark:hover:bg-violet-500/10 transition-colors">
                    <td className="py-3 px-6">
                      <div className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                        @{s.username}
                        {s.is_current && (
                          <span className="ml-1.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                            · Current
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[220px]">
                        {s.user_agent || 'Browser session'}
                      </div>
                    </td>
                    <td className="py-3 px-4 font-mono font-semibold">
                      <span
                        className={
                          s.status === 'ACTIVE'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : s.status === 'REVOKED'
                            ? 'text-rose-700 dark:text-rose-400'
                            : 'text-slate-500'
                        }
                      >
                        {s.status}
                      </span>
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-600 dark:text-slate-400">
                      {s.ip_address || '—'}
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-600 dark:text-slate-400 whitespace-nowrap">
                      {formatTimestamp(s.last_seen_at)}
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-600 dark:text-slate-400 whitespace-nowrap">
                      {formatTimestamp(s.expires_at)}
                    </td>
                    <td className="py-3 px-6 text-right">
                      {s.status === 'ACTIVE' && !s.is_current ? (
                        <button
                          type="button"
                          onClick={() => handleRevokeSession(s.id)}
                          className="text-xs font-medium text-rose-700 dark:text-rose-400 hover:underline cursor-pointer"
                        >
                          Revoke
                        </button>
                      ) : (
                        <span className="font-mono text-[11px] text-slate-400">
                          {s.is_current ? 'Active Tab' : 'Closed'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
