export interface AnalyticsPaymentInput {
  amount: number;
  status: string;
  created_at: string;
  paid_at?: string | null;
  pay_link_id?: string | null;
}

export interface AnalyticsObservationInput {
  source: string;
  extracted_amount?: number | null;
  upiApp?: string | null;
  created_at: string;
}

export interface StatusBreakdownItem {
  status: string;
  label: string;
  count: number;
  amount: number;
  sharePct: number;
}

export interface UpiAppSplitItem {
  app: string;
  count: number;
  volume: number;
  sharePct: number;
}

export interface PaymentAnalyticsSnapshot {
  avg_ticket_size: number;
  total_attempted_volume: number;
  observed_to_paid_rate: number;
  daily_7d: Array<{
    date: string;
    label: string;
    total: number;
    paid: number;
    observed: number;
    failed: number;
    volume: number;
    attemptedVolume: number;
    conversionPct: number;
  }>;
  daily_30d: Array<{
    date: string;
    label: string;
    total: number;
    paid: number;
    observed: number;
    failed: number;
    volume: number;
    attemptedVolume: number;
    conversionPct: number;
  }>;
  monthly: Array<{
    month: string;
    total: number;
    paid: number;
    observed: number;
    volume: number;
    conversionPct: number;
  }>;
  status_breakdown: StatusBreakdownItem[];
  upi_app_breakdown: UpiAppSplitItem[];
  funnel: {
    created: number;
    observed_or_beyond: number;
    settled_paid: number;
    review_or_verifying: number;
    expired_or_failed: number;
  };
  universal_qr: {
    active_links: number;
    total_links: number;
    orders_created: number;
    settled_orders: number;
    collected_volume: number;
  };
}

const STATUS_LABELS: Record<string, string> = {
  PAID: 'Authoritatively Settled',
  OBSERVED: 'IMAP Observed',
  PENDING: 'Awaiting Payment',
  VERIFYING: 'Verifying',
  REVIEW_REQUIRED: 'Review Required',
  EXPIRED: 'Expired',
  FAILED: 'Failed',
  CANCELLED: 'Cancelled',
};

function formatShortDay(isoDate: string): string {
  const parts = isoDate.split('-');
  if (parts.length !== 3) return isoDate;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const m = Number(parts[1]) - 1;
  return `${parts[2]} ${months[m] ?? parts[1]}`;
}

