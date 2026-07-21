import { createHash, randomBytes } from 'node:crypto';
import type { RedisClient } from '../infrastructure/redis.js';

export type RouteTokenRecord = {
  tenantId: string;
  callId: string;
  correlationId: string;
  destinationId: string;
  connectorId: string;
  fallbackDestinationId: string | null;
  issuedAt: string;
  expiresAt: string;
  nonce: string;
};

export type RouteTokenBinding = Pick<RouteTokenRecord, 'tenantId' | 'callId' | 'correlationId'>;

export type TokenConsumeResult =
  | { status: 'valid'; record: RouteTokenRecord }
  | { status: 'not_found' | 'expired' | 'used' | 'binding_mismatch' | 'malformed' };

export interface RouteTokenStore {
  put(
    hash: string,
    record: RouteTokenRecord,
    ttlSeconds: number,
    retentionSeconds: number,
  ): Promise<void>;
  consume(
    hash: string,
    binding: RouteTokenBinding,
    usedTtlSeconds: number,
  ): Promise<TokenConsumeResult>;
  isUsed(hash: string, binding: RouteTokenBinding): Promise<boolean>;
}

const CONSUME_SCRIPT = `
local live_key = KEYS[1]
local used_key = KEYS[2]
local issued_key = KEYS[3]
local call_key = KEYS[4]
if redis.call('EXISTS', used_key) == 1 then return {'used'} end
if redis.call('EXISTS', live_key) == 0 then
  if redis.call('EXISTS', issued_key) == 1 then return {'expired'} end
  return {'not_found'}
end
local tenant = redis.call('HGET', live_key, 'tenantId')
local call_id = redis.call('HGET', live_key, 'callId')
local correlation = redis.call('HGET', live_key, 'correlationId')
if tenant ~= ARGV[1] or call_id ~= ARGV[2] or correlation ~= ARGV[3] then
  return {'binding_mismatch'}
end
local values = redis.call('HGETALL', live_key)
redis.call('SET', used_key, ARGV[5], 'EX', ARGV[4], 'NX')
redis.call('DEL', live_key)
redis.call('DEL', call_key)
return values
`;

const PUT_SCRIPT = `
local previous = redis.call('GET', KEYS[3])
if previous then redis.call('DEL', previous) end
redis.call('HSET', KEYS[1], unpack(ARGV, 4))
redis.call('EXPIRE', KEYS[1], ARGV[1])
redis.call('SET', KEYS[2], '1', 'EX', ARGV[2])
redis.call('SET', KEYS[3], KEYS[1], 'EX', ARGV[1])
return 'OK'
`;

export class RedisRouteTokenStore implements RouteTokenStore {
  public constructor(private readonly redis: RedisClient) {}

  public async put(
    hash: string,
    record: RouteTokenRecord,
    ttlSeconds: number,
    retentionSeconds: number,
  ): Promise<void> {
    const key = this.liveKey(hash);
    const serialized = Object.entries(this.serialize(record)).flat();
    await this.redis.eval(
      PUT_SCRIPT,
      3,
      key,
      this.issuedKey(hash),
      this.callKey(record.tenantId, record.callId),
      String(ttlSeconds),
      String(retentionSeconds),
      hash,
      ...serialized,
    );
  }

  public async consume(
    hash: string,
    binding: RouteTokenBinding,
    usedTtlSeconds: number,
  ): Promise<TokenConsumeResult> {
    const raw = await this.redis.eval(
      CONSUME_SCRIPT,
      4,
      this.liveKey(hash),
      this.usedKey(hash),
      this.issuedKey(hash),
      this.callKey(binding.tenantId, binding.callId),
      binding.tenantId,
      binding.callId,
      binding.correlationId,
      String(usedTtlSeconds),
      bindingFingerprint(binding),
    );
    if (!Array.isArray(raw) || raw.length === 0) return { status: 'malformed' };
    if (raw.length === 1) {
      const status = String(raw[0]);
      if (
        status === 'used' ||
        status === 'not_found' ||
        status === 'expired' ||
        status === 'binding_mismatch'
      ) {
        return { status };
      }
      return { status: 'malformed' };
    }
    const values = raw.map(String);
    const object: Record<string, string> = {};
    for (let index = 0; index < values.length; index += 2) {
      const key = values[index];
      const value = values[index + 1];
      if (key !== undefined && value !== undefined) object[key] = value;
    }
    const record = this.deserialize(object);
    if (!record) return { status: 'malformed' };
    if (Date.parse(record.expiresAt) <= Date.now()) return { status: 'expired' };
    return { status: 'valid', record };
  }

  public async isUsed(hash: string, binding: RouteTokenBinding): Promise<boolean> {
    return (await this.redis.get(this.usedKey(hash))) === bindingFingerprint(binding);
  }

  private liveKey(hash: string): string {
    return `route-token:live:${hash}`;
  }

  private usedKey(hash: string): string {
    return `route-token:used:${hash}`;
  }

  private issuedKey(hash: string): string {
    return `route-token:issued:${hash}`;
  }

