import * as fs from 'node:fs';
import { TextDecoder } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import { FsError, fsErrorFromErrno } from '@deepseek-ai/dsh-fs';
import type {
  FsDeleteOutcome,
  FsEditOutcome,
  FsEditRequest,
  FsInfo,
  FsMoveOutcome,
  FsTarget,
  FsVersion,
  FsWriteBytesOutcome,
  FsWriteIntent,
  FsWriteOutcome,
} from '@deepseek-ai/dsh-fs';
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local';
import type { Config as LocalConfig } from '@deepseek-ai/dsh-fs-local';
import { applyHunks } from '@deepseek-ai/dsh-fs-patch';
import type { PatchHunk } from '@deepseek-ai/dsh-fs-patch';
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox';
import {
  EncodingStateCache,
  assertLosslessMutationReady,
  compileEncodingOverrides,
  decodeAndValidateNonUtf8WithPreference,
  detectEolStyle,
  detectNonUtf8EncodingWithPreference,
  encodeTextStrict,
  hasNonAsciiByte,
  hasUtf8Bom,
  isProtectedUtf8Bytes,
  isSupportedTextEncoding,
  isValidUtf8Text,
  normalizeEol,
  normalizeLineEndings,
  resolveConfiguredEncoding,
  restoreEol,
} from '../encoding/index.js';
import type {
  CompiledEncodingOverride,
  DecodedText,
  EncodingDetection,
  EncodingResolver,
  EolStyle,
  NonUtf8Encoding,
  NonUtf8Preference,
  ResolvedEncodingPreference,
  SupportedTextEncoding,
  Utf8EncodingRecord,
} from '../encoding/index.js';
import {
  readBoundedBytesIfSmall,
  readBytesWithStat,
  writeBytesAtomic,
} from '../upstream/atomic-write.js';
import type { ReadBytesResult } from '../upstream/atomic-write.js';
import { applyLiteralEditLf, detectContentEolOrLf, isFsNotTextError } from './edit.js';
import { TargetLockManager } from './locks.js';
import {
  createLegacyStreamDecoder,
  FALLBACK_CONTEXT_BYTES,
  FALLBACK_MIN_SAMPLE_BYTES,
  findFirstSignificantByte,
  isAsciiText,
  STREAM_SAMPLE_BYTES,
} from './stream.js';
import type { StreamingTextDecoder } from './stream.js';

const DEFAULT_DIFF_BASIS_MAX_BYTES = 10 * 1024 * 1024;

/** Recognize an FS error by code so a peer-loaded `dsh-fs` copy keeps its contract. */
function hasFsErrorCode(error: unknown): error is { code: string } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string' &&
    (error as { code: string }).code.startsWith('FS_')
  );
}

function isUtf16Encoding(encoding: NonUtf8Encoding): boolean {
  return encoding === 'utf16le' || encoding === 'utf16be';
}

export interface EncodingAdaptiveConfig extends LocalConfig {
  readonly encodings?: Record<string, string>;
  readonly resolveEncoding?: EncodingResolver;
}

export interface CreateTextOptions {
  readonly encoding: SupportedTextEncoding;
  readonly signal?: AbortSignal;
  readonly sandboxPolicy?: SandboxExecutionPolicy;
}

/** Path facts for decoding already-read bytes without touching the work tree. */
export interface DecodeSnapshotOptions {
  /** Path a filesystem caller would use, matched against `config.encodings` and resolver callbacks. */
  readonly filePath: string;
  /** Absolute path of the original file, passed to resolver callbacks as `realPath`. */
  readonly realPath?: string;
  readonly signal?: AbortSignal;
}

type TargetEncodingResolution =
  | { readonly kind: 'utf8'; readonly source: 'callback' | 'override' | 'detect' | 'explicit' }
  | { readonly kind: 'non-utf8'; readonly preference: NonUtf8Preference }
  | { readonly kind: 'none' };

/**
 * Encoding-adaptive `LocalFileSystem` subclass.
 *
 * UTF-8 / UTF-8 BOM files delegate strictly through `public` `super.*` methods of
 * `LocalFileSystem`. Explicit rules (`resolveEncoding` callback > `config.encodings`)
 * apply to new files, non-UTF-8 files, and non-protected ASCII files, while
 * protecting existing non-ASCII valid UTF-8 and UTF-8 BOM files.
 */
export class EncodingAdaptiveLocalFileSystem extends LocalFileSystem {
  readonly encodingCache = new EncodingStateCache();
  private overrides: CompiledEncodingOverride[];
  private encodingResolver: EncodingResolver | undefined;
  private readonly diffBasisMaxBytes: number;
  private readonly targetLocks = new TargetLockManager();

  constructor(ctx: Context, config: EncodingAdaptiveConfig = {}) {
    const diffBasisMaxBytes = config.diffBasisMaxBytes ?? DEFAULT_DIFF_BASIS_MAX_BYTES;
    const localConfig: LocalConfig = {
      cwd: config.cwd ?? process.cwd(),
      diffBasisMaxBytes,
    };
    super(ctx, localConfig);
    this.diffBasisMaxBytes = diffBasisMaxBytes;
    this.encodingResolver = config.resolveEncoding;
    this.overrides = this.compileOverridesWithWarn(config.encodings);
  }

  private readonly warnLog = (message: string): void => {
    this.ctx.logger('fs-encoding-adaptive').warn(message);
  };

  private compileOverridesWithWarn(
    encodings: Record<string, string> | undefined,
  ): CompiledEncodingOverride[] {
    return compileEncodingOverrides(encodings, (pattern, rawEnc) => {
      this.warnLog(
        `Ignoring unsupported encoding '${rawEnc}' for pattern '${pattern}' in config.encodings.`,
      );
    });
  }

  setEncodingOverrides(encodings: Record<string, string> | undefined): void {
    this.overrides = this.compileOverridesWithWarn(encodings);
    this.encodingCache.clear();
  }

  getEncodingOverrides(): readonly CompiledEncodingOverride[] {
    return this.overrides;
  }

  setEncodingResolver(resolver: EncodingResolver): void {
    this.encodingResolver = resolver;
    this.encodingCache.clear();
  }

