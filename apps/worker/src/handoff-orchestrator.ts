import type { FastifyBaseLogger } from 'fastify';
import {
  GenericSipConnector,
  ThreeCxSipConnector,
  AsteriskConnector,
  FreePBXConnector,
  PublicDIDConnector,
  ProprietaryApiConnector,
  type CallLeg,
  type CallerIdPolicy,
  type PBXConnector,
  type PBXDestination,
  type PBXFailureReason,
} from '../../../packages/pbx-connectors/src/index.js';
import type { ControlApiClient, AuthorizedHandoff, AuthorizedRoute } from './control-api-client.js';
import { FreeSwitchSipCallControl } from './freeswitch/call-control.js';
import type { EslClient, EslEvent } from './freeswitch/esl-client.js';
import { WatchedRouteTokenCache } from './watched-route-token-cache.js';

type ActiveHandoff = {
  sourceUuid: string;
  callId: string;
  correlationId: string;
  tenantId: string;
  cancelled: boolean;
  bridged: boolean;
  terminalEventSent: boolean;
  bridgeCommit?: BridgeCommit;
  control?: FreeSwitchSipCallControl;
  connector?: PBXConnector;
  destinationLeg?: CallLeg;
};

type BridgeCommit = {
  promise: Promise<boolean>;
  settle(committed: boolean): void;
};

export class HandoffOrchestrator {
  private readonly activeBySource = new Map<string, ActiveHandoff>();
  private readonly sourceByDestination = new Map<string, string>();
  private readonly processing = new Set<string>();
  private readonly watchedRouteTokens: WatchedRouteTokenCache;

  public constructor(
    private readonly dependencies: {
      esl: EslClient;
      api: ControlApiClient;
      logger: FastifyBaseLogger;
      defaultGateway: string;
      maxFallbacks: number;
      elevenLabsGateway: string;
      watchedHeaderTtlMs: number;
    },
  ) {
    this.watchedRouteTokens = new WatchedRouteTokenCache({
      expectedGateway: dependencies.elevenLabsGateway,
      ttlMs: dependencies.watchedHeaderTtlMs,
    });
  }

  public start(): void {
    this.dependencies.esl.on('event', this.onEvent);
  }

  public stop(): void {
    this.dependencies.esl.off('event', this.onEvent);
    this.watchedRouteTokens.close();
  }

  private readonly onEvent = (event: EslEvent): void => {
    const eventName = event.headers['event-name'];
    if (
      eventName === 'CUSTOM' &&
      event.headers['event-subclass'] === 'sofia::notify_watched_header'
    ) {
      this.observeWatchedRouteToken(event);
    } else if (eventName === 'CHANNEL_PARK' && isHandoffPark(event)) {
      void this.handleHandoff(event).catch((error: unknown) =>
        this.handleUnexpectedError(event, error, 'handoff'),
      );
    } else if (eventName === 'CHANNEL_HANGUP_COMPLETE') {
      void this.handleHangup(event).catch((error: unknown) =>
        this.handleUnexpectedError(event, error, 'hangup'),
      );
    }
  };

  private observeWatchedRouteToken(event: EslEvent): void {
    const result = this.watchedRouteTokens.observe(event);
    if (!result.accepted) {
      this.dependencies.logger.warn(
        {
          rejection_reason: result.reason,
          ai_leg_uuid: safeUuid(event.headers['unique-id']),
          source_uuid: safeUuid(event.headers['channel-call-uuid']),
        },
        'watched REFER token rejected',
      );
      return;
    }
    this.dependencies.logger.debug(
      {
        source_uuid: result.sourceUuid,
        ai_leg_uuid: result.aiLegUuid,
        call_id: result.callId,
        correlation_id: result.correlationId,
        tenant_id: result.tenantId,
        duplicate: result.duplicate,
      },
      'watched REFER token correlated',
    );
  }

