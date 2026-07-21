export const PBX_DESTINATION_TYPES = [
  'extension',
  'queue',
  'ring_group',
  'voicemail',
  'public_number',
  'sip_uri',
  'operator',
  'external_api',
] as const;

export type PBXDestinationType = (typeof PBX_DESTINATION_TYPES)[number];

export interface PBXDestination {
  readonly id: string;
  readonly tenantId: string;
  readonly type: PBXDestinationType;
  /** Trusted directory value, never an address supplied directly by the voice model. */
  readonly address: string;
  readonly timeoutMs?: number;
}

export interface NormalizedPBXDestination extends PBXDestination {
  /** Address after configured strip/prepend rules, before URI encoding. */
  readonly normalizedAddress: string;
  /** Fully validated target consumed by the SIP/media control plane. */
  readonly targetUri: string;
}

export interface CallerIdentity {
  readonly number: string;
  readonly displayName?: string;
}

export interface AppliedCallerIdentity {
  readonly from: CallerIdentity;
  readonly pAssertedIdentity?: CallerIdentity;
  readonly remotePartyId?: CallerIdentity;
  readonly privacy: boolean;
}

interface CallerIdHeaderOptions {
  readonly sendPAssertedIdentity?: boolean;
  readonly sendRemotePartyId?: boolean;
}

export type CallerIdPolicy =
  | ({ readonly mode: 'preserve' } & CallerIdHeaderOptions)
  | ({ readonly mode: 'fixed'; readonly identity: CallerIdentity } & CallerIdHeaderOptions)
  | { readonly mode: 'anonymous'; readonly displayName?: string };

export interface CallContext {
  readonly callId: string;
  readonly correlationId: string;
  readonly tenantId: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export const CALL_LEG_STATUSES = [
  'dialing',
  'ringing',
  'answered',
  'held',
  'bridged',
  'completed',
  'failed',
] as const;

export type CallLegStatus = (typeof CALL_LEG_STATUSES)[number];

export interface CallLeg {
  readonly id: string;
  readonly connectorId: string;
  readonly tenantId: string;
  readonly remoteTarget: string;
  readonly createdAt: Date;
}

export interface PBXHealthStatus {
  readonly healthy: boolean;
  readonly latencyMs?: number;
  /** Safe operational detail; transports must not return credentials here. */
  readonly detail?: string;
}

export const PBX_FAILURE_REASONS = [
  'busy',
  'no_answer',
  'rejected',
  'unavailable',
  'authentication_failed',
  'invalid_destination',
  'cancelled',
  'network_error',
  'unknown',
] as const;

export type PBXFailureReason = (typeof PBX_FAILURE_REASONS)[number];

export interface RawPBXFailure {
  readonly sipStatus?: number;
  readonly statusCode?: number;
  readonly code?: string | number;
  readonly reason?: string;
}

export const PBX_FEATURES = [
  'dial',
  'hangup',
  'bridge',
  'call_status',
  'transfer',
  'blind_transfer',
  'caller_id_passthrough',
  'p_asserted_identity',
  'remote_party_id',
  'sip_tls',
  'srtp',
  'public_numbers',
  'direct_sip_uri',
  'technical_did_routing',
  'queues',
  'ring_groups',
] as const;

export type PBXFeature = (typeof PBX_FEATURES)[number];

export type SipTransportProtocol = 'udp' | 'tcp' | 'tls';

export interface SipEndpoint {
  readonly host: string;
  readonly port: number;
  readonly transport: SipTransportProtocol;
  readonly srtpEnabled: boolean;
}

export interface SipDialRequest {
  readonly connectorId: string;
  readonly endpoint: SipEndpoint;
  readonly destination: NormalizedPBXDestination;
  readonly callerIdentity: AppliedCallerIdentity;
  readonly callContext: CallContext;
}

export interface SipTransferRequest {
  readonly connectorId: string;
  readonly endpoint: SipEndpoint;
  readonly callLeg: CallLeg;
  readonly destination: NormalizedPBXDestination;
}

/**
 * Boundary implemented by the FreeSWITCH control-plane integration. Connector
 * classes perform policy/normalization and never pretend to be a SIP stack.
 */
export interface SipCallControl {
  dial(request: SipDialRequest): Promise<CallLeg>;
  hangup(callLeg: CallLeg): Promise<void>;
  bridge(sourceLeg: CallLeg, destinationLeg: CallLeg): Promise<void>;
  getCallStatus(callLeg: CallLeg): Promise<CallLegStatus>;
  transfer(request: SipTransferRequest): Promise<CallLeg>;
  healthCheck(endpoint: SipEndpoint): Promise<PBXHealthStatus>;
}

export interface PBXConnector {
  readonly id: string;
  readonly tenantId: string;
  readonly connectorType: string;

  dial(
    destination: PBXDestination,
    callerIdentity: CallerIdentity,
    callContext: CallContext,
  ): Promise<CallLeg>;
  hangup(callLeg: CallLeg): Promise<void>;
  bridge(sourceLeg: CallLeg, destinationLeg: CallLeg): Promise<void>;
  getCallStatus(callLeg: CallLeg): Promise<CallLegStatus>;
  transfer(callLeg: CallLeg, destination: PBXDestination): Promise<CallLeg>;
  healthCheck(): Promise<PBXHealthStatus>;
  normalizeDestination(destination: PBXDestination): NormalizedPBXDestination;
  mapFailureReason(rawFailure: unknown): PBXFailureReason;
  supports(feature: PBXFeature): boolean;
}
