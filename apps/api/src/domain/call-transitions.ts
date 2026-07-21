import type { CallStatus } from '../repositories/call-repository.js';
import { canTransitionCallState } from '../../../../packages/domain/src/index.js';

export function canTransition(current: CallStatus, target: CallStatus): boolean {
  return canTransitionCallState(current, target);
}

export const eventTargetStatus: Readonly<Record<string, CallStatus | undefined>> = {
  incoming: 'RECEIVED',
  ai_dialing: 'AI_DIALING',
  ai_ringing: 'AI_RINGING',
  ai_connected: 'AI_CONNECTED',
  resolving: 'DESTINATION_RESOLVING',
  resolved: 'DESTINATION_RESOLVED',
  transfer_requested: 'TRANSFER_REQUESTED',
  pbx_dialing: 'PBX_DIALING',
  pbx_ringing: 'PBX_RINGING',
  answered: 'PBX_ANSWERED',
  bridging: 'BRIDGING',
  bridged: 'BRIDGED',
  fallback_dialing: 'FALLBACK_DIALING',
  busy: undefined,
  no_answer: undefined,
  rejected: undefined,
  failed: 'FAILED',
  caller_hangup: 'CANCELLED',
  destination_hangup: 'COMPLETED',
  completed: 'COMPLETED',
};
