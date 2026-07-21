import { describe, expect, it } from 'vitest';
import { GatewayMetrics } from '../src/observability/metrics.js';

describe('GatewayMetrics', () => {
  it('counts route tokens issued without high-cardinality labels', async () => {
    const metrics = new GatewayMetrics(false);

    metrics.routeTokensIssued.inc();

    expect(await metrics.registry.metrics()).toContain('voice_gateway_route_tokens_issued_total 1');
  });
});
