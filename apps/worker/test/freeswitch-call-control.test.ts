import { describe, expect, it, vi } from 'vitest';

import type {
  CallLeg,
  NormalizedPBXDestination,
  SipTransferRequest,
} from '../../../packages/pbx-connectors/src/index.js';
import { FreeSwitchSipCallControl } from '../src/freeswitch/call-control.js';
import type { EslClient } from '../src/freeswitch/esl-client.js';

const CALL_LEG_UUID = '10000000-0000-4000-8000-000000000001';

function transferRequest(address = '203'): SipTransferRequest {
  const callLeg: CallLeg = {
    id: CALL_LEG_UUID,
    connectorId: 'connector-1',
    tenantId: 'tenant-a',
    remoteTarget: 'sip:201@pbx.internal',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };
  const destination: NormalizedPBXDestination = {
    id: 'destination-1',
    tenantId: 'tenant-a',
    type: 'extension',
    address,
    normalizedAddress: address,
    targetUri: `sip:${address}@pbx.internal`,
  };
  return {
    connectorId: 'connector-1',
    endpoint: {
      host: 'pbx.internal',
      port: 5060,
      transport: 'udp',
      srtpEnabled: false,
    },
    callLeg,
    destination,
  };
}

function eslWithApi(api: (command: string, timeoutMs?: number) => Promise<string>): EslClient {
  return { api } as unknown as EslClient;
}

describe('FreeSwitchSipCallControl.transfer', () => {
  it('rejects an unsafe gateway identifier before it can enter an ESL command', () => {
    const api = vi.fn(async () => '+OK');

    expect(() => new FreeSwitchSipCallControl(eslWithApi(api), 'pbx,originate=evil')).toThrow(
      /Unsafe FreeSWITCH gateway name/,
    );
    expect(api).not.toHaveBeenCalled();
  });

  it('authorizes the channel before selecting the private fixed-shape dialplan context', async () => {
    const api = vi.fn(async () => '+OK');
    const control = new FreeSwitchSipCallControl(eslWithApi(api), 'pbx');

    const transferred = await control.transfer(transferRequest('880203'));

    expect(api.mock.calls).toEqual([
      [
        `uuid_setvar_multi ${CALL_LEG_UUID} voice_gateway_transfer_authorized=control-plane;voice_gateway_transfer_gateway=pbx`,
      ],
      [`uuid_transfer ${CALL_LEG_UUID} 880203 XML pbx-outbound`],
    ]);
    expect(transferred.remoteTarget).toBe('sip:880203@pbx.internal');
  });

  it('does not select the transfer context when channel authorization fails', async () => {
    const api = vi.fn(async () => '-ERR No such channel');
    const control = new FreeSwitchSipCallControl(eslWithApi(api), 'pbx');

    await expect(control.transfer(transferRequest())).rejects.toThrow(
      /transfer authorization failed/,
    );
    expect(api).toHaveBeenCalledTimes(1);
  });

  it('clears the fail-closed channel variables when uuid_transfer is rejected', async () => {
    const replies = ['+OK', '-ERR transfer rejected', '+OK'];
    const api = vi.fn(async () => replies.shift() ?? '+OK');
    const control = new FreeSwitchSipCallControl(eslWithApi(api), 'pbx');

    await expect(control.transfer(transferRequest())).rejects.toThrow(/transfer failed/);
    expect(api).toHaveBeenLastCalledWith(
      `uuid_setvar_multi ${CALL_LEG_UUID} voice_gateway_transfer_authorized=;voice_gateway_transfer_gateway=`,
    );
  });

  it('rejects a non-numeric transfer target before issuing any ESL command', async () => {
    const api = vi.fn(async () => '+OK');
    const control = new FreeSwitchSipCallControl(eslWithApi(api), 'pbx');

    await expect(control.transfer(transferRequest('203@evil.example'))).rejects.toThrow(
      /Unsafe transfer destination/,
    );
    expect(api).not.toHaveBeenCalled();
  });
});

describe('FreeSwitchSipCallControl.healthCheck', () => {
  it('does not report a configured but DOWN Sofia gateway as healthy', async () => {
    const api = vi.fn(async () => 'Name pbx\nState REGED\nStatus DOWN');
    const control = new FreeSwitchSipCallControl(eslWithApi(api), 'pbx');

    await expect(control.healthCheck(transferRequest().endpoint)).resolves.toMatchObject({
      healthy: false,
      detail: 'gateway unavailable',
    });
  });

  it('reports an explicitly UP Sofia gateway as healthy', async () => {
    const api = vi.fn(async () => 'Name pbx\nState REGED\nStatus UP');
    const control = new FreeSwitchSipCallControl(eslWithApi(api), 'pbx');

    await expect(control.healthCheck(transferRequest().endpoint)).resolves.toMatchObject({
      healthy: true,
      detail: 'gateway operational',
    });
  });
});
