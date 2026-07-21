import { randomUUID } from 'node:crypto';
import type {
  CallLeg,
  CallLegStatus,
  PBXHealthStatus,
  SipCallControl,
  SipDialRequest,
  SipEndpoint,
  SipTransferRequest,
} from '../../../../packages/pbx-connectors/src/index.js';
import type { EslClient, EslEvent } from './esl-client.js';
import { isSofiaGatewayReady } from '../readiness.js';

export class FreeSwitchDialError extends Error {
  public readonly code: string;
  public readonly sipStatus?: number;

  public constructor(reply: string) {
    const normalized = reply
      .replace(/^\s*-ERR\s*/i, '')
      .trim()
      .slice(0, 256);
    super(`FreeSWITCH originate failed: ${normalized}`);
    this.name = 'FreeSwitchDialError';
    this.code = normalized.split(/\s+/)[0] || 'UNKNOWN';
    const sipStatus = /(?:SIP_|sip:)(\d{3})/i.exec(normalized)?.[1];
    if (sipStatus) this.sipStatus = Number(sipStatus);
  }
}

export class FreeSwitchSipCallControl implements SipCallControl {
  private readonly statuses = new Map<string, CallLegStatus>();
  private readonly pendingByCorrelation = new Map<string, string>();

  public constructor(
    private readonly esl: EslClient,
    private readonly gatewayName: string,
    private readonly onRinging?: () => Promise<void>,
  ) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(gatewayName))
      throw new Error('Unsafe FreeSWITCH gateway name');
  }

  public async dial(request: SipDialRequest): Promise<CallLeg> {
    const address = request.destination.normalizedAddress;
    if (!/^[+0-9*#]{1,64}$/.test(address)) throw new Error('Unsafe normalized SIP destination');
    const uuid = randomUUID();
    const timeoutSeconds = Math.max(
      1,
      Math.min(300, Math.ceil((request.destination.timeoutMs ?? 20_000) / 1000)),
    );
    const variables = this.originateVariables(request, uuid, timeoutSeconds);
    this.statuses.set(uuid, 'dialing');
    this.pendingByCorrelation.set(request.callContext.correlationId, uuid);
    let ringingPromise: Promise<void> = Promise.resolve();
    let ringingObserved = false;
    const progressListener = (event: EslEvent): void => {
      if (
        event.headers['unique-id'] === uuid &&
        (event.headers['event-name'] === 'CHANNEL_PROGRESS' ||
          event.headers['event-name'] === 'CHANNEL_PROGRESS_MEDIA') &&
        !ringingObserved
      ) {
        ringingObserved = true;
        this.statuses.set(uuid, 'ringing');
        ringingPromise = this.onRinging?.() ?? Promise.resolve();
      }
    };
    this.esl.on('event', progressListener);
    let reply: string;
    try {
      reply = await this.esl.bgApi(
        `originate {${variables}}sofia/gateway/${this.gatewayName}/${address} &park()`,
        timeoutSeconds * 1000 + 10_000,
      );
    } finally {
      this.esl.off('event', progressListener);
      this.pendingByCorrelation.delete(request.callContext.correlationId);
    }
    await ringingPromise;
    if (!reply.trim().startsWith('+OK')) {
      this.statuses.set(uuid, 'failed');
      throw new FreeSwitchDialError(reply);
    }
    this.statuses.set(uuid, 'answered');
    return {
      id: uuid,
      connectorId: request.connectorId,
      tenantId: request.callContext.tenantId,
      remoteTarget: request.destination.targetUri,
      createdAt: new Date(),
    };
  }

  public async hangup(callLeg: CallLeg): Promise<void> {
    assertUuid(callLeg.id);
    await this.esl.api(`uuid_kill ${callLeg.id} NORMAL_CLEARING`).catch(() => '');
    this.statuses.set(callLeg.id, 'completed');
  }

  public async bridge(sourceLeg: CallLeg, destinationLeg: CallLeg): Promise<void> {
    assertUuid(sourceLeg.id);
    assertUuid(destinationLeg.id);
    const reply = await this.esl.api(`uuid_bridge ${sourceLeg.id} ${destinationLeg.id}`);
    if (!reply.trim().startsWith('+OK'))
      throw new Error(`FreeSWITCH bridge failed: ${reply.slice(0, 200)}`);
    this.statuses.set(destinationLeg.id, 'bridged');
  }

  public async getCallStatus(callLeg: CallLeg): Promise<CallLegStatus> {
    const known = this.statuses.get(callLeg.id);
    if (known === 'completed' || known === 'failed') return known;
    const reply = await this.esl.api(`uuid_exists ${callLeg.id}`);
    if (reply.trim() === 'false') return known === 'bridged' ? 'completed' : 'failed';
    return known ?? 'dialing';
  }

  public async transfer(request: SipTransferRequest): Promise<CallLeg> {
    assertUuid(request.callLeg.id);
    if (!/^[+0-9*#]{1,64}$/.test(request.destination.normalizedAddress)) {
      throw new Error('Unsafe transfer destination');
    }
    const authorizationReply = await this.esl.api(
      `uuid_setvar_multi ${request.callLeg.id} voice_gateway_transfer_authorized=control-plane;voice_gateway_transfer_gateway=${this.gatewayName}`,
    );
    if (!authorizationReply.trim().startsWith('+OK')) {
      throw new Error(
        `FreeSWITCH transfer authorization failed: ${authorizationReply.slice(0, 200)}`,
      );
    }

    let reply: string;
    try {
      reply = await this.esl.api(
        `uuid_transfer ${request.callLeg.id} ${request.destination.normalizedAddress} XML pbx-outbound`,
      );
    } catch (error) {
      await this.clearTransferAuthorization(request.callLeg.id);
      throw error;
    }
    if (!reply.trim().startsWith('+OK')) {
      await this.clearTransferAuthorization(request.callLeg.id);
      throw new Error(`FreeSWITCH transfer failed: ${reply.slice(0, 200)}`);
    }
    return { ...request.callLeg, remoteTarget: request.destination.targetUri };
  }

  public async healthCheck(_endpoint: SipEndpoint): Promise<PBXHealthStatus> {
    void _endpoint;
    const started = performance.now();
    try {
      const reply = await this.esl.api(`sofia status gateway ${this.gatewayName}`, 3000);
      const healthy = isSofiaGatewayReady(reply);
      return {
        healthy,
        latencyMs: Math.round(performance.now() - started),
        detail: healthy ? 'gateway operational' : 'gateway unavailable',
      };
    } catch {
      return { healthy: false, detail: 'ESL or gateway unavailable' };
    }
  }

  public async cancelPending(correlationId: string): Promise<void> {
    const uuid = this.pendingByCorrelation.get(correlationId);
    if (uuid) await this.esl.api(`uuid_kill ${uuid} ORIGINATOR_CANCEL`).catch(() => '');
  }

  private originateVariables(
    request: SipDialRequest,
    uuid: string,
    timeoutSeconds: number,
  ): string {
    const values = [
      `origination_uuid=${uuid}`,
      `originate_timeout=${timeoutSeconds}`,
      'ignore_early_media=true',
      `origination_caller_id_number=${request.callerIdentity.from.number}`,
      `effective_caller_id_number=${request.callerIdentity.from.number}`,
      `sip_h_X-Correlation-ID=${request.callContext.correlationId}`,
    ];
    const pai = request.callerIdentity.pAssertedIdentity;
    if (pai) values.push(`sip_h_P-Asserted-Identity=sip:${pai.number}@${request.endpoint.host}`);
    const rpid = request.callerIdentity.remotePartyId;
    if (rpid) values.push(`sip_h_Remote-Party-ID=sip:${rpid.number}@${request.endpoint.host}`);
    if (request.callerIdentity.privacy) values.push('origination_privacy=hide_name:hide_number');
    return values.join(',');
  }

  private async clearTransferAuthorization(callLegId: string): Promise<void> {
    await this.esl
      .api(
        `uuid_setvar_multi ${callLegId} voice_gateway_transfer_authorized=;voice_gateway_transfer_gateway=`,
      )
      .catch(() => '');
  }
}

function assertUuid(value: string): void {
  if (!/^[a-f0-9-]{36}$/i.test(value)) throw new Error('Invalid FreeSWITCH channel UUID');
}
