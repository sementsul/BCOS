import { keccak256, keccak256Hex } from "./keccak.js";
import { decodeRlp, encodeRlp, type RlpValue } from "./rlp.js";
import { normalizeAddress } from "./state.js";
import { recoverAddressFromEvmInput } from "./secp256k1.js";
import { assertU256 } from "./u256.js";

const SECP256K1_ORDER = 0xffff_ffff_ffff_ffff_ffff_ffff_ffff_fffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_ORDER = SECP256K1_ORDER >> 1n;

export interface DecodedSignedTransaction {
  type: "legacy" | "eip1559";
  hash: string;
  signingHash: Uint8Array;
  sender: string;
  chainId: bigint;
  nonce: bigint;
  gasLimit: bigint;
  gasPrice?: bigint;
  maxPriorityFeePerGas?: bigint;
  maxFeePerGas?: bigint;
  to: string | null;
  value: bigint;
  data: Uint8Array;
  accessList: readonly AccessListEntry[];
}

export interface AccessListEntry {
  address: string;
  storageKeys: readonly string[];
}

export class TransactionDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransactionDecodeError";
  }
}

export function decodeSignedTransaction(
  rawTransaction: Uint8Array,
  expectedChainId: bigint,
): DecodedSignedTransaction {
  if (rawTransaction.length === 0 || rawTransaction.length > 1_048_576) {
    throw new TransactionDecodeError("Raw transaction size is out of range.");
  }
  assertU256(expectedChainId, "Expected chain ID");

  const type = rawTransaction[0] === 0x02 ? "eip1559" : "legacy";
  const encodedPayload = type === "eip1559" ? rawTransaction.subarray(1) : rawTransaction;
  let decoded: RlpValue;
  try {
    decoded = decodeRlp(encodedPayload);
  } catch (error) {
    if (error instanceof TypeError) throw new TransactionDecodeError(error.message);
    throw error;
  }
  const fields = requireList(decoded, type === "legacy" ? 9 : 12);

  if (type === "legacy") {
    return decodeLegacyTransaction(rawTransaction, fields, expectedChainId);
  }
  return decodeEip1559Transaction(rawTransaction, fields, expectedChainId);
}

function decodeLegacyTransaction(
  rawTransaction: Uint8Array,
  fields: readonly RlpValue[],
  expectedChainId: bigint,
): DecodedSignedTransaction {
  const nonce = readInteger(fields[0]!, "nonce");
  const gasPrice = readInteger(fields[1]!, "gas price");
  const gasLimit = readInteger(fields[2]!, "gas limit");
  const to = readTo(fields[3]!);
  const value = readInteger(fields[4]!, "value");
  const data = requireBytes(fields[5]!, "data");
  const v = readInteger(fields[6]!, "signature v");
  const r = readSignatureInteger(fields[7]!, "signature r");
  const s = readSignatureInteger(fields[8]!, "signature s");
  assertCanonicalSignature(r, s);
  if (v < 35n) throw new TransactionDecodeError("Unprotected legacy transactions are not accepted.");
  const chainId = (v - 35n) / 2n;
  const parity = Number((v - 35n) % 2n);
  assertChainId(chainId, expectedChainId);
  const signingFields: RlpValue[] = [
    fields[0]!, fields[1]!, fields[2]!, fields[3]!, fields[4]!, fields[5]!,
    bigintToBytes(chainId), new Uint8Array(), new Uint8Array(),
  ];
  const signingHash = keccak256(encodeRlp(signingFields));
  const sender = recoverSender(signingHash, parity, r, s);
  return {
    type: "legacy",
    hash: keccak256Hex(rawTransaction),
    signingHash,
    sender,
    chainId,
    nonce,
    gasLimit,
    gasPrice,
    to,
    value,
    data: data.slice(),
    accessList: [],
  };
}

function decodeEip1559Transaction(
  rawTransaction: Uint8Array,
  fields: readonly RlpValue[],
  expectedChainId: bigint,
): DecodedSignedTransaction {
  const chainId = readInteger(fields[0]!, "chain ID");
  assertChainId(chainId, expectedChainId);
  const nonce = readInteger(fields[1]!, "nonce");
  const maxPriorityFeePerGas = readInteger(fields[2]!, "max priority fee per gas");
  const maxFeePerGas = readInteger(fields[3]!, "max fee per gas");
  const gasLimit = readInteger(fields[4]!, "gas limit");
  const to = readTo(fields[5]!);
  const value = readInteger(fields[6]!, "value");
  const data = requireBytes(fields[7]!, "data");
  const accessList = readAccessList(fields[8]!);
  const parityValue = readInteger(fields[9]!, "signature y parity");
  if (parityValue > 1n) throw new TransactionDecodeError("EIP-1559 signature y parity must be 0 or 1.");
  const r = readSignatureInteger(fields[10]!, "signature r");
  const s = readSignatureInteger(fields[11]!, "signature s");
  assertCanonicalSignature(r, s);
  if (maxPriorityFeePerGas > maxFeePerGas) {
    throw new TransactionDecodeError("Max priority fee cannot exceed max fee per gas.");
  }
  const signingPayload = encodeRlp(fields.slice(0, 9));
  const signingHash = keccak256(concatBytes(Uint8Array.of(0x02), signingPayload));
  const sender = recoverSender(signingHash, Number(parityValue), r, s);
  return {
    type: "eip1559",
    hash: keccak256Hex(rawTransaction),
    signingHash,
    sender,
    chainId,
    nonce,
    gasLimit,
    maxPriorityFeePerGas,
    maxFeePerGas,
    to,
    value,
    data: data.slice(),
    accessList,
  };
}

