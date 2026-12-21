export interface Fat12DirectoryEntry {
  readonly name: string;
  readonly attributes: number;
  readonly firstCluster: number;
  readonly size: number;
  readonly isDirectory: boolean;
}

export interface DosBootDiagnostics {
  readonly bootSignatureValid: true;
  readonly missingSystemFiles: readonly string[];
  readonly hasSystemFiles: boolean;
  readonly note: string;
}

export interface Fat12DiskImageOptions {
  /** Allow a physical disk image to contain sectors beyond the BPB volume. */
  allowTrailingSectors?: boolean;
}

export class DiskImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiskImageError";
  }
}

const REQUIRED_DOS_FILES = ["IO.SYS", "MSDOS.SYS", "COMMAND.COM"] as const;
const FAT12_EOC = 0xff8;
const FAT12_BAD_CLUSTER = 0xff7;

export class Fat12DiskImage {
  readonly bytesPerSector: number;
  readonly sectorsPerCluster: number;
  readonly sectorsPerTrack: number;
  readonly headCount: number;
  readonly totalSectors: number;
  readonly physicalSectorCount: number;
  readonly rootEntryCount: number;
  /** Media descriptor byte from the BPB, for BIOS drive type detection. */
  readonly mediaByte: number;

  private readonly image: Uint8Array;
  private readonly reservedSectors: number;
  private readonly fatCount: number;
  private readonly sectorsPerFat: number;
  private readonly rootDirectorySectors: number;
  private readonly firstFatOffset: number;
  private readonly firstRootDirectoryOffset: number;
  private readonly firstDataSector: number;
  private readonly clusterCount: number;

  constructor(source: Uint8Array, options: Fat12DiskImageOptions = {}) {
    if (source.byteLength < 512) {
      throw new DiskImageError("Disk image is shorter than one boot sector.");
    }

    this.image = Uint8Array.from(source);
    if (this.image[510] !== 0x55 || this.image[511] !== 0xaa) {
      throw new DiskImageError("Boot sector is missing the 0x55AA signature.");
    }

    this.bytesPerSector = this.readUint16(this.image, 11);
    this.sectorsPerCluster = this.image[13]!;
    this.sectorsPerTrack = this.readUint16(this.image, 24);
    this.headCount = this.readUint16(this.image, 26);
    this.reservedSectors = this.readUint16(this.image, 14);
    this.fatCount = this.image[16]!;
    this.rootEntryCount = this.readUint16(this.image, 17);
    this.mediaByte = this.image[21]!;
    const totalSectors16 = this.readUint16(this.image, 19);
    this.sectorsPerFat = this.readUint16(this.image, 22);
    const totalSectors32 = this.readUint32(this.image, 32);
    this.totalSectors = totalSectors16 || totalSectors32;
    if (this.image.byteLength % this.bytesPerSector !== 0) {
      throw new DiskImageError("Image length is not a whole number of sectors.");
    }
    this.physicalSectorCount = this.image.byteLength / this.bytesPerSector;

    if (this.bytesPerSector !== 512) {
      throw new DiskImageError("Only 512-byte sectors are supported.");
    }
    if (
      this.sectorsPerCluster === 0 ||
      this.sectorsPerCluster > 128 ||
      (this.sectorsPerCluster & (this.sectorsPerCluster - 1)) !== 0
    ) {
      throw new DiskImageError("Invalid sectors-per-cluster value.");
    }
    if (
      this.reservedSectors === 0 ||
      this.fatCount === 0 ||
      this.fatCount > 4 ||
      this.rootEntryCount === 0 ||
      this.sectorsPerFat === 0 ||
      this.sectorsPerTrack === 0 ||
      this.headCount === 0 ||
      this.totalSectors === 0
    ) {
      throw new DiskImageError("Invalid FAT12 BIOS parameter block.");
    }
    if (
      this.physicalSectorCount < this.totalSectors ||
      (this.physicalSectorCount !== this.totalSectors && options.allowTrailingSectors !== true)
    ) {
      throw new DiskImageError("Image length does not match the BPB sector count.");
    }

    this.rootDirectorySectors = Math.ceil(
      (this.rootEntryCount * 32) / this.bytesPerSector,
    );
    this.firstDataSector =
      this.reservedSectors +
      this.fatCount * this.sectorsPerFat +
      this.rootDirectorySectors;
    if (this.firstDataSector >= this.totalSectors) {
      throw new DiskImageError("FAT12 data area is outside the disk image.");
    }

    this.clusterCount = Math.floor(
      (this.totalSectors - this.firstDataSector) / this.sectorsPerCluster,
    );
    if (this.clusterCount === 0 || this.clusterCount >= 4085) {
      throw new DiskImageError("The image does not have a FAT12 cluster count.");
    }

    this.firstFatOffset = this.reservedSectors * this.bytesPerSector;
    this.firstRootDirectoryOffset =
      (this.reservedSectors + this.fatCount * this.sectorsPerFat) *
      this.bytesPerSector;

    const firstRootDirectoryEnd =
      this.firstRootDirectoryOffset +
      this.rootDirectorySectors * this.bytesPerSector;
    const firstDataOffset = this.firstDataSector * this.bytesPerSector;
    if (firstRootDirectoryEnd !== firstDataOffset) {
      throw new DiskImageError("FAT12 directory layout is inconsistent.");
    }
  }

