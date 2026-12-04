/* Private worker namespace and syscall profiles. Included by the native owner. */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#ifdef PI_SDK_WORKER
#include <linux/fs.h>
#endif
#include <linux/sched.h>
#include <linux/mount.h>
#include <linux/seccomp.h>
#include <poll.h>
#include <signal.h>
#include <sched.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static void fail(const char *s) { perror(s); exit(111); }
static void must(int r, const char *s) { if (r < 0) fail(s); }
static void write_all(int fd, const void *p, size_t n) {
  while (n) {
    ssize_t r = write(fd, p, n);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) fail("write");
    p = (const char *)p + r; n -= (size_t)r;
  }
}
static long milliseconds(void) {
  struct timespec t; must(clock_gettime(CLOCK_MONOTONIC, &t), "clock");
  return t.tv_sec * 1000L + t.tv_nsec / 1000000;
}
static void nap(void) { struct timespec t = { .tv_nsec = 2000000 }; nanosleep(&t, NULL); }
static void read_exact(int fd, void *p, size_t n) {
  long end = milliseconds() + 3000;
  while (n) {
    struct pollfd f = { .fd = fd, .events = POLLIN };
    if (milliseconds() >= end || poll(&f, 1, 20) < 0) fail("read deadline");
    if (!(f.revents & (POLLIN | POLLHUP))) continue;
    ssize_t r = read(fd, p, n);
    if (r <= 0) fail("read EOF");
    p = (char *)p + r; n -= (size_t)r;
  }
}
static int directory(const char *name, mode_t mode) {
  int fd = open(name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  must(fd, "directory");
  struct stat st; must(fstat(fd, &st), "directory stat");
  if (st.st_uid || st.st_gid || (st.st_mode & 07777) != mode) fail("directory custody");
  return fd;
}
static void cg_write(int cg, const char *name, const char *value) {
  int fd = openat(cg, name, O_WRONLY | O_NOFOLLOW | O_CLOEXEC);
  must(fd, name); write_all(fd, value, strlen(value)); must(close(fd), "close cgroup");
}
static void event_wait(int fd, const char *event) {
  long end = milliseconds() + 3000;
  for (;;) {
    char buf[256] = {0};
    ssize_t n = pread(fd, buf, sizeof(buf) - 1, 0);
    if (n <= 0) fail("cgroup events");
    if (strstr(buf, event)) return;
    if (milliseconds() >= end) fail("cgroup event deadline");
    nap();
  }
}

static void proc_write(pid_t pid, const char *name, const char *text) {
  char path[128]; snprintf(path, sizeof(path), "/proc/%d/%s", pid, name);
  int fd = open(path, O_WRONLY | O_CLOEXEC | O_NOFOLLOW);
  must(fd, name);
  if (write(fd, text, strlen(text)) != (ssize_t)strlen(text)) fail(name);
  must(close(fd), "proc close");
}
/* These PIDs identify our own unreaped, pipe-gated children, not imported
 * process numbers. Neither child may exit before its map/namespace is held. */
static int idmap_namespace(void) {
  int ready[2], gate[2]; must(pipe2(ready, O_CLOEXEC), "map ready");
  must(pipe2(gate, O_CLOEXEC), "map gate");
  pid_t pid = fork(); must(pid, "map fork");
  if (!pid) {
    close(ready[0]); close(gate[1]);
    must(unshare(CLONE_NEWUSER), "mapping namespace");
    write_all(ready[1], "M", 1);
    char c; read_exact(gate[0], &c, 1); _exit(c == 'G' ? 0 : 1);
  }
  close(ready[1]); close(gate[0]); char c; read_exact(ready[0], &c, 1);
  if (c != 'M') fail("mapping readiness");
  proc_write(pid, "setgroups", "deny");
  proc_write(pid, "uid_map", "1000 2000 1\n");
  proc_write(pid, "gid_map", "1000 2000 1\n");
  char path[128]; snprintf(path, sizeof(path), "/proc/%d/ns/user", pid);
  int ns = open(path, O_RDONLY | O_CLOEXEC); must(ns, "mapping ns fd");
  write_all(gate[1], "G", 1);
  int status; must(waitpid(pid, &status, 0), "map wait");
  if (status) fail("mapping child");
  close(ready[0]); close(gate[1]); return ns;
}
static void bind_readonly(const char *source, const char *target) {
  must(mount(source, target, NULL, MS_BIND, NULL), "runtime bind");
  must(mount(NULL, target, NULL, MS_BIND | MS_REMOUNT | MS_RDONLY | MS_NOSUID | MS_NODEV, NULL), "runtime readonly");
}

#define ALLOW(n) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_##n, 0, 1), \
                 BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
/* This is a bounded Node/SDK ABI, not a general command or tool policy. clone3
 * cannot be argument-filtered safely; ENOSYS permits libc's filtered clone
 * fallback. No sockets, descriptor transfer, namespace/credential changes,
 * ptrace, handle opens or asynchronous kernel I/O APIs are admitted. */
static void filter(void) {
  const unsigned clone_mask = CSIGNAL | CLONE_VM | CLONE_FS | CLONE_FILES |
    CLONE_SIGHAND | CLONE_THREAD | CLONE_SYSVSEM | CLONE_SETTLS |
    CLONE_PARENT_SETTID | CLONE_CHILD_SETTID | CLONE_CHILD_CLEARTID | CLONE_VFORK;
  struct sock_filter code[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone3, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone, 0, 7),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0]) + 4),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, ~clone_mask, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
