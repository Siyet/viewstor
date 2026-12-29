/**
 * Unit tests for ConnectionFormPanel's form-data → ConnectionConfig mapping,
 * focused on the SSH proxy / second-hop fields.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('vscode', () => ({
  window: { showInformationMessage: vi.fn() },
  l10n: { t: (message: string) => message },
}));

import { ConnectionFormPanel } from '../views/connectionForm';
import { ConnectionConfig } from '../types/connection';

// parseFormData is a private instance method — it doesn't touch `this`, so a
// panel built from stub constructor args is enough to call it.
function parse(data: Record<string, string>): ConnectionConfig {
  const panel = new ConnectionFormPanel({} as never, {} as never);
  return (panel as unknown as { parseFormData(d: Record<string, string>): ConnectionConfig }).parseFormData(data);
}

const baseData: Record<string, string> = {
  name: 'test',
  type: 'postgresql',
  host: '127.0.0.1',
  port: '5435',
  proxyType: 'ssh',
  sshHost: 'bastion.example.com',
  sshPort: '22',
  sshUsername: 'u1',
  sshPassword: 'p1',
};

describe('ConnectionFormPanel.parseFormData — SSH proxy', () => {
  it('omits sshHops when the second-hop checkbox is unset', () => {
    const config = parse({ ...baseData, sshHop2Enabled: 'false', sshHop2Host: '' });
    expect(config.proxy?.sshHops).toBeUndefined();
  });

  it('omits sshHops when enabled but no host was entered', () => {
    const config = parse({ ...baseData, sshHop2Enabled: 'true', sshHop2Host: '' });
    expect(config.proxy?.sshHops).toBeUndefined();
  });

  it('builds a single-entry sshHops array from the second-hop fields', () => {
    const config = parse({
      ...baseData,
      sshHop2Enabled: 'true',
      sshHop2Host: 'internal.example.com',
      sshHop2Port: '2222',
      sshHop2Username: 'u2',
      sshHop2Password: 'p2',
      sshHop2PrivateKey: '',
    });

    expect(config.proxy?.sshHops).toEqual([{
      host: 'internal.example.com',
      port: 2222,
      username: 'u2',
      password: 'p2',
      privateKey: undefined,
    }]);
  });

  it('defaults the second hop port to 22', () => {
    const config = parse({
      ...baseData,
      sshHop2Enabled: 'true',
      sshHop2Host: 'internal.example.com',
      sshHop2Port: '',
    });
    expect(config.proxy?.sshHops?.[0].port).toBe(22);
  });

  it('includes the first hop passphrase, for encrypted private keys', () => {
    const config = parse({
      ...baseData,
      sshPrivateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\n...',
      sshPassphrase: 'hunter1',
    });
    expect(config.proxy?.sshPassphrase).toBe('hunter1');
  });

  it('includes the second hop passphrase, for encrypted private keys', () => {
    const config = parse({
      ...baseData,
      sshHop2Enabled: 'true',
      sshHop2Host: 'internal.example.com',
      sshHop2PrivateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\n...',
      sshHop2Passphrase: 'hunter2',
    });
    expect(config.proxy?.sshHops?.[0].passphrase).toBe('hunter2');
  });
});

describe('ConnectionFormPanel.handleSave', () => {
  it('preserves agentCreated when an agent connection is edited', async () => {
    const existing: ConnectionConfig = {
      id: 'agent-1', name: 'Agent DB', type: 'postgresql', host: 'localhost', port: 5432, agentCreated: true,
    };
    const update = vi.fn(async () => {});
    const manager = { get: () => ({ config: existing }), update };
    const panel = new ConnectionFormPanel({} as never, manager as never);

    await (panel as unknown as { handleSave(data: Record<string, string>): Promise<void> }).handleSave({
      ...baseData,
      id: existing.id,
      proxyType: 'none',
    });

    expect(update).toHaveBeenCalledWith(expect.objectContaining({ id: existing.id, agentCreated: true }));
  });
});

describe('ConnectionFormPanel.handleTest', () => {
  it.each([
    [new AggregateError([Object.assign(new Error(), { code: 'ECONNREFUSED' })]), 'Connection refused'],
    [new Error('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND example.invalid') }), 'Host not found'],
    [Object.assign(new Error('password authentication failed for user'), { code: '28P01' }), 'Authentication failed'],
    [new Error('SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a string'), 'Authentication failed'],
    [Object.assign(new Error('database "WRONGPASS" does not exist'), { code: '3D000' }), 'Database not found'],
    [new Error('timeout expired'), 'timed out'],
    [new Error('Timeout error.'), 'timed out'],
    [new Error('Missing database adapter: postgresql'), 'Install'],
    [Object.assign(new Error(), { code: 'SQLITE_CANTOPEN' }), 'file path'],
    [new Error('The server does not support SSL connections'), 'TLS'],
    [new Error('postgres://alice:secret@example.invalid/db'), 'driver settings'],
  ] as const)('describes failure %# without forwarding raw driver messages', async (error, hint) => {
    const postMessage = vi.fn();
    const form = new ConnectionFormPanel({} as never, { testConnection: vi.fn().mockRejectedValue(error) } as never);
    form['panel'] = { webview: { postMessage } } as never;
    await form['handleTest']({ ...baseData, password: 'secret' }, 17);

    expect(postMessage).toHaveBeenCalledWith({
      type: 'testResult', testId: 17, status: 'failure', message: expect.stringContaining(hint),
    });
    expect(postMessage.mock.calls[0][0].message).not.toMatch(/secret|example\.invalid/);
  });
});
