import { describe, expect, test } from 'bun:test';

import fixtures from './__fixtures__/simple-memory-replies.json';
import { deleteAgentMemory, fetchAgentMemory, updateAgentMemory } from './agentMemoryApi';
import type { runtimeFetch } from './runtime-fetch';

type Fetcher = typeof runtimeFetch;
type Reply = { status: number; body: string };

interface Seen {
  url: string;
  method: string | undefined;
  directory: string | undefined;
  body: string | undefined;
}

const fakeFetcher = (route: (seen: Seen) => Reply): { fetcher: Fetcher; seen: Seen[] } => {
  const seen: Seen[] = [];
  const fetcher = (async (input: RequestInfo | URL | string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const entry: Seen = {
      url: String(input),
      method: init?.method,
      directory: headers.get('x-opencode-directory') ?? undefined,
      body: init?.body === undefined ? undefined : String(init.body),
    };
    seen.push(entry);
    const reply = route(entry);
    return new Response(reply.body, { status: reply.status });
  }) as unknown as Fetcher;
  return { fetcher, seen };
};

const novelProjectList: Reply = {
  status: 200,
  body: fixtures.projectList.body.replace('"type":"decision"', '"type":"novel"'),
};

const ID = fixtures.firstId;

describe('fetchAgentMemory', () => {
  test('reads both scopes in the project directory and keeps each record type', async () => {
    const { fetcher, seen } = fakeFetcher((request) => (
      request.url.endsWith('scope=global') ? fixtures.globalList : novelProjectList
    ));
    const snapshot = await fetchAgentMemory('/repo/app dir', { fetcher });

    expect(seen.map((request) => request.url).sort()).toEqual([
      '/api/plugins/opencode-simple-memory/memories?scope=global',
      '/api/plugins/opencode-simple-memory/memories?scope=project',
    ]);
    expect(seen.map((request) => request.directory)).toEqual(['%2Frepo%2Fapp%20dir', '%2Frepo%2Fapp%20dir']);
    expect(snapshot).toEqual({
      global: [{
        id: fixtures.globalId,
        title: 'Answers briefly',
        body: 'Keep answers short.',
        type: 'learning',
        createdAt: Date.parse('2026-11-29T17:21:19.836Z'),
        updatedAt: Date.parse('2026-11-29T17:21:19.836Z'),
      }],
      project: [
        {
          id: ID,
          title: 'Prefers tabs',
          body: 'Use tabs in this repo.',
          type: 'preference',
          createdAt: Date.parse('2026-11-29T17:21:19.835Z'),
          updatedAt: Date.parse('2026-11-29T17:21:19.835Z'),
        },
        {
          id: 'mem_469301d0-aad8-42ba-909b-b6e4ba321561',
          title: 'Chose Postgres',
          body: 'We use Postgres.',
          type: 'novel',
          createdAt: Date.parse('2026-11-29T17:21:19.836Z'),
          updatedAt: Date.parse('2026-11-29T17:21:19.836Z'),
        },
      ],
      globalFailed: false,
      projectFailed: false,
      dream: { global: null, project: null },
    });
  });

  test('a failing project scope keeps the global one', async () => {
    const { fetcher } = fakeFetcher((request) => (
      request.url.endsWith('scope=global') ? fixtures.globalList : { status: 500, body: '' }
    ));
    const snapshot = await fetchAgentMemory('/repo', { fetcher });

    expect(snapshot.projectFailed).toBe(true);
    expect(snapshot.project).toEqual([]);
    expect(snapshot.globalFailed).toBe(false);
    expect(snapshot.global.map((entry) => entry.title)).toEqual(['Answers briefly']);
  });

  test('both scopes failing throws the global error', async () => {
    const { fetcher } = fakeFetcher((request) => (
      request.url.endsWith('scope=global') ? { status: 503, body: '' } : { status: 500, body: '' }
    ));
    await expect(fetchAgentMemory('/repo', { fetcher })).rejects.toThrow('Memory plugin request failed (503)');
  });

  test('a record missing a member fails its scope and names the member', async () => {
    const withoutContent = fixtures.projectList.body.replaceAll('"content"', '"contentX"');
    const { fetcher: missingContent } = fakeFetcher((request) => (
      request.url.endsWith('scope=global') ? fixtures.globalList : { status: 200, body: withoutContent }
    ));
    expect(await fetchAgentMemory('/repo', { fetcher: missingContent })).toMatchObject({
      projectFailed: true,
      project: [],
      globalFailed: false,
    });

    const direct = fakeFetcher(() => ({ status: 200, body: withoutContent }));
    await expect(fetchAgentMemory('/repo', { fetcher: direct.fetcher })).rejects.toThrow('Malformed memory record: content');

    const badDate = fixtures.globalList.body.replace('"createdAt":"2026-11-29T17:21:19.836Z"', '"createdAt":"not a date"');
    const dates = fakeFetcher(() => ({ status: 200, body: badDate }));
    await expect(fetchAgentMemory('/repo', { fetcher: dates.fetcher })).rejects.toThrow('Malformed memory record: createdAt');
  });
});

describe('updateAgentMemory', () => {
  test('sends scope, title and content only, then reports the plugin error', async () => {
    const ok = fakeFetcher(() => fixtures.patch);
    const target = { scope: 'project', projectPath: '/repo', memoryId: ID } as const;
    const entry = await updateAgentMemory(target, { title: 'T', body: 'B' }, { fetcher: ok.fetcher });
    expect(ok.seen).toHaveLength(1);
    expect(ok.seen[0]).toEqual({
      url: `/api/plugins/opencode-simple-memory/memories/${ID}`,
      method: 'PATCH',
      directory: '%2Frepo',
      body: '{"scope":"project","title":"T","content":"B"}',
    });
    expect(entry).toEqual({
      id: ID,
      title: 'T',
      body: 'B',
      type: 'preference',
      createdAt: Date.parse('2026-11-29T17:21:19.835Z'),
      updatedAt: Date.parse('2026-11-29T17:21:19.839Z'),
    });

    const missing = fakeFetcher(() => fixtures.missing);
    await expect(updateAgentMemory(target, { title: 'T', body: 'B' }, { fetcher: missing.fetcher }))
      .rejects.toThrow('Memory not found');
  });

  test('a project scope with no path is refused before any request', async () => {
    const { fetcher, seen } = fakeFetcher(() => fixtures.patch);
    await expect(updateAgentMemory({ scope: 'project', projectPath: null, memoryId: ID }, { title: 'T' }, { fetcher }))
      .rejects.toThrow('Project memory needs a resolvable project path');
    expect(seen).toHaveLength(0);
  });
});

describe('deleteAgentMemory', () => {
  test('deletes in the scope, then reports the status when the body names no error', async () => {
    const ok = fakeFetcher(() => fixtures.deleted);
    const target = { scope: 'global', projectPath: '/repo', memoryId: fixtures.globalId } as const;
    await deleteAgentMemory(target, { fetcher: ok.fetcher });
    expect(ok.seen).toEqual([{
      url: `/api/plugins/opencode-simple-memory/memories/${fixtures.globalId}?scope=global`,
      method: 'DELETE',
      directory: '%2Frepo',
      body: undefined,
    }]);

    const empty = fakeFetcher(() => ({ status: 404, body: '' }));
    await expect(deleteAgentMemory(target, { fetcher: empty.fetcher }))
      .rejects.toThrow('Memory plugin request failed (404)');
  });
});