  clearEncodingResolver(): void {
    this.encodingResolver = undefined;
    this.encodingCache.clear();
  }

  getEncodingResolver(): EncodingResolver | undefined {
    return this.encodingResolver;
  }

  clearEncodingCache(target?: FsTarget): void {
    if (target) {
      this.encodingCache.delete(target.targetKey);
      return;
    }
    this.encodingCache.clear();
  }

  async resolvePreference(
    displayPath: string,
    realPath?: string,
    signal?: AbortSignal,
  ): Promise<ResolvedEncodingPreference | undefined> {
    return await resolveConfiguredEncoding({
      context: {
        filePath: displayPath,
        ...(realPath !== undefined ? { realPath } : {}),
        cwd: this.config.cwd,
        ...(signal !== undefined ? { signal } : {}),
      },
      resolver: this.encodingResolver,
      overrides: this.overrides,
      onWarn: this.warnLog,
    });
  }

  /**
   * Decode bytes that were already read from a snapshot blob or a whole-file
   * capture. This is a read-only view of the same resolution path as
   * `readText`: the dynamic resolver, `config.encodings`, protected UTF-8, and
   * automatic detection apply, but nothing is cached and no path is re-read.
   * A side that cannot be decoded as supported text falls back to the official
   * UTF-8 decoding so a comparison still renders.
   */
  async decodeTextSnapshot(raw: Buffer, options: DecodeSnapshotOptions): Promise<string> {
    const preference = await this.resolvePreference(
      options.filePath,
      options.realPath,
      options.signal,
    );
    if (preference?.encoding === 'utf8') {
      return raw.toString('utf8');
    }
    if (isProtectedUtf8Bytes(raw)) {
      return raw.toString('utf8');
    }
    if (!preference && isValidUtf8Text(raw)) {
      return raw.toString('utf8');
    }
    try {
      return decodeAndValidateNonUtf8WithPreference(
        raw,
        options.filePath,
        preference
          ? { encoding: preference.encoding, source: preference.source, confident: true }
          : undefined,
        [],
        this.config.cwd,
      ).text;
    } catch (error) {
      if (!hasFsErrorCode(error) || error.code !== 'FS_NOT_TEXT') {
        throw error;
      }
      return raw.toString('utf8');
    }
  }

