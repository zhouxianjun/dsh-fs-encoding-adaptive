import chardet from 'chardet';
import { decodeBytesRaw, normalizeEncodingName } from './codecs.js';
import type { NonUtf8Encoding } from './codecs.js';
import { extractFragments } from './fragments.js';

const HAN = /\p{Script=Han}/u;
// Fullwidth kana only: halfwidth katakana runs are weak evidence at best.
const KANA = /[\p{Script=Hiragana}゠-ヿㇰ-ㇿ]/u;
const HANGUL = /[가-힣]/u;
const LATIN_CHAR = /\p{Script=Latin}/u;
const LATIN_WORD = /\p{Script=Latin}+/gu;
const LETTER_WORD = /\p{L}+/gu;
const PUNCTUATION = /\p{P}/u;
const REPLACEMENT_CHAR = String.fromCodePoint(0xfffd);
const WEAK_SCRIPT_RUN =
  /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Arabic}\p{Script=Hebrew}]+/gu;

const zhSegmenter =
  typeof Intl !== 'undefined' &&
  typeof Intl.Segmenter === 'function' &&
  Intl.Segmenter.supportedLocalesOf(['zh']).length > 0
    ? new Intl.Segmenter('zh', { granularity: 'word' })
    : undefined;

const CHARDET_ALIASES: Record<string, NonUtf8Encoding> = {
  'iso-8859-2': 'windows-1250',
  'iso-8859-5': 'windows-1251',
  'iso-8859-6': 'windows-1256',
  'iso-8859-7': 'windows-1253',
  'iso-8859-8': 'windows-1255',
  'iso-8859-9': 'windows-1254',
};

export interface ChardetCandidate {
  readonly name: string;
  readonly confidence: number;
}

export interface CandidateChoice {
  readonly encoding: NonUtf8Encoding;
  readonly confident: boolean;
}

function isMixedCaseExtended(letters: readonly string[]): boolean {
  return (
    letters.length >= 2 &&
    letters.every((ch) => ch.codePointAt(0)! > 0x7f) &&
    letters.some((ch) => ch !== ch.toUpperCase()) &&
    letters.some((ch) => ch !== ch.toLowerCase())
  );
}

function hasStackedHighRun(letters: readonly string[]): boolean {
  let run = 0;
  for (const ch of letters) {
    if (ch.codePointAt(0)! > 0x7f) {
      if (++run >= 3) {
        return true;
      }
    } else {
      run = 0;
    }
  }
  return false;
}

function assessText(text: string, encoding: NonUtf8Encoding, allowWeakScripts: boolean): number {
  let score = 0;
  const chars = [...text];
  for (const ch of chars) {
    const code = ch.codePointAt(0)!;
    if (
      code === 0xfffd ||
      (code >= 0x80 && code <= 0x9f) ||
      (code >= 0xe000 && code <= 0xf8ff) ||
      (code >= 0xf0000 && code <= 0x10fffd)
    ) {
      score -= 2;
    }
  }

  const kanaStrong = encoding === 'shift_jis';
  const korean = encoding === 'euc-kr';
  let hanScore = 0;
  let hanConflicts = 0;
  let hangulScore = 0;
  let koreanConflicts = 0;
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i]!;
    if (HAN.test(ch) || (kanaStrong && KANA.test(ch))) {
      let j = i;
      let hasKana = false;
      while (j < chars.length && (HAN.test(chars[j]!) || (kanaStrong && KANA.test(chars[j]!)))) {
        if (KANA.test(chars[j]!)) {
          hasKana = true;
        }
        j++;
      }
      if (kanaStrong && hasKana) {
        // Kana with adjacent kanji is natural Japanese in Shift_JIS only.
        score += (j - i) * 0.8;
      } else if (korean) {
        // Unexplained Han characters in EUC-KR offset Hangul evidence.
        koreanConflicts += j - i;
      } else if (zhSegmenter) {
        // Segment each contiguous Han fragment; a fragment with no word
        // conflicts even when other fragments contain valid words.
        let covered = 0;
        for (const part of zhSegmenter.segment(chars.slice(i, j).join(''))) {
          const hanLength = [...part.segment].length;
          if (part.isWordLike && hanLength >= 2) {
            covered += hanLength;
          }
        }
        hanScore += covered;
        if (covered === 0) {
          hanConflicts += j - i;
        }
      }
      i = j;
      continue;
    }
    if (korean && HANGUL.test(ch)) {
      let j = i;
      while (j < chars.length && HANGUL.test(chars[j]!)) {
        j++;
      }
      const nearHan =
        (i > 0 && HAN.test(chars[i - 1]!)) || (j < chars.length && HAN.test(chars[j]!));
      const length = j - i;
      // Require at least two contiguous Hangul syllables as Korean evidence.
      if (length >= 2) {
        hangulScore += length * (nearHan ? 0.15 : 0.65);
      } else {
        koreanConflicts += length;
      }
      i = j;
      continue;
    }
    i++;
  }
  // Any isolated conflict offsets at least one accidental two-char run.
  const effectiveHanConflicts = hanConflicts > 0 ? hanConflicts + 1 : 0;
  const effectiveKoreanConflicts = koreanConflicts > 0 ? (koreanConflicts + 1) * 0.65 : 0;
  score += Math.max(0, hanScore - effectiveHanConflicts);
  score += Math.max(0, hangulScore - effectiveKoreanConflicts);

  for (const [word] of text.matchAll(LATIN_WORD)) {
    const letters = [...word];
    const extended = letters.filter((ch) => ch.codePointAt(0)! > 0x7f);
    if (extended.length === 0) {
      continue;
    }
    if (extended.length < letters.length) {
      if (!hasStackedHighRun(letters)) {
        score += extended.length * 0.5;
      }
    } else if (isMixedCaseExtended(letters)) {
      score -= 0.5;
    }
  }
  if (allowWeakScripts) {
    for (const [run] of text.matchAll(WEAK_SCRIPT_RUN)) {
      score += [...run].length * 0.14;
    }
  }
  return score;
}

