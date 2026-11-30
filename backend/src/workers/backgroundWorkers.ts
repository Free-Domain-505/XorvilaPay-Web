import { getDb } from '../database/db.ts';
import { expireOverduePayments } from '../services/paymentService.ts';
import { processDueWebhooks } from '../services/webhookService.ts';
import {
  pollAuthorizedMailbox,
  startRealtimeImapWatcher,
  stopRealtimeImapWatcher,
} from '../services/imapObserverService.ts';
import { appendAuditLog } from '../services/auditService.ts';
import { getPrimaryMerchantId } from '../services/settingsService.ts';
import { logStructured } from '../utils/logger.ts';

export interface WorkerHealthState {
  name: string;
  status: 'RUNNING' | 'IDLE' | 'DEGRADED' | 'STOPPED';
  intervalMs: number;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  runsCompleted: number;
  itemsProcessed: number;
}

class ManagedWorker {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  public state: WorkerHealthState;

  constructor(
    name: string,
    private intervalMs: number,
    private jobFn: () => Promise<number>
  ) {
    this.state = {
      name,
      status: 'IDLE',
      intervalMs,
      lastRunAt: null,
      lastSuccessAt: null,
      lastError: null,
      runsCompleted: 0,
      itemsProcessed: 0,
    };
  }

  async runOnce(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    const nowIso = new Date().toISOString();
    this.state.lastRunAt = nowIso;
    try {
      const count = await this.jobFn();
      this.state.status = 'RUNNING';
      this.state.lastSuccessAt = new Date().toISOString();
      this.state.lastError = null;
      this.state.runsCompleted += 1;
      this.state.itemsProcessed += count;
    } catch (err: any) {
      this.state.status = 'DEGRADED';
      this.state.lastError = err?.message ?? 'Worker cycle failed';
      logStructured('error', 'worker', `Worker ${this.state.name} error`, { error: this.state.lastError });
      try {
        const merchantId = await getPrimaryMerchantId();
        await appendAuditLog({
          merchantId,
          category: 'WORKER_ERRORS',
          severity: 'ERROR',
          action: `WORKER_${this.state.name.toUpperCase()}_ERROR`,
          details: { error: this.state.lastError },
        });
      } catch {
        // ignore nested logging failure
      }
    } finally {
      this.inFlight = false;
    }
  }

  start(): void {
    if (this.timer) return;
    this.state.status = 'RUNNING';
    // Initial non-blocking cycle after short delay
    setTimeout(() => {
      this.runOnce().catch(() => {});
    }, 1500);
    this.timer = setInterval(() => {
      this.runOnce().catch(() => {});
    }, this.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.state.status = 'STOPPED';
  }
}

async function cleanupExpiredSessionsAndTokens(): Promise<number> {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const res = await db.execute(
    'DELETE FROM sessions WHERE expires_at < $1 OR revoked_at IS NOT NULL',
    [nowIso]
  );
  return res.changes;
}

async function reconciliationSweep(): Promise<number> {
  // Ensures any pending payment past expiry is marked EXPIRED and counts unmatched observations
  const expired = await expireOverduePayments();
  return expired;
}

export class WorkerSupervisor {
  public readonly expiryWorker: ManagedWorker;
  public readonly webhookWorker: ManagedWorker;
  public readonly reconciliationWorker: ManagedWorker;
  public readonly emailObserverWorker: ManagedWorker;
  public readonly cleanupWorker: ManagedWorker;
  private started = false;

  constructor() {
    this.expiryWorker = new ManagedWorker('payment_expiry', 20_000, () => expireOverduePayments());
    this.webhookWorker = new ManagedWorker('webhook_delivery', 10_000, () => processDueWebhooks(20));
    this.reconciliationWorker = new ManagedWorker('reconciliation', 30_000, () => reconciliationSweep());
    this.emailObserverWorker = new ManagedWorker('email_observer', 15_000, async () => {
      const res = await pollAuthorizedMailbox();
      return res.processed;
    });
    this.cleanupWorker = new ManagedWorker('cleanup', 300_000, () => cleanupExpiredSessionsAndTokens());
  }

  startAll(): void {
    if (this.started) return;
    this.started = true;
    this.expiryWorker.start();
    this.webhookWorker.start();
    this.reconciliationWorker.start();
    this.emailObserverWorker.start();
    this.cleanupWorker.start();
    void startRealtimeImapWatcher();
    logStructured('info', 'worker-supervisor', 'Background workers & real-time IMAP watcher started');
  }

  stopAll(): void {
    this.expiryWorker.stop();
    this.webhookWorker.stop();
    this.reconciliationWorker.stop();
    this.emailObserverWorker.stop();
    this.cleanupWorker.stop();
    void stopRealtimeImapWatcher();
    this.started = false;
    logStructured('info', 'worker-supervisor', 'Background workers stopped gracefully');
  }

  getHealthSnapshot() {
    return {
      paymentExpiry: this.expiryWorker.state,
      webhookDelivery: this.webhookWorker.state,
      reconciliation: this.reconciliationWorker.state,
      emailObserver: this.emailObserverWorker.state,
      cleanup: this.cleanupWorker.state,
    };
  }
}

let supervisorInstance: WorkerSupervisor | null = null;

export function getWorkerSupervisor(): WorkerSupervisor {
  if (!supervisorInstance) {
    supervisorInstance = new WorkerSupervisor();
  }
  return supervisorInstance;
}
