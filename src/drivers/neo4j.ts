import type { Driver, Session, Record as Neo4jRecord } from 'neo4j-driver';
import { DatabaseDriver, CompletionItem } from '../types/driver';
import { ConnectionConfig } from '../types/connection';
import { QueryResult, SortColumn, MAX_RESULT_ROWS } from '../types/query';
import { SchemaObject, TableInfo, ColumnInfo, TableObjects, IndexInfo, ConstraintInfo } from '../types/schema';
import { wrapError } from '../utils/errors';

// Keep the Bolt client out of extension and MCP startup for other engines.
type Neo4j = typeof import('neo4j-driver');
let client: Neo4j | undefined;
function sdk(): Neo4j {
  return client ??= require('neo4j-driver');
}

export class Neo4jDriver implements DatabaseDriver {
  private driver: Driver | undefined;
  private database: string | undefined;
  private readonly active = new Set<Session>();
  private readonlyMode = false;

  async connect(config: ConnectionConfig): Promise<void> {
    if (config.proxy) throw new Error('Neo4j connections do not support a proxy.');
    const protocol = config.options?.protocol === 'neo4j' ? 'neo4j' : 'bolt';
    const scheme = config.ssl ? protocol + '+s' : protocol;
    const auth = config.options?.authType;
    const password = config.password || '';
    const neo4j = sdk();
    const token = auth === 'bearer' ? neo4j.auth.bearer(password)
      : auth === 'kerberos' ? neo4j.auth.kerberos(password)
        : config.username ? neo4j.auth.basic(config.username, password) : undefined;
    const driver = neo4j.driver(`${scheme}://${config.host}:${config.port}`, token, {
      connectionTimeout: 10000, connectionAcquisitionTimeout: 10000,
    });
    try {
      await checkDatabase(driver, config.database);
      this.database = config.database;
      this.readonlyMode = !!config.readonly;
      this.driver = driver;
    } catch (error) {
      await driver.close();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    const driver = this.driver;
    this.driver = undefined;
    await driver?.close();
  }

  async cancelQuery(): Promise<void> {
    await Array.from(this.active).at(-1)?.close();
  }

  async ping(): Promise<boolean> {
    try {
      await checkDatabase(this.driver!, this.database);
      return true;
    } catch {
      return false;
    }
  }

  async execute(query: string, readOnly = false): Promise<QueryResult> {
    return this.run(query, readOnly);
  }

  private async run(query: string, readOnly: boolean, pageSize?: number): Promise<QueryResult> {
    const start = Date.now();
    const session = this.openSession();
    this.active.add(session);
    try {
      if (this.readonlyMode || readOnly) {
        const plan = await session.run('EXPLAIN ' + query);
        if (plan.summary.queryType !== 'r') throw new Error('Neo4j connection is read-only.');
      }
      const result = session.run(query);
      // Generated page queries already limit the server response to one extra record.
      let records: Neo4jRecord[];
      if (pageSize !== undefined) {
        records = (await result).records;
      } else {
        records = [];
        for await (const record of result) {
          records.push(record);
          if (records.length > MAX_RESULT_ROWS) break;
        }
      }
      const limit = pageSize ?? MAX_RESULT_ROWS;
      const truncated = records.length > limit;
      if (truncated) records.length = limit;
      const executionTimeMs = Date.now() - start;
      if (!records.length) {
        const counters = (await result.summary()).counters.updates();
        const changes = Object.values(counters).reduce((a: number, b) => a + Number(b), 0);
        if (changes) {
          return {
            columns: [{ name: 'status', dataType: 'string' }],
            rows: [{ status: formatCounters(counters) }],
            rowCount: 1, executionTimeMs,
          };
        }
      }
      const rows = records.map(recordToRow);
      const types = new Map<string, string>();
      for (const row of rows) {
        for (const name of Object.keys(row)) {
          if (!types.has(name) || types.get(name) === 'Null') types.set(name, neo4jTypeOf(row[name]));
        }
      }
      const columns = Array.from(types, ([name, dataType]) => ({ name, dataType }));
      return { columns, rows, rowCount: rows.length, executionTimeMs, truncated };
    } catch (err) {
      return { columns: [], rows: [], rowCount: 0, executionTimeMs: Date.now() - start, error: wrapError(err) };
    } finally {
      this.active.delete(session);
      await session.close();
    }
  }

  async getSchema(): Promise<SchemaObject[]> {
    const session = this.openSession();
    try {
      const labelsRes = await session.run('CALL db.labels() YIELD label RETURN label ORDER BY label');
      const labels = labelsRes.records.map(r => String(r.get('label')));

      const relTypesRes = await session.run('CALL db.relationshipTypes() YIELD relationshipType RETURN relationshipType ORDER BY relationshipType');
      const relTypes = relTypesRes.records.map(r => String(r.get('relationshipType')));

      const propsMap = new Map<string, Map<string, SchemaObject>>();
      const props = await session.run(
        'CALL db.schema.nodeTypeProperties() YIELD nodeLabels, propertyName, propertyTypes ' +
        'WHERE propertyName IS NOT NULL RETURN nodeLabels, propertyName, propertyTypes',
      );
      for (const rec of props.records) {
        for (const label of rec.get('nodeLabels') as string[]) {
          const name = String(rec.get('propertyName'));
          if (!propsMap.has(label)) propsMap.set(label, new Map());
          propsMap.get(label)!.set(name, { name, type: 'column', detail: rec.get('propertyTypes')?.join(' | ') });
        }
      }

      const labelNodes: SchemaObject[] = labels.map(label => ({
        name: label,
        type: 'table' as const,
        schema: 'Node Labels',
        children: Array.from(propsMap.get(label)?.values() ?? []),
      }));

      const relTypeNodes: SchemaObject[] = relTypes.map(rt => ({
        name: rt,
        type: 'table' as const,
        detail: 'relationship',
        schema: 'Relationship Types',
        children: [],
      }));

      const schema: SchemaObject[] = [];

      if (labelNodes.length > 0) {
        schema.push({
          name: 'Node Labels',
          type: 'schema',
          children: labelNodes,
        });
      }

      if (relTypeNodes.length > 0) {
        schema.push({
          name: 'Relationship Types',
          type: 'schema',
          children: relTypeNodes,
        });
      }

      return schema;
    } finally {
      await session.close();
    }
  }

  async getTableInfo(name: string, schema?: string): Promise<TableInfo> {
    const session = this.openSession();
    try {
      const relationship = schema === 'Relationship Types';
      const metadata = relationship
        ? 'CALL db.schema.relTypeProperties() YIELD relType, propertyName, propertyTypes WHERE relType = $name'
        : 'CALL db.schema.nodeTypeProperties() YIELD nodeLabels, propertyName, propertyTypes WHERE $name IN nodeLabels';
      const result = await session.run(metadata +
        ' AND propertyName IS NOT NULL UNWIND propertyTypes AS t RETURN propertyName, collect(DISTINCT t) AS types',
      { name: relationship ? ':`' + escapeCypherLabel(name) + '`' : name });
      const columns: ColumnInfo[] = result.records.map(r => ({
        name: r.get('propertyName'), dataType: r.get('types').join(' | '), nullable: true, isPrimaryKey: false,
      }));
      return { name, schema, columns };
    } finally {
      await session.close();
    }
  }

  async getTableData(name: string, schema?: string, limit = MAX_RESULT_ROWS, offset = 0, orderBy?: SortColumn[]): Promise<QueryResult> {
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('Invalid graph page');
    }
    const order = (orderBy ?? []).map(s => `n.\`${escapeCypherLabel(s.column)}\` ${s.direction === 'desc' ? 'DESC' : 'ASC'}`);
    order.push('elementId(n)');
    const query = `${matchEntity(name, schema)} RETURN n ORDER BY ${order.join(', ')} SKIP ${offset} LIMIT ${limit + 1}`;
    const result = await this.run(query, false, limit);
    result.query = query;
    return result;
  }

