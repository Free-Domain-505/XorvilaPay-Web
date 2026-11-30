import React, { useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  LayoutDashboard,
  ArrowLeftRight,
  QrCode,
  Mail,
  Scale,
  KeyRound,
  Webhook,
  Settings,
  ScrollText,
  Activity,
  Users,
  Wallet,
  Sun,
  Moon,
  LogOut,
  Menu,
  X,
  Plus,
} from 'lucide-react';
import { BrandMark } from '../components/BrandMark';
import type { AdminUser, LiveSyncSnapshot, NavSection } from '../types/xorvila';

const NAV_ITEMS: Array<{ id: NavSection; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'dashboard', label: 'Overview', icon: LayoutDashboard },
  { id: 'wallet', label: 'Add Funds & Wallet', icon: Wallet },
  { id: 'transactions', label: 'Transactions', icon: ArrowLeftRight },
  { id: 'qr', label: 'Dynamic QR', icon: QrCode },
  { id: 'email-observer', label: 'Email Observer', icon: Mail },
  { id: 'reconciliation', label: 'Reconciliation', icon: Scale },
  { id: 'api-keys', label: 'API Keys', icon: KeyRound },
  { id: 'webhooks', label: 'Webhooks', icon: Webhook },
  { id: 'accounts', label: 'Users & Sessions', icon: Users },
  { id: 'settings', label: 'Settings', icon: Settings },
  { id: 'logs', label: 'Logs & Audit', icon: ScrollText },
  { id: 'health', label: 'System Health', icon: Activity },
];

interface DashboardLayoutProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  user: AdminUser;
  liveSync?: LiveSyncSnapshot | null;
  environment: 'SANDBOX' | 'LIVE';
  darkMode: boolean;
  onToggleTheme: () => void;
  onLogout: () => void;
  children: React.ReactNode;
}

