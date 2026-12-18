import { keccak_256 } from "@noble/hashes/sha3.js";

const FUNCTION_SIGNATURE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*\([^ ]*\)$/;

export function keccak256(data: Uint8Array): Uint8Array {
  return keccak_256(data);
}

export function keccak256Hex(data: Uint8Array): string {
  return bytesToHex(keccak256(data));
}

export function functionSelector(signature: string): string {
  if (!FUNCTION_SIGNATURE_PATTERN.test(signature)) {
    throw new TypeError("Function signature must be a canonical name and parameter list.");
  }
  return bytesToHex(keccak256(new TextEncoder().encode(signature)).subarray(0, 4));
}

function bytesToHex(bytes: Uint8Array): string {
  let result = "0x";
  for (const byte of bytes) {
    result += byte.toString(16).padStart(2, "0");
  }
  return result;
}
