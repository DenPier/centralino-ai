import { ConnectorInvariantError } from './errors.js';
import { GenericSipConnector, type GenericSipConnectorConfig } from './generic-sip-connector.js';
import type { PBXDestinationType, PBXFeature, SipCallControl } from './types.js';

const THREE_CX_DESTINATION_TYPES = [
  'extension',
  'queue',
  'ring_group',
  'voicemail',
  'operator',
] as const satisfies readonly PBXDestinationType[];

export interface ThreeCxSipConnectorConfig extends GenericSipConnectorConfig {
  /**
   * Optional namespace used for technical DIDs (for example 880 + 203).
   * Generic `dialPrefix`/`stripPrefix` remain available for explicit setups.
   */
  readonly technicalPrefix?: string;
  readonly technicalPrefixMode?: 'prepend' | 'strip';
}

function translateThreeCxConfig(config: ThreeCxSipConnectorConfig): GenericSipConnectorConfig {
  if (config.technicalPrefix === undefined) {
    return {
      ...config,
      allowedDestinationTypes: config.allowedDestinationTypes ?? THREE_CX_DESTINATION_TYPES,
      allowedDialPattern: config.allowedDialPattern ?? /^[0-9]{1,32}$/,
    };
  }

  const mode = config.technicalPrefixMode ?? 'prepend';
  if (mode === 'prepend' && config.dialPrefix !== undefined) {
    throw new ConnectorInvariantError(
      'technicalPrefix in prepend mode cannot be combined with dialPrefix',
    );
  }
  if (mode === 'strip' && config.stripPrefix !== undefined) {
    throw new ConnectorInvariantError(
      'technicalPrefix in strip mode cannot be combined with stripPrefix',
    );
  }

  return {
    ...config,
    allowedDestinationTypes: config.allowedDestinationTypes ?? THREE_CX_DESTINATION_TYPES,
    allowedDialPattern: config.allowedDialPattern ?? /^[0-9]{1,32}$/,
    ...(mode === 'prepend'
      ? { dialPrefix: config.technicalPrefix }
      : { stripPrefix: config.technicalPrefix, requireStripPrefix: true }),
  };
}

/** 3CX integration through a standard SIP trunk; no Call Control API required. */
export class ThreeCxSipConnector extends GenericSipConnector {
  public override readonly connectorType: string = '3cx_sip';

  public constructor(config: ThreeCxSipConnectorConfig, callControl: SipCallControl) {
    super(translateThreeCxConfig(config), callControl);
  }

  public override supports(feature: PBXFeature): boolean {
    if (feature === 'technical_did_routing' || feature === 'queues' || feature === 'ring_groups') {
      return true;
    }
    return super.supports(feature);
  }
}

export { ThreeCxSipConnector as ThreeCXSipConnector };
