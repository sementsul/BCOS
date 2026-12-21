import assert from "node:assert/strict";
import test from "node:test";
import { DiskImageError, Fat12DiskImage } from "../dist/disk-image.js";

const BYTES_PER_SECTOR = 512;
const SECTOR_COUNT = 2880;
const ROOT_OFFSET = 19 * BYTES_PER_SECTOR;
const DATA_OFFSET = 33 * BYTES_PER_SECTOR;

function setFat12Entry(image, cluster, value) {
  const fatOffset = BYTES_PER_SECTOR;
  const offset = fatOffset + cluster + Math.floor(cluster / 2);
  const pair = image[offset] | (image[offset + 1] << 8);
  const updated =
    cluster & 1
      ? (pair & 0x000f) | ((value & 0x0fff) << 4)
      : (pair & 0xf000) | (value & 0x0fff);
  image[offset] = updated & 0xff;
  image[offset + 1] = updated >>> 8;
}

function addRootFile(image, index, name, firstCluster, contents) {
  const offset = ROOT_OFFSET + index * 32;
  const [base, extension] = name.split(".");
  image.set(Buffer.from(base.padEnd(8, " "), "ascii"), offset);
  image.set(Buffer.from((extension ?? "").padEnd(3, " "), "ascii"), offset + 8);
  image[offset + 11] = 0x20;
  image[offset + 26] = firstCluster & 0xff;
  image[offset + 27] = firstCluster >>> 8;
  image[offset + 28] = contents.length & 0xff;
  image[offset + 29] = (contents.length >>> 8) & 0xff;
  image[offset + 30] = (contents.length >>> 16) & 0xff;
  image[offset + 31] = (contents.length >>> 24) & 0xff;

  if (contents.length > 0) {
    const dataOffset = DATA_OFFSET + (firstCluster - 2) * BYTES_PER_SECTOR;
    image.set(contents, dataOffset);
    setFat12Entry(image, firstCluster, 0x0fff);
  }
}

function makeBootFloppy() {
  const image = Buffer.alloc(SECTOR_COUNT * BYTES_PER_SECTOR);
  image[0] = 0xeb;
  image[510] = 0x55;
  image[511] = 0xaa;
  image.writeUInt16LE(BYTES_PER_SECTOR, 11);
  image[13] = 1;
  image.writeUInt16LE(1, 14);
  image[16] = 2;
  image.writeUInt16LE(224, 17);
  image.writeUInt16LE(SECTOR_COUNT, 19);
  image[21] = 0xf0;
  image.writeUInt16LE(9, 22);
  image.writeUInt16LE(18, 24);
  image.writeUInt16LE(2, 26);

  const files = [
    ["IO.SYS", 2, Buffer.from("io", "ascii")],
    ["MSDOS.SYS", 3, Buffer.from("msdos", "ascii")],
    ["COMMAND.COM", 4, Buffer.from("command", "ascii")],
  ];
  files.forEach(([name, cluster, contents], index) =>
    addRootFile(image, index, name, cluster, contents),
  );
  return image;
}

test("reads FAT12 root files without mutating the source image", () => {
  const source = makeBootFloppy();
  const original = Buffer.from(source);
  const disk = new Fat12DiskImage(source);

  assert.deepEqual([...disk.readFile("command.com")], [
    ...Buffer.from("command", "ascii"),
  ]);
  assert.deepEqual(disk.listRootDirectory().map((entry) => entry.name), [
    "IO.SYS",
    "MSDOS.SYS",
    "COMMAND.COM",
  ]);
  assert.deepEqual(source, original);
});

test("reports required DOS files without claiming boot execution support", () => {
  const disk = new Fat12DiskImage(makeBootFloppy());
  const diagnostics = disk.diagnoseDosBoot();

  assert.equal(diagnostics.hasSystemFiles, true);
  assert.deepEqual(diagnostics.missingSystemFiles, []);
  assert.match(diagnostics.note, /does not execute the boot sector/);
});

test("rejects images with invalid signatures, dimensions, and path traversal", () => {
  const invalidSignature = makeBootFloppy();
  invalidSignature[511] = 0;
  assert.throws(() => new Fat12DiskImage(invalidSignature), DiskImageError);

  const truncated = makeBootFloppy().subarray(0, 512);
  assert.throws(() => new Fat12DiskImage(truncated), /Image length/);

  const disk = new Fat12DiskImage(makeBootFloppy());
  assert.throws(() => disk.readFile("../COMMAND.COM"), /8.3 filenames/);
  assert.throws(() => disk.readSector(2880), /outside the disk image/);
});

test("trailing physical sectors are opt-in and remain outside the FAT volume", () => {
  const image = Buffer.concat([makeBootFloppy(), Buffer.alloc(BYTES_PER_SECTOR, 0x5a)]);
  assert.throws(() => new Fat12DiskImage(image), /Image length/);

  const disk = new Fat12DiskImage(image, { allowTrailingSectors: true });
  assert.equal(disk.totalSectors, SECTOR_COUNT);
  assert.equal(disk.physicalSectorCount, SECTOR_COUNT + 1);
  assert.equal(disk.readSector(SECTOR_COUNT)[0], 0x5a);
  assert.throws(() => disk.readSector(SECTOR_COUNT + 1), /outside the disk image/);
});

test("detects corrupt FAT chains rather than returning partial file contents", () => {
  const image = makeBootFloppy();
  setFat12Entry(image, 2, 2);
  const rootOffset = ROOT_OFFSET;
  image[rootOffset + 28] = 0x01;
  image[rootOffset + 29] = 0x04;
  const disk = new Fat12DiskImage(image);

  assert.throws(() => disk.readFile("IO.SYS"), /cluster loop/);
});

test("rejects directory sizes that exceed the image data area", () => {
  const image = makeBootFloppy();
  const entryOffset = ROOT_OFFSET;
  image.fill(0xff, entryOffset + 28, entryOffset + 32);
  const disk = new Fat12DiskImage(image);

  assert.throws(
    () => disk.readFile("IO.SYS"),
    /exceeds the FAT12 data area/,
  );
});
