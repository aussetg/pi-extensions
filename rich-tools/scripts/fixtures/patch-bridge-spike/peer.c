/* Test-only Linux probe. No patch execution, privileges, or persistent service. */
#define _GNU_SOURCE
#include <errno.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <unistd.h>

/* Explicit ABI instead of depending on JavaScript's ucred layout assumptions. */
int spike_peer(int fd, int *pid, unsigned int *uid, unsigned int *gid) {
  struct ucred peer;
  socklen_t size = sizeof(peer);
  if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &size) != 0)
    return errno;
  if (size != sizeof(peer)) return EINVAL;
  *pid = peer.pid;
  *uid = peer.uid;
  *gid = peer.gid;
  return 0;
}

/* A negative-test launcher: only adds a restriction, never gains privileges. */
#ifdef SPIKE_LAUNCHER
int main(int argc, char **argv) {
  if (argc < 2) return 2;
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return 3;
  execv(argv[1], argv + 1);
  return 4;
}
#endif
