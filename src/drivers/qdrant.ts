import { DatabaseDriver, CompletionItem } from '../types/driver';
import { ConnectionConfig } from '../types/connection';
import { QueryResult, QueryColumn, MAX_RESULT_ROWS } from '../types/query';
import { SchemaObject, TableInfo, ColumnInfo } from '../types/schema';
import { wrapError } from '../utils/errors';
import type { QdrantClient, Schemas } from '@qdrant/js-client-rest';

export class QdrantDriver implements DatabaseDriver {
  private client?: QdrantClient;
  private readonlyMode = false;

  async connect(config: ConnectionConfig): Promise<void> {
    if (config.password && !config.ssl) throw new Error('Enable TLS to use a Qdrant API key.');
    const { QdrantClient } = await import('@qdrant/js-client-rest');
    const client = new QdrantClient({
      host: config.host, port: config.port, https: !!config.ssl,
      apiKey: config.password || undefined, checkCompatibility: false,
    });
    await client.getCollections();
    this.client = client;
    this.readonlyMode = !!config.readonly;
  }

  async disconnect(): Promise<void> {
    this.client = undefined;
  }

  async ping(): Promise<boolean> {
    await this.client!.getCollections();
    return true;
  }

  async execute(query: string): Promise<QueryResult> {
    const start = Date.now();
    try {
      const parsed = parseQdrantCommand(query);
      if (!parsed) {
        return {
          columns: [], rows: [], rowCount: 0, executionTimeMs: Date.now() - start,
          error: `Unknown Qdrant command: ${query.trim().split(/\s+/)[0]?.toUpperCase() || query}. Supported: LIST COLLECTIONS, DESCRIBE <collection>, SEARCH <collection> vector=[...] limit=N, SCROLL <collection> [limit=N], FILTER <collection> payload.field=value, COUNT <collection>, UPSERT <collection> id=<id> vector=[...] [key=value ...], DELETE <collection> id1 id2 ...`,
        };
      }

      if (this.readonlyMode && (parsed.command === 'UPSERT' || parsed.command === 'DELETE')) {
        throw new Error('This Qdrant connection is read-only.');
      }
      switch (parsed.command) {
        case 'LIST': return await this.execList(start);
        case 'DESCRIBE': return await this.execDescribe(parsed.collection!, start);
        case 'FILTER':
        case 'SCROLL': return await this.execScroll(parsed.collection!, parsed.options, start, parsed.filter);
        case 'SEARCH': return await this.execSearch(parsed.collection!, parsed.options, start);
        case 'COUNT': return await this.execCount(parsed.collection!, start);
        case 'UPSERT': return await this.execUpsert(parsed.collection!, parsed.options, start);
        case 'DELETE': return await this.execDelete(parsed.collection!, parsed.options, start);
        default:
          return { columns: [], rows: [], rowCount: 0, executionTimeMs: Date.now() - start, error: `Unsupported command: ${parsed.command}` };
      }
    } catch (err) {
      return { columns: [], rows: [], rowCount: 0, executionTimeMs: Date.now() - start, error: wrapError(err) };
    }
  }

  async getSchema(): Promise<SchemaObject[]> {
    const { collections } = await this.client!.getCollections();
    const result: SchemaObject[] = [];

    for (const col of collections) {
      try {
        const info = await this.client!.getCollection(col.name);
        const children: SchemaObject[] = collectionColumns(info).map(c => ({
          name: c.name, type: 'column', detail: [c.dataType, c.comment].filter(Boolean).join(' '),
        }));

        result.push({
          name: col.name,
          type: 'table',
          children,
          detail: `${info.points_count ?? 0} points`,
        });
      } catch {
        result.push({ name: col.name, type: 'table', inaccessible: true });
      }
    }

    return result;
  }

  async getTableInfo(name: string): Promise<TableInfo> {
    const info = await this.client!.getCollection(name);
    return {
      name,
      columns: collectionColumns(info),
      rowCount: info.points_count ?? undefined,
    };
  }

