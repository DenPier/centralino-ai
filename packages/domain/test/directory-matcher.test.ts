import { describe, expect, it } from 'vitest';

import {
  DirectoryMatcher,
  normalizeDirectoryText,
  resolveDirectory,
  type DirectoryPerson,
} from '../src/index.js';

const people: readonly DirectoryPerson[] = [
  {
    id: 'person-1',
    tenantId: 'tenant-a',
    firstName: 'Giuseppe',
    lastName: "D'Àngelo",
    displayName: "Giuseppe D'Àngelo",
    aliases: ['Pino Dangelo'],
    abbreviations: ['GDA'],
    role: 'Direttore tecnico',
    department: {
      id: 'department-1',
      name: 'Amministrazione',
      aliases: ['Contabilità'],
      abbreviations: ['Amm'],
      active: true,
    },
    active: true,
  },
  {
    id: 'person-2',
    tenantId: 'tenant-a',
    firstName: 'Mario',
    lastName: 'Rossi',
    displayName: 'Mario Rossi',
    aliases: ['Marietto'],
    department: { id: 'department-1', name: 'Amministrazione', active: true },
    active: true,
  },
  {
    id: 'person-3',
    tenantId: 'tenant-a',
    firstName: 'Mario',
    lastName: 'Rossi',
    displayName: 'Mario Rossi',
    department: { id: 'department-2', name: 'Commerciale', aliases: ['Vendite'], active: true },
    active: true,
  },
  {
    id: 'person-inactive',
    tenantId: 'tenant-a',
    firstName: 'Ada',
    lastName: 'Lovelace',
    displayName: 'Ada Lovelace',
    active: false,
  },
  {
    id: 'other-tenant',
    tenantId: 'tenant-b',
    firstName: 'Grace',
    lastName: 'Hopper',
    displayName: 'Grace Hopper',
    active: true,
  },
];

describe('directory text normalization', () => {
  it('is deterministic across case, accents, compatibility forms and punctuation', () => {
    expect(normalizeDirectoryText('  GIUSEPPE D’ÀNGELO  ')).toBe('giuseppe d angelo');
    expect(normalizeDirectoryText('Straße Ærø')).toBe('strasse aero');
  });
});

describe('DirectoryMatcher', () => {
  it('finds exact names without case or accent sensitivity', () => {
    const result = resolveDirectory(people, {
      tenantId: 'tenant-a',
      requestedPerson: 'GIUSEPPE D’ANGELO',
    });

    expect(result).toMatchObject({
      status: 'resolved',
      match: { personId: 'person-1', matchKind: 'exact', score: 1 },
    });
  });

  it('supports aliases, roles and configured abbreviations', () => {
    const matcher = new DirectoryMatcher();

    expect(
      matcher.resolve(people, { tenantId: 'tenant-a', requestedPerson: 'Pino Dangelo' }),
    ).toMatchObject({
      status: 'resolved',
      match: { personId: 'person-1', matchKind: 'alias' },
    });
    expect(matcher.resolve(people, { tenantId: 'tenant-a', requestedPerson: 'GDA' })).toMatchObject(
      {
        status: 'resolved',
        match: { personId: 'person-1', matchKind: 'alias' },
      },
    );
    expect(
      matcher.resolve(people, { tenantId: 'tenant-a', requestedPerson: 'Direttore tecnico' }),
    ).toMatchObject({
      status: 'resolved',
      match: { personId: 'person-1', matchKind: 'alias' },
    });
  });

  it('uses a department to disambiguate identical names', () => {
    const result = resolveDirectory(people, {
      tenantId: 'tenant-a',
      requestedPerson: 'Mario Rossi',
      requestedDepartment: 'vendite',
    });

    expect(result).toMatchObject({ status: 'resolved', match: { personId: 'person-3' } });
  });

  it('returns ambiguity instead of choosing between equal matches', () => {
    const result = resolveDirectory(people, {
      tenantId: 'tenant-a',
      requestedPerson: 'Mario Rossi',
    });

    expect(result.status).toBe('ambiguous');
    if (result.status === 'ambiguous') {
      expect(result.matches.map(({ personId }) => personId)).toEqual(['person-2', 'person-3']);
    }
  });

  it('applies fuzzy threshold and ambiguity delta', () => {
    const fuzzyPeople: readonly DirectoryPerson[] = [
      {
        id: 'a',
        tenantId: 'tenant-a',
        firstName: 'Mario',
        lastName: 'Rossi',
        displayName: 'Mario Rossi',
        active: true,
      },
      {
        id: 'b',
        tenantId: 'tenant-a',
        firstName: 'Mario',
        lastName: 'Rosso',
        displayName: 'Mario Rosso',
        active: true,
      },
    ];

    const ambiguous = resolveDirectory(
      fuzzyPeople,
      { tenantId: 'tenant-a', requestedPerson: 'Mario Rossx' },
      { fuzzyThreshold: 0.8, ambiguityDelta: 0.02 },
    );
    expect(ambiguous.status).toBe('ambiguous');

    const belowThreshold = resolveDirectory(
      fuzzyPeople,
      { tenantId: 'tenant-a', requestedPerson: 'Completely Different' },
      { fuzzyThreshold: 0.8 },
    );
    expect(belowThreshold).toEqual({ status: 'not_found', reason: 'no_match' });
  });

  it('filters inactive records and other tenants before matching', () => {
    expect(
      resolveDirectory(people, { tenantId: 'tenant-a', requestedPerson: 'Ada Lovelace' }),
    ).toEqual({
      status: 'not_found',
      reason: 'no_match',
    });
    expect(
      resolveDirectory(people, { tenantId: 'tenant-a', requestedPerson: 'Grace Hopper' }),
    ).toEqual({
      status: 'not_found',
      reason: 'no_match',
    });
  });
});
