import type { DatabasePool } from '../infrastructure/database.js';

export type DirectoryEntry = {
  personId: string;
  tenantId: string;
  firstName: string;
  lastName: string;
  displayName: string;
  role: string | null;
  aliases: string[];
  departmentId: string | null;
  departmentName: string | null;
  departmentAliases: string[];
  destinationId: string;
  connectorId: string;
  fallbackDestinationId: string | null;
};

export type DepartmentEntry = {
  id: string;
  tenantId: string;
  name: string;
  aliases: string[];
  destinationId: string;
  connectorId: string;
  fallbackDestinationId: string | null;
};

type EntryRow = {
  person_id: string;
  tenant_id: string;
  first_name: string;
  last_name: string;
  display_name: string;
  role: string | null;
  aliases: string[];
  department_id: string | null;
  department_name: string | null;
  department_aliases: string[] | null;
  destination_id: string;
  connector_id: string;
  fallback_destination_id: string | null;
};

export class DirectoryRepository {
  public constructor(private readonly pool: DatabasePool) {}

  public async listPeople(tenantId: string): Promise<DirectoryEntry[]> {
    const result = await this.pool.query<EntryRow>(
      `SELECT DISTINCT ON (e.id)
          e.id AS person_id, e.tenant_id, e.first_name, e.last_name, e.display_name,
          e.role, e.aliases, d.id AS department_id, d.name AS department_name,
          d.aliases AS department_aliases, dst.id AS destination_id,
          dst.pbx_connector_id AS connector_id,
          dst.fallback_destination_id
       FROM employees e
       LEFT JOIN departments d ON d.id = e.department_id AND d.tenant_id = e.tenant_id
       JOIN employee_destinations ed ON ed.employee_id = e.id AND ed.tenant_id = e.tenant_id
       JOIN destinations dst ON dst.id = ed.destination_id AND dst.tenant_id = e.tenant_id
       WHERE e.tenant_id = $1 AND e.active = true AND dst.active = true
       ORDER BY e.id, ed.priority ASC, ed.created_at ASC`,
      [tenantId],
    );
    return result.rows.map((row) => ({
      personId: row.person_id,
      tenantId: row.tenant_id,
      firstName: row.first_name,
      lastName: row.last_name,
      displayName: row.display_name,
      role: row.role,
      aliases: row.aliases,
      departmentId: row.department_id,
      departmentName: row.department_name,
      departmentAliases: row.department_aliases ?? [],
      destinationId: row.destination_id,
      connectorId: row.connector_id,
      fallbackDestinationId: row.fallback_destination_id,
    }));
  }

  public async findPerson(tenantId: string, personId: string): Promise<DirectoryEntry | null> {
    const entries = await this.listPeople(tenantId);
    return entries.find((entry) => entry.personId === personId) ?? null;
  }

  public async listDepartments(tenantId: string): Promise<DepartmentEntry[]> {
    const result = await this.pool.query<{
      id: string;
      tenant_id: string;
      name: string;
      aliases: string[];
      destination_id: string;
      connector_id: string;
      fallback_destination_id: string | null;
    }>(
      `SELECT d.id, d.tenant_id, d.name, d.aliases,
              dst.id AS destination_id, dst.pbx_connector_id AS connector_id,
              dst.fallback_destination_id
       FROM departments d
       JOIN destinations dst
         ON dst.id = d.fallback_destination_id
        AND dst.tenant_id = d.tenant_id
        AND dst.active = true
       WHERE d.tenant_id = $1`,
      [tenantId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      name: row.name,
      aliases: row.aliases,
      destinationId: row.destination_id,
      connectorId: row.connector_id,
      fallbackDestinationId: row.fallback_destination_id,
    }));
  }
}