  async getTableData(name: string, _schema?: string, limit = 100, offset = 0): Promise<QueryResult> {
    const start = Date.now();
    if (![offset, limit].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('Invalid page');
    // Qdrant offsets are inclusive point IDs. Skip by cursor without fetching discarded payloads.
    let cursor: string | number | undefined;
    const points: Schemas['Record'][] = [];
    while (points.length < limit) {
      const skip = offset > 0;
      const page = await this.client!.scroll(name, {
        limit: Math.min(skip ? offset : limit - points.length, MAX_RESULT_ROWS),
        offset: cursor, with_payload: !skip, with_vector: false,
      });
      if (skip) offset -= page.points.length;
      else points.push(...page.points);
      if (page.next_page_offset == null) {
        cursor = undefined;
        break;
      }
      if (typeof page.next_page_offset === 'object') throw new Error('Invalid Qdrant cursor');
      cursor = page.next_page_offset;
    }
    return { ...this.formatPoints(points, Date.now() - start), truncated: cursor != null };
  }

  async getEstimatedRowCount(name: string): Promise<number> {
    const info = await this.client!.getCollection(name);
    return info.points_count ?? 0;
  }

  async getTableRowCount(name: string): Promise<number> {
    const result = await this.client!.count(name, { exact: true });
    return result.count;
  }

  async getDDL(name: string): Promise<string> {
    const info = await this.client!.getCollection(name);
    return JSON.stringify(info, null, 2);
  }

  async getCompletions(): Promise<CompletionItem[]> {
    const items: CompletionItem[] = [];
    try {
      const { collections } = await this.client!.getCollections();
      for (const col of collections) {
        items.push({ label: col.name, kind: 'table', detail: 'collection' });
      }
    } catch {
      // Ignore errors during completion
    }

    for (const cmd of ['LIST COLLECTIONS', 'DESCRIBE', 'SCROLL', 'FILTER', 'SEARCH', 'COUNT', 'UPSERT', 'DELETE']) {
      items.push({ label: cmd, kind: 'keyword', detail: 'Qdrant command' });
    }

    return items;
  }

  private async execList(start: number): Promise<QueryResult> {
    const { collections } = await this.client!.getCollections();
    const columns: QueryColumn[] = [
      { name: 'collection', dataType: 'string' },
      { name: 'points', dataType: 'integer' },
      { name: 'status', dataType: 'string' },
    ];
    const rows: Record<string, unknown>[] = [];
    for (const col of collections) {
      try {
        const info = await this.client!.getCollection(col.name);
        rows.push({ collection: col.name, points: info.points_count ?? 0, status: info.status });
      } catch {
        rows.push({ collection: col.name, points: null, status: 'error' });
      }
    }
    return { columns, rows, rowCount: rows.length, executionTimeMs: Date.now() - start };
  }

  private async execDescribe(collection: string, start: number): Promise<QueryResult> {
    const info = await this.client!.getCollection(collection);
    const columns: QueryColumn[] = [
      { name: 'property', dataType: 'string' },
      { name: 'value', dataType: 'string' },
    ];
    const rows: Record<string, unknown>[] = [
      { property: 'points_count', value: info.points_count },
      { property: 'indexed_vectors_count', value: info.indexed_vectors_count },
      { property: 'status', value: info.status },
    ];

    for (const c of collectionColumns(info)) {
      rows.push({ property: c.name, value: [c.dataType, c.comment].filter(Boolean).join(' ') });
    }

    return { columns, rows, rowCount: rows.length, executionTimeMs: Date.now() - start };
  }

  private async execScroll(collection: string, options: Record<string, string>, start: number, filter?: Schemas['Filter']): Promise<QueryResult> {
    const page = await this.client!.scroll(collection, {
      filter,
      limit: parseLimit(options.limit, 100),
      offset: options.offset == null ? undefined : scrollOffset(options.offset),
      with_payload: true, with_vector: options.with_vector === 'true',
    });
    const result = this.formatPoints(page.points, Date.now() - start);
    if (page.next_page_offset != null) {
      const cursor = displayValue(page.next_page_offset);
      result.columns.push({ name: 'next_page_offset', dataType: 'string' });
      for (const row of result.rows) row.next_page_offset = cursor;
    }
    return result;
  }

  private async execSearch(collection: string, options: Record<string, string>, start: number): Promise<QueryResult> {
    const vector = parseVector(options.vector);
    const results = await this.client!.search(collection, {
      vector: options.vector_name ? { name: options.vector_name, vector } : vector,
      limit: parseLimit(options.limit, 10), with_payload: true,
    });
    return this.formatPoints(results, Date.now() - start);
  }

  private async execCount(collection: string, start: number): Promise<QueryResult> {
    const result = await this.client!.count(collection, { exact: true });
    return {
      columns: [{ name: 'count', dataType: 'integer' }],
      rows: [{ count: result.count }],
      rowCount: 1,
      executionTimeMs: Date.now() - start,
    };
  }

  private async execUpsert(collection: string, options: Record<string, string>, start: number): Promise<QueryResult> {
    if (!options.id) {
      return { columns: [], rows: [], rowCount: 0, executionTimeMs: Date.now() - start, error: 'UPSERT requires id=<id>' };
    }
    const vector = parseVector(options.vector);
    const payload: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(options)) {
      if (isPayloadField(k)) {
        payload[k] = tryParseJson(v);
      }
    }

    const id = pointId(options.id);
    await this.client!.upsert(collection, {
      wait: true, points: [{ id, vector: options.vector_name ? { [options.vector_name]: vector } : vector, payload }],
    });

    return {
      columns: [{ name: 'result', dataType: 'string' }],
      rows: [{ result: `upserted 1 point to ${collection}` }],
      rowCount: 1,
      executionTimeMs: Date.now() - start,
    };
  }

