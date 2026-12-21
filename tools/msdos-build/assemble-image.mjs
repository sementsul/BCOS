#!/usr/bin/env node
/**
 * Assembles a bootable 1.44 MB FAT12 MS-DOS image from built system files.
 *
 * The system files come from the MS-DOS build (or any compatible set). The
 * boot sector is taken from a template image, because the DOS 3.x+ boot
 * loader and the matching BPB must agree byte for byte.
 *
 * Usage:
 *   node tools/msdos-build/assemble-image.mjs \
 *     --system-dir path/to/built/bin \
 *     --out path/to/msdos4.img \
 *     [--boot-template path/to/template.img] \
 *     [--extra NAME=path/to/file ...]
 */

import fs from "node:fs";
import path from "node:path";
import { keccak256Hex } from "../../node/dist/index.js";

const BYTES_PER_SECTOR = 512;
const FAT12_EOC = 0xff8;

/**
 * The boot template defines the geometry. The boot sector code computes the
 * MS-DOS load address from the BPB, so the BPB must not be rewritten: a
 * different media byte moves IO.SYS and breaks the relocation.
 */
function readGeometry(boot) {
  const bytesPerSector = boot.readUInt16LE(11);
  const sectorsPerCluster = boot[13];
  const reservedSectors = boot.readUInt16LE(14);
  const fatCount = boot[16];
  const rootEntryCount = boot.readUInt16LE(17);
  const totalSectors16 = boot.readUInt16LE(19);
  const mediaByte = boot[21];
  const sectorsPerFat = boot.readUInt16LE(22);
  const sectorsPerTrack = boot.readUInt16LE(24);
  const headCount = boot.readUInt16LE(26);
  const totalSectors32 = boot.readUInt32LE(32);
  const totalSectors = totalSectors16 || totalSectors32;
  if (bytesPerSector !== BYTES_PER_SECTOR) {
    throw new Error(`The boot template must use 512-byte sectors, got ${bytesPerSector}.`);
  }
  const rootSectors = Math.floor((rootEntryCount * 32) / bytesPerSector);
  const firstDataSector = reservedSectors + fatCount * sectorsPerFat + rootSectors;
  return {
    bytesPerSector,
    sectorsPerCluster,
    reservedSectors,
    fatCount,
    rootEntryCount,
    totalSectors,
    mediaByte,
    sectorsPerFat,
    sectorsPerTrack,
    headCount,
    rootSectors,
    firstDataSector,
    clusterCount: Math.floor((totalSectors - firstDataSector) / sectorsPerCluster),
  };
}

function parseArgs(argv) {
  const options = { extra: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--system-dir") options.systemDir = argv[++index];
    else if (arg === "--out") options.out = argv[++index];
    else if (arg === "--boot-template") options.bootTemplate = argv[++index];
    else if (arg === "--extra") options.extra.push(argv[++index]);
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!options.systemDir || !options.out) {
    throw new Error("--system-dir and --out are required.");
  }
  return options;
}

class Fat12 {
  constructor(fat, geometry) {
    this.fat = fat;
    this.geometry = geometry;
    this.nextFreeCluster = 2;
  }

  setEntry(cluster, value) {
    const offset = cluster + (cluster >> 1);
    if (cluster % 2 === 0) {
      // Even cluster: the low 8 bits live in this byte, the high 4 bits in the
      // low nibble of the next byte.
      this.fat[offset] = value & 0xff;
      this.fat[offset + 1] = (this.fat[offset + 1] & 0xf0) | ((value >> 8) & 0x0f);
    } else {
      // Odd cluster: the low 4 bits live in the high nibble of this byte and
      // the high 8 bits in the next byte. The low nibble of this byte belongs
      // to the previous even entry and must be preserved.
      this.fat[offset] = (this.fat[offset] & 0x0f) | ((value & 0x0f) << 4);
      this.fat[offset + 1] = (value >> 4) & 0xff;
    }
  }

  getEntry(cluster) {
    const offset = cluster + (cluster >> 1);
    if (cluster % 2 === 0) {
      return ((this.fat[offset] ?? 0) | (((this.fat[offset + 1] ?? 0) & 0x0f) << 8)) & 0xfff;
    }
    return ((((this.fat[offset] ?? 0) & 0x0f) | ((this.fat[offset + 1] ?? 0) << 4)) & 0xfff);
  }

  allocateChain(byteLength, clusterCount) {
    const clustersNeeded = Math.max(
      1,
      Math.ceil(byteLength / (this.geometry.sectorsPerCluster * this.geometry.bytesPerSector)),
    );
    if (this.nextFreeCluster + clustersNeeded > clusterCount + 2) {
      throw new Error("The image does not have enough free clusters.");
    }
    const first = this.nextFreeCluster;
    for (let index = 0; index < clustersNeeded; index += 1) {
      const cluster = first + index;
      const next = index === clustersNeeded - 1 ? 0xff8 : cluster + 1;
      this.setEntry(cluster, next);
    }
    this.nextFreeCluster += clustersNeeded;
    return { firstCluster: first, clusters: clustersNeeded };
  }
}

