import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import type {
  Config as WorkspaceChangesConfig,
  WorkspaceChanges,
} from '@deepseek-ai/dsh-workspace-changes';
import type { FsTarget } from '@deepseek-ai/dsh-fs';
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox';
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local';
import iconv from 'iconv-lite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as encodingPlugin from '../src/index.js';
import type { EncodingResolver } from '../src/index.js';
import {
  WORKSPACE_CHANGES_BRIDGE_EXPRESSION,
  WORKSPACE_CHANGES_REPLACEMENT_EXPRESSION,
} from '../src/upstream/workspace-changes/bridge.js';
import * as workspaceChangesPlugin from '../src/upstream/workspace-changes/index.js';

const DEFAULT_LIMITS: WorkspaceChangesConfig = {
  timeoutMs: 3_000,
  outputMaxBytes: 8 * 1024 * 1024,
  maxFiles: 500,
  maxFileBytes: 2 * 1024 * 1024,
  diffTimeoutMs: 100,
};

const OFFICIAL_NAME = '@deepseek-ai/dsh-workspace-changes';
const ENHANCED_NAME = '@12inch-glorysoft/dsh-fs-encoding-adaptive/workspace-changes';

interface FakeSession {
  readonly id: string;
  readonly header: { cwd: string; origin: string; delegationDepth: number };
  readonly events: { type: string; data: unknown; seq: number }[];
  append(type: string, data: unknown): { type: string; data: unknown; seq: number };
}

function fakeSession(id: string, cwd: string): FakeSession {
  const events: FakeSession['events'] = [];
  return {
    id,
    header: { cwd, origin: 'user', delegationDepth: 0 },
    events,
    append(type, data) {
      const event = { type, data, seq: events.length };
      events.push(event);
      return event;
    },
  };
}

type SessionIdArg = Parameters<WorkspaceChanges['summary']>[0];

function sessionId(session: FakeSession): SessionIdArg {
  return session.id as unknown as SessionIdArg;
}

interface FakeLoaderEntry {
  readonly options: { name: string; config?: Record<string, unknown>; disabled?: unknown };
  readonly disabled: boolean;
}

interface FakeLoader {
  entries(): FakeLoaderEntry[];
}

interface LoaderOptions {
  official?: boolean;
  web?: boolean;
  officialConfig?: Record<string, unknown>;
  enhancedConfig?: Record<string, unknown>;
  officialRawDisabled?: unknown;
  officialDisabled?: boolean;
}

function bridgeLoader(options: LoaderOptions = {}): FakeLoader {
  const rawDisabled = {
    __jsExpr: WORKSPACE_CHANGES_BRIDGE_EXPRESSION,
  };
  const entries: FakeLoaderEntry[] = [];
  if (options.official !== false) {
    entries.push({
      options: {
        name: OFFICIAL_NAME,
        ...(options.officialConfig === undefined ? {} : { config: options.officialConfig }),
        disabled: options.officialRawDisabled ?? rawDisabled,
      },
      disabled: options.officialDisabled ?? options.web !== false,
    });
  }
  entries.push({
    options: {
      name: ENHANCED_NAME,
      config: options.enhancedConfig ?? {},
    },
    disabled: false,
  });
  return { entries: () => entries };
}

