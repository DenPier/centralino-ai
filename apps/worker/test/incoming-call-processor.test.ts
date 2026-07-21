import { EventEmitter } from 'node:events';
import type { FastifyBaseLogger } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { ControlApiClient } from '../src/control-api-client.js';
import type { EslClient, EslEvent } from '../src/freeswitch/esl-client.js';
import { IncomingCallProcessor } from '../src/incoming-call-processor.js';

const callId = '11111111-1111-4111-8111-111111111111';

describe('incoming call event queue', () => {
  it('contains an initial API failure while answer and hangup events race it', async () => {
    let rejectIncoming!: (error: Error) => void;
    const incomingPending = new Promise<void>((_resolve, reject) => {
      rejectIncoming = reject;
    });
    const incoming = vi.fn(() => incomingPending);
    const event = vi.fn(async () => undefined);
    const api = { incoming, event } as unknown as ControlApiClient;
    const emitter = new EventEmitter();
    const esl = emitter as unknown as EslClient;
    const error = vi.fn();
    const logger = { error } as unknown as FastifyBaseLogger;
    const processor = new IncomingCallProcessor({ esl, api, logger });
    processor.start();

    emitter.emit('event', bridgeEvent());
    await vi.waitFor(() => expect(incoming).toHaveBeenCalledOnce());
    emitter.emit('event', callEvent('CHANNEL_ANSWER'));
    emitter.emit('event', callEvent('CHANNEL_HANGUP_COMPLETE'));
    rejectIncoming(new Error('control API unavailable'));

    await vi.waitFor(() =>
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ call_id: callId }),
        'failed to register incoming SIP call',
      ),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(event).not.toHaveBeenCalled();

    processor.stop();
  });
});

function bridgeEvent(): EslEvent {
  return {
    headers: {
      'event-name': 'CHANNEL_EXECUTE',
      application: 'bridge',
      'unique-id': callId,
      'caller-caller-id-number': '+393331234567',
      'caller-destination-number': '390212345678',
      variable_call_id: callId,
      variable_tenant_id: 'azienda-demo',
      variable_correlation_id: callId,
      variable_called_number: '390212345678',
      variable_origin_trunk: 'carrier_demo',
    },
    body: '',
  };
}

function callEvent(name: string): EslEvent {
  return {
    headers: {
      'event-name': name,
      'unique-id': callId,
      variable_call_id: callId,
      'hangup-cause': 'NORMAL_CLEARING',
    },
    body: '',
  };
}