  readSector(lba: number): Uint8Array {
    if (!Number.isInteger(lba) || lba < 0 || lba >= this.physicalSectorCount) {
      throw new DiskImageError("Sector address is outside the disk image.");
    }
    const offset = lba * this.bytesPerSector;
    return this.image.slice(offset, offset + this.bytesPerSector);
  }

  /**
* Writes one sector back into the image.
*
* The emulator exposes a writable disk so that a guest DOS can format,
* install a boot sector and build files. Writes never change the image
* length, so the FAT12 geometry stays valid.
*/
writeSector(lba: number, data: Uint8Array): void {
if (!Number.isInteger(lba) || lba < 0 || lba >= this.physicalSectorCount) {
throw new DiskImageError("Sector address is outside the disk image.");
}
if (data.length !== this.bytesPerSector) {
throw new DiskImageError("A sector write must be exactly one sector long.");
}
const offset = lba * this.bytesPerSector;
this.image.set(data, offset);
}

/** Returns a copy of the whole image, for persisting a mutated disk. */
snapshot(): Uint8Array {
return this.image.slice();
}

  listRootDirectory(): readonly Fat12DirectoryEntry[] {
    const entries: Fat12DirectoryEntry[] = [];
    const end =
      this.firstRootDirectoryOffset +
      this.rootDirectorySectors * this.bytesPerSector;

    for (let offset = this.firstRootDirectoryOffset; offset < end; offset += 32) {
      const firstByte = this.image[offset]!;
      if (firstByte === 0) {
        break;
      }
      if (firstByte === 0xe5 || this.image[offset + 11] === 0x0f) {
        continue;
      }

      const attributes = this.image[offset + 11]!;
      if ((attributes & 0x08) !== 0) {
        continue;
      }

      const base = this.readAsciiName(offset, 8);
      const extension = this.readAsciiName(offset + 8, 3);
      const name = extension ? `${base}.${extension}` : base;
      entries.push({
        name,
        attributes,
        firstCluster: this.readUint16(this.image, offset + 26),
        size: this.readUint32(this.image, offset + 28),
        isDirectory: (attributes & 0x10) !== 0,
      });
    }

    return entries;
  }

