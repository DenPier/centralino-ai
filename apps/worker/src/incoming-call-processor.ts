import type { FastifyBaseLogger } from 'fastify';
import type { ControlApiClient } from './control-api-client.js';
import type { EslClient, EslEvent } from './freeswitch/esl-client.js';

type TrackedCall = {
  tenantId: string;
  callId: string;
  correlationId: string;
  sourceUuid: string;
  sent: Set<string>;
  queue: Promise<void>;
  aiConnected: boolean;
  active: boolean;
};

export class IncomingCallProcessor {
  private readonly calls = new Map<string, TrackedCall>();

  public constructor(
    private readonly dependencies: {
      esl: EslClient;
      api: ControlApiClient;
      logger: FastifyBaseLogger;
    },
  ) {}

  public start(): void {
    this.dependencies.esl.on('event', this.onEvent);
  }

  public stop(): void {
    this.dependencies.esl.off('event', this.onEvent);
  }

  private readonly onEvent = (event: EslEvent): void => {
    const name = event.headers['event-name'];
    if (name === 'CHANNEL_EXECUTE' && event.headers['application'] === 'bridge') {
      void this.registerIncoming(event);
      return;
    }
    const callId = event.headers['variable_call_id'];
    if (!callId) return;
    const tracked = this.calls.get(callId);
    if (!tracked) return;
    if (
      (name === 'CHANNEL_PROGRESS' || name === 'CHANNEL_PROGRESS_MEDIA') &&
      !tracked.aiConnected
    ) {
      this.enqueue(tracked, 'ai_ringing');
    }
    if (name === 'CHANNEL_ANSWER') {
      tracked.aiConnected = true;
      this.enqueue(tracked, 'ai_connected');
    }
    if (name === 'CHANNEL_HANGUP_COMPLETE' && event.headers['unique-id'] === tracked.sourceUuid) {
      this.enqueue(tracked, 'caller_hangup', {
        hangup_cause: event.headers['hangup-cause'] ?? 'unknown',
      });
      void tracked.queue.then(
        () => this.calls.delete(callId),
        () => this.calls.delete(callId),
      );
    }
  };

  private async registerIncoming(event: EslEvent): Promise<void> {
    const callId = event.headers['variable_call_id'];
    const tenantId = event.headers['variable_tenant_id'];
    const correlationId = event.headers['variable_correlation_id'];
    const sourceUuid = event.headers['unique-id'];
    const callerId = event.headers['caller-caller-id-number'];
    const calledNumber =
      event.headers['variable_called_number'] ?? event.headers['caller-destination-number'];
    const sourceTrunk = event.headers['variable_origin_trunk'] ?? 'carrier';
    if (
      !callId ||
      !tenantId ||
      !isUuid(correlationId) ||
      !isUuid(sourceUuid) ||
      !callerId ||
      !calledNumber ||
      !/^[A-Za-z0-9_.-]{1,64}$/.test(sourceTrunk)
    )
      return;
    if (this.calls.has(callId)) return;
    const tracked: TrackedCall = {
      tenantId,
      callId,
      correlationId,
      sourceUuid,
      sent: new Set(),
      queue: Promise.resolve(),
      aiConnected: false,
      active: true,
    };
    this.calls.set(callId, tracked);
    tracked.queue = (async () => {
      try {
        await this.dependencies.api.incoming({
          tenantId,
          callId,
          correlationId,
          ...(event.headers['variable_sip_call_id']
            ? { sipCallId: event.headers['variable_sip_call_id'] }
            : {}),
          callerId,
          calledNumber,
          sourceTrunk,
        });
        tracked.sent.add('incoming');
        await this.sendOnce(tracked, 'ai_dialing');
      } catch (error) {
        tracked.active = false;
        this.calls.delete(callId);
        this.dependencies.logger.error(
          { err: error, call_id: callId, correlation_id: correlationId, tenant_id: tenantId },
          'failed to register incoming SIP call',
        );
      }
    })();
    await tracked.queue;
  }

  private enqueue(
    call: TrackedCall,
    eventType: string,
    payload: Record<string, unknown> = {},
  ): void {
    if (!call.active) return;
    call.queue = call.queue.then(() => this.sendOnce(call, eventType, payload));
  }

  private async sendOnce(
    call: TrackedCall,
    eventType: string,
    payload: Record<string, unknown> = {},
  ): Promise<void> {
    if (!call.active || call.sent.has(eventType)) return;
    call.sent.add(eventType);
    try {
      await this.dependencies.api.event({
        tenantId: call.tenantId,
        callId: call.callId,
        correlationId: call.correlationId,
        eventType,
        payload,
      });
    } catch (error) {
      call.sent.delete(eventType);
      this.dependencies.logger.error(
        {
          err: error,
          call_id: call.callId,
          correlation_id: call.correlationId,
          event_type: eventType,
        },
        'failed to persist media event',
      );
    }
  }
}

function isUuid(value: string | undefined): value is string {
  return Boolean(
    value &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value),
  );
}
