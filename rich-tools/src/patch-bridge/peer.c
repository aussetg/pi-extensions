/* Linux admission observations only: not sandbox attestation. */
#define _GNU_SOURCE
#include <errno.h>
#include <sys/socket.h>

int patch_bridge_peer(int fd, int *pid, unsigned int *uid, unsigned int *gid) {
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
