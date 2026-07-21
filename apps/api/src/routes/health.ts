import type { FastifyInstance } from 'fastify';
import type { ApiConfig } from '../config.js';
import { databaseHealth, type DatabasePool } from '../infrastructure/database.js';
import { redisHealth, type RedisClient } from '../infrastructure/redis.js';
import type { RoutingRepository } from '../repositories/routing-repository.js';

export function registerHealthRoutes(
  app: FastifyInstance,
  dependencies: {
    config: ApiConfig;
    database: DatabasePool;
    redis: RedisClient;
    routingRepository: RoutingRepository;
  },
): void {
  app.get('/health', async () => ({
    status: 'ok',
    service: 'api',
    uptime_seconds: process.uptime(),
  }));

  app.get('/ready', async (_request, reply) => {
    const [postgres, redis, mediaServer, connectors] = await Promise.all([
      databaseHealth(dependencies.database),
      redisHealth(dependencies.redis),
      workerHealth(
        dependencies.config.WORKER_HEALTH_URL,
        dependencies.config.CONNECTOR_HEALTH_TIMEOUT_MS,
      ),
      dependencies.routingRepository
        .connectorSummary()
        .catch(() => ({ total: 0, active: 0, degraded: 0 })),
    ]);
    const ready = postgres && redis && mediaServer && connectors.active > 0;
    return reply.code(ready ? 200 : 503).send({
      status: ready ? 'ready' : 'not_ready',
      checks: { postgres, redis, media_server: mediaServer, connectors },
    });
  });
}

async function workerHealth(url: string, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return response.ok;
  } catch {
    return false;
  }
}
