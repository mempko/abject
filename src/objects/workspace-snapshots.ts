/**
 * WorkspaceSnapshotManager — non-invasive workspace /undo snapshots backed by
 * a private bare shadow git repository with objects/info/alternates.
 *
 * Design goals:
 * - Never reads/writes/locks the user's .git/index, HEAD, refs/, or stash.
 * - Shares objects read-only from the user's git repo via objects/info/alternates.
 * - Works identically for non-git workspaces (standalone bare shadow repo).
 * - Respects .gitignore, .git/info/exclude, dependency/build exclusions, >1 MiB
 *   file skips, and a >2,000-file runaway-tree guard.
 * - Deduplicates unchanged checkpoint trees, serializes concurrent per-workRoot
 *   operations, caps retention at 100 entries, and always captures a pre_undo
 *   safety snapshot before restoring.
 */

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ensure,
  invariant,
  require as contractRequire,
  requireNonEmpty,
  requirePositive,
} from '../core/contracts.js';
import { Log } from '../core/timed-log.js';

const log = new Log('WorkspaceSnapshots');

/** Well-known empty tree OID in Git (SHA-1). */
const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** Default per-git-subprocess timeout (30 seconds). */
export const SNAPSHOT_GIT_TIMEOUT_MS = 30_000;

/** Default maximum number of retained snapshots per workspace. */
export const DEFAULT_MAX_SNAPSHOTS = 100;

/** Default maximum single-file size included in snapshots (1 MiB). */
export const DEFAULT_MAX_FILE_BYTES = 1_048_576;

/** Default maximum candidate file count before aborting capture. */
export const DEFAULT_MAX_FILE_COUNT = 2_000;

/** Deterministic exclusion rules written to <shadowGitDir>/info/exclude. */
export const DEFAULT_SHADOW_EXCLUDES: readonly string[] = [
  '.git/',
  'node_modules/',
  'dist/',
  'dist-electron/',
  'build/',
  '.next/',
  '.nuxt/',
  '.svelte-kit/',
  '.venv/',
  'venv/',
  '__pycache__/',
  'target/',
  '.cache/',
  '.turbo/',
  '.abjects/',
  'coverage/',
  '*.log',
];

export type SnapshotKind = 'checkpoint' | 'pre_undo';

export interface SnapshotEntry {
  id: string;
  commitHash: string;
  parentHash: string | null;
  treeHash: string;
  workRoot: string;
  projectName: string;
  taskId?: string;
  note: string;
  createdAt: number;
  changedFiles: number;
  skippedLargeFiles: string[];
  kind: SnapshotKind;
}

export interface SnapshotCaptureOptions {
  projectName: string;
  taskId?: string;
  note: string;
  kind?: SnapshotKind;
}

export interface SnapshotCaptureResult {
  captured: boolean;
  entry?: SnapshotEntry;
  skipped?: boolean;
  reason?: 'unchanged' | 'file_count_limit' | 'error';
  fileCount?: number;
  skippedLargeFiles: string[];
  error?: string;
}

export interface SnapshotRestoreResult {
  restoredId: string;
  preUndoSnapshotId: string | null;
  restoredFiles: number;
  removedFiles: number;
}

export interface SnapshotDiffOptions {
  /** Compare target snapshot against 'working-tree' (default), 'parent', or another snapshot ID. */
  against?: 'working-tree' | 'parent' | string;
}

export interface SnapshotDiffResult {
  snapshotId: string;
  diff: string;
  stat: string;
}

export interface SnapshotPruneResult {
  pruned: number;
  remaining: number;
}

export interface WorkspaceSnapshotManagerOptions {
  /** Base Abjects data directory (defaults to ABJECTS_DATA_DIR or ~/.abjects). */
  dataDir?: string;
  /** Maximum retained snapshot entries per workspace (default 100). */
  maxSnapshots?: number;
  /** Maximum file size in bytes to stage into snapshots (default 1 MiB). */
  maxFileBytes?: number;
  /** Maximum candidate file count before aborting capture (default 2,000). */
  maxFileCount?: number;
  /** Per-git-subprocess timeout in ms (default 30,000). */
  gitTimeoutMs?: number;
  /** Additional gitignore-style patterns appended to shadow info/exclude. */
  extraExcludes?: string[];
}

interface SnapshotMetadataFile {
  version: 1;
  workRoot: string;
  entries: SnapshotEntry[];
}

interface ShadowPaths {
  realWorkRoot: string;
  shadowGitDir: string;
  indexFile: string;
  metadataFile: string;
}

interface CandidateScan {
  stageable: string[];
  skippedLargeFiles: string[];
  totalCandidates: number;
  exceededFileCountLimit: boolean;
}

