import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify';
import { z } from 'zod';
import type { DatabasePool } from '../infrastructure/database.js';
import {
  DEFAULT_DESTINATION_FAILURE_POLICY,
  FAILURE_POLICY_ACTIONS,
} from '../repositories/routing-repository.js';
import type { CredentialCipher } from '../security/credential-encryption.js';

const uuid = z.string().uuid();
const tenantCreate = z.object({
  name: z.string().trim().min(2).max(120),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  status: z.enum(['active', 'suspended', 'disabled']).default('active'),
});
const tenantPatch = tenantCreate.partial().extend({
  default_fallback_destination_id: uuid.nullable().optional(),
});

const employeeCreate = z.object({
  first_name: z.string().trim().min(1).max(80),
  last_name: z.string().trim().min(1).max(80),
  display_name: z.string().trim().min(1).max(160),
  email: z.string().email().max(255).nullable().optional(),
  role: z.string().trim().min(1).max(120).nullable().optional(),
  department_id: uuid.nullable().optional(),
  active: z.boolean().default(true),
  aliases: z.array(z.string().trim().min(1).max(120)).max(30).default([]),
  destination_id: uuid.optional(),
});
const employeePatch = employeeCreate.omit({ destination_id: true }).partial();

const departmentCreate = z.object({
  name: z.string().trim().min(1).max(120),
  aliases: z.array(z.string().trim().min(1).max(120)).max(30).default([]),
  fallback_destination_id: uuid.nullable().optional(),
});
const departmentPatch = departmentCreate.partial();

const destinationTypes = [
  'extension',
  'queue',
  'ring_group',
  'voicemail',
  'public_number',
  'sip_uri',
  'operator',
  'external_api',
] as const;
const destinationFailurePolicy = z
  .object({
    busy: z.enum(FAILURE_POLICY_ACTIONS).default('fallback'),
    no_answer: z.enum(FAILURE_POLICY_ACTIONS).default('fallback'),
    rejected: z.enum(FAILURE_POLICY_ACTIONS).default('fallback'),
    unavailable: z.enum(FAILURE_POLICY_ACTIONS).default('fallback'),
  })
  .strict();
const destinationCreate = z.object({
  type: z.enum(destinationTypes),
  label: z.string().trim().min(1).max(160),
  pbx_connector_id: uuid,
  internal_extension: z.string().trim().max(32).nullable().optional(),
  dial_string: z.string().trim().min(1).max(128),
  timeout_seconds: z.number().int().min(1).max(300).default(20),
  fallback_destination_id: uuid.nullable().optional(),
  active: z.boolean().default(true),
  failure_policy: destinationFailurePolicy.default(DEFAULT_DESTINATION_FAILURE_POLICY),
});
const destinationPatch = destinationCreate.partial();

