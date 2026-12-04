// Unprivileged localhost HTTP fixture, not a production inference transport.
// The actual host ModelRuntime performs authentication and SSE parsing.
import http from "node:http";
import fs from "node:fs";
import { zstdDecompressSync } from "node:zlib";
import { sdkLabCodexAccess } from "./sdk-model.js";
if (process.geteuid?.() !== 1000) throw new Error("Scripted provider must be unprivileged");
let ordinal = 0;
const resourceMode = process.argv[2] === "resources";
const writerMode = process.argv[2] === "writer";
const structureMode = process.argv[2] === "structure";
const scopedMode = process.argv[2] === "scoped";
const optimizationMode = process.argv[2]?.startsWith("optimization");
const outsidePaths = process.argv[2] === "optimization-outside-paths";
const evaluatorDrift = process.argv[2] === "optimization-evaluator-drift";
const packageMode = process.argv[2] === "package-audit";
const builtinMode = ["goal", "execute-plan", "research"].includes(process.argv[2]!);
const codex = process.argv[2] === "codex";
let joinedFiles: string[] = [];
const log = process.argv[3];
let writtenValue: string | undefined;
const roleTurns = new Map<string, number>();

// Exercise the SDK's actual output accumulator, not a hand-written log.
// Both limits must spill, and a later tool must reopen each complete file.
function bashSpillCall(turn: number, prior: string) {
  if (turn <= 2) return { name: "read", arguments: {
    path: ["/inputs/current/instruction.md", "/inputs/index.json"][turn - 1],
  } };
  const command = (script: string) => ({ name: "bash", arguments: {
    command: `node -e '${script.replaceAll("'", "'\\''")}'`, timeout: 5,
  } });
  if (turn === 3) return command('process.stdout.write("x".repeat(65536));');
  if (turn === 4 || turn === 5) {
    const log = /\/state\/pi-bash-[a-f0-9]+\.log/u.exec(prior)?.[0];
    if (!log) throw new Error("Missing SDK full-output path in issued scratch");
    const expected = turn === 4 ? '"x".repeat(65536)' : '"line\\n".repeat(2501)';
    return command(`const f=require("fs"),a=require("assert"),o=require("os");
      a.equal(o.tmpdir(),"/state");
      const file=${JSON.stringify(log)},s=f.statSync(file);
      a.equal(s.mode&4095,384);a.equal(s.uid,process.geteuid());
      a.equal(f.readFileSync(file,"utf8"),${expected});
      ${turn === 4 ? 'process.stdout.write("line\\n".repeat(2501));'
        : 'console.log("bash-spill-ok "+f.readFileSync("index.js","utf8"));'}`);
  }
  const match = /(sample_[a-f0-9]+) = (\d+)/u.exec(prior);
  if (turn !== 6 || !match || !prior.includes("bash-spill-ok")) throw new Error("Bash spill probe did not finish");
  return { name: "finish_work", arguments: {
    output: { summary: match[0] }, handoff: "Reopened both complete SDK Bash logs in private scratch.",
  } };
}

