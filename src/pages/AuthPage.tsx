import React, { useState } from 'react';
import { motion } from 'motion/react';
import { Lock, UserPlus, ArrowRight, Sun, Moon, ShieldCheck } from 'lucide-react';
import { BrandMark } from '../components/BrandMark';
import { apiRequest, setMemorySessionToken } from '../services/apiClient';
import type { ActiveSessionInfo, AdminUser, LiveSyncSnapshot } from '../types/xorvila';

interface AuthPageProps {
  initialized: boolean;
  darkMode: boolean;
  onToggleTheme: () => void;
  onAuthenticated: (payload: {
    user: AdminUser;
    session?: ActiveSessionInfo | null;
    sync?: LiveSyncSnapshot | null;
  }) => void;
  onOpenCheckout: (paymentId: string) => void;
}

export function AuthPage({
  darkMode,
  onToggleTheme,
  onAuthenticated,
}: AuthPageProps) {
  const [mode, setMode] = useState<'login' | 'register' | 'reset'>('login');

  // Login fields
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');

  // Register fields
  const [regName, setRegName] = useState('');
  const [regUsername, setRegUsername] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regConfirmPassword, setRegConfirmPassword] = useState('');

  // Reset fields
  const [resetEmail, setResetEmail] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [resetRequested, setResetRequested] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const switchMode = (nextMode: 'login' | 'register' | 'reset') => {
    setMode(nextMode);
    setError(null);
    setNotice(null);
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{
        user: AdminUser;
        session_token?: string;
        session?: ActiveSessionInfo | null;
        sync?: LiveSyncSnapshot | null;
      }>('/api/auth/login', {
        method: 'POST',
        body: { identifier, password },
        skipUnauthorizedHandler: true,
      });
      if (res.session_token) {
        setMemorySessionToken(res.session_token);
      }
      onAuthenticated({ user: res.user, session: res.session, sync: res.sync });
    } catch (err: any) {
      setError(err?.message ?? 'Sign-in failed');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (regPassword !== regConfirmPassword) {
      setError('Passwords do not match');
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiRequest<{
        user: AdminUser;
        session_token?: string;
        session?: ActiveSessionInfo | null;
        sync?: LiveSyncSnapshot | null;
      }>('/api/auth/register', {
        method: 'POST',
        body: {
          name: regName,
          username: regUsername.trim().toLowerCase(),
          email: regEmail.trim().toLowerCase(),
          password: regPassword,
        },
        skipUnauthorizedHandler: true,
      });
      if (res.session_token) {
        setMemorySessionToken(res.session_token);
      }
      onAuthenticated({ user: res.user, session: res.session, sync: res.sync });
    } catch (err: any) {
      setError(err?.message ?? 'Registration failed');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{ message: string }>('/api/auth/password-reset/request', {
        method: 'POST',
        body: { email: resetEmail },
        skipUnauthorizedHandler: true,
      });
      setResetRequested(true);
      setNotice(res.message);
    } catch (err: any) {
      setError(err?.message ?? 'Reset request failed');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{ message: string }>('/api/auth/password-reset/confirm', {
        method: 'POST',
        body: { email: resetEmail, reset_token: resetToken, new_password: newPassword },
        skipUnauthorizedHandler: true,
      });
      setNotice(res.message);
      setMode('login');
      setResetRequested(false);
      setPassword('');
    } catch (err: any) {
      setError(err?.message ?? 'Password reset failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#F8F8FC] dark:bg-[#0B0A14] text-slate-900 dark:text-slate-100 xorvila-ambient-bg">
      <header className="h-16 px-6 lg:px-10 flex items-center justify-between border-b border-slate-200/80 dark:border-violet-500/15 bg-white/90 dark:bg-[#0F0D1C]/80 backdrop-blur-md">
        <BrandMark size="md" />
        <div className="flex items-center gap-3">
          <span className="hidden sm:inline text-xs font-mono text-amber-700 dark:text-amber-300">
            Sandbox Mode
          </span>
          <motion.button
            whileTap={{ scale: 0.92 }}
            type="button"
            onClick={onToggleTheme}
            aria-label={darkMode ? 'Switch to light theme' : 'Switch to dark theme'}
            className="p-2 rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </motion.button>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center px-4 py-10">
        <div className="w-full max-w-5xl grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
          {/* Left Context Panel */}
          <motion.section
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
            className="lg:col-span-6 glass-panel rounded-2xl p-8 flex flex-col justify-between"
          >
            <div>
              <div className="mb-6">
                <BrandMark size="lg" />
              </div>
              <p className="text-xs font-mono font-medium text-violet-700 dark:text-violet-300">
                Sandbox-First UPI Payment Infrastructure
              </p>
              <h1 className="mt-3 font-display text-3xl font-bold tracking-tight text-slate-900 dark:text-white leading-tight [text-wrap:balance]">
                Authoritative settlement, dynamic QR checkouts, and live DB sessions.
              </h1>
              <p className="mt-4 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                Xorvila Pay synchronizes accounts, sessions, dynamic sandbox QR checkouts, read-only FamPay email
                observations, and signed webhooks directly against your live database.
              </p>

              <dl className="mt-8 space-y-4 border-t border-slate-200/80 dark:border-violet-500/15 pt-6 text-sm">
                <div>
                  <dt className="font-semibold text-slate-900 dark:text-slate-100">Live Database &amp; Session Sync</dt>
                  <dd className="text-slate-600 dark:text-slate-400 mt-0.5">
                    Argon2id credentials, persistent SQL-backed HttpOnly sessions, and real-time multi-tab synchronization.
                  </dd>
                </div>
                <div>
                  <dt className="font-semibold text-slate-900 dark:text-slate-100">Zero False-Positive Settlement</dt>
                  <dd className="text-slate-600 dark:text-slate-400 mt-0.5">
                    Emails, screenshots, QR scans, and customer-entered UTRs never mark an order PAID.
                  </dd>
                </div>
                <div>
                  <dt className="font-semibold text-slate-900 dark:text-slate-100">Transactional Outbox Reliability</dt>
                  <dd className="text-slate-600 dark:text-slate-400 mt-0.5">
                    HMAC-SHA256 signed webhooks with exponential backoff, AES-256-GCM settings, and full audit logs.
                  </dd>
                </div>
              </dl>
            </div>

            <div className="mt-8 pt-4 border-t border-slate-200/80 dark:border-violet-500/15 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
              <span>Xorvila Pay</span>
              <span className="font-mono">Environment: SANDBOX</span>
            </div>
          </motion.section>

          {/* Right Auth Panel */}
          <motion.section
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.3, delay: 0.05, ease: [0.16, 1, 0.3, 1] }}
            className="lg:col-span-6 glass-panel rounded-2xl p-8 flex flex-col justify-start"
          >
            {/* Segmented Mode Switcher (Sign In / Register) */}
            {mode !== 'reset' && (
              <div
                className="grid grid-cols-2 p-1 rounded-xl bg-slate-100 dark:bg-[#19162E] mb-6"
                role="tablist"
                aria-label="Authentication mode"
              >
                {(
                  [
                    { id: 'login', label: 'Sign In' },
                    { id: 'register', label: 'Register' },
                  ] as const
                ).map((tab) => {
                  const active = mode === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => switchMode(tab.id)}
                      className={`relative py-2 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                        active
                          ? 'text-slate-900 dark:text-white'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      {active && (
                        <motion.span
                          layoutId="xorvilaAuthTab"
                          transition={{ type: 'spring', stiffness: 460, damping: 36 }}
                          className="absolute inset-0 rounded-lg bg-white dark:bg-violet-700 shadow-xs"
                          aria-hidden="true"
                        />
                      )}
                      <span className="relative z-10">{tab.label}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {mode === 'login' ? (
              <form onSubmit={handleLogin} className="space-y-5">
                <div>
                  <div className="inline-flex items-center gap-2 text-xs font-semibold text-violet-700 dark:text-violet-300">
                    <Lock className="w-4 h-4" aria-hidden="true" />
                    <span>Protected Admin &amp; Operator Console</span>
                  </div>
                  <h2 className="mt-2 font-display text-2xl font-bold text-slate-900 dark:text-white">
                    Sign In to Xorvila Pay
                  </h2>
                  <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">
                    Sign in with your permanent admin username or registered account to sync your live session.
                  </p>
                </div>

                {error && (
                  <div
                    role="alert"
                    className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 text-sm text-rose-800 dark:text-rose-200"
                  >
                    {error}
                  </div>
                )}
                {notice && (
                  <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-sm text-emerald-800 dark:text-emerald-200">
                    {notice}
                  </div>
                )}

                <div>
                  <label htmlFor="login-identifier" className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                    Username or Email
                  </label>
                  <input
                    id="login-identifier"
                    type="text"
                    required
                    autoComplete="username"
                    value={identifier}
                    onChange={(e) => setIdentifier(e.target.value)}
                    placeholder="admin or you@company.com"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-violet-600"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label htmlFor="login-password" className="block text-sm font-medium text-slate-700 dark:text-slate-200">
                      Password
                    </label>
                    <button
                      type="button"
                      onClick={() => switchMode('reset')}
                      className="text-xs font-medium text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
                    >
                      Reset Password
                    </button>
                  </div>
                  <input
                    id="login-password"
                    type="password"
                    required
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter password"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-violet-600"
                  />
                </div>

                <motion.button
                  whileTap={{ scale: 0.99 }}
                  type="submit"
                  disabled={submitting}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-violet-700 hover:bg-violet-800 disabled:opacity-60 text-white text-sm font-semibold shadow-sm shadow-violet-700/20 transition-colors cursor-pointer"
                >
                  <span>{submitting ? 'Verifying & Syncing Session…' : 'Sign In'}</span>
                  <ArrowRight className="w-4 h-4" aria-hidden="true" />
                </motion.button>

                <div className="pt-3 border-t border-slate-200/80 dark:border-violet-500/15 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                  <span>Need a team operator account?</span>
                  <button
                    type="button"
                    onClick={() => switchMode('register')}
                    className="font-semibold text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
                  >
                    Create Account
                  </button>
                </div>
              </form>
            ) : mode === 'register' ? (
              <form onSubmit={handleRegister} className="space-y-4">
                <div>
                  <div className="inline-flex items-center gap-2 text-xs font-semibold text-violet-700 dark:text-violet-300">
                    <UserPlus className="w-4 h-4" aria-hidden="true" />
                    <span>Live Database Account Registration</span>
                  </div>
                  <h2 className="mt-2 font-display text-2xl font-bold text-slate-900 dark:text-white">
                    Register New Account
                  </h2>
                  <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
                    New accounts are persisted immediately in SQL with Argon2id hashing and an active synced session.
                  </p>
                </div>

                {error && (
                  <div
                    role="alert"
                    className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 text-sm text-rose-800 dark:text-rose-200"
                  >
                    {error}
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  <div>
                    <label htmlFor="reg-name" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                      Full Name
                    </label>
                    <input
                      id="reg-name"
                      type="text"
                      required
                      minLength={2}
                      value={regName}
                      onChange={(e) => setRegName(e.target.value)}
                      placeholder="e.g. Rohan Mehta"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-violet-600"
                    />
                  </div>
                  <div>
                    <label htmlFor="reg-username" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                      Username
                    </label>
                    <input
                      id="reg-username"
                      type="text"
                      required
                      minLength={3}
                      value={regUsername}
                      onChange={(e) => setRegUsername(e.target.value)}
                      placeholder="rohan_ops"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-sm font-mono text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-violet-600"
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="reg-email" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                    Email Address
                  </label>
                  <input
                    id="reg-email"
                    type="email"
                    required
                    value={regEmail}
                    onChange={(e) => setRegEmail(e.target.value)}
                    placeholder="rohan@company.com"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-violet-600"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  <div>
                    <label htmlFor="reg-password" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                      Password
                    </label>
                    <input
                      id="reg-password"
                      type="password"
                      required
                      minLength={6}
                      value={regPassword}
                      onChange={(e) => setRegPassword(e.target.value)}
                      placeholder="Min 6 characters"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-violet-600"
                    />
                  </div>
                  <div>
                    <label htmlFor="reg-confirm" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                      Confirm Password
                    </label>
                    <input
                      id="reg-confirm"
                      type="password"
                      required
                      minLength={6}
                      value={regConfirmPassword}
                      onChange={(e) => setRegConfirmPassword(e.target.value)}
                      placeholder="Re-enter password"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-violet-600"
                    />
                  </div>
                </div>

                <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <ShieldCheck className="w-3.5 h-3.5 text-violet-600 dark:text-violet-400 shrink-0" aria-hidden="true" />
                  <span>Registered accounts start with Operator access; Super Admin can manage roles anytime.</span>
                </div>

                <motion.button
                  whileTap={{ scale: 0.99 }}
                  type="submit"
                  disabled={submitting}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-violet-700 hover:bg-violet-800 disabled:opacity-60 text-white text-sm font-semibold shadow-sm shadow-violet-700/20 transition-colors cursor-pointer"
                >
                  <span>{submitting ? 'Creating Account & Syncing DB…' : 'Create Account & Sign In'}</span>
                  <ArrowRight className="w-4 h-4" aria-hidden="true" />
                </motion.button>
              </form>
            ) : (
              <div className="space-y-5">
                <div>
                  <h2 className="font-display text-2xl font-bold text-slate-900 dark:text-white">
                    Reset Account Password
                  </h2>
                  <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">
                    Request a server-generated reset token, then confirm with a new password to revoke all active sessions.
                  </p>
                </div>

                {error && (
                  <div
                    role="alert"
                    className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 text-sm text-rose-800 dark:text-rose-200"
                  >
                    {error}
                  </div>
                )}
                {notice && (
                  <div className="p-3.5 rounded-xl bg-violet-50 dark:bg-violet-950/50 border border-violet-200 dark:border-violet-800 text-sm text-violet-900 dark:text-violet-200">
                    {notice}
                  </div>
                )}

                {!resetRequested ? (
                  <form onSubmit={handleResetRequest} className="space-y-4">
                    <div>
                      <label htmlFor="reset-email" className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                        Account Email
                      </label>
                      <input
                        id="reset-email"
                        type="email"
                        required
                        value={resetEmail}
                        onChange={(e) => setResetEmail(e.target.value)}
                        className="w-full px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-sm text-slate-900 dark:text-white"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={submitting}
                      className="w-full px-4 py-2.5 rounded-xl bg-violet-700 hover:bg-violet-800 text-white text-sm font-semibold cursor-pointer"
                    >
                      {submitting ? 'Requesting…' : 'Request Reset Token'}
                    </button>
                  </form>
                ) : (
                  <form onSubmit={handleResetConfirm} className="space-y-4">
                    <div>
                      <label htmlFor="reset-token" className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                        Reset Token
                      </label>
                      <input
                        id="reset-token"
                        type="text"
                        required
                        value={resetToken}
                        onChange={(e) => setResetToken(e.target.value)}
                        className="w-full px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-sm font-mono"
                      />
                    </div>
                    <div>
                      <label htmlFor="reset-new-pwd" className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                        New Password
                      </label>
                      <input
                        id="reset-new-pwd"
                        type="password"
                        required
                        minLength={8}
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        className="w-full px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-sm"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={submitting}
                      className="w-full px-4 py-2.5 rounded-xl bg-violet-700 hover:bg-violet-800 text-white text-sm font-semibold cursor-pointer"
                    >
                      {submitting ? 'Updating Password…' : 'Confirm Password Reset'}
                    </button>
                  </form>
                )}

                <button
                  type="button"
                  onClick={() => switchMode('login')}
                  className="text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                >
                  Back to Sign In
                </button>
              </div>
            )}
          </motion.section>
        </div>
      </main>
    </div>
  );
}
