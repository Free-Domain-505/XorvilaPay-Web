import type { PaymentStatus, QrArtifact } from '../../types/xorvila';
import type { UpiLaunchTargets } from '../../utils/upiLauncher';

export interface PaymentAttemptInfo {
  id: string;
  attempt_number: number;
  transaction_reference: string;
  payment_status: string;
  retry_created_at: string;
  expires_at: string;
  matched_utr: string | null;
  verified_at: string | null;
}

export type CheckoutRecoveryStatus =
  | 'PAYMENT_SUCCESSFUL'
  | 'PAYMENT_DETECTED'
  | 'VERIFICATION_IN_PROGRESS'
  | 'PAYMENT_NEEDS_INVESTIGATION'
  | 'NO_PAYMENT_RECEIVED';

export interface CheckoutRecoveryReport {
  recovery_status: CheckoutRecoveryStatus;
  headline: string;
  message: string;
  checked_at: string;
  payment_session_id: string;
  original_order_id: string;
  retry_count: number;
  max_retries: number;
  retries_remaining: number;
  can_regenerate: boolean;
  matched_attempt_number: number | null;
  duplicate_charge_detected: boolean;
  attempts: PaymentAttemptInfo[];
}

export interface CheckoutSession {
  payment_id: string;
  payment_session_id?: string;
  order_id: string;
  transaction_ref: string;
  amount: number;
  currency: string;
  description: string;
  status: PaymentStatus;
  environment: 'SANDBOX' | 'LIVE';
  expires_at: string;
  paid_at: string | null;
  created_at: string;
  provider_reference?: string | null;
  gateway_txn_id?: string | null;
  payment_method?: string;
  unverified_customer_utr: string | null;
  vpa_privacy_shield?: boolean;
  merchant_upi_id?: string | null;
  upi_intent_uri?: string | null;
  upi_launch_targets?: UpiLaunchTargets | null;
  upi_configured?: boolean;
  retry_count?: number;
  max_retries?: number;
  retries_remaining?: number;
  reconciliation_state?: CheckoutRecoveryStatus | null;
  attempts?: PaymentAttemptInfo[];
  pay_link_slug?: string | null;
  return_url?: string | null;
  merchant: {
    display_name: string;
    support_email: string;
    support_contact: string;
  };
  sandbox_mode_enabled: boolean;
  qr: QrArtifact | null;
  security_notice: string;
}
