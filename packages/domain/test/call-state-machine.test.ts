import { describe, expect, it } from 'vitest';

import {
  CallStateMachine,
  InvalidCallStateTransitionError,
  canTransitionCallState,
  isTerminalCallState,
  type CallState,
} from '../src/index.js';

describe('CallStateMachine', () => {
  it('accepts the normal call path and increments its version', () => {
    const machine = new CallStateMachine();
    const path: readonly CallState[] = [
      'AI_DIALING',
      'AI_RINGING',
      'AI_CONNECTED',
      'DESTINATION_RESOLVING',
      'DESTINATION_RESOLVED',
      'TRANSFER_REQUESTED',
      'PBX_DIALING',
      'PBX_RINGING',
      'PBX_ANSWERED',
      'BRIDGING',
      'BRIDGED',
      'COMPLETED',
    ];

    for (const state of path) {
      expect(machine.transition(state).changed).toBe(true);
    }

    expect(machine.state).toBe('COMPLETED');
    expect(machine.version).toBe(path.length);
    expect(isTerminalCallState(machine.state)).toBe(true);
  });

  it('makes a repeated transition idempotent', () => {
    const machine = new CallStateMachine();
    const first = machine.transition('AI_DIALING');
    const retry = machine.transition('AI_DIALING');

    expect(first).toMatchObject({ changed: true, version: 1 });
    expect(retry).toEqual({ from: 'AI_DIALING', to: 'AI_DIALING', changed: false, version: 1 });
    expect(machine.version).toBe(1);
  });

  it('rejects impossible jumps without mutating state', () => {
    const machine = new CallStateMachine();

    expect(() => machine.transition('PBX_DIALING')).toThrow(InvalidCallStateTransitionError);
    expect(machine.state).toBe('RECEIVED');
    expect(machine.version).toBe(0);
  });

  it('keeps terminal states terminal, apart from an idempotent retry', () => {
    const machine = new CallStateMachine('FAILED', 9);

    expect(machine.transition('FAILED')).toMatchObject({ changed: false, version: 9 });
    expect(canTransitionCallState('FAILED', 'COMPLETED')).toBe(false);
    expect(() => machine.transition('COMPLETED')).toThrowError(
      'Call state cannot transition from FAILED to COMPLETED',
    );
  });

  it('supports an explicit fallback redial loop', () => {
    const machine = new CallStateMachine('PBX_RINGING');
    machine.transition('FALLBACK_DIALING');
    machine.transition('PBX_DIALING');
    expect(machine.state).toBe('PBX_DIALING');
  });
});
