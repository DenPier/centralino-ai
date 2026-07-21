import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  canTransitionCallState,
  isTerminalCallState,
  type CallState,
} from '../../../../packages/domain/src/index.js';
import type { DatabasePool } from '../infrastructure/database.js';

export type CallStatus = CallState;

export type CallRecord = {
  id: string;
  externalCallId: string;
  sipCallId: string | null;
  correlationId: string;
  tenantId: string;
  callerId: string;
  calledNumber: string;
  sourceTrunk: string | null;
  status: CallStatus;
  selectedDestinationId: string | null;
  startedAt: Date;
};

type CallRow = {
  id: string;
  external_call_id: string;
  sip_call_id: string | null;
  correlation_id: string;
  tenant_id: string;
  caller_id: string;
  called_number: string;
  source_trunk: string | null;
  status: CallStatus;
  selected_destination_id: string | null;
  started_at: Date;
};

export type IncomingCall = {
  externalCallId: string;
  sipCallId?: string;
  correlationId?: string;
  tenantId: string;
  callerId: string;
  calledNumber: string;
  sourceTrunk: string;
  metadata?: Record<string, unknown>;
};

export class CallRepository {
  public constructor(private readonly pool: DatabasePool) {}

  public async find(tenantId: string, externalCallId: string): Promise<CallRecord | null> {
    const result = await this.pool.query<CallRow>(
      `${CALL_SELECT} WHERE tenant_id = $1 AND external_call_id = $2 LIMIT 1`,
      [tenantId, externalCallId],
    );
    return result.rows[0] ? mapCall(result.rows[0]) : null;
  }

