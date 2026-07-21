import { EventEmitter } from 'node:events';
import type { FastifyBaseLogger } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type {
  AuthorizedHandoff,
  AuthorizedRoute,
  ControlApiClient,
} from '../src/control-api-client.js';
import type { EslClient, EslEvent } from '../src/freeswitch/esl-client.js';
import { HandoffOrchestrator } from '../src/handoff-orchestrator.js';

const sourceUuid = '11111111-1111-4111-8111-111111111111';

describe('handoff orchestration concurrency', () => {
  it('observes caller hangup while route-token authorization is still in flight', async () => {
    let resolveAuthorization!: (value: AuthorizedHandoff) => void;
    const authorization = new Promise<AuthorizedHandoff>((resolve) => {
      resolveAuthorization = resolve;
    });
    const event = vi.fn(async (_input: Parameters<ControlApiClient['event']>[0]) => undefined);
    const validateHandoff = vi.fn(() => authorization);
    const api = { validateHandoff, event } as unknown as ControlApiClient;
    const eslEmitter = new EventEmitter();
    const bgApi = vi.fn(async (_command: string) => '+OK');
    const eslApi = vi.fn(async () => '+OK');
    Object.assign(eslEmitter, { bgApi, api: eslApi });
    const esl = eslEmitter as unknown as EslClient;
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as FastifyBaseLogger;
    const orchestrator = new HandoffOrchestrator({
      esl,
      api,
      logger,
      defaultGateway: 'pbx',
      maxFallbacks: 4,
      elevenLabsGateway: 'elevenlabs',
      watchedHeaderTtlMs: 10_000,
    });
    orchestrator.start();

    eslEmitter.emit('event', parkEvent());
    await vi.waitFor(() => expect(validateHandoff).toHaveBeenCalledOnce());
    eslEmitter.emit('event', hangupEvent());
    await vi.waitFor(() =>
      expect(event).toHaveBeenCalledWith(
        expect.objectContaining({
          callId: sourceUuid,
          correlationId: sourceUuid,
          eventType: 'caller_hangup',
        }),
      ),
    );

    resolveAuthorization(authorizedHandoff());
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(bgApi).not.toHaveBeenCalled();
    orchestrator.stop();
  });

  it('records a normal caller hangup after bridge as completed, not cancelled', async () => {
    const event = vi.fn(async (_input: Parameters<ControlApiClient['event']>[0]) => undefined);
    const api = {
      validateHandoff: vi.fn(async () => authorizedHandoff()),
      event,
    } as unknown as ControlApiClient;
    const eslEmitter = new EventEmitter();
    const bgApi = vi.fn(async () => '+OK destination-leg');
    const eslApi = vi.fn(async () => '+OK');
    Object.assign(eslEmitter, { bgApi, api: eslApi });
    const esl = eslEmitter as unknown as EslClient;
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as FastifyBaseLogger;
    const orchestrator = new HandoffOrchestrator({
      esl,
      api,
      logger,
      defaultGateway: 'pbx',
      maxFallbacks: 4,
      elevenLabsGateway: 'elevenlabs',
      watchedHeaderTtlMs: 10_000,
    });
    orchestrator.start();

    eslEmitter.emit('event', parkEvent());
    await vi.waitFor(() =>
      expect(event).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: 'bridged', callId: sourceUuid }),
      ),
    );
    eslEmitter.emit('event', hangupEvent());
    await vi.waitFor(() => {
      const completion = event.mock.calls.find(([input]) => input.eventType === 'completed');
      expect(completion?.[0].payload).toMatchObject({ initiated_by: 'caller' });
    });

    expect(event).not.toHaveBeenCalledWith(expect.objectContaining({ eventType: 'caller_hangup' }));
    orchestrator.stop();
  });

  it('serializes a destination hangup behind the BRIDGED state commit', async () => {
    let resolveBridge!: (reply: string) => void;
    let resolveBridgedRecord!: () => void;
    const bridgePending = new Promise<string>((resolve) => {
      resolveBridge = resolve;
    });
    const bridgedRecordPending = new Promise<void>((resolve) => {
      resolveBridgedRecord = resolve;
    });
    const event = vi.fn(async (input: Parameters<ControlApiClient['event']>[0]) => {
      if (input.eventType === 'bridged') await bridgedRecordPending;
    });
    const api = {
      validateHandoff: vi.fn(async () => authorizedHandoff()),
      event,
    } as unknown as ControlApiClient;
    const eslEmitter = new EventEmitter();
    const bgApi = vi.fn(async (_command: string) => '+OK');
    const eslApi = vi.fn(async (command: string) =>
      command.startsWith('uuid_bridge ') ? bridgePending : '+OK',
    );
    Object.assign(eslEmitter, { bgApi, api: eslApi });
    const orchestrator = new HandoffOrchestrator({
      esl: eslEmitter as unknown as EslClient,
      api,
      logger: testLogger(),
      defaultGateway: 'pbx',
      maxFallbacks: 4,
      elevenLabsGateway: 'elevenlabs',
      watchedHeaderTtlMs: 10_000,
    });
    orchestrator.start();

    eslEmitter.emit('event', parkEvent());
    await vi.waitFor(() => expect(bgApi).toHaveBeenCalledOnce());
    const originate = bgApi.mock.calls[0]?.[0] ?? '';
    const destinationUuid = /origination_uuid=([0-9a-f-]{36})/i.exec(originate)?.[1];
    expect(destinationUuid).toBeDefined();
    await vi.waitFor(() =>
      expect(eslApi).toHaveBeenCalledWith(expect.stringMatching(/^uuid_bridge /)),
    );

    eslEmitter.emit('event', destinationHangupEvent(destinationUuid!));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(event.mock.calls.some(([input]) => input.eventType === 'destination_hangup')).toBe(
      false,
    );

    resolveBridge('+OK');
    await vi.waitFor(() =>
      expect(event.mock.calls.some(([input]) => input.eventType === 'bridged')).toBe(true),
    );
    eslEmitter.emit('event', destinationHangupEvent(destinationUuid!));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(event.mock.calls.some(([input]) => input.eventType === 'destination_hangup')).toBe(
      false,
    );

    resolveBridgedRecord();
    await vi.waitFor(() =>
      expect(event.mock.calls.some(([input]) => input.eventType === 'destination_hangup')).toBe(
        true,
      ),
    );
    const eventTypes = event.mock.calls.map(([input]) => input.eventType);
    expect(eventTypes.indexOf('bridged')).toBeGreaterThan(-1);
    expect(eventTypes.indexOf('destination_hangup')).toBeGreaterThan(eventTypes.indexOf('bridged'));
    expect(eventTypes.filter((eventType) => eventType === 'destination_hangup')).toHaveLength(1);
    orchestrator.stop();
  });

  it('stops immediately when the normalized failure policy says fail', async () => {
    const event = vi.fn(async (_input: Parameters<ControlApiClient['event']>[0]) => undefined);
    const api = {
      validateHandoff: vi.fn(async () =>
        authorizedHandoff([
          authorizedRoute({
            id: '30000000-0000-4000-8000-000000000201',
            dialString: '201',
            failurePolicy: { busy: 'fail' },
          }),
          authorizedRoute({
            id: '30000000-0000-4000-8000-000000000700',
            dialString: '700',
          }),
        ]),
      ),
      event,
    } as unknown as ControlApiClient;
    const eslEmitter = new EventEmitter();
    const bgApi = vi.fn(async (_command: string) => '-ERR USER_BUSY');
    const eslApi = vi.fn(async () => '+OK');
    Object.assign(eslEmitter, { bgApi, api: eslApi });
    const orchestrator = new HandoffOrchestrator({
      esl: eslEmitter as unknown as EslClient,
      api,
      logger: testLogger(),
      defaultGateway: 'pbx',
      maxFallbacks: 4,
      elevenLabsGateway: 'elevenlabs',
      watchedHeaderTtlMs: 10_000,
    });
    orchestrator.start();

    eslEmitter.emit('event', parkEvent());
    await vi.waitFor(() =>
      expect(event).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: 'failed', failureCode: 'busy' }),
      ),
    );

    expect(bgApi).toHaveBeenCalledOnce();
    expect(bgApi.mock.calls[0]?.[0]).toContain('/880201');
    expect(event).not.toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'fallback_dialing' }),
    );
    orchestrator.stop();
  });

  it('jumps only to the next authorized voicemail route when configured', async () => {
    const event = vi.fn(async (_input: Parameters<ControlApiClient['event']>[0]) => undefined);
    const api = {
      validateHandoff: vi.fn(async () =>
        authorizedHandoff([
          authorizedRoute({
            id: '30000000-0000-4000-8000-000000000201',
            dialString: '201',
            failurePolicy: { unavailable: 'voicemail' },
          }),
          authorizedRoute({
            id: '30000000-0000-4000-8000-000000000700',
            dialString: '700',
            destinationType: 'queue',
          }),
          authorizedRoute({
            id: '30000000-0000-4000-8000-000000000999',
            dialString: '999',
            destinationType: 'voicemail',
          }),
        ]),
      ),
      event,
    } as unknown as ControlApiClient;
    const eslEmitter = new EventEmitter();
    const bgApi = vi.fn(async (command: string) =>
      command.includes('/880201') ? '-ERR ECONNREFUSED' : '+OK destination-leg',
    );
    const eslApi = vi.fn(async () => '+OK');
    Object.assign(eslEmitter, { bgApi, api: eslApi });
    const orchestrator = new HandoffOrchestrator({
      esl: eslEmitter as unknown as EslClient,
      api,
      logger: testLogger(),
      defaultGateway: 'pbx',
      maxFallbacks: 4,
      elevenLabsGateway: 'elevenlabs',
      watchedHeaderTtlMs: 10_000,
    });
    orchestrator.start();

    eslEmitter.emit('event', parkEvent());
    await vi.waitFor(() => {
      const bridged = event.mock.calls.find(([input]) => input.eventType === 'bridged')?.[0];
      expect(bridged?.payload).toMatchObject({
        destination_id: '30000000-0000-4000-8000-000000000999',
      });
    });

    const originateCommands = bgApi.mock.calls.map(([command]) => command);
    expect(originateCommands).toHaveLength(2);
    expect(originateCommands.some((command) => command.includes('/880700'))).toBe(false);
    expect(originateCommands.some((command) => command.includes('/880999'))).toBe(true);
    const fallback = event.mock.calls.find(
      ([input]) => input.eventType === 'fallback_dialing',
    )?.[0];
    expect(fallback?.payload).toMatchObject({ selected_by: 'voicemail' });
    orchestrator.stop();
  });

  it('fails closed when voicemail is requested but absent from the authorized chain', async () => {
    const event = vi.fn(async (_input: Parameters<ControlApiClient['event']>[0]) => undefined);
    const api = {
      validateHandoff: vi.fn(async () =>
        authorizedHandoff([
          authorizedRoute({
            id: '30000000-0000-4000-8000-000000000201',
            dialString: '201',
            failurePolicy: { busy: 'voicemail' },
          }),
          authorizedRoute({
            id: '30000000-0000-4000-8000-000000000700',
            dialString: '700',
            destinationType: 'queue',
          }),
        ]),
      ),
      event,
    } as unknown as ControlApiClient;
    const eslEmitter = new EventEmitter();
    const bgApi = vi.fn(async (_command: string) => '-ERR USER_BUSY');
    Object.assign(eslEmitter, { bgApi, api: vi.fn(async () => '+OK') });
    const orchestrator = new HandoffOrchestrator({
      esl: eslEmitter as unknown as EslClient,
      api,
      logger: testLogger(),
      defaultGateway: 'pbx',
      maxFallbacks: 4,
      elevenLabsGateway: 'elevenlabs',
      watchedHeaderTtlMs: 10_000,
    });
    orchestrator.start();

    eslEmitter.emit('event', parkEvent());
    await vi.waitFor(() =>
      expect(event).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: 'failed', failureCode: 'busy' }),
      ),
    );

    expect(bgApi).toHaveBeenCalledOnce();
    expect(bgApi.mock.calls[0]?.[0]).toContain('/880201');
    orchestrator.stop();
  });
});

