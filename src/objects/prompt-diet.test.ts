import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  selectPromptDietProfile,
  lockPromptDiet,
  shouldInjectVocabularyReminder,
  renderResponseFormatBlock,
  renderLargePayloadsBlock,
  renderPredictionBlock,
  renderSystemPrimerBlock,
  renderObjectIdentityBlock,
  renderPrivateRefusalsBlock,
  renderMemoryToolsBlock,
  renderAskUserBlock,
  renderSubmitJobBlock,
  renderGoalContextBlock,
  renderPruneContextBlock,
  renderActionVocabularyBlock,
  buildStaticRuntimeBlocks,
  classifyPatternPriority,
  extractPatternSummary,
  renderPatternsBlock,
  formatCompactSkillSummaries,
  buildEphemeralTailOverlay,
  applyEphemeralTailOverlay,
  partitionPromptBlocks,
  measurePromptBlocks,
  compareStaticPromptDiet,
  type ActionSpecLike,
  type ChatMessageLike,
  type PatternEntryLike,
  type PromptBlockLike,
  type SkillSummaryLike,
} from './prompt-diet.js';

describe('prompt-diet profile selection and locking', () => {
  it('selects lean for smart tier and full for other or undefined tiers', () => {
    assert.equal(selectPromptDietProfile('smart'), 'lean');
    assert.equal(selectPromptDietProfile('balanced'), 'full');
    assert.equal(selectPromptDietProfile('fast'), 'full');
    assert.equal(selectPromptDietProfile('code'), 'full');
    assert.equal(selectPromptDietProfile(undefined), 'full');
  });

  it('locks prompt diet immutably at conversation start to protect KV cache prefix', () => {
    const locked = lockPromptDiet('smart', 1700000000000);
    assert.equal(locked.profile, 'lean');
    assert.equal(locked.initialTier, 'smart');
    assert.equal(locked.lockedAt, 1700000000000);
    assert.equal(Object.isFrozen(locked), true);

    const fallback = lockPromptDiet(undefined, 0);
    assert.equal(fallback.profile, 'full');
    assert.equal(fallback.initialTier, 'balanced');
    assert.equal(fallback.lockedAt, 0);

    assert.throws(() => lockPromptDiet('smart', -1));
    assert.throws(() => lockPromptDiet('smart', Number.NaN));
  });

  it('injects vocabulary reminder strictly on _reparse retries', () => {
    assert.equal(shouldInjectVocabularyReminder(false), false);
    assert.equal(shouldInjectVocabularyReminder(true), true);
    assert.equal(shouldInjectVocabularyReminder({}), false);
    assert.equal(shouldInjectVocabularyReminder({ isReparseRetry: false }), false);
    assert.equal(shouldInjectVocabularyReminder({ isReparseRetry: true }), true);
  });
});

