import React, { useState } from 'react';

const XORVILA_LOGO_SRC = '/assets/xorvila-logo.jpg';

interface BrandMarkProps {
  compact?: boolean;
  size?: 'sm' | 'md' | 'lg';
}

export function BrandMark({ compact = false, size = 'md' }: BrandMarkProps) {
  const [imgFailed, setImgFailed] = useState(false);

  const boxClass =
    size === 'lg'
      ? 'w-11 h-11 rounded-xl'
      : size === 'sm'
        ? 'w-7 h-7 rounded-lg'
        : 'w-9 h-9 rounded-xl';

  const textClass =
    size === 'lg'
      ? 'text-xl'
      : size === 'sm'
        ? 'text-sm'
        : 'text-[17px]';

  return (
    <span className="inline-flex items-center gap-2.5 whitespace-nowrap shrink-0 select-none">
      <span
        className={`${boxClass} relative shrink-0 overflow-hidden bg-white dark:bg-[#17142B] ring-1 ring-violet-600/15 dark:ring-violet-400/25 shadow-xs flex items-center justify-center`}
      >
        {!imgFailed ? (
          <img
            src={XORVILA_LOGO_SRC}
            alt="Xorvila Pay logo"
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
            className="w-full h-full object-cover scale-[1.22]"
          />
        ) : (
          <svg
            width="28"
            height="28"
            viewBox="0 0 32 32"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
            aria-hidden="true"
            className="w-full h-full"
          >
            <rect width="32" height="32" rx="8" fill="url(#xorvilaFallbackGrad)" />
            <path
              d="M9.5 10.5L15.2 16L9.5 21.5M22.5 10.5L16.8 16L22.5 21.5"
              stroke="#FFFFFF"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <defs>
              <linearGradient id="xorvilaFallbackGrad" x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
                <stop stopColor="#5B21B6" />
                <stop offset="1" stopColor="#7C3AED" />
              </linearGradient>
            </defs>
          </svg>
        )}
      </span>
      {!compact && (
        <span className={`font-display ${textClass} font-bold tracking-tight text-slate-900 dark:text-slate-50`}>
          Xorvila <span className="text-violet-700 dark:text-violet-400">Pay</span>
        </span>
      )}
    </span>
  );
}
