import type { MongoClient, Db, Document, MongoClientOptions } from 'mongodb';
import { DatabaseDriver, CompletionItem } from '../types/driver';
import { ConnectionConfig } from '../types/connection';
import { QueryResult, QueryColumn, SortColumn, MAX_RESULT_ROWS } from '../types/query';
import { SchemaObject, TableInfo, ColumnInfo, TableObjects, IndexInfo, TableStatistic } from '../types/schema';
import { wrapError } from '../utils/errors';

const SAMPLE_SIZE = 100;

export class MongoDriver implements DatabaseDriver {
  private client: MongoClient | undefined;
  private db: Db | undefined;
  private readonlyMode = false;
  private active?: AbortController;

  async connect(config: ConnectionConfig): Promise<void> {
    const authSource = config.options?.authSource || 'admin';
    const opts: MongoClientOptions = {
      connectTimeoutMS: 10000,
      serverSelectionTimeoutMS: 10000,
    };
    if (config.ssl) {
      opts.tls = true;
    }
    if (config.username) {
      opts.auth = { username: config.username, password: config.password || '' };
      opts.authSource = authSource;
    }

    const host = config.host || 'localhost';
    const port = config.port || 27017;
    if (config.options?.replicaSet) opts.replicaSet = config.options.replicaSet;
    if (config.options?.connectionString) throw new Error('Use the MongoDB host, port and authentication settings.');
    if (config.proxy) throw new Error('MongoDB connections do not support a proxy.');
    const { MongoClient } = await import('mongodb');
    const client = new MongoClient(`mongodb://${host}:${port}`, opts);
    try {
      await client.connect();
      this.db = client.db(config.database || undefined);
      this.client = client;
      this.readonlyMode = !!config.readonly;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  async cancelQuery(): Promise<void> {
    this.active?.abort();
  }

  async disconnect(): Promise<void> {
    this.active?.abort();
    const client = this.client;
    this.client = undefined;
    this.db = undefined;
    await client?.close();
  }

  async ping(): Promise<boolean> {
    const result = await this.db!.command({ ping: 1 });
    return result.ok === 1;
  }

  async execute(query: string): Promise<QueryResult> {
    const start = Date.now();
    const controller = new AbortController();
    const { signal } = controller;
    this.active = controller;
    try {
      const parsed = parseMongoCommand(query);
      if (this.readonlyMode && !isMongoRead(parsed)) throw new Error('MongoDB connection is read-only.');
      const { BSON } = await import('mongodb');
      parsed.args = BSON.EJSON.deserialize(parsed.args, { relaxed: false }) as unknown[];
      const { args, operation } = parsed;
      signal.throwIfAborted();
      if (['deleteOne', 'deleteMany', 'insertOne', 'updateOne', 'updateMany', 'createIndex'].includes(operation)) {
        if (!isDocument(args[0])) throw new Error(operation + ' requires an explicit document argument.');
        if (operation.startsWith('update') && !isDocument(args[1])) throw new Error('Expected an update document.');
        const count = operation.startsWith('update') ? 2 : 1;
        if (operation === 'createIndex' ? (args.length > 2 || (args.length === 2 && !isDocument(args[1]))) : args.length !== count) throw new Error('Unexpected arguments for ' + operation);
      }

      // Admin commands
      if (parsed.collection === '_admin' && parsed.operation === 'listDatabases') {
        const adminDb = this.client!.db().admin();
        const result = await adminDb.listDatabases();
        const rows = result.databases.map((d: { name: string; sizeOnDisk?: number }) => ({
          name: d.name,
          sizeOnDisk: d.sizeOnDisk,
        }));
        return {
          columns: inferColumns(rows),
          rows,
          rowCount: rows.length,
          executionTimeMs: Date.now() - start,
        };
      }

      const collection = this.db!.collection(parsed.collection);
      let rows: Record<string, unknown>[] = [];
      let affectedRows: number | undefined;

      switch (parsed.operation) {
        case 'find': {
          const filter = parsed.args[0] || {};
          const projection = parsed.args[1] || undefined;
          let cursor = collection.find(filter as Document, { signal });
          if (projection) cursor = cursor.project(projection as Document);
          rows = (await cursor.limit(MAX_RESULT_ROWS + 1).toArray()).map(flattenDocument);
          break;
        }
        case 'findOne': {
          const doc = await collection.findOne(
            (parsed.args[0] || {}) as Document,
            { projection: parsed.args[1] as Document | undefined, signal },
          );
          rows = doc ? [flattenDocument(doc)] : [];
          break;
        }
        case 'aggregate': {
          const pipeline = parsed.args[0];
          if (args.length !== 1 || !Array.isArray(pipeline)) throw new Error('aggregate requires an array pipeline argument');
          const cursor = collection.aggregate(pipeline, { signal });
          for await (const doc of cursor) {
            rows.push(flattenDocument(doc));
            if (rows.length > MAX_RESULT_ROWS) break;
          }
          break;
        }
        case 'countDocuments': {
          const cnt = await collection.countDocuments((parsed.args[0] || {}) as Document, { signal });
          rows = [{ count: cnt }];
          break;
        }
        case 'distinct': {
          const field = parsed.args[0];
          if (typeof field !== 'string') throw new Error('distinct requires a field name as first argument');
          const values = await collection.distinct(field, (parsed.args[1] || {}) as Document);
          rows = values.slice(0, MAX_RESULT_ROWS + 1).map(value => flattenDocument({ value }));
          break;
        }
        case 'insertOne': {
          const res = await collection.insertOne(args[0] as Document);
          rows = [{ insertedId: String(res.insertedId), acknowledged: res.acknowledged }];
          affectedRows = res.acknowledged ? 1 : 0;
          break;
        }
        case 'insertMany': {
          const docs = parsed.args[0];
          if (args.length !== 1 || !Array.isArray(docs) || !docs.length || !docs.every(isDocument)) {
            throw new Error('insertMany requires one nonempty array of documents');
          }
          const res = await collection.insertMany(docs as Document[]);
          rows = [{ insertedCount: res.insertedCount, acknowledged: res.acknowledged }];
          affectedRows = res.insertedCount;
          break;
        }
        case 'updateOne': {
          const res = await collection.updateOne(
            args[0] as Document,
            args[1] as Document,
          );
          rows = [{ matchedCount: res.matchedCount, modifiedCount: res.modifiedCount, acknowledged: res.acknowledged }];
          affectedRows = res.modifiedCount;
          break;
        }
        case 'updateMany': {
          const res = await collection.updateMany(
            args[0] as Document,
            args[1] as Document,
          );
          rows = [{ matchedCount: res.matchedCount, modifiedCount: res.modifiedCount, acknowledged: res.acknowledged }];
          affectedRows = res.modifiedCount;
          break;
        }
        case 'deleteOne': {
          const res = await collection.deleteOne(args[0] as Document);
          rows = [{ deletedCount: res.deletedCount, acknowledged: res.acknowledged }];
          affectedRows = res.deletedCount;
          break;
        }
        case 'deleteMany': {
          const res = await collection.deleteMany(args[0] as Document);
          rows = [{ deletedCount: res.deletedCount, acknowledged: res.acknowledged }];
          affectedRows = res.deletedCount;
          break;
        }
        case 'createIndex': {
          const name = await collection.createIndex(
            args[0] as Document,
            args[1] as Document,
          );
          rows = [{ indexName: name }];
          break;
        }
        case 'dropIndex': {
          const idxName = parsed.args[0];
          if (args.length !== 1 || typeof idxName !== 'string') throw new Error('dropIndex requires an index name');
          await collection.dropIndex(idxName);
          rows = [{ status: 'OK' }];
          break;
        }
        default:
          throw new Error(`Unsupported operation: ${parsed.operation}. Supported: find, findOne, aggregate, countDocuments, distinct, insertOne, insertMany, updateOne, updateMany, deleteOne, deleteMany, createIndex, dropIndex`);
      }

      const truncated = rows.length > MAX_RESULT_ROWS;
      if (truncated) rows.length = MAX_RESULT_ROWS;
      const columns = inferColumns(rows);

      return {
        columns,
        rows,
        rowCount: rows.length,
        affectedRows, truncated,
        executionTimeMs: Date.now() - start,
      };
    } catch (err) {
      return {
        columns: [],
        rows: [],
        rowCount: 0,
        executionTimeMs: Date.now() - start,
        error: wrapError(err),
      };
    } finally {
      if (this.active === controller) this.active = undefined;
    }
  }

  async getSchema(): Promise<SchemaObject[]> {
    const collections = await this.db!.listCollections().toArray();

    const schema: SchemaObject[] = [];
    for (const col of collections) {
      const fields = await this.sampleFields(col.name);
      schema.push({
        name: col.name,
        type: col.type === 'view' ? 'view' : 'table',
        children: fields.map(f => ({
          name: f.name,
          type: 'column' as const,
          detail: f.dataType,
          notNullable: !f.nullable,
        })),
      });
    }

    return schema;
  }

  async getTableInfo(name: string): Promise<TableInfo> {
    const fields = await this.sampleFields(name);
    const count = await this.db!.collection(name).estimatedDocumentCount();

    const columns: ColumnInfo[] = fields.map(f => ({
      name: f.name,
      dataType: f.dataType,
      nullable: f.nullable,
      isPrimaryKey: f.name === '_id',
    }));

    return { name, columns, rowCount: count };
  }

  async getTableData(name: string, _schema?: string, limit = MAX_RESULT_ROWS, offset = 0, orderBy?: SortColumn[]): Promise<QueryResult> {
    const start = Date.now();
    const collection = this.db!.collection(name);

    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('Invalid MongoDB page');
    }
    let cursor = collection.find();
    if (orderBy && orderBy.length > 0) {
      const sort: Record<string, 1 | -1> = {};
      for (const s of orderBy) {
        sort[s.column] = s.direction === 'desc' ? -1 : 1;
      }
      cursor = cursor.sort(sort);
    }

    const docs = await cursor.skip(offset).limit(limit + 1).toArray();
    const rows = docs.slice(0, limit).map(flattenDocument);
    const columns = inferColumns(rows);
    const sql = `db.${name}.find()`;

    return {
      columns,
      rows,
      rowCount: rows.length,
      executionTimeMs: Date.now() - start,
      query: sql, truncated: docs.length > limit,
    };
  }

  async getTableRowCount(name: string): Promise<number> {
    return this.db!.collection(name).countDocuments();
  }

  async getEstimatedRowCount(name: string): Promise<number> {
    return this.db!.collection(name).estimatedDocumentCount();
  }

  async getDDL(name: string): Promise<string> {
    const collection = this.db!.collection(name);
    const indexes = await collection.indexes();

    const quotedName = JSON.stringify(name).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    const parts = [`// Collection: ${quotedName}`];

    // Validation rules
    const colInfo = (await this.db!.listCollections({ name }).toArray())[0] as Document | undefined;
    if (colInfo?.options?.validator) {
      parts.push('');
      parts.push('// Schema Validation');
      parts.push(`db.createCollection(${quotedName}, ${JSON.stringify({ validator: colInfo.options.validator }, null, 2)})`);
    }

    // Indexes
    if (indexes.length > 0) {
      parts.push('');
      parts.push('// Indexes');
      for (const idx of indexes) {
        if (idx.name === '_id_') continue;
        const opts: Record<string, unknown> = {};
        if (idx.unique) opts.unique = true;
        if (idx.sparse) opts.sparse = true;
        if (idx.expireAfterSeconds !== undefined) opts.expireAfterSeconds = idx.expireAfterSeconds;
        if (idx.name) opts.name = idx.name;
        const optsStr = Object.keys(opts).length > 0 ? `, ${JSON.stringify(opts)}` : '';
        parts.push(`db.getCollection(${quotedName}).createIndex(${JSON.stringify(idx.key)}${optsStr})`);
      }
    }

    return parts.join('\n');
  }

  async getCompletions(): Promise<CompletionItem[]> {
    const items: CompletionItem[] = [];

    const collections = await this.db!.listCollections().toArray();
    for (const col of collections) {
      items.push({
        label: col.name,
        kind: col.type === 'view' ? 'view' : 'table',
      });
    }

    for (const col of collections) {
      const fields = await this.sampleFields(col.name);
      for (const f of fields) {
        items.push({
          label: f.name,
          kind: 'column',
          detail: f.dataType,
          parent: col.name,
        });
      }
    }

    return items;
  }

  async getTableObjects(name: string): Promise<TableObjects> {
    const rawIndexes = await this.db!.collection(name).indexes();

    const indexes: IndexInfo[] = rawIndexes
      .filter(idx => idx.name !== '_id_')
      .map(idx => ({
        name: idx.name || 'unnamed',
        columns: Object.keys(idx.key),
        unique: !!idx.unique,
        type: detectIndexType(idx),
      }));

    return { indexes, constraints: [], triggers: [], sequences: [] };
  }

  async getTableStatistics(name: string): Promise<TableStatistic[]> {
    const stats = await this.db!.command({ collStats: name }) as Document;

    const toNumber = (v: unknown): number | null => {
      if (v === null || v === undefined) return null;
      const n = typeof v === 'number' ? v : parseInt(String(v), 10);
      return Number.isFinite(n) ? n : null;
    };

    return [
      { key: 'row_count', label: 'Document count', value: toNumber(stats.count), unit: 'count' },
      { key: 'total_size', label: 'Total size', value: toNumber(stats.totalSize), unit: 'bytes' },
      { key: 'last_modified', label: 'Last modified', value: null, unit: 'date' },
      { key: 'storage_size', label: 'Storage size', value: toNumber(stats.storageSize), unit: 'bytes' },
      { key: 'avg_obj_size', label: 'Avg document size', value: toNumber(stats.avgObjSize), unit: 'bytes' },
      { key: 'index_count', label: 'Index count', value: toNumber(stats.nindexes), unit: 'count' },
      { key: 'index_size', label: 'Total index size', value: toNumber(stats.totalIndexSize), unit: 'bytes' },
    ];
  }

  private async sampleFields(collectionName: string): Promise<{ name: string; dataType: string; nullable: boolean }[]> {
    const docs = await this.db!.collection(collectionName)
      .find({}, { promoteValues: false })
      .limit(SAMPLE_SIZE)
      .toArray();

    if (docs.length === 0) return [{ name: '_id', dataType: 'ObjectId', nullable: false }];

    const fieldTypes = new Map<string, Set<string>>();
    const fieldPresence = new Map<string, number>();

    for (const doc of docs) {
      for (const [key, value] of Object.entries(doc)) {
        const bsonType = inferBsonType(value);
        if (!fieldTypes.has(key)) fieldTypes.set(key, new Set());
        fieldTypes.get(key)!.add(bsonType);
        fieldPresence.set(key, (fieldPresence.get(key) || 0) + 1);
      }
    }

    const fields: { name: string; dataType: string; nullable: boolean }[] = [];
    for (const [name, types] of fieldTypes) {
      const typesArr = Array.from(types).filter(t => t !== 'null');
      const dataType = typesArr.length === 0 ? 'null' : typesArr.length === 1 ? typesArr[0] : typesArr.join(' | ');
      const presence = fieldPresence.get(name) || 0;
      fields.push({
        name,
        dataType,
        nullable: presence < docs.length || types.has('null'),
      });
    }

    // Sort: _id first, then alphabetically
    fields.sort((a, b) => {
      if (a.name === '_id') return -1;
      if (b.name === '_id') return 1;
      return a.name.localeCompare(b.name);
    });

    return fields;
  }
}

function flattenDocument(doc: Document): Record<string, unknown> {
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(doc)) {
    const value = doc[key];
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)) {
      if (value.constructor?.name === 'ObjectId' || value._bsontype === 'ObjectId') {
        result[key] = String(value);
      } else if (value._bsontype === 'Decimal128' || value._bsontype === 'Long' || value._bsontype === 'Int32') {
        result[key] = value.toString();
      } else if (value instanceof Buffer || value._bsontype === 'Binary') {
        result[key] = `<Binary ${Buffer.isBuffer(value) ? value.length : value.length()} bytes>`;
      } else {
        result[key] = JSON.stringify(value);
      }
    } else if (Array.isArray(value)) {
      result[key] = JSON.stringify(value);
    } else if (value instanceof Date) {
      result[key] = value.toISOString();
    } else {
      result[key] = value;
    }
  }
  return result;
}

