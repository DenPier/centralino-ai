import { Registry } from 'prom-client';
import { describe, expect, it } from 'vitest';
import { WorkerMetrics } from '../src/observability/metrics.js';

describe('WorkerMetrics', () => {
  it('tracks bounded ESL and readiness signals without call identifiers', async () => {
    const registry = new Registry();
    const metrics = new WorkerMetrics(registry);

    metrics.setEslConnected(true);
    metrics.recordReadiness({ esl: true, freeswitch: true, pbx_gateway: true });
    metrics.recordEslDisconnect();

    const exposition = await registry.metrics();
    expect(exposition).toContain('voice_gateway_worker_esl_connected 0');
    expect(exposition).toContain('voice_gateway_worker_freeswitch_ready 0');
    expect(exposition).toContain('voice_gateway_worker_pbx_gateway_ready 0');
    expect(exposition).toContain('voice_gateway_worker_esl_disconnects_total 1');
  });
});
