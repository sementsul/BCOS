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
const previousIvp = memory.readWord(0, 0x84);
const cpu = new Cpu8086(memory, (vector, registers, mem) => {
  if (vector === 0x21 && (registers.ax >>> 8) === 0x4b) {
    events.push({
      at: `${registers.cs.toString(16)}:${registers.ip.toString(16)}`,
      ax: registers.ax.toString(16),
      dx: registers.dx.toString(16),
      bx: registers.bx.toString(16),
      es: registers.es.toString(16),
      ds: registers.ds.toString(16),
      commandPath: Array.from({ length: 64 }, (_, index) => {
        const value = mem.readByte(registers.ds, (registers.dx + index) & 0xffff);
        return value ? String.fromCharCode(value) : "\u0000";
      }).join(""),
      ivt21: `${mem.readWord(0, 0x84).toString(16)}:${mem.readWord(0, 0x86).toString(16)}`,
    });
  }
  return bios.handleInterrupt(vector, registers, mem);
});
cpu.setHardwareInterrupt(8, 1000);
cpu.setKeyboardInterrupt(500);
Object.assign(cpu.registers, { cs: 0, ip: 0x7c00, ds: 0, es: 0, ss: 0, sp: 0x7c00, dx: 0 });
for (let step = 0; step < 500000; step += 1) {
  if (cpu.registers.cs === 0x9c12 && cpu.registers.ip === 0xeb0) break;
  try {
    cpu.step();
  } catch (error) {
    console.log(JSON.stringify({ error: error.message, ivt21: previousIvp.toString(16), events }, null, 2));
    process.exit(0);
  }
}
console.log(JSON.stringify({ ivt21Default: previousIvp.toString(16), events, registers: cpu.registers }, null, 2));
