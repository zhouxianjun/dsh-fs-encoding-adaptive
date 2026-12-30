# dsh-fs-encoding-adaptive

**English** | [简体中文](./README.zh.md)

Encoding-adaptive `FileSystem` provider, `ctx.fsEncoding` service, and `grep` enhancement plugin for DeepSeek Harness (`dsh`).

## Design Principles

The project's goal is to preserve official DSH filesystem behavior while extending non-UTF-8 reading, writing, and search. Outside these encoding extensions, operations delegate to official public APIs or inherit their implementation.

- Without a user-selected encoding, preserve native behavior and supplement non-UTF-8 support.
- An encoding selected through configuration, a resolver callback, or `createText` is an intentional user choice, including rules for existing pure ASCII files. Honor that choice within the boundaries below while retaining official sandbox, version, atomic-write, and error protections.
- Existing non-ASCII valid UTF-8 and UTF-8 BOM files remain protected from broad encoding rules and use the native UTF-8 path.

- **Default UTF-8 & UTF-8 BOM protection**: When no explicit rule is configured, files valid under official `LocalFileSystem` (UTF-8, UTF-8 BOM `EF BB BF`, ASCII, new creates) pass directly through `super.*` public methods. Even when encoding rules (`resolveEncoding` callback or `config.encodings`) are configured, existing regular files containing **non-ASCII valid UTF-8 characters or a UTF-8 BOM** remain protected on the native UTF-8 path. Streaming (`streamText`) runs the official stream first; only an `FS_NOT_TEXT` failure after ASCII-only output triggers a version-checked legacy fallback (see [Streaming Previews](#streaming-previews-streamtext)).
- **Precedence (`callback > config.encodings > auto-detection`) with unified versioned cache**:
  - `resolveEncoding` callback (sync or async) takes precedence over `config.encodings` glob rules, which take precedence over BOM/`chardet` auto-detection.
  - Ordinary callback errors or unsupported return values log a warning and fall back to `config.encodings` -> auto-detection; cancellation (`AbortSignal` / `FS_ABORTED`) propagates `FS_ABORTED`. Once an encoding is selected, decode, lossless round-trip, or strict-encode failures do not silently select another encoding. When no encoding is selected and old content cannot be detected as supported text, ordinary full-file overwrites retain the native UTF-8 overwrite behavior.
  - Resolved encodings (including explicit `'utf8'` results) are cached per `targetKey` + `FsVersion` across filesystem operations (`createText`, `readText`, `writeText`, `editText`, `patchText`), and invalidated on `deleteFile`, `moveFile`, version changes, or rule/callback updates. `streamText` treats `encodingCache` as read-only from the start and never populates it: display-only and partially consumed previews must not authorize a later mutation. `grep` runs pure BOM/`chardet` auto-detection independently of `encodingCache`, `config.encodings`, and `resolveEncoding`.
  - Configured rules apply proactively to **new files** and **takeover-eligible existing files** (pure ASCII without UTF-8 BOM, or non-UTF-8 bytes interpreted directly in the configured encoding — without implicit ASCII-to-UTF-16 conversion).
  - Ordinary `moveFile` preserves source bytes/encoding without auto-transcoding to destination path rules.
- **Explicit file creation (`ctx.fsEncoding.createText`)**: Creates new files (`createIfAbsent` semantics: `FS_NOT_OBSERVED` if a regular file already exists) in an explicit `'utf8' | NonUtf8Encoding` without auto-adding BOMs, enforcing `sandboxPolicy` (`checkedTarget`) on both UTF-8 and non-UTF-8 paths.
- **Single inheritance chain without private-member access**: `EncodingAdaptiveSandboxedFileSystem` extends `EncodingAdaptiveLocalFileSystem` (which extends official `LocalFileSystem`), delegating only public APIs and isolating upstream-synced helpers (`sandbox-fence.ts` and `atomic-write.ts`) under `src/upstream/`.
- **Two-stage model guidance without replacing official tools**: When `systemPrompt` is mounted, a lightweight, scope-aware `tool:fs-encoding-adaptive` section informs the model upfront that the visible built-in filesystem and search tools (`read`, `write`, `edit`, `apply_patch`, `str_replace_editor`, `grep`) transparently support the 16 non-UTF-8 encodings beyond UTF-8: partial edits and full-file `write` take ordinary Unicode text, are re-encoded to the file's original encoding with BOM and line endings preserved, and pass strict lossless round-trip verification before saving. Reading a non-UTF-8 file via `read` or `str_replace_editor` (`view`) then attaches a per-file notice reporting its encoding, BOM status (`present`/`none`), line endings, source, confidence, and any applicable low-confidence or mixed-EOL restrictions. The notice is emitted once per Agent and file while those encoding attributes stay the same, and is emitted again when they change or the Agent is recreated, compacted, or disposed.
- **Lossless mutation safety**:
  - Non-UTF-8 reads pair bytes with the provider's official `FsVersion` using `stat1 -> readFile -> stat2` checks.
  - Low-confidence detections reject mutations unless explicitly pinned via callback or `config.encodings`.
  - Mixed line endings (`LF` + `CRLF` / `CR`) reject edits/patches to prevent EOL corruption.
  - Full-pipeline round-trip verification (`encode(restoreEol(normalizeEol(decode(raw)))) === raw`) runs before every non-UTF-8 edit/patch.
  - Strict write encoding rejects unmappable characters instead of emitting `?` placeholders.
  - `writeBytesAtomic` stages on the same filesystem, preserves existing POSIX file mode, cleans dead-PID `.dsh-enc-tmp-*` directories, and re-checks an expected `FsVersion` before replacement. Creation uses an atomic no-replace `link` operation.

## Automatic Detection and Search

Search first runs the official search, then supplements non-UTF-8 results using byte inspection, BOM detection, and `chardet` candidates. It does not use filesystem encoding rules, resolver callbacks, or the filesystem encoding cache.

Existing valid non-ASCII UTF-8 and UTF-8 BOM files still take the native path. Otherwise, filesystem operations keep the existing resolver, configuration, and BOM priority order. For remaining bytes, automatic detection combines `chardet` candidates, bounded non-ASCII sampling, and language evidence about word and character coherence; a candidate must round-trip its bytes, and ordinary automatic write confidence additionally requires it to strictly outscore any distinct alternative, while a tie can still be read. Reading guesses and mutability confidence are independent, so a low-confidence reading requires an explicit encoding to be modified. Low confidence covers a lone short CJK word without other context and repeated accented words; a single accented Latin word can authorize writes when the statistics agree and no other natural fragment reading competes. Weak or short samples may be misidentified. Search uses its own sampling and is independent of configuration.

See [Automatic Encoding Detection Algorithm](./docs/encoding-detection.md) for the full pipeline, scoring formulas, confidence gates, and maintenance invariants.

## Streaming Previews (`streamText`)

The `read` tool streams files at or above its stream threshold, and `workspaceFiles.read` cuts line pages from `streamText`. The official UTF-8 stream stays the normal path, including its UTF-8 BOM, NUL-sampling, EOF, abort, and error behavior.

- The official stream is tried first (an explicitly resolved `utf8` delegates to it directly). Its first chunk containing non-ASCII text is held back until one further chunk succeeds, so a first block that is coincidentally valid UTF-8 cannot be emitted before `FS_NOT_TEXT` is known. On `FS_NOT_TEXT` after ASCII-only output, the file is reopened at the last emitted byte offset after a version recheck (`FS_STALE_VERSION` on change) and decoded with the resolved encoding.
- An explicit UTF-16 rule is probed first: pure ASCII or invalid UTF-8 decodes as UTF-16 (matching `readText`), while protected UTF-8 keeps the native path. A UTF-8 BOM always stays native.
- Streaming reads a bounded look-ahead, not the whole file in the normal auto-detection case. Short files, very long lines, or an explicit UTF-16 rule can still read further (possibly to EOF). A prefix that remains valid UTF-8 across the look-ahead keeps native behavior: a later invalid byte may still surface as `FS_NOT_TEXT` on full consumption, and an encoding rule cannot retract UTF-8 text that has already been emitted. Arbitrarily long dual-valid prefixes are not resolved without reading to EOF.
- `streamText` reads `encodingCache` but never populates it; a later mutation re-detects the file. Explicit `gbk` is strict; automatically detected `gbk` accepts later GB18030 four-byte characters.
- Non-UTF-8 decoding rejects NUL and invalid sequences with `FS_NOT_TEXT`; non-regular targets keep the official errors, and cancellation propagates `FS_ABORTED`.

## Supported 16 Non-UTF-8 Encodings

| Family      | Config / Canonical Names                        | `ripgrep --encoding` Label                      |
| :---------- | :---------------------------------------------- | :---------------------------------------------- |
| UTF-16      | `utf16le`, `utf16be`                            | `utf-16le`, `utf-16be`                          |
| East Asian  | `gbk`, `gb18030`, `big5`, `shift_jis`, `euc-kr` | `gbk`, `gb18030`, `big5`, `shift-jis`, `euc-kr` |
| Single-byte | `windows-1250` ~ `windows-1257`, `iso-8859-1`   | `windows-1250` ~ `windows-1257`, `iso-8859-1`   |

## Service API (`ctx.fsEncoding`)

Mounted synchronously with the active `FileSystem` service:

- `version: string` — current package version.
- `requireActiveFs(): EncodingAdaptiveLocalFileSystem` — returns the active filesystem instance (the sandboxed subclass when sandbox enforcement is enabled); throws `FS_IO_ERROR` when the filesystem is not active.
- `createText(target, content, { encoding, signal?, sandboxPolicy? })` — atomically creates a non-existing file (`createIfAbsent`) using `'utf8'` or any supported `NonUtf8Encoding`.
- `setEncodingResolver(resolver)` / `clearEncodingResolver()` — dynamically set or clear the custom callback and invalidate cached encodings.
- `clearCache(target?)` — explicitly invalidate cached encoding state for one target or all targets.

## Configuration

- `sandbox` (`boolean`, default `true`): Enforce `sandboxPolicy` confinement (`EncodingAdaptiveSandboxedFileSystem`) when enabled, or bypass sandbox mutation checks (`EncodingAdaptiveLocalFileSystem`) when `false` (the host still provides `sandboxPolicy`).
- `encodings` (`Record<string, string>`, default `{}`): Glob-to-encoding overrides (e.g. `{ "*.csv": "gbk", "legacy/**": "shift_jis", "legacy/README.txt": "utf8" }`). Later declarations override earlier ones, so `'utf8'` exemptions must be placed after broader patterns. Invalid encoding names log a warning and are skipped.
- `resolveEncoding` (`EncodingResolver`, optional): Custom sync/async callback `(context) => 'utf8' | NonUtf8Encoding | undefined`.
- `cwd` (`string`, optional): Base directory for relative paths.
- `diffBasisMaxBytes` (`number`, default `10 MiB`): Max UTF-8 byte limit per diff basis side for presentation only (`before: null` when exceeded). Does not cap `writeText` encoding detection or preservation.

## Workspace Change Decoding (`workspaceChanges`)

The package exposes an encoding-aware replacement for the Web changed-files recorder at `@12inch-glorysoft/dsh-fs-encoding-adaptive/workspace-changes`. It keeps the official `workspaceChanges.summary` / `diff` contract, limits, snapshots, captures, cancellation, and cleanup.

1. The bundle patch disables the official `workspace-changes` row only in a Web composition, then inserts this entry; the official row stays in the composition so its config is inherited.
2. The replacement reads raw `git cat-file blob` bytes and captured copies, and decodes them through the active filesystem's resolver, `config.encodings`, protected-UTF-8 rule, and detection algorithm. Other Git commands keep the official implementation.
3. `src/upstream/workspace-changes/bridge.ts` activates only while the official row still carries this plugin's exact disable expression. A later explicit `disabled: true` (recording off) or `disabled: false` (official row enabled) makes the replacement yield instead of reopening or duplicating it.

- **Synchronized TypeScript source**: the minimal necessary official implementation is kept as readable TypeScript under `src/upstream/workspace-changes/`, synced from `@deepseek-ai/dsh-workspace-changes@0.3.0-rc.5` (`src/`, MIT; `LICENSE` is shipped with the package alongside it). Public `Config`, `inject`, `name`, and the shared summary/diff types are re-exported from the official package entry instead of being copied, so `@deepseek-ai/dsh-workspace-changes` is declared as an optional peer dependency (required only when `./workspace-changes` is loaded). Each file records its upstream source and deviations; `pnpm build` is a plain `tsc` compile with no patch or generator step. `src/fs/local.ts` adds `decodeTextSnapshot` so snapshot blobs and captured copies share the same read-only decoding path without re-reading files or populating caches.
- **Configuration**: `timeoutMs`, `outputMaxBytes`, `maxFiles`, `maxFileBytes`, and `diffTimeoutMs` are inherited from the official row when the enhanced row does not set them; explicit enhanced values win. Invalid inherited bounds fail plugin load rather than being widened. Encoding rules are configured on the filesystem plugin, not here.
- **Migration and limits**: an existing explicit `disabled: true` on `workspace-changes` stays off; to hide the card, disable either row. An explicit `disabled: false` restores the official implementation, and configuration changes take effect after a restart. Non-Git coverage remains limited to file-tool captures, and summaries/comparisons live only until the Host session is disposed, so a restart has no earlier card. Low-confidence automatic detection may display differently from an explicitly configured rule.

## Sandbox Compatibility Note

The plugin declares `sandboxPolicy` as a required Cordis dependency (`inject: ['sandboxPolicy']`). When `sandbox: true` (default), `EncodingAdaptiveSandboxedFileSystem extends EncodingAdaptiveLocalFileSystem` and enforces per-call `sandboxPolicy` confinement (`checkedTarget`, synced cleanly from `@deepseek-ai/dsh-fs-sandbox` into `src/upstream/sandbox-fence.ts`) on `createText` and all five mutating `FileSystem` operations before calling `super.*`. When `sandbox: false`, `EncodingAdaptiveLocalFileSystem` is instantiated directly without mutation confinement checks.
