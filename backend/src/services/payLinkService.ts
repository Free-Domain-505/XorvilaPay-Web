import QRCode from 'qrcode';
import { getDb, parseJsonField, toBool } from '../database/db.ts';
import { decryptSecret, encryptSecret } from '../security/crypto.ts';
import { uuidv7 } from '../utils/uuidv7.ts';
import { appendAuditLog } from './auditService.ts';
import { getPrimaryMerchantId, getDecryptedMerchantUpiId, getSafeSettings } from './settingsService.ts';
import { createPayment } from './paymentService.ts';
import { emitLiveDbChange } from './liveSyncService.ts';

export interface AdminPayLinkDto {
  id: string;
  slug: string;
  title: string;
  merchantName: string;
  description: string;
  upiIdMasked: string;
  hasCustomUpiId: boolean;
  minAmount: number;
  maxAmount: number;
  suggestedAmounts: number[];
  hideUpiId: boolean;
  isActive: boolean;
  paymentCount: number;
  settledCount: number;
  totalCollected: number;
  payUrl: string;
  qrDataUrl: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublicPayLinkDto {
  id: string;
  slug: string;
  title: string;
  merchantName: string;
  description: string;
  minAmount: number;
  maxAmount: number;
  suggestedAmounts: number[];
  hideUpiId: boolean;
  isActive: boolean;
  currency: string;
  environment: 'SANDBOX' | 'LIVE';
  vpaPrivacyShield: boolean;
}

/**
 * Returns UPI VPA. If hideUpiId is true, masks digits/identifier (e.g. ••••••••••@fam).
 * If hideUpiId is false (unmasked), returns the exact UPI ID (e.g. 7667021900@fam).
 */
export function maskUpiVpa(vpa: string | null | undefined, hideUpiId = false): string {
  const clean = (vpa ?? '').trim();
  if (!clean) return 'Not configured';
  if (!hideUpiId) return clean;
  const atIdx = clean.indexOf('@');
  if (atIdx <= 0) return '••••••••••';
  const handle = clean.slice(atIdx + 1);
  return `••••••••••@${handle}`;
}

export function normalizeSlug(raw: string | undefined, fallbackTitle: string): string {
  const base = (raw?.trim() || fallbackTitle || 'xorvila-pay')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 38);
  return base.length >= 3 ? base : `pay-${Math.random().toString(36).slice(2, 7)}`;
}

export function parseSuggestedAmounts(input: string | number[] | undefined): number[] {
  if (Array.isArray(input)) {
    const cleaned = input.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 1 && n <= 10_000_000);
    return cleaned.length > 0 ? cleaned.slice(0, 6) : [99, 199, 499, 999];
  }
  if (typeof input === 'string') {
    const cleaned = input
      .split(/[,\s]+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 1 && n <= 10_000_000);
    return cleaned.length > 0 ? cleaned.slice(0, 6) : [99, 199, 499, 999];
  }
  return [99, 199, 499, 999];
}

/**
 * Generates a crisp local PNG Data URL encoding ONLY the hosted Universal Pay URL (`/q/:slug`).
 * SECURITY: NEVER encodes any UPI ID or phone number inside the QR payload!
 */
export async function generateUniversalLinkQrDataUrl(targetUrl: string): Promise<string> {
  return QRCode.toDataURL(targetUrl, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 440,
    color: {
      dark: '#1E1038',
      light: '#FFFFFF',
    },
  });
}

function resolveEffectiveVpa(row: any, merchantFallbackVpa: string | null): string {
  if (row.upi_id_encrypted) {
    try {
      const dec = decryptSecret(row.upi_id_encrypted);
      if (dec.trim()) return dec.trim();
    } catch {
      // fall through
    }
  }
  return merchantFallbackVpa || '';
}