  private async execDelete(collection: string, options: Record<string, string>, start: number): Promise<QueryResult> {
    const idList = options._args;
    if (!idList) {
      return { columns: [], rows: [], rowCount: 0, executionTimeMs: Date.now() - start, error: 'DELETE requires at least one point ID' };
    }

    const ids = idList.split(/\s+/).map(pointId);
    await this.client!.delete(collection, { wait: true, points: ids });

    return {
      columns: [{ name: 'result', dataType: 'string' }],
      rows: [{ result: `deleted ${ids.length} point(s) from ${collection}` }],
      rowCount: 1,
      executionTimeMs: Date.now() - start,
    };
  }

  private formatPoints(
    points: Array<Schemas['Record'] & { score?: number }>,
    executionTimeMs: number,
  ): QueryResult {
    const columns: QueryColumn[] = [{ name: 'id', dataType: 'string' }];

    const payloadKeys = new Set<string>();
    let hasVector = false;
    let hasScore = false;

    for (const p of points) {
      if (p.payload) Object.keys(p.payload).forEach(k => payloadKeys.add(payloadKey(k)));
      if (p.vector) hasVector = true;
      if (p.score !== undefined) hasScore = true;
    }

    if (hasScore) columns.push({ name: 'score', dataType: 'float' });
    for (const key of payloadKeys) {
      columns.push({ name: key, dataType: 'json' });
    }
    if (hasVector) columns.push({ name: 'vector', dataType: 'vector' });

    const rows = points.map(p => {
      const row: Record<string, unknown> = { id: displayValue(p.id) };
      if (hasScore) row.score = p.score;
      if (p.payload) {
        for (const [k, v] of Object.entries(p.payload)) {
          row[payloadKey(k)] = typeof v === 'object' && v !== null ? JSON.stringify(v, (_, value) => displayValue(value)) : displayValue(v);
        }
      }
      if (hasVector && p.vector) {
        row.vector = Array.isArray(p.vector) && typeof p.vector[0] === 'number' ? truncateVector(p.vector as number[]) : JSON.stringify(p.vector);
      }
      return row;
    });

    return { columns, rows, rowCount: rows.length, executionTimeMs };
  }
}

function collectionColumns(info: Schemas['CollectionInfo']): ColumnInfo[] {
  const columns: ColumnInfo[] = [{ name: 'id', dataType: 'uuid/integer', nullable: false, isPrimaryKey: true }];
  const vectors = info.config.params.vectors;
  const addVector = (name: string, v: Schemas['VectorParams']) => {
    columns.push({ name, dataType: `vector(${v.size})`, comment: v.distance, nullable: true, isPrimaryKey: false });
  };
  if (vectors && isSingleVector(vectors)) addVector('vector', vectors);
  else for (const [name, v] of Object.entries(vectors ?? {})) {
    if (v) addVector('vector.' + name, v);
  }
  for (const [key, field] of Object.entries(info.payload_schema ?? {})) {
    if (field) columns.push({ name: payloadKey(key), dataType: field.data_type, nullable: true, isPrimaryKey: false });
  }
  return columns;
}

function isSingleVector(v: Schemas['VectorsConfig']): v is Schemas['VectorParams'] {
  return typeof v.size === 'number' && typeof v.distance === 'string';
}

// The SDK decodes 64-bit IDs and payload values to bigint at runtime.
function displayValue(value: unknown): unknown {
  return typeof value === 'bigint' ? String(value) : value;
}

function truncateVector(v: number[], maxDisplay: number = 8): string {
  if (v.length <= maxDisplay) return `[${v.join(', ')}]`;
  return `[${v.slice(0, maxDisplay).join(', ')}, ... (${v.length} dims)]`;
}

function tryParseJson(v: string): unknown {
  if (v.startsWith('\'')) return v.slice(1, -1);
  try {
    return JSON.parse(v, (_, value) => {
      if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
        throw new Error('Unsafe number in payload');
      }
      return value;
    });
  } catch (error) {
    if (!(error instanceof SyntaxError) || ['{', '"', '['].includes(v[0])) throw error;
    return v;
  }
}

interface ParsedCommand {
  command: string;
  collection?: string;
  options: Record<string, string>;
  filter?: Schemas['Filter'];
}