const METADATA_VERSION = 1;
const SNAPSHOT_REF = 'refs/heads/snapshots';
const MAX_GIT_BUFFER_BYTES = 32 * 1024 * 1024;
const STAT_CONCURRENCY = 64;

function resolveDefaultDataDir(): string {
  const envDir = process.env.ABJECTS_DATA_DIR?.trim();
  if (envDir && envDir.length > 0) {
    return path.resolve(envDir);
  }
  return path.join(os.homedir(), '.abjects');
}

function splitNul(output: string): string[] {
  if (!output) return [];
  return output.split('\0').filter((s) => s.length > 0);
}

function isSafeRelativePath(relPath: string): boolean {
  if (!relPath || path.isAbsolute(relPath)) return false;
  const normalized = path.posix.normalize(relPath.replace(/\\/g, '/'));
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return false;
  if (normalized === '.git' || normalized.startsWith('.git/')) return false;
  return true;
}

export class WorkspaceSnapshotManager {
  private readonly dataDir: string;
  private readonly snapshotsDir: string;
  private readonly maxSnapshots: number;
  private readonly maxFileBytes: number;
  private readonly maxFileCount: number;
  private readonly gitTimeoutMs: number;
  private readonly extraExcludes: readonly string[];
  private readonly locks = new Map<string, Promise<void>>();

  constructor(options: WorkspaceSnapshotManagerOptions = {}) {
    this.dataDir = options.dataDir ? path.resolve(options.dataDir) : resolveDefaultDataDir();
    this.snapshotsDir = path.join(this.dataDir, 'snapshots');
    this.maxSnapshots = options.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxFileCount = options.maxFileCount ?? DEFAULT_MAX_FILE_COUNT;
    this.gitTimeoutMs = options.gitTimeoutMs ?? SNAPSHOT_GIT_TIMEOUT_MS;
    this.extraExcludes = options.extraExcludes ? [...options.extraExcludes] : [];

    requireNonEmpty(this.dataDir, 'dataDir');
    requirePositive(this.maxSnapshots, 'maxSnapshots');
    requirePositive(this.maxFileBytes, 'maxFileBytes');
    requirePositive(this.maxFileCount, 'maxFileCount');
    requirePositive(this.gitTimeoutMs, 'gitTimeoutMs');
    this.checkInvariants();
  }

  checkInvariants(): void {
    invariant(this.dataDir.length > 0, 'dataDir must not be empty');
    invariant(this.snapshotsDir.length > 0, 'snapshotsDir must not be empty');
    invariant(this.maxSnapshots > 0 && Number.isInteger(this.maxSnapshots), 'maxSnapshots must be a positive integer');
    invariant(this.maxFileBytes > 0 && Number.isInteger(this.maxFileBytes), 'maxFileBytes must be a positive integer');
    invariant(this.maxFileCount > 0 && Number.isInteger(this.maxFileCount), 'maxFileCount must be a positive integer');
    invariant(this.gitTimeoutMs > 0 && Number.isFinite(this.gitTimeoutMs), 'gitTimeoutMs must be positive and finite');
  }

  /**
   * Resolve the private bare shadow git repository path for a workspace root.
   */
  async getShadowRepoPath(workRoot: string): Promise<string> {
    requireNonEmpty(workRoot, 'workRoot');
    const paths = await this.resolveShadowPaths(workRoot);
    return paths.shadowGitDir;
  }

  /**
   * Ensure the private bare shadow git repository exists, is configured, has
   * deterministic info/exclude rules, and links objects/info/alternates to the
   * user's git repository when workRoot is inside one.
   */
  async ensureShadowRepo(workRoot: string): Promise<string> {
    requireNonEmpty(workRoot, 'workRoot');
    const paths = await this.resolveShadowPaths(workRoot);
    return this.withLock(paths.realWorkRoot, async () => {
      await this.ensureShadowRepoUnlocked(paths);
      return paths.shadowGitDir;
    });
  }

  /**
   * Capture a non-invasive snapshot of the workspace.
   * Non-fatal on runtime/git errors: logs a warning and returns captured: false.
   */
  async capture(workRoot: string, opts: SnapshotCaptureOptions): Promise<SnapshotCaptureResult> {
    requireNonEmpty(workRoot, 'workRoot');
    requireNonEmpty(opts.projectName, 'projectName');
    requireNonEmpty(opts.note, 'note');
    const kind: SnapshotKind = opts.kind ?? 'checkpoint';
    contractRequire(kind === 'checkpoint' || kind === 'pre_undo', `Invalid snapshot kind: ${kind}`);

    let paths: ShadowPaths;
    try {
      paths = await this.resolveShadowPaths(workRoot);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`capture failed resolving workRoot ${workRoot}: ${message}`);
      return { captured: false, skipped: true, reason: 'error', skippedLargeFiles: [], error: message };
    }

