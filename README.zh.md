# dsh-fs-encoding-adaptive

[English](./README.md) | **简体中文**

适用于 DeepSeek Harness（`dsh`）的自适应编码 `FileSystem` 提供者、`ctx.fsEncoding` 服务与 `grep` 增强插件。

## 设计原则

本项目的目标是在保留官方 DSH 文件系统行为的同时，扩展对非 UTF-8 文件的读取、写入与检索支持。在这些编码扩展能力之外，其余操作均直接委托给官方公开 API 或继承其实现。

- 未配置用户指定编码时，保留原生行为并补充非 UTF-8 支持。
- 通过配置、解析回调或 `createText` 选定的编码属于明确的用户选择（包括针对已有纯 ASCII 文件的规则）。在下列边界内严格尊重该选择，同时保留官方沙箱、版本校验、原子写入及错误处理保护。
- 已有的非 ASCII 合法 UTF-8 文件与 UTF-8 BOM 文件将继续受保护，不受宽泛编码规则影响，始终走原生 UTF-8 路径。

- **默认 UTF-8 与 UTF-8 BOM 保护**：未配置显式规则时，官方 `LocalFileSystem` 可合法处理的文件（UTF-8、UTF-8 BOM `EF BB BF`、ASCII、新建文件）直接透传至 `super.*` 公开方法。即使配置了编码规则（`resolveEncoding` 回调或 `config.encodings`），包含**非 ASCII 合法 UTF-8 字符或 UTF-8 BOM** 的已有常规文件仍受保护并走原生 UTF-8 路径。流式读取（`streamText`）先完整走官方流式实现；仅当它在只输出过 ASCII 文本后报告 `FS_NOT_TEXT` 时，才执行带版本校验的非 UTF-8 回退（见[流式预览](#流式预览-streamtext)）。
- **优先级（`callback > config.encodings > auto-detection`）与统一版本化缓存**：
  - `resolveEncoding` 回调（同步或异步）优先级高于 `config.encodings` glob 规则，后者优先级高于 BOM/`chardet` 自动检测。
  - 普通回调异常或不支持的返回值会记录警告并回退至 `config.encodings` -> 自动检测；取消信号（`AbortSignal` / `FS_ABORTED`）会继续向上抛出 `FS_ABORTED`。一旦选定编码，解码、无损往返或严格编码失败时不会静默切换为其他编码。当未选定编码且旧内容无法检测为受支持的文本时，普通整文件覆盖写入保留原生 UTF-8 覆盖行为。
  - 已解析的编码（包括显式 `'utf8'` 结果）会按 `targetKey` + `FsVersion` 缓存在各文件系统操作（`createText`、`readText`、`writeText`、`editText`、`patchText`）之间，并在 `deleteFile`、`moveFile`、文件版本变化或规则/回调更新时失效。`streamText` 从一开始就只读取 `encodingCache`，且从不填充缓存：仅用于展示或未完整消费的预览不得授权后续写操作。`grep` 独立运行纯 BOM/`chardet` 自动检测，不使用 `encodingCache`、`config.encodings` 与 `resolveEncoding`。
  - 已配置的规则会主动生效于**新建文件**与**可接管的已有文件**（无 UTF-8 BOM 的纯 ASCII 文件，或直接按配置编码解释的非 UTF-8 字节——不会隐式执行 ASCII 到 UTF-16 的转换）。
  - 普通 `moveFile` 保留源文件字节与编码，不会按目标路径规则自动转码。
- **显式文件创建（`ctx.fsEncoding.createText`）**：使用显式 `'utf8' | NonUtf8Encoding` 创建新文件（`createIfAbsent` 语义：若常规文件已存在则抛出 `FS_NOT_OBSERVED`），不自动添加 BOM，并在 UTF-8 与非 UTF-8 路径上均强制执行 `sandboxPolicy`（`checkedTarget`）约束。
- **不访问私有成员的单继承链**：`EncodingAdaptiveSandboxedFileSystem` 继承自 `EncodingAdaptiveLocalFileSystem`（后者继承官方 `LocalFileSystem`），仅委托公开 API，并将与上游同步的辅助逻辑（`sandbox-fence.ts` 与 `atomic-write.ts`）隔离在 `src/upstream/` 下。
- **不替换官方工具的两段式模型引导**：当 `systemPrompt` 挂载时，轻量级且感知可用工具范围的 `tool:fs-encoding-adaptive` 段落会预先告知模型：可见的内置文件系统与检索工具（`read`、`write`、`edit`、`apply_patch`、`str_replace_editor`、`grep`）在 UTF-8 之外透明支持这 16 种非 UTF-8 编码；局部编辑与整文件 `write` 传入普通 Unicode 文本，自动编码回原有编码并保留 BOM 与换行符，保存前完成严格无损往返校验。通过 `read` 或 `str_replace_editor`（`view`）读取非 UTF-8 文件时，还会附带单文件提示，报告其编码、BOM 状态（`present`/`none`）、换行符、来源、置信度，以及适用时的低置信度或混合换行限制。同一 Agent 对同一文件在这些编码属性不变时只提示一次；属性变化，或 Agent 被重建、压缩、销毁后会再次提示。
- **无损变更安全（Lossless mutation safety）**：
  - 非 UTF-8 读取通过 `stat1 -> readFile -> stat2` 校验将字节内容与官方 `FsVersion` 配对。
  - 低置信度检测结果会拒绝修改操作，除非通过回调或 `config.encodings` 显式锁定编码。
  - 混合换行符（`LF` + `CRLF` / `CR`）会拒绝编辑/补丁操作，以防破坏行尾格式。
  - 每次非 UTF-8 编辑/补丁操作前都会执行全链路往返校验（`encode(restoreEol(normalizeEol(decode(raw)))) === raw`）。
  - 严格写入编码会拒绝无法映射的字符，而不会静默替换为 `?` 占位符。
  - `writeBytesAtomic` 在同一文件系统上暂存临时文件，保留原有 POSIX 文件权限模式，清理已退出 PID 的 `.dsh-enc-tmp-*` 目录，并在替换前再次校验期望的 `FsVersion`。文件创建使用原子化不覆盖的 `link` 操作。

## 自动检测与检索

检索功能会先执行官方搜索，再通过字节检查、BOM 检测及 `chardet` 候选编码补充非 UTF-8 结果。该过程不使用文件系统编码规则、解析回调或文件系统编码缓存。

已有合法的非 ASCII UTF-8 和 UTF-8 BOM 文件仍走原生路径；其余情况沿用既有的解析回调、配置和 BOM 优先级。对于其他字节序列，自动检测结合 `chardet` 候选、有界的非 ASCII 采样，以及语言层面有关词和字符连贯性的证据；候选编码必须能完成字节往返，普通自动候选的写入置信度还要求它严格胜过任何不同的候选解读，平局仍可尝试读取。读取时的猜测与可修改置信度相互独立，低置信度的内容需要指定编码后才能修改。孤立的短 CJK 词和重复出现的重音词保持低置信；当统计一致且没有其他自然的片段读法竞争时，单个重音拉丁词可以授权写入。过短或信息不足的样本可能被误判。检索使用自己的采样方式，独立于配置。

完整的自动识别流程、打分公式、置信度门禁与维护边界见 [编码自动识别算法说明](./docs/encoding-detection.zh.md)。

## 流式预览（`streamText`）

`read` 工具会对达到流式阈值的大文件使用流式读取，`workspaceFiles.read` 则从 `streamText` 中切分行页。官方 UTF-8 流仍是正常路径，其 UTF-8 BOM、NUL 采样、EOF、取消与错误行为保持不变。

- 先运行官方流（显式解析为 `utf8` 时直接委托）。首个含非 ASCII 文本的块会暂存，直到再成功读到一个块才输出，避免“首块恰好是合法 UTF-8”的内容在 `FS_NOT_TEXT` 出现前被输出。仅输出过 ASCII 后报告 `FS_NOT_TEXT` 时，才会重新校验版本（变化报告 `FS_STALE_VERSION`）并从最后已输出字节偏移重新打开，按解析出的编码解码。
- 显式 UTF-16 规则会先探测：纯 ASCII 或非法 UTF-8 按 UTF-16 解码（与 `readText` 一致），受保护的 UTF-8 保留原生路径；UTF-8 BOM 始终保留原生路径。
- 流式读取在常规自动识别下只消费有界前看，不读取整个文件；但短文件、超长单行或显式 UTF-16 规则仍可能读得更远（甚至到 EOF）。前缀在该窗口内始终是合法 UTF-8 时保留原生行为：后续若出现非法字节，全文消费仍可能返回 `FS_NOT_TEXT`，且编码规则无法撤回已经输出的 UTF-8 文本。任意长的“双重合法”前缀在不读到 EOF 的情况下无法消歧。
- `streamText` 只读取 `encodingCache`，从不填充它；后续修改会重新检测文件。显式 `gbk` 严格；自动检测出的 `gbk` 接受后续的 GB18030 四字节字符。
- 非 UTF-8 解码遇到 NUL 或非法序列返回 `FS_NOT_TEXT`；非常规文件保持官方错误；取消传播 `FS_ABORTED`。

## 支持的 16 种非 UTF-8 编码

| 编码族   | 配置 / 规范名称                                 | `ripgrep --encoding` 标签                       |
| :------- | :---------------------------------------------- | :---------------------------------------------- |
| UTF-16   | `utf16le`, `utf16be`                            | `utf-16le`, `utf-16be`                          |
| 东亚编码 | `gbk`, `gb18030`, `big5`, `shift_jis`, `euc-kr` | `gbk`, `gb18030`, `big5`, `shift-jis`, `euc-kr` |
| 单字节   | `windows-1250` ~ `windows-1257`, `iso-8859-1`   | `windows-1250` ~ `windows-1257`, `iso-8859-1`   |

## 服务 API（`ctx.fsEncoding`）

随当前活跃的 `FileSystem` 服务同步挂载：

- `version: string` — 当前包版本号。
- `requireActiveFs(): EncodingAdaptiveLocalFileSystem` — 返回当前活跃的文件系统实例（启用沙箱约束时为沙箱子类）；若文件系统未处于活跃状态则抛出 `FS_IO_ERROR`。
- `createText(target, content, { encoding, signal?, sandboxPolicy? })` — 使用 `'utf8'` 或任意受支持的 `NonUtf8Encoding` 原子创建一个尚不存在的文件（`createIfAbsent`）。
- `setEncodingResolver(resolver)` / `clearEncodingResolver()` — 动态设置或清除自定义解析回调，并使已缓存的编码状态失效。
- `clearCache(target?)` — 显式清除单个目标或全部目标的缓存编码状态。

## 配置项

- `sandbox`（`boolean`，默认 `true`）：启用时使用 `sandboxPolicy` 约束文件写入权限（`EncodingAdaptiveSandboxedFileSystem`）；设为 `false` 时绕过沙箱写入检查（`EncodingAdaptiveLocalFileSystem`，宿主仍会提供 `sandboxPolicy`）。
- `encodings`（`Record<string, string>`，默认 `{}`）：按路径 glob 覆盖编码的映射规则（例如 `{ "*.csv": "gbk", "legacy/**": "shift_jis", "legacy/README.txt": "utf8" }`）。后声明的规则优先级更高，因此 `'utf8'` 豁免规则需放在更宽泛的匹配模式之后。无效的编码名称会记录警告并跳过。
- `resolveEncoding`（`EncodingResolver`，可选）：自定义同步/异步解析回调 `(context) => 'utf8' | NonUtf8Encoding | undefined`。
- `cwd`（`string`，可选）：相对路径的基准目录。
- `diffBasisMaxBytes`（`number`，默认 `10 MiB`）：仅用于展示的 diff 基准单侧最大 UTF-8 字节数限制（超出时 `before: null`）。不会限制 `writeText` 的编码检测或保留。

## 工作区变更解码（`workspaceChanges`）

本包在 `@12inch-glorysoft/dsh-fs-encoding-adaptive/workspace-changes` 提供编码感知的 Web 变更记录器替代入口，保持官方 `workspaceChanges.summary` / `diff` 契约、限额、快照、捕获、取消与清理。

1. 组合包补丁仅在 Web 组合中禁用官方 `workspace-changes` 行并插入本入口；官方行仍留在组合中，以便继承其配置。
2. 替代入口读取 `git cat-file blob` 的原始字节与捕获副本，通过活动文件系统的 resolver、`config.encodings`、受保护 UTF-8 规则和检测算法解码；其他 Git 命令保持官方实现。
3. `src/upstream/workspace-changes/bridge.ts` 仅在官方行仍带有本插件的精确禁用表达式时激活。之后 profile 显式写入 `disabled: true`（关闭记录）或 `disabled: false`（启用官方行）时，替代入口让位，不会重开或重复服务。

- **同步的 TypeScript 源码**：只在 `src/upstream/workspace-changes/` 保留无法通过公开接口替代的必要官方源码，按原结构同步自 `@deepseek-ai/dsh-workspace-changes@0.3.0-rc.5`（`src/`，MIT；随包附带 `LICENSE`）。公开的 `Config`、`inject`、`name` 及摘要/diff 共享类型直接从官方包入口再导出而不复制，因此将 `@deepseek-ai/dsh-workspace-changes` 声明为可选 peer 依赖（仅在加载 `./workspace-changes` 时需要）。每个文件标注上游来源与修改点。`pnpm build` 只是普通 `tsc` 编译，不包含补丁或生成步骤。`src/fs/local.ts` 新增 `decodeTextSnapshot`，使快照 blob 与捕获副本共用同一条只读解码路径，不重读文件、不写入缓存。
- **配置**：增强行未显式设置时，`timeoutMs`、`outputMaxBytes`、`maxFiles`、`maxFileBytes`、`diffTimeoutMs` 从官方行继承；增强行显式值优先。继承到的无效限额会使插件加载失败，不会静默放宽。编码规则继续在文件系统插件上配置。
- **迁移与限制**：官方行上已有的显式 `disabled: true` 会保持关闭；要隐藏卡片可禁用任一行。显式 `disabled: false` 会恢复官方实现，配置变更在重启后生效。非 Git 覆盖仍限于 file-tool 捕获；摘要与比较仅存活到 Host Session 释放，重启后没有旧卡片；低置信度自动检测的展示可能与显式规则不同。

## 沙箱兼容性说明

本插件将 `sandboxPolicy` 声明为必需的 Cordis 依赖（`inject: ['sandboxPolicy']`）。当 `sandbox: true`（默认）时，`EncodingAdaptiveSandboxedFileSystem extends EncodingAdaptiveLocalFileSystem` 会在调用 `super.*` 之前，对 `createText` 以及全部五个修改类 `FileSystem` 操作按次强制执行 `sandboxPolicy` 范围校验（`checkedTarget`，从 `@deepseek-ai/dsh-fs-sandbox` 干净同步至 `src/upstream/sandbox-fence.ts`）。当 `sandbox: false` 时，将直接实例化 `EncodingAdaptiveLocalFileSystem`，不执行写入沙箱约束检查。
