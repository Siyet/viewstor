// Pin the same releases as package-lock.json. SQL Server and Kafka still ship with Viewstor.
export const adapters = {
  postgresql: { packageName: 'pg', version: '8.20.0' },
  redis: { packageName: 'ioredis', version: '5.10.1' },
  clickhouse: { packageName: '@clickhouse/client', version: '0.2.10' },
  sqlite: { packageName: 'better-sqlite3', version: '13.2.0' },
} as const;

export type AdapterType = keyof typeof adapters;

export function isAdapterType(value: unknown): value is AdapterType {
  return typeof value === 'string' && Object.hasOwn(adapters, value);
}
