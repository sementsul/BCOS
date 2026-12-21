#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";

import {
  BiosServices,
  Cpu8086,
  Fat12DiskImage,
  RealModeMemory,
} from "../dist/index.js";

function main() {
  const args = process.argv.slice(2);
  const imagePath = args.shift();
  if (imagePath === undefined) {
    printUsage();
    process.exitCode = 2;
    return;
  }

  let allowTrailingSectors = false;
  let instructionLimit = 250_000;
  let enterCount = 0;
  let timerInterval = 0;
  let keyboardInterval = 0;
  let text = "";
  try {
    while (args.length > 0) {
      const option = args.shift();
      if (option === "--allow-trailing-sectors") {
        allowTrailingSectors = true;
      } else if (option === "--steps") {
        instructionLimit = parseInteger(args.shift(), "--steps", 1, 20_000_000);
      } else if (option === "--enter-count") {
        enterCount = parseInteger(args.shift(), "--enter-count", 0, 100_000);
      } else if (option === "--timer-interval") {
        timerInterval = parseInteger(args.shift(), "--timer-interval", 0, 1_000_000);
      } else if (option === "--keyboard-interval") {
        keyboardInterval = parseInteger(args.shift(), "--keyboard-interval", 0, 1_000_000);
      } else if (option === "--text") {
        text += args.shift() ?? "";
      } else {
        throw new Error(`Unknown option: ${option}`);
      }
    }

    const resolvedImagePath = path.resolve(imagePath);
    const source = new Uint8Array(fs.readFileSync(resolvedImagePath));
    const disk = new Fat12DiskImage(source, { allowTrailingSectors });
    const memory = new RealModeMemory();
    memory.loadPhysical(0x7c00, disk.readSector(0));

    let output = "";
    const keyboard = createKeyboard(enterCount, text);
    const bios = new BiosServices(
      disk,
      (character) => {
        if (output.length < 2_000) output += String.fromCharCode(character);
      },
      keyboard,
    );
    bios.initialize(memory);

    const interruptCounts = new Map();
    const unhandledInterrupts = new Map();
    const interruptCallSites = new Map();
    const biosCalls = [];
    const dosApiCalls = [];
    const pendingDosApiReturns = new Map();
    const programCounterCounts = new Map();
    const portReads = new Map();
    const portWrites = new Map();
    const ports = new Uint8Array(0x1_0000);
    const keyboardController = bios.createKeyboardControllerPortIo();
    const portIo = {
      readByte(port) {
        increment(portReads, port);
        if (port === 0x60 || port === 0x64) return keyboardController.readByte(port);
        return ports[port];
      },
      writeByte(port, value) {
        increment(portWrites, port);
        if (port === 0x60 || port === 0x64) return keyboardController.writeByte(port, value);
        ports[port] = value;
      },
    };
    const interruptHandler = (vector, registers, interruptMemory) => {
      increment(interruptCounts, vector);
      const interruptIp = (registers.ip - 2) & 0xffff;
      increment(
        interruptCallSites,
        `${toHex(vector)}@${toHex(registers.cs)}:${toHex(interruptIp)}`,
      );
      const before = vector === 0x13
        ? {
            ah: registers.ax >>> 8,
            al: registers.ax & 0xff,
            cs: registers.cs,
            ip: interruptIp,
            bx: registers.bx,
            cx: registers.cx,
            dx: registers.dx,
            es: registers.es,
            flags: registers.flags,
          }
        : undefined;
      const result = bios.handleInterrupt(vector, registers, interruptMemory);
      if (result === "unhandled") increment(unhandledInterrupts, vector);
      if (vector === 0x21 && dosApiCalls.length < 80) {
        const functionCode = registers.ax >>> 8;
        if (functionCode === 0x3d || functionCode === 0x4b) {
          const path = Array.from({ length: 80 }, (_, index) => {
            const value = registers.ds === undefined
              ? 0
              : interruptMemory.readByte(registers.ds, (registers.dx + index) & 0xffff);
            return String.fromCharCode(value);
          }).join("");
          const dosApiCall = {
            function: `0x${functionCode.toString(16).padStart(2, "0")}`,
            ds: toHex(registers.ds),
            dx: toHex(registers.dx),
            path,
            carry: (registers.flags & 0x0001) !== 0,
            ax: toHex(registers.ax),
          };
          dosApiCalls.push(dosApiCall);
          pendingDosApiReturns.set(
            `${registers.cs.toString(16)}:${registers.ip.toString(16)}`,
            dosApiCall,
          );
        }
      }
      if (before !== undefined && biosCalls.length < 100) {
        let firstLba;
        if (before.ah === 0x02) {
          const cylinder = (before.cx >>> 8) | ((before.cx & 0xc000) >>> 6);
          const sector = before.cx & 0x003f;
          const head = before.dx >>> 8;
          firstLba =
            (cylinder * disk.headCount + head) * disk.sectorsPerTrack + sector - 1;
        }
        biosCalls.push({
          function: `0x${before.ah.toString(16).padStart(2, "0")}`,
          count: before.al,
          chs: {
            cylinder: (before.cx >>> 8) | ((before.cx & 0xc000) >>> 6),
            head: before.dx >>> 8,
            sector: before.cx & 0x003f,
          },
          lba: firstLba,
          es: toHex(before.es),
          bx: toHex(before.bx),
          statusAx: toHex(registers.ax),
          statusFlags: toHex(registers.flags),
          unhandled: result === "unhandled",
        });
      }
      return result;
    };

    const cpu = new Cpu8086(memory, interruptHandler, portIo);
    if (timerInterval > 0) cpu.setHardwareInterrupt(0x08, timerInterval);
    if (keyboardInterval > 0) cpu.setKeyboardInterrupt(keyboardInterval);
    Object.assign(cpu.registers, {
      cs: 0,
      ip: 0x7c00,
      ds: 0,
      es: 0,
      ss: 0,
      sp: 0x7c00,
      dx: 0,
    });

    let attempted = 0;
    let executed = 0;
    let failure;
    const recentTrace = [];
    while (attempted < instructionLimit && !cpu.halted) {
      const cs = cpu.registers.cs;
      const ip = cpu.registers.ip;
      const pc = `${toHex(cs)}:${toHex(ip)}`;
      if (programCounterCounts.has(pc) || programCounterCounts.size < 100_000) {
        increment(programCounterCounts, pc);
      }
      const bytes = Array.from({ length: 8 }, (_, index) =>
        memory.readByte(cs, (ip + index) & 0xffff).toString(16).padStart(2, "0"),
      ).join(" ");
      attempted += 1;
      try {
        cpu.step();
        executed += 1;
        const pending = pendingDosApiReturns.get(
          `${cpu.registers.cs.toString(16)}:${cpu.registers.ip.toString(16)}`,
        );
        if (pending !== undefined) {
          pending.returnCarry = (cpu.registers.flags & 0x0001) !== 0;
          pending.returnAx = toHex(cpu.registers.ax);
          pendingDosApiReturns.delete(
            `${cpu.registers.cs.toString(16)}:${cpu.registers.ip.toString(16)}`,
          );
        }
        recentTrace.push({
          cs: toHex(cs),
          ip: toHex(ip),
          bytes,
          nextCs: toHex(cpu.registers.cs),
          nextIp: toHex(cpu.registers.ip),
        });
      } catch (error) {
        failure = {
          name: error instanceof Error ? error.name : "Error",
          message: error instanceof Error ? error.message : String(error),
          opcode: Number.isInteger(error?.opcode) ? toHex(error.opcode) : undefined,
          interruptNumber: Number.isInteger(error?.interruptNumber)
            ? toHex(error.interruptNumber)
            : undefined,
          cs: Number.isInteger(error?.cs) ? toHex(error.cs) : toHex(cs),
          ip: Number.isInteger(error?.ip) ? toHex(error.ip) : toHex(ip),
          physicalAddress: toHex(((cs << 4) + ip) & 0xfffff),
          stackContext: captureStackContext(cpu, memory),
        };
        if (error?.opcode === 0xc6 || error?.opcode === 0xc7) {
          const modrm = memory.readByte(cs, (ip + 1) & 0xffff);
          failure.modrm = {
            byte: toHex(modrm),
            mode: modrm >>> 6,
            extension: (modrm >>> 3) & 0x07,
            rm: modrm & 0x07,
            validExtension: ((modrm >>> 3) & 0x07) === 0,
          };
        }
        recentTrace.push({ cs: toHex(cs), ip: toHex(ip), bytes, error: failure.message });
        break;
      }
      if (recentTrace.length > 40) recentTrace.shift();
    }

    const result = {
        image: {
        path: resolvedImagePath,
        bytes: source.length,
        logicalSectors: disk.totalSectors,
        physicalSectors: disk.physicalSectorCount,
        bytesPerSector: disk.bytesPerSector,
        sectorsPerTrack: disk.sectorsPerTrack,
        heads: disk.headCount,
        diagnostics: disk.diagnoseDosBoot(),
        systemFiles: disk.listRootDirectory()
          .filter((entry) => ["IO.SYS", "MSDOS.SYS", "COMMAND.COM"].includes(entry.name))
          .map((entry) => ({
            name: entry.name,
            size: entry.size,
            firstCluster: entry.firstCluster,
            attributes: `0x${entry.attributes.toString(16)}`,
          })),
      },
      boot: {
        reason: failure ? "exception" : cpu.halted ? "halted" : "instruction-limit",
        instructionLimit,
        instructionsAttempted: attempted,
        instructionsExecuted: executed,
        halted: cpu.halted,
        output,
        keyboardKeysRemaining: keyboard.remaining,
        registers: Object.fromEntries(
          Object.entries(cpu.registers).map(([name, value]) => [name, toHex(value)]),
        ),
        ivt12: {
          offset: toHex(memory.readWord(0, 0x48)),
          segment: toHex(memory.readWord(0, 0x4a)),
        },
        interrupts: mapToJson(interruptCounts),
        biosDiskCalls: biosCalls,
        dosApiCalls,
        interruptCallSites: topCounts(interruptCallSites, 40),
        unhandledInterrupts: mapToJson(unhandledInterrupts),
        hotProgramCounters: topCounts(programCounterCounts, 20),
        portReads: mapToJson(portReads),
        portWrites: mapToJson(portWrites),
        failure,
        recentTrace,
      },
    };
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}

function createKeyboard(enterCount, text = "") {
  const scanCodeFor = (value) => {
    const codes = new Map([
      ["1", 0x02], ["2", 0x03], ["3", 0x04], ["4", 0x05], ["5", 0x06],
      ["6", 0x07], ["7", 0x08], ["8", 0x09], ["9", 0x0a], ["0", 0x0b],
      ["q", 0x10], ["w", 0x11], ["e", 0x12], ["r", 0x13], ["t", 0x14],
      ["y", 0x15], ["u", 0x16], ["i", 0x17], ["o", 0x18], ["p", 0x19],
      ["a", 0x1e], ["s", 0x1f], ["d", 0x20], ["f", 0x21], ["g", 0x22],
      ["h", 0x23], ["j", 0x24], ["k", 0x25], ["l", 0x26],
      ["z", 0x2c], ["x", 0x2d], ["c", 0x2e], ["v", 0x2f], ["b", 0x30],
      ["n", 0x31], ["m", 0x32], [" ", 0x39], [".", 0x34], ["-", 0x0c],
      [":", 0x27], ["\\", 0x2b], ["/", 0x35],
    ]);
    return codes.get(value.toLowerCase()) ?? 0;
  };
  const queued = [];
  for (const value of text) {
    const code = value.charCodeAt(0) & 0xff;
    const scanCode = value === "\r" ? 0x1c : scanCodeFor(value);
    queued.push(((scanCode & 0xff) << 8) | code);
  }
  let remaining = enterCount;
  return {
    get remaining() {
      return remaining;
    },
    peekKey() {
      if (queued.length > 0) return queued[0];
      return remaining > 0 ? 0x1c0d : undefined;
    },
    readKey() {
      if (queued.length > 0) return queued.shift();
      if (remaining === 0) return undefined;
      remaining -= 1;
      return 0x1c0d;
    },
  };
}

function parseInteger(value, name, minimum, maximum) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}.`);
  }
  return parsed;
}

function increment(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function mapToJson(map) {
  return Object.fromEntries(
    [...map.entries()].sort(([left], [right]) => left - right)
      .map(([key, value]) => [`0x${key.toString(16)}`, value]),
  );
}

function topCounts(map, limit) {
  return [...map.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, limit)
    .map(([key, count]) => ({ key, count }));
}

function captureStackContext(cpu, memory) {
  const stackSegment = cpu.registers.ss;
  const stackPointer = cpu.registers.sp;
  const stackPhysical = ((stackSegment << 4) + stackPointer) & 0xfffff;
  const instructionPhysical = ((cpu.registers.cs << 4) + cpu.registers.ip) & 0xfffff;
  return {
    ss: toHex(stackSegment),
    sp: toHex(stackPointer),
    physicalAddress: toHex(stackPhysical),
    instructionOffsetFromStack: toHex((instructionPhysical - stackPhysical) & 0xfffff),
    bytes: Array.from({ length: 16 }, (_, index) =>
      memory.readByte(stackSegment, (stackPointer + index) & 0xffff).toString(16).padStart(2, "0"),
    ).join(" "),
  };
}

function toHex(value) {
  return `0x${value.toString(16)}`;
}

function printUsage() {
  console.error(
    "Usage: npm run boot:diagnose -- <image-path> [--allow-trailing-sectors] [--steps N] [--enter-count N] [--text TEXT] [--timer-interval N] [--keyboard-interval N]",
  );
}

main();
