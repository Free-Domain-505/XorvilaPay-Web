import { ImapFlow } from 'imapflow';
import { getDb } from '../database/db.ts';
import { getDecryptedImapConfig, getPrimaryMerchantId } from './settingsService.ts';
import { ingestEmailObservation } from './paymentService.ts';
import { appendAuditLog } from './auditService.ts';
import { logStructured } from '../utils/logger.ts';

export interface ImapTestResult {
  connected: boolean;
  configured: boolean;
  readOnlyVerified: boolean;
  folder: string;
  messageCount?: number;
  latencyMs: number;
  error?: string;
}

export interface RealtimeImapWatcherStatus {
  mode: 'IMAP_IDLE_PUSH' | 'STANDBY';
  state: 'LISTENING' | 'CONNECTING' | 'RECONNECTING' | 'DISCONNECTED' | 'UNCONFIGURED' | 'NEEDS_PASSWORD_REENTRY' | 'ERROR';
  host: string | null;
  folder: string | null;
  connectedSince: string | null;
  lastPushAt: string | null;
  pushEventsReceived: number;
  lastError: string | null;
}

/**
 * SSRF protection for merchant-supplied IMAP hosts:
 * blocks localhost, loopback, link-local, RFC1918 private IPs, and cloud metadata endpoints.
 */
export function validateSafeImapHost(hostname: string): { valid: boolean; reason?: string } {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host.length > 253) {
    return { valid: false, reason: 'Invalid IMAP hostname' };
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80')
  ) {
    return { valid: false, reason: 'Private, loopback, or metadata IMAP hosts are blocked for security' };
  }
  const match172 = host.match(/^172\.(\d{1,3})\./);
  if (match172) {
    const secondOctet = Number(match172[1]);
    if (secondOctet >= 16 && secondOctet <= 31) {
      return { valid: false, reason: 'Private RFC1918 IMAP hosts are blocked for security' };
    }
  }
  if (!/^[a-z0-9.-]+$/.test(host) || !host.includes('.')) {
    return { valid: false, reason: 'IMAP hostname must be a valid public domain name' };
  }
  return { valid: true };
}

/**
 * Tests read-only IMAP connectivity against the merchant's configured mailbox.
 * Never modifies, flags, or deletes any message.
 */
export async function testImapConnection(merchantId?: string): Promise<ImapTestResult> {
  const started = Date.now();
  const mId = merchantId ?? (await getPrimaryMerchantId());
  const cfg = await getDecryptedImapConfig(mId);

  if (!cfg.hostname || !cfg.username || !cfg.password) {
    return {
      connected: false,
      configured: false,
      readOnlyVerified: false,
      folder: cfg.folder,
      latencyMs: Date.now() - started,
      error: 'IMAP hostname, username, and encrypted App Password must be configured.',
    };
  }

  const hostCheck = validateSafeImapHost(cfg.hostname);
  if (!hostCheck.valid) {
    return {
      connected: false,
      configured: true,
      readOnlyVerified: false,
      folder: cfg.folder,
      latencyMs: Date.now() - started,
      error: hostCheck.reason,
    };
  }

  const client = new ImapFlow({
    host: cfg.hostname,
    port: cfg.port,
    secure: cfg.encryptionMode === 'TLS',
    auth: {
      user: cfg.username,
      pass: cfg.password,
    },
    logger: false,
    connectionTimeout: 12_000,
    greetingTimeout: 12_000,
  });

  try {
    await client.connect();
    const mailbox = await client.mailboxOpen(cfg.folder, { readOnly: true });
    const messageCount = typeof mailbox.exists === 'number' ? mailbox.exists : 0;
    await client.logout();

    const nowIso = new Date().toISOString();
    await getDb().execute(
      `UPDATE email_observer_state
       SET status = 'CONNECTED_READ_ONLY', last_success_at = $1, last_error = NULL, updated_at = $2
       WHERE merchant_id = $3`,
      [nowIso, nowIso, mId]
    );

    return {
      connected: true,
      configured: true,
      readOnlyVerified: true,
      folder: cfg.folder,
      messageCount,
      latencyMs: Date.now() - started,
    };
  } catch (err: any) {
    const errMsg = err?.responseText || err?.message || 'IMAP connection failed';
    const nowIso = new Date().toISOString();
    await getDb().execute(
      `UPDATE email_observer_state
       SET status = 'CONNECTION_ERROR',
           last_error = $1,
           connection_failures_count = connection_failures_count + 1,
           updated_at = $2
       WHERE merchant_id = $3`,
      [errMsg, nowIso, mId]
    );
    await appendAuditLog({
      merchantId: mId,
      category: 'EMAIL_OBSERVER',
      severity: 'ERROR',
      action: 'IMAP_CONNECTION_TEST_FAILED',
      details: { host: cfg.hostname, port: cfg.port, error: errMsg },
    });
    return {
      connected: false,
      configured: true,
      readOnlyVerified: false,
      folder: cfg.folder,
      latencyMs: Date.now() - started,
      error: errMsg,
    };
  }
}