  public async createIncoming(
    input: IncomingCall,
    idempotencyKey?: string,
  ): Promise<{ call: CallRecord; duplicate: boolean }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<CallRow>(
        `INSERT INTO call_sessions (
           external_call_id, sip_call_id, correlation_id, tenant_id, caller_id,
           called_number, source_trunk, status, metadata
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,'RECEIVED',$8)
         ON CONFLICT (tenant_id, external_call_id) DO UPDATE SET
           sip_call_id = COALESCE(call_sessions.sip_call_id, EXCLUDED.sip_call_id),
           updated_at = now()
         RETURNING id, external_call_id, sip_call_id, correlation_id, tenant_id,
                   caller_id, called_number, source_trunk, status, selected_destination_id, started_at`,
        [
          input.externalCallId,
          input.sipCallId ?? null,
          input.correlationId ?? randomUUID(),
          input.tenantId,
          input.callerId,
          input.calledNumber,
          input.sourceTrunk,
          JSON.stringify(input.metadata ?? {}),
        ],
      );
      const row = result.rows[0];
      if (!row) throw new Error('Failed to create call session');
      const inserted = await this.insertEvent(
        client,
        row.id,
        'incoming',
        'freeswitch',
        {},
        idempotencyKey,
      );
      await client.query('COMMIT');
      return { call: mapCall(row), duplicate: !inserted };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  public async setResolving(call: CallRecord): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query(
        `UPDATE call_sessions SET status='DESTINATION_RESOLVING', updated_at=now()
         WHERE id=$1 AND tenant_id=$2 AND status IN ('AI_CONNECTED','DESTINATION_RESOLVED')
         RETURNING id`,
        [call.id, call.tenantId],
      );
      if (updated.rowCount !== 1) {
        await client.query('ROLLBACK');
        return false;
      }
      await this.insertEvent(client, call.id, 'resolving', 'api', {});
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  public async resetResolvingAfterError(call: CallRecord): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE call_sessions SET status='AI_CONNECTED', updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND status='DESTINATION_RESOLVING'
       RETURNING id`,
      [call.id, call.tenantId],
    );
    return result.rowCount === 1;
  }

  public async setResolved(
    call: CallRecord,
    destinationId: string,
    tokenFingerprint: string,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query(
        `UPDATE call_sessions
         SET status = 'DESTINATION_RESOLVED', selected_destination_id = $3,
             route_token_fingerprint = $4, updated_at = now()
         WHERE id = $1 AND tenant_id = $2 AND status = 'DESTINATION_RESOLVING'
         RETURNING id`,
        [call.id, call.tenantId, destinationId, tokenFingerprint],
      );
      if (updated.rowCount !== 1) throw new CallTransitionConflictError();
      await this.insertEvent(client, call.id, 'resolved', 'api', {
        destination_id: destinationId,
        token_fingerprint: tokenFingerprint,
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  public async setResolutionUnresolved(
    call: CallRecord,
    outcome: 'ambiguous' | 'not_found',
    details: Record<string, unknown>,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query(
        `UPDATE call_sessions SET status = 'AI_CONNECTED', updated_at = now()
         WHERE id = $1 AND tenant_id = $2 AND status = 'DESTINATION_RESOLVING'
         RETURNING id`,
        [call.id, call.tenantId],
      );
      if (updated.rowCount !== 1) throw new CallTransitionConflictError();
      await this.insertEvent(client, call.id, 'resolved', 'api', { outcome, ...details });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  public async recordEvent(input: {
    call: CallRecord;
    eventType: string;
    source: string;
    payload: Record<string, unknown>;
    idempotencyKey?: string;
    targetStatus?: CallStatus;
    failureCode?: string;
    failureReason?: string;
  }): Promise<{ duplicate: boolean; status: CallStatus }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query<{ status: CallStatus }>(
        'SELECT status FROM call_sessions WHERE id=$1 FOR UPDATE',
        [input.call.id],
      );
      const currentStatus = locked.rows[0]?.status;
      if (!currentStatus) throw new Error('Call session disappeared');
      if (input.idempotencyKey) {
        const existing = await client.query(
          `SELECT 1 FROM call_events
           WHERE call_session_id=$1 AND idempotency_key=$2`,
          [input.call.id, input.idempotencyKey],
        );
        if (existing.rowCount === 1) {
          await client.query('COMMIT');
          return { duplicate: true, status: currentStatus };
        }
      }

      // The media listener and the handoff orchestrator both observe the same
      // A-leg hangup. Once the PBX bridge exists, that hangup is a normal call
      // completion, irrespective of which listener reaches PostgreSQL first.
      const targetStatus =
        input.eventType === 'caller_hangup' && currentStatus === 'BRIDGED'
          ? 'COMPLETED'
          : input.targetStatus;
      if (targetStatus && isTerminalCallState(currentStatus) && isTerminalCallState(targetStatus)) {
        await client.query('COMMIT');
        return { duplicate: true, status: currentStatus };
      }
      if (targetStatus && !canTransitionCallState(currentStatus, targetStatus)) {
        throw new CallTransitionConflictError(currentStatus, targetStatus);
      }
      const event = await this.insertEvent(
        client,
        input.call.id,
        input.eventType,
        input.source,
        input.payload,
        input.idempotencyKey,
      );
      if (!event) throw new Error('Call event idempotency invariant violated');
      if (targetStatus) {
        await client.query(
          `UPDATE call_sessions SET status = $2,
             failure_code = COALESCE($3, failure_code),
             failure_reason = COALESCE($4, failure_reason),
             transferred_at = CASE WHEN $2 = 'TRANSFER_REQUESTED' THEN COALESCE(transferred_at, now()) ELSE transferred_at END,
             answered_at = CASE WHEN $2 IN ('PBX_ANSWERED','BRIDGED') THEN COALESCE(answered_at, now()) ELSE answered_at END,
             ended_at = CASE WHEN $2 IN ('COMPLETED','FAILED','CANCELLED') THEN COALESCE(ended_at, now()) ELSE ended_at END,
             updated_at = now()
           WHERE id = $1`,
          [input.call.id, targetStatus, input.failureCode ?? null, input.failureReason ?? null],
        );
      }
      await client.query('COMMIT');
      return { duplicate: false, status: targetStatus ?? currentStatus };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async insertEvent(
    client: PoolClient,
    callSessionId: string,
    eventType: string,
    source: string,
    payload: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<boolean> {
    const result = await client.query(
      `INSERT INTO call_events (call_session_id, idempotency_key, event_type, source, payload)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (call_session_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [callSessionId, idempotencyKey ?? null, eventType, source, JSON.stringify(payload)],
    );
    return result.rowCount === 1;
  }
}

export class CallTransitionConflictError extends Error {
  public readonly statusCode = 409;

  public constructor(current?: CallStatus, target?: CallStatus) {
    super(
      current && target
        ? `Call cannot transition from ${current} to ${target}`
        : 'Call state changed concurrently',
    );
    this.name = 'CallTransitionConflictError';
  }
}

const CALL_SELECT = `SELECT id, external_call_id, sip_call_id, correlation_id, tenant_id,
  caller_id, called_number, source_trunk, status, selected_destination_id, started_at FROM call_sessions`;

function mapCall(row: CallRow): CallRecord {
  return {
    id: row.id,
    externalCallId: row.external_call_id,
    sipCallId: row.sip_call_id,
    correlationId: row.correlation_id,
    tenantId: row.tenant_id,
    callerId: row.caller_id,
    calledNumber: row.called_number,
    sourceTrunk: row.source_trunk,
    status: row.status,
    selectedDestinationId: row.selected_destination_id,
    startedAt: row.started_at,
  };
}
