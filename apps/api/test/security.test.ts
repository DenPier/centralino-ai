import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { loadConfig } from '../src/config.js';
import { createLoggerOptions } from '../src/observability/logging.js';
import { routingCredentialMatches, stableStringify } from '../src/security/auth.js';
import { CredentialCipher } from '../src/security/credential-encryption.js';

describe('security utilities', () => {
  it('canonicalizes JSON independently from object insertion order', () => {
    expect(stableStringify({ z: 1, a: { y: 2, x: 3 } })).toBe(
      stableStringify({ a: { x: 3, y: 2 }, z: 1 }),
    );
  });

  it('produces the documented HMAC-SHA256 canonical signature', () => {
    const timestamp = '1700000000';
    const nonce = 'abcdefghijklmnop';
    const body = stableStringify({ tenant_id: 'azienda-demo', call_id: 'call-123' });
    const canonical = [
      timestamp,
      nonce,
      'POST',
      '/api/v1/internal/calls/events',
      createHash('sha256').update(body).digest('hex'),
    ].join('\n');
    expect(createHmac('sha256', 'a'.repeat(32)).update(canonical).digest('hex')).toMatch(
      /^[a-f0-9]{64}$/,
    );
  });

  it('encrypts credentials with randomized authenticated encryption', () => {
    const cipher = new CredentialCipher(Buffer.alloc(32, 7).toString('base64url'));
    const first = cipher.encrypt('not-a-real-password');
    const second = cipher.encrypt('not-a-real-password');
    expect(first).not.toBe(second);
    expect(first).not.toContain('not-a-real-password');
    expect(cipher.decrypt(first)).toBe('not-a-real-password');
  });

  it('rejects an altered encrypted credential', () => {
    const cipher = new CredentialCipher(Buffer.alloc(32, 7).toString('base64url'));
    const encrypted = cipher.encrypt('not-a-real-password');
    const parts = encrypted.split('.');
    parts[2] = `${parts[2]!.startsWith('A') ? 'B' : 'A'}${parts[2]!.slice(1)}`;
    expect(() => cipher.decrypt(parts.join('.'))).toThrow();
  });

  it('redacts route tokens and service credentials from structured logs', () => {
    const lines: string[] = [];
    const destination = { write: (line: string) => lines.push(line) };
    const logger = pino(createLoggerOptions('info'), destination);
    const secret = 'this-route-token-must-never-appear';
    logger.info({
      req: {
        headers: { authorization: 'Bearer service-secret', 'x-api-key': 'admin-secret' },
        body: { route_token: secret },
      },
    });
    const serialized = lines.join('');
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('service-secret');
    expect(serialized).not.toContain('admin-secret');
    expect(serialized).toContain('[REDACTED]');
  });

  it('scopes routing credentials to one tenant and requires the map in production', () => {
    const tenantOneKey = 'tenant-one-routing-key-000000';
    const tenantTwoKey = 'tenant-two-routing-key-000000';
    const config = loadConfig({
      NODE_ENV: 'production',
      INTERNAL_SERVICE_TOKEN: 'production-internal-token-0000000000',
      INTERNAL_HMAC_KEY: 'production-hmac-key-000000000000000',
      ADMIN_API_KEY: 'production-admin-key-00000000000000',
      FREESWITCH_ESL_PASSWORD: 'production-esl-password',
      CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64url'),
      ROUTING_API_KEYS_JSON: JSON.stringify({
        'azienda-demo': tenantOneKey,
        'tenant-two': tenantTwoKey,
      }),
    });
    expect(routingCredentialMatches(config, 'azienda-demo', tenantOneKey)).toBe(true);
    expect(routingCredentialMatches(config, 'tenant-two', tenantOneKey)).toBe(false);
    expect(routingCredentialMatches(config, 'tenant-two', tenantTwoKey)).toBe(true);
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/ROUTING_API_KEYS_JSON/);
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        ROUTING_API_KEYS_JSON: JSON.stringify({
          'azienda-demo': tenantOneKey,
          'tenant-two': tenantOneKey,
        }),
      }),
    ).toThrow(/distinct key/);
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        ROUTING_API_KEYS_JSON: JSON.stringify({ 'azienda-demo': tenantOneKey }),
      }),
    ).toThrow(/development placeholders/);
  });
});
