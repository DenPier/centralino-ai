import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify';
import { z } from 'zod';
import { eventTargetStatus } from '../domain/call-transitions.js';
import type { GatewayMetrics } from '../observability/metrics.js';
import type { CallRepository } from '../repositories/call-repository.js';
import type { RoutingRepository, TechnicalRoute } from '../repositories/routing-repository.js';
import type { TenantRepository } from '../repositories/tenant-repository.js';
import type { RouteTokenService } from '../services/route-token.js';
import { tokenFingerprint } from '../services/route-token.js';

const tenantHeaderSchema = z.string().regex(/^[A-Za-z0-9-]{2,64}$/);
const callIdSchema = z.string().regex(/^[A-Za-z0-9._:@-]{1,255}$/);
const correlationIdSchema = z.string().uuid();

const handoffSchema = z.object({
  route_token: z.string().min(20).max(128),
  call_id: callIdSchema,
  correlation_id: correlationIdSchema,
  conversation_id: z
    .string()
    .regex(/^[A-Za-z0-9._:@-]{1,255}$/)
    .optional(),
});

const eventTypes = [
  'incoming',
  'ai_dialing',
  'ai_ringing',
  'ai_connected',
  'resolving',
  'resolved',
  'transfer_requested',
  'pbx_dialing',
  'pbx_ringing',
  'answered',
  'bridging',
  'bridged',
  'fallback_dialing',
  'busy',
  'no_answer',
  'rejected',
  'failed',
  'caller_hangup',
  'destination_hangup',
  'completed',
] as const;