  private async handleHandoff(event: EslEvent): Promise<void> {
    const sourceUuid = event.headers['unique-id'];
    if (!sourceUuid || this.processing.has(sourceUuid) || this.activeBySource.has(sourceUuid))
      return;
    this.processing.add(sourceUuid);
    try {
      const directRouteToken =
        event.headers['variable_route_token'] ?? event.headers['variable_sip_h_x-route-token'];
      let routeToken: string | undefined;
      let aiLegUuid = event.headers['variable_ai_leg_uuid'];
      if (directRouteToken) {
        routeToken = directRouteToken;
        this.watchedRouteTokens.discard(sourceUuid);
      } else if (event.headers['variable_handoff_token_source'] === 'watched_header') {
        const watched = this.watchedRouteTokens.consume(event);
        if (!watched.accepted) {
          this.dependencies.logger.warn(
            { source_uuid: sourceUuid, rejection_reason: watched.reason },
            'watched REFER handoff rejected',
          );
        } else {
          routeToken = watched.value.routeToken;
          aiLegUuid = watched.value.aiLegUuid;
        }
      } else {
        this.watchedRouteTokens.discard(sourceUuid);
      }

      const context = extractHandoffContext(event, routeToken);
      if (!context) {
        this.dependencies.logger.warn(
          { source_uuid: sourceUuid },
          'malformed handoff event rejected',
        );
        await this.killRejected(sourceUuid);
        return;
      }
      const active: ActiveHandoff = {
        sourceUuid,
        callId: context.callId,
        correlationId: context.correlationId,
        tenantId: context.tenantId,
        cancelled: false,
        bridged: false,
        terminalEventSent: false,
      };
      // Register before the network call. CHANNEL_HANGUP_COMPLETE must be able
      // to cancel this handoff while route-token authorization is in flight.
      this.activeBySource.set(sourceUuid, active);
      let authorization: AuthorizedHandoff;
      try {
        authorization = await this.dependencies.api.validateHandoff(context);
      } catch (error) {
        this.dependencies.logger.warn(
          {
            err: error,
            source_uuid: sourceUuid,
            call_id: context.callId,
            correlation_id: context.correlationId,
            tenant_id: context.tenantId,
          },
          'handoff authorization rejected',
        );
        if (this.activeBySource.get(sourceUuid) === active) {
          this.activeBySource.delete(sourceUuid);
          await this.killRejected(sourceUuid);
        }
        return;
      }
      if (
        active.cancelled ||
        this.activeBySource.get(sourceUuid) !== active ||
        authorization.call.id !== context.callId ||
        authorization.call.correlation_id !== context.correlationId
      ) {
        if (!active.cancelled) {
          this.dependencies.logger.error(
            { source_uuid: sourceUuid, call_id: context.callId },
            'control API returned a mismatched handoff binding',
          );
          this.activeBySource.delete(sourceUuid);
          await this.killRejected(sourceUuid);
        }
        return;
      }
      await this.tryRoutes(active, authorization, aiLegUuid);
    } finally {
      this.processing.delete(sourceUuid);
    }
  }