  async withEncodingLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return await this.targetLocks.withLock(key, fn);
  }

  async withEncodingLocks<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    return await this.targetLocks.withLocks(keys, fn);
  }

  private recordDecoded(
    targetKey: string,
    decoded: DecodedText,
    version: FsVersion,
    eolOverride?: EolStyle,
  ): void {
    this.encodingCache.set(targetKey, {
      encoding: decoded.encoding,
      hasBom: decoded.hasBom,
      eol: eolOverride ?? decoded.eol,
      confident: decoded.confident,
      source: decoded.source,
      version,
    });
  }

  private recordUtf8(
    targetKey: string,
    source: Utf8EncodingRecord['source'],
    version: FsVersion,
  ): void {
    this.encodingCache.set(targetKey, {
      encoding: 'utf8',
      source,
      version,
    });
  }

  private async writeNewNonUtf8(
    target: FsTarget,
    content: string,
    encoding: NonUtf8Encoding,
    source: 'callback' | 'override' | 'explicit',
    createOnly: boolean,
    signal?: AbortSignal,
  ): Promise<FsWriteOutcome> {
    const outBytes = encodeTextStrict(content, encoding, false);
    const newInfo = await writeBytesAtomic(target.targetKey, outBytes, () => this.stat(target), {
      displayPath: target.displayPath,
      ...(createOnly ? { createOnly: true } : {}),
      existingDestination: false,
      ...(signal ? { signal } : {}),
    });

    this.encodingCache.set(target.targetKey, {
      encoding,
      hasBom: false,
      eol: detectEolStyle(content),
      confident: true,
      source,
      version: newInfo.version,
    });

    return {
      operation: 'create',
      version: newInfo.version,
      before: null,
      after: normalizeLineEndings(content),
    };
  }

  private async loadNonUtf8OrProtected(
    target: FsTarget,
    existingVersion: FsVersion,
    initial: { readonly resolution: TargetEncodingResolution; readonly fromCache: boolean },
    expectedVersion?: FsVersion,
    signal?: AbortSignal,
  ): Promise<
    | { readonly kind: 'utf8'; readonly source: Utf8EncodingRecord['source'] }
    | {
        readonly kind: 'non-utf8';
        readonly loaded: ReadBytesResult;
        readonly preference: NonUtf8Preference | undefined;
      }
  > {
    const loaded = await readBytesWithStat(
      target.targetKey,
      () => this.stat(target, signal),
      signal,
      target.displayPath,
    );
    if (expectedVersion !== undefined && loaded.info.version !== expectedVersion) {
      throw new FsError(`Stale version for ${target.displayPath}`, 'FS_STALE_VERSION');
    }
    if (isProtectedUtf8Bytes(loaded.raw)) {
      return { kind: 'utf8', source: 'detect' };
    }

    let preference =
      initial.resolution.kind === 'non-utf8' ? initial.resolution.preference : undefined;
    if (initial.fromCache && loaded.info.version !== existingVersion) {
      this.encodingCache.delete(target.targetKey);
      const fresh = await this.resolvePreference(target.displayPath, target.targetKey, signal);
      if (fresh?.encoding === 'utf8' || (!fresh && isValidUtf8Text(loaded.raw))) {
        return { kind: 'utf8', source: fresh ? fresh.source : 'detect' };
      }
      preference = fresh
        ? { encoding: fresh.encoding, source: fresh.source, confident: true }
        : undefined;
    }

    return { kind: 'non-utf8', loaded, preference };
  }

  private async resolveTargetWithCache(
    target: FsTarget,
    version: FsVersion,
    signal?: AbortSignal,
  ): Promise<{ readonly resolution: TargetEncodingResolution; readonly fromCache: boolean }> {
    const cached = this.encodingCache.getIfFresh(target.targetKey, version);
    if (cached) {
      if (cached.encoding === 'utf8') {
        return {
          resolution: { kind: 'utf8', source: cached.source },
          fromCache: true,
        };
      }
      return {
        resolution: {
          kind: 'non-utf8',
          preference: {
            encoding: cached.encoding,
            source: cached.source,
            confident: cached.confident,
          },
        },
        fromCache: true,
      };
    }

    const pref = await this.resolvePreference(target.displayPath, target.targetKey, signal);
    if (!pref) {
      return { resolution: { kind: 'none' }, fromCache: false };
    }
    if (pref.encoding === 'utf8') {
      return {
        resolution: { kind: 'utf8', source: pref.source },
        fromCache: false,
      };
    }
    return {
      resolution: {
        kind: 'non-utf8',
        preference: {
          encoding: pref.encoding,
          source: pref.source,
          confident: true,
        },
      },
      fromCache: false,
    };
  }

  private tryDecodeDiffBasis(
    raw: Buffer,
    displayPath: string,
    preference?: NonUtf8Preference,
  ): string | null {
    if (isValidUtf8Text(raw)) {
      return normalizeLineEndings(raw.toString('utf8'));
    }
    try {
      return decodeAndValidateNonUtf8WithPreference(
        raw,
        displayPath,
        preference,
        [],
        this.config.cwd,
      ).lfText;
    } catch {
      return null;
    }
  }

  private async mutateNonUtf8Bytes(
    target: FsTarget,
    raw: Buffer,
    info: FsInfo,
    mode: number,
    signal: AbortSignal | undefined,
    preference: NonUtf8Preference | undefined,
    transform: (decoded: DecodedText) => string,
  ): Promise<FsEditOutcome> {
    const decoded = decodeAndValidateNonUtf8WithPreference(
      raw,
      target.displayPath,
      preference,
      [],
      this.config.cwd,
    );
    assertLosslessMutationReady(raw, decoded, target.displayPath);

    const afterLf = transform(decoded);
    const outBytes = encodeTextStrict(
      restoreEol(afterLf, decoded.eol),
      decoded.encoding,
      decoded.hasBom,
    );

    const newInfo = await writeBytesAtomic(target.targetKey, outBytes, () => this.stat(target), {
      displayPath: target.displayPath,
      existingDestination: true,
      expectedVersion: info.version,
      mode,
      ...(signal ? { signal } : {}),
    });

    this.recordDecoded(target.targetKey, decoded, newInfo.version);

    return {
      version: newInfo.version,
      before: decoded.lfText,
      after: afterLf,
    };
  }

  private async mutateNonUtf8Text(
    target: FsTarget,
    expected: { version: FsVersion } | undefined,
    signal: AbortSignal | undefined,
    preference: NonUtf8Preference | undefined,
    transform: (decoded: DecodedText) => string,
  ): Promise<FsEditOutcome> {
    const { raw, info, mode } = await readBytesWithStat(
      target.targetKey,
      () => this.stat(target, signal),
      signal,
      target.displayPath,
    );
    if (expected && info.version !== expected.version) {
      throw new FsError(`Stale version for ${target.displayPath}`, 'FS_STALE_VERSION');
    }
    return await this.mutateNonUtf8Bytes(target, raw, info, mode, signal, preference, transform);
  }

  private async mutateTextAdaptive(
    target: FsTarget,
    expected: { version: FsVersion } | undefined,
    signal: AbortSignal | undefined,
    superFn: () => Promise<FsEditOutcome>,
    transform: (decoded: DecodedText) => string,
  ): Promise<FsEditOutcome> {
    return await this.withEncodingLock(target.targetKey, async () => {
      if (signal?.aborted) {
        throw new FsError(`Mutation aborted: ${target.displayPath}`, 'FS_ABORTED');
      }

      const existing = await this.stat(target, signal);
      if (
        !existing ||
        existing.type !== 'file' ||
        (expected && existing.version !== expected.version)
      ) {
        return await superFn();
      }

      const initial = await this.resolveTargetWithCache(target, existing.version, signal);
      if (initial.resolution.kind === 'utf8') {
        const outcome = await superFn();
        this.recordUtf8(target.targetKey, initial.resolution.source, outcome.version);
        return outcome;
      }

      if (initial.resolution.kind === 'none') {
        try {
          const outcome = await superFn();
          this.recordUtf8(target.targetKey, 'detect', outcome.version);
          return outcome;
        } catch (err) {
          if (!isFsNotTextError(err)) {
            throw err;
          }
          return await this.mutateNonUtf8Text(target, expected, signal, undefined, transform);
        }
      }

      const classified = await this.loadNonUtf8OrProtected(
        target,
        existing.version,
        initial,
        expected?.version,
        signal,
      );
      if (classified.kind === 'utf8') {
        const outcome = await superFn();
        this.recordUtf8(target.targetKey, classified.source, outcome.version);
        return outcome;
      }

      return await this.mutateNonUtf8Bytes(
        target,
        classified.loaded.raw,
        classified.loaded.info,
        classified.loaded.mode,
        signal,
        classified.preference,
        transform,
      );
    });
  }

  /**
   * Atomically creates a new file using an explicitly requested encoding (`'utf8'`
   * or one of the 16 supported non-UTF-8 encodings). Always uses `createIfAbsent`
   * semantics (`FS_NOT_OBSERVED` when a regular file already exists) and never
   * emits a BOM automatically.
   */
  async createText(
    target: FsTarget,
    content: string,
    options: CreateTextOptions,
  ): Promise<FsWriteOutcome> {
    if (!options || !isSupportedTextEncoding(options.encoding)) {
      throw new FsError(
        `Unsupported encoding '${options.encoding}' for ${target.displayPath}`,
        'FS_IO_ERROR',
      );
    }

    const { encoding, signal } = options;
    return await this.withEncodingLock(target.targetKey, async () => {
      if (signal?.aborted) {
        throw new FsError(`Create aborted: ${target.displayPath}`, 'FS_ABORTED');
      }

      if (encoding === 'utf8') {
        const outcome = await super.writeText(target, content, { kind: 'createIfAbsent' }, signal);
        this.recordUtf8(target.targetKey, 'explicit', outcome.version);
        return outcome;
      }

      const existing = await this.stat(target, signal);
      if (existing) {
        if (existing.type !== 'file') {
          throw new FsError(
            `cannot write "${target.displayPath}": not a regular file`,
            'FS_NOT_REGULAR_FILE',
          );
        }
        throw new FsError(
          `cannot overwrite existing "${target.displayPath}" without reading it first`,
          'FS_NOT_OBSERVED',
        );
      }

      return await this.writeNewNonUtf8(target, content, encoding, 'explicit', true, signal);
    });
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    const existing = await this.stat(target, signal);
    if (!existing || existing.type !== 'file') {
      return await super.readText(target, signal);
    }

    const initial = await this.resolveTargetWithCache(target, existing.version, signal);
    if (initial.resolution.kind === 'utf8') {
      const postStat = await this.stat(target, signal);
      const text = await super.readText(target, signal);
      if (postStat) {
        this.recordUtf8(target.targetKey, initial.resolution.source, postStat.version);
      }
      return text;
    }

    if (initial.resolution.kind === 'none') {
      try {
        const postStat = await this.stat(target, signal);
        const text = await super.readText(target, signal);
        if (postStat) {
          this.recordUtf8(target.targetKey, 'detect', postStat.version);
        }
        return text;
      } catch (err) {
        if (!isFsNotTextError(err)) {
          throw err;
        }
        const { raw, info } = await readBytesWithStat(
          target.targetKey,
          () => this.stat(target, signal),
          signal,
          target.displayPath,
        );
        const decoded = decodeAndValidateNonUtf8WithPreference(
          raw,
          target.displayPath,
          undefined,
          [],
          this.config.cwd,
        );
        this.recordDecoded(target.targetKey, decoded, info.version);
        return decoded.text;
      }
    }

    const classified = await this.loadNonUtf8OrProtected(
      target,
      existing.version,
      initial,
      undefined,
      signal,
    );
    if (classified.kind === 'utf8') {
      const postStat = await this.stat(target, signal);
      const text = await super.readText(target, signal);
      if (postStat) {
        this.recordUtf8(target.targetKey, classified.source, postStat.version);
      }
      return text;
    }

    const decoded = decodeAndValidateNonUtf8WithPreference(
      classified.loaded.raw,
      target.displayPath,
      classified.preference,
      [],
      this.config.cwd,
    );
    this.recordDecoded(target.targetKey, decoded, classified.loaded.info.version);
    return decoded.text;
  }

  override streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    return Promise.resolve(this.streamNativeThenLegacy(target, signal));
  }

  private mapStreamError(error: unknown, displayPath: string): unknown {
    if (error instanceof FsError || hasFsErrorCode(error)) {
      return error;
    }
    if (error instanceof Error && error.name === 'AbortError') {
      return new FsError('read aborted', 'FS_ABORTED', { cause: error });
    }
    return fsErrorFromErrno('read', displayPath, error);
  }

  /**
   * Runs the official UTF-8 stream first, holding back the first chunk that
   * contains non-ASCII text until one further chunk proves the native stream is
   * still healthy. When the native stream rejects as non-text after emitting
   * ASCII alone, the file is reopened at that byte offset and decoded as the
   * resolved legacy encoding. An explicit UTF-16 choice is the one exception: a
   * pure-ASCII file decodes differently there, so it is probed before the
   * native stream (see `probeProtectedUtf8`).
   *
   * A prefix that stays valid UTF-8 across the bounded look-ahead cannot be
   * distinguished from real UTF-8 without reading to EOF; such a file keeps
   * native behavior, and short files, long lines, or an explicit UTF-16 choice
   * may read further than one page's look-ahead.
   */
  private async *streamNativeThenLegacy(
    target: FsTarget,
    signal?: AbortSignal,
  ): AsyncIterable<string> {
    try {
      const info = await this.stat(target, signal);
      if (!info || info.type !== 'file') {
        yield* await super.streamText(target, signal);
        return;
      }
      const resolution = (await this.resolveTargetWithCache(target, info.version, signal))
        .resolution;
      if (resolution.kind === 'utf8') {
        yield* await super.streamText(target, signal);
        return;
      }
      const nativeError = new FsError(
        `cannot read "${target.displayPath}": invalid UTF-8 text`,
        'FS_NOT_TEXT',
      );

      if (
        resolution.kind === 'non-utf8' &&
        isUtf16Encoding(resolution.preference.encoding) &&
        !(await this.probeProtectedUtf8(target, signal))
      ) {
        yield* this.streamLegacy(
          target,
          info.version,
          info.size,
          0,
          false,
          nativeError,
          resolution,
          signal,
        );
        return;
      }

      let emittedBytes = 0;
      let pending: string | null = null;
      let committed = false;
      let hasNul = false;
      const native = await super.streamText(target, signal);
      try {
        for await (const chunk of native) {
          this.checkAborted(signal);
          hasNul ||= chunk.includes('\u0000');
          if (pending !== null) {
            // One healthy chunk past the first non-ASCII block commits the file
            // to the native UTF-8 path; the held block is emitted in order.
            committed = true;
            const held = pending;
            pending = null;
            if (held.length > 0) {
              yield held;
              this.checkAborted(signal);
            }
          }
          if (committed || isAsciiText(chunk)) {
            if (!committed) {
              emittedBytes += chunk.length;
            }
            if (chunk.length > 0) {
              yield chunk;
            }
            continue;
          }
          pending = chunk;
        }
        this.checkAborted(signal);
        if (pending !== null && pending.length > 0) {
          yield pending;
        }
      } catch (error) {
        if (committed || hasNul || !hasFsErrorCode(error) || error.code !== 'FS_NOT_TEXT') {
          throw error;
        }
        yield* this.streamLegacy(
          target,
          info.version,
          info.size,
          emittedBytes,
          pending !== null,
          error,
          resolution,
          signal,
        );
      }
    } catch (error) {
      throw this.mapStreamError(error, target.displayPath);
    }
  }

  private checkAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new FsError('read aborted', 'FS_ABORTED');
    }
  }

  private async readChunk(
    iterator: AsyncIterator<Buffer>,
    signal?: AbortSignal,
  ): Promise<Buffer | null> {
    this.checkAborted(signal);
    const next = await iterator.next();
    if (next.done) {
      return null;
    }
    return Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value as Uint8Array);
  }

  /**
   * Streaming probe used only for an explicit UTF-16 choice. It mirrors the
   * whole-file `isProtectedUtf8Bytes` rule: a UTF-8 BOM, or non-ASCII valid
   * UTF-8 without a NUL in the leading 8192 bytes, keeps the native path; pure
   * ASCII and invalid UTF-8 fall through to UTF-16 (matching `readText`).
   */
  private async probeProtectedUtf8(target: FsTarget, signal?: AbortSignal): Promise<boolean> {
    const stream = fs.createReadStream(target.targetKey, signal === undefined ? {} : { signal });
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let offset = 0;
    let hasNonAscii = false;
    try {
      for await (const chunk of stream) {
        if (offset === 0 && hasUtf8Bom(chunk)) {
          return true;
        }
        const leading = chunk.subarray(0, Math.max(0, Math.min(chunk.length, 8192 - offset)));
        if (leading.includes(0)) {
          // `isProtectedUtf8Bytes` rejects a NUL in the leading sample.
          return false;
        }
        if (hasNonAsciiByte(chunk)) {
          hasNonAscii = true;
        }
        try {
          decoder.decode(chunk, { stream: true });
        } catch {
          return false;
        }
        offset += chunk.length;
      }
      try {
        decoder.decode();
      } catch {
        return false;
      }
      return hasNonAscii;
    } finally {
      stream.destroy();
    }
  }

  private async *streamLegacy(
    target: FsTarget,
    expectedVersion: FsVersion,
    fileSize: number | undefined,
    startOffset: number,
    needsSecondBlock: boolean,
    nativeError: unknown,
    resolution: TargetEncodingResolution,
    signal?: AbortSignal,
  ): AsyncIterable<string> {
    const preference = resolution.kind === 'non-utf8' ? resolution.preference : undefined;
    const explicitUtf16 = preference !== undefined && isUtf16Encoding(preference.encoding);
    if (explicitUtf16 && startOffset !== 0) {
      // A UTF-16 file cannot produce an ASCII-only raw prefix, so an explicit
      // UTF-16 choice can only align at byte 0.
      throw nativeError;
    }

    const current = await this.stat(target, signal);
    if (!current || current.type !== 'file' || current.version !== expectedVersion) {
      throw new FsError(
        `cannot read "${target.displayPath}": file changed during read`,
        'FS_STALE_VERSION',
      );
    }
    if (startOffset > 0) {
      const head = Buffer.from(await this.readByteRange(target, { offset: 0, length: 3 }, signal));
      if (hasUtf8Bom(head)) {
        // The official stream stripped the BOM before emitting, so the emitted
        // byte count is not a raw file offset. Keep the native path.
        throw nativeError;
      }
    }

    const stream = fs.createReadStream(target.targetKey, {
      start: startOffset,
      ...(signal === undefined ? {} : { signal }),
    });
    const iterator = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    try {
      const { raw, eof } = await this.readFallbackSample(
        iterator,
        fileSize,
        startOffset,
        needsSecondBlock,
        signal,
      );
      if (startOffset === 0 && hasUtf8Bom(raw)) {
        throw nativeError;
      }

      let sample = raw;
      let sampleStart = 0;
      if (!explicitUtf16) {
        const first = findFirstSignificantByte(raw);
        if (first < 0) {
          throw nativeError;
        }
        const prefixLength = Math.max(0, first - FALLBACK_CONTEXT_BYTES);
        sample = raw.subarray(prefixLength);
        sampleStart = startOffset + prefixLength;
        if (isValidUtf8Text(sample)) {
          // The bounded sample is still a valid UTF-8 prefix, so native
          // protection wins instead of re-decoding real UTF-8 as legacy text.
          throw nativeError;
        }
      }

      const detection = this.detectFallbackEncoding(
        sample,
        sampleStart,
        eof,
        preference,
        target.displayPath,
      );
      yield* this.decodeSampleAndRest(
        iterator,
        raw,
        createLegacyStreamDecoder(detection.encoding, detection.hasBom, target.displayPath, {
          autoGbk: preference === undefined || preference.source === 'chardet',
        }),
        eof,
        signal,
      );
    } finally {
      stream.destroy();
    }
  }

  /**
   * Reads at least one 64 KiB block and keeps reading until the detected
   * region holds 8 KiB. When the native stream had held a non-ASCII block, its
   * failure point may still sit inside a valid UTF-8 prefix, so one more block
   * is read before deciding. Chunks are concatenated once, and the sample stays
   * bounded.
   */
  private async readFallbackSample(
    iterator: AsyncIterator<Buffer>,
    fileSize: number | undefined,
    startOffset: number,
    needsSecondBlock: boolean,
    signal?: AbortSignal,
  ): Promise<{ raw: Buffer; eof: boolean }> {
    const chunks: Buffer[] = [];
    let length = 0;
    let first = -1;
    let ended = false;
    const atEnd = (): boolean =>
      ended || (fileSize !== undefined && startOffset + length >= fileSize);
    const sampleStart = (): number => Math.max(0, first - FALLBACK_CONTEXT_BYTES);
    const pull = async (): Promise<boolean> => {
      const chunk = await this.readChunk(iterator, signal);
      if (chunk === null) {
        ended = true;
        return false;
      }
      if (first < 0) {
        const index = findFirstSignificantByte(chunk);
        if (index >= 0) {
          first = length + index;
        }
      }
      chunks.push(chunk);
      length += chunk.length;
      return true;
    };
    const sampleCap = STREAM_SAMPLE_BYTES * (needsSecondBlock ? 2 : 1) + FALLBACK_MIN_SAMPLE_BYTES;
    while (!atEnd() && length < sampleCap) {
      if (length >= STREAM_SAMPLE_BYTES) {
        const enoughContext = first < 0 || length - sampleStart() >= FALLBACK_MIN_SAMPLE_BYTES;
        const needSecond = needsSecondBlock && length < STREAM_SAMPLE_BYTES * 2;
        if (enoughContext && !needSecond) {
          break;
        }
      }
      if (!(await pull())) {
        break;
      }
    }
    return { raw: Buffer.concat(chunks, length), eof: atEnd() };
  }

  private detectFallbackEncoding(
    initial: Buffer,
    sampleStart: number,
    eof: boolean,
    preference: NonUtf8Preference | undefined,
    displayPath: string,
  ): EncodingDetection {
    // A successful detection already round-trips, so it ends on a character
    // boundary; the cuts merely retry when the sample splits the last character.
    const cuts = eof ? [0] : [0, 1, 2, 3, 4].filter((cut) => cut < initial.length);
    let lastError: unknown;
    let fallback: EncodingDetection | undefined;
    for (const cut of cuts) {
      const trimmed = cut === 0 ? initial : initial.subarray(0, initial.length - cut);
      if (preference === undefined && !hasNonAsciiByte(trimmed) && !trimmed.includes(0)) {
        continue;
      }
      try {
        const detection = detectNonUtf8EncodingWithPreference(
          preference === undefined && sampleStart > 0
            ? Buffer.concat([Buffer.from([0x41]), trimmed])
            : trimmed,
          displayPath,
          preference,
          [],
          undefined,
        );
        if (preference !== undefined || detection.confident) {
          return detection;
        }
        fallback ??= detection;
      } catch (error) {
        lastError = error;
        if (!isFsNotTextError(error)) {
          throw error;
        }
      }
    }
    if (fallback !== undefined) {
      return fallback;
    }
    if (lastError instanceof Error) {
      throw lastError;
    }
    throw new FsError(`cannot read "${displayPath}": not text`, 'FS_NOT_TEXT');
  }

  private async *decodeSampleAndRest(
    iterator: AsyncIterator<Buffer>,
    initial: Buffer,
    decoder: StreamingTextDecoder,
    eof: boolean,
    signal?: AbortSignal,
  ): AsyncIterable<string> {
    this.checkAborted(signal);
    if (initial.length > 0) {
      const text = decoder.write(initial);
      if (text.length > 0) {
        yield text;
      }
    }
    if (!eof) {
      for (;;) {
        const chunk = await this.readChunk(iterator, signal);
        if (chunk === null) {
          break;
        }
        const text = decoder.write(chunk);
        if (text.length > 0) {
          yield text;
        }
      }
    }
    this.checkAborted(signal);
    const tail = decoder.end();
    if (tail.length > 0) {
      yield tail;
    }
  }

  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
  ): Promise<FsWriteOutcome> {
    return await this.withEncodingLock(target.targetKey, async () => {
      if (signal?.aborted) {
        throw new FsError(`Write aborted: ${target.displayPath}`, 'FS_ABORTED');
      }

      const existing = await this.stat(target, signal);
      if (
        (existing && existing.type !== 'file') ||
        (expected?.kind === 'createIfAbsent' && existing) ||
        (expected?.kind === 'replaceIfVersion' &&
          (!existing || existing.version !== expected.version))
      ) {
        return await super.writeText(target, content, expected, signal);
      }

      if (!existing) {
        const pref = await this.resolvePreference(target.displayPath, target.targetKey, signal);
        if (!pref || pref.encoding === 'utf8') {
          const outcome = await super.writeText(target, content, expected, signal);
          this.recordUtf8(target.targetKey, pref ? pref.source : 'detect', outcome.version);
          return outcome;
        }
        return await this.writeNewNonUtf8(
          target,
          content,
          pref.encoding,
          pref.source,
          expected?.kind === 'createIfAbsent',
          signal,
        );
      }

      const initial = await this.resolveTargetWithCache(target, existing.version, signal);
      if (initial.resolution.kind === 'utf8') {
        const outcome = await super.writeText(target, content, expected, signal);
        this.recordUtf8(target.targetKey, initial.resolution.source, outcome.version);
        return outcome;
      }

      let prior: ReadBytesResult | null = null;
      try {
        prior = await readBytesWithStat(
          target.targetKey,
          () => this.stat(target, signal),
          signal,
          target.displayPath,
        );
      } catch (err) {
        if (
          err instanceof FsError &&
          (err.code === 'FS_ABORTED' ||
            err.code === 'FS_STALE_VERSION' ||
            err.code === 'FS_NOT_REGULAR_FILE')
        ) {
          throw err;
        }
        if (err instanceof FsError) {
          prior = null;
        } else {
          throw err;
        }
      }

      if (
        prior !== null &&
        expected?.kind === 'replaceIfVersion' &&
        prior.info.version !== expected.version
      ) {
        throw new FsError(
          `cannot write "${target.displayPath}": file changed since it was read`,
          'FS_STALE_VERSION',
        );
      }

      if (prior === null) {
        const outcome = await super.writeText(target, content, expected, signal);
        this.encodingCache.delete(target.targetKey);
        return outcome;
      }

      if (isProtectedUtf8Bytes(prior.raw)) {
        const outcome = await super.writeText(target, content, expected, signal);
        this.recordUtf8(target.targetKey, 'detect', outcome.version);
        return outcome;
      }

      let effectiveResolution = initial.resolution;
      if (initial.fromCache && prior.info.version !== existing.version) {
        this.encodingCache.delete(target.targetKey);
        const fresh = await this.resolvePreference(target.displayPath, target.targetKey, signal);
        if (fresh?.encoding === 'utf8') {
          const outcome = await super.writeText(target, content, expected, signal);
          this.recordUtf8(target.targetKey, fresh.source, outcome.version);
          return outcome;
        }
        effectiveResolution = fresh
          ? {
              kind: 'non-utf8',
              preference: { encoding: fresh.encoding, source: fresh.source, confident: true },
            }
          : { kind: 'none' };
      }

      if (effectiveResolution.kind === 'none' && isValidUtf8Text(prior.raw)) {
        const outcome = await super.writeText(target, content, expected, signal);
        this.recordUtf8(target.targetKey, 'detect', outcome.version);
        return outcome;
      }

      let decoded: DecodedText;
      try {
        decoded = decodeAndValidateNonUtf8WithPreference(
          prior.raw,
          target.displayPath,
          effectiveResolution.kind === 'non-utf8' ? effectiveResolution.preference : undefined,
          [],
          this.config.cwd,
        );
      } catch (err) {
        if (effectiveResolution.kind === 'none' && isFsNotTextError(err)) {
          // Binary or unsupported prior file with no explicit rule: match official UTF-8 overwrite.
          const outcome = await super.writeText(target, content, expected, signal);
          this.recordUtf8(target.targetKey, 'detect', outcome.version);
          return outcome;
        }
        throw err;
      }

      if (!decoded.confident) {
        throw new FsError(
          `Low-confidence encoding detection ('${decoded.encoding}') for ${target.displayPath}; configure encodings override before writing`,
          'FS_NOT_TEXT',
        );
      }

      const targetEol = decoded.eol === 'mixed' ? detectContentEolOrLf(content) : decoded.eol;
      const normalizedInput =
        decoded.eol === 'cr' ? normalizeEol(content) : normalizeLineEndings(content);
      const outBytes = encodeTextStrict(
        restoreEol(normalizedInput, targetEol),
        decoded.encoding,
        decoded.hasBom,
      );

      const newInfo = await writeBytesAtomic(target.targetKey, outBytes, () => this.stat(target), {
        displayPath: target.displayPath,
        existingDestination: true,
        expectedVersion: prior.info.version,
        mode: prior.mode,
        ...(signal ? { signal } : {}),
      });

      this.recordDecoded(target.targetKey, decoded, newInfo.version, targetEol);

      const afterNormalized = normalizeLineEndings(content);
      const includeBefore =
        Buffer.byteLength(decoded.lfText, 'utf8') < this.diffBasisMaxBytes &&
        Buffer.byteLength(afterNormalized, 'utf8') < this.diffBasisMaxBytes;

      return {
        operation: 'update',
        version: newInfo.version,
        before: includeBefore ? decoded.lfText : null,
        after: afterNormalized,
      };
    });
  }

  override async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
  ): Promise<FsWriteBytesOutcome> {
    return await this.withEncodingLock(target.targetKey, async () => {
      const outcome = await super.writeBytes(target, data, expected, signal);
      this.encodingCache.delete(target.targetKey);
      return outcome;
    });
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
  ): Promise<FsEditOutcome> {
    return await this.mutateTextAdaptive(
      target,
      expected,
      signal,
      () => super.editText(target, edit, expected, signal),
      (decoded) => applyLiteralEditLf(decoded.lfText, edit, decoded.eol),
    );
  }

  override async patchText(
    target: FsTarget,
    hunks: readonly PatchHunk[],
    expected?: { version: FsVersion },
    signal?: AbortSignal,
  ): Promise<FsEditOutcome> {
    return await this.mutateTextAdaptive(
      target,
      expected,
      signal,
      () => super.patchText(target, hunks, expected, signal),
      (decoded) => {
        const patched = applyHunks(decoded.lfText, hunks);
        if (!patched.ok) {
          throw new FsError(
            `Patch mismatch at hunk line ${patched.failure.hunkLineNumber} (${patched.failure.stage})`,
            'FS_PATCH_MISMATCH',
          );
        }
        return patched.after;
      },
    );
  }

  override async deleteFile(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
  ): Promise<FsDeleteOutcome> {
    return await this.withEncodingLock(target.targetKey, async () => {
      let nonUtf8Before: string | null = null;
      const existing = await this.stat(target, signal);
      if (
        existing?.type === 'file' &&
        existing.size !== undefined &&
        existing.size < this.diffBasisMaxBytes &&
        (!expected || existing.version === expected.version)
      ) {
        const raw = await readBoundedBytesIfSmall(target.targetKey, this.diffBasisMaxBytes, signal);
        if (raw !== null && !isValidUtf8Text(raw)) {
          const { resolution } = await this.resolveTargetWithCache(
            target,
            existing.version,
            signal,
          );
          if (resolution.kind !== 'utf8') {
            nonUtf8Before = this.tryDecodeDiffBasis(
              raw,
              target.displayPath,
              resolution.kind === 'non-utf8' ? resolution.preference : undefined,
            );
          }
        }
      }

      const outcome = await super.deleteFile(target, expected, signal);
      this.encodingCache.delete(target.targetKey);
      if (outcome.before === null && nonUtf8Before !== null) {
        return { before: nonUtf8Before };
      }
      return outcome;
    });
  }

  private async moveNonUtf8File(
    source: FsTarget,
    destination: FsTarget,
    options: Parameters<LocalFileSystem['moveFile']>[2],
    signal: AbortSignal | undefined,
    preloaded?: ReadBytesResult,
    sourcePreference?: NonUtf8Preference,
  ): Promise<FsMoveOutcome> {
    const {
      raw: srcRaw,
      info: srcInfo,
      mode: srcMode,
    } = preloaded ??
    (await readBytesWithStat(
      source.targetKey,
      () => this.stat(source, signal),
      signal,
      source.displayPath,
    ));

    if (options.expectedSource && srcInfo.version !== options.expectedSource.version) {
      throw new FsError(`Stale source version for ${source.displayPath}`, 'FS_STALE_VERSION');
    }

    let effectivePreference = sourcePreference;
    if (!effectivePreference) {
      const { resolution } = await this.resolveTargetWithCache(source, srcInfo.version, signal);
      if (resolution.kind === 'utf8') {
        throw new FsError(
          `Configured encoding 'utf8' cannot decode non-UTF-8 file: ${source.displayPath}`,
          'FS_NOT_TEXT',
        );
      }
      effectivePreference = resolution.kind === 'non-utf8' ? resolution.preference : undefined;
    }

    const decoded = decodeAndValidateNonUtf8WithPreference(
      srcRaw,
      source.displayPath,
      effectivePreference,
      [],
      this.config.cwd,
    );
    let afterLf = decoded.lfText;
    let outBytes = srcRaw;

    if (options.hunks && options.hunks.length > 0) {
      assertLosslessMutationReady(srcRaw, decoded, source.displayPath);
      const patched = applyHunks(decoded.lfText, options.hunks);
      if (!patched.ok) {
        throw new FsError(
          `Patch mismatch at hunk line ${patched.failure.hunkLineNumber} (${patched.failure.stage})`,
          'FS_PATCH_MISMATCH',
        );
      }
      afterLf = patched.after;
      outBytes = encodeTextStrict(
        restoreEol(afterLf, decoded.eol),
        decoded.encoding,
        decoded.hasBom,
      );
    }

    const destStat = await this.stat(destination, signal);
    if (destStat && destStat.type !== 'file') {
      throw new FsError(
        `Destination is not a regular file: ${destination.displayPath}`,
        'FS_NOT_REGULAR_FILE',
      );
    }
    if (options.expectedDestination?.kind === 'createIfAbsent' && destStat !== undefined) {
      throw new FsError(
        `Destination already exists: ${destination.displayPath}`,
        'FS_NOT_OBSERVED',
      );
    }
    if (options.expectedDestination?.kind === 'replaceIfVersion') {
      if (!destStat || destStat.version !== options.expectedDestination.version) {
        throw new FsError(
          `Stale destination version for ${destination.displayPath}`,
          'FS_STALE_VERSION',
        );
      }
    }

    let destBefore: string | null = null;
    if (
      destStat?.type === 'file' &&
      destStat.size !== undefined &&
      destStat.size < this.diffBasisMaxBytes
    ) {
      const prevBytes = await readBoundedBytesIfSmall(
        destination.targetKey,
        this.diffBasisMaxBytes,
        signal,
      );
      if (prevBytes !== null) {
        if (isValidUtf8Text(prevBytes)) {
          const candidate = normalizeLineEndings(prevBytes.toString('utf8'));
          if (
            Buffer.byteLength(candidate, 'utf8') < this.diffBasisMaxBytes &&
            Buffer.byteLength(afterLf, 'utf8') < this.diffBasisMaxBytes
          ) {
            destBefore = candidate;
          }
        } else {
          const destRes = await this.resolveTargetWithCache(destination, destStat.version, signal);
          if (destRes.resolution.kind !== 'utf8') {
            const candidate = this.tryDecodeDiffBasis(
              prevBytes,
              destination.displayPath,
              destRes.resolution.kind === 'non-utf8' ? destRes.resolution.preference : undefined,
            );
            if (
              candidate !== null &&
              Buffer.byteLength(candidate, 'utf8') < this.diffBasisMaxBytes &&
              Buffer.byteLength(afterLf, 'utf8') < this.diffBasisMaxBytes
            ) {
              destBefore = candidate;
            }
          }
        }
      }
    }

    await this.internals.inspectBeforeMutation?.(source.targetKey);
    if (signal?.aborted) {
      throw new FsError(`Move aborted: ${source.displayPath}`, 'FS_ABORTED');
    }
    // After this checkpoint, complete destination publication, source removal,
    // and outcome reporting even if cancellation arrives.

    const destInfo = await writeBytesAtomic(
      destination.targetKey,
      outBytes,
      () => this.stat(destination),
      {
        displayPath: destination.displayPath,
        existingDestination: destStat !== undefined,
        ...(options.expectedDestination?.kind === 'createIfAbsent' ? { createOnly: true } : {}),
        ...(options.expectedDestination?.kind === 'replaceIfVersion'
          ? { expectedVersion: options.expectedDestination.version }
          : {}),
        mode: srcMode,
      },
    );

    this.encodingCache.delete(destination.targetKey);

    const sourceBefore =
      Buffer.byteLength(decoded.lfText, 'utf8') < this.diffBasisMaxBytes ? decoded.lfText : null;
    const includeDestBasis =
      destStat === undefined ||
      (Buffer.byteLength(afterLf, 'utf8') < this.diffBasisMaxBytes &&
        (destBefore !== null || destStat.type !== 'file'));

    const destinationOutcome: FsWriteOutcome = {
      operation: destStat ? 'update' : 'create',
      version: destInfo.version,
      before: includeDestBasis ? destBefore : null,
      after: afterLf,
    };

    try {
      await (this.internals.removeFile ?? fs.promises.unlink)(source.targetKey);
      this.encodingCache.delete(source.targetKey);
      return {
        sourceBefore,
        destination: destinationOutcome,
        sourceDeleted: true,
      };
    } catch (unlinkErr) {
      const mapped = fsErrorFromErrno('unlink', source.displayPath, unlinkErr);
      if (!(mapped instanceof FsError)) {
        throw mapped;
      }
      return {
        sourceBefore,
        destination: destinationOutcome,
        sourceDeleted: false,
        sourceFailure: {
          code: mapped.code,
          message: `Published ${destination.displayPath} but failed to remove ${source.displayPath}: ${
            unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)
          }`,
        },
      };
    }
  }

  override async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: Parameters<LocalFileSystem['moveFile']>[2],
    signal?: AbortSignal,
  ): Promise<FsMoveOutcome> {
    return await this.withEncodingLocks([source.targetKey, destination.targetKey], async () => {
      if (signal?.aborted) {
        throw new FsError(`Move aborted: ${source.displayPath}`, 'FS_ABORTED');
      }
      if (source.targetKey === destination.targetKey) {
        throw new FsError(
          `Source and destination are the same file: ${source.displayPath}`,
          'FS_SAME_TARGET',
        );
      }

      const hasHunks = Boolean(options.hunks && options.hunks.length > 0);
      if (hasHunks) {
        const srcStat = await this.stat(source, signal);
        if (
          srcStat?.type === 'file' &&
          (!options.expectedSource || srcStat.version === options.expectedSource.version)
        ) {
          const { resolution } = await this.resolveTargetWithCache(source, srcStat.version, signal);
          if (resolution.kind === 'non-utf8') {
            const loaded = await readBytesWithStat(
              source.targetKey,
              () => this.stat(source, signal),
              signal,
              source.displayPath,
            );
            if (!isProtectedUtf8Bytes(loaded.raw)) {
              return await this.moveNonUtf8File(
                source,
                destination,
                options,
                signal,
                loaded,
                resolution.preference,
              );
            }
          }
        }
      }

      try {
        const outcome = await super.moveFile(source, destination, options, signal);
        this.encodingCache.delete(source.targetKey);
        this.encodingCache.delete(destination.targetKey);
        return outcome;
      } catch (err) {
        if (!isFsNotTextError(err)) {
          throw err;
        }
        return await this.moveNonUtf8File(source, destination, options, signal);
      }
    });
  }
}
