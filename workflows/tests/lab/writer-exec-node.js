// A real Node/fs/subprocess workload, not the semantic agent or provider.
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { dumpable } = require("/probe.node");
const fd = fs.openSync("body", "r+");
const before = fs.fstatSync(fd);
console.log(JSON.stringify({ stage: "payload", pid: process.pid, uid: process.getuid(),
  fileUid: before.uid, fd, dumpable: dumpable() }));
const gate = Buffer.alloc(1);
if (fs.readSync(0, gate) !== 1 || gate.toString() !== "G") process.exit(24);
fs.writeSync(fd, Buffer.from("inside!!"), 0, 8, 0);
fs.writeFileSync("created", "created!", { mode: 0o600, flag: "wx" });
const child = spawn("/probe", ["--resident"], { stdio: ["ignore", "inherit", "inherit"] });
child.on("error", error => { console.error(error); process.exit(25); });
console.log(JSON.stringify({ stage: "written", child: child.pid }));
// Remain live with libuv threads and a real native descendant until root drains.
setInterval(() => {}, 1000);
