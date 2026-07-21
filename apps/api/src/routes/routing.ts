import type { FastifyBaseLogger, FastifyInstance, preHandlerAsyncHookHandler } from 'fastify';
import { z } from 'zod';
import {
  DirectoryMatcher,
  normalizeDirectoryText,
  type DirectoryPerson,
} from '../../../../packages/domain/src/index.js';
import type { GatewayMetrics } from '../observability/metrics.js';
import type { CallRecord, CallRepository } from '../repositories/call-repository.js';
import type {
  DepartmentEntry,
  DirectoryEntry,
  DirectoryRepository,
} from '../repositories/directory-repository.js';
import type { TenantRecord, TenantRepository } from '../repositories/tenant-repository.js';
import type { RouteTokenService } from '../services/route-token.js';

const common = z.object({
  tenant_id: z.string().regex(/^[A-Za-z0-9-]{2,64}$/),
  call_id: z.string().regex(/^[A-Za-z0-9._:@-]{1,255}$/),
  caller_id: z
    .union([z.string().regex(/^[+0-9*#]{1,32}$/), z.enum(['anonymous', 'unknown', 'unavailable'])])
    .optional(),
});

const resolveSchema = common
  .extend({
    requested_person: z.string().trim().min(1).max(120).optional(),
    requested_department: z.string().trim().min(1).max(120).optional(),
  })
  .refine((body) => body.requested_person || body.requested_department, {
    message: 'requested_person or requested_department is required',
  });

const resolveByIdSchema = common.extend({
  person_id: z.string().uuid(),
});

export function registerRoutingRoutes(
  app: FastifyInstance,
  dependencies: {
    tenantRepository: TenantRepository;
    callRepository: CallRepository;
    directoryRepository: DirectoryRepository;
    routeTokenService: RouteTokenService;
    metrics: GatewayMetrics;
    fuzzyThreshold: number;
    ambiguityDelta: number;
    routingAuth: preHandlerAsyncHookHandler;
  },
): void {
  const matcher = new DirectoryMatcher({
    fuzzyThreshold: dependencies.fuzzyThreshold,
    ambiguityDelta: dependencies.ambiguityDelta,
  });

  app.post(
    '/api/v1/routing/resolve-destination',
    { preHandler: dependencies.routingAuth },
    async (request, reply) => {
      const startedAt = process.hrtime.bigint();
      const body = resolveSchema.parse(request.body);
      const context = await getContext(body, dependencies);
      if ('error' in context) return reply.code(context.code).send({ error: context.error });
      const { tenant, call } = context;

      if (!(await dependencies.callRepository.setResolving(call))) {
        const error =
          call.status === 'DESTINATION_RESOLVING'
            ? 'call_resolution_in_progress'
            : 'call_not_resolvable';
        return reply.code(409).send({ error, status: call.status });
      }

      try {
        if (!body.requested_person && body.requested_department) {
          const departments = await dependencies.directoryRepository.listDepartments(tenant.id);
          const departmentResult = resolveDepartment(departments, body.requested_department);
          if (departmentResult.status !== 'resolved') {
            await dependencies.callRepository.setResolutionUnresolved(
              call,
              departmentResult.status,
              {},
            );
            observeResolution(dependencies.metrics, departmentResult.status, startedAt);
            if (departmentResult.status === 'ambiguous') {
              return { status: 'ambiguous', matches: departmentResult.matches };
            }
            return {
              status: 'not_found',
              suggested_action: 'ask_for_department_or_transfer_to_operator',
            };
          }
          const issued = await issueForDestination(
            tenant,
            call,
            departmentResult.department.destinationId,
            departmentResult.department.connectorId,
            departmentResult.department.fallbackDestinationId,
            dependencies,
          );
          observeResolution(dependencies.metrics, 'resolved', startedAt);
          return {
            status: 'resolved',
            display_name: departmentResult.department.name,
            route_token: issued.token,
            expires_in_seconds: issued.expiresInSeconds,
          };
        }

        const entries = await dependencies.directoryRepository.listPeople(tenant.id);
        const resolution = matcher.resolve(entries.map(toDirectoryPerson), {
          tenantId: tenant.id,
          ...(body.requested_person ? { requestedPerson: body.requested_person } : {}),
          ...(body.requested_department ? { requestedDepartment: body.requested_department } : {}),
        });
        if (resolution.status === 'ambiguous') {
          await dependencies.callRepository.setResolutionUnresolved(call, 'ambiguous', {
            match_count: resolution.matches.length,
          });
          observeResolution(dependencies.metrics, 'ambiguous', startedAt);
          return {
            status: 'ambiguous',
            matches: resolution.matches.map((match) => ({
              person_id: match.personId,
              display_name: match.displayName,
              department: match.department ?? null,
            })),
          };
        }
        if (resolution.status === 'not_found') {
          await dependencies.callRepository.setResolutionUnresolved(call, 'not_found', {
            reason: resolution.reason,
          });
          observeResolution(dependencies.metrics, 'not_found', startedAt);
          return {
            status: 'not_found',
            suggested_action: 'ask_for_department_or_transfer_to_operator',
          };
        }
        const entry = entries.find((candidate) => candidate.personId === resolution.match.personId);
        if (!entry) throw new Error('Resolved directory entry disappeared');
        const issued = await issueForEntry(tenant, call, entry, dependencies);
        observeResolution(dependencies.metrics, 'resolved', startedAt);
        return {
          status: 'resolved',
          display_name: entry.displayName,
          route_token: issued.token,
          expires_in_seconds: issued.expiresInSeconds,
        };
      } catch (error) {
        await recoverResolution(call, dependencies.callRepository, request.log, error);
        throw error;
      }
    },
  );

  app.post(
    '/api/v1/routing/resolve-by-id',
    { preHandler: dependencies.routingAuth },
    async (request, reply) => {
      const body = resolveByIdSchema.parse(request.body);
      const context = await getContext(body, dependencies);
      if ('error' in context) return reply.code(context.code).send({ error: context.error });
      const entry = await dependencies.directoryRepository.findPerson(
        context.tenant.id,
        body.person_id,
      );
      if (!entry) return reply.code(404).send({ error: 'person_not_found' });
      if (!(await dependencies.callRepository.setResolving(context.call))) {
        const error =
          context.call.status === 'DESTINATION_RESOLVING'
            ? 'call_resolution_in_progress'
            : 'call_not_resolvable';
        return reply.code(409).send({ error, status: context.call.status });
      }
      try {
        const issued = await issueForEntry(context.tenant, context.call, entry, dependencies);
        return {
          status: 'resolved',
          display_name: entry.displayName,
          route_token: issued.token,
          expires_in_seconds: issued.expiresInSeconds,
        };
      } catch (error) {
        await recoverResolution(context.call, dependencies.callRepository, request.log, error);
        throw error;
      }
    },
  );
}

async function recoverResolution(
  call: CallRecord,
  repository: CallRepository,
  logger: FastifyBaseLogger,
  originalError: unknown,
): Promise<void> {
  try {
    const recovered = await repository.resetResolvingAfterError(call);
    logger.warn(
      {
        err: originalError,
        call_id: call.externalCallId,
        correlation_id: call.correlationId,
        recovered,
      },
      'directory resolution failed; resolving lease released',
    );
  } catch (recoveryError) {
    logger.error(
      {
        err: recoveryError,
        call_id: call.externalCallId,
        correlation_id: call.correlationId,
      },
      'failed to release directory resolving lease',
    );
  }
}

async function getContext(
  body: { tenant_id: string; call_id: string; caller_id?: string | undefined },
  dependencies: Pick<
    Parameters<typeof registerRoutingRoutes>[1],
    'tenantRepository' | 'callRepository'
  >,
): Promise<
  | { tenant: TenantRecord; call: CallRecord }
  | { error: 'tenant_not_found' | 'call_not_found' | 'caller_id_mismatch'; code: 404 | 409 }
> {
  const tenant = await dependencies.tenantRepository.findActive(body.tenant_id);
  if (!tenant) return { error: 'tenant_not_found', code: 404 };
  const call = await dependencies.callRepository.find(tenant.id, body.call_id);
  if (!call) return { error: 'call_not_found', code: 404 };
  if (body.caller_id && body.caller_id !== call.callerId) {
    return { error: 'caller_id_mismatch', code: 409 };
  }
  return { tenant, call };
}

function toDirectoryPerson(entry: DirectoryEntry): DirectoryPerson {
  return {
    id: entry.personId,
    tenantId: entry.tenantId,
    firstName: entry.firstName,
    lastName: entry.lastName,
    displayName: entry.displayName,
    aliases: entry.aliases,
    active: true,
    ...(entry.role ? { role: entry.role } : {}),
    ...(entry.departmentId && entry.departmentName
      ? {
          department: {
            id: entry.departmentId,
            name: entry.departmentName,
            aliases: entry.departmentAliases,
            active: true,
          },
        }
      : {}),
  };
}

async function issueForEntry(
  tenant: TenantRecord,
  call: CallRecord,
  entry: DirectoryEntry,
  dependencies: Pick<
    Parameters<typeof registerRoutingRoutes>[1],
    'routeTokenService' | 'callRepository' | 'metrics'
  >,
) {
  return issueForDestination(
    tenant,
    call,
    entry.destinationId,
    entry.connectorId,
    entry.fallbackDestinationId,
    dependencies,
  );
}

async function issueForDestination(
  tenant: TenantRecord,
  call: CallRecord,
  destinationId: string,
  connectorId: string,
  fallbackDestinationId: string | null,
  dependencies: Pick<
    Parameters<typeof registerRoutingRoutes>[1],
    'routeTokenService' | 'callRepository' | 'metrics'
  >,
) {
  const issued = await dependencies.routeTokenService.issue({
    tenantId: tenant.id,
    callId: call.externalCallId,
    correlationId: call.correlationId,
    destinationId,
    connectorId,
    fallbackDestinationId,
  });
  await dependencies.callRepository.setResolved(call, destinationId, issued.fingerprint);
  dependencies.metrics.routeTokensIssued.inc();
  return issued;
}

type DepartmentResolution =
  | { status: 'resolved'; department: DepartmentEntry }
  | { status: 'ambiguous'; matches: { department_id: string; display_name: string }[] }
  | { status: 'not_found' };

function resolveDepartment(entries: DepartmentEntry[], requested: string): DepartmentResolution {
  const query = normalizeDirectoryText(requested);
  const matches = entries.filter((entry) =>
    [entry.name, ...entry.aliases].some((value) => normalizeDirectoryText(value) === query),
  );
  if (matches.length === 0) return { status: 'not_found' };
  if (matches.length > 1) {
    return {
      status: 'ambiguous',
      matches: matches.map((entry) => ({ department_id: entry.id, display_name: entry.name })),
    };
  }
  return { status: 'resolved', department: matches[0]! };
}

function observeResolution(
  metrics: GatewayMetrics,
  status: 'resolved' | 'ambiguous' | 'not_found',
  startedAt: bigint,
): void {
  metrics.resolutionDuration.observe(
    { status },
    Number(process.hrtime.bigint() - startedAt) / 1_000_000_000,
  );
}
