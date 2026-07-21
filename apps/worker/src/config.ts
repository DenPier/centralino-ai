import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  WORKER_HOST: z.string().default('0.0.0.0'),
  WORKER_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  API_INTERNAL_URL: z.string().url().default('http://localhost:3000'),
  INTERNAL_AUTH_MODE: z.enum(['service_token', 'hmac', 'either']).default('either'),
  INTERNAL_SERVICE_TOKEN: z.string().min(32).default('dev-only-internal-service-token-change-me'),
  INTERNAL_HMAC_KEY: z.string().min(32).default('dev-only-hmac-signing-key-change-me-now'),
  FREESWITCH_ESL_HOST: z.string().default('localhost'),
  FREESWITCH_ESL_PORT: z.coerce.number().int().min(1).max(65535).default(8021),
  FREESWITCH_ESL_PASSWORD: z.string().min(8).default('dev-only-esl-password'),
  ESL_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(5000),
  ESL_RECONNECT_DELAY_MS: z.coerce.number().int().min(100).max(30_000).default(2000),
  PBX_GATEWAY_DEFAULT: z
    .string()
    .regex(/^[A-Za-z0-9_.-]{1,64}$/)
    .default('pbx'),
  ELEVENLABS_GATEWAY_NAME: z
    .string()
    .regex(/^[A-Za-z0-9_.-]{1,64}$/)
    .default('elevenlabs'),
  WATCHED_HEADER_TOKEN_TTL_MS: z.coerce.number().int().min(1000).max(30_000).default(10_000),
  MAX_FALLBACK_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(4),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type WorkerConfig = z.infer<typeof schema>;

export function loadWorkerConfig(environment: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const parsed = schema.safeParse(environment);
  if (!parsed.success)
    throw new Error(`Invalid worker environment: ${z.prettifyError(parsed.error)}`);
  if (parsed.data.NODE_ENV === 'production') {
    const placeholders = [
      ['INTERNAL_SERVICE_TOKEN', parsed.data.INTERNAL_SERVICE_TOKEN],
      ['INTERNAL_HMAC_KEY', parsed.data.INTERNAL_HMAC_KEY],
      ['FREESWITCH_ESL_PASSWORD', parsed.data.FREESWITCH_ESL_PASSWORD],
    ].flatMap(([name, value]) => (value?.startsWith('dev-only-') ? [name] : []));
    if (placeholders.length > 0) {
      throw new Error(
        `Invalid production worker environment: replace development placeholders for ${placeholders.join(', ')}`,
      );
    }
  }
  return parsed.data;
}