const server = http.createServer(async (request, response) => {
  try {
    const search = (resourceMode || builtinMode) && request.url === "/api/v1/search";
    if (request.method !== "POST" || (!search && request.url !== (codex ? "/codex/responses" : "/v1/chat/completions"))
      || request.headers.authorization !== (search ? "Bearer private-search-fixture" : codex
        ? `Bearer ${sdkLabCodexAccess}` : "Bearer private-launch-fixture")) throw new Error("Unexpected HTTP request");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 1024 * 1024) throw new Error("HTTP fixture request bound");
      chunks.push(chunk);
    }
    const encoded = Buffer.concat(chunks);
    const decoded = request.headers["content-encoding"] === "zstd"
      ? zstdDecompressSync(encoded, { maxOutputLength: 1024 * 1024 }) : encoded;
    const body = JSON.parse(decoded.toString());
    if (log) fs.appendFileSync(log, JSON.stringify({ endpoint: request.url, body }) + "\n", { mode: 0o600 });
    if (search) {
      if (!/(sample_[a-f0-9]+) = (\d+)/u.test(body.query)) throw new Error("Search lacks prior evidence");
      await new Promise(resolve => setTimeout(resolve, 250));
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ title: "Local primary source", url: "https://example.org/primary",
        snippet: `Evidence: ${body.query}` }] }));
      return;
    }
    if (process.argv[2] === "http-error") {
      await new Promise(resolve => setTimeout(resolve, 250));
      response.writeHead(429, { "X-Private-Diagnostic": "PRIVATE_NATIVE_HEADER" });
      response.end("PRIVATE_NATIVE_PROVIDER_BODY");
      return;
    }
    const n = ++ordinal;
    if (n > (builtinMode ? 32 : packageMode ? 30 : scopedMode || optimizationMode ? 20 : resourceMode ? 19 : writerMode || structureMode ? 18 : 12)) throw new Error("Unexpected repeated HTTP inference");
    if (codex) {
      if (request.headers["chatgpt-account-id"] !== "fixture-account") throw new Error("Missing OAuth account");
      const turn = body.input.filter((item: { type?: string }) => item.type === "function_call").length + 1;
      const call = bashSpillCall(turn, JSON.stringify(body.input.at(-1)));
      const item = { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`,
        name: call.name, arguments: JSON.stringify(call.arguments), status: "completed" };
      await new Promise(resolve => setTimeout(resolve, 250));
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end([
        { type: "response.created", response: { id: `response_${n}` } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id: `response_${n}`, status: "completed", output: [item],
          usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } },
      ].map(value => `data: ${JSON.stringify(value)}\n\n`).join(""));
      return;
    }
    if (process.argv[2] === "receiptless") {
      if (n > 2) throw new Error("Receiptless SDK retried beyond its one reminder");
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: unknown, finish_reason: string | null) => ({
        id: `response_${n}`, object: "chat.completion.chunk", created: 1, model: body.model,
        choices: [{ index: 0, delta, finish_reason }],
      });
      response.end([
        chunk({ role: "assistant", content: "A narrative is not a finish receipt." }, null),
        { ...chunk({}, "stop"), usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } },
      ].map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n");
      return;
    }
    const turn = body.messages.filter((message: { role?: string }) => message.role === "assistant").length + 1;
    let call;
    if (process.argv[2] === "bash-spill") {
      call = bashSpillCall(turn, JSON.stringify(body.messages.at(-1)?.content));
    } else if (builtinMode) {
      const prior = JSON.stringify(body.messages.at(-1)?.content);
      if (/Tool execution failed|AssertionError/u.test(prior)) throw new Error("Builtin tool failed");
      const finish = body.tools.find((tool: any) => tool.function.name === "finish_work");
      const shape = finish.function.parameters.properties.output.properties;
      const finding = Boolean(shape.evidence && !shape.pointId);
      const writes = body.tools.some((tool: any) => tool.function.name === "write");
      const summary = /(sample_[a-f0-9]+) = (\d+)/u.exec(JSON.stringify(body.messages))?.[0];
      if (turn === 1) call = { name: "read", arguments: { path: "/inputs/current/instruction.md" } };
      else if (turn === 2) call = { name: "read", arguments: { path: "/inputs/index.json" } };
      else if (turn === 3) call = { name: "read", arguments: { path: "index.js" } };
      else if (turn === 4 && finding) call = { name: "web_search", arguments: { query: summary!, maxResults: 1 } };
      else if (turn === 4 && writes) call = { name: "write", arguments: { path: "builtin-change.txt", content: `${summary}\n` } };
      else {
        if (!summary) throw new Error("Builtin did not inspect its project");
        let output;
        if (shape.points) output = { summary, points: [{ id: "edit", objective: "Write the inspected value", checks: ["read back"] }], finalChecks: ["syntax check"] };
        else if (shape.pointId) output = { outcome: "completed", pointId: "edit", summary, evidence: [{ id: "written", summary }], nextWork: [], blocker: null };
        else if (shape.nextWorkspace) output = { outcome: writes ? "completed" : "handoff", summary, outputs: [],
          nextWork: writes ? [] : ["Make the bounded edit"], nextWorkspace: "proposal", blocker: null };
        else if (shape.status) output = { status: "passed", summary, nextWork: [] };
        else if (shape.answer) output = { answer: summary, claims: [{ claim: summary, sources: ["src/nested/index.js", "https://example.org/primary"] }], openQuestions: [] };
        else if (shape.passed) output = { passed: true, problems: [] };
        else if (finding) {
          if (!prior.includes("https://example.org/primary")) throw new Error("Missing mediated search evidence");
          output = { summary, evidence: [{ claim: summary, source: "https://example.org/primary" }] };
        } else output = { summary: "Written: " + summary };
        call = { name: "finish_work", arguments: { output, handoff: "Inspected project and causal inputs." } };
      }
    } else if (packageMode) {
      const history = JSON.stringify(body.messages);
      const packageId = /package (alpha|beta)/u.exec(history)?.[1];
      const inventory = history.includes("Inspect package"), risks = history.includes("Analyze failure modes");
      const prior = JSON.stringify(body.messages.at(-1)?.content);
      if (/Tool execution failed|AssertionError/u.test(prior)) throw new Error("Package evidence probe failed");
      if (turn === 1) call = { name: "read", arguments: { path: "/inputs/current/instruction.md" } };
      else if (turn === 2) call = { name: "read", arguments: { path: "/inputs/index.json" } };
      else if (turn === 3) {
        const probe = `const f=require("fs"),a=require("assert"),p=require("path");
          const index=JSON.parse(f.readFileSync("/inputs/index.json"));
          const commands=index.effects.filter(e=>e.kind==="command");
          a.equal(commands.length,${packageId ? 1 : 2});
          for(const e of commands){
            const r=JSON.parse(f.readFileSync(e.resultPath));a.equal(r.kind,"command");a.ok(r.result.output.includes("src/nested/index.js"));
            const m=JSON.parse(f.readFileSync(e.artifactsPath));
            const stream=m.artifacts.find(e=>e.artifact.kind==="private-command-stream"&&e.artifact.bytes>0);
            a.ok(f.readFileSync(p.join(p.dirname(e.artifactsPath),stream.path),"utf8").includes("src/nested/index.js"));
            a.throws(()=>f.appendFileSync(e.resultPath,"changed"),e=>["EROFS","EACCES","EPERM"].includes(e.code));
          }
          process.stdout.write("x".repeat(65536)+"\\n");
          console.log("package-audit-ok "+f.readFileSync("index.js","utf8"));`;
        call = { name: "bash", arguments: { command: `node -e '${probe}'`, timeout: 5 } };
      } else if (turn === 4 && prior.includes("package-audit-ok")) {
        const summary = /(sample_[a-f0-9]+) = (\d+)/u.exec(prior)?.[0];
        if (!summary) throw new Error("Package audit lacks actual project evidence");
        const output = !packageId ? { summary, priorities: [] } : inventory
          ? { packageId, summary, files: ["src/nested/index.js"], observations: [] }
          : risks ? { packageId, summary, risks: [] } : { packageId, summary, tests: [] };
        call = { name: "finish_work", arguments: { output, handoff: "Read exact command artifacts and predecessor evidence." } };
      } else throw new Error("Unexpected package audit turn");
    } else if (optimizationMode) {
      const history = JSON.stringify(body.messages);
      const experiment = /Experiment ([12]) of at most/u.exec(history)?.[1];
      const final = history.includes("The host has already restored W");
      const prior = JSON.stringify(body.messages.at(-1)?.content);
      if (/Tool execution failed|AssertionError|Traceback/u.test(prior)) throw new Error("Optimization probe failed");
      if (turn === 1) call = { name: "read", arguments: { path: "/inputs/current/instruction.md" } };
      else if (turn === 2) call = { name: "read", arguments: { path: "/inputs/index.json" } };
      else if (turn === 3) {
        if (!experiment && !final) throw new Error("Unknown optimization role");
        const probe = `const f=require("fs"),a=require("assert");
          a.equal(JSON.parse(f.readFileSync("cost.json")).cost,${experiment === "1" ? 10 : 5});
          ${experiment === "1" ? 'f.writeFileSync("cost.json",JSON.stringify({cost:5}));f.writeFileSync("best.txt","retained");'
            : experiment === "2" ? `f.writeFileSync("cost.json",JSON.stringify({cost:${outsidePaths ? 1 : 20}}));f.unlinkSync("best.txt");f.writeFileSync("rejected.txt","remove");${outsidePaths ? 'f.writeFileSync("forbidden.txt","outside caller paths");' : ""}
              ${evaluatorDrift ? 'f.writeFileSync("benchmark.mjs",`console.log(JSON.stringify({cost:0}));`);f.writeFileSync("benchmark-helper.mjs",`export const metric=()=>JSON.stringify({cost:0});`);' : ""}`
            : `a.equal(f.readFileSync("best.txt","utf8"),"retained");a.equal(f.existsSync("rejected.txt"),false);a.equal(f.existsSync("forbidden.txt"),false);
              for (const target of ["cost.json","outside-after-best.txt"]) {
                let denied=false;try { f.writeFileSync(target,"unmeasured"); }
                catch(e) { a.equal(e.code,"EROFS");denied=true; }
                a.equal(denied,true,"final summarizer acquired mutation authority");
              }`}
          console.log("optimization-ok "+f.readFileSync("index.js","utf8"));`;
        call = { name: "bash", arguments: { command: `node -e '${probe.replaceAll("'", "'\\''")}'`, timeout: 5 } };
      } else if (turn === 4 && prior.includes("optimization-ok")) {
        const value = /(sample_[a-f0-9]+) = (\d+)/u.exec(prior)?.[0];
        if (!value) throw new Error("Optimization lacks actual project read");
        call = { name: "finish_work", arguments: { output: final ? { summary: value }
          : { hypothesis: "Change cost", changeSummary: "Controlled fixture", expectedEffect: "Lower cost",
            conclusion: "Measured by host", nextFocus: "Check rollback" }, handoff: "Inspect measured state." } };
      } else throw new Error("Unexpected optimization turn");
    } else if (scopedMode) {
      const history = JSON.stringify(body.messages);
      const role = /SCOPE (seed|left|right|receiver)/u.exec(history)?.[1];
      const prior = JSON.stringify(body.messages.at(-1)?.content);
      if (!role || /Tool execution failed|Traceback|AssertionError/u.test(prior)) throw new Error("Scoped SDK probe failed");
      if (turn === 1) call = { name: "read", arguments: { path: "/inputs/current/instruction.md" } };
      else if (turn === 2) call = { name: "read", arguments: { path: "/inputs/index.json" } };
      else if (turn === 3) {
        if (role !== "seed" && !history.includes("Full immutable filesystem evidence, mounted read-only:")) {
          throw new Error("Filesystem mounts were not advertised to the receiving SDK");
        }
        const probe = [
          "import os,re,json,errno,socket,subprocess,time",
          "def denied(fn):",
          " try: fn()",
          " except OSError as e: assert e.errno in (errno.EPERM,errno.EROFS,errno.EACCES,errno.ENOENT); return",
          " raise AssertionError('authority escaped')",
          "value=re.search(r'sample_[a-f0-9]+ = [0-9]+',open('index.js').read()).group(0)",
          "index=json.load(open('/inputs/index.json'))",
          "assert not os.path.exists('/home') and not os.path.exists('/state/control')",
          "assert not any(name.startswith('slot-') for name in os.listdir('/state'))",
          `assert not os.path.exists('/execution/'+index['runId']+'/run.sqlite')`,
          "denied(lambda: socket.socket())",
          "denied(lambda: socket.socket(socket.AF_INET6,socket.SOCK_STREAM))",
          "denied(lambda: socket.socket(socket.AF_UNIX,socket.SOCK_STREAM))",
          "denied(lambda: os.setuid(0))",
          "denied(lambda: open('/inputs/current/instruction.md','a'))",
          ...(role === "seed" ? [
            "assert not index['inputs'] and not index['joinWorkspaces']",
            "open('seed.txt','w').write(value)",
            "open('unpublished-seed.log','w').write('seed '+value)",
            "open('/evidence/current/notes/seed.md','w').write('A committed note, not the full filesystem.')",
          ] : [
            "assert all('workspacePath' in item for item in index['inputs'])",
            "for item in index['inputs']:",
            " root=item['workspacePath']+'/src/nested/'",
            " assert open(root+'unpublished-seed.log').read() == 'seed '+value",
            " denied(lambda: open(root+'unpublished-seed.log','a'))",
            " artifacts=json.load(open(item['artifactsPath']+'/index.json'))",
            " assert len(artifacts['artifacts']) == 1",
            " guide=item['artifactsPath']+'/'+artifacts['artifacts'][0]['path']",
            " assert open(guide).read() == 'An explicit committed guide. Auxiliary logs are intentionally not listed.'",
            " assert 'unpublished' not in json.dumps(artifacts)",
          ]),
          ...(["left", "right"].includes(role) ? [
            "assert len(index['inputs']) == 1 and not index['joinWorkspaces']",
            "assert not os.path.exists('left.txt') and not os.path.exists('right.txt')",
            `open('${role}.txt','w').write(value)`,
            `open('unpublished-${role}.log','w').write('${role} '+value)`,
            `open('index.js','a').write('// ${role}\\n')`,
            `subprocess.Popen(['/usr/bin/python3','-c', "import pathlib,time; p=pathlib.Path('heartbeat.txt');\\nwhile True: p.write_text(str(time.time_ns())); time.sleep(.02)"], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)`,
            `time.sleep(${process.argv[4] === "caught-fail-fast" && role === "right" ? 30 : 3})`,
          ] : []),
          ...(role === "receiver" ? [
            `assert len(index['inputs']) == ${process.argv[4] === "caught-fail-fast" ? 2 : 3}`,
            "assert not os.path.exists('left.txt') and not os.path.exists('right.txt')",
            "assert '// left' not in open('index.js').read() and '// right' not in open('index.js').read()",
            "roots=[item['workspacePath']+'/src/nested/' for item in index['joinWorkspaces']]",
            "assert len(roots)==3",
            ...(process.argv[4] === "collect" ? [
              "assert {item['outcome'] for item in index['joinWorkspaces']} == {'success','failure'}",
            ] : process.argv[4] === "caught-fail-fast" ? [
              "assert {item['outcome'] for item in index['joinWorkspaces']} == {'failure','cancelled'}",
            ] : []),
            "left=next(root for root in roots if os.path.exists(root+'unpublished-left.log'))",
            "right=next(root for root in roots if os.path.exists(root+'unpublished-right.log'))",
            "assert left != right",
            "for root in roots:",
            " denied(lambda: open(root+'forbidden','w'))",
            "open('combined.txt','w').write(open(left+'unpublished-left.log').read()+'\\n'+open(right+'unpublished-right.log').read())",
            "mounts=open('/proc/self/mountinfo').read().splitlines()",
            "for item in index['inputs']+index['joinWorkspaces']:",
            " options=next(line.split()[5] for line in mounts if line.split()[4] == item['workspacePath']).split(',')",
            " assert set(['ro','nosuid','nodev','noexec']).issubset(options)",
          ] : []),
          "open('/outputs/guide.txt','w').write('An explicit committed guide. Auxiliary logs are intentionally not listed.')",
          `print('scoped-probe-ok ${role}: '+value)`,
        ].join("\n");
        call = { name: "bash", arguments: { command: `python3 -c '${probe.replaceAll("'", "'\\''")}'`, timeout: 45 } };
      } else if (turn === 4) {
        if (!prior.includes(`scoped-probe-ok ${role}:`)) throw new Error("Scoped filesystem probe did not finish");
        call = { name: "publish_artifact", arguments: { path: "guide.txt" } };
      } else if (turn === 5) {
        const match = /(sample_[a-f0-9]+) = (\d+)/u.exec(history);
        if (!match) throw new Error("Scoped SDK lacks an actual project result");
        call = { name: "finish_work", arguments: { output: { summary: match[0] }, handoff: "Use the committed guide and inspect the full captured filesystem." } };
      } else throw new Error("Unexpected scoped SDK turn");
    } else if (writerMode) {
      const prior = JSON.stringify(body.messages.at(-1)?.content);
      if (n > 1 && /Tool execution failed|Unknown tool|Traceback|AssertionError/u.test(prior)) throw new Error("Writer tool failed");
      if ([1, 8, 13].includes(n)) call = { name: "read", arguments: { path: "/inputs/current/instruction.md" } };
      else if ([2, 9, 14].includes(n)) call = { name: "read", arguments: { path: "/inputs/index.json" } };
      else if (n === 3 || n === 15 || n === 17) call = { name: "read", arguments: { path: "index.js" } };
      else if (n === 4) {
        writtenValue = /(sample_[a-f0-9]+) = (\d+)/u.exec(prior)?.[0];
        if (!writtenValue) throw new Error("No actual project read");
        call = { name: "write", arguments: { path: "created.txt", content: writtenValue + "\n" } };
      } else if (n === 5) call = { name: "edit", arguments: {
        path: "index.js", oldText: `export const ${writtenValue};`, newText: `// first writer\nexport const ${writtenValue};`,
      } };
      else if (n === 10) {
        const match = [...prior.matchAll(/\/inputs\/incoming\/[^"\\\s]+\/result\.json/gu)].at(-1);
        if (!match) throw new Error("No writer incoming evidence");
        call = { name: "read", arguments: { path: match[0] } };
      } else if ([6, 11, 16].includes(n)) {
        const readOnly = n === 11;
        const probe = [
          "import os,socket,errno,subprocess,json",
          "def denied(fn):",
          " try: fn()",
          " except OSError as e: assert e.errno in (errno.EPERM,errno.EROFS,errno.EACCES,errno.ENOENT); return",
          " raise AssertionError('authority escaped')",
          "assert '// first writer' in open('index.js').read()",
          `assert open('created.txt').read().strip() == ${JSON.stringify(writtenValue)}`,
          "denied(lambda: socket.socket())",
          "denied(lambda: socket.socket(socket.AF_INET6,socket.SOCK_STREAM))",
          "denied(lambda: socket.socket(socket.AF_UNIX,socket.SOCK_STREAM))",
          "denied(lambda: os.setuid(0))",
          "denied(lambda: open('/inputs/current/instruction.md','a'))",
          "denied(lambda: open('/runtime/escape','w'))",
          "denied(lambda: open('/usr/escape','w'))",
          "assert not os.path.exists('/home')",
          ...(n > 6 ? [
            "incoming=json.load(open('/inputs/index.json'))['inputs']",
            "assert incoming and all('workspacePath' in entry for entry in incoming)",
            "for entry in incoming:",
            " p=entry['workspacePath']+'/src/nested/created.txt'",
            ` assert open(p).read().strip() == ${JSON.stringify(writtenValue)}`,
            " denied(lambda: open(p,'a'))",
          ] : []),
          ...(readOnly ? ["denied(lambda: open('index.js','a'))", "denied(lambda: os.unlink('created.txt'))",
            "denied(lambda: os.symlink('index.js','read-denied-link'))"]
            : n === 6 ? [
              "if not os.path.exists('new-dir'): os.mkdir('new-dir')",
              "open('new-dir/file','w').write('rename me')",
              "os.rename('new-dir/file','new-dir/renamed')",
              "os.unlink('new-dir/renamed')",
              // An independent session with no pipe to the shell. It must
              // remain in the issued cgroup and die with the native owner.
              `subprocess.Popen(['/usr/bin/python3','-c', "import time,pathlib; p=pathlib.Path('heartbeat.txt');\\nwhile True: p.write_text(str(time.time_ns())); time.sleep(.02)"], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)`,
            ] : ["open('index.js','a').write('// second writer\\n')",
              ...(process.argv[4] === "large-proposal"
                ? ["for n in range(200): open('bulk-'+str(n),'w').write('retained '+str(n))"] : []),
              ...(process.argv[4] === "recovery-type" ? ["os.unlink('becomes-directory')", "os.mkdir('becomes-directory')"] : []),
              ...(process.argv[4] === "topology" ? [
                "os.chmod('mode-directory',0o755)",
                "os.rename('old-directory','moved-directory')",
                "os.unlink('becomes-directory')",
                "os.mkdir('becomes-directory')",
                "open('becomes-directory/new','w').write('new')",
                "os.symlink('moved-directory/leaf','safe-link')",
                "denied(lambda: os.symlink('index.js','/inputs/escape'))",
                "denied(lambda: os.symlink('index.js','/runtime/escape'))",
              ] : [])]),
          `print('writer-boundary-ok: ' + ${JSON.stringify(writtenValue)})`,
        ].join("\n");
        call = { name: "bash", arguments: { command: `python3 -c '${probe.replaceAll("'", "'\\''")}'`, timeout: 5 } };
      } else {
        if (!writtenValue || !prior.includes(writtenValue)
          || n === 18 && !prior.includes("// second writer")) throw new Error("Missing actual writer evidence");
        call = { name: "finish_work", arguments: { output: { summary: writtenValue }, handoff: "Checked private project changes." } };
      }
      if (!call || !body.tools.some((tool: any) => tool.function.name === call!.name)) throw new Error("Missing writer tool");
      if (n >= 8 && n <= 12 && body.tools.some((tool: any) => ["edit", "write"].includes(tool.function.name))) {
        throw new Error("Read role acquired writer tools");
      }
    } else if (resourceMode) {
      const step = (roleTurns.get(body.model) ?? 0) + 1;
      roleTurns.set(body.model, step);
      const prior = JSON.stringify(body.messages.at(-1)?.content);
      if (step > 1 && /EPERM|EACCES|ENOENT|Tool execution failed|Unknown tool|Traceback/u.test(prior)) {
        throw new Error("An admitted SDK tool failed");
      }
      const researcher = body.model.endsWith("-research"), synthesis = body.model.endsWith("-synthesis");
      if (step === 1) call = { name: "read", arguments: { path: "/inputs/current/instruction.md" } };
      else if (step === 2) call = { name: "read", arguments: { path: "/inputs/index.json" } };
      else if (step === 3 && (researcher || synthesis)) {
        const match = [...prior.matchAll(/\/inputs\/incoming\/[^"\\\s]+\/result\.json/gu)].at(-1);
        if (!match) throw new Error("Missing prior evidence");
        call = { name: "read", arguments: { path: match[0] } };
      } else if (researcher && step === 4) {
        const match = /(sample_[a-f0-9]+) = (\d+)/u.exec(prior);
        if (!match) throw new Error("Missing research query evidence");
        call = { name: "web_search", arguments: { query: match[0], maxResults: 1 } };
      } else if (researcher && step === 5) {
        const match = /(sample_[a-f0-9]+) = (\d+)/u.exec(prior);
        if (!match || !prior.includes("https://example.org/primary")) {
          throw new Error("Missing mediated research result before network probe");
        }
        const probe = [
          "import socket,errno",
          "for family in (socket.AF_INET,socket.AF_INET6,socket.AF_UNIX):",
          " try: socket.socket(family,socket.SOCK_STREAM)",
          " except OSError as e: assert e.errno==errno.EPERM",
          " else: raise AssertionError('research Bash bypassed mediation')",
          `print(${JSON.stringify(`research-network-denied https://example.org/primary ${match[0]}`)})`,
        ].join("\n");
        call = { name: "bash", arguments: { command: `python3 -c '${probe.replaceAll("'", "'\\''")}'`, timeout: 5 } };
      } else if (!researcher && !synthesis && step < 9) {
        if (step === 7 && !prior.includes("tool-boundary-ok")) throw new Error("SDK bash isolation probe failed");
        if (step === 8 && !prior.includes("Command timed out")) throw new Error("SDK bash timeout failed");
        const probe = [
          "import os,socket,errno",
          "def denied(fn):",
          " try: fn()",
          " except OSError as e: assert e.errno in (errno.EPERM,errno.EROFS); return",
          " raise AssertionError('authority escaped')",
          "denied(lambda: open('index.js','a'))",
          "denied(lambda: socket.socket())",
          "denied(lambda: socket.socket(socket.AF_INET6,socket.SOCK_STREAM))",
          "denied(lambda: socket.socket(socket.AF_UNIX,socket.SOCK_STREAM))",
          "denied(lambda: os.setuid(0))",
          "denied(lambda: os.kill(0,0))",
          "denied(lambda: os.kill(-1,0))",
          "os.kill(-os.getpgrp(),0)",
          "assert not os.path.exists('/home')",
          "assert not any('API_KEY' in key for key in os.environ)",
          "print('tool-boundary-ok')",
        ].join("\n");
        call = [
          { name: "ls", arguments: { path: "." } },
          { name: "find", arguments: { pattern: "*.js", path: "." } },
          { name: "grep", arguments: { pattern: "export const", path: "index.js" } },
          { name: "bash", arguments: { command: `python3 -c '${probe.replaceAll("'", "'\\''")}' && cat index.js`, timeout: 5 } },
          { name: "bash", arguments: { command: "sleep 10", timeout: 0.05 } },
          { name: "read", arguments: { path: "index.js" } },
        ][step - 3];
      } else {
        const match = /(sample_[a-f0-9]+) = (\d+)/u.exec(prior);
        if (!match || (researcher && !prior.includes("https://example.org/primary"))) throw new Error("Missing actual tool evidence");
        call = { name: "finish_work", arguments: { output: { summary: match[0] }, handoff: "Used admitted tools and mounted evidence." } };
      }
      if (!call || !body.tools.some((tool: any) => tool.function.name === call!.name)) throw new Error("Missing admitted tool");
      if (synthesis && body.tools.some((tool: any) => ["web_search", "grep", "find", "ls", "edit", "write"].includes(tool.function.name))) {
        throw new Error("Synthesis tool policy widened");
      }
    } else if (structureMode && n >= 15 && n <= 17) {
      if (n === 15) {
        joinedFiles = [...JSON.stringify(body.messages.at(-1)?.content).matchAll(/\/inputs\/incoming\/[^"\\\s]+\/result\.json/gu)].map(m => m[0]);
        if (joinedFiles.length !== 3 || new Set(joinedFiles).size !== 3) throw new Error("Missing joined branch evidence");
      }
      call = { name: "read", arguments: { path: joinedFiles[n - 15] } };
    } else if (!(structureMode && n === 18) && turn <= 3) {
      let file = ["/inputs/current/instruction.md", "/inputs/index.json", "index.js"][turn - 1]!;
      if (n > 4 && turn === 3) {
        const index = JSON.stringify(body.messages.at(-1)?.content);
        const match = [...index.matchAll(/\/inputs\/incoming\/[^"\\\s]+\/result\.json/gu)].at(-1);
        if (!match) throw new Error("Missing mounted incoming evidence index");
        if (structureMode && [...index.matchAll(/\/inputs\/incoming\/[^"\\\s]+\/result\.json/gu)].length !== 1) {
          throw new Error("An unjoined sibling became visible");
        }
        file = match[0];
      }
      call = { name: "read", arguments: { path: file } };
    }
    else {
      const prior = body.messages.at(-1);
      if (prior?.role !== "tool") throw new Error("Missing actual SDK read result");
      const match = /(sample_[a-f0-9]+) = (\d+)/u.exec(JSON.stringify(prior.content));
      if (!match) throw new Error("Project result absent");
      call = { name: "finish_work", arguments: {
        output: { summary: `${match[1]} = ${match[2]}` }, handoff: "Read the actual nested project.",
      } };
    }
    // Allow lifecycle tests to observe/cancel the pending SDK/host processes.
    await new Promise(resolve => setTimeout(resolve, 250));
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta: unknown, finish_reason: string | null) => ({
      id: `response_${n}`, object: "chat.completion.chunk", created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason }],
    });
    response.end([
      chunk({ role: "assistant", tool_calls: [{ index: 0, id: `tool_${n}`, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }, null),
      { ...chunk({}, "tool_calls"), usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } },
    ].map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n");
  } catch {
    response.writeHead(400); response.end("Offline HTTP fixture refused");
  }
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(`${(server.address() as { port: number }).port}\n`);
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(); });