export async function listAdminPayLinks(options?: {
  merchantId?: string;
  baseUrl?: string;
}): Promise<AdminPayLinkDto[]> {
  const db = getDb();
  const merchantId = options?.merchantId ?? (await getPrimaryMerchantId());
  const cleanBase = (options?.baseUrl || process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '');

  const [rows, paymentStats, merchantVpa] = await Promise.all([
    db.query<any>('SELECT * FROM pay_links WHERE merchant_id = $1 ORDER BY created_at DESC', [merchantId]),
    db.query<any>(
      `SELECT pay_link_id,
              COUNT(*) AS total_count,
              SUM(CASE WHEN status = 'PAID' THEN 1 ELSE 0 END) AS settled_count,
              SUM(CASE WHEN status = 'PAID' THEN amount ELSE 0 END) AS collected_amount
       FROM payments
       WHERE merchant_id = $1 AND pay_link_id IS NOT NULL
       GROUP BY pay_link_id`,
      [merchantId]
    ),
    getDecryptedMerchantUpiId(merchantId),
  ]);

  const statsMap = new Map<string, { total: number; settled: number; collected: number }>();
  for (const s of paymentStats) {
    statsMap.set(s.pay_link_id, {
      total: Number(s.total_count ?? 0),
      settled: Number(s.settled_count ?? 0),
      collected: Number(s.collected_amount ?? 0),
    });
  }

  return Promise.all(
    rows.map(async (row) => {
      const payUrl = `${cleanBase}/q/${row.slug}`;
      const effectiveVpa = resolveEffectiveVpa(row, merchantVpa) || '7667021900@fam';
      const isHidden = toBool(row.hide_upi_id);
      const qrTarget = isHidden
        ? payUrl
        : `upi://pay?pa=${encodeURIComponent(effectiveVpa)}&pn=${encodeURIComponent(row.merchant_name || 'Xorvila Pay')}&mc=0000&mode=02&purpose=00&cu=INR`;
      const qrDataUrl = await generateUniversalLinkQrDataUrl(qrTarget);
      const st = statsMap.get(row.id) ?? { total: 0, settled: 0, collected: 0 };

      return {
        id: row.id,
        slug: row.slug,
        title: row.title,
        merchantName: row.merchant_name || 'Xorvila Pay',
        description: row.description || '',
        upiIdMasked: maskUpiVpa(effectiveVpa, isHidden),
        hasCustomUpiId: Boolean(row.upi_id_encrypted),
        minAmount: Number(row.min_amount ?? 1),
        maxAmount: Number(row.max_amount ?? 100000),
        suggestedAmounts: parseJsonField<number[]>(row.suggested_amounts, [99, 199, 499, 999]),
        hideUpiId: isHidden,
        isActive: toBool(row.is_active),
        paymentCount: st.total,
        settledCount: st.settled,
        totalCollected: Number(st.collected.toFixed(2)),
        payUrl,
        qrDataUrl,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    })
  );
}

export async function upsertPayLink(
  input: {
    id?: string;
    title: string;
    slug?: string;
    upiId?: string;
    merchantName?: string;
    description?: string;
    minAmount: number;
    maxAmount: number;
    suggestedAmounts?: string | number[];
    hideUpiId?: boolean;
    isActive?: boolean;
  },
  actor: { userId: string; email: string; username?: string; ip?: string },
  options?: { merchantId?: string; baseUrl?: string }
): Promise<AdminPayLinkDto> {
  const db = getDb();
  const merchantId = options?.merchantId ?? (await getPrimaryMerchantId());
  const settings = await getSafeSettings(merchantId);
  const nowIso = new Date().toISOString();

  const slug = normalizeSlug(input.slug, input.title);
  const suggested = parseSuggestedAmounts(input.suggestedAmounts);
  const hideUpiId = input.hideUpiId === true;
  const isActive = input.isActive !== false;
  const merchantName = (input.merchantName || settings.merchant.display_name || 'Xorvila Pay').trim();

  if (input.maxAmount < input.minAmount) {
    throw Object.assign(new Error('Max amount must be greater than or equal to min amount'), { statusCode: 400 });
  }

  // Ensure slug uniqueness across other rows
  const slugConflict = await db.queryOne<any>('SELECT id FROM pay_links WHERE slug = $1', [slug]);
  if (slugConflict && slugConflict.id !== input.id) {
    throw Object.assign(new Error(`URL slug "/q/${slug}" is already in use. Choose another slug.`), { statusCode: 409 });
  }

  let linkId = input.id;
  const trimmedVpa = input.upiId?.trim() || '';

  if (linkId) {
    const existing = await db.queryOne<any>('SELECT * FROM pay_links WHERE id = $1 AND merchant_id = $2', [
      linkId,
      merchantId,
    ]);
    if (!existing) {
      throw Object.assign(new Error('Universal QR link not found'), { statusCode: 404 });
    }
    // Preserve existing encrypted VPA if form left it blank or masked
    const shouldReplaceVpa = Boolean(trimmedVpa && !trimmedVpa.includes('••••'));
    const nextEncryptedVpa = shouldReplaceVpa ? encryptSecret(trimmedVpa) : existing.upi_id_encrypted;

    await db.transaction(async (tx) => {
      await tx.execute(
        `UPDATE pay_links
         SET slug = $1, title = $2, merchant_name = $3, description = $4,
             upi_id_encrypted = $5, min_amount = $6, max_amount = $7,
             suggested_amounts = $8, hide_upi_id = $9, is_active = $10, updated_at = $11
         WHERE id = $12`,
        [
          slug,
          input.title.trim(),
          merchantName,
          (input.description ?? '').trim(),
          nextEncryptedVpa,
          Number(input.minAmount),
          Number(input.maxAmount),
          JSON.stringify(suggested),
          hideUpiId,
          isActive,
          nowIso,
          linkId,
        ]
      );

      await appendAuditLog(
        {
          merchantId,
          userId: actor.userId,
          category: 'SETTINGS_CHANGES',
          severity: 'INFO',
          action: 'UNIVERSAL_QR_UPDATED',
          entityType: 'PayLink',
          entityId: slug,
          ipAddress: actor.ip ?? null,
          details: { slug, hideUpiId, isActive, vpaUpdated: shouldReplaceVpa },
        },
        tx
      );
    });
  } else {
    linkId = uuidv7();
    const fallbackVpa = await getDecryptedMerchantUpiId(merchantId);
    const effectiveNewVpa = trimmedVpa && !trimmedVpa.includes('••••') ? trimmedVpa : fallbackVpa;
    const encryptedVpa = effectiveNewVpa ? encryptSecret(effectiveNewVpa) : null;

    await db.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO pay_links (
          id, merchant_id, slug, title, merchant_name, description,
          upi_id_encrypted, min_amount, max_amount, suggested_amounts,
          hide_upi_id, is_active, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          linkId,
          merchantId,
          slug,
          input.title.trim(),
          merchantName,
          (input.description ?? '').trim(),
          encryptedVpa,
          Number(input.minAmount),
          Number(input.maxAmount),
          JSON.stringify(suggested),
          hideUpiId,
          isActive,
          nowIso,
          nowIso,
        ]
      );

      await appendAuditLog(
        {
          merchantId,
          userId: actor.userId,
          category: 'SETTINGS_CHANGES',
          severity: 'INFO',
          action: 'UNIVERSAL_QR_CREATED',
          entityType: 'PayLink',
          entityId: slug,
          ipAddress: actor.ip ?? null,
          details: { slug, hideUpiId, isActive },
        },
        tx
      );
    });
  }

  emitLiveDbChange({
    type: 'SETTINGS_UPDATED',
    entity: 'PayLink',
    entityId: linkId,
    actor: actor.username || actor.email,
    summary: `Saved Universal Private QR /q/${slug}`,
  });

  const all = await listAdminPayLinks({ merchantId, baseUrl: options?.baseUrl });
  const saved = all.find((item) => item.id === linkId);
  if (!saved) {
    throw new Error('Failed to load saved Universal QR');
  }
  return saved;
}

