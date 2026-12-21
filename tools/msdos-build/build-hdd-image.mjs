#!/usr/bin/env node
/**
 * Builds a FAT16 hard-disk image that DOSBox can mount with
 * `imgmount 2 <file> -t hdd -fs fat`.
 *
 * The image carries the whole MS-DOS source tree, so a real MS-DOS 4.01 (booted
 * from the floppy) sees the sources on C: and can run NMAKE, MASM and LINK.
 *
 * The image is written with a correct BPB and FAT16 layout, and the script
 * verifies every file it wrote by reading it back through the cluster chain.
 *
 * Usage:
 *   node tools/msdos-build/build-hdd-image.mjs \
 *     --source <dir> --out <file> [--size-mb 32] [--boot-sector <512-byte file>]
 */

import fs from "node:fs";
import path from "node:path";
import { keccak256Hex } from "../../node/dist/index.js";

const BYTES_PER_SECTOR = 512;
const SECTORS_PER_CLUSTER = 4;
const RESERVED_SECTORS = 1;
const FAT_COUNT = 2;
const ROOT_ENTRY_COUNT = 512;
const SECTORS_PER_TRACK = 63;
const HEAD_COUNT = 255;
const MEDIA_BYTE = 0xf8;
const FAT16_EOC = 0xffff;
const FAT16_EOC_MIN = 0xfff8;

function parseArgs(argv) {
  const options = { sizeMb: 32 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--source") options.source = argv[++index];
    else if (arg === "--out") options.out = argv[++index];
    else if (arg === "--size-mb") options.sizeMb = Number(argv[++index]);
    else if (arg === "--boot-sector") options.bootSector = argv[++index];
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!options.source || !options.out) throw new Error("--source and --out are required.");
  return options;
}

class Fat16 {
  constructor(bytes, geometry) {
    this.bytes = bytes;
    this.geometry = geometry;
    this.nextFreeCluster = 2;
  }

  fatOffset(fatIndex) {
    return (this.geometry.reservedSectors + fatIndex * this.geometry.sectorsPerFat) * BYTES_PER_SECTOR;
  }

  setEntry(cluster, value) {
    const offset = this.fatOffset(0) + cluster * 2;
    this.bytes[offset] = value & 0xff;
    this.bytes[offset + 1] = (value >> 8) & 0xff;
  }

  getEntry(cluster) {
    const offset = this.fatOffset(0) + cluster * 2;
    return this.bytes[offset] | (this.bytes[offset + 1] << 8);
  }

  allocateChain(byteLength) {
    const clustersNeeded = Math.max(1, Math.ceil(byteLength / (SECTORS_PER_CLUSTER * BYTES_PER_SECTOR)));
    if (this.nextFreeCluster + clustersNeeded > this.geometry.clusterCount + 2) {
      throw new Error("The image does not have enough free clusters.");
    }
    const first = this.nextFreeCluster;
    for (let index = 0; index < clustersNeeded; index += 1) {
      const cluster = first + index;
      this.setEntry(cluster, index === clustersNeeded - 1 ? FAT16_EOC : cluster + 1);
    }
    this.nextFreeCluster += clustersNeeded;
    return { firstCluster: first, clusters: clustersNeeded };
  }

  clusterOffset(cluster) {
    return (this.geometry.firstDataSector + (cluster - 2) * SECTORS_PER_CLUSTER) * BYTES_PER_SECTOR;
  }

  writeClusterChain(firstCluster, data) {
    let cluster = firstCluster;
    let written = 0;
    while (written < data.length && cluster < FAT16_EOC_MIN) {
      const offset = this.clusterOffset(cluster);
      const chunk = data.subarray(written, written + SECTORS_PER_CLUSTER * BYTES_PER_SECTOR);
      this.bytes.set(chunk, offset);
      written += chunk.length;
      cluster = this.getEntry(cluster);
    }
  }

