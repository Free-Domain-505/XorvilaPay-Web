/**
 * Xorvila Pay Frontend API Client.
 * Sends HttpOnly session cookies via credentials: 'include' AND persists the server-validated
 * opaque session handle across page reloads so cross-site preview iframes (which often block
 * third-party cookies on reload) stay authenticated and live-synced against the SQL database.
 */

const SESSION_STORAGE_KEY = 'xorvila_session_handle_v1';

function readPersistedSessionToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const localVal = window.localStorage.getItem(SESSION_STORAGE_KEY);
    if (localVal && localVal.length > 10) return localVal;
  } catch {
    // localStorage may be blocked in strict sandboxed iframes
  }
  try {
    const sessVal = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (sessVal && sessVal.length > 10) return sessVal;
  } catch {
    // ignore storage errors
  }
  return null;
}

function writePersistedSessionToken(token: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (token) {
      window.localStorage.setItem(SESSION_STORAGE_KEY, token);
    } else {
      window.localStorage.removeItem(SESSION_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
  try {
    if (token) {
      window.sessionStorage.setItem(SESSION_STORAGE_KEY, token);
    } else {
      window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

let inMemorySessionToken: string | null = readPersistedSessionToken();
let onUnauthorizedCallback: (() => void) | null = null;

export const SESSION_HANDLE_STORAGE_KEY = SESSION_STORAGE_KEY;

export function getMemorySessionToken(): string | null {
  if (!inMemorySessionToken) {
    inMemorySessionToken = readPersistedSessionToken();
  }
  return inMemorySessionToken;
}

export function setMemorySessionToken(token: string | null): void {
  inMemorySessionToken = token;
  writePersistedSessionToken(token);
}

export function registerUnauthorizedHandler(cb: () => void): void {
  onUnauthorizedCallback = cb;
}

export class ApiError extends Error {
  public readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function apiRequest<T = any>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    body?: unknown;
    headers?: Record<string, string>;
    skipUnauthorizedHandler?: boolean;
  } = {}
): Promise<T> {
  const token = getMemorySessionToken();
  const headers: Record<string, string> = {
    'X-Requested-With': 'Xorvila-Admin',
    ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(options.headers ?? {}),
  };

  const response = await fetch(path, {
    method: options.method ?? 'GET',
    credentials: 'include',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const rawText = await response.text();
  let data: any = rawText;
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = rawText;
    }
  }

  if (!response.ok) {
    if (response.status === 401 && !options.skipUnauthorizedHandler && onUnauthorizedCallback) {
      setMemorySessionToken(null);
      onUnauthorizedCallback();
    }
    const errMsg =
      typeof data === 'object' && data && 'error' in data
        ? String((data as any).error)
        : response.status === 403
        ? 'Access denied (HTTP 403): Admin role (ADMIN / SUPER_ADMIN) or refreshed session required.'
        : `Request failed (HTTP ${response.status})`;
    throw new ApiError(errMsg, response.status);
  }

  return data as T;
}

/**
 * Authenticated fetch-based SSE client for `/api/admin/sync/stream`.
 * Unlike native `EventSource`, this sends BOTH `credentials: 'include'` AND the `Authorization: Bearer`
 * session handle so live DB sync works reliably inside cross-site preview iframes where 3P cookies are blocked.
 */
export function connectLiveSyncStream(handlers: {
  onSnapshot: (snapshot: any) => void;
  onDbChange: (event: any) => void;
  onSessionRevoked: () => void;
  onConnectionChange?: (connected: boolean) => void;
}): () => void {
  let stopped = false;
  let controller: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;

  const scheduleReconnect = () => {
    if (stopped) return;
    handlers.onConnectionChange?.(false);
    retryAttempt = Math.min(retryAttempt + 1, 5);
    const delayMs = Math.min(1200 * retryAttempt, 6000);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!stopped) {
        void openStream();
      }
    }, delayMs);
  };

  const dispatchFrame = (eventName: string, dataLines: string[]) => {
    if (dataLines.length === 0) return;
    const raw = dataLines.join('\n');
    try {
      const parsed = JSON.parse(raw);
      if (eventName === 'sync_snapshot' || eventName === 'heartbeat') {
        handlers.onSnapshot(parsed);
      } else if (eventName === 'db_change') {
        handlers.onDbChange(parsed);
      } else if (eventName === 'session_revoked') {
        stopped = true;
        handlers.onSessionRevoked();
      }
    } catch {
      // ignore malformed SSE frame
    }
  };

  const openStream = async () => {
    if (stopped) return;
    controller = new AbortController();
    const token = getMemorySessionToken();

    try {
      const res = await fetch('/api/admin/sync/stream', {
        method: 'GET',
        credentials: 'include',
        headers: {
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
          'X-Requested-With': 'Xorvila-Admin',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        signal: controller.signal,
      });

      if (res.status === 401) {
        stopped = true;
        handlers.onSessionRevoked();
        return;
      }

      if (!res.ok || !res.body) {
        scheduleReconnect();
        return;
      }

      retryAttempt = 0;
      handlers.onConnectionChange?.(true);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let currentEvent = 'message';
      let dataLines: string[] = [];

      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (line === '') {
            dispatchFrame(currentEvent, dataLines);
            currentEvent = 'message';
            dataLines = [];
          } else if (line.startsWith(':')) {
            // SSE comment/keepalive
          } else if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
      }

      if (!stopped) {
        scheduleReconnect();
      }
    } catch {
      if (!stopped) {
        scheduleReconnect();
      }
    }
  };

  void openStream();

  return () => {
    stopped = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (controller) {
      controller.abort();
      controller = null;
    }
  };
}

export async function downloadCsvExport(path: string, filename: string): Promise<void> {
  const token = getMemorySessionToken();
  const headers: Record<string, string> = {
    'X-Requested-With': 'Xorvila-Admin',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const response = await fetch(path, {
    method: 'GET',
    credentials: 'include',
    headers,
  });
  if (!response.ok) {
    throw new ApiError('Export failed', response.status);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function formatCurrency(amount: number, currency = 'INR'): string {
  try {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${currency} ${Number(amount).toFixed(2)}`;
  }
}

export function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}
