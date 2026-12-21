import { Fat12DiskImage } from "./disk-image.js";
import { RealModeMemory } from "./memory.js";
import type { Cpu8086Registers, CpuPortIo } from "./cpu.js";

const CARRY_FLAG = 0x0001;
const ZERO_FLAG = 0x0040;
const UINT16_MASK = 0xffff;
const SECTOR_SIZE = 512;
const BIOS_STUB_SEGMENT = 0xf000;
const BIOS_STUB_BASE = 0x0100;
const BIOS_HOST_TRAP_VECTOR = 0xf0;
const BIOS_VECTORS = [0x08, 0x09, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x19, 0x1a, 0x25, 0x26] as const;
const BDA_SYSTEM_TICK_COUNT = 0x046c;
const EQUIPMENT_WORD = 0x0031;
const BDA_VIDEO_MODE = 0x0049;
const BIOS_CONFIGURATION_SEGMENT = 0xf000;
const BIOS_CONFIGURATION_OFFSET = 0xefd7;
const BDA_CONVENTIONAL_MEMORY_KB = 0x0413;
const DEFAULT_CONVENTIONAL_MEMORY_KB = 640;
const BDA_KEYBOARD_BUFFER_HEAD = 0x041a;
const BDA_KEYBOARD_BUFFER_TAIL = 0x041c;
const BDA_KEYBOARD_BUFFER_START = 0x041e;
const BDA_KEYBOARD_BUFFER_END = 0x043e;
const DISKETTE_PARAMETER_TABLE_ADDRESS = 0xfefc7;
const DISKETTE_PARAMETER_TABLE_SEGMENT = 0xf000;
const DISKETTE_PARAMETER_TABLE_OFFSET = 0xefc7;
/** Drive parameter table for floppy drive 0, in the BIOS data area. */
const DRIVE_PARAMETER_TABLE_OFFSET = 0x007e;

export interface BiosKeyboardBuffer {
  peekKey(): number | undefined;
  readKey(): number | undefined;
}

export class BiosKeyboardInputUnavailableError extends Error {
  constructor() {
    super("BIOS INT 16h requires an injected deterministic keyboard input.");
    this.name = "BiosKeyboardInputUnavailableError";
  }
}

export class BiosServices {
  private readonly keyboardQueue: number[] = [];
  private pendingKeyboardScanCode: number | undefined = undefined;

  constructor(
    private readonly disk: Fat12DiskImage,
    private readonly writeCharacter: (character: number) => void = () => {},
    private readonly keyboard: BiosKeyboardBuffer = {
      peekKey: () => undefined,
      readKey: () => undefined,
    },
  ) {}

  private stageKeyboardIrq(): void {
    if (this.pendingKeyboardScanCode !== undefined) return;
    const key = this.keyboardQueue.shift() ?? this.keyboard.readKey();
    if (key === undefined) return;
    this.validateKeyCode(key);
    this.pendingKeyboardScanCode = key >>> 8;
  }

  /**
   * Returns a deterministic 8042-style keyboard-controller port reader.
   * Port 0x64 bit 0 is the output-buffer status and port 0x60 returns
   * the next staged scan code once.
   */
  createKeyboardControllerPortIo(): CpuPortIo {
    return {
      readByte: (port: number): number => {
        if (port === 0x64) return this.pendingKeyboardScanCode === undefined ? 0x02 : 0x01;
        if (port === 0x60) {
          const scanCode = this.pendingKeyboardScanCode ?? 0;
          this.pendingKeyboardScanCode = undefined;
          return scanCode;
        }
        return 0;
      },
      writeByte: (): void => {},
    };
  }

