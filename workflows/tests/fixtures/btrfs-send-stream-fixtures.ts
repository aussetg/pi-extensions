export const SEND_COMMAND = Object.freeze({
  subvol: 1,
  snapshot: 2,
  mkfile: 3,
  mkdir: 4,
  mknod: 5,
  mkfifo: 6,
  mksock: 7,
  symlink: 8,
  rename: 9,
  link: 10,
  unlink: 11,
  rmdir: 12,
  setXattr: 13,
  removeXattr: 14,
  write: 15,
  clone: 16,
  truncate: 17,
  chmod: 18,
  chown: 19,
  utimes: 20,
  end: 21,
  updateExtent: 22,
});

export const SEND_ATTRIBUTE = Object.freeze({
  uuid: 1,
  ctransid: 2,
  ino: 3,
  size: 4,
  mode: 5,
  uid: 6,
  gid: 7,
  rdev: 8,
  ctime: 9,
  mtime: 10,
  atime: 11,
  otime: 12,
  xattrName: 13,
  xattrData: 14,
  path: 15,
  pathTo: 16,
  pathLink: 17,
  fileOffset: 18,
  data: 19,
  cloneUuid: 20,
  cloneCtransid: 21,
  clonePath: 22,
  cloneOffset: 23,
  cloneLength: 24,
});

export interface SendFixtureAttribute {
  id: number;
  value: Buffer;
}

export function sendFixtureStream(
  commands: Buffer[],
  options: {
    magic?: Buffer;
    version?: number;
    trailing?: Buffer;
  } = {},
): Buffer {
  const magic = options.magic ?? Buffer.from("btrfs-stream\0", "ascii");
  const header = Buffer.alloc(17);
  magic.copy(header, 0, 0, Math.min(magic.length, 13));
  header.writeUInt32LE(options.version ?? 1, 13);
  return Buffer.concat([
    header,
    ...commands,
    options.trailing ?? Buffer.alloc(0),
  ]);
}

export function sendFixtureCommand(
  id: number,
  attributes: SendFixtureAttribute[] = [],
  options: {
    body?: Buffer;
    declaredBodyBytes?: number;
    crc?: number;
  } = {},
): Buffer {
  const body = options.body ?? Buffer.concat(
    attributes.map(sendFixtureTlv),
  );
  const command = Buffer.alloc(10 + body.length);
  command.writeUInt32LE(options.declaredBodyBytes ?? body.length, 0);
  command.writeUInt16LE(id, 4);
  body.copy(command, 10);
  command.writeUInt32LE(
    options.crc ?? sendFixtureCrc32c(command),
    6,
  );
  return command;
}

export function sendFixtureTlv(
  attribute: SendFixtureAttribute,
): Buffer {
  if (attribute.value.length > 0xffff) {
    throw new RangeError("Fixture TLV is too large");
  }
  const tlv = Buffer.alloc(4 + attribute.value.length);
  tlv.writeUInt16LE(attribute.id, 0);
  tlv.writeUInt16LE(attribute.value.length, 2);
  attribute.value.copy(tlv, 4);
  return tlv;
}

export function sendFixtureText(value: string): Buffer {
  return Buffer.from(value, "utf8");
}

export function sendFixtureU64(value: bigint | number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value), 0);
  return bytes;
}

export function sendFixtureTimespec(
  seconds: bigint | number,
  nanoseconds: number,
): Buffer {
  const bytes = Buffer.alloc(12);
  bytes.writeBigUInt64LE(BigInt(seconds), 0);
  bytes.writeUInt32LE(nanoseconds, 8);
  return bytes;
}

export function sendFixtureUuid(value: string): Buffer {
  const hex = value.replaceAll("-", "");
  if (!/^[a-f0-9]{32}$/u.test(hex)) {
    throw new TypeError("Fixture UUID is invalid");
  }
  return Buffer.from(hex, "hex");
}

/**
 * Independent bit-at-a-time CRC32C fixture encoder. Btrfs send v1 uses
 * initial value zero and no final inversion.
 */
export function sendFixtureCrc32c(input: Uint8Array): number {
  let crc = 0;
  for (let index = 0; index < input.byteLength; index += 1) {
    let value = (crc ^ input[index]!) >>> 0;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0
        ? (value >>> 1) ^ 0x82f6_3b78
        : value >>> 1;
    }
    crc = value >>> 0;
  }
  return crc;
}