#ifdef PI_SEMANTIC_WORKER
    /* SQLite working-state I/O and the control child's anonymous IPC pair.
     * Node IPC uses recvmsg even for messages without handles. socket/connect
     * remain denied: the only external endpoints are diagnostic stdio held by
     * the trusted owner, which never imports ancillary descriptors. Root
     * control, lease, runtime and cgroup fds are quarantined before exec. */
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socketpair, 0, 4),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    ALLOW(recvmsg), ALLOW(sendmsg), ALLOW(shutdown),
#ifdef PI_SDK_WORKER
    /* Node classifies inherited socketpair stdout/stderr through these two
     * observations. Refusing them silently turns process.stdout into a
     * black-hole stream. This grants no socket creation, connection or peer
     * credentials, and no descriptor outside stdout/stderr. */
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_getsockname, 0, 5),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 1, 2, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 2, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_getsockopt, 0, 11),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 1, 2, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 2, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SOL_SOCKET, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[2])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SO_TYPE, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
#endif
    /* rmdir is libuv's spelling of the already-admitted unlinkat(AT_REMOVEDIR). */
    ALLOW(mkdir), ALLOW(mkdirat), ALLOW(unlink), ALLOW(unlinkat), ALLOW(rmdir),
    ALLOW(rename), ALLOW(renameat), ALLOW(renameat2),
    ALLOW(chmod), ALLOW(fchmod), ALLOW(fchmodat), ALLOW(umask),
    ALLOW(statfs), ALLOW(fstatfs), ALLOW(faccessat),
#ifdef PI_SDK_WORKER
    /* Pi's detached bash tools create their own sessions and kill their
     * namespace-local process groups on timeout. Never allow kill(0), which
     * can address an inherited outer group, or broadcast kill(-1). Linux
     * interprets pid_t as the low signed 32 bits of this argument. */
    ALLOW(setsid), ALLOW(setpgid), ALLOW(getpgrp), ALLOW(getpgid), ALLOW(getsid),
    ALLOW(chdir), ALLOW(fchdir),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_kill, 0, 6),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 3, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, UINT32_MAX, 2, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0x80000000U, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#else
    /* Finalizers need only positive, namespace-local PID lookup. */
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_kill, 0, 9),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0]) + 4),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JGT | BPF_K, INT32_MAX, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
#endif
    ALLOW(tgkill),