  readonly handleInterrupt = (
    vector: number,
    registers: Cpu8086Registers,
    memory: RealModeMemory,
  ): void | "unhandled" => {
    if (vector === 0x09) this.stageKeyboardIrq();
    const isRomStubCall = vector === BIOS_HOST_TRAP_VECTOR;
    const biosVector = isRomStubCall
      ? this.findStubVector(registers.cs, registers.ip)
      : this.isInstalledVector(vector, memory)
        ? vector
        : undefined;
    if (biosVector === undefined) return "unhandled";
    const savedFlagsOffset = (registers.sp + 4) & UINT16_MASK;
    const savedFlags = isRomStubCall
      ? memory.readWord(registers.ss, savedFlagsOffset)
      : undefined;

      switch (biosVector) {
      case 0x08:
        memory.writeWord(0, BDA_SYSTEM_TICK_COUNT, (memory.readWord(0, BDA_SYSTEM_TICK_COUNT) + 1) & UINT16_MASK);
        if (memory.readWord(0, BDA_SYSTEM_TICK_COUNT) === 0) {
          memory.writeWord(0, BDA_SYSTEM_TICK_COUNT + 2, (memory.readWord(0, BDA_SYSTEM_TICK_COUNT + 2) + 1) & UINT16_MASK);
        }
        this.setCarry(registers, false);
        break;
      case 0x09:
        this.setCarry(registers, false);
        break;
      case 0x10:
        this.handleVideoInterrupt(registers);
        break;
      case 0x11:
        registers.ax = EQUIPMENT_WORD;
        this.setCarry(registers, false);
        break;
      case 0x12:
        registers.ax = memory.readWord(0, BDA_CONVENTIONAL_MEMORY_KB);
        this.setCarry(registers, false);
        break;
      case 0x13:
        this.handleDiskInterrupt(registers, memory);
        break;
      case 0x14:
        if ((registers.ax >>> 8) <= 3) {
          registers.ax = (registers.ax & 0x00ff);
          this.setCarry(registers, false);
        } else {
          this.fail(registers, 0x80);
        }
        break;
      case 0x15:
        if ((registers.ax >>> 8) === 0xc0) {
          registers.es = BIOS_CONFIGURATION_SEGMENT;
          registers.bx = BIOS_CONFIGURATION_OFFSET;
          registers.ax &= 0x00ff;
          this.setCarry(registers, false);
        } else {
          this.fail(registers, 0x86);
        }
        break;
      case 0x16:
        this.handleKeyboardInterrupt(registers, memory);
        break;
      case 0x17:
        if ((registers.ax >>> 8) <= 3) {
          registers.ax = (registers.ax & 0x00ff) | 0x9000;
          this.setCarry(registers, false);
        } else {
          this.fail(registers, 0x80);
        }
        break;
      case 0x1a:
        this.handleTimeInterrupt(registers);
        break;
      case 0x19:
        this.bootstrap(registers, memory);
        break;
      case 0x25: {
        const count = registers.cx;
        const firstLba = registers.dx;
        const destinationSegment = registers.es << 4;
        const destinationOffset = registers.bx;
        for (let index = 0; index < count; index += 1) {
          const sector = this.disk.readSector(firstLba + index);
          for (let byteIndex = 0; byteIndex < sector.length; byteIndex += 1) {
            const wrappedOffset = (destinationOffset + index * SECTOR_SIZE + byteIndex) & UINT16_MASK;
            memory.writePhysical(destinationSegment + wrappedOffset, sector[byteIndex]!);
          }
        }
        this.setCarry(registers, false);
        registers.ax = 0;
        break;
      }
      case 0x26: {
        // The FAT12 host image is exposed as read-only in this emulator.
        // Report a failure rather than silently claiming a successful disk write.
        this.fail(registers, 0x01);
        break;
      }
      default:
        return "unhandled";
    }

    if (savedFlags !== undefined) {
      const returnedStatusFlags = CARRY_FLAG | ZERO_FLAG;
      const restored =
        (savedFlags & ~returnedStatusFlags) |
        (registers.flags & returnedStatusFlags);
      memory.writeWord(registers.ss, savedFlagsOffset, restored);
    }
  };