// Auto-detection compares supported candidates. CHARDET_ALIASES is only a
// conservative fallback for unsupported names; alias-only matches stay
// read-only and are scaled down.
/** 45 is the statistical admission threshold. */
const CONFIDENCE_THRESHOLD = 45;
/** Natural-language score required before a CJK reading is confident. */
const CJK_EVIDENCE_MIN = 2;
/** Alias-only guesses are speculative, so their stats are scaled down. */
const ALIAS_PENALTY = 0.1;

const CJK_ENCODINGS: ReadonlySet<NonUtf8Encoding> = new Set([
  'gb18030',
  'big5',
  'shift_jis',
  'euc-kr',
]);

const LATIN_SINGLE_BYTE_ENCODINGS: ReadonlySet<NonUtf8Encoding> = new Set([
  'windows-1250',
  'windows-1252',
  'windows-1254',
  'windows-1257',
  'iso-8859-1',
]);

interface CandidateEntry {
  readonly encoding: NonUtf8Encoding;
  prior: number;
  local: number;
  aliasOnly: boolean;
  text: string;
  evidence: number;
  stat: number;
  score: number;
}

function countMeaningfulAccentedWords(text: string): number {
  let count = 0;
  for (const [word] of text.matchAll(LATIN_WORD)) {
    const letters = [...word];
    let extended = 0;
    for (const ch of letters) {
      if (ch.codePointAt(0)! > 0x7f) {
        extended++;
      }
    }
    if (extended > 0 && extended < letters.length) {
      count++;
    }
  }
  return count;
}

function hasNonAsciiPunctuation(text: string): boolean {
  for (const ch of text) {
    if (ch.codePointAt(0)! > 0x7f && PUNCTUATION.test(ch)) {
      return true;
    }
  }
  return false;
}

function hasStackedHighLatin(text: string): boolean {
  for (const [word] of text.matchAll(LATIN_WORD)) {
    if (hasStackedHighRun([...word])) {
      return true;
    }
  }
  return false;
}

function hasMultiWordLanguageEvidence(text: string): boolean {
  const words = new Set<string>();
  for (const [word] of text.matchAll(LETTER_WORD)) {
    const letters = [...word];
    if (!letters.some((ch) => ch.codePointAt(0)! > 0x7f)) {
      continue;
    }
    const normalized = word.toLowerCase();
    if (words.has(normalized)) {
      continue;
    }
    const allLatin = letters.every((ch) => LATIN_CHAR.test(ch));
    if (allLatin && (isMixedCaseExtended(letters) || hasStackedHighRun(letters))) {
      continue;
    }
    words.add(normalized);
    if (words.size >= 2) {
      return true;
    }
  }
  return false;
}

/**
 * Compares supported non-UTF-8 candidates using fragment evidence and returns
 * the first reversible choice in score order. A low-confidence readable file
 * still returns its encoding so writes are rejected instead of overwritten.
 */
