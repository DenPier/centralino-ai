import type { CallState } from './call-state-machine.js';

export type TenantStatus = 'active' | 'suspended' | 'disabled';
export type ConnectorStatus = 'active' | 'disabled' | 'degraded';

export interface Tenant {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly status: TenantStatus;
  readonly defaultPbxConnectorId?: string;
  readonly defaultFallbackDestinationId?: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface Department {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly abbreviations?: readonly string[];
  readonly active: boolean;
  readonly fallbackDestinationId?: string;
}

export interface Employee {
  readonly id: string;
  readonly tenantId: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly displayName: string;
  readonly email?: string;
  readonly department?: Department;
  readonly role?: string;
  readonly active: boolean;
  readonly aliases: readonly string[];
  readonly abbreviations?: readonly string[];
  readonly destinationIds: readonly string[];
}

export const DESTINATION_TYPES = [
  'extension',
  'queue',
  'ring_group',
  'voicemail',
  'public_number',
  'sip_uri',
  'operator',
  'external_api',
] as const;

export type DestinationType = (typeof DESTINATION_TYPES)[number];

export interface Destination {
  readonly id: string;
  readonly tenantId: string;
  readonly type: DestinationType;
  readonly label: string;
  readonly pbxConnectorId: string;
  /** Extension or trusted technical DID, never accepted directly from an AI tool. */
  readonly address: string;
  readonly timeoutSeconds: number;
  readonly fallbackDestinationId?: string;
  readonly fallbackByFailure?: Readonly<Partial<Record<DestinationFailure, string>>>;
  readonly active: boolean;
}

export type DestinationFailure =
  'busy' | 'no_answer' | 'rejected' | 'pbx_unavailable' | 'technical_error';

export interface CallSession {
  readonly id: string;
  readonly externalCallId: string;
  readonly sipCallId: string;
  readonly tenantId: string;
  readonly callerId: string;
  readonly calledNumber: string;
  readonly correlationId: string;
  readonly state: CallState;
  readonly selectedDestinationId?: string;
  readonly startedAt: Date;
  readonly endedAt?: Date;
  readonly metadata: Readonly<Record<string, unknown>>;
}
