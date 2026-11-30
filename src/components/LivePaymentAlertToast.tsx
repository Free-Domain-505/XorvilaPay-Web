import React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowUpRight, BellRing, Volume2, VolumeX, X } from 'lucide-react';
import { formatCurrency } from '../services/apiClient';
import type { IncomingPaymentAlert } from '../types/xorvila';

interface LivePaymentAlertToastProps {
  alerts: IncomingPaymentAlert[];
  soundEnabled: boolean;
  onToggleSound: () => void;
  onDismiss: (observationId: string) => void;
  onInspect: () => void;
}

export function playIncomingAlertChime() {
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const notes = [880, 1174.66]; // A5 -> D6 crisp two-tone chime
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.11);
      gain.gain.setValueAtTime(0.001, now + idx * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.12, now + idx * 0.11 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.11 + 0.24);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.11);
      osc.stop(now + idx * 0.11 + 0.26);
    });

    setTimeout(() => {
      ctx.close().catch(() => {});
    }, 600);
  } catch {
    // Web Audio autoplay may be blocked until first user gesture
  }
}

export function LivePaymentAlertToast({
  alerts,
  soundEnabled,
  onToggleSound,
  onDismiss,
  onInspect,
}: LivePaymentAlertToastProps) {
  if (alerts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="fixed top-4 right-4 z-50 w-[calc(100vw-2rem)] max-w-sm space-y-2.5 pointer-events-none"
    >
      <AnimatePresence initial={false}>
        {alerts.map((alert) => (
          <motion.div
            key={alert.observationId}
            initial={{ opacity: 0, x: 40, scale: 0.96 }}
            animate={{ opacity: 1, x: 0, scale: 1 }}
            exit={{ opacity: 0, x: 32, scale: 0.96 }}
            transition={{ type: 'spring', stiffness: 420, damping: 32 }}
            className="pointer-events-auto rounded-xl bg-white/95 dark:bg-[#16132A]/95 backdrop-blur-xl border border-violet-300/80 dark:border-violet-500/40 shadow-[0_18px_40px_-14px_rgba(109,40,217,0.32)] overflow-hidden"
          >
            <div className="h-1 bg-gradient-to-r from-violet-600 via-fuchsia-500 to-emerald-500" />
            <div className="p-4 space-y-2.5">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <div className="w-8 h-8 rounded-lg bg-violet-100 dark:bg-violet-500/20 text-violet-700 dark:text-violet-300 flex items-center justify-center shrink-0">
                    <BellRing className="w-4 h-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                        Incoming UPI Alert
                      </span>
                      <span className="text-[10px] font-mono font-semibold text-violet-700 dark:text-violet-300">
                        OBSERVED
                      </span>
                    </div>
                    <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
                      {alert.sender}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={onToggleSound}
                    title={soundEnabled ? 'Mute alert chime' : 'Enable alert chime'}
                    aria-label={soundEnabled ? 'Mute alert chime' : 'Enable alert chime'}
                    className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded cursor-pointer"
                  >
                    {soundEnabled ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => onDismiss(alert.observationId)}
                    aria-label="Dismiss payment alert"
                    className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div className="flex items-baseline justify-between gap-3 pt-0.5">
                <div className="font-mono text-xl font-bold text-slate-900 dark:text-white tabular-nums">
                  {alert.amount !== null ? formatCurrency(alert.amount, alert.currency) : 'Amount Pending'}
                </div>
                {alert.upiApp && (
                  <span className="text-[11px] font-mono font-medium text-emerald-700 dark:text-emerald-300">
                    via {alert.upiApp}
                  </span>
                )}
              </div>

              <div className="text-xs text-slate-600 dark:text-slate-300 space-y-0.5">
                {(alert.payerName || alert.payerVpa) && (
                  <p className="truncate">
                    From:{' '}
                    <span className="font-medium text-slate-900 dark:text-white">
                      {alert.payerName || alert.payerVpa}
                    </span>
                    {alert.payerName && alert.payerVpa ? (
                      <span className="font-mono text-[11px] text-slate-500"> ({alert.payerVpa})</span>
                    ) : null}
                  </p>
                )}
                {alert.utr && (
                  <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    UTR: {alert.utr}
                    {alert.linkedPaymentId ? ` · Linked ${alert.linkedPaymentId}` : ''}
                  </p>
                )}
              </div>

              <div className="pt-1 flex items-center justify-between gap-2 border-t border-slate-200/70 dark:border-violet-500/15">
                <span className="text-[10px] text-slate-500 dark:text-slate-400">
                  Read-only observation · Awaiting settlement
                </span>
                <button
                  type="button"
                  onClick={() => {
                    onInspect();
                    onDismiss(alert.observationId);
                  }}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-violet-700 dark:text-violet-300 hover:underline cursor-pointer shrink-0"
                >
                  <span>Inspect</span>
                  <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}