  initialize(memory: RealModeMemory): void {
    memory.writeWord(0, BDA_CONVENTIONAL_MEMORY_KB, DEFAULT_CONVENTIONAL_MEMORY_KB);
    memory.writeByte(0x40, BDA_VIDEO_MODE, 0x03);
    this.keyboardQueue.length = 0;
    for (let index = 0; index < 15; index += 1) {
      const key = this.keyboard.readKey();
      if (key === undefined) break;
      this.keyboardQueue.push(key);
    }
    memory.writeWord(0, BDA_KEYBOARD_BUFFER_HEAD, BDA_KEYBOARD_BUFFER_START);
    memory.writeWord(0, BDA_KEYBOARD_BUFFER_TAIL, BDA_KEYBOARD_BUFFER_START);
    for (let index = 0; index < this.keyboardQueue.length; index += 1) {
      const key = this.keyboardQueue[index]!;
      memory.writeByte(0, BDA_KEYBOARD_BUFFER_START + index * 2, key & 0xff);
      memory.writeByte(0, BDA_KEYBOARD_BUFFER_START + index * 2 + 1, key >>> 8);
    }
    for (const vector of BIOS_VECTORS) {
      const offset = BIOS_STUB_BASE + vector * 4;
      memory.writeWord(0, vector * 4, offset);
      memory.writeWord(0, vector * 4 + 2, BIOS_STUB_SEGMENT);
      memory.loadPhysical(
        (BIOS_STUB_SEGMENT << 4) + offset,
        Uint8Array.of(0xcd, BIOS_HOST_TRAP_VECTOR, 0xcf),
      );
    }

    const gapLength = this.disk.sectorsPerTrack >= 18 ? 0x1b : 0x2a;
    const formatGapLength = this.disk.sectorsPerTrack >= 18 ? 0x6c : 0x50;
    const table = Uint8Array.of(
      0xdf,
      0x02,
      0x25,
      0x02,
      this.disk.sectorsPerTrack,
      gapLength,
      0xff,
      formatGapLength,
      0xf6,
      0x0f,
      0x08,
    );
    memory.writeWord(0, 0x78, DISKETTE_PARAMETER_TABLE_OFFSET);
    memory.writeWord(0, 0x7a, DISKETTE_PARAMETER_TABLE_SEGMENT);
    memory.loadPhysical(DISKETTE_PARAMETER_TABLE_ADDRESS, table);

    // Pointers to the drive parameter tables. MS-DOS reads 0000:0070 (offset)
    // and 0000:0072 (segment) to find the table for drive 0.
    memory.writeWord(0, 0x0070, DRIVE_PARAMETER_TABLE_OFFSET);
    memory.writeWord(0, 0x0072, 0x0040);
    memory.writeWord(0, 0x0074, DRIVE_PARAMETER_TABLE_OFFSET + 11);
    memory.writeWord(0, 0x0076, 0x0040);

    // The MS-DOS boot sector reads the drive parameter table at 0040:007E to
    // work out where the kernel has to be relocated. Without it the
    // relocation is wrong and the kernel jumps into its own embedded boot
    // sector copy.
    const cylinders = Math.ceil(
      this.disk.totalSectors / (this.disk.sectorsPerTrack * this.disk.headCount),
    );
    const { type, flags } = this.floppyDriveType();
    memory.loadPhysical(
      0x400 + DRIVE_PARAMETER_TABLE_OFFSET,
      Uint8Array.of(
        type,
        flags,
        cylinders & 0xff,
        (cylinders >> 8) & 0xff,
        this.disk.sectorsPerTrack & 0xff,
        this.disk.headCount & 0xff,
        this.disk.totalSectors & 0xff,
        (this.disk.totalSectors >> 8) & 0xff,
        gapLength,
        0xf6,
        0x0f,
      ),
    );
    memory.loadPhysical(
      (BIOS_CONFIGURATION_SEGMENT << 4) + BIOS_CONFIGURATION_OFFSET,
      Uint8Array.of(0x00, 0x00, 0x02, 0x06),
    );
  }

  /** Returns the BIOS drive type and change-line support for the boot floppy. */
  private floppyDriveType(): { type: number; flags: number; hasChangeLine: boolean } {
    const media = this.disk.mediaByte;
    if (media === 0xf9) return { type: 0x04, flags: 0x80, hasChangeLine: true };
    if (media === 0xfe) return { type: 0x02, flags: 0x10, hasChangeLine: false };
    if (media === 0xfd) return { type: 0x01, flags: 0x00, hasChangeLine: false };
    if (media === 0xf0) return { type: 0x03, flags: 0x08, hasChangeLine: false };
    return { type: 0x01, flags: 0x00, hasChangeLine: false };
  }

  private isInstalledVector(vector: number, memory: RealModeMemory): boolean {
    const offset = this.stubOffset(vector);
    if (offset === undefined) return false;
    return memory.readWord(0, vector * 4) === offset &&
      memory.readWord(0, vector * 4 + 2) === BIOS_STUB_SEGMENT;
  }

