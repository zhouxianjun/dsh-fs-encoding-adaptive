# Automatic Encoding Detection Algorithm

**English** | [简体中文](./encoding-detection.zh.md)

This document explains how `dsh-fs-encoding-adaptive` detects non-UTF-8 text encodings when no explicit encoding is configured, and why read guesses are decoupled from write authorization (`confident`). It is intended for both:

- **Users**: understanding why certain files are readable but read-only, why short or ambiguous samples reject mutations, and when to pin encodings via `config.encodings` or `resolveEncoding`.
- **Maintainers**: recording the module boundaries, scoring formulas, safety invariants, and tuning guardrails for future changes.

Relevant source files:

- Entry point and detection pipeline: `src/encoding/detect.ts`
- Bounded non-ASCII fragment sampling: `src/encoding/fragments.ts`
- Candidate normalization, language evidence scoring, and confidence gating: `src/encoding/candidates.ts`
- Independent search sampling: `src/search/inspect.ts`

---

## 1. End-to-End Pipeline and Precedence

Automatic detection runs only when **no higher-priority rule applies** and the bytes are **not valid UTF-8**. The full decision order is:

```mermaid
flowchart TD
    A["Input bytes raw"] --> B{"UTF-8 / UTF-8 BOM?"}
    B -- "Yes (incl. pure ASCII without rule)" --> N["Native UTF-8 path"]
    B -- "No" --> C{"UTF-32 BOM?"}
    C -- "Yes" --> X1["Reject FS_NOT_TEXT"]
    C -- "No" --> D{"Explicit preference / callback / config.encodings?"}
    D -- "Matched" --> V["Full-buffer lossless round-trip check"]
    D -- "Not matched" --> E{"UTF-16LE / BE BOM?"}
    E -- "Yes" --> V
    E -- "No" --> F["Extract <=64 KiB window and run chardet"]
    F --> G{"BOM-less UTF-16 check?"}
    G -- "Matched and round-trips" --> OK1["Return utf16le / utf16be"]
    G -- "No" --> H{"Binary control-byte check"}
    H -- "NUL or >2% C0 control bytes" --> X2["Reject FS_NOT_TEXT"]
    H -- "Pass" --> I["chooseCandidateEncoding<br/>fragment sampling + scoring + round-trip"]
    I -- "Reversible candidate found" --> OK2["Return { encoding, confident }"]
    I -- "None round-trips" --> X3["Reject FS_NOT_TEXT"]
```

Key boundaries:

1. **UTF-8 protection first**: Existing valid non-ASCII UTF-8 and UTF-8 BOM files always stay on the native UTF-8 path.
2. **Explicit selections never fall back**: Once a callback, `config.encodings` rule, or UTF-16 BOM selects an encoding, it must losslessly round-trip the entire buffer; failures throw `FS_NOT_TEXT` instead of guessing another encoding.
3. **BOM-less UTF-16 runs before binary rejection**: Because UTF-16 legitimately contains `0x00`, the detector checks both a top-ranked `chardet` UTF-16 match and `detectBomlessAsciiUtf16` (even length ≥ 4, at least 75% odd/even zero-byte pairs in the leading 64 KiB, and full-buffer round-trip) before rejecting on NUL bytes.
4. **Binary rejection**: After UTF-16 checks, any `0x00` byte or more than `2%` non-whitespace C0 control bytes (excluding `TAB`/`LF`/`FF`/`CR`/`ESC`) plus `0x7F` rejects the buffer as binary.

### Streaming Preview Sampling

`streamText` keeps the official UTF-8 stream as the normal path. ASCII chunks are emitted as they arrive, but the first chunk containing non-ASCII text is held back until the stream produces one further chunk. A first block that is coincidentally valid UTF-8 (common for GBK XML/Java) therefore cannot be shown before the next block reports `FS_NOT_TEXT`.

The detection pipeline below runs only after `FS_NOT_TEXT` with ASCII-only committed output:

- The fallback reopens at the last emitted byte offset (ASCII text maps 1:1 to bytes) after rechecking the file version. It reads a **64 KiB** window, starts detection at most **256 bytes** before the first non-ASCII byte so short XML/Java snippets retain language evidence, and keeps reading while the detected region is shorter than **8 KiB**. When the native stream had held a non-ASCII block, its failure point may still sit inside a valid UTF-8 prefix, so one more block is read before deciding; otherwise one block plus context is enough. The sample is bounded, but short files, very long lines, or an explicit UTF-16 rule may read further. Chunks are concatenated once, and the remainder streams from the same iterator.
- NUL bytes count as evidence so BOM-less UTF-16 with ASCII-only text can be detected. For a non-EOF sample it tries the complete-character cuts of the candidate encodings before round-trip validation; the decoder still receives the original bytes. At EOF it does not trim bytes to force a result.
- A sample that remains valid UTF-8 across this bounded look-ahead cancels the fallback and preserves native `FS_NOT_TEXT`. This does not resolve arbitrarily long dual-valid prefixes: full consumption can still report `FS_NOT_TEXT` after native UTF-8 text was emitted, and an encoding rule cannot retract it.
- A UTF-8 BOM, a NUL in the emitted output, an explicit `'utf8'` choice, or a changed file version also cancels the fallback (native `FS_NOT_TEXT`, or `FS_STALE_VERSION` for a version change). An explicit `'utf8'` resolution delegates to the official stream directly.
- An explicit UTF-16 choice is probed before the native stream: pure ASCII or invalid UTF-8 decodes as UTF-16 (matching `readText`), while protected UTF-8 keeps the native path. A UTF-8 BOM always keeps the native path.
- Explicit `gbk` uses the strict GBK table and rejects GB18030-only four-byte characters; automatically detected `gbk` uses the GB18030 table so later four-byte characters still decode. This mirrors the whole-file rules.

---

## 2. Why Full-File `chardet` Alone Is Insufficient

In typical source repositories (Java, C, JS, SQL, etc.), 95%+ of a non-UTF-8 file is pure ASCII, with only sparse comments or string literals containing CJK or accented Latin text:

- Passing the full file to `chardet` dilutes the non-ASCII byte distribution, causing `chardet` to heavily favor `ISO-8859-1` / `windows-1252`.
- Conversely, inspecting only the leading 64 KiB can miss later conflicting bytes (for example, a Latin-1 file with `// ÖÐÎÄ` near the top and `// àé` thousands of lines later).

To address both, the detector combines **bounded non-ASCII fragment sampling** with **cross-script coherence scoring**.

---

## 3. Bounded Non-ASCII Fragment Sampling (`extractFragments`)

`src/encoding/fragments.ts` performs a single forward pass over `raw`:

- **Tokenization**: Splits on ASCII whitespace (`0x20`, `0x09..0x0D`).
  - **Multibyte safety**: Across all 14 supported non-UTF-16 encodings (GBK/GB18030, Big5, Shift_JIS, EUC-KR, and 9 single-byte encodings), no multibyte trailing byte falls in `0x09..0x0D` or `0x20`, so ASCII whitespace splitting never splits a multibyte character.
- **Budgeted collection**: Copies complete tokens containing at least one high byte (`>= 0x80`), joined by single `0x20` separators, up to a fixed **16 KiB** budget (`FRAGMENT_BUDGET_BYTES = 16384`). Scanning stops before copying a token that would exceed the remaining budget so tokens are never truncated.
- **Context flag `hasAsciiWord`**: Records in the same scan whether any standalone all-ASCII token contains `[0-9A-Za-z]` (whitespace alone never counts). This separates isolated short words (e.g. `你好`) from short words embedded in source text (e.g. `class A { // 中文 }`).
- **Oversized first-token fallback**: If the first non-ASCII token exceeds 16 KiB (e.g. a minified single-line file), `bytes` is empty (`hasFragments = false`) and scoring falls back to full-sample `chardet` priors.

---

## 4. Candidate Collection and Alias Down-Weighting

`chooseCandidateEncoding` merges two `chardet` passes:

- **`prior`**: `chardet.analyse` on the up-to-64 KiB file window (for files > 64 KiB, anchored 256 bytes before the first high/NUL byte).
- **`local`**: `chardet.analyse` on the 16 KiB non-ASCII fragment sample (when `hasFragments` is true).

Normalization rules:

1. `utf-8`, `ascii`, `utf-16le`, and `utf-16be` are skipped (already handled earlier).
2. `gbk`, `gb2312`, and `gb18030` are merged under `gb18030` during scoring; when selected, **`gbk` is preferred** if the full buffer round-trips cleanly in GBK, otherwise `gb18030`.
3. **Conservative alias fallback (`CHARDET_ALIASES`)**:
   - Maps unsupported `iso-8859-2/5/6/7/8/9` to `windows-1250/1251/1256/1253/1255/1254` with `aliasOnly = true`.
   - `aliasOnly` candidates are scaled by `ALIAS_PENALTY = 0.1` (both with and without fragments) and **always return `confident: false`** (read-only).
   - If a real supported encoding name appears for the same target encoding, it replaces the earlier `aliasOnly` entry without mixing statistics.