describe('static runtime blocks preserve learning, ask-protocol discovery, and scrum contracts', () => {
  const sampleActions: ActionSpecLike[] = [
    { name: 'read', params: 'path, offset?, limit?', summary: 'Read a file relative to project root', example: '{"action":"read","path":"src/a.ts"}' },
    { name: 'edit', params: 'path, edits', summary: 'Apply targeted edits to a file' },
  ];

  it('preserves full Prediction/Learning fields in both lean and full profiles', () => {
    for (const profile of ['lean', 'full'] as const) {
      const pred = renderPredictionBlock(profile);
      for (const requiredToken of ['expect', 'confidence', 'basis', 'patterns', 'lastPrediction']) {
        assert.ok(pred.includes(requiredToken), `${profile} prediction block missing ${requiredToken}`);
      }
      const mem = renderMemoryToolsBlock(profile);
      assert.ok(mem.includes('remember'));
      assert.ok(mem.includes('recall'));
    }
    assert.ok(renderPredictionBlock('lean').length < renderPredictionBlock('full').length);
    assert.ok(renderMemoryToolsBlock('lean').length < renderMemoryToolsBlock('full').length);
  });

  it('preserves Abject native ask-protocol and Registry on-demand discovery without duplication', () => {
    for (const profile of ['lean', 'full'] as const) {
      const primer = renderSystemPrimerBlock(profile);
      assert.ok(primer.includes('Registry'), `${profile} primer missing Registry`);
      assert.ok(primer.toLowerCase().includes('ask'), `${profile} primer missing ask protocol`);
      const job = renderSubmitJobBlock(profile);
      for (const fn of ['submit_job', 'await', 'call', 'dep', 'find', 'ask']) {
        assert.ok(job.includes(fn), `${profile} submit_job block missing ${fn}`);
      }
    }
    assert.ok(renderSystemPrimerBlock('lean').length < renderSystemPrimerBlock('full').length);
  });

  it('preserves Scrum/GoalManager collaboration and durable object identity contracts', () => {
    const goalId = 'goal-test-1234';
    for (const profile of ['lean', 'full'] as const) {
      const goalBlock = renderGoalContextBlock(profile, goalId);
      assert.ok(goalBlock.includes(goalId));
      assert.ok(goalBlock.includes('GoalManager'));
      assert.ok(goalBlock.includes('writeGoalData'));
      assert.ok(goalBlock.includes('readGoalData'));
      const idBlock = renderObjectIdentityBlock(profile);
      assert.ok(idBlock.includes('AbjectId'));
      const privBlock = renderPrivateRefusalsBlock(profile);
      assert.ok(privBlock.toLowerCase().includes('private'));
    }
  });

  it('renders response format, large payloads, ask_user, prune_context, and action vocabulary blocks cleanly', () => {
    const rfLean = renderResponseFormatBlock('lean', { allowBatching: true });
    const rfFull = renderResponseFormatBlock('full', { allowBatching: true });
    assert.ok(rfLean.includes('reasoning') && rfLean.includes('say'));
    assert.ok(rfLean.length < rfFull.length);

    const lpLean = renderLargePayloadsBlock('lean');
    const lpFull = renderLargePayloadsBlock('full');
    assert.ok(lpLean.includes('read_chunk') && lpLean.includes('submit_job'));
    assert.ok(lpLean.length < lpFull.length);

    const askNonBlocking = renderAskUserBlock('lean', { nonBlockingDefault: true });
    const askBlocking = renderAskUserBlock('lean', { nonBlockingDefault: false });
    assert.ok(askNonBlocking.includes('ask_user'));
    assert.ok(askBlocking.includes('ask_user'));
    assert.notEqual(askNonBlocking, askBlocking);

    const pruneLean = renderPruneContextBlock('lean');
    const pruneFull = renderPruneContextBlock('full');
    assert.ok(pruneLean.includes('prune_context'));
    assert.ok(pruneFull.includes('prune_context'));
    assert.ok(pruneLean.length <= pruneFull.length);

    const vocabLean = renderActionVocabularyBlock('lean', sampleActions);
    const vocabFull = renderActionVocabularyBlock('full', sampleActions);
    assert.ok(vocabLean.includes('read') && vocabLean.includes('edit'));
    assert.ok(vocabFull.includes('read') && vocabFull.includes('edit'));
    assert.ok(vocabLean.length <= vocabFull.length);
  });

  it('builds cache-stable static blocks and achieves measurable prompt diet reduction in lean mode', () => {
    const opts = {
      goalId: '3238b4db-8b70-4345-94a5-4763a211599f',
      allowBatching: true,
      includePruneContext: true,
      nonBlockingAskUser: true,
      actions: sampleActions,
    };
    const leanBlocks = buildStaticRuntimeBlocks('lean', opts);
    const fullBlocks = buildStaticRuntimeBlocks('full', opts);

    assert.ok(leanBlocks.length >= 8);
    assert.equal(leanBlocks.length, fullBlocks.length);
    assert.ok(leanBlocks.every(b => b.stable === true));
    assert.ok(fullBlocks.every(b => b.stable === true));

    const cmp = compareStaticPromptDiet(opts);
    assert.ok(cmp.fullChars > cmp.leanChars, `expected lean (${cmp.leanChars}) < full (${cmp.fullChars})`);
    assert.equal(cmp.savedChars, cmp.fullChars - cmp.leanChars);
    assert.ok(cmp.reductionRatio > 0.25, `expected meaningful diet reduction, got ${cmp.reductionRatio}`);
    assert.equal(cmp.perBlock.length, fullBlocks.length);
  });
});

