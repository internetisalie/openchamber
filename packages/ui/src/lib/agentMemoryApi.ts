/**
 * Client for the opencode-simple-memory plugin's HTTP API, reached through the
 * OpenCode server's plugin route. The plugin owns the store; this module only
 * speaks HTTP and resolves no storage paths. The project's directory goes in the
 * `x-opencode-directory` header, which selects the plugin's project store.
 *
 * Every function throws on failure. An authoritative read must never resolve to
 * an empty list a caller could mistake for "the agent remembers nothing" — that
 * reading is exactly what would make the user think memory had been lost.
 *
 * A plugin that is absent or unreachable is an error, never an empty list.
 */

import { requestGuestPluginRoute } from './opencode/guest-plugin-request';
import { runtimeFetch } from './runtime-fetch';

const PLUGIN_ID = 'opencode-simple-memory';

/** The plugin's own type vocabulary; kept verbatim, never mapped. */
export type AgentMemoryType = string;
export type AgentMemoryScope = 'global' | 'project';

export interface AgentMemoryEntry {
  id: string;
  title: string;
  body: string;
  type: AgentMemoryType;
  createdAt: number;
  updatedAt: number;
  /**
   * Reads as an instruction to the model rather than a fact. Kept in the store
   * and shown here, but withheld from what sessions are told.
   */
  flagged?: boolean;
  /** The session this was learned in, when the agent recorded one. */
  sessionId?: string;
}

interface AgentMemorySnapshot {
  global: AgentMemoryEntry[];
  project: AgentMemoryEntry[];
  /**
   * A scope that failed to load. Kept separate from an empty list so the panel
   * can say "could not load" rather than showing an empty tab that reads as
   * "the agent has forgotten everything".
   */
  globalFailed: boolean;
  projectFailed: boolean;
  /** The last dreaming pass of each scope, or null where none ran. */
  dream: { global: AgentMemoryDream | null; project: AgentMemoryDream | null };
}

/** What the last background tidy-up (dreaming) of one scope did. */
export interface AgentMemoryDream {
  finishedAt: number;
  status: 'done' | 'failed';
  merged: number;
  removed: number;
  rewritten: number;
  undone: boolean;
  canUndo: boolean;
  /** Project entries the pass found belong in the project's agent docs. */
  toDocs: string[];
}

/** The plugin caps a title at 200 characters; its body limit is 64 KiB. */
export const AGENT_MEMORY_TITLE_MAX_LENGTH = 200;
export const AGENT_MEMORY_BODY_MAX_LENGTH = 16000;

/** Thrown when the memory feature is switched off. */
export class AgentMemoryDisabledError extends Error {
  constructor() {
    super('Agent memory is disabled');
    this.name = 'AgentMemoryDisabledError';
  }
}

type RuntimeFetch = typeof runtimeFetch;

const NO_PROJECT_PATH = 'Project memory needs a resolvable project path';

const directoryFor = (scope: AgentMemoryScope, projectPath: string | null | undefined): string => {
  const trimmed = typeof projectPath === 'string' ? projectPath.trim() : '';
  if (scope === 'project' && !trimmed) {
    throw new Error(NO_PROJECT_PATH);
  }
  return trimmed;
};

const failure = (status: number, body: string): Error => {
  try {
    const payload = JSON.parse(body) as { error?: unknown } | null;
    if (typeof payload?.error === 'string' && payload.error.trim()) {
      return new Error(payload.error);
    }
  } catch {
    // Fall through to the generic message.
  }
  return new Error(`Memory plugin request failed (${status})`);
};

interface PluginCall {
  fetcher: RuntimeFetch | undefined;
  directory: string;
  method: 'GET' | 'PATCH' | 'DELETE';
  path: string;
  query: Record<string, string>;
  body?: unknown;
}

const request = async (call: PluginCall): Promise<string> => {
  const result = await requestGuestPluginRoute(
    {
      pluginId: PLUGIN_ID,
      method: call.method,
      path: call.path,
      query: call.query,
      body: call.body === undefined ? undefined : JSON.stringify(call.body),
    },
    call.directory,
    call.fetcher,
  );
  if (result.status !== 200) {
    throw failure(result.status, result.body);
  }
  return result.body;
};

