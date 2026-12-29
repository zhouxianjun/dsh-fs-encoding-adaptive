import { TextDecoder } from 'node:util';
import iconv from 'iconv-lite';
import { FsError } from '@deepseek-ai/dsh-fs';
import { decodeBytesRaw } from '../encoding/index.js';
import type { NonUtf8Encoding } from '../encoding/index.js';

/** Largest raw prefix read before a fallback stream commits to an encoding. */
export const STREAM_SAMPLE_BYTES = 64 * 1024;

/** ASCII context kept before the first non-ASCII byte to steady detection. */
export const FALLBACK_CONTEXT_BYTES = 256;

/** Enough bytes from the first non-ASCII byte for stable detection. */
export const FALLBACK_MIN_SAMPLE_BYTES = 8 * 1024;

const REPLACEMENT_CHARACTER = String.fromCharCode(0xfffd);
const EMPTY = Buffer.alloc(0);

export interface StreamingTextDecoder {
  write(bytes: Buffer): string;
  end(): string;
}

/** True when every UTF-16 code unit is in the ASCII range (one UTF-8 byte each). */
export function isAsciiText(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) > 0x7f) {
      return false;
    }
  }
  return true;
}

/** First byte a legacy encoding may interpret specially: NUL or non-ASCII. */
export function findFirstSignificantByte(bytes: Buffer, from = 0): number {
  for (let index = from; index < bytes.length; index++) {
    const byte = bytes[index]!;
    if (byte >= 0x80 || byte === 0) {
      return index;
    }
  }
  return -1;
}

function streamTextError(displayPath: string, label: string, cause?: unknown): FsError {
  return new FsError(
    `cannot read "${displayPath}": invalid ${label} text`,
    'FS_NOT_TEXT',
    cause === undefined ? undefined : { cause },
  );
}

function hasC1ControlBytes(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0x80 && code <= 0x9f) {
      return true;
    }
  }
  return false;
}

function assertStreamText(text: string, encoding: NonUtf8Encoding, displayPath: string): string {
  if (text.includes('\u0000')) {
    throw streamTextError(displayPath, encoding);
  }
  if (encoding !== 'utf16le' && encoding !== 'utf16be' && text.includes(REPLACEMENT_CHARACTER)) {
    throw streamTextError(displayPath, encoding);
  }
  if (encoding === 'iso-8859-1' && hasC1ControlBytes(text)) {
    throw streamTextError(displayPath, encoding);
  }
  return text;
}

/** Runs one decode step and maps decoder or validation failures to `FS_NOT_TEXT`. */
function decodeStep(encoding: NonUtf8Encoding, displayPath: string, step: () => string): string {
  try {
    return assertStreamText(step(), encoding, displayPath);
  } catch (cause) {
    if (cause instanceof FsError) {
      throw cause;
    }
    throw streamTextError(displayPath, encoding, cause);
  }
}

function isUtf16(encoding: NonUtf8Encoding): boolean {
  return encoding === 'utf16le' || encoding === 'utf16be';
}

function textDecoderStream(
  decoder: TextDecoder,
  displayPath: string,
  encoding: NonUtf8Encoding,
): StreamingTextDecoder {
  return {
    write: (bytes) =>
      decodeStep(encoding, displayPath, () => decoder.decode(bytes, { stream: true })),
    end: () => decodeStep(encoding, displayPath, () => decoder.decode()),
  };
}

function iconvStreamDecoder(encoding: NonUtf8Encoding, displayPath: string): StreamingTextDecoder {
  const decoder = iconv.getDecoder(encoding, { stripBOM: false });
  return {
    write: (bytes) => decodeStep(encoding, displayPath, () => decoder.write(bytes)),
    end: () => decodeStep(encoding, displayPath, () => decoder.end() ?? ''),
  };
}

/**
 * Trailing bytes that belong to an incomplete GB18030 character. The buffer
 * starts at a character boundary because the decoder carries the remainder.
 */
function gb18030IncompleteTail(bytes: Buffer): number {
  let index = 0;
  while (index < bytes.length) {
    const lead = bytes[index]!;
    if (lead < 0x81 || lead > 0xfe) {
      index += 1;
      continue;
    }
    if (index + 1 >= bytes.length) {
      return bytes.length - index;
    }
    const second = bytes[index + 1]!;
    if (second < 0x30 || second > 0x39) {
      index += 2;
      continue;
    }
    if (index + 2 >= bytes.length) {
      return bytes.length - index;
    }
    const third = bytes[index + 2]!;
    if (third < 0x81 || third > 0xfe) {
      index += 1;
      continue;
    }
    if (index + 3 >= bytes.length) {
      return bytes.length - index;
    }
    index += 4;
  }
  return 0;
}

/**
 * iconv-lite's streaming GB18030 decoder loses the character after a
 * three-byte split (the `3+1` bug), so incomplete four-byte sequences are held
 * and decoded with the whole-buffer table once complete.
 */
function gb18030Decoder(encoding: NonUtf8Encoding, displayPath: string): StreamingTextDecoder {
  let pending: Buffer = EMPTY;
  const decode = (bytes: Buffer): string =>
    decodeStep(encoding, displayPath, () => decodeBytesRaw(bytes, 'gb18030', false));
  return {
    write(bytes) {
      const joined = pending.length === 0 ? bytes : Buffer.concat([pending, bytes]);
      const hold = gb18030IncompleteTail(joined);
      pending = hold === 0 ? EMPTY : Buffer.from(joined.subarray(joined.length - hold));
      return decode(joined.subarray(0, joined.length - hold));
    },
    end() {
      const tail = pending;
      pending = EMPTY;
      return tail.length === 0 ? '' : decode(tail);
    },
  };
}

/**
 * Creates a chunked decoder that uses the same iconv-lite tables as whole-file
 * decoding. `autoGbk` lets an automatically detected GBK stream accept later
 * four-byte GB18030 characters; an explicit GBK choice stays strict.
 */
export function createLegacyStreamDecoder(
  encoding: NonUtf8Encoding,
  hasBom: boolean,
  displayPath: string,
  options: { readonly autoGbk: boolean },
): StreamingTextDecoder {
  if (isUtf16(encoding)) {
    const label = encoding === 'utf16le' ? 'utf-16le' : 'utf-16be';
    try {
      return textDecoderStream(
        new TextDecoder(label, { fatal: true, ignoreBOM: !hasBom }),
        displayPath,
        encoding,
      );
    } catch (cause) {
      throw streamTextError(displayPath, encoding, cause);
    }
  }
  if (encoding === 'gb18030' || (encoding === 'gbk' && options.autoGbk)) {
    return gb18030Decoder(encoding, displayPath);
  }
  return iconvStreamDecoder(encoding, displayPath);
}