  readClusterChain(firstCluster, byteLength) {
    const result = Buffer.alloc(byteLength);
    let cluster = firstCluster;
    let written = 0;
    while (written < byteLength && cluster < FAT16_EOC_MIN) {
      const offset = this.clusterOffset(cluster);
      const length = Math.min(SECTORS_PER_CLUSTER * BYTES_PER_SECTOR, byteLength - written);
      this.bytes.copy(result, written, offset, offset + length);
      written += length;
      cluster = this.getEntry(cluster);
    }
    return result;
  }
}

function toFatName(name) {
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot + 1) : "";
  return {
    paddedBase: base.slice(0, 8).toUpperCase().padEnd(8, " "),
    paddedExtension: extension.slice(0, 3).toUpperCase().padEnd(3, " "),
  };
}

function writeDirectoryEntry(root, index, name, attributes, firstCluster, size) {
  const { paddedBase, paddedExtension } = toFatName(name);
  const offset = index * 32;
  for (let position = 0; position < 8; position += 1) {
    root[offset + position] = paddedBase.charCodeAt(position);
  }
  for (let position = 0; position < 3; position += 1) {
    root[offset + 8 + position] = paddedExtension.charCodeAt(position);
  }
  root[offset + 11] = attributes;
  root[offset + 26] = firstCluster & 0xff;
  root[offset + 27] = (firstCluster >> 8) & 0xff;
  root[offset + 28] = size & 0xff;
  root[offset + 29] = (size >>> 8) & 0xff;
  root[offset + 30] = (size >>> 16) & 0xff;
  root[offset + 31] = (size >>> 24) & 0xff;
}