---

## 5. Candidate Scoring Model (`assessText`)

When `hasFragments` is true, each candidate decodes the fragment sample and computes:

$$\text{score} = \text{evidence} + \text{stat}, \quad \text{stat} = \frac{\text{prior} \cdot \text{scale} + 2 \cdot \text{local} \cdot \text{scale}}{100}$$

where $\text{scale} = 1$ for normal candidates and $\text{scale} = 0.1$ for `aliasOnly` candidates. When `hasFragments` is false, $\text{score} = \text{prior} \cdot \text{scale}$.

`assessText` computes `evidence` using symmetric script-coherence rules:

| Signal                  | Applies To                                                              | Formula & Weights                                                                                                                                                              |
| :---------------------- | :---------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anomalous code points   | All candidates                                                          | `U+FFFD`, C1 controls `U+0080..U+009F`, Private Use Areas `U+E000..U+F8FF` and `U+F0000..U+10FFFD`: `-2` each                                                                 |
| Japanese kana + kanji   | `shift_jis`                                                             | Contiguous Han + fullwidth Kana runs containing at least one fullwidth Kana: `+0.8` per character (halfwidth katakana excluded)                                                |
| Han words & conflicts   | Non-`euc-kr` when `Intl.Segmenter('zh')` is available                   | Contiguous Han runs segmented: word-like segments of length ≥ 2 add `hanLength` to `hanScore`; wordless runs add `j - i` to `hanConflicts`; `effectiveHanConflicts = hanConflicts > 0 ? hanConflicts + 1 : 0`; adds $\max(0, \text{hanScore} - \text{effectiveHanConflicts})$ |
| Hangul runs & conflicts | `euc-kr`                                                                | Contiguous Hangul `[가-힣]` runs of length ≥ 2 add `+0.65` per syllable (`+0.15` when adjacent to Han); isolated 1-syllable Hangul runs and unexplained Han characters add to `koreanConflicts`; `effectiveKoreanConflicts = koreanConflicts > 0 ? (koreanConflicts + 1) * 0.65 : 0`; adds $\max(0, \text{hangulScore} - \text{effectiveKoreanConflicts})$ |
| Accented Latin words    | All candidates (`\p{Script=Latin}+`)                                    | Mixed ASCII + extended Latin words without ≥ 3 consecutive high-byte letters (`!hasStackedHighRun`): `+0.5` per extended letter; all-extended mixed-case runs (`isMixedCaseExtended`, length ≥ 2): `-0.5` |
| Weak scripts            | Non-`aliasOnly` with `local > 0` or `prior >= 10` (Cyrillic/Greek/Arabic/Hebrew) | `+0.14` per character                                                                                                                                                          |

Candidates are sorted with **no `U+FFFD` in fragments first**, then descending `score`.

> **Design note**: Han and Hangul (`euc-kr`) share the same symmetric `evidence − effectiveConflicts` structure (scaled by their per-character weights `1.0` and `0.65`). This ensures a single wordless Han conflict still offsets an accidental two-character word (e.g. Latin-1 `ÖÐÎÄ` + `àé`), while preventing GBK/Big5 bytes that map to random Hangul syllables in EUC-KR from outscoring verified phrases.

---

## 6. Round-Trip Validation and Read/Write Confidence Separation

Candidates are tested in sorted order against full-buffer `roundTripsCleanly`; the first passing candidate is chosen for reading:

- No `U+FFFD` for non-UTF-16 encodings;
- No `NUL` and at most `2%` anomalous C0 control characters;
- No C1 control bytes (`0x80..0x9F`) for `iso-8859-1`;
- `encodeTextRaw(decodeBytesRaw(raw))` must match `raw` **byte-for-byte**.

**Write authorization (`confident`) is gated independently**:

1. **`aliasOnly` candidates**: Always `confident = false`.
2. **`!hasFragments` fallback**: `confident = (prior >= 45) && (prior >= topPrior - 15)`.
3. **`hasFragments` standard path**:
   - **Strict win (`marginOk`)**: `best.score` must be **strictly greater** than the next candidate producing a distinct valid fragment reading (`second`); ties can still be read, not automatically mutated.
   - **CJK (`gbk`/`gb18030`/`big5`/`shift_jis`/`euc-kr`)**: Requires `marginOk` plus one of:
     - `strongStats` (`prior >= 45 && local >= 45`);
     - `evidence > 2` (e.g. a 4-char word like `订单管理`);
     - `evidence === 2 && fragments.hasAsciiWord` (e.g. `// 中文` inside ASCII source, while isolated `你好` or space-padded `   你好` stays low-confidence).
   - **Non-Latin single-byte (`windows-1251/1253/1255/1256`)**: Requires `marginOk && singleByteEvidence` (`local >= 45`, or `prior >= 45 && local > 0 && !stacked && (accented > 0 || punctuation || multiWord)`).
   - **Latin single-byte (`windows-1250/1252/1254/1257`, `iso-8859-1`)**: Requires `marginOk && singleByteEvidence` plus either:
     - `multiWord` (at least 2 **distinct**, non-mojibake non-ASCII words, preventing a single repeated accented word from authorizing writes); or
     - `weakLatin && !rivalReading`: `weakLatin` is non-ASCII punctuation or `strongStats` with exactly 1 natural non-stacked accented word; `rivalReading` blocks writes if any other `local > 0` candidate (including alias candidates) produces a distinct valid reading with `evidence >= best.evidence`.

Before any mutation (`editText`, `patchText`, or encoding-preserving overwrite), `assertLosslessMutationReady` enforces three final gates:

1. `decoded.confident === true`;
2. Non-mixed line endings (`eol !== 'mixed'`);
3. Full-pipeline round-trip `encode(restoreEol(lfText, eol)) === raw`.

---

## 7. Independent Search (`grep`) Path

`src/search/inspect.ts` reuses `decodeAndValidateNonUtf8`, while keeping sampling and configuration isolated:

- **Independent of FS config/cache**: Never reads `encodingCache`, `config.encodings`, or `resolveEncoding`.
- **First 64 KiB non-ASCII window**: Reads sequentially until the first 64 KiB chunk containing a high byte or `0x00`. When truncated at the window boundary, it trims incomplete trailing UTF-8 bytes before checking UTF-8, and retries `decodeAndValidateNonUtf8` trimming 0–3 trailing bytes to avoid split multibyte characters at the chunk edge.
- **Read-only semantics**: Search passes the detected `encoding` to `ripgrep --encoding` and does not apply write-confidence gates.

---

## 8. Known Boundaries and Maintenance Checklist

### Known Boundaries (By Design)

- **Ultra-short or single-character samples**: Isolated `你好`, `FIND_中文`, `// 共 10 条`, `// 是/否`, or a single repeated accented word (e.g. `příliš` repeated 4 times) carry too little evidence without a full language model. They intentionally stay `confident = false` (read-only) rather than risking byte corruption; configure `config.encodings` or `resolveEncoding` to modify them.
- **Missing ICU locale data**: If the Node.js runtime lacks `zh` data for `Intl.Segmenter`, `zhSegmenter` degrades gracefully to `undefined` and detection falls back to `chardet` statistics and other script signals without throwing.

### Maintenance Checklist

When modifying `src/encoding/fragments.ts`, `src/encoding/candidates.ts`, or `src/encoding/detect.ts`, preserve these invariants and verify with `test/encoding.test.ts`, `test/filesystem.test.ts`, and `test/grep.test.ts`:

1. **Latin false-positive guard**: Distant Latin-1 fragments (e.g. `// ÖÐÎÄ` + `// àé`) and Western accented words (`café`, `ÅÄÖÜ`, `àéèù`, `ÖÐ ÎÄ`) must not decode as GBK.
2. **Multibyte adjacent to ASCII**: Identifiers directly touching multibyte text (`foo中文`, `id測試`, `foo名前の設定`) must not be rewarded as accented Latin words.
3. **Cross-script symmetry**: Adjusting Han, Hangul, Kana, or Latin weights requires checking GBK (including mixed single-char + multi-char phrases), Big5, Shift_JIS, EUC-KR (including occasional Hanja), and single-byte Latin/Cyrillic together.
4. **Read/write separation**: Low-confidence cases (isolated short CJK, repeated single accented words, competing natural readings, alias-only matches, score ties) must continue rejecting mutations without touching original bytes.
5. **Fallback parity**: The `!hasFragments` fallback must preserve the same alias down-weighting and UTF-8/UTF-16 exclusion semantics as the fragment path.