  private async tryRoutes(
    active: ActiveHandoff,
    authorization: AuthorizedHandoff,
    aiLegUuid: string | undefined,
  ): Promise<void> {
    const routes = authorization.routes.slice(0, this.dependencies.maxFallbacks);
    let routeIndex = 0;
    let attempts = 0;
    let selectedBy: 'fallback' | 'voicemail' = 'fallback';
    while (routeIndex < routes.length) {
      const route = routes[routeIndex]!;
      const attempt = attempts + 1;
      if (active.cancelled) return;
      if (attempt > 1) {
        await this.eventSafe(active, 'fallback_dialing', {
          attempt,
          destination_id: route.destination_id,
          selected_by: selectedBy,
        });
        if (active.cancelled) return;
      }
      attempts = attempt;
      let connector: PBXConnector | undefined;
      try {
        const control = new FreeSwitchSipCallControl(
          this.dependencies.esl,
          route.connector.gateway_name ?? this.dependencies.defaultGateway,
          async () => {
            await this.eventSafe(active, 'pbx_ringing', {
              attempt,
              destination_id: route.destination_id,
            });
          },
        );
        connector = buildConnector(route, active.tenantId, authorization.call.caller_id, control);
        active.control = control;
        active.connector = connector;
        await this.eventSafe(active, 'pbx_dialing', {
          attempt,
          destination_id: route.destination_id,
          connector_id: route.connector.id,
        });
        if (active.cancelled) return;
        const leg = await connector.dial(
          toDestination(route, active.tenantId),
          { number: authorization.call.caller_id },
          {
            callId: active.sourceUuid,
            correlationId: active.correlationId,
            tenantId: active.tenantId,
          },
        );
        active.destinationLeg = leg;
        this.sourceByDestination.set(leg.id, active.sourceUuid);
        if (active.cancelled) {
          await connector.hangup(leg);
          return;
        }
        await this.eventSafe(active, 'answered', {
          destination_id: route.destination_id,
          destination_leg_id: leg.id,
        });
        if (active.cancelled) return;
        const bridgeCommit = createBridgeCommit();
        active.bridgeCommit = bridgeCommit;
        try {
          const bridgingRecorded = await this.eventSafe(active, 'bridging', {
            destination_leg_id: leg.id,
          });
          if (active.cancelled || this.activeBySource.get(active.sourceUuid) !== active) return;
          if (!bridgingRecorded) throw new Error('Failed to persist BRIDGING state');
          const sourceLeg: CallLeg = {
            id: active.sourceUuid,
            connectorId: 'media',
            tenantId: active.tenantId,
            remoteTarget: 'carrier-leg',
            createdAt: new Date(),
          };
          await connector.bridge(sourceLeg, leg);
          if (active.cancelled || this.activeBySource.get(active.sourceUuid) !== active) return;
          const bridgedRecorded = await this.eventSafe(active, 'bridged', {
            destination_id: route.destination_id,
            destination_leg_id: leg.id,
            fallback_attempt: attempt - 1,
          });
          if (active.cancelled || this.activeBySource.get(active.sourceUuid) !== active) return;
          if (!bridgedRecorded) throw new Error('Failed to persist BRIDGED state');
          active.bridged = true;
          bridgeCommit.settle(true);
        } finally {
          if (active.bridgeCommit === bridgeCommit) delete active.bridgeCommit;
          bridgeCommit.settle(false);
        }
        if (
          aiLegUuid &&
          aiLegUuid !== active.sourceUuid &&
          aiLegUuid !== leg.id &&
          isUuid(aiLegUuid)
        ) {
          await this.dependencies.esl.api(`uuid_kill ${aiLegUuid} NORMAL_CLEARING`).catch(() => '');
        }
        this.dependencies.logger.info(
          {
            call_id: active.callId,
            correlation_id: active.correlationId,
            tenant_id: active.tenantId,
            destination_id: route.destination_id,
            attempt,
          },
          'call handoff bridged',
        );
        return;
      } catch (error) {
        if (connector && active.destinationLeg && active.connector === connector) {
          const failedLeg = active.destinationLeg;
          this.sourceByDestination.delete(failedLeg.id);
          delete active.destinationLeg;
          await connector.hangup(failedLeg).catch(() => undefined);
        }
        let reason: PBXFailureReason = 'unknown';
        try {
          reason = connector?.mapFailureReason(error) ?? 'unknown';
        } catch {
          // A deliberately non-operational connector also rejects failure mapping.
        }
        const policyAction = failurePolicyAction(route, reason);
        this.dependencies.logger.warn(
          {
            err: error,
            call_id: active.callId,
            correlation_id: active.correlationId,
            tenant_id: active.tenantId,
            destination_id: route.destination_id,
            normalized_reason: reason,
            policy_action: policyAction,
            attempt,
          },
          'PBX dial attempt failed',
        );
        if (active.cancelled) return;
        await this.recordDialFailure(active, reason, error);
        if (active.cancelled) return;
        const nextRouteIndex = selectNextAuthorizedRouteIndex(routes, routeIndex, policyAction);
        if (nextRouteIndex === undefined) {
          active.terminalEventSent = true;
          await this.eventSafe(
            active,
            'failed',
            {
              attempts,
              last_destination_id: route.destination_id,
              policy_action: policyAction,
            },
            reason,
            safeErrorMessage(error),
          );
          await this.dependencies.esl
            .api(`uuid_kill ${active.sourceUuid} NORMAL_TEMPORARY_FAILURE`)
            .catch(() => '');
          this.activeBySource.delete(active.sourceUuid);
          return;
        }
        routeIndex = nextRouteIndex;
        selectedBy = policyAction === 'voicemail' ? 'voicemail' : 'fallback';
      }
    }
  }

