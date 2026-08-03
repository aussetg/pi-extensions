import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BTRFS_SEND_STREAM_PARSER_LIMITS,
  BtrfsSendStreamError,
  parseBtrfsNoDataSendBuffer,
  validateBtrfsNoDataSendParserReceipt,
  type BtrfsNoDataSendParserResult,
  type BtrfsSendStreamErrorCode,
  type BtrfsSendStreamParserLimits,
} from "../src/proposals/btrfs-send-stream.js";
import {
  createBtrfsNoDataSendRequest,
  type BtrfsNoDataSendBrokerResponse,
  type BtrfsNoDataSendRequest,
} from "../src/proposals/btrfs-send-request.js";
import {
  SEND_ATTRIBUTE as A,
  SEND_COMMAND as C,
  sendFixtureCommand,
  sendFixtureStream,
  sendFixtureText,
  sendFixtureTimespec,
  sendFixtureU64,
  sendFixtureUuid,
  type SendFixtureAttribute,
} from "./fixtures/btrfs-send-stream-fixtures.js";

const sourceObjectName = "obj_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const targetObjectName = "obj_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const sourceUuid = "11111111-1111-4111-8111-111111111111";
const targetUuid = "22222222-2222-4222-8222-222222222222";
const filesystemUuid = "33333333-3333-4333-8333-333333333333";
const metadataUuid = "44444444-4444-4444-8444-444444444444";
const zeroUuid = "00000000-0000-0000-0000-000000000000";

