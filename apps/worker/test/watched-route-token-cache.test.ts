import { describe, expect, it } from 'vitest';
import type { EslEvent } from '../src/freeswitch/esl-client.js';
import {
  WatchedRouteTokenCache,
  parseWatchedTokenEvent,
} from '../src/watched-route-token-cache.js';

const sourceUuid = '11111111-1111-4111-8111-111111111111';
const aiLegUuid = '22222222-2222-4222-8222-222222222222';
const routeToken = 'A'.repeat(43);

describe('watched REFER route token', () => {
  it('accepts only a fully correlated outbound REFER from the configured AI gateway', () => {
    const result = parseWatchedTokenEvent(watchedEvent(), 'elevenlabs');

    expect(result).toEqual({
      accepted: true,
      value: {
        routeToken,
        sourceUuid,
        aiLegUuid,
        tenantId: 'azienda-demo',
        callId: sourceUuid,
        correlationId: sourceUuid,
      },
    });
  });

  it.each([
    ['token_format', { 'header-value': 'too-short' }],
    ['sip_method', { 'sip-message': 'INVITE sip:gateway.local SIP/2.0' }],
    ['direction', { 'call-direction': 'inbound' }],
    ['gateway', { variable_sip_gateway_name: 'pbx' }],
    ['source_correlation', { variable_originator: aiLegUuid }],
    ['watch_configuration', { variable_force_transfer_context: 'public' }],
  ])('rejects %s mismatches without accepting a token', (reason, overrides) => {
    const result = parseWatchedTokenEvent(watchedEvent(overrides), 'elevenlabs');

    expect(result).toEqual({ accepted: false, reason });
  });

  it('consumes a correlated token exactly once', () => {
    let now = 10_000;
    const cache = new WatchedRouteTokenCache({
      expectedGateway: 'elevenlabs',
      ttlMs: 10_000,
      now: () => now,
    });
    expect(cache.observe(watchedEvent())).toMatchObject({
      accepted: true,
      duplicate: false,
      sourceUuid,
    });

    const consumed = cache.consume(parkEvent());
    expect(consumed).toMatchObject({
      accepted: true,
      value: { routeToken, sourceUuid, aiLegUuid, expiresAt: 20_000 },
    });
    expect(cache.consume(parkEvent())).toEqual({ accepted: false, reason: 'missing' });
    now += 1;
    cache.close();
  });

  it('fails closed after expiry or any park correlation mismatch', () => {
    let now = 1_000;
    const cache = new WatchedRouteTokenCache({
      expectedGateway: 'elevenlabs',
      ttlMs: 1000,
      now: () => now,
    });
    cache.observe(watchedEvent());
    const mismatched = parkEvent({ variable_tenant_id: 'another-tenant' });
    expect(cache.consume(mismatched)).toEqual({
      accepted: false,
      reason: 'park_correlation',
    });
    expect(cache.consume(parkEvent())).toEqual({ accepted: false, reason: 'missing' });

    cache.observe(watchedEvent());
    now = 2_000;
    expect(cache.consume(parkEvent())).toEqual({ accepted: false, reason: 'expired' });
    cache.close();
  });

  it('invalidates conflicting observations for the same caller leg', () => {
    const cache = new WatchedRouteTokenCache({
      expectedGateway: 'elevenlabs',
      ttlMs: 10_000,
    });
    cache.observe(watchedEvent());
    expect(cache.observe(watchedEvent({ 'header-value': 'B'.repeat(43) }))).toEqual({
      accepted: false,
      reason: 'conflict',
    });
    expect(cache.consume(parkEvent())).toEqual({ accepted: false, reason: 'missing' });
    cache.close();
  });
});

function watchedEvent(overrides: Record<string, string> = {}): EslEvent {
  return {
    headers: {
      'event-name': 'CUSTOM',
      'event-subclass': 'sofia::notify_watched_header',
      'sip-message': 'REFER sip:agent@voice-gateway.local SIP/2.0',
      'header-name': 'X-Route-Token',
      'header-value': routeToken,
      'unique-id': aiLegUuid,
      'channel-call-uuid': sourceUuid,
      'other-leg-unique-id': sourceUuid,
      'call-direction': 'outbound',
      'variable-sip-network-ip': '192.0.2.10',
      variable_sip_gateway_name: 'elevenlabs',
      variable_sip_watch_headers: 'X-Route-Token',
      variable_originator: sourceUuid,
      variable_call_id: sourceUuid,
      variable_correlation_id: sourceUuid,
      variable_tenant_id: 'azienda-demo',
      variable_force_transfer_context: 'transfer_handler',
      ...overrides,
    },
    body: '',
  };
}

function parkEvent(overrides: Record<string, string> = {}): EslEvent {
  return {
    headers: {
      'event-name': 'CHANNEL_PARK',
      'unique-id': sourceUuid,
      'channel-call-uuid': sourceUuid,
      'caller-destination-number': 'handoff',
      variable_destination_number: 'handoff',
      variable_handoff_requested: 'true',
      variable_handoff_token_source: 'watched_header',
      variable_allow_watched_handoff: 'true',
      variable_transfer_source_uuid: sourceUuid,
      variable_call_id: sourceUuid,
      variable_correlation_id: sourceUuid,
      variable_tenant_id: 'azienda-demo',
      ...overrides,
    },
    body: '',
  };
}