#endif
    /* libuv stdio plus SDK/finalizer descriptor-based evidence data reflink. No
     * snapshot, flags, mount or other physical-authority ioctl is admitted. */
#ifdef PI_SDK_WORKER
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_ioctl, 0, 5),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, FICLONE, 2, 0),
#else
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_ioctl, 0, 4),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1])),
#endif
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, FIONBIO, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_prctl, 0, 6),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, PR_GET_DUMPABLE, 3, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, PR_GET_PDEATHSIG, 2, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, PR_SET_NAME, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    ALLOW(read), ALLOW(write), ALLOW(readv), ALLOW(writev),
    ALLOW(pread64), ALLOW(pwrite64), ALLOW(poll), ALLOW(ppoll),
    ALLOW(openat), ALLOW(close), ALLOW(fstat), ALLOW(newfstatat), ALLOW(statx),
    ALLOW(getdents64), ALLOW(readlink), ALLOW(readlinkat), ALLOW(access), ALLOW(faccessat2),
    ALLOW(mmap), ALLOW(mprotect), ALLOW(munmap), ALLOW(brk), ALLOW(madvise),
    ALLOW(msync), ALLOW(fsync), ALLOW(fdatasync), ALLOW(ftruncate), ALLOW(lseek),
    ALLOW(fcntl), ALLOW(dup2), ALLOW(dup3), ALLOW(pipe2),
#ifdef PI_SDK_WORKER
    /* Exclusive evidence/receipt publication links a synced temporary inode. */
    ALLOW(link), ALLOW(linkat),
#endif
#if defined(PI_SDK_WORKER) && !defined(PI_SCOPED_CONTROL)
    /* Project symlinks remain inside the issued writable view. Read-only
     * mounts and DAC still protect inputs/runtime; final selection rejects
     * unsafe targets. This does not grant a mount or handle-open syscall. */
    ALLOW(symlink), ALLOW(symlinkat),
#endif
#ifdef PI_SDK_WORKER
    /* libuv copyFile preserves destination timestamps before FICLONE. */
    ALLOW(utimensat),