describe("bounded Btrfs no-data send parser", () => {
  it("parses canonical command evidence and binds a strict receipt", async () => {
    const stream = validStream();
    const result = await parse(stream);
    expect(result.evidence).toMatchObject({
      format: "pi-workflow-btrfs-send-stream-evidence",
      parser: "pi-workflow-btrfs-send-parser",
      rawStream: {
        bytes: stream.length,
        sha256: `sha256:${
          crypto.createHash("sha256").update(stream).digest("hex")
        }`,
      },
      root: {
        targetStorageName: targetObjectName,
        targetUuid,
        targetCreationTransaction: "200",
        sourceUuid,
        sourceCreationTransaction: "100",
      },
      resourceTotals: {
        commandCount: 9,
        streamRootReferenceCount: 1,
        uniqueSemanticPathCount: 4,
        symlinkTargetCount: 1,
      },
    });
    expect(result.evidence.semanticPaths).toEqual([
      "links/current",
      "o258-7-0",
      "src",
      "src/main.ts",
    ]);
    expect(result.evidence.symlinkTargets).toEqual([{
      linkPath: "links/current",
      target: "../src/main.ts",
      resolvedTarget: "src/main.ts",
    }]);
    expect(result.receipt).toMatchObject({
      format: "pi-workflow-btrfs-send-parser-receipt",
      parser: "pi-workflow-btrfs-send-parser",
      requestHash: request().requestHash,
      sourceObjectName,
      targetObjectName,
      protocolVersion: 1,
      forcedFlags: 9,
      rawStreamBytes: stream.length,
      commandCount: 9,
      semanticPathCount: 4,
      streamRootReferenceCount: 1,
    });
    expect(validateBtrfsNoDataSendParserReceipt(result.receipt, {
      request: request(),
      brokerResponse: brokerResponse(stream),
      evidence: result.evidence,
    })).toEqual(result.receipt);
    expect(await parse(stream)).toEqual(result);
  });

  it("rejects malformed framing, versions, sequence, and checksums", async () => {
    const valid = validStream();
    const badMagic = Buffer.from(valid);
    badMagic[0] ^= 0xff;
    await expectStreamError(parse(badMagic), "header");
    await expectStreamError(
      parse(sendFixtureStream([], { version: 2 })),
      "version",
    );
    await expectStreamError(parse(valid.subarray(0, 8)), "truncated");
    await expectStreamError(
      parse(valid.subarray(0, valid.length - 1)),
      "truncated",
    );
    await expectStreamError(parse(sendFixtureStream([
      rootCommand(),
      sendFixtureCommand(C.end),
    ], { trailing: Buffer.from([0]) })), "sequence");
    await expectStreamError(
      parse(sendFixtureStream([rootCommand()])),
      "sequence",
    );

    const command = pathCommand(C.mkdir, sendFixtureText("fixture"), [
      { id: A.ino, value: sendFixtureU64(257) },
    ]);
    command[command.length - 1] ^= 1;
    await expectStreamError(parse(sendFixtureStream([
      rootCommand(),
      command,
      sendFixtureCommand(C.end),
    ])), "checksum");
  });

  it("rejects unknown, duplicate, missing, extra, and malformed attributes", async () => {
    const commands: Array<{
      command: Buffer;
      code: BtrfsSendStreamErrorCode;
    }> = [
      {
        command: sendFixtureCommand(C.mkdir, [
          { id: 25, value: Buffer.alloc(0) },
          { id: A.path, value: sendFixtureText("fixture") },
          { id: A.ino, value: sendFixtureU64(257) },
        ]),
        code: "attribute",
      },
      {
        command: sendFixtureCommand(C.mkdir, [
          { id: A.path, value: sendFixtureText("fixture") },
          { id: A.path, value: sendFixtureText("again") },
          { id: A.ino, value: sendFixtureU64(257) },
        ]),
        code: "attribute",
      },
      {
        command: sendFixtureCommand(C.mkdir, [
          { id: A.path, value: sendFixtureText("fixture") },
        ]),
        code: "attribute",
      },
      {
        command: sendFixtureCommand(C.mkdir, [
          { id: A.path, value: sendFixtureText("fixture") },
          { id: A.ino, value: sendFixtureU64(257) },
          { id: A.mode, value: sendFixtureU64(0o755) },
        ]),
        code: "attribute",
      },
      {
        command: sendFixtureCommand(C.mkdir, [
          { id: A.path, value: sendFixtureText("fixture") },
          { id: A.ino, value: Buffer.alloc(7) },
        ]),
        code: "attribute",
      },
      {
        command: pathCommand(C.utimes, sendFixtureText("fixture"), [
          { id: A.atime, value: sendFixtureTimespec(1, 1_000_000_000) },
          { id: A.mtime, value: sendFixtureTimespec(2, 0) },
          { id: A.ctime, value: sendFixtureTimespec(3, 0) },
        ]),
        code: "attribute",
      },
    ];
    for (const fixture of commands) {
      await expectStreamError(parse(sendFixtureStream([
        rootCommand(),
        fixture.command,
        sendFixtureCommand(C.end),
      ])), fixture.code);
    }
  });

  it("rejects noncanonical paths but retains Git and unsafe symlink evidence", async () => {
    for (const rawPath of [
      sendFixtureText("/absolute"),
      sendFixtureText("trailing/"),
      sendFixtureText("double//slash"),
      sendFixtureText("."),
      sendFixtureText("a/./b"),
      sendFixtureText("a/../b"),
      Buffer.from([0x61, 0, 0x62]),
      sendFixtureText("a\\b"),
      Buffer.from([0xc3, 0x28]),
      sendFixtureText("a".repeat(256)),
      sendFixtureText("a/.pi-workflow-residue"),
    ]) {
      await expectStreamError(parse(sendFixtureStream([
        rootCommand(),
        pathCommand(C.mkdir, rawPath, [
          { id: A.ino, value: sendFixtureU64(257) },
        ]),
        sendFixtureCommand(C.end),
      ])), "path");
    }

    const stream = sendFixtureStream([
      rootCommand(),
      pathCommand(C.mkfile, sendFixtureText(".git/config"), [
        { id: A.ino, value: sendFixtureU64(257) },
      ]),
      pathCommand(C.symlink, sendFixtureText("link"), [
        { id: A.ino, value: sendFixtureU64(258) },
        { id: A.pathLink, value: sendFixtureText("../../escape") },
      ]),
      sendFixtureCommand(C.end),
    ]);
    const result = await parse(stream);
    expect(result.evidence.semanticPaths).toEqual([
      ".git/config",
      "link",
    ]);
    expect(result.evidence.symlinkTargets).toEqual([{
      linkPath: "link",
      target: "../../escape",
      resolvedTarget: null,
    }]);
  });

  it("requires complete special-object metadata and rejects WRITE payloads", async () => {
    const stream = sendFixtureStream([
      rootCommand(),
      pathCommand(C.mkfifo, sendFixtureText("fifo"), [
        { id: A.ino, value: sendFixtureU64(257) },
        { id: A.rdev, value: sendFixtureU64(0) },
        { id: A.mode, value: sendFixtureU64(0o644) },
      ]),
      pathCommand(C.mksock, sendFixtureText("socket"), [
        { id: A.ino, value: sendFixtureU64(258) },
        { id: A.rdev, value: sendFixtureU64(0) },
        { id: A.mode, value: sendFixtureU64(0o600) },
      ]),
      sendFixtureCommand(C.end),
    ]);
    expect((await parse(stream)).evidence.commands.map(command =>
      command.name)).toEqual([
      "snapshot",
      "mkfifo",
      "mksock",
      "end",
    ]);

    await expectStreamError(parse(sendFixtureStream([
      rootCommand(),
      pathCommand(C.mkfifo, sendFixtureText("fifo"), [
        { id: A.ino, value: sendFixtureU64(257) },
      ]),
      sendFixtureCommand(C.end),
    ])), "attribute");
    await expectStreamError(parse(sendFixtureStream([
      rootCommand(),
      pathCommand(C.write, sendFixtureText("fixture"), [
        { id: A.fileOffset, value: sendFixtureU64(0) },
        { id: A.data, value: Buffer.from("payload") },
      ]),
      sendFixtureCommand(C.end),
    ])), "payload");
  });

  it("enforces hard and invocation-tightened resource bounds", async () => {
    expect(BTRFS_SEND_STREAM_PARSER_LIMITS).toEqual({
      maximumStreamBytes: 256 * 1024 * 1024,
      maximumCommandBytes: 64 * 1024,
      maximumCommands: 100_000,
      maximumAttributes: 1_000_000,
      maximumAttributesPerCommand: 24,
      maximumAggregateAttributeBytes: 128 * 1024 * 1024,
      maximumPathBytes: 4_096,
      maximumPathComponentBytes: 255,
      maximumAggregatePathBytes: 64 * 1024 * 1024,
      maximumUniqueSemanticPaths: 100_000,
      maximumRetainedCommandEvidenceBytes: 64 * 1024 * 1024,
      maximumXattrNameBytes: 255,
      maximumSymlinkTargetBytes: 4_096,
    });
    await expectStreamError(
      parse(validStream(), {
        maximumStreamBytes: validStream().length - 1,
      }),
      "resource",
    );
    await expectStreamError(
      parse(validStream(), { maximumCommands: 2 }),
      "resource",
    );
    await expect(parseBtrfsNoDataSendBuffer(validStream(), {
      request: request(),
      brokerResponse: brokerResponse(validStream()),
      limits: {
        maximumCommands:
          BTRFS_SEND_STREAM_PARSER_LIMITS.maximumCommands + 1,
      },
    })).rejects.toThrow("maximumCommands is invalid");
  });

  it("binds exact root authority and rejects receipt tampering", async () => {
    for (const root of [
      rootCommand({ [A.path]: sendFixtureText(sourceObjectName) }),
      rootCommand({
        [A.uuid]: sendFixtureUuid(
          "77777777-7777-4777-8777-777777777777",
        ),
      }),
      rootCommand({
        [A.cloneUuid]: sendFixtureUuid(
          "88888888-8888-4888-8888-888888888888",
        ),
      }),
    ]) {
      await expectStreamError(parse(sendFixtureStream([
        root,
        sendFixtureCommand(C.end),
      ])), "root");
    }

    const stream = validStream();
    await expectStreamError(parseBtrfsNoDataSendBuffer(stream, {
      request: request(),
      brokerResponse: {
        ...brokerResponse(stream),
        bytes: String(stream.length - 1),
      },
    }), "root");
    const result = await parse(stream);
    expect(() => validateBtrfsNoDataSendParserReceipt({
      ...result.receipt,
      commandCount: result.receipt.commandCount + 1,
    }, {
      request: request(),
      brokerResponse: brokerResponse(stream),
      evidence: result.evidence,
    })).toThrow("evidence is invalid");
    expect(() => validateBtrfsNoDataSendParserReceipt({
      ...result.receipt,
      rawStreamSha256: `sha256:${"f".repeat(64)}`,
    }, {
      request: request(),
      brokerResponse: brokerResponse(stream),
    })).toThrow("receipt hash changed");
  });
});