describe('pattern priority classification and compact recall pointers', () => {
  const makePattern = (id: string, title: string, source: PatternEntryLike['source'], via?: string): PatternEntryLike => ({
    id,
    title,
    source,
    via,
    content: `# ${title}\n\n## Context\nSome context describing when ${title} applies across multi-agent goals.\n\n## Forces\nNaive approaches skip verification and repeat expensive work or corrupt shared state.\n\n## Therefore\nAlways verify ${title} before mutating state.\n\n## Evidence\nObserved across multiple prior goals with repeatable outcomes.`,
  });

  it('classifies assigned and top-N matched patterns as full, linked and overflow as pointer in lean mode', () => {
    const patterns: PatternEntryLike[] = [
      makePattern('p-assigned', 'PLAN RULE', 'assigned'),
      makePattern('p-m1', 'MATCH ONE', 'matched'),
      makePattern('p-m2', 'MATCH TWO', 'matched'),
      makePattern('p-m3', 'MATCH THREE', 'matched'),
      makePattern('p-m4', 'MATCH FOUR', 'matched'),
      makePattern('p-link', 'LINKED ONE', 'linked', 'MATCH ONE'),
    ];

    const lean = classifyPatternPriority(patterns, 'lean', { maxFullMatched: 3 });
    assert.deepEqual(
      lean.map(x => [x.pattern.id, x.mode]),
      [
        ['p-assigned', 'full'],
        ['p-m1', 'full'],
        ['p-m2', 'full'],
        ['p-m3', 'full'],
        ['p-m4', 'pointer'],
        ['p-link', 'pointer'],
      ],
    );

    const full = classifyPatternPriority(patterns, 'full', { maxFullMatched: 1 });
    assert.ok(full.every(x => x.mode === 'full'));
  });

  it('extracts concise 1-line summaries preferring ## Therefore', () => {
    const summary = extractPatternSummary(
      '# TITLE\n\n## Context\nLong context.\n\n## Therefore\nCheck the live store first.\nSecond line.\n\n## Evidence\nDetails.',
    );
    assert.equal(summary, 'Check the live store first.');

    const fallback = extractPatternSummary('# Only Heading\nPlain fallback line here.');
    assert.equal(fallback, 'Plain fallback line here.');

    const truncated = extractPatternSummary('## Therefore\n' + 'word '.repeat(50), 40);
    assert.ok(truncated.length <= 40);
    assert.ok(truncated.endsWith('…'));

    assert.equal(extractPatternSummary(''), 'Fetch full pattern via recall { id }.');
    assert.throws(() => extractPatternSummary('abc', 10));
  });

  it('renders full assigned/matched patterns and 1-line recall { id } pointers while preserving all P# labels', () => {
    const patterns: PatternEntryLike[] = [
      { ...makePattern('id-1', 'ASSIGNED PATTERN', 'assigned'), label: 'P1', counterexamples: ['ce-1'] },
      { ...makePattern('id-2', 'MATCHED PATTERN', 'matched'), label: 'P2' },
      { ...makePattern('id-3', 'LINKED PATTERN', 'linked', 'MATCHED PATTERN'), label: 'P3' },
    ];

    const empty = renderPatternsBlock([], 'lean');
    assert.deepEqual(empty, { text: '', fullIds: [], pointerIds: [] });

    const lean = renderPatternsBlock(patterns, 'lean', { maxFullMatched: 1 });
    assert.deepEqual(lean.fullIds, ['id-1', 'id-2']);
    assert.deepEqual(lean.pointerIds, ['id-3']);
    assert.ok(lean.text.includes('[P1]') && lean.text.includes('id=id-1'));
    assert.ok(lean.text.includes('Recent counterexamples: ce-1'));
    assert.ok(lean.text.includes('[P2]') && lean.text.includes('id=id-2'));
    assert.ok(lean.text.includes('[P3] LINKED PATTERN'));
    assert.ok(lean.text.includes('recall {"id":"id-3"}'));
    assert.ok(!lean.text.includes('when LINKED PATTERN applies'));

    const full = renderPatternsBlock(patterns, 'full');
    assert.deepEqual(full.fullIds, ['id-1', 'id-2', 'id-3']);
    assert.deepEqual(full.pointerIds, []);
    assert.ok(lean.text.length < full.text.length);
  });
});

