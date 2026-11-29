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

interface Seen { url: string; directory: string | null }
const requests: Seen[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  requests.push({ url, directory: new Headers(init?.headers).get('x-opencode-directory') });
  return new Response(url.includes('scope=global') ? fixtures.globalList.body : fixtures.projectList.body, { status: 200 });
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
  requests.length = 0;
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

  const urls = requests.map((request) => request.url).sort();
  expect(urls).toEqual([
    '/api/plugins/opencode-simple-memory/memories?scope=global',
    '/api/plugins/opencode-simple-memory/memories?scope=project',
  ]);
  expect(requests.map((request) => request.directory)).toEqual(['%2Frepo', '%2Frepo']);

  // `preference` is translated (English reads the same); `decision` is the plugin's own word, shown verbatim.
  const text = host.textContent ?? '';
  expect(text).toContain('Prefers tabs');
  expect(text).toContain('preference');
  expect(text).toContain('decision');
  await act(async () => root.unmount());
});
