import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { stableStringify } from '../../../../packages/shared/src/index.js';
import type { ApiConfig } from '../config.js';
import type { RedisClient } from '../infrastructure/redis.js';

export type AuthDependencies = {
  config: ApiConfig;
  redis: RedisClient;
};

export function createAdminAuth(config: ApiConfig) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const candidate = headerValue(request.headers['x-api-key']);
    if (!candidate || !safeEqual(candidate, config.ADMIN_API_KEY)) {
      await reply
        .code(401)
        .send({ error: 'unauthorized', message: 'A valid admin API key is required' });
    }
  };
}

export function createRoutingAuth(config: ApiConfig) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const bearer = parseBearer(request.headers.authorization);
    const tenantIdentifier = routingTenantIdentifier(request.body);
    if (!routingCredentialMatches(config, tenantIdentifier, bearer)) {
      await reply
        .code(401)
        .send({ error: 'unauthorized', message: 'A valid routing API credential is required' });
    }
  };
}

export function routingCredentialMatches(
  config: Pick<ApiConfig, 'ROUTING_API_KEY' | 'ROUTING_API_KEYS_JSON'>,
  tenantIdentifier: string | null,
  candidate: string | null,
): boolean {
  if (!candidate) return false;
  const tenantKeys = config.ROUTING_API_KEYS_JSON;
  if (Object.keys(tenantKeys).length === 0) return safeEqual(candidate, config.ROUTING_API_KEY);
  if (!tenantIdentifier) return false;
  const expected = tenantKeys[tenantIdentifier];
  return Boolean(expected && safeEqual(candidate, expected));
}

export function createInternalAuth({ config, redis }: AuthDependencies) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const bearer = parseBearer(request.headers.authorization);
    const bearerValid = Boolean(bearer && safeEqual(bearer, config.INTERNAL_SERVICE_TOKEN));

    if (config.INTERNAL_AUTH_MODE !== 'hmac' && bearerValid) return;
    if (config.INTERNAL_AUTH_MODE === 'service_token') {
      await reply
        .code(401)
        .send({ error: 'unauthorized', message: 'A valid service token is required' });
      return;
    }

    const timestamp = headerValue(request.headers['x-timestamp']);
    const nonce = headerValue(request.headers['x-nonce']);
    const signature = headerValue(request.headers['x-signature']);
    if (
      !timestamp ||
      !nonce ||
      !signature ||
      !/^\d{10}$/.test(timestamp) ||
      !/^[a-f0-9]{64}$/.test(signature)
    ) {
      await reply
        .code(401)
        .send({ error: 'unauthorized', message: 'Missing or invalid HMAC headers' });
      return;
    }
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) {
      await reply.code(401).send({ error: 'unauthorized', message: 'Invalid HMAC nonce' });
      return;
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - Number(timestamp)) > config.HMAC_MAX_SKEW_SECONDS) {
      await reply
        .code(401)
        .send({ error: 'stale_request', message: 'HMAC timestamp is outside the accepted window' });
      return;
    }

    const body = request.body === undefined ? '' : stableStringify(request.body);
    const bodyHash = createHash('sha256').update(body).digest('hex');
    const canonical = [timestamp, nonce, request.method.toUpperCase(), request.url, bodyHash].join(
      '\n',
    );
    const expected = createHmac('sha256', config.INTERNAL_HMAC_KEY).update(canonical).digest('hex');
    if (!safeEqual(signature, expected)) {
      await reply
        .code(401)
        .send({ error: 'invalid_signature', message: 'HMAC signature is invalid' });
      return;
    }

    const nonceHash = createHash('sha256').update(nonce).digest('hex');
    const stored = await redis.set(
      `hmac-nonce:${nonceHash}`,
      '1',
      'EX',
      config.HMAC_MAX_SKEW_SECONDS * 2,
      'NX',
    );
    if (stored !== 'OK') {
      await reply
        .code(409)
        .send({ error: 'replay_detected', message: 'This signed request was already used' });
    }
  };
}

export { stableStringify };

function parseBearer(value: string | undefined): string | null {
  if (!value?.startsWith('Bearer ')) return null;
  const token = value.slice('Bearer '.length);
  return token.length > 0 ? token : null;
}

function routingTenantIdentifier(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const value = (body as Record<string, unknown>)['tenant_id'];
  return typeof value === 'string' && /^[A-Za-z0-9-]{2,64}$/.test(value) ? value : null;
}

function headerValue(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') return value;
  return null;
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}