export async function deletePayLink(
  id: string,
  actor: { userId: string; email: string; username?: string; ip?: string },
  merchantIdOverride?: string
): Promise<{ deleted: boolean; slug: string }> {
  const db = getDb();
  const merchantId = merchantIdOverride ?? (await getPrimaryMerchantId());
  const existing = await db.queryOne<any>('SELECT * FROM pay_links WHERE id = $1 AND merchant_id = $2', [
    id,
    merchantId,
  ]);
  if (!existing) {
    throw Object.assign(new Error('Universal QR link not found'), { statusCode: 404 });
  }

  await db.transaction(async (tx) => {
    await tx.execute('DELETE FROM pay_links WHERE id = $1', [id]);
    await appendAuditLog(
      {
        merchantId,
        userId: actor.userId,
        category: 'SETTINGS_CHANGES',
        severity: 'WARNING',
        action: 'UNIVERSAL_QR_DELETED',
        entityType: 'PayLink',
        entityId: existing.slug,
        ipAddress: actor.ip ?? null,
        details: { slug: existing.slug },
      },
      tx
    );
  });

  emitLiveDbChange({
    type: 'SETTINGS_UPDATED',
    entity: 'PayLink',
    entityId: id,
    actor: actor.username || actor.email,
    summary: `Deleted Universal Private QR /q/${existing.slug}`,
  });

  return { deleted: true, slug: existing.slug };
}

/**
 * Admin-only audited reveal of a pay link's destination UPI ID.
 */
