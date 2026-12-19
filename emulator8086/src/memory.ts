export const REAL_MODE_MEMORY_SIZE = 0x100000;

const ADDRESS_MASK = REAL_MODE_MEMORY_SIZE - 1;
const UINT16_MASK = 0xffff;

export class RealModeMemory {
  private readonly bytes: Uint8Array;

  constructor(initial?: Uint8Array) {
    if (initial && initial.byteLength > REAL_MODE_MEMORY_SIZE) {
      throw new RangeError("Initial memory image exceeds 1 MiB.");
    }

    this.bytes = new Uint8Array(REAL_MODE_MEMORY_SIZE);
    if (initial) {
      this.bytes.set(initial);
    }
  }

  readByte(segment: number, offset: number): number {
    return this.readPhysical(this.toPhysicalAddress(segment, offset));
  }

  writeByte(segment: number, offset: number, value: number): void {
    this.writePhysical(this.toPhysicalAddress(segment, offset), value);
  }

  readWord(segment: number, offset: number): number {
    this.validateSegmentOffset(segment, offset);
    const low = this.readByte(segment, offset);
    const high = this.readByte(segment, (offset + 1) & UINT16_MASK);
    return low | (high << 8);
  }

  writeWord(segment: number, offset: number, value: number): void {
    this.validateSegmentOffset(segment, offset);
    this.writeByte(segment, offset, value);
    this.writeByte(segment, (offset + 1) & UINT16_MASK, value >>> 8);
  }

  readWordOrByte(segment: number, offset: number, isWord: boolean): number {
    return isWord ? this.readWord(segment, offset) : this.readByte(segment, offset);
  }

  writeWordOrByte(segment: number, offset: number, value: number, isWord: boolean): void {
    if (isWord) this.writeWord(segment, offset, value); else this.writeByte(segment, offset, value);
  }

  readPhysical(address: number): number {
    this.validatePhysicalAddress(address);
    return this.bytes[address & ADDRESS_MASK]!;
  }

  writePhysical(address: number, value: number): void {
    this.validatePhysicalAddress(address);
    this.bytes[address & ADDRESS_MASK] = value & 0xff;
  }

  loadPhysical(address: number, data: Uint8Array): void {
    if (
      !Number.isInteger(address) ||
      address < 0 ||
      address + data.byteLength > REAL_MODE_MEMORY_SIZE
    ) {
      throw new RangeError("Physical memory load is outside the 1 MiB address space.");
    }
    this.bytes.set(data, address);
  }

  snapshot(): Uint8Array {
    return this.bytes.slice();
  }

  restore(snapshot: Uint8Array): void {
    if (snapshot.byteLength !== REAL_MODE_MEMORY_SIZE) {
      throw new RangeError("A memory snapshot must contain exactly 1 MiB.");
    }
    this.bytes.set(snapshot);
  }

  clone(): RealModeMemory {
    return new RealModeMemory(this.bytes);
  }

  private toPhysicalAddress(segment: number, offset: number): number {
    this.validateSegmentOffset(segment, offset);
    return ((segment << 4) + offset) & ADDRESS_MASK;
  }

  private validateSegmentOffset(segment: number, offset: number): void {
    if (
      !Number.isInteger(segment) ||
      segment < 0 ||
      segment > UINT16_MASK ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > UINT16_MASK
    ) {
      throw new RangeError("Segment and offset must be unsigned 16-bit values.");
    }
  }

  private validatePhysicalAddress(address: number): void {
    if (!Number.isInteger(address) || address < 0) {
      throw new RangeError("Physical address must be a non-negative integer.");
    }
  }
}