  async getEstimatedRowCount(name: string, schema?: string): Promise<number> {
    const session = this.openSession();
    try {
      const res = await session.run(matchEntity(name, schema) + ' RETURN count(n) AS cnt');
      return toJsNumber(res.records[0]?.get('cnt'));
    } finally {
      await session.close();
    }
  }

  async getTableRowCount(name: string, schema?: string): Promise<number> {
    return this.getEstimatedRowCount(name, schema);
  }

  async getDDL(name: string, type: string, schema?: string): Promise<string> {
    const session = this.openSession();
    try {
      const statements = new Set<string>();
      const entity = schema === 'Relationship Types' ? 'RELATIONSHIP' : 'NODE';
      for (const source of ['INDEXES', 'CONSTRAINTS']) {
        if (type === 'index' && source !== 'INDEXES') continue;
        if (type === 'constraint' && source !== 'CONSTRAINTS') continue;
        const where = type === 'index' || type === 'constraint'
          ? 'name = $name' : 'entityType = $entity AND $name IN labelsOrTypes';
        const result = await session.run('SHOW ' + source +
          ' YIELD name, entityType, labelsOrTypes, createStatement WHERE ' + where + ' RETURN createStatement',
        { name, entity });
        for (const row of result.records) {
          if (row.get('createStatement')) statements.add(row.get('createStatement'));
        }
      }
      return [...statements].join(';\n') || '// No indexes or constraints';
    } finally {
      await session.close();
    }
  }

