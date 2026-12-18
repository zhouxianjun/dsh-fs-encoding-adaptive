import { describe, expect, it } from 'vitest';
import iconv from 'iconv-lite';
import { FsError, FsVersion } from '@deepseek-ai/dsh-fs';
import {
  EncodingStateCache,
  NON_UTF8_ENCODINGS,
  assertLosslessMutationReady,
  compileEncodingOverrides,
  decodeAndValidateNonUtf8,
  detectNonUtf8Encoding,
  encodeTextRaw,
  encodeTextStrict,
  isValidUtf8Text,
} from '../src/encoding/index.js';
import type { NonUtf8Encoding } from '../src/encoding/index.js';
import { chooseCandidateEncoding } from '../src/encoding/candidates.js';

function expectFsError(fn: () => unknown, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(FsError);
  expect(caught).toMatchObject({ code });
}

describe('encoding detection, round-trip safety, and cache', () => {
  it('round-trips every one of the 16 supported non-UTF-8 encodings losslessly', () => {
    const samples: Record<NonUtf8Encoding, { text: string; hasBom: boolean }> = {
      utf16le: { text: 'Line 1: 你好 UTF-16LE 🚀\r\nLine 2: second\r\n', hasBom: true },
      utf16be: { text: 'Line 1: 你好 UTF-16BE 🚀\r\nLine 2: second\r\n', hasBom: true },
      gbk: {
        text: '这是一段足够长的简体中文测试文本，用于验证GBK编码的稳定识别与无损编辑处理。\n第二行包含标点符号和数字12345。\n',
        hasBom: false,
      },
      gb18030: {
        text: '这是一段包含扩展生僻字镕堃𠮷的简体中文测试文本，用于验证GB18030编码识别与字节无损往返处理。\n第二行内容继续测试。\n',
        hasBom: false,
      },
      big5: {
        text: '這是一段足夠長的繁體中文測試文本，用來驗證 Big5 編碼的準確識別與無損讀寫。\n第二行包含中文標點符號：，、；。\n',
        hasBom: false,
      },
      shift_jis: {
        text: 'これは日本語のShift-JISエンコーディングを検証するためのテスト文字列です。\n二行目のテキストも含まれています。\n',
        hasBom: false,
      },
      'euc-kr': {
        text: '이것은 한국어 EUC-KR 인코딩 감지와 무손실 편집을 검증하기 위한 충분한 길이의 테스트 문자열입니다.\n두 번째 줄 내용입니다.\n',
        hasBom: false,
      },
      'windows-1250': {
        text: 'Zażółć gęślą jaźń — przykładowy tekst w języku polskim do weryfikacji kodowania Windows-1250.\nDruga linia tekstu.\n',
        hasBom: false,
      },
      'windows-1251': {
        text: 'Привет мир! Это достаточно длинная тестовая строка на русском языке для проверки кодировки Windows-1251.\nВторая строка текста.\n',
        hasBom: false,
      },
      'windows-1252': {
        text: 'Café résumé naïve — “quoted text” €100, plus additional Western European prose to verify Windows-1252.\nLine 2.\n',
        hasBom: false,
      },
      'windows-1253': {
        text: 'Καλημέρα κόσμε! Αυτό είναι ένα δοκιμαστικό κείμενο στα ελληνικά για τον έλεγχο της κωδικοποίησης Windows-1253.\nΔεύτερη γραμμή.\n',
        hasBom: false,
      },
      'windows-1254': {
        text: 'Türkçe karakterler: şğüöçı İŞĞÜÖÇ — yeterli uzunlukta örnek Türkçe metin doğrulaması için hazırlandı.\nİkinci satır.\n',
        hasBom: false,
      },
      'windows-1255': {
        text: 'שלום עולם! זהו טקסט בדיקה בעברית באורך מספק כדי לאמת זיהוי ועריכה בקידוד Windows-1255.\nשורה שנייה.\n',
        hasBom: false,
      },
      'windows-1256': {
        text: 'مرحبا بالعالم! هذا نص اختبار باللغة العربية بطول كافٍ للتحقق من الترميز Windows-1256 دون فقدان.\nالسطر الثاني.\n',
        hasBom: false,
      },
      'windows-1257': {
        text: 'Šī ir pietiekami gara latviešu valodas testa virkne ar garumzīmēm un mīkstinājuma zīmēm Windows-1257 pārbaudei.\nOtrā rinda.\n',
        hasBom: false,
      },
      'iso-8859-1': {
        text: 'Voilà un texte français suffisamment long pour vérifier le codage ISO-8859-1 avec des accents variés : à, é, è, ê, ç, ù.\nDeuxième ligne.\n',
        hasBom: false,
      },
    };

    for (const enc of NON_UTF8_ENCODINGS) {
      const { text, hasBom } = samples[enc];
      const raw = encodeTextRaw(text, enc, hasBom);
      expect(isValidUtf8Text(raw)).toBe(false);

      // Provide override fallback for short overlapping single-byte Latin tables while still
      // verifying decode/encode/full-pipeline gate works across all 16 encodings cleanly.
      const overrides = compileEncodingOverrides({ [`test.${enc}`]: enc });
      const decoded = decodeAndValidateNonUtf8(raw, `test.${enc}`, overrides);
      expect(decoded.encoding).toBe(enc);
      expect(decoded.hasBom).toBe(hasBom);
      expect(decoded.confident).toBe(true);
      expect(decoded.text).toBe(text);
      assertLosslessMutationReady(raw, decoded, `test.${enc}`);

      const strictBytes = encodeTextStrict(decoded.text, enc, hasBom);
      expect(strictBytes.equals(raw)).toBe(true);
    }
  });

  it('auto-detects UTF-16LE/BE BOM, GBK vs GB18030, Big5, Shift-JIS, EUC-KR, Windows-1251 without overrides', () => {
    const gbkBuf = encodeTextRaw(
      '这是一段中文源代码注释，用于自动探测 GBK 编码并确保不会误判为其他编码。',
      'gbk',
      false,
    );
    expect(detectNonUtf8Encoding(gbkBuf, 'a.txt').encoding).toBe('gbk');

    const gb18030Buf = encodeTextRaw(
      '这是一段包含生僻汉字镕堃𠮷的简体中文内容，需要识别为完整的 GB18030 编码集合。',
      'gb18030',
      false,
    );
    expect(detectNonUtf8Encoding(gb18030Buf, 'b.txt').encoding).toBe('gb18030');

    const big5Buf = encodeTextRaw(
      '這是一段繁體中文原始碼註解，用來自動偵測 Big5 編碼格式。',
      'big5',
      false,
    );
    expect(detectNonUtf8Encoding(big5Buf, 'c.txt').encoding).toBe('big5');

    const sjisBuf = encodeTextRaw(
      'これは日本語のShift-JISテキストファイルであり、正しく判定される必要があります。',
      'shift_jis',
      false,
    );
    expect(detectNonUtf8Encoding(sjisBuf, 'd.txt').encoding).toBe('shift_jis');

    const euckrBuf = encodeTextRaw(
      '이것은 한국어 EUC-KR 텍스트 파일이며 정확하게 감지되어야 합니다.',
      'euc-kr',
      false,
    );
    expect(detectNonUtf8Encoding(euckrBuf, 'e.txt').encoding).toBe('euc-kr');

    const win1251Buf = encodeTextRaw(
      'Привет мир! Тестовая строка на русском языке для определения кодировки Windows-1251.',
      'windows-1251',
      false,
    );
    const win1251Det = detectNonUtf8Encoding(win1251Buf, 'f.txt');
    expect(win1251Det.encoding).toBe('windows-1251');
    expect(win1251Det.confident).toBe(true);

    const utf16leBom = encodeTextRaw('Hello 世界\n', 'utf16le', true);
    expect(detectNonUtf8Encoding(utf16leBom, 'le.txt')).toMatchObject({
      encoding: 'utf16le',
      hasBom: true,
      confident: true,
      source: 'bom',
    });

    const utf16beBom = encodeTextRaw('Hello 世界\n', 'utf16be', true);
    expect(detectNonUtf8Encoding(utf16beBom, 'be.txt')).toMatchObject({
      encoding: 'utf16be',
      hasBom: true,
      confident: true,
      source: 'bom',
    });
  });

  it('rejects genuine binary files, UTF-32 BOM, and odd-byte UTF-16 with FS_NOT_TEXT', () => {
    const pngHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    expectFsError(() => detectNonUtf8Encoding(pngHeader, 'img.png'), 'FS_NOT_TEXT');

    const utf32le = Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]);
    expectFsError(() => detectNonUtf8Encoding(utf32le, 'u32.txt'), 'FS_NOT_TEXT');

    const oddUtf16 = Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42]);
    expectFsError(() => detectNonUtf8Encoding(oddUtf16, 'odd.txt'), 'FS_NOT_TEXT');
  });

  it('recognizes sparse GBK words even when the ASCII source strongly favors Latin-1', () => {
    const source = 'class A { String s = "用户"; }';
    const bytes = iconv.encode(source, 'gbk');
    expect(decodeAndValidateNonUtf8(bytes, 'A.java')).toMatchObject({
      encoding: 'gbk',
      text: source,
      confident: true,
    });
    const latin = compileEncodingOverrides({ '*.java': 'iso-8859-1' });
    expect(decodeAndValidateNonUtf8(bytes, 'A.java', latin).text).toBe(bytes.toString('latin1'));

    // Multibyte text adjacent to an ASCII identifier must not be rewarded as an accented Latin word.
    const adjacent = 'class A { String foo中文 = "bar"; }';
    expect(decodeAndValidateNonUtf8(iconv.encode(adjacent, 'gbk'), 'A.java')).toMatchObject({
      encoding: 'gbk',
      text: adjacent,
    });

    // Single-character Han tokens alongside a real phrase must not lose to EUC-KR noise.
    for (const mixedHan of [
      'class A { // 第 1 章：用户管理\n    int count = 1;\n}\n',
      'class A { // 订单管理（第 1 步）\n    int count = 1;\n}\n',
    ]) {
      expect(decodeAndValidateNonUtf8(iconv.encode(mixedHan, 'gbk'), 'A.java')).toMatchObject({
        encoding: 'gbk',
        text: mixedHan,
      });
    }

    // Real EUC-KR text with occasional Hanja still detects cleanly as EUC-KR.
    const koreanWithHanja = 'class A { // 한국어(韓國語) 문서입니다\n    int count = 1;\n}\n';
    expect(
      decodeAndValidateNonUtf8(iconv.encode(koreanWithHanja, 'euc-kr'), 'A.java'),
    ).toMatchObject({
      encoding: 'euc-kr',
      text: koreanWithHanja,
      confident: true,
    });
  });

  it('keeps alias-only candidates scaled down when fragment sampling falls back on an oversized token', () => {
    const oversizedToken = Buffer.alloc(17000, 0xe9);
    const choice = chooseCandidateEncoding(
      oversizedToken,
      [
        { name: 'ISO-8859-2', confidence: 60 },
        { name: 'windows-1252', confidence: 50 },
      ],
      () => true,
    );
    expect(choice).toEqual({ encoding: 'windows-1252', confident: true });
  });

  it('checks fragments beyond the detector sample before trusting a GBK interpretation', () => {
    const fields = Array.from(
      { length: 2500 },
      (_, i) => `    private final int x${i} = ${i};\n`,
    ).join('');
    const source = `class A {\n    // 自定义参数类型注解校验规则\n${fields}}\n`;
    expect(decodeAndValidateNonUtf8(iconv.encode(source, 'gbk'), 'A.java').text).toBe(source);

    // The first comment reads like Chinese text in GBK. A later Latin-1 pair
    // also round-trips through GBK, but reads as unrelated characters rather
    // than natural words.
    const latin = `class A {\n    // ÖÐÎÄ\n${fields}    // àé\n}\n`;
    expect(decodeAndValidateNonUtf8(Buffer.from(latin, 'latin1'), 'A.java').text).toBe(latin);
  });

  it('keeps Western text and other East Asian text from being decoded as GBK', () => {
    for (const word of ['café', 'ÅÄÖÜ', 'àéèù', 'ÖÐ ÎÄ']) {
      const source = `public class Demo { // ${word}\n    int count = 1;\n}\n`;
      expect(decodeAndValidateNonUtf8(Buffer.from(source, 'latin1'), 'Demo.java').text).toBe(
        source,
      );
    }
    for (const [encoding, word] of [
      ['big5', '測試'],
      ['euc-kr', '한글'],
      ['shift_jis', '日本語'],
    ] as const) {
      const bytes = iconv.encode(`class A { String s = "${word}"; }`, encoding);
      expect(detectNonUtf8Encoding(bytes, 'A.java').encoding).not.toBe('gbk');
    }
  });

  it('does not authorize writes from one repeated accented word', () => {
    // The same bytes read as different text under other single-byte tables;
    // repeating one word must not create independent language evidence.
    const line = '    String note = "příliš";\n';
    const source = `class Notes {\n${line.repeat(4)}}\n`;
    const bytes = iconv.encode(source, 'windows-1250');
    const decoded = decodeAndValidateNonUtf8(bytes, 'notes.txt');
    expect(decoded.confident).toBe(false);
    expectFsError(() => assertLosslessMutationReady(bytes, decoded, 'notes.txt'), 'FS_NOT_TEXT');
  });

  it('does not authorize a lone accented word when an alias reading is also natural', () => {
    const source = 'public class Demo { // účet\r\n    int count = 1;\r\n}\r\n';
    const bytes = iconv.encode(source, 'windows-1250');
    const decoded = decodeAndValidateNonUtf8(bytes, 'Demo.java');
    if (decoded.encoding !== 'windows-1250') {
      // A misread such as ISO-8859-1 `úèet` must stay read-only.
      expect(decoded.confident).toBe(false);
    }
  });

  it.each([
    ['big5', '繁體中文說明', false],
    ['shift_jis', '日本語の説明', false],
    ['euc-kr', '사용자 정보', false],
    ['gbk', '用户', true],
  ] as const)(
    'reads %s words in English source the same with or without comment markers',
    (encoding, word, checkConfidence) => {
      const marked = `public class Demo {\n    // ${word}\n    int count = 1;\n}\n`;
      const unmarked = marked.replace('// ', '   ');
      expect(unmarked).toHaveLength(marked.length);
      const markedDecoded = decodeAndValidateNonUtf8(iconv.encode(marked, encoding), 'Demo.txt');
      const unmarkedDecoded = decodeAndValidateNonUtf8(
        iconv.encode(unmarked, encoding),
        'Demo.txt',
      );
      expect(markedDecoded.text).toBe(marked);
      expect(unmarkedDecoded.text).toBe(unmarked);
      if (checkConfidence) {
        expect(unmarkedDecoded.confident).toBe(markedDecoded.confident);
      }
    },
  );

  it('marks very short ambiguous buffers low-confidence unless overridden via glob config', () => {
    const prefixed = iconv.encode('FIND_中文', 'gbk');
    const readable = decodeAndValidateNonUtf8(prefixed, 'short.txt');
    expect(readable.text).toBe('FIND_中文');
    expectFsError(
      () => assertLosslessMutationReady(prefixed, readable, 'short.txt'),
      'FS_NOT_TEXT',
    );

    const shortGbk = iconv.encode('你好', 'gbk');
    const decodedLow = decodeAndValidateNonUtf8(shortGbk, 'nested/short.csv');
    expect(decodedLow.confident).toBe(false);
    expectFsError(
      () => assertLosslessMutationReady(shortGbk, decodedLow, 'nested/short.csv'),
      'FS_NOT_TEXT',
    );

    const overrides = compileEncodingOverrides({ '*.csv': 'gbk' });
    const decodedOverride = decodeAndValidateNonUtf8(shortGbk, 'nested/short.csv', overrides);
    expect(decodedOverride.encoding).toBe('gbk');
    expect(decodedOverride.confident).toBe(true);
    expect(decodedOverride.source).toBe('override');
    expect(decodedOverride.text).toBe('你好');
    assertLosslessMutationReady(shortGbk, decodedOverride, 'nested/short.csv');
  });

  it('authorizes a short multi-character GBK word while one padded short word stays low-confidence', () => {
    const word = iconv.encode('订单管理', 'gbk');
    const detected = decodeAndValidateNonUtf8(word, 'word.txt');
    expect(detected).toMatchObject({ encoding: 'gbk', text: '订单管理', confident: true });
    assertLosslessMutationReady(word, detected, 'word.txt');

    for (const text of ['你好', ' '.repeat(20) + '你好']) {
      const bytes = iconv.encode(text, 'gbk');
      const decoded = decodeAndValidateNonUtf8(bytes, 'padded.txt');
      expect(decoded.text).toBe(text);
      expect(decoded.confident).toBe(false);
      expectFsError(() => assertLosslessMutationReady(bytes, decoded, 'padded.txt'), 'FS_NOT_TEXT');
    }
  });

  it('refuses mixed line endings in full-pipeline mutation gate and rejects unmappable chars on encode', () => {
    const mixedText = '第一行中文混合换行测试文本\r\n第二行中文\n第三行结束';
    const mixedBytes = iconv.encode(mixedText, 'gbk');
    const decoded = decodeAndValidateNonUtf8(mixedBytes, 'mixed.txt');
    expect(decoded.eol).toBe('mixed');
    expectFsError(
      () => assertLosslessMutationReady(mixedBytes, decoded, 'mixed.txt'),
      'FS_NOT_TEXT',
    );

    expectFsError(() => encodeTextStrict('Hello 🚀 emoji in GBK', 'gbk', false), 'FS_IO_ERROR');
    expectFsError(() => encodeTextStrict('한국어 한글 in GBK', 'gbk', false), 'FS_IO_ERROR');
  });

  it('validates UTF-8 / UTF-8 BOM via isValidUtf8Text and evicts/invalidates EncodingStateCache cleanly', () => {
    const utf8Bom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('你好 UTF-8 BOM\n', 'utf8'),
    ]);
    expect(isValidUtf8Text(utf8Bom)).toBe(true);

    const cache = new EncodingStateCache();
    const v1 = FsVersion('v1');
    const v2 = FsVersion('v2');
    cache.set('/tmp/a.txt', {
      encoding: 'gbk',
      hasBom: false,
      eol: 'lf',
      confident: true,
      source: 'chardet',
      version: v1,
    });
    expect(cache.getIfFresh('/tmp/a.txt', v1)?.encoding).toBe('gbk');
    expect(cache.getIfFresh('/tmp/a.txt', v2)).toBeUndefined();
    expect(cache.getLatest('/tmp/a.txt')).toBeUndefined();

    for (let i = 0; i < 1050; i++) {
      cache.set(`/tmp/f-${i}`, {
        encoding: 'gbk',
        hasBom: false,
        eol: 'lf',
        confident: true,
        source: 'chardet',
        version: v1,
      });
    }
    expect(cache.getLatest('/tmp/f-0')).toBeUndefined();
    expect(cache.getLatest('/tmp/f-1049')).toBeDefined();
  });

  it('rejects binary payloads appearing after 8 KiB, accepts literal U+FFFD in UTF-16, and detects BOM-less pure-ASCII UTF-16', () => {
    const asciiPrefix = Buffer.alloc(9000, 0x41);
    const trailingBinary = Buffer.concat([
      asciiPrefix,
      Buffer.from([0x00, 0x01, 0x02, 0x80, 0x81, 0xff]),
    ]);
    expectFsError(() => decodeAndValidateNonUtf8(trailingBinary, 'late-bin.dat'), 'FS_NOT_TEXT');

    const utf16LeWithFffd = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      iconv.encode('alpha \uFFFD omega\n', 'utf16-le'),
    ]);
    const decodedLe = decodeAndValidateNonUtf8(utf16LeWithFffd, 'fffd-le.txt');
    expect(decodedLe.encoding).toBe('utf16le');
    expect(decodedLe.text).toBe('alpha \uFFFD omega\n');

    const utf16BeWithFffd = Buffer.concat([
      Buffer.from([0xfe, 0xff]),
      iconv.encode('alpha \uFFFD omega\n', 'utf16-be'),
    ]);
    const decodedBe = decodeAndValidateNonUtf8(utf16BeWithFffd, 'fffd-be.txt');
    expect(decodedBe.encoding).toBe('utf16be');
    expect(decodedBe.text).toBe('alpha \uFFFD omega\n');

    const bomlessAsciiLe = iconv.encode('Hello ASCII UTF-16LE\nLine 2\n', 'utf16-le');
    const detAsciiLe = decodeAndValidateNonUtf8(bomlessAsciiLe, 'ascii-le.txt');
    expect(detAsciiLe.encoding).toBe('utf16le');
    expect(detAsciiLe.hasBom).toBe(false);
    expect(detAsciiLe.text).toBe('Hello ASCII UTF-16LE\nLine 2\n');

    const bomlessAsciiBe = iconv.encode('Hello ASCII UTF-16BE\nLine 2\n', 'utf16-be');
    const detAsciiBe = decodeAndValidateNonUtf8(bomlessAsciiBe, 'ascii-be.txt');
    expect(detAsciiBe.encoding).toBe('utf16be');
    expect(detAsciiBe.hasBom).toBe(false);
    expect(detAsciiBe.text).toBe('Hello ASCII UTF-16BE\nLine 2\n');

    // Aligns with official readWholeText: valid UTF-8 with C0 control chars (no NUL) is UTF-8
    const utf8WithBell = Buffer.from('\u0007bell\u001b[31mred\u001b[0m\n', 'utf8');
    expect(isValidUtf8Text(utf8WithBell)).toBe(true);

    // Path-containing glob override matches absolute paths when cwd is provided
    const overrides = compileEncodingOverrides({ 'legacy/**': 'shift_jis' });
    const sjisBytes = iconv.encode('日本語シフトJIS\n', 'shift_jis');
    const absPath = '/tmp/repo/legacy/sub/file.txt';
    const matched = decodeAndValidateNonUtf8(sjisBytes, absPath, overrides, '/tmp/repo');
    expect(matched.encoding).toBe('shift_jis');
    expect(matched.source).toBe('override');
  });
});
