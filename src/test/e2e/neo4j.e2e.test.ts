import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { Neo4jDriver } from '../../drivers/neo4j';
import type { ConnectionConfig } from '../../types/connection';

describe('Neo4j graph', () => {
  let container: StartedTestContainer;
  const driver = new Neo4jDriver();
  const reader = new Neo4jDriver();
  beforeAll(async () => {
    container = await new GenericContainer('neo4j:5-community')
      .withEnvironment({ NEO4J_AUTH: 'neo4j/test-fixture-password' })
      .withExposedPorts(7687).withWaitStrategy(Wait.forLogMessage(/Started\./)).start();
    const config: ConnectionConfig = { id: 'graph', type: 'neo4j', name: 'graph',
      host: container.getHost(), port: container.getMappedPort(7687), database: 'neo4j',
      username: 'neo4j', password: 'test-fixture-password' };
    const missing = new Neo4jDriver();
    await expect(missing.connect({ ...config, database: 'missing' })).rejects.toThrow();
    await driver.connect(config);
    await reader.connect({ ...config, readonly: true });
    const seed = await driver.execute('CREATE (a:Person:Author {name:\'A\'})-[:KNOWS {since:2020}]->(b:Person {name:\'B\'})');
    expect(seed.error).toBeUndefined();
  }, 120000);
  afterAll(async () => {
    await Promise.all([reader.disconnect(), driver.disconnect()]);
    await container?.stop();
  });

  it('handles multiple labels and browses relationships separately', async () => {
    const groups = await driver.getSchema();
    const author = groups.flatMap(g => g.children ?? []).find(n => n.name === 'Author');
    expect(author?.children?.map(c => c.name)).toContain('name');
    const rel = groups.flatMap(g => g.children ?? []).find(n => n.name === 'KNOWS');
    expect((await driver.getTableData('KNOWS', rel?.schema)).rows).toEqual([{ since: 2020 }]);
    expect(await driver.getTableRowCount('KNOWS', rel?.schema)).toBe(1);
  });

  it('uses the extra record only to signal another page', async () => {
    const sort = [{ column: 'name', direction: 'asc' as const }];
    const first = await reader.getTableData('Person', undefined, 1, 0, sort);
    expect(first.rows).toEqual([{ name: 'A' }]);
    expect(first.truncated).toBe(true);
    const last = await reader.getTableData('Person', undefined, 1, 1, sort);
    expect(last.rows).toEqual([{ name: 'B' }]);
    expect(last.truncated).toBe(false);
    const empty = await reader.getTableData('Person', undefined, 1, 2, sort);
    expect(empty.error).toBeUndefined();
    expect(empty.rows).toEqual([]);
    expect(empty.truncated).toBe(false);
  });

  it('preserves maps, large integers, paths and optional matches', async () => {
    const result = await reader.execute('RETURN {properties: 3, low: 1, high: 0, exact: 9007199254740993} AS data');
    expect(result.rows).toEqual([{ data: { properties: 3, low: 1, high: 0, exact: '9007199254740993' } }]);
    const path = await reader.execute('MATCH p=()-[:KNOWS]->() RETURN p');
    expect(path.rows[0].p).toMatchObject([{ type: 'KNOWS', properties: { since: 2020 } }]);
    expect((await reader.execute('OPTIONAL MATCH (n:Missing) RETURN n')).rows).toEqual([{ n: null }]);
  });

  it('limits the stream and retains late properties', async () => {
    const result = await reader.execute('UNWIND range(1, 3000) AS i RETURN i');
    expect(result.rows).toHaveLength(1000);
    expect(result.truncated).toBe(true);
    expect((await driver.execute('UNWIND range(1,120) AS i CREATE (n:Item {seq:i, extra:CASE WHEN i=120 THEN 1 END})')).error).toBeUndefined();
    expect((await driver.getTableInfo('Item')).columns.map(c => c.name)).toContain('extra');
    expect((await driver.execute('MATCH (n:Item) RETURN n ORDER BY n.seq')).columns.map(c => c.name)).toContain('extra');
  });

  it('separates indexes on node labels and relationships with the same name', async () => {
    expect((await driver.execute('CREATE CONSTRAINT node_unique FOR (n:KNOWS) REQUIRE n.key IS UNIQUE')).error).toBeUndefined();
    expect((await driver.execute('CREATE INDEX edge_since FOR ()-[r:KNOWS]-() ON (r.since)')).error).toBeUndefined();
    const ddl = await driver.getDDL('KNOWS', 'table', 'Relationship Types');
    expect(ddl).toContain('edge_since');
    expect(ddl).not.toContain('node_unique');
    expect((await driver.getTableObjects('KNOWS', 'Node Labels')).indexes).toMatchObject([{ name: 'node_unique', unique: true }]);
    expect((await driver.getTableInfo('KNOWS', 'Relationship Types')).columns.map(c => c.name)).toContain('since');
  });

  it('rejects changes and leaves graph data intact', async () => {
    expect((await reader.execute('MATCH (n:Person) SET n.name="C" RETURN n')).error).toBeTruthy();
    expect((await reader.execute('MATCH (n:Person) RETURN n.name AS name ORDER BY name')).rows).toEqual([{ name: 'A' }, { name: 'B' }]);
  });
});
