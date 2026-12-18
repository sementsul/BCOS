import { createCpuRegisters, type CpuRegisters } from "./cpu.js";
import { RealModeMemory, REAL_MODE_MEMORY_SIZE } from "./memory.js";

export const PROGRAM_SEGMENT_PREFIX_SIZE = 0x100;
export const MAX_COM_PROGRAM_SIZE = 0xff00;
const MAX_COMMAND_TAIL_LENGTH = 126;
const PSP_TERMINATE_OPCODE = 0xcd;
const PSP_TERMINATE_INTERRUPT = 0x20;

export interface ComProgramOptions {
  baseSnapshot?: Uint8Array;
  pspSegment?: number;
  topMemorySegment?: number;
  commandTail?: Uint8Array;
}

export interface LoadedComProgram {
  memory: RealModeMemory;
  registers: CpuRegisters;
  pspSegment: number;
}

export function loadComProgram(code: Uint8Array, options: ComProgramOptions = {}): LoadedComProgram {
  if (code.length > MAX_COM_PROGRAM_SIZE) {
    throw new RangeError(`COM program exceeds the ${MAX_COM_PROGRAM_SIZE}-byte DOS limit.`);
  }

  const commandTail = options.commandTail ?? new Uint8Array();
  if (commandTail.length > MAX_COMMAND_TAIL_LENGTH) {
    throw new RangeError(`DOS command tail cannot exceed ${MAX_COMMAND_TAIL_LENGTH} bytes.`);
  }

  const pspSegment = options.pspSegment ?? 0x1000;
  const topMemorySegment = options.topMemorySegment ?? 0xa000;
  assertSegment(pspSegment, "PSP segment");
  assertSegment(topMemorySegment, "Top memory segment");

  const pspAddress = pspSegment << 4;
  const programAddress = pspAddress + PROGRAM_SEGMENT_PREFIX_SIZE;
  const stackAddress = pspAddress + 0xfffe;
  if (topMemorySegment <= pspSegment) {
    throw new RangeError("Top memory segment must be above the PSP segment.");
  }

  if (pspAddress + PROGRAM_SEGMENT_PREFIX_SIZE > REAL_MODE_MEMORY_SIZE ||
      programAddress + code.length > REAL_MODE_MEMORY_SIZE ||
      stackAddress + 2 > REAL_MODE_MEMORY_SIZE) {
    throw new RangeError("COM program layout exceeds the available real-mode memory.");
  }

  const memory = new RealModeMemory(options.baseSnapshot);
  memory.writeSegmentedByte(pspSegment, 0x00, PSP_TERMINATE_OPCODE);
  memory.writeSegmentedByte(pspSegment, 0x01, PSP_TERMINATE_INTERRUPT);
  memory.writeWord(pspAddress + 0x02, topMemorySegment);
  memory.writeWord(pspAddress + 0x2c, 0);
  memory.writeSegmentedByte(pspSegment, 0x80, commandTail.length);
  for (let index = 0; index < commandTail.length; index += 1) {
    memory.writeSegmentedByte(pspSegment, 0x81 + index, commandTail[index]!);
  }
  memory.writeSegmentedByte(pspSegment, 0x81 + commandTail.length, 0x0d);
  memory.writeSegmentedByte(pspSegment, 0xfffe, 0x00);
  memory.writeSegmentedByte(pspSegment, 0xffff, 0x00);

  for (let index = 0; index < code.length; index += 1) {
    memory.writeByte(programAddress + index, code[index]!);
  }

  const registers = createCpuRegisters({
    cs: pspSegment,
    ds: pspSegment,
    es: pspSegment,
    ss: pspSegment,
    ip: PROGRAM_SEGMENT_PREFIX_SIZE,
    sp: 0xfffe,
  });

  return { memory, registers, pspSegment };
}

function assertSegment(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new RangeError(`${name} must be an integer from 0 to 65535.`);
  }
}
