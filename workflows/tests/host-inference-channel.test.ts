import { describe, expect, it } from "vitest";
import { HostInferenceChannel } from "../src/runtime/host-inference-channel.js";
import { frameHostRequest } from "../src/agents/host-inference-contract.js";

const grant = { kind: "inference" as const, bindingHash: `sha256:${"a".repeat(64)}`, lane: 1 };
const framed = (value: string) => frameHostRequest(Buffer.from(value), grant).toString();

function channel(source: string, signal?: AbortSignal) {
  // Real pipes/process exits; this tests the opaque relay, not native custody.
  return new HostInferenceChannel("/usr/bin/node", ["-e", source], {
    descriptors: [], env: { PATH: "/usr/bin" },
    // 30 inference reservations plus 20 research frames: 50 channel frames.
    limits: { requests: 30, timeoutMs: 120_000, estimatedCostStopUsd: 0.05 },
  }, signal);
}

describe("opaque host inference channel", () => {
  it("exchanges exact bounded bytes sequentially and closes its process", async () => {
    const host = channel(`process.stdout.write("ready\\n");
      process.stdin.on("data", data => process.stdout.write(data));`);
    try {
      for (const value of ['{"context":"first"}', '{"context":"second"}']) {
        expect((await host.request(Buffer.from(value), grant)).toString()).toBe(framed(value));
      }
    } finally { await host.close(); }
    await expect(host.request(Buffer.from("{}"), grant)).rejects.toThrow("closed");
  });

  it.each([
    `process.exit(1)`,
    `process.stdout.write("ready\\n"); process.stdin.once("data",()=>process.exit(1))`,
    `process.stdout.write("ready\\n"); process.stdin.once("data",()=>process.stdout.write("{}\\n{}\\n"))`,
    `process.stdout.write("ready\\n"); process.stdin.once("data",()=>process.stdout.write("x".repeat(8388610)))`,
    `process.stdout.write("ready\\n"); process.stdin.once("data",()=>process.stderr.write("secret token"))`,
  ])("fails closed on malformed output, early exit or diagnostics: %s", async source => {
    const host = channel(source);
    await expect(host.request(Buffer.from("{}"), grant)).rejects.toThrow();
    await expect(host.close()).rejects.toThrow();
  });

  it("cancels pending inference with the run, without forwarding late output", async () => {
    const controller = new AbortController();
    const host = channel(`process.stdout.write("ready\\n");
      process.stdin.on("data",()=>{});`, controller.signal);
    const request = host.request(Buffer.from("{}"), grant);
    const rejected = expect(request).rejects.toThrow("cancelled");
    controller.abort(); await rejected;
    await expect(host.close()).rejects.toThrow("cancelled");
  });

  it("serializes concurrent agents even before readiness and owns queued bytes", async () => {
    const host = channel(`setTimeout(()=>process.stdout.write("ready\\n"),50);
      process.stdin.on("data", data => process.stdout.write(data));`);
    const bytes = Buffer.from('{"agent":2}');
    const first = host.request(Buffer.from('{"agent":1}'), grant);
    const selected = { ...grant };
    const second = host.request(bytes, selected);
    bytes.fill(120);
    selected.bindingHash = `sha256:${"b".repeat(64)}`;
    expect((await first).toString()).toBe(framed('{"agent":1}'));
    expect((await second).toString()).toBe(framed('{"agent":2}'));
    await host.close();
  });

  it("cancels the run while an agent waits in the queue", async () => {
    const controller = new AbortController();
    const host = channel(`process.stdout.write("ready\\n"); process.stdin.resume();`, controller.signal);
    const first = expect(host.request(Buffer.from("{}"), grant)).rejects.toThrow("cancelled");
    const second = expect(host.request(Buffer.from("{}"), grant)).rejects.toThrow("cancelled");
    controller.abort();
    await Promise.all([first, second]);
    await expect(host.close()).rejects.toThrow("cancelled");
  });

  it("bounds the combined active and queued request count", async () => {
    const host = channel(`process.stdout.write("ready\\n"); process.stdin.resume();`);
    const requests = Array.from({ length: 50 }, () =>
      expect(host.request(Buffer.from("{}"), grant)).rejects.toThrow("request limit"));
    await expect(host.request(Buffer.from("{}"), grant)).rejects.toThrow("request limit");
    await Promise.all(requests);
    await expect(host.close()).rejects.toThrow("request limit");
  });

  it("closing with queued requests rejects them and drains the process", async () => {
    const host = channel(`process.stdout.write("ready\\n"); process.stdin.resume();`);
    const requests = Array.from({ length: 2 }, () =>
      expect(host.request(Buffer.from("{}"), grant)).rejects.toThrow("pending request"));
    await expect(host.close()).rejects.toThrow("pending request");
    await Promise.all(requests);
  });
});