const eventSchema = z.object({
  tenant_id: tenantHeaderSchema.optional(),
  call_id: callIdSchema,
  sip_call_id: z.string().min(1).max(255).optional(),
  correlation_id: correlationIdSchema.optional(),
  caller_id: z
    .union([z.string().regex(/^[+0-9*#]{1,32}$/), z.enum(['anonymous', 'unknown', 'unavailable'])])
    .optional(),
  called_number: z
    .string()
    .regex(/^\+?[0-9]{2,32}$/)
    .optional(),
  source_trunk: z
    .string()
    .regex(/^[A-Za-z0-9_.-]{1,64}$/)
    .optional(),
  event_type: z.enum(eventTypes),
  source: z.enum(['carrier', 'freeswitch', 'api', 'worker', 'elevenlabs', 'pbx']),
  idempotency_key: z.string().min(8).max(128).optional(),
  failure_code: z.string().min(1).max(64).optional(),
  failure_reason: z.string().min(1).max(256).optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
});

export function registerInternalRoutes(
  app: FastifyInstance,
  dependencies: {
    internalAuth: preHandlerAsyncHookHandler;
    tenantRepository: TenantRepository;
    callRepository: CallRepository;
    routingRepository: RoutingRepository;
    routeTokenService: RouteTokenService;
    metrics: GatewayMetrics;
    maxFallbacks: number;
  },
): void {
  const preHandler = dependencies.internalAuth;

  app.post(
    '/api/v1/internal/handoff/validate',
    { preHandler, config: { rateLimit: false } },
    async (request, reply) => {
      const body = handoffSchema.parse(request.body);
      const tenantIdentifier = tenantHeaderSchema.parse(request.headers['x-tenant-id']);
      const tenant = await dependencies.tenantRepository.findActive(tenantIdentifier);
      if (!tenant) return reply.code(404).send({ error: 'tenant_not_found' });

      const call = await dependencies.callRepository.find(tenant.id, body.call_id);
      if (!call || call.correlationId !== body.correlation_id) {
        dependencies.metrics.tokenValidation.inc({ outcome: 'binding_mismatch' });
        return reply.code(409).send({ error: 'call_binding_mismatch' });
      }
      const binding = {
        tenantId: tenant.id,
        callId: body.call_id,
        correlationId: body.correlation_id,
      };
      if (call.status !== 'DESTINATION_RESOLVED') {
        if (await dependencies.routeTokenService.isUsed(body.route_token, binding)) {
          dependencies.metrics.tokenValidation.inc({ outcome: 'used' });
          request.log.warn(
            { token_fingerprint: tokenFingerprint(body.route_token), reason: 'used' },
            'route token rejected',
          );
          return reply.code(409).send({ error: 'route_token_used' });
        }
        dependencies.metrics.tokenValidation.inc({ outcome: 'call_not_transferable' });
        return reply.code(409).send({ error: 'call_not_transferable', status: call.status });
      }

      const result = await dependencies.routeTokenService.consume(body.route_token, binding);
      dependencies.metrics.tokenValidation.inc({ outcome: result.status });
      if (result.status !== 'valid') {
        request.log.warn(
          { token_fingerprint: tokenFingerprint(body.route_token), reason: result.status },
          'route token rejected',
        );
        const code = result.status === 'used' ? 409 : result.status === 'expired' ? 410 : 401;
        return reply.code(code).send({ error: `route_token_${result.status}` });
      }

      const chain = await dependencies.routingRepository.listFallbackChain(
        tenant.id,
        result.record.destinationId,
        dependencies.maxFallbacks,
        tenant.defaultFallbackDestinationId,
      );
      const primary = chain[0];
      if (
        !primary ||
        primary.connectorId !== result.record.connectorId ||
        primary.fallbackDestinationId !== result.record.fallbackDestinationId
      ) {
        request.log.error(
          { destination_id: result.record.destinationId, connector_id: result.record.connectorId },
          'authorized route no longer exists or changed connector',
        );
        return reply.code(410).send({ error: 'authorized_route_unavailable' });
      }

      await dependencies.callRepository.recordEvent({
        call,
        eventType: 'transfer_requested',
        source: 'worker',
        payload: { destination_id: primary.destinationId, conversation_id: body.conversation_id },
        targetStatus: 'TRANSFER_REQUESTED',
      });

      request.log.info(
        {
          call_id: call.externalCallId,
          correlation_id: call.correlationId,
          tenant_id: tenant.id,
          destination_id: primary.destinationId,
          token_fingerprint: tokenFingerprint(body.route_token),
        },
        'handoff authorized',
      );
      return {
        authorized: true,
        call: {
          id: call.externalCallId,
          correlation_id: call.correlationId,
          caller_id: call.callerId,
        },
        routes: chain.map(toInternalRoute),
      };
    },
  );

  app.post(
    '/api/v1/internal/calls/events',
    { preHandler, config: { rateLimit: false } },
    async (request, reply) => {
      const body = eventSchema.parse(request.body);
      let tenant = body.tenant_id
        ? await dependencies.tenantRepository.findActive(body.tenant_id)
        : null;

      if (body.event_type === 'incoming') {
        if (!body.called_number || !body.source_trunk || !body.caller_id) {
          return reply.code(400).send({ error: 'incoming_event_missing_call_identity' });
        }
        tenant ??= await dependencies.tenantRepository.findByCalledNumber(
          body.called_number,
          body.source_trunk,
        );
        if (!tenant) return reply.code(404).send({ error: 'tenant_mapping_not_found' });
        const incomingInput = {
          externalCallId: body.call_id,
          tenantId: tenant.id,
          callerId: body.caller_id,
          calledNumber: body.called_number,
          sourceTrunk: body.source_trunk,
          metadata: body.payload,
          ...(body.sip_call_id ? { sipCallId: body.sip_call_id } : {}),
          ...(body.correlation_id ? { correlationId: body.correlation_id } : {}),
        };
        const incoming = await dependencies.callRepository.createIncoming(
          incomingInput,
          body.idempotency_key,
        );
        if (!incoming.duplicate) {
          dependencies.metrics.calls.inc({ tenant: tenant.slug, outcome: 'received' });
          dependencies.metrics.concurrentCalls.inc();
        }
        return reply.code(incoming.duplicate ? 200 : 202).send({
          accepted: true,
          duplicate: incoming.duplicate,
          tenant_id: tenant.id,
          call_id: incoming.call.externalCallId,
          correlation_id: incoming.call.correlationId,
          status: incoming.call.status,
        });
      }

      if (!tenant) return reply.code(404).send({ error: 'tenant_not_found' });
      const call = await dependencies.callRepository.find(tenant.id, body.call_id);
      if (!call) return reply.code(404).send({ error: 'call_not_found' });
      if (body.correlation_id && body.correlation_id !== call.correlationId) {
        return reply.code(409).send({ error: 'correlation_id_mismatch' });
      }
      const target = eventTargetStatus[body.event_type];
      const result = await dependencies.callRepository.recordEvent({
        call,
        eventType: body.event_type,
        source: body.source,
        payload: body.payload,
        ...(body.idempotency_key ? { idempotencyKey: body.idempotency_key } : {}),
        ...(target ? { targetStatus: target } : {}),
        ...(body.failure_code ? { failureCode: body.failure_code } : {}),
        ...(body.failure_reason ? { failureReason: body.failure_reason } : {}),
      });
      if (!result.duplicate) {
        updateEventMetrics(
          dependencies.metrics,
          body.event_type,
          body.failure_code,
          body.source,
          call,
          tenant.slug,
          result.status,
        );
      }
      return reply.code(result.duplicate ? 200 : 202).send({
        accepted: true,
        duplicate: result.duplicate,
        status: result.status,
      });
    },
  );
}

function toInternalRoute(route: TechnicalRoute) {
  const gatewayName = route.connectorConfig['gateway_name'];
  return {
    destination_id: route.destinationId,
    destination_type: route.destinationType,
    label: route.label,
    dial_string: route.dialString,
    timeout_seconds: route.timeoutSeconds,
    failure_policy: route.failurePolicy,
    connector: {
      id: route.connectorId,
      type: route.connectorType,
      name: route.connectorName,
      sip_host: route.sipHost,
      sip_port: route.sipPort,
      transport: route.transport,
      dial_prefix: route.dialPrefix,
      strip_prefix: route.stripPrefix,
      codec_preferences: route.codecPreferences,
      tls_enabled: route.tlsEnabled,
      srtp_enabled: route.srtpEnabled,
      caller_id_policy: route.callerIdPolicy,
      gateway_name: typeof gatewayName === 'string' ? gatewayName : undefined,
    },
  };
}

function updateEventMetrics(
  metrics: GatewayMetrics,
  event: string,
  failureCode: string | undefined,
  source: string,
  call: { startedAt: Date },
  tenant: string,
  status: string,
): void {
  if (event === 'bridged') metrics.transfers.inc({ outcome: 'success' });
  if (event === 'failed') metrics.transfers.inc({ outcome: 'failed' });
  if (event === 'busy' || event === 'no_answer' || event === 'rejected') {
    metrics.pbxFailures.inc({ reason: event });
  } else if (failureCode) {
    metrics.pbxFailures.inc({ reason: failureCode.toLowerCase().slice(0, 32) });
  }
  if (status === 'COMPLETED' || status === 'CANCELLED' || status === 'FAILED') {
    metrics.concurrentCalls.dec();
    const outcome = status.toLowerCase();
    metrics.calls.inc({ tenant, outcome });
    metrics.callDuration.observe(
      { outcome },
      Math.max(0, (Date.now() - call.startedAt.getTime()) / 1000),
    );
  }
  if (event === 'failed' && source === 'elevenlabs') metrics.elevenLabsErrors.inc();
}
