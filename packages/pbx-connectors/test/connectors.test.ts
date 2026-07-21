import { describe, expect, it } from 'vitest';

import {
  AsteriskConnector,
  ConnectorNotImplementedError,
  ConnectorTenantMismatchError,
  FreePBXConnector,
  GenericSipConnector,
  ProprietaryApiConnector,
  PublicDIDConnector,
  ThreeCxSipConnector,
  UnsafeDialTargetError,
  applyCallerIdPolicy,
  type CallLeg,
  type CallLegStatus,
  type PBXDestination,
  type PBXHealthStatus,
  type SipCallControl,
  type SipDialRequest,
  type SipEndpoint,
  type SipTransferRequest,
} from '../src/index.js';

class RecordingCallControl implements SipCallControl {
  public readonly dialRequests: SipDialRequest[] = [];
  public readonly transferRequests: SipTransferRequest[] = [];

  public async dial(request: SipDialRequest): Promise<CallLeg> {
    this.dialRequests.push(request);
    return {
      id: `leg-${this.dialRequests.length}`,
      connectorId: request.connectorId,
      tenantId: request.callContext.tenantId,
      remoteTarget: request.destination.targetUri,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    };
  }

  public async hangup(_callLeg: CallLeg): Promise<void> {}

  public async bridge(_sourceLeg: CallLeg, _destinationLeg: CallLeg): Promise<void> {}

  public async getCallStatus(_callLeg: CallLeg): Promise<CallLegStatus> {
    return 'ringing';
  }

  public async transfer(request: SipTransferRequest): Promise<CallLeg> {
    this.transferRequests.push(request);
    return {
      ...request.callLeg,
      remoteTarget: request.destination.targetUri,
    };
  }

  public async healthCheck(_endpoint: SipEndpoint): Promise<PBXHealthStatus> {
    return { healthy: true, latencyMs: 3 };
  }
}

const extension = (address = '203', tenantId = 'tenant-a'): PBXDestination => ({
  id: 'destination-1',
  tenantId,
  type: 'extension',
  address,
  timeoutMs: 20_000,
});

