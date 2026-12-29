import { describe, it, expect } from 'vitest';
import { formatVectorType, pgVectorCompletionItems } from '../drivers/pgvector';

describe('formatVectorType', () => {
  it('returns null for non-vector types', () => {
    expect(formatVectorType('int4', 1536)).toBeNull();
    expect(formatVectorType('text', 100)).toBeNull();
    expect(formatVectorType('', 10)).toBeNull();
    expect(formatVectorType(null, 10)).toBeNull();
    expect(formatVectorType(undefined, 10)).toBeNull();
  });

  it('includes the dimension when typmod is a positive integer', () => {
    expect(formatVectorType('vector', 1536)).toBe('vector(1536)');
    expect(formatVectorType('vector', 1)).toBe('vector(1)');
    expect(formatVectorType('vector', 3)).toBe('vector(3)');
  });

  it('falls back to bare "vector" when typmod is unspecified (-1 or null)', () => {
    expect(formatVectorType('vector', -1)).toBe('vector');
    expect(formatVectorType('vector', 0)).toBe('vector');
    expect(formatVectorType('vector', null)).toBe('vector');
    expect(formatVectorType('vector', undefined)).toBe('vector');
    expect(formatVectorType('vector', NaN)).toBe('vector');
  });
});

describe('pgVectorCompletionItems', () => {
  it('suggests only available operators and functions with known signatures', () => {
    const available = new Set(['<->', 'l1_distance', 'vector_dims', 'vector_in']);
    const items = pgVectorCompletionItems(available);
    expect(items.map(({ label, kind }) => [label, kind])).toEqual([
      ['<->', 'keyword'],
      ['l1_distance', 'function'],
      ['vector_dims', 'function'],
    ]);
    expect(pgVectorCompletionItems(new Set())).toEqual([]);
  });
});
