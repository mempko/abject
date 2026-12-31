import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { ContractViolation } from '../core/contracts.js';
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_FILE_COUNT,
  DEFAULT_MAX_SNAPSHOTS,
  DEFAULT_SHADOW_EXCLUDES,
  SNAPSHOT_GIT_TIMEOUT_MS,
  WorkspaceSnapshotManager,
} from './workspace-snapshots.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_INDEX_FILE;
  env.GIT_TERMINAL_PROMPT = '0';
  const { stdout } = await execFileAsync('git', args, { cwd, env, encoding: 'utf8' });
  return stdout;
}

async function sha256File(filePath: string): Promise<string> {
  const buf = await fs.readFile(filePath);
  return createHash('sha256').update(buf).digest('hex');
}

async function initUserGitRepo(dir: string): Promise<void> {
  await runGit(dir, ['init', '--quiet']);
  await runGit(dir, ['config', 'user.name', 'Test User']);
  await runGit(dir, ['config', 'user.email', 'test@example.com']);
  await runGit(dir, ['config', 'commit.gpgsign', 'false']);
  await fs.writeFile(path.join(dir, 'README.md'), '# Sample Project\n', 'utf8');
  await fs.writeFile(path.join(dir, 'keep.txt'), 'initial\n', 'utf8');
  await runGit(dir, ['add', '.']);
  await runGit(dir, ['commit', '-m', 'initial commit', '--quiet']);
}

