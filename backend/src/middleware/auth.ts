import type { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getDb, parseJsonField, toBool } from '../database/db.ts';
import { constantTimeHashEqual, sha256Hex } from '../security/crypto.ts';
import { appendAuditLog } from '../services/auditService.ts';
import { getPrimaryMerchantId } from '../services/settingsService.ts';

export const SESSION_COOKIE_NAME = 'xorvila_session';

export interface AuthenticatedUser {
  id: string;
  username: string;
  email: string;
  name: string;
  role: 'SUPER_ADMIN' | 'ADMIN' | 'OPERATOR' | 'AUDITOR';
  isPermanent: boolean;
  sessionId: string;
  sessionExpiresAt?: string;
  sessionLastSeenAt?: string;
}

export interface ApiKeyContext {
  id: string;
  name: string;
  merchantId: string;
  scopes: string[];
  keyPrefix: string;
}

export interface XorvilaRequest extends Request {
  adminUser?: AuthenticatedUser;
  apiKeyCtx?: ApiKeyContext;
}

export function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

function isSecureRequest(req: Request): boolean {
  const fwdProto = String(req.headers['x-forwarded-proto'] ?? '').toLowerCase();
  return Boolean(req.secure || fwdProto.split(',').some((p) => p.trim() === 'https'));
}

export function setSessionCookie(req: Request, res: Response, rawToken: string, maxAgeSeconds = 43200): void {
  const isHttps = isSecureRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
    'HttpOnly',
  ];
  if (isHttps) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req: Request, res: Response): void {
  const isHttps = isSecureRequest(req);
  const parts = [`${SESSION_COOKIE_NAME}=`, 'Path=/', 'Max-Age=0', 'HttpOnly'];
  if (isHttps) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function extractSessionToken(req: Request): string | null {
  const cookieToken = req.cookies?.[SESSION_COOKIE_NAME];
  if (typeof cookieToken === 'string' && cookieToken.length > 10) {
    return cookieToken;
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token && !token.startsWith('xrv_')) {
      return token;
    }
  }
  return null;
}

const lastSeenTouchCache = new Map<string, number>();

export async function resolveSessionUser(req: Request): Promise<AuthenticatedUser | null> {
  const rawToken = extractSessionToken(req);
  if (!rawToken) return null;

  const db = getDb();
  const tokenHash = sha256Hex(rawToken);
  const row = await db.queryOne<any>(
    `SELECT s.id AS session_id, s.expires_at, s.revoked_at, s.last_seen_at, s.created_at AS session_created_at,
            u.id AS user_id, u.username, u.email, u.name, u.role, u.is_active, u.is_permanent
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1`,
    [tokenHash]
  );

  if (!row) return null;
  if (row.revoked_at) return null;
  if (!toBool(row.is_active)) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) return null;

  // Sync live session heartbeat timestamp in DB (throttled to every 20s per session)
  const nowMs = Date.now();
  const lastTouch = lastSeenTouchCache.get(row.session_id) ?? 0;
  let lastSeenIso = row.last_seen_at || row.session_created_at;
  if (nowMs - lastTouch >= 20_000) {
    lastSeenIso = new Date(nowMs).toISOString();
    lastSeenTouchCache.set(row.session_id, nowMs);
    db.execute('UPDATE sessions SET last_seen_at = $1 WHERE id = $2', [lastSeenIso, row.session_id]).catch(() => {
      // non-fatal heartbeat update
    });
  }

  return {
    id: row.user_id,
    username: row.username || String(row.email).split('@')[0],
    email: row.email,
    name: row.name,
    role: row.role,
    isPermanent: toBool(row.is_permanent),
    sessionId: row.session_id,
    sessionExpiresAt: row.expires_at,
    sessionLastSeenAt: lastSeenIso,
  };
}

export async function requireAdminAuth(req: XorvilaRequest, res: Response, next: NextFunction) {
  try {
    const user = await resolveSessionUser(req);
    if (!user) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    req.adminUser = user;
    next();
  } catch {
    return res.status(401).json({ success: false, error: 'Invalid session' });
  }
}

export function requireRole(allowedRoles: Array<'SUPER_ADMIN' | 'ADMIN' | 'OPERATOR' | 'AUDITOR'>) {
  return (req: XorvilaRequest, res: Response, next: NextFunction) => {
    if (!req.adminUser) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    if (!allowedRoles.includes(req.adminUser.role)) {
      return res.status(403).json({
        success: false,
        error: `Insufficient permissions: role ${req.adminUser.role} cannot perform this action`,
      });
    }
    next();
  };
}

export function requireCsrfCheck(req: Request, res: Response, next: NextFunction) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase())) {
    return next();
  }
  const requestedWith = req.headers['x-requested-with'];
  if (requestedWith === 'Xorvila-Admin') {
    return next();
  }
  const origin = req.headers.origin;
  const rawForwardedHost = req.headers['x-forwarded-host'];
  const forwardedHost = typeof rawForwardedHost === 'string' ? rawForwardedHost.split(',')[0].trim() : '';
  const host = forwardedHost || (typeof req.headers.host === 'string' ? req.headers.host.trim() : '');
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost === host) {
        return next();
      }
    } catch {
      // fall through to reject
    }
  }
  return res.status(403).json({ success: false, error: 'CSRF validation failed' });
}

export function requireApiKey(requiredScope: string) {
  return async (req: XorvilaRequest, res: Response, next: NextFunction) => {
    try {
      const headerKey =
        (req.headers['x-api-key'] as string) ||
        (req.headers.authorization?.startsWith('Bearer xrv_') ? req.headers.authorization.slice(7).trim() : '');

      if (!headerKey) {
        return res.status(401).json({ success: false, error: 'Missing API key (provide X-API-Key header)' });
      }

      const providedHash = sha256Hex(headerKey);
      const db = getDb();
      const row = await db.queryOne<any>('SELECT * FROM api_keys WHERE key_hash = $1', [providedHash]);

      if (!row || !constantTimeHashEqual(providedHash, row.key_hash)) {
        return res.status(401).json({ success: false, error: 'Invalid API key' });
      }
      if (toBool(row.is_revoked)) {
        return res.status(401).json({ success: false, error: 'API key has been revoked' });
      }
      if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
        return res.status(401).json({ success: false, error: 'API key has expired' });
      }

      const scopes = parseJsonField<string[]>(row.scopes, []);
      if (!scopes.includes(requiredScope)) {
        return res.status(403).json({
          success: false,
          error: `API key lacks required scope "${requiredScope}"`,
        });
      }

      const nowIso = new Date().toISOString();
      await db.execute('UPDATE api_keys SET last_used_at = $1 WHERE id = $2', [nowIso, row.id]);

      const merchantId = row.merchant_id || (await getPrimaryMerchantId());
      await appendAuditLog({
        merchantId,
        category: 'API_REQUESTS',
        severity: 'INFO',
        action: `API_KEY_${req.method}_${req.path}`,
        entityType: 'ApiKey',
        entityId: row.key_prefix,
        ipAddress: getClientIp(req),
        details: { keyName: row.name, scope: requiredScope },
      });

      req.apiKeyCtx = {
        id: row.id,
        name: row.name,
        merchantId,
        scopes,
        keyPrefix: row.key_prefix,
      };
      next();
    } catch {
      return res.status(500).json({ success: false, error: 'API key verification failed' });
    }
  };
}

export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many authentication attempts. Please try again later.' },
});

export const apiV1RateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Rate limit exceeded. Slow down API requests.' },
});
