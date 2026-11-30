export type PaymentStatus =
  | 'CREATED'
  | 'PENDING'
  | 'PROCESSING'
  | 'OBSERVED'
  | 'PAYMENT_DETECTED'
  | 'VERIFYING'
  | 'PAID'
  | 'FAILED'
  | 'EXPIRED'
  | 'REFUNDED'
  | 'CANCELLED'
  | 'REVIEW_REQUIRED'
  | 'MANUAL_REVIEW';

export type AdminRole = 'SUPER_ADMIN' | 'ADMIN' | 'OPERATOR' | 'AUDITOR';

export interface AdminUser {
  id: string;
  username: string;
  email: string;
  name: string;
  role: AdminRole;
  is_permanent?: boolean;
}

export interface ActiveSessionInfo {
  id: string;
  expires_at: string | null;
  last_seen_at: string | null;
}

export interface LiveSyncSnapshot {
  connected: boolean;
  engine: string;
  latency_ms: number;
  revision: number;
  last_event_at: string;
  server_time: string;
  counts: {
    users: number;
    active_sessions: number;
    payments: number;
    observations: number;
  };
  current_session: {
    id: string;
    ip_address: string | null;
    user_agent: string | null;
    last_seen_at: string;
    expires_at: string;
    created_at: string;
  } | null;
}

export interface IncomingPaymentAlert {
  observationId: string;
  amount: number | null;
  currency: string;
  payerName: string | null;
  payerVpa: string | null;
  upiApp: string | null;
  utr: string | null;
  reference: string | null;
  sender: string;
  subject: string;
  linkedPaymentId: string | null;
  outcome: string;
  receivedAt: string;
}

export interface SessionRecordItem {
  id: string;
  user_id: string;
  username: string;
  user_name: string;
  user_role: AdminRole;
  is_permanent_user: boolean;
  ip_address: string | null;
  user_agent: string | null;
  last_seen_at: string;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
  is_current: boolean;
  status: 'ACTIVE' | 'REVOKED' | 'EXPIRED';
}

export interface RegisteredUserItem {
  id: string;
  username: string;
  email: string;
  name: string;
  role: AdminRole;
  is_active: boolean;
  is_permanent: boolean;
  active_sessions: number;
  last_login_at: string | null;
  created_at: string;
}

export interface AuthStatusResponse {
  success: boolean;
  initialized: boolean;
  authenticated: boolean;
  user: AdminUser | null;
  session?: ActiveSessionInfo | null;
  sync?: LiveSyncSnapshot | null;
}

export interface PaymentRecord {
  id: string;
  payment_id: string;
  order_id: string;
  transaction_ref: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  environment: 'SANDBOX' | 'LIVE';
  customer_reference: string | null;
  description: string;
  callback_url: string | null;
  metadata: Record<string, unknown> | null;
  qr_payload: string | null;
  provider_reference: string | null;
  unverified_customer_utr: string | null;
  manual_override_note: string | null;
  expires_at: string;
  paid_at: string | null;
  created_at: string;
  updated_at: string;
  checkout_url: string;
  user_id?: string | null;
  gateway_txn_id?: string | null;
  bank_utr?: string | null;
}

export interface QrArtifact {
  payload: string;
  dataUrl: string;
  svg: string;
  label: string;
  isSandbox: boolean;
  privacyProtected?: boolean;
}