describe('compact skill summaries, ephemeral tail overlay, and measurement helpers', () => {
  it('formats enabled skills as compact 1-line summaries', () => {
    const skills: SkillSummaryLike[] = [
      { name: 'git-review', description: 'Review diffs and group commits cleanly.', enabled: true, source: 'builtin' },
      { name: 'disabled-skill', description: 'Should be skipped by default.', enabled: false },
      { name: 'long-skill', description: 'A '.repeat(80) + 'description', enabled: true },
    ];
    const out = formatCompactSkillSummaries(skills, { maxDescChars: 50 });
    assert.ok(out.includes('- git-review [builtin]: Review diffs and group commits cleanly.'));
    assert.ok(!out.includes('disabled-skill'));
    assert.ok(out.includes('- long-skill: '));
    assert.ok(out.includes('…'));

    const withDisabled = formatCompactSkillSummaries(skills, { includeDisabled: true });
    assert.ok(withDisabled.includes('disabled-skill'));
    assert.equal(formatCompactSkillSummaries([]), '');
  });

  it('builds ephemeral tail overlay with knowledgeInView, conditional prune nudge, and _reparse-only vocabulary', () => {
    const normal = buildEphemeralTailOverlay({
      goalNotesLine: 'User note: protect learning system.',
      knowledgeInView: ['K1', 'K2', 'P1'],
      budgetRatio: 0.25,
      isReparseRetry: false,
      reparseVocabulary: 'VALID ACTIONS: read, edit, done',
      resourceFooter: 'turn 4 | 12k ctx | 9k cached | $0.03 | 11s',
    });
    assert.ok(normal.includes('User note: protect learning system.'));
    assert.ok(normal.includes('In view: K1, K2, P1.'));
    assert.ok(!normal.includes('prune_context'), 'should not nudge below threshold');
    assert.ok(!normal.includes('VALID ACTIONS'), 'must not inject vocabulary on normal turn');
    assert.ok(normal.includes('turn 4 | 12k ctx'));

    const retryHighBudget = buildEphemeralTailOverlay({
      budgetRatio: 0.45,
      pruneNudgeThreshold: 0.4,
      isReparseRetry: true,
      reparseVocabulary: 'VALID ACTIONS: read, edit, done',
      extraLines: ['Step 12/25'],
    });
    assert.ok(retryHighBudget.includes('Context budget at 45%: use prune_context'));
    assert.ok(retryHighBudget.includes('VALID ACTIONS: read, edit, done'));
    assert.ok(retryHighBudget.includes('Step 12/25'));

    assert.equal(buildEphemeralTailOverlay({}), '');
  });

  it('applies ephemeral tail overlay without mutating conversation history or early prefixes', () => {
    const original: ChatMessageLike[] = [
      { role: 'system', content: 'STATIC SYSTEM PREFIX' },
      { role: 'user', content: 'Initial task prompt' },
      { role: 'assistant', content: '{"action":"read","path":"a.ts"}' },
      { role: 'user', content: 'File contents here' },
    ];
    const snapshotBefore = JSON.stringify(original);

    const withOverlay = applyEphemeralTailOverlay(original, 'In view: K1.\nturn 2 | 4k ctx');
    assert.equal(JSON.stringify(original), snapshotBefore, 'must not mutate original messages');
    assert.equal(withOverlay.length, original.length);
    assert.equal(withOverlay[0].content, 'STATIC SYSTEM PREFIX');
    assert.equal(withOverlay[1].content, 'Initial task prompt');
    assert.equal(withOverlay[2].content, original[2].content);
    assert.equal(withOverlay[3].content, 'File contents here\n\nIn view: K1.\nturn 2 | 4k ctx');

    // Multimodal content array on trailing user message
    const multi: ChatMessageLike[] = [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: [{ type: 'text', text: 'See image' }] },
    ];
    const multiOut = applyEphemeralTailOverlay(multi, 'Footer');
    assert.equal((multi[1].content as unknown[]).length, 1);
    assert.equal((multiOut[1].content as unknown[]).length, 2);

    // Trailing assistant message gets a new user message appended
    const afterAssistant: ChatMessageLike[] = [
      { role: 'system', content: 'SYS' },
      { role: 'assistant', content: 'Working' },
    ];
    const appended = applyEphemeralTailOverlay(afterAssistant, 'Footer');
    assert.equal(afterAssistant.length, 2);
    assert.equal(appended.length, 3);
    assert.equal(appended[2].role, 'user');
    assert.equal(appended[2].content, 'Footer');

    // Empty overlay returns shallow clone
    const unchanged = applyEphemeralTailOverlay(original, '   ');
    assert.notEqual(unchanged, original);
    assert.deepEqual(unchanged, original);
  });

  it('partitions and measures stable vs volatile prompt blocks', () => {
    const blocks: PromptBlockLike[] = [
      { key: 'a', text: '12345678', stable: true },
      { key: 'b', text: '1234', stable: false },
      { key: 'c', text: '12345', stable: true },
    ];
    const { stable, volatile } = partitionPromptBlocks(blocks);
    assert.deepEqual(stable.map(b => b.key), ['a', 'c']);
    assert.deepEqual(volatile.map(b => b.key), ['b']);

    const m = measurePromptBlocks(blocks);
    assert.equal(m.stableChars, 13);
    assert.equal(m.volatileChars, 4);
    assert.equal(m.totalChars, 17);
    assert.equal(m.estimatedTokens, 5);
    assert.equal(m.blockCount, 3);
  });
});
