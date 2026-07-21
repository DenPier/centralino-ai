import type { EslEvent } from './freeswitch/esl-client.js';

const ROUTE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const TENANT_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,63})$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_ENTRIES = 10_000;

type WatchedRouteToken = {
  routeToken: string;
  sourceUuid: string;
  aiLegUuid: string;
  tenantId: string;
  callId: string;
  correlationId: string;
  expiresAt: number;
};

type CacheEntry = WatchedRouteToken & { expiryTimer: NodeJS.Timeout };

export type WatchedTokenRejectionReason =
  | 'event_type'
  | 'header_name'
  | 'token_format'
  | 'sip_method'
  | 'direction'
  | 'gateway'
  | 'watch_configuration'
  | 'source_correlation'
  | 'tenant'
  | 'transfer_context'
  | 'conflict'
  | 'capacity'
  | 'missing'
  | 'expired'
  | 'park_correlation';

export type ObserveWatchedTokenResult =
  | {
      accepted: true;
      duplicate: boolean;
      sourceUuid: string;
      aiLegUuid: string;
      tenantId: string;
      callId: string;
      correlationId: string;
    }
  | { accepted: false; reason: WatchedTokenRejectionReason };

export type ConsumeWatchedTokenResult =
  | { accepted: true; value: WatchedRouteToken }
  | { accepted: false; reason: WatchedTokenRejectionReason };

/**
 * Holds a REFER token only for the narrow interval between Sofia's watched
 * header event and the caller A-leg entering the transfer dialplan. Entries
 * are local to the worker, bounded, short lived and consumed at most once.
 */
export class WatchedRouteTokenCache {
  private readonly entries = new Map<string, CacheEntry>();

  public constructor(
    private readonly options: {
      expectedGateway: string;
      ttlMs: number;
      now?: () => number;
    },
  ) {}

  public observe(event: EslEvent): ObserveWatchedTokenResult {
    const parsed = parseWatchedTokenEvent(event, this.options.expectedGateway);
    if (!parsed.accepted) return parsed;

    const now = this.now();
    const existing = this.entries.get(parsed.value.sourceUuid);
    if (existing && existing.expiresAt > now) {
      if (!sameObservation(existing, parsed.value)) {
        this.delete(parsed.value.sourceUuid);
        return { accepted: false, reason: 'conflict' };
      }
      return observationResult(parsed.value, true);
    }
    if (existing) this.delete(parsed.value.sourceUuid);
    if (this.entries.size >= MAX_ENTRIES) return { accepted: false, reason: 'capacity' };

    const expiresAt = now + this.options.ttlMs;
    const expiryTimer = setTimeout(() => {
      const current = this.entries.get(parsed.value.sourceUuid);
      if (current?.expiresAt === expiresAt) this.entries.delete(parsed.value.sourceUuid);
    }, this.options.ttlMs);
    expiryTimer.unref();
    this.entries.set(parsed.value.sourceUuid, { ...parsed.value, expiresAt, expiryTimer });
    return observationResult(parsed.value, false);
  }

  public consume(event: EslEvent): ConsumeWatchedTokenResult {
    const sourceUuid = event.headers['unique-id'];
    if (!sourceUuid || !UUID_PATTERN.test(sourceUuid))
      return { accepted: false, reason: 'park_correlation' };

    const entry = this.entries.get(sourceUuid);
    if (!entry) return { accepted: false, reason: 'missing' };
    this.delete(sourceUuid);
    if (entry.expiresAt <= this.now()) return { accepted: false, reason: 'expired' };

    const destination =
      event.headers['variable_destination_number'] ?? event.headers['caller-destination-number'];
    const channelCallUuid = event.headers['channel-call-uuid'];
    if (
      event.headers['event-name'] !== 'CHANNEL_PARK' ||
      event.headers['variable_handoff_requested'] !== 'true' ||
      event.headers['variable_handoff_token_source'] !== 'watched_header' ||
      event.headers['variable_allow_watched_handoff'] !== 'true' ||
      event.headers['variable_transfer_source_uuid'] !== sourceUuid ||
      destination !== 'handoff' ||
      event.headers['variable_call_id'] !== entry.callId ||
      event.headers['variable_correlation_id'] !== entry.correlationId ||
      event.headers['variable_tenant_id'] !== entry.tenantId ||
      (channelCallUuid !== undefined && channelCallUuid !== sourceUuid)
    ) {
      return { accepted: false, reason: 'park_correlation' };
    }
    return {
      accepted: true,
      value: {
        routeToken: entry.routeToken,
        sourceUuid: entry.sourceUuid,
        aiLegUuid: entry.aiLegUuid,
        tenantId: entry.tenantId,
        callId: entry.callId,
        correlationId: entry.correlationId,
        expiresAt: entry.expiresAt,
      },
    };
  }

