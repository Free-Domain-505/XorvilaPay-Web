const SENSITIVE_KEY_PATTERN =
  /(password|secret|token|authorization|apikey|api_key|key_hash|private|pin|otp|cookie|credential)/i;

export function maskSensitiveValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (value.startsWith('xrv_sk_') || value.startsWith('xrv_sbx_') || value.startsWith('whsec_')) {
      return `${value.slice(0, 10)}••••••••`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskSensitiveValue(item));
  }
  if (typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        output[key] = '[REDACTED]';
      } else {
        output[key] = maskSensitiveValue(val);
      }
    }
    return output;
  }
  return value;
}

export type LogLevel = 'info' | 'warn' | 'error';

export function logStructured(level: LogLevel, module: string, message: string, context?: Record<string, unknown>): void {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service: 'xorvila-pay',
    module,
    message,
    ...(context ? { context: maskSensitiveValue(context) } : {}),
  };
  const serialized = JSON.stringify(entry);
  if (level === 'error') {
    console.error(serialized);
  } else if (level === 'warn') {
    console.warn(serialized);
  } else {
    console.log(serialized);
  }
}
