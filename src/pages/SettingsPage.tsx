import React, { useCallback, useEffect, useState } from 'react';
import { Lock, Save, CheckCircle2, Eye, EyeOff, ShieldCheck, FileKey2 } from 'lucide-react';
import { apiRequest } from '../services/apiClient';
import { SkeletonRows } from '../components/StatusIndicator';
import type { SettingsBundle } from '../types/xorvila';

const WEBHOOK_EVENT_TYPES = [
  'payment.created',
  'payment.pending',
  'payment.observed',
  'payment.paid',
  'payment.failed',
  'payment.expired',
  'payment.review_required',
];

type SettingsTab = 'merchant' | 'payment' | 'email' | 'webhook';

export function SettingsPage() {
  const [tab, setTab] = useState<SettingsTab>('merchant');
  const [settings, setSettings] = useState<SettingsBundle | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  // Secret replacement inputs (never pre-filled with decrypted values!)
  const [newMerchantUpiId, setNewMerchantUpiId] = useState('');
  const [revealedMerchantUpi, setRevealedMerchantUpi] = useState<string | null>(null);
  const [revealingUpi, setRevealingUpi] = useState(false);
  const [syncPayLinks, setSyncPayLinks] = useState(true);
  const [newImapPassword, setNewImapPassword] = useState('');
  const [newWebhookSecret, setNewWebhookSecret] = useState('');
  const [allowlistText, setAllowlistText] = useState('');

  const loadSettings = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ settings: SettingsBundle }>('/api/admin/settings');
      setSettings(res.settings);
      setAllowlistText(res.settings.email.allowed_sender_addresses.join('\n'));
      setError(null);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to load settings');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const saveCategory = async (category: SettingsTab, payload: unknown) => {
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      const res = await apiRequest<{ settings: SettingsBundle }>(`/api/admin/settings/${category}`, {
        method: 'PUT',
        body: payload,
      });
      setSettings(res.settings);
      setAllowlistText(res.settings.email.allowed_sender_addresses.join('\n'));
      setNewMerchantUpiId('');
      setRevealedMerchantUpi(null);
      setNewImapPassword('');
      setNewWebhookSecret('');
      setSavedNotice(
        `${category.charAt(0).toUpperCase() + category.slice(1)} settings saved, encrypted credentials synced to .env.local, and logged in audit trail.`
      );
    } catch (err: any) {
      setError(err?.message ?? `Failed to save ${category} settings`);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleRevealMerchantUpi = async () => {
    if (revealedMerchantUpi) {
      setRevealedMerchantUpi(null);
      return;
    }
    setRevealingUpi(true);
    setError(null);
    try {
      const res = await apiRequest<{ merchant_upi_id: string }>('/api/admin/settings/reveal-upi');
      setRevealedMerchantUpi(res.merchant_upi_id || 'Not set');
    } catch (err: any) {
      setError(err?.message ?? 'Only Admin / Super Admin roles can reveal the saved UPI ID');
    } finally {
      setRevealingUpi(false);
    }
  };

  if (loading || !settings) {
    return (
      <div className="glass-panel rounded-xl p-6">
        <SkeletonRows rows={6} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
          Central Settings Manager
        </h2>
        <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
          All merchant-level settings are persisted in SQL; passwords and signing secrets are encrypted with AES-256-GCM and never returned in plaintext
        </p>
      </div>

      {/* Category Tabs */}
      <div className="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-slate-200/70 dark:bg-[#161328]" role="tablist">
        {(
          [
            { id: 'merchant', label: 'Merchant' },
            { id: 'payment', label: 'Payment' },
            { id: 'email', label: 'Email / IMAP' },
            { id: 'webhook', label: 'Webhook' },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => {
              setTab(item.id);
              setSavedNotice(null);
              setError(null);
            }}
            className={`px-4 py-2 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
              tab === item.id
                ? 'bg-white dark:bg-violet-700 text-slate-900 dark:text-white shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {savedNotice && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-900 dark:text-emerald-200 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>{savedNotice}</span>
        </div>
      )}
      {error && (
        <div role="alert" className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200">
          {error}
        </div>
      )}

      {/* Merchant Settings */}
      {tab === 'merchant' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            saveCategory('merchant', {
              ...settings.merchant,
              ...(newMerchantUpiId.trim() ? { merchant_upi_id: newMerchantUpiId.trim() } : {}),
              hide_upi_id_from_qr: settings.merchant.hide_upi_id_from_qr !== false,
              sync_pay_links: syncPayLinks,
            });
          }}
          className="glass-panel rounded-xl p-6 space-y-5"
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label htmlFor="m-name" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Merchant Display Name
              </label>
              <input
                id="m-name"
                type="text"
                required
                value={settings.merchant.display_name}
                onChange={(e) =>
                  setSettings({ ...settings, merchant: { ...settings.merchant, display_name: e.target.value } })
                }
                className="w-full px-3.5 py-2 text-sm rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label htmlFor="m-id" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Merchant Identifier
              </label>
              <input
                id="m-id"
                type="text"
                required
                value={settings.merchant.merchant_identifier}
                onChange={(e) =>
                  setSettings({ ...settings, merchant: { ...settings.merchant, merchant_identifier: e.target.value } })
                }
                className="w-full px-3.5 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div className="md:col-span-2">
              <label htmlFor="m-desc" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Business Description
              </label>
              <textarea
                id="m-desc"
                rows={2}
                value={settings.merchant.business_description}
                onChange={(e) =>
                  setSettings({ ...settings, merchant: { ...settings.merchant, business_description: e.target.value } })
                }
                className="w-full px-3.5 py-2 text-sm rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label htmlFor="m-email" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Support Email
              </label>
              <input
                id="m-email"
                type="email"
                value={settings.merchant.support_email}
                onChange={(e) =>
                  setSettings({ ...settings, merchant: { ...settings.merchant, support_email: e.target.value } })
                }
                className="w-full px-3.5 py-2 text-sm rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label htmlFor="m-contact" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Support Contact
              </label>
              <input
                id="m-contact"
                type="text"
                value={settings.merchant.support_contact}
                onChange={(e) =>
                  setSettings({ ...settings, merchant: { ...settings.merchant, support_contact: e.target.value } })
                }
                className="w-full px-3.5 py-2 text-sm rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label htmlFor="m-url" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Website URL
              </label>
              <input
                id="m-url"
                type="url"
                value={settings.merchant.website_url}
                onChange={(e) =>
                  setSettings({ ...settings, merchant: { ...settings.merchant, website_url: e.target.value } })
                }
                className="w-full px-3.5 py-2 text-sm rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="m-curr" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                  Default Currency
                </label>
                <input
                  id="m-curr"
                  type="text"
                  maxLength={3}
                  value={settings.merchant.default_currency}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      merchant: { ...settings.merchant, default_currency: e.target.value.toUpperCase() },
                    })
                  }
                  className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                />
              </div>
              <div>
                <label htmlFor="m-exp" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                  Default Expiry (sec)
                </label>
                <input
                  id="m-exp"
                  type="number"
                  min={60}
                  max={86400}
                  value={settings.merchant.default_payment_expiry}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      merchant: { ...settings.merchant, default_payment_expiry: Number(e.target.value) },
                    })
                  }
                  className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                />
              </div>
            </div>
            <div className="md:col-span-2 pt-3 border-t border-slate-200/80 dark:border-violet-500/15 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                    <span>Merchant UPI ID (VPA) &amp; Phone-Leak Privacy Shield</span>
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    Encrypted with AES-256-GCM in SQL and synced to <span className="font-mono">.env.local</span>. Never
                    embedded inside QR codes when Privacy Shield is enabled.
                  </p>
                </div>
                {settings.merchant.has_merchant_upi_id && (
                  <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-[#19162E] border border-slate-200 dark:border-slate-700">
                    <span className="font-mono text-xs font-semibold text-slate-800 dark:text-violet-200">
                      {revealedMerchantUpi ?? settings.merchant.merchant_upi_id_masked}
                    </span>
                    <button
                      type="button"
                      onClick={handleToggleRevealMerchantUpi}
                      disabled={revealingUpi}
                      aria-label={revealedMerchantUpi ? 'Hide saved UPI ID' : 'Reveal saved UPI ID'}
                      className="text-slate-500 hover:text-violet-700 dark:hover:text-violet-300 cursor-pointer"
                    >
                      {revealedMerchantUpi ? (
                        <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                      ) : (
                        <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
                <div>
                  <label htmlFor="m-upi" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                    Merchant UPI ID {settings.merchant.has_merchant_upi_id ? '(Leave blank to keep saved VPA)' : ''}
                  </label>
                  <input
                    id="m-upi"
                    type="text"
                    value={newMerchantUpiId}
                    onChange={(e) => setNewMerchantUpiId(e.target.value)}
                    placeholder={
                      settings.merchant.has_merchant_upi_id
                        ? `Saved: ${settings.merchant.merchant_upi_id_masked} (enter new VPA to replace)`
                        : 'e.g. 7667021900@fam or xorvila@fam'
                    }
                    className="w-full px-3.5 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                  />
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                    All checkout 1-tap UPI redirects &amp; direct UPI QRs route to this single merchant VPA.
                  </p>
                </div>

                <div className="space-y-2.5 p-3.5 rounded-xl bg-slate-50 dark:bg-[#161328] border border-slate-200 dark:border-slate-700">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-900 dark:text-white">
                      Checkout UPI ID Visibility
                    </span>
                    <span
                      className={`font-mono text-[11px] font-semibold ${
                        settings.merchant.hide_upi_id_from_qr !== false
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-violet-700 dark:text-violet-300'
                      }`}
                    >
                      {settings.merchant.hide_upi_id_from_qr !== false ? 'MASKED' : 'NOT MASKED'}
                    </span>
                  </div>

                  <div
                    className="grid grid-cols-2 gap-1.5 p-1 rounded-lg bg-slate-200/75 dark:bg-[#0F0D1C]"
                    role="group"
                    aria-label="UPI ID Visibility Mode"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setSettings({
                          ...settings,
                          merchant: { ...settings.merchant, hide_upi_id_from_qr: true },
                        })
                      }
                      className={`px-3 py-2 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                        settings.merchant.hide_upi_id_from_qr !== false
                          ? 'bg-emerald-600 text-white shadow-xs'
                          : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      Masked (Hidden)
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setSettings({
                          ...settings,
                          merchant: { ...settings.merchant, hide_upi_id_from_qr: false },
                        })
                      }
                      className={`px-3 py-2 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                        settings.merchant.hide_upi_id_from_qr === false
                          ? 'bg-violet-700 text-white shadow-xs'
                          : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      Not Masked (Visible)
                    </button>
                  </div>

                  <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
                    {settings.merchant.hide_upi_id_from_qr !== false
                      ? 'Masked: Hides your UPI ID & phone number from QR payloads and checkout JSON. 1-tap UPI app buttons redirect privately on the server.'
                      : 'Not Masked: Embeds standard upi://pay?pa=... directly in checkout QRs and shows Copy UPI ID so any GPay/PhonePe/Paytm scanner pays directly.'}
                  </p>

                  <label className="flex items-center gap-2 pt-1 text-[11px] text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={syncPayLinks}
                      onChange={(e) => setSyncPayLinks(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-violet-700 focus:ring-violet-600"
                    />
                    <span>Apply this Mask / Not-Masked mode to all Universal QR links (/q/…)</span>
                  </label>
                </div>
              </div>
            </div>
          </div>

          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-lg cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{saving ? 'Encrypting & Saving…' : 'Save Merchant Settings'}</span>
          </button>
        </form>
      )}

      {/* Payment Settings */}
      {tab === 'payment' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            saveCategory('payment', settings.payment);
          }}
          className="glass-panel rounded-xl p-6 space-y-5"
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {(
              [
                ['sandbox_checkout_enabled', 'Enable Sandbox Checkout'],
                ['qr_generation_enabled', 'Enable Sandbox QR Generation'],
                ['webhook_notifications_enabled', 'Enable Webhook Notifications'],
                ['email_observation_enabled', 'Enable Read-Only Email Observation'],
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="flex items-center justify-between p-3.5 rounded-lg bg-slate-50 dark:bg-[#19162E] cursor-pointer">
                <span className="text-xs font-medium text-slate-800 dark:text-slate-200">{label}</span>
                <input
                  type="checkbox"
                  checked={Boolean(settings.payment[key])}
                  onChange={(e) =>
                    setSettings({ ...settings, payment: { ...settings.payment, [key]: e.target.checked } })
                  }
                  className="h-4 w-4 rounded border-slate-300 text-violet-700 focus:ring-violet-600"
                />
              </label>
            ))}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <div>
              <label htmlFor="p-min" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Min Amount (INR)
              </label>
              <input
                id="p-min"
                type="number"
                value={settings.payment.min_transaction_amount}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    payment: { ...settings.payment, min_transaction_amount: Number(e.target.value) },
                  })
                }
                className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>
            <div>
              <label htmlFor="p-max" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Max Amount (INR)
              </label>
              <input
                id="p-max"
                type="number"
                value={settings.payment.max_transaction_amount}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    payment: { ...settings.payment, max_transaction_amount: Number(e.target.value) },
                  })
                }
                className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>
            <div>
              <label htmlFor="p-exp" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Expiry Duration (sec)
              </label>
              <input
                id="p-exp"
                type="number"
                min={60}
                max={86400}
                value={settings.payment.payment_expiry_duration}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    payment: { ...settings.payment, payment_expiry_duration: Number(e.target.value) },
                  })
                }
                className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>
            <div>
              <label htmlFor="p-prefix" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Reference Prefix
              </label>
              <input
                id="p-prefix"
                type="text"
                maxLength={8}
                value={settings.payment.transaction_reference_prefix}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    payment: { ...settings.payment, transaction_reference_prefix: e.target.value.toUpperCase() },
                  })
                }
                className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-lg cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{saving ? 'Saving…' : 'Save Payment Settings'}</span>
          </button>
        </form>
      )}

      {/* Email / IMAP Settings */}
      {tab === 'email' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const allowlist = allowlistText
              .split(/[\n,]/)
              .map((s) => s.trim())
              .filter(Boolean);
            saveCategory('email', {
              imap_hostname: settings.email.imap_hostname,
              imap_port: settings.email.imap_port,
              imap_username: settings.email.imap_username,
              ...(newImapPassword.trim() ? { imap_password: newImapPassword } : {}),
              imap_encryption_mode: settings.email.imap_encryption_mode,
              mailbox_folder: settings.email.mailbox_folder,
              polling_interval_seconds: settings.email.polling_interval_seconds,
              allowed_sender_addresses: allowlist,
            });
          }}
          className="glass-panel rounded-xl p-6 space-y-5"
        >
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="md:col-span-2">
              <label htmlFor="e-host" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                IMAP Hostname
              </label>
              <input
                id="e-host"
                type="text"
                value={settings.email.imap_hostname}
                onChange={(e) =>
                  setSettings({ ...settings, email: { ...settings.email, imap_hostname: e.target.value } })
                }
                placeholder="imap.gmail.com"
                className="w-full px-3.5 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>
            <div>
              <label htmlFor="e-port" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                IMAP Port
              </label>
              <input
                id="e-port"
                type="number"
                value={settings.email.imap_port}
                onChange={(e) =>
                  setSettings({ ...settings, email: { ...settings.email, imap_port: Number(e.target.value) } })
                }
                className="w-full px-3.5 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label htmlFor="e-user" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                IMAP Username (Read-Only App Account)
              </label>
              <input
                id="e-user"
                type="text"
                value={settings.email.imap_username}
                onChange={(e) =>
                  setSettings({ ...settings, email: { ...settings.email, imap_username: e.target.value } })
                }
                placeholder="alerts-observer@yourdomain.com"
                className="w-full px-3.5 py-2 text-sm rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label htmlFor="e-pass" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                IMAP App Password {settings.email.has_imap_password ? '(Encrypted · Leave blank to keep)' : ''}
              </label>
              <input
                id="e-pass"
                type="password"
                value={newImapPassword}
                onChange={(e) => setNewImapPassword(e.target.value)}
                placeholder={settings.email.has_imap_password ? settings.email.imap_password_masked : 'Enter app password'}
                className="w-full px-3.5 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label htmlFor="e-enc" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Encryption Mode
              </label>
              <select
                id="e-enc"
                value={settings.email.imap_encryption_mode}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    email: { ...settings.email, imap_encryption_mode: e.target.value as any },
                  })
                }
                className="w-full px-3.5 py-2 text-sm rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              >
                <option value="TLS">TLS (Recommended)</option>
                <option value="STARTTLS">STARTTLS</option>
                <option value="NONE">None</option>
              </select>
            </div>

            <div>
              <label htmlFor="e-folder" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Mailbox Folder
              </label>
              <input
                id="e-folder"
                type="text"
                value={settings.email.mailbox_folder}
                onChange={(e) =>
                  setSettings({ ...settings, email: { ...settings.email, mailbox_folder: e.target.value } })
                }
                className="w-full px-3.5 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label htmlFor="e-poll" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Polling Interval (seconds)
              </label>
              <input
                id="e-poll"
                type="number"
                min={15}
                max={3600}
                value={settings.email.polling_interval_seconds}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    email: { ...settings.email, polling_interval_seconds: Number(e.target.value) },
                  })
                }
                className="w-full px-3.5 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div className="md:col-span-3">
              <label htmlFor="e-allow" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Allowed Sender Addresses (one email per line)
              </label>
              <textarea
                id="e-allow"
                rows={3}
                value={allowlistText}
                onChange={(e) => setAllowlistText(e.target.value)}
                className="w-full px-3.5 py-2 text-xs font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-lg cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{saving ? 'Encrypting & Saving…' : 'Save Email Observer Settings'}</span>
          </button>
        </form>
      )}

      {/* Webhook Settings */}
      {tab === 'webhook' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            saveCategory('webhook', {
              destination_url: settings.webhook.destination_url,
              ...(newWebhookSecret.trim() ? { signing_secret: newWebhookSecret } : {}),
              retry_count: settings.webhook.retry_count,
              retry_interval_seconds: settings.webhook.retry_interval_seconds,
              subscribed_events: settings.webhook.subscribed_events,
              is_active: settings.webhook.is_active,
            });
          }}
          className="glass-panel rounded-xl p-6 space-y-5"
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="md:col-span-2">
              <label htmlFor="w-url" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Webhook Destination URL (Public https:// or /api/sandbox/webhook-sink)
              </label>
              <input
                id="w-url"
                type="text"
                value={settings.webhook.destination_url}
                onChange={(e) =>
                  setSettings({ ...settings, webhook: { ...settings.webhook, destination_url: e.target.value } })
                }
                className="w-full px-3.5 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div>
              <label htmlFor="w-sec" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                Signing Secret {settings.webhook.has_signing_secret ? '(AES-256-GCM Encrypted · Blank to keep)' : ''}
              </label>
              <input
                id="w-sec"
                type="password"
                value={newWebhookSecret}
                onChange={(e) => setNewWebhookSecret(e.target.value)}
                placeholder={
                  settings.webhook.has_signing_secret ? settings.webhook.signing_secret_masked : 'whsec_...'
                }
                className="w-full px-3.5 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="w-retry" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                  Retry Count
                </label>
                <input
                  id="w-retry"
                  type="number"
                  min={1}
                  max={10}
                  value={settings.webhook.retry_count}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      webhook: { ...settings.webhook, retry_count: Number(e.target.value) },
                    })
                  }
                  className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                />
              </div>
              <div>
                <label htmlFor="w-int" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                  Base Backoff (sec)
                </label>
                <input
                  id="w-int"
                  type="number"
                  min={5}
                  max={3600}
                  value={settings.webhook.retry_interval_seconds}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      webhook: { ...settings.webhook, retry_interval_seconds: Number(e.target.value) },
                    })
                  }
                  className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-white dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                />
              </div>
            </div>
          </div>

          <fieldset>
            <legend className="text-xs font-medium text-slate-700 dark:text-slate-200 mb-2">
              Subscribed Webhook Events
            </legend>
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
              {WEBHOOK_EVENT_TYPES.map((ev) => {
                const checked = settings.webhook.subscribed_events.includes(ev);
                return (
                  <label key={ev} className="flex items-center gap-2 text-xs font-mono text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => {
                        const next = checked
                          ? settings.webhook.subscribed_events.filter((x) => x !== ev)
                          : [...settings.webhook.subscribed_events, ev];
                        setSettings({ ...settings, webhook: { ...settings.webhook, subscribed_events: next } });
                      }}
                      className="rounded border-slate-300 text-violet-700 focus:ring-violet-600"
                    />
                    <span>{ev}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-lg cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{saving ? 'Encrypting & Saving…' : 'Save Webhook Settings'}</span>
          </button>
        </form>
      )}

      {/* Encrypted .env.local Credential Sync Status */}
      {settings.credentials_storage && (
        <div className="glass-panel rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-white">
              <FileKey2 className="w-4 h-4 text-violet-700 dark:text-violet-400" aria-hidden="true" />
              <span>Local Encrypted Credential Vault ({settings.credentials_storage.storage_file})</span>
            </div>
            <span className="font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
              {settings.credentials_storage.env_local_exists ? 'SYNCED · GITIGNORED (0600)' : 'PENDING FIRST SAVE'}
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] font-mono">
            {[
              { label: 'MASTER_KEY', ok: settings.credentials_storage.has_master_key },
              { label: 'UPI_VPA_ENC', ok: settings.credentials_storage.has_merchant_upi_enc },
              { label: 'IMAP_PWD_ENC', ok: settings.credentials_storage.has_imap_password_enc },
              { label: 'WEBHOOK_ENC', ok: settings.credentials_storage.has_webhook_secret_enc },
            ].map((item) => (
              <div
                key={item.label}
                className="px-2.5 py-2 rounded-lg bg-slate-50 dark:bg-[#17142B] border border-slate-200/80 dark:border-slate-800 flex items-center justify-between"
              >
                <span className="text-slate-600 dark:text-slate-400">{item.label}</span>
                <span className={item.ok ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-slate-400'}>
                  {item.ok ? 'AES-GCM' : 'UNSET'}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Infrastructure Secret Boundary Note */}
      <div className="glass-panel rounded-xl p-4 flex items-start gap-3 text-xs text-slate-600 dark:text-slate-400">
        <Lock className="w-4 h-4 text-violet-700 dark:text-violet-400 shrink-0 mt-0.5" aria-hidden="true" />
        <p>
          Sensitive merchant credentials are encrypted with AES-256-GCM before being stored in SQL and synced to
          gitignored <span className="font-mono">.env.local</span>. Production secrets (<span className="font-mono">DATABASE_URL</span>,{' '}
          <span className="font-mono">MASTER_ENCRYPTION_KEY</span>, <span className="font-mono">ADMIN_TOKEN</span>,{' '}
          <span className="font-mono">PROVIDER_SETTLEMENT_SECRET</span>) stay exclusively server-side. Xorvila Pay never
          stores UPI PINs, OTPs, bank passwords, or customer login credentials.
        </p>
      </div>
    </div>
  );
}
