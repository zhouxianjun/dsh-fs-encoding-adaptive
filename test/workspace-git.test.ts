import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { readRawStdout } from '../src/upstream/workspace-changes/git.js';

function handle(
  stdout: Readable | undefined,
  done: Promise<{ exitCode: number | null }> = Promise.resolve({ exitCode: 0 }),
): {
  handle: { stdout: Readable | undefined; done: typeof done; terminate(): void };
  terminate: ReturnType<typeof vi.fn>;
} {
  const terminate = vi.fn();
  return { handle: { stdout, done, terminate }, terminate };
}

describe('readRawStdout', () => {
  it('returns the complete bounded prefix and the process exit code', async () => {
    const stream = Readable.from([Buffer.from([0x41, 0x80]), Buffer.from('B')]);
    const fake = handle(stream, Promise.resolve({ exitCode: 0 }));
    const result = await readRawStdout(fake.handle, 8, AbortSignal.any([]), 'git test');
    expect(result.exitCode).toBe(0);
    expect(result.truncated).toBe(false);
    expect(result.bytes).toEqual(Buffer.from([0x41, 0x80, 0x42]));
  });

  it('drains past the cap and marks the prefix truncated', async () => {
    const stream = Readable.from([Buffer.from('ab'), Buffer.from('cd')]);
    const fake = handle(stream, Promise.resolve({ exitCode: 0 }));
    const result = await readRawStdout(fake.handle, 3, AbortSignal.any([]), 'git test');
    expect(result.bytes.toString('utf8')).toBe('abc');
    expect(result.truncated).toBe(true);
  });

  it('rejects a premature close instead of treating it as end of output', async () => {
    const stream = new PassThrough();
    const fake = handle(stream, Promise.resolve({ exitCode: 0 }));
    const pending = readRawStdout(fake.handle, 1024, AbortSignal.any([]), 'git test');
    stream.write('partial');
    stream.destroy();
    await expect(pending).rejects.toThrow();
    expect(fake.terminate).toHaveBeenCalled();
  });

  it('terminates and consumes the outcome when no stdout pipe exists', async () => {
    let finish!: () => void;
    const done = new Promise<{ exitCode: number | null }>((resolve) => {
      finish = () => resolve({ exitCode: null });
    });
    const fake = handle(undefined, done);
    fake.handle.terminate = () => {
      fake.terminate();
      finish();
    };
    await expect(readRawStdout(fake.handle, 1024, AbortSignal.any([]), 'git test')).rejects.toThrow(
      'did not expose a stdout pipe',
    );
    expect(fake.terminate).toHaveBeenCalledTimes(1);
  });

  it('aborts a stalled stream and terminates the process', async () => {
    const stream = new PassThrough();
    let finish!: () => void;
    const done = new Promise<{ exitCode: number | null }>((resolve) => {
      finish = () => resolve({ exitCode: null });
    });
    const fake = handle(stream, done);
    fake.handle.terminate = () => {
      fake.terminate();
      finish();
    };
    const controller = new AbortController();
    const pending = readRawStdout(fake.handle, 1024, controller.signal, 'git test');
    controller.abort();
    await expect(pending).rejects.toThrow('stdout read aborted');
    expect(fake.terminate).toHaveBeenCalled();
  });
});
