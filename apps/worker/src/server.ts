import 'dotenv/config';
import Fastify from 'fastify';
import { Registry, collectDefaultMetrics } from 'prom-client';
import { ControlApiClient } from './control-api-client.js';
import { EslClient } from './freeswitch/esl-client.js';
import { HandoffOrchestrator } from './handoff-orchestrator.js';
import { IncomingCallProcessor } from './incoming-call-processor.js';
import { loadWorkerConfig } from './config.js';
import { WorkerMetrics } from './observability/metrics.js';
import { probeWorkerReadiness } from './readiness.js';

const config = loadWorkerConfig();
const app = Fastify({
  logger: {
    level: config.LOG_LEVEL,
    redact: {
      paths: ['req.headers.authorization', '*.routeToken', '*.route_token'],
      censor: '[REDACTED]',
    },
  },
});
const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'voice_gateway_worker_' });
const metrics = new WorkerMetrics(registry);
const esl = new EslClient({
  host: config.FREESWITCH_ESL_HOST,
  port: config.FREESWITCH_ESL_PORT,
  password: config.FREESWITCH_ESL_PASSWORD,
  connectTimeoutMs: config.ESL_CONNECT_TIMEOUT_MS,
});
const api = new ControlApiClient(config.API_INTERNAL_URL, {
  mode: config.INTERNAL_AUTH_MODE,
  serviceToken: config.INTERNAL_SERVICE_TOKEN,
  hmacKey: config.INTERNAL_HMAC_KEY,
});
const orchestrator = new HandoffOrchestrator({
  esl,
  api,
  logger: app.log,
  defaultGateway: config.PBX_GATEWAY_DEFAULT,
  maxFallbacks: config.MAX_FALLBACK_ATTEMPTS,
  elevenLabsGateway: config.ELEVENLABS_GATEWAY_NAME,
  watchedHeaderTtlMs: config.WATCHED_HEADER_TOKEN_TTL_MS,
});
const incomingCalls = new IncomingCallProcessor({ esl, api, logger: app.log });
let stopping = false;
let reconnectTimer: NodeJS.Timeout | null = null;

esl.on('error', (error: Error) => app.log.error({ err: error }, 'FreeSWITCH ESL error'));
esl.on('connect', () => {
  metrics.setEslConnected(true);
  app.log.info('FreeSWITCH ESL connected');
});
esl.on('disconnect', () => {
  metrics.recordEslDisconnect();
  app.log.warn('FreeSWITCH ESL disconnected');
  scheduleReconnect();
});

function scheduleReconnect(): void {
  if (stopping || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectEsl();
  }, config.ESL_RECONNECT_DELAY_MS);
}

async function connectEsl(): Promise<void> {
  try {
    await esl.connect();
  } catch (error) {
    app.log.warn({ err: error }, 'FreeSWITCH ESL connection attempt failed');
    scheduleReconnect();
  }
}

app.get('/health', async () => ({
  status: 'ok',
  service: 'worker',
  uptime_seconds: process.uptime(),
}));
app.get('/ready', async (_request, reply) => {
  const readiness = await probeWorkerReadiness(esl, config.PBX_GATEWAY_DEFAULT);
  metrics.recordReadiness(readiness.checks);
  return reply.code(readiness.ready ? 200 : 503).send({
    status: readiness.ready ? 'ready' : 'not_ready',
    checks: readiness.checks,
  });
});
app.get('/metrics', async (_request, reply) =>
  reply.header('content-type', registry.contentType).send(await registry.metrics()),
);

orchestrator.start();
incomingCalls.start();
await app.listen({ host: config.WORKER_HOST, port: config.WORKER_PORT });
void connectEsl();

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  app.log.info({ signal }, 'worker graceful shutdown started');
  if (reconnectTimer) clearTimeout(reconnectTimer);
  orchestrator.stop();
  incomingCalls.stop();
  await Promise.allSettled([esl.disconnect(), app.close()]);
  process.exit(0);
}

process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