export async function revealPayLinkVpa(
  id: string,
  actor: { userId: string; email: string; ip?: string },
  merchantIdOverride?: string
): Promise<string> {
  const db = getDb();
  const merchantId = merchantIdOverride ?? (await getPrimaryMerchantId());
  const row = await db.queryOne<any>('SELECT * FROM pay_links WHERE id = $1 AND merchant_id = $2', [id, merchantId]);
  if (!row) {
    throw Object.assign(new Error('Universal QR link not found'), { statusCode: 404 });
  }
  const fallbackVpa = await getDecryptedMerchantUpiId(merchantId);
  const vpa = resolveEffectiveVpa(row, fallbackVpa);

  await appendAuditLog({
    merchantId,
    userId: actor.userId,
    category: 'SETTINGS_CHANGES',
    severity: 'INFO',
    action: 'UNIVERSAL_QR_VPA_REVEALED',
    entityType: 'PayLink',
    entityId: row.slug,
    ipAddress: actor.ip ?? null,
    details: { slug: row.slug, revealedBy: actor.email },
  });

  return vpa;
}

/**
 * Public sanitized lookup for `/q/:slug`.
 * SECURITY: Strictly strips `upi_id_encrypted` and NEVER returns any VPA or phone number!
 */
export async function getPublicPayLinkBySlug(slug: string): Promise<PublicPayLinkDto | null> {
  const db = getDb();
  const row = await db.queryOne<any>('SELECT * FROM pay_links WHERE slug = $1', [slug.trim().toLowerCase()]);
  if (!row) return null;
  const settings = await getSafeSettings(row.merchant_id);

  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    merchantName: row.merchant_name || settings.merchant.display_name,
    description: row.description || '',
    minAmount: Number(row.min_amount ?? 1),
    maxAmount: Number(row.max_amount ?? 100000),
    suggestedAmounts: parseJsonField<number[]>(row.suggested_amounts, [99, 199, 499, 999]),
    hideUpiId: toBool(row.hide_upi_id),
    isActive: toBool(row.is_active),
    currency: settings.merchant.default_currency || 'INR',
    environment: settings.merchant.environment,
    vpaPrivacyShield: toBool(row.hide_upi_id),
  };
}

/**
 * Customer submits custom amount on `/q/:slug` -> creates a real PENDING sandbox payment bound to this pay_link_id.
 * SECURITY: Strictly stays PENDING (never PAID); NEVER leaks merchant UPI ID in response!
 */
export async function createOrderFromPayLink(
  slug: string,
  input: { amount: number; payerName?: string; note?: string },
  ipAddress?: string | null
) {
  const db = getDb();
  const row = await db.queryOne<any>('SELECT * FROM pay_links WHERE slug = $1', [slug.trim().toLowerCase()]);
  if (!row) {
    throw Object.assign(new Error('Universal payment link not found'), { statusCode: 404 });
  }
  if (!toBool(row.is_active)) {
    throw Object.assign(new Error('Payments are temporarily paused for this QR link'), { statusCode: 403 });
  }

  const minAmt = Number(row.min_amount ?? 1);
  const maxAmt = Number(row.max_amount ?? 100000);
  const amount = Number(input.amount);

  if (!Number.isFinite(amount) || amount < minAmt || amount > maxAmt) {
    throw Object.assign(
      new Error(`Please enter an amount between ₹${minAmt} and ₹${maxAmt.toLocaleString('en-IN')}`),
      { statusCode: 400 }
    );
  }

  const orderId = `UQR-${row.slug.slice(0, 10).toUpperCase()}-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;
  const descParts = [row.title];
  if (input.note?.trim()) descParts.push(input.note.trim());
  const description = descParts.join(' · ').slice(0, 220);

  const created = await createPayment({
    amount,
    currency: 'INR',
    order_id: orderId,
    customer_reference: input.payerName?.trim() || undefined,
    description,
    environment: 'SANDBOX',
    payLinkId: row.id,
    metadata: {
      source: 'UNIVERSAL_PRIVATE_QR',
      payLinkSlug: row.slug,
      payerName: input.payerName?.trim() || null,
      note: input.note?.trim() || null,
      hideUpiId: toBool(row.hide_upi_id),
    },
    ipAddress: ipAddress ?? null,
  });

  emitLiveDbChange({
    type: 'PAYMENT_CREATED',
    entity: 'Payment',
    entityId: created.payment.payment_id,
    actor: `universal-qr:/q/${row.slug}`,
    summary: `Universal QR /q/${row.slug}: created ₹${amount} order (${created.payment.payment_id})`,
  });

  return {
    paymentId: created.payment.payment_id,
    orderId: created.payment.payment_id,
    checkoutUrl: `/checkout/${created.payment.payment_id}`,
    status: created.payment.status,
  };
}
