export interface DirectoryDepartment {
  readonly id: string;
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly abbreviations?: readonly string[];
  readonly active?: boolean;
}

/** A persistence-independent projection used only by the resolver. */
export interface DirectoryPerson {
  readonly id: string;
  readonly tenantId: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly displayName: string;
  readonly aliases?: readonly string[];
  readonly abbreviations?: readonly string[];
  readonly role?: string;
  readonly department?: DirectoryDepartment;
  readonly active: boolean;
}

export interface DirectoryQuery {
  readonly tenantId: string;
  readonly requestedPerson?: string;
  readonly requestedDepartment?: string;
}

export type DirectoryMatchKind = 'exact' | 'alias' | 'fuzzy';

export interface DirectoryMatch {
  readonly personId: string;
  readonly displayName: string;
  readonly department?: string;
  readonly score: number;
  readonly matchKind: DirectoryMatchKind;
}

export type DirectoryResolution =
  | { readonly status: 'resolved'; readonly match: DirectoryMatch }
  | { readonly status: 'ambiguous'; readonly matches: readonly DirectoryMatch[] }
  | { readonly status: 'not_found'; readonly reason: 'empty_query' | 'no_match' };

export interface DirectoryMatcherOptions {
  /** Minimum normalized Levenshtein similarity. */
  readonly fuzzyThreshold?: number;
  /** Scores this close to the best result require caller clarification. */
  readonly ambiguityDelta?: number;
}

interface Term {
  readonly value: string;
  readonly kind: 'primary' | 'alias';
}

interface TermMatch {
  readonly rank: 1 | 2 | 3;
  readonly score: number;
  readonly kind: DirectoryMatchKind;
}

interface RankedMatch {
  readonly rank: number;
  readonly match: DirectoryMatch;
}

const COMPATIBILITY_REPLACEMENTS: Readonly<Record<string, string>> = {
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  ø: 'o',
  ł: 'l',
  đ: 'd',
  ð: 'd',
  þ: 'th',
};

/**
 * Locale-independent normalization used both at indexing and lookup time.
 * NFKD handles accents and compatibility forms; punctuation is a word break.
 */
export function normalizeDirectoryText(input: string): string {
  const decomposed = input.normalize('NFKD').toLowerCase();
  let folded = '';

  for (const character of decomposed) {
    if (/\p{Mark}/u.test(character)) {
      continue;
    }

    folded += COMPATIBILITY_REPLACEMENTS[character] ?? character;
  }

  return folded
    .replace(/[^\p{Letter}\p{Number}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function levenshteinSimilarity(leftInput: string, rightInput: string): number {
  const left = Array.from(normalizeDirectoryText(leftInput));
  const right = Array.from(normalizeDirectoryText(rightInput));

  if (left.length === 0 && right.length === 0) {
    return 1;
  }

  if (left.length === 0 || right.length === 0) {
    return 0;
  }

  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);

  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    const leftCharacter = left[leftIndex - 1];

    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const substitutionCost = leftCharacter === right[rightIndex - 1] ? 0 : 1;
      const deletion = (previous[rightIndex] ?? Number.POSITIVE_INFINITY) + 1;
      const insertion = (current[rightIndex - 1] ?? Number.POSITIVE_INFINITY) + 1;
      const substitution =
        (previous[rightIndex - 1] ?? Number.POSITIVE_INFINITY) + substitutionCost;
      current[rightIndex] = Math.min(deletion, insertion, substitution);
    }

    previous = current;
  }

  const distance = previous[right.length] ?? Math.max(left.length, right.length);
  return 1 - distance / Math.max(left.length, right.length);
}

function assertProbability(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${name} must be between 0 and 1`);
  }
}

function normalizedTerms(terms: readonly Term[]): readonly Term[] {
  const seen = new Set<string>();
  const result: Term[] = [];

  for (const term of terms) {
    const value = normalizeDirectoryText(term.value);
    if (value.length === 0) {
      continue;
    }

    const key = `${term.kind}:${value}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push({ value, kind: term.kind });
    }
  }

  return result;
}

function matchTerms(
  query: string,
  terms: readonly Term[],
  fuzzyThreshold: number,
): TermMatch | undefined {
  const normalizedQuery = normalizeDirectoryText(query);
  if (normalizedQuery.length === 0) {
    return undefined;
  }

  const candidates = normalizedTerms(terms);
  if (candidates.some((term) => term.kind === 'primary' && term.value === normalizedQuery)) {
    return { rank: 3, score: 1, kind: 'exact' };
  }

  if (candidates.some((term) => term.kind === 'alias' && term.value === normalizedQuery)) {
    return { rank: 2, score: 0.99, kind: 'alias' };
  }

  let bestScore = 0;
  for (const candidate of candidates) {
    bestScore = Math.max(bestScore, levenshteinSimilarity(normalizedQuery, candidate.value));
  }

  if (bestScore < fuzzyThreshold) {
    return undefined;
  }

  return { rank: 1, score: bestScore, kind: 'fuzzy' };
}

