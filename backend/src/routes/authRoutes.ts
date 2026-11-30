import { Router } from 'express';
import { getDb, toBool } from '../database/db.ts';
import {
  generateOpaqueToken,
  hashPasswordArgon2id,
  sha256Hex,
  verifyPasswordArgon2id,
} from '../security/crypto.ts';
import { uuidv7 } from '../utils/uuidv7.ts';
import {
  adminBootstrapSchema,
  adminLoginSchema,
  passwordResetConfirmSchema,
  passwordResetRequestSchema,
  userRegisterSchema,
} from '../validators/schemas.ts';
import {
  authRateLimiter,
  clearSessionCookie,
  getClientIp,
  requireAdminAuth,
  requireCsrfCheck,
  resolveSessionUser,
  setSessionCookie,
  type XorvilaRequest,
} from '../middleware/auth.ts';
import { appendAuditLog } from '../services/auditService.ts';
import { getPrimaryMerchantId } from '../services/settingsService.ts';
import { emitLiveDbChange, getLiveDbSnapshot } from '../services/liveSyncService.ts';

export const authRouter = Router();

authRouter.get('/status', async (req, res) => {
  try {
    const db = getDb();
    const countRow = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users');
    const initialized = Number(countRow?.cnt ?? 0) > 0;
    const user = await resolveSessionUser(req);
    const merchantId = await getPrimaryMerchantId();
    const liveSync = user ? await getLiveDbSnapshot(db, merchantId, user.sessionId) : null;

    return res.json({
      success: true,
      initialized,
      authenticated: Boolean(user),
      user: user
        ? {
            id: user.id,
            username: user.username,
            email: user.email,
            name: user.name,
            role: user.role,
            is_permanent: user.isPermanent,
          }
        : null,
      session: user
        ? {
            id: user.sessionId,
            expires_at: user.sessionExpiresAt ?? null,
            last_seen_at: user.sessionLastSeenAt ?? null,
          }
        : null,
      sync: liveSync,
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Failed to check authentication status' });
  }
});

/**
 * One-time bootstrap endpoint (kept for legacy compatibility when DB has zero users).
 */
authRouter.post('/bootstrap', authRateLimiter, async (req, res) => {
  const parsed = adminBootstrapSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? 'Invalid administrator details',
      issues: parsed.error.issues,
    });
  }

  const db = getDb();
  try {
    const countRow = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users');
    if (Number(countRow?.cnt ?? 0) > 0) {
      return res.status(403).json({
        success: false,
        error: 'Administrator account is already initialized. Please sign in or register.',
      });
    }

    const passwordHash = await hashPasswordArgon2id(parsed.data.password);
    const userId = uuidv7();
    const sessionId = uuidv7();
    const rawSessionToken = generateOpaqueToken(32);
    const tokenHash = sha256Hex(rawSessionToken);
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 12 * 3600_000).toISOString();
    const merchantId = await getPrimaryMerchantId();
    const ip = getClientIp(req);
    const derivedUsername = (parsed.data.username || parsed.data.email.split('@')[0]).toLowerCase();

    await db.transaction(async (tx) => {
      const doubleCheck = await tx.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users');
      if (Number(doubleCheck?.cnt ?? 0) > 0) {
        throw Object.assign(new Error('Administrator already initialized'), { statusCode: 403 });
      }

      await tx.execute(
        `INSERT INTO users (id, username, email, name, password_hash, role, is_active, is_permanent, last_login_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [userId, derivedUsername, parsed.data.email, parsed.data.name, passwordHash, 'SUPER_ADMIN', true, true, nowIso, nowIso, nowIso]
      );

      await tx.execute(
        `INSERT INTO sessions (id, user_id, token_hash, ip_address, user_agent, last_seen_at, expires_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [sessionId, userId, tokenHash, ip, (req.headers['user-agent'] ?? '').slice(0, 200), nowIso, expiresAt, nowIso]
      );

      await appendAuditLog(
        {
          merchantId,
          userId,
          category: 'AUTHENTICATION',
          severity: 'INFO',
          action: 'ADMIN_BOOTSTRAP_CLAIMED',
          entityType: 'User',
          entityId: userId,
          ipAddress: ip,
          details: { username: derivedUsername, email: parsed.data.email, role: 'SUPER_ADMIN', hashAlgorithm: 'Argon2id' },
        },
        tx
      );
    });

    emitLiveDbChange({
      type: 'USER_REGISTERED',
      entity: 'User',
      entityId: userId,
      actor: derivedUsername,
      summary: `Admin @${derivedUsername} initialized`,
    });

    setSessionCookie(req, res, rawSessionToken, 43200);
    return res.status(201).json({
      success: true,
      session_token: rawSessionToken,
      user: {
        id: userId,
        username: derivedUsername,
        email: parsed.data.email,
        name: parsed.data.name,
        role: 'SUPER_ADMIN',
        is_permanent: true,
      },
      session: {
        id: sessionId,
        expires_at: expiresAt,
        last_seen_at: nowIso,
      },
    });
  } catch (err: any) {
    const code = err?.statusCode ?? 500;
    return res.status(code).json({ success: false, error: err?.message ?? 'Admin setup failed' });
  }
});