function request(): BtrfsNoDataSendRequest {
  return createBtrfsNoDataSendRequest({
    transitionId: "transition_00000000000000000000000000000001",
    sourceObjectId: sourceObjectName,
    proposalObjectId: targetObjectName,
    sourceAuthority: {
      format: "pi-workflow-btrfs-physical-authority",
      filesystemUuid,
      metadataUuid,
      subvolumeUuid: sourceUuid,
      parentUuid: "55555555-5555-4555-8555-555555555555",
      receivedUuid: zeroUuid,
      readOnly: true,
    },
    proposalAuthority: {
      format: "pi-workflow-btrfs-physical-authority",
      filesystemUuid,
      metadataUuid,
      subvolumeUuid: targetUuid,
      parentUuid: "66666666-6666-4666-8666-666666666666",
      receivedUuid: zeroUuid,
      readOnly: true,
    },
    sourceReceiptHash: `sha256:${"1".repeat(64)}`,
    proposalReceiptHash: `sha256:${"2".repeat(64)}`,
    maximumStreamBytes: 64 * 1024,
    deadlineMilliseconds: 1_000,
  });
}

function brokerResponse(stream: Buffer): BtrfsNoDataSendBrokerResponse {
  return {
    ok: true,
    operation: "send-no-data",
    flags: 9,
    protocolVersion: 1,
    bytes: String(stream.length),
    sourceRootId: "256",
    targetRootId: "259",
  };
}

