// Synced from @deepseek-ai/dsh-workspace-changes@0.4.0-rc.2 src/index.ts (MIT; see LICENSE).
// Deviations: .js imports; public Config/name/inject and shared types come from the official
// package entry; apply() activates through bridge.ts (bundle-patch guard, inherited bounds, decode handoff).
/**
 * Summarizes the files each top-level turn changed from git working-tree
 * snapshots taken at turn start and turn end, plus whole-file captures taken
 * around each file-tool edit for paths git does not cover, and serves each
 * listed file's before-and-after comparison on demand. Each summary is
 * announced by a `workspace/changes` Session event that carries only the turn
 * number; summaries and comparisons are served through the `workspaceChanges`
 * service until the Session is disposed. Outside a git repository, or without
 * git, the summary lists file-tool edits only.
 */
import { homedir, tmpdir } from 'node:os';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
import type { Session, SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-subprocess';
import type {} from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-working-directory';
import type { FsTarget } from '@deepseek-ai/dsh-fs';
import { Config as OfficialConfig } from '@deepseek-ai/dsh-workspace-changes';
import type {
  Config as WorkspaceChangesConfig,
  WorkspaceChanges,
} from '@deepseek-ai/dsh-workspace-changes';
import { prepareWorkspaceChanges } from './bridge.js';
import { GitRunner } from './git.js';
import { TurnRecorder } from './recorder.js';

export { Config, inject, name } from '@deepseek-ai/dsh-workspace-changes';
export type {
  WorkspaceChangedFile,
  WorkspaceChanges,
  WorkspaceChangesSummary,
  WorkspaceDiffHunk,
  WorkspaceFileDiff,
} from '@deepseek-ai/dsh-workspace-changes';

/** The original directory of a summarized Session: a top-level Session with a recorded directory. */
function eligible(session: Session): string | undefined {
  const { cwd, origin, delegationDepth } = session.header;
  return origin === 'subagent' || (delegationDepth ?? 0) > 0 ? undefined : cwd;
}

/**
 * Resolve the git executable once. On macOS the Xcode stub at `/usr/bin/git`
 * opens an installer dialog instead of running, so it counts as absent until
 * developer tools are selected.
 * @param ctx - subprocess capability.
 * @param signal - plugin lifetime.
 * @returns the executable path, or null when git is unavailable.
 */
async function resolveGit(ctx: Context, signal: AbortSignal): Promise<string | null> {
  let executable: string;
  try {
    executable = await ctx.subprocess.resolveExecutable('git', undefined, signal);
  } catch {
    return null;
  }
  if (process.platform !== 'darwin' || executable !== '/usr/bin/git') {
    return executable;
  }
  const probe = ctx.subprocess.spawn({
    argv: ['/usr/bin/xcode-select', '-p'],
    cwd: homedir(),
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
    graceMs: 1_000,
    signal,
  });
  const outcome = await probe.done.catch(() => ({ exitCode: null }));
  return outcome.exitCode === 0 ? executable : null;
}

/**
 * Observe top-level turns of every Session with a working directory, capture
 * file-tool edits, announce change summaries, and serve them with their
 * comparisons as `workspaceChanges`.
 * @param ctx - host context with `subprocess` and `fs`.
 * @param config - validated bounds.
 */
export function apply(ctx: Context, config: WorkspaceChangesConfig): void {
  // Local deviation: yield unless this package's bundle patch disabled the
  // official row, and hand the resolved bounds and snapshot decoder to the
  // recorder.
  const prepared = prepareWorkspaceChanges(ctx, config, OfficialConfig);
  if (prepared === undefined) {
    return;
  }
  const resolvedConfig = prepared.config;
  const decodeText = prepared.decodeText;
  for (const [field, value] of [
    ['timeoutMs', resolvedConfig.timeoutMs],
    ['outputMaxBytes', resolvedConfig.outputMaxBytes],
    ['maxFiles', resolvedConfig.maxFiles],
    ['maxFileBytes', resolvedConfig.maxFileBytes],
    ['diffTimeoutMs', resolvedConfig.diffTimeoutMs],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`workspace-changes requires a positive integer ${field}`);
    }
  }
  const lifetime = new AbortController();
  const recorders = new Map<Session, TurnRecorder>();
  const mutations = new WeakMap<object, TurnRecorder>();
  const byId = new Map<SessionId, TurnRecorder>();
  const forget = (session: Session): Promise<void> => {
    const recorder = recorders.get(session);
    recorders.delete(session);
    byId.delete(session.id);
    return recorder?.dispose() ?? Promise.resolve();
  };
  ctx.effect(() => async () => {
    lifetime.abort();
    await Promise.all([...recorders.keys()].map(forget));
  });
  const service: WorkspaceChanges = {
    summary: (sessionId, seq) => byId.get(sessionId)?.summary(seq),
    diff: (sessionId, seq, index, signal) =>
      byId.get(sessionId)?.diff(seq, index, signal) ?? Promise.resolve(undefined),
  };
  ctx.provide('workspaceChanges', service);
  let runner: Promise<GitRunner | null> | undefined;
  const gitRunner = (): Promise<GitRunner | null> => {
    runner ??= resolveGit(ctx, lifetime.signal).then((executable) => {
      if (executable === null) {
        ctx.logger.info(
          'workspace-changes: git is unavailable; only file-tool edits are summarized',
        );
        return null;
      }
      return new GitRunner(ctx.subprocess, executable, {
        timeoutMs: resolvedConfig.timeoutMs,
        outputMaxBytes: resolvedConfig.outputMaxBytes,
      });
    });
    return runner;
  };
  const recorderFor = (session: Session, original: string): TurnRecorder => {
    let recorder = recorders.get(session);
    if (recorder === undefined) {
      // The Session's directory now; `workspace-root/change` events report later moves.
      recorder = new TurnRecorder(session, ctx.get('workingDirectory')?.get(session) ?? original, {
        git: gitRunner(),
        tempRoot: tmpdir(),
        maxFiles: resolvedConfig.maxFiles,
        maxFileBytes: resolvedConfig.maxFileBytes,
        diffTimeoutMs: resolvedConfig.diffTimeoutMs,
        decodeText,
        warn: (message) => {
          ctx.logger.warn(message);
        },
      });
      recorders.set(session, recorder);
      byId.set(session.id, recorder);
    }
    return recorder;
  };
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') {
      const original = eligible(session);
      if (original !== undefined) {
        recorderFor(session, original).start(event.data.turn);
      }
      return;
    }
    if (event.type === 'workspace-root/change') {
      recorders.get(session)?.moveTo(event.data.cwd);
    } else if (event.type === 'tool/result') {
      recorders.get(session)?.observe(event);
    } else if (event.type === 'turn/end') {
      recorders.get(session)?.end(event.data.turn);
    }
  });
  ctx.on('session/disposed', (session) => {
    void forget(session);
  });
  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    await recorders.get(agent.session)?.stopping(turn);
  });
  const capture = async (target: FsTarget, actor: object | undefined): Promise<void> => {
    const recorder = actor === undefined ? undefined : mutations.get(actor);
    if (recorder === undefined) {
      return;
    }
    recorder.capture(ctx.fs.processPath(target));
    await recorder.settled();
  };
  ctx.on(
    'fs/write-intent',
    async (target, actor, next) => {
      const intent = await next();
      await capture(target, actor);
      return intent;
    },
    { prepend: true },
  );
  ctx.on(
    'fs/edit-intent',
    async (target, actor, next) => {
      const intent = await next();
      await capture(target, actor);
      return intent;
    },
    { prepend: true },
  );
  ctx.on(
    'fs/delete-intent',
    async (target, actor, next) => {
      const intent = await next();
      await capture(target, actor);
      return intent;
    },
    { prepend: true },
  );
  ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec.agent?.session;
    // A call bound to a non-local host mutates that host's files, not the Session directory.
    const recorder =
      session === undefined || exec.host !== undefined ? undefined : recorders.get(session);
    if (recorder !== undefined) {
      mutations.set(exec, recorder);
      await recorder.settled();
    }
    return next();
  });
}