  public discard(sourceUuid: string): void {
    this.delete(sourceUuid);
  }

  public close(): void {
    for (const entry of this.entries.values()) clearTimeout(entry.expiryTimer);
    this.entries.clear();
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private delete(sourceUuid: string): void {
    const entry = this.entries.get(sourceUuid);
    if (entry) clearTimeout(entry.expiryTimer);
    this.entries.delete(sourceUuid);
  }
}

export function parseWatchedTokenEvent(
  event: EslEvent,
  expectedGateway: string,
):
  | {
      accepted: true;
      value: Omit<WatchedRouteToken, 'expiresAt'>;
    }
  | { accepted: false; reason: WatchedTokenRejectionReason } {
  const headers = event.headers;
  if (
    headers['event-name'] !== 'CUSTOM' ||
    headers['event-subclass'] !== 'sofia::notify_watched_header'
  )
    return { accepted: false, reason: 'event_type' };
  if (headers['header-name']?.toLowerCase() !== 'x-route-token')
    return { accepted: false, reason: 'header_name' };

  const routeToken = headers['header-value'];
  if (!routeToken || !ROUTE_TOKEN_PATTERN.test(routeToken))
    return { accepted: false, reason: 'token_format' };

  const sipMessage = headers['sip-message'];
  if (
    !sipMessage ||
    sipMessage.length > 2048 ||
    /[\r\n\0]/.test(sipMessage) ||
    !/^REFER[ \t]+sip:[^ \t]+[ \t]+SIP\/2\.0$/.test(sipMessage)
  )
    return { accepted: false, reason: 'sip_method' };
  if (headers['call-direction'] !== 'outbound') return { accepted: false, reason: 'direction' };
  if (headers['variable_sip_gateway_name'] !== expectedGateway)
    return { accepted: false, reason: 'gateway' };
  if (
    headers['variable_sip_watch_headers']?.toLowerCase() !== 'x-route-token' ||
    headers['variable_force_transfer_context'] !== 'transfer_handler'
  )
    return { accepted: false, reason: 'watch_configuration' };

  const aiLegUuid = headers['unique-id'];
  const sourceUuid = headers['channel-call-uuid'];
  const callId = headers['variable_call_id'];
  const correlationId = headers['variable_correlation_id'];
  if (
    !aiLegUuid ||
    !sourceUuid ||
    !UUID_PATTERN.test(aiLegUuid) ||
    !UUID_PATTERN.test(sourceUuid) ||
    aiLegUuid === sourceUuid ||
    headers['other-leg-unique-id'] !== sourceUuid ||
    headers['variable_originator'] !== sourceUuid ||
    callId !== sourceUuid ||
    correlationId !== sourceUuid
  )
    return { accepted: false, reason: 'source_correlation' };

  const tenantId = headers['variable_tenant_id'];
  if (!tenantId || !TENANT_PATTERN.test(tenantId)) return { accepted: false, reason: 'tenant' };

  return {
    accepted: true,
    value: { routeToken, sourceUuid, aiLegUuid, tenantId, callId, correlationId },
  };
}

function observationResult(
  value: Omit<WatchedRouteToken, 'expiresAt'>,
  duplicate: boolean,
): ObserveWatchedTokenResult {
  return {
    accepted: true,
    duplicate,
    sourceUuid: value.sourceUuid,
    aiLegUuid: value.aiLegUuid,
    tenantId: value.tenantId,
    callId: value.callId,
    correlationId: value.correlationId,
  };
}

function sameObservation(
  left: Omit<CacheEntry, 'expiryTimer' | 'expiresAt'>,
  right: Omit<WatchedRouteToken, 'expiresAt'>,
): boolean {
  return (
    left.routeToken === right.routeToken &&
    left.sourceUuid === right.sourceUuid &&
    left.aiLegUuid === right.aiLegUuid &&
    left.tenantId === right.tenantId &&
    left.callId === right.callId &&
    left.correlationId === right.correlationId
  );
}
