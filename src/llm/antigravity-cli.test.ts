import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { AntigravityCliProvider, AGY_TIER_MODELS, agyModelSupportsVision } from './antigravity-cli.js';
import { peekCachedModels, resetModelDiscoveryCache } from './cli-model-discovery.js';
import { NativeToolAbandonedError, type LLMMessage } from './provider.js';
import { resolveTierModels } from './tier-resolver.js';
import { LLMObject } from '../objects/llm-object.js';

/** A stand-in agy: records the prompt it was given, then reports a denied native tool and no answer. */
async function fakeAgy(root: string, capture: string): Promise<string> {
  const bin = path.join(root, 'fake-agy');
  await fs.writeFile(bin, `#!/usr/bin/env node
const fs = require('node:fs');
let input = '';
process.stdin.on('data', c => { input += c; }).on('end', () => {
  fs.appendFileSync(${JSON.stringify(capture)}, input + '\\n---\\n');
  process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '',
    usage: { input_tokens: 5, output_tokens: 0 }, denied_actions: [{ action: 'read_file', display_name: 'ViewFile' }] } }) + '\\n');
  process.stderr.write('jetski: no output produced — a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied.\\n');
  process.exit(0);
});
`);
  await fs.chmod(bin, 0o755);
  return bin;
}

