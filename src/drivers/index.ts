import { DatabaseType } from '../types/connection';
import { DatabaseDriver } from '../types/driver';
import { PostgresDriver } from './postgres';
import { RedisDriver } from './redis';
import { ClickHouseDriver } from './clickhouse';
import { SqliteDriver } from './sqlite';
import { KafkaDriver } from './kafka';
import { MssqlDriver } from './mssql';
import { QdrantDriver } from './qdrant';
import { MongoDriver } from './mongodb';
import { Neo4jDriver } from './neo4j';
import { MysqlDriver } from './mysql';

export function createDriver(type: DatabaseType): DatabaseDriver {
  switch (type) {
    case 'postgresql':
      return new PostgresDriver();
    case 'redis':
      return new RedisDriver();
    case 'clickhouse':
      return new ClickHouseDriver();
    case 'sqlite':
      return new SqliteDriver();
    case 'kafka':
      return new KafkaDriver();
    case 'mssql':
      return new MssqlDriver();
    case 'qdrant':
      return new QdrantDriver();
    case 'mongodb':
      return new MongoDriver();
    case 'neo4j':
      return new Neo4jDriver();
    case 'mysql':
      return new MysqlDriver();
    default:
      throw new Error(`Unsupported database type: ${type}`);
  }
}