function personTerms(person: DirectoryPerson): readonly Term[] {
  const aliases = person.aliases ?? [];
  const abbreviations = person.abbreviations ?? [];
  const terms: Term[] = [
    { value: person.displayName, kind: 'primary' },
    { value: person.firstName, kind: 'primary' },
    { value: person.lastName, kind: 'primary' },
    { value: `${person.firstName} ${person.lastName}`, kind: 'primary' },
    { value: `${person.lastName} ${person.firstName}`, kind: 'primary' },
    ...aliases.map((value) => ({ value, kind: 'alias' as const })),
    ...abbreviations.map((value) => ({ value, kind: 'alias' as const })),
  ];

  if (person.role !== undefined) {
    terms.push({ value: person.role, kind: 'alias' });
  }

  return terms;
}

function departmentTerms(department: DirectoryDepartment): readonly Term[] {
  return [
    { value: department.name, kind: 'primary' },
    ...(department.aliases ?? []).map((value) => ({ value, kind: 'alias' as const })),
    ...(department.abbreviations ?? []).map((value) => ({ value, kind: 'alias' as const })),
  ];
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function stableMatchOrder(left: RankedMatch, right: RankedMatch): number {
  if (left.rank !== right.rank) return right.rank - left.rank;
  if (left.match.score !== right.match.score) return right.match.score - left.match.score;

  const displayComparison = compareStrings(
    normalizeDirectoryText(left.match.displayName),
    normalizeDirectoryText(right.match.displayName),
  );
  return displayComparison !== 0
    ? displayComparison
    : compareStrings(left.match.personId, right.match.personId);
}

export class DirectoryMatcher {
  readonly #fuzzyThreshold: number;
  readonly #ambiguityDelta: number;

  public constructor(options: DirectoryMatcherOptions = {}) {
    this.#fuzzyThreshold = options.fuzzyThreshold ?? 0.78;
    this.#ambiguityDelta = options.ambiguityDelta ?? 0.03;
    assertProbability('fuzzyThreshold', this.#fuzzyThreshold);
    assertProbability('ambiguityDelta', this.#ambiguityDelta);
  }

  public resolve(entries: readonly DirectoryPerson[], query: DirectoryQuery): DirectoryResolution {
    const personQuery = normalizeDirectoryText(query.requestedPerson ?? '');
    const departmentQuery = normalizeDirectoryText(query.requestedDepartment ?? '');

    if (personQuery.length === 0 && departmentQuery.length === 0) {
      return { status: 'not_found', reason: 'empty_query' };
    }

    const candidates: RankedMatch[] = [];

    for (const person of entries) {
      if (
        person.tenantId !== query.tenantId ||
        !person.active ||
        person.department?.active === false
      ) {
        continue;
      }

      const personMatch =
        personQuery.length > 0
          ? matchTerms(personQuery, personTerms(person), this.#fuzzyThreshold)
          : undefined;
      if (personQuery.length > 0 && personMatch === undefined) {
        continue;
      }

      const departmentMatch =
        departmentQuery.length > 0 && person.department !== undefined
          ? matchTerms(departmentQuery, departmentTerms(person.department), this.#fuzzyThreshold)
          : undefined;
      if (departmentQuery.length > 0 && departmentMatch === undefined) {
        continue;
      }

      // A primary person match dominates; department is a deterministic
      // disambiguator. With a department-only query it becomes the primary rank.
      const rank = (personMatch?.rank ?? 0) * 10 + (departmentMatch?.rank ?? 0);
      const scores = [personMatch?.score, departmentMatch?.score].filter(
        (score): score is number => score !== undefined,
      );
      const score = scores.reduce((sum, item) => sum + item, 0) / scores.length;
      const matchKind: DirectoryMatchKind =
        personMatch?.kind === 'fuzzy' || departmentMatch?.kind === 'fuzzy'
          ? 'fuzzy'
          : (personMatch?.kind ?? departmentMatch?.kind ?? 'fuzzy');

      candidates.push({
        rank,
        match: {
          personId: person.id,
          displayName: person.displayName,
          ...(person.department === undefined ? {} : { department: person.department.name }),
          score,
          matchKind,
        },
      });
    }

    candidates.sort(stableMatchOrder);
    const best = candidates[0];
    if (best === undefined) {
      return { status: 'not_found', reason: 'no_match' };
    }

    const contenders = candidates.filter(
      (candidate) =>
        candidate.rank === best.rank &&
        best.match.score - candidate.match.score <= this.#ambiguityDelta,
    );

    if (contenders.length > 1) {
      return { status: 'ambiguous', matches: contenders.map(({ match }) => match) };
    }

    return { status: 'resolved', match: best.match };
  }
}

export function resolveDirectory(
  entries: readonly DirectoryPerson[],
  query: DirectoryQuery,
  options?: DirectoryMatcherOptions,
): DirectoryResolution {
  return new DirectoryMatcher(options).resolve(entries, query);
}