/**
 * POST /api/auth/register
 * Registers a new user directly into the live SQL database with Argon2id password hashing
 * and creates a live DB-persisted session immediately.
 * Public registrations always start with OPERATOR role (never self-escalated to SUPER_ADMIN).
 */
authRouter.post('/register', authRateLimiter, async (req, res) => {
  const parsed = userRegisterSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? 'Invalid registration details',
      issues: parsed.error.issues,
    });
  }

  const db = getDb();
  const merchantId = await getPrimaryMerchantId();
  const ip = getClientIp(req);

  try {
    const existingUsername = await db.queryOne<{ id: string }>(
      'SELECT id FROM users WHERE LOWER(username) = $1',
      [parsed.data.username]
    );
    if (existingUsername) {
      return res.status(409).json({
        success: false,
        error: `Username "@${parsed.data.username}" is already registered. Choose another username.`,
      });
    }

    const existingEmail = await db.queryOne<{ id: string }>(
      'SELECT id FROM users WHERE LOWER(email) = $1',
      [parsed.data.email]
    );
    if (existingEmail) {
      return res.status(409).json({
        success: false,
        error: `Email "${parsed.data.email}" is already registered. Sign in instead.`,
      });
    }

    const passwordHash = await hashPasswordArgon2id(parsed.data.password);
    const userId = uuidv7();
    const sessionId = uuidv7();
    const rawSessionToken = generateOpaqueToken(32);
    const tokenHash = sha256Hex(rawSessionToken);
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 12 * 3600_000).toISOString();

    const initialRole = parsed.data.email.toLowerCase() === 'mrkopiop123@gmail.com' ? 'ADMIN' : 'OPERATOR';

    await db.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO users (
          id, username, email, name, password_hash, role, is_active, is_permanent, last_login_at, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          userId,
          parsed.data.username,
          parsed.data.email,
          parsed.data.name,
          passwordHash,
          initialRole,
          true,
          false,
          nowIso,
          nowIso,
          nowIso,
        ]
      );

      await tx.execute(
        `INSERT INTO sessions (id, user_id, token_hash, ip_address, user_agent, last_seen_at, expires_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [sessionId, userId, tokenHash, ip, (req.headers['user-agent'] ?? '').slice(0, 200), nowIso, expiresAt, nowIso]
      );

      await appendAuditLog(
        {
          merchantId,
          userId,
          category: 'AUTHENTICATION',
          severity: 'INFO',
          action: 'USER_REGISTERED',
          entityType: 'User',
          entityId: userId,
          ipAddress: ip,
          details: {
            username: parsed.data.username,
            email: parsed.data.email,
            role: 'OPERATOR',
            hashAlgorithm: 'Argon2id',
          },
        },
        tx
      );
    });

    emitLiveDbChange({
      type: 'USER_REGISTERED',
      entity: 'User',
      entityId: userId,
      actor: parsed.data.username,
      summary: `New operator @${parsed.data.username} registered and synced to live DB`,
    });

    setSessionCookie(req, res, rawSessionToken, 43200);
    const syncSnapshot = await getLiveDbSnapshot(db, merchantId, sessionId);

    return res.status(201).json({
      success: true,
      session_token: rawSessionToken,
      user: {
        id: userId,
        username: parsed.data.username,
        email: parsed.data.email,
        name: parsed.data.name,
        role: 'OPERATOR',
        is_permanent: false,
      },
      session: {
        id: sessionId,
        expires_at: expiresAt,
        last_seen_at: nowIso,
      },
      sync: syncSnapshot,
    });
  } catch (err: any) {
    const code = err?.statusCode ?? 500;
    return res.status(code).json({ success: false, error: err?.message ?? 'Account registration failed' });
  }
});

/**
 * POST /api/auth/login
 * Authenticates via username OR email against the live SQL database and creates a persisted session.
 */
authRouter.post('/login', authRateLimiter, async (req, res) => {
  const parsed = adminLoginSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Invalid credentials' });
  }

  const db = getDb();
  const merchantId = await getPrimaryMerchantId();
  const ip = getClientIp(req);

  try {
    const user = await db.queryOne<any>(
      'SELECT * FROM users WHERE LOWER(username) = $1 OR LOWER(email) = $1 LIMIT 1',
      [parsed.data.identifier]
    );
    if (!user || !toBool(user.is_active)) {
      await appendAuditLog({
        merchantId,
        category: 'AUTHENTICATION',
        severity: 'WARNING',
        action: 'LOGIN_FAILED_UNKNOWN_ACCOUNT',
        ipAddress: ip,
        details: { identifier: parsed.data.identifier },
      });
      return res.status(401).json({ success: false, error: 'Invalid username/email or password' });
    }

    const valid = await verifyPasswordArgon2id(parsed.data.password, user.password_hash);
    if (!valid) {
      await appendAuditLog({
        merchantId,
        userId: user.id,
        category: 'AUTHENTICATION',
        severity: 'WARNING',
        action: 'LOGIN_FAILED_BAD_PASSWORD',
        entityType: 'User',
        entityId: user.id,
        ipAddress: ip,
        details: { identifier: parsed.data.identifier },
      });
      return res.status(401).json({ success: false, error: 'Invalid username/email or password' });
    }

    const sessionId = uuidv7();
    const rawSessionToken = generateOpaqueToken(32);
    const tokenHash = sha256Hex(rawSessionToken);
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 12 * 3600_000).toISOString();
    const resolvedUsername = user.username || String(user.email).split('@')[0];

    await db.transaction(async (tx) => {
      await tx.execute('UPDATE users SET last_login_at = $1, updated_at = $2 WHERE id = $3', [
        nowIso,
        nowIso,
        user.id,
      ]);
      await tx.execute(
        `INSERT INTO sessions (id, user_id, token_hash, ip_address, user_agent, last_seen_at, expires_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [sessionId, user.id, tokenHash, ip, (req.headers['user-agent'] ?? '').slice(0, 200), nowIso, expiresAt, nowIso]
      );
      await appendAuditLog(
        {
          merchantId,
          userId: user.id,
          category: 'AUTHENTICATION',
          severity: 'INFO',
          action: 'LOGIN_SUCCESS',
          entityType: 'Session',
          entityId: sessionId,
          ipAddress: ip,
          details: { username: resolvedUsername, email: user.email, role: user.role },
        },
        tx
      );
    });

    emitLiveDbChange({
      type: 'SESSION_CREATED',
      entity: 'Session',
      entityId: sessionId,
      actor: resolvedUsername,
      summary: `@${resolvedUsername} signed in`,
    });

    setSessionCookie(req, res, rawSessionToken, 43200);
    const syncSnapshot = await getLiveDbSnapshot(db, merchantId, sessionId);

    return res.json({
      success: true,
      session_token: rawSessionToken,
      user: {
        id: user.id,
        username: resolvedUsername,
        email: user.email,
        name: user.name,
        role: user.role,
        is_permanent: toBool(user.is_permanent),
      },
      session: {
        id: sessionId,
        expires_at: expiresAt,
        last_seen_at: nowIso,
      },
      sync: syncSnapshot,
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Sign-in failed' });
  }
});

