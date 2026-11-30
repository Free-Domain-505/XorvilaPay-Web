import React, { useCallback, useEffect, useRef, useState } from 'react';
import { DashboardLayout } from './layouts/DashboardLayout';
import { AuthPage } from './pages/AuthPage';
import { DashboardPage } from './pages/DashboardPage';
import { WalletFundsPage } from './pages/WalletFundsPage';
import { TransactionsPage } from './pages/TransactionsPage';
import { QrGeneratorPage } from './pages/QrGeneratorPage';
import { CheckoutPage } from './pages/CheckoutPage';
import { UniversalPayLinkPage } from './pages/UniversalPayLinkPage';
import { EmailObserverPage } from './pages/EmailObserverPage';
import { ReconciliationPage } from './pages/ReconciliationPage';
import { ApiKeysPage } from './pages/ApiKeysPage';
import { WebhooksPage } from './pages/WebhooksPage';
import { AccountsSessionsPage } from './pages/AccountsSessionsPage';
import { SettingsPage } from './pages/SettingsPage';
import { LogsPage } from './pages/LogsPage';
import { SystemHealthPage } from './pages/SystemHealthPage';
import { LivePaymentAlertToast, playIncomingAlertChime } from './components/LivePaymentAlertToast';
import {
  apiRequest,
  connectLiveSyncStream,
  registerUnauthorizedHandler,
  SESSION_HANDLE_STORAGE_KEY,
  setMemorySessionToken,
} from './services/apiClient';
import type {
  AdminUser,
  AuthStatusResponse,
  IncomingPaymentAlert,
  LiveSyncSnapshot,
  NavSection,
} from './types/xorvila';