const REQUIRED_STRINGS = ['id', 'title', 'type', 'content'] as const;
const REQUIRED_DATES = ['createdAt', 'updatedAt'] as const;

/** Decodes the six members this tab needs and keeps an unknown `type`. */
const parsePluginRecord = (value: unknown): AgentMemoryEntry => {
  const record = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const malformed = (key: string) => new Error(`Malformed memory record: ${key}`);
  for (const key of REQUIRED_STRINGS) {
    if (typeof record[key] !== 'string') throw malformed(key);
  }
  const dates: Record<string, number> = {};
  for (const key of REQUIRED_DATES) {
    const raw = record[key];
    const parsed = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
    if (Number.isNaN(parsed)) throw malformed(key);
    dates[key] = parsed;
  }
  return {
    id: record.id as string,
    title: record.title as string,
    body: record.content as string,
    type: record.type as string,
    createdAt: dates.createdAt,
    updatedAt: dates.updatedAt,
  };
};

const parseJson = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('Malformed memory response');
  }
};

const readScope = async (
  fetcher: RuntimeFetch | undefined,
  scope: AgentMemoryScope,
  projectPath: string | null,
): Promise<AgentMemoryEntry[]> => {
  const body = await request({
    fetcher,
    directory: directoryFor(scope, projectPath),
    method: 'GET',
    path: '/memories',
    query: { scope },
  });
  const payload = parseJson(body) as { memories?: unknown } | null;
  if (!payload || !Array.isArray(payload.memories)) {
    throw new Error('Malformed memory response');
  }
  return payload.memories.map(parsePluginRecord);
};

/**
 * Both scopes, read in parallel. One scope failing keeps the other; both
 * failing throws the global scope's error.
 */
export const fetchAgentMemory = async (
  projectPath: string | null,
  options: { signal?: AbortSignal; fetcher?: RuntimeFetch } = {},
): Promise<AgentMemorySnapshot> => {
  const hasProject = typeof projectPath === 'string' && projectPath.trim() !== '';
  const [global, project] = await Promise.allSettled([
    readScope(options.fetcher, 'global', projectPath),
    hasProject ? readScope(options.fetcher, 'project', projectPath) : Promise.resolve([] as AgentMemoryEntry[]),
  ]);
  if (global.status === 'rejected' && project.status === 'rejected') {
    throw global.reason;
  }
  return {
    global: global.status === 'fulfilled' ? global.value : [],
    project: project.status === 'fulfilled' ? project.value : [],
    globalFailed: global.status === 'rejected',
    projectFailed: project.status === 'rejected',
    dream: { global: null, project: null },
  };
};

/** The plugin has no dreaming pass, so there is never one to undo. */
export const undoAgentMemoryDream = async (
  _scope: AgentMemoryScope,
  _projectPath: string | null,
): Promise<void> => {
  throw new Error('The memory plugin has no tidy-up to undo');
};

export interface AgentMemoryTarget {
  scope: AgentMemoryScope;
  projectPath: string | null;
  memoryId: string;
}

interface AgentMemoryCallOptions {
  fetcher?: RuntimeFetch;
}

/** A user correction from the panel. `type` is never sent: the plugin keeps the stored one. */
export const updateAgentMemory = async (
  target: AgentMemoryTarget,
  patch: { title?: string; body?: string },
  options: AgentMemoryCallOptions = {},
): Promise<AgentMemoryEntry> => {
  const directory = directoryFor(target.scope, target.projectPath);
  const payload: Record<string, string> = { scope: target.scope };
  if (patch.title !== undefined) payload.title = patch.title;
  if (patch.body !== undefined) payload.content = patch.body;
  const body = await request({
    fetcher: options.fetcher,
    directory,
    method: 'PATCH',
    path: `/memories/${encodeURIComponent(target.memoryId)}`,
    query: {},
    body: payload,
  });
  const reply = parseJson(body) as { memory?: unknown } | null;
  return parsePluginRecord(reply?.memory);
};

export const deleteAgentMemory = async (
  target: AgentMemoryTarget,
  options: AgentMemoryCallOptions = {},
): Promise<void> => {
  const directory = directoryFor(target.scope, target.projectPath);
  await request({
    fetcher: options.fetcher,
    directory,
    method: 'DELETE',
    path: `/memories/${encodeURIComponent(target.memoryId)}`,
    query: { scope: target.scope },
  });
};
