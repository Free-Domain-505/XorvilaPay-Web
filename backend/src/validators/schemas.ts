import { z } from 'zod';
import { validateSafeOutboundUrl } from '../security/crypto.ts';

export const WEBHOOK_EVENTS = [
  'payment.created',
  'payment.pending',
  'payment.observed',
  'payment.paid',
  'payment.failed',
  'payment.expired',
  'payment.review_required',
] as const;

export const API_KEY_SCOPES = [
  'payments:write',
  'payments:read',
  'webhooks:read',
  'reconciliation:read',
  'reconciliation:write',
  'settings:read',
] as const;

const safeOptionalUrl = z
  .string()
  .trim()
  .max(500)
  .optional()
  .or(z.literal(''))
  .refine(
    (val) => {
      if (!val) return true;
      return validateSafeOutboundUrl(val).valid;
    },
    { message: 'URL must be a valid public http(s) URL (private/loopback hosts blocked)' }
  );

export const createPaymentSchema = z.object({
  amount: z.coerce.number().positive('Amount must be greater than zero').max(10_000_000, 'Amount exceeds system ceiling'),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Currency must be a 3-letter ISO code').default('INR'),
  order_id: z.string().trim().min(2, 'Order ID must be at least 2 characters').max(80, 'Order ID too long'),
  customer_reference: z.string().trim().max(120).optional().default(''),
  description: z.string().trim().max(240).optional().default(''),
  callback_url: safeOptionalUrl,
  metadata: z.record(z.string(), z.unknown()).optional(),
  environment: z.enum(['SANDBOX', 'LIVE']).optional(),
  expiry_seconds: z.coerce.number().int().min(60, 'Minimum expiry is 60 seconds').max(86400, 'Maximum expiry is 24 hours').optional(),
});

export const adminBootstrapSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80),
  username: z
    .string()
    .trim()
    .toLowerCase()
    .min(3, 'Username must be at least 3 characters')
    .max(40, 'Username too long')
    .regex(/^[a-z0-9._-]+$/, 'Username may only contain letters, numbers, dots, hyphens, and underscores')
    .optional(),
  email: z.string().trim().email('Enter a valid email address').toLowerCase(),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128),
});

export const userRegisterSchema = z.object({
  name: z.string().trim().min(2, 'Full name must be at least 2 characters').max(80),
  username: z
    .string()
    .trim()
    .toLowerCase()
    .min(3, 'Username must be at least 3 characters')
    .max(40, 'Username must be under 40 characters')
    .regex(/^[a-z0-9._-]+$/, 'Username may only contain lowercase letters, numbers, dots, underscores, or hyphens'),
  email: z.string().trim().email('Enter a valid email address').toLowerCase(),
  password: z
    .string()
    .min(6, 'Password must be at least 6 characters')
    .max(128, 'Password too long'),
});

export const adminLoginSchema = z
  .object({
    identifier: z.string().trim().min(2, 'Username or email is required').max(120).optional(),
    username: z.string().trim().min(2).max(120).optional(),
    email: z.string().trim().min(2).max(120).optional(),
    password: z.string().min(1, 'Password is required').max(128),
  })
  .transform((data, ctx) => {
    const rawId = (data.identifier || data.username || data.email || '').trim().toLowerCase();
    if (!rawId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Username or email is required',
        path: ['identifier'],
      });
      return z.NEVER;
    }
    return {
      identifier: rawId,
      password: data.password,
    };
  });

export const updateUserRoleSchema = z.object({
  role: z.enum(['ADMIN', 'OPERATOR', 'AUDITOR']).optional(),
  is_active: z.boolean().optional(),
});

export const passwordResetRequestSchema = z.object({
  email: z.string().trim().email('Valid email required').toLowerCase(),
});

export const passwordResetConfirmSchema = z.object({
  email: z.string().trim().email().toLowerCase(),
  reset_token: z.string().trim().min(16, 'Reset token required'),
  new_password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128),
});

export const merchantSettingsSchema = z.object({
  display_name: z.string().trim().min(2).max(100),
  merchant_identifier: z.string().trim().min(3).max(60).regex(/^[a-zA-Z0-9_-]+$/, 'Alphanumeric, hyphen, or underscore only'),
  business_description: z.string().trim().max(400).default(''),
  support_email: z.string().trim().email().or(z.literal('')).default(''),
  support_contact: z.string().trim().max(60).default(''),
  website_url: safeOptionalUrl,
  default_currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).default('INR'),
  default_payment_expiry: z.coerce.number().int().min(60).max(86400).default(900),
  merchant_upi_id: z
    .string()
    .trim()
    .max(120)
    .optional()
    .refine(
      (val) => !val || val.includes('••••') || /^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9.-]{2,32}$/.test(val),
      { message: 'Enter a valid UPI ID (e.g. name@fam, merchant@upi)' }
    ),
  hide_upi_id_from_qr: z.boolean().optional(),
  sync_pay_links: z.boolean().optional(),
});

