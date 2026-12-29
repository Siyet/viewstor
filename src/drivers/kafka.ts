import { randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';
import type { Admin, Kafka as KafkaClient, KafkaConfig, KafkaMessage, SASLOptions } from 'kafkajs';
import { DatabaseDriver } from '../types/driver';
import { ConnectionConfig, isKafkaSaslMechanism } from '../types/connection';
import { QueryResult, QueryColumn, MAX_RESULT_ROWS } from '../types/query';
import { SchemaObject, TableInfo } from '../types/schema';

/**
 * Kafka driver — treats topics as "tables" under a single "cluster" keyspace.
 *
 * Schema shape:
 *   cluster (keyspace)
 *     topics (group)
 *       <topic> (topic)
 *         <partition N> (partition)
 *     consumer groups (group)
 *       <group-id> (consumer-group)
 *
 * Query language is a small command DSL — see parseKafkaCommand:
 *   LIST TOPICS
 *   LIST GROUPS
 *   DESCRIBE <topic> [CONFIG]
 *   CONSUME <topic> [from-beginning|latest] [LIMIT N]
 *   PRODUCE <topic> <key> <value...>
 *
 * Readonly connections reject PRODUCE.
 */
export class KafkaDriver implements DatabaseDriver {
  private client?: KafkaClient;
  private admin?: Admin;
  private readonlyMode = false;

  async connect(config: ConnectionConfig): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Kafka, logLevel }: typeof import('kafkajs') = require('kafkajs');
    const kafkaConfig: KafkaConfig = {
      clientId: 'viewstor',
      brokers: parseBrokerList(config.host, config.port),
      connectionTimeout: 10000,
      requestTimeout: 15000,
      retry: { retries: 1 },
      logLevel: logLevel.ERROR,
      logCreator: () => ({ namespace, log }) => console.error(`[Kafka ${namespace}] ${log.message}`),
      ssl: config.ssl || false,
    };
    if (config.username) {
      const mechanism = config.options?.saslMechanism ?? 'plain';
      if (!isKafkaSaslMechanism(mechanism)) {
        throw new Error('Unsupported Kafka SASL mechanism');
      }
      if (!config.password) throw new Error('Kafka SASL requires a password');
      kafkaConfig.sasl = { mechanism, username: config.username, password: config.password } as SASLOptions;
    }

    const client = new Kafka(kafkaConfig);
    const admin = client.admin();
    try {
      await admin.connect();
    } catch (err) {
      await admin.disconnect().catch(() => {});
      throw err;
    }
    this.client = client;
    this.admin = admin;
    this.readonlyMode = Boolean(config.readonly);
  }

  async disconnect(): Promise<void> {
    const admin = this.admin;
    this.admin = undefined;
    this.client = undefined;
    await admin?.disconnect();
  }

  async ping(): Promise<boolean> {
    if (!this.admin) return false;
    try {
      await this.admin.listTopics();
      return true;
    } catch {
      return false;
    }
  }

  private getConnection() {
    if (!this.client || !this.admin) throw new Error('Kafka connection is closed');
    return { client: this.client, admin: this.admin };
  }

  async execute(query: string): Promise<QueryResult> {
    const start = Date.now();
    try {
      const cmd = parseKafkaCommand(query);
      if (!cmd) {
        return { columns: [], rows: [], rowCount: 0, executionTimeMs: 0 };
      }

      const { client, admin } = this.getConnection();
      switch (cmd.kind) {
        case 'list-topics': {
          const topics = await admin.listTopics();
          const metadata = await admin.fetchTopicMetadata({ topics });
          const rows = metadata.topics.map((t: { name: string; partitions: unknown[] }) => ({
            topic: t.name,
            partitions: t.partitions.length,
          }));
          return {
            columns: [
              { name: 'topic', dataType: 'string' },
              { name: 'partitions', dataType: 'integer' },
            ],
            rows,
            rowCount: rows.length,
            executionTimeMs: Date.now() - start,
          };
        }
        case 'list-groups': {
          const res = await admin.listGroups();
          const rows = (res.groups || []).map((g: { groupId: string; protocolType: string }) => ({
            groupId: g.groupId,
            protocolType: g.protocolType,
          }));
          return {
            columns: [
              { name: 'groupId', dataType: 'string' },
              { name: 'protocolType', dataType: 'string' },
            ],
            rows,
            rowCount: rows.length,
            executionTimeMs: Date.now() - start,
          };
        }
        case 'describe-config': {
          const settings = await this.topicSettings(cmd.topic);
          return {
            columns: [
              { name: 'partitions', dataType: 'integer' },
              { name: 'retentionMs', dataType: 'bigint' },
              { name: 'cleanupPolicy', dataType: 'string' },
            ],
            rows: [settings],
            rowCount: 1,
            executionTimeMs: Date.now() - start,
          };
        }
        case 'describe': {
          const metadata = await admin.fetchTopicMetadata({ topics: [cmd.topic] });
          const topic = metadata.topics[0];
          if (!topic) {
            return { columns: [], rows: [], rowCount: 0, executionTimeMs: Date.now() - start, error: `Topic not found: ${cmd.topic}` };
          }
          const rows = topic.partitions.map((p: { partitionId: number; leader: number; replicas: number[]; isr: number[] }) => ({
            partition: p.partitionId,
            leader: p.leader,
            replicas: JSON.stringify(p.replicas),
            isr: JSON.stringify(p.isr),
          }));
          return {
            columns: [
              { name: 'partition', dataType: 'integer' },
              { name: 'leader', dataType: 'integer' },
              { name: 'replicas', dataType: 'string' },
              { name: 'isr', dataType: 'string' },
            ],
            rows,
            rowCount: rows.length,
            executionTimeMs: Date.now() - start,
          };
        }
        case 'consume': {
          const rows = await this.consumeMessages(cmd.topic, cmd.limit, cmd.fromBeginning);
          return {
            columns: CONSUME_COLUMNS,
            rows,
            rowCount: rows.length,
            executionTimeMs: Date.now() - start,
          };
        }
        case 'produce': {
          if (this.readonlyMode) {
            return {
              columns: [], rows: [], rowCount: 0,
              executionTimeMs: Date.now() - start,
              error: 'PRODUCE is not allowed on a read-only Kafka connection',
            };
          }
          const producer = client.producer({ allowAutoTopicCreation: false });
          try {
            await producer.connect();
            await producer.send({
              topic: cmd.topic,
              messages: [{ key: cmd.key ?? null, value: cmd.value }],
            });
          } finally {
            await producer.disconnect().catch(() => {});
          }
          return {
            columns: [{ name: 'result', dataType: 'string' }],
            rows: [{ result: `produced 1 message to ${cmd.topic}` }],
            rowCount: 1,
            executionTimeMs: Date.now() - start,
          };
        }
      }
    } catch (err) {
      return {
        columns: [], rows: [], rowCount: 0,
        executionTimeMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getSchema(): Promise<SchemaObject[]> {
    const { admin } = this.getConnection();
    const topics = await admin.listTopics();
    topics.sort();
    const metadata = await admin.fetchTopicMetadata({ topics });

    const topicNodes: SchemaObject[] = metadata.topics.map((t: { name: string; partitions: unknown[] }) => ({
      name: t.name,
      type: 'topic' as const,
      detail: `${t.partitions.length} partition${t.partitions.length === 1 ? '' : 's'}`,
      children: (t.partitions as { partitionId: number }[]).map(p => ({
        name: `partition ${p.partitionId}`,
        type: 'partition' as const,
      })),
    }));

    let groupNodes: SchemaObject[] = [];
    try {
      const listed = await admin.listGroups();
      groupNodes = (listed.groups || []).map((g: { groupId: string; protocolType: string }) => ({
        name: g.groupId,
        type: 'consumer-group' as const,
        detail: g.protocolType || undefined,
      }));
    } catch {
      // listGroups may fail on some broker configurations — treat as no groups
    }

    const cluster: SchemaObject = {
      name: 'cluster',
      type: 'keyspace',
      children: [
        { name: 'topics', type: 'group', children: topicNodes },
        { name: 'consumer groups', type: 'group', children: groupNodes },
      ],
    };
    return [cluster];
  }

  private async topicSettings(name: string) {
    const { admin } = this.getConnection();
    const { ConfigResourceTypes } = await import('kafkajs');
    const { topics } = await admin.fetchTopicMetadata({ topics: [name] });
    const topic = topics.find(t => t.name === name);
    if (!topic) throw new Error(`Topic not found: ${name}`);

    const { resources } = await admin.describeConfigs({
      resources: [{ type: ConfigResourceTypes.TOPIC, name, configNames: ['retention.ms', 'cleanup.policy'] }],
      includeSynonyms: false,
    }).catch(error => {
      // DESCRIBE_CONFIGS is a separate permission from topic metadata.
      if (error?.type === 'TOPIC_AUTHORIZATION_FAILED') return { resources: [] };
      throw error;
    });
    const entries = resources.find(r => r.resourceName === name)?.configEntries;
    const value = (key: string) => entries?.find(c => c.configName === key && !c.isSensitive)?.configValue ?? null;
    return {
      partitions: topic.partitions.length,
      retentionMs: value('retention.ms'),
      cleanupPolicy: value('cleanup.policy'),
    };
  }

  async getTableInfo(name: string, _schema?: string, options?: { columnsOnly?: boolean }): Promise<TableInfo> {
    // For a topic, expose synthetic "columns" that describe the message shape.
    // rowCount is intentionally omitted — a topic has no meaningful row count
    // (computing it would require summing latest-minus-earliest offsets per
    // partition) and returning partition count is misleading.
    return {
      name,
      kafka: options?.columnsOnly ? undefined : await this.topicSettings(name),
      columns: [
        { name: 'offset', dataType: 'bigint', nullable: false, isPrimaryKey: false },
        { name: 'partition', dataType: 'integer', nullable: false, isPrimaryKey: false },
        { name: 'key', dataType: 'string', nullable: true, isPrimaryKey: false },
        { name: 'value', dataType: 'string', nullable: true, isPrimaryKey: false },
        { name: 'timestamp', dataType: 'timestamp', nullable: true, isPrimaryKey: false },
        { name: 'headers', dataType: 'json', nullable: true, isPrimaryKey: false },
      ],
    };
  }

  async getTableData(name: string, _schema?: string, limit?: number): Promise<QueryResult> {
    const start = Date.now();
    const rows = await this.consumeMessages(name, limit ?? 100, true, true);
    return {
      columns: CONSUME_COLUMNS,
      rows,
      rowCount: rows.length,
      executionTimeMs: Date.now() - start,
      truncated: rows.length === MAX_RESULT_ROWS || undefined,
    };
  }

  private async consumeMessages(
    topic: string,
    limit: number,
    fromBeginning: boolean,
    recent = false,
  ): Promise<Record<string, unknown>[]> {
    const { client, admin } = this.getConnection();
    const requested = Number.isFinite(limit) ? Math.trunc(limit) : 100;
    const cap = Math.max(1, Math.min(requested, MAX_RESULT_ROWS));
    const windows = new Map<number, { first: bigint; end: bigint }>();

    if (recent) {
      for (const { partition, low, high } of await admin.fetchTopicOffsets(topic)) {
        const end = BigInt(high);
        const floor = BigInt(low);
        const start = end - BigInt(cap);
        if (end > floor) windows.set(partition, { first: start > floor ? start : floor, end });
      }
      if (windows.size === 0) return [];
    }

    const consumer = client.consumer({
      groupId: `viewstor-${randomUUID()}`,
      allowAutoTopicCreation: false,
      maxWaitTimeInMs: 300,
      sessionTimeout: 10000,
      rebalanceTimeout: 10000,
      retry: {
        retries: 5,
        initialRetryTime: 250,
        maxRetryTime: 1500,
        restartOnFailure: async () => false,
      },
    });
    const collected: Record<string, unknown>[] = [];
    let failure: Error | undefined;
    let complete!: () => void;
    const finished = new Promise<void>(resolve => { complete = resolve; });
    const offCrash = consumer.on(consumer.events.CRASH, event => {
      failure = event.payload.error;
      complete();
    });
    let timer: NodeJS.Timeout | undefined;

    try {
      await consumer.connect();
      await consumer.subscribe({ topics: [topic], fromBeginning });
      await consumer.run({
        autoCommit: false,
        eachMessage: async ({ topic, partition, message }) => {
          if (collected.length >= (recent ? MAX_RESULT_ROWS : cap)) return;
          if (recent) {
            const window = windows.get(partition);
            if (!window) return;
            const offset = BigInt(message.offset);
            if (offset < window.first) return;
            if (offset < window.end) {
              collected.push(kafkaRow(topic, partition, message));
              window.first = offset + 1n;
            }
            if (offset >= window.end - 1n) windows.delete(partition);
            if (!windows.size || collected.length === MAX_RESULT_ROWS) complete();
          } else {
            collected.push(kafkaRow(topic, partition, message));
            if (collected.length === cap) complete();
          }
        },
      });
      if (!failure) {
        for (const [partition, window] of windows) {
          consumer.seek({ topic, partition, offset: window.first.toString() });
        }
        timer = setTimeout(complete, 5000);
      }
      await finished;
      if (failure) throw failure;
      return collected;
    } finally {
      clearTimeout(timer);
      offCrash();
      await consumer.disconnect().catch(() => {});
    }
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function displayKafkaBytes(value: Buffer | null) {
  if (value === null) return null;
  try {
    return utf8.decode(value);
  } catch {
    return { encoding: 'base64', data: value.toString('base64') };
  }
}

function kafkaRow(topic: string, partition: number, message: KafkaMessage): Record<string, unknown> {
  const timestamp = new Date(Number(message.timestamp));
  return {
    offset: message.offset,
    partition,
    key: displayKafkaBytes(message.key),
    value: displayKafkaBytes(message.value),
    timestamp: Number.isFinite(timestamp.valueOf()) ? timestamp.toISOString() : message.timestamp,
    headers: message.headers ? JSON.stringify(normalizeHeaders(message.headers)) : null,
    topic,
  };
}

const CONSUME_COLUMNS: QueryColumn[] = [
  { name: 'offset', dataType: 'bigint' },
  { name: 'partition', dataType: 'integer' },
  { name: 'key', dataType: 'string' },
  { name: 'value', dataType: 'string' },
  { name: 'timestamp', dataType: 'timestamp' },
  { name: 'headers', dataType: 'json' },
];

export type KafkaCommand =
  | { kind: 'list-topics' }
  | { kind: 'list-groups' }
  | { kind: 'describe' | 'describe-config'; topic: string }
  | { kind: 'consume'; topic: string; limit: number; fromBeginning: boolean }
  | { kind: 'produce'; topic: string; key: string | null; value: string };

/**
 * Parse a Kafka command from the SQL editor. Returns null for empty input or
 * pure comments. Throws Error for syntactically bad commands.
 */
export function parseKafkaCommand(input: string): KafkaCommand | null {
  const tokens = tokenize(input);
  if (tokens.length === 0) return null;

  const verb = tokens[0].toUpperCase();

  if (verb === 'LIST') {
    const what = (tokens[1] || '').toUpperCase();
    if (tokens.length === 2 && what === 'TOPICS') return { kind: 'list-topics' };
    if ((tokens.length === 2 && (what === 'GROUPS' || what === 'CONSUMER' || what === 'CONSUMERS')) ||
        (tokens.length === 3 && what === 'CONSUMER' && tokens[2].toUpperCase() === 'GROUPS')) {
      return { kind: 'list-groups' };
    }
    throw new Error(`Unknown LIST target: ${tokens[1] || '(missing)'}`);
  }

  if (verb === 'DESCRIBE' || verb === 'DESC') {
    const topic = tokens[1];
    if (topic && tokens.length === 3 && tokens[2].toUpperCase() === 'CONFIG') return { kind: 'describe-config', topic };
    if (!topic || tokens.length !== 2) throw new Error('DESCRIBE requires a topic name');
    return { kind: 'describe', topic };
  }

  if (verb === 'CONSUME') {
    const topic = tokens[1];
    if (!topic) throw new Error('CONSUME requires a topic name');
    let limit: number | undefined;
    let fromBeginning: boolean | undefined;
    for (let i = 2; i < tokens.length; i++) {
      const tok = tokens[i].toLowerCase();
      if (tok === 'from-beginning' || tok === 'from_beginning' || tok === 'beginning' || tok === 'latest') {
        if (fromBeginning !== undefined) throw new Error('CONSUME accepts only one starting position');
        fromBeginning = tok !== 'latest';
      } else if (tok === 'limit' || /^\d+$/.test(tok)) {
        if (limit !== undefined) throw new Error('CONSUME accepts only one message limit');
        const count = tok === 'limit' ? tokens[++i] : tok;
        limit = /^\d+$/.test(count) ? Number(count) : NaN;
        if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('CONSUME requires a positive message limit');
      } else {
        throw new Error(`Unknown CONSUME option: ${tokens[i]}`);
      }
    }
    return { kind: 'consume', topic, limit: limit ?? 100, fromBeginning: fromBeginning ?? false };
  }

  if (verb === 'PRODUCE') {
    const topic = tokens[1];
    if (!topic) throw new Error('PRODUCE requires a topic name');
    if (tokens.length < 3) throw new Error('PRODUCE requires at least a value: PRODUCE <topic> [key] <value>');
    if (tokens.length === 3) {
      return { kind: 'produce', topic, key: null, value: tokens[2] };
    }
    const key = tokens[2];
    const value = tokens.slice(3).join(' ');
    return { kind: 'produce', topic, key, value };
  }

  throw new Error(`Unknown Kafka command: ${verb}`);
}

/** Split a broker-list string like "b1:9092, b2:9092" into kafkajs brokers[]. */
export function parseBrokerList(host: string | undefined, port: number | undefined): string[] {
  const raw = (host || 'localhost').trim();
  const defaultPort = port && port > 0 ? port : 9092;
  const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
  // Whitespace-only input leaves `parts` empty — fall back to localhost so we
  // give kafkajs a usable broker rather than an opaque "empty brokers" error.
  if (parts.length === 0) return [`localhost:${defaultPort}`];
  return parts.map(part => {
    const match = /^([^:\s]+)(?::([0-9]+))?$/.exec(part);
    if (!match) throw new Error('Use a hostname or IPv4 broker address with an optional port');
    const brokerPort = match[2] ? Number(match[2]) : defaultPort;
    if (!Number.isInteger(brokerPort) || brokerPort < 1 || brokerPort > 65535) {
      throw new Error('Kafka broker port must be between 1 and 65535');
    }
    return `${match[1]}:${brokerPort}`;
  });
}

function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let ended = false;
  let index = 0;
  while (index < input.length) {
    const char = input[index];
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    if (input.startsWith('--', index)) {
      const nextLine = input.indexOf('\n', index);
      if (nextLine < 0) break;
      index = nextLine + 1;
      continue;
    }
    if (char === ';') {
      ended = true;
      index++;
      continue;
    }
    if (ended) throw new Error('Run one Kafka command at a time');

    if (char === '"' || char === '\'') {
      const token = readQuoted(input, index);
      tokens.push(token.value);
      index = token.end;
    } else if (char === '{' || char === '[') {
      const end = readJsonEnd(input, index);
      const token = input.slice(index, end);
      JSON.parse(token);
      tokens.push(token);
      index = end;
    } else {
      let end = index + 1;
      while (end < input.length && !/[\s;]/.test(input[end])) end++;
      tokens.push(input.slice(index, end));
      index = end;
    }
  }
  return tokens;
}

function readQuoted(input: string, start: number): { value: string; end: number } {
  const quote = input[start];
  let value = '';
  for (let i = start + 1; i < input.length; i++) {
    const char = input[i];
    const next = input[i + 1];
    if (char === '\\' && (next === quote || next === '\\')) {
      value += next;
      i++;
    } else if (char === quote) {
      if (next !== quote) return { value, end: i + 1 };
      value += quote;
      i++;
    } else {
      value += char;
    }
  }
  throw new Error('Unterminated quoted Kafka argument');
}

function readJsonEnd(input: string, start: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < input.length; i++) {
    const char = input[i];
    if (quoted) {
      if (char === '\\') i++;
      else if (char === '"') quoted = false;
    } else if (char === '"') {
      quoted = true;
    } else if (char === '{' || char === '[') {
      depth++;
    } else if ((char === '}' || char === ']') && --depth === 0) {
      return i + 1;
    }
  }
  throw new Error('Unterminated JSON Kafka argument');
}

/** Normalize kafkajs message headers (Buffer values → strings) for JSON serialization. */
export function normalizeHeaders(headers: Record<string, unknown>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v == null) continue;
    if (Array.isArray(v)) {
      // kafkajs IHeaders values can be arrays (multi-valued headers).
      const mapped = v.map(normalizeHeaderValue).filter((x): x is string => x != null);
      if (mapped.length > 0) out[k] = mapped;
    } else {
      const mapped = normalizeHeaderValue(v);
      if (mapped != null) out[k] = mapped;
    }
  }
  return out;
}

function normalizeHeaderValue(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  if (v instanceof Uint8Array) return Buffer.from(v).toString('utf8');
  return String(v);
}
