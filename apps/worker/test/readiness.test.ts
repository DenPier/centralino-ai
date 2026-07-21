import { describe, expect, it, vi } from 'vitest';
import {
  isFreeSwitchRunning,
  isSofiaGatewayReady,
  probeWorkerReadiness,
} from '../src/readiness.js';

describe('worker readiness', () => {
  it('requires an explicit running FreeSWITCH status', () => {
    expect(isFreeSwitchRunning('UP 0 years, 2 days, 3 hours\nFreeSWITCH is ready')).toBe(true);
    expect(isFreeSwitchRunning('RUNNING\nFreeSWITCH is ready')).toBe(true);
    expect(isFreeSwitchRunning('+OK FreeSWITCH accepted the command')).toBe(false);
    expect(isFreeSwitchRunning('-ERR command failed')).toBe(false);
  });

  it('accepts only an explicit UP or RUNNING Sofia gateway state', () => {
    expect(isSofiaGatewayReady('Name pbx\nState REGED\nStatus UP\nUptime 120')).toBe(true);
    expect(isSofiaGatewayReady('Name pbx\nState: RUNNING')).toBe(true);
    expect(isSofiaGatewayReady('Name pbx\nState REGED\nStatus DOWN\nLast Status UP')).toBe(false);
    expect(isSofiaGatewayReady('+OK gateway pbx exists')).toBe(false);
    expect(isSofiaGatewayReady('-ERR invalid gateway')).toBe(false);
  });

  it('reports not ready without issuing commands when ESL is disconnected', async () => {
    const api = vi.fn(async () => 'UP');

    await expect(probeWorkerReadiness({ connected: false, api }, 'pbx')).resolves.toEqual({
      ready: false,
      checks: { esl: false, freeswitch: false, pbx_gateway: false },
    });
    expect(api).not.toHaveBeenCalled();
  });

  it('fails closed when Sofia answers successfully but the gateway is DOWN', async () => {
    const api = vi.fn(async (command: string) =>
      command === 'status' ? 'UP 0 years' : 'Name pbx\nStatus DOWN',
    );

    await expect(probeWorkerReadiness({ connected: true, api }, 'pbx')).resolves.toEqual({
      ready: false,
      checks: { esl: true, freeswitch: true, pbx_gateway: false },
    });
  });

  it('is ready only when ESL, FreeSWITCH and the gateway are operational', async () => {
    const api = vi.fn(async (command: string) =>
      command === 'status' ? 'UP 0 years' : 'Name pbx\nStatus UP',
    );

    await expect(probeWorkerReadiness({ connected: true, api }, 'pbx')).resolves.toEqual({
      ready: true,
      checks: { esl: true, freeswitch: true, pbx_gateway: true },
    });
  });
});
