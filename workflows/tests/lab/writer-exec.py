"""Root-only lab exec/idmap experiments. No installed workflow execution."""

import array
import fcntl
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import shutil
import stat
import subprocess
import sys
import threading
import time
from typing import Any

root = Path(sys.argv[1])
assert os.geteuid() == 0 and re.fullmatch(
    r"/lab/remediation-r15-exec-[a-f0-9]{12}", str(root)
)
assert root.stat().st_uid == 0 and stat.S_IMODE(root.stat().st_mode) == 0o755
own_cg = Path("/sys/fs/cgroup") / Path("/proc/self/cgroup").read_text().strip().split(
    "::"
)[1].lstrip("/")
assert own_cg.name == "supervisor"
own_cg = own_cg.parent
assert own_cg.name == f"pi-r15-exec-{root.name[-12:]}.service"
assert not (own_cg / "cgroup.procs").read_text().strip()
assert {"memory", "pids"} <= set((own_cg / "cgroup.controllers").read_text().split())
(own_cg / "cgroup.subtree_control").write_text("+memory +pids")
assert {"memory", "pids"} <= set(
    (own_cg / "cgroup.subtree_control").read_text().split()
)
own_ns = {
    n: os.readlink(f"/proc/self/ns/{n}") for n in ["mnt", "pid", "net", "ipc", "user"]
}


def wait_for(test):
    end = time.monotonic() + 4
    while time.monotonic() < end:
        if test():
            return
        time.sleep(0.005)
    raise AssertionError("deadline")


def uids():
    found = []
    for p in Path("/proc").glob("[0-9]*/status"):
        try:
            if re.search(r"^Uid:\s+2000\s", p.read_text(), re.M):
                found.append(p.parent.name)
        except (FileNotFoundError, ProcessLookupError):
            pass
    return found


def info(p):
    s = p.stat()
    return {
        "uid": s.st_uid,
        "gid": s.st_gid,
        "mode": stat.S_IMODE(s.st_mode),
        "inode": s.st_ino,
        "device": s.st_dev,
        "sha256": hashlib.sha256(p.read_bytes()).hexdigest(),
    }


def outsider(uid, worker, bodyfd, base):
    script = """
import os,json,sys
pid,fd,base=sys.argv[1:]
paths={'raw':base+'/W/body','procRoot':f'/proc/{pid}/root/workspace/body','procFd':f'/proc/{pid}/fd/{fd}'}
result={}
for name,path in paths.items():
 try:
  f=os.open(path,os.O_RDWR); os.pwrite(f,b'outside!',0); os.close(f); result[name]=0
 except OSError as e:result[name]=e.errno
print(json.dumps({'uid':os.getuid(),'groups':os.getgroups(),'results':result}))
"""
    return json.loads(
        subprocess.check_output(
            [
                "setpriv",
                f"--reuid={uid}",
                f"--regid={uid}",
                "--clear-groups",
                "--bounding-set=-all",
                "--inh-caps=-all",
                "--ambient-caps=-all",
                "--no-new-privs",
                "/usr/bin/python3",
                "-I",
                "-c",
                script,
                str(worker),
                str(bodyfd),
                str(base),
            ],
            text=True,
        )
    )


def inspect(cg):
    result = {}
    for pid in (cg / "cgroup.procs").read_text().split():
        p = Path("/proc") / pid
        statuses = {t.name: (t / "status").read_text() for t in (p / "task").iterdir()}
        for status in statuses.values():
            for key in ["Uid", "Gid"]:
                assert re.search(rf"{key}:\s+2000\s+2000\s+2000\s+2000", status)
            assert re.search(r"Groups:\s*\n", status)
            for key in ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]:
                assert re.search(rf"{key}:\s+0000000000000000", status)
            assert re.search(r"NoNewPrivs:\s+1", status) and re.search(
                r"Seccomp:\s+2", status
            )
        namespaces = {n: os.readlink(p / "ns" / n) for n in own_ns}
        owner = None
        if namespaces["user"] != own_ns["user"]:
            fd = os.open(p / "ns/user", os.O_RDONLY)
            try:
                value = array.array("I", [0xFFFFFFFF])
                fcntl.ioctl(fd, 0xB704, value, True)  # NS_GET_OWNER_UID
                owner = value[0]
                assert owner == 0
            finally:
                os.close(fd)
        files = {}
        for f in (p / "fd").iterdir():
            s = f.stat()
            files[f.name] = {
                "target": os.readlink(f),
                "mode": s.st_mode,
                "device": s.st_dev,
                "inode": s.st_ino,
                "info": (p / "fdinfo" / f.name).read_text(),
            }
            assert not stat.S_ISSOCK(s.st_mode), files[f.name]
        result[pid] = {
            "tasks": statuses,
            "namespaces": namespaces,
            "namespaceOwner": owner,
            "fds": files,
            "mounts": (p / "mountinfo").read_text(),
            "uidMap": (p / "uid_map").read_text(),
            "gidMap": (p / "gid_map").read_text(),
        }
    return result


