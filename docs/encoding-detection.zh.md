# 编码自动识别算法说明

[English](./encoding-detection.md) | **简体中文**

本文档说明 `dsh-fs-encoding-adaptive` 在未显式指定编码时如何自动识别非 UTF-8 文本编码，以及读取猜测与写入授权（置信度）为何分离。适合两类读者：

- **使用者**：理解为什么某些文件可读不可写、为什么短样本可能被拒绝修改，以及何时应当通过 `config.encodings` 或 `resolveEncoding` 锁定编码。
- **维护者**：记录核心模块、打分公式、安全不变量与调参边界，便于后续演进与回归验证。

相关源码位置：

- 入口与总流水线：`src/encoding/detect.ts`
- 非 ASCII 片段采样：`src/encoding/fragments.ts`
- 候选归一化、语言证据评分与置信度判定：`src/encoding/candidates.ts`
- 检索独立采样：`src/search/inspect.ts`

---

## 1. 总体流程与优先级

自动检测只在**没有更高优先级规则命中**且**内容不是合法 UTF-8** 时触发。完整判定顺序如下：

```mermaid
flowchart TD
    A["输入文件字节 raw"] --> B{"UTF-8 / UTF-8 BOM?"}
    B -- "是（含纯 ASCII 且无规则）" --> N["原生 UTF-8 路径"]
    B -- "否" --> C{"UTF-32 BOM?"}
    C -- "是" --> X1["拒绝 FS_NOT_TEXT"]
    C -- "否" --> D{"显式偏好 / 回调 / config.encodings?"}
    D -- "命中" --> V["整文件无损往返校验"]
    D -- "未命中" --> E{"UTF-16LE / BE BOM?"}
    E -- "是" --> V
    E -- "否" --> F["提取 <=64 KiB 窗口运行 chardet"]
    F --> G{"无 BOM UTF-16 判定?"}
    G -- "命中且往返通过" --> OK1["返回 utf16le / utf16be"]
    G -- "否" --> H{"二进制控制字节检查"}
    H -- "含 NUL 或 >2% C0 控制字节" --> X2["拒绝 FS_NOT_TEXT"]
    H -- "通过" --> I["chooseCandidateEncoding<br/>片段采样 + 候选评分 + 往返校验"]
    I -- "找到可往返候选" --> OK2["返回 { encoding, confident }"]
    I -- "无候选可往返" --> X3["拒绝 FS_NOT_TEXT"]
```

关键边界：

1. **UTF-8 保护优先**：已有的非 ASCII 合法 UTF-8 与 UTF-8 BOM 文件始终走原生路径，不会进入非 UTF-8 自动检测。
2. **显式规则不降级**：命中回调、`config.encodings` 或 UTF-16 BOM 后，只校验该编码是否能整文件无损往返，失败直接报错（`FS_NOT_TEXT`），不会静默改猜其他编码。
3. **无 BOM UTF-16 先于二进制检查**：因为 UTF-16 合法包含 `0x00`，所以在 `hasBinaryControlBytes` 之前先检查 `chardet` 首位 UTF-16 候选以及 `detectBomlessAsciiUtf16`（偶数长度 ≥ 4、前 64 KiB 中至少 75% 的奇偶字节对呈现 ASCII-UTF-16 零字节模式，且整文件往返通过）。
4. **二进制快速拒绝**：经过 UTF-16 检查后，若仍包含 `0x00`，或非空白 C0 控制字节（排除 `TAB`/`LF`/`FF`/`CR`/`ESC`）与 `0x7F` 占比超过 `2%`，直接判定为二进制文件。

### 流式预览采样

`streamText` 的正常路径始终是官方 UTF-8 流。ASCII 块会随读随输出，但首个含非 ASCII 文本的块会暂存，直到流再成功产出一个块。这样，“首块恰好是合法 UTF-8”（GBK XML/Java 中常见）的内容不会在下一块报告 `FS_NOT_TEXT` 之前被展示。

仅当已提交输出全为 ASCII 且官方流报告 `FS_NOT_TEXT` 时，才运行下述检测流程：