function inferBsonType(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return 'String';
  if (Array.isArray(value)) return 'Array';
  if (typeof value === 'object' && '_bsontype' in value) return String(value._bsontype);
  // The client promotes Int32, some Long values and Double to the same JS type.
  if (typeof value === 'number') return 'Number';
  if (typeof value === 'boolean') return 'Boolean';
  if (typeof value === 'object') {
    if (value instanceof Date) return 'Date';
    return 'Object';
  }
  return typeof value;
}

function inferColumns(rows: Record<string, unknown>[]): QueryColumn[] {
  if (rows.length === 0) return [];

  const colTypes = new Map<string, string>();

  for (const row of rows) {
    for (const key of Object.keys(row)) {
      const type = colTypes.get(key);
      if (!type || type === 'null') colTypes.set(key, inferBsonType(row[key]));
    }
  }

  return Array.from(colTypes, ([name, dataType]) => ({ name, dataType }));
}

function detectIndexType(idx: Document): string {
  const values = Object.values(idx.key as Record<string, unknown>);
  if (values.includes('text')) return 'text';
  if (values.includes('2dsphere')) return '2dsphere';
  if (values.includes('2d')) return '2d';
  if (values.includes('hashed')) return 'hashed';
  return 'btree';
}

function isDocument(value: unknown): value is Document {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

export function isMongoRead({ operation, args }: ParsedMongoCommand): boolean {
  if (operation === 'aggregate') {
    return Array.isArray(args[0]) && args[0].every(stage =>
      isDocument(stage) && !Object.hasOwn(stage, '$out') && !Object.hasOwn(stage, '$merge'));
  }
  return ['find', 'findOne', 'distinct', 'countDocuments', 'listDatabases'].includes(operation);
}

interface ParsedMongoCommand {
  collection: string;
  operation: string;
  args: unknown[];
}

export function parseMongoCommand(input: string): ParsedMongoCommand {
  const trimmed = input.trim().replace(/;$/, '').trim();
  if (!trimmed) throw new Error('Empty command');

  // db.collection.operation(...) or db.getCollection("name").operation(...)
  const match = trimmed.match(/^db\.(?:([a-zA-Z0-9_$.-]+)|getCollection\(\s*("(?:[^"\\]|\\.)+")\s*\))\.([a-zA-Z]+)\s*\(([\s\S]*)\)$/);
  if (!match) {
    // Shorthand: just a collection name -> find all
    if (/^[a-zA-Z0-9_$.-]+$/.test(trimmed)) {
      return { collection: trimmed, operation: 'find', args: [{}] };
    }
    throw new Error(
      'Invalid command format. Use db.<collection>.<operation>(<args>) or just <collection> to browse. ' +
      'Example: db.users.find({ age: { $gt: 25 } })',
    );
  }

  const [, plain, quoted, operation, rawArgs] = match;
  const collection = plain ?? JSON.parse(quoted);
  const args = rawArgs.trim();
  return { collection, operation, args: args ? parseArgs(args) : [] };
}

function parseArgs(argsStr: string): unknown[] {
  // Quote shell-style keys while leaving complete JSON string literals alone.
  const normalized = argsStr.replace(/"(?:[^"\\]|\\.)*"|([a-zA-Z_$][a-zA-Z0-9_$]*)\s*:/g,
    (text, key) => key ? '"' + key + '":' : text);
  try {
    return JSON.parse('[' + normalized + ']', (key, value) => {
      if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
        throw new Error('Use Extended JSON with a quoted $numberLong for large integers.');
      }
      if (key === '$numberLong' || key === '$numberInt') {
        const bits = key === '$numberLong' ? 64 : 32;
        if (typeof value !== 'string' || !/^-?\d+$/.test(value) || BigInt.asIntN(bits, BigInt(value)) !== BigInt(value)) {
          throw new Error('Invalid ' + key);
        }
      }
      return value;
    });
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error('Could not parse arguments. Use JSON, e.g. db.users.find({"name": "Alice"})');
  }
}
