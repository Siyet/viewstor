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

  it('filters before paging and preserves payload types on a read-only connection', async () => {
    await client.createCollection('articles', { vectors: { size: 2, distance: 'Dot' } });
    const article = { author: { name: 'A B' }, id: '42', published: true, rank: -2 };
    await client.upsert('articles', { wait: true, points: [
      { id: 1, vector: [1, 0], payload: { ...article, id: 42 } },
      { id: 2, vector: [1, 0], payload: article },
      { id: 3, vector: [1, 0], payload: { ...article, published: 'true' } },
      { id: 4, vector: [1, 0], payload: { ...article, rank: 2 } },
      { id: 5, vector: [1, 0], payload: { ...article, author: { name: 'B' } } },
      { id: 6, vector: [0, 1], payload: article },
    ] });
    const reader = new QdrantDriver();
    await reader.connect({ ...config, readonly: true });
    try {
      const query = 'FILTER articles payload.author.name="A B" payload.id="42" payload.published=true payload.rank=-2 limit=1';
      const first = await reader.execute(query);
      expect(first.error).toBeUndefined();
      expect(first.rows).toHaveLength(1);
      expect(first.rows[0]).toMatchObject({ id: 2, 'payload.id': '42', next_page_offset: 6 });
      const second = await reader.execute(query + ' with_vector=true offset=' + first.rows[0].next_page_offset);
      expect(second.rows).toHaveLength(1);
      expect(second.rows[0]).toMatchObject({ id: 6, vector: '[0, 1]' });
      expect(second.rows[0]).not.toHaveProperty('next_page_offset');
      const empty = await reader.execute('FILTER articles payload.rank=10');
      expect(empty.error).toBeUndefined();
      expect(empty.rows).toEqual([]);
    } finally {
      await reader.disconnect();
    }
  });

  it('stores and filters payload strings containing escaped quotes', async () => {
    await client.createCollection('books', { vectors: { size: 2, distance: 'Dot' } });
    await client.upsert('books', { wait: true, points: [
      { id: 1, vector: [1, 0], payload: { title: 'Ada West \\ team' } },
    ] });
    const title = 'Ada "West" \\ team';
    const value = JSON.stringify(title);
    const saved = await driver.execute(`UPSERT books id=42 vector=[1,0] title=${value} active=true`);
    expect(saved.error).toBeUndefined();
    const match = await driver.execute(`FILTER books payload.title=${value} limit=1`);
    expect(match.error).toBeUndefined();
    expect(match.rows).toMatchObject([{ id: 42, title, active: true }]);

    const malformed = String.raw`UPSERT books id=42 vector=[0,1] title="unfinished\"`;
    expect((await driver.execute(malformed)).error).toBeTruthy();
    const points = await client.retrieve('books', { ids: [42], with_payload: true, with_vector: true });
    expect(points[0].payload).toEqual({ title, active: true });
    expect(points[0].vector).toEqual([1, 0]);
  });

  it('stores nested JSON and leaves the point unchanged after malformed input', async () => {
    await client.createCollection('posts', { vectors: { size: 2, distance: 'Dot' } });
    const author = { name: 'Ada "West"', profile: { active: true } };
    const tags = [['a] b', 'c'], { rank: 2 }];
    const saved = await driver.execute(`UPSERT posts id=7 vector=[1,0] author=${JSON.stringify(author)} tags=${JSON.stringify(tags)} published=true`);
    expect(saved.error).toBeUndefined();
    for (const value of ['{"name": "Ada"', '{"a": [1,]}', '[{"x": 9007199254740993}]', '{"a":1]']) {
      expect((await driver.execute('UPSERT posts id=7 vector=[0,1] author=' + value)).error).toBeTruthy();
    }
    const [point] = await client.retrieve('posts', { ids: [7], with_payload: true, with_vector: true });
    expect(point.payload).toEqual({ author, tags, published: true });
    expect(point.vector).toEqual([1, 0]);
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