  readFile(name: string): Uint8Array {
    const normalizedName = this.normalizeShortName(name);
    const entry = this.listRootDirectory().find(
      (candidate) => candidate.name === normalizedName,
    );
    if (!entry) {
      throw new DiskImageError(`File not found in the root directory: ${name}`);
    }
    if (entry.isDirectory) {
      throw new DiskImageError(`Cannot read a directory as a file: ${name}`);
    }
    if (entry.size === 0) {
      return new Uint8Array();
    }
    if (entry.firstCluster < 2) {
      throw new DiskImageError(`File has an invalid first cluster: ${name}`);
    }

    const bytesPerCluster = this.sectorsPerCluster * this.bytesPerSector;
    const maximumFileSize = this.clusterCount * bytesPerCluster;
    if (entry.size > maximumFileSize) {
      throw new DiskImageError(`File size exceeds the FAT12 data area: ${name}`);
    }

    const output = new Uint8Array(entry.size);
    const visited = new Set<number>();
    let cluster = entry.firstCluster;
    let outputOffset = 0;

    while (outputOffset < output.byteLength) {
      this.assertValidCluster(cluster, name);
      if (visited.has(cluster)) {
        throw new DiskImageError(`FAT12 cluster loop detected in ${name}.`);
      }
      visited.add(cluster);

      const clusterOffset =
        (this.firstDataSector +
          (cluster - 2) * this.sectorsPerCluster) *
        this.bytesPerSector;
      const count = Math.min(bytesPerCluster, output.byteLength - outputOffset);
      output.set(
        this.image.subarray(clusterOffset, clusterOffset + count),
        outputOffset,
      );
      outputOffset += count;
      if (outputOffset === output.byteLength) {
        break;
      }

      cluster = this.readFat12Entry(cluster);
      if (cluster >= FAT12_EOC) {
        throw new DiskImageError(`FAT12 chain ended before ${name} was complete.`);
      }
    }

    return output;
  }

  diagnoseDosBoot(): DosBootDiagnostics {
    const names = new Set(this.listRootDirectory().map((entry) => entry.name));
    const missingSystemFiles = REQUIRED_DOS_FILES.filter(
      (name) => !names.has(name),
    );

    return {
      bootSignatureValid: true,
      missingSystemFiles,
      hasSystemFiles: missingSystemFiles.length === 0,
      note:
        "This checks disk structure and required DOS filenames only; it does not execute the boot sector or establish cold-boot compatibility.",
    };
  }

  private readFat12Entry(cluster: number): number {
    const offset = this.firstFatOffset + cluster + Math.floor(cluster / 2);
    if (offset + 1 >= this.firstFatOffset + this.sectorsPerFat * this.bytesPerSector) {
      throw new DiskImageError("FAT12 entry is outside the first FAT.");
    }

    const value = this.image[offset]! | (this.image[offset + 1]! << 8);
    const next = cluster & 1 ? value >>> 4 : value & 0x0fff;
    if (next === FAT12_BAD_CLUSTER || (next >= 0xff0 && next < FAT12_EOC)) {
      throw new DiskImageError("FAT12 chain contains a reserved or bad cluster.");
    }
    return next;
  }

  private assertValidCluster(cluster: number, name: string): void {
    if (cluster < 2 || cluster >= this.clusterCount + 2) {
      throw new DiskImageError(`FAT12 chain contains an invalid cluster in ${name}.`);
    }
  }

  private normalizeShortName(name: string): string {
    const normalized = name.trim().toUpperCase();
    if (
      normalized.length === 0 ||
      normalized.includes("/") ||
      normalized.includes("\\") ||
      normalized.includes(":")
    ) {
      throw new DiskImageError("Only root-directory 8.3 filenames are supported.");
    }
    return normalized;
  }

  private readAsciiName(offset: number, length: number): string {
    let result = "";
    for (let index = 0; index < length; index += 1) {
      const value = this.image[offset + index]!;
      if (value !== 0x20) {
        result += String.fromCharCode(value);
      }
    }
    return result;
  }

  private readUint16(bytes: Uint8Array, offset: number): number {
    return bytes[offset]! | (bytes[offset + 1]! << 8);
  }

  private readUint32(bytes: Uint8Array, offset: number): number {
    return (
      bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)
    ) >>> 0;
  }
}
