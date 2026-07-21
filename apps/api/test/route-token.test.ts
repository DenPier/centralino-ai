import { describe, expect, it, vi } from 'vitest';
import {
  InMemoryRouteTokenStore,
  RouteTokenService,
  tokenFingerprint,
} from '../src/services/route-token.js';

const binding = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  callId: 'call-123',
  correlationId: '60000000-0000-4000-8000-000000000001',
};

function service(ttl = 60): RouteTokenService {
  return new RouteTokenService(new InMemoryRouteTokenStore(), ttl, 3600);
}

async function issue(instance: RouteTokenService) {
  return instance.issue({
    ...binding,
    destinationId: '30000000-0000-4000-8000-000000000201',
    connectorId: '10000000-0000-4000-8000-000000000001',
    fallbackDestinationId: null,
  });
}

describe('RouteTokenService', () => {
  it('issues a cryptographically opaque token and consumes it once', async () => {
    const instance = service();
    const issued = await issue(instance);
    expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(issued.fingerprint).toBe(tokenFingerprint(issued.token));
    const consumed = await instance.consume(issued.token, binding);
    expect(consumed).toMatchObject({ status: 'valid', record: binding });
  });

  it('rejects replay after successful consumption', async () => {
    const instance = service();
    const { token } = await issue(instance);
    expect(await instance.isUsed(token, binding)).toBe(false);
    expect((await instance.consume(token, binding)).status).toBe('valid');
    expect(await instance.isUsed(token, binding)).toBe(true);
    expect((await instance.consume(token, binding)).status).toBe('used');
  });

  it('checks used state read-only and only for the exact binding', async () => {
    const instance = service();
    const { token } = await issue(instance);
    const wrongBinding = { ...binding, callId: 'another-call' };

    expect(await instance.isUsed(token, binding)).toBe(false);
    expect((await instance.consume(token, binding)).status).toBe('valid');
    expect(await instance.isUsed(token, wrongBinding)).toBe(false);
    expect(await instance.isUsed(token, binding)).toBe(true);
  });

  it('reports expiry without exposing the stored record', async () => {
    vi.useFakeTimers();
    try {
      const instance = service(10);
      const { token } = await issue(instance);
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await instance.consume(token, binding)).toEqual({ status: 'expired' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects altered and nonexistent tokens', async () => {
    const instance = service();
    const { token } = await issue(instance);
    const altered = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
    expect((await instance.consume(altered, binding)).status).toBe('not_found');
    expect((await instance.consume('A'.repeat(43), binding)).status).toBe('not_found');
  });

  it.each([
    ['tenant', { ...binding, tenantId: '00000000-0000-4000-8000-000000000002' }],
    ['call ID', { ...binding, callId: 'another-call' }],
    ['correlation ID', { ...binding, correlationId: '60000000-0000-4000-8000-000000000002' }],
  ])('rejects a token bound to a different %s without consuming it', async (_label, wrong) => {
    const instance = service();
    const { token } = await issue(instance);
    expect((await instance.consume(token, wrong)).status).toBe('binding_mismatch');
    expect((await instance.consume(token, binding)).status).toBe('valid');
  });

  it('allows only one winner under concurrent consumption', async () => {
    const instance = service();
    const { token } = await issue(instance);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => instance.consume(token, binding)),
    );
    expect(results.filter((result) => result.status === 'valid')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'used')).toHaveLength(19);
  });

  it('revokes an older unconsumed token when a new route is selected for the call', async () => {
    const instance = service();
    const first = await issue(instance);
    const second = await issue(instance);
    expect((await instance.consume(first.token, binding)).status).toBe('expired');
    expect((await instance.consume(second.token, binding)).status).toBe('valid');
  });
});