    return this.withLock(paths.realWorkRoot, async () => {
      try {
        return await this.captureUnlocked(paths, { ...opts, kind });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn(`capture failed for ${paths.realWorkRoot}: ${message}`);
        return { captured: false, skipped: true, reason: 'error', skippedLargeFiles: [], error: message };
      }
    });
  }

  /**
   * List retained snapshots for a workspace, newest first.
   */
  async list(workRoot: string, limit?: number): Promise<SnapshotEntry[]> {
    requireNonEmpty(workRoot, 'workRoot');
    if (limit !== undefined) {
      requirePositive(limit, 'limit');
    }
    const paths = await this.resolveShadowPaths(workRoot);
    return this.withLock(paths.realWorkRoot, async () => {
      const entries = await this.readMetadata(paths.metadataFile);
      const newestFirst = [...entries].reverse();
      return limit !== undefined ? newestFirst.slice(0, limit) : newestFirst;
    });
  }

  /**
   * Compute diffstat and unified patch for a snapshot.
   * Defaults to comparing the snapshot against the current working tree.
   */
  async diff(
    workRoot: string,
    snapshotId: string,
    opts: SnapshotDiffOptions = {}
  ): Promise<SnapshotDiffResult> {
    requireNonEmpty(workRoot, 'workRoot');
    requireNonEmpty(snapshotId, 'snapshotId');
    const paths = await this.resolveShadowPaths(workRoot);

    return this.withLock(paths.realWorkRoot, async () => {
      await this.ensureShadowRepoUnlocked(paths);
      const entries = await this.readMetadata(paths.metadataFile);
      const target = this.findEntry(entries, snapshotId);
      if (!target) {
        throw new Error(`Snapshot not found: ${snapshotId}`);
      }

      const against = opts.against ?? 'working-tree';
      let leftTree: string;
      let rightTree: string;

      if (against === 'parent') {
        leftTree = target.parentHash ? await this.resolveCommitTree(paths, target.parentHash) : EMPTY_TREE_HASH;
        rightTree = target.treeHash;
      } else if (against === 'working-tree') {
        leftTree = target.treeHash;
        rightTree = await this.computeCurrentWorkTreeHash(paths);
      } else {
        const other = this.findEntry(entries, against);
        if (!other) {
          throw new Error(`Comparison snapshot not found: ${against}`);
        }
        leftTree = other.treeHash;
        rightTree = target.treeHash;
      }

      const env = this.buildShadowEnv(paths.indexFile);
      const [statRes, diffRes] = await Promise.all([
        this.runGit(['--git-dir=' + paths.shadowGitDir, '-c', 'core.quotepath=false', 'diff', '--stat', leftTree, rightTree], {
          cwd: paths.realWorkRoot,
          env,
        }),
        this.runGit(['--git-dir=' + paths.shadowGitDir, '-c', 'core.quotepath=false', 'diff', leftTree, rightTree], {
          cwd: paths.realWorkRoot,
          env,
        }),
      ]);

      return {
        snapshotId: target.id,
        stat: statRes.stdout,
        diff: diffRes.stdout,
      };
    });
  }

  /**
   * Non-destructively restore a workspace to a snapshot.
   * Always captures a pre_undo safety snapshot first so the undo itself can be
   * undone. Only removes paths that were present in the pre_undo snapshot tree
   * and absent in the target snapshot tree; gitignored, excluded, large, and
   * .git/ files are never deleted.
   */
  async restore(workRoot: string, snapshotId?: string): Promise<SnapshotRestoreResult> {
    requireNonEmpty(workRoot, 'workRoot');
    if (snapshotId !== undefined) {
      requireNonEmpty(snapshotId, 'snapshotId');
    }
    const paths = await this.resolveShadowPaths(workRoot);

    return this.withLock(paths.realWorkRoot, async () => {
      await this.ensureShadowRepoUnlocked(paths);
      const entries = await this.readMetadata(paths.metadataFile);
      if (entries.length === 0) {
        throw new Error(`No snapshots available for workspace: ${paths.realWorkRoot}`);
      }

      const target = snapshotId
        ? this.findEntry(entries, snapshotId)
        : this.findLatestCheckpoint(entries);
      if (!target) {
        throw new Error(
          snapshotId
            ? `Snapshot not found: ${snapshotId}`
            : `No checkpoint snapshot available for workspace: ${paths.realWorkRoot}`
        );
      }

      // 1. Always capture a pre_undo safety snapshot first.
      const preUndoResult = await this.captureUnlocked(paths, {
        projectName: target.projectName,
        taskId: target.taskId,
        note: `Pre-undo safety snapshot before restoring ${target.id}`,
        kind: 'pre_undo',
      });
      if (!preUndoResult.captured || !preUndoResult.entry) {
        throw new Error(
          `Failed to capture pre_undo safety snapshot before restore: ${preUndoResult.error ?? preUndoResult.reason ?? 'unknown error'}`
        );
      }

      const preUndoEntry = preUndoResult.entry;
      const env = this.buildShadowEnv(paths.indexFile);

      // 2. Compute files in target tree vs pre_undo tree.
      const [targetFiles, preUndoFiles] = await Promise.all([
        this.listTreeFiles(paths, target.treeHash),
        this.listTreeFiles(paths, preUndoEntry.treeHash),
      ]);

      const targetSet = new Set(targetFiles);
      const filesToRemove = preUndoFiles.filter((file) => !targetSet.has(file));

      // Compute how many files will be restored (added, modified, or type-changed).
      const diffSummary = await this.countTreeDelta(paths, preUndoEntry.treeHash, target.treeHash);

      // 3. Remove files present in pre_undo but absent from target (never touching gitignored/.git).
      let removedFiles = 0;
      for (const relPath of filesToRemove) {
        if (!isSafeRelativePath(relPath)) continue;
        const absPath = path.resolve(paths.realWorkRoot, relPath);
        if (!absPath.startsWith(paths.realWorkRoot + path.sep)) continue;
        try {
          await fs.unlink(absPath);
          removedFiles += 1;
          await this.removeEmptyParentDirs(path.dirname(absPath), paths.realWorkRoot);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT') {
            throw err;
          }
        }
      }

      // 4. Restore files from target commit into the working tree.
      if (targetFiles.length > 0) {
        await this.runGit(
          [
            '--git-dir=' + paths.shadowGitDir,
            '--work-tree=' + paths.realWorkRoot,
            '-c',
            'core.bare=false',
            '-c',
            'core.quotepath=false',
            'checkout',
            target.commitHash,
            '--',
            '.',
          ],
          { cwd: paths.realWorkRoot, env }
        );
      }

      // 5. Sync shadow index to the restored target tree.
      await this.runGit(
        ['--git-dir=' + paths.shadowGitDir, 'read-tree', target.treeHash],
        { cwd: paths.realWorkRoot, env }
      );

      const restoredFiles = diffSummary.addedOrModified;
      ensure(removedFiles >= 0 && restoredFiles >= 0, 'restore counts must be non-negative');

      return {
        restoredId: target.id,
        preUndoSnapshotId: preUndoEntry.id,
        restoredFiles,
        removedFiles,
      };
    });
  }

  /**
   * Enforce retention cap (maxSnapshots) on metadata and run opportunistic git gc.
   */
  async prune(workRoot: string): Promise<SnapshotPruneResult> {
    requireNonEmpty(workRoot, 'workRoot');
    const paths = await this.resolveShadowPaths(workRoot);
    return this.withLock(paths.realWorkRoot, async () => {
      await this.ensureShadowRepoUnlocked(paths);
      return this.pruneUnlocked(paths);
    });
  }

  // ---------------------------------------------------------------------------
  // Internal unlocked helpers (always called while holding per-workRoot lock)
  // ---------------------------------------------------------------------------

  private async resolveShadowPaths(workRoot: string): Promise<ShadowPaths> {
    const realWorkRoot = await fs.realpath(workRoot);
    const stat = await fs.stat(realWorkRoot);
    contractRequire(stat.isDirectory(), `workRoot must be a directory: ${realWorkRoot}`);
    const hash = createHash('sha256').update(realWorkRoot).digest('hex').slice(0, 16);
    const shadowGitDir = path.join(this.snapshotsDir, `${hash}.git`);
    return {
      realWorkRoot,
      shadowGitDir,
      indexFile: path.join(shadowGitDir, 'index'),
      metadataFile: path.join(shadowGitDir, 'snapshots.json'),
    };
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(
      () => current,
      () => current
    );
    this.locks.set(key, chained);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chained) {
        this.locks.delete(key);
      }
    }
  }

  private buildCleanGitEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_COMMON_DIR;
    delete env.GIT_OBJECT_DIRECTORY;
    delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
    delete env.GIT_INDEX_FILE;
    env.GIT_OPTIONAL_LOCKS = '0';
    env.GIT_TERMINAL_PROMPT = '0';
    return env;
  }

  private buildShadowEnv(indexFile: string): NodeJS.ProcessEnv {
    const env = this.buildCleanGitEnv();
    env.GIT_INDEX_FILE = indexFile;
    env.GIT_AUTHOR_NAME = 'Abject Snapshot';
    env.GIT_AUTHOR_EMAIL = 'snapshots@abject.local';
    env.GIT_COMMITTER_NAME = 'Abject Snapshot';
    env.GIT_COMMITTER_EMAIL = 'snapshots@abject.local';
    return env;
  }

  private async ensureShadowRepoUnlocked(paths: ShadowPaths): Promise<void> {
    await fs.mkdir(this.snapshotsDir, { recursive: true });
    const headPath = path.join(paths.shadowGitDir, 'HEAD');
    let initialized = false;
    try {
      await fs.access(headPath);
      initialized = true;
    } catch {
      initialized = false;
    }

    const env = this.buildShadowEnv(paths.indexFile);
    if (!initialized) {
      await this.runGit(['init', '--bare', '--quiet', paths.shadowGitDir], {
        cwd: this.snapshotsDir,
        env: this.buildCleanGitEnv(),
      });
      await this.runGit(['--git-dir=' + paths.shadowGitDir, 'symbolic-ref', 'HEAD', SNAPSHOT_REF], {
        cwd: paths.realWorkRoot,
        env,
      });
      await this.runGit(['--git-dir=' + paths.shadowGitDir, 'config', 'user.name', 'Abject Snapshot'], {
        cwd: paths.realWorkRoot,
        env,
      });
      await this.runGit(['--git-dir=' + paths.shadowGitDir, 'config', 'user.email', 'snapshots@abject.local'], {
        cwd: paths.realWorkRoot,
        env,
      });
      await this.runGit(['--git-dir=' + paths.shadowGitDir, 'config', 'commit.gpgsign', 'false'], {
        cwd: paths.realWorkRoot,
        env,
      });
      await this.runGit(['--git-dir=' + paths.shadowGitDir, 'config', 'core.autocrlf', 'false'], {
        cwd: paths.realWorkRoot,
        env,
      });
      await this.runGit(['--git-dir=' + paths.shadowGitDir, 'config', 'core.quotepath', 'false'], {
        cwd: paths.realWorkRoot,
        env,
      });
    }

    // Wire objects/info/alternates if workRoot is inside a git repository.
    const userGitCommonDir = await this.detectUserGitCommonDir(paths.realWorkRoot);
    const alternatesPath = path.join(paths.shadowGitDir, 'objects', 'info', 'alternates');
    if (userGitCommonDir && path.resolve(userGitCommonDir) !== path.resolve(paths.shadowGitDir)) {
      const userObjectsDir = path.join(userGitCommonDir, 'objects');
      await fs.mkdir(path.dirname(alternatesPath), { recursive: true });
      const expected = `${userObjectsDir}\n`;
      let current = '';
      try {
        current = await fs.readFile(alternatesPath, 'utf8');
      } catch {
        current = '';
      }
      if (current !== expected) {
        await fs.writeFile(alternatesPath, expected, 'utf8');
      }
    } else {
      await fs.rm(alternatesPath, { force: true });
    }

    // Write deterministic info/exclude (incorporating user .git/info/exclude if present).
    await this.syncShadowExclude(paths.shadowGitDir, userGitCommonDir);
    ensure(await this.pathExists(headPath), 'Shadow repo HEAD must exist after initialization');
  }

  private async detectUserGitCommonDir(realWorkRoot: string): Promise<string | null> {
    try {
      const res = await this.runGit(
        ['-C', realWorkRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
        { cwd: realWorkRoot, env: this.buildCleanGitEnv() }
      );
      const raw = res.stdout.trim();
      if (!raw) return null;
      return path.isAbsolute(raw) ? raw : path.resolve(realWorkRoot, raw);
    } catch {
      return null;
    }
  }

  private async syncShadowExclude(shadowGitDir: string, userGitCommonDir: string | null): Promise<void> {
    const infoDir = path.join(shadowGitDir, 'info');
    await fs.mkdir(infoDir, { recursive: true });
    const excludePath = path.join(infoDir, 'exclude');

    const lines: string[] = [
      '# Managed by Abject WorkspaceSnapshotManager',
      ...DEFAULT_SHADOW_EXCLUDES,
      ...this.extraExcludes,
    ];

    if (userGitCommonDir) {
      const userExcludePath = path.join(userGitCommonDir, 'info', 'exclude');
      try {
        const userExclude = await fs.readFile(userExcludePath, 'utf8');
        const extraLines = userExclude
          .split(/\r?\n/)
          .map((l) => l.trimEnd())
          .filter((l) => l.length > 0 && !l.startsWith('#'));
        if (extraLines.length > 0) {
          lines.push('# Copied from user git info/exclude', ...extraLines);
        }
      } catch {
        // User repo has no info/exclude; ignore.
      }
    }

    const content = lines.join('\n') + '\n';
    let existing = '';
    try {
      existing = await fs.readFile(excludePath, 'utf8');
    } catch {
      existing = '';
    }
    if (existing !== content) {
      await fs.writeFile(excludePath, content, 'utf8');
    }
  }

  private async scanCandidates(paths: ShadowPaths): Promise<CandidateScan> {
    // Use a non-existent temp index path so git treats the index as empty and
    // returns every non-ignored file in the working tree honoring .gitignore
    // and <shadowGitDir>/info/exclude.
    const emptyIndexPath = path.join(
      paths.shadowGitDir,
      `index.empty.${randomBytes(6).toString('hex')}`
    );
    const env = this.buildShadowEnv(emptyIndexPath);
    const res = await this.runGit(
      [
        '--git-dir=' + paths.shadowGitDir,
        '--work-tree=' + paths.realWorkRoot,
        '-c',
        'core.bare=false',
        '-c',
        'core.quotepath=false',
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
      ],
      { cwd: paths.realWorkRoot, env }
    );

    const allCandidates = splitNul(res.stdout).filter((p) => isSafeRelativePath(p) && !p.endsWith('/'));
    if (allCandidates.length > this.maxFileCount) {
      return {
        stageable: [],
        skippedLargeFiles: [],
        totalCandidates: allCandidates.length,
        exceededFileCountLimit: true,
      };
    }

    const stageable: string[] = [];
    const skippedLargeFiles: string[] = [];

    for (let i = 0; i < allCandidates.length; i += STAT_CONCURRENCY) {
      const batch = allCandidates.slice(i, i + STAT_CONCURRENCY);
      const results = await Promise.all(
        batch.map(async (relPath) => {
          const absPath = path.join(paths.realWorkRoot, relPath);
          try {
            const st = await fs.lstat(absPath);
            if (st.isDirectory()) return { relPath, kind: 'skip' as const };
            if (st.isFile() && st.size > this.maxFileBytes) {
              return { relPath, kind: 'large' as const };
            }
            if (st.isFile() || st.isSymbolicLink()) {
              return { relPath, kind: 'stage' as const };
            }
            return { relPath, kind: 'skip' as const };
          } catch {
            return { relPath, kind: 'skip' as const };
          }
        })
      );
      for (const item of results) {
        if (item.kind === 'stage') {
          stageable.push(item.relPath);
        } else if (item.kind === 'large') {
          skippedLargeFiles.push(item.relPath);
        }
      }
    }

    skippedLargeFiles.sort();
    return {
      stageable,
      skippedLargeFiles,
      totalCandidates: allCandidates.length,
      exceededFileCountLimit: false,
    };
  }

  private async stageIntoIndex(paths: ShadowPaths, indexFile: string, stageable: string[]): Promise<string> {
    const env = this.buildShadowEnv(indexFile);

    // Remove paths currently in indexFile that are no longer in stageable.
    const cachedRes = await this.runGit(
      [
        '--git-dir=' + paths.shadowGitDir,
        '--work-tree=' + paths.realWorkRoot,
        '-c',
        'core.bare=false',
        '-c',
        'core.quotepath=false',
        'ls-files',
        '--cached',
        '-z',
      ],
      { cwd: paths.realWorkRoot, env }
    );
    const stageableSet = new Set(stageable);
    const toRemove = splitNul(cachedRes.stdout).filter((f) => !stageableSet.has(f));

    if (toRemove.length > 0) {
      await this.runGit(
        [
          '--git-dir=' + paths.shadowGitDir,
          '--work-tree=' + paths.realWorkRoot,
          '-c',
          'core.bare=false',
          '-c',
          'core.quotepath=false',
          'update-index',
          '--force-remove',
          '-z',
          '--stdin',
        ],
        { cwd: paths.realWorkRoot, env, stdin: toRemove.join('\0') + '\0' }
      );
    }

    if (stageable.length > 0) {
      await this.runGit(
        [
          '--git-dir=' + paths.shadowGitDir,
          '--work-tree=' + paths.realWorkRoot,
          '-c',
          'core.bare=false',
          '-c',
          'core.quotepath=false',
          'update-index',
          '--add',
          '--replace',
          '-z',
          '--stdin',
        ],
        { cwd: paths.realWorkRoot, env, stdin: stageable.join('\0') + '\0' }
      );
    }

    const treeRes = await this.runGit(
      ['--git-dir=' + paths.shadowGitDir, 'write-tree'],
      { cwd: paths.realWorkRoot, env }
    );
    const treeHash = treeRes.stdout.trim();
    ensure(treeHash.length >= 40, `Expected valid tree hash, got: ${treeHash}`);
    return treeHash;
  }

  private async captureUnlocked(
    paths: ShadowPaths,
    opts: SnapshotCaptureOptions & { kind: SnapshotKind }
  ): Promise<SnapshotCaptureResult> {
    await this.ensureShadowRepoUnlocked(paths);

    const scan = await this.scanCandidates(paths);
    if (scan.exceededFileCountLimit) {
      log.warn(
        `skipping snapshot for ${paths.realWorkRoot}: ${scan.totalCandidates} files exceeds limit ${this.maxFileCount}`
      );
      return {
        captured: false,
        skipped: true,
        reason: 'file_count_limit',
        fileCount: scan.totalCandidates,
        skippedLargeFiles: [],
      };
    }

    const treeHash = await this.stageIntoIndex(paths, paths.indexFile, scan.stageable);
    const parentHash = await this.resolveSnapshotHead(paths);
    const parentTreeHash = parentHash ? await this.resolveCommitTree(paths, parentHash) : null;

    // Deduplicate unchanged checkpoint trees (always capture pre_undo safety snapshots).
    if (opts.kind === 'checkpoint' && parentTreeHash !== null && treeHash === parentTreeHash) {
      return {
        captured: false,
        skipped: true,
        reason: 'unchanged',
        skippedLargeFiles: scan.skippedLargeFiles,
      };
    }

    const changedFiles =
      parentTreeHash !== null
        ? (await this.countTreeDelta(paths, parentTreeHash, treeHash)).total
        : scan.stageable.length;

    const id = `snap-${randomBytes(4).toString('hex')}`;
    const createdAt = Date.now();
    const env = this.buildShadowEnv(paths.indexFile);
    const commitMsg = `${opts.kind}: ${opts.note}\n\nSnapshot-Id: ${id}\nProject: ${opts.projectName}`;

    const commitArgs = ['--git-dir=' + paths.shadowGitDir, 'commit-tree', treeHash];
    if (parentHash) {
      commitArgs.push('-p', parentHash);
    }
    commitArgs.push('-m', commitMsg);

    const commitRes = await this.runGit(commitArgs, { cwd: paths.realWorkRoot, env });
    const commitHash = commitRes.stdout.trim();
    ensure(commitHash.length >= 40, `Expected valid commit hash, got: ${commitHash}`);

    await this.runGit(
      ['--git-dir=' + paths.shadowGitDir, 'update-ref', SNAPSHOT_REF, commitHash],
      { cwd: paths.realWorkRoot, env }
    );

    const entry: SnapshotEntry = {
      id,
      commitHash,
      parentHash,
      treeHash,
      workRoot: paths.realWorkRoot,
      projectName: opts.projectName,
      ...(opts.taskId !== undefined ? { taskId: opts.taskId } : {}),
      note: opts.note,
      createdAt,
      changedFiles,
      skippedLargeFiles: scan.skippedLargeFiles,
      kind: opts.kind,
    };

    const entries = await this.readMetadata(paths.metadataFile);
    entries.push(entry);
    await this.writeMetadata(paths.metadataFile, paths.realWorkRoot, entries);

    if (entries.length > this.maxSnapshots) {
      await this.pruneUnlocked(paths);
    }

    this.checkInvariants();
    return {
      captured: true,
      entry,
      skippedLargeFiles: scan.skippedLargeFiles,
    };
  }

  private async computeCurrentWorkTreeHash(paths: ShadowPaths): Promise<string> {
    const scan = await this.scanCandidates(paths);
    if (scan.exceededFileCountLimit) {
      throw new Error(
        `Workspace exceeds ${this.maxFileCount} files (${scan.totalCandidates}); cannot compute working-tree diff`
      );
    }
    const tempIndex = path.join(
      paths.shadowGitDir,
      `index.diff.${randomBytes(6).toString('hex')}`
    );
    try {
      return await this.stageIntoIndex(paths, tempIndex, scan.stageable);
    } finally {
      await fs.rm(tempIndex, { force: true }).catch(() => {});
    }
  }

  private async pruneUnlocked(paths: ShadowPaths): Promise<SnapshotPruneResult> {
    const entries = await this.readMetadata(paths.metadataFile);
    if (entries.length <= this.maxSnapshots) {
      return { pruned: 0, remaining: entries.length };
    }

    const pruned = entries.length - this.maxSnapshots;
    const kept = entries.slice(entries.length - this.maxSnapshots);
    await this.writeMetadata(paths.metadataFile, paths.realWorkRoot, kept);

    const env = this.buildShadowEnv(paths.indexFile);
    const latest = kept[kept.length - 1];
    if (latest) {
      await this.runGit(
        ['--git-dir=' + paths.shadowGitDir, 'update-ref', SNAPSHOT_REF, latest.commitHash],
        { cwd: paths.realWorkRoot, env }
      );
    }

    // Opportunistic gc (non-fatal).
    try {
      await this.runGit(['--git-dir=' + paths.shadowGitDir, 'gc', '--auto', '--quiet'], {
        cwd: paths.realWorkRoot,
        env,
      });
    } catch (err) {
      log.warn(`shadow git gc --auto failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    ensure(kept.length <= this.maxSnapshots, 'Retained entries must not exceed maxSnapshots');
    return { pruned, remaining: kept.length };
  }

  private async resolveSnapshotHead(paths: ShadowPaths): Promise<string | null> {
    try {
      const res = await this.runGit(
        ['--git-dir=' + paths.shadowGitDir, 'rev-parse', '--verify', SNAPSHOT_REF],
        { cwd: paths.realWorkRoot, env: this.buildShadowEnv(paths.indexFile) }
      );
      const hash = res.stdout.trim();
      return hash.length >= 40 ? hash : null;
    } catch {
      return null;
    }
  }

  private async resolveCommitTree(paths: ShadowPaths, commitHash: string): Promise<string> {
    const res = await this.runGit(
      ['--git-dir=' + paths.shadowGitDir, 'rev-parse', '--verify', `${commitHash}^{tree}`],
      { cwd: paths.realWorkRoot, env: this.buildShadowEnv(paths.indexFile) }
    );
    const hash = res.stdout.trim();
    ensure(hash.length >= 40, `Expected valid tree hash for ${commitHash}`);
    return hash;
  }

  private async listTreeFiles(paths: ShadowPaths, treeHash: string): Promise<string[]> {
    const res = await this.runGit(
      ['--git-dir=' + paths.shadowGitDir, '-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', '-z', treeHash],
      { cwd: paths.realWorkRoot, env: this.buildShadowEnv(paths.indexFile) }
    );
    return splitNul(res.stdout);
  }

  private async countTreeDelta(
    paths: ShadowPaths,
    fromTree: string,
    toTree: string
  ): Promise<{ total: number; addedOrModified: number; deleted: number }> {
    const res = await this.runGit(
      [
        '--git-dir=' + paths.shadowGitDir,
        '-c',
        'core.quotepath=false',
        'diff-tree',
        '--no-commit-id',
        '--name-status',
        '-r',
        '-z',
        fromTree,
        toTree,
      ],
      { cwd: paths.realWorkRoot, env: this.buildShadowEnv(paths.indexFile) }
    );
    const parts = splitNul(res.stdout);
    let total = 0;
    let addedOrModified = 0;
    let deleted = 0;
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i];
      total += 1;
      if (status.startsWith('D')) {
        deleted += 1;
      } else {
        addedOrModified += 1;
      }
    }
    return { total, addedOrModified, deleted };
  }

  private async removeEmptyParentDirs(startDir: string, stopRoot: string): Promise<void> {
    let dir = path.resolve(startDir);
    const root = path.resolve(stopRoot);
    while (dir.startsWith(root + path.sep) && dir !== root) {
      try {
        const entries = await fs.readdir(dir);
        if (entries.length > 0) break;
        await fs.rmdir(dir);
        dir = path.dirname(dir);
      } catch {
        break;
      }
    }
  }

  private findEntry(entries: SnapshotEntry[], idOrCommit: string): SnapshotEntry | undefined {
    return (
      entries.find((e) => e.id === idOrCommit) ??
      entries.find((e) => e.commitHash === idOrCommit)
    );
  }

  private findLatestCheckpoint(entries: SnapshotEntry[]): SnapshotEntry | undefined {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i].kind === 'checkpoint') {
        return entries[i];
      }
    }
    return undefined;
  }

  private async readMetadata(metadataFile: string): Promise<SnapshotEntry[]> {
    try {
      const raw = await fs.readFile(metadataFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<SnapshotMetadataFile>;
      if (parsed && Array.isArray(parsed.entries)) {
        return parsed.entries;
      }
      return [];
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        log.warn(`failed reading snapshot metadata ${metadataFile}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return [];
    }
  }

  private async writeMetadata(
    metadataFile: string,
    workRoot: string,
    entries: SnapshotEntry[]
  ): Promise<void> {
    const payload: SnapshotMetadataFile = {
      version: METADATA_VERSION,
      workRoot,
      entries,
    };
    const tmpPath = `${metadataFile}.tmp.${randomBytes(4).toString('hex')}`;
    await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    await fs.rename(tmpPath, metadataFile);
  }

  private async pathExists(targetPath: string): Promise<boolean> {
    try {
      await fs.access(targetPath);
      return true;
    } catch {
      return false;
    }
  }

  private runGit(
    args: string[],
    opts: { cwd: string; env: NodeJS.ProcessEnv; stdin?: string | Buffer }
  ): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        'git',
        args,
        {
          cwd: opts.cwd,
          env: opts.env,
          timeout: this.gitTimeoutMs,
          maxBuffer: MAX_GIT_BUFFER_BYTES,
          encoding: 'utf8',
        },
        (err, stdout, stderr) => {
          if (err) {
            const detail = stderr?.trim() || err.message;
            reject(new Error(`git ${args[0] ?? ''} failed: ${detail}`));
            return;
          }
          resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
        }
      );
      if (opts.stdin !== undefined) {
        child.stdin?.end(opts.stdin);
      } else {
        child.stdin?.end();
      }
    });
  }
}