describe('workspaceChanges encoding bridge', () => {
  const dirs: string[] = [];
  const ctxs: Context[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  function git(cwd: string, args: string[]): void {
    execFileSync('git', args, {
      cwd,
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: path.join(cwd, '.gitconfig-none'),
      },
    });
  }

  function initRepo(cwd: string, files: Record<string, Buffer | string>): void {
    git(cwd, ['init', '-q']);
    git(cwd, ['config', 'user.email', 'test@example.com']);
    git(cwd, ['config', 'user.name', 'Test']);
    for (const [name, content] of Object.entries(files)) {
      const target = path.join(cwd, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-qm', 'init']);
  }

  class MockSandboxPolicy extends Service {
    readonly defaultMode: SandboxMode;
    constructor(c: Context) {
      super(c, 'sandboxPolicy');
      this.defaultMode = 'workspace-write';
    }
    resolve(req?: { mode?: SandboxMode }): SandboxExecutionPolicy {
      return { mode: req?.mode ?? this.defaultMode, workspaceRoot: os.tmpdir() };
    }
  }

  interface MountOptions {
    cwd: string;
    encodings?: Record<string, string>;
    resolveEncoding?: EncodingResolver;
    config?: Partial<WorkspaceChangesConfig>;
    loader?: FakeLoader | false;
  }

  async function mountContext(options: MountOptions): Promise<Context> {
    const ctx = new Context();
    ctxs.push(ctx);
    await ctx.plugin(LocalSubprocessRuntime).await();
    await ctx.plugin(MockSandboxPolicy).await();
    await ctx
      .plugin(encodingPlugin, {
        sandbox: false,
        cwd: options.cwd,
        ...(options.encodings === undefined ? {} : { encodings: options.encodings }),
        ...(options.resolveEncoding === undefined
          ? {}
          : { resolveEncoding: options.resolveEncoding }),
      })
      .await();
    if (options.loader !== false) {
      ctx.provide('loader', options.loader ?? bridgeLoader());
    }
    await ctx.plugin(workspaceChangesPlugin, { ...DEFAULT_LIMITS, ...options.config }).await();
    return ctx;
  }

  async function makeContext(options: MountOptions): Promise<{
    ctx: Context;
    service: WorkspaceChanges;
  }> {
    const ctx = await mountContext(options);
    const service = (ctx as unknown as { workspaceChanges?: WorkspaceChanges }).workspaceChanges;
    if (service === undefined) {
      throw new Error('workspaceChanges service was not provided');
    }
    return { ctx, service };
  }

  function emit(ctx: Context, session: FakeSession, type: string, data: unknown): void {
    ctx.emit('session/event', session as never, { type, data } as never);
  }

  async function openTurn(ctx: Context, session: FakeSession, turn: number): Promise<void> {
    emit(ctx, session, 'turn/start', { turn });
    // Wait for the baseline snapshot before the test mutates the work tree.
    await ctx.parallel('agent/turn-stopping', { agent: { session }, turn } as never);
  }

  async function finishTurn(ctx: Context, session: FakeSession, turn: number): Promise<number> {
    emit(ctx, session, 'tool/result', { turn });
    await ctx.parallel('agent/turn-stopping', { agent: { session }, turn } as never);
    const event = session.events.filter((entry) => entry.type === 'workspace/changes').at(-1);
    if (event === undefined) {
      throw new Error('workspace/changes event was not appended');
    }
    return event.seq;
  }

  async function captureBefore(ctx: Context, exec: object, target: FsTarget): Promise<void> {
    await ctx.waterfall(
      'fs/write-intent',
      target as never,
      exec as never,
      async () => ({}) as never,
    );
  }

  async function markMutation(ctx: Context, exec: object): Promise<void> {
    await ctx.waterfall('tools/pre-execute', exec as never, async () => undefined as never);
  }

  async function textLines(
    service: WorkspaceChanges,
    session: FakeSession,
    seq: number,
    index: number,
  ): Promise<string> {
    const diff = await service.diff(sessionId(session), seq, index, new AbortController().signal);
    if (diff?.kind !== 'text') {
      throw new Error('expected text diff');
    }
    return diff.hunks.flatMap((hunk) => hunk.lines).join('\n');
  }

  afterEach(async () => {
    await Promise.all(ctxs.splice(0).map((ctx) => ctx.fiber.dispose()));
    await Promise.all(
      dirs.splice(0).map((dir) => fs.promises.rm(dir, { recursive: true, force: true })),
    );
  });

  it('decodes tracked GBK CRLF blobs across consecutive turns without changing original bytes', async () => {
    const repo = await makeTempDir('dsh-wc-git-');
    const file = path.join(repo, 'notes.txt');
    const v1 = iconv.encode('第一行\r\n第二行\r\n', 'gbk');
    const v2 = iconv.encode('第一行\r\n第二行改长一些\r\n第三行\r\n', 'gbk');
    const v3 = iconv.encode('第一行\r\n第二行再改一次且更长\r\n第三行\r\n', 'gbk');
    initRepo(repo, { 'notes.txt': v1 });

    const { ctx, service } = await makeContext({ cwd: repo });
    const session = fakeSession('sess-git', repo);

    await openTurn(ctx, session, 1);
    await fs.promises.writeFile(file, v2);
    const seq1 = await finishTurn(ctx, session, 1);

    const summary1 = service.summary(sessionId(session), seq1);
    expect(summary1?.files.map((entry) => entry.path)).toEqual(['notes.txt']);
    const joined1 = await textLines(service, session, seq1, 0);
    expect(joined1).toContain('+第二行改长一些\r');
    expect(joined1).toContain('第三行\r');
    expect(joined1).not.toContain('�');

    // Save the first turn's result before the second turn snapshots again.
    const diff1 = await service.diff(sessionId(session), seq1, 0, new AbortController().signal);
    const replay1 = await service.diff(sessionId(session), seq1, 0, new AbortController().signal);
    expect(replay1).toEqual(diff1);
    // The blob read honors cancellation instead of caching or swallowing it.
    await expect(
      service.diff(sessionId(session), seq1, 0, AbortSignal.abort()),
    ).rejects.toBeDefined();

    await openTurn(ctx, session, 2);
    await fs.promises.writeFile(file, v3);
    const seq2 = await finishTurn(ctx, session, 2);
    const joined2 = await textLines(service, session, seq2, 0);
    expect(joined2).toContain('+第二行再改一次且更长\r');
    expect(await service.diff(sessionId(session), seq1, 0, new AbortController().signal)).toEqual(
      diff1,
    );
    expect((await fs.promises.readFile(file)).equals(v3)).toBe(true);
  });

  it('keeps a UTF-8 BOM and its text when a tracked file changes', async () => {
    const repo = await makeTempDir('dsh-wc-bom-');
    const file = path.join(repo, 'bom.txt');
    const v1 = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('标题\r\n', 'utf8')]);
    const v2 = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('标题\r\n内容\r\n', 'utf8'),
    ]);
    initRepo(repo, { 'bom.txt': v1 });

    const { ctx, service } = await makeContext({ cwd: repo });
    const session = fakeSession('sess-bom', repo);
    await openTurn(ctx, session, 1);
    await fs.promises.writeFile(file, v2);
    const seq = await finishTurn(ctx, session, 1);

    const lines = await textLines(service, session, seq, 0);
    expect(lines).toContain('﻿标题\r');
    expect(lines).toContain('+内容\r');
  });

  it('uses active rules and a strict relative resolver path for ignored captures', async () => {
    const repo = await makeTempDir('dsh-wc-ignored-');
    initRepo(repo, { '.gitignore': '.env\n' });
    const envFile = path.join(repo, '.env');
    const nested = path.join(repo, 'nested', 'callback.txt');
    const gbkV1 = iconv.encode('你好\r\n', 'gbk');
    const gbkV2 = iconv.encode('你好世界\r\n', 'gbk');
    const ruleV1 = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0d, 0x0a]);
    const ruleV2 = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7, 0x0d, 0x0a]);
    await fs.promises.writeFile(envFile, gbkV1);
    await fs.promises.writeFile(path.join(repo, 'rules.txt'), ruleV1);

    const resolver = vi.fn<EncodingResolver>((context) =>
      context.filePath === 'nested/callback.txt' ? 'gbk' : undefined,
    );
    const { ctx, service } = await makeContext({
      cwd: repo,
      encodings: { '*.txt': 'windows-1252' },
      resolveEncoding: resolver,
    });
    const session = fakeSession('sess-ignored', repo);

    await openTurn(ctx, session, 1);
    const exec = { agent: { session } };
    await markMutation(ctx, exec);
    for (const name of ['.env', 'rules.txt', 'nested/callback.txt']) {
      const target = await ctx.fs.resolve(path.join(repo, name));
      await captureBefore(ctx, exec, target);
    }
    await fs.promises.writeFile(envFile, gbkV2);
    await fs.promises.writeFile(path.join(repo, 'rules.txt'), ruleV2);
    await fs.promises.mkdir(path.dirname(nested), { recursive: true });
    await fs.promises.writeFile(nested, gbkV2);
    const seq = await finishTurn(ctx, session, 1);

    const summary = service.summary(sessionId(session), seq);
    const names = summary?.files.map((entry) => entry.path).sort() ?? [];
    expect(names).toEqual(['.env', 'nested/callback.txt', 'rules.txt']);
    const diffFor = async (name: string): Promise<string> => {
      const index = summary?.files.findIndex((entry) => entry.path === name) ?? -1;
      expect(index).toBeGreaterThanOrEqual(0);
      return await textLines(service, session, seq, index);
    };
    expect(await diffFor('.env')).toContain('+你好世界\r');
    // The config rule must beat automatic detection (which reads these bytes as GBK).
    expect(await diffFor('rules.txt')).toContain('+ÄãºÃÊÀ½ç\r');
    // The callback has precedence over the config rule.
    expect(await diffFor('nested/callback.txt')).toContain('+你好世界\r');
    expect(resolver).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: 'nested/callback.txt',
        realPath: nested,
      }),
    );
  });

  it('decodes consecutive non-git GBK edits through a strict resolver and leaves bytes alone', async () => {
    const dir = await makeTempDir('dsh-wc-plain-');
    const file = path.join(dir, 'notes.txt');
    const v1 = iconv.encode('第一行\r\n', 'gbk');
    const v2 = iconv.encode('第一行\r\n第二行\r\n', 'gbk');
    const v3 = iconv.encode('第一行\r\n第二行更长\r\n', 'gbk');
    await fs.promises.writeFile(file, v1);
    const resolver = vi.fn<EncodingResolver>((context) =>
      context.filePath === 'notes.txt' ? 'gbk' : undefined,
    );
    const { ctx, service } = await makeContext({ cwd: dir, resolveEncoding: resolver });
    const session = fakeSession('sess-plain', dir);

    const edit = async (turn: number, content: Buffer): Promise<number> => {
      await openTurn(ctx, session, turn);
      const exec = { agent: { session } };
      await markMutation(ctx, exec);
      await captureBefore(ctx, exec, await ctx.fs.resolve(file));
      await fs.promises.writeFile(file, content);
      return await finishTurn(ctx, session, turn);
    };

    const seq1 = await edit(1, v2);
    expect(await textLines(service, session, seq1, 0)).toContain('+第二行\r');
    const firstDiff = await service.diff(sessionId(session), seq1, 0, new AbortController().signal);
    const seq2 = await edit(2, v3);
    expect(await textLines(service, session, seq2, 0)).toContain('+第二行更长\r');
    expect(await service.diff(sessionId(session), seq1, 0, new AbortController().signal)).toEqual(
      firstDiff,
    );
    expect((await fs.promises.readFile(file)).equals(v3)).toBe(true);
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({ filePath: 'notes.txt' }));
  });

  it('propagates cancellation from the resolver stage instead of falling back', async () => {
    const dir = await makeTempDir('dsh-wc-cancel-');
    const file = path.join(dir, 'cancel.txt');
    await fs.promises.writeFile(file, iconv.encode('第一行\r\n', 'gbk'));
    const { ctx, service } = await makeContext({
      cwd: dir,
      resolveEncoding: () => 'gbk',
    });
    const session = fakeSession('sess-cancel', dir);
    await openTurn(ctx, session, 1);
    const exec = { agent: { session } };
    await markMutation(ctx, exec);
    await captureBefore(ctx, exec, await ctx.fs.resolve(file));
    await fs.promises.writeFile(file, iconv.encode('第一行\r\n第二行\r\n', 'gbk'));
    const seq = await finishTurn(ctx, session, 1);

    let release!: () => void;
    let started!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const resolverStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    ctx.fsEncoding.setEncodingResolver(async (context) => {
      started();
      await released;
      return context.filePath.endsWith('cancel.txt') ? 'gbk' : undefined;
    });

    const controller = new AbortController();
    const pending = service.diff(sessionId(session), seq, 0, controller.signal);
    const assertion = expect(pending).rejects.toMatchObject({ code: 'FS_ABORTED' });
    await resolverStarted;
    controller.abort();
    release();
    await assertion;
  });

  it('records non-git captures and honors inherited official-row bounds', async () => {
    const dir = await makeTempDir('dsh-wc-bounds-');
    const first = path.join(dir, 'first.txt');
    const second = path.join(dir, 'second.txt');
    await fs.promises.writeFile(first, 'one\n');
    await fs.promises.writeFile(second, 'one\n');

    const { ctx, service } = await makeContext({
      cwd: dir,
      loader: bridgeLoader({
        officialConfig: { maxFiles: 1, maxFileBytes: 1024 },
        enhancedConfig: {},
      }),
    });
    const session = fakeSession('sess-plain', dir);
    await openTurn(ctx, session, 1);
    const exec = { agent: { session } };
    await markMutation(ctx, exec);
    await captureBefore(ctx, exec, await ctx.fs.resolve(first));
    await captureBefore(ctx, exec, await ctx.fs.resolve(second));
    await fs.promises.writeFile(first, 'one\ntwo\n');
    await fs.promises.writeFile(second, 'one\ntwo\n');
    const seq = await finishTurn(ctx, session, 1);

    const summary = service.summary(sessionId(session), seq);
    expect(summary?.total).toBe(2);
    expect(summary?.files).toHaveLength(1);
    expect(
      await service.diff(sessionId(session), seq, 0, new AbortController().signal),
    ).toMatchObject({ kind: 'text' });
  });

  it('keeps the bundle expressions aligned with the activation contract', () => {
    const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
    expect(patch).toContain(WORKSPACE_CHANGES_BRIDGE_EXPRESSION);
    expect(patch).toContain(WORKSPACE_CHANGES_REPLACEMENT_EXPRESSION);
  });

  it('activates only when the bridge disabled the official row', async () => {
    const dir = await makeTempDir('dsh-wc-guard-');
    const cases: { loader: FakeLoader; active: boolean }[] = [
      { loader: bridgeLoader(), active: true },
      { loader: bridgeLoader({ official: false }), active: false },
      { loader: bridgeLoader({ officialRawDisabled: true }), active: false },
      { loader: bridgeLoader({ officialRawDisabled: false }), active: false },
      { loader: bridgeLoader({ officialDisabled: false }), active: false },
    ];
    for (const { loader, active } of cases) {
      const ctx = await mountContext({ cwd: dir, loader });
      const service = (ctx as unknown as { workspaceChanges?: WorkspaceChanges }).workspaceChanges;
      expect(service !== undefined).toBe(active);
    }
  });

  it('rejects invalid inherited bounds instead of silently widening them', async () => {
    const dir = await makeTempDir('dsh-wc-invalid-');
    const ctx = new Context();
    ctxs.push(ctx);
    await ctx.plugin(LocalSubprocessRuntime).await();
    await ctx.plugin(MockSandboxPolicy).await();
    await ctx.plugin(encodingPlugin, { sandbox: false, cwd: dir }).await();
    ctx.provide('loader', bridgeLoader({ officialConfig: { maxFiles: 0 }, enhancedConfig: {} }));
    await expect(ctx.plugin(workspaceChangesPlugin, DEFAULT_LIMITS).await()).rejects.toThrow(
      /maxFiles/,
    );
  });

  it('preserves binary and oversized refusals for non-git captures', async () => {
    const dir = await makeTempDir('dsh-wc-refuse-');
    const binary = path.join(dir, 'binary.dat');
    const large = path.join(dir, 'large.dat');
    await fs.promises.writeFile(binary, Buffer.from([0x41, 0x00, 0x42]));
    await fs.promises.writeFile(large, '0123456789');
    const { ctx, service } = await makeContext({ cwd: dir, config: { maxFileBytes: 4 } });
    const session = fakeSession('sess-refuse', dir);
    await openTurn(ctx, session, 1);
    const exec = { agent: { session } };
    await markMutation(ctx, exec);
    for (const file of [binary, large]) {
      await captureBefore(ctx, exec, await ctx.fs.resolve(file));
    }
    await fs.promises.writeFile(binary, Buffer.from([0x43, 0x00, 0x44]));
    await fs.promises.writeFile(large, '0123456789abcdef');
    const seq = await finishTurn(ctx, session, 1);

    const summary = service.summary(sessionId(session), seq);
    expect(summary?.files.find((entry) => entry.path === 'binary.dat')?.binary).toBe(true);
    expect(summary?.files.find((entry) => entry.path === 'large.dat')?.oversized).toBe(true);
    const indexOf = (name: string): number =>
      summary?.files.findIndex((entry) => entry.path === name) ?? -1;
    expect(
      await service.diff(
        sessionId(session),
        seq,
        indexOf('binary.dat'),
        new AbortController().signal,
      ),
    ).toMatchObject({ kind: 'binary' });
    expect(
      await service.diff(
        sessionId(session),
        seq,
        indexOf('large.dat'),
        new AbortController().signal,
      ),
    ).toMatchObject({ kind: 'oversized' });
  });
});