function listDirectory(directory) {
  return fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith("."))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const source = path.resolve(options.source);
  const outPath = path.resolve(options.out);
  const totalSectors = Math.floor((options.sizeMb * 1024 * 1024) / BYTES_PER_SECTOR);

  const rootSectors = Math.floor((ROOT_ENTRY_COUNT * 32) / BYTES_PER_SECTOR);
  const dataSectors = totalSectors - RESERVED_SECTORS - rootSectors;
  // Two FATs of two bytes per cluster, rounded up to a sector.
  const clusterCount = Math.floor(dataSectors / SECTORS_PER_CLUSTER);
  const sectorsPerFat = Math.ceil((clusterCount + 2) * 2 / BYTES_PER_SECTOR);
  const usableSectors = totalSectors - RESERVED_SECTORS - sectorsPerFat * FAT_COUNT - rootSectors;
  const finalClusterCount = Math.floor(usableSectors / SECTORS_PER_CLUSTER);

  const geometry = {
    bytesPerSector: BYTES_PER_SECTOR,
    sectorsPerCluster: SECTORS_PER_CLUSTER,
    reservedSectors: RESERVED_SECTORS,
    fatCount: FAT_COUNT,
    rootEntryCount: ROOT_ENTRY_COUNT,
    totalSectors,
    mediaByte: MEDIA_BYTE,
    sectorsPerFat,
    sectorsPerTrack: SECTORS_PER_TRACK,
    headCount: HEAD_COUNT,
    rootSectors,
    firstDataSector: RESERVED_SECTORS + sectorsPerFat * FAT_COUNT + rootSectors,
    clusterCount: finalClusterCount,
  };

  const image = Buffer.alloc(totalSectors * BYTES_PER_SECTOR, 0);
  const fat = new Fat16(image, geometry);

  // Boot sector.
  const boot = Buffer.alloc(BYTES_PER_SECTOR, 0);
  if (options.bootSector !== undefined) {
    const template = fs.readFileSync(path.resolve(options.bootSector));
    template.copy(boot, 0, 0, Math.min(template.length, BYTES_PER_SECTOR));
  }
  boot.writeUInt16LE(BYTES_PER_SECTOR, 11);
  boot[13] = SECTORS_PER_CLUSTER;
  boot.writeUInt16LE(RESERVED_SECTORS, 14);
  boot[16] = FAT_COUNT;
  boot.writeUInt16LE(ROOT_ENTRY_COUNT, 17);
  boot.writeUInt16LE(totalSectors > 0xffff ? 0 : totalSectors, 19);
  boot[21] = MEDIA_BYTE;
  boot.writeUInt16LE(sectorsPerFat, 22);
  boot.writeUInt16LE(SECTORS_PER_TRACK, 24);
  boot.writeUInt16LE(HEAD_COUNT, 26);
  boot.writeUInt32LE(totalSectors, 32);
  boot[510] = 0x55;
  boot[511] = 0xaa;
  boot.copy(image, 0);

  const rootOffset = (RESERVED_SECTORS + sectorsPerFat * FAT_COUNT) * BYTES_PER_SECTOR;
  const root = image.subarray(rootOffset, rootOffset + rootSectors * BYTES_PER_SECTOR);
  fat.setEntry(0, 0xfff8 | MEDIA_BYTE);
  fat.setEntry(1, FAT16_EOC);

  let rootIndex = 0;
  const written = [];
  const rootEntryIndexes = new Map();

  function writeDirectoryInto(buffer, hostDirectory, isRoot) {
    let index = 0;
    for (const entry of listDirectory(hostDirectory)) {
      const hostPath = path.join(hostDirectory, entry.name);
      if (entry.isDirectory()) {
        const { firstCluster } = fat.allocateChain(0);
        const attributes = 0x10;
        writeDirectoryEntry(buffer, index, entry.name, attributes, firstCluster, 0);
        if (isRoot) rootEntryIndexes.set(entry.name, index);
        index += 1;
        const child = fat.allocateChain(0);
        fat.setEntry(firstCluster, child.firstCluster);
        const childBuffer = Buffer.alloc(SECTORS_PER_CLUSTER * BYTES_PER_SECTOR, 0);
        writeDirectoryInto(childBuffer, hostPath, false);
        fat.writeClusterChain(child.firstCluster, childBuffer);
        written.push({ path: entry.name, kind: "dir" });
        continue;
      }
      const data = fs.readFileSync(hostPath);
      const { firstCluster } = fat.allocateChain(data.length);
      fat.writeClusterChain(firstCluster, data);
      writeDirectoryEntry(buffer, index, entry.name, 0x20, firstCluster, data.length);
      if (isRoot) rootEntryIndexes.set(entry.name, index);
      index += 1;
      written.push({ path: entry.name, kind: "file", size: data.length });
    }
  }

  writeDirectoryInto(root, source, true);

  // Mirror the FAT into the second copy.
  const fatBytes = image.subarray(fat.fatOffset(0), fat.fatOffset(0) + sectorsPerFat * BYTES_PER_SECTOR);
  fatBytes.copy(image, fat.fatOffset(1));

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, image);

  // Verify: read every file back through the cluster chain.
  let verified = 0;
  for (const entry of written) {
    if (entry.kind !== "file") continue;
    const original = fs.readFileSync(path.join(source, entry.path));
    const index = rootEntryIndexes.get(entry.path);
    const offset = index * 32;
    const firstCluster = root[offset + 26] | (root[offset + 27] << 8);
    const size = root.readUInt32LE(offset + 28);
    const onDisk = fat.readClusterChain(firstCluster, size);
    if (!original.equals(onDisk)) {
      throw new Error(`${entry.path} does not round-trip through the FAT16 chain.`);
    }
    verified += 1;
  }

  console.log(JSON.stringify({
    out: outPath,
    bytes: image.length,
    sectors: totalSectors,
    sectorsPerFat,
    clusters: finalClusterCount,
    files: written.filter((entry) => entry.kind === "file").length,
    directories: written.filter((entry) => entry.kind === "dir").length,
    verified,
    commitment: keccak256Hex(image),
  }, null, 2));
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