  private callKey(tenantId: string, callId: string): string {
    return `route-token:call:${hashToken(`${tenantId}\0${callId}`)}`;
  }

  private serialize(record: RouteTokenRecord): Record<string, string> {
    return {
      ...record,
      fallbackDestinationId: record.fallbackDestinationId ?? '',
    };
  }

  private deserialize(value: Record<string, string>): RouteTokenRecord | null {
    const required = [
      'tenantId',
      'callId',
      'correlationId',
      'destinationId',
      'connectorId',
      'issuedAt',
      'expiresAt',
      'nonce',
    ] as const;
    if (required.some((key) => !value[key])) return null;
    return {
      tenantId: value['tenantId']!,
      callId: value['callId']!,
      correlationId: value['correlationId']!,
      destinationId: value['destinationId']!,
      connectorId: value['connectorId']!,
      fallbackDestinationId: value['fallbackDestinationId'] || null,
      issuedAt: value['issuedAt']!,
      expiresAt: value['expiresAt']!,
      nonce: value['nonce']!,
    };
  }
}

export class InMemoryRouteTokenStore implements RouteTokenStore {
  private readonly live = new Map<string, { record: RouteTokenRecord; expiresAtMs: number }>();
  private readonly used = new Map<string, { bindingFingerprint: string; expiresAtMs: number }>();
  private readonly issued = new Map<string, number>();
  private readonly byCall = new Map<string, string>();

  public async put(
    hash: string,
    record: RouteTokenRecord,
    ttlSeconds: number,
    retentionSeconds: number,
  ): Promise<void> {
    const callKey = `${record.tenantId}\0${record.callId}`;
    const previous = this.byCall.get(callKey);
    if (previous) this.live.delete(previous);
    this.live.set(hash, { record, expiresAtMs: Date.now() + ttlSeconds * 1000 });
    this.issued.set(hash, Date.now() + retentionSeconds * 1000);
    this.byCall.set(callKey, hash);
  }

  public async consume(
    hash: string,
    binding: RouteTokenBinding,
    usedTtlSeconds: number,
  ): Promise<TokenConsumeResult> {
    const used = this.used.get(hash);
    if (used !== undefined && used.expiresAtMs > Date.now()) return { status: 'used' };
    const entry = this.live.get(hash);
    if (!entry) {
      const issuedUntil = this.issued.get(hash);
      return issuedUntil !== undefined && issuedUntil > Date.now()
        ? { status: 'expired' }
        : { status: 'not_found' };
    }
    if (entry.expiresAtMs <= Date.now() || Date.parse(entry.record.expiresAt) <= Date.now()) {
      this.live.delete(hash);
      return { status: 'expired' };
    }
    if (
      entry.record.tenantId !== binding.tenantId ||
      entry.record.callId !== binding.callId ||
      entry.record.correlationId !== binding.correlationId
    ) {
      return { status: 'binding_mismatch' };
    }
    this.live.delete(hash);
    this.byCall.delete(`${entry.record.tenantId}\0${entry.record.callId}`);
    this.used.set(hash, {
      bindingFingerprint: bindingFingerprint(binding),
      expiresAtMs: Date.now() + usedTtlSeconds * 1000,
    });
    return { status: 'valid', record: entry.record };
  }

  public async isUsed(hash: string, binding: RouteTokenBinding): Promise<boolean> {
    const used = this.used.get(hash);
    if (!used) return false;
    if (used.expiresAtMs <= Date.now()) {
      this.used.delete(hash);
      return false;
    }
    return used.bindingFingerprint === bindingFingerprint(binding);
  }
}

export class RouteTokenService {
  public constructor(
    private readonly store: RouteTokenStore,
    private readonly ttlSeconds: number,
    private readonly usedTtlSeconds: number,
  ) {}

  public async issue(
    input: Omit<RouteTokenRecord, 'issuedAt' | 'expiresAt' | 'nonce'>,
  ): Promise<{ token: string; fingerprint: string; expiresInSeconds: number }> {
    const token = randomBytes(32).toString('base64url');
    const hash = hashToken(token);
    const now = new Date();
    const record: RouteTokenRecord = {
      ...input,
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.ttlSeconds * 1000).toISOString(),
      nonce: randomBytes(16).toString('hex'),
    };
    await this.store.put(hash, record, this.ttlSeconds, this.usedTtlSeconds);
    return {
      token,
      fingerprint: tokenFingerprint(token),
      expiresInSeconds: this.ttlSeconds,
    };
  }

  public async consume(token: string, binding: RouteTokenBinding): Promise<TokenConsumeResult> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return { status: 'not_found' };
    return this.store.consume(hashToken(token), binding, this.usedTtlSeconds);
  }

  public async isUsed(token: string, binding: RouteTokenBinding): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
    return this.store.isUsed(hashToken(token), binding);
  }
}

function bindingFingerprint(binding: RouteTokenBinding): string {
  return hashToken(`${binding.tenantId}\0${binding.callId}\0${binding.correlationId}`);
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function tokenFingerprint(token: string): string {
  return hashToken(token).slice(0, 12);
}