export function DashboardLayout({
  activeSection,
  onSelectSection,
  user,
  liveSync,
  environment,
  darkMode,
  onToggleTheme,
  onLogout,
  children,
}: DashboardLayoutProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const activeItem = NAV_ITEMS.find((i) => i.id === activeSection) ?? NAV_ITEMS[0];

  const handleNavClick = (section: NavSection) => {
    onSelectSection(section);
    setMobileMenuOpen(false);
  };

  return (
    <div className="min-h-screen flex bg-[#F8F8FC] dark:bg-[#0B0A14] text-slate-900 dark:text-slate-100 xorvila-ambient-bg">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:fixed lg:inset-y-0 glass-sidebar z-30">
        <div className="h-16 px-5 flex items-center justify-between border-b border-slate-200/80 dark:border-violet-500/15">
          <BrandMark />
        </div>

        <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto" aria-label="Primary navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleNavClick(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`relative w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  isActive
                    ? 'text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-violet-50 dark:hover:bg-violet-500/10 hover:text-violet-900 dark:hover:text-white'
                }`}
              >
                {isActive && (
                  <motion.span
                    layoutId="xorvilaActiveNav"
                    transition={{ type: 'spring', stiffness: 460, damping: 36 }}
                    className="absolute inset-0 rounded-xl bg-violet-700 shadow-sm shadow-violet-700/25"
                    aria-hidden="true"
                  />
                )}
                <Icon className="w-4 h-4 shrink-0 relative z-10" aria-hidden="true" />
                <span className="relative z-10">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200/80 dark:border-violet-500/15 space-y-3">
          <div className="text-xs text-slate-600 dark:text-slate-400">
            <p className="font-semibold text-slate-900 dark:text-slate-100 truncate">
              {user.name}{' '}
              <span className="font-mono text-[11px] font-normal text-slate-500 dark:text-slate-400">
                @{user.username}
              </span>
            </p>
            <p className="truncate mt-0.5">{user.email}</p>
            <p className="mt-1 font-mono text-[11px] text-violet-700 dark:text-violet-300">
              {user.role}
              {user.is_permanent ? ' · Permanent' : ''}
            </p>
            {liveSync && (
              <p className="mt-1 font-mono text-[10px] text-emerald-700 dark:text-emerald-400">
                DB Synced · {liveSync.latency_ms}ms · {liveSync.counts.active_sessions} session
                {liveSync.counts.active_sessions === 1 ? '' : 's'}
              </p>
            )}
          </div>
          <motion.button
            whileTap={{ scale: 0.98 }}
            type="button"
            onClick={onLogout}
            className="w-full flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:text-rose-700 dark:hover:text-rose-400 hover:border-rose-200 dark:hover:border-rose-900/60 bg-slate-50/80 dark:bg-transparent border border-slate-200 dark:border-slate-800 rounded-xl transition-colors cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Sign Out</span>
          </motion.button>
        </div>
      </aside>

      {/* Mobile Drawer */}
      <AnimatePresence>
        {mobileMenuOpen && (
          <div className="fixed inset-0 z-50 lg:hidden flex">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.16 }}
              className="fixed inset-0 bg-slate-950/40 backdrop-blur-xs"
              onClick={() => setMobileMenuOpen(false)}
              aria-hidden="true"
            />
            <motion.aside
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ type: 'spring', stiffness: 420, damping: 38 }}
              className="relative w-72 max-w-[85vw] flex flex-col bg-white dark:bg-[#121022] border-r border-slate-200 dark:border-violet-500/20 shadow-2xl z-10"
            >
              <div className="h-16 px-5 flex items-center justify-between border-b border-slate-200 dark:border-violet-500/15">
                <BrandMark />
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(false)}
                  aria-label="Close navigation menu"
                  className="p-2 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
              <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto" aria-label="Mobile navigation">
                {NAV_ITEMS.map((item) => {
                  const Icon = item.icon;
                  const isActive = activeSection === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleNavClick(item.id)}
                      className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-violet-700 text-white shadow-xs'
                          : 'text-slate-700 dark:text-slate-300 hover:bg-violet-50 dark:hover:bg-violet-500/10'
                      }`}
                    >
                      <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </nav>
              <div className="p-4 border-t border-slate-200 dark:border-violet-500/15">
                <button
                  type="button"
                  onClick={onLogout}
                  className="w-full flex items-center justify-center gap-2 px-3 py-2.5 text-sm font-medium text-rose-700 dark:text-rose-400 border border-slate-200 dark:border-slate-800 rounded-xl cursor-pointer"
                >
                  <LogOut className="w-4 h-4" aria-hidden="true" />
                  <span>Sign Out</span>
                </button>
              </div>
            </motion.aside>
          </div>
        )}
      </AnimatePresence>

      {/* Main Content Area */}
      <div className="flex-1 lg:pl-64 flex flex-col min-w-0">
        <header className="sticky top-0 z-20 h-16 px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-4 bg-white/90 dark:bg-[#0F0D1C]/85 backdrop-blur-md border-b border-slate-200/75 dark:border-violet-500/15">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-2 -ml-2 rounded-lg text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0 truncate">
              <span className="text-slate-500 dark:text-slate-400 hidden sm:inline">Xorvila Pay</span>
              <span className="text-slate-300 dark:text-slate-600 hidden sm:inline" aria-hidden="true">/</span>
              <h1 className="font-display font-semibold text-slate-900 dark:text-slate-50 truncate">
                {activeItem.label}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <span className="hidden sm:inline-flex items-center text-xs font-mono font-medium text-amber-700 dark:text-amber-300 whitespace-nowrap">
              {environment === 'SANDBOX' ? 'Sandbox Mode' : 'Live Mode'}
            </span>
            <span className="hidden sm:inline text-slate-300 dark:text-slate-700" aria-hidden="true">·</span>
            <motion.button
              whileTap={{ scale: 0.92 }}
              type="button"
              onClick={onToggleTheme}
              aria-label={darkMode ? 'Switch to light theme' : 'Switch to dark theme'}
              className="p-2 rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/80 transition-colors cursor-pointer"
            >
              {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </motion.button>
            <motion.button
              whileHover={{ y: -1 }}
              whileTap={{ scale: 0.97 }}
              type="button"
              onClick={() => onSelectSection('qr')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-xl shadow-xs shadow-violet-700/20 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>New Dynamic QR</span>
            </motion.button>
          </div>
        </header>

        <main className="flex-1 px-4 sm:px-6 lg:px-8 py-6 max-w-[1440px] w-full mx-auto">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={activeSection}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
            >
              {children}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>
    </div>
  );
}
