import { type DbClient, getDb } from '../database/db.ts';
import { uuidv7 } from '../utils/uuidv7.ts';
import { maskSensitiveValue } from '../utils/logger.ts';

export type AuditCategory =
  | 'AUTHENTICATION'
  | 'API_REQUESTS'
  | 'PAYMENT_EVENTS'
  | 'EMAIL_OBSERVER'
  | 'RECONCILIATION'
  | 'WEBHOOKS'
  | 'SETTINGS_CHANGES'
  | 'API_KEY_CHANGES'
  | 'WORKER_ERRORS';

export type AuditSeverity = 'INFO' | 'WARNING' | 'ERROR' | 'CRITICAL';

export interface AppendAuditInput {
  merchantId: string;
  userId?: string | null;
  category: AuditCategory;
  severity?: AuditSeverity;
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  ipAddress?: string | null;
  details?: Record<string, unknown> | null;
}

/**
 * Append-only audit log writer. Automatically masks secrets and sensitive personal fields.
 */
export async function appendAuditLog(input: AppendAuditInput, client?: DbClient): Promise<string> {
  const db = client ?? getDb();
  const id = uuidv7();
  const masked = input.details ? maskSensitiveValue(input.details) : null;
  await db.execute(
    `INSERT INTO audit_logs (
      id, merchant_id, user_id, category, severity, action,
      entity_type, entity_id, ip_address, details, created_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      id,
      input.merchantId,
      input.userId ?? null,
      input.category,
      input.severity ?? 'INFO',
      input.action,
      input.entityType ?? null,
      input.entityId ?? null,
      input.ipAddress ?? null,
      masked ? JSON.stringify(masked) : null,
      new Date().toISOString(),
    ]
  );
  return id;
}
