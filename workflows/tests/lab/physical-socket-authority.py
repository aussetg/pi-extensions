"""Guest-only counterexample through the complete physical broker socket.

No parser, peer credentials, cgroup lookup, capability check, worker dispatch
or rename syscall is mocked. The driver supplies a private bind-mount view of
the installed paths, not a replacement of the guest's installed release.
"""

import array
import errno
import json
import os
import pathlib
import re
import socket
import sys

mode, root_string = sys.argv[1:3]
assert os.uname().sysname == "Linux"
assert re.fullmatch(r"/lab/workspaces/remediation-r03-broker-[a-f0-9]{12}", root_string)
root = pathlib.Path(root_string)

if mode == "broker":
    assert os.geteuid() == 0
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    listener.bind("/run/pi-workflows/physical.sock")
    os.chown("/run/pi-workflows/physical.sock", 0, 1000)
    os.chmod("/run/pi-workflows/physical.sock", 0o660)
    listener.listen(16)
    os.dup2(listener.fileno(), 3, inheritable=True)
    os.set_inheritable(3, True)
    os.environ["LISTEN_PID"] = str(os.getpid())
    os.environ["LISTEN_FDS"] = "1"
    os.execv("/usr/lib/pi-workflows/launcher/workflow-physical-broker",
             ["workflow-physical-broker"])

assert mode == "client"
case = sys.argv[3]
assert case in ("plain-user", "fake-ordinary", "fake-proposal", "root-control")
assert os.geteuid() == (0 if case == "root-control" else 1000)
directory = root / case
victim = directory / "victim"
output = directory / "output"
direct_errno = None
if case != "root-control":
    try:
        os.rename(victim / "marker", victim / "renamed")
    except OSError as error:
        direct_errno = error.errno
    else:
        raise AssertionError("Unprivileged direct rename unexpectedly succeeded")
    assert direct_errno in (errno.EACCES, errno.EPERM)

record = {
    "productionAdmission": False,
    "case": case,
    "pid": os.getpid(),
    "uid": os.geteuid(),
    "gid": os.getegid(),
    "cgroup": pathlib.Path("/proc/self/cgroup").read_text(),
    "status": pathlib.Path("/proc/self/status").read_text(),
    "directRenameErrno": direct_errno,
}
# Only this fixed, bounded operation is available to the probe.
packet = b"exec-v1\0btrfs\0host-rename\0noreplace\0.\0marker\0renamed\0"
descriptors = [
    os.open("/dev/null", os.O_RDONLY),
    os.open(output / "worker.stdout", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600),
    os.open(output / "worker.stderr", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600),
    os.open(victim, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW),
]
try:
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as client:
        client.settimeout(5)
        client.connect(str(root / "socket" / "physical.sock"))
        try:
            client.sendmsg([packet], [(socket.SOL_SOCKET, socket.SCM_RIGHTS,
                                      array.array("i", descriptors))])
            record["response"] = client.recv(256).decode("ascii")
        except ConnectionResetError as error:
            # Admission runs before recvmsg. Rejection with an unread packet
            # can reset the seqpacket connection instead of delivering errno.
            record["response"] = None
            record["transportErrno"] = error.errno
finally:
    for descriptor in descriptors:
        os.close(descriptor)

record["markerExists"] = (victim / "marker").exists()
record["renamedExists"] = (victim / "renamed").exists()
(output / "client.json").write_text(json.dumps(record, indent=2) + "\n")
print(json.dumps(record, indent=2))
# A passing counterexample run confirms the current defect, not safe admission.
unsafe_or_root = case != "plain-user"
assert record["renamedExists"] == unsafe_or_root
assert record["markerExists"] != unsafe_or_root
if unsafe_or_root:
    assert record["response"] == "exit-v1 0\n"
else:
    assert record["response"] == "error-v1 1\n" or record.get("transportErrno") == errno.ECONNRESET