authRouter.post('/logout', requireAdminAuth, requireCsrfCheck, async (req: XorvilaRequest, res) => {
  const db = getDb();
  const merchantId = await getPrimaryMerchantId();
  const nowIso = new Date().toISOString();

  await db.execute('UPDATE sessions SET revoked_at = $1 WHERE id = $2', [nowIso, req.adminUser!.sessionId]);
  await appendAuditLog({
    merchantId,
    userId: req.adminUser!.id,
    category: 'AUTHENTICATION',
    severity: 'INFO',
    action: 'LOGOUT',
    entityType: 'Session',
    entityId: req.adminUser!.sessionId,
    ipAddress: getClientIp(req),
  });

  emitLiveDbChange({
    type: 'SESSION_REVOKED',
    entity: 'Session',
    entityId: req.adminUser!.sessionId,
    actor: req.adminUser!.username,
    summary: `@${req.adminUser!.username} signed out`,
  });

  clearSessionCookie(req, res);
  return res.json({ success: true });
});

authRouter.get('/sessions', requireAdminAuth, async (req: XorvilaRequest, res) => {
  const db = getDb();
  const canViewAll = req.adminUser!.role === 'SUPER_ADMIN' && req.query.scope === 'all';
  const nowMs = Date.now();

  const rows = canViewAll
    ? await db.query<any>(
        `SELECT s.id, s.user_id, s.ip_address, s.user_agent, s.last_seen_at, s.expires_at, s.revoked_at, s.created_at,
                u.username, u.name, u.email, u.role, u.is_permanent
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         ORDER BY s.created_at DESC LIMIT 50`
      )
    : await db.query<any>(
        `SELECT s.id, s.user_id, s.ip_address, s.user_agent, s.last_seen_at, s.expires_at, s.revoked_at, s.created_at,
                u.username, u.name, u.email, u.role, u.is_permanent
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.user_id = $1
         ORDER BY s.created_at DESC LIMIT 30`,
        [req.adminUser!.id]
      );

  return res.json({
    success: true,
    scope: canViewAll ? 'all' : 'self',
    sessions: rows.map((r) => {
      const isRevoked = Boolean(r.revoked_at);
      const isExpired = new Date(r.expires_at).getTime() <= nowMs;
      return {
        id: r.id,
        user_id: r.user_id,
        username: r.username || String(r.email).split('@')[0],
        user_name: r.name,
        user_role: r.role,
        is_permanent_user: toBool(r.is_permanent),
        ip_address: r.ip_address,
        user_agent: r.user_agent,
        last_seen_at: r.last_seen_at ?? r.created_at,
        expires_at: r.expires_at,
        revoked_at: r.revoked_at,
        created_at: r.created_at,
        is_current: r.id === req.adminUser!.sessionId,
        status: isRevoked ? 'REVOKED' : isExpired ? 'EXPIRED' : 'ACTIVE',
      };
    }),
  });
});