describe('WorkspaceSnapshotManager', () => {
  let tmpBase: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'abject-ws-snap-test-'));
    dataDir = path.join(tmpBase, 'abjects-data');
  });

  afterEach(async () => {
    await fs.rm(tmpBase, { recursive: true, force: true });
  });

  it('exports expected default limits and exclusion patterns', () => {
    assert.equal(SNAPSHOT_GIT_TIMEOUT_MS, 30_000);
    assert.equal(DEFAULT_MAX_SNAPSHOTS, 100);
    assert.equal(DEFAULT_MAX_FILE_BYTES, 1_048_576);
    assert.equal(DEFAULT_MAX_FILE_COUNT, 2_000);
    assert.ok(DEFAULT_SHADOW_EXCLUDES.includes('.git/'));
    assert.ok(DEFAULT_SHADOW_EXCLUDES.includes('node_modules/'));
    assert.ok(DEFAULT_SHADOW_EXCLUDES.includes('dist/'));
    assert.ok(DEFAULT_SHADOW_EXCLUDES.includes('*.log'));
  });

  it('captures, lists, diffs, and restores a git repo without touching .git/index, HEAD, refs, status, or stash', async () => {
    const repoDir = path.join(tmpBase, 'user-repo');
    await fs.mkdir(repoDir, { recursive: true });
    await initUserGitRepo(repoDir);

    // Create a stash entry so we can verify git stash is never disturbed.
    await fs.writeFile(path.join(repoDir, 'keep.txt'), 'stashed change\n', 'utf8');
    await runGit(repoDir, ['stash', 'push', '-m', 'user wip stash', '--quiet']);

    // Create a staged change, an unstaged change, and an untracked file.
    await fs.writeFile(path.join(repoDir, 'staged.txt'), 'staged content\n', 'utf8');
    await runGit(repoDir, ['add', 'staged.txt']);
    await fs.writeFile(path.join(repoDir, 'keep.txt'), 'unstaged edit v1\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'notes.txt'), 'untracked note v1\n', 'utf8');

    // Record baseline user git state.
    const indexPath = path.join(repoDir, '.git', 'index');
    const beforeIndexHash = await sha256File(indexPath);
    const beforeHeadFile = await fs.readFile(path.join(repoDir, '.git', 'HEAD'), 'utf8');
    const beforeHeadOid = (await runGit(repoDir, ['rev-parse', 'HEAD'])).trim();
    const beforeRefs = await runGit(repoDir, ['for-each-ref']);
    const beforeStatus = await runGit(repoDir, ['status', '--porcelain=v1']);
    const beforeStash = await runGit(repoDir, ['stash', 'list']);
    assert.ok(beforeStash.includes('user wip stash'));

    const mgr = new WorkspaceSnapshotManager({ dataDir });
    const shadowPath = await mgr.ensureShadowRepo(repoDir);
    assert.ok(shadowPath.startsWith(path.join(dataDir, 'snapshots')));
    assert.ok(!shadowPath.startsWith(repoDir));

    // Verify objects/info/alternates points to the user's .git/objects directory.
    const alternates = (await fs.readFile(path.join(shadowPath, 'objects', 'info', 'alternates'), 'utf8')).trim();
    const expectedUserObjects = path.join(await fs.realpath(repoDir), '.git', 'objects');
    assert.equal(alternates, expectedUserObjects);

    const cap1 = await mgr.capture(repoDir, { projectName: 'Sample', taskId: 't-1', note: 'before edits' });
    assert.equal(cap1.captured, true);
    assert.ok(cap1.entry);
    assert.equal(cap1.entry.kind, 'checkpoint');
    assert.equal(cap1.entry.taskId, 't-1');
    assert.equal(cap1.entry.parentHash, null);

    // Verify zero mutation to user's git metadata or status after capture/list/diff/prune.
    assert.equal(await sha256File(indexPath), beforeIndexHash);
    assert.equal(await fs.readFile(path.join(repoDir, '.git', 'HEAD'), 'utf8'), beforeHeadFile);
    assert.equal((await runGit(repoDir, ['rev-parse', 'HEAD'])).trim(), beforeHeadOid);
    assert.equal(await runGit(repoDir, ['for-each-ref']), beforeRefs);
    assert.equal(await runGit(repoDir, ['status', '--porcelain=v1']), beforeStatus);
    assert.equal(await runGit(repoDir, ['stash', 'list']), beforeStash);

    // Modify working tree, then restore to cap1 and verify .git metadata is STILL untouched.
    await fs.writeFile(path.join(repoDir, 'keep.txt'), 'mutated by agent\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'notes.txt'), 'mutated untracked\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'agent-added.txt'), 'new file\n', 'utf8');

    const diffWt = await mgr.diff(repoDir, cap1.entry.id, { against: 'working-tree' });
    assert.ok(diffWt.diff.includes('mutated by agent'));
    assert.ok(diffWt.stat.includes('keep.txt'));

    const restored = await mgr.restore(repoDir, cap1.entry.id);
    assert.equal(restored.restoredId, cap1.entry.id);
    assert.ok(restored.preUndoSnapshotId);
    assert.equal(restored.removedFiles, 1);
    assert.ok(restored.restoredFiles >= 2);

    assert.equal(await fs.readFile(path.join(repoDir, 'keep.txt'), 'utf8'), 'unstaged edit v1\n');
    assert.equal(await fs.readFile(path.join(repoDir, 'notes.txt'), 'utf8'), 'untracked note v1\n');
    await assert.rejects(fs.access(path.join(repoDir, 'agent-added.txt')));

    // Even after restore, user's .git/index, HEAD, refs, status, and stash match baseline.
    assert.equal(await sha256File(indexPath), beforeIndexHash);
    assert.equal(await fs.readFile(path.join(repoDir, '.git', 'HEAD'), 'utf8'), beforeHeadFile);
    assert.equal((await runGit(repoDir, ['rev-parse', 'HEAD'])).trim(), beforeHeadOid);
    assert.equal(await runGit(repoDir, ['for-each-ref']), beforeRefs);
    assert.equal(await runGit(repoDir, ['status', '--porcelain=v1']), beforeStatus);
    assert.equal(await runGit(repoDir, ['stash', 'list']), beforeStash);
  });

  it('supports non-git workspaces without alternates and supports full capture/diff/restore', async () => {
    const plainDir = path.join(tmpBase, 'plain-workspace');
    await fs.mkdir(path.join(plainDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(plainDir, 'src', 'index.ts'), 'export const v = 1;\n', 'utf8');

    const mgr = new WorkspaceSnapshotManager({ dataDir });
    const shadowPath = await mgr.ensureShadowRepo(plainDir);
    await assert.rejects(fs.access(path.join(shadowPath, 'objects', 'info', 'alternates')));

    const s1 = await mgr.capture(plainDir, { projectName: 'Plain', note: 'v1' });
    assert.equal(s1.captured, true);
    assert.ok(s1.entry);

    await fs.writeFile(path.join(plainDir, 'src', 'index.ts'), 'export const v = 2;\n', 'utf8');
    await fs.writeFile(path.join(plainDir, 'src', 'extra.ts'), 'export const extra = true;\n', 'utf8');
    const s2 = await mgr.capture(plainDir, { projectName: 'Plain', note: 'v2' });
    assert.equal(s2.captured, true);
    assert.ok(s2.entry);
    assert.equal(s2.entry.parentHash, s1.entry.commitHash);
    assert.equal(s2.entry.changedFiles, 2);

    const diffParent = await mgr.diff(plainDir, s2.entry.id, { against: 'parent' });
    assert.ok(diffParent.diff.includes('-export const v = 1;'));
    assert.ok(diffParent.diff.includes('+export const v = 2;'));

    const diffBetween = await mgr.diff(plainDir, s2.entry.id, { against: s1.entry.id });
    assert.ok(diffBetween.diff.includes('extra.ts'));

    const restoreRes = await mgr.restore(plainDir, s1.entry.id);
    assert.equal(restoreRes.restoredId, s1.entry.id);
    assert.equal(restoreRes.removedFiles, 1);
    assert.equal(await fs.readFile(path.join(plainDir, 'src', 'index.ts'), 'utf8'), 'export const v = 1;\n');
    await assert.rejects(fs.access(path.join(plainDir, 'src', 'extra.ts')));
  });

  it('respects .gitignore, .git/info/exclude, dependency directories, and extraExcludes, and never deletes them on restore', async () => {
    const repoDir = path.join(tmpBase, 'ignore-repo');
    await fs.mkdir(path.join(repoDir, 'node_modules', 'dep'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'dist'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'sub'), { recursive: true });
    await initUserGitRepo(repoDir);

    await fs.writeFile(path.join(repoDir, '.gitignore'), '*.secret\nignored-dir/\n', 'utf8');
    await fs.writeFile(path.join(repoDir, '.git', 'info', 'exclude'), 'local-only.txt\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'sub', '.gitignore'), 'nested.tmp\n', 'utf8');

    await fs.writeFile(path.join(repoDir, 'app.ts'), 'console.log(1);\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'api.secret'), 'top-secret\n', 'utf8');
    await fs.mkdir(path.join(repoDir, 'ignored-dir'), { recursive: true });
    await fs.writeFile(path.join(repoDir, 'ignored-dir', 'cache.bin'), 'cache\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'local-only.txt'), 'local\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'sub', 'nested.tmp'), 'tmp\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'dist', 'bundle.js'), 'bundle\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'debug.log'), 'log line\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'custom.bak'), 'backup\n', 'utf8');

    const mgr = new WorkspaceSnapshotManager({ dataDir, extraExcludes: ['*.bak'] });
    const s1 = await mgr.capture(repoDir, { projectName: 'IgnoreTest', note: 'base' });
    assert.equal(s1.captured, true);
    assert.ok(s1.entry);

    // Inspect files stored in snapshot tree via shadow git ls-tree.
    const shadowPath = await mgr.getShadowRepoPath(repoDir);
    const treeFiles = (await runGit(repoDir, ['--git-dir=' + shadowPath, 'ls-tree', '-r', '--name-only', s1.entry.treeHash]))
      .trim()
      .split('\n');
    assert.ok(treeFiles.includes('app.ts'));
    assert.ok(!treeFiles.includes('api.secret'));
    assert.ok(!treeFiles.includes('ignored-dir/cache.bin'));
    assert.ok(!treeFiles.includes('local-only.txt'));
    assert.ok(!treeFiles.includes('sub/nested.tmp'));
    assert.ok(!treeFiles.includes('node_modules/dep/index.js'));
    assert.ok(!treeFiles.includes('dist/bundle.js'));
    assert.ok(!treeFiles.includes('debug.log'));
    assert.ok(!treeFiles.includes('custom.bak'));

    // Add a new ignored file + a new tracked file after s1, then restore s1.
    await fs.writeFile(path.join(repoDir, 'later.secret'), 'still-keep\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'node_modules', 'dep', 'new.js'), 'keep-dep\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'tracked-added.ts'), 'remove-me\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'app.ts'), 'console.log(2);\n', 'utf8');

    const res = await mgr.restore(repoDir, s1.entry.id);
    assert.equal(res.removedFiles, 1);
    assert.equal(await fs.readFile(path.join(repoDir, 'app.ts'), 'utf8'), 'console.log(1);\n');
    await assert.rejects(fs.access(path.join(repoDir, 'tracked-added.ts')));

    // All gitignored and excluded files survive restore untouched.
    assert.equal(await fs.readFile(path.join(repoDir, 'api.secret'), 'utf8'), 'top-secret\n');
    assert.equal(await fs.readFile(path.join(repoDir, 'later.secret'), 'utf8'), 'still-keep\n');
    assert.equal(await fs.readFile(path.join(repoDir, 'node_modules', 'dep', 'new.js'), 'utf8'), 'keep-dep\n');
    assert.equal(await fs.readFile(path.join(repoDir, 'debug.log'), 'utf8'), 'log line\n');
    assert.equal(await fs.readFile(path.join(repoDir, 'custom.bak'), 'utf8'), 'backup\n');
  });

  it('skips files larger than maxFileBytes (>1 MiB default) and preserves them across restore', async () => {
    const workDir = path.join(tmpBase, 'large-file-ws');
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(path.join(workDir, 'small.txt'), 'small v1\n', 'utf8');
    await fs.writeFile(path.join(workDir, 'big.bin'), Buffer.alloc(DEFAULT_MAX_FILE_BYTES + 1024, 0x61));

    const mgr = new WorkspaceSnapshotManager({ dataDir });
    const cap = await mgr.capture(workDir, { projectName: 'LargeTest', note: 'with big file' });
    assert.equal(cap.captured, true);
    assert.ok(cap.entry);
    assert.deepEqual(cap.skippedLargeFiles, ['big.bin']);
    assert.deepEqual(cap.entry.skippedLargeFiles, ['big.bin']);

    // Verify big.bin is absent from shadow tree but stays on disk after restore.
    const shadowPath = await mgr.getShadowRepoPath(workDir);
    const treeFiles = (await runGit(workDir, ['--git-dir=' + shadowPath, 'ls-tree', '-r', '--name-only', cap.entry.treeHash]))
      .trim()
      .split('\n');
    assert.deepEqual(treeFiles, ['small.txt']);

    await fs.writeFile(path.join(workDir, 'small.txt'), 'small v2\n', 'utf8');
    await fs.writeFile(path.join(workDir, 'big2.bin'), Buffer.alloc(DEFAULT_MAX_FILE_BYTES + 512, 0x62));
    await mgr.restore(workDir, cap.entry.id);

    assert.equal(await fs.readFile(path.join(workDir, 'small.txt'), 'utf8'), 'small v1\n');
    assert.equal((await fs.stat(path.join(workDir, 'big.bin'))).size, DEFAULT_MAX_FILE_BYTES + 1024);
    assert.equal((await fs.stat(path.join(workDir, 'big2.bin'))).size, DEFAULT_MAX_FILE_BYTES + 512);
  });

  it('aborts capture cleanly when non-ignored candidate count exceeds maxFileCount while ignoring excluded dirs', async () => {
    const workDir = path.join(tmpBase, 'many-files-ws');
    await fs.mkdir(path.join(workDir, 'node_modules', 'bigpkg'), { recursive: true });
    // Put 25 files inside node_modules (excluded) and 3 tracked files -> must succeed under limit 10.
    for (let i = 0; i < 25; i++) {
      await fs.writeFile(path.join(workDir, 'node_modules', 'bigpkg', `m${i}.js`), `// ${i}\n`, 'utf8');
    }
    for (let i = 0; i < 3; i++) {
      await fs.writeFile(path.join(workDir, `f${i}.txt`), `content ${i}\n`, 'utf8');
    }

    const mgr = new WorkspaceSnapshotManager({ dataDir, maxFileCount: 10 });
    const okCap = await mgr.capture(workDir, { projectName: 'CountTest', note: 'under limit' });
    assert.equal(okCap.captured, true);

    // Now add 9 more tracked files (total 12 > 10) -> must abort cleanly with file_count_limit.
    for (let i = 3; i < 12; i++) {
      await fs.writeFile(path.join(workDir, `f${i}.txt`), `content ${i}\n`, 'utf8');
    }
    const blockedCap = await mgr.capture(workDir, { projectName: 'CountTest', note: 'over limit' });
    assert.equal(blockedCap.captured, false);
    assert.equal(blockedCap.skipped, true);
    assert.equal(blockedCap.reason, 'file_count_limit');
    assert.equal(blockedCap.fileCount, 12);

    const entries = await mgr.list(workDir);
    assert.equal(entries.length, 1);
  });

  it('deduplicates unchanged checkpoint trees, detects same-length fast edits, and never deduplicates pre_undo', async () => {
    const workDir = path.join(tmpBase, 'dedup-ws');
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(path.join(workDir, 'a.txt'), 'aaaa', 'utf8');

    const mgr = new WorkspaceSnapshotManager({ dataDir });
    const c1 = await mgr.capture(workDir, { projectName: 'Dedup', note: 'first' });
    assert.equal(c1.captured, true);

    const c2 = await mgr.capture(workDir, { projectName: 'Dedup', note: 'no changes' });
    assert.equal(c2.captured, false);
    assert.equal(c2.skipped, true);
    assert.equal(c2.reason, 'unchanged');

    // Same byte length written immediately (tests against stat-cache false negatives).
    await fs.writeFile(path.join(workDir, 'a.txt'), 'bbbb', 'utf8');
    const c3 = await mgr.capture(workDir, { projectName: 'Dedup', note: 'same length edit' });
    assert.equal(c3.captured, true);
    assert.ok(c3.entry);
    assert.equal(c3.entry.changedFiles, 1);

    // Explicit pre_undo kind is never skipped even when tree is unchanged.
    const safety = await mgr.capture(workDir, { projectName: 'Dedup', note: 'safety', kind: 'pre_undo' });
    assert.equal(safety.captured, true);
    assert.equal(safety.entry?.kind, 'pre_undo');

    const list = await mgr.list(workDir);
    assert.equal(list.length, 3);
  });

  it('supports pre_undo safety snapshot (undo-of-undo), nested empty dir cleanup, and default restore to latest checkpoint', async () => {
    const workDir = path.join(tmpBase, 'undo-ws');
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(path.join(workDir, 'main.txt'), 'state 1\n', 'utf8');
    await fs.writeFile(path.join(workDir, 'deleted-later.txt'), 'present in s1\n', 'utf8');

    const mgr = new WorkspaceSnapshotManager({ dataDir });
    const s1 = await mgr.capture(workDir, { projectName: 'UndoTest', note: 'state 1' });
    assert.ok(s1.entry);

    // Mutate: edit main.txt, delete deleted-later.txt, add nested/deep/file.txt.
    await fs.writeFile(path.join(workDir, 'main.txt'), 'state 2\n', 'utf8');
    await fs.unlink(path.join(workDir, 'deleted-later.txt'));
    await fs.mkdir(path.join(workDir, 'nested', 'deep'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'nested', 'deep', 'file.txt'), 'deep\n', 'utf8');

    // Restore without snapshotId restores the latest checkpoint (s1).
    const r1 = await mgr.restore(workDir);
    assert.equal(r1.restoredId, s1.entry.id);
    assert.ok(r1.preUndoSnapshotId);
    assert.equal(r1.removedFiles, 1);
    assert.equal(await fs.readFile(path.join(workDir, 'main.txt'), 'utf8'), 'state 1\n');
    assert.equal(await fs.readFile(path.join(workDir, 'deleted-later.txt'), 'utf8'), 'present in s1\n');
    await assert.rejects(fs.access(path.join(workDir, 'nested'))); // empty parent dirs removed

    // Undo the undo by restoring the pre_undo safety snapshot!
    const r2 = await mgr.restore(workDir, r1.preUndoSnapshotId!);
    assert.equal(r2.restoredId, r1.preUndoSnapshotId);
    assert.ok(r2.preUndoSnapshotId);
    assert.equal(await fs.readFile(path.join(workDir, 'main.txt'), 'utf8'), 'state 2\n');
    assert.equal(await fs.readFile(path.join(workDir, 'nested', 'deep', 'file.txt'), 'utf8'), 'deep\n');
    await assert.rejects(fs.access(path.join(workDir, 'deleted-later.txt')));

    const listed = await mgr.list(workDir);
    assert.equal(listed[0].kind, 'pre_undo');
    assert.equal(listed[1].id, r1.preUndoSnapshotId);
    assert.equal(listed[2].id, s1.entry.id);
  });

  it('serializes concurrent captures for the same workRoot without index lock or metadata corruption', async () => {
    const workDir = path.join(tmpBase, 'concurrent-ws');
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(path.join(workDir, 'base.txt'), '0\n', 'utf8');

    const mgr = new WorkspaceSnapshotManager({ dataDir });
    const results = await Promise.all(
      Array.from({ length: 6 }, async (_, i) => {
        await fs.writeFile(path.join(workDir, `worker-${i}.txt`), `payload-${i}\n`, 'utf8');
        return mgr.capture(workDir, { projectName: 'Concurrent', note: `capture ${i}` });
      })
    );

    for (const r of results) {
      assert.notEqual(r.reason, 'error', `unexpected capture error: ${r.error}`);
    }
    const captured = results.filter((r) => r.captured);
    assert.ok(captured.length >= 1);

    const listed = await mgr.list(workDir);
    assert.equal(listed.length, captured.length);
    // Verify newest-first ordering and intact parent linkage.
    for (let i = 0; i < listed.length - 1; i++) {
      assert.equal(listed[i].parentHash, listed[i + 1].commitHash);
    }
    assert.equal(listed[listed.length - 1].parentHash, null);
  });

  it('caps retention at maxSnapshots automatically and supports explicit prune()', async () => {
    const workDir = path.join(tmpBase, 'prune-ws');
    await fs.mkdir(workDir, { recursive: true });

    const mgr5 = new WorkspaceSnapshotManager({ dataDir, maxSnapshots: 5 });
    const createdIds: string[] = [];
    for (let i = 1; i <= 8; i++) {
      await fs.writeFile(path.join(workDir, 'counter.txt'), `step ${i}\n`, 'utf8');
      const res = await mgr5.capture(workDir, { projectName: 'PruneTest', note: `step ${i}` });
      assert.equal(res.captured, true);
      assert.ok(res.entry);
      createdIds.push(res.entry.id);
    }

    const listed = await mgr5.list(workDir);
    assert.equal(listed.length, 5);
    assert.deepEqual(
      listed.map((e) => e.id),
      createdIds.slice(-5).reverse()
    );

    const limited = await mgr5.list(workDir, 2);
    assert.equal(limited.length, 2);
    assert.equal(limited[0].id, createdIds[7]);

    const noOpPrune = await mgr5.prune(workDir);
    assert.deepEqual(noOpPrune, { pruned: 0, remaining: 5 });

    const mgr3 = new WorkspaceSnapshotManager({ dataDir, maxSnapshots: 3 });
    const reduced = await mgr3.prune(workDir);
    assert.deepEqual(reduced, { pruned: 2, remaining: 3 });
    const afterPrune = await mgr3.list(workDir);
    assert.deepEqual(
      afterPrune.map((e) => e.id),
      createdIds.slice(-3).reverse()
    );
  });

  it('handles non-fatal capture errors and enforces contracts on invalid arguments', async () => {
    assert.throws(() => new WorkspaceSnapshotManager({ dataDir, maxSnapshots: 0 }), ContractViolation);
    assert.throws(() => new WorkspaceSnapshotManager({ dataDir, maxFileBytes: -1 }), ContractViolation);
    assert.throws(() => new WorkspaceSnapshotManager({ dataDir, maxFileCount: 0 }), ContractViolation);

    const mgr = new WorkspaceSnapshotManager({ dataDir });
    await assert.rejects(() => mgr.capture('', { projectName: 'P', note: 'n' }), ContractViolation);
    await assert.rejects(() => mgr.list(tmpBase, 0), ContractViolation);

    const missingDir = path.join(tmpBase, 'does-not-exist');
    const errCap = await mgr.capture(missingDir, { projectName: 'Missing', note: 'test' });
    assert.equal(errCap.captured, false);
    assert.equal(errCap.skipped, true);
    assert.equal(errCap.reason, 'error');
    assert.ok(errCap.error && errCap.error.length > 0);

    const emptyDir = path.join(tmpBase, 'empty-ws');
    await fs.mkdir(emptyDir, { recursive: true });
    await assert.rejects(() => mgr.restore(emptyDir), /No snapshots available/);
    await assert.rejects(() => mgr.diff(emptyDir, 'snap-missing'), /Snapshot not found/);
  });

  it('maintains headless purity with zero UI/widget imports', async () => {
    const sourcePath = path.resolve(import.meta.dirname, 'workspace-snapshots.ts');
    const source = await fs.readFile(sourcePath, 'utf8');
    assert.ok(!/from\s+['"][^'"]*(widgets|widget-manager|sidebar|ui\/|ui-layer)/.test(source));
  });
});
