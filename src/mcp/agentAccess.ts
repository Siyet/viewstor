import type { AgentAccessMode, ConnectionConfig, ConnectionFolder } from '../types/connection';

export type AgentOp = 'list' | 'schema-read' | 'data-read' | 'ui-open';

const accessRank = { none: 0, 'schema-only': 1, full: 2 };

export function parseAgentAccess(value: unknown): AgentAccessMode {
  if (value === 'full' || value === 'schema-only' || value === 'none') return value;
  return 'none';
}

export function resolveAgentAccess(
  config: Pick<ConnectionConfig, 'agentAccess' | 'folderId' | 'scope'>,
  getFolder: (id: string) => ConnectionFolder | undefined,
  defaultMode: AgentAccessMode = 'full',
): AgentAccessMode {
  if (config.agentAccess !== undefined && config.scope !== 'project') return parseAgentAccess(config.agentAccess);
  if (!config.folderId) {
    return config.agentAccess === undefined ? defaultMode : stricterAccess(parseAgentAccess(config.agentAccess), defaultMode);
  }

  let userMode: AgentAccessMode | undefined;
  let projectMode: AgentAccessMode | undefined;

  function include(scope: ConnectionFolder['scope'], value: AgentAccessMode | undefined) {
    if (value === undefined) return;
    const mode = parseAgentAccess(value);
    if (scope === 'project') projectMode ??= mode;
    else userMode ??= mode;
  }

  include(config.scope, config.agentAccess);
  const visited = new Set<string>();
  let folderId: string | undefined = config.folderId;
  while (folderId && !visited.has(folderId)) {
    visited.add(folderId);
    const folder = getFolder(folderId);
    if (!folder) break;
    include(folder.scope, folder.agentAccess);
    if (config.scope !== 'project' && userMode !== undefined) break;
    folderId = folder.parentFolderId;
  }

  const baseline = config.scope === 'project' && userMode !== undefined
    ? stricterAccess(userMode, defaultMode)
    : userMode ?? defaultMode;
  return projectMode === undefined ? baseline : stricterAccess(projectMode, baseline);
}

export function stricterAccess(left: AgentAccessMode, right: AgentAccessMode) {
  return accessRank[left] < accessRank[right] ? left : right;
}

export function isAgentOpAllowed(mode: AgentAccessMode, op: AgentOp): boolean {
  return mode === 'full' || (mode === 'schema-only' && (op === 'list' || op === 'schema-read'));
}

export function agentAccessError(mode: AgentAccessMode, op: AgentOp): { error: string; kind: string } | undefined {
  if (isAgentOpAllowed(mode, op)) return undefined;
  if (mode === 'none') return { error: 'Connection not found.', kind: 'connection_not_found' };
  return { error: 'This connection allows schema access only.', kind: 'schema_only' };
}
