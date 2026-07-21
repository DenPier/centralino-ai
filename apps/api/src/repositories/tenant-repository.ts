import type { DatabasePool } from '../infrastructure/database.js';

export type TenantRecord = {
  id: string;
  name: string;
  slug: string;
  status: 'active' | 'suspended' | 'disabled';
  defaultPbxConnectorId: string | null;
  defaultFallbackDestinationId: string | null;
};

type TenantRow = {
  id: string;
  name: string;
  slug: string;
  status: TenantRecord['status'];
  default_pbx_connector_id: string | null;
  default_fallback_destination_id: string | null;
};

export class TenantRepository {
  public constructor(private readonly pool: DatabasePool) {}

  public async findActive(identifier: string): Promise<TenantRecord | null> {
    const result = await this.pool.query<TenantRow>(
      `SELECT id, name, slug, status, default_pbx_connector_id, default_fallback_destination_id
       FROM tenants
       WHERE (slug = $1 OR id::text = $1) AND status = 'active'
       LIMIT 1`,
      [identifier],
    );
    return result.rows[0] ? mapTenant(result.rows[0]) : null;
  }

  public async findByCalledNumber(
    calledNumber: string,
    sourceTrunk: string,
  ): Promise<TenantRecord | null> {
    const result = await this.pool.query<TenantRow>(
      `SELECT t.id, t.name, t.slug, t.status,
              t.default_pbx_connector_id, t.default_fallback_destination_id
       FROM called_number_mappings m
       JOIN tenants t ON t.id = m.tenant_id
       WHERE m.called_number = $1
         AND m.active = true
         AND t.status = 'active'
         AND (m.source_trunk = $2 OR m.source_trunk = '*')
       ORDER BY (m.source_trunk = $2) DESC
       LIMIT 1`,
      [calledNumber, sourceTrunk],
    );
    return result.rows[0] ? mapTenant(result.rows[0]) : null;
  }
}

function mapTenant(row: TenantRow): TenantRecord {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    status: row.status,
    defaultPbxConnectorId: row.default_pbx_connector_id,
    defaultFallbackDestinationId: row.default_fallback_destination_id,
  };
}
