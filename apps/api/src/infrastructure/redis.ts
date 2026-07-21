import { Redis } from 'ioredis';
import type { ApiConfig } from '../config.js';

export type RedisClient = Redis;

export function createRedis(config: ApiConfig): RedisClient {
  return new Redis(config.REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    connectionName: 'ai-voice-gateway-api',
  });
}

export async function ensureRedisConnected(redis: RedisClient): Promise<void> {
  if (redis.status === 'wait') await redis.connect();
}

export async function redisHealth(redis: RedisClient): Promise<boolean> {
  try {
    await ensureRedisConnected(redis);
    return (await redis.ping()) === 'PONG';
  } catch {
    return false;
  }
}
