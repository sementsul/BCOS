export const REAL_MODE_MEMORY_SIZE = 1 << 20;
const REAL_MODE_ADDRESS_MASK = REAL_MODE_MEMORY_SIZE - 1;
const MAX_REAL_MODE_WORD = 0xffff;

export function toPhysicalAddress(segment: number, offset: number): number {
  assertWord(segment, "segment");
  assertWord(offset, "offset");
  return ((segment << 4) + offset) & REAL_MODE_ADDRESS_MASK;
}

export class RealModeMemory {
  private readonly bytes: Uint8Array;

  constructor(snapshot?: Uint8Array) {
    if (snapshot !== undefined && snapshot.length !== REAL_MODE_MEMORY_SIZE) {
      throw new RangeError(`Snapshot must contain exactly ${REAL_MODE_MEMORY_SIZE} bytes.`);
    }

    this.bytes = snapshot === undefined ? new Uint8Array(REAL_MODE_MEMORY_SIZE) : snapshot.slice();
  }

  readByte(address: number): number {
    assertAddress(address, 1);
    return this.bytes[address]!;
  }

  writeByte(address: number, value: number): void {
    assertAddress(address, 1);
    assertByte(value);
    this.bytes[address] = value;
  }

  readWord(address: number): number {
    assertAddress(address, 2);
    return this.bytes[address]! | (this.bytes[address + 1]! << 8);
  }

  writeWord(address: number, value: number): void {
    assertAddress(address, 2);
    assertWord(value, "value");
    this.bytes[address] = value & 0xff;
    this.bytes[address + 1] = value >>> 8;
  }

  readSegmentedByte(segment: number, offset: number): number {
    return this.readByte(toPhysicalAddress(segment, offset));
  }

  writeSegmentedByte(segment: number, offset: number, value: number): void {
    this.writeByte(toPhysicalAddress(segment, offset), value);
  }

  snapshot(): Uint8Array {
    return this.bytes.slice();
  }

  fork(): RealModeMemory {
    return new RealModeMemory(this.bytes);
  }
}

function assertAddress(address: number, width: number): void {
  if (!Number.isInteger(address) || address < 0 || address + width > REAL_MODE_MEMORY_SIZE) {
    throw new RangeError("Memory address is outside the 1 MiB real-mode address space.");
  }
}

function assertByte(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) {
    throw new RangeError("Byte value must be an integer from 0 to 255.");
  }
}

function assertWord(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_REAL_MODE_WORD) {
    throw new RangeError(`${name} must be an integer from 0 to 65535.`);
  }
}
