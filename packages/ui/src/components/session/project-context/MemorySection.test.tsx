import { afterAll, beforeEach, expect, test } from 'bun:test';
import React, { act } from 'react';
import { Window } from 'happy-dom';

import fixtures from '@/lib/__fixtures__/simple-memory-replies.json';

const browser = new Window({ url: 'http://runtime.test' });
const descriptors = new Map<string, PropertyDescriptor | undefined>();
for (const [name, value] of Object.entries({
  window: browser,
  document: browser.document,
  Event: browser.Event,
  CustomEvent: browser.CustomEvent,
  navigator: browser.navigator,
  localStorage: browser.localStorage,
  sessionStorage: browser.sessionStorage,
  HTMLElement: browser.HTMLElement,
  Element: browser.Element,
  Node: browser.Node,
  Text: browser.Text,
  NodeList: browser.NodeList,
  customElements: browser.customElements,
  HTMLButtonElement: browser.HTMLButtonElement,
  HTMLDivElement: browser.HTMLDivElement,
  HTMLInputElement: browser.HTMLInputElement,
  HTMLTextAreaElement: browser.HTMLTextAreaElement,
  DocumentFragment: browser.DocumentFragment,
  PointerEvent: browser.PointerEvent,
  ResizeObserver: browser.ResizeObserver,
  MutationObserver: browser.MutationObserver,
  IntersectionObserver: browser.IntersectionObserver,
  getComputedStyle: browser.getComputedStyle.bind(browser),
  requestAnimationFrame: browser.requestAnimationFrame.bind(browser),
  cancelAnimationFrame: browser.cancelAnimationFrame.bind(browser),
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

const globalMemoryUrl = '/api/plugins/opencode-simple-memory/memories?scope=global';
const projectMemoryUrl = '/api/plugins/opencode-simple-memory/memories?scope=project';
const memoryReplies = new Map([
  [globalMemoryUrl, fixtures.globalList],
  [projectMemoryUrl, fixtures.projectList],
]);
const settings = { homeDirectory: '/home/test' };

interface Seen { url: string; method: string; directory: string | null }
const requests: Seen[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = input instanceof Request ? input : null;
  const url = request?.url ?? String(input);
  const method = init?.method ?? request?.method ?? 'GET';

  // Store imports read the home and chat folders. The home write is debounced.
  if (url === '/api/fs/home' && method === 'GET') {
    return Response.json({ home: settings.homeDirectory, chatsRoot: '/managed/chats' });
  }
  if (url === '/api/session-folders' && method === 'GET') {
    return Response.json({ version: 1, exists: false });
  }
  if (url === '/api/config/settings?surface=web' && method === 'PUT' && init?.body === JSON.stringify(settings)) {
    return Response.json(settings);
  }

  const headers = new Headers(init?.headers ?? request?.headers);
  requests.push({ url, method, directory: headers.get('x-opencode-directory') });
  const reply = method === 'GET' ? memoryReplies.get(url) : undefined;
  if (!reply) throw new Error(`Unexpected request: ${method} ${url}`);
  return new Response(reply.body, { status: reply.status });
}, originalFetch);

const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('@/lib/i18n');
const { TooltipProvider } = await import('@/components/ui/tooltip');
const { useAgentMemoryStore } = await import('@/stores/useAgentMemoryStore');
const { MemorySection } = await import('./MemorySection');

const host = document.createElement('div');
document.body.append(host);

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

beforeEach(() => {
  useAgentMemoryStore.getState().reset();
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  for (const [name, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as Record<string, unknown>)[name];
  }
});

test('opening the tab reads the plugin for the project and labels types as stored', async () => {
  const root = createRoot(host);
  await act(async () => root.render(
    <TooltipProvider>
      <I18nProvider>
        <MemorySection projectPath="/repo" query="" openMemoryId={null} onOpenMemory={() => {}} split={false} />
      </I18nProvider>
    </TooltipProvider>,
  ));
  await settle();
  await settle();

  const labels = [...host.querySelectorAll('span')].map((element) => element.textContent);
  const text = host.textContent;
  await act(async () => root.unmount());

  expect(requests.sort((left, right) => left.url.localeCompare(right.url))).toEqual([
    { url: globalMemoryUrl, method: 'GET', directory: '%2Frepo' },
    { url: projectMemoryUrl, method: 'GET', directory: '%2Frepo' },
  ]);
  expect(labels).toContain('preference');
  expect(labels).toContain('decision');
  expect(text).toContain('Prefers tabs');
});
