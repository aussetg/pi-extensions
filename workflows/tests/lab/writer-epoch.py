"""Root driver for the isolated closed-view writer experiment; no workflow execution."""

import json
import os
import pathlib
import queue
import re
import signal
import stat
import struct
import subprocess
import sys
import threading
import time

root = pathlib.Path(sys.argv[1])
assert os.geteuid() == 0 and re.fullmatch(
    r"/lab/remediation-r14-writers-[a-f0-9]{12}", str(root)
)
assert root.stat().st_uid == 0 and stat.S_IMODE(root.stat().st_mode) == 0o755
parent = pathlib.Path("/sys/fs/cgroup") / pathlib.Path(
    pathlib.Path("/proc/self/cgroup").read_text().strip().removeprefix("0::")
).relative_to("/")
assert parent != pathlib.Path("/sys/fs/cgroup")


def run(*args):
    return subprocess.check_output(args, text=True, stderr=subprocess.STDOUT)


def save(p, value):
    with p.open("x") as f:
        json.dump(value, f, indent=2, sort_keys=True)
        f.write("\n")


def resident_uids():
    found = {}
    for p in pathlib.Path("/proc").iterdir():
        if not p.name.isdigit():
            continue
        try:
            uid = re.search(r"^Uid:\s+(\d+)", (p / "status").read_text(), re.M)
            if uid and uid[1] == "2000":
                found[p.name] = 2000
        except (FileNotFoundError, ProcessLookupError):
            pass
    return found


def wait_for(predicate, seconds=4):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = predicate()
        if value:
            return value
        time.sleep(0.005)
    raise AssertionError("condition deadline")


def outsider(uid, base, pid):
    # No inherited descriptors except pipe stdio; no supplementary groups or
    # capabilities. Saved numeric PID is an observation target, not authority.
    code = """
import json,os,sys
base,pid=sys.argv[1:]
out={}
for name,p in [('raw',base+'/W/body'),('procRoot','/proc/'+pid+'/root/workspace/body'),
               ('procFd','/proc/'+pid+'/fd/3')]:
 try:
  fd=os.open(p,os.O_RDWR);os.pwrite(fd,b'outside!',0);os.close(fd);out[name]=0
 except OSError as e:out[name]=e.errno
print(json.dumps({'uid':os.getuid(),'groups':os.getgroups(),'results':out}))
"""
    return json.loads(
        run(
            "setpriv",
            f"--reuid={uid}",
            f"--regid={uid}",
            "--clear-groups",
            "--bounding-set=-all",
            "--inh-caps=-all",
            "--ambient-caps=-all",
            "--no-new-privs",
            "python3",
            "-I",
            "-c",
            code,
            str(base),
            str(pid),
        )
    )


