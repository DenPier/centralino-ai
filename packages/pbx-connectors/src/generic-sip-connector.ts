import { applyCallerIdPolicy } from './caller-id-policy.js';
import {
  ConnectorInvariantError,
  ConnectorTenantMismatchError,
  UnsafeDialTargetError,
} from './errors.js';
import {
  CALL_LEG_STATUSES,
  type CallContext,
  type CallLeg,
  type CallLegStatus,
  type CallerIdentity,
  type CallerIdPolicy,
  type NormalizedPBXDestination,
  type PBXConnector,
  type PBXDestination,
  type PBXDestinationType,
  type PBXFailureReason,
  type PBXFeature,
  type PBXHealthStatus,
  type RawPBXFailure,
  type SipCallControl,
  type SipEndpoint,
  type SipTransportProtocol,
} from './types.js';

const DEFAULT_DESTINATION_TYPES = [
  'extension',
  'queue',
  'ring_group',
  'voicemail',
  'operator',
] as const satisfies readonly PBXDestinationType[];

const SAFE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const ABSOLUTE_SAFE_SIP_USER_PATTERN = /^[A-Za-z0-9_+*#.-]+$/;
const DEFAULT_DIAL_PATTERN = /^[+0-9*#]{1,32}$/;
const E164_PATTERN = /^\+[1-9][0-9]{6,14}$/;

export interface GenericSipConnectorConfig {
  readonly id: string;
  readonly tenantId: string;
  readonly sipHost: string;
  readonly sipPort?: number;
  readonly transport?: SipTransportProtocol;
  readonly srtpEnabled?: boolean;
  readonly callerIdPolicy?: CallerIdPolicy;
  /** Removed first, only when present. */
  readonly stripPrefix?: string;
  /** Added after stripPrefix processing. */
  readonly dialPrefix?: string;
  /** Fail closed when stripPrefix was configured but is absent. */
  readonly requireStripPrefix?: boolean;
  readonly allowedDestinationTypes?: readonly PBXDestinationType[];
  readonly allowedDialPattern?: RegExp;
  readonly maxDialAddressLength?: number;
  readonly allowPublicNumbers?: boolean;
  readonly allowDirectSipUris?: boolean;
  readonly allowedSipDomains?: readonly string[];
}

interface ParsedSipUri {
  readonly scheme: 'sip' | 'sips';
  readonly user: string;
  readonly host: string;
  readonly port?: number;
}

function assertSafeId(value: string, label: string): void {
  if (!SAFE_ID_PATTERN.test(value)) {
    throw new ConnectorInvariantError(`${label} must be a bounded identifier`);
  }
}

function assertSafeAddressCharacters(value: string, label: string): void {
  if (
    value.length === 0 ||
    value !== value.trim() ||
    /[\u0000-\u0020\u007f]/u.test(value) ||
    /[\\"<>]/u.test(value)
  ) {
    throw new UnsafeDialTargetError(`${label} contains unsafe characters`);
  }
}

function normalizeHost(hostInput: string): string {
  const host = hostInput.toLowerCase();
  if (host !== host.trim() || host.length === 0 || host.length > 253) {
    throw new ConnectorInvariantError('sipHost is invalid');
  }

  if (/^\[[0-9a-f:.]+\]$/u.test(host)) {
    return host;
  }

  const labels = host.split('.');
  if (
    labels.some(
      (label) =>
        label.length === 0 ||
        label.length > 63 ||
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
    )
  ) {
    throw new ConnectorInvariantError(
      'sipHost must be a hostname, IPv4 address, or bracketed IPv6 address',
    );
  }

  return host;
}

function parseSipUri(uri: string): ParsedSipUri | undefined {
  const match =
    /^(sips?):([A-Za-z0-9_+*#.!~'-]{1,64})@(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::([0-9]{1,5}))?$/iu.exec(
      uri,
    );
  if (match === null) {
    return undefined;
  }

  const scheme = match[1]?.toLowerCase();
  const user = match[2];
  const host = match[3];
  if ((scheme !== 'sip' && scheme !== 'sips') || user === undefined || host === undefined) {
    return undefined;
  }

  const portText = match[4];
  const port = portText === undefined ? undefined : Number(portText);
  if (port !== undefined && (!Number.isSafeInteger(port) || port < 1 || port > 65_535)) {
    return undefined;
  }

  let normalizedHost: string;
  try {
    normalizedHost = normalizeHost(host);
  } catch {
    return undefined;
  }

  return { scheme, user, host: normalizedHost, ...(port === undefined ? {} : { port }) };
}

function cloneSafeRegExp(pattern: RegExp): RegExp {
  const flags = pattern.flags.replace(/[gy]/gu, '');
  return new RegExp(pattern.source, flags);
}

function regexpMatchesEntireValue(pattern: RegExp, value: string): boolean {
  const match = pattern.exec(value);
  return match !== null && match[0] === value;
}

function encodeSipUser(value: string): string {
  // The accepted alphabet is already narrow. '#' needs escaping because it is
  // a URI fragment delimiter even though it is a common dial character.
  return value.replace(/#/gu, '%23');
}

function rawFailureDetails(rawFailure: unknown): {
  status?: number;
  code?: string;
  reason?: string;
} {
  if (typeof rawFailure === 'number') {
    return { status: rawFailure };
  }

  if (typeof rawFailure === 'string') {
    const numeric = Number(rawFailure);
    return Number.isInteger(numeric)
      ? { status: numeric }
      : { code: rawFailure, reason: rawFailure };
  }

  if (rawFailure instanceof Error) {
    const errorWithCode = rawFailure as Error & { code?: unknown };
    return {
      ...(typeof errorWithCode.code === 'string' ? { code: errorWithCode.code } : {}),
      reason: rawFailure.message,
    };
  }

  if (typeof rawFailure !== 'object' || rawFailure === null) {
    return {};
  }

  const failure = rawFailure as RawPBXFailure;
  const status =
    failure.sipStatus ??
    failure.statusCode ??
    (typeof failure.code === 'number' ? failure.code : undefined);
  return {
    ...(status === undefined ? {} : { status }),
    ...(typeof failure.code === 'string' ? { code: failure.code } : {}),
    ...(failure.reason === undefined ? {} : { reason: failure.reason }),
  };
}

export class GenericSipConnector implements PBXConnector {
  public readonly id: string;
  public readonly tenantId: string;
  public readonly connectorType: string = 'generic_sip';
  public readonly endpoint: SipEndpoint;

  readonly #callControl: SipCallControl;
  readonly #callerIdPolicy: CallerIdPolicy;
  readonly #stripPrefix: string | undefined;
  readonly #dialPrefix: string | undefined;
  readonly #requireStripPrefix: boolean;
  readonly #allowedDestinationTypes: ReadonlySet<PBXDestinationType>;
  readonly #allowedDialPattern: RegExp;
  readonly #maxDialAddressLength: number;
  readonly #allowPublicNumbers: boolean;
  readonly #allowDirectSipUris: boolean;
  readonly #allowedSipDomains: ReadonlySet<string>;

  public constructor(config: GenericSipConnectorConfig, callControl: SipCallControl) {
    assertSafeId(config.id, 'connector id');
    assertSafeId(config.tenantId, 'tenant id');

    const port = config.sipPort ?? (config.transport === 'tls' ? 5061 : 5060);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      throw new ConnectorInvariantError('sipPort must be between 1 and 65535');
    }

    const maxDialAddressLength = config.maxDialAddressLength ?? 64;
    if (
      !Number.isSafeInteger(maxDialAddressLength) ||
      maxDialAddressLength < 1 ||
      maxDialAddressLength > 256
    ) {
      throw new ConnectorInvariantError('maxDialAddressLength must be between 1 and 256');
    }

    if (config.stripPrefix !== undefined)
      assertSafeAddressCharacters(config.stripPrefix, 'stripPrefix');
    if (config.dialPrefix !== undefined)
      assertSafeAddressCharacters(config.dialPrefix, 'dialPrefix');
    if (config.requireStripPrefix === true && config.stripPrefix === undefined) {
      throw new ConnectorInvariantError('requireStripPrefix needs a configured stripPrefix');
    }

    this.id = config.id;
    this.tenantId = config.tenantId;
    this.endpoint = {
      host: normalizeHost(config.sipHost),
      port,
      transport: config.transport ?? 'udp',
      srtpEnabled: config.srtpEnabled ?? false,
    };
    this.#callControl = callControl;
    this.#callerIdPolicy = config.callerIdPolicy ?? {
      mode: 'preserve',
      sendPAssertedIdentity: true,
      sendRemotePartyId: false,
    };
    this.#stripPrefix = config.stripPrefix;
    this.#dialPrefix = config.dialPrefix;
    this.#requireStripPrefix = config.requireStripPrefix ?? false;
    this.#allowedDestinationTypes = new Set(
      config.allowedDestinationTypes ?? DEFAULT_DESTINATION_TYPES,
    );
    this.#allowedDialPattern = cloneSafeRegExp(config.allowedDialPattern ?? DEFAULT_DIAL_PATTERN);
    this.#maxDialAddressLength = maxDialAddressLength;
    this.#allowPublicNumbers = config.allowPublicNumbers ?? false;
    this.#allowDirectSipUris = config.allowDirectSipUris ?? false;
    this.#allowedSipDomains = new Set((config.allowedSipDomains ?? []).map(normalizeHost));

    if (this.#allowDirectSipUris && this.#allowedSipDomains.size === 0) {
      throw new ConnectorInvariantError(
        'Direct SIP URIs require a non-empty allowedSipDomains allowlist',
      );
    }
  }

  public normalizeDestination(destination: PBXDestination): NormalizedPBXDestination {
    this.#assertTenant(destination.tenantId);
    assertSafeId(destination.id, 'destination id');
    assertSafeAddressCharacters(destination.address, 'destination address');

    if (
      destination.timeoutMs !== undefined &&
      (!Number.isSafeInteger(destination.timeoutMs) ||
        destination.timeoutMs < 1 ||
        destination.timeoutMs > 300_000)
    ) {
      throw new UnsafeDialTargetError(
        'Destination timeout must be between 1 and 300000 milliseconds',
      );
    }

    if (!this.#allowedDestinationTypes.has(destination.type)) {
      if (
        !(destination.type === 'public_number' && this.#allowPublicNumbers) &&
        !(destination.type === 'sip_uri' && this.#allowDirectSipUris)
      ) {
        throw new UnsafeDialTargetError(
          `Destination type ${destination.type} is not enabled for this connector`,
        );
      }
    }

    const looksLikeSipUri = /^sips?:/iu.test(destination.address);
    if (looksLikeSipUri || destination.type === 'sip_uri') {
      return this.#normalizeDirectSipUri(destination);
    }

    if (destination.type === 'public_number') {
      if (!this.#allowPublicNumbers || !E164_PATTERN.test(destination.address)) {
        throw new UnsafeDialTargetError(
          'Public destinations must be explicitly enabled and use E.164 format',
        );
      }
    }

    let normalizedAddress = destination.address;
    if (this.#stripPrefix !== undefined) {
      if (normalizedAddress.startsWith(this.#stripPrefix)) {
        normalizedAddress = normalizedAddress.slice(this.#stripPrefix.length);
      } else if (this.#requireStripPrefix) {
        throw new UnsafeDialTargetError('Destination does not have the required strip prefix');
      }
    }
    normalizedAddress = `${this.#dialPrefix ?? ''}${normalizedAddress}`;

    if (
      normalizedAddress.length === 0 ||
      normalizedAddress.length > this.#maxDialAddressLength ||
      !ABSOLUTE_SAFE_SIP_USER_PATTERN.test(normalizedAddress) ||
      !regexpMatchesEntireValue(this.#allowedDialPattern, normalizedAddress)
    ) {
      throw new UnsafeDialTargetError(
        'Normalized destination does not match the connector dial policy',
      );
    }

    const scheme = this.endpoint.transport === 'tls' ? 'sips' : 'sip';
    const targetUri = `${scheme}:${encodeSipUser(normalizedAddress)}@${this.endpoint.host}:${this.endpoint.port};transport=${this.endpoint.transport}`;
    return { ...destination, normalizedAddress, targetUri };
  }

  public async dial(
    destination: PBXDestination,
    callerIdentity: CallerIdentity,
    callContext: CallContext,
  ): Promise<CallLeg> {
    this.#assertContext(callContext);
    const normalizedDestination = this.normalizeDestination(destination);
    const appliedCallerIdentity = applyCallerIdPolicy(callerIdentity, this.#callerIdPolicy);
    const callLeg = await this.#callControl.dial({
      connectorId: this.id,
      endpoint: this.endpoint,
      destination: normalizedDestination,
      callerIdentity: appliedCallerIdentity,
      callContext,
    });
    this.#assertReturnedLeg(callLeg, normalizedDestination.targetUri);
    return callLeg;
  }

  public async hangup(callLeg: CallLeg): Promise<void> {
    this.#assertOwnedLeg(callLeg);
    await this.#callControl.hangup(callLeg);
  }

  public async bridge(sourceLeg: CallLeg, destinationLeg: CallLeg): Promise<void> {
    this.#assertTenant(sourceLeg.tenantId);
    this.#assertOwnedLeg(destinationLeg);
    await this.#callControl.bridge(sourceLeg, destinationLeg);
  }

  public async getCallStatus(callLeg: CallLeg): Promise<CallLegStatus> {
    this.#assertOwnedLeg(callLeg);
    const status = await this.#callControl.getCallStatus(callLeg);
    if (!(CALL_LEG_STATUSES as readonly string[]).includes(status)) {
      throw new ConnectorInvariantError('SIP call control returned an invalid call-leg status');
    }
    return status;
  }

  public async transfer(callLeg: CallLeg, destination: PBXDestination): Promise<CallLeg> {
    this.#assertOwnedLeg(callLeg);
    const normalizedDestination = this.normalizeDestination(destination);
    const transferredLeg = await this.#callControl.transfer({
      connectorId: this.id,
      endpoint: this.endpoint,
      callLeg,
      destination: normalizedDestination,
    });
    this.#assertReturnedLeg(transferredLeg, normalizedDestination.targetUri);
    return transferredLeg;
  }

  public async healthCheck(): Promise<PBXHealthStatus> {
    const status = await this.#callControl.healthCheck(this.endpoint);
    if (typeof status.healthy !== 'boolean') {
      throw new ConnectorInvariantError('SIP call control returned an invalid health result');
    }
    return status;
  }

  public mapFailureReason(rawFailure: unknown): PBXFailureReason {
    const { status, code, reason } = rawFailureDetails(rawFailure);

    if (status === 401 || status === 407) return 'authentication_failed';
    if (status === 404 || status === 410 || status === 484) return 'invalid_destination';
    if (status === 408) return 'no_answer';
    if (status === 486 || status === 600) return 'busy';
    if (status === 487) return 'cancelled';
    if (
      status === 403 ||
      status === 603 ||
      (status !== undefined && status >= 600 && status <= 699)
    ) {
      return 'rejected';
    }
    if (
      status === 480 ||
      status === 502 ||
      status === 503 ||
      status === 504 ||
      (status !== undefined && status >= 500 && status <= 599)
    ) {
      return 'unavailable';
    }

    const normalizedCode = code?.toUpperCase();
    if (normalizedCode === 'USER_BUSY') return 'busy';
    if (
      normalizedCode === 'NO_ANSWER' ||
      normalizedCode === 'ALLOTTED_TIMEOUT' ||
      normalizedCode === 'PROGRESS_TIMEOUT'
    ) {
      return 'no_answer';
    }
    if (normalizedCode === 'CALL_REJECTED') return 'rejected';
    if (
      normalizedCode === 'NORMAL_TEMPORARY_FAILURE' ||
      normalizedCode === 'NETWORK_OUT_OF_ORDER' ||
      normalizedCode === 'DESTINATION_OUT_OF_ORDER'
    ) {
      return 'unavailable';
    }
    if (normalizedCode === 'ORIGINATOR_CANCEL') return 'cancelled';
    if (normalizedCode === 'ETIMEDOUT' || normalizedCode === 'ESIPTIMEOUT') return 'no_answer';
    if (
      ['ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND'].includes(
        normalizedCode ?? '',
      )
    ) {
      return 'network_error';
    }
    if (normalizedCode === 'ECANCELLED' || normalizedCode === 'ABORT_ERR') return 'cancelled';

    const normalizedReason = reason?.toLowerCase() ?? '';
    if (normalizedReason.includes('busy')) return 'busy';
    if (normalizedReason.includes('no answer') || normalizedReason.includes('timeout'))
      return 'no_answer';
    if (normalizedReason.includes('reject') || normalizedReason.includes('forbidden'))
      return 'rejected';
    if (normalizedReason.includes('unavailable')) return 'unavailable';
    return 'unknown';
  }

  public supports(feature: PBXFeature): boolean {
    switch (feature) {
      case 'dial':
      case 'hangup':
      case 'bridge':
      case 'call_status':
      case 'transfer':
      case 'blind_transfer':
        return true;
      case 'caller_id_passthrough':
        return this.#callerIdPolicy.mode === 'preserve';
      case 'p_asserted_identity':
        return (
          this.#callerIdPolicy.mode !== 'anonymous' &&
          this.#callerIdPolicy.sendPAssertedIdentity === true
        );
      case 'remote_party_id':
        return (
          this.#callerIdPolicy.mode !== 'anonymous' &&
          this.#callerIdPolicy.sendRemotePartyId === true
        );
      case 'sip_tls':
        return this.endpoint.transport === 'tls';
      case 'srtp':
        return this.endpoint.srtpEnabled;
      case 'public_numbers':
        return this.#allowPublicNumbers;
      case 'direct_sip_uri':
        return this.#allowDirectSipUris;
      case 'technical_did_routing':
        return this.#dialPrefix !== undefined || this.#stripPrefix !== undefined;
      case 'queues':
        return this.#allowedDestinationTypes.has('queue');
      case 'ring_groups':
        return this.#allowedDestinationTypes.has('ring_group');
    }
  }

  #normalizeDirectSipUri(destination: PBXDestination): NormalizedPBXDestination {
    if (!this.#allowDirectSipUris || destination.type !== 'sip_uri') {
      throw new UnsafeDialTargetError('Direct SIP URIs are disabled');
    }

    const parsed = parseSipUri(destination.address);
    if (parsed === undefined || !this.#allowedSipDomains.has(parsed.host)) {
      throw new UnsafeDialTargetError('SIP URI is malformed or its domain is not allowlisted');
    }
    if (parsed.scheme === 'sips' && this.endpoint.transport !== 'tls') {
      throw new UnsafeDialTargetError('A sips URI requires a TLS connector');
    }
    if (
      parsed.user.length > this.#maxDialAddressLength ||
      !ABSOLUTE_SAFE_SIP_USER_PATTERN.test(parsed.user) ||
      !regexpMatchesEntireValue(this.#allowedDialPattern, parsed.user)
    ) {
      throw new UnsafeDialTargetError('SIP URI user does not match the connector dial policy');
    }

    const port = parsed.port ?? (parsed.scheme === 'sips' ? 5061 : 5060);
    const transport = parsed.scheme === 'sips' ? 'tls' : this.endpoint.transport;
    const targetUri = `${parsed.scheme}:${encodeSipUser(parsed.user)}@${parsed.host}:${port};transport=${transport}`;
    return { ...destination, normalizedAddress: parsed.user, targetUri };
  }

  #assertTenant(actualTenantId: string): void {
    if (actualTenantId !== this.tenantId) {
      throw new ConnectorTenantMismatchError(this.tenantId, actualTenantId);
    }
  }

  #assertContext(context: CallContext): void {
    this.#assertTenant(context.tenantId);
    assertSafeId(context.callId, 'call id');
    assertSafeId(context.correlationId, 'correlation id');
  }

  #assertOwnedLeg(callLeg: CallLeg): void {
    this.#assertTenant(callLeg.tenantId);
    if (callLeg.connectorId !== this.id) {
      throw new ConnectorInvariantError(`Call leg ${callLeg.id} is owned by another connector`);
    }
    assertSafeId(callLeg.id, 'call leg id');
  }

  #assertReturnedLeg(callLeg: CallLeg, expectedTarget: string): void {
    this.#assertOwnedLeg(callLeg);
    if (callLeg.remoteTarget !== expectedTarget || !(callLeg.createdAt instanceof Date)) {
      throw new ConnectorInvariantError(
        'SIP call control returned a call leg that violates connector invariants',
      );
    }
  }
}
