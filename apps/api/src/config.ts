import { z } from 'zod';

const booleanFromEnv = z.enum(['true', 'false']).transform((value) => value === 'true');
const routingApiKeysFromEnv = z
  .string()
  .default('{}')
  .transform((raw, context): Record<string, string> => {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      context.addIssue({ code: 'custom', message: 'ROUTING_API_KEYS_JSON must be valid JSON' });
      return z.NEVER;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      context.addIssue({ code: 'custom', message: 'ROUTING_API_KEYS_JSON must be a JSON object' });
      return z.NEVER;
    }
    const result: Record<string, string> = {};
    const seenKeys = new Set<string>();
    for (const [tenant, key] of Object.entries(value)) {
      if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(tenant) || typeof key !== 'string' || key.length < 24) {
        context.addIssue({
          code: 'custom',
          message: 'ROUTING_API_KEYS_JSON entries need a tenant slug and a 24+ character key',
        });
        return z.NEVER;
      }
      if (seenKeys.has(key)) {
        context.addIssue({
          code: 'custom',
          message: 'ROUTING_API_KEYS_JSON must use a distinct key for each tenant',
        });
        return z.NEVER;
      }
      seenKeys.add(key);
      result[tenant] = key;
    }
    return result;
  });

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_HOST: z.string().default('0.0.0.0'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgres://voice_gateway:voice_gateway@localhost:5432/voice_gateway'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379/0'),
  INTERNAL_AUTH_MODE: z.enum(['service_token', 'hmac', 'either']).default('either'),
  INTERNAL_SERVICE_TOKEN: z.string().min(32).default('dev-only-internal-service-token-change-me'),
  INTERNAL_HMAC_KEY: z.string().min(32).default('dev-only-hmac-signing-key-change-me-now'),
  HMAC_MAX_SKEW_SECONDS: z.coerce.number().int().min(10).max(600).default(60),
  ADMIN_API_KEY: z.string().min(24).default('dev-only-admin-api-key-change-me'),
  ROUTING_API_KEY: z.string().min(24).default('dev-only-routing-api-key-change-me'),
  ROUTING_API_KEYS_JSON: routingApiKeysFromEnv,
  CREDENTIAL_ENCRYPTION_KEY: z
    .string()
    .min(43)
    .default('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
  ROUTE_TOKEN_TTL_SECONDS: z.coerce.number().int().min(10).max(300).default(60),
  ROUTE_TOKEN_USED_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(3600),
  DIRECTORY_FUZZY_THRESHOLD: z.coerce.number().min(0.5).max(1).default(0.84),
  DIRECTORY_AMBIGUITY_DELTA: z.coerce.number().min(0).max(0.25).default(0.06),
  API_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(100),
  API_RATE_LIMIT_WINDOW: z.string().default('1 minute'),
  METRICS_ENABLED: booleanFromEnv.default(true),
  FREESWITCH_ESL_HOST: z.string().default('freeswitch'),
  FREESWITCH_ESL_PORT: z.coerce.number().int().min(1).max(65535).default(8021),
  FREESWITCH_ESL_PASSWORD: z.string().min(8).default('dev-only-esl-password'),
  WORKER_HEALTH_URL: z.string().url().default('http://localhost:3001/ready'),
  CONNECTOR_HEALTH_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(1500),
  MAX_FALLBACK_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(4),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: booleanFromEnv.default(false),
});

export type ApiConfig = z.infer<typeof schema>;

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): ApiConfig {
  const parsed = schema.safeParse(environment);
  if (!parsed.success) {
    throw new Error(`Invalid environment: ${z.prettifyError(parsed.error)}`);
  }
  if (
    parsed.data.NODE_ENV === 'production' &&
    Object.keys(parsed.data.ROUTING_API_KEYS_JSON).length === 0
  ) {
    throw new Error('Invalid environment: ROUTING_API_KEYS_JSON is required in production');
  }
  if (parsed.data.NODE_ENV === 'production') {
    const placeholders = [
      ['INTERNAL_SERVICE_TOKEN', parsed.data.INTERNAL_SERVICE_TOKEN],
      ['INTERNAL_HMAC_KEY', parsed.data.INTERNAL_HMAC_KEY],
      ['ADMIN_API_KEY', parsed.data.ADMIN_API_KEY],
      ['FREESWITCH_ESL_PASSWORD', parsed.data.FREESWITCH_ESL_PASSWORD],
    ].flatMap(([name, value]) => (value?.startsWith('dev-only-') ? [name] : []));
    if (parsed.data.CREDENTIAL_ENCRYPTION_KEY === 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA') {
      placeholders.push('CREDENTIAL_ENCRYPTION_KEY');
    }
    if (placeholders.length > 0) {
      throw new Error(
        `Invalid production environment: replace development placeholders for ${placeholders.join(', ')}`,
      );
    }
  }
  return parsed.data;
}
