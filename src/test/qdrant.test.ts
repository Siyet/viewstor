import { describe, it, expect } from 'vitest';
import { parseQdrantCommand } from '../drivers/qdrant';

describe('Qdrant options', () => {
  it.each(['SEARCH docs limti=1', 'COUNT docs filter=x', 'SCROLL docs with_vector=bad'])('rejects %s', text => {
    expect(() => parseQdrantCommand(text)).toThrow();
  });
  it.each(['garbage', 'id=1 id=2', 'label="unterminated', 'vector=[1,2]junk'])('rejects %s', text => {
    expect(() => parseQdrantCommand('UPSERT docs ' + text)).toThrow();
  });
});

describe('parseQdrantCommand', () => {
  describe('LIST', () => {
    it('parses LIST COLLECTIONS', () => {
      const result = parseQdrantCommand('LIST COLLECTIONS');
      expect(result).toEqual({ command: 'LIST', options: {} });
    });

    it('parses LIST shorthand', () => {
      const result = parseQdrantCommand('LIST');
      expect(result).toEqual({ command: 'LIST', options: {} });
    });

    it('is case-insensitive', () => {
      const result = parseQdrantCommand('list collections');
      expect(result).toEqual({ command: 'LIST', options: {} });
    });

    it('trims whitespace and trailing semicolons', () => {
      const result = parseQdrantCommand('  LIST COLLECTIONS ;  ');
      expect(result).toEqual({ command: 'LIST', options: {} });
    });
  });

  describe('DESCRIBE', () => {
    it('parses DESCRIBE <collection>', () => {
      const result = parseQdrantCommand('DESCRIBE my_collection');
      expect(result).toEqual({ command: 'DESCRIBE', collection: 'my_collection', options: {} });
    });

    it('is case-insensitive on command', () => {
      const result = parseQdrantCommand('describe MyCollection');
      expect(result).toEqual({ command: 'DESCRIBE', collection: 'MyCollection', options: {} });
    });
  });

  describe('SCROLL', () => {
    it('parses SCROLL with default options', () => {
      const result = parseQdrantCommand('SCROLL docs');
      expect(result).toEqual({ command: 'SCROLL', collection: 'docs', options: {} });
    });

    it('parses SCROLL with limit', () => {
      const result = parseQdrantCommand('SCROLL docs limit=50');
      expect(result).toEqual({ command: 'SCROLL', collection: 'docs', options: { limit: '50' } });
    });

    it('parses SCROLL with offset', () => {
      const result = parseQdrantCommand('SCROLL docs limit=10 offset=abc-123');
      expect(result).toEqual({ command: 'SCROLL', collection: 'docs', options: { limit: '10', offset: 'abc-123' } });
    });

    it('parses SCROLL with with_vector', () => {
      const result = parseQdrantCommand('SCROLL docs with_vector=true');
      expect(result).toEqual({ command: 'SCROLL', collection: 'docs', options: { with_vector: 'true' } });
    });
  });

  describe('FILTER', () => {
    it('matches nested keys and distinguishes strings, booleans and integers', () => {
      const result = parseQdrantCommand('filter docs payload.author.name="a b" payload.id="42" payload.active=false payload.rank=-2');
      expect(result?.filter).toEqual({ must: [
        { key: 'author.name', match: { value: 'a b' } },
        { key: 'id', match: { value: '42' } },
        { key: 'active', match: { value: false } },
        { key: 'rank', match: { value: -2 } },
      ] });
    });

    it.each([
      '', 'limit=3', 'tag=red', 'payload.x=1 payload.x=2', 'payload.x=', 'payload..key=foo',
      'payload.a=null', 'payload.a=1.5', 'payload.a=9007199254740993', 'payload.a=[1,2]', 'payload.a={}',
      'payload.x= payload.y=true', 'payload.x= limit=1', 'payload.x==1',
      'payload.a=true with_vector=bad', 'payload.a=red limt=5',
    ])('rejects missing or invalid conditions: %s', suffix => {
      expect(() => parseQdrantCommand('FILTER docs ' + suffix)).toThrow();
    });

    it('keeps escaped quotes and a trailing backslash inside a single filter value', () => {
      const result = parseQdrantCommand(String.raw`FILTER docs payload.x="a\" limit=1\\" limit=5`);
      expect(result?.filter).toEqual({ must: [{ key: 'x', match: { value: 'a" limit=1\\' } }] });
      expect(result?.options.limit).toBe('5');
    });

    it('keeps equals signs inside quoted strings', () => {
      expect(parseQdrantCommand('FILTER docs payload.x="limit=1"')?.filter).toEqual({
        must: [{ key: 'x', match: { value: 'limit=1' } }],
      });
    });

    it.each(['SCROLL', 'UPSERT', 'SEARCH'])('does not extend the option grammar of %s', verb => {
      expect(() => parseQdrantCommand(verb + ' docs payload.x=1')).toThrow();
    });
  });

  describe('SEARCH', () => {
    it('parses SEARCH with vector and limit', () => {
      const result = parseQdrantCommand('SEARCH docs vector=[0.1,0.2,0.3] limit=5');
      expect(result).toEqual({
        command: 'SEARCH',
        collection: 'docs',
        options: { vector: '[0.1,0.2,0.3]', limit: '5' },
      });
    });

    it('parses SEARCH with named vector', () => {
      const result = parseQdrantCommand('SEARCH docs vector=[0.1,0.2] vector_name=dense limit=10');
      expect(result).toEqual({
        command: 'SEARCH',
        collection: 'docs',
        options: { vector: '[0.1,0.2]', vector_name: 'dense', limit: '10' },
      });
    });
  });

  describe('COUNT', () => {
    it('parses COUNT <collection>', () => {
      const result = parseQdrantCommand('COUNT my_collection');
      expect(result).toEqual({ command: 'COUNT', collection: 'my_collection', options: {} });
    });
  });

  describe('UPSERT', () => {
    it('parses UPSERT with id and vector', () => {
      const result = parseQdrantCommand('UPSERT docs id=1 vector=[0.1,0.2,0.3]');
      expect(result).toEqual({
        command: 'UPSERT',
        collection: 'docs',
        options: { id: '1', vector: '[0.1,0.2,0.3]' },
      });
    });

    it('parses nested JSON payloads without consuming the next option', () => {
      const author = String.raw`{"name": "A \"}\" \\", "books": [{"tags": ["x] id=9", "y"]}]}`;
      const tags = '[["a", "b"], {"active": true}]';
      const command = `UPSERT docs author = ${author}\ntags=${tags} id=7 vector=[1, 0]`;
      expect(parseQdrantCommand(command)?.options).toEqual({ author, tags, id: '7', vector: '[1, 0]' });
      for (const suffix of ['x={"a":1}junk', 'x=[["a"]', 'x={} x=[]', 'x={"a":"unfinished}', 'vector_name={"a":1]']) {
        expect(() => parseQdrantCommand('UPSERT docs ' + suffix)).toThrow();
      }
    });

    it('parses UPSERT with payload', () => {
      const result = parseQdrantCommand('UPSERT docs id=abc vector=[0.1,0.2] title="hello world"');
      expect(result).toEqual({
        command: 'UPSERT',
        collection: 'docs',
        options: { id: 'abc', vector: '[0.1,0.2]', title: '"hello world"' },
      });
    });
  });

  describe('DELETE', () => {
    it('parses DELETE with point IDs', () => {
      const result = parseQdrantCommand('DELETE docs 1 2 3');
      expect(result).toEqual({
        command: 'DELETE',
        collection: 'docs',
        options: { _args: '1 2 3' },
      });
    });

    it('parses DELETE with UUID IDs', () => {
      const result = parseQdrantCommand('DELETE docs abc-123 def-456');
      expect(result).toEqual({
        command: 'DELETE',
        collection: 'docs',
        options: { _args: 'abc-123 def-456' },
      });
    });

    it('parses DELETE with no IDs (empty _args)', () => {
      const result = parseQdrantCommand('DELETE docs');
      expect(result).toEqual({
        command: 'DELETE',
        collection: 'docs',
        options: { _args: '' },
      });
    });
  });

  describe('invalid commands', () => {
    it('returns null for empty input', () => {
      expect(parseQdrantCommand('')).toBeNull();
    });

    it('returns null for whitespace-only', () => {
      expect(parseQdrantCommand('   ')).toBeNull();
    });

    it('returns null for unknown command', () => {
      expect(parseQdrantCommand('SELECT 1')).toBeNull();
    });

    it('returns null for INSERT command', () => {
      expect(parseQdrantCommand('INSERT INTO docs VALUES (1)')).toBeNull();
    });
  });
});
