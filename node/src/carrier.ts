import { keccak256Hex } from "./keccak.js";

const SUBMIT_TRANSACTION_SIGNATURE = "submitTransaction(bytes)";
const MAX_ENVELOPE_BYTES = 12_000;

/**
 * Logical transaction hash used by the BCOS `DosInbox` carrier contract.
 *
 * The hash is `keccak256(envelope)` over the signed logical transaction bytes.
 * It is independent of the BSC carrier transaction, so the same logical
 * transaction published by several carriers produces one canonical hash.
 */
export function logicalTransactionHash(envelope: Uint8Array): string {
  assertEnvelope(envelope);
  return keccak256Hex(envelope);
}

/** Four-byte selector of `DosInbox.submitTransaction(bytes)`. */
export function submitTransactionSelector(): string {
  return keccak256Hex(new TextEncoder().encode(SUBMIT_TRANSACTION_SIGNATURE)).slice(0, 10);
}

/**
 * Encodes the `submitTransaction(bytes)` calldata for the carrier contract.
 */
export function encodeSubmitTransactionCalldata(envelope: Uint8Array): Uint8Array {
  assertEnvelope(envelope);
  const selector = submitTransactionSelector();
  const body = new Uint8Array(4 + 32 + 32 + Math.ceil(envelope.length / 32) * 32);
  body.set(Buffer.from(selector.slice(2), "hex"), 0);
  const offsetPosition = 4;
  // The head holds a single word, so the dynamic tail starts at 0x20.
  writeUint256(body, offsetPosition, 32n);
  writeUint256(body, offsetPosition + 32, BigInt(envelope.length));
  const dataPosition = offsetPosition + 64;
  body.set(envelope, dataPosition);
  return body;
}

/**
 * Decodes `submitTransaction(bytes)` calldata back into the envelope.
 *
 * It is used by a node operator to confirm what a carrier transaction
 * actually publishes before paying the BSC gas for it.
 */
export function decodeSubmitTransactionCalldata(calldata: Uint8Array): Uint8Array {
  if (calldata.length < 4) throw new RangeError("Carrier calldata is truncated.");
  const selector = Buffer.from(calldata.subarray(0, 4)).toString("hex");
  if (selector !== submitTransactionSelector().slice(2)) {
    throw new TypeError("Calldata does not target submitTransaction(bytes).");
  }
  if (calldata.length < 4 + 64) throw new RangeError("Carrier calldata is truncated.");
  const offset = Number(readUint256(calldata, 4));
  if (!Number.isSafeInteger(offset) || offset % 32 !== 0 || offset < 32) {
    throw new RangeError("Carrier calldata has an invalid dynamic offset.");
  }
  const length = Number(readUint256(calldata, 4 + offset));
  if (!Number.isSafeInteger(length) || length < 0 || length > MAX_ENVELOPE_BYTES) {
    throw new RangeError("Carrier calldata declares an invalid envelope length.");
  }
  const start = 4 + offset + 32;
  if (start + length > calldata.length) {
    throw new RangeError("Carrier calldata envelope is truncated.");
  }
  return calldata.slice(start, start + length);
}

function assertEnvelope(envelope: Uint8Array): void {
  if (!(envelope instanceof Uint8Array)) {
    throw new TypeError("The logical envelope must be a Uint8Array.");
  }
  if (envelope.length === 0 || envelope.length > MAX_ENVELOPE_BYTES) {
    throw new RangeError(
      `The logical envelope must be between 1 and ${MAX_ENVELOPE_BYTES} bytes.`,
    );
  }
}

function writeUint256(target: Uint8Array, offset: number, value: bigint): void {
  if (value < 0n || value > (1n << 256n) - 1n) {
    throw new RangeError("Value does not fit in a 32-byte word.");
  }
  for (let index = 31; index >= 0; index -= 1) {
    target[offset + index] = Number(value & 0xffn);
    value >>= 8n;
  }
}

function readUint256(source: Uint8Array, offset: number): bigint {
  if (offset + 32 > source.length) throw new RangeError("Word is out of range.");
  let value = 0n;
  for (let index = 0; index < 32; index += 1) {
    value = (value << 8n) | BigInt(source[offset + index]!);
  }
  return value;
}