  async getTableObjects(name: string, schema?: string): Promise<TableObjects> {
    const session = this.openSession();
    try {
      const params = { name, entity: schema === 'Relationship Types' ? 'RELATIONSHIP' : 'NODE' };
      const filter = ' WHERE entityType = $entity AND $name IN labelsOrTypes RETURN *';
      const fields = ' YIELD name, type, labelsOrTypes, properties, entityType';
      const idx = await session.run('SHOW INDEXES' + fields + ', owningConstraint' + filter, params);
      const indexes: IndexInfo[] = idx.records.map(r => ({
        name: r.get('name'), columns: r.get('properties') ?? [],
        unique: r.get('owningConstraint') != null, type: r.get('type'),
      }));
      const cons = await session.run('SHOW CONSTRAINTS' + fields + filter, params);
      const constraints: ConstraintInfo[] = cons.records.map(r => ({
        name: r.get('name'), columns: r.get('properties') ?? [],
        type: r.get('type').includes('KEY') ? 'PRIMARY KEY' : r.get('type').includes('UNIQUE') ? 'UNIQUE' : 'CHECK',
      }));
      return { indexes, constraints, triggers: [], sequences: [] };
    } finally {
      await session.close();
    }
  }

  async getCompletions(): Promise<CompletionItem[]> {
    const items: CompletionItem[] = [];
    for (const group of await this.getSchema()) {
      for (const table of group.children ?? []) {
        items.push({ label: table.name, kind: 'table', detail: table.detail });
        for (const column of table.children ?? []) {
          items.push({ label: column.name, kind: 'column', detail: column.detail, parent: table.name });
        }
      }
    }
    return items;
  }

  private openSession(): Session {
    return this.driver!.session({
      database: this.database,
      defaultAccessMode: this.readonlyMode ? sdk().session.READ : sdk().session.WRITE,
    });
  }
}

async function checkDatabase(driver: Driver, database?: string): Promise<void> {
  const session = driver.session({ database, defaultAccessMode: sdk().session.READ });
  try {
    await session.run('RETURN 1');
  } finally {
    await session.close();
  }
}

function matchEntity(name: string, schema?: string): string {
  const entity = 'n:`' + escapeCypherLabel(name) + '`';
  return schema === 'Relationship Types' ? 'MATCH ()-[' + entity + ']->()' : 'MATCH (' + entity + ')';
}

export function escapeCypherLabel(name: string): string {
  return name.replace(/`/g, '``');
}

export function toJsNumber(value: unknown): number {
  if (value instanceof sdk().Integer) return value.toNumber();
  if (typeof value === 'bigint') return Number(value);
  return typeof value === 'number' ? value : parseInt(String(value), 10) || 0;
}

export function toJsValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
  if (typeof value !== 'object') return value;
  const neo4j = sdk();
  if (value instanceof neo4j.Integer) return value.inSafeRange() ? value.toNumber() : value.toString();
  if (neo4j.isPoint(value)) {
    const p = value as { x: number; y: number; z?: number };
    return p.z !== undefined ? `POINT(${p.x} ${p.y} ${p.z})` : `POINT(${p.x} ${p.y})`;
  }
  if (neo4j.isDate(value) || neo4j.isDateTime(value) || neo4j.isLocalDateTime(value) ||
      neo4j.isTime(value) || neo4j.isLocalTime(value) || neo4j.isDuration(value)) {
    return value.toString();
  }
  if (Array.isArray(value)) return value.map(toJsValue);
  if (neo4j.isNode(value) || neo4j.isRelationship(value)) return toJsValue(value.properties);
  if (neo4j.isPath(value)) {
    if (!value.segments.length) return { elementId: value.start.elementId, properties: toJsValue(value.start) };
    return value.segments.map(s => ({
      from: s.start.elementId, to: s.end.elementId, type: s.relationship.type, properties: toJsValue(s.relationship),
    }));
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJsValue(v)]));
}

function recordToRow(record: Neo4jRecord): Record<string, unknown> {
  if (record.keys.length === 1) {
    const neo4j = sdk();
    const value = record.get(0);
    if (neo4j.isNode(value) || neo4j.isRelationship(value)) {
      const row = toJsValue(value) as Record<string, unknown>;
      return Object.keys(row).length ? row : { elementId: value.elementId };
    }
  }
  return Object.fromEntries(record.keys.map(k => [String(k), toJsValue(record.get(k))]));
}

export function neo4jTypeOf(value: unknown): string {
  if (value === null || value === undefined) return 'Null';
  const neo4j = sdk();
  if (value instanceof neo4j.Integer) return 'Integer';
  if (typeof value === 'number') return Number.isInteger(value) ? 'Integer' : 'Float';
  if (typeof value === 'string') return 'String';
  if (typeof value === 'boolean') return 'Boolean';
  if (typeof value === 'bigint') return 'Integer';
  if (Array.isArray(value)) return 'List';
  if (neo4j.isPoint(value)) return 'Point';
  if (neo4j.isDate(value)) return 'Date';
  if (neo4j.isDateTime(value)) return 'DateTime';
  if (neo4j.isLocalDateTime(value)) return 'LocalDateTime';
  if (neo4j.isTime(value)) return 'Time';
  if (neo4j.isLocalTime(value)) return 'LocalTime';
  if (neo4j.isDuration(value)) return 'Duration';
  if (neo4j.isNode(value)) return 'Node';
  if (neo4j.isRelationship(value)) return 'Relationship';
  return 'Object';
}

export function formatCounters(counters: Record<string, number>): string {
  return Object.entries(counters)
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ');
}
