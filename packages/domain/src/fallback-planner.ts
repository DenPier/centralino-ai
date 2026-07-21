import type { DestinationFailure } from './entities.js';

export interface FallbackNode {
  readonly id: string;
  readonly tenantId: string;
  readonly active: boolean;
  readonly fallbackDestinationId?: string;
  readonly fallbackByFailure?: Readonly<Partial<Record<DestinationFailure, string>>>;
}

export interface FallbackPlanOptions {
  readonly tenantId: string;
  readonly failure: DestinationFailure;
  /** Maximum number of total destinations, including the initial one. */
  readonly maxDepth?: number;
}

export interface FallbackPlanStep {
  readonly destinationId: string;
  /** Zero for the initially selected destination. */
  readonly depth: number;
  readonly selectedBy: 'initial' | 'failure_rule' | 'default_fallback';
}

export interface FallbackPlan {
  readonly steps: readonly FallbackPlanStep[];
}

export type FallbackPlanningErrorCode =
  | 'DUPLICATE_DESTINATION'
  | 'DESTINATION_NOT_FOUND'
  | 'INACTIVE_DESTINATION'
  | 'TENANT_MISMATCH'
  | 'FALLBACK_CYCLE'
  | 'MAX_DEPTH_EXCEEDED';

export class FallbackPlanningError extends Error {
  public constructor(
    public readonly code: FallbackPlanningErrorCode,
    message: string,
    public readonly path: readonly string[],
  ) {
    super(message);
    this.name = 'FallbackPlanningError';
  }
}

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

/**
 * Builds the complete route before any dial is attempted. This makes cycles,
 * cross-tenant links and overlong routes fail closed instead of failing midway
 * through a live call.
 */
export function planFallbackRoute(
  initialDestinationId: string,
  destinations: readonly FallbackNode[],
  options: FallbackPlanOptions,
): FallbackPlan {
  const maxDepth = options.maxDepth ?? 4;
  positiveInteger(maxDepth, 'maxDepth');

  const byId = new Map<string, FallbackNode>();
  for (const destination of destinations) {
    if (byId.has(destination.id)) {
      throw new FallbackPlanningError(
        'DUPLICATE_DESTINATION',
        `Destination ${destination.id} appears more than once`,
        [destination.id],
      );
    }
    byId.set(destination.id, destination);
  }

  const steps: FallbackPlanStep[] = [];
  const visited = new Set<string>();
  let currentId: string | undefined = initialDestinationId;
  let selectedBy: FallbackPlanStep['selectedBy'] = 'initial';

  while (currentId !== undefined) {
    const currentPath = steps.map(({ destinationId }) => destinationId);
    if (visited.has(currentId)) {
      throw new FallbackPlanningError(
        'FALLBACK_CYCLE',
        `Fallback cycle detected at destination ${currentId}`,
        [...currentPath, currentId],
      );
    }

    if (steps.length >= maxDepth) {
      throw new FallbackPlanningError(
        'MAX_DEPTH_EXCEEDED',
        `Fallback route exceeds the configured maximum of ${maxDepth} destinations`,
        [...currentPath, currentId],
      );
    }

    const destination = byId.get(currentId);
    if (destination === undefined) {
      throw new FallbackPlanningError(
        'DESTINATION_NOT_FOUND',
        `Fallback destination ${currentId} does not exist`,
        [...currentPath, currentId],
      );
    }

    if (destination.tenantId !== options.tenantId) {
      throw new FallbackPlanningError(
        'TENANT_MISMATCH',
        `Fallback destination ${currentId} belongs to another tenant`,
        [...currentPath, currentId],
      );
    }

    if (!destination.active) {
      throw new FallbackPlanningError(
        'INACTIVE_DESTINATION',
        `Fallback destination ${currentId} is inactive`,
        [...currentPath, currentId],
      );
    }

    visited.add(currentId);
    steps.push({ destinationId: currentId, depth: steps.length, selectedBy });

    const failureTarget = destination.fallbackByFailure?.[options.failure];
    currentId = failureTarget ?? destination.fallbackDestinationId;
    selectedBy = failureTarget === undefined ? 'default_fallback' : 'failure_rule';
  }

  return { steps };
}

export class FallbackPlanner {
  readonly #maxDepth: number;

  public constructor(maxDepth = 4) {
    positiveInteger(maxDepth, 'maxDepth');
    this.#maxDepth = maxDepth;
  }

  public plan(
    initialDestinationId: string,
    destinations: readonly FallbackNode[],
    options: Omit<FallbackPlanOptions, 'maxDepth'>,
  ): FallbackPlan {
    return planFallbackRoute(initialDestinationId, destinations, {
      ...options,
      maxDepth: this.#maxDepth,
    });
  }
}
