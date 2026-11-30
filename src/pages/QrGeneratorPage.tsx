import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import QRCode from 'qrcode';
import {
  Check,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode2,
  Globe,
  IndianRupee,
  Infinity as InfinityIcon,
  Plus,
  QrCode,
  RefreshCw,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Shuffle,
  Trash2,
  X,
} from 'lucide-react';
import { apiRequest, formatCurrency } from '../services/apiClient';
import { PaymentStatusText, SkeletonRows } from '../components/StatusIndicator';
import type { AdminPayLink, PaymentRecord, QrArtifact, SettingsBundle } from '../types/xorvila';

interface QrGeneratorPageProps {
  onOpenCheckout: (paymentId: string) => void;
  onOpenUniversalPayLink: (slug: string) => void;
}

const AMOUNT_PRESETS = [100, 250, 500, 1000, 2500];
const EXPIRY_PRESETS = [
  { label: '5 min', seconds: 300 },
  { label: '10 min', seconds: 600 },
  { label: '15 min', seconds: 900 },
  { label: '30 min', seconds: 1800 },
  { label: '60 min', seconds: 3600 },
];

function generateOrderRef(): string {
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `ORD-DYN-${rand}`;
}

export function QrGeneratorPage({ onOpenCheckout, onOpenUniversalPayLink }: QrGeneratorPageProps) {
  const [studioMode, setStudioMode] = useState<'universal' | 'single-order'>('universal');

  // --- Universal Private QR state ---
  const [payLinks, setPayLinks] = useState<AdminPayLink[]>([]);
  const [linksLoading, setLinksLoading] = useState(true);
  const [linksError, setLinksError] = useState<string | null>(null);
  const [linksNotice, setLinksNotice] = useState<string | null>(null);
  const [baseDomain, setBaseDomain] = useState<string>(() =>
    typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000'
  );
  const [revealedVpas, setRevealedVpas] = useState<Record<string, string | null>>({});
  const [revealingId, setRevealingId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [merchantUpiMasked, setMerchantUpiMasked] = useState<string>('••••••••••@fam');
  const [globalMaskEnabled, setGlobalMaskEnabled] = useState<boolean>(true);

  // Create / Edit Modal state
  const [showModal, setShowModal] = useState(false);
  const [editingLink, setEditingLink] = useState<AdminPayLink | null>(null);
  const [savingLink, setSavingLink] = useState(false);
  const [formTitle, setFormTitle] = useState('Xorvila Universal Pay');
  const [formSlug, setFormSlug] = useState('');
  const [formUpiId, setFormUpiId] = useState('');
  const [formMerchantName, setFormMerchantName] = useState('Xorvila Pay');
  const [formDescription, setFormDescription] = useState(
    'Scan & pay any amount securely via any UPI app. Unlimited payments supported.'
  );
  const [formMinAmount, setFormMinAmount] = useState<number>(1);
  const [formMaxAmount, setFormMaxAmount] = useState<number>(100000);
  const [formSuggested, setFormSuggested] = useState('99, 199, 499, 999');
  const [formHideUpiId, setFormHideUpiId] = useState(true);
  const [formIsActive, setFormIsActive] = useState(true);

  // --- Single-Order Dynamic QR state ---
  const [amount, setAmount] = useState('250');
  const [orderId, setOrderId] = useState(() => generateOrderRef());
  const [description, setDescription] = useState('Dynamic Sandbox Checkout');
  const [customerRef, setCustomerRef] = useState('');
  const [expirySeconds, setExpirySeconds] = useState<number>(900);
  const [submitting, setSubmitting] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [livePreviewUrl, setLivePreviewUrl] = useState<string | null>(null);
  const [payment, setPayment] = useState<PaymentRecord | null>(null);
  const [qr, setQr] = useState<QrArtifact | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState<number>(0);
  const [initialWindowSeconds, setInitialWindowSeconds] = useState<number>(900);

  const fetchPayLinks = useCallback(
    async (overrideBase?: string) => {
      setLinksLoading(true);
      try {
        const cleanBase = (overrideBase ?? baseDomain).trim().replace(/\/+$/, '');
        const [linksRes, settingsRes] = await Promise.all([
          apiRequest<{ payLinks: AdminPayLink[] }>(
            `/api/admin/pay-links?baseUrl=${encodeURIComponent(cleanBase)}`
          ),
          apiRequest<{ settings: SettingsBundle }>('/api/admin/settings').catch(() => null),
        ]);
        setPayLinks(linksRes.payLinks || []);
        if (settingsRes?.settings?.merchant?.merchant_upi_id_masked) {
          setMerchantUpiMasked(settingsRes.settings.merchant.merchant_upi_id_masked);
        }
        if (settingsRes?.settings?.merchant) {
          setGlobalMaskEnabled(settingsRes.settings.merchant.hide_upi_id_from_qr === true);
        }
        setLinksError(null);
      } catch (err: any) {
        setLinksError(err?.message ?? 'Failed to load Universal Private QRs');
      } finally {
        setLinksLoading(false);
      }
    },
    [baseDomain]
  );

  useEffect(() => {
    fetchPayLinks();
  }, [fetchPayLinks]);

  const showNotice = (msg: string) => {
    setLinksNotice(msg);
    setTimeout(() => setLinksNotice((prev) => (prev === msg ? null : prev)), 3800);
  };

  const openModal = (link?: AdminPayLink) => {
    setLinksError(null);
    if (link) {
      setEditingLink(link);
      setFormTitle(link.title);
      setFormSlug(link.slug);
      setFormUpiId('');
      setFormMerchantName(link.merchantName || 'Xorvila Pay');
      setFormDescription(link.description || '');
      setFormMinAmount(link.minAmount || 1);
      setFormMaxAmount(link.maxAmount || 100000);
      setFormSuggested((link.suggestedAmounts || [99, 199, 499, 999]).join(', '));
      setFormHideUpiId(link.hideUpiId === true);
      setFormIsActive(link.isActive !== false);
    } else {
      setEditingLink(null);
      setFormTitle('Xorvila Custom QR');
      setFormSlug('');
      setFormUpiId('');
      setFormMerchantName('Xorvila Pay');
      setFormDescription('Scan & pay any amount securely via any UPI app. Unlimited payments supported.');
      setFormMinAmount(1);
      setFormMaxAmount(100000);
      setFormSuggested('99, 199, 499, 999');
      setFormHideUpiId(false);
      setFormIsActive(true);
    }
    setShowModal(true);
  };

  const handleSavePayLink = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingLink(true);
    setLinksError(null);
    try {
      const res = await apiRequest<{ message?: string }>('/api/admin/pay-links', {
        method: 'POST',
        body: {
          id: editingLink?.id,
          title: formTitle.trim(),
          slug: formSlug.trim() || undefined,
          upiId: formUpiId.trim() || undefined,
          merchantName: formMerchantName.trim() || 'Xorvila Pay',
          description: formDescription.trim(),
          minAmount: Number(formMinAmount),
          maxAmount: Number(formMaxAmount),
          suggestedAmounts: formSuggested,
          hideUpiId: formHideUpiId,
          isActive: formIsActive,
        },
      });
      setShowModal(false);
      showNotice(res.message || 'Universal Private QR saved.');
      await fetchPayLinks();
    } catch (err: any) {
      setLinksError(err?.message ?? 'Failed to save Universal Private QR');
    } finally {
      setSavingLink(false);
    }
  };

  const handleToggleActive = async (link: AdminPayLink) => {
    try {
      await apiRequest('/api/admin/pay-links', {
        method: 'POST',
        body: {
          id: link.id,
          title: link.title,
          slug: link.slug,
          merchantName: link.merchantName,
          description: link.description,
          minAmount: link.minAmount,
          maxAmount: link.maxAmount,
          suggestedAmounts: link.suggestedAmounts,
          hideUpiId: link.hideUpiId,
          isActive: !link.isActive,
        },
      });
      showNotice(`QR "/q/${link.slug}" ${!link.isActive ? 'activated' : 'paused'}.`);
      await fetchPayLinks();
    } catch (err: any) {
      setLinksError(err?.message ?? 'Could not update QR status');
    }
  };

  const handleToggleMaskMode = async (link: AdminPayLink) => {
    const nextHide = !link.hideUpiId;
    try {
      await apiRequest('/api/admin/pay-links', {
        method: 'POST',
        body: {
          id: link.id,
          title: link.title,
          slug: link.slug,
          merchantName: link.merchantName,
          description: link.description,
          minAmount: link.minAmount,
          maxAmount: link.maxAmount,
          suggestedAmounts: link.suggestedAmounts,
          hideUpiId: nextHide,
          isActive: link.isActive,
        },
      });
      showNotice(
        nextHide
          ? `"/q/${link.slug}" set to MASKED (UPI ID & phone hidden on checkout).`
          : `"/q/${link.slug}" set to NOT MASKED (direct UPI QR & VPA visible on checkout).`
      );
      await fetchPayLinks();
    } catch (err: any) {
      setLinksError(err?.message ?? 'Could not switch mask mode');
    }
  };

  const handleDeletePayLink = async (link: AdminPayLink) => {
    try {
      await apiRequest(`/api/admin/pay-links/${encodeURIComponent(link.id)}`, { method: 'DELETE' });
      setConfirmDeleteId(null);
      showNotice(`Deleted Universal QR "/q/${link.slug}".`);
      await fetchPayLinks();
    } catch (err: any) {
      setLinksError(err?.message ?? 'Failed to delete Universal QR');
    }
  };

  const handleToggleRevealVpa = async (linkId: string) => {
    if (revealedVpas[linkId]) {
      setRevealedVpas((prev) => ({ ...prev, [linkId]: null }));
      return;
    }
    setRevealingId(linkId);
    try {
      const res = await apiRequest<{ upiId: string }>(
        `/api/admin/pay-links/${encodeURIComponent(linkId)}/reveal-vpa`
      );
      setRevealedVpas((prev) => ({ ...prev, [linkId]: res.upiId || 'Not configured' }));
    } catch (err: any) {
      setLinksError(err?.message ?? 'Only Admin / Super Admin roles can reveal encrypted VPAs');
    } finally {
      setRevealingId(null);
    }
  };

  const handleDownloadPureQr = async (link: AdminPayLink) => {
    setDownloadingId(`${link.id}_pure`);
    try {
      const src = link.qrDataUrl;
      if (!src) throw new Error('QR not ready');
      const a = document.createElement('a');
      a.href = src;
      a.download = `${link.slug}-${link.hideUpiId ? 'masked' : 'direct-upi'}-qr.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      showNotice(
        link.hideUpiId
          ? 'Pure Universal QR downloaded (UPI ID hidden).'
          : 'Direct UPI QR downloaded — encodes upi://pay for direct payment to 7667021900@fam.'
      );
    } catch {
      setLinksError('Failed to download QR PNG');
    } finally {
      setDownloadingId(null);
    }
  };

  // Printable Branded Standee Card PNG via Canvas
  const handleDownloadStandeeCard = async (link: AdminPayLink) => {
    setDownloadingId(`${link.id}_card`);
    try {
      const cleanBase = baseDomain.trim().replace(/\/+$/, '');
      const targetUrl = `${cleanBase}/q/${link.slug}`;
      const qrSrc = link.qrDataUrl;
      if (!qrSrc) throw new Error('QR not ready');

      await new Promise<void>((resolve, reject) => {
        const qrImg = new Image();
        qrImg.onload = () => {
          const W = 900;
          const H = 1220;
          const canvas = document.createElement('canvas');
          canvas.width = W;
          canvas.height = H;
          const ctx = canvas.getContext('2d');
          if (!ctx) return reject(new Error('Canvas unsupported'));

          ctx.fillStyle = '#0B081A';
          ctx.fillRect(0, 0, W, H);

          const grad = ctx.createLinearGradient(0, 0, W, 310);
          grad.addColorStop(0, '#6D28D9');
          grad.addColorStop(0.55, '#4F46E5');
          grad.addColorStop(1, '#3B0764');
          ctx.fillStyle = grad;
          ctx.fillRect(0, 0, W, 300);

          ctx.fillStyle = 'rgba(255,255,255,0.16)';
          ctx.beginPath();
          ctx.roundRect(W / 2 - 205, 46, 410, 44, 10);
          ctx.fill();
          ctx.fillStyle = '#E9D5FF';
          ctx.font = 'bold 19px system-ui, -apple-system, sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(link.hideUpiId ? 'XORVILA UNIVERSAL PRIVATE PAY' : 'XORVILA INSTANT UPI PAY', W / 2, 75);

          ctx.fillStyle = '#FFFFFF';
          ctx.font = '800 46px system-ui, -apple-system, sans-serif';
          ctx.fillText((link.title || 'Xorvila Pay').slice(0, 28), W / 2, 162);

          ctx.fillStyle = '#DDD6FE';
          ctx.font = '600 23px system-ui, -apple-system, sans-serif';
          ctx.fillText('Scan & Pay Any Custom Amount · Unlimited Uses', W / 2, 212);

          // Crisp White QR Box
          const boxX = 140;
          const boxY = 265;
          const boxW = W - 280;
          const boxH = 650;
          ctx.fillStyle = '#FFFFFF';
          ctx.beginPath();
          ctx.roundRect(boxX, boxY, boxW, boxH, 28);
          ctx.fill();

          const qrSize = 500;
          ctx.drawImage(qrImg, W / 2 - qrSize / 2, boxY + 46, qrSize, qrSize);

          ctx.fillStyle = '#0F172A';
          ctx.font = '800 24px system-ui, -apple-system, sans-serif';
          ctx.fillText(
            link.hideUpiId ? 'SCAN WITH CAMERA OR ANY QR SCANNER' : 'SCAN WITH GPAY, PHONEPE, PAYTM OR BHIM',
            W / 2,
            boxY + 592
          );

          ctx.fillStyle = '#6D28D9';
          ctx.font = '700 20px system-ui, -apple-system, sans-serif';
          ctx.fillText(
            `Accepts ₹${link.minAmount.toLocaleString('en-IN')} – ₹${link.maxAmount.toLocaleString('en-IN')}`,
            W / 2,
            boxY + 626
          );

          // Bottom Info Banner
          ctx.fillStyle = link.hideUpiId ? 'rgba(16, 185, 129, 0.14)' : 'rgba(124, 58, 237, 0.14)';
          ctx.strokeStyle = link.hideUpiId ? 'rgba(16, 185, 129, 0.45)' : 'rgba(124, 58, 237, 0.45)';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.roundRect(140, 956, W - 280, 74, 16);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = link.hideUpiId ? '#6EE7B7' : '#DDD6FE';
          ctx.font = '700 22px system-ui, -apple-system, sans-serif';
          ctx.fillText(
            link.hideUpiId ? 'UPI ID PRIVACY SHIELD · PHONE NUMBER HIDDEN' : `PAYEE UPI: ${link.upiIdMasked || '7667021900@fam'}`,
            W / 2,
            1001
          );

          ctx.fillStyle = '#94A3B8';
          ctx.font = '600 20px monospace';
          ctx.fillText(targetUrl, W / 2, 1098);

          ctx.fillStyle = '#64748B';
          ctx.font = '700 17px system-ui, -apple-system, sans-serif';
          ctx.fillText('POWERED BY XORVILA PAY GATEWAY', W / 2, 1152);

          const pngUrl = canvas.toDataURL('image/png');
          const a = document.createElement('a');
          a.href = pngUrl;
          a.download = `${link.slug}-xorvila-standee-qr.png`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          resolve();
        };
        qrImg.onerror = () => reject(new Error('QR image load failed'));
        qrImg.src = qrSrc;
      });
      showNotice('Branded QR Standee Card downloaded.');
    } catch {
      setLinksError('Failed to generate branded standee card');
    } finally {
      setDownloadingId(null);
    }
  };

  // --- Single-Order Dynamic QR logic ---
  const numericAmount = Number(amount);
  const validAmount = Number.isFinite(numericAmount) && numericAmount > 0 ? numericAmount : 0;

  const liveDynamicUri = useMemo(() => {
    if (!globalMaskEnabled) {
      const cleanVpa = '7667021900@fam';
      const cleanAmount = validAmount > 0 ? validAmount.toFixed(2) : '0.00';
      const cleanName = 'Xorvila Pay';
      const cleanRef = (orderId.trim() || 'ORD-DYN-PREVIEW').slice(0, 35);
      const cleanNote = (description.trim() || 'Xorvila Pay').slice(0, 64);
      return `upi://pay?pa=${encodeURIComponent(cleanVpa)}&pn=${encodeURIComponent(cleanName)}&mc=0000&mode=02&purpose=00&orgid=000000&am=${cleanAmount}&cu=INR&tr=${encodeURIComponent(cleanRef)}&tn=${encodeURIComponent(cleanNote)}`;
    }
    const params = new URLSearchParams({
      mode: 'dynamic-preview',
      oid: orderId.trim() || 'ORD-DYN-PREVIEW',
      am: validAmount > 0 ? validAmount.toFixed(2) : '0.00',
      cu: 'INR',
      exp: String(expirySeconds),
      tn: (description.trim() || 'Xorvila Pay Sandbox').slice(0, 48),
      env: 'SANDBOX',
    });
    return `xorvila-sandbox://dynamic-pay?${params.toString()}`;
  }, [orderId, validAmount, expirySeconds, description, globalMaskEnabled]);

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(liveDynamicUri, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 320,
      color: { dark: '#1E1038', light: '#FFFFFF' },
    })
      .then((url) => {
        if (active) setLivePreviewUrl(url);
      })
      .catch(() => {
        if (active) setLivePreviewUrl(null);
      });
    return () => {
      active = false;
    };
  }, [liveDynamicUri]);

  useEffect(() => {
    if (!payment?.expires_at) return;
    const updateCountdown = () => {
      const diff = Math.max(0, Math.floor((new Date(payment.expires_at).getTime() - Date.now()) / 1000));
      setRemainingSeconds(diff);
    };
    updateCountdown();
    const timer = setInterval(updateCountdown, 1000);
    return () => clearInterval(timer);
  }, [payment?.expires_at]);

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{ payment: PaymentRecord; qr: QrArtifact | null }>('/api/admin/payments', {
        method: 'POST',
        body: {
          amount: Number(amount),
          currency: 'INR',
          order_id: orderId.trim(),
          description: description.trim(),
          customer_reference: customerRef.trim() || undefined,
          environment: 'SANDBOX',
          expiry_seconds: expirySeconds,
        },
      });
      setPayment(res.payment);
      setQr(res.qr);
      setInitialWindowSeconds(expirySeconds);
      setOrderId(generateOrderRef());
    } catch (err: any) {
      setError(err?.message ?? 'Failed to generate dynamic sandbox QR');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRegenerate = async () => {
    if (!payment) return;
    setRegenerating(true);
    setError(null);
    try {
      const res = await apiRequest<{ payment: PaymentRecord; qr: QrArtifact }>(
        `/api/admin/payments/${encodeURIComponent(payment.payment_id)}/regenerate-qr`,
        { method: 'POST' }
      );
      setPayment(res.payment);
      setQr(res.qr);
      const windowSecs = Math.max(
        60,
        Math.floor((new Date(res.payment.expires_at).getTime() - Date.now()) / 1000)
      );
      setInitialWindowSeconds(windowSecs);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to regenerate QR');
    } finally {
      setRegenerating(false);
    }
  };

  const handleCopy = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(label);
      setTimeout(() => setCopiedField(null), 1800);
    } catch {
      // clipboard fallback
    }
  };

  const handleCopyLink = async (link: AdminPayLink) => {
    try {
      await navigator.clipboard.writeText(link.payUrl);
      setCopiedId(link.id);
      showNotice(`Copied ${link.payUrl}`);
      setTimeout(() => setCopiedId((prev) => (prev === link.id ? null : prev)), 1800);
    } catch {
      // ignore
    }
  };

  const handleDownloadPng = () => {
    if (!qr?.dataUrl || !payment) return;
    const link = document.createElement('a');
    link.href = qr.dataUrl;
    link.download = `xorvila-dynamic-qr-${payment.payment_id}.png`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const handleDownloadSvg = () => {
    if (!qr?.svg || !payment) return;
    const blob = new Blob([qr.svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `xorvila-dynamic-qr-${payment.payment_id}.svg`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const formatCountdown = (sec: number) => {
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  };

  const progressPct =
    payment && initialWindowSeconds > 0
      ? Math.max(0, Math.min(100, (remainingSeconds / initialWindowSeconds) * 100))
      : 100;

  const activeUniversalCount = payLinks.filter((p) => p.isActive).length;
  const totalUniversalOrders = payLinks.reduce((s, p) => s + (p.paymentCount || 0), 0);
  const totalUniversalVolume = payLinks.reduce((s, p) => s + (p.totalCollected || 0), 0);

  return (
    <div className="space-y-6">
      {/* Studio Header + Segmented Mode Switcher */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h2 className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            {studioMode === 'universal' ? 'Universal Private QR Generator' : 'Single-Order Dynamic QR Studio'}
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5 max-w-2xl">
            {studioMode === 'universal'
              ? 'Permanent, reusable QR codes that accept unlimited custom-amount payments while keeping your merchant UPI ID and phone number hidden from QR scanners.'
              : 'Live-updating dynamic QR codes bound to a single fixed amount, unique order reference, and custom expiry window.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <div
            className="inline-flex items-center p-1 rounded-xl bg-slate-200/80 dark:bg-[#161328]"
            role="tablist"
            aria-label="QR Generator Mode"
          >
            <button
              type="button"
              role="tab"
              aria-selected={studioMode === 'universal'}
              onClick={() => setStudioMode('universal')}
              className={`px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                studioMode === 'universal'
                  ? 'bg-white dark:bg-violet-700 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              Universal Private QR
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={studioMode === 'single-order'}
              onClick={() => setStudioMode('single-order')}
              className={`px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                studioMode === 'single-order'
                  ? 'bg-white dark:bg-violet-700 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              Single-Order QR
            </button>
          </div>

          {studioMode === 'universal' && (
            <button
              type="button"
              onClick={() => openModal()}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-xl shadow-sm shadow-violet-700/20 whitespace-nowrap cursor-pointer"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              <span>Create Universal QR</span>
            </button>
          )}
        </div>
      </div>

      {studioMode === 'universal' ? (
        <div className="space-y-6">
          {/* 3-Card Metrics Strip */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="glass-panel rounded-2xl p-5 flex items-center justify-between gap-4">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Active Universal QRs
                </p>
                <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
                  {activeUniversalCount}
                </p>
                <p className="mt-0.5 text-xs text-violet-700 dark:text-violet-300 font-medium">
                  Unlimited txns · No expiry
                </p>
              </div>
              <div className="p-3 rounded-xl bg-violet-50 dark:bg-violet-500/15 text-violet-700 dark:text-violet-300">
                <InfinityIcon className="w-5 h-5" aria-hidden="true" />
              </div>
            </div>

            <div className="glass-panel rounded-2xl p-5 flex items-center justify-between gap-4">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Collected via Universal QRs
                </p>
                <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-emerald-700 dark:text-emerald-400">
                  {formatCurrency(totalUniversalVolume, 'INR')}
                </p>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  {totalUniversalOrders} portal order{totalUniversalOrders === 1 ? '' : 's'} created
                </p>
              </div>
              <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-400">
                <IndianRupee className="w-5 h-5" aria-hidden="true" />
              </div>
            </div>

            <div className="glass-panel rounded-2xl p-5 flex items-center justify-between gap-4">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  UPI Visibility Mode
                </p>
                <p
                  className={`mt-1 font-mono text-base font-bold ${
                    globalMaskEnabled ? 'text-emerald-700 dark:text-emerald-400' : 'text-violet-700 dark:text-violet-300'
                  }`}
                >
                  {globalMaskEnabled ? 'MASKED (PRIVATE)' : 'NOT MASKED (DIRECT)'}
                </p>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  {globalMaskEnabled
                    ? 'Checkout hides VPA & uses /upi-launch'
                    : 'Checkout embeds direct upi://pay QR'}
                </p>
              </div>
              <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-400">
                <ShieldCheck className="w-5 h-5" aria-hidden="true" />
              </div>
            </div>
          </div>

          {/* Base Domain Target URL Bar */}
          <div className="glass-panel rounded-2xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 text-xs">
              <Globe className="w-4 h-4 text-violet-700 dark:text-violet-400 shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <p className="font-semibold text-slate-900 dark:text-white">QR Target Base Domain URL</p>
                <p className="text-slate-500 dark:text-slate-400 mt-0.5">
                  Scanners route directly to{' '}
                  <span className="font-mono text-violet-700 dark:text-violet-300">
                    {baseDomain.replace(/\/+$/, '')}/q/&lt;slug&gt;
                  </span>{' '}
                  — zero phone number in QR payload.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 w-full md:w-auto md:min-w-[340px]">
              <input
                type="url"
                aria-label="QR Target Base Domain URL"
                value={baseDomain}
                onChange={(e) => setBaseDomain(e.target.value)}
                placeholder="https://pay.yourdomain.com"
                className="flex-1 px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#17142B] border border-slate-200 dark:border-slate-700 font-mono text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-violet-600"
              />
              <button
                type="button"
                onClick={() => fetchPayLinks(baseDomain)}
                className="px-3.5 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-xl whitespace-nowrap cursor-pointer"
              >
                Apply URL
              </button>
            </div>
          </div>

          {linksNotice && (
            <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/35 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-900 dark:text-emerald-200 flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>{linksNotice}</span>
            </div>
          )}
          {linksError && (
            <div
              role="alert"
              className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200"
            >
              {linksError}
            </div>
          )}

          {/* Universal QR Cards Grid */}
          {linksLoading ? (
            <div className="glass-panel rounded-2xl p-6">
              <SkeletonRows rows={4} />
            </div>
          ) : payLinks.length === 0 ? (
            <div className="glass-panel rounded-2xl p-12 text-center space-y-3">
              <QrCode className="w-10 h-10 text-violet-400 mx-auto" aria-hidden="true" />
              <p className="text-sm font-semibold text-slate-900 dark:text-white">No Universal Private QRs yet</p>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                Create a reusable `/q/slug` portal QR so customers can scan and pay any amount without seeing your phone
                number or UPI VPA.
              </p>
              <button
                type="button"
                onClick={() => openModal()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-xl cursor-pointer"
              >
                <Plus className="w-4 h-4" aria-hidden="true" />
                <span>Create First Universal QR</span>
              </button>
            </div>
          ) : (
            <div className={payLinks.length === 1 ? 'grid grid-cols-1 max-w-3xl gap-6' : 'grid grid-cols-1 xl:grid-cols-2 gap-6'}>
              {payLinks.map((link) => {
                const revealedVpa = revealedVpas[link.id];
                const isDeleting = confirmDeleteId === link.id;
                return (
                  <motion.article
                    key={link.id}
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                    className="glass-panel rounded-2xl p-5 flex flex-col sm:flex-row gap-5"
                  >
                    {/* Left: Crisp QR Card Preview */}
                    <div className="flex flex-col items-center justify-between bg-slate-50 dark:bg-[#151226] border border-slate-200/80 dark:border-violet-500/20 rounded-2xl p-4 w-full sm:w-52 shrink-0">
                      <span className="font-mono text-[10px] font-bold uppercase tracking-wider text-violet-700 dark:text-violet-300 text-center">
                        SCAN &amp; PAY ANY AMOUNT
                      </span>

                      <div className="my-2.5 bg-white p-2.5 rounded-xl border border-violet-200/90 shadow-xs w-40 h-40 flex items-center justify-center">
                        {link.qrDataUrl ? (
                          <img
                            src={link.qrDataUrl}
                            alt={`Universal Private QR for ${link.title}`}
                            className="w-full h-full object-contain block"
                          />
                        ) : (
                          <QrCode className="w-12 h-12 text-slate-400" aria-hidden="true" />
                        )}
                      </div>

                      <div className="text-center space-y-1 w-full">
                        <p
                          className={`inline-flex items-center justify-center gap-1 text-[11px] font-semibold ${
                            link.hideUpiId
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-violet-700 dark:text-violet-300'
                          }`}
                        >
                          <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>{link.hideUpiId ? 'Checkout VPA Masked' : 'Direct UPI QR (upi://pay)'}</span>
                        </p>
                        <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {link.hideUpiId ? `/q/${link.slug}` : (link.upiIdMasked || '7667021900@fam')}
                        </p>
                      </div>
                    </div>

                    {/* Right: Controls, Masked VPA, Stats & Actions */}
                    <div className="flex-1 flex flex-col justify-between gap-4 min-w-0">
                      <div className="space-y-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <h3 className="font-display text-lg font-bold text-slate-900 dark:text-white truncate">
                              {link.title}
                            </h3>
                            {link.description && (
                              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5 line-clamp-2">
                                {link.description}
                              </p>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => handleToggleMaskMode(link)}
                              title="Toggle Masked vs Not-Masked on checkout"
                              className={`px-2.5 py-1 rounded-lg text-[11px] font-mono font-semibold border cursor-pointer ${
                                link.hideUpiId
                                  ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
                                  : 'bg-violet-50 dark:bg-violet-950/40 border-violet-200 dark:border-violet-700 text-violet-800 dark:text-violet-300'
                              }`}
                            >
                              {link.hideUpiId ? 'MASKED' : 'NOT MASKED'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleToggleActive(link)}
                              className={`px-2.5 py-1 rounded-lg text-[11px] font-mono font-semibold border cursor-pointer ${
                                link.isActive
                                  ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
                                  : 'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400'
                              }`}
                            >
                              {link.isActive ? 'ACTIVE' : 'PAUSED'}
                            </button>
                          </div>
                        </div>

                        {/* Destination VPA (Masked by Default, Audited Admin Reveal) */}
                        <div className="p-3 rounded-xl bg-slate-50 dark:bg-[#161328] border border-slate-200/80 dark:border-slate-800 flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                              {link.hideUpiId
                                ? 'Receiving VPA (Masked on Checkout)'
                                : 'Receiving VPA (Visible on Checkout)'}
                            </p>
                            <p className="font-mono text-xs font-semibold text-slate-900 dark:text-violet-200 mt-0.5 truncate">
                              {revealedVpa ?? link.upiIdMasked}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleToggleRevealVpa(link.id)}
                            disabled={revealingId === link.id}
                            aria-label={revealedVpa ? 'Hide UPI ID' : 'Reveal UPI ID'}
                            title={revealedVpa ? 'Hide UPI ID' : 'Reveal UPI ID (Audited)'}
                            className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#1D1936] text-slate-600 dark:text-slate-300 hover:text-violet-700 dark:hover:text-violet-300 cursor-pointer shrink-0"
                          >
                            {revealedVpa ? (
                              <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                            ) : (
                              <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                            )}
                          </button>
                        </div>

                        {/* 3-Column Metrics */}
                        <div className="grid grid-cols-3 gap-2 text-center">
                          <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-[#161328] border border-slate-200/70 dark:border-violet-500/15">
                            <p className="text-[10px] font-semibold uppercase text-slate-500 dark:text-slate-400">
                              Orders
                            </p>
                            <p className="mt-0.5 font-mono text-xs font-bold tabular-nums text-slate-900 dark:text-white">
                              {link.paymentCount} / ∞
                            </p>
                          </div>
                          <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-[#161328] border border-slate-200/70 dark:border-violet-500/15">
                            <p className="text-[10px] font-semibold uppercase text-slate-500 dark:text-slate-400">
                              Collected
                            </p>
                            <p className="mt-0.5 font-mono text-xs font-bold tabular-nums text-emerald-700 dark:text-emerald-400">
                              ₹{link.totalCollected.toLocaleString('en-IN')}
                            </p>
                          </div>
                          <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-[#161328] border border-slate-200/70 dark:border-violet-500/15">
                            <p className="text-[10px] font-semibold uppercase text-slate-500 dark:text-slate-400">
                              Range
                            </p>
                            <p className="mt-0.5 font-mono text-[11px] font-bold tabular-nums text-violet-700 dark:text-violet-300">
                              ₹{link.minAmount}–₹{link.maxAmount >= 1000 ? `${Math.round(link.maxAmount / 1000)}k` : link.maxAmount}
                            </p>
                          </div>
                        </div>
                      </div>

                      {/* Download & Share Actions */}
                      <div className="space-y-2 pt-3 border-t border-slate-200/80 dark:border-violet-500/15">
                        <div className="grid grid-cols-2 gap-2">
                          <button
                            type="button"
                            onClick={() => handleDownloadStandeeCard(link)}
                            disabled={downloadingId === `${link.id}_card`}
                            className="py-2 px-2.5 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 disabled:opacity-60 rounded-xl inline-flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            <span>{downloadingId === `${link.id}_card` ? 'Building…' : 'Download QR Card'}</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => handleDownloadPureQr(link)}
                            disabled={downloadingId === `${link.id}_pure`}
                            className="py-2 px-2.5 text-xs font-semibold text-violet-700 dark:text-violet-200 bg-violet-50 dark:bg-violet-500/15 hover:bg-violet-100 dark:hover:bg-violet-500/25 border border-violet-200 dark:border-violet-500/30 rounded-xl inline-flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
                          >
                            <QrCode className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            <span>Pure QR PNG</span>
                          </button>
                        </div>

                        {isDeleting ? (
                          <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 flex items-center justify-between gap-2 text-xs">
                            <span className="text-rose-800 dark:text-rose-200 font-medium">
                              Delete /q/{link.slug}?
                            </span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 cursor-pointer"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeletePayLink(link)}
                                className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-semibold cursor-pointer"
                              >
                                Confirm
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleCopyLink(link)}
                              className="flex-1 py-2 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
                            >
                              {copiedId === link.id ? (
                                <Check className="w-3.5 h-3.5 shrink-0 text-emerald-600" aria-hidden="true" />
                              ) : (
                                <Copy className="w-3.5 h-3.5 shrink-0 text-violet-600 dark:text-violet-400" aria-hidden="true" />
                              )}
                              <span>{copiedId === link.id ? 'Copied' : 'Copy Link'}</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => onOpenUniversalPayLink(link.slug)}
                              className="flex-1 py-2 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
                            >
                              <ExternalLink className="w-3.5 h-3.5 shrink-0 text-violet-600 dark:text-violet-400" aria-hidden="true" />
                              <span>Open Pay Page</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => openModal(link)}
                              aria-label={`Edit ${link.title}`}
                              title="Edit Universal QR"
                              className="p-2 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                            >
                              <Settings className="w-4 h-4" aria-hidden="true" />
                            </button>

                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(link.id)}
                              aria-label={`Delete ${link.title}`}
                              title="Delete Universal QR"
                              className="p-2 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-xl hover:text-rose-600 hover:border-rose-300 dark:hover:border-rose-800 cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" aria-hidden="true" />
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </motion.article>
                );
              })}
            </div>
          )}

          {/* Privacy Architecture Note */}
          <div className="glass-panel rounded-2xl p-4 flex items-start gap-3 text-xs text-slate-600 dark:text-slate-400">
            <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" aria-hidden="true" />
            <p>
              <strong className="text-slate-900 dark:text-white">How Phone Number Leak Protection Works:</strong>{' '}
              Universal QRs encode only your hosted portal link (<span className="font-mono">/q/slug</span>) — never your
              phone number or raw <span className="font-mono">upi://pay?pa=...</span> string, so camera scanners, QR
              decoders, and printed standee cards never expose your mobile number. For end-to-end masking inside bank UPI
              apps during live settlement, configure a non-phone alias VPA (e.g.{' '}
              <span className="font-mono">xorvila@fam</span>) in Settings.
            </p>
          </div>
        </div>
      ) : (
        /* Single-Order Dynamic Sandbox QR Studio */
        <div className="space-y-6">
          <div className="glass-panel rounded-2xl p-4 flex items-start gap-3 text-xs text-slate-700 dark:text-slate-300">
            <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <p>
              <strong className="text-slate-900 dark:text-white">Sandbox-First Safeguard:</strong> Dynamic QR codes stay{' '}
              <span className="font-mono font-semibold">PENDING</span> until an authorised payment-provider settlement
              event arrives. Scanning a QR code never proves payment, and no merchant phone number or UPI VPA is embedded.
            </p>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
            {/* Left: Dynamic Builder Form */}
            <section className="lg:col-span-6 glass-panel rounded-2xl p-6">
              <div className="flex items-center justify-between mb-4">
                <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                  Configure Single-Order Dynamic QR
                </h3>
                <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">INR · SANDBOX</span>
              </div>

              {error && (
                <div
                  role="alert"
                  className="mb-4 p-3 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200"
                >
                  {error}
                </div>
              )}

              <form onSubmit={handleGenerate} className="space-y-4">
                <div>
                  <label htmlFor="qr-amount" className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                    Payment Amount (INR)
                  </label>
                  <input
                    id="qr-amount"
                    type="number"
                    step="0.01"
                    min="1"
                    required
                    value={amount}
                    onChange={(e) => {
                      setAmount(e.target.value);
                      if (payment) {
                        setPayment(null);
                        setQr(null);
                      }
                    }}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50/70 dark:bg-[#17142B] border border-slate-200 dark:border-slate-700 font-mono text-sm text-slate-900 dark:text-white focus:bg-white dark:focus:bg-[#17142B] focus:outline-none focus:ring-2 focus:ring-violet-600"
                  />
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {AMOUNT_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => {
                          setAmount(String(preset));
                          if (payment) {
                            setPayment(null);
                            setQr(null);
                          }
                        }}
                        className={`px-2.5 py-1 text-xs font-mono rounded-lg transition-colors cursor-pointer ${
                          Number(amount) === preset
                            ? 'bg-violet-700 text-white'
                            : 'bg-slate-100 dark:bg-[#1A1730] text-slate-700 dark:text-slate-300 hover:bg-violet-50 dark:hover:bg-violet-500/15'
                        }`}
                      >
                        ₹{preset.toLocaleString('en-IN')}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label htmlFor="qr-order" className="block text-sm font-medium text-slate-700 dark:text-slate-200">
                      Order Reference (Unique)
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        setOrderId(generateOrderRef());
                        if (payment) {
                          setPayment(null);
                          setQr(null);
                        }
                      }}
                      className="inline-flex items-center gap-1 text-xs font-medium text-violet-700 dark:text-violet-300 hover:underline cursor-pointer"
                    >
                      <Shuffle className="w-3 h-3" aria-hidden="true" />
                      <span>New ID</span>
                    </button>
                  </div>
                  <input
                    id="qr-order"
                    type="text"
                    required
                    value={orderId}
                    onChange={(e) => {
                      setOrderId(e.target.value);
                      if (payment) {
                        setPayment(null);
                        setQr(null);
                      }
                    }}
                    placeholder="ORD-DYN-2026"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50/70 dark:bg-[#17142B] border border-slate-200 dark:border-slate-700 font-mono text-sm text-slate-900 dark:text-white focus:bg-white dark:focus:bg-[#17142B] focus:outline-none focus:ring-2 focus:ring-violet-600"
                  />
                </div>

                <div>
                  <span className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                    Dynamic Expiry Window
                  </span>
                  <div className="grid grid-cols-5 gap-1.5">
                    {EXPIRY_PRESETS.map((opt) => (
                      <button
                        key={opt.seconds}
                        type="button"
                        onClick={() => {
                          setExpirySeconds(opt.seconds);
                          if (payment) {
                            setPayment(null);
                            setQr(null);
                          }
                        }}
                        className={`px-2 py-2 text-xs font-mono font-medium rounded-xl transition-colors cursor-pointer ${
                          expirySeconds === opt.seconds
                            ? 'bg-violet-700 text-white shadow-xs'
                            : 'bg-slate-100 dark:bg-[#1A1730] text-slate-700 dark:text-slate-300 hover:bg-violet-50 dark:hover:bg-violet-500/15'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label htmlFor="qr-desc" className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                    Payment Note / Description
                  </label>
                  <input
                    id="qr-desc"
                    type="text"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="e.g. Monthly Pro Subscription"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50/70 dark:bg-[#17142B] border border-slate-200 dark:border-slate-700 text-sm text-slate-900 dark:text-white focus:bg-white dark:focus:bg-[#17142B] focus:outline-none focus:ring-2 focus:ring-violet-600"
                  />
                </div>

                <div>
                  <label htmlFor="qr-cust" className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1.5">
                    Customer Reference (Optional)
                  </label>
                  <input
                    id="qr-cust"
                    type="text"
                    value={customerRef}
                    onChange={(e) => setCustomerRef(e.target.value)}
                    placeholder="cust_10482"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50/70 dark:bg-[#17142B] border border-slate-200 dark:border-slate-700 text-sm text-slate-900 dark:text-white focus:bg-white dark:focus:bg-[#17142B] focus:outline-none focus:ring-2 focus:ring-violet-600"
                  />
                </div>

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 text-sm font-semibold text-white bg-violet-700 hover:bg-violet-800 disabled:opacity-60 rounded-xl shadow-sm shadow-violet-700/20 transition-colors cursor-pointer"
                >
                  <QrCode className="w-4 h-4" aria-hidden="true" />
                  <span>{submitting ? 'Issuing Dynamic Sandbox QR…' : 'Generate & Lock Dynamic QR'}</span>
                </button>
              </form>
            </section>

            {/* Right: Live Dynamic QR Preview / Locked Active Payment QR */}
            <section className="lg:col-span-6 glass-panel rounded-2xl p-6 flex flex-col justify-between">
              {!payment ? (
                <div className="space-y-5 flex-1 flex flex-col justify-between">
                  <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-200/80 dark:border-violet-500/15">
                    <div>
                      <p className="font-mono text-[11px] font-semibold text-violet-700 dark:text-violet-300">
                        LIVE DYNAMIC QR PREVIEW · SANDBOX
                      </p>
                      <p className="font-mono text-2xl font-bold text-slate-900 dark:text-white mt-0.5 tabular-nums">
                        {formatCurrency(validAmount, 'INR')}
                      </p>
                    </div>
                    <span className="font-mono text-xs text-slate-500 dark:text-slate-400 inline-flex items-center gap-1">
                      <Clock className="w-3.5 h-3.5" aria-hidden="true" />
                      {Math.round(expirySeconds / 60)}m window
                    </span>
                  </div>

                  <div className="flex flex-col items-center py-2">
                    <div className="relative p-3.5 bg-white rounded-2xl border border-violet-200/80 shadow-md shadow-violet-900/5 overflow-hidden">
                      {livePreviewUrl ? (
                        <img
                          src={livePreviewUrl}
                          alt="Live dynamic sandbox QR preview"
                          className="w-48 h-48 block"
                        />
                      ) : (
                        <div className="w-48 h-48 bg-slate-100 rounded-lg animate-pulse" />
                      )}
                      <div
                        aria-hidden="true"
                        className="qr-scan-beam pointer-events-none absolute left-3 right-3 top-3 h-0.5 bg-gradient-to-r from-transparent via-violet-600/75 to-transparent"
                      />
                    </div>
                    <p className="mt-3 text-xs text-slate-600 dark:text-slate-400 text-center max-w-sm">
                      {globalMaskEnabled
                        ? 'Updates dynamically with UPI privacy shield. Zero phone number is embedded.'
                        : 'Updates dynamically. Encodes direct NPCI upi://pay URI for instant UPI app scanning.'}
                    </p>
                  </div>

                  <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-[#19162E] border border-slate-200/70 dark:border-violet-500/15 space-y-1">
                    <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Dynamic Intent Payload</p>
                    <p className="font-mono text-[11px] text-slate-800 dark:text-slate-200 break-all">
                      {liveDynamicUri}
                    </p>
                  </div>
                </div>
              ) : (
                <div className="space-y-5">
                  <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-200/80 dark:border-violet-500/15">
                    <div>
                      <p className="font-mono text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                        {qr?.label || 'SANDBOX TEST QR — NOT PROOF OF PAYMENT'}
                      </p>
                      <p className="font-mono text-2xl font-bold text-slate-900 dark:text-white mt-0.5 tabular-nums">
                        {formatCurrency(payment.amount, payment.currency)}
                      </p>
                    </div>
                    <PaymentStatusText
                      status={remainingSeconds === 0 && payment.status === 'PENDING' ? 'EXPIRED' : payment.status}
                    />
                  </div>

                  {qr && (
                    <div className="flex flex-col items-center py-1">
                      <div className="relative p-3.5 bg-white rounded-2xl border border-violet-200/90 shadow-md shadow-violet-900/5 overflow-hidden">
                        <img
                          src={qr.dataUrl}
                          alt={`Dynamic sandbox QR code for ${payment.payment_id}`}
                          className="w-48 h-48 block"
                        />
                        {remainingSeconds > 0 && (
                          <div
                            aria-hidden="true"
                            className="qr-scan-beam pointer-events-none absolute left-3 right-3 top-3 h-0.5 bg-gradient-to-r from-transparent via-violet-600/80 to-transparent"
                          />
                        )}
                      </div>

                      <div className="w-56 mt-3 space-y-1.5">
                        <div className="flex items-center justify-between font-mono text-xs text-slate-600 dark:text-slate-400 tabular-nums">
                          <span>{remainingSeconds > 0 ? 'Dynamic Window' : 'Expired'}</span>
                          <span className="font-semibold text-slate-900 dark:text-slate-100">
                            {remainingSeconds > 0 ? formatCountdown(remainingSeconds) : '00:00'}
                          </span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                          <div
                            className="h-full bg-violet-600 transition-all duration-700 rounded-full"
                            style={{ width: `${progressPct}%` }}
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-[#19162E] border border-slate-200/60 dark:border-transparent">
                      <dt className="text-slate-500 dark:text-slate-400">Payment ID</dt>
                      <dd className="mt-1 font-mono font-semibold text-slate-900 dark:text-white break-all">
                        {payment.payment_id}
                      </dd>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-[#19162E] border border-slate-200/60 dark:border-transparent">
                      <dt className="text-slate-500 dark:text-slate-400">Transaction Reference</dt>
                      <dd className="mt-1 font-mono font-semibold text-slate-900 dark:text-white break-all">
                        {payment.transaction_ref}
                      </dd>
                    </div>
                  </dl>

                  <div className="space-y-2.5 pt-1">
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          handleCopy(
                            'details',
                            `Payment ID: ${payment.payment_id}\nOrder: ${payment.order_id}\nReference: ${payment.transaction_ref}\nAmount: ${payment.currency} ${payment.amount.toFixed(2)}\nCheckout: ${window.location.origin}/checkout/${payment.payment_id}`
                          )
                        }
                        className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        {copiedField === 'details' ? (
                          <Check className="w-3.5 h-3.5 text-emerald-600" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        <span>{copiedField === 'details' ? 'Copied' : 'Copy'}</span>
                      </button>

                      {qr && (
                        <button
                          type="button"
                          onClick={handleDownloadPng}
                          className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>PNG</span>
                        </button>
                      )}

                      {qr && (
                        <button
                          type="button"
                          onClick={handleDownloadSvg}
                          className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                        >
                          <FileCode2 className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>SVG</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={handleRegenerate}
                        disabled={regenerating}
                        className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${regenerating ? 'animate-spin' : ''}`} aria-hidden="true" />
                        <span>Renew</span>
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => onOpenCheckout(payment.payment_id)}
                      className="w-full inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 rounded-xl shadow-xs shadow-violet-700/20 cursor-pointer"
                    >
                      <span>Open Checkout Page</span>
                      <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      {/* Create / Edit Universal Private QR Modal */}
      {showModal && (
        <div
          className="fixed inset-0 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4 z-50"
          role="dialog"
          aria-modal="true"
          aria-labelledby="uqr-modal-title"
        >
          <div className="bg-white dark:bg-[#120F24] border border-slate-200 dark:border-violet-500/35 rounded-2xl max-w-lg w-full p-6 space-y-5 shadow-2xl max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 dark:border-violet-500/20 pb-3.5">
              <div>
                <h3 id="uqr-modal-title" className="font-display text-lg font-bold text-slate-900 dark:text-white">
                  {editingLink ? 'Edit Universal Private QR' : 'New Universal Private QR'}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Accepts unlimited custom-amount payments with UPI ID hidden from QR decoders
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowModal(false)}
                aria-label="Close modal"
                className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleSavePayLink} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="uqr-m-title" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">
                    Display Title *
                  </label>
                  <input
                    id="uqr-m-title"
                    type="text"
                    required
                    value={formTitle}
                    onChange={(e) => setFormTitle(e.target.value)}
                    placeholder="e.g. Xorvila Store Pay"
                    className="w-full px-3 py-2 text-sm rounded-xl bg-slate-50 dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label htmlFor="uqr-m-slug" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">
                    Custom URL Slug (/q/...)
                  </label>
                  <input
                    id="uqr-m-slug"
                    type="text"
                    value={formSlug}
                    onChange={(e) => setFormSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))}
                    placeholder="xorvila-pay"
                    className="w-full px-3 py-2 text-sm font-mono rounded-xl bg-slate-50 dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="uqr-m-upi" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">
                  Destination UPI ID (Encrypted Server-Side Only)
                </label>
                <input
                  id="uqr-m-upi"
                  type="text"
                  value={formUpiId}
                  onChange={(e) => setFormUpiId(e.target.value)}
                  placeholder={`Leave blank to use default (${editingLink?.upiIdMasked || merchantUpiMasked})`}
                  className="w-full px-3 py-2 text-sm font-mono rounded-xl bg-slate-50 dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                />
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                  Encrypted with AES-256-GCM; never encoded in downloaded QR codes or returned by public APIs.
                </p>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="uqr-m-min" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">
                    Min Amount (₹)
                  </label>
                  <input
                    id="uqr-m-min"
                    type="number"
                    min={1}
                    value={formMinAmount}
                    onChange={(e) => setFormMinAmount(Number(e.target.value) || 1)}
                    className="w-full px-3 py-2 text-sm font-mono rounded-xl bg-slate-50 dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label htmlFor="uqr-m-max" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">
                    Max Amount (₹)
                  </label>
                  <input
                    id="uqr-m-max"
                    type="number"
                    min={10}
                    value={formMaxAmount}
                    onChange={(e) => setFormMaxAmount(Number(e.target.value) || 100000)}
                    className="w-full px-3 py-2 text-sm font-mono rounded-xl bg-slate-50 dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="uqr-m-chips" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">
                  Quick Amount Chips (Comma separated)
                </label>
                <input
                  id="uqr-m-chips"
                  type="text"
                  value={formSuggested}
                  onChange={(e) => setFormSuggested(e.target.value)}
                  placeholder="99, 199, 499, 999"
                  className="w-full px-3 py-2 text-sm font-mono rounded-xl bg-slate-50 dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                />
              </div>

              <div>
                <label htmlFor="uqr-m-desc" className="block text-xs font-medium text-slate-700 dark:text-slate-200 mb-1">
                  Customer Instructions / Description
                </label>
                <input
                  id="uqr-m-desc"
                  type="text"
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  className="w-full px-3 py-2 text-sm rounded-xl bg-slate-50 dark:bg-[#17142B] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                />
              </div>

              <div className="space-y-2">
                <label className="flex items-start gap-2.5 p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/60 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formHideUpiId}
                    onChange={(e) => setFormHideUpiId(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-emerald-400 text-emerald-600 focus:ring-emerald-600"
                  />
                  <span className="text-xs">
                    <strong className="block text-emerald-900 dark:text-emerald-200">
                      Enable UPI ID Privacy Shield (Optional)
                    </strong>
                    <span className="text-emerald-800/80 dark:text-emerald-300/80">
                      When enabled, hides UPI ID &amp; phone number from QR codes. When unchecked (default), generates direct NPCI upi://pay QR
                    </span>
                  </span>
                </label>

                <label className="flex items-center gap-2.5 p-3 rounded-xl bg-slate-50 dark:bg-[#17142B] border border-slate-200 dark:border-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formIsActive}
                    onChange={(e) => setFormIsActive(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-violet-700 focus:ring-violet-600"
                  />
                  <span className="text-xs font-medium text-slate-800 dark:text-slate-200">
                    Active (Accept unlimited payments right now)
                  </span>
                </label>
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setShowModal(false)}
                  className="flex-1 py-2.5 text-xs font-semibold text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingLink}
                  className="flex-1 py-2.5 text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 disabled:opacity-50 rounded-xl cursor-pointer"
                >
                  {savingLink ? 'Saving…' : editingLink ? 'Save Changes' : 'Create Universal QR'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