describe('GenericSipConnector', () => {
  it('normalizes strip/prepend rules and creates only a fixed-domain dial target', () => {
    const connector = new GenericSipConnector(
      {
        id: 'connector-1',
        tenantId: 'tenant-a',
        sipHost: 'pbx.internal',
        transport: 'tcp',
        stripPrefix: '0',
        dialPrefix: '880',
      },
      new RecordingCallControl(),
    );

    expect(connector.normalizeDestination(extension('0203'))).toMatchObject({
      normalizedAddress: '880203',
      targetUri: 'sip:880203@pbx.internal:5060;transport=tcp',
    });
  });

  it('applies caller-ID policy as structured identities during dial', async () => {
    const callControl = new RecordingCallControl();
    const connector = new GenericSipConnector(
      {
        id: 'connector-1',
        tenantId: 'tenant-a',
        sipHost: 'pbx.internal',
        callerIdPolicy: {
          mode: 'preserve',
          sendPAssertedIdentity: true,
          sendRemotePartyId: true,
        },
      },
      callControl,
    );

    await connector.dial(
      extension(),
      { number: '+393331234567', displayName: 'Cliente' },
      { callId: 'call-1', correlationId: 'correlation-1', tenantId: 'tenant-a' },
    );

    expect(callControl.dialRequests).toHaveLength(1);
    expect(callControl.dialRequests[0]?.callerIdentity).toEqual({
      from: { number: '+393331234567', displayName: 'Cliente' },
      pAssertedIdentity: { number: '+393331234567', displayName: 'Cliente' },
      remotePartyId: { number: '+393331234567', displayName: 'Cliente' },
      privacy: false,
    });
  });

  it('supports fixed and anonymous caller-ID policies without raw header strings', () => {
    expect(
      applyCallerIdPolicy(
        { number: '+393331234567' },
        { mode: 'fixed', identity: { number: '+390212345678', displayName: 'Azienda' } },
      ),
    ).toEqual({
      from: { number: '+390212345678', displayName: 'Azienda' },
      privacy: false,
    });

    expect(applyCallerIdPolicy({ number: '+393331234567' }, { mode: 'anonymous' })).toEqual({
      from: { number: 'anonymous', displayName: 'Anonymous' },
      privacy: true,
    });
  });

  it('rejects SIP/header injection, arbitrary SIP domains and public numbers by default', () => {
    const connector = new GenericSipConnector(
      { id: 'connector-1', tenantId: 'tenant-a', sipHost: 'pbx.internal' },
      new RecordingCallControl(),
    );

    expect(() => connector.normalizeDestination(extension('203\r\nX-Evil: yes'))).toThrow(
      UnsafeDialTargetError,
    );
    expect(() =>
      connector.normalizeDestination({ ...extension('sip:203@evil.example'), type: 'sip_uri' }),
    ).toThrow(/Direct SIP URIs are disabled|not enabled/);
    expect(() =>
      connector.normalizeDestination({ ...extension('+393331234567'), type: 'public_number' }),
    ).toThrow(/not enabled|explicitly enabled/);
  });

  it('keeps a non-bypassable SIP-user alphabet with a permissive configured pattern', () => {
    const connector = new GenericSipConnector(
      {
        id: 'connector-1',
        tenantId: 'tenant-a',
        sipHost: 'pbx.internal',
        allowedDialPattern: /^.*$/,
      },
      new RecordingCallControl(),
    );

    expect(() => connector.normalizeDestination(extension('203@evil.example'))).toThrow(
      UnsafeDialTargetError,
    );
    expect(() => connector.normalizeDestination(extension('203;transport=udp'))).toThrow(
      UnsafeDialTargetError,
    );
  });

  it('permits only explicitly allowlisted direct SIP domains', () => {
    const connector = new GenericSipConnector(
      {
        id: 'connector-1',
        tenantId: 'tenant-a',
        sipHost: 'proxy.internal',
        allowDirectSipUris: true,
        allowedSipDomains: ['pbx.internal'],
      },
      new RecordingCallControl(),
    );

    expect(
      connector.normalizeDestination({ ...extension('SIP:203@PBX.INTERNAL'), type: 'sip_uri' }),
    ).toMatchObject({
      normalizedAddress: '203',
      targetUri: 'sip:203@pbx.internal:5060;transport=udp',
    });
    expect(() =>
      connector.normalizeDestination({ ...extension('sip:203@evil.example'), type: 'sip_uri' }),
    ).toThrow(/not allowlisted/);
  });

  it('enforces tenant isolation before calling the transport', async () => {
    const callControl = new RecordingCallControl();
    const connector = new GenericSipConnector(
      { id: 'connector-1', tenantId: 'tenant-a', sipHost: 'pbx.internal' },
      callControl,
    );

    await expect(
      connector.dial(
        extension('203', 'tenant-b'),
        { number: '+393331234567' },
        { callId: 'call-1', correlationId: 'correlation-1', tenantId: 'tenant-a' },
      ),
    ).rejects.toBeInstanceOf(ConnectorTenantMismatchError);
    expect(callControl.dialRequests).toHaveLength(0);
  });

  it('maps common SIP and network failures into stable domain reasons', () => {
    const connector = new GenericSipConnector(
      { id: 'connector-1', tenantId: 'tenant-a', sipHost: 'pbx.internal' },
      new RecordingCallControl(),
    );

    expect(connector.mapFailureReason(486)).toBe('busy');
    expect(connector.mapFailureReason({ sipStatus: 408 })).toBe('no_answer');
    expect(connector.mapFailureReason({ statusCode: 503 })).toBe('unavailable');
    expect(connector.mapFailureReason({ code: 'ECONNREFUSED' })).toBe('network_error');
    expect(connector.mapFailureReason({ code: 'NO_ANSWER' })).toBe('no_answer');
    expect(connector.mapFailureReason({ code: 'USER_BUSY' })).toBe('busy');
    expect(connector.mapFailureReason({ code: 'CALL_REJECTED' })).toBe('rejected');
    expect(connector.mapFailureReason(403)).toBe('rejected');
    expect(connector.mapFailureReason('unexpected failure')).toBe('unknown');
    expect(connector.supports('transfer')).toBe(true);
    expect(connector.supports('queues')).toBe(true);
  });
});

describe('ThreeCxSipConnector', () => {
  it('prepends a technical DID namespace and advertises only real 3CX SIP features', () => {
    const connector = new ThreeCxSipConnector(
      {
        id: 'connector-3cx',
        tenantId: 'tenant-a',
        sipHost: 'threecx.internal',
        technicalPrefix: '880',
        technicalPrefixMode: 'prepend',
      },
      new RecordingCallControl(),
    );

    expect(connector.normalizeDestination(extension('203'))).toMatchObject({
      normalizedAddress: '880203',
    });
    expect(connector.supports('technical_did_routing')).toBe(true);
    expect(connector.supports('queues')).toBe(true);
    expect(connector.supports('direct_sip_uri')).toBe(false);
  });

  it('can require and strip the 880 namespace when 3CX expects a bare extension', () => {
    const connector = new ThreeCxSipConnector(
      {
        id: 'connector-3cx',
        tenantId: 'tenant-a',
        sipHost: 'threecx.internal',
        technicalPrefix: '880',
        technicalPrefixMode: 'strip',
      },
      new RecordingCallControl(),
    );

    expect(connector.normalizeDestination(extension('880203'))).toMatchObject({
      normalizedAddress: '203',
    });
    expect(() => connector.normalizeDestination(extension('203'))).toThrow(/required strip prefix/);
  });
});

describe('explicit connector placeholders', () => {
  const placeholders = [
    new AsteriskConnector('asterisk-1', 'tenant-a'),
    new FreePBXConnector('freepbx-1', 'tenant-a'),
    new PublicDIDConnector('did-1', 'tenant-a'),
    new ProprietaryApiConnector('api-1', 'tenant-a'),
  ];

  it.each(placeholders)('$connectorType never claims operational behavior', async (connector) => {
    expect(() => connector.normalizeDestination(extension())).toThrow(ConnectorNotImplementedError);
    expect(() => connector.supports('dial')).toThrow(ConnectorNotImplementedError);
    await expect(connector.healthCheck()).rejects.toBeInstanceOf(ConnectorNotImplementedError);
  });
});
