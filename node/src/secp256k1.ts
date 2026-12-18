import { keccak256Hex } from "./keccak.js";

const FIELD_MODULUS = (1n << 256n) - (1n << 32n) - 977n;
const CURVE_ORDER = 0xffff_ffff_ffff_ffff_ffff_ffff_ffff_fffebaaedce6af48a03bbfd25e8cd0364141n;
const GENERATOR = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};

interface JacobianPoint {
  x: bigint;
  y: bigint;
  z: bigint;
}

type Point = JacobianPoint | null;

const GENERATOR_POINT: JacobianPoint = { ...GENERATOR, z: 1n };

export function recoverAddressFromEvmInput(input: Uint8Array): string | null {
  if (input.length !== 128) return null;

  const digest = bytesToBigInt(input.subarray(0, 32));
  const recovery = bytesToBigInt(input.subarray(32, 64));
  const r = bytesToBigInt(input.subarray(64, 96));
  const s = bytesToBigInt(input.subarray(96, 128));
  const recoveryId = recovery === 27n || recovery === 28n ? Number(recovery - 27n) : -1;
  if (
    recoveryId < 0 ||
    r <= 0n ||
    r >= CURVE_ORDER ||
    s <= 0n ||
    s >= CURVE_ORDER ||
    r >= FIELD_MODULUS
  ) {
    return null;
  }

  const x = r;
  const ySquared = mod(x * x * x + 7n, FIELD_MODULUS);
  let y = modPow(ySquared, (FIELD_MODULUS + 1n) >> 2n, FIELD_MODULUS);
  if (mod(y * y, FIELD_MODULUS) !== ySquared) return null;
  if (Number(y & 1n) !== recoveryId) y = mod(-y, FIELD_MODULUS);

  const inverseR = modInverse(r, CURVE_ORDER);
  const recoveredPoint: JacobianPoint = { x, y, z: 1n };
  const publicKey = toAffine(
    addPoints(
      multiplyPoint(GENERATOR_POINT, mod(-digest * inverseR, CURVE_ORDER)),
      multiplyPoint(recoveredPoint, mod(s * inverseR, CURVE_ORDER)),
    ),
  );
  if (publicKey === null) return null;

  const publicKeyBytes = new Uint8Array(64);
  writeBigInt(publicKeyBytes.subarray(0, 32), publicKey.x);
  writeBigInt(publicKeyBytes.subarray(32), publicKey.y);
  return `0x${keccak256Hex(publicKeyBytes).slice(-40)}`;
}

function addPoints(left: Point, right: Point): Point {
  if (left === null) return right;
  if (right === null) return left;
  const z1Squared = mod(left.z * left.z, FIELD_MODULUS);
  const z2Squared = mod(right.z * right.z, FIELD_MODULUS);
  const u1 = mod(left.x * z2Squared, FIELD_MODULUS);
  const u2 = mod(right.x * z1Squared, FIELD_MODULUS);
  const s1 = mod(left.y * right.z * z2Squared, FIELD_MODULUS);
  const s2 = mod(right.y * left.z * z1Squared, FIELD_MODULUS);
  if (u1 === u2) return s1 === s2 ? doublePoint(left) : null;

  const h = mod(u2 - u1, FIELD_MODULUS);
  const twiceH = mod(2n * h, FIELD_MODULUS);
  const i = mod(twiceH * twiceH, FIELD_MODULUS);
  const j = mod(h * i, FIELD_MODULUS);
  const r = mod(2n * (s2 - s1), FIELD_MODULUS);
  const v = mod(u1 * i, FIELD_MODULUS);
  const x = mod(r * r - j - 2n * v, FIELD_MODULUS);
  const y = mod(r * (v - x) - 2n * s1 * j, FIELD_MODULUS);
  const z = mod(((left.z + right.z) ** 2n - z1Squared - z2Squared) * h, FIELD_MODULUS);
  return { x, y, z };
}

function doublePoint(point: JacobianPoint): Point {
  if (point.y === 0n || point.z === 0n) return null;
  const a = mod(point.x * point.x, FIELD_MODULUS);
  const b = mod(point.y * point.y, FIELD_MODULUS);
  const c = mod(b * b, FIELD_MODULUS);
  const d = mod(2n * (mod((point.x + b) * (point.x + b), FIELD_MODULUS) - a - c), FIELD_MODULUS);
  const e = mod(3n * a, FIELD_MODULUS);
  const f = mod(e * e, FIELD_MODULUS);
  const x = mod(f - 2n * d, FIELD_MODULUS);
  const y = mod(e * (d - x) - 8n * c, FIELD_MODULUS);
  const z = mod(2n * point.y * point.z, FIELD_MODULUS);
  return { x, y, z };
}

function multiplyPoint(point: JacobianPoint, scalar: bigint): Point {
  let result: Point = null;
  let addend: Point = point;
  let remaining = scalar;
  while (remaining > 0n) {
    if ((remaining & 1n) !== 0n) result = addPoints(result, addend);
    addend = addend === null ? null : doublePoint(addend);
    remaining >>= 1n;
  }
  return result;
}

function toAffine(point: Point): JacobianPoint | null {
  if (point === null || point.z === 0n) return null;
  const inverseZ = modInverse(point.z, FIELD_MODULUS);
  const inverseZSquared = mod(inverseZ * inverseZ, FIELD_MODULUS);
  return {
    x: mod(point.x * inverseZSquared, FIELD_MODULUS),
    y: mod(point.y * inverseZSquared * inverseZ, FIELD_MODULUS),
    z: 1n,
  };
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let factor = mod(base, modulus);
  let remaining = exponent;
  while (remaining > 0n) {
    if ((remaining & 1n) !== 0n) result = (result * factor) % modulus;
    factor = (factor * factor) % modulus;
    remaining >>= 1n;
  }
  return result;
}

function modInverse(value: bigint, modulus: bigint): bigint {
  let oldR = mod(value, modulus);
  let r = modulus;
  let oldS = 1n;
  let s = 0n;
  while (r !== 0n) {
    const quotient = oldR / r;
    [oldR, r] = [r, oldR - quotient * r];
    [oldS, s] = [s, oldS - quotient * s];
  }
  if (oldR !== 1n) throw new RangeError("secp256k1 inverse does not exist.");
  return mod(oldS, modulus);
}

function mod(value: bigint, modulus: bigint): bigint {
  const remainder = value % modulus;
  return remainder < 0n ? remainder + modulus : remainder;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

function writeBigInt(target: Uint8Array, value: bigint): void {
  for (let index = target.length - 1; index >= 0; index -= 1) {
    target[index] = Number(value & 0xffn);
    value >>= 8n;
  }
}
