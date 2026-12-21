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
const keyboard = { peekKey: () => 0x1c0d, readKey: () => 0x1c0d };
const bios = new BiosServices(disk, () => {}, keyboard);
bios.initialize(memory);
const cpu = new Cpu8086(memory, bios.handleInterrupt);
cpu.setHardwareInterrupt(8, 1000);
cpu.setKeyboardInterrupt(500);
Object.assign(cpu.registers, { cs: 0, ip: 0x7c00, ds: 0, es: 0, ss: 0, sp: 0x7c00, dx: 0 });

const transitions = [];
for (let step = 0; step < 200000; step += 1) {
  const csStart = cpu.registers.cs;
  const ipStart = cpu.registers.ip;
  const opcode = memory.readByte(csStart, ipStart);
  try {
    cpu.step();
  } catch (error) {
    const payload = {
      step,
      start: { cs: csStart.toString(16), ip: ipStart.toString(16), opcode: opcode.toString(16) },
      registers: cpu.registers,
      transitions: transitions.slice(-25),
    };
    console.log(JSON.stringify(payload, null, 2));
    break;
  }
  if (cpu.registers.cs !== csStart) {
    transitions.push({
      step,
      from: { P: `${csStart.toString(16)}:${ipStart.toString(16)}`, opcode: opcode.toString(16) },
      to: `${cpu.registers.cs.toString(16)}:${cpu.registers.ip.toString(16)}`,
      registers: cpu.registers,
    });
    if (transitions.length > 100) transitions.shift();
  }
}