export function parseQdrantCommand(input: string): ParsedCommand | null {
  const trimmed = input.trim().replace(/;$/, '').trim();
  if (!trimmed) return null;

  const upper = trimmed.toUpperCase();

  if (upper === 'LIST COLLECTIONS' || upper === 'LIST') {
    return { command: 'LIST', options: {} };
  }

  const match = trimmed.match(/^(\w+)\s+(.+)$/s);
  if (!match) return null;

  const cmd = match[1].toUpperCase();
  const rest = match[2].trim();

  if (!['DESCRIBE', 'SCROLL', 'FILTER', 'SEARCH', 'COUNT', 'UPSERT', 'DELETE'].includes(cmd)) {
    return null;
  }

  const parts = rest.match(/^(\S+)(?:\s+(.*))?$/s);
  if (!parts) return null;

  const collection = parts[1];
  const optionsStr = parts[2]?.trim() || '';

  if (cmd === 'DELETE') {
    return { command: cmd, collection, options: { _args: optionsStr } };
  }

  const options = parseOptions(optionsStr, cmd);
  if (cmd !== 'UPSERT') {
    const allowed = cmd === 'SCROLL' || cmd === 'FILTER' ? ['limit', 'offset', 'with_vector']
      : cmd === 'SEARCH' ? ['limit', 'vector', 'vector_name'] : [];
    const must: Schemas['FieldCondition'][] = [];
    for (const key of Object.keys(options)) {
      if (cmd === 'FILTER' && key.startsWith('payload.')) {
        const raw = options[key];
        if (raw.includes('=') && !/^['"]/.test(raw)) throw new Error('Quote payload values containing =');
        const value = tryParseJson(raw);
        if (typeof value !== 'string' && typeof value !== 'boolean'
          && !(typeof value === 'number' && /^-?\d+$/.test(raw))) {
          throw new Error('Expected a string, boolean or safe integer payload value');
        }
        must.push({ key: key.slice('payload.'.length), match: { value } });
      } else if (!allowed.includes(key)) {
        throw new Error('Unsupported option: ' + key);
      }
    }
    if (options.with_vector && !['true', 'false'].includes(options.with_vector)) {
      throw new Error('Expected with_vector=true or false');
    }
    if (cmd === 'FILTER') {
      if (!must.length) throw new Error('FILTER requires at least one payload.field=value condition');
      return { command: cmd, collection, options, filter: { must } };
    }
  }
  return { command: cmd, collection, options };
}

function isPayloadField(name: string): boolean {
  return name !== 'id' && name !== 'vector' && name !== 'vector_name';
}

function needsJsonScan(value: string): boolean {
  return value[0] === '{' || (value[0] === '[' && (value.includes('"') || value.includes('[', 1)));
}

function jsonValueEnd(str: string, start: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (quoted && ch === '\\') i++;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted) {
      if (ch === '{' || ch === '[') depth++;
      else if ((ch === '}' || ch === ']') && --depth === 0) return i + 1;
    }
  }
  throw new Error('Invalid or duplicate command option');
}

function parseOptions(str: string, command: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  const option = /(?:^|\s+)(payload(?:\.[\w-]+)+|\w+)\s*=\s*(\[[^\]]*\]|"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'[\]]+)/y;
  while (option.lastIndex < str.length) {
    const m = option.exec(str);
    if (!m || (command !== 'FILTER' && m[1].includes('.')) || Object.hasOwn(result, m[1])) {
      throw new Error('Invalid or duplicate command option');
    }
    const [, name, value] = m;
    if (command === 'UPSERT' && isPayloadField(name) && needsJsonScan(value)) {
      const start = option.lastIndex - value.length;
      option.lastIndex = jsonValueEnd(str, start);
      result[name] = str.slice(start, option.lastIndex);
    } else {
      result[name] = value;
    }
  }
  return result;
}

function scrollOffset(value: string): string | number {
  if (/^\d+$/.test(value) && !Number.isSafeInteger(Number(value))) {
    const id = BigInt(value);
    if (id > 0xffffffffffffffffn) throw new Error('Invalid Qdrant cursor');
    // The SDK supports bigint on the wire but omits it from its generated offset type.
    return id as unknown as number;
  }
  return pointId(value);
}

function pointId(value: string): string | number {
  if (!/^\d+$/.test(value)) {
    if (/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)) return value;
    throw new Error('Expected a UUID or non-negative integer point ID');
  }
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 0) throw new Error('Point ID outside the safe integer range');
  return id;
}

function parseVector(value?: string): number[] {
  const vector = JSON.parse(value ?? 'null');
  if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) {
    throw new Error('Expected vector=[...] with finite numbers');
  }
  return vector;
}

function parseLimit(value: string | undefined, fallback: number): number {
  if (value == null) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < 1) throw new Error('Invalid limit');
  return Math.min(Number(value), MAX_RESULT_ROWS);
}

function payloadKey(key: string): string {
  return key.startsWith('vector.') || ['id', 'score', 'vector', 'next_page_offset', '__proto__'].includes(key) || key.startsWith('payload.')
    ? 'payload.' + key : key;
}
