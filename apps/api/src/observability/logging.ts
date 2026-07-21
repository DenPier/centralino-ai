import type { LoggerOptions } from 'pino';

export const sensitiveLogPaths = [
  'req.headers.authorization',
  'req.headers.x-api-key',
  'req.headers.x-signature',
  'req.body.route_token',
  'res.body.route_token',
  '*.password',
  '*.encrypted_password',
] as const;

export function createLoggerOptions(level: string): LoggerOptions {
  return {
    level,
    redact: {
      paths: [...sensitiveLogPaths],
      censor: '[REDACTED]',
    },
  };
}