let pollInFlight = false;

/**
 * Polls the configured FamApp / FamPay mailbox strictly in read-only mode (`readOnly: true`).
 * On first sync (lastUid === 0), searches allowlisted senders and inspects the latest 15 matching
 * messages so real Gmail inboxes immediately pick up recent FamApp payment alerts instead of old emails.
 */
export async function pollAuthorizedMailbox(merchantId?: string): Promise<{
  polled: boolean;
  processed: number;
  skipped: number;
  error?: string;
}> {
  if (pollInFlight) {
    return { polled: true, processed: 0, skipped: 0 };
  }
  pollInFlight = true;

  try {
    const db = getDb();
    const mId = merchantId ?? (await getPrimaryMerchantId());
    const cfg = await getDecryptedImapConfig(mId);

    if (!cfg.hostname || !cfg.username || !cfg.password) {
      return { polled: false, processed: 0, skipped: 0 };
    }

    const hostCheck = validateSafeImapHost(cfg.hostname);
    if (!hostCheck.valid) {
      return { polled: false, processed: 0, skipped: 0, error: hostCheck.reason };
    }

    const state = await db.queryOne<any>('SELECT * FROM email_observer_state WHERE merchant_id = $1', [mId]);
    const lastUid = Number(state?.last_uid_processed ?? 0);

    const client = new ImapFlow({
      host: cfg.hostname,
      port: cfg.port,
      secure: cfg.encryptionMode === 'TLS',
      auth: {
        user: cfg.username,
        pass: cfg.password,
      },
      logger: false,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
    });

    let processed = 0;
    let skipped = 0;
    let maxUid = lastUid;

    try {
      await client.connect();
      const mailbox = await client.mailboxOpen(cfg.folder, { readOnly: true });
      const mailboxTopUid =
        typeof mailbox.uidNext === 'number' && mailbox.uidNext > 1 ? mailbox.uidNext - 1 : lastUid;

      let targetUids: number[] = [];

      if (lastUid > 0) {
        // Fetch any genuinely new UIDs arrived after lastUid
        if (mailboxTopUid > lastUid) {
          for await (const msg of client.fetch(
            `${lastUid + 1}:*`,
            { uid: true, envelope: true, source: true },
            { uid: true }
          )) {
            if (msg.uid <= lastUid) continue;
            maxUid = Math.max(maxUid, msg.uid);
            const outcome = await processImapMessage(msg, mId);
            if (outcome === 'accepted') processed += 1;
            else skipped += 1;
          }
        }
      } else {
        // Initial sync: search allowlisted senders (e.g. no-reply@famapp.in) and inspect latest 15 messages
        const uidSet = new Set<number>();
        for (const sender of cfg.allowedSenders) {
          try {
            const found = await client.search({ from: sender }, { uid: true });
            if (Array.isArray(found)) {
              for (const uid of found) uidSet.add(uid);
            }
          } catch {
            // continue with remaining senders
          }
        }

        targetUids = Array.from(uidSet)
          .sort((a, b) => a - b)
          .slice(-15);

        if (targetUids.length > 0) {
          for await (const msg of client.fetch(
            targetUids,
            { uid: true, envelope: true, source: true },
            { uid: true }
          )) {
            maxUid = Math.max(maxUid, msg.uid);
            const outcome = await processImapMessage(msg, mId);
            if (outcome === 'accepted') processed += 1;
            else skipped += 1;
          }
        }

        // Advance watermark to current top UID so subsequent polls only read newly arriving emails
        maxUid = Math.max(maxUid, mailboxTopUid);
      }

      await client.logout();

      const nowIso = new Date().toISOString();
      await db.execute(
        `UPDATE email_observer_state
         SET status = $1, last_uid_processed = $2, last_poll_at = $3,
             last_success_at = $4, last_error = NULL, updated_at = $5
         WHERE merchant_id = $6`,
        [
          watcherState.state === 'LISTENING' ? 'LIVE_IDLE_LISTENING' : 'POLLING_OK',
          maxUid,
          nowIso,
          nowIso,
          nowIso,
          mId,
        ]
      );

      return { polled: true, processed, skipped };
    } catch (err: any) {
      const errMsg = err?.responseText || err?.message || 'IMAP poll error';
      logStructured('error', 'email-observer', 'IMAP poll failed', { error: errMsg });
      const nowIso = new Date().toISOString();
      await db.execute(
        `UPDATE email_observer_state
         SET status = 'POLL_ERROR',
             last_poll_at = $1,
             last_error = $2,
             connection_failures_count = connection_failures_count + 1,
             updated_at = $3
         WHERE merchant_id = $4`,
        [nowIso, errMsg, nowIso, mId]
      );
      await appendAuditLog({
        merchantId: mId,
        category: 'WORKER_ERRORS',
        severity: 'ERROR',
        action: 'EMAIL_OBSERVER_POLL_ERROR',
        details: { error: errMsg },
      });
      return { polled: false, processed, skipped, error: errMsg };
    }
  } finally {
    pollInFlight = false;
  }
}

