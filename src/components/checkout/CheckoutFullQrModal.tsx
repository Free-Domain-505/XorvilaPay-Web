import React from 'react';
import { ChevronLeft, Copy, Download, Smartphone } from 'lucide-react';
import { BhimIcon, GPayIcon, PaytmIcon, PhonePeIcon } from '../UpiAppIcons';
import { formatCurrency } from '../../services/apiClient';
import type { CheckoutSession } from './types';

interface CheckoutFullQrModalProps {
  checkout: CheckoutSession;
  copiedField: string | null;
  launchingApp: string | null;
  onClose: () => void;
  onCopyAmount: () => void;
  onDownloadQr: () => void;
  onLaunchGenericUpi: () => void;
}

export function CheckoutFullQrModal({
  checkout,
  copiedField,
  launchingApp,
  onClose,
  onCopyAmount,
  onDownloadQr,
  onLaunchGenericUpi,
}: CheckoutFullQrModalProps) {
  return (
    <div className="space-y-4 animate-checkout-enter" data-testid="checkout-full-qr-view">
      <div className="flex items-center justify-between pb-3 border-b border-slate-100 gap-2">
        <button
          type="button"
          onClick={onClose}
          className="min-h-[44px] inline-flex items-center gap-1.5 text-xs font-bold text-purple-700 hover:text-purple-900 bg-purple-50 hover:bg-purple-100 px-3.5 py-2 rounded-xl border border-purple-200 transition cursor-pointer"
        >
          <ChevronLeft className="w-4 h-4" aria-hidden="true" />
          <span>Back to Payment Options</span>
        </button>
        <span className="font-mono text-xs text-slate-500 truncate">{checkout.order_id}</span>
      </div>

      <div className="text-center space-y-1">
        <span className="text-[11px] font-bold text-slate-500 uppercase tracking-widest block">
          Exact Payable Amount
        </span>
        <div className="text-3xl sm:text-4xl font-black text-slate-900 font-mono tracking-tight tabular-nums">
          {formatCurrency(checkout.amount, checkout.currency)}
        </div>
        <p className="text-xs text-slate-600">
          Scan QR with PhonePe, Google Pay, Paytm, BHIM, or any UPI app
        </p>
      </div>

      <div className="bg-white p-4 rounded-2xl border-2 border-purple-300 shadow-lg max-w-[290px] mx-auto">
        {checkout.qr?.dataUrl ? (
          <img
            src={checkout.qr.dataUrl}
            alt={`UPI QR Code for ${checkout.order_id}`}
            className="w-full h-auto aspect-square object-contain select-none rounded-xl"
          />
        ) : (
          <div className="aspect-square bg-slate-100 rounded-xl flex items-center justify-center text-xs text-slate-500">
            QR unavailable
          </div>
        )}
        <div className="mt-3 pt-2.5 border-t border-slate-100 flex items-center justify-center gap-3">
          <PhonePeIcon className="w-14 h-5" />
          <GPayIcon className="w-10 h-5" />
          <PaytmIcon className="w-12 h-5" />
          <BhimIcon className="w-14 h-5" />
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-w-sm mx-auto">
        <button
          type="button"
          onClick={onCopyAmount}
          className="min-h-[44px] py-2.5 px-3 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-xl text-slate-800 font-bold text-xs flex items-center justify-center gap-1.5 transition cursor-pointer"
        >
          <Copy className="w-3.5 h-3.5 text-purple-600" aria-hidden="true" />
          <span>{copiedField === 'Amount' ? 'Copied Amount' : 'Copy Amount'}</span>
        </button>

        <button
          type="button"
          onClick={onDownloadQr}
          className="min-h-[44px] py-2.5 px-3 bg-purple-50 hover:bg-purple-100 border border-purple-200 text-purple-800 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition cursor-pointer"
        >
          <Download className="w-3.5 h-3.5 text-purple-600" aria-hidden="true" />
          <span>Save QR to Gallery</span>
        </button>
      </div>

      <div className="max-w-sm mx-auto">
        <button
          type="button"
          onClick={onLaunchGenericUpi}
          className="w-full min-h-[46px] py-3 px-4 bg-gradient-to-r from-[#6D28D9] to-[#4F46E5] hover:from-[#5B21B6] hover:to-[#4338CA] text-white font-bold rounded-xl text-sm flex items-center justify-center gap-2 shadow-md cursor-pointer transition active:scale-[0.98]"
        >
          <Smartphone className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>{launchingApp === 'generic' ? 'Opening UPI App…' : 'Pay directly on this phone'}</span>
        </button>
      </div>
    </div>
  );
}
