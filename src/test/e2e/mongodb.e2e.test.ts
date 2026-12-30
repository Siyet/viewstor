import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { Decimal128, Double, Long, MongoClient, ObjectId } from 'mongodb';
import { MongoDriver } from '../../drivers/mongodb';
import type { ConnectionConfig } from '../../types/connection';

describe('MongoDB documents', () => {
  const driver = new MongoDriver();
  const reader = new MongoDriver();
  let container: StartedTestContainer;
  let client: MongoClient;
  let config: ConnectionConfig;
  const id = new ObjectId();
  beforeAll(async () => {
    container = await new GenericContainer('mongo:7').withExposedPorts(27017)
      .withWaitStrategy(Wait.forLogMessage(/Waiting for connections/)).start();
    config = { id: 'mongo', name: 'mongo', type: 'mongodb', database: 'inventory',
      host: container.getHost(), port: container.getMappedPort(27017) };
    client = await MongoClient.connect('mongodb://' + config.host + ':' + config.port);
    const db = client.db('inventory');
    await db.collection('order.items').insertOne({ _id: id, amount: Decimal128.fromString('12345678901234567890.123'), tags: ['a'] });
    await db.collection('logs').insertMany(Array.from({ length: 1002 }, (_, i) => ({ seq: i })));
    await driver.connect(config);
    await reader.connect({ ...config, readonly: true });
  });
  afterAll(async () => {
    await Promise.all([driver.disconnect(), reader.disconnect(), client?.close()]);
    await container?.stop();
  });

  it('uses the selected database and preserves BSON filters and values', async () => {
    const result = await reader.execute('db.order.items.find({"_id":{"$oid":"' + id + '"}})');
    expect(result.error).toBeUndefined();
    expect(result.rows).toEqual([{ _id: id.toHexString(), amount: '12345678901234567890.123', tags: '["a"]' }]);
    const info = await driver.getTableInfo('order.items');
    expect(info.columns).toContainEqual(expect.objectContaining({ name: 'amount', dataType: 'Decimal128' }));
  });

  it('quotes collection names in validator definitions and replays the generated index command', async () => {
    const name = 'orders."West" \\ team\u2028A\u2029B';
    const collection = await client.db('inventory').createCollection(name, {
      validator: { amount: { $gte: 0 } },
    });
    await collection.createIndex({ amount: 1 }, { name: 'by_amount', unique: true });
    const ddl = await reader.getDDL(name);
    const quoted = String.raw`"orders.\"West\" \\ team\u2028A\u2029B"`;
    expect(ddl.split('\n')[0]).toBe(`// Collection: ${quoted}`);
    expect(ddl).toContain(`db.createCollection(${quoted}, `);
    expect(ddl).toContain('"$gte": 0');
    const command = ddl.split('\n').find(line => line.includes('.createIndex('))!;
    expect(command).toMatch(/^db\.getCollection\(/);

    await collection.dropIndex('by_amount');
    expect((await reader.execute(command)).error).toMatch(/read-only/i);
    expect((await driver.execute(command)).error).toBeUndefined();
    expect(await collection.indexes()).toContainEqual(expect.objectContaining({
      key: { amount: 1 }, name: 'by_amount', unique: true,
    }));
  });

  it('does not mislabel promoted BSON numbers as Int32', async () => {
    await client.db('inventory').collection('metrics').insertOne({
      total: Long.fromString('4294967296'), ratio: new Double(3),
    });
    const info = await driver.getTableInfo('metrics');
    const result = await reader.execute('db.metrics.find({})');
    expect(result.rows[0]).toMatchObject({ total: 4294967296, ratio: 3 });
    for (const [name, dataType] of [['total', 'Long'], ['ratio', 'Double']]) {
      expect(info.columns).toContainEqual(expect.objectContaining({ name, dataType }));
      expect(result.columns).toContainEqual(expect.objectContaining({ name, dataType: 'Number' }));
    }
  });

  it('limits aggregates and fetches sorted pages', async () => {
    const result = await reader.execute('db.logs.aggregate([])');
    expect(result.truncated).toBe(true);
    expect(result.rows).toHaveLength(1000);
    const page = await driver.getTableData('logs', undefined, 2, 1, [{ column: 'seq', direction: 'desc' }]);
    expect(page.rows.map(row => row.seq)).toEqual([1000, 999]);
  });

  it('rejects missing or invalid filters and writes on read-only connections', async () => {
    expect((await driver.execute('db.logs.insertMany([{seq:1}, null])')).error).toBeTruthy();
    expect((await driver.execute('db.logs.insertMany([{seq:1}], {ordered:false})')).error).toBeTruthy();
    for (const arg of ['', 'null', 'false', '[]']) {
      expect((await driver.execute('db.logs.deleteMany(' + arg + ')')).error).toBeTruthy();
    }
    for (const command of ['deleteMany({})', 'insertOne({x:1})', 'aggregate([{"$out":"copy"}])', 'aggregate([{"$merge":"copy"}])']) {
      expect((await reader.execute('db.logs.' + command)).error).toMatch(/read-only/i);
    }
    const db = client.db('inventory');
    expect(await db.collection('logs').countDocuments()).toBe(1002);
    expect(await db.listCollections({ name: 'copy' }).toArray()).toHaveLength(0);
  });

  it('never rounds a numeric filter to an adjacent document', async () => {
    const docs = client.db('inventory').collection<{ _id: Long }>('counters');
    const even = Long.fromString('9007199254740992');
    const odd = Long.fromString('9007199254740993');
    await docs.insertMany([{ _id: even }, { _id: odd }]);
    for (const id of ['9007199254740993', '{"$numberLong":"9223372036854775808"}', '{"$numberInt":"2147483648"}']) {
      expect((await driver.execute('db.counters.deleteOne({_id:' + id + '})')).error).toBeTruthy();
    }
    expect(await docs.countDocuments()).toBe(2);
    const deleted = await driver.execute('db.counters.deleteOne({_id:{"$numberLong":"9007199254740993"}})');
    expect(deleted.affectedRows).toBe(1);
    expect(await docs.findOne({ _id: even })).toBeTruthy();
    expect(await docs.findOne({ _id: odd })).toBeNull();
  });

  it('accepts explicit filters for writes', async () => {
    expect((await driver.execute('db.notes.insertOne({title:"book"})')).affectedRows).toBe(1);
    expect((await driver.execute('db.notes.updateOne({title:"book"}, {$set:{title:"next"}})')).affectedRows).toBe(1);
    expect((await driver.execute('db.notes.deleteMany({title:"next"})')).affectedRows).toBe(1);
  });
});
