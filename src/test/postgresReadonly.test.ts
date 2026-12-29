import { beforeEach, describe, expect, it, vi } from 'vitest';

const { clientConstructor, client } = vi.hoisted(() => {
  const client = {
    connect: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    query: vi.fn(async () => ({ rows: [], fields: [], rowCount: 0 })),
  };
  return { clientConstructor: vi.fn(function () { return client; }), client };
});

vi.mock('../adapters/adapterManager', () => ({ requireAdapter: () => ({
  Client: clientConstructor,
  types: { setTypeParser: vi.fn() },
}) }));

import { PostgresDriver } from '../drivers/postgres';

describe('PostgresDriver connections', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses the default port when a project file omits it', async () => {
    const driver = new PostgresDriver();
    const config = JSON.parse('{"id":"pg","name":"Test","type":"postgresql","host":"localhost"}');
    await driver.connect(config);
    expect(clientConstructor).toHaveBeenCalledWith(expect.objectContaining({ port: 5432 }));
    await driver.disconnect();
  });

  it.each([0, 1.5, 65536])('rejects port %s before starting the client timeout', async port => {
    await expect(new PostgresDriver().connect({
      id: 'pg', name: 'Test', type: 'postgresql', host: 'localhost', port,
    })).rejects.toThrow(RangeError);
    expect(clientConstructor).not.toHaveBeenCalled();
  });

  it('closes the client on authentication failure and preserves the original error', async () => {
    const driver = new PostgresDriver();
    const failure = new Error('client password must be a string');
    client.connect.mockRejectedValueOnce(failure);
    client.end.mockRejectedValueOnce(new Error('already closed'));

    await expect(driver.connect({
      id: 'pg', name: 'Test', type: 'postgresql', host: 'localhost', port: 5432,
    })).rejects.toBe(failure);
    expect(client.end).toHaveBeenCalledOnce();
    await driver.disconnect();
    expect(client.end).toHaveBeenCalledOnce();
  });

  it('sets readonly mode and standard string parsing on readonly connections', async () => {
    const driver = new PostgresDriver();
    await driver.connect({
      id: 'ro', name: 'Read only', type: 'postgresql', host: 'localhost', port: 5432, readonly: true,
    });

    expect(clientConstructor).toHaveBeenCalledWith(expect.objectContaining({
      options: '-c default_transaction_read_only=on -c standard_conforming_strings=on',
    }));
    await driver.disconnect();
  });

  it('does not force readonly mode on ordinary connections', async () => {
    const driver = new PostgresDriver();
    await driver.connect({
      id: 'rw', name: 'Writable', type: 'postgresql', host: 'localhost', port: 5432,
    });

    expect(clientConstructor.mock.calls[0][0].options).toBeUndefined();
  });
});
