import assert from "node:assert/strict";
import test from "node:test";
import {
  BiosServices,
  BiosKeyboardInputUnavailableError,
  Cpu8086,
  Fat12DiskImage,
  RealModeMemory,
} from "../dist/index.js";

function makeDisk() {
  const image = Buffer.alloc(2880 * 512);
  image[0] = 0xeb;
  image[510] = 0x55;
  image[511] = 0xaa;
  image.writeUInt16LE(512, 11);
  image[13] = 1;
  image.writeUInt16LE(1, 14);
  image[16] = 2;
  image.writeUInt16LE(224, 17);
  image.writeUInt16LE(2880, 19);
  image[21] = 0xf9;
  image.writeUInt16LE(9, 22);
  image.writeUInt16LE(18, 24);
  image.writeUInt16LE(2, 26);
  image[512] = 0xa5;
  image[513] = 0x5a;
  return new Fat12DiskImage(image);
}

function makeRegisters() {
  return {
    ax: 0x0201,
    bx: 0x0200,
    cx: 0x0001,
    dx: 0x0000,
    si: 0,
    di: 0,
    bp: 0,
    sp: 0,
    cs: 0,
    ds: 0,
    es: 0x1000,
    ss: 0,
    ip: 0,
    flags: 0,
  };
}

test("BIOS INT 13h reads CHS sectors into ES:BX", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const registers = makeRegisters();
  registers.ax = 0x0202;

  bios.handleInterrupt(0x13, registers, memory);

  assert.equal(memory.readByte(registers.es, registers.bx), 0xeb);
  assert.equal(memory.readByte(registers.es, registers.bx + 512), 0xa5);
  assert.equal(registers.ax, 0x0002);
  assert.equal(registers.flags & 1, 0);
});

test("BIOS INT 13h rejects invalid CHS and wraps DMA offsets across segment boundary", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const invalidSector = makeRegisters();
  invalidSector.cx = 0;
  bios.handleInterrupt(0x13, invalidSector, memory);
  assert.equal(invalidSector.ax >>> 8, 0x01);
  assert.equal(invalidSector.flags & 1, 1);

  const splitsAtBoundary = makeRegisters();
  splitsAtBoundary.es = 0;
  splitsAtBoundary.bx = 0xff00;
  splitsAtBoundary.ax = 0x0202;
  bios.handleInterrupt(0x13, splitsAtBoundary, memory);
  assert.equal(splitsAtBoundary.ax & 0xff, 2);
  assert.equal(splitsAtBoundary.flags & 1, 0);
  assert.equal(memory.readByte(0, 0xff00), 0xeb);
  assert.equal(memory.readByte(0, 0x0100), 0xa5);
});

test("BIOS INT 13h reads multiple sectors across track boundaries sequentially", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const registers = makeRegisters();
  registers.ax = 0x0204;
  registers.cx = 0x0011;
  registers.dx = 0x0100;
  registers.bx = 0x3000;
  registers.es = 0x1000;
  bios.handleInterrupt(0x13, registers, memory);
  assert.equal(registers.ax & 0xff, 4);
  assert.equal(registers.flags & 0x0001, 0);
  const source = makeDisk();
  for (let index = 0; index < 4; index += 1) {
    const expected = source.readSector(34 + index);
    for (let offset = 0; offset < 512; offset += 1) {
      assert.equal(memory.readByte(registers.es, registers.bx + index * 512 + offset), expected[offset]);
    }
  }
});

test("BIOS implements memory-size, video teletype, and floppy geometry calls", () => {
  const characters = [];
  const bios = new BiosServices(makeDisk(), (character) => characters.push(character));
  const memory = new RealModeMemory();
  bios.initialize(memory);
  const registers = makeRegisters();

  registers.ax = 0;
  bios.handleInterrupt(0x12, registers, memory);
  assert.equal(registers.ax, 640);

  registers.ax = 0x0e41;
  bios.handleInterrupt(0x10, registers, memory);
  assert.deepEqual(characters, [0x41]);

  registers.ax = 0x0800;
  registers.dx = 0;
  bios.handleInterrupt(0x13, registers, memory);
  assert.equal(registers.cx & 0x3f, 18);
  assert.equal(registers.dx >>> 8, 1);
});

