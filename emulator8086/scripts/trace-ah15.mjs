#!/usr/bin/env node
import fs from "node:fs";
import {
  BiosServices,
  Cpu8086,
  Fat12DiskImage,
  RealModeMemory,
} from "../dist/index.js";

const disk = new Fat12DiskImage(new Uint8Array(fs.readFileSync("C:/Users/PC/Documents/bcos/Dos4.01.img")));
const memory = new RealModeMemory();
memory.loadPhysical(0x7c00, disk.readSector(0));
const bios = new BiosServices(disk, () => {}, { peekKey: () => 0x1c0d, readKey: () => 0x1c0d });
bios.initialize(memory);
const events = [];
const processor = new Cpu8086(memory, (vector, registers, mem) => {
  const call = {
    vector,
    registers: { ...registers },
    ivt: readIvt(mem, vector),
  };
  const result = bios.handleInterrupt(vector, registers, mem);
  if (call.vector === 0x13) events.push({ ...call, result, after: { ...registers } });
  return result;
});
processor.setHardwareInterrupt(8, 1000);
processor.setKeyboardInterrupt(500);
Object.assign(processor.registers, { cs: 0, ip: 0x7c00, ds: 0, es: 0, ss: 0, sp: 0x7c00, dx: 0 });
for (let step = 0; step < 500000; step += 1) {
  if (processor.registers.cs === 0x9c12 && processor.registers.ip === 0xeb0) break;
  processor.step();
}
console.log(JSON.stringify(events.filter((item) => [0x08, 0x15].includes(item.registers.ax >>> 8)), null, 2));

function readIvt(memory, vector) {
  return {
    offset: memory.readWord(0, vector * 4).toString(16),
    segment: memory.readWord(0, vector * 4 + 2).toString(16),
  };
}