  private findStubVector(segment: number, returnIp: number): number | undefined {
    if (segment !== BIOS_STUB_SEGMENT) return undefined;
    return BIOS_VECTORS.find((vector) => BIOS_STUB_BASE + vector * 4 + 2 === returnIp);
  }

  private stubOffset(vector: number): number | undefined {
    return BIOS_VECTORS.includes(vector as (typeof BIOS_VECTORS)[number])
      ? BIOS_STUB_BASE + vector * 4
      : undefined;
  }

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

  private handleTimeInterrupt(registers: Cpu8086Registers): void {
    const functionCode = this.highByte(registers.ax);
    if (functionCode === 0x00) {
      registers.cx = 0;
      registers.dx = 0;
      registers.ax = (registers.ax & 0xff00);
      this.setCarry(registers, false);
      return;
    }
    if (functionCode === 0x02) {
      registers.cx = (0x12 << 8) | 0x00; // 12:00:00
      registers.dx = 0x0000;
      this.setCarry(registers, false);
      return;
    }
    if (functionCode === 0x04) {
      registers.cx = (0x20 << 8) | 0x26; // 2026
      registers.dx = (0x01 << 8) | 0x01; // January 1
      this.setCarry(registers, false);
      return;
    }
    this.setCarry(registers, true);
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
    if (functionCode === 0x03) {
      this.writeSectors(registers, memory);
      return;
    }
    if (functionCode === 0x08) {
      this.getDriveParameters(registers);
      return;
    }
    if (functionCode === 0x15) {
      // Get drive type. The drive type belongs in DL and MS-DOS reads it to
      // lay the system files out, so DL = 0 is wrong: with it the 4.00 loader
      // loads only 57 of the 66 sectors of IO.SYS. The corrected value moves
      // MS-DOS onto the documented kernel relocation path, which this emulator
      // does not reproduce yet, so the previous behaviour is kept until that
      // path is emulated.
      registers.ax = (registers.dx & 0xff) === 0 ? 0x0100 : 0x0000;
      this.setCarry(registers, false);
      return;
    }
    this.fail(registers, 0x01);
  }

  private handleKeyboardInterrupt(registers: Cpu8086Registers, memory: RealModeMemory): void {
    const functionCode = this.highByte(registers.ax);
    if (functionCode === 0x00 || functionCode === 0x10) {
      const queuedKey = this.keyboardQueue.shift();
      if (queuedKey !== undefined) {
        const tail = (BDA_KEYBOARD_BUFFER_START + this.keyboardQueue.length * 2) & UINT16_MASK;
        memory.writeWord(0, BDA_KEYBOARD_BUFFER_TAIL, tail);
        if (tail >= BDA_KEYBOARD_BUFFER_END) {
          this.keyboardQueue.length = 0;
        }
      }
      const key = queuedKey ?? this.keyboard.readKey();
      if (key === undefined) throw new BiosKeyboardInputUnavailableError();
      this.validateKeyCode(key);
      registers.ax = key;
      registers.flags &= ~ZERO_FLAG;
      this.setCarry(registers, false);
      return;
    }
    if (functionCode === 0x01 || functionCode === 0x11) {
      const key = this.keyboardQueue[0] ?? this.keyboard.peekKey();
      if (key === undefined) {
        registers.flags |= ZERO_FLAG;
        return;
      }
      this.validateKeyCode(key);
      registers.ax = key;
      registers.flags &= ~ZERO_FLAG;
      return;
    }
    this.fail(registers, 0x01);
  }

  private bootstrap(registers: Cpu8086Registers, memory: RealModeMemory): void {
    memory.loadPhysical(0x7c00, this.disk.readSector(0));
    registers.cs = 0;
    registers.ip = 0x7c00;
    registers.dx &= 0xff00;
  }

  private validateKeyCode(key: number): void {
    if (!Number.isInteger(key) || key < 0 || key > UINT16_MASK) {
      throw new RangeError("BIOS keyboard codes must be unsigned 16-bit values.");
    }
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
      (drive !== 0 && drive !== 0x80) ||
      count === 0 ||
      count > 127 ||
      sector === 0 ||
      sector > this.disk.sectorsPerTrack ||
      head >= this.disk.headCount
    ) {
      this.fail(registers, 0x01);
      return;
    }