function recoverSender(
  signingHash: Uint8Array,
  parity: number,
  r: bigint,
  s: bigint,
): string {
  const input = new Uint8Array(128);
  input.set(signingHash, 0);
  writeBigEndian(input.subarray(32, 64), BigInt(parity + 27));
  writeBigEndian(input.subarray(64, 96), r);
  writeBigEndian(input.subarray(96, 128), s);
  const address = recoverAddressFromEvmInput(input);
  if (address === null) throw new TransactionDecodeError("Transaction signature is invalid.");
  return normalizeAddress(address);
}

function readAccessList(value: RlpValue): AccessListEntry[] {
  if (!Array.isArray(value)) throw new TransactionDecodeError("EIP-1559 access list must be an RLP list.");
  return value.map((entry) => {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new TransactionDecodeError("Access list entry must contain an address and storage keys.");
    }
    const addressBytes = requireBytes(entry[0]!, "access list address");
    if (addressBytes.length !== 20) throw new TransactionDecodeError("Access list address must be 20 bytes.");
    const keys = entry[1]!;
    if (!Array.isArray(keys)) throw new TransactionDecodeError("Access list storage keys must be an RLP list.");
    return {
      address: bytesToHex(addressBytes),
      storageKeys: keys.map((key) => {
        const keyBytes = requireBytes(key, "access list storage key");
        if (keyBytes.length !== 32) throw new TransactionDecodeError("Access list storage key must be 32 bytes.");
        return bytesToHex(keyBytes);
      }),
    };
  });
}

function readTo(value: RlpValue): string | null {
  const bytes = requireBytes(value, "recipient");
  if (bytes.length === 0) return null;
  if (bytes.length !== 20) throw new TransactionDecodeError("Recipient must be empty or exactly 20 bytes.");
  return bytesToHex(bytes);
}

function readSignatureInteger(value: RlpValue, name: string): bigint {
  const integer = readInteger(value, name);
  if (integer === 0n || integer >= (1n << 256n)) {
    throw new TransactionDecodeError(`${name} is outside the secp256k1 scalar range.`);
  }
  return integer;
}

function assertCanonicalSignature(r: bigint, s: bigint): void {
  if (r >= SECP256K1_ORDER || s > SECP256K1_HALF_ORDER) {
    throw new TransactionDecodeError("Transaction signature is non-canonical.");
  }
}

function readInteger(value: RlpValue, name: string): bigint {
  const bytes = requireBytes(value, name);
  if (bytes.length > 32 || (bytes.length > 0 && bytes[0] === 0)) {
    throw new TransactionDecodeError(`${name} is not a canonical uint256.`);
  }
  let integer = 0n;
  for (const byte of bytes) integer = (integer << 8n) | BigInt(byte);
  return integer;
}

function requireList(value: RlpValue, length: number): readonly RlpValue[] {
  if (!Array.isArray(value) || value.length !== length) {
    throw new TransactionDecodeError(`Transaction must contain exactly ${length} RLP fields.`);
  }
  return value;
}

function requireBytes(value: RlpValue, name: string): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new TransactionDecodeError(`${name} must be an RLP byte string.`);
  return value;
}

function assertChainId(actual: bigint, expected: bigint): void {
  if (actual !== expected) {
    throw new TransactionDecodeError(`Transaction chain ID mismatch: expected ${expected}, received ${actual}.`);
  }
}

function bigintToBytes(value: bigint): Uint8Array {
  if (value === 0n) return new Uint8Array();
  const bytes: number[] = [];
  for (let current = value; current > 0n; current >>= 8n) {
    bytes.unshift(Number(current & 0xffn));
  }
  return Uint8Array.from(bytes);
}

function writeBigEndian(target: Uint8Array, value: bigint): void {
  for (let index = target.length - 1; index >= 0; index -= 1) {
    target[index] = Number(value & 0xffn);
    value >>= 8n;
  }
  if (value !== 0n) throw new RangeError("Signature field exceeds 32 bytes.");
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  const combined = new Uint8Array(left.length + right.length);
  combined.set(left);
  combined.set(right, left.length);
  return combined;
}

function bytesToHex(bytes: Uint8Array): string {
  let output = "0x";
  for (const byte of bytes) output += byte.toString(16).padStart(2, "0");
  return output.toLowerCase();
}
