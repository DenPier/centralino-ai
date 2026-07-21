import { createHash, createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { stableStringify } from '../../../packages/shared/src/index.js';

const failurePolicyActionSchema = z.enum(['fallback', 'fail', 'voicemail']);
const failurePolicySchema = z
  .object({
    busy: failurePolicyActionSchema,
    no_answer: failurePolicyActionSchema,
    rejected: failurePolicyActionSchema,
    unavailable: failurePolicyActionSchema,
  })
  .strict();

const routeSchema = z.object({
  destination_id: z.string().uuid(),
  destination_type: z.enum([
    'extension',
    'queue',
    'ring_group',
    'voicemail',
    'public_number',
    'sip_uri',
    'operator',
    'external_api',
  ]),
  label: z.string(),
  dial_string: z.string(),
  timeout_seconds: z.number().int().positive(),
  failure_policy: failurePolicySchema,
  connector: z.object({
    id: z.string().uuid(),
    type: z.string(),
    name: z.string(),
    sip_host: z.string(),
    sip_port: z.number().int(),
    transport: z.enum(['udp', 'tcp', 'tls']),
    dial_prefix: z.string(),
    strip_prefix: z.string(),
    codec_preferences: z.array(z.string()),
    tls_enabled: z.boolean(),
    srtp_enabled: z.boolean(),
    caller_id_policy: z.record(z.string(), z.unknown()),
    gateway_name: z
      .string()
      .regex(/^[A-Za-z0-9_.-]{1,64}$/)
      .optional(),
  }),
});

const handoffResponseSchema = z.object({
  authorized: z.literal(true),
  call: z.object({
    id: z.string(),
    correlation_id: z.string().uuid(),
    caller_id: z.string(),
  }),
  routes: z.array(routeSchema).min(1),
});

export type AuthorizedHandoff = z.infer<typeof handoffResponseSchema>;
export type AuthorizedRoute = z.infer<typeof routeSchema>;
const TERMINAL_EVENTS = new Set(['caller_hangup', 'destination_hangup', 'completed', 'failed']);
type InternalAuthMode = 'service_token' | 'hmac' | 'either';

export class ControlApiClient {
  public constructor(
    private readonly baseUrl: string,
    private readonly auth: {
      mode: InternalAuthMode;
      serviceToken: string;
      hmacKey: string;
    },
  ) {
    if (auth.serviceToken.length < 32 || auth.hmacKey.length < 32) {
      throw new Error('Internal API credentials are too short');
    }
  }

  public async validateHandoff(input: {
    tenantId: string;
    callId: string;
    correlationId: string;
    routeToken: string;
    conversationId?: string;
  }): Promise<AuthorizedHandoff> {
    const response = await this.request('/api/v1/internal/handoff/validate', {
      tenantId: input.tenantId,
      body: {
        route_token: input.routeToken,
        call_id: input.callId,
        correlation_id: input.correlationId,
        ...(input.conversationId ? { conversation_id: input.conversationId } : {}),
      },
    });
    return handoffResponseSchema.parse(response);
  }

  public async event(input: {
    tenantId: string;
    callId: string;
    correlationId: string;
    eventType: string;
    payload?: Record<string, unknown>;
    failureCode?: string;
    failureReason?: string;
  }): Promise<void> {
    const idempotencyKey = TERMINAL_EVENTS.has(input.eventType)
      ? `${input.correlationId}:terminal:${input.eventType}`
      : `${input.correlationId}:${input.eventType}:${crypto.randomUUID()}`;
    await this.requestIdempotent('/api/v1/internal/calls/events', {
      tenantId: input.tenantId,
      body: {
        tenant_id: input.tenantId,
        call_id: input.callId,
        correlation_id: input.correlationId,
        event_type: input.eventType,
        source: 'worker',
        idempotency_key: idempotencyKey,
        payload: input.payload ?? {},
        ...(input.failureCode ? { failure_code: input.failureCode } : {}),
        ...(input.failureReason ? { failure_reason: input.failureReason.slice(0, 256) } : {}),
      },
    });
  }

  public async incoming(input: {
    tenantId: string;
    callId: string;
    correlationId: string;
    sipCallId?: string;
    callerId: string;
    calledNumber: string;
    sourceTrunk: string;
  }): Promise<void> {
    await this.requestIdempotent('/api/v1/internal/calls/events', {
      tenantId: input.tenantId,
      body: {
        tenant_id: input.tenantId,
        call_id: input.callId,
        correlation_id: input.correlationId,
        ...(input.sipCallId ? { sip_call_id: input.sipCallId } : {}),
        caller_id: input.callerId,
        called_number: input.calledNumber,
        source_trunk: input.sourceTrunk,
        event_type: 'incoming',
        source: 'freeswitch',
        idempotency_key: `${input.correlationId}:incoming`,
        payload: {},
      },
    });
  }

  private async requestIdempotent(
    path: string,
    input: { tenantId: string; body: Record<string, unknown> },
  ): Promise<unknown> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.request(path, input);
      } catch (error) {
        lastError = error;
        if (error instanceof ControlApiError && error.statusCode < 500) throw error;
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
      }
    }
    throw lastError;
  }

  private async request(
    path: string,
    input: { tenantId: string; body: Record<string, unknown> },
  ): Promise<unknown> {
    const authHeaders = this.internalAuthHeaders(path, input.body);
    const response = await fetch(new URL(path, this.baseUrl), {
      method: 'POST',
      headers: {
        ...authHeaders,
        'content-type': 'application/json',
        'x-tenant-id': input.tenantId,
      },
      body: JSON.stringify(input.body),
      signal: AbortSignal.timeout(10_000),
    });
    const body: unknown = await response
      .json()
      .catch(() => ({ error: 'invalid_control_api_response' }));
    if (!response.ok) {
      const code =
        typeof body === 'object' && body && 'error' in body
          ? String(body.error)
          : `http_${response.status}`;
      throw new ControlApiError(response.status, code);
    }
    return body;
  }

  private internalAuthHeaders(path: string, body: Record<string, unknown>): Record<string, string> {
    if (this.auth.mode !== 'hmac') {
      return { authorization: `Bearer ${this.auth.serviceToken}` };
    }
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(18).toString('base64url');
    const bodyHash = createHash('sha256').update(stableStringify(body)).digest('hex');
    const canonical = [timestamp, nonce, 'POST', path, bodyHash].join('\n');
    const signature = createHmac('sha256', this.auth.hmacKey).update(canonical).digest('hex');
    return {
      'x-timestamp': timestamp,
      'x-nonce': nonce,
      'x-signature': signature,
    };
  }
}

export class ControlApiError extends Error {
  public constructor(
    public readonly statusCode: number,
    public readonly code: string,
  ) {
    super(`Control API rejected the request (${statusCode}: ${code})`);
    this.name = 'ControlApiError';
  }
}
