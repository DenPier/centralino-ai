import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export class GatewayMetrics {
  public readonly registry = new Registry();
  public readonly calls = new Counter({
    name: 'voice_gateway_calls_total',
    help: 'Calls received by outcome',
    labelNames: ['tenant', 'outcome'] as const,
    registers: [this.registry],
  });
  public readonly concurrentCalls = new Gauge({
    name: 'voice_gateway_concurrent_calls',
    help: 'Current calls which have not reached a terminal state',
    registers: [this.registry],
  });
  public readonly callDuration = new Histogram({
    name: 'voice_gateway_call_duration_seconds',
    help: 'Call duration from receipt to terminal event',
    labelNames: ['outcome'] as const,
    buckets: [5, 15, 30, 60, 120, 300, 600, 1800, 3600],
    registers: [this.registry],
  });
  public readonly resolutionDuration = new Histogram({
    name: 'voice_gateway_directory_resolution_seconds',
    help: 'Time spent resolving directory requests',
    labelNames: ['status'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
    registers: [this.registry],
  });
  public readonly transfers = new Counter({
    name: 'voice_gateway_transfers_total',
    help: 'Transfer events by outcome',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });
  public readonly pbxFailures = new Counter({
    name: 'voice_gateway_pbx_failures_total',
    help: 'PBX failures by normalized reason',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });
  public readonly tokenValidation = new Counter({
    name: 'voice_gateway_route_token_validation_total',
    help: 'Route token validation outcomes',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });
  public readonly routeTokensIssued = new Counter({
    name: 'voice_gateway_route_tokens_issued_total',
    help: 'Route tokens successfully bound to a call by the routing API',
    registers: [this.registry],
  });
  public readonly elevenLabsErrors = new Counter({
    name: 'voice_gateway_elevenlabs_errors_total',
    help: 'Errors reported for the ElevenLabs call leg',
    registers: [this.registry],
  });

  public constructor(enableDefaults: boolean) {
    if (enableDefaults)
      collectDefaultMetrics({ register: this.registry, prefix: 'voice_gateway_' });
  }
}