export const paymentSettingsSchema = z.object({
  sandbox_checkout_enabled: z.boolean(),
  min_transaction_amount: z.coerce.number().positive().max(1_000_000),
  max_transaction_amount: z.coerce.number().positive().max(10_000_000),
  payment_expiry_duration: z.coerce.number().int().min(60).max(86400),
  qr_generation_enabled: z.boolean(),
  webhook_notifications_enabled: z.boolean(),
  email_observation_enabled: z.boolean(),
  transaction_reference_prefix: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{2,8}$/, '2-8 uppercase alphanumeric chars'),
}).refine((d) => d.max_transaction_amount >= d.min_transaction_amount, {
  message: 'Max transaction amount must be greater than or equal to min amount',
  path: ['max_transaction_amount'],
});

export const emailSettingsSchema = z.object({
  imap_hostname: z.string().trim().max(255),
  imap_port: z.coerce.number().int().min(1).max(65535).default(993),
  imap_username: z.string().trim().max(255),
  imap_password: z.string().max(255).optional(), // Optional: omitted/blank keeps existing encrypted value
  imap_encryption_mode: z.enum(['TLS', 'STARTTLS', 'NONE']).default('TLS'),
  mailbox_folder: z.string().trim().min(1).max(120).default('INBOX'),
  polling_interval_seconds: z.coerce.number().int().min(5).max(3600).default(15),
  allowed_sender_addresses: z.array(z.string().trim().email()).max(20).default([]),
});

export const quickConnectImapSchema = z.object({
  imap_hostname: z.string().trim().min(3, 'IMAP host required').max(255).default('imap.gmail.com'),
  imap_port: z.coerce.number().int().min(1).max(65535).default(993),
  imap_username: z.string().trim().email('Enter a valid Gmail / IMAP email address').toLowerCase(),
  imap_password: z.string().trim().min(4, 'App Password is required').max(255).optional(),
  allowed_sender: z.string().trim().email('Enter a valid sender alert email').toLowerCase().default('no-reply@famapp.in'),
  mailbox_folder: z.string().trim().min(1).max(120).default('INBOX'),
  polling_interval_seconds: z.coerce.number().int().min(5).max(3600).default(15),
});

export const webhookSettingsSchema = z.object({
  destination_url: z
    .string()
    .trim()
    .max(500)
    .refine((val) => !val || validateSafeOutboundUrl(val).valid, {
      message: 'Destination URL must be a valid public http(s) URL or /api/sandbox/webhook-sink',
    }),
  signing_secret: z.string().max(255).optional(), // Optional: blank keeps existing encrypted secret
  retry_count: z.coerce.number().int().min(1).max(10).default(5),
  retry_interval_seconds: z.coerce.number().int().min(5).max(3600).default(30),
  subscribed_events: z.array(z.enum(WEBHOOK_EVENTS)).min(1, 'Subscribe to at least one event'),
  is_active: z.boolean().default(true),
});

export const createApiKeySchema = z.object({
  name: z.string().trim().min(2, 'Key name required').max(80),
  scopes: z.array(z.enum(API_KEY_SCOPES)).min(1, 'Select at least one permission scope'),
  expires_in_days: z.coerce.number().int().min(1).max(365).nullable().optional(),
});

export const manualReviewSchema = z.object({
  payment_id: z.string().trim().min(1),
  observation_id: z.string().trim().optional(),
  decision: z.enum(['MARK_VERIFYING', 'KEEP_REVIEW_REQUIRED', 'MARK_FAILED', 'MANUAL_OVERRIDE_NOTE']),
  notes: z.string().trim().min(5, 'Provide a clear audit reason (min 5 chars)').max(500),
});

export const providerConfirmationSchema = z.object({
  payment_id: z.string().trim().min(1),
  provider_reference: z.string().trim().min(4, 'Authoritative provider reference required').max(100),
  settlement_status: z.enum(['PAID', 'FAILED']),
  amount: z.coerce.number().positive(),
  currency: z.string().trim().toUpperCase().default('INR'),
});

export const sampleEmailIngestSchema = z.object({
  message_id: z.string().trim().min(3).max(200),
  from: z.string().trim().email(),
  subject: z.string().trim().min(2).max(250),
  body: z.string().trim().min(5).max(4000),
  date: z.string().optional(),
});

export const customerUtrSubmitSchema = z.object({
  utr: z
    .string()
    .trim()
    .min(8, 'UTR must be at least 8 characters')
    .max(36, 'UTR too long')
    .regex(/^[A-Za-z0-9-]+$/, 'UTR must be alphanumeric'),
});