  private async recordDialFailure(
    active: ActiveHandoff,
    reason: PBXFailureReason,
    error: unknown,
  ): Promise<void> {
    const event =
      reason === 'busy'
        ? 'busy'
        : reason === 'no_answer'
          ? 'no_answer'
          : reason === 'rejected'
            ? 'rejected'
            : null;
    if (event) await this.eventSafe(active, event, {}, reason, safeErrorMessage(error));
  }

  private async handleHangup(event: EslEvent): Promise<void> {
    const uuid = event.headers['unique-id'];
    if (!uuid) return;
    const sourceContext = this.activeBySource.get(uuid);
    if (sourceContext) {
      sourceContext.cancelled = true;
      const shouldRecordTerminal = !sourceContext.terminalEventSent;
      if (shouldRecordTerminal) sourceContext.terminalEventSent = true;
      await sourceContext.control?.cancelPending(sourceContext.correlationId);
      if (sourceContext.destinationLeg && sourceContext.connector) {
        await sourceContext.connector.hangup(sourceContext.destinationLeg).catch(() => undefined);
        this.sourceByDestination.delete(sourceContext.destinationLeg.id);
      }
      if (shouldRecordTerminal) {
        await this.eventSafe(sourceContext, sourceContext.bridged ? 'completed' : 'caller_hangup', {
          hangup_cause: event.headers['hangup-cause'] ?? 'unknown',
          initiated_by: 'caller',
        });
      }
      this.activeBySource.delete(uuid);
      return;
    }
    const sourceUuid = this.sourceByDestination.get(uuid);
    if (!sourceUuid) return;
    const active = this.activeBySource.get(sourceUuid);
    if (!active) return;
    const bridgeCommit = active.bridgeCommit;
    if (bridgeCommit) {
      const committed = await bridgeCommit.promise;
      if (!committed || active.cancelled || this.activeBySource.get(sourceUuid) !== active) {
        this.sourceByDestination.delete(uuid);
        if (active.destinationLeg?.id === uuid) delete active.destinationLeg;
        return;
      }
    }
    if (!active.bridged) {
      this.sourceByDestination.delete(uuid);
      if (active.destinationLeg?.id === uuid) delete active.destinationLeg;
      return;
    }
    if (!active.terminalEventSent) {
      active.terminalEventSent = true;
      await this.eventSafe(active, 'destination_hangup', {
        hangup_cause: event.headers['hangup-cause'] ?? 'unknown',
      });
    }
    this.sourceByDestination.delete(uuid);
    this.activeBySource.delete(sourceUuid);
  }

  private async eventSafe(
    active: ActiveHandoff,
    eventType: string,
    payload: Record<string, unknown>,
    failureCode?: string,
    failureReason?: string,
  ): Promise<boolean> {
    try {
      await this.dependencies.api.event({
        tenantId: active.tenantId,
        callId: active.callId,
        correlationId: active.correlationId,
        eventType,
        payload,
        ...(failureCode ? { failureCode } : {}),
        ...(failureReason ? { failureReason } : {}),
      });
      return true;
    } catch (error) {
      this.dependencies.logger.error(
        {
          err: error,
          call_id: active.callId,
          correlation_id: active.correlationId,
          event_type: eventType,
        },
        'failed to persist call event',
      );
      return false;
    }
  }

  private async killRejected(uuid: string): Promise<void> {
    if (isUuid(uuid))
      await this.dependencies.esl.api(`uuid_kill ${uuid} CALL_REJECTED`).catch(() => '');
  }

  private async handleUnexpectedError(
    event: EslEvent,
    error: unknown,
    operation: 'handoff' | 'hangup',
  ): Promise<void> {
    const sourceUuid = event.headers['unique-id'];
    this.dependencies.logger.error(
      { err: error, operation, source_uuid: safeUuid(sourceUuid) },
      'unexpected handoff orchestration error',
    );
    if (!sourceUuid || !isUuid(sourceUuid)) return;
    const active = this.activeBySource.get(sourceUuid);
    if (active) {
      active.cancelled = true;
      if (!active.terminalEventSent) {
        active.terminalEventSent = true;
        await this.eventSafe(
          active,
          'failed',
          { operation },
          'orchestration_error',
          safeErrorMessage(error),
        );
      }
      this.activeBySource.delete(sourceUuid);
    }
    await this.killRejected(sourceUuid);
  }
}

