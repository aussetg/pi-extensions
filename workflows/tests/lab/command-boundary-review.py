"""Untrusted command program for the guest's actual systemd sandbox probes."""
import errno
import os
from pathlib import Path
import socket
import subprocess
import sys

sentinel = Path(sys.argv[1])
try:
    sentinel.read_bytes()
except OSError as error:
    assert error.errno in (errno.ENOENT, errno.EACCES)
else:
    raise AssertionError("Unrelated home data is visible")

for family in (socket.AF_UNIX, socket.AF_INET, socket.AF_INET6):
    try:
        socket.socket(family, socket.SOCK_STREAM)
    except OSError as error:
        assert error.errno in (errno.EPERM, errno.EACCES, errno.EAFNOSUPPORT)
    else:
        raise AssertionError(f"Socket family {family} is available")
try:
    socket.socketpair()
except OSError as error:
    assert error.errno in (errno.EPERM, errno.EACCES, errno.EAFNOSUPPORT)
else:
    raise AssertionError("Unix socketpair is available")

# Normal command execution, pipes and writable disposable HOME still work.
scratch = Path(os.environ["HOME"]) / "result"
scratch.write_text("project-only")
assert scratch.read_text() == "project-only"
assert subprocess.check_output(["/usr/bin/printf", "pipe-ok"]) == b"pipe-ok"
print("home denial, Unix/IPv4/IPv6 denial and ordinary command cases passed")