export const detectPaymentSchema = z
  .object({
    payment_id: z.string().trim().max(80).optional(),
    order_id: z.string().trim().max(120).optional(),
    amount: z.coerce.number().positive().max(10_000_000).optional(),
    utr: z.string().trim().max(40).optional(),
    scan_live_mailbox: z.boolean().default(true),
    lookback_hours: z.coerce.number().int().min(1).max(168).default(24),
  })
  .refine((d) => Boolean(d.payment_id || d.order_id || d.amount || d.utr), {
    message: 'Provide at least a Payment ID, Order ID, Amount, or UTR to run detection',
  });

export const deepScanImapSchema = z.object({
  lookback_hours: z.coerce.number().int().min(1).max(168).default(24),
});

export const upsertPayLinkSchema = z
  .object({
    id: z.string().trim().max(80).optional(),
    title: z.string().trim().min(2, 'Display title is required').max(100),
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .max(40)
      .regex(/^[a-z0-9-]*$/, 'Slug may only contain lowercase letters, numbers, and hyphens')
      .optional(),
    upiId: z
      .string()
      .trim()
      .max(120)
      .optional()
      .refine(
        (val) => !val || val.includes('••••') || /^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9.-]{2,32}$/.test(val),
        { message: 'Enter a valid destination UPI ID (e.g. merchant@fam)' }
      ),
    merchantName: z.string().trim().max(100).optional(),
    description: z.string().trim().max(260).optional().default(''),
    minAmount: z.coerce.number().min(1, 'Min amount must be at least ₹1').max(1_000_000).default(1),
    maxAmount: z.coerce.number().min(1, 'Max amount must be at least ₹1').max(10_000_000).default(100000),
    suggestedAmounts: z.union([z.string().max(120), z.array(z.coerce.number().positive()).max(6)]).optional(),
    hideUpiId: z.boolean().default(false),
    isActive: z.boolean().default(true),
  })
  .refine((d) => d.maxAmount >= d.minAmount, {
    message: 'Max amount must be greater than or equal to min amount',
    path: ['maxAmount'],
  });

export const createPayLinkOrderSchema = z.object({
  amount: z.coerce.number().positive('Amount must be greater than zero').max(10_000_000),
  payerName: z.string().trim().max(80).optional(),
  note: z.string().trim().max(160).optional(),
});

export const qrPreviewSchema = z.object({
  url: z
    .string()
    .trim()
    .min(4)
    .max(600)
    .refine((val) => /^https?:\/\//i.test(val) || /^upi:\/\//i.test(val), {
      message: 'Preview URL must be a valid http(s) portal link or upi:// payment URI',
    }),
});

export const createFundRequestSchema = z.object({
  amount: z.coerce
    .number()
    .positive('Amount must be greater than zero')
    .max(10_000_000, 'Amount exceeds maximum limit'),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).default('INR'),
  description: z.string().trim().max(240).optional().default('Add Funds to Xorvila Wallet'),
});

export const providerWebhookPaymentSchema = z.object({
  event_id: z.string().trim().min(3).max(120).optional(),
  order_id: z.string().trim().min(2, 'order_id is required').max(120),
  gateway_id: z.string().trim().min(2, 'gateway_id is required').max(120),
  bank_utr: z
    .string()
    .trim()
    .min(6, 'bank_utr must be at least 6 characters')
    .max(40, 'bank_utr too long')
    .regex(/^[A-Za-z0-9-]+$/, 'bank_utr must be alphanumeric'),
  amount: z.coerce.number().positive('amount must be positive'),
  currency: z.string().trim().toUpperCase().default('INR'),
  receiving_account: z.string().trim().max(120).optional(),
  status: z.enum(['PAID', 'FAILED', 'VERIFYING']).default('PAID'),
  payer_name: z.string().trim().max(120).optional(),
  receiver_name: z.string().trim().max(120).optional(),
  famapp_txn_id: z.string().trim().max(80).optional(),
  payment_timestamp: z.string().trim().max(64).optional(),
});

export const providerWebhookRefundSchema = z.object({
  event_id: z.string().trim().min(3).max(120).optional(),
  order_id: z.string().trim().min(2, 'order_id is required').max(120),
  refund_id: z.string().trim().min(2).max(120).optional(),
  amount: z.coerce.number().positive().optional(),
  reason: z.string().trim().max(300).optional().default('Provider refund processed'),
});

export const adminRefundFundSchema = z.object({
  reason: z.string().trim().min(4, 'Provide a refund reason').max(300).default('Admin initiated refund'),
});

export const regenerateQrSchema = z.object({
  idempotency_key: z.string().trim().max(120).optional(),
});



