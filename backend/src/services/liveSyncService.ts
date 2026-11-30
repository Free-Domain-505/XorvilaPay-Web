import { EventEmitter } from 'node:events';
import type { XorvilaDatabase } from '../database/db.ts';

export type LiveSyncEventType =
  | 'USER_REGISTERED'
  | 'USER_UPDATED'
  | 'USER_DELETED'
  | 'SESSION_CREATED'
  | 'SESSION_REVOKED'
  | 'PAYMENT_CREATED'
  | 'PAYMENT_UPDATED'
  | 'FUND_UPDATED'
  | 'OBSERVATION_INGESTED'
  | 'SETTINGS_UPDATED';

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

export interface LiveSyncEvent {
  revision: number;
  type: LiveSyncEventType;
  entity: string;
  entityId?: string | null;
  actor?: string | null;
  summary?: string;
  alert?: IncomingPaymentAlert;
  timestamp: string;
}

class LiveSyncBus {
  private emitter = new EventEmitter();
  private revision = 1;
  private lastEventAt = new Date().toISOString();

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  emit(payload: Omit<LiveSyncEvent, 'revision' | 'timestamp'>): LiveSyncEvent {
    this.revision += 1;
    const timestamp = new Date().toISOString();
    this.lastEventAt = timestamp;
    const event: LiveSyncEvent = {
      ...payload,
      revision: this.revision,
      timestamp,
    };
    this.emitter.emit('db_change', event);
    return event;
  }

  subscribe(listener: (event: LiveSyncEvent) => void): () => void {
    this.emitter.on('db_change', listener);
    return () => {
      this.emitter.off('db_change', listener);
    };
  }

  getMeta(): { revision: number; lastEventAt: string } {
    return { revision: this.revision, lastEventAt: this.lastEventAt };
  }
}

const bus = new LiveSyncBus();

export function emitLiveDbChange(payload: Omit<LiveSyncEvent, 'revision' | 'timestamp'>): LiveSyncEvent {
  return bus.emit(payload);
}

export function subscribeLiveDbChanges(listener: (event: LiveSyncEvent) => void): () => void {
  return bus.subscribe(listener);
}

export function getLiveSyncMeta(): { revision: number; lastEventAt: string } {
  return bus.getMeta();
}

export async function getLiveDbSnapshot(
  db: XorvilaDatabase,
  merchantId: string,
  currentSessionId?: string | null
) {
  const nowIso = new Date().toISOString();
  const [dbHealth, userCount, activeSessionCount, paymentCount, obsCount, currentSession] = await Promise.all([
    db.healthCheck(),
    db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users'),
    db.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM sessions WHERE revoked_at IS NULL AND expires_at > $1',
      [nowIso]
    ),
    db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM payments WHERE merchant_id = $1', [merchantId]),
    db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM payment_observations WHERE merchant_id = $1', [
      merchantId,
    ]),
    currentSessionId
      ? db.queryOne<any>(
          'SELECT id, ip_address, user_agent, last_seen_at, expires_at, created_at FROM sessions WHERE id = $1 AND revoked_at IS NULL',
          [currentSessionId]
        )
      : Promise.resolve(null),
  ]);

  const meta = bus.getMeta();

  return {
    connected: dbHealth.connected,
    engine: dbHealth.engine,
    latency_ms: dbHealth.latencyMs,
    revision: meta.revision,
    last_event_at: meta.lastEventAt,
    server_time: nowIso,
    counts: {
      users: Number(userCount?.cnt ?? 0),
      active_sessions: Number(activeSessionCount?.cnt ?? 0),
      payments: Number(paymentCount?.cnt ?? 0),
      observations: Number(obsCount?.cnt ?? 0),
    },
    current_session: currentSession
      ? {
          id: currentSession.id,
          ip_address: currentSession.ip_address,
          user_agent: currentSession.user_agent,
          last_seen_at: currentSession.last_seen_at ?? currentSession.created_at,
          expires_at: currentSession.expires_at,
          created_at: currentSession.created_at,
        }
      : null,
  };
}
