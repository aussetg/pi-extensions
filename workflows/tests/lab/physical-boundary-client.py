"""Connect once to a disposable, deliberately permissive guest-only socket."""
import socket
import sys

with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as client:
    client.connect(sys.argv[1])
    assert client.recv(32).decode() == sys.argv[2]
print("peer refused" if sys.argv[2] == "refused" else "root admitted")
