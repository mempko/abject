/**
 * ABJECTS_OFFLINE (#19) for the model-catalog fetches: with it set, no catalog
 * URL is requested and callers fall back as they do with the network down.
 * fetch is replaced by a recorder, so nothing here reaches the network; each
 * offline case has a control without the switch that proves the recorder sees
 * the request when one is made.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchJsonWithTimeout, resetModelDiscoveryCache } from './cli-model-discovery.js';
import { publicContextWindow, resetPublicCatalog } from './context-window.js';
import { ClaudeCliProvider } from './claude-cli.js';

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

/** Replace fetch with one that records each URL and answers an empty catalog. */
async function withRecordedFetch<T>(fn: (urls: string[]) => Promise<T>): Promise<T> {
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    urls.push(String(input instanceof Request ? input.url : input));
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  resetModelDiscoveryCache();
  resetPublicCatalog();
  try {
    return await fn(urls);
  } finally {
    globalThis.fetch = original;
    resetModelDiscoveryCache();
    resetPublicCatalog();
  }
}

test('control: without ABJECTS_OFFLINE the shared catalog GET is made', async () => {
  await withEnv({ ABJECTS_OFFLINE: undefined }, () => withRecordedFetch(async (urls) => {
    await fetchJsonWithTimeout('https://catalog.example/models');
    assert.deepEqual(urls, ['https://catalog.example/models']);
  }));
});

test('ABJECTS_OFFLINE=1: the shared catalog GET refuses before any request', async () => {
  await withEnv({ ABJECTS_OFFLINE: '1' }, () => withRecordedFetch(async (urls) => {
    await assert.rejects(fetchJsonWithTimeout('https://catalog.example/models'), /ABJECTS_OFFLINE/);
    assert.deepEqual(urls, []);
  }));
});

test('control: without ABJECTS_OFFLINE, Claude model listing asks Anthropic and OpenRouter', async () => {
  await withEnv({ ABJECTS_OFFLINE: undefined, ANTHROPIC_API_KEY: 'test-key' }, () => withRecordedFetch(async (urls) => {
    await new ClaudeCliProvider().listModels();
    assert.ok(urls.some(u => u.startsWith('https://api.anthropic.com/v1/models')), `asked Anthropic: ${urls.join(', ')}`);
    assert.ok(urls.some(u => u.startsWith('https://openrouter.ai/api/v1/models')), `asked OpenRouter: ${urls.join(', ')}`);
  }));
});

test('ABJECTS_OFFLINE=1: Claude model listing makes no request and shows the built-in names', async () => {
  await withEnv({ ABJECTS_OFFLINE: '1', ANTHROPIC_API_KEY: 'test-key' }, () => withRecordedFetch(async (urls) => {
    const models = await new ClaudeCliProvider().listModels();
    assert.deepEqual(urls, []);
    assert.ok(models.length > 0, 'falls back to the built-in names');
  }));
});

test('control: without ABJECTS_OFFLINE the context-window catalog is fetched', async () => {
  await withEnv({ ABJECTS_OFFLINE: undefined }, () => withRecordedFetch(async (urls) => {
    await publicContextWindow('claude-opus-5-5');
    assert.ok(urls.some(u => u.startsWith('https://openrouter.ai/api/v1/models')), `fetched: ${urls.join(', ')}`);
  }));
});

test('ABJECTS_OFFLINE=1: the context-window catalog is not fetched', async () => {
  await withEnv({ ABJECTS_OFFLINE: '1' }, () => withRecordedFetch(async (urls) => {
    assert.equal(await publicContextWindow('claude-opus-5-5'), null);
    assert.deepEqual(urls, []);
  }));
});
