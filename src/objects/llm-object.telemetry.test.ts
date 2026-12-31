/**
 * Takeaway 1 Wave 1 tests: AnthropicProvider cache breakpoints + thinking/redacted_thinking
 * round-trip (non-streaming and SSE streaming) and LLMObject propagation of thinking,
 * resolved model, cache/reasoning token counts, and priced costUsd.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';

import { Runtime } from '../runtime/runtime.js';
import { Abject } from '../core/abject.js';
import { request } from '../core/message.js';
import type { AbjectId, AbjectManifest, AbjectMessage, InterfaceId } from '../core/types.js';
import { AnthropicProvider } from '../llm/anthropic.js';
import { estimateCostUsd } from '../llm/pricing.js';
import type {
  LLMCompletionOptions,
  LLMCompletionResult,
  LLMMessage,
  LLMStreamChunk,
  ReasoningPart,
} from '../llm/provider.js';
import { LLMObject } from './llm-object.js';

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

async function startMockAnthropicServer(
  handler: (req: CapturedRequest, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; requests: CapturedRequest[]; close: () => Promise<void> }> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const captured: CapturedRequest = { url: req.url ?? '', body };
      requests.push(captured);
      handler(captured, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function manifestFor(name: string): AbjectManifest {
  return {
    name,
    description: `${name} test object`,
    version: '1.0.0',
    interface: {
      id: `abjects:test:${name.toLowerCase()}` as InterfaceId,
      name,
      description: name,
      methods: [],
    },
    tags: ['test'],
  } as unknown as AbjectManifest;
}

class Probe extends Abject {
  chunks: string[] = [];
  constructor() {
    super({ manifest: manifestFor('Probe') });
    this.on('llmChunk', (m: AbjectMessage) => {
      this.chunks.push((m.payload as { content: string }).content);
    });
  }
  ask<T>(to: AbjectId, method: string, payload: unknown = {}, timeoutMs = 10_000): Promise<T> {
    return this.request<T>(request(this.id, to, method, payload), timeoutMs);
  }
}

async function startRuntime(): Promise<{ rt: Runtime; llm: LLMObject; probe: Probe }> {
  const rt = new Runtime();
  await rt.start();
  const llm = new LLMObject();
  await rt.objectFactory.spawnInstance(llm);
  const probe = new Probe();
  await rt.objectFactory.spawnInstance(probe);
  return { rt, llm, probe };
}

function buildSseResponse(): string {
  const events: Array<[string, Record<string, unknown>]> = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_stream_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [],
          usage: {
            input_tokens: 1200,
            output_tokens: 1,
            cache_read_input_tokens: 900,
            cache_creation_input_tokens: 200,
          },
        },
      },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Analyze ' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'carefully.' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-stream-1' } },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'content_block_start',
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'redacted_thinking', data: 'redacted-blob-1' },
      },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 1 }],
    [
      'content_block_start',
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Hello ' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'stream!' } },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 2 }],
    [
      'message_delta',
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 55 } },
    ],
    ['message_stop', { type: 'message_stop' }],
  ];
  return events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('');
}

const PRIOR_THINKING: ReasoningPart[] = [
  { type: 'thinking', thinking: 'Earlier thought', signature: 'sig-prev-1' },
  { type: 'redacted_thinking', data: 'enc-prev-2' },
];

test('AnthropicProvider complete() round-trips thinking, respects cacheBreakpoint, and returns cache/thinking telemetry', async () => {
  const srv = await startMockAnthropicServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [
          { type: 'thinking', thinking: 'Fresh reasoning', signature: 'sig-fresh-1' },
          { type: 'redacted_thinking', data: 'enc-fresh-2' },
          { type: 'text', text: 'Answer text' },
        ],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 1000,
          output_tokens: 250,
          cache_read_input_tokens: 750,
          cache_creation_input_tokens: 100,
        },
      }),
    );
  });

  try {
    const provider = new AnthropicProvider({
      apiKey: 'test-key',
      model: 'claude-sonnet-4-6',
      baseUrl: srv.baseUrl,
    });
    const messages: LLMMessage[] = [
      { role: 'system', content: 'Stable system instructions', cacheBreakpoint: true },
      { role: 'system', content: 'Volatile per-turn tail' },
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer', thinking: PRIOR_THINKING },
      { role: 'user', content: 'Follow-up question' },
    ];

    const result = await provider.complete(messages, {
      model: 'claude-sonnet-4-6',
      maxTokens: 256,
      effort: 'none',
    });

    assert.equal(result.content, 'Answer text');
    assert.deepEqual(result.thinking, [
      { type: 'thinking', thinking: 'Fresh reasoning', signature: 'sig-fresh-1' },
      { type: 'redacted_thinking', data: 'enc-fresh-2' },
    ]);
    assert.deepEqual(result.usage, {
      inputTokens: 1000,
      outputTokens: 250,
      cacheReadTokens: 750,
      cacheWriteTokens: 100,
    });

    assert.equal(srv.requests.length, 1);
    const body = srv.requests[0].body;
    const systemBlocks = body.system as Array<{ type: string; text: string; cache_control?: unknown }>;
    assert.equal(systemBlocks.length, 2);
    assert.deepEqual(systemBlocks[0].cache_control, { type: 'ephemeral' });
    assert.equal(systemBlocks[1].cache_control, undefined);

    const sentMessages = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    assert.equal(sentMessages.length, 3);
    // Prior assistant message prepends thinking + redacted_thinking before text
    assert.deepEqual(sentMessages[1].content, [
      { type: 'thinking', thinking: 'Earlier thought', signature: 'sig-prev-1' },
      { type: 'redacted_thinking', data: 'enc-prev-2' },
      { type: 'text', text: 'First answer' },
    ]);
    // Last message gets cache breakpoint on its text block
    assert.deepEqual(sentMessages[2].content, [
      { type: 'text', text: 'Follow-up question', cache_control: { type: 'ephemeral' } },
    ]);
  } finally {
    await srv.close();
  }
});

test('AnthropicProvider applyCacheBreakpoint skips trailing thinking blocks on last message', async () => {
  const srv = await startMockAnthropicServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'msg_2',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    );
  });

  try {
    const provider = new AnthropicProvider({
      apiKey: 'test-key',
      model: 'claude-sonnet-4-6',
      baseUrl: srv.baseUrl,
    });
    // Last message is an assistant message with ONLY thinking blocks (empty text): no thinking block may receive cache_control
    await provider.complete(
      [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: '', thinking: PRIOR_THINKING },
      ],
      { model: 'claude-sonnet-4-6', maxTokens: 128, effort: 'none' },
    );
    const sentMessages = srv.requests[0].body.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    const lastBlocks = sentMessages[1].content;
    for (const b of lastBlocks) {
      if (b.type === 'thinking' || b.type === 'redacted_thinking') {
        assert.equal(b.cache_control, undefined);
      }
    }
  } finally {
    await srv.close();
  }
});

test('AnthropicProvider stream() extracts ordered thinking/redacted_thinking and cache usage on terminal chunk', async () => {
  const srv = await startMockAnthropicServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(buildSseResponse());
  });

  try {
    const provider = new AnthropicProvider({
      apiKey: 'test-key',
      model: 'claude-sonnet-4-6',
      baseUrl: srv.baseUrl,
    });
    const chunks: LLMStreamChunk[] = [];
    for await (const chunk of provider.stream([{ role: 'user', content: 'Stream please' }], {
      model: 'claude-sonnet-4-6',
      maxTokens: 256,
    })) {
      chunks.push(chunk);
    }
    const text = chunks.map((c) => c.content).join('');
    assert.equal(text, 'Hello stream!');
    const terminal = chunks.find((c) => c.done);
    assert.ok(terminal);
    assert.deepEqual(terminal.thinking, [
      { type: 'thinking', thinking: 'Analyze carefully.', signature: 'sig-stream-1' },
      { type: 'redacted_thinking', data: 'redacted-blob-1' },
    ]);
    assert.deepEqual(terminal.usage, {
      inputTokens: 1200,
      outputTokens: 55,
      cacheReadTokens: 900,
      cacheWriteTokens: 200,
    });

    // Default claude-sonnet-4-6 has adaptive-default thinking, so complete() routes through completeViaStream()
    const viaStream = await provider.complete([{ role: 'user', content: 'Complete via stream' }], {
      model: 'claude-sonnet-4-6',
      maxTokens: 256,
    });
    assert.equal(viaStream.content, 'Hello stream!');
    assert.equal(viaStream.finishReason, 'stop');
    assert.deepEqual(viaStream.thinking, terminal.thinking);
    assert.deepEqual(viaStream.usage, terminal.usage);
  } finally {
    await srv.close();
  }
});

test('LLMObject complete and stream propagate thinking, resolved model, cache tokens, and estimated costUsd', async () => {
  const srv = await startMockAnthropicServer((req, res) => {
    if (req.url.startsWith('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    if (req.body.stream === true) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(buildSseResponse());
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'msg_complete_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [
          { type: 'thinking', thinking: 'Complete thought', signature: 'sig-c-1' },
          { type: 'text', text: 'Complete reply' },
        ],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cache_read_input_tokens: 800,
          cache_creation_input_tokens: 100,
        },
      }),
    );
  });
  const { rt, llm, probe } = await startRuntime();
  try {
    const provider = new AnthropicProvider({
      apiKey: 'test-key',
      model: 'claude-sonnet-4-6',
      baseUrl: srv.baseUrl,
    });
    llm.registerProvider(provider);

    const completeReply = await probe.ask<LLMCompletionResult & { model?: string }>(llm.id, 'complete', {
      messages: [{ role: 'user', content: 'Say hello' }],
      options: { model: 'claude-sonnet-4-6', maxTokens: 256, effort: 'none' },
      provider: 'anthropic',
    });
    assert.equal(completeReply.content, 'Complete reply');
    assert.equal(completeReply.model, 'claude-sonnet-4-6');
    assert.deepEqual(completeReply.thinking, [
      { type: 'thinking', thinking: 'Complete thought', signature: 'sig-c-1' },
    ]);
    const expectedCompleteCost = estimateCostUsd('anthropic', 'claude-sonnet-4-6', {
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 800,
      cacheWriteTokens: 100,
    });
    assert.ok(expectedCompleteCost !== undefined && expectedCompleteCost > 0);
    assert.equal(completeReply.usage?.inputTokens, 1000);
    assert.equal(completeReply.usage?.outputTokens, 200);
    assert.equal(completeReply.usage?.cacheReadTokens, 800);
    assert.equal(completeReply.usage?.cacheWriteTokens, 100);
    assert.equal(completeReply.usage?.costUsd, expectedCompleteCost);

    probe.chunks = [];
    const streamReply = await probe.ask<LLMCompletionResult & { model?: string }>(llm.id, 'stream', {
      messages: [{ role: 'user', content: 'Stream hello' }],
      options: { model: 'claude-sonnet-4-6', maxTokens: 256 },
      provider: 'anthropic',
    });
    assert.equal(probe.chunks.join(''), 'Hello stream!');
    assert.equal(streamReply.content, 'Hello stream!');
    assert.equal(streamReply.model, 'claude-sonnet-4-6');
    assert.deepEqual(streamReply.thinking, [
      { type: 'thinking', thinking: 'Analyze carefully.', signature: 'sig-stream-1' },
      { type: 'redacted_thinking', data: 'redacted-blob-1' },
    ]);
    const expectedStreamCost = estimateCostUsd('anthropic', 'claude-sonnet-4-6', {
      inputTokens: 1200,
      outputTokens: 55,
      cacheReadTokens: 900,
      cacheWriteTokens: 200,
    });
    assert.ok(expectedStreamCost !== undefined && expectedStreamCost > 0);
    assert.equal(streamReply.usage?.cacheReadTokens, 900);
    assert.equal(streamReply.usage?.cacheWriteTokens, 200);
    assert.equal(streamReply.usage?.costUsd, expectedStreamCost);
  } finally {
    await rt.stop();
    await srv.close();
  }
});

test('LLMObject preserves provider-reported costUsd and reasoningTokens on both complete and stream', async () => {
  class CustomUsageProvider extends AnthropicProvider {
    constructor() {
      super({ apiKey: 'test-key', model: 'claude-sonnet-4-6', baseUrl: 'http://127.0.0.1:1' });
    }
    override async complete(
      _messages: LLMMessage[],
      _options?: LLMCompletionOptions,
    ): Promise<LLMCompletionResult> {
      return {
        content: 'billed-complete',
        finishReason: 'stop',
        thinking: [{ type: 'thinking', thinking: 'direct-thought', signature: 'sig-d' }],
        usage: {
          inputTokens: 500,
          outputTokens: 100,
          cacheReadTokens: 300,
          cacheWriteTokens: 50,
          reasoningTokens: 75,
          costUsd: 0.012345,
        },
      };
    }
    override async *stream(
      _messages: LLMMessage[],
      _options?: LLMCompletionOptions,
    ): AsyncIterable<LLMStreamChunk> {
      yield { content: 'billed-', done: false };
      yield {
        content: 'stream',
        done: true,
        thinking: [{ type: 'thinking', thinking: 'stream-thought', signature: 'sig-s' }],
        usage: {
          inputTokens: 600,
          outputTokens: 120,
          cacheReadTokens: 400,
          cacheWriteTokens: 60,
          reasoningTokens: 90,
          costUsd: 0.054321,
        },
      };
    }
  }

  const { rt, llm, probe } = await startRuntime();
  try {
    llm.registerProvider(new CustomUsageProvider());

    const c = await probe.ask<LLMCompletionResult & { model?: string }>(llm.id, 'complete', {
      messages: [{ role: 'user', content: 'hi' }],
      options: { model: 'claude-sonnet-4-6' },
      provider: 'anthropic',
    });
    assert.equal(c.model, 'claude-sonnet-4-6');
    assert.equal(c.usage?.reasoningTokens, 75);
    assert.equal(c.usage?.costUsd, 0.012345);
    assert.deepEqual(c.thinking, [{ type: 'thinking', thinking: 'direct-thought', signature: 'sig-d' }]);

    const s = await probe.ask<LLMCompletionResult & { model?: string }>(llm.id, 'stream', {
      messages: [{ role: 'user', content: 'hi' }],
      options: { model: 'claude-sonnet-4-6' },
      provider: 'anthropic',
    });
    assert.equal(s.model, 'claude-sonnet-4-6');
    assert.equal(s.usage?.reasoningTokens, 90);
    assert.equal(s.usage?.costUsd, 0.054321);
    assert.deepEqual(s.thinking, [{ type: 'thinking', thinking: 'stream-thought', signature: 'sig-s' }]);
  } finally {
    await rt.stop();
  }
});
