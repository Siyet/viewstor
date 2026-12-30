import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Kafka, logLevel } from 'kafkajs';
import { KafkaDriver } from '../../drivers/kafka';
import type { ConnectionConfig } from '../../types/connection';
import { startTestStack, stopTestStack, type TestStack } from '../shared/containers';

describe('Kafka driver E2E', () => {
  let stack: TestStack | undefined;
  let kafka: Kafka;
  let driver: KafkaDriver;
  let config: ConnectionConfig;

  beforeAll(async () => {
    stack = await startTestStack({ pg: false, ch: false, redis: false, kafka: true });
    const brokers = stack.kafka!.brokers;
    kafka = new Kafka({ brokers, logLevel: logLevel.NOTHING });
    const admin = kafka.admin();
    try {
      await admin.connect();
      await admin.createTopics({
        waitForLeaders: true,
        topics: [
          { topic: 'viewstor_history', numPartitions: 2 },
          { topic: 'viewstor_produce', numPartitions: 1 },
          {
            topic: 'viewstor_settings', numPartitions: 3,
            configEntries: [{ name: 'retention.ms', value: '-1' }, { name: 'cleanup.policy', value: 'compact' }],
          },
        ],
      });
    } finally {
      await admin.disconnect();
    }
    config = { id: 'kafka-e2e', name: 'Kafka E2E', type: 'kafka', host: brokers.join(','), port: 9092 };
    driver = new KafkaDriver();
    await driver.connect(config);
  });

  afterAll(async () => {
    await driver?.disconnect();
    await stopTestStack(stack);
  });

  it('reads topic settings separately from partition details and message columns', async () => {
    const { formatTableInfo } = await import('../../mcp/mcpFormatters');
    const settings = { partitions: 3, retentionMs: '-1', cleanupPolicy: 'compact' };
    const info = await driver.getTableInfo('viewstor_settings');
    expect(info.rowCount).toBeUndefined();
    expect(formatTableInfo(info).kafka).toEqual(settings);
    const preview = await driver.getTableInfo('viewstor_settings', undefined, { columnsOnly: true });
    expect(preview.columns).toEqual(info.columns);
    expect(preview.kafka).toBeUndefined();
    const partitions = await driver.execute('DESCRIBE viewstor_settings');
    expect(partitions.rows.map(row => row.partition).sort()).toEqual([0, 1, 2]);
    expect((await driver.execute('DESCRIBE viewstor_settings CONFIG')).rows).toEqual([settings]);
  });

  it('keeps partitions when config access is denied and surfaces other broker failures', async () => {
    const describe = vi.spyOn(driver['admin']!, 'describeConfigs');
    try {
      describe.mockRejectedValueOnce(Object.assign(new Error('Denied'), { type: 'TOPIC_AUTHORIZATION_FAILED' }));
      const info = await driver.getTableInfo('viewstor_settings');
      expect(info.kafka).toEqual({ partitions: 3, retentionMs: null, cleanupPolicy: null });

      describe.mockRejectedValue(new Error('Broker offline'));
      await driver.getTableInfo('viewstor_settings', undefined, { columnsOnly: true });
      expect((await driver.execute('DESCRIBE viewstor_settings')).rowCount).toBe(3);
      expect(describe).toHaveBeenCalledTimes(1);
      expect((await driver.execute('DESCRIBE viewstor_settings CONFIG')).error).toBe('Broker offline');
    } finally {
      describe.mockRestore();
    }
  });

  it('browses recent persisted offsets in every partition after the producer stops', async () => {
    const producer = kafka.producer();
    try {
      await producer.connect();
      await producer.send({
        topic: 'viewstor_history',
        messages: [
          { partition: 0, value: 'p0-oldest' },
          { partition: 0, value: 'p0-previous' },
          { partition: 0, value: Buffer.from([0, 128, 255]) },
          { partition: 1, value: 'p1-latest' },
        ],
      });
    } finally {
      await producer.disconnect();
    }

    const snapshot = await driver.getTableData('viewstor_history', undefined, 2);
    expect(snapshot.error).toBeUndefined();
    expect(snapshot.rows).toHaveLength(3);
    expect(snapshot.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ partition: 0, offset: '1', value: 'p0-previous' }),
      expect.objectContaining({ partition: 0, offset: '2', value: { encoding: 'base64', data: 'AID/' } }),
      expect.objectContaining({ partition: 1, offset: '0', value: 'p1-latest' }),
    ]));
    const limited = await driver.execute('CONSUME viewstor_history FROM-BEGINNING LIMIT 1');
    expect(limited.error).toBeUndefined();
    expect(limited.rows).toHaveLength(1);
    expect(limited.rows[0].offset).toBe('0');
    const metadata = await driver.getTableInfo('viewstor_history');
    expect(metadata.columns.every(column => !column.isPrimaryKey)).toBe(true);
  });

  it('preserves JSON, quoted semicolons and empty keyed values on the broker', async () => {
    const body = '{"label":"summer; -- notes","count":1}';
    const first = await driver.execute(`PRODUCE viewstor_produce ${body};`);
    expect(first.error).toBeUndefined();
    const second = await driver.execute('PRODUCE viewstor_produce empty-key "";');
    expect(second.error).toBeUndefined();
    const third = await driver.execute('PRODUCE viewstor_produce "summary -- Q4; final";');
    expect(third.error).toBeUndefined();

    const consumer = kafka.consumer({ groupId: 'viewstor-reference-readback', allowAutoTopicCreation: false });
    try {
      await consumer.connect();
      await consumer.subscribe({ topics: ['viewstor_produce'], fromBeginning: true });
      const actual: Array<{ key: Buffer | null; value: Buffer | null }> = [];
      let finish!: () => void;
      const received = new Promise<void>(resolve => { finish = resolve; });
      const timer = setTimeout(finish, 10000);
      try {
        await consumer.run({
          autoCommit: false,
          eachMessage: async ({ message }) => {
            actual.push({ key: message.key, value: message.value });
            if (actual.length === 3) finish();
          },
        });
        await received;
      } finally {
        clearTimeout(timer);
      }
      expect(actual).toEqual([
        { key: null, value: Buffer.from(body) },
        { key: Buffer.from('empty-key'), value: Buffer.alloc(0) },
        { key: null, value: Buffer.from('summary -- Q4; final') },
      ]);
    } finally {
      await consumer.disconnect();
    }
  });

  it('lists topics through standalone MCP on a read-only Kafka connection', async () => {
    const readonlyConfig = { ...config, readonly: true };
    const readonly = new KafkaDriver();
    await readonly.connect(readonlyConfig);
    try {
      const { handleBuildChart, handleExecuteQuery } = await import('../../mcp-server/queryExecutor');
      const store = {
        get: () => readonlyConfig,
        getDriver: () => readonly,
        getAnonymizationPolicy: () => ({ mode: 'off', strategy: 'hash' }),
      } as unknown as import('../../mcp-server/connectionStore').ConnectionStore;
      const result = await handleExecuteQuery(store, { connectionId: readonlyConfig.id, query: 'LIST TOPICS' });
      expect('isError' in result).toBe(false);
      const payload = JSON.parse(result.content[0].text);
      expect(payload.rows).toContainEqual({ topic: 'viewstor_history', partitions: 2 });
      const chart = await handleBuildChart(store, {
        connectionId: readonlyConfig.id,
        query: 'LIST TOPICS',
        tableName: 'viewstor_history',
        xColumn: 'topic',
        yColumns: ['partitions'],
        aggregation: 'sum',
      });
      expect('isError' in chart).toBe(false);
      expect(JSON.parse(chart.content[0].text).sql).toBe('LIST TOPICS');
    } finally {
      await readonly.disconnect();
    }
  });
});
