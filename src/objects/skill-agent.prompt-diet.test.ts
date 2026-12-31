import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AbjectId, AbjectMessage } from '../core/types.js';
import type { EnabledSkillSummary } from '../core/skill-types.js';
import type { PromptDietProfile } from './prompt-diet.js';
import {
  SkillAgent,
  resolveSkillAgentPromptDiet,
  formatEnabledSkillsPromptSection,
  formatConnectedMCPServersPromptSection,
  type EnabledMCPServerPromptInfo,
} from './skill-agent.js';

const SAMPLE_SKILLS: EnabledSkillSummary[] = [
  {
    name: 'proton-mail',
    description: 'Read, search, triage, label, and send email in Proton Mail using the configured local bridge and IMAP/SMTP tooling with full folder listing support.',
    instructions: 'Use the local Proton Mail bridge CLI to list, read, and send messages.',
    env: { PROTON_USER: 'secret-user', EMPTY_KEY: '' },
  },
  {
    name: 'ghost-blog',
    description: 'Draft and publish posts to Ghost.',
    instructions: 'Use the Ghost Admin API to draft and publish blog posts.',
  },
];

const SAMPLE_SERVERS: EnabledMCPServerPromptInfo[] = [
  {
    name: 'calendar-mcp',
    description: 'Local calendar integration server exposing event search, creation, update, and free-busy availability lookup across calendars.',
    bridgeId: 'abjects:mcp-bridge-cal',
    tools: [
      {
        name: 'list_events',
        description: 'List calendar events within a date range',
        inputSchema: {
          type: 'object',
          properties: {
            startIso: { type: 'string', description: 'ISO-8601 start timestamp' },
            endIso: { type: 'string', description: 'ISO-8601 end timestamp' },
            calendarId: { type: 'string', description: 'Target calendar identifier' },
          },
          required: ['startIso', 'endIso'],
        },
      },
      {
        name: 'create_event',
        description: 'Create a calendar event with attendees and reminders',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            startIso: { type: 'string' },
            endIso: { type: 'string' },
          },
          required: ['title', 'startIso', 'endIso'],
        },
      },
    ],
  },
];

describe('SkillAgent tier-aware prompt diet (Takeaway 5)', () => {
  it('locks lean profile for smart tier and full profile for non-smart tiers', () => {
    const smartDiet = resolveSkillAgentPromptDiet('smart', 1000);
    assert.equal(smartDiet.profile, 'lean');
    assert.equal(smartDiet.initialTier, 'smart');
    assert.equal(smartDiet.lockedAt, 1000);

    for (const tier of ['balanced', 'fast', 'local', undefined] as const) {
      const diet = resolveSkillAgentPromptDiet(tier, 2000);
      assert.equal(diet.profile, 'full');
      assert.equal(diet.initialTier, tier ?? 'balanced');
      assert.equal(diet.lockedAt, 2000);
    }
  });

  it('formats enabled skills compactly in lean mode and preserves full format for non-smart tiers', () => {
    assert.equal(formatEnabledSkillsPromptSection([], 'lean'), '');
    assert.equal(formatEnabledSkillsPromptSection([], 'full'), '');

    const lean = formatEnabledSkillsPromptSection(SAMPLE_SKILLS, 'lean');
    const full = formatEnabledSkillsPromptSection(SAMPLE_SKILLS, 'full');

    assert.match(lean, /## Available Skills \(read full instructions\/schemas on demand\)/);
    assert.match(lean, /- proton-mail: .*…/);
    assert.match(lean, /- ghost-blog: Draft and publish posts to Ghost\./);
    assert.match(lean, /load_skill/);
    assert.match(lean, /Configured env \(pre-set in shell\): proton-mail \(PROTON_USER\)/);
    assert.doesNotMatch(lean, /secret-user/);
    assert.doesNotMatch(lean, /EMPTY_KEY/);
    assert.doesNotMatch(lean, /### proton-mail/);

    assert.match(full, /## Enabled Skills/);
    assert.match(full, /### proton-mail/);
    assert.match(full, /Load its instructions: \{"action":"load_skill","name":"proton-mail"\}/);
    assert.match(full, /- PROTON_USER \(set\)/);
    assert.ok(lean.length < full.length, `expected lean (${lean.length}) < full (${full.length})`);
  });

  it('defers static MCP tool schemas to on-demand ask discovery in lean mode while keeping full list in full mode', () => {
    assert.equal(formatConnectedMCPServersPromptSection([], 'lean'), '');
    assert.equal(formatConnectedMCPServersPromptSection([], 'full'), '');

    const lean = formatConnectedMCPServersPromptSection(SAMPLE_SERVERS, 'lean');
    const full = formatConnectedMCPServersPromptSection(SAMPLE_SERVERS, 'full');

    assert.match(lean, /## Connected MCP Servers \(discover tool schemas on demand via `ask`\)/);
    assert.match(lean, /- calendar-mcp \(2 tools, bridge: abjects:mcp-bridge-cal\):/);
    assert.match(lean, /Ask `MCPBridge` via the `ask` protocol/);
    assert.doesNotMatch(lean, /list_events/);
    assert.doesNotMatch(lean, /startIso/);
    assert.doesNotMatch(lean, /create_event/);

    assert.match(full, /## Connected MCP Servers\n/);
    assert.match(full, /Available tools:/);
    assert.match(full, /list_events/);
    assert.match(full, /create_event/);
    assert.match(full, /startIso/);
    assert.ok(lean.length < full.length, `expected lean (${lean.length}) < full (${full.length})`);
  });

  it('caches lean and full system prompts independently and clears both on invalidation', async () => {
    const agent = new SkillAgent();
    const calls: string[] = [];
    const internal = agent as unknown as {
      skillRegistryId?: AbjectId;
      cachedSystemPrompts: Map<PromptDietProfile, string>;
      request: <T>(msg: AbjectMessage) => Promise<T>;
      buildSystemPrompt: (profile?: PromptDietProfile) => Promise<string>;
    };

    internal.skillRegistryId = 'abjects:skill-registry' as AbjectId;
    internal.request = async <T>(msg: AbjectMessage): Promise<T> => {
      calls.push(msg.routing.method ?? '');
      if (msg.routing.method === 'getEnabledSkills') {
        return SAMPLE_SKILLS as unknown as T;
      }
      if (msg.routing.method === 'getEnabledMCPServers') {
        return SAMPLE_SERVERS as unknown as T;
      }
      throw new Error(`Unexpected method: ${msg.routing.method}`);
    };

    const leanPrompt = await internal.buildSystemPrompt('lean');
    const fullPrompt = await internal.buildSystemPrompt('full');
    assert.equal(calls.length, 4);

    // Second call for each profile hits its own cache entry.
    assert.equal(await internal.buildSystemPrompt('lean'), leanPrompt);
    assert.equal(await internal.buildSystemPrompt('full'), fullPrompt);
    assert.equal(calls.length, 4);

    // Lean prompt omits eager MCP tool schemas while full prompt retains them.
    assert.doesNotMatch(leanPrompt, /list_events/);
    assert.match(fullPrompt, /list_events/);
    assert.ok(leanPrompt.length < fullPrompt.length);

    // Clearing the cache forces fresh SkillRegistry reads.
    internal.cachedSystemPrompts.clear();
    await internal.buildSystemPrompt('lean');
    assert.equal(calls.length, 6);
  });
});