- 回退在重新校验文件版本后，从最后已输出字节偏移处重新打开（ASCII 文本与字节一一对应）。读取 **64 KiB** 窗口，并从首个非 ASCII 字节之前至多 **256 字节**处开始检测，使短 XML/Java 片段仍保留语言证据；当检测区域不足 **8 KiB** 时继续读取。若原生流此前暂存过非 ASCII 块，其失败点仍可能位于合法 UTF-8 前缀内，因此再补读一个块再判定；否则一个块加检测上下文即可。样本有界，但短文件、超长单行或显式 UTF-16 规则仍可能读得更远。分块只拼接一次，剩余内容由同一迭代器继续流式读取。
- NUL 字节也作为证据，因此纯 ASCII 文本的无 BOM UTF-16 可被识别。非 EOF 样本会按候选编码的完整字符边界尝试检测后再做往返校验；解码器仍接收原始完整字节。EOF 时不会为了强行得到结果而裁剪字节。
- 样本在该有界前看内始终是合法 UTF-8 时，取消回退并保留原生 `FS_NOT_TEXT`。这不能消解任意长的“双重合法”前缀：即使已输出原生 UTF-8 文本，全文消费仍可能返回 `FS_NOT_TEXT`，且编码规则无法撤回已输出的内容。
- 存在 UTF-8 BOM、已输出内容含 NUL、显式 `'utf8'` 选择或文件版本变化时，同样取消回退（原生 `FS_NOT_TEXT`；版本变化报告 `FS_STALE_VERSION`）。显式 `'utf8'` 解析结果直接委托官方流。
- 显式 UTF-16 选择会在原生流之前探测：纯 ASCII 或非法 UTF-8 按 UTF-16 解码（与 `readText` 一致），受保护的 UTF-8 保留原生路径；UTF-8 BOM 始终保留原生路径。
- 显式 `gbk` 使用严格 GBK 表，拒绝仅 GB18030 支持的四字节字符；自动检测出的 `gbk` 使用 GB18030 表，使后续出现的四字节字符仍能解码。这与整文件规则一致。

---

## 2. 为什么不能只靠全文件 `chardet`

在真实代码仓库中，大量非 UTF-8 文件（如 Java / C / JS / SQL 源文件）95% 以上都是纯 ASCII，只有少量注释或字符串包含中文、日文、韩文或西欧重音字符：

- 全文件送入 `chardet` 时，高占比 ASCII 会严重稀释非 ASCII 字节统计，导致 `chardet` 强烈偏向 `ISO-8859-1` / `windows-1252`。
- 另一方面，全文件前 64 KiB 可能全是 ASCII 或只有一处偶然可解为中文的 Latin-1 字节（例如 `// ÖÐÎÄ` 后隔数千行才出现 `// àé`），只看文件头部样本会误判。

因此算法引入了**有界非 ASCII 片段采样**与**跨语种连贯性评分**。

---

## 3. 有界非 ASCII 片段采样（`extractFragments`）

`src/encoding/fragments.ts` 对 `raw` 做一次前向线性扫描：

- **切分方式**：按 ASCII 空白字节（`0x20`、`0x09..0x0D`）切分 token。
  - **多字节安全性**：支持的 14 种非 UTF-16 编码（GBK/GB18030、Big5、Shift_JIS、EUC-KR 以及 9 种单字节编码）的所有多字节尾字节均不会落在 `0x09..0x0D` 或 `0x20`，因此按 ASCII 空白切分不会劈断任何多字节字符。
- **采样收集**：仅复制包含至少一个高位字节（`>= 0x80`）的完整 token，以单个 `0x20` 拼接，总预算上限为 **16 KiB**（`FRAGMENT_BUDGET_BYTES = 16384`）。一旦下一个完整 token 超出剩余预算即停止，绝不截断单个 token。
- **上下文标记 `hasAsciiWord`**：同一次扫描中记录是否存在独立的纯 ASCII 字母/数字 token（纯空白不计入）。用于区分“孤立短词文件（如 `你好`）”与“嵌入在正常源码中的短词（如 `class A { // 中文 }`）”。
- **超长首 token 回退**：如果第一个非 ASCII token 本身就超过 16 KiB（例如压缩单行文件），采样结果为空（`hasFragments = false`），后续自动回退到全文件 `chardet` 先验统计。

---

## 4. 候选收集与别名降权

`chooseCandidateEncoding` 同时运行两组统计：

- **`prior`**：全文件窗口（最多 64 KiB，大文件锚定在首个高位/NUL 字节前 256 字节处）的 `chardet.analyse` 置信度。
- **`local`**：16 KiB 非 ASCII 片段的 `chardet.analyse` 置信度（仅当 `hasFragments` 时）。

归一化规则：

1. 忽略 `utf-8`、`ascii`、`utf-16le`、`utf-16be`（UTF-8 和 UTF-16 已在前面阶段处理）。
2. `gbk`、`gb2312`、`gb18030` 统一归并为 `gb18030` 参与评分；最终选中且整文件往返校验时，**优先选 `gbk`**，不通过再退回 `gb18030`。
3. **不支持的 ISO-8859 别名兜底（`CHARDET_ALIASES`）**：
   - `iso-8859-2 -> windows-1250`、`iso-8859-5 -> windows-1251`、`iso-8859-6 -> windows-1256`、`iso-8859-7 -> windows-1253`、`iso-8859-8 -> windows-1255`、`iso-8859-9 -> windows-1254`。
   - 仅由别名产生的候选标记为 `aliasOnly = true`，统计权重乘以 `ALIAS_PENALTY = 0.1`（无论是否命中片段采样），且**永远返回 `confident: false`（只读）**。
   - 若后续出现真实受支持编码名，会直接替换先前的 `aliasOnly` 条目，不混用两者统计值。

