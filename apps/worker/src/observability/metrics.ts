import { Counter, Gauge, type Registry } from 'prom-client';
import type { WorkerReadinessChecks } from '../readiness.js';

export class WorkerMetrics {
  private readonly eslConnected: Gauge;
  private readonly freeswitchReady: Gauge;
  private readonly pbxGatewayReady: Gauge;
  private readonly eslDisconnects: Counter;

  public constructor(registry: Registry) {
    this.eslConnected = new Gauge({
      name: 'voice_gateway_worker_esl_connected',
      help: 'Whether the worker has an authenticated FreeSWITCH ESL connection',
      registers: [registry],
    });
    this.freeswitchReady = new Gauge({
      name: 'voice_gateway_worker_freeswitch_ready',
      help: 'Whether the most recent readiness probe found FreeSWITCH running',
      registers: [registry],
    });
    this.pbxGatewayReady = new Gauge({
      name: 'voice_gateway_worker_pbx_gateway_ready',
      help: 'Whether the configured default PBX Sofia gateway is UP or RUNNING',
      registers: [registry],
    });
    this.eslDisconnects = new Counter({
      name: 'voice_gateway_worker_esl_disconnects_total',
      help: 'Authenticated ESL connection disconnects observed by the worker',
      registers: [registry],
    });
  }

  public setEslConnected(connected: boolean): void {
    this.eslConnected.set(connected ? 1 : 0);
  }

  public recordEslDisconnect(): void {
    this.setEslConnected(false);
    this.freeswitchReady.set(0);
    this.pbxGatewayReady.set(0);
    this.eslDisconnects.inc();
  }

  public recordReadiness(checks: WorkerReadinessChecks): void {
    this.setEslConnected(checks.esl);
    this.freeswitchReady.set(checks.freeswitch ? 1 : 0);
    this.pbxGatewayReady.set(checks.pbx_gateway ? 1 : 0);
  }
}