function toFatName(name) {
  const [base, extension = ""] = name.split(".");
  const paddedBase = base.slice(0, 8).toUpperCase().padEnd(8, " ");
  const paddedExtension = extension.slice(0, 3).toUpperCase().padEnd(3, " ");
  return { paddedBase, paddedExtension };
}

function writeDirectoryEntry(root, index, name, firstCluster, size, attributes) {
  const { paddedBase, paddedExtension } = toFatName(name);
  const offset = index * 32;
  for (let position = 0; position < 8; position += 1) {
    root[offset + position] = paddedBase.charCodeAt(position);
  }
  for (let position = 0; position < 3; position += 1) {
    root[offset + 8 + position] = paddedExtension.charCodeAt(position);
  }
  root[offset + 11] = attributes;
  root[offset + 12] = 0;
  root[offset + 13] = 0;
  root[offset + 14] = 0;
  root[offset + 15] = 0;
  root[offset + 16] = 0;
  root[offset + 22] = 0;
  root[offset + 23] = 0;
  // FAT12 directory entry layout: first cluster at 26..27, size at 28..31.
  root[offset + 24] = 0;
  root[offset + 25] = 0;
  root[offset + 26] = firstCluster & 0xff;
  root[offset + 27] = (firstCluster >> 8) & 0xff;
  root[offset + 28] = size & 0xff;
  root[offset + 29] = (size >>> 8) & 0xff;
  root[offset + 30] = (size >>> 16) & 0xff;
  root[offset + 31] = (size >>> 24) & 0xff;
}

function buildBootSector(template) {
  const boot = Buffer.from(template);
  if (boot.length < BYTES_PER_SECTOR) {
    throw new Error("The boot template is shorter than one sector.");
  }
  boot[510] = 0x55;
  boot[511] = 0xaa;
  return boot;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const systemDir = path.resolve(options.systemDir);
  const required = ["IO.SYS", "MSDOS.SYS", "COMMAND.COM"];
  for (const name of required) {
    if (!fs.existsSync(path.join(systemDir, name))) {
      throw new Error(`Missing system file ${name} in ${systemDir}.`);
    }
  }

  const templatePath = options.bootTemplate
    ? path.resolve(options.bootTemplate)
    : path.join(systemDir, "BOOT.SEC");
  if (!fs.existsSync(templatePath)) {
    throw new Error(
      `No boot template at ${templatePath}. Pass --boot-template with an image or a 512-byte sector file.`,
    );
  }
  const templateBytes = fs.readFileSync(templatePath);
  const bootTemplate = templateBytes.length >= BYTES_PER_SECTOR
    ? templateBytes.subarray(0, BYTES_PER_SECTOR)
    : templateBytes;
  const geometry = readGeometry(bootTemplate);
  const image = Buffer.alloc(geometry.totalSectors * geometry.bytesPerSector, 0);
  buildBootSector(bootTemplate).copy(image, 0);

  const fatOffset = geometry.reservedSectors * geometry.bytesPerSector;
  const fat = new Fat12(
    image.subarray(fatOffset, fatOffset + geometry.sectorsPerFat * geometry.bytesPerSector),
    geometry,
  );
  fat.setEntry(0, 0xff0 | geometry.mediaByte);
  fat.setEntry(1, 0xfff);

  const rootOffset =
    (geometry.reservedSectors + geometry.sectorsPerFat * geometry.fatCount) * geometry.bytesPerSector;
  const root = image.subarray(rootOffset, rootOffset + geometry.rootSectors * geometry.bytesPerSector);

  const files = [];
  for (const name of required) {
    files.push({ name, data: fs.readFileSync(path.join(systemDir, name)), attributes: 0x27 });
  }
  for (const entry of options.extra) {
    const [name, filePath] = entry.split("=");
    if (!name || !filePath) throw new Error(`--extra expects NAME=path, got ${entry}.`);
    files.push({
      name,
      data: fs.readFileSync(path.resolve(filePath)),
      attributes: name.toUpperCase().endsWith(".COM") || name.toUpperCase().endsWith(".EXE") ? 0x20 : 0x27,
    });
  }

  let directoryIndex = 0;
  const written = [];
  for (const file of files) {
    const { firstCluster, clusters } = fat.allocateChain(file.data.length, geometry.clusterCount);
    const dataOffset =
      (geometry.firstDataSector + (firstCluster - 2) * geometry.sectorsPerCluster) * geometry.bytesPerSector;
    file.data.copy(image, dataOffset);
    writeDirectoryEntry(root, directoryIndex, file.name, firstCluster, file.data.length, file.attributes);
    directoryIndex += 1;
    written.push({ name: file.name, size: file.data.length, firstCluster, clusters });
  }

  const outPath = path.resolve(options.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, image);

  const digest = keccak256Hex(image);
  const manifestPath = path.join(path.dirname(outPath), "manifest.json");
  const manifest = {
    artifacts: [
      {
        name: "msdos4",
        version: "4.0.0",
        path: path.basename(outPath),
        chunkCount: Math.ceil(image.length / 12_000),
        artifactHash: digest,
      },
    ],
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  console.log(JSON.stringify({
    out: outPath,
    bytes: image.length,
    sectors: geometry.totalSectors,
    imageCommitment: digest,
    manifest: manifestPath,
    files: written,
  }, null, 2));
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
