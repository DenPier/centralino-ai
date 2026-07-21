import type { DatabasePool } from '../infrastructure/database.js';

export const FAILURE_POLICY_CAUSES = ['busy', 'no_answer', 'rejected', 'unavailable'] as const;
export const FAILURE_POLICY_ACTIONS = ['fallback', 'fail', 'voicemail'] as const;

export type FailurePolicyCause = (typeof FAILURE_POLICY_CAUSES)[number];
export type FailurePolicyAction = (typeof FAILURE_POLICY_ACTIONS)[number];
export type DestinationFailurePolicy = Record<FailurePolicyCause, FailurePolicyAction>;

export const DEFAULT_DESTINATION_FAILURE_POLICY: DestinationFailurePolicy = {
  busy: 'fallback',
  no_answer: 'fallback',
  rejected: 'fallback',
  unavailable: 'fallback',
};

export type TechnicalRoute = {
  destinationId: string;
  tenantId: string;
  destinationType: string;
  label: string;
  dialString: string;
  timeoutSeconds: number;
  fallbackDestinationId: string | null;
  failurePolicy: DestinationFailurePolicy;
  connectorId: string;
  connectorType: string;
  connectorName: string;
  sipHost: string;
  sipPort: number;
  transport: 'udp' | 'tcp' | 'tls';
  callerIdPolicy: Record<string, unknown>;
  dialPrefix: string;
  stripPrefix: string;
  codecPreferences: string[];
  tlsEnabled: boolean;
  srtpEnabled: boolean;
  connectorConfig: Record<string, unknown>;
};

type RouteRow = {
  route_depth?: number;
  destination_id: string;
  tenant_id: string;
  destination_type: string;
  label: string;
  dial_string: string;
  timeout_seconds: number;
  fallback_destination_id: string | null;
  failure_policy: unknown;
  connector_id: string;
  connector_type: string;
  connector_name: string;
  sip_host: string;
  sip_port: number;
  transport: TechnicalRoute['transport'];
  caller_id_policy: Record<string, unknown>;
  dial_prefix: string;
  strip_prefix: string;
  codec_preferences: string[];
  tls_enabled: boolean;
  srtp_enabled: boolean;
  config_json: Record<string, unknown>;
};

export class RoutingRepository {
  public constructor(private readonly pool: DatabasePool) {}

  public async getTechnicalRoute(
    tenantId: string,
    destinationId: string,
  ): Promise<TechnicalRoute | null> {
    const result = await this.pool.query<RouteRow>(
      `SELECT dst.id AS destination_id, dst.tenant_id, dst.type AS destination_type,
              dst.label, dst.dial_string, dst.timeout_seconds, dst.fallback_destination_id,
              dst.failure_policy,
              c.id AS connector_id, c.type AS connector_type, c.name AS connector_name,
              c.sip_host, c.sip_port, c.transport, c.caller_id_policy, c.dial_prefix,
              c.strip_prefix, c.codec_preferences, c.tls_enabled, c.srtp_enabled, c.config_json
       FROM destinations dst
       JOIN pbx_connector_configurations c
         ON c.id = dst.pbx_connector_id AND c.tenant_id = dst.tenant_id
       WHERE dst.id = $2 AND dst.tenant_id = $1
         AND dst.active = true AND c.status = 'active'
       LIMIT 1`,
      [tenantId, destinationId],
    );
    return result.rows[0] ? mapRoute(result.rows[0]) : null;
  }

  public async listFallbackChain(
    tenantId: string,
    destinationId: string,
    maxDepth: number,
    defaultFallbackDestinationId?: string | null,
  ): Promise<TechnicalRoute[]> {
    const routes = await this.listExplicitFallbackChain(tenantId, destinationId, maxDepth);
    // The tenant default supplements a valid authorized primary; it must never
    // turn an absent/inactive token destination into a different callable route.
    if (routes.length === 0 || !defaultFallbackDestinationId) return routes;

    // A tenant default that is already part of the explicit chain has already
    // been attempted (or will be attempted) and must never be appended again.
    if (routes.some((route) => route.destinationId === defaultFallbackDestinationId)) {
      return routes;
    }

    const remainingDepth = maxDepth - routes.length;
    if (remainingDepth < 1) {
      throw new FallbackRouteConfigurationError('fallback_max_depth');
    }
    const defaultRoutes = await this.listExplicitFallbackChain(
      tenantId,
      defaultFallbackDestinationId,
      remainingDepth,
    );
    if (defaultRoutes.length === 0) {
      throw new FallbackRouteConfigurationError('fallback_unavailable');
    }
    const explicitIds = new Set(routes.map((route) => route.destinationId));
    if (defaultRoutes.some((route) => explicitIds.has(route.destinationId))) {
      throw new FallbackRouteConfigurationError('fallback_cycle');
    }
    return [...routes, ...defaultRoutes];
  }