function rootCommand(
  replacements: Partial<Record<number, Buffer>> = {},
): Buffer {
  const values: Record<number, Buffer> = {
    [A.path]: sendFixtureText(targetObjectName),
    [A.uuid]: sendFixtureUuid(targetUuid),
    [A.ctransid]: sendFixtureU64(200),
    [A.cloneUuid]: sendFixtureUuid(sourceUuid),
    [A.cloneCtransid]: sendFixtureU64(100),
    ...replacements,
  };
  return sendFixtureCommand(C.snapshot, [
    { id: A.cloneCtransid, value: values[A.cloneCtransid]! },
    { id: A.path, value: values[A.path]! },
    { id: A.cloneUuid, value: values[A.cloneUuid]! },
    { id: A.uuid, value: values[A.uuid]! },
    { id: A.ctransid, value: values[A.ctransid]! },
  ]);
}

function pathCommand(
  id: number,
  rawPath: Buffer,
  extra: SendFixtureAttribute[] = [],
): Buffer {
  return sendFixtureCommand(id, [
    { id: A.path, value: rawPath },
    ...extra,
  ]);
}

function validStream(): Buffer {
  return sendFixtureStream([
    rootCommand(),
    pathCommand(C.mkdir, sendFixtureText("src"), [
      { id: A.ino, value: sendFixtureU64(257) },
    ]),
    pathCommand(C.mkfile, sendFixtureText("o258-7-0"), [
      { id: A.ino, value: sendFixtureU64(258) },
    ]),
    sendFixtureCommand(C.rename, [
      { id: A.pathTo, value: sendFixtureText("src/main.ts") },
      { id: A.path, value: sendFixtureText("o258-7-0") },
    ]),
    pathCommand(C.updateExtent, sendFixtureText("src/main.ts"), [
      { id: A.size, value: sendFixtureU64(128) },
      { id: A.fileOffset, value: sendFixtureU64(0) },
    ]),
    pathCommand(C.chmod, sendFixtureText("src/main.ts"), [
      { id: A.mode, value: sendFixtureU64(0o755) },
    ]),
    pathCommand(C.symlink, sendFixtureText("links/current"), [
      { id: A.ino, value: sendFixtureU64(259) },
      { id: A.pathLink, value: sendFixtureText("../src/main.ts") },
    ]),
    pathCommand(C.utimes, Buffer.alloc(0), [
      { id: A.ctime, value: sendFixtureTimespec(301, 3) },
      { id: A.atime, value: sendFixtureTimespec(101, 1) },
      { id: A.mtime, value: sendFixtureTimespec(201, 2) },
    ]),
    sendFixtureCommand(C.end),
  ]);
}

async function parse(
  stream: Buffer,
  limits?: Partial<BtrfsSendStreamParserLimits>,
): Promise<BtrfsNoDataSendParserResult> {
  return await parseBtrfsNoDataSendBuffer(stream, {
    request: request(),
    brokerResponse: brokerResponse(stream),
    limits,
  });
}

async function expectStreamError(
  promise: Promise<unknown>,
  code: BtrfsSendStreamErrorCode,
): Promise<void> {
  try {
    await promise;
    throw new Error("Expected Btrfs send stream parser failure");
  } catch (error) {
    expect(error).toBeInstanceOf(BtrfsSendStreamError);
    expect(error).toMatchObject({ code });
  }
}