test("BIOS INT 16h provides deterministic peek/read keyboard services", () => {
  const memory = new RealModeMemory();
  let nextKey = 0x1c0d;
  const bios = new BiosServices(makeDisk(), undefined, {
    peekKey: () => nextKey,
    readKey: () => {
      const key = nextKey;
      nextKey = undefined;
      return key;
    },
  });
  const registers = makeRegisters();
  bios.initialize(memory);
  registers.ax = 0x0100;
  registers.flags = 0;
  bios.handleInterrupt(0x16, registers, memory);
  assert.equal(registers.ax, 0x1c0d);
  assert.equal(registers.flags & 0x0040, 0);

  registers.ax = 0x0000;
  bios.handleInterrupt(0x16, registers, memory);
  assert.equal(registers.ax, 0x1c0d);
  assert.equal(memory.readWord(0x40, 0x1c), 0x41e);

  registers.ax = 0x0100;
  bios.handleInterrupt(0x16, registers, memory);
  assert.equal(registers.flags & 0x0040, 0x0040);
  registers.ax = 0x0000;
  assert.throws(
    () => bios.handleInterrupt(0x16, registers, memory),
    BiosKeyboardInputUnavailableError,
  );
});

test("BIOS INT 09h stages a scan code for the 8042 controller", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk(), undefined, {
    peekKey: () => 0x1c0d,
    readKey: () => 0x1c0d,
  });
  const registers = makeRegisters();
  bios.initialize(memory);
  bios.handleInterrupt(0x09, registers, memory);
  const controller = bios.createKeyboardControllerPortIo();
  assert.equal(controller.readByte(0x64) & 0x01, 1);
  assert.equal(controller.readByte(0x60), 0x1c);
  assert.equal(controller.readByte(0x64) & 0x01, 0);
});

test("guest IVT hooks can chain to the original BIOS vector stub", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const vectorOffset = 0x12 * 4;
  const oldOffset = memory.readWord(0, vectorOffset);
  const oldSegment = memory.readWord(0, vectorOffset + 2);
  memory.loadPhysical(
    0x0200,
    Uint8Array.from([
      0xea,
      oldOffset & 0xff,
      oldOffset >>> 8,
      oldSegment & 0xff,
      oldSegment >>> 8,
    ]),
  );
  memory.writeWord(0, vectorOffset, 0x0200);
  memory.writeWord(0, vectorOffset + 2, 0);
  memory.loadPhysical(0x7c00, Uint8Array.from([0xcd, 0x12, 0xf4]));

  const cpu = new Cpu8086(memory, bios.handleInterrupt);
  Object.assign(cpu.registers, {
    cs: 0,
    ip: 0x7c00,
    ss: 0x1000,
    sp: 0x0100,
    flags: 0x0243,
  });
  const result = cpu.run(20);

  assert.equal(result.reason, "halted");
  assert.equal(cpu.registers.ax, 640);
  assert.equal(cpu.registers.ip, 0x7c03);
  assert.equal(cpu.registers.sp, 0x0100);
  assert.equal(cpu.registers.flags & 0x0001, 0);
  assert.equal(cpu.registers.flags & 0x0040, 0x0040);
});

test("BIOS INT 11h reports the deterministic equipment word", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const registers = makeRegisters();
  registers.ax = 0;
  bios.handleInterrupt(0x11, registers, memory);
  assert.equal(registers.ax, 0x0031);
  assert.equal(registers.flags & 0x0001, 0);
});

test("BIOS initialization sets the BDA video mode", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  assert.equal(memory.readByte(0x40, 0x49), 0x03);
});

test("BIOS initialization points at the drive parameter table", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  assert.equal(memory.readWord(0, 0x0070), 0x007e);
  assert.equal(memory.readWord(0, 0x0072), 0x0040);
  assert.equal(memory.readWord(0, 0x0074), 0x0089);
  assert.equal(memory.readWord(0, 0x0076), 0x0040);
  assert.equal(memory.readWord(0, 0x0078), 0xefc7);
  assert.equal(memory.readWord(0, 0x007a), 0xf000);
});

test("BIOS INT 14h serial initialization returns ready status", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const registers = makeRegisters();
  registers.ax = 0x00a3;
  registers.dx = 0;
  bios.handleInterrupt(0x14, registers, memory);
  assert.equal(registers.ax & 0xff00, 0);
  assert.equal(registers.flags & 0x0001, 0);
});