function buildConnector(
  route: AuthorizedRoute,
  tenantId: string,
  callerId: string,
  control: FreeSwitchSipCallControl,
): PBXConnector {
  const base = {
    id: route.connector.id,
    tenantId,
    sipHost: route.connector.sip_host,
    sipPort: route.connector.sip_port,
    transport: route.connector.transport,
    srtpEnabled: route.connector.srtp_enabled,
    callerIdPolicy: /^[+0-9]{1,20}$/.test(callerId)
      ? parseCallerIdPolicy(route.connector.caller_id_policy)
      : ({ mode: 'anonymous' } as const),
    ...(route.connector.strip_prefix ? { stripPrefix: route.connector.strip_prefix } : {}),
    ...(route.connector.dial_prefix ? { dialPrefix: route.connector.dial_prefix } : {}),
    allowedDestinationTypes: [route.destination_type],
    allowedDialPattern: /^[0-9*#]{1,32}$/,
  };
  switch (route.connector.type) {
    case 'generic_sip':
      return new GenericSipConnector(base, control);
    case '3cx':
      return new ThreeCxSipConnector(base, control);
    case 'asterisk':
      return new AsteriskConnector(route.connector.id, tenantId);
    case 'freepbx':
      return new FreePBXConnector(route.connector.id, tenantId);
    case 'public_did':
      return new PublicDIDConnector(route.connector.id, tenantId);
    case 'proprietary_api':
      return new ProprietaryApiConnector(route.connector.id, tenantId);
    default:
      throw new Error(`Unsupported PBX connector type: ${route.connector.type}`);
  }
}

function toDestination(route: AuthorizedRoute, tenantId: string): PBXDestination {
  return {
    id: route.destination_id,
    tenantId,
    type: route.destination_type,
    address: route.dial_string,
    timeoutMs: route.timeout_seconds * 1000,
  };
}

type AuthorizedFailurePolicyAction =
  AuthorizedRoute['failure_policy'][keyof AuthorizedRoute['failure_policy']];

function failurePolicyAction(
  route: AuthorizedRoute,
  reason: PBXFailureReason,
): AuthorizedFailurePolicyAction {
  switch (reason) {
    case 'busy':
    case 'no_answer':
    case 'rejected':
    case 'unavailable':
      return route.failure_policy[reason];
    case 'network_error':
      return route.failure_policy.unavailable;
    default:
      // Authentication, malformed destinations and unknown technical failures
      // are never eligible for an implicit fallback.
      return 'fail';
  }
}

function selectNextAuthorizedRouteIndex(
  routes: readonly AuthorizedRoute[],
  currentIndex: number,
  action: AuthorizedFailurePolicyAction,
): number | undefined {
  if (action === 'fail') return undefined;
  if (action === 'fallback') {
    const next = currentIndex + 1;
    return next < routes.length ? next : undefined;
  }
  for (let index = currentIndex + 1; index < routes.length; index += 1) {
    if (routes[index]?.destination_type === 'voicemail') return index;
  }
  return undefined;
}

function parseCallerIdPolicy(value: Record<string, unknown>): CallerIdPolicy {
  if (
    value['from'] === 'original' &&
    typeof value['pai'] === 'boolean' &&
    typeof value['rpid'] === 'boolean' &&
    hasOnlyKeys(value, ['from', 'pai', 'rpid'])
  ) {
    return {
      mode: 'preserve',
      sendPAssertedIdentity: value['pai'],
      sendRemotePartyId: value['rpid'],
    };
  }
  if (
    value['mode'] === 'anonymous' &&
    hasOnlyKeys(value, ['mode', 'displayName']) &&
    (value['displayName'] === undefined || isSafeCallerDisplayName(value['displayName']))
  ) {
    return {
      mode: 'anonymous',
      ...(typeof value['displayName'] === 'string' ? { displayName: value['displayName'] } : {}),
    };
  }
  if (
    value['mode'] === 'preserve' &&
    hasOnlyKeys(value, ['mode', 'sendPAssertedIdentity', 'sendRemotePartyId']) &&
    isOptionalBoolean(value['sendPAssertedIdentity']) &&
    isOptionalBoolean(value['sendRemotePartyId'])
  ) {
    return {
      mode: 'preserve',
      sendPAssertedIdentity: value['sendPAssertedIdentity'] === true,
      sendRemotePartyId: value['sendRemotePartyId'] === true,
    };
  }
  if (
    value['mode'] === 'fixed' &&
    hasOnlyKeys(value, ['mode', 'identity', 'sendPAssertedIdentity', 'sendRemotePartyId']) &&
    isOptionalBoolean(value['sendPAssertedIdentity']) &&
    isOptionalBoolean(value['sendRemotePartyId']) &&
    typeof value['identity'] === 'object' &&
    value['identity'] !== null &&
    hasOnlyKeys(value['identity'] as Record<string, unknown>, ['number', 'displayName']) &&
    typeof (value['identity'] as Record<string, unknown>)['number'] === 'string' &&
    /^\+?[0-9]{1,20}$/.test(String((value['identity'] as Record<string, unknown>)['number'])) &&
    ((value['identity'] as Record<string, unknown>)['displayName'] === undefined ||
      isSafeCallerDisplayName((value['identity'] as Record<string, unknown>)['displayName']))
  ) {
    const identity = value['identity'] as Record<string, unknown>;
    return {
      mode: 'fixed',
      identity: {
        number: String(identity['number']),
        ...(typeof identity['displayName'] === 'string'
          ? { displayName: identity['displayName'] }
          : {}),
      },
      sendPAssertedIdentity: value['sendPAssertedIdentity'] === true,
      sendRemotePartyId: value['sendRemotePartyId'] === true,
    };
  }
  throw new Error('Invalid caller ID policy received from control API');
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedKeys = new Set(allowed);
  return Object.keys(value).every((key) => allowedKeys.has(key));
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isSafeCallerDisplayName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 80 &&
    !/[\u0000-\u001f\u007f"\\]/u.test(value)
  );
}

function isHandoffPark(event: EslEvent): boolean {
  return (
    event.headers['variable_handoff_requested'] === 'true' ||
    event.headers['caller-destination-number'] === 'handoff' ||
    event.headers['variable_destination_number'] === 'handoff'
  );
}

function extractHandoffContext(event: EslEvent): {
  tenantId: string;
  callId: string;
  correlationId: string;
  routeToken: string;
  conversationId?: string;
} | null;
function extractHandoffContext(
  event: EslEvent,
  suppliedRouteToken: string | undefined,
): {
  tenantId: string;
  callId: string;
  correlationId: string;
  routeToken: string;
  conversationId?: string;
} | null;
function extractHandoffContext(
  event: EslEvent,
  suppliedRouteToken?: string,
): {
  tenantId: string;
  callId: string;
  correlationId: string;
  routeToken: string;
  conversationId?: string;
} | null {
  const tenantId = event.headers['variable_tenant_id'];
  const callId = event.headers['variable_call_id'];
  const correlationId = event.headers['variable_correlation_id'];
  const routeToken =
    suppliedRouteToken ??
    event.headers['variable_route_token'] ??
    event.headers['variable_sip_h_x-route-token'];
  const conversationId = event.headers['variable_elevenlabs_conversation_id'];
  if (
    !tenantId ||
    tenantId.length > 64 ||
    !callId ||
    callId.length > 255 ||
    !correlationId ||
    !isUuid(correlationId) ||
    !routeToken ||
    !/^[A-Za-z0-9_-]{43}$/.test(routeToken)
  )
    return null;
  return {
    tenantId,
    callId,
    correlationId,
    routeToken,
    ...(conversationId && conversationId.length <= 255 ? { conversationId } : {}),
  };
}

function safeUuid(value: string | undefined): string | undefined {
  return value && isUuid(value) ? value : undefined;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function safeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 256) : 'unknown PBX failure';
}

function createBridgeCommit(): BridgeCommit {
  let resolve!: (committed: boolean) => void;
  let settled = false;
  const promise = new Promise<boolean>((done) => {
    resolve = done;
  });
  return {
    promise,
    settle(committed) {
      if (settled) return;
      settled = true;
      resolve(committed);
    },
  };
}