---

## 5. 候选评分模型（`assessText`）

当 `hasFragments` 为真时，每个候选按片段解码文本计算总分：

$$\text{score} = \text{evidence} + \text{stat}, \quad \text{stat} = \frac{\text{prior} \cdot \text{scale} + 2 \cdot \text{local} \cdot \text{scale}}{100}$$

其中普通候选 $\text{scale} = 1$，`aliasOnly` 候选 $\text{scale} = 0.1$。当 `hasFragments` 为假时，$\text{score} = \text{prior} \cdot \text{scale}$。

`assessText` 的语言连贯性证据（`evidence`）由以下对称规则组成：

| 维度             | 适用范围                                                                | 规则与权重                                                                                                                                                      |
| :--------------- | :---------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 异常码点惩罚     | 所有候选                                                                | `U+FFFD`、C1 控制区 `U+0080..U+009F`、私用区 `U+E000..U+F8FF` 与 `U+F0000..U+10FFFD`，每个 `-2`                                                                 |
| 日文假名+汉字    | `shift_jis`                                                             | 包含至少一个全角假名的连续“汉字+全角假名”片段，每字符 `+0.8`（半角片假名不计）                                                                                  |
| 汉字成词与冲突   | 非 `euc-kr` 且当前运行时支持 `Intl.Segmenter('zh')`                     | 连续汉字串分词：长度 ≥ 2 的词典词计入 `hanScore`（每字 `+1.0`）；完全无词的连续汉字片段累加 `hanConflicts`；有任意冲突时有效冲突为 `hanConflicts + 1`，最终加 $\max(0, \text{hanScore} - \text{effectiveHanConflicts})$ |
| 韩文谚文与冲突   | `euc-kr`                                                                | 长度 ≥ 2 的连续 Hangul 音节 `[가-힣]` 计入 `hangulScore`（独立每字 `+0.65`，紧邻汉字每字 `+0.15`）；孤立单音节 Hangul 与未解释汉字累加 `koreanConflicts`，有任意冲突时有效冲突为 $(\text{koreanConflicts} + 1) \times 0.65$，最终加 $\max(0, \text{hangulScore} - \text{effectiveKoreanConflicts})$ |
| 拉丁重音词       | 所有候选（`\p{Script=Latin}+`）                                         | ASCII 与扩展拉丁混合词且**不含 ≥ 3 连续高位字节**（`!hasStackedHighRun`）时，每个扩展字母 `+0.5`；全扩展且大小写混杂（`isMixedCaseExtended`，长度 ≥ 2）时 `-0.5` |
| 弱脚本（非拉丁） | 非 `aliasOnly` 且 (`local > 0` 或 `prior >= 10`) 的西里尔/希腊/阿拉伯/希伯来字母 | 每字符 `+0.14`                                                                                                                                                  |

排序规则：**片段中不含 `U+FFFD` 的候选优先**，其次按 `score` 降序排列。

> **设计要点**：Han 与 Hangul（`euc-kr`）采用同构的“正向连贯证据 − 有效冲突”公式（仅按各自单字权重 `1.0` 与 `0.65` 缩放）。这既保证 1 个无词汉字就能抵消 1 个偶然误拼的双字词（如 Latin-1 的 `ÖÐÎÄ` + `àé`），也防止 GBK/Big5 字节在 EUC-KR 码表下产生随机单音节或汉谚混杂乱码反超真实词组。

---

## 6. 字节往返校验与“读/写置信度分离”

按排序依次对候选执行**整文件** `roundTripsCleanly` 校验，取第一个通过者作为读取结果：

- 非 UTF-16 解码不得出现 `U+FFFD`；
- 解码后不得包含 `NUL` 或超过 `2%` 的异常 C0 控制字符；
- `iso-8859-1` 不得包含 C1 控制区 `0x80..0x9F`（避免误吞 `windows-1252` 符号字节）；
- `encodeTextRaw(decodeBytesRaw(raw))` 必须与原始 `raw` **逐字节完全相等**。

**读取结果与写入授权（`confident`）独立判定**：

