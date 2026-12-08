import test from 'node:test';
import assert from 'node:assert/strict';
import { ObjectCreator } from './object-creator.js';

/** An ObjectCreator whose candidateComplete talks to stand-ins, recording what it asked them. */
function creatorWith(state: Record<string, unknown>, live: { source: string; durable?: string }) {
  const creator: any = new ObjectCreator();
  const calls: string[] = [];
  creator.agentAbjectId = 'runtime';
  creator.abjectStoreId = 'store';
  creator.refreshVisionCapability = async () => false;
  creator.refreshDisplay = async () => false;
  creator.sendRequest = async (_to: string, method: string) => {
    calls.push(method);
    if (method === 'persistSnapshot') return { success: true };
    if (method === 'getSource') return live.source;
    if (method === 'getDurableSnapshot') return { source: live.durable ?? live.source };
    throw new Error(`unexpected ${method}`);
  };
  creator.tasks.set('task', { state: { deps: new Map(), turnLog: [], ...state }, callerId: 'caller' });
  const complete = () => creator.handlers.get('candidateComplete')({ routing: { from: 'runtime' }, payload: { taskId: 'task', result: 'Report.' } });
  return { complete, calls };
}

test('an investigate loop that staged a draft but never deployed completes as a report', async () => {
  const { complete, calls } = creatorWith(
    { kind: 'investigate', targetObjectId: 'obj', draftSource: 'sketched fix' },
    { source: 'the object as it was' },
  );
  const result = await complete();
  assert.equal(result.accepted, true, result.reason);
  assert.deepEqual(calls, [], 'nothing was deployed, so there is no revision to persist or compare');
});

test('an investigate loop that deployed is still held to the live and durable revision check', async () => {
  const deployed = { kind: 'investigate', targetObjectId: 'obj', draftSource: 'v2', lastDeployedSource: 'v2', deployTurn: 1, exercisedSinceDeploy: true };
  const matching = creatorWith(deployed, { source: 'v2' });
  const ok = await matching.complete();
  assert.equal(ok.accepted, true, ok.reason);
  assert.deepEqual(matching.calls, ['persistSnapshot', 'getSource', 'getDurableSnapshot']);
  const drifted = creatorWith(deployed, { source: 'v3' });
  const refused = await drifted.complete();
  assert.equal(refused.accepted, false);
  assert.match(refused.reason, /Live and durable source revisions do not match/);
  assert.deepEqual(drifted.calls, ['persistSnapshot', 'getSource', 'getDurableSnapshot']);
});

test('a modify loop with a staged, undeployed draft is still refused', async () => {
  const { complete, calls } = creatorWith(
    { kind: 'modify', targetObjectId: 'obj', draftSource: 'v2', lastDeployedSource: undefined },
    { source: 'v1' },
  );
  const result = await complete();
  assert.equal(result.accepted, false);
  assert.match(result.reason, /NOT deployed/);
  assert.deepEqual(calls, []);
});
