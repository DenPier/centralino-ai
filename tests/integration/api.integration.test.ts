import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../apps/api/src/app.js';
import { loadConfig } from '../../apps/api/src/config.js';
import { RoutingRepository } from '../../apps/api/src/repositories/routing-repository.js';
import { stableStringify } from '../../apps/api/src/security/auth.js';

const integration = process.env['RUN_INTEGRATION'] === 'true' ? describe : describe.skip;
const serviceToken = 'integration-internal-service-token-000000';
const routingKey = 'integration-routing-api-key-000000';
const tenantTwoRoutingKey = 'integration-tenant-two-routing-key-000000';
const adminKey = 'integration-admin-api-key-000000000';
const hmacKey = 'integration-hmac-signing-key-0000000';
const tenantOneId = '00000000-0000-4000-8000-000000000001';
const tenantTwoId = '00000000-0000-4000-8000-000000000002';
const tenantTwoPersonId = '40000000-0000-4000-8000-000000000102';

integration.sequential('API with PostgreSQL and Redis', () => {
  let app: FastifyInstance;
  let pool: pg.Pool;

  beforeAll(async () => {
    const databaseUrl = process.env['DATABASE_URL']!;
    const redisUrl = process.env['REDIS_URL']!;
    pool = new pg.Pool({ connectionString: databaseUrl });
    await seedSecondTenant(pool);
    app = await buildApp(
      loadConfig({
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: databaseUrl,
        REDIS_URL: redisUrl,
        INTERNAL_AUTH_MODE: 'either',
        INTERNAL_SERVICE_TOKEN: serviceToken,
        INTERNAL_HMAC_KEY: hmacKey,
        ROUTING_API_KEY: routingKey,
        ROUTING_API_KEYS_JSON: JSON.stringify({
          'azienda-demo': routingKey,
          'tenant-two': tenantTwoRoutingKey,
        }),
        ADMIN_API_KEY: adminKey,
        CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 4).toString('base64url'),
        LOG_LEVEL: 'silent',
        METRICS_ENABLED: 'true',
        WORKER_HEALTH_URL: 'http://127.0.0.1:9/ready',
      }),
    );
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('protects internal APIs and rejects an invalid HMAC', async () => {
    const payload = incomingPayload(`auth-${randomUUID()}`, randomUUID(), 'azienda-demo');
    expect(
      (await app.inject({ method: 'POST', url: '/api/v1/internal/calls/events', payload }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/internal/calls/events',
          headers: {
            'x-timestamp': String(Math.floor(Date.now() / 1000)),
            'x-nonce': 'abcdefghijklmnop',
            'x-signature': '0'.repeat(64),
          },
          payload,
        })
      ).statusCode,
    ).toBe(401);
  });

  it('accepts a valid signed request and rejects its replay', async () => {
    const path = '/api/v1/internal/calls/events';
    const payload = incomingPayload(`hmac-${randomUUID()}`, randomUUID(), 'azienda-demo');
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomUUID().replaceAll('-', '');
    const bodyHash = createHash('sha256').update(stableStringify(payload)).digest('hex');
    const canonical = [timestamp, nonce, 'POST', path, bodyHash].join('\n');
    const signature = createHmac('sha256', hmacKey).update(canonical).digest('hex');
    const headers = { 'x-timestamp': timestamp, 'x-nonce': nonce, 'x-signature': signature };
    expect((await app.inject({ method: 'POST', url: path, headers, payload })).statusCode).toBe(
      202,
    );
    expect((await app.inject({ method: 'POST', url: path, headers, payload })).statusCode).toBe(
      409,
    );
  });

  it('resolves Mario, hides the extension, authorizes once and rejects cross-tenant/replay', async () => {
    const call = await createConnectedCall(app, 'azienda-demo');
    const resolution = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/resolve-destination',
      headers: routingHeaders(),
      payload: {
        tenant_id: 'azienda-demo',
        call_id: call.callId,
        requested_person: 'UFFICIO FATTURE',
        caller_id: '+393331234567',
      },
    });
    expect(resolution.statusCode).toBe(200);
    const resolved = resolution.json<{
      status: string;
      display_name: string;
      route_token: string;
    }>();
    expect(resolved).toMatchObject({ status: 'resolved', display_name: 'Mario Rossi' });
    expect(resolved).not.toHaveProperty('dial_string');
    expect(resolved).not.toHaveProperty('internal_extension');

    const handoffPayload = {
      route_token: resolved.route_token,
      call_id: call.callId,
      correlation_id: call.correlationId,
    };
    const wrongTenant = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/handoff/validate',
      headers: { ...internalHeaders(), 'x-tenant-id': 'tenant-two' },
      payload: handoffPayload,
    });
    expect(wrongTenant.statusCode).toBe(409);

    const valid = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/handoff/validate',
      headers: { ...internalHeaders(), 'x-tenant-id': 'azienda-demo' },
      payload: handoffPayload,
    });
    expect(valid.statusCode).toBe(200);
    const validated = valid.json<{
      routes: Array<{
        dial_string: string;
        failure_policy: Record<string, string>;
        connector: { gateway_name?: string };
      }>;
    }>();
    expect(validated.routes[0]).toMatchObject({
      dial_string: '201',
      failure_policy: {
        busy: 'fallback',
        no_answer: 'fallback',
        rejected: 'fallback',
        unavailable: 'fallback',
      },
      connector: { gateway_name: 'pbx' },
    });
    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/handoff/validate',
      headers: { ...internalHeaders(), 'x-tenant-id': 'azienda-demo' },
      payload: handoffPayload,
    });
    expect(replay.statusCode).toBe(409);
    expect(replay.json()).toEqual({ error: 'route_token_used' });

    const metrics = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.body).toContain('voice_gateway_route_token_validation_total{outcome="used"} 1');
  });

  it('isolates directory records and abstract IDs by tenant', async () => {
    const call = await createConnectedCall(app, 'tenant-two', '+393339999999');
    const wrongTenantCredential = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/resolve-destination',
      headers: routingHeaders(),
      payload: { tenant_id: 'tenant-two', call_id: call.callId, requested_person: 'Mario Rossi' },
    });
    expect(wrongTenantCredential.statusCode).toBe(401);

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/resolve-destination',
      headers: routingHeaders(tenantTwoRoutingKey),
      payload: { tenant_id: 'tenant-two', call_id: call.callId, requested_person: 'Mario Rossi' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'resolved',
      display_name: 'Mario Rossi - Tenant Two',
    });

    const otherCall = await createConnectedCall(app, 'tenant-two', '+393339999999');
    const crossTenantId = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/resolve-by-id',
      headers: routingHeaders(tenantTwoRoutingKey),
      payload: {
        tenant_id: 'tenant-two',
        call_id: otherCall.callId,
        person_id: '40000000-0000-4000-8000-000000000001',
      },
    });
    expect(crossTenantId.statusCode).toBe(404);
  });

  it('does not consume a live token when the call is not transferable', async () => {
    const call = await createConnectedCall(app, 'azienda-demo');
    const resolved = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/resolve-destination',
      headers: routingHeaders(),
      payload: {
        tenant_id: 'azienda-demo',
        call_id: call.callId,
        requested_person: 'Mario Rossi',
      },
    });
    expect(resolved.statusCode).toBe(200);
    const routeToken = resolved.json<{ route_token: string }>().route_token;

    const unresolved = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/resolve-destination',
      headers: routingHeaders(),
      payload: {
        tenant_id: 'azienda-demo',
        call_id: call.callId,
        requested_person: 'Persona che non esiste',
      },
    });
    expect(unresolved.json()).toMatchObject({ status: 'not_found' });

    const handoff = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/handoff/validate',
      headers: { ...internalHeaders(), 'x-tenant-id': 'azienda-demo' },
      payload: {
        route_token: routeToken,
        call_id: call.callId,
        correlation_id: call.correlationId,
      },
    });
    expect(handoff.statusCode).toBe(409);
    expect(handoff.json()).toMatchObject({
      error: 'call_not_transferable',
      status: 'AI_CONNECTED',
    });

    await pool.query(
      `UPDATE call_sessions SET status='DESTINATION_RESOLVED'
       WHERE tenant_id=$1 AND external_call_id=$2`,
      [tenantOneId, call.callId],
    );
    const retry = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/handoff/validate',
      headers: { ...internalHeaders(), 'x-tenant-id': 'azienda-demo' },
      payload: {
        route_token: routeToken,
        call_id: call.callId,
        correlation_id: call.correlationId,
      },
    });
    expect(retry.statusCode).toBe(200);
  });

  it('resolves a department queue and excludes inactive employees and destinations', async () => {
    const departmentCall = await createConnectedCall(app, 'azienda-demo');
    const department = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/resolve-destination',
      headers: routingHeaders(),
      payload: {
        tenant_id: 'azienda-demo',
        call_id: departmentCall.callId,
        requested_department: 'AMMINISTRAZIONE',
      },
    });
    expect(department.json()).toMatchObject({
      status: 'resolved',
      display_name: 'Amministrazione',
    });

    await pool.query('UPDATE employees SET active=false WHERE id=$1', [tenantTwoPersonId]);
    try {
      const inactiveEmployeeCall = await createConnectedCall(app, 'tenant-two', '+393339999999');
      const inactiveEmployee = await app.inject({
        method: 'POST',
        url: '/api/v1/routing/resolve-destination',
        headers: routingHeaders(tenantTwoRoutingKey),
        payload: {
          tenant_id: 'tenant-two',
          call_id: inactiveEmployeeCall.callId,
          requested_person: 'Mario Rossi',
        },
      });
      expect(inactiveEmployee.json()).toMatchObject({ status: 'not_found' });
    } finally {
      await pool.query('UPDATE employees SET active=true WHERE id=$1', [tenantTwoPersonId]);
    }

    await pool.query(
      `UPDATE destinations SET active=false
       WHERE id='30000000-0000-4000-8000-000000000102'`,
    );
    try {
      const inactiveDestinationCall = await createConnectedCall(app, 'tenant-two', '+393339999999');
      const inactiveDestination = await app.inject({
        method: 'POST',
        url: '/api/v1/routing/resolve-destination',
        headers: routingHeaders(tenantTwoRoutingKey),
        payload: {
          tenant_id: 'tenant-two',
          call_id: inactiveDestinationCall.callId,
          requested_person: 'Mario Rossi',
        },
      });
      expect(inactiveDestination.json()).toMatchObject({ status: 'not_found' });
    } finally {
      await pool.query(
        `UPDATE destinations SET active=true
         WHERE id='30000000-0000-4000-8000-000000000102'`,
      );
    }
  });

  it('identifies a tenant from called number and source trunk', async () => {
    const callId = `mapping-${randomUUID()}`;
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/calls/events',
      headers: internalHeaders(),
      payload: incomingPayload(callId, randomUUID()),
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({ tenant_id: tenantOneId, call_id: callId });
  });

  it('enforces same-tenant connectors at the database boundary', async () => {
    await expect(
      pool.query(
        `INSERT INTO destinations
          (tenant_id,type,label,pbx_connector_id,internal_extension,dial_string)
         VALUES ($1,'extension',$2,'10000000-0000-4000-8000-000000000001','333','333')`,
        [tenantTwoId, `cross-${randomUUID()}`],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('validates fallback cycles/depth on every admin mutation path', async () => {
    const tooDeep = await app.inject({
      method: 'PATCH',
      url: '/api/v1/admin/destinations/30000000-0000-4000-8000-000000000204',
      headers: adminHeaders(),
      payload: {
        fallback_destination_id: '30000000-0000-4000-8000-000000000201',
      },
    });
    expect(tooDeep.statusCode).toBe(409);
    expect(tooDeep.json()).toMatchObject({ error: 'fallback_max_depth' });

    const cycle = await app.inject({
      method: 'PATCH',
      url: '/api/v1/admin/destinations/30000000-0000-4000-8000-000000000999',
      headers: adminHeaders(),
      payload: {
        fallback_destination_id: '30000000-0000-4000-8000-000000000201',
      },
    });
    expect(cycle.statusCode).toBe(409);
    expect(cycle.json()).toMatchObject({ error: 'fallback_cycle' });

    const crossTenantDepartment = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/departments',
      headers: adminHeaders(),
      payload: {
        name: `cross-tenant-fallback-${randomUUID()}`,
        fallback_destination_id: '30000000-0000-4000-8000-000000000102',
      },
    });
    expect(crossTenantDepartment.statusCode).toBe(409);
    expect(crossTenantDepartment.json()).toMatchObject({ error: 'fallback_not_found' });

    try {
      const clearedDepartment = await app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/departments/20000000-0000-4000-8000-000000000001',
        headers: adminHeaders(),
        payload: { fallback_destination_id: null },
      });
      expect(clearedDepartment.statusCode).toBe(200);
      expect(clearedDepartment.json()).toMatchObject({ fallback_destination_id: null });

      await pool.query(
        `UPDATE destinations SET active=false
         WHERE id='30000000-0000-4000-8000-000000000202'`,
      );
      const inactiveDepartmentFallback = await app.inject({
        method: 'PATCH',
        url: '/api/v1/admin/departments/20000000-0000-4000-8000-000000000001',
        headers: adminHeaders(),
        payload: { fallback_destination_id: '30000000-0000-4000-8000-000000000202' },
      });
      expect(inactiveDepartmentFallback.statusCode).toBe(409);
      expect(inactiveDepartmentFallback.json()).toMatchObject({ error: 'fallback_inactive' });
    } finally {
      await pool.query(
        `UPDATE destinations SET active=true
         WHERE id='30000000-0000-4000-8000-000000000202'`,
      );
      await pool.query(
        `UPDATE departments SET fallback_destination_id='30000000-0000-4000-8000-000000000600'
         WHERE id='20000000-0000-4000-8000-000000000001'`,
      );
    }
  });

  it('rejects unknown caller-ID policy shapes instead of preserving identity implicitly', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/pbx-connectors',
      headers: adminHeaders(),
      payload: {
        type: 'generic_sip',
        name: `invalid-policy-${randomUUID()}`,
        sip_host: 'mock-pbx',
        caller_id_policy: { mode: 'surprise', passthrough: true },
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: 'validation_error' });
  });

  it('normalizes destination failure policies and rejects unknown causes', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/destinations',
      headers: adminHeaders(),
      payload: {
        type: 'extension',
        label: `partial-failure-policy-${randomUUID()}`,
        pbx_connector_id: '10000000-0000-4000-8000-000000000001',
        dial_string: '555',
        failure_policy: { busy: 'fail' },
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      failure_policy: {
        busy: 'fail',
        no_answer: 'fallback',
        rejected: 'fallback',
        unavailable: 'fallback',
      },
    });

    const unknownCause = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/destinations',
      headers: adminHeaders(),
      payload: {
        type: 'extension',
        label: `unknown-failure-policy-${randomUUID()}`,
        pbx_connector_id: '10000000-0000-4000-8000-000000000001',
        dial_string: '556',
        failure_policy: { busy: 'fallback', technical_error: 'fallback' },
      },
    });
    expect(unknownCause.statusCode).toBe(400);
    expect(unknownCause.json()).toMatchObject({ error: 'validation_error' });
  });

  it('configures a validated tenant default fallback through the admin API', async () => {
    const terminalDestinationId = randomUUID();
    try {
      const configured = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/tenants/${tenantOneId}`,
        headers: adminHeaders(),
        payload: {
          default_fallback_destination_id: '30000000-0000-4000-8000-000000000999',
        },
      });
      expect(configured.statusCode).toBe(200);
      expect(configured.json()).toMatchObject({
        default_fallback_destination_id: '30000000-0000-4000-8000-000000000999',
      });

      await pool.query(
        `INSERT INTO destinations
           (id,tenant_id,type,label,pbx_connector_id,dial_string,active)
         VALUES ($1,$2,'extension',$3,'10000000-0000-4000-8000-000000000001','557',true)`,
        [terminalDestinationId, tenantOneId, `tenant-default-source-${terminalDestinationId}`],
      );
      const repository = new RoutingRepository(pool);
      const authorizedChain = await repository.listFallbackChain(
        tenantOneId,
        terminalDestinationId,
        4,
        '30000000-0000-4000-8000-000000000999',
      );
      expect(authorizedChain.map((route) => route.destinationId)).toEqual([
        terminalDestinationId,
        '30000000-0000-4000-8000-000000000999',
      ]);
      const missingPrimary = await repository.listFallbackChain(
        tenantOneId,
        randomUUID(),
        4,
        '30000000-0000-4000-8000-000000000999',
      );
      expect(missingPrimary).toEqual([]);

      const crossTenant = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/tenants/${tenantOneId}`,
        headers: adminHeaders(),
        payload: {
          default_fallback_destination_id: '30000000-0000-4000-8000-000000000102',
        },
      });
      expect(crossTenant.statusCode).toBe(409);
      expect(crossTenant.json()).toMatchObject({ error: 'fallback_not_found' });
    } finally {
      await pool.query(`UPDATE tenants SET default_fallback_destination_id=$2 WHERE id=$1`, [
        tenantOneId,
        '30000000-0000-4000-8000-000000000900',
      ]);
      await pool.query('DELETE FROM destinations WHERE id=$1', [terminalDestinationId]);
    }
  });

  it('deduplicates terminal state events even when callers use different keys', async () => {
    const call = await createConnectedCall(app, 'azienda-demo');
    const terminalPayload = (idempotencyKey: string) => ({
      tenant_id: 'azienda-demo',
      call_id: call.callId,
      correlation_id: call.correlationId,
      event_type: 'caller_hangup',
      source: 'worker',
      idempotency_key: idempotencyKey,
      payload: {},
    });
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/calls/events',
      headers: internalHeaders(),
      payload: terminalPayload(`${call.correlationId}:terminal:first`),
    });
    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/calls/events',
      headers: internalHeaders(),
      payload: terminalPayload(`${call.correlationId}:terminal:second`),
    });
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ duplicate: true });
    const count = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM call_events e
       JOIN call_sessions c ON c.id=e.call_session_id
       WHERE c.external_call_id=$1 AND e.event_type='caller_hangup'`,
      [call.callId],
    );
    expect(count.rows[0]?.count).toBe(1);
  });

  it('atomically treats an A-leg hangup after bridge as completion across both ESL listeners', async () => {
    const call = await createConnectedCall(app, 'azienda-demo');
    const events = ['transfer_requested', 'pbx_dialing', 'answered', 'bridging', 'bridged'];
    for (const eventType of events) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/calls/events',
        headers: internalHeaders(),
        payload: {
          tenant_id: 'azienda-demo',
          call_id: call.callId,
          correlation_id: call.correlationId,
          event_type: eventType,
          source: 'worker',
          idempotency_key: `${call.correlationId}:${eventType}`,
          payload: {},
        },
      });
      expect(response.statusCode).toBe(202);
    }

    const callerHangup = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/calls/events',
      headers: internalHeaders(),
      payload: {
        tenant_id: 'azienda-demo',
        call_id: call.callId,
        correlation_id: call.correlationId,
        event_type: 'caller_hangup',
        source: 'worker',
        idempotency_key: `${call.correlationId}:terminal:caller_hangup`,
        payload: {},
      },
    });
    expect(callerHangup.statusCode).toBe(202);
    expect(callerHangup.json()).toMatchObject({ status: 'COMPLETED', duplicate: false });

    const orchestratorCompletion = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/calls/events',
      headers: internalHeaders(),
      payload: {
        tenant_id: 'azienda-demo',
        call_id: call.callId,
        correlation_id: call.correlationId,
        event_type: 'completed',
        source: 'worker',
        idempotency_key: `${call.correlationId}:terminal:completed`,
        payload: {},
      },
    });
    expect(orchestratorCompletion.statusCode).toBe(200);
    expect(orchestratorCompletion.json()).toMatchObject({ status: 'COMPLETED', duplicate: true });

    const stored = await pool.query<{ status: string }>(
      'SELECT status FROM call_sessions WHERE tenant_id=$1 AND external_call_id=$2',
      [tenantOneId, call.callId],
    );
    expect(stored.rows[0]?.status).toBe('COMPLETED');
  });

  it('rejects arbitrary SIP domains and unauthenticated routing', async () => {
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/routing/resolve-destination',
          payload: { tenant_id: 'azienda-demo', call_id: 'call-123', requested_person: 'Mario' },
        })
      ).statusCode,
    ).toBe(401);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/destinations',
      headers: { 'x-api-key': adminKey, 'x-tenant-id': 'azienda-demo' },
      payload: {
        type: 'sip_uri',
        label: `evil-${randomUUID()}`,
        pbx_connector_id: '10000000-0000-4000-8000-000000000001',
        dial_string: 'sip:attacker@evil.example',
      },
    });
    expect(response.statusCode).toBe(422);

    const oversizedHeader = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/handoff/validate',
      headers: { ...internalHeaders(), 'x-tenant-id': 'x'.repeat(256) },
      payload: {
        route_token: 'A'.repeat(43),
        call_id: 'call-123',
        correlation_id: '60000000-0000-4000-8000-000000000001',
      },
    });
    expect(oversizedHeader.statusCode).toBe(400);
  });
});

function internalHeaders(): Record<string, string> {
  return { authorization: `Bearer ${serviceToken}` };
}

function routingHeaders(key = routingKey): Record<string, string> {
  return { authorization: `Bearer ${key}` };
}

function adminHeaders(): Record<string, string> {
  return { 'x-api-key': adminKey, 'x-tenant-id': 'azienda-demo' };
}

function incomingPayload(callId: string, correlationId: string, tenantId?: string) {
  return {
    ...(tenantId ? { tenant_id: tenantId } : {}),
    call_id: callId,
    correlation_id: correlationId,
    caller_id: '+393331234567',
    called_number: '+390212345678',
    source_trunk: 'carrier_demo',
    event_type: 'incoming',
    source: 'freeswitch',
    idempotency_key: `${correlationId}:incoming`,
    payload: {},
  };
}

async function createConnectedCall(
  app: FastifyInstance,
  tenantId: string,
  callerId = '+393331234567',
): Promise<{ callId: string; correlationId: string }> {
  const callId = `test-${randomUUID()}`;
  const correlationId = randomUUID();
  const incoming = { ...incomingPayload(callId, correlationId, tenantId), caller_id: callerId };
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/internal/calls/events',
        headers: internalHeaders(),
        payload: incoming,
      })
    ).statusCode,
  ).toBe(202);
  for (const eventType of ['ai_dialing', 'ai_connected']) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/calls/events',
      headers: internalHeaders(),
      payload: {
        tenant_id: tenantId,
        call_id: callId,
        correlation_id: correlationId,
        event_type: eventType,
        source: 'worker',
        idempotency_key: `${correlationId}:${eventType}`,
        payload: {},
      },
    });
    expect(response.statusCode).toBe(202);
  }
  return { callId, correlationId };
}

async function seedSecondTenant(pool: pg.Pool): Promise<void> {
  await pool.query(`
    INSERT INTO tenants (id,name,slug,status)
    VALUES ('${tenantTwoId}','Tenant Two','tenant-two','active') ON CONFLICT (id) DO NOTHING;
    INSERT INTO pbx_connector_configurations
      (id,tenant_id,type,name,sip_host,config_json)
    VALUES ('10000000-0000-4000-8000-000000000102','${tenantTwoId}','generic_sip','Tenant Two PBX','mock-pbx','{"gateway_name":"pbx"}')
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO departments (id,tenant_id,name,aliases)
    VALUES ('20000000-0000-4000-8000-000000000102','${tenantTwoId}','Amministrazione',ARRAY['fatture'])
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO destinations
      (id,tenant_id,type,label,pbx_connector_id,internal_extension,dial_string,active)
    VALUES ('30000000-0000-4000-8000-000000000102','${tenantTwoId}','extension','Tenant Two Mario',
            '10000000-0000-4000-8000-000000000102','102','102',true)
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO employees
      (id,tenant_id,first_name,last_name,display_name,department_id,active,aliases)
    VALUES ('${tenantTwoPersonId}','${tenantTwoId}','Mario','Rossi','Mario Rossi - Tenant Two',
            '20000000-0000-4000-8000-000000000102',true,ARRAY['Mario Rossi'])
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO employee_destinations (tenant_id,employee_id,destination_id)
    VALUES ('${tenantTwoId}','${tenantTwoPersonId}','30000000-0000-4000-8000-000000000102')
    ON CONFLICT DO NOTHING;
  `);
}
