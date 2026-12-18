const FRAGMENT_BUDGET_BYTES = 16384;

function isAsciiWhitespace(byte: number): boolean {
  return byte === 0x20 || (byte >= 0x09 && byte <= 0x0d);
}

export interface FragmentSample {
  /** Non-ASCII-bearing tokens joined by single spaces, capped at 16 KiB. */
  readonly bytes: Buffer;
  /** Whether an independent all-ASCII token containing a letter or digit exists. */
  readonly hasAsciiWord: boolean;
}

/**
 * Collects complete whitespace-delimited tokens that contain any non-ASCII
 * byte, separated by a single ASCII space, within a fixed 16 KiB output
 * budget. The same forward scan records whether an independent all-ASCII
 * token with a letter or digit exists, so callers can tell an isolated short
 * word from a word embedded in other source text. Whitespace never counts as
 * context. Only tokens known to fit are copied so multibyte characters or
 * words are never truncated. If the first such token exceeds the budget, the
 * result is empty so callers can fall back to ordinary chardet sampling.
 */
export function extractFragments(raw: Buffer): FragmentSample {
  const length = raw.length;
  let out: Buffer | undefined;
  let used = 0;
  let hasAsciiWord = false;
  let i = 0;

  while (i < length) {
    while (i < length && isAsciiWhitespace(raw[i]!)) {
      i++;
    }
    if (i >= length) {
      break;
    }

    const start = i;
    let hasHighByte = false;
    let hasAlnum = false;
    while (i < length && !isAsciiWhitespace(raw[i]!)) {
      const byte = raw[i]!;
      if (byte >= 0x80) {
        hasHighByte = true;
      } else if (
        (byte >= 0x30 && byte <= 0x39) ||
        (byte >= 0x41 && byte <= 0x5a) ||
        (byte >= 0x61 && byte <= 0x7a)
      ) {
        hasAlnum = true;
      }
      i++;
    }
    if (!hasHighByte) {
      hasAsciiWord ||= hasAlnum;
      continue;
    }

    const separator = used > 0 ? 1 : 0;
    const tokenLength = i - start;
    if (separator + tokenLength > FRAGMENT_BUDGET_BYTES - used) {
      break;
    }
    out ??= Buffer.allocUnsafe(FRAGMENT_BUDGET_BYTES);
    if (separator === 1) {
      out[used++] = 0x20;
    }
    raw.copy(out, used, start, i);
    used += tokenLength;
  }

  return {
    bytes: out ? out.subarray(0, used) : Buffer.alloc(0),
    hasAsciiWord,
  };
}