function parkEvent(): EslEvent {
  return {
    headers: {
      'event-name': 'CHANNEL_PARK',
      'unique-id': sourceUuid,
      'caller-destination-number': 'handoff',
      variable_destination_number: 'handoff',
      variable_handoff_requested: 'true',
      variable_route_token: 'A'.repeat(43),
      variable_call_id: sourceUuid,
      variable_correlation_id: sourceUuid,
      variable_tenant_id: 'azienda-demo',
    },
    body: '',
  };
}

function hangupEvent(): EslEvent {
  return {
    headers: {
      'event-name': 'CHANNEL_HANGUP_COMPLETE',
      'unique-id': sourceUuid,
      'hangup-cause': 'NORMAL_CLEARING',
    },
    body: '',
  };
}

function destinationHangupEvent(uuid: string): EslEvent {
  return {
    headers: {
      'event-name': 'CHANNEL_HANGUP_COMPLETE',
      'unique-id': uuid,
      'hangup-cause': 'NORMAL_CLEARING',
    },
    body: '',
  };
}

function authorizedHandoff(routes: AuthorizedRoute[] = [authorizedRoute()]): AuthorizedHandoff {
  return {
    authorized: true,
    call: {
      id: sourceUuid,
      correlation_id: sourceUuid,
      caller_id: '+393331234567',
    },
    routes,
  };
}