test("BIOS INT 17h printer status returns selected and ready", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const registers = makeRegisters();
  registers.ax = 0x0100;
  bios.handleInterrupt(0x17, registers, memory);
  assert.equal(registers.ax >>> 8, 0x90);
  assert.equal(registers.flags & 0x0001, 0);
});

test("BIOS INT 15h AH=C0h returns the configuration pointer", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const registers = makeRegisters();
  registers.ax = 0xc000;
  bios.handleInterrupt(0x15, registers, memory);
  assert.equal(registers.es, 0xf000);
  assert.equal(registers.bx, 0xefd7);
  assert.equal(registers.ax, 0x0000);
  assert.equal(registers.flags & 0x0001, 0);
  assert.equal(memory.readByte(registers.es, registers.bx + 2), 0x02);
  assert.equal(memory.readByte(registers.es, registers.bx + 3), 0x06);
});

test("BIOS INT 13h writes sectors back into the disk image", () => {
  const disk = makeDisk();
  const memory = new RealModeMemory();
  const bios = new BiosServices(disk);
  bios.initialize(memory);
  const registers = makeRegisters();
  registers.ax = 0x0301;
  registers.cx = 0x0001;
  registers.dx = 0x0000;
  registers.bx = 0x1000;
  registers.es = 0x2000;
  for (let index = 0; index < 512; index += 1) {
    memory.writeByte(0x2000, 0x1000 + index, index & 0xff);
  }
  bios.handleInterrupt(0x13, registers, memory);
  assert.equal(registers.flags & 0x0001, 0);
  assert.equal(registers.ax & 0xff, 1);
  const written = disk.readSector(0);
  assert.equal(written[0], 0);
  assert.equal(written[1], 1);
  assert.equal(written[511], 255);
});

test("BIOS INT 13h AH=08h returns DOS drive parameters for the floppy boot drive", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const registers = makeRegisters();
  registers.ax = 0x0800;
  registers.dx = 0x0000;
  bios.handleInterrupt(0x13, registers, memory);
  assert.equal(registers.flags & 0x0001, 0);
  assert.equal(registers.cx & 0x003f, 18);
  assert.equal(registers.bx & 0x00ff, 0x04);
  assert.equal(registers.cx >> 8, 79);
  assert.equal(registers.dx >> 8, 1);
  assert.equal(registers.dx & 0xff, 1);
});

test("BIOS INT 13h AH=08h reports 360K geometry for a 5.25-inch disk", () => {
  const image = Buffer.alloc(720 * 512);
  image[0] = 0xeb;
  image[510] = 0x55;
  image[511] = 0xaa;
  image.writeUInt16LE(512, 11);
  image[13] = 2;
  image.writeUInt16LE(1, 14);
  image[16] = 2;
  image.writeUInt16LE(112, 17);
  image.writeUInt16LE(720, 19);
  image[21] = 0xfd;
  image.writeUInt16LE(2, 22);
  image.writeUInt16LE(9, 24);
  image.writeUInt16LE(2, 26);
  const memory = new RealModeMemory();
  const bios = new BiosServices(new Fat12DiskImage(image));
  bios.initialize(memory);
  const registers = makeRegisters();
  registers.ax = 0x0800;
  registers.dx = 0x0000;
  bios.handleInterrupt(0x13, registers, memory);
  assert.equal(registers.flags & 0x0001, 0);
  assert.equal(registers.cx >> 8, 39);
  assert.equal(registers.cx & 0x3f, 9);
  assert.equal(registers.dx >> 8, 1);
  assert.equal(registers.bx & 0x00ff, 0x01);
});

test("BIOS INT 13h AH=08h accepts the fixed-disk drive number used by IO.SYS", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const registers = makeRegisters();
  registers.ax = 0x0800;
  registers.dx = 0x0480;
  bios.handleInterrupt(0x13, registers, memory);
  assert.equal(registers.flags & 0x0001, 0);
  assert.equal(registers.cx & 0x003f, 18);
});

test("BIOS INT 13h AH=15h reports a floppy drive without change-line support", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const registers = makeRegisters();
  registers.ax = 0x1500;
  registers.dx = 0x0000;
  bios.handleInterrupt(0x13, registers, memory);
  assert.equal(registers.ax >>> 8, 0x01);
  assert.equal(registers.flags & 0x0001, 0);
});