const callerDisplayName = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[^\u0000-\u001f\u007f"\\]+$/);
const callerIdentity = z
  .object({
    number: z.string().regex(/^\+?[0-9]{1,20}$/),
    displayName: callerDisplayName.optional(),
  })
  .strict();
const callerIdPolicy = z.union([
  z
    .object({
      mode: z.literal('preserve'),
      sendPAssertedIdentity: z.boolean().optional(),
      sendRemotePartyId: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      mode: z.literal('fixed'),
      identity: callerIdentity,
      sendPAssertedIdentity: z.boolean().optional(),
      sendRemotePartyId: z.boolean().optional(),
    })
    .strict(),
  z.object({ mode: z.literal('anonymous'), displayName: callerDisplayName.optional() }).strict(),
  z
    .object({
      from: z.literal('original'),
      pai: z.boolean(),
      rpid: z.boolean(),
    })
    .strict(),
]);
const connectorConfig = z.record(z.string(), z.unknown()).superRefine((value, context) => {
  const gatewayName = value['gateway_name'];
  if (
    gatewayName !== undefined &&
    (typeof gatewayName !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(gatewayName))
  ) {
    context.addIssue({
      code: 'custom',
      path: ['gateway_name'],
      message: 'gateway_name must be a bounded FreeSWITCH identifier',
    });
  }
});

const connectorCreate = z.object({
  type: z.enum(['3cx', 'generic_sip', 'asterisk', 'freepbx', 'public_did', 'proprietary_api']),
  name: z.string().trim().min(1).max(120),
  status: z.enum(['active', 'disabled', 'degraded']).default('active'),
  sip_host: z.string().regex(/^[A-Za-z0-9.-]{1,255}$/),
  sip_port: z.number().int().min(1).max(65535).default(5060),
  transport: z.enum(['udp', 'tcp', 'tls']).default('udp'),
  authentication_mode: z.enum(['ip', 'digest', 'mtls']).default('ip'),
  username: z.string().min(1).max(128).nullable().optional(),
  password: z.string().min(12).max(512).optional(),
  caller_id_policy: callerIdPolicy.default({ from: 'original', pai: true, rpid: false }),
  dial_prefix: z
    .string()
    .regex(/^[0-9*#]{0,20}$/)
    .default(''),
  strip_prefix: z
    .string()
    .regex(/^[0-9*#]{0,20}$/)
    .default(''),
  timeout_seconds: z.number().int().min(1).max(300).default(25),
  codec_preferences: z
    .array(z.enum(['PCMA', 'PCMU', 'G722']))
    .min(1)
    .max(3)
    .default(['PCMA', 'PCMU']),
  tls_enabled: z.boolean().default(false),
  srtp_enabled: z.boolean().default(false),
  config_json: connectorConfig.default({}),
});
const connectorPatch = connectorCreate.partial();

export function registerAdminRoutes(
  app: FastifyInstance,
  dependencies: {
    database: DatabasePool;
    adminAuth: preHandlerAsyncHookHandler;
    credentialCipher: CredentialCipher;
    maxFallbacks: number;
  },
): void {
  const { database, adminAuth } = dependencies;

  app.get('/api/v1/admin/tenants', { preHandler: adminAuth }, async () => {
    const result = await database.query(
      `SELECT id, name, slug, status, default_pbx_connector_id,
              default_fallback_destination_id, created_at, updated_at
       FROM tenants ORDER BY name`,
    );
    return { items: result.rows };
  });

  app.post('/api/v1/admin/tenants', { preHandler: adminAuth }, async (request, reply) => {
    const body = tenantCreate.parse(request.body);
    const result = await database.query(
      `INSERT INTO tenants (name, slug, status) VALUES ($1,$2,$3)
       RETURNING id, name, slug, status, created_at, updated_at`,
      [body.name, body.slug, body.status],
    );
    return reply.code(201).send(result.rows[0]);
  });

  app.patch('/api/v1/admin/tenants/:id', { preHandler: adminAuth }, async (request, reply) => {
    const id = uuid.parse((request.params as { id?: unknown }).id);
    const body = tenantPatch.parse(request.body);
    if (body.default_fallback_destination_id) {
      const fallbackError = await validateFallbackTarget(
        database,
        id,
        null,
        body.default_fallback_destination_id,
        dependencies.maxFallbacks,
        false,
      );
      if (fallbackError) return reply.code(409).send({ error: fallbackError });
    }
    const updateDefaultFallback = body.default_fallback_destination_id !== undefined;
    const result = await database.query(
      `UPDATE tenants SET
         name = COALESCE($2, name), slug = COALESCE($3, slug),
         status = COALESCE($4, status),
         default_fallback_destination_id =
           CASE WHEN $5::boolean THEN $6::uuid ELSE default_fallback_destination_id END
       WHERE id = $1
       RETURNING id, name, slug, status, default_pbx_connector_id,
                 default_fallback_destination_id, created_at, updated_at`,
      [
        id,
        body.name ?? null,
        body.slug ?? null,
        body.status ?? null,
        updateDefaultFallback,
        body.default_fallback_destination_id ?? null,
      ],
    );
    return result.rows[0] ?? reply.code(404).send({ error: 'tenant_not_found' });
  });

  app.delete('/api/v1/admin/tenants/:id', { preHandler: adminAuth }, async (request, reply) => {
    const id = uuid.parse((request.params as { id?: unknown }).id);
    const result = await database.query(
      `UPDATE tenants SET status = 'disabled' WHERE id = $1 RETURNING id, status`,
      [id],
    );
    return result.rows[0] ?? reply.code(404).send({ error: 'tenant_not_found' });
  });

  registerEmployeeRoutes(app, database, adminAuth);
  registerDepartmentRoutes(app, database, adminAuth, dependencies.maxFallbacks);
  registerDestinationRoutes(app, dependencies);
  registerConnectorRoutes(app, dependencies);
}

function registerEmployeeRoutes(
  app: FastifyInstance,
  database: DatabasePool,
  adminAuth: preHandlerAsyncHookHandler,
): void {
  app.get('/api/v1/admin/employees', { preHandler: adminAuth }, async (request) => {
    const tenant = tenantHeader(request.headers['x-tenant-id']);
    const result = await database.query(
      `SELECT e.id, e.first_name, e.last_name, e.display_name, e.email, e.role,
              e.department_id, e.active, e.aliases, e.created_at, e.updated_at
       FROM employees e JOIN tenants t ON t.id = e.tenant_id
       WHERE (t.id::text = $1 OR t.slug = $1) ORDER BY e.display_name`,
      [tenant],
    );
    return { items: result.rows };
  });

  app.post('/api/v1/admin/employees', { preHandler: adminAuth }, async (request, reply) => {
    const tenant = tenantHeader(request.headers['x-tenant-id']);
    const body = employeeCreate.parse(request.body);
    const client = await database.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `INSERT INTO employees (
           tenant_id, first_name, last_name, display_name, email, role,
           department_id, active, aliases
         ) SELECT id,$2,$3,$4,$5,$6,$7,$8,$9 FROM tenants
           WHERE id::text = $1 OR slug = $1
         RETURNING id, tenant_id, first_name, last_name, display_name, email,
                   role, department_id, active, aliases, created_at, updated_at`,
        [
          tenant,
          body.first_name,
          body.last_name,
          body.display_name,
          body.email ?? null,
          body.role ?? null,
          body.department_id ?? null,
          body.active,
          body.aliases,
        ],
      );
      const employee = result.rows[0] as { id: string; tenant_id: string } | undefined;
      if (!employee) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'tenant_not_found' });
      }
      if (body.destination_id) {
        await client.query(
          `INSERT INTO employee_destinations (tenant_id, employee_id, destination_id)
           VALUES ($1,$2,$3)`,
          [employee.tenant_id, employee.id, body.destination_id],
        );
      }
      await client.query('COMMIT');
      return reply.code(201).send(employee);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.patch('/api/v1/admin/employees/:id', { preHandler: adminAuth }, async (request, reply) => {
    const tenant = tenantHeader(request.headers['x-tenant-id']);
    const id = uuid.parse((request.params as { id?: unknown }).id);
    const body = employeePatch.parse(request.body);
    const result = await database.query(
      `UPDATE employees e SET
         first_name = COALESCE($3, first_name), last_name = COALESCE($4, last_name),
         display_name = COALESCE($5, display_name), email = COALESCE($6, email),
         role = COALESCE($7, role), department_id = COALESCE($8, department_id),
         active = COALESCE($9, active), aliases = COALESCE($10, aliases)
       FROM tenants t
       WHERE e.id = $2 AND e.tenant_id = t.id AND (t.id::text = $1 OR t.slug = $1)
       RETURNING e.id, e.first_name, e.last_name, e.display_name, e.email,
                 e.role, e.department_id, e.active, e.aliases, e.updated_at`,
      [
        tenant,
        id,
        body.first_name ?? null,
        body.last_name ?? null,
        body.display_name ?? null,
        body.email ?? null,
        body.role ?? null,
        body.department_id ?? null,
        body.active ?? null,
        body.aliases ?? null,
      ],
    );
    return result.rows[0] ?? reply.code(404).send({ error: 'employee_not_found' });
  });

  app.delete('/api/v1/admin/employees/:id', { preHandler: adminAuth }, async (request, reply) => {
    const result = await softDeleteTenantResource(database, request, 'employees', 'active');
    return result ?? reply.code(404).send({ error: 'employee_not_found' });
  });
}

function registerDepartmentRoutes(
  app: FastifyInstance,
  database: DatabasePool,
  adminAuth: preHandlerAsyncHookHandler,
  maxFallbacks: number,
): void {
  app.get('/api/v1/admin/departments', { preHandler: adminAuth }, async (request) => {
    const tenant = tenantHeader(request.headers['x-tenant-id']);
    const result = await database.query(
      `SELECT d.id, d.name, d.aliases, d.fallback_destination_id, d.created_at, d.updated_at
       FROM departments d JOIN tenants t ON t.id = d.tenant_id
       WHERE t.id::text = $1 OR t.slug = $1 ORDER BY d.name`,
      [tenant],
    );
    return { items: result.rows };
  });

  app.post('/api/v1/admin/departments', { preHandler: adminAuth }, async (request, reply) => {
    const tenant = tenantHeader(request.headers['x-tenant-id']);
    const body = departmentCreate.parse(request.body);
    if (body.fallback_destination_id) {
      const fallbackError = await validateFallbackTarget(
        database,
        tenant,
        null,
        body.fallback_destination_id,
        maxFallbacks,
        false,
      );
      if (fallbackError) return reply.code(409).send({ error: fallbackError });
    }
    const result = await database.query(
      `INSERT INTO departments (tenant_id, name, aliases, fallback_destination_id)
       SELECT id,$2,$3,$4 FROM tenants WHERE id::text = $1 OR slug = $1
       RETURNING id, tenant_id, name, aliases, fallback_destination_id, created_at, updated_at`,
      [tenant, body.name, body.aliases, body.fallback_destination_id ?? null],
    );
    return result.rows[0]
      ? reply.code(201).send(result.rows[0])
      : reply.code(404).send({ error: 'tenant_not_found' });
  });

  app.patch('/api/v1/admin/departments/:id', { preHandler: adminAuth }, async (request, reply) => {
    const tenant = tenantHeader(request.headers['x-tenant-id']);
    const id = uuid.parse((request.params as { id?: unknown }).id);
    const body = departmentPatch.parse(request.body);
    if (body.fallback_destination_id) {
      const fallbackError = await validateFallbackTarget(
        database,
        tenant,
        null,
        body.fallback_destination_id,
        maxFallbacks,
        false,
      );
      if (fallbackError) return reply.code(409).send({ error: fallbackError });
    }
    const updateFallback = body.fallback_destination_id !== undefined;
    const result = await database.query(
      `UPDATE departments d SET name = COALESCE($3,d.name), aliases = COALESCE($4,d.aliases),
              fallback_destination_id =
                CASE WHEN $5::boolean THEN $6::uuid ELSE d.fallback_destination_id END
       FROM tenants t WHERE d.id = $2 AND d.tenant_id = t.id
         AND (t.id::text = $1 OR t.slug = $1)
       RETURNING d.id, d.name, d.aliases, d.fallback_destination_id, d.updated_at`,
      [
        tenant,
        id,
        body.name ?? null,
        body.aliases ?? null,
        updateFallback,
        body.fallback_destination_id ?? null,
      ],
    );
    return result.rows[0] ?? reply.code(404).send({ error: 'department_not_found' });
  });

  app.delete('/api/v1/admin/departments/:id', { preHandler: adminAuth }, async (request, reply) => {
    const tenant = tenantHeader(request.headers['x-tenant-id']);
    const id = uuid.parse((request.params as { id?: unknown }).id);
    const result = await database.query(
      `DELETE FROM departments d USING tenants t
       WHERE d.id = $2 AND d.tenant_id = t.id AND (t.id::text = $1 OR t.slug = $1)
       RETURNING d.id`,
      [tenant, id],
    );
    return result.rows[0] ?? reply.code(404).send({ error: 'department_not_found' });
  });
}

function registerDestinationRoutes(
  app: FastifyInstance,
  dependencies: {
    database: DatabasePool;
    adminAuth: preHandlerAsyncHookHandler;
    maxFallbacks: number;
  },
): void {
  const { database, adminAuth } = dependencies;
  app.get('/api/v1/admin/destinations', { preHandler: adminAuth }, async (request) => {
    const tenant = tenantHeader(request.headers['x-tenant-id']);
    const result = await database.query(
      `SELECT d.id, d.type, d.label, d.pbx_connector_id, d.internal_extension,
              d.dial_string, d.timeout_seconds, d.fallback_destination_id,
              d.active, d.failure_policy, d.created_at, d.updated_at
       FROM destinations d JOIN tenants t ON t.id = d.tenant_id
       WHERE t.id::text = $1 OR t.slug = $1 ORDER BY d.label`,
      [tenant],
    );
    return { items: result.rows };
  });

  app.post('/api/v1/admin/destinations', { preHandler: adminAuth }, async (request, reply) => {
    const tenant = tenantHeader(request.headers['x-tenant-id']);
    const body = destinationCreate.parse(request.body);
    if (body.fallback_destination_id) {
      const fallbackError = await validateFallbackTarget(
        database,
        tenant,
        null,
        body.fallback_destination_id,
        dependencies.maxFallbacks,
      );
      if (fallbackError) return reply.code(409).send({ error: fallbackError });
    }
    await assertSafeDialTarget(
      database,
      tenant,
      body.pbx_connector_id,
      body.type,
      body.dial_string,
    );
    const result = await database.query(
      `INSERT INTO destinations (
         tenant_id, type, label, pbx_connector_id, internal_extension, dial_string,
         timeout_seconds, fallback_destination_id, active, failure_policy
       ) SELECT id,$2,$3,$4,$5,$6,$7,$8,$9,$10 FROM tenants
           WHERE id::text = $1 OR slug = $1
       RETURNING id, tenant_id, type, label, pbx_connector_id, internal_extension,
                 dial_string, timeout_seconds, fallback_destination_id, active,
                 failure_policy, created_at, updated_at`,
      [
        tenant,
        body.type,
        body.label,
        body.pbx_connector_id,
        body.internal_extension ?? null,
        body.dial_string,
        body.timeout_seconds,
        body.fallback_destination_id ?? null,
        body.active,
        JSON.stringify(body.failure_policy),
      ],
    );
    return result.rows[0]
      ? reply.code(201).send(result.rows[0])
      : reply.code(404).send({ error: 'tenant_not_found' });
  });

  app.patch('/api/v1/admin/destinations/:id', { preHandler: adminAuth }, async (request, reply) => {
    const tenant = tenantHeader(request.headers['x-tenant-id']);
    const id = uuid.parse((request.params as { id?: unknown }).id);
    const body = destinationPatch.parse(request.body);
    if (body.fallback_destination_id) {
      const fallbackError = await validateFallbackTarget(
        database,
        tenant,
        id,
        body.fallback_destination_id,
        dependencies.maxFallbacks,
      );
      if (fallbackError) return reply.code(409).send({ error: fallbackError });
    }
    if (body.dial_string || body.type || body.pbx_connector_id) {
      const existing = await database.query<{
        type: (typeof destinationTypes)[number];
        pbx_connector_id: string;
        dial_string: string;
      }>(
        `SELECT d.type, d.pbx_connector_id, d.dial_string FROM destinations d
         JOIN tenants t ON t.id=d.tenant_id WHERE d.id=$2 AND (t.id::text=$1 OR t.slug=$1)`,
        [tenant, id],
      );
      const current = existing.rows[0];
      if (!current) return reply.code(404).send({ error: 'destination_not_found' });
      await assertSafeDialTarget(
        database,
        tenant,
        body.pbx_connector_id ?? current.pbx_connector_id,
        body.type ?? current.type,
        body.dial_string ?? current.dial_string,
      );
    }
    const result = await database.query(
      `UPDATE destinations d SET
         type=COALESCE($3,type), label=COALESCE($4,label),
         pbx_connector_id=COALESCE($5,pbx_connector_id),
         internal_extension=COALESCE($6,internal_extension), dial_string=COALESCE($7,dial_string),
         timeout_seconds=COALESCE($8,timeout_seconds),
         fallback_destination_id=COALESCE($9,fallback_destination_id),
         active=COALESCE($10,active), failure_policy=COALESCE($11,failure_policy)
       FROM tenants t WHERE d.id=$2 AND d.tenant_id=t.id AND (t.id::text=$1 OR t.slug=$1)
       RETURNING d.id,d.type,d.label,d.pbx_connector_id,d.internal_extension,d.dial_string,
                 d.timeout_seconds,d.fallback_destination_id,d.active,d.failure_policy,d.updated_at`,
      [
        tenant,
        id,
        body.type ?? null,
        body.label ?? null,
        body.pbx_connector_id ?? null,
        body.internal_extension ?? null,
        body.dial_string ?? null,
        body.timeout_seconds ?? null,
        body.fallback_destination_id ?? null,
        body.active ?? null,
        body.failure_policy ? JSON.stringify(body.failure_policy) : null,
      ],
    );
    return result.rows[0] ?? reply.code(404).send({ error: 'destination_not_found' });
  });

  app.delete(
    '/api/v1/admin/destinations/:id',
    { preHandler: adminAuth },
    async (request, reply) => {
      const result = await softDeleteTenantResource(database, request, 'destinations', 'active');
      return result ?? reply.code(404).send({ error: 'destination_not_found' });
    },
  );

  app.patch(
    '/api/v1/admin/destinations/:id/fallback',
    { preHandler: adminAuth },
    async (request, reply) => {
      const tenant = tenantHeader(request.headers['x-tenant-id']);
      const id = uuid.parse((request.params as { id?: unknown }).id);
      const body = z.object({ fallback_destination_id: uuid.nullable() }).parse(request.body);
      if (body.fallback_destination_id) {
        const fallbackError = await validateFallbackTarget(
          database,
          tenant,
          id,
          body.fallback_destination_id,
          dependencies.maxFallbacks,
        );
        if (fallbackError) return reply.code(409).send({ error: fallbackError });
      }
      const result = await database.query(
        `UPDATE destinations d SET fallback_destination_id=$3 FROM tenants t
       WHERE d.id=$2 AND d.tenant_id=t.id AND (t.id::text=$1 OR t.slug=$1)
       RETURNING d.id,d.fallback_destination_id`,
        [tenant, id, body.fallback_destination_id],
      );
      return result.rows[0] ?? reply.code(404).send({ error: 'destination_not_found' });
    },
  );
}

type FallbackValidationError =
  'fallback_not_found' | 'fallback_inactive' | 'fallback_cycle' | 'fallback_max_depth';

async function validateFallbackTarget(
  database: DatabasePool,
  tenant: string,
  sourceId: string | null,
  targetId: string,
  maxFallbacks: number,
  countSource = true,
): Promise<FallbackValidationError | null> {
  const result = await database.query<{
    nodes: number;
    cycle: boolean;
    depth: number;
    all_active: boolean;
  }>(
    `WITH RECURSIVE chain AS (
       SELECT d.id,d.fallback_destination_id,d.active,1 AS depth,
              ARRAY[d.id] AS visited,false AS cycle
       FROM destinations d JOIN tenants t ON t.id=d.tenant_id
       WHERE d.id=$2 AND (t.id::text=$1 OR t.slug=$1)
       UNION ALL
       SELECT d.id,d.fallback_destination_id,d.active,c.depth+1,
              c.visited||d.id,d.id=ANY(c.visited)
       FROM chain c JOIN destinations d ON d.id=c.fallback_destination_id
       WHERE NOT c.cycle
     )
     SELECT count(*)::int AS nodes,
            COALESCE(bool_or(cycle OR id=$3),false) AS cycle,
            COALESCE(max(depth),0)::int AS depth,
            COALESCE(bool_and(active),false) AS all_active
     FROM chain`,
    [tenant, targetId, sourceId],
  );
  const chain = result.rows[0];
  if (!chain || chain.nodes === 0) return 'fallback_not_found';
  if (chain.cycle) return 'fallback_cycle';
  if (!chain.all_active) return 'fallback_inactive';
  // A destination fallback also counts its source as an attempt; a tenant
  // default is itself the first route and therefore does not add one here.
  if (chain.depth + (countSource ? 1 : 0) > maxFallbacks) return 'fallback_max_depth';
  return null;
}

function registerConnectorRoutes(
  app: FastifyInstance,
  dependencies: {
    database: DatabasePool;
    adminAuth: preHandlerAsyncHookHandler;
    credentialCipher: CredentialCipher;
  },
): void {
  const { database, adminAuth } = dependencies;
  const publicColumns = `c.id,c.type,c.name,c.status,c.sip_host,c.sip_port,c.transport,
    c.authentication_mode,c.username,c.caller_id_policy,c.dial_prefix,c.strip_prefix,
    c.timeout_seconds,c.codec_preferences,c.tls_enabled,c.srtp_enabled,c.config_json,
    c.created_at,c.updated_at`;
  app.get('/api/v1/admin/pbx-connectors', { preHandler: adminAuth }, async (request) => {
    const tenant = tenantHeader(request.headers['x-tenant-id']);
    const result = await database.query(
      `SELECT ${publicColumns} FROM pbx_connector_configurations c JOIN tenants t ON t.id=c.tenant_id
       WHERE t.id::text=$1 OR t.slug=$1 ORDER BY c.name`,
      [tenant],
    );
    return { items: result.rows };
  });

  app.post('/api/v1/admin/pbx-connectors', { preHandler: adminAuth }, async (request, reply) => {
    const tenant = tenantHeader(request.headers['x-tenant-id']);
    const body = connectorCreate.parse(request.body);
    assertConnectorSecurity(body);
    const encrypted = body.password ? dependencies.credentialCipher.encrypt(body.password) : null;
    const result = await database.query(
      `INSERT INTO pbx_connector_configurations (
         tenant_id,type,name,status,sip_host,sip_port,transport,authentication_mode,
         username,encrypted_password,caller_id_policy,dial_prefix,strip_prefix,
         timeout_seconds,codec_preferences,tls_enabled,srtp_enabled,config_json
       ) SELECT id,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18
         FROM tenants WHERE id::text=$1 OR slug=$1
       RETURNING id,type,name,status,sip_host,sip_port,transport,authentication_mode,
                 username,caller_id_policy,dial_prefix,strip_prefix,timeout_seconds,
                 codec_preferences,tls_enabled,srtp_enabled,config_json,created_at,updated_at`,
      [
        tenant,
        body.type,
        body.name,
        body.status,
        body.sip_host,
        body.sip_port,
        body.transport,
        body.authentication_mode,
        body.username ?? null,
        encrypted,
        JSON.stringify(body.caller_id_policy),
        body.dial_prefix,
        body.strip_prefix,
        body.timeout_seconds,
        body.codec_preferences,
        body.tls_enabled,
        body.srtp_enabled,
        JSON.stringify(body.config_json),
      ],
    );
    return result.rows[0]
      ? reply.code(201).send(result.rows[0])
      : reply.code(404).send({ error: 'tenant_not_found' });
  });

  app.patch(
    '/api/v1/admin/pbx-connectors/:id',
    { preHandler: adminAuth },
    async (request, reply) => {
      const tenant = tenantHeader(request.headers['x-tenant-id']);
      const id = uuid.parse((request.params as { id?: unknown }).id);
      const body = connectorPatch.parse(request.body);
      if (
        body.transport ||
        body.tls_enabled !== undefined ||
        body.srtp_enabled !== undefined ||
        body.authentication_mode
      ) {
        const existing = await database.query(
          `SELECT c.transport,c.tls_enabled,c.srtp_enabled,c.authentication_mode,c.encrypted_password
         FROM pbx_connector_configurations c JOIN tenants t ON t.id=c.tenant_id
         WHERE c.id=$2 AND (t.id::text=$1 OR t.slug=$1)`,
          [tenant, id],
        );
        const current = existing.rows[0] as Record<string, unknown> | undefined;
        if (!current) return reply.code(404).send({ error: 'connector_not_found' });
        assertConnectorSecurity({ ...current, ...body });
      }
      const encrypted = body.password ? dependencies.credentialCipher.encrypt(body.password) : null;
      const result = await database.query(
        `UPDATE pbx_connector_configurations c SET
         type=COALESCE($3,type),name=COALESCE($4,name),status=COALESCE($5,status),
         sip_host=COALESCE($6,sip_host),sip_port=COALESCE($7,sip_port),transport=COALESCE($8,transport),
         authentication_mode=COALESCE($9,authentication_mode),username=COALESCE($10,username),
         encrypted_password=COALESCE($11,encrypted_password),caller_id_policy=COALESCE($12,caller_id_policy),
         dial_prefix=COALESCE($13,dial_prefix),strip_prefix=COALESCE($14,strip_prefix),
         timeout_seconds=COALESCE($15,timeout_seconds),codec_preferences=COALESCE($16,codec_preferences),
         tls_enabled=COALESCE($17,tls_enabled),srtp_enabled=COALESCE($18,srtp_enabled),
         config_json=COALESCE($19,config_json)
       FROM tenants t WHERE c.id=$2 AND c.tenant_id=t.id AND (t.id::text=$1 OR t.slug=$1)
       RETURNING ${publicColumns}`,
        [
          tenant,
          id,
          body.type ?? null,
          body.name ?? null,
          body.status ?? null,
          body.sip_host ?? null,
          body.sip_port ?? null,
          body.transport ?? null,
          body.authentication_mode ?? null,
          body.username ?? null,
          encrypted,
          body.caller_id_policy ? JSON.stringify(body.caller_id_policy) : null,
          body.dial_prefix ?? null,
          body.strip_prefix ?? null,
          body.timeout_seconds ?? null,
          body.codec_preferences ?? null,
          body.tls_enabled ?? null,
          body.srtp_enabled ?? null,
          body.config_json ? JSON.stringify(body.config_json) : null,
        ],
      );
      return result.rows[0] ?? reply.code(404).send({ error: 'connector_not_found' });
    },
  );

  app.delete(
    '/api/v1/admin/pbx-connectors/:id',
    { preHandler: adminAuth },
    async (request, reply) => {
      const tenant = tenantHeader(request.headers['x-tenant-id']);
      const id = uuid.parse((request.params as { id?: unknown }).id);
      const result = await database.query(
        `UPDATE pbx_connector_configurations c SET status='disabled' FROM tenants t
       WHERE c.id=$2 AND c.tenant_id=t.id AND (t.id::text=$1 OR t.slug=$1)
       RETURNING c.id,c.status`,
        [tenant, id],
      );
      return result.rows[0] ?? reply.code(404).send({ error: 'connector_not_found' });
    },
  );
}

async function assertSafeDialTarget(
  database: DatabasePool,
  tenant: string,
  connectorId: string,
  type: (typeof destinationTypes)[number],
  target: string,
): Promise<void> {
  const result = await database.query<{ sip_host: string; config_json: Record<string, unknown> }>(
    `SELECT c.sip_host,c.config_json FROM pbx_connector_configurations c JOIN tenants t ON t.id=c.tenant_id
     WHERE c.id=$2 AND (t.id::text=$1 OR t.slug=$1)`,
    [tenant, connectorId],
  );
  const connector = result.rows[0];
  if (!connector)
    throw Object.assign(new Error('PBX connector does not belong to this tenant'), {
      statusCode: 422,
    });
  if (['extension', 'queue', 'ring_group', 'voicemail', 'operator'].includes(type)) {
    if (!/^[0-9*#]{1,32}$/.test(target))
      throw Object.assign(new Error('Unsafe internal dial target'), { statusCode: 422 });
    return;
  }
  if (type === 'public_number') {
    const prefixes = connector.config_json['allowed_public_prefixes'];
    if (
      !/^\+[1-9][0-9]{5,14}$/.test(target) ||
      !Array.isArray(prefixes) ||
      !prefixes.some((prefix) => typeof prefix === 'string' && target.startsWith(prefix))
    ) {
      throw Object.assign(new Error('Public number is not allowlisted by the connector'), {
        statusCode: 422,
      });
    }
    return;
  }
  if (type === 'sip_uri') {
    const match = /^sip:[A-Za-z0-9_.+-]{1,64}@([A-Za-z0-9.-]{1,255})$/.exec(target);
    const domains = connector.config_json['allowed_sip_domains'];
    if (!match || !Array.isArray(domains) || !domains.includes(match[1])) {
      throw Object.assign(new Error('SIP URI domain is not allowlisted by the connector'), {
        statusCode: 422,
      });
    }
    return;
  }
  throw Object.assign(
    new Error('external_api destinations require a separately implemented adapter'),
    { statusCode: 422 },
  );
}

function assertConnectorSecurity(value: Record<string, unknown>): void {
  if (value['transport'] === 'tls' && value['tls_enabled'] === false) {
    throw Object.assign(new Error('TLS transport requires tls_enabled'), { statusCode: 422 });
  }
  if (value['srtp_enabled'] === true && value['tls_enabled'] !== true) {
    throw Object.assign(new Error('This MVP requires SIP TLS when SRTP is enabled'), {
      statusCode: 422,
    });
  }
  if (
    value['authentication_mode'] === 'digest' &&
    !value['password'] &&
    !value['encrypted_password']
  ) {
    throw Object.assign(new Error('Digest authentication requires a password'), {
      statusCode: 422,
    });
  }
}

async function softDeleteTenantResource(
  database: DatabasePool,
  request: { headers: Record<string, unknown>; params: unknown },
  table: 'employees' | 'destinations',
  flag: 'active',
): Promise<Record<string, unknown> | null> {
  const tenant = tenantHeader(request.headers['x-tenant-id']);
  const id = uuid.parse((request.params as { id?: unknown }).id);
  const result = await database.query<Record<string, unknown>>(
    `UPDATE ${table} r SET ${flag}=false FROM tenants t
     WHERE r.id=$2 AND r.tenant_id=t.id AND (t.id::text=$1 OR t.slug=$1)
     RETURNING r.id,r.${flag}`,
    [tenant, id],
  );
  return result.rows[0] ?? null;
}

function tenantHeader(value: unknown): string {
  return z.string().min(2).max(64).parse(value);
}
