import React, { useState } from 'react';

function OfficialPaymentAppLogo({
  src,
  alt,
  className,
  fallback,
}: {
  src: string;
  alt: string;
  className: string;
  fallback: React.ReactNode;
}) {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return <>{fallback}</>;
  }

  return (
    <img
      src={src}
      alt={alt}
      loading="eager"
      decoding="async"
      onError={() => setFailed(true)}
      className={`${className} object-contain select-none`}
    />
  );
}

export function GPayIcon({ className = 'w-6 h-6' }: { className?: string }) {
  return (
    <OfficialPaymentAppLogo
      src="/assets/payment-apps/gpay.svg"
      alt="Google Pay"
      className={className}
      fallback={
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M22.5 12.28c0-.79-.07-1.54-.19-2.28H12v4.51h5.9c-.25 1.37-1.03 2.53-2.19 3.31v2.77h3.55c2.08-1.92 3.24-4.74 3.24-8.31z"
            fill="#4285F4"
          />
          <path
            d="M12 23c2.97 0 5.46-.99 7.28-2.69l-3.55-2.77c-.98.66-2.23 1.06-3.73 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
            fill="#34A853"
          />
          <path
            d="M5.84 14.07c-.22-.66-.35-1.36-.35-2.07s.13-1.41.35-2.07V7.09H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.91l2.85-2.22.81-.62z"
            fill="#FBBC05"
          />
          <path
            d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.09l3.66 2.84c.87-2.6 3.3-4.55 6.16-4.55z"
            fill="#EA4335"
          />
        </svg>
      }
    />
  );
}

export function PhonePeIcon({ className = 'w-6 h-6' }: { className?: string }) {
  return (
    <OfficialPaymentAppLogo
      src="/assets/payment-apps/phonepe.svg"
      alt="PhonePe"
      className={className}
      fallback={
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect width="24" height="24" rx="12" fill="#5F259F" />
          <path
            d="M15.4 6.8h-3c-2.4 0-4.3 1.9-4.3 4.3v7h2.6v-2.9h2.4c2.4 0 4.3-1.9 4.3-4.3 0-2.3-1.9-4.1-4-4.1zm0 5.6H13v-3.1h2.4c1 0 1.8.8 1.8 1.6 0 .8-.8 1.5-1.8 1.5z"
            fill="#FFFFFF"
          />
          <path d="M15.2 15.2l3 5h-3.2l-2.4-4.3 2.6-.7z" fill="#FFFFFF" />
        </svg>
      }
    />
  );
}

export function PaytmIcon({ className = 'w-8 h-6' }: { className?: string }) {
  return (
    <OfficialPaymentAppLogo
      src="/assets/payment-apps/paytm.svg"
      alt="Paytm"
      className={className}
      fallback={
        <svg className={className} viewBox="0 0 38 14" fill="none" aria-hidden="true">
          <rect width="38" height="14" rx="2.5" fill="#002E6E" />
          <path
            d="M5.5 10.8V4.5H8.2c1.4 0 2.2.8 2.2 2s-.8 2-2.2 2H6.9v2.3H5.5zm1.4-3.3h1.2c.6 0 1-.3 1-.9s-.4-.9-1-.9H6.9v1.8z"
            fill="#00BAF2"
          />
          <text x="15" y="10.2" fill="#00BAF2" fontSize="7" fontWeight="bold" fontFamily="sans-serif">
            Paytm
          </text>
        </svg>
      }
    />
  );
}

export function BhimIcon({ className = 'w-6 h-6' }: { className?: string }) {
  return (
    <OfficialPaymentAppLogo
      src="/assets/payment-apps/bhim.svg"
      alt="BHIM UPI"
      className={className}
      fallback={
        <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M15 3.5L8.5 12.5H15L9.5 21.5L20 10.5H13.5L18.5 3.5H15Z" fill="#00A859" />
          <path d="M5.5 3.5H10.5L4 12.5H0L5.5 3.5Z" fill="#F15A24" />
        </svg>
      }
    />
  );
}

export function XorvilaSymbol({ className = 'w-10 h-10', glow = false }: { className?: string; glow?: boolean }) {
  const [imgFailed, setImgFailed] = useState(false);

  return (
    <span
      className={`${className} relative inline-flex items-center justify-center overflow-hidden rounded-2xl bg-white ring-1 ring-purple-200/80 shadow-md shrink-0 ${
        glow ? 'shadow-[0_10px_28px_rgba(124,58,237,0.32)]' : ''
      }`}
    >
      {!imgFailed ? (
        <img
          src="/assets/xorvila-logo.jpg"
          alt="Xorvila Pay"
          loading="eager"
          decoding="async"
          onError={() => setImgFailed(true)}
          className="w-full h-full object-cover scale-[1.18] select-none"
        />
      ) : (
        <svg viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" className="w-full h-full">
          <rect width="32" height="32" rx="10" fill="url(#xor_brand_grad_1)" />
          <path d="M9 9L23 23M23 9L9 23" stroke="white" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="16" cy="16" r="3.5" fill="#38BDF8" />
          <defs>
            <linearGradient id="xor_brand_grad_1" x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
              <stop stopColor="#7C3AED" />
              <stop offset="0.5" stopColor="#6366F1" />
              <stop offset="1" stopColor="#0284C7" />
            </linearGradient>
          </defs>
        </svg>
      )}
    </span>
  );
}

export type UpiAppVariant = 'phonepe' | 'gpay' | 'paytm' | 'bhim';

export const UPI_APP_LABELS: Record<UpiAppVariant, string> = {
  phonepe: 'PhonePe',
  gpay: 'Google Pay',
  paytm: 'Paytm',
  bhim: 'BHIM',
};
