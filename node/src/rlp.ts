export type RlpValue = Uint8Array | readonly RlpValue[];

const SINGLE_BYTE_LIMIT = 0x80;
const SHORT_STRING_BASE = 0x80;
const LONG_STRING_BASE = 0xb7;
const SHORT_LIST_BASE = 0xc0;
const LONG_LIST_BASE = 0xf7;

export function decodeRlp(encoded: Uint8Array): RlpValue {
  if (encoded.length === 0) throw new TypeError("RLP input cannot be empty.");
  const decoded = decodeItem(encoded, 0, encoded.length);
  if (decoded.nextOffset !== encoded.length) {
    throw new TypeError("RLP input contains trailing bytes.");
  }
  return decoded.value;
}

export function encodeRlp(value: RlpValue): Uint8Array {
  if (value instanceof Uint8Array) return encodeBytes(value);
  const encodedItems = value.map((item) => encodeRlp(item));
  const payloadLength = encodedItems.reduce((total, item) => total + item.length, 0);
  const prefix = encodeLength(payloadLength, SHORT_LIST_BASE, LONG_LIST_BASE);
  const output = new Uint8Array(prefix.length + payloadLength);
  output.set(prefix);
  let offset = prefix.length;
  for (const item of encodedItems) {
    output.set(item, offset);
    offset += item.length;
  }
  return output;
}

function decodeItem(
  input: Uint8Array,
  offset: number,
  limit: number,
): { value: RlpValue; nextOffset: number } {
  if (offset >= limit) throw new TypeError("RLP input is truncated.");
  const prefix = input[offset]!;
  if (prefix < SINGLE_BYTE_LIMIT) {
    return { value: input.slice(offset, offset + 1), nextOffset: offset + 1 };
  }
  if (prefix <= 0xb7) {
    const length = prefix - SHORT_STRING_BASE;
    const start = offset + 1;
    const end = checkedEnd(start, length, limit);
    if (length === 1 && input[start]! < SINGLE_BYTE_LIMIT) {
      throw new TypeError("RLP string uses a non-canonical single-byte encoding.");
    }
    return { value: input.slice(start, end), nextOffset: end };
  }
  if (prefix <= LONG_STRING_BASE + 8) {
    const lengthOfLength = prefix - LONG_STRING_BASE;
    const { length, start } = decodeLongLength(input, offset, lengthOfLength, limit);
    if (length < 56) throw new TypeError("RLP long string is not canonical.");
    const end = checkedEnd(start, length, limit);
    return { value: input.slice(start, end), nextOffset: end };
  }

  const isShortList = prefix <= 0xf7;
  const lengthOfLength = isShortList ? 0 : prefix - LONG_LIST_BASE;
  let payloadStart = offset + 1;
  let payloadLength = prefix - SHORT_LIST_BASE;
  if (!isShortList) {
    const decodedLength = decodeLongLength(input, offset, lengthOfLength, limit);
    payloadLength = decodedLength.length;
    payloadStart = decodedLength.start;
    if (payloadLength < 56) throw new TypeError("RLP long list is not canonical.");
  }

  const payloadEnd = checkedEnd(payloadStart, payloadLength, limit);
  const items: RlpValue[] = [];
  let cursor = payloadStart;
  while (cursor < payloadEnd) {
    const decoded = decodeItem(input, cursor, payloadEnd);
    if (decoded.nextOffset <= cursor) throw new TypeError("RLP list contains an empty encoding.");
    items.push(decoded.value);
    cursor = decoded.nextOffset;
  }
  if (cursor !== payloadEnd) throw new TypeError("RLP list length is inconsistent.");
  return { value: items, nextOffset: payloadEnd };
}

function decodeLongLength(
  input: Uint8Array,
  prefixOffset: number,
  lengthOfLength: number,
  limit: number,
): { length: number; start: number } {
  if (lengthOfLength < 1 || lengthOfLength > 4) {
    throw new TypeError("RLP length field is out of range.");
  }
  const start = prefixOffset + 1;
  const lengthEnd = checkedEnd(start, lengthOfLength, limit);
  if (input[start] === 0) throw new TypeError("RLP length has a leading zero.");
  let length = 0;
  for (let index = start; index < lengthEnd; index += 1) {
    length = length * 256 + input[index]!;
  }
  if (!Number.isSafeInteger(length)) throw new TypeError("RLP payload exceeds the safe length limit.");
  return { length, start: lengthEnd };
}

function encodeBytes(bytes: Uint8Array): Uint8Array {
  if (bytes.length === 1 && bytes[0]! < SINGLE_BYTE_LIMIT) return bytes.slice();
  const prefix = encodeLength(bytes.length, SHORT_STRING_BASE, LONG_STRING_BASE);
  const output = new Uint8Array(prefix.length + bytes.length);
  output.set(prefix);
  output.set(bytes, prefix.length);
  return output;
}

function encodeLength(length: number, shortBase: number, longBase: number): Uint8Array {
  if (!Number.isSafeInteger(length) || length < 0) throw new RangeError("RLP length is invalid.");
  if (length <= 55) return Uint8Array.of(shortBase + length);

  const lengthBytes: number[] = [];
  for (let remaining = length; remaining > 0; remaining = Math.floor(remaining / 256)) {
    lengthBytes.unshift(remaining & 0xff);
  }
  if (lengthBytes.length > 4) throw new RangeError("RLP payload exceeds the supported size.");
  return Uint8Array.of(longBase + lengthBytes.length, ...lengthBytes);
}

function checkedEnd(start: number, length: number, limit: number): number {
  const end = start + length;
  if (!Number.isSafeInteger(end) || length < 0 || end > limit) {
    throw new TypeError("RLP input is truncated or oversized.");
  }
  return end;
}