#endif
    ALLOW(getpid), ALLOW(getppid), ALLOW(gettid), ALLOW(getuid), ALLOW(geteuid),
    ALLOW(getgid), ALLOW(getegid), ALLOW(getgroups),
    ALLOW(clock_gettime), ALLOW(clock_nanosleep), ALLOW(nanosleep),
    ALLOW(rt_sigaction), ALLOW(rt_sigprocmask), ALLOW(rt_sigreturn), ALLOW(sigaltstack),
    ALLOW(arch_prctl), ALLOW(set_tid_address), ALLOW(set_robust_list), ALLOW(rseq),
    ALLOW(futex), ALLOW(getrandom), ALLOW(prlimit64), ALLOW(getrlimit),
    ALLOW(sched_getaffinity), ALLOW(sched_yield), ALLOW(uname), ALLOW(getcwd),
    ALLOW(epoll_create1), ALLOW(epoll_ctl), ALLOW(epoll_wait), ALLOW(epoll_pwait),
    /* Mailbox waits sleep on inotify instead of polling. A watch needs read
     * access to the watched inode and reports only names below it. */
    ALLOW(inotify_init1), ALLOW(inotify_add_watch), ALLOW(inotify_rm_watch),
    ALLOW(eventfd2), ALLOW(fork), ALLOW(vfork), ALLOW(execve), ALLOW(wait4),
    ALLOW(exit), ALLOW(exit_group),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
  };
  struct sock_fprog p = { .len = sizeof(code) / sizeof(code[0]), .filter = code };
  must(prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &p), "seccomp");
}
static void worker(int w, int view, int map, int parent, int gate, int ready, int ack, const char *cwd, rlim_t cpu) {
  must(fchdir(view), "view cwd");
  {
    int tree = syscall(SYS_open_tree, w, "", AT_EMPTY_PATH | OPEN_TREE_CLONE | OPEN_TREE_CLOEXEC);
    must(tree, "open tree");
    struct mount_attr attr = { .attr_set = MOUNT_ATTR_IDMAP | MOUNT_ATTR_NOSUID | MOUNT_ATTR_NODEV,
      .userns_fd = (uint64_t)map };
    must(syscall(SYS_mount_setattr, tree, "", AT_EMPTY_PATH, &attr, sizeof(attr)), "mount idmap");
#ifdef PI_SEMANTIC_WORKER
    must(syscall(SYS_move_mount, tree, "", AT_FDCWD, "execution", MOVE_MOUNT_F_EMPTY_PATH), "move execution");
    semantic_views(map);
#else
    must(syscall(SYS_move_mount, tree, "", AT_FDCWD, "workspace", MOVE_MOUNT_F_EMPTY_PATH), "move W");
#endif
    close(tree);
  }
  must(mount("proc", "proc", "proc", MS_NOSUID | MS_NODEV | MS_NOEXEC, NULL), "private proc");
  must(mount(NULL, "proc", NULL, MS_REMOUNT | MS_RDONLY | MS_NOSUID | MS_NODEV | MS_NOEXEC, NULL), "readonly proc");
  must(setgroups(0, NULL), "clear groups");
  must(unshare(CLONE_NEWUSER), "worker user namespace");
  write_all(ready, "M", 1);
  char c; read_exact(ack, &c, 1); if (c != 'A') _exit(23);
  must(chroot("."), "chroot");
  must(dup2(gate, 0), "stdin");
  for (int cap = 0; cap <= CAP_LAST_CAP; ++cap) must(prctl(PR_CAPBSET_DROP, cap), "bounding drop");
  must(setresgid(2000, 2000, 2000), "gid"); must(setresuid(2000, 2000, 2000), "uid");
  must(chdir(cwd), "workspace cwd");
  struct __user_cap_header_struct h = { .version = _LINUX_CAPABILITY_VERSION_3 };
  struct __user_cap_data_struct caps[2] = {{0}};
  must(syscall(SYS_capset, &h, caps), "capset");
  must(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), "NNP");
  must(prctl(PR_SET_DUMPABLE, 0), "pre-exec dumpable");
  must(prctl(PR_SET_PDEATHSIG, SIGKILL), "parent death");
  struct pollfd death = { .fd = parent, .events = POLLIN };
  if (poll(&death, 1, 0) != 0) _exit(24);
  struct rlimit limit = { 0, 0 }; must(setrlimit(RLIMIT_CORE, &limit), "core");
  /* Root-selected per process: its wall-clock deadline times its cgroup CPU
   * quota, so this hard backstop never fires before the owner's deadline. */
  limit.rlim_cur = limit.rlim_max = cpu;
  must(setrlimit(RLIMIT_CPU, &limit), "CPU");
  must(syscall(SYS_close_range, 3, ~0U, 0), "quarantine");
  filter();
  printf("{\"stage\":\"pre-exec\",\"dumpable\":%d}\n", prctl(PR_GET_DUMPABLE)); fflush(stdout);
  char release; read_exact(0, &release, 1); if (release != 'E') _exit(24);
  char *env[] = { "PATH=/usr/bin", "HOME=/nonexistent", "UV_THREADPOOL_SIZE=2",
#ifdef PI_SDK_WORKER
    /* Set before Node/SDK imports. Bash spills and other SDK temporary files
     * belong in this worker's issued, writable, quota-accounted scratch. */
    "TMPDIR=/state",
#endif
    NULL };
#ifdef PI_SDK_WORKER
    /* The actual SDK imports Node's Wasm HTTP parser even without networking.
     * No JIT-less claim for this profile; the syscall and mount bounds remain. */
    char *argv[] = { "/usr/bin/node", "--no-warnings", "/payload.js", NULL };
#else
    char *argv[] = { "/usr/bin/node", "--jitless", "--no-warnings", "/payload.js", NULL };
#endif
  execve(argv[0], argv, env);
  fail("exec");
}