export interface AdminPayLink {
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

export interface PublicPayLink {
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
  status_breakdown: Array<{
    status: string;
    label: string;
    count: number;
    amount: number;
    sharePct: number;
  }>;
  upi_app_breakdown: Array<{
    app: string;
    count: number;
    volume: number;
    sharePct: number;
  }>;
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

export interface DashboardResponse {
  success: boolean;
  environment: 'SANDBOX' | 'LIVE';
  merchant_name: string;
  kpis: {
    total_transactions: number;
    successful_payments: number;
    pending_transactions: number;
    failed_transactions: number;
    observed_payments: number;
    review_required_transactions: number;
    expired_transactions: number;
    total_observed_notifications: number;
    today_transactions: number;
    success_rate: number;
    settled_volume: number;
    total_funds_added?: number;
    pending_fund_requests?: number;
    unmatched_transactions?: number;
    duplicate_transaction_attempts?: number;
    email_listener_status?: string;
    payment_provider_status?: string;
    currency: string;
  };
  charts: {
    daily: Array<{ date: string; total: number; paid: number; observed: number; failed: number; volume: number }>;
    monthly: Array<{ month: string; total: number; paid: number; volume: number }>;
  };
  analytics?: PaymentAnalyticsSnapshot;
  health_summary: {
    api: { status: string; uptimeSeconds: number };
    database: { connected: boolean; latencyMs: number; engine: string; error?: string };
    email_observer: {
      status: string;
      imap_configured: boolean;
      last_poll_at: string | null;
      last_success_at?: string | null;
      last_processed_email_at?: string | null;
      processed_count: number;
      parse_errors_count?: number;
      duplicate_skipped?: number;
      connection_failures_count?: number;
    };
    webhook_worker: {
      status: string;
      queue_length: number;
      last_success_at: string | null;
    };
  };
  recent_transactions: PaymentRecord[];
}

export interface EnvLocalCredentialSummary {
  env_local_exists: boolean;
  storage_file: string;
  has_master_key: boolean;
  has_merchant_upi_enc: boolean;
  has_imap_password_enc: boolean;
  has_webhook_secret_enc: boolean;
  upi_privacy_shield_env: boolean;
}

export interface SettingsBundle {
  merchant: {
    id: string;
    display_name: string;
    merchant_identifier: string;
    business_description: string;
    support_email: string;
    support_contact: string;
    website_url: string;
    default_currency: string;
    default_payment_expiry: number;
    environment: 'SANDBOX' | 'LIVE';
    has_merchant_upi_id?: boolean;
    merchant_upi_id_masked?: string;
    hide_upi_id_from_qr?: boolean;
  };
  credentials_storage?: EnvLocalCredentialSummary;
  payment: {
    sandbox_checkout_enabled: boolean;
    min_transaction_amount: number;
    max_transaction_amount: number;
    payment_expiry_duration: number;
    qr_generation_enabled: boolean;
    webhook_notifications_enabled: boolean;
    email_observation_enabled: boolean;
    transaction_reference_prefix: string;
  };
  email: {
    imap_hostname: string;
    imap_port: number;
    imap_username: string;
    has_imap_password: boolean;
    imap_password_needs_reentry?: boolean;
    imap_password_masked: string;
    imap_encryption_mode: 'TLS' | 'STARTTLS' | 'NONE';
    mailbox_folder: string;
    polling_interval_seconds: number;
    allowed_sender_addresses: string[];
  };
  webhook: {
    endpoint_id: string | null;
    destination_url: string;
    has_signing_secret: boolean;
    signing_secret_masked: string;
    retry_count: number;
    retry_interval_seconds: number;
    subscribed_events: string[];
    is_active: boolean;
  };
}

export interface ApiKeyItem {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  is_revoked: boolean;
  status: 'ACTIVE' | 'REVOKED' | 'EXPIRED';
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

export interface WebhookEventItem {
  id: string;
  event_id: string;
  event_type: string;
  ext_payment_id?: string | null;
  status: 'PENDING' | 'DELIVERED' | 'RETRYING' | 'FAILED';
  attempt_count: number;
  max_attempts: number;
  next_attempt_at: string | null;
  last_http_status: number | null;
  last_response_ms: number | null;
  last_error: string | null;
  delivered_at: string | null;
  created_at: string;
  payload: Record<string, unknown> | null;
}

export interface AuditLogItem {
  id: string;
  category: string;
  severity: 'INFO' | 'WARNING' | 'ERROR' | 'CRITICAL';
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  ip_address: string | null;
  actor_email?: string | null;
  details: Record<string, unknown> | null;
  created_at: string;
}

export type PaymentDetectionVerdict =
  | 'SETTLED_PAID'
  | 'PAYMENT_DETECTED'
  | 'LIKELY_MATCH_NEEDS_REVIEW'
  | 'CONFLICT_REVIEW_REQUIRED'
  | 'NOT_DETECTED'
  | 'EXPIRED_UNPAID';

export type SignalCheckState = 'PASS' | 'FAIL' | 'PENDING';

export interface ForensicSignalItem {
  key:
    | 'allowlistedSender'
    | 'creditDirection'
    | 'amountMatch'
    | 'referenceOrUtrMatch'
    | 'withinTimeWindow'
    | 'uniqueUtr';
  label: string;
  state: SignalCheckState;
  detail: string;
}

export interface DetectionObservationRecord {
  id: string;
  paymentId: string | null;
  source: string;
  senderAddress: string | null;
  subject: string | null;
  extractedAmount: number | null;
  extractedCurrency: string;
  extractedReference: string | null;
  extractedUtr: string | null;
  emailDate: string | null;
  verificationStatus: string;
  payerName: string | null;
  payerVpa: string | null;
  upiApp: string | null;
  createdAt: string;
}

export interface DetectionPaymentRecord {
  id: string;
  paymentId: string;
  orderId: string;
  transactionRef: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  unverifiedCustomerUtr: string | null;
  providerReference: string | null;
  createdAt: string;
  expiresAt: string;
  paidAt: string | null;
}

export interface PaymentDetectionReport {
  verdict: PaymentDetectionVerdict;
  verdictLabel: string;
  isPaymentDetectedByEmail: boolean;
  isAuthoritativelySettled: boolean;
  summary: string;
  passedSignals: number;
  totalSignals: number;
  signals: ForensicSignalItem[];
  matchedObservation: DetectionObservationRecord | null;
  candidateObservations: DetectionObservationRecord[];
  payment: DetectionPaymentRecord | null;
}

export interface WalletBalanceSummary {
  user_id: string;
  available_balance: number;
  pending_balance: number;
  total_credited: number;
  currency: string;
  updated_at: string;
}

export interface WalletLedgerEntry {
  id: string;
  order_id: string;
  fund_request_id: string;
  entry_type: 'CREDIT' | 'DEBIT' | 'REFUND' | 'REVERSAL';
  amount: number;
  balance_before: number;
  balance_after: number;
  utr: string | null;
  note: string | null;
  created_at: string;
}

export interface FundRequestRecord {
  id: string;
  request_id: string;
  order_id: string;
  user_id: string;
  payment_id: string;
  transaction_ref: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  qr_payload: string | null;
  gateway_txn_id: string | null;
  bank_utr: string | null;
  verification_note: string | null;
  expires_at: string;
  paid_at: string | null;
  created_at: string;
  updated_at: string;
  utr?: string | null;
  famapp_txn_id?: string | null;
  payer_name?: string | null;
  credited_at?: string | null;
}

export interface ParsedPaymentEmailRecord {
  id: string;
  external_message_id: string;
  sender_address: string;
  receiver_name: string | null;
  sender_name: string | null;
  received_amount: number | null;
  famapp_transaction_id: string | null;
  utr: string | null;
  payment_date: string | null;
  payment_time: string | null;
  updated_balance: number | null;
  verification_status: string;
  is_duplicate: boolean;
  created_at: string;
}

export interface FundStatusDetailResponse {
  fundRequest: FundRequestRecord;
  paymentOrder: Record<string, any> | null;
  transaction: Record<string, any> | null;
  mapping: Record<string, any> | null;
  matchedEmail: {
    external_message_id: string;
    sender_name: string | null;
    receiver_name: string | null;
    received_amount: number | null;
    famapp_transaction_id: string | null;
    utr: string | null;
    payment_date: string | null;
    payment_time: string | null;
    updated_balance: number | null;
    verification_status: string;
  } | null;
  qr: QrArtifact | null;
  merchant: {
    display_name: string;
    vpa_masked?: string;
    hide_upi_id: boolean;
    upi_id: string | null;
  };
}

export type NavSection =
  | 'dashboard'
  | 'wallet'
  | 'transactions'
  | 'qr'
  | 'email-observer'
  | 'reconciliation'
  | 'api-keys'
  | 'webhooks'
  | 'accounts'
  | 'settings'
  | 'logs'
  | 'health';
