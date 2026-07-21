import { describe, expect, it } from 'vitest';

import {
  FallbackPlanner,
  FallbackPlanningError,
  planFallbackRoute,
  type FallbackNode,
} from '../src/index.js';

const destinations: readonly FallbackNode[] = [
  {
    id: 'extension',
    tenantId: 'tenant-a',
    active: true,
    fallbackDestinationId: 'queue',
    fallbackByFailure: { busy: 'busy-queue' },
  },
  { id: 'busy-queue', tenantId: 'tenant-a', active: true, fallbackDestinationId: 'operator' },
  { id: 'queue', tenantId: 'tenant-a', active: true, fallbackDestinationId: 'operator' },
  { id: 'operator', tenantId: 'tenant-a', active: true, fallbackDestinationId: 'voicemail' },
  { id: 'voicemail', tenantId: 'tenant-a', active: true },
];

describe('fallback planner', () => {
  it('prefers a failure-specific route and then follows defaults', () => {
    const plan = new FallbackPlanner(4).plan('extension', destinations, {
      tenantId: 'tenant-a',
      failure: 'busy',
    });

    expect(plan.steps).toEqual([
      { destinationId: 'extension', depth: 0, selectedBy: 'initial' },
      { destinationId: 'busy-queue', depth: 1, selectedBy: 'failure_rule' },
      { destinationId: 'operator', depth: 2, selectedBy: 'default_fallback' },
      { destinationId: 'voicemail', depth: 3, selectedBy: 'default_fallback' },
    ]);
  });

  it('rejects a cycle before any route can be executed', () => {
    const cyclic: readonly FallbackNode[] = [
      { id: 'a', tenantId: 'tenant-a', active: true, fallbackDestinationId: 'b' },
      { id: 'b', tenantId: 'tenant-a', active: true, fallbackDestinationId: 'a' },
    ];

    expect(() =>
      planFallbackRoute('a', cyclic, { tenantId: 'tenant-a', failure: 'no_answer' }),
    ).toThrowError(FallbackPlanningError);
    try {
      planFallbackRoute('a', cyclic, { tenantId: 'tenant-a', failure: 'no_answer' });
    } catch (error) {
      expect(error).toMatchObject({ code: 'FALLBACK_CYCLE', path: ['a', 'b', 'a'] });
    }
  });

  it('enforces maximum depth', () => {
    expect(() =>
      planFallbackRoute('extension', destinations, {
        tenantId: 'tenant-a',
        failure: 'no_answer',
        maxDepth: 3,
      }),
    ).toThrowError(/exceeds the configured maximum/);
  });

  it('rejects cross-tenant and inactive fallback links', () => {
    const crossTenant: readonly FallbackNode[] = [
      { id: 'a', tenantId: 'tenant-a', active: true, fallbackDestinationId: 'b' },
      { id: 'b', tenantId: 'tenant-b', active: true },
    ];
    expect(() =>
      planFallbackRoute('a', crossTenant, { tenantId: 'tenant-a', failure: 'technical_error' }),
    ).toThrowError(/another tenant/);

    const inactive: readonly FallbackNode[] = [
      { id: 'a', tenantId: 'tenant-a', active: true, fallbackDestinationId: 'b' },
      { id: 'b', tenantId: 'tenant-a', active: false },
    ];
    expect(() =>
      planFallbackRoute('a', inactive, { tenantId: 'tenant-a', failure: 'technical_error' }),
    ).toThrowError(/inactive/);
  });
});
