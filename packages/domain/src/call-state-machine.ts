export const CALL_STATES = [
  'RECEIVED',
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
  'FALLBACK_DIALING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;

export type CallState = (typeof CALL_STATES)[number];

export const TERMINAL_CALL_STATES = [
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const satisfies readonly CallState[];

export type TerminalCallState = (typeof TERMINAL_CALL_STATES)[number];
type NonTerminalCallState = Exclude<CallState, TerminalCallState>;

/**
 * The graph is deliberately explicit. A new call state cannot silently become
 * reachable merely because it was added to the CallState union.
 */
const ALLOWED_TRANSITIONS: Readonly<Record<NonTerminalCallState, ReadonlySet<CallState>>> = {
  RECEIVED: new Set(['AI_DIALING', 'FAILED', 'CANCELLED']),
  AI_DIALING: new Set(['AI_RINGING', 'AI_CONNECTED', 'FAILED', 'CANCELLED']),
  AI_RINGING: new Set(['AI_CONNECTED', 'FAILED', 'CANCELLED']),
  AI_CONNECTED: new Set([
    'DESTINATION_RESOLVING',
    'TRANSFER_REQUESTED',
    'COMPLETED',
    'FAILED',
    'CANCELLED',
  ]),
  DESTINATION_RESOLVING: new Set(['DESTINATION_RESOLVED', 'AI_CONNECTED', 'FAILED', 'CANCELLED']),
  DESTINATION_RESOLVED: new Set([
    'TRANSFER_REQUESTED',
    'DESTINATION_RESOLVING',
    'AI_CONNECTED',
    'FAILED',
    'CANCELLED',
  ]),
  TRANSFER_REQUESTED: new Set(['PBX_DIALING', 'FALLBACK_DIALING', 'FAILED', 'CANCELLED']),
  PBX_DIALING: new Set(['PBX_RINGING', 'PBX_ANSWERED', 'FALLBACK_DIALING', 'FAILED', 'CANCELLED']),
  PBX_RINGING: new Set(['PBX_ANSWERED', 'FALLBACK_DIALING', 'FAILED', 'CANCELLED']),
  PBX_ANSWERED: new Set(['BRIDGING', 'FALLBACK_DIALING', 'FAILED', 'CANCELLED']),
  BRIDGING: new Set(['BRIDGED', 'FALLBACK_DIALING', 'FAILED', 'CANCELLED']),
  BRIDGED: new Set(['COMPLETED', 'FAILED', 'CANCELLED']),
  FALLBACK_DIALING: new Set(['PBX_DIALING', 'PBX_RINGING', 'PBX_ANSWERED', 'FAILED', 'CANCELLED']),
};

export interface CallStateTransition {
  readonly from: CallState;
  readonly to: CallState;
  /** False means that an already-applied transition was retried. */
  readonly changed: boolean;
  /** Incremented only by a real state change. */
  readonly version: number;
}

export class InvalidCallStateTransitionError extends Error {
  public readonly code = 'INVALID_CALL_STATE_TRANSITION' as const;

  public constructor(
    public readonly from: CallState,
    public readonly to: CallState,
  ) {
    super(`Call state cannot transition from ${from} to ${to}`);
    this.name = 'InvalidCallStateTransitionError';
  }
}

export function isTerminalCallState(state: CallState): state is TerminalCallState {
  return (TERMINAL_CALL_STATES as readonly CallState[]).includes(state);
}

/** Idempotency is intentional: retrying the current state is always allowed. */
export function canTransitionCallState(from: CallState, to: CallState): boolean {
  if (from === to) {
    return true;
  }

  if (isTerminalCallState(from)) {
    return false;
  }

  return ALLOWED_TRANSITIONS[from].has(to);
}

export function assertCallStateTransition(from: CallState, to: CallState): void {
  if (!canTransitionCallState(from, to)) {
    throw new InvalidCallStateTransitionError(from, to);
  }
}

/**
 * Small in-memory state holder. Persistence layers should use `version` for
 * optimistic concurrency and store only transitions where `changed` is true.
 */
export class CallStateMachine {
  #state: CallState;
  #version: number;

  public constructor(initialState: CallState = 'RECEIVED', initialVersion = 0) {
    if (!Number.isSafeInteger(initialVersion) || initialVersion < 0) {
      throw new RangeError('initialVersion must be a non-negative safe integer');
    }

    this.#state = initialState;
    this.#version = initialVersion;
  }

  public get state(): CallState {
    return this.#state;
  }

  public get version(): number {
    return this.#version;
  }

  public canTransition(to: CallState): boolean {
    return canTransitionCallState(this.#state, to);
  }

  public transition(to: CallState): CallStateTransition {
    const from = this.#state;
    assertCallStateTransition(from, to);

    if (from === to) {
      return { from, to, changed: false, version: this.#version };
    }

    this.#state = to;
    this.#version += 1;
    return { from, to, changed: true, version: this.#version };
  }
}
