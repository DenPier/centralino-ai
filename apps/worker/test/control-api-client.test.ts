import { createHash, createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stableStringify } from '../../../packages/shared/src/index.js';
import { loadWorkerConfig } from '../src/config.js';
import { ControlApiClient } from '../src/control-api-client.js';

const hmacKey = 'worker-hmac-signing-key-000000000000';

afterEach(() => vi.unstubAllGlobals());

describe('ControlApiClient internal authentication', () => {
  it('signs the exact canonical request when HMAC mode is selected', async () => {
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ accepted: true }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const client = new ControlApiClient('http://control-api.test', {
      mode: 'hmac',
      serviceToken: 'unused-service-token-00000000000000',
      hmacKey,
    });
    await client.event({
      tenantId: 'azienda-demo',
      callId: 'call-123',
      correlationId: '60000000-0000-4000-8000-000000000001',
      eventType: 'completed',
      payload: { z: 1, a: 2 },
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    const init = fetchMock.mock.calls[0]?.[1];
    const headers = init?.headers as Record<string, string>;
    if (typeof init?.body !== 'string') throw new Error('Expected a serialized request body');
    const body = JSON.parse(init.body) as Record<string, unknown>;
    expect(headers['authorization']).toBeUndefined();
    expect(headers['x-timestamp']).toMatch(/^\d{10}$/);
    expect(headers['x-nonce']).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    const bodyHash = createHash('sha256').update(stableStringify(body)).digest('hex');
    const canonical = [
      headers['x-timestamp'],
      headers['x-nonce'],
      'POST',
      '/api/v1/internal/calls/events',
      bodyHash,
    ].join('\n');
    expect(headers['x-signature']).toBe(
      createHmac('sha256', hmacKey).update(canonical).digest('hex'),
    );
  });

  it('rejects known development credentials in production mode', () => {
    expect(() => loadWorkerConfig({ NODE_ENV: 'production' })).toThrow(/development placeholders/);
    expect(() =>
      loadWorkerConfig({
        NODE_ENV: 'production',
        INTERNAL_SERVICE_TOKEN: 'production-internal-token-0000000000',
        INTERNAL_HMAC_KEY: 'production-hmac-key-000000000000000',
        FREESWITCH_ESL_PASSWORD: 'production-esl-password',
      }),
    ).not.toThrow();
  });
});
