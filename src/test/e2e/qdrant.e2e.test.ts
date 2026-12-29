import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { QdrantClient } from '@qdrant/js-client-rest';
import { QdrantDriver } from '../../drivers/qdrant';
import type { ConnectionConfig } from '../../types/connection';

describe('Qdrant collections', () => {
  const driver = new QdrantDriver();
  let container: StartedTestContainer;
  let config: ConnectionConfig;
  let client: QdrantClient;
  beforeAll(async () => {
    container = await new GenericContainer('qdrant/qdrant:v1.14.1').withExposedPorts(6333)
      .withWaitStrategy(Wait.forHttp('/readyz', 6333)).start();
    config = { id: 'q', name: 'q', type: 'qdrant', host: container.getHost(), port: container.getMappedPort(6333) };
    client = new QdrantClient({ host: config.host, port: config.port, checkCompatibility: false });
    await client.createCollection('docs', { vectors: { size: 2, distance: 'Dot' } });
    await client.upsert('docs', { wait: true, points: Array.from({ length: 1007 }, (_, i) => ({
      id: 101 + 7 * i, vector: [1, 0], payload: { id: 'text', score: 'value' },
    })) });
    await driver.connect(config);
  });
  afterAll(async () => {
    await driver.disconnect();
    await container?.stop();
  });

  it('pages by row count, exposes scroll cursors and exports beyond one SDK batch', async () => {
    expect((await driver.getTableData('docs', undefined, 2, 2)).rows.map(r => r.id)).toEqual([115, 122]);
    expect((await driver.getTableData('docs', undefined, 100000)).rows).toHaveLength(1007);
    const first = await driver.execute('SCROLL docs limit=1');
    expect(first.rows[0]).toMatchObject({ id: 101, 'payload.id': 'text', next_page_offset: 108 });
    const second = await driver.execute('SCROLL docs limit=1 offset=108');
    expect(second.rows[0].id).toBe(108);
    const search = await driver.execute('SEARCH docs vector=[1,0] limit=1');
    expect(search.rows[0]).toMatchObject({ score: 1, 'payload.score': 'value' });
  });

  it('waits for writes, rejects malformed changes and preserves read-only data', async () => {
    const id = 'cf98b720-6f00-49f2-8d95-d7678d463adb';
    expect((await driver.execute('UPSERT docs id=' + id + ' vector=[0,1] title="true"')).error).toBeUndefined();
    expect((await driver.execute('UPSERT docs id=' + id + ' vector=[1,0] bad')).error).toBeTruthy();
    expect((await client.retrieve('docs', { ids: [id], with_payload: true }))[0].payload).toEqual({ title: 'true' });
    const reader = new QdrantDriver();
    await reader.connect({ ...config, readonly: true });
    try {
      expect((await reader.execute('DELETE docs ' + id)).error).toMatch(/read-only/i);
      expect((await reader.execute('UPSERT docs id=101 vector=[0,1]')).error).toMatch(/read-only/i);
      expect((await client.retrieve('docs', { ids: [id] }))).toHaveLength(1);
    } finally {
      await reader.disconnect();
    }
    expect((await driver.execute('DELETE docs ' + id)).error).toBeUndefined();
    expect(await client.retrieve('docs', { ids: [id] })).toHaveLength(0);
  });

  it('never rounds point IDs to an adjacent ID', async () => {
    expect((await driver.execute('UPSERT docs id=1 vector=[0,1] n=[9007199254740993]')).error).toBeTruthy();
    const url = 'http://' + config.host + ':' + config.port + '/collections/docs/points';
    const response = await fetch(url + '?wait=true', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: '{"points":[{"id":9007199254740992,"vector":[0,1]}]}',
    });
    expect(response.ok).toBe(true);
    expect((await driver.execute('SCROLL docs offset=9007199254740992')).rows[0].id).toBe('9007199254740992');
    expect((await driver.execute('DELETE docs 9007199254740993')).error).toBeTruthy();
    expect((await driver.execute('UPSERT docs id=9007199254740993 vector=[0,1]')).error).toBeTruthy();
    expect((await fetch(url + '/9007199254740992')).ok).toBe(true);
  });
});