  private async listExplicitFallbackChain(
    tenantId: string,
    destinationId: string,
    maxDepth: number,
  ): Promise<TechnicalRoute[]> {
    const result = await this.pool.query<RouteRow>(
      `WITH RECURSIVE chain AS (
         SELECT d.*, 0 AS depth, ARRAY[d.id] AS visited
         FROM destinations d
         WHERE d.id = $2 AND d.tenant_id = $1 AND d.active = true
         UNION ALL
         SELECT next.*, chain.depth + 1, chain.visited || next.id
         FROM chain
         JOIN destinations next
           ON next.id = chain.fallback_destination_id
          AND next.tenant_id = chain.tenant_id
          AND next.active = true
         WHERE chain.depth + 1 < $3 AND NOT next.id = ANY(chain.visited)
       )
       SELECT chain.depth AS route_depth, chain.id AS destination_id, chain.tenant_id,
              chain.type AS destination_type, chain.label, chain.dial_string,
              chain.timeout_seconds, chain.fallback_destination_id, chain.failure_policy,
              c.id AS connector_id, c.type AS connector_type, c.name AS connector_name,
              c.sip_host, c.sip_port, c.transport, c.caller_id_policy, c.dial_prefix,
              c.strip_prefix, c.codec_preferences, c.tls_enabled, c.srtp_enabled, c.config_json
       FROM chain
       JOIN pbx_connector_configurations c
         ON c.id = chain.pbx_connector_id AND c.tenant_id = chain.tenant_id
       WHERE c.status = 'active'
       ORDER BY chain.depth`,
      [tenantId, destinationId, maxDepth],
    );
    if (result.rows.some((row, index) => row.route_depth !== index)) {
      throw new FallbackRouteConfigurationError('fallback_unavailable');
    }
    const routes = result.rows.map(mapRoute);
    const last = routes.at(-1);
    if (last?.fallbackDestinationId) {
      const cycle = routes.some((route) => route.destinationId === last.fallbackDestinationId);
      throw new FallbackRouteConfigurationError(
        cycle
          ? 'fallback_cycle'
          : routes.length >= maxDepth
            ? 'fallback_max_depth'
            : 'fallback_unavailable',
      );
    }
    return routes;
  }

  public async connectorSummary(): Promise<{ total: number; active: number; degraded: number }> {
    const result = await this.pool.query<{ total: string; active: string; degraded: string }>(
      `SELECT count(*) AS total,
              count(*) FILTER (WHERE status = 'active') AS active,
              count(*) FILTER (WHERE status = 'degraded') AS degraded
       FROM pbx_connector_configurations`,
    );
    const row = result.rows[0];
    return {
      total: Number(row?.total ?? 0),
      active: Number(row?.active ?? 0),
      degraded: Number(row?.degraded ?? 0),
    };
  }
}

export class FallbackRouteConfigurationError extends Error {
  public readonly statusCode = 409;

  public constructor(public readonly code: string) {
    super(`Fallback route configuration rejected: ${code}`);
    this.name = 'FallbackRouteConfigurationError';
  }
}

function mapRoute(row: RouteRow): TechnicalRoute {
  return {
    destinationId: row.destination_id,
    tenantId: row.tenant_id,
    destinationType: row.destination_type,
    label: row.label,
    dialString: row.dial_string,
    timeoutSeconds: row.timeout_seconds,
    fallbackDestinationId: row.fallback_destination_id,
    failurePolicy: normalizeFailurePolicy(row.failure_policy),
    connectorId: row.connector_id,
    connectorType: row.connector_type,
    connectorName: row.connector_name,
    sipHost: row.sip_host,
    sipPort: row.sip_port,
    transport: row.transport,
    callerIdPolicy: row.caller_id_policy,
    dialPrefix: row.dial_prefix,
    stripPrefix: row.strip_prefix,
    codecPreferences: row.codec_preferences,
    tlsEnabled: row.tls_enabled,
    srtpEnabled: row.srtp_enabled,
    connectorConfig: row.config_json,
  };
}

function normalizeFailurePolicy(value: unknown): DestinationFailurePolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new FallbackRouteConfigurationError('failure_policy_invalid');
  }
  const policy = value as Record<string, unknown>;
  if (
    Object.keys(policy).some((key) => !FAILURE_POLICY_CAUSES.includes(key as FailurePolicyCause))
  ) {
    throw new FallbackRouteConfigurationError('failure_policy_invalid');
  }
  const normalized = { ...DEFAULT_DESTINATION_FAILURE_POLICY };
  for (const cause of FAILURE_POLICY_CAUSES) {
    const action = policy[cause];
    if (action === undefined) continue;
    if (!FAILURE_POLICY_ACTIONS.includes(action as FailurePolicyAction)) {
      throw new FallbackRouteConfigurationError('failure_policy_invalid');
    }
    normalized[cause] = action as FailurePolicyAction;
  }
  return normalized;
}