async function processImapMessage(msg: any, merchantId: string): Promise<'accepted' | 'skipped'> {
  const fromAddr = msg.envelope?.from?.[0]?.address ?? '';
  const subject = msg.envelope?.subject ?? '';
  const messageId = msg.envelope?.messageId || `imap-uid-${msg.uid}`;
  // Read up to 128 KB so full multipart/MIME Gmail bodies are decoded accurately without header truncation
  const rawText = msg.source ? msg.source.toString('utf8').slice(0, 131072) : '';

  const res = await ingestEmailObservation(
    {
      messageId,
      from: fromAddr,
      subject,
      body: rawText,
      date: msg.envelope?.date ?? new Date(),
    },
    { merchantId }
  );
  return res.accepted ? 'accepted' : 'skipped';
}

/**
 * Targeted read-only deep scan over the last N hours (`lookbackHours`, 1–168h) across
 * allowlisted senders (`no-reply@famapp.in`, etc.). Strictly `readOnly: true`, deduplicated by Message-ID.
 */
export async function deepScanAuthorizedMailbox(options?: {
  merchantId?: string;
  lookbackHours?: number;
}): Promise<{
  scanned: boolean;
  lookbackHours: number;
  messagesInspected: number;
  processed: number;
  skipped: number;
  error?: string;
}> {
  const lookbackHours = Math.max(1, Math.min(168, Number(options?.lookbackHours ?? 24)));
  const mId = options?.merchantId ?? (await getPrimaryMerchantId());
  const cfg = await getDecryptedImapConfig(mId);

  if (!cfg.hostname || !cfg.username || !cfg.password) {
    return {
      scanned: false,
      lookbackHours,
      messagesInspected: 0,
      processed: 0,
      skipped: 0,
      error: 'IMAP credentials are not active. Enter your Gmail address and App Password in Quick Connect.',
    };
  }

  const hostCheck = validateSafeImapHost(cfg.hostname);
  if (!hostCheck.valid) {
    return {
      scanned: false,
      lookbackHours,
      messagesInspected: 0,
      processed: 0,
      skipped: 0,
      error: hostCheck.reason,
    };
  }

  const client = new ImapFlow({
    host: cfg.hostname,
    port: cfg.port,
    secure: cfg.encryptionMode === 'TLS',
    auth: {
      user: cfg.username,
      pass: cfg.password,
    },
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
  });

  let processed = 0;
  let skipped = 0;
  let messagesInspected = 0;

  try {
    await client.connect();
    await client.mailboxOpen(cfg.folder, { readOnly: true });

    const sinceDate = new Date(Date.now() - lookbackHours * 3600_000);
    const uidSet = new Set<number>();

    for (const sender of cfg.allowedSenders) {
      try {
        const found = await client.search({ from: sender, since: sinceDate }, { uid: true });
        if (Array.isArray(found)) {
          for (const uid of found) uidSet.add(uid);
        }
      } catch {
        // continue remaining senders
      }
    }

    const targetUids = Array.from(uidSet)
      .sort((a, b) => a - b)
      .slice(-40);

    if (targetUids.length > 0) {
      for await (const msg of client.fetch(
        targetUids,
        { uid: true, envelope: true, source: true },
        { uid: true }
      )) {
        messagesInspected += 1;
        const outcome = await processImapMessage(msg, mId);
        if (outcome === 'accepted') processed += 1;
        else skipped += 1;
      }
    }

    await client.logout();

    const nowIso = new Date().toISOString();
    await getDb().execute(
      `UPDATE email_observer_state
       SET last_poll_at = $1, last_success_at = $2, last_error = NULL, updated_at = $3
       WHERE merchant_id = $4`,
      [nowIso, nowIso, nowIso, mId]
    );

    return {
      scanned: true,
      lookbackHours,
      messagesInspected,
      processed,
      skipped,
    };
  } catch (err: any) {
    const errMsg = err?.responseText || err?.message || 'Deep scan failed';
    logStructured('error', 'email-observer', 'IMAP deep scan failed', { error: errMsg, lookbackHours });
    return {
      scanned: false,
      lookbackHours,
      messagesInspected,
      processed,
      skipped,
      error: errMsg,
    };
  }
}