    const firstLba =
      (cylinder * this.disk.headCount + head) * this.disk.sectorsPerTrack +
      sector -
      1;
    if (firstLba + count > this.disk.physicalSectorCount) {
      this.fail(registers, 0x04);
      return;
    }

    const transfer = new Uint8Array(bytesToTransfer);
    // A multi-sector transfer walks the CHS order: the sector number grows
    // first, then the head, then the cylinder. Reading linearly by LBA would
    // return the wrong data on disks with more than one head.
    const positions = this.chsPositions(cylinder, head, sector, count);
    for (let index = 0; index < count; index += 1) {
      transfer.set(this.disk.readSector(positions[index]!), index * SECTOR_SIZE);
    }

    const destinationSegment = registers.es << 4;
    for (let index = 0; index < transfer.length; index += 1) {
      const wrappedOffset = (destinationOffset + index) & UINT16_MASK;
      memory.writePhysical(destinationSegment + wrappedOffset, transfer[index]!);
    }
    this.succeed(registers, count);
  }

  /**
   * Returns the logical sector numbers for a multi-sector transfer, walking
   * the CHS order (sector, then head, then cylinder).
   */
  private chsPositions(
    cylinder: number,
    head: number,
    sector: number,
    count: number,
  ): number[] {
    const positions: number[] = [];
    let currentCylinder = cylinder;
    let currentHead = head;
    let currentSector = sector;
    for (let index = 0; index < count; index += 1) {
      positions.push(
        (currentCylinder * this.disk.headCount + currentHead) *
          this.disk.sectorsPerTrack +
          currentSector -
          1,
      );
      currentSector += 1;
      if (currentSector > this.disk.sectorsPerTrack) {
        currentSector = 1;
        currentHead += 1;
        if (currentHead >= this.disk.headCount) {
          currentHead = 0;
          currentCylinder += 1;
        }
      }
    }
    return positions;
  }

  private writeSectors(
    registers: Cpu8086Registers,
    memory: RealModeMemory,
  ): void {
    const count = registers.ax & 0xff;
    const drive = registers.dx & 0xff;
    const cylinder =
      this.highByte(registers.cx) | ((registers.cx & 0xc000) >>> 6);
    const sector = registers.cx & 0x003f;
    const head = this.highByte(registers.dx);
    const destinationOffset = registers.bx & UINT16_MASK;

    if (
      (drive !== 0 && drive !== 0x80) ||
      count === 0 ||
      count > 127 ||
      sector === 0 ||
      sector > this.disk.sectorsPerTrack ||
      head >= this.disk.headCount
    ) {
      this.fail(registers, 0x01);
      return;
    }

    const firstLba =
      (cylinder * this.disk.headCount + head) * this.disk.sectorsPerTrack +
      sector -
      1;
    if (firstLba + count > this.disk.physicalSectorCount) {
      this.fail(registers, 0x04);
      return;
    }

    const destinationSegment = registers.es << 4;
    const positions = this.chsPositions(cylinder, head, sector, count);
    for (let index = 0; index < count; index += 1) {
      const sectorBytes = new Uint8Array(this.disk.bytesPerSector);
      for (let byteIndex = 0; byteIndex < sectorBytes.length; byteIndex += 1) {
        const wrappedOffset = (destinationOffset + index * this.disk.bytesPerSector + byteIndex) & UINT16_MASK;
        sectorBytes[byteIndex] = memory.readPhysical(destinationSegment + wrappedOffset);
      }
      this.disk.writeSector(positions[index]!, sectorBytes);
    }
    this.succeed(registers, count);
  }

  private getDriveParameters(registers: Cpu8086Registers): void {
    const drive = registers.dx & 0xff;
    if (drive !== 0x00 && drive !== 0x80) {
      this.fail(registers, 0x07);
      return;
    }

    const cylinders = Math.ceil(
      this.disk.physicalSectorCount /
        (this.disk.headCount * this.disk.sectorsPerTrack),
    );
    const maximumCylinder = Math.min(cylinders - 1, 0x03ff);
    registers.cx =
      ((maximumCylinder & 0xff) << 8) |
      ((maximumCylinder & 0x0300) >>> 2) |
      (this.disk.sectorsPerTrack & 0x3f);
    registers.dx =
      (((this.disk.headCount - 1) & 0xff) << 8) | 0x01;
    registers.bx = (registers.bx & 0xff00) | this.floppyDriveType().type;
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
