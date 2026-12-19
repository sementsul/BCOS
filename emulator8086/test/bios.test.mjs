import assert from "node:assert/strict";
import test from "node:test";
import {
  BiosServices,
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
  const registers = makeRegisters();
  registers.ax = 0x0202;

  bios.handleInterrupt(0x13, registers, memory);

  assert.equal(memory.readByte(registers.es, registers.bx), 0xeb);
  assert.equal(memory.readByte(registers.es, registers.bx + 512), 0xa5);
  assert.equal(registers.ax, 0x0002);
  assert.equal(registers.flags & 1, 0);
});

test("BIOS INT 13h rejects invalid CHS and 64 KiB DMA boundary crossings", () => {
  const memory = new RealModeMemory();
  const bios = new BiosServices(makeDisk());
  const invalidSector = makeRegisters();
  invalidSector.cx = 0;
  bios.handleInterrupt(0x13, invalidSector, memory);
  assert.equal(invalidSector.ax >>> 8, 0x01);
  assert.equal(invalidSector.flags & 1, 1);

  const crossesDmaBoundary = makeRegisters();
  crossesDmaBoundary.bx = 0xff00;
  bios.handleInterrupt(0x13, crossesDmaBoundary, memory);
  assert.equal(crossesDmaBoundary.ax >>> 8, 0x09);
  assert.equal(crossesDmaBoundary.flags & 1, 1);
});

test("BIOS implements memory-size, video teletype, and floppy geometry calls", () => {
  const characters = [];
  const bios = new BiosServices(makeDisk(), (character) => characters.push(character));
  const memory = new RealModeMemory();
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