test('a denied native tool surfaces as NativeToolAbandonedError, names the tool, and rides the provenance', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abject-agy-adapter-'));
  const capture = path.join(root, 'prompts.txt');
  try {
    const provider = new AntigravityCliProvider({ bin: await fakeAgy(root, capture), idleTimeoutMs: 5000 });
    await assert.rejects(provider.complete([{ role: 'user', content: 'Decide the next action.' }]), (err: any) => {
      assert.ok(err instanceof NativeToolAbandonedError, err?.message);
      assert.deepEqual(err.deniedActions, ['read_file']);
      assert.match(err.message, /read_file were denied/);
      return true;
    });

    // Through LLMObject: the guidance is applied and the denial lands on the request provenance.
    const llm: any = new LLMObject();
    const chunks: any[] = [];
    for await (const chunk of llm.meteredStream(provider, [{ role: 'user', content: 'Decide the next action.' }], { tier: 'smart' })) chunks.push(chunk);
    const last = chunks.at(-1);
    assert.equal(last.content, '');
    assert.equal(last.done, true);
    assert.equal(last.execution.nativeAccess, 'denied');
    assert.deepEqual(last.execution.deniedActions, ['read_file']);
    assert.equal(last.execution.promptGuidanceVersion, provider.promptGuidance().version);

    const prompts = (await fs.readFile(capture, 'utf8')).split('\n---\n').filter(Boolean);
    assert.ok(prompts.length >= 2, 'complete and stream each sent at least one prompt');
    const sent = JSON.parse(prompts.at(-1)!);
    const text: string = sent.message.content[0].text;
    assert.match(text, /^System Instructions: [\s\S]*respond from its text alone/, 'prefix joins the system instructions');
    assert.match(text, /Continue with the single JSON action that comes next\.\s*$/, 'suffix is the last thing in the prompt');
    assert.ok(text.indexOf('Decide the next action.') < text.lastIndexOf('provider-native tools'), 'suffix follows the caller text');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

/** Every id AGY_MODELS has ever shipped (git log -p -- src/llm/antigravity-cli.ts), minus `auto`. */
const EVER_SHIPPED_IDS = [
  'claude-opus-4-6-thinking', 'claude-sonnet-4-6', 'gemini-3.1-pro', 'gemini-3.1-pro-high', 'gemini-3.1-pro-low',
  'gemini-3.5-flash-high', 'gemini-3.5-flash-medium', 'gemini-3.5-flash-low', 'gemini-3.6-flash',
  'gemini-3.6-flash-high', 'gemini-3.6-flash-medium', 'gemini-3.6-flash-low', 'gemini-3.6-pro',
  'gemini-3.7-flash-high', 'gemini-3.7-flash-medium', 'gemini-3.7-flash-low', 'gpt-oss-120b-medium',
];

test('every id the catalog ever shipped is either still listed or migrated to a listed id', () => {
  // describe().models is the live `agy models` cache when another test filled it; check the built-in list.
  resetModelDiscoveryCache();
  const desc = new AntigravityCliProvider().describe();
  const listed = new Set(desc.models.map(m => m.id));
  const migrations: Record<string, string> = desc.modelMigrations ?? {};
  for (const [from, to] of Object.entries(migrations)) {
    assert.ok(!listed.has(from), `migration source ${from} is still listed`);
    assert.ok(listed.has(to), `migration target ${to} (from ${from}) is not listed`);
  }
  for (const id of EVER_SHIPPED_IDS) {
    assert.ok(listed.has(id) || id in migrations, `${id} was shipped, is no longer listed, and has no migration`);
  }
  for (const [tier, id] of Object.entries(AGY_TIER_MODELS)) {
    assert.ok(listed.has(id), `tier ${tier} default ${id} is not listed`);
  }
});

test('tierRules: Neon first, then Hydrogen, never Argon, on every catalog shape', () => {
  resetModelDiscoveryCache();
  const desc = new AntigravityCliProvider().describe();
  assert.ok(desc.tierRules, 'AntigravityCliProvider should declare tierRules');
  const pick = (keep: (id: string) => boolean) => {
    const r = resolveTierModels(desc, desc.models.filter(m => keep(m.id)));
    return { smart: r.smart.model, code: r.code.model, balanced: r.balanced.model, fast: r.fast.model };
  };

  // A Neon plan (agy 1.5.20: Neon, Hydrogen, Carbon, Claude; no Argon or 3.8 Flash).
  assert.deepEqual(pick(id => !/argon|3\.8-flash|gpt-oss/.test(id)), {
    smart: 'gemini-4-neon-high', code: 'gemini-4-neon-high',
    balanced: 'gemini-4-neon-medium', fast: 'gemini-4-neon-low',
  });
  // Hydrogen is next when a plan lists no Neon.
  assert.deepEqual(pick(id => !/neon|argon|3\.8-flash/.test(id)), {
    smart: 'gemini-4-hydrogen-high', code: 'gemini-4-hydrogen-high',
    balanced: 'gemini-4-hydrogen-medium', fast: 'gemini-4-hydrogen-low',
  });
  // A plan that lists Argon and 3.8 Flash but no Gemini 4 Neon/Hydrogen/Carbon routes to 3.8 Flash.
  assert.deepEqual(pick(id => !/neon|hydrogen|carbon/.test(id)), {
    smart: 'gemini-3.8-flash-high', code: 'gemini-3.8-flash-high',
    balanced: 'gemini-3.8-flash-medium', fast: 'gemini-3.8-flash-low',
  });
  // A catalog of Argon alone resolves to nothing here: the Neon pin stands, and the
  // call-time check (next test) drops it so agy picks.
  const argonOnly = resolveTierModels(desc, desc.models.filter(m => m.id.includes('argon')));
  for (const r of Object.values(argonOnly)) assert.equal(r.source, 'pinned');
  // A later Gemini line, with none of the named ones listed, is picked up by the family rule over Argon.
  const future = resolveTierModels(desc, [
    { id: 'gemini-5-xenon-high', name: 'Gemini 5 Xenon (High)' },
    { id: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
  ]);
  assert.equal(future.smart.model, 'gemini-5-xenon-high');

  // Whatever subset of the catalog a plan exposes, no tier resolves to Argon.
  const ids = desc.models.map(m => m.id);
  for (let mask = 0; mask < 64; mask++) {
    const families = ['neon', 'hydrogen', 'carbon', 'argon', '3.8-flash', 'claude'].filter((_, i) => mask & (1 << i));
    const r = resolveTierModels(desc, desc.models.filter(m => families.some(f => m.id.includes(f))));
    for (const t of Object.values(r)) assert.ok(!t.model.includes('argon'), `${families.join('+')} -> ${t.model}`);
  }
  assert.ok(ids.includes('gemini-4-argon-high'), 'Argon stays in the catalog: user-selectable, just never routed to');
});

/** A stand-in agy whose `models` lists the given ids (or fails), and which records each --print argv. */
async function fakePlanAgy(root: string, models: string[] | 'fail', argvLog: string): Promise<string> {
  const bin = path.join(root, 'fake-plan-agy');
  await fs.writeFile(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'models') {
  const models = ${JSON.stringify(models)};
  if (models === 'fail') process.exit(1);
  process.stdout.write(models.map(id => id + '\\t' + id).join('\\n') + '\\n');
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + '\\n');
process.stdin.resume().on('end', () => {
  process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok', usage: { input_tokens: 1, output_tokens: 1 } } }) + '\\n');
  process.exit(0);
});
`);
  await fs.chmod(bin, 0o755);
  return bin;
}

test('a tier pin the live catalog lacks is re-resolved from it, never sent to a plan that cannot run it', async () => {
  const modelFlag = async (models: string[] | 'fail', options: Record<string, unknown>) => {
    resetModelDiscoveryCache();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abject-agy-plan-'));
    const argvLog = path.join(root, 'argv.ndjson');
    try {
      const provider = new AntigravityCliProvider({ bin: await fakePlanAgy(root, models, argvLog), idleTimeoutMs: 5000 });
      await provider.complete([{ role: 'user', content: 'hi' }], options);
      for await (const _ of provider.stream([{ role: 'user', content: 'hi' }], options)) { /* drain */ }
      const reported = provider.resolveModel(options);
      const runs = (await fs.readFile(argvLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l) as string[]);
      assert.equal(runs.length, 2);
      const flags = runs.map(a => (a.includes('--model') ? a[a.indexOf('--model') + 1] : undefined));
      assert.equal(flags[0], flags[1], 'complete() and stream() choose the same model');
      assert.equal(reported, flags[0] ?? 'auto', 'resolveModel (what the ledger records) names the model actually sent');
      return flags[0];
    } finally {
      resetModelDiscoveryCache();
      await fs.rm(root, { recursive: true, force: true });
    }
  };
  const neonPlan = ['gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-neon-low', 'gemini-4-hydrogen-high'];
  const argonFlashPlan = ['gemini-4-argon-high', 'gemini-4-argon-medium', 'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low', 'claude-opus-5-5-high'];

  // A plan that lists the pin runs the pin.
  assert.equal(await modelFlag(neonPlan, { tier: 'smart' }), 'gemini-4-neon-high');
  // A plan without Neon gets the ladder's pick from its own catalog, never Argon.
  assert.equal(await modelFlag(argonFlashPlan, { tier: 'smart' }), 'gemini-3.8-flash-high');
  assert.equal(await modelFlag(argonFlashPlan, { tier: 'code' }), 'gemini-3.8-flash-high');
  assert.equal(await modelFlag(argonFlashPlan, { tier: 'fast' }), 'gemini-3.8-flash-low');
  // The pin arriving as an explicit model (LLMObject's recommendation before discovery) is re-resolved the same way.
  assert.equal(await modelFlag(argonFlashPlan, { model: 'gemini-4-neon-medium' }), 'gemini-3.8-flash-medium');
  // Nothing in the catalog fits: agy picks, rather than a model it would reject.
  assert.equal(await modelFlag(['claude-opus-5-5-high'], { tier: 'smart' }), undefined);
  assert.equal(await modelFlag(['gemini-4-argon-high'], { tier: 'smart' }), undefined);
  // A model the person chose is sent as chosen, listed or not.
  assert.equal(await modelFlag(neonPlan, { model: 'gemini-4-argon-high' }), 'gemini-4-argon-high');
  // Discovery failing leaves the pin as it was.
  assert.equal(await modelFlag('fail', { tier: 'smart' }), 'gemini-4-neon-high');
});

test('tripwire (AGY_LIVE=1): every tier finds a model on the installed agy\'s plan, and every listed Gemini id is in the catalog', { skip: process.env.AGY_LIVE !== '1' && 'set AGY_LIVE=1 to check the installed agy' }, async () => {
  resetModelDiscoveryCache();
  const provider = new AntigravityCliProvider();
  // listModels() runs the provider's own `agy models` discovery; a cache entry means it really ran.
  const live = await provider.listModels();
  assert.ok(peekCachedModels('antigravity-cli') !== undefined, '`agy models` discovery did not run (agy missing or failing?)');
  const desc = provider.describe();
  for (const [tier, r] of Object.entries(resolveTierModels(desc, live))) {
    assert.notEqual(r.source, 'pinned', `tier ${tier}: no model on this plan matches AGY_TIER_RULES — update the ladder`);
    assert.ok(!r.model.includes('argon'), `tier ${tier} resolved to Argon`);
  }
  const known = new Set(desc.models.map(m => m.id));
  for (const m of live) {
    if (/^gemini-\d/.test(m.id)) assert.ok(known.has(m.id), `${m.id} is listed by agy but not in AGY_MODELS — add it`);
  }
  resetModelDiscoveryCache();
});

/** Stand-in agy supporting `models`, `acp --stdio`, and `--print` so routing and metadata can be verified offline. */
async function fakeVisionAgy(root: string, logPath: string): Promise<string> {
  const bin = path.join(root, 'fake-vision-agy');
  await fs.writeFile(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);

if (args[0] === 'models') {
  process.stdout.write([
    'gemini-4-neon-high\\tGemini 4 Neon (High)',
    'gemini-4-argon-medium\\tGemini 4 Argon (Medium)',
    'claude-sonnet-5-5-high\\tClaude Sonnet 5.5 (High)',
    'gpt-oss-120b-medium\\tGPT-OSS 120B (Medium)',
  ].join('\\n') + '\\n');
  process.exit(0);
}

if (args[0] === 'acp') {
  const record = { mode: 'acp', args, methods: [], modelId: null, prompt: null };
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    record.methods.push(msg.method);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } }) + '\\n');
    } else if (msg.method === 'session/new') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-1' } }) + '\\n');
    } else if (msg.method === 'session/set_model') {
      record.modelId = msg.params?.modelId ?? null;
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
    } else if (msg.method === 'session/prompt') {
      record.prompt = msg.params?.prompt ?? null;
      fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(record) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I see a test image.' } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 5 } } }) + '\\n');
    }
  });
  return;
}

let input = '';
process.stdin.on('data', c => { input += c; }).on('end', () => {
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ mode: 'print', args, input }) + '\\n');
  process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'plain text reply', usage: { input_tokens: 3, output_tokens: 4 } } }) + '\\n');
  process.exit(0);
});
`);
  await fs.chmod(bin, 0o755);
  return bin;
}

test('vision metadata: auto, Gemini, and Claude models advertise vision: true while gpt-oss stays vision: false', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abject-agy-vision-meta-'));
  const logPath = path.join(root, 'calls.ndjson');
  resetModelDiscoveryCache();
  try {
    const provider = new AntigravityCliProvider({ bin: await fakeVisionAgy(root, logPath), idleTimeoutMs: 5000 });

    // Fallback catalog (describe before discovery)
    const fallback = new Map(provider.describe().models.map(m => [m.id, m.vision]));
    assert.equal(fallback.get('auto'), true);
    assert.equal(fallback.get('gemini-4-argon-high'), true);
    assert.equal(fallback.get('claude-sonnet-5-5-high'), true);
    assert.equal(fallback.get('gpt-oss-120b-medium'), false);

    // Live `agy models` discovery
    const discovered = new Map((await provider.listModels()).map(m => [m.id, m.vision]));
    assert.equal(discovered.get('auto'), true);
    assert.equal(discovered.get('gemini-4-neon-high'), true);
    assert.equal(discovered.get('gemini-4-argon-medium'), true);
    assert.equal(discovered.get('claude-sonnet-5-5-high'), true);
    assert.equal(discovered.get('gpt-oss-120b-medium'), false);

    assert.equal(agyModelSupportsVision('gemini-4-neon-high'), true);
    assert.equal(agyModelSupportsVision('gpt-oss-120b-medium'), false);
  } finally {
    resetModelDiscoveryCache();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('routing: image requests use agy acp --stdio in complete() and stream() while text-only stays on print', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abject-agy-vision-route-'));
  const logPath = path.join(root, 'calls.ndjson');
  try {
    const provider = new AntigravityCliProvider({ bin: await fakeVisionAgy(root, logPath), idleTimeoutMs: 5000 });

    // 1. Text-only complete stays on --print
    const textRes = await provider.complete([{ role: 'user', content: 'Hello text' }], { model: 'gemini-4-argon-high' });
    assert.equal(textRes.content, 'plain text reply');

    // 2. Image complete routes through ACP with explicit model and inline base64 image block
    const imgMessages: LLMMessage[] = [{
      role: 'user',
      content: [
        { type: 'text', text: 'Describe this image' },
        { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' },
      ],
    }];
    const imgRes = await provider.complete(imgMessages, { model: 'gemini-4-neon-high' });
    assert.equal(imgRes.content, 'I see a test image.');
    assert.equal(imgRes.finishReason, 'stop');
    assert.deepEqual(imgRes.usage, { inputTokens: 12, outputTokens: 5 });

    // 3. Image stream routes through ACP and omits session/set_model when model is auto
    const chunks: Array<{ content: string; done: boolean; stopReason?: string; usage?: unknown }> = [];
    for await (const chunk of provider.stream(imgMessages, { model: 'auto' })) chunks.push(chunk);
    assert.equal(chunks.filter(c => !c.done).map(c => c.content).join(''), 'I see a test image.');
    const terminal = chunks.at(-1)!;
    assert.equal(terminal.done, true);
    assert.equal(terminal.stopReason, 'stop');

    const records = (await fs.readFile(logPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    assert.equal(records.length, 3);
    assert.equal(records[0].mode, 'print');
    assert.ok(!records[0].args.includes('acp'));
    assert.ok(records[0].args.some((a: string) => a === '-p' || a === '--print' || a.includes('stream-json')));

    assert.equal(records[1].mode, 'acp');
    assert.deepEqual(records[1].args, ['acp', '--stdio']);
    assert.equal(records[1].modelId, 'gemini-4-neon-high');
    assert.ok(records[1].prompt.some((b: any) => b.type === 'image' && b.mimeType === 'image/png' && b.data === 'iVBORw0KGgo='));

    assert.equal(records[2].mode, 'acp');
    assert.deepEqual(records[2].args, ['acp', '--stdio']);
    assert.ok(!records[2].methods.includes('session/set_model'), 'auto model must omit session/set_model');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