function parseCheckoutPaymentId(pathname: string): string | null {
  const match = pathname.match(/^\/checkout\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

function parseUniversalSlug(pathname: string): string | null {
  const match = pathname.match(/^\/q\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

const SESSION_SYNC_CHANNEL = 'xorvila_session_sync_v1';
const ACTIVE_SECTION_KEY = 'xorvila_active_section_v1';
const VALID_SECTIONS: NavSection[] = [
  'dashboard',
  'wallet',
  'transactions',
  'qr',
  'email-observer',
  'reconciliation',
  'api-keys',
  'webhooks',
  'accounts',
  'settings',
  'logs',
  'health',
];

function readSavedSection(): NavSection {
  if (typeof window === 'undefined') return 'dashboard';
  try {
    const saved = window.sessionStorage.getItem(ACTIVE_SECTION_KEY) as NavSection | null;
    if (saved && VALID_SECTIONS.includes(saved)) return saved;
  } catch {
    // ignore storage restriction
  }
  return 'dashboard';
}

export default function App() {
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      const saved = window.localStorage.getItem('xorvila_theme_v2');
      if (saved === 'dark') return true;
    } catch {
      // ignore
    }
    return false;
  });

  const [checkoutPaymentId, setCheckoutPaymentId] = useState<string | null>(() =>
    parseCheckoutPaymentId(window.location.pathname)
  );
  const [universalSlug, setUniversalSlug] = useState<string | null>(() =>
    parseUniversalSlug(window.location.pathname)
  );
  const [activeSection, setActiveSection] = useState<NavSection>(() => readSavedSection());
  const [authLoading, setAuthLoading] = useState(true);
  const [initialized, setInitialized] = useState(true);
  const [user, setUser] = useState<AdminUser | null>(null);
  const [liveSync, setLiveSync] = useState<LiveSyncSnapshot | null>(null);
  const [syncRevision, setSyncRevision] = useState(0);
  const [liveAlerts, setLiveAlerts] = useState<IncomingPaymentAlert[]>([]);
  const [alertSoundEnabled, setAlertSoundEnabled] = useState(true);
  const alertSoundRef = useRef(true);
  const [environment] = useState<'SANDBOX' | 'LIVE'>('SANDBOX');
  const channelRef = useRef<BroadcastChannel | null>(null);

  useEffect(() => {
    alertSoundRef.current = alertSoundEnabled;
  }, [alertSoundEnabled]);

  useEffect(() => {
    try {
      window.sessionStorage.setItem(ACTIVE_SECTION_KEY, activeSection);
    } catch {
      // ignore
    }
  }, [activeSection]);

  // Sync Tailwind v4 manual .dark class on <html>
  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) {
      root.classList.add('dark');
      try {
        window.localStorage.setItem('xorvila_theme_v2', 'dark');
      } catch {
        // ignore
      }
    } else {
      root.classList.remove('dark');
      try {
        window.localStorage.setItem('xorvila_theme_v2', 'light');
      } catch {
        // ignore
      }
    }
  }, [darkMode]);

  // Listen to browser back/forward navigation
  useEffect(() => {
    const onPopState = () => {
      setCheckoutPaymentId(parseCheckoutPaymentId(window.location.pathname));
      setUniversalSlug(parseUniversalSlug(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const checkAuthStatus = useCallback(async (showSpinner = false) => {
    if (showSpinner) setAuthLoading(true);
    try {
      const status = await apiRequest<AuthStatusResponse>('/api/auth/status', {
        skipUnauthorizedHandler: true,
      });
      setInitialized(status.initialized);
      if (status.authenticated && status.user) {
        setUser(status.user);
        setLiveSync(status.sync ?? null);
      } else {
        setMemorySessionToken(null);
        setUser(null);
        setLiveSync(null);
      }
    } catch {
      // On transient network error during background re-check, avoid kicking out an active session
      if (showSpinner) {
        setUser(null);
        setLiveSync(null);
      }
    } finally {
      if (showSpinner) setAuthLoading(false);
    }
  }, []);

  const syncLiveDbState = useCallback(async () => {
    try {
      const res = await apiRequest<{ sync: LiveSyncSnapshot }>('/api/admin/sync/state');
      setLiveSync(res.sync);
      setSyncRevision((r) => r + 1);
    } catch {
      // unauthorized handler handles revoked session
    }
  }, []);

  // Initial session hydration & unauthorized handler
  useEffect(() => {
    registerUnauthorizedHandler(() => {
      setMemorySessionToken(null);
      setUser(null);
      setLiveSync(null);
    });
    checkAuthStatus(true);
  }, [checkAuthStatus]);

  // Cross-tab session sync (BroadcastChannel + storage event) + tab visibility re-verification
  useEffect(() => {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(SESSION_SYNC_CHANNEL);
      channelRef.current = channel;
      channel.onmessage = (event) => {
        if (event.data?.type === 'AUTH_LOGOUT') {
          setMemorySessionToken(null);
          setUser(null);
          setLiveSync(null);
        } else if (event.data?.type === 'AUTH_LOGIN') {
          checkAuthStatus(false);
        }
      };
    }

    const onStorage = (ev: StorageEvent) => {
      if (ev.key === SESSION_HANDLE_STORAGE_KEY) {
        if (!ev.newValue) {
          setUser(null);
          setLiveSync(null);
        } else {
          checkAuthStatus(false);
        }
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        checkAuthStatus(false);
      }
    };

    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      channelRef.current?.close();
      channelRef.current = null;
    };
  }, [checkAuthStatus]);

  // Authenticated Live Database & Session Sync SSE stream (works with cookies AND Bearer token in iframes)
  useEffect(() => {
    if (!user || checkoutPaymentId || universalSlug) return;

    const disconnect = connectLiveSyncStream({
      onSnapshot: (snapshot: LiveSyncSnapshot) => {
        setLiveSync(snapshot);
      },
      onDbChange: (payload: any) => {
        setSyncRevision((r) => r + 1);
        if (payload?.type === 'OBSERVATION_INGESTED' && payload?.alert) {
          const incoming = payload.alert as IncomingPaymentAlert;
          setLiveAlerts((prev) => {
            if (prev.some((a) => a.observationId === incoming.observationId)) return prev;
            return [incoming, ...prev].slice(0, 4);
          });
          if (alertSoundRef.current) {
            playIncomingAlertChime();
          }
        }
      },
      onSessionRevoked: () => {
        setMemorySessionToken(null);
        setUser(null);
        setLiveSync(null);
      },
    });

    // Periodic safety sync every 25s in case proxy buffers idle SSE frames
    const fallbackTimer = setInterval(() => {
      apiRequest<{ sync: LiveSyncSnapshot }>('/api/admin/sync/state', {
        skipUnauthorizedHandler: false,
      })
        .then((res) => {
          setLiveSync((prev) => {
            if (prev && res.sync.revision > prev.revision) {
              setSyncRevision((r) => r + 1);
            }
            return res.sync;
          });
        })
        .catch(() => {
          // 401 handled by registerUnauthorizedHandler
        });
    }, 25_000);

    return () => {
      disconnect();
      clearInterval(fallbackTimer);
    };
  }, [user, checkoutPaymentId, universalSlug]);

  const openCheckout = (paymentId: string) => {
    window.history.pushState({}, '', `/checkout/${encodeURIComponent(paymentId)}`);
    setUniversalSlug(null);
    setCheckoutPaymentId(paymentId);
  };

  const openUniversalPayLink = (slug: string) => {
    window.history.pushState({}, '', `/q/${encodeURIComponent(slug)}`);
    setCheckoutPaymentId(null);
    setUniversalSlug(slug);
  };

  const backToConsole = () => {
    window.history.pushState({}, '', '/');
    setCheckoutPaymentId(null);
    setUniversalSlug(null);
  };

  const handleLogout = async () => {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST', skipUnauthorizedHandler: true });
    } catch {
      // clear local state anyway
    }
    setMemorySessionToken(null);
    setUser(null);
    setLiveSync(null);
    channelRef.current?.postMessage({ type: 'AUTH_LOGOUT' });
  };

  // Dedicated customer-facing Universal Private QR Portal (/q/:slug)
  if (universalSlug) {
    return (
      <UniversalPayLinkPage
        slug={universalSlug}
        darkMode={darkMode}
        onToggleTheme={() => setDarkMode((d) => !d)}
        onBackToConsole={backToConsole}
        onOpenCheckout={openCheckout}
      />
    );
  }

  // Dedicated customer-facing Checkout Page works independently of admin authentication
  if (checkoutPaymentId) {
    return (
      <CheckoutPage
        paymentId={checkoutPaymentId}
        darkMode={darkMode}
        onToggleTheme={() => setDarkMode((d) => !d)}
        onBackToConsole={backToConsole}
      />
    );
  }

  if (authLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F8F8FC] dark:bg-[#0B0A14]">
        <div className="text-center space-y-2">
          <div className="w-8 h-8 border-2 border-violet-600 border-t-transparent rounded-full animate-spin mx-auto" />
          <p className="text-xs font-mono text-slate-600 dark:text-slate-400">Syncing Xorvila Pay Session…</p>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <AuthPage
        initialized={initialized}
        darkMode={darkMode}
        onToggleTheme={() => setDarkMode((d) => !d)}
        onAuthenticated={({ user: loggedInUser, sync }) => {
          setInitialized(true);
          setUser(loggedInUser);
          setLiveSync(sync ?? null);
          setActiveSection('dashboard');
          channelRef.current?.postMessage({ type: 'AUTH_LOGIN' });
        }}
        onOpenCheckout={openCheckout}
      />
    );
  }

  return (
    <DashboardLayout
      activeSection={activeSection}
      onSelectSection={setActiveSection}
      user={user}
      liveSync={liveSync}
      environment={environment}
      darkMode={darkMode}
      onToggleTheme={() => setDarkMode((d) => !d)}
      onLogout={handleLogout}
    >
      {activeSection === 'dashboard' && (
        <DashboardPage
          darkMode={darkMode}
          syncRevision={syncRevision}
          onNavigate={setActiveSection}
          onOpenCheckout={openCheckout}
        />
      )}
      {activeSection === 'wallet' && (
        <WalletFundsPage
          currentUser={user}
          syncRevision={syncRevision}
          environment={environment}
        />
      )}
      {activeSection === 'transactions' && (
        <TransactionsPage syncRevision={syncRevision} onOpenCheckout={openCheckout} />
      )}
      {activeSection === 'qr' && (
        <QrGeneratorPage onOpenCheckout={openCheckout} onOpenUniversalPayLink={openUniversalPayLink} />
      )}
      {activeSection === 'email-observer' && (
        <EmailObserverPage currentUser={user} syncRevision={syncRevision} onOpenCheckout={openCheckout} />
      )}
      {activeSection === 'reconciliation' && <ReconciliationPage syncRevision={syncRevision} />}
      {activeSection === 'api-keys' && <ApiKeysPage />}
      {activeSection === 'webhooks' && <WebhooksPage onNavigate={setActiveSection} />}
      {activeSection === 'accounts' && (
        <AccountsSessionsPage
          currentUser={user}
          liveSync={liveSync}
          syncRevision={syncRevision}
          onSyncNow={syncLiveDbState}
        />
      )}
      {activeSection === 'settings' && <SettingsPage />}
      {activeSection === 'logs' && <LogsPage />}
      {activeSection === 'health' && <SystemHealthPage />}
      <LivePaymentAlertToast
        alerts={liveAlerts}
        soundEnabled={alertSoundEnabled}
        onToggleSound={() => setAlertSoundEnabled((v) => !v)}
        onDismiss={(obsId) => setLiveAlerts((prev) => prev.filter((a) => a.observationId !== obsId))}
        onInspect={() => setActiveSection('email-observer')}
      />
    </DashboardLayout>
  );
}