/* ============================================================================
 * Real-Time Read-Only IMAP IDLE Push Listener
 * Detects incoming Gmail notifications from no-reply@famapp.in within 1–3s
 * whenever a payer sends money via ANY UPI app.
 * ============================================================================ */

let idleClient: ImapFlow | null = null;
let idleStopping = false;
let idleReconnectTimer: NodeJS.Timeout | null = null;
let idleDebounceTimer: NodeJS.Timeout | null = null;
let idleReconnectAttempt = 0;

const watcherState: RealtimeImapWatcherStatus = {
  mode: 'STANDBY',
  state: 'UNCONFIGURED',
  host: null,
  folder: null,
  connectedSince: null,
  lastPushAt: null,
  pushEventsReceived: 0,
  lastError: null,
};

export function getRealtimeWatcherStatus(): RealtimeImapWatcherStatus {
  return { ...watcherState };
}

function scheduleReconnect(): void {
  if (idleStopping || idleReconnectTimer) return;
  idleReconnectAttempt = Math.min(idleReconnectAttempt + 1, 6);
  const delayMs = Math.min(5000 * 2 ** (idleReconnectAttempt - 1), 60_000);
  watcherState.state = 'RECONNECTING';
  idleReconnectTimer = setTimeout(() => {
    idleReconnectTimer = null;
    if (!idleStopping) {
      void startRealtimeImapWatcher();
    }
  }, delayMs);
}