export function computePaymentAnalytics(params: {
  payments: AnalyticsPaymentInput[];
  observations: AnalyticsObservationInput[];
  payLinksSummary?: { activeLinks: number; totalLinks: number };
  nowMs?: number;
}): PaymentAnalyticsSnapshot {
  const nowMs = params.nowMs ?? Date.now();
  const payments = params.payments;
  const observations = params.observations;

  const daily30Map = new Map<
    string,
    {
      date: string;
      label: string;
      total: number;
      paid: number;
      observed: number;
      failed: number;
      volume: number;
      attemptedVolume: number;
    }
  >();

  for (let i = 29; i >= 0; i--) {
    const d = new Date(nowMs - i * 86400_000).toISOString().slice(0, 10);
    daily30Map.set(d, {
      date: d,
      label: formatShortDay(d),
      total: 0,
      paid: 0,
      observed: 0,
      failed: 0,
      volume: 0,
      attemptedVolume: 0,
    });
  }

  const monthlyMap = new Map<string, { month: string; total: number; paid: number; observed: number; volume: number }>();
  const statusMap = new Map<string, { count: number; amount: number }>();

  let totalAttemptedVolume = 0;
  let totalSettledVolume = 0;
  let settledCount = 0;
  let observedOrBeyond = 0;
  let reviewOrVerifying = 0;
  let expiredOrFailed = 0;

  let universalOrders = 0;
  let universalSettled = 0;
  let universalVolume = 0;

  for (const p of payments) {
    const amt = Number(p.amount) || 0;
    const status = String(p.status || 'PENDING');
    const dayKey = String(p.created_at).slice(0, 10);
    const monthKey = String(p.created_at).slice(0, 7);

    totalAttemptedVolume += amt;

    const stEntry = statusMap.get(status) ?? { count: 0, amount: 0 };
    stEntry.count += 1;
    stEntry.amount += amt;
    statusMap.set(status, stEntry);

    if (status === 'PAID') {
      settledCount += 1;
      totalSettledVolume += amt;
      observedOrBeyond += 1;
    } else if (status === 'OBSERVED') {
      observedOrBeyond += 1;
    } else if (status === 'VERIFYING' || status === 'REVIEW_REQUIRED') {
      reviewOrVerifying += 1;
      observedOrBeyond += 1;
    } else if (status === 'EXPIRED' || status === 'FAILED' || status === 'CANCELLED') {
      expiredOrFailed += 1;
    }

    if (p.pay_link_id) {
      universalOrders += 1;
      if (status === 'PAID') {
        universalSettled += 1;
        universalVolume += amt;
      }
    }

    const dEntry = daily30Map.get(dayKey);
    if (dEntry) {
      dEntry.total += 1;
      dEntry.attemptedVolume += amt;
      if (status === 'PAID') {
        dEntry.paid += 1;
        dEntry.volume += amt;
      } else if (status === 'OBSERVED' || status === 'VERIFYING') {
        dEntry.observed += 1;
      } else if (status === 'FAILED' || status === 'EXPIRED' || status === 'CANCELLED') {
        dEntry.failed += 1;
      }
    }

    const mEntry = monthlyMap.get(monthKey) ?? { month: monthKey, total: 0, paid: 0, observed: 0, volume: 0 };
    mEntry.total += 1;
    if (status === 'PAID') {
      mEntry.paid += 1;
      mEntry.volume += amt;
    } else if (status === 'OBSERVED') {
      mEntry.observed += 1;
    }
    monthlyMap.set(monthKey, mEntry);
  }

  const daily30d = Array.from(daily30Map.values()).map((d) => ({
    ...d,
    volume: Number(d.volume.toFixed(2)),
    attemptedVolume: Number(d.attemptedVolume.toFixed(2)),
    conversionPct: d.total > 0 ? Number(((d.paid / d.total) * 100).toFixed(1)) : 0,
  }));
  const daily7d = daily30d.slice(-7);

  const monthly = Array.from(monthlyMap.values())
    .sort((a, b) => a.month.localeCompare(b.month))
    .map((m) => ({
      ...m,
      volume: Number(m.volume.toFixed(2)),
      conversionPct: m.total > 0 ? Number(((m.paid / m.total) * 100).toFixed(1)) : 0,
    }));

  const totalCount = payments.length;
  const statusOrder = ['PAID', 'OBSERVED', 'PENDING', 'VERIFYING', 'REVIEW_REQUIRED', 'EXPIRED', 'FAILED', 'CANCELLED'];
  const statusBreakdown: StatusBreakdownItem[] = statusOrder
    .filter((st) => statusMap.has(st))
    .map((st) => {
      const entry = statusMap.get(st)!;
      return {
        status: st,
        label: STATUS_LABELS[st] ?? st,
        count: entry.count,
        amount: Number(entry.amount.toFixed(2)),
        sharePct: totalCount > 0 ? Number(((entry.count / totalCount) * 100).toFixed(1)) : 0,
      };
    });

  // UPI app distribution from real IMAP observations
  const appMap = new Map<string, { count: number; volume: number }>();
  const emailObs = observations.filter((o) => o.source === 'FAMPAY_EMAIL');
  for (const o of emailObs) {
    const appName = (o.upiApp && o.upiApp.trim()) || 'UPI / FamApp';
    const curr = appMap.get(appName) ?? { count: 0, volume: 0 };
    curr.count += 1;
    curr.volume += Number(o.extracted_amount ?? 0);
    appMap.set(appName, curr);
  }
  const totalObsCount = emailObs.length;
  const upiAppBreakdown: UpiAppSplitItem[] = Array.from(appMap.entries())
    .map(([app, val]) => ({
      app,
      count: val.count,
      volume: Number(val.volume.toFixed(2)),
      sharePct: totalObsCount > 0 ? Number(((val.count / totalObsCount) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.count - a.count);

  const avgTicketSize =
    settledCount > 0
      ? Number((totalSettledVolume / settledCount).toFixed(2))
      : totalCount > 0
        ? Number((totalAttemptedVolume / totalCount).toFixed(2))
        : 0;

  const observedToPaidRate =
    observedOrBeyond > 0 ? Number(((settledCount / observedOrBeyond) * 100).toFixed(1)) : 0;

  return {
    avg_ticket_size: avgTicketSize,
    total_attempted_volume: Number(totalAttemptedVolume.toFixed(2)),
    observed_to_paid_rate: observedToPaidRate,
    daily_7d: daily7d,
    daily_30d: daily30d,
    monthly,
    status_breakdown: statusBreakdown,
    upi_app_breakdown: upiAppBreakdown,
    funnel: {
      created: totalCount,
      observed_or_beyond: observedOrBeyond,
      settled_paid: settledCount,
      review_or_verifying: reviewOrVerifying,
      expired_or_failed: expiredOrFailed,
    },
    universal_qr: {
      active_links: params.payLinksSummary?.activeLinks ?? 0,
      total_links: params.payLinksSummary?.totalLinks ?? 0,
      orders_created: universalOrders,
      settled_orders: universalSettled,
      collected_volume: Number(universalVolume.toFixed(2)),
    },
  };
}
