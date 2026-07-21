import type { EslClient } from './freeswitch/esl-client.js';

export type WorkerReadinessChecks = {
  esl: boolean;
  freeswitch: boolean;
  pbx_gateway: boolean;
};

export type WorkerReadiness = {
  ready: boolean;
  checks: WorkerReadinessChecks;
};

type ReadinessEslClient = Pick<EslClient, 'api' | 'connected'>;

export async function probeWorkerReadiness(
  esl: ReadinessEslClient,
  gatewayName: string,
): Promise<WorkerReadiness> {
  if (!esl.connected) return result({ esl: false, freeswitch: false, pbx_gateway: false });

  try {
    const [status, gateway] = await Promise.all([
      esl.api('status', 2000),
      esl.api(`sofia status gateway ${gatewayName}`, 2000),
    ]);
    return result({
      esl: true,
      freeswitch: isFreeSwitchRunning(status),
      pbx_gateway: isSofiaGatewayReady(gateway),
    });
  } catch {
    return result({ esl: esl.connected, freeswitch: false, pbx_gateway: false });
  }
}

export function isFreeSwitchRunning(reply: string): boolean {
  const firstLine = nonEmptyLines(reply)[0];
  return firstLine !== undefined && /^(?:UP|RUNNING)(?:\s|$)/i.test(firstLine);
}

export function isSofiaGatewayReady(reply: string): boolean {
  const lines = nonEmptyLines(reply);
  if (lines.length === 0 || lines[0]!.startsWith('-ERR')) return false;

  // `sofia status gateway` normally exposes `Status UP`. Some supported
  // deployments expose `State RUNNING` instead. Prefer Status when present so
  // unrelated historical/registration fields cannot make a DOWN gateway ready.
  const statuses = extractValues(lines, 'status');
  if (statuses.length > 0) return isOperational(statuses.at(-1)!);
  const states = extractValues(lines, 'state');
  return states.length > 0 && isOperational(states.at(-1)!);
}

function result(checks: WorkerReadinessChecks): WorkerReadiness {
  return { ready: checks.esl && checks.freeswitch && checks.pbx_gateway, checks };
}

function nonEmptyLines(reply: string): string[] {
  return reply
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function extractValues(lines: string[], key: 'state' | 'status'): string[] {
  const pattern = new RegExp(`^${key}\\s*:?\\s*(\\S+)`, 'i');
  return lines.flatMap((line) => pattern.exec(line)?.[1] ?? []);
}

function isOperational(value: string): boolean {
  return /^(?:UP|RUNNING)$/i.test(value);
}