1. **`aliasOnly` 候选**：可读，但始终 `confident = false`。
2. **`!hasFragments` 回退**：`confident = (prior >= 45) && (prior >= topPrior - 15)`。
3. **`hasFragments` 常规路径**：
   - **严格胜出条件（`marginOk`）**：必须在 `score` 上**严格大于**下一个产生不同有效解码文本的候选；平局仍可读，但不能自动写入。
   - **CJK 编码（`gbk`/`gb18030`/`big5`/`shift_jis`/`euc-kr`）**：要求 `marginOk` 且满足以下之一：
     - `strongStats`（`prior >= 45 && local >= 45`）；
     - `evidence > 2`（例如 4 字词 `订单管理`）；
     - `evidence === 2 && fragments.hasAsciiWord`（例如源码中的 2 字注释 `// 中文`，而孤立的 `你好` 或仅空格填充的 `   你好` 保持低置信）。
   - **非拉丁单字节编码（`windows-1251/1253/1255/1256`）**：要求 `marginOk` 且 `singleByteEvidence`（`local >= 45`，或 `prior >= 45 && local > 0 && !stacked && (accented > 0 || punctuation || multiWord)`）。
   - **拉丁单字节编码（`windows-1250/1252/1254/1257`、`iso-8859-1`）**：在 `marginOk && singleByteEvidence` 基础上，还需满足：
     - `multiWord`（至少 2 个**互不相同**、非乱码形态的含非 ASCII 词，避免单个重音词重复多次伪造证据）；或
     - `weakLatin && !rivalReading`：`weakLatin` 指含非 ASCII 标点，或 `strongStats` 下恰好 1 个自然重音词且无连续高位乱码；`rivalReading` 检查是否存在任意其他 `local > 0` 候选（含别名候选）给出了不同的自然片段读法且 `evidence >= best.evidence`——一旦存在竞争读法，就降为只读。

最后，在真正执行修改（`editText` / `patchText` / 保留原编码覆盖写入）前，`assertLosslessMutationReady` 还会执行三道门禁：

1. `decoded.confident === true`；
2. 非混合换行符（`eol !== 'mixed'`）；
3. 全链路 `encode(restoreEol(lfText, eol)) === raw` 逐字节一致。

---

## 7. 检索（`grep`）的独立路径

`src/search/inspect.ts` 复用同一套 `decodeAndValidateNonUtf8` 检测核心，但在采样与配置边界上保持独立：

- **独立于配置与缓存**：不使用 `encodingCache`、`config.encodings` 或 `resolveEncoding` 回调。
- **64 KiB 首个非 ASCII 窗口**：顺序读取文件，找到第一个包含高位字节或 `0x00` 的 64 KiB 块即停止；若在窗口边界截断，先裁掉末尾不完整 UTF-8 序列检查是否为 UTF-8，否则在调用 `decodeAndValidateNonUtf8` 时最多回退裁剪 0–3 个尾部字节以避开跨窗口截断的多字节字符。
- **只读语义**：检索只消费识别出的 `encoding` 传给 `ripgrep --encoding`，不涉及写入置信度门禁。

---

## 8. 已知边界与维护指南

### 已知边界（预期行为）

- **极短或纯单字样本**：如孤立的 `你好`、`FIND_中文`、`// 共 10 条`、`// 是/否`、重复出现的单个重音词（如重复 4 次 `příliš`），在无完整语言模型时本质上信息不足。设计上宁可保持 `confident = false`（只读），也不冒损坏字节的风险自动授权写入；需要修改时应通过 `config.encodings` 或 `resolveEncoding` 显式指定编码。
- **ICU 数据缺失环境**：若运行环境的 Node.js 未包含 `zh` 的 `Intl.Segmenter` 数据，`zhSegmenter` 会优雅降级为 `undefined`，此时自动检测退化为依赖 `chardet` 统计与其他脚本特征，不会抛错。

### 维护与调参检查清单

修改 `src/encoding/fragments.ts`、`src/encoding/candidates.ts` 或 `src/encoding/detect.ts` 时，建议始终守住以下不变量，并运行 `test/encoding.test.ts`、`test/filesystem.test.ts` 与 `test/grep.test.ts` 验证：

1. **拉丁误判防护**：含远距离 Latin-1 片段的文件（如 `// ÖÐÎÄ` + `// àé`）与西欧重音词（`café`、`ÅÄÖÜ`、`àéèù`、`ÖÐ ÎÄ`）不得误判为 GBK。
2. **多字节紧贴 ASCII**：`foo中文`、`id測試`、`foo名前の設定` 等紧贴 ASCII 标识符的多字节文本不得被拉丁规则误吸。
3. **跨语种对称性**：调整 Han / Hangul / Kana / Latin 任一分支权重时，需同步验证 GBK（含单字+词组混合）、Big5、Shift_JIS、EUC-KR（含少量汉字）与单字节拉丁/西里尔，避免某一编码凭低门槛加分系统性压过其他编码。
4. **读写分离不松动**：低置信样本（孤立短 CJK、重复单重音词、有竞争读法的单重音词、纯别名命中、平局候选）必须继续拒绝写入且不覆盖原字节。
5. **回退路径一致**：`!hasFragments` 分支与 `hasFragments` 分支必须保持相同的别名降权与 UTF-8/UTF-16 排除语义。