assert not resident_uids(), "UID 2000 is already in use; no adoption"
results = {}
for case in [
    "freeze-drain",
    "term-ignored",
    "worker-death",
    "owner-eof",
    "owner-death",
    "birth-death",
]:
    base = root / case
    base.mkdir(mode=0o700)
    run("btrfs", "subvolume", "create", str(base / "W"))
    os.chown(base / "W", 2000, 2000)
    os.chmod(base / "W", 0o700)
    body = base / "W/body"
    body.write_bytes(b"\0" * 32)
    os.chown(body, 2000, 2000)
    os.chmod(body, 0o600)
    (base / "view").mkdir(mode=0o700)
    (base / "view/workspace").mkdir(mode=0o700)
    (base / "view/proc").mkdir(mode=0o755)
    cg = parent / f"pi-r14-{root.name[-12:]}-{case}"
    cg.mkdir(mode=0o755)
    events_fd = os.open(cg / "cgroup.events", os.O_RDONLY | os.O_CLOEXEC)
    cg_fd = os.open(cg, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)

    def events():
        return dict(
            line.split() for line in os.pread(events_fd, 256, 0).decode().splitlines()
        )

    argv = [str(root / "writer-epoch"), str(base), str(cg), case]
    evidence = {
        "productionAdmission": False,
        "case": case,
        "cgroup": str(cg),
        "cgroupInode": os.fstat(cg_fd).st_ino,
        "initialEvents": events(),
        "btrfs": run("btrfs", "subvolume", "show", str(base / "W")),
        "argv": argv,
    }
    process = subprocess.Popen(
        argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE
    )
    stdin, stdout, stderr = process.stdin, process.stdout, process.stderr
    assert stdin is not None and stdout is not None and stderr is not None
    lines, output = queue.Queue(), []

    def collect():
        assert stdout is not None
        for line in stdout:
            text = line.decode(errors="replace").rstrip()
            output.append(text)
            lines.put(json.loads(text))
        lines.put(None)

    reader = threading.Thread(target=collect)
    reader.start()

    def stage(name):
        while True:
            item = lines.get(timeout=5)
            assert item is not None, (name, output)
            if item["stage"] == name:
                return item

    def command(c, name):
        assert stdin is not None
        stdin.write(c.encode())
        stdin.flush()
        return stage(name)

    try:
        birth = stage("birth")
        evidence["birth"] = birth
        assert birth["owner"] == process.pid and birth["worker"] > 1
        if case == "birth-death":
            process.kill()  # Our own unreaped child, not a reconstructed PID.
        else:
            command("G", "ready")
            pids = (cg / "cgroup.procs").read_text().split()
            assert len(pids) == 2 and str(birth["worker"]) in pids
            residents = {}
            for pid in pids:
                p = pathlib.Path("/proc") / pid
                status = (p / "status").read_text()
                assert re.search(r"Uid:\s+2000\s+2000\s+2000\s+2000", status)
                assert re.search(r"Gid:\s+2000\s+2000\s+2000\s+2000", status)
                assert re.search(r"Groups:\s*\n", status)
                for mask in ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]:
                    assert re.search(rf"{mask}:\s+0000000000000000", status)
                assert re.search(r"NoNewPrivs:\s+1", status)
                assert re.search(r"Seccomp:\s+2", status)
                fds = {}
                for fd in (p / "fd").iterdir():
                    s = fd.stat()
                    fds[fd.name] = dict(
                        target=os.readlink(fd),
                        mode=s.st_mode,
                        inode=s.st_ino,
                        device=s.st_dev,
                    )
                assert set(fds) == {"0", "1", "2", "3"}
                assert all(stat.S_ISFIFO(fds[str(n)]["mode"]) for n in range(3))
                assert (fds["3"]["device"], fds["3"]["inode"]) == (
                    body.stat().st_dev,
                    body.stat().st_ino,
                )
                residents[pid] = dict(
                    status=status,
                    fds=fds,
                    cgroup=(p / "cgroup").read_text(),
                    mounts=(p / "mountinfo").read_text(),
                    namespaces={
                        n: os.readlink(p / "ns" / n)
                        for n in ["mnt", "pid", "net", "ipc"]
                    },
                )
            evidence["residents"] = residents
            assert set(resident_uids()) == set(pids)
            for ns in ["mnt", "pid", "net", "ipc"]:
                assert len({r["namespaces"][ns] for r in residents.values()}) == 1
                assert next(iter(residents.values()))["namespaces"][ns] != os.readlink(
                    pathlib.Path("/proc/self/ns") / ns
                )
            evidence["outsiders"] = [
                outsider(uid, base, birth["worker"]) for uid in [1000, 2000]
            ]
            assert all(
                set(v["results"].values()) == {13} and v["groups"] == []
                for v in evidence["outsiders"]
            )
            actors = [
                json.loads(line)
                for line in output
                if json.loads(line)["stage"] == "actor"
            ]
            assert {a["pid"] for a in actors} == {1, 2}
            for a in actors:
                assert a["fds"] == 4 and a["migration"] == 2
                assert all(
                    a[k] == 1
                    for k in [
                        "socket",
                        "socketpair",
                        "unshare",
                        "clone3",
                        "dumpable",
                        "handle",
                        "ptrace",
                        "ring",
                        "sendmsg",
                        "pidfdGetfd",
                    ]
                )
            initial = body.read_bytes()
            wait_for(lambda: body.read_bytes() != initial)
            if case == "term-ignored":
                command("T", "term-sent")
                after_term = body.read_bytes()
                wait_for(lambda: body.read_bytes() != after_term)
                evidence["termDidNotStopWrites"] = True
            if case in ["freeze-drain", "term-ignored"]:
                command("F", "frozen")
                assert events()["frozen"] == "1" and events()["populated"] == "1"
                evidence["frozenEvents"] = events()
                evidence["frozenPids"] = (cg / "cgroup.procs").read_text().split()
                assert set(evidence["frozenPids"]) == set(pids)
                frozen = body.read_bytes()
                samples = []
                for _ in range(25):
                    samples.append(body.read_bytes().hex())
                    assert body.read_bytes() == frozen and events()["frozen"] == "1"
                    time.sleep(0.01)
                evidence["frozenSamples"] = samples
                evidence["counters"] = struct.unpack("<4Q", frozen)
                assert all(n > 0 for n in evidence["counters"])
                command("D", "drained")  # Kill while still frozen.
            elif case == "worker-death":
                command("W", "worker-kill-sent")
                wait_for(lambda: events()["populated"] == "0")
                command("D", "drained")
            elif case == "owner-eof":
                stdin.close()
                stage("drained")
            elif case == "owner-death":
                process.kill()
        wait_for(lambda: events()["populated"] == "0")
        assert (cg / "cgroup.procs").read_text() == ""
        evidence["finalEvents"] = events()
        evidence["ownerExit"] = process.wait(timeout=5)
        assert evidence["ownerExit"] == (
            -signal.SIGKILL if case in ["owner-death", "birth-death"] else 0
        )
        last = body.read_bytes()
        time.sleep(0.05)
        assert body.read_bytes() == last
        if case == "birth-death":
            assert last == b"\0" * 32
        wait_for(lambda: not resident_uids())
        evidence["passed"] = True
    except BaseException as error:
        evidence["passed"] = False
        evidence["failure"] = repr(error)
    finally:
        # Emergency cleanup is independent evidence, never a capture receipt.
        try:
            fd = os.open("cgroup.kill", os.O_WRONLY, dir_fd=cg_fd)
            os.write(fd, b"1")
            os.close(fd)
            wait_for(lambda: events()["populated"] == "0")
            evidence["cleanupEvents"] = events()
        except BaseException as error:
            evidence["cleanupFailure"] = repr(error)
            evidence["passed"] = False
        if process.poll() is None:
            process.kill()
        process.wait(timeout=5)
        reader.join(timeout=5)
        evidence["stdout"] = output
        evidence["stderr"] = stderr.read().decode(errors="replace")
        expected_stderr = (
            "parent already exited before release\n" if case == "birth-death" else ""
        )
        if evidence["stderr"] != expected_stderr:
            evidence["passed"] = False
            evidence["stderrFailure"] = {
                "expected": expected_stderr,
                "actual": evidence["stderr"],
            }
        for pipe in [stdin, stdout, stderr]:
            if not pipe.closed:
                pipe.close()
        os.close(events_fd)
        os.close(cg_fd)
        if evidence.get("cleanupEvents", {}).get("populated") == "0":
            try:
                cg.rmdir()
                evidence["emptyCgroupRemoved"] = True
            except OSError as error:
                evidence["cgroupRemovalFailure"] = repr(error)
                evidence["passed"] = False
        save(base / "result.json", evidence)
        results[case] = evidence["passed"]
        print(
            json.dumps(
                {
                    "case": case,
                    "passed": evidence["passed"],
                    "failure": evidence.get("failure"),
                    "stderrFailure": evidence.get("stderrFailure"),
                    "cleanupFailure": evidence.get("cleanupFailure"),
                    "cgroupRemovalFailure": evidence.get("cgroupRemovalFailure"),
                }
            ),
            flush=True,
        )
save(root / "results.json", results)
assert all(results.values()), results