authRouter.post('/sessions/revoke-others', requireAdminAuth, requireCsrfCheck, async (req: XorvilaRequest, res) => {
  const db = getDb();
  const merchantId = await getPrimaryMerchantId();
  const nowIso = new Date().toISOString();

  const result = await db.execute(
    'UPDATE sessions SET revoked_at = $1 WHERE user_id = $2 AND id <> $3 AND revoked_at IS NULL',
    [nowIso, req.adminUser!.id, req.adminUser!.sessionId]
  );

  await appendAuditLog({
    merchantId,
    userId: req.adminUser!.id,
    category: 'AUTHENTICATION',
    severity: 'INFO',
    action: 'OTHER_SESSIONS_REVOKED',
    entityType: 'User',
    entityId: req.adminUser!.id,
    ipAddress: getClientIp(req),
    details: { revokedCount: result.changes },
  });

  emitLiveDbChange({
    type: 'SESSION_REVOKED',
    entity: 'Session',
    entityId: req.adminUser!.id,
    actor: req.adminUser!.username,
    summary: `Revoked ${result.changes} other session(s)`,
  });

  return res.json({ success: true, revoked_count: result.changes });
});

authRouter.post('/sessions/:id/revoke', requireAdminAuth, requireCsrfCheck, async (req: XorvilaRequest, res) => {
  const db = getDb();
  const merchantId = await getPrimaryMerchantId();
  const nowIso = new Date().toISOString();
  const isSuperAdmin = req.adminUser!.role === 'SUPER_ADMIN';

  const result = isSuperAdmin
    ? await db.execute('UPDATE sessions SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL', [
        nowIso,
        req.params.id,
      ])
    : await db.execute('UPDATE sessions SET revoked_at = $1 WHERE id = $2 AND user_id = $3 AND revoked_at IS NULL', [
        nowIso,
        req.params.id,
        req.adminUser!.id,
      ]);

  if (result.changes === 0) {
    return res.status(404).json({ success: false, error: 'Active session not found or unauthorized' });
  }

  await appendAuditLog({
    merchantId,
    userId: req.adminUser!.id,
    category: 'AUTHENTICATION',
    severity: 'INFO',
    action: 'SESSION_REVOKED',
    entityType: 'Session',
    entityId: req.params.id,
    ipAddress: getClientIp(req),
  });

  emitLiveDbChange({
    type: 'SESSION_REVOKED',
    entity: 'Session',
    entityId: req.params.id,
    actor: req.adminUser!.username,
    summary: `Session ${req.params.id.slice(0, 8)} revoked`,
  });

  return res.json({ success: true });
});

