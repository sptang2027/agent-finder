/**
 * Minimal read-only Protobuf wire-format reader for local Antigravity SQLite blobs.
 * Zero external dependencies.
 */

const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export function isValidConversationId(value) {
  return typeof value === 'string' && CONVERSATION_ID.test(value);
}

function readVarint(buf, offset) {
  let value = 0n;
  for (let byteIndex = 0; byteIndex < 10 && offset < buf.length; byteIndex += 1) {
    const byte = buf[offset++];
    if (byteIndex === 9 && byte > 1) break;
    value |= BigInt(byte & 0x7f) << BigInt(7 * byteIndex);
    if (byte < 0x80) return { value: value <= MAX_SAFE ? Number(value) : value, next: offset };
  }
  return null;
}

/**
 * Parse repeated protobuf fields from a Uint8Array.
 * Corrupt trailing fields do not discard already-decoded valid fields.
 */
export function parseProtoFields(buf) {
  const fields = new Map();
  if (!(buf instanceof Uint8Array)) return fields;
  let offset = 0;
  while (offset < buf.length) {
    const tag = readVarint(buf, offset);
    if (!tag || !Number.isInteger(tag.value) || tag.value < 8 || tag.value > 0xffffffff) break;
    offset = tag.next;
    const field = tag.value >>> 3;
    const wireType = tag.value & 7;
    let value;
    if (wireType === 0) {
      const item = readVarint(buf, offset);
      if (!item) break;
      ({ value, next: offset } = item);
    } else if (wireType === 2) {
      const length = readVarint(buf, offset);
      if (!length || !Number.isSafeInteger(length.value) || length.value > buf.length - length.next) break;
      offset = length.next + length.value;
      value = buf.subarray(length.next, offset);
    } else if (wireType === 1 || wireType === 5) {
      const size = wireType === 1 ? 8 : 4;
      if (buf.length - offset < size) break;
      const view = new DataView(buf.buffer, buf.byteOffset + offset, size);
      value = wireType === 1 ? view.getBigUint64(0, true) : view.getUint32(0, true);
      offset += size;
    } else {
      break;
    }
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push({ wireType, value });
  }
  return fields;
}