test("BIOS INT 1Ah returns deterministic clock and date values", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const registers = makeRegisters();
  registers.ax = 0x0200;
  bios.handleInterrupt(0x1a, registers, memory);
  assert.equal(registers.cx & 0xff00, 0x1200);
  assert.equal(registers.dx, 0);
  assert.equal(registers.flags & 0x0001, 0);
  registers.ax = 0x0400;
  bios.handleInterrupt(0x1a, registers, memory);
  assert.equal(registers.cx, 0x2026);
  assert.equal(registers.dx, 0x0101);
});

test("BIOS INT 08h increments the BDA system tick count", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const registers = makeRegisters();
  memory.writeWord(0x40, 0x6c, 0xffff);
  bios.handleInterrupt(0x08, registers, memory);
  assert.equal(memory.readWord(0x40, 0x6c), 0);
  assert.equal(memory.readWord(0x40, 0x6e), 1);
});

test("BIOS INT 25h absolute read loads the selected logical sector", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const registers = makeRegisters();
  registers.cx = 1;
  registers.dx = 1;
  registers.bx = 0x0200;
  registers.es = 0;
  bios.handleInterrupt(0x25, registers, memory);
  assert.equal(registers.flags & 0x0001, 0);
  assert.equal(memory.readByte(0, 0x0200), 0xa5);
});

test("chained BIOS disk failure propagates CF through IRET", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const vectorOffset = 0x13 * 4;
  const oldOffset = memory.readWord(0, vectorOffset);
  const oldSegment = memory.readWord(0, vectorOffset + 2);
  memory.loadPhysical(
    0x0200,
    Uint8Array.from([
      0xea,
      oldOffset & 0xff,
      oldOffset >>> 8,
      oldSegment & 0xff,
      oldSegment >>> 8,
    ]),
  );
  memory.writeWord(0, vectorOffset, 0x0200);
  memory.writeWord(0, vectorOffset + 2, 0);
  memory.loadPhysical(0x7c00, Uint8Array.from([0xcd, 0x13, 0xf4]));

  const cpu = new Cpu8086(memory, bios.handleInterrupt);
  Object.assign(cpu.registers, {
    cs: 0,
    ip: 0x7c00,
    ax: 0x0200,
    bx: 0x0200,
    cx: 0,
    dx: 0,
    ss: 0x1000,
    sp: 0x0100,
    flags: 0x0202,
  });
  cpu.run(20);

  assert.equal(cpu.registers.ax >>> 8, 0x01);
  assert.equal(cpu.registers.flags & 0x0001, 0x0001);
  assert.equal(cpu.registers.flags & 0x0200, 0x0200);
  assert.equal(cpu.registers.sp, 0x0100);
});

test("BIOS INT 19h reloads the boot sector and restarts at 0000:7c00", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  const registers = makeRegisters();
  bios.initialize(memory);
  memory.writeByte(0, 0x7c00, 0);
  registers.cs = 0x1234;
  registers.ip = 0x5678;
  registers.dx = 0x0201;

  bios.handleInterrupt(0x19, registers, memory);

  assert.equal(memory.readByte(0, 0x7c00), 0xeb);
  assert.equal(registers.cs, 0);
  assert.equal(registers.ip, 0x7c00);
  assert.equal(registers.dx & 0xff, 0);
});

test("BIOS initialization installs an INT 1Eh DPT matching disk geometry", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);

  assert.equal(memory.readWord(0, 0x78), 0xefc7);
  assert.equal(memory.readWord(0, 0x7a), 0xf000);
  assert.equal(memory.readByte(0xf000, 0xefc7 + 4), 18);
});

test("BIOS INT 12h reports the conventional-memory word stored in the BDA", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  bios.initialize(memory);
  const registers = makeRegisters();
  registers.ax = 0;

  assert.equal(memory.readWord(0x40, 0x13), 640);
  bios.handleInterrupt(0x12, registers, memory);
  assert.equal(registers.ax, 640);

  memory.writeWord(0x40, 0x13, 512);
  bios.handleInterrupt(0x12, registers, memory);
  assert.equal(registers.ax, 512);
});