assert not uids(), "UID 2000 already occupied"
results = {}
cases = [
    "plain",
    "isolated",
    "no-idmap",
    "node-freeze",
    "node-owner-death",
    "node-preexec-death",
]
for case in cases:
    base = root / case
    base.mkdir(mode=0o700)
    subprocess.check_call(["btrfs", "subvolume", "create", str(base / "W")])
    os.chown(base / "W", 1000, 1000)
    (base / "W").chmod(0o700)
    body = base / "W/body"
    body.write_bytes(b"original")
    os.chown(body, 1000, 1000)
    body.chmod(0o600)
    view = base / "view"
    view.mkdir(mode=0o755)
    for name in ["workspace", "proc", "usr", "dev"]:
        (view / name).mkdir(mode=0o755)
    (view / "dev/null").touch()
    for name, dest in [("lib", "usr/lib"), ("lib64", "usr/lib"), ("bin", "usr/bin")]:
        (view / name).symlink_to(dest)
    for source, dest in [
        ("writer-exec", "probe"),
        ("writer-exec-addon.node", "probe.node"),
        ("writer-exec-node.js", "payload.js"),
    ]:
        shutil.copyfile(root / source, view / dest)
        (view / dest).chmod(0o755 if dest == "probe" else 0o644)
    cg = own_cg / f"pi-r15-{root.name[-12:]}-{case}"
    cg.mkdir(mode=0o755)
    cgfd = os.open(cg, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    evfd = os.open(cg / "cgroup.events", os.O_RDONLY | os.O_CLOEXEC)

    def events():
        return dict(
            line.split() for line in os.pread(evfd, 256, 0).decode().splitlines()
        )

    def kill_group():
        fd = os.open("cgroup.kill", os.O_WRONLY, dir_fd=cgfd)
        try:
            os.write(fd, b"1")
        finally:
            os.close(fd)

    argv = [str(root / "writer-exec"), str(base), str(cg), case]
    e: dict[str, Any] = {
        "productionAdmission": False,
        "case": case,
        "bodyBefore": info(body),
        "cgroup": str(cg),
        "cgroupInode": os.fstat(cgfd).st_ino,
        "initialEvents": events(),
        "driverNamespaces": own_ns,
        "argv": argv,
    }
    proc = subprocess.Popen(
        argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE
    )
    stdin, stdout, stderr = proc.stdin, proc.stdout, proc.stderr
    assert stdin and stdout and stderr
    lines = []
    q: queue.Queue[dict[str, Any]] = queue.Queue()

    def collect():
        assert stdout is not None
        for line in stdout:
            text = line.decode().strip()
            lines.append(text)
            q.put(json.loads(text))

    reader = threading.Thread(target=collect, daemon=True)
    reader.start()
    pending = {}

    def stage(name):
        # Parent and descendant share diagnostic stdout, not an ordered protocol.
        # Do not discard a resident report received before its parent's "written".
        if name in pending:
            return pending.pop(name)
        end = time.monotonic() + 4
        while time.monotonic() < end:
            try:
                record = q.get(timeout=0.05)
                if record["stage"] == name:
                    return record
                assert record["stage"] not in pending and len(pending) < 16
                pending[record["stage"]] = record
            except queue.Empty:
                if proc.poll() is not None:
                    break
        raise AssertionError((name, lines))

    def command(c):
        assert stdin is not None
        stdin.write(c.encode())
        stdin.flush()

    try:
        e["birth"] = stage("birth")
        worker = e["birth"]["worker"]
        if case == "no-idmap":
            wait_for(lambda: events()["populated"] == "0")
            command("D")
            e["drain"] = stage("drained")
            assert e["drain"] == {"stage": "drained", "code": 1, "status": 111}
            assert body.read_bytes() == b"original"
        else:
            assert stage("pre-exec")["dumpable"] == 0
            e["preExec"] = inspect(cg)
            assert set(e["preExec"]) == {str(worker)}
            assert set(e["preExec"][str(worker)]["fds"]) == {"0", "1", "2"}
            for n in ["mnt", "pid", "net", "ipc"]:
                assert e["preExec"][str(worker)]["namespaces"][n] != own_ns[n]
            assert (
                e["preExec"][str(worker)]["namespaces"]["user"] == own_ns["user"]
            ) == (case == "plain")
            e["beforeExecOutsider"] = outsider(2000, worker, 3, base)
            assert e["beforeExecOutsider"]["results"]["procRoot"] == 13
            if case == "node-preexec-death":
                proc.kill()
            else:
                command("E")
                e["payload"] = stage("payload")
                assert e["payload"]["dumpable"] == 1
                assert e["payload"]["uid"] == e["payload"]["fileUid"] == 2000
                e["postExec"] = inspect(cg)
                actual_fd = e["postExec"][str(worker)]["fds"][str(e["payload"]["fd"])]
                assert all(
                    actual_fd[k] == e["bodyBefore"][k] for k in ["device", "inode"]
                )
                e["outsiders"] = [
                    outsider(uid, worker, e["payload"]["fd"], base)
                    for uid in [1000, 2000]
                ]
                assert e["outsiders"][0]["results"] == {
                    "raw": 13,
                    "procRoot": 13,
                    "procFd": 13,
                }
                expected = (
                    {"raw": 13, "procRoot": 0, "procFd": 0}
                    if case == "plain"
                    else {"raw": 13, "procRoot": 13, "procFd": 13}
                )
                assert e["outsiders"][1]["results"] == expected
                assert body.read_bytes() == (
                    b"outside!" if case == "plain" else b"original"
                )
                command("G")
                e["written"] = stage("written")
                if case.startswith("node"):
                    e["resident"] = stage("resident")
                    wait_for(lambda: (base / "W/child-counter").stat().st_size == 8)
                e["working"] = inspect(cg)
                assert len(e["working"]) == (2 if case.startswith("node") else 1)
                if case == "node-owner-death":
                    proc.kill()
                else:
                    command("F")
                    stage("frozen")
                    e["frozenEvents"] = events()
                    assert e["frozenEvents"] == {"frozen": "1", "populated": "1"}
                    e["samples"] = []
                    target = (
                        base / "W/child-counter" if case.startswith("node") else body
                    )
                    for _ in range(25):
                        e["samples"].append(target.read_bytes().hex())
                        time.sleep(0.01)
                    assert len(set(e["samples"])) == 1
                    command("D")
                    e["drain"] = stage("drained")
                    assert e["drain"] == {"stage": "drained", "code": 2, "status": 9}
        wait_for(lambda: events()["populated"] == "0")
        e["finalEvents"] = events()
        e["ownerExit"] = proc.wait(timeout=4)
        assert e["ownerExit"] == (-9 if case.endswith("death") else 0)
        e["bodyAfter"] = info(body)
        assert all(
            e["bodyBefore"][k] == e["bodyAfter"][k]
            for k in ["uid", "gid", "mode", "inode", "device"]
        )
        if case not in ["no-idmap", "node-preexec-death"]:
            assert body.read_bytes() == b"inside!!"
            e["created"] = info(base / "W/created")
            assert (
                e["created"]["uid"] == e["created"]["gid"] == 1000
                and e["created"]["mode"] == 0o600
            )
        wait_for(lambda: not uids())
        e["passed"] = True
    except BaseException as error:
        e["passed"] = False
        e["failure"] = repr(error)
    finally:
        try:
            kill_group()
            wait_for(lambda: events()["populated"] == "0")
            e["cleanupEvents"] = events()
        except BaseException as error:
            e["passed"] = False
            e["cleanupFailure"] = repr(error)
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=4)
        reader.join(4)
        e["stdout"] = lines
        e["stderr"] = stderr.read().decode(errors="replace")
        if case == "no-idmap":
            if "workspace cwd: Permission denied" not in e["stderr"]:
                e["passed"] = False
                e["negativeDiagnosticFailure"] = True
        for pipe in [stdin, stdout, stderr]:
            pipe.close()
        os.close(evfd)
        os.close(cgfd)
        try:
            cg.rmdir()
            e["emptyCgroupRemoved"] = True
        except OSError as error:
            e["passed"] = False
            e["removalFailure"] = repr(error)
        e["btrfs"] = subprocess.check_output(
            ["btrfs", "subvolume", "show", str(base / "W")], text=True
        )
        with (base / "result.json").open("x") as file:
            json.dump(e, file, indent=2, sort_keys=True)
            file.write("\n")
    results[case] = e["passed"]
    print(
        json.dumps(
            {
                "case": case,
                "passed": e["passed"],
                "failure": e.get("failure"),
                "stderr": e["stderr"],
            }
        ),
        flush=True,
    )
with (root / "results.json").open("x") as file:
    json.dump(results, file, indent=2)
assert all(results.values()), results