function authorizedRoute(input?: {
  id?: string;
  dialString?: string;
  destinationType?: AuthorizedRoute['destination_type'];
  failurePolicy?: Partial<AuthorizedRoute['failure_policy']>;
}): AuthorizedRoute {
  return {
    destination_id: input?.id ?? '30000000-0000-4000-8000-000000000201',
    destination_type: input?.destinationType ?? 'extension',
    label: 'Authorized destination',
    dial_string: input?.dialString ?? '201',
    timeout_seconds: 15,
    failure_policy: {
      busy: 'fallback',
      no_answer: 'fallback',
      rejected: 'fallback',
      unavailable: 'fallback',
      ...input?.failurePolicy,
    },
    connector: {
      id: '10000000-0000-4000-8000-000000000001',
      type: 'generic_sip',
      name: 'PBX',
      sip_host: 'mock-pbx',
      sip_port: 5060,
      transport: 'udp',
      dial_prefix: '880',
      strip_prefix: '',
      codec_preferences: ['PCMA', 'PCMU'],
      tls_enabled: false,
      srtp_enabled: false,
      caller_id_policy: { from: 'original', pai: true, rpid: false },
      gateway_name: 'pbx',
    },
  };
}

function testLogger(): FastifyBaseLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as FastifyBaseLogger;
}
