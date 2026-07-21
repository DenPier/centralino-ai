import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import type { ApiConfig } from './config.js';
import { createDatabase, type DatabasePool } from './infrastructure/database.js';
import { createRedis, ensureRedisConnected, type RedisClient } from './infrastructure/redis.js';
import { GatewayMetrics } from './observability/metrics.js';
import { createLoggerOptions } from './observability/logging.js';
import { CallRepository } from './repositories/call-repository.js';
import { DirectoryRepository } from './repositories/directory-repository.js';
import { RoutingRepository } from './repositories/routing-repository.js';
import { TenantRepository } from './repositories/tenant-repository.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerInternalRoutes } from './routes/internal.js';
import { registerRoutingRoutes } from './routes/routing.js';
import { createAdminAuth, createInternalAuth, createRoutingAuth } from './security/auth.js';
import { CredentialCipher } from './security/credential-encryption.js';
import { RedisRouteTokenStore, RouteTokenService } from './services/route-token.js';

export type AppOverrides = {
  database?: DatabasePool;
  redis?: RedisClient;
};

export async function buildApp(
  config: ApiConfig,
  overrides: AppOverrides = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: createLoggerOptions(config.LOG_LEVEL),
    trustProxy: config.TRUST_PROXY,
    bodyLimit: 64 * 1024,
    requestIdHeader: 'x-request-id',
  });
  const database = overrides.database ?? createDatabase(config);
  const redis = overrides.redis ?? createRedis(config);
  await ensureRedisConnected(redis);

  await app.register(helmet, { global: true });
  await app.register(cors, { origin: false });
  await app.register(rateLimit, {
    max: config.API_RATE_LIMIT_MAX,
    timeWindow: config.API_RATE_LIMIT_WINDOW,
    keyGenerator: (request) => request.ip,
  });

  const tenantRepository = new TenantRepository(database);
  const callRepository = new CallRepository(database);
  const directoryRepository = new DirectoryRepository(database);
  const routingRepository = new RoutingRepository(database);
  const metrics = new GatewayMetrics(config.METRICS_ENABLED);
  const routeTokenService = new RouteTokenService(
    new RedisRouteTokenStore(redis),
    config.ROUTE_TOKEN_TTL_SECONDS,
    config.ROUTE_TOKEN_USED_TTL_SECONDS,
  );
  const internalAuth = createInternalAuth({ config, redis });
  const adminAuth = createAdminAuth(config);

  registerHealthRoutes(app, { config, database, redis, routingRepository });
  registerRoutingRoutes(app, {
    tenantRepository,
    callRepository,
    directoryRepository,
    routeTokenService,
    metrics,
    fuzzyThreshold: config.DIRECTORY_FUZZY_THRESHOLD,
    ambiguityDelta: config.DIRECTORY_AMBIGUITY_DELTA,
    routingAuth: createRoutingAuth(config),
  });
  registerInternalRoutes(app, {
    internalAuth,
    tenantRepository,
    callRepository,
    routingRepository,
    routeTokenService,
    metrics,
    maxFallbacks: config.MAX_FALLBACK_ATTEMPTS,
  });
  registerAdminRoutes(app, {
    database,
    adminAuth,
    credentialCipher: new CredentialCipher(config.CREDENTIAL_ENCRYPTION_KEY),
    maxFallbacks: config.MAX_FALLBACK_ATTEMPTS,
  });

  app.get('/metrics', async (_request, reply) => {
    if (!config.METRICS_ENABLED) return reply.code(404).send({ error: 'metrics_disabled' });
    return reply
      .header('content-type', metrics.registry.contentType)
      .send(await metrics.registry.metrics());
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      void reply.code(400).send({
        error: 'validation_error',
        details: error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      });
      return;
    }
    if (
      error instanceof Error &&
      'statusCode' in error &&
      typeof error.statusCode === 'number' &&
      error.statusCode < 500
    ) {
      void reply.code(error.statusCode).send({ error: error.name, message: error.message });
      return;
    }
    if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
      const status = error.code === '23505' ? 409 : error.code === '23503' ? 422 : 0;
      if (status) {
        void reply.code(status).send({
          error: status === 409 ? 'resource_conflict' : 'tenant_reference_violation',
        });
        return;
      }
    }
    request.log.error({ err: error }, 'unhandled request error');
    void reply.code(500).send({ error: 'internal_server_error' });
  });

  app.addHook('onClose', async () => {
    await Promise.allSettled([database.end(), redis.quit()]);
  });
  return app;
}
