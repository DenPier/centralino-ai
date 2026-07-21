import { ConnectorNotImplementedError } from './errors.js';
import type {
  CallContext,
  CallLeg,
  CallLegStatus,
  CallerIdentity,
  NormalizedPBXDestination,
  PBXConnector,
  PBXDestination,
  PBXFailureReason,
  PBXFeature,
  PBXHealthStatus,
} from './types.js';

/**
 * Deliberately non-operational. These types reserve extension points without
 * returning invented call legs or misleading healthy statuses.
 */
abstract class NotImplementedConnector implements PBXConnector {
  public abstract readonly connectorType: string;

  public constructor(
    public readonly id: string,
    public readonly tenantId: string,
  ) {}

  public async dial(
    _destination: PBXDestination,
    _callerIdentity: CallerIdentity,
    _callContext: CallContext,
  ): Promise<CallLeg> {
    throw this.#error('dial');
  }

  public async hangup(_callLeg: CallLeg): Promise<void> {
    throw this.#error('hangup');
  }

  public async bridge(_sourceLeg: CallLeg, _destinationLeg: CallLeg): Promise<void> {
    throw this.#error('bridge');
  }

  public async getCallStatus(_callLeg: CallLeg): Promise<CallLegStatus> {
    throw this.#error('getCallStatus');
  }

  public async transfer(_callLeg: CallLeg, _destination: PBXDestination): Promise<CallLeg> {
    throw this.#error('transfer');
  }

  public async healthCheck(): Promise<PBXHealthStatus> {
    throw this.#error('healthCheck');
  }

  public normalizeDestination(_destination: PBXDestination): NormalizedPBXDestination {
    throw this.#error('normalizeDestination');
  }

  public mapFailureReason(_rawFailure: unknown): PBXFailureReason {
    throw this.#error('mapFailureReason');
  }

  public supports(_feature: PBXFeature): boolean {
    throw this.#error('supports');
  }

  #error(operation: string): ConnectorNotImplementedError {
    return new ConnectorNotImplementedError(this.connectorType, operation);
  }
}

/** TODO: implement through ARI/AMI or use GenericSipConnector for a SIP-only trunk. */
export class AsteriskConnector extends NotImplementedConnector {
  public readonly connectorType = 'asterisk';
}

/** TODO: implement through its supported control surface; SIP-only deployments can use GenericSipConnector. */
export class FreePBXConnector extends NotImplementedConnector {
  public readonly connectorType = 'freepbx';
}

/** TODO: add an allowlisted carrier adapter and explicit E.164 authorization policy. */
export class PublicDIDConnector extends NotImplementedConnector {
  public readonly connectorType = 'public_did';
}

/** TODO: define a vendor-specific authenticated client and failure model. */
export class ProprietaryApiConnector extends NotImplementedConnector {
  public readonly connectorType = 'proprietary_api';
}

export { FreePBXConnector as FreePbxConnector, PublicDIDConnector as PublicDidConnector };