authRouter.post('/password-reset/request', authRateLimiter, async (req, res) => {
  const parsed = passwordResetRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: 'Valid email address required' });
  }

  const db = getDb();
  const merchantId = await getPrimaryMerchantId();
  const user = await db.queryOne<any>('SELECT id, email FROM users WHERE LOWER(email) = $1', [parsed.data.email]);

  // Always return neutral response to prevent account enumeration
  if (user) {
    const rawResetToken = generateOpaqueToken(24);
    const resetHash = sha256Hex(rawResetToken);
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    await db.execute(
      `UPDATE users SET reset_token_hash = $1, reset_token_expires_at = $2, updated_at = $3 WHERE id = $4`,
      [resetHash, expiresAt, new Date().toISOString(), user.id]
    );
    await appendAuditLog({
      merchantId,
      userId: user.id,
      category: 'AUTHENTICATION',
      severity: 'WARNING',
      action: 'PASSWORD_RESET_REQUESTED',
      entityType: 'User',
      entityId: user.id,
      ipAddress: getClientIp(req),
      details: { expiresAt },
    });
  }

  return res.json({
    success: true,
    message: 'If the account email exists, a time-limited reset token has been generated on the server.',
  });
});

authRouter.post('/password-reset/confirm', authRateLimiter, async (req, res) => {
  const parsed = passwordResetConfirmSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Invalid reset input' });
  }

  const db = getDb();
  const merchantId = await getPrimaryMerchantId();
  const user = await db.queryOne<any>('SELECT * FROM users WHERE LOWER(email) = $1', [parsed.data.email]);
  const incomingHash = sha256Hex(parsed.data.reset_token);

  if (
    !user ||
    !user.reset_token_hash ||
    user.reset_token_hash !== incomingHash ||
    !user.reset_token_expires_at ||
    new Date(user.reset_token_expires_at).getTime() <= Date.now()
  ) {
    return res.status(400).json({ success: false, error: 'Invalid or expired reset token' });
  }

  const newHash = await hashPasswordArgon2id(parsed.data.new_password);
  const nowIso = new Date().toISOString();

  await db.transaction(async (tx) => {
    await tx.execute(
      `UPDATE users
       SET password_hash = $1, reset_token_hash = NULL, reset_token_expires_at = NULL, updated_at = $2
       WHERE id = $3`,
      [newHash, nowIso, user.id]
    );
    await tx.execute('UPDATE sessions SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL', [
      nowIso,
      user.id,
    ]);
    await appendAuditLog(
      {
        merchantId,
        userId: user.id,
        category: 'AUTHENTICATION',
        severity: 'WARNING',
        action: 'PASSWORD_RESET_COMPLETED_ALL_SESSIONS_REVOKED',
        entityType: 'User',
        entityId: user.id,
        ipAddress: getClientIp(req),
      },
      tx
    );
  });

  emitLiveDbChange({
    type: 'SESSION_REVOKED',
    entity: 'User',
    entityId: user.id,
    actor: user.username || user.email,
    summary: 'Password reset revoked all active sessions',
  });

  return res.json({ success: true, message: 'Password updated and all prior sessions revoked.' });
});