export function chooseCandidateEncoding(
  raw: Buffer,
  matches: readonly ChardetCandidate[],
  roundTrips: (encoding: NonUtf8Encoding) => boolean,
): CandidateChoice | undefined {
  const fragments = extractFragments(raw);
  const hasFragments = fragments.bytes.length > 0;
  const fragmentBytes = fragments.bytes;
  const fragmentMatches: readonly ChardetCandidate[] = hasFragments
    ? chardet.analyse(fragmentBytes)
    : [];
  const entries = new Map<NonUtf8Encoding, CandidateEntry>();
  const consider = (match: ChardetCandidate, fromFragments: boolean): void => {
    const lower = match.name.toLowerCase();
    if (lower === 'utf-8' || lower === 'ascii' || lower === 'utf-16le' || lower === 'utf-16be') {
      return;
    }
    const normalized = normalizeEncodingName(lower);
    const mapped =
      normalized === undefined
        ? CHARDET_ALIASES[lower]
        : normalized === 'gbk'
          ? 'gb18030'
          : normalized;
    if (!mapped || mapped === 'utf16le' || mapped === 'utf16be') {
      return;
    }
    const aliasOnly = normalized === undefined;
    const existing = entries.get(mapped);
    if (!existing) {
      entries.set(mapped, {
        encoding: mapped,
        prior: fromFragments ? 0 : match.confidence,
        local: fromFragments ? match.confidence : 0,
        aliasOnly,
        text: '',
        evidence: 0,
        stat: 0,
        score: 0,
      });
      return;
    }
    if (existing.aliasOnly && !aliasOnly) {
      // A real name replaces earlier alias guesses without mixing their stats.
      existing.aliasOnly = false;
      existing.prior = fromFragments ? 0 : match.confidence;
      existing.local = fromFragments ? match.confidence : 0;
      return;
    }
    if (existing.aliasOnly === aliasOnly) {
      if (fromFragments) {
        existing.local = Math.max(existing.local, match.confidence);
      } else {
        existing.prior = Math.max(existing.prior, match.confidence);
      }
    }
  };
  for (const match of matches) {
    consider(match, false);
  }
  for (const match of fragmentMatches) {
    consider(match, true);
  }
  for (const entry of entries.values()) {
    const scale = entry.aliasOnly ? ALIAS_PENALTY : 1;
    if (hasFragments) {
      entry.text = decodeBytesRaw(fragmentBytes, entry.encoding, false);
      entry.evidence = assessText(
        entry.text,
        entry.encoding,
        !entry.aliasOnly && (entry.local > 0 || entry.prior >= 10),
      );
      entry.stat = (entry.prior * scale + 2 * entry.local * scale) / 100;
      entry.score = entry.evidence + entry.stat;
    } else {
      entry.score = entry.prior * scale;
    }
  }
  const scored = [...entries.values()].sort((a, b) => {
    if (hasFragments) {
      const aBad = a.text.includes(REPLACEMENT_CHAR) ? 1 : 0;
      const bBad = b.text.includes(REPLACEMENT_CHAR) ? 1 : 0;
      if (aBad !== bBad) {
        return aBad - bBad;
      }
    }
    return b.score - a.score;
  });
  if (scored.length === 0) {
    return undefined;
  }
  const topPrior = matches[0]?.confidence ?? 0;
  for (let i = 0; i < scored.length; i++) {
    const best = scored[i]!;
    let chosen: NonUtf8Encoding | undefined;
    if (best.encoding === 'gb18030') {
      if (roundTrips('gbk')) {
        chosen = 'gbk';
      } else if (roundTrips('gb18030')) {
        chosen = 'gb18030';
      }
    } else if (roundTrips(best.encoding)) {
      chosen = best.encoding;
    }
    if (!chosen) {
      continue;
    }
    if (best.aliasOnly) {
      return { encoding: chosen, confident: false };
    }
    if (!hasFragments) {
      return {
        encoding: chosen,
        confident: best.prior >= CONFIDENCE_THRESHOLD && best.prior >= topPrior - 15,
      };
    }
    const second = scored
      .slice(i + 1)
      .find((item) => item.text !== best.text && !item.text.includes(REPLACEMENT_CHAR));
    // A candidate must strictly win for write confidence; a tie still reads.
    const marginOk = !second || best.score > second.score;
    const strongStats = best.prior >= CONFIDENCE_THRESHOLD && best.local >= CONFIDENCE_THRESHOLD;
    if (CJK_ENCODINGS.has(best.encoding)) {
      const readable =
        strongStats ||
        best.evidence > CJK_EVIDENCE_MIN ||
        (best.evidence === CJK_EVIDENCE_MIN && fragments.hasAsciiWord);
      return { encoding: chosen, confident: marginOk && readable };
    }
    const multiWord = hasMultiWordLanguageEvidence(best.text);
    const punctuation = hasNonAsciiPunctuation(best.text);
    const accented = countMeaningfulAccentedWords(best.text);
    const stacked = hasStackedHighLatin(best.text);
    const singleByteEvidence =
      best.local >= CONFIDENCE_THRESHOLD ||
      (best.prior >= CONFIDENCE_THRESHOLD &&
        best.local > 0 &&
        !stacked &&
        (accented > 0 || punctuation || multiWord));
    const weakLatin = punctuation || (strongStats && accented === 1 && !stacked);
    // Alias candidates never authorize writes, but their natural readings can
    // still reveal ambiguity, so any distinct natural reading blocks weak evidence.
    const rivalReading =
      weakLatin &&
      !multiWord &&
      scored.some(
        (item) =>
          item !== best &&
          item.local > 0 &&
          item.text !== best.text &&
          !item.text.includes(REPLACEMENT_CHAR) &&
          item.evidence > 0 &&
          item.evidence >= best.evidence,
      );
    const naturalEvidence =
      singleByteEvidence &&
      (!LATIN_SINGLE_BYTE_ENCODINGS.has(best.encoding) ||
        multiWord ||
        (weakLatin && !rivalReading));
    return {
      encoding: chosen,
      confident: marginOk && naturalEvidence,
    };
  }
  return undefined;
}