export async function startRealtimeImapWatcher(): Promise<void> {
  idleStopping = false;
  if (idleReconnectTimer) {
    clearTimeout(idleReconnectTimer);
    idleReconnectTimer = null;
  }
  if (idleClient) return;

  try {
    const mId = await getPrimaryMerchantId();
    const cfg = await getDecryptedImapConfig(mId);

    if (!cfg.hostname || !cfg.username || !cfg.password) {
      const db = getDb();
      const pwdRow = await db.queryOne<{ value_encrypted: string | null }>(
        `SELECT value_encrypted FROM merchant_settings
         WHERE merchant_id = $1 AND category = 'email' AND setting_key = 'imap_password'`,
        [mId]
      );
      const needsReentry = Boolean(cfg.username && pwdRow?.value_encrypted && !cfg.password);
      watcherState.mode = 'STANDBY';
      watcherState.state = needsReentry ? 'NEEDS_PASSWORD_REENTRY' : 'UNCONFIGURED';
      watcherState.host = cfg.hostname || null;
      watcherState.folder = cfg.folder || null;
      watcherState.lastError = needsReentry
        ? 'Encryption key rotated before persistence was enabled; re-enter App Password once to activate live IDLE push.'
        : null;
      await db.execute(
        `UPDATE email_observer_state SET status = $1, updated_at = $2 WHERE merchant_id = $3`,
        [needsReentry ? 'NEEDS_PASSWORD_REENTRY' : 'STANDBY_IMAP_NOT_CONFIGURED', new Date().toISOString(), mId]
      );
      return;
    }

    const hostCheck = validateSafeImapHost(cfg.hostname);
    if (!hostCheck.valid) {
      watcherState.mode = 'STANDBY';
      watcherState.state = 'ERROR';
      watcherState.lastError = hostCheck.reason ?? 'Blocked IMAP host';
      return;
    }

    watcherState.mode = 'IMAP_IDLE_PUSH';
    watcherState.state = 'CONNECTING';
    watcherState.host = cfg.hostname;
    watcherState.folder = cfg.folder;
    watcherState.lastError = null;

    const client = new ImapFlow({
      host: cfg.hostname,
      port: cfg.port,
      secure: cfg.encryptionMode === 'TLS',
      auth: {
        user: cfg.username,
        pass: cfg.password,
      },
      logger: false,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
    });

    idleClient = client;

    client.on('error', (err: any) => {
      watcherState.lastError = err?.message ?? 'IMAP IDLE stream error';
      logStructured('warn', 'imap-idle', 'IMAP IDLE error', { error: watcherState.lastError });
    });

    client.on('close', () => {
      if (idleClient === client) {
        idleClient = null;
      }
      watcherState.connectedSince = null;
      if (!idleStopping) {
        scheduleReconnect();
      } else {
        watcherState.state = 'DISCONNECTED';
      }
    });

    // Trigger instant mailbox poll whenever Gmail pushes an EXISTS event (new incoming email!)
    client.on('exists', (data: { count: number; prevCount: number }) => {
      if (data.count <= data.prevCount) return;
      watcherState.pushEventsReceived += 1;
      watcherState.lastPushAt = new Date().toISOString();
      if (idleDebounceTimer) clearTimeout(idleDebounceTimer);
      idleDebounceTimer = setTimeout(() => {
        idleDebounceTimer = null;
        void pollAuthorizedMailbox(mId);
      }, 650);
    });

    await client.connect();
    await client.mailboxOpen(cfg.folder, { readOnly: true });

    idleReconnectAttempt = 0;
    watcherState.state = 'LISTENING';
    watcherState.connectedSince = new Date().toISOString();
    watcherState.lastError = null;

    const nowIso = new Date().toISOString();
    await getDb().execute(
      `UPDATE email_observer_state
       SET status = 'LIVE_IDLE_LISTENING', last_success_at = $1, last_error = NULL, updated_at = $2
       WHERE merchant_id = $3`,
      [nowIso, nowIso, mId]
    );

    logStructured('info', 'imap-idle', 'Real-time read-only IMAP IDLE listener active', {
      host: cfg.hostname,
      folder: cfg.folder,
    });
  } catch (err: any) {
    const errMsg = err?.responseText || err?.message || 'Unable to start IMAP IDLE listener';
    watcherState.state = 'ERROR';
    watcherState.lastError = errMsg;
    if (idleClient) {
      try {
        idleClient.close();
      } catch {
        // ignore
      }
      idleClient = null;
    }
    logStructured('warn', 'imap-idle', 'Failed to connect IMAP IDLE watcher', { error: errMsg });
    try {
      const mId = await getPrimaryMerchantId();
      await getDb().execute(
        `UPDATE email_observer_state
         SET connection_failures_count = connection_failures_count + 1, last_error = $1, updated_at = $2
         WHERE merchant_id = $3`,
        [errMsg, new Date().toISOString(), mId]
      );
    } catch {
      // non-fatal
    }
    if (!idleStopping) {
      scheduleReconnect();
    }
  }
}

export async function stopRealtimeImapWatcher(): Promise<void> {
  idleStopping = true;
  if (idleReconnectTimer) {
    clearTimeout(idleReconnectTimer);
    idleReconnectTimer = null;
  }
  if (idleDebounceTimer) {
    clearTimeout(idleDebounceTimer);
    idleDebounceTimer = null;
  }
  const client = idleClient;
  idleClient = null;
  watcherState.connectedSince = null;
  watcherState.state = 'DISCONNECTED';
  if (client) {
    try {
      await client.logout();
    } catch {
      try {
        client.close();
      } catch {
        // ignore
      }
    }
  }
}

export async function restartRealtimeImapWatcher(): Promise<void> {
  await stopRealtimeImapWatcher();
  idleReconnectAttempt = 0;
  await startRealtimeImapWatcher();
}
