import { Fat12DiskImage } from "./disk-image.js";
import { RealModeMemory } from "./memory.js";
import type { Cpu8086Registers } from "./cpu.js";

const CARRY_FLAG = 0x0001;
const UINT16_MASK = 0xffff;
const SECTOR_SIZE = 512;

export class BiosServices {
  constructor(
    private readonly disk: Fat12DiskImage,
    private readonly writeCharacter: (character: number) => void = () => {},
  ) {}

  readonly handleInterrupt = (
    vector: number,
    registers: Cpu8086Registers,
    memory: RealModeMemory,
  ): void => {
    if (vector === 0x10) {
      this.handleVideoInterrupt(registers);
      return;
    }
    if (vector === 0x12) {
      registers.ax = 640;
      this.setCarry(registers, false);
      return;
    }
    if (vector === 0x13) {
      this.handleDiskInterrupt(registers, memory);
      return;
    }
    throw new Error(
      `BIOS interrupt 0x${vector.toString(16).padStart(2, "0")} is not implemented.`,
    );
  };

  private handleVideoInterrupt(registers: Cpu8086Registers): void {
    const functionCode = this.highByte(registers.ax);
    if (functionCode === 0x0e) {
      this.writeCharacter(registers.ax & 0xff);
      return;
    }
    if (functionCode === 0x00) {
      this.setCarry(registers, false);
      return;
    }
    this.fail(registers, 0x01);
  }

  private handleDiskInterrupt(
    registers: Cpu8086Registers,
    memory: RealModeMemory,
  ): void {
    const functionCode = this.highByte(registers.ax);
    if (functionCode === 0x00) {
      if ((registers.dx & 0xff) !== 0) {
        this.fail(registers, 0x01);
        return;
      }
      this.succeed(registers, 0);
      return;
    }
    if (functionCode === 0x02) {
      this.readSectors(registers, memory);
      return;
    }
    if (functionCode === 0x08) {
      this.getDriveParameters(registers);
      return;
    }
    this.fail(registers, 0x01);
  }

  private readSectors(
    registers: Cpu8086Registers,
    memory: RealModeMemory,
  ): void {
    const count = registers.ax & 0xff;
    const drive = registers.dx & 0xff;
    const cylinder =
      this.highByte(registers.cx) | ((registers.cx & 0xc000) >>> 6);
    const sector = registers.cx & 0x003f;
    const head = this.highByte(registers.dx);
    const bytesToTransfer = count * SECTOR_SIZE;
    const destinationOffset = registers.bx & UINT16_MASK;

    if (
      drive !== 0 ||
      count === 0 ||
      count > 127 ||
      sector === 0 ||
      sector > this.disk.sectorsPerTrack ||
      head >= this.disk.headCount ||
      destinationOffset + bytesToTransfer > 0x10000
    ) {
      this.fail(registers, destinationOffset + bytesToTransfer > 0x10000 ? 0x09 : 0x01);
      return;
    }

    const firstLba =
      (cylinder * this.disk.headCount + head) * this.disk.sectorsPerTrack +
      sector -
      1;
    if (firstLba + count > this.disk.totalSectors) {
      this.fail(registers, 0x04);
      return;
    }

    const transfer = new Uint8Array(bytesToTransfer);
    for (let index = 0; index < count; index += 1) {
      transfer.set(
        this.disk.readSector(firstLba + index),
        index * SECTOR_SIZE,
      );
    }

    const destination = (registers.es << 4) + destinationOffset;
    for (let index = 0; index < transfer.length; index += 1) {
      memory.writePhysical(destination + index, transfer[index]!);
    }
    this.succeed(registers, count);
  }

  private getDriveParameters(registers: Cpu8086Registers): void {
    if ((registers.dx & 0xff) !== 0) {
      this.fail(registers, 0x01);
      return;
    }

    const cylinders = Math.ceil(
      this.disk.totalSectors /
        (this.disk.headCount * this.disk.sectorsPerTrack),
    );
    const maximumCylinder = Math.min(cylinders - 1, 0x03ff);
    registers.cx =
      ((maximumCylinder & 0xff) << 8) |
      ((maximumCylinder & 0x0300) >>> 2) |
      (this.disk.sectorsPerTrack & 0x3f);
    registers.dx =
      (((this.disk.headCount - 1) & 0xff) << 8) | 0x01;
    registers.ax &= 0x00ff;
    this.setCarry(registers, false);
  }

  private succeed(registers: Cpu8086Registers, sectorsRead: number): void {
    registers.ax = sectorsRead & 0xff;
    this.setCarry(registers, false);
  }

  private fail(registers: Cpu8086Registers, status: number): void {
    this.setHighByte(registers, status);
    this.setCarry(registers, true);
  }

  private setCarry(registers: Cpu8086Registers, enabled: boolean): void {
    registers.flags = enabled
      ? registers.flags | CARRY_FLAG
      : registers.flags & ~CARRY_FLAG;
  }

  private highByte(value: number): number {
    return (value >>> 8) & 0xff;
  }

  private setHighByte(registers: Cpu8086Registers, value: number): void {
    registers.ax = (registers.ax & 0x00ff) | ((value & 0xff) << 8);
  }
}
