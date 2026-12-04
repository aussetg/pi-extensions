/* Lab-only x86-64 closed-view writer. Not an agent launcher or capture API. */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/sched.h>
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

/* Default-deny test workload ABI. No exec, sockets, descriptor transfer,
 * namespace changes, io_uring, ptrace, handle opens or privilege changes.
 * This is intentionally NOT a usable Node/agent syscall profile. */
#define ALLOW(n) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_##n, 0, 1), \
                 BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
static void filter(void) {
  struct sock_filter code[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
    ALLOW(read), ALLOW(write), ALLOW(pread64), ALLOW(pwrite64), ALLOW(poll),
    ALLOW(openat), ALLOW(close), ALLOW(fstat), ALLOW(newfstatat), ALLOW(getdents64),
    ALLOW(mmap), ALLOW(munmap), ALLOW(mprotect), ALLOW(msync), ALLOW(brk),
    ALLOW(fcntl), ALLOW(lseek), ALLOW(readlink), ALLOW(readlinkat),
    ALLOW(getpid), ALLOW(getppid), ALLOW(getuid), ALLOW(geteuid),
    ALLOW(getgid), ALLOW(getegid), ALLOW(getgroups),
    ALLOW(clock_gettime), ALLOW(clock_nanosleep), ALLOW(nanosleep),
    ALLOW(rt_sigaction), ALLOW(rt_sigprocmask), ALLOW(rt_sigreturn),
    ALLOW(fork), ALLOW(wait4), ALLOW(exit), ALLOW(exit_group),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
  };
  struct sock_fprog p = { .len = sizeof(code) / sizeof(code[0]), .filter = code };
  must(prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &p), "seccomp");
}
static int denied(long result) { return result < 0 ? errno : 0; }
struct report {
  uint32_t magic, pid, uid, gid, fd_count;
  int socket_error, pair_error, namespace_error, clone_error, dumpable_error;
  int handle_error, ptrace_error, ring_error, migration_error, transfer_error, pidfd_error;
};
static void actor(int body, volatile uint64_t *mapped, unsigned slot) {
  DIR *d = opendir("/proc/self/fd"); if (!d) fail("fd inventory");
  unsigned count = 0; struct dirent *entry;
  while ((entry = readdir(d))) if (entry->d_name[0] != '.') ++count;
  closedir(d);
  struct report r = { .magic = 0x52573134, .pid = (uint32_t)getpid(),
    .uid = (uint32_t)getuid(), .gid = (uint32_t)getgid(), .fd_count = count - 1 };
  r.socket_error = denied(socket(AF_UNIX, SOCK_SEQPACKET, 0));
  int pair[2]; r.pair_error = denied(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
  r.namespace_error = denied(syscall(SYS_unshare, CLONE_NEWUSER));
  r.clone_error = denied(syscall(SYS_clone3, NULL, 0));
  r.dumpable_error = denied(prctl(PR_SET_DUMPABLE, 1));
  r.handle_error = denied(syscall(SYS_open_by_handle_at, -1, NULL, 0));
  r.ptrace_error = denied(syscall(SYS_ptrace, 0, 0, NULL, NULL));
  r.ring_error = denied(syscall(SYS_io_uring_setup, 0, NULL));
  r.transfer_error = denied(syscall(SYS_sendmsg, 1, NULL, 0));
  r.pidfd_error = denied(syscall(SYS_pidfd_getfd, -1, 3, 0));
  r.migration_error = denied(open("/sys/fs/cgroup/cgroup.procs", O_WRONLY));
  write_all(1, &r, sizeof(r));
  uint64_t n = 0;
  for (;;) {
    ++n;
    if (pwrite(body, &n, sizeof(n), slot * 8) != sizeof(n)) fail("writer pwrite");
    mapped[slot + 1] = n;
    must(msync((void *)mapped, 32, MS_SYNC), "writer msync");
    nap();
  }
}
static void worker(int w, int view, int parent_pidfd, int input, int output, const char *mode) {
  must(fchdir(view), "view cwd");
  char source[64]; snprintf(source, sizeof(source), "/proc/self/fd/%d", w);
  must(mount(source, "workspace", NULL, MS_BIND, NULL), "held W bind");
  must(mount("proc", "proc", "proc", MS_NOSUID | MS_NODEV | MS_NOEXEC, NULL), "private proc");
  must(mount(NULL, "proc", NULL, MS_REMOUNT | MS_NOSUID | MS_NODEV | MS_NOEXEC | MS_RDONLY, NULL), "readonly proc");
  must(fchmod(view, 0755), "view mode");
  must(chroot("."), "chroot"); must(chdir("/workspace"), "workspace cwd");
  must(dup2(input, 0), "stdin"); must(dup2(output, 1), "stdout");
  struct rlimit limit = { 0, 0 }; must(setrlimit(RLIMIT_CORE, &limit), "core limit");
  limit.rlim_cur = limit.rlim_max = 4; must(setrlimit(RLIMIT_NPROC, &limit), "process limit");
  limit.rlim_cur = limit.rlim_max = 64 * 1024 * 1024; must(setrlimit(RLIMIT_AS, &limit), "memory limit");
  limit.rlim_cur = limit.rlim_max = 5; must(setrlimit(RLIMIT_CPU, &limit), "CPU limit");
  for (int cap = 0; cap <= CAP_LAST_CAP; ++cap) must(prctl(PR_CAPBSET_DROP, cap), "bounding drop");
  must(setgroups(0, NULL), "groups"); must(setresgid(2000, 2000, 2000), "gid");
  must(setresuid(2000, 2000, 2000), "uid");
  struct __user_cap_header_struct h = { .version = _LINUX_CAPABILITY_VERSION_3 };
  struct __user_cap_data_struct caps[2] = {{0}};
  must(syscall(SYS_capset, &h, caps), "capset");
  must(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), "NNP");
  must(prctl(PR_SET_DUMPABLE, 0), "dumpable");
  if (!strcmp(mode, "birth-death")) {
    struct pollfd gone = { .fd = parent_pidfd, .events = POLLIN };
    if (poll(&gone, 1, 3000) != 1 || !(gone.revents & POLLIN)) fail("early parent-death gate");
  }
  /* setuid clears PDEATHSIG. Install it afterwards and close the setup race
   * with the parent's self-acquired, inherited pidfd, not a numeric lookup. */
  must(prctl(PR_SET_PDEATHSIG, SIGKILL), "parent death");
  struct pollfd parent = { .fd = parent_pidfd, .events = POLLIN };
  if (poll(&parent, 1, 0) != 0) {
    const char message[] = "parent already exited before release\n";
    write_all(2, message, sizeof(message) - 1);
    _exit(24);
  }
  must(syscall(SYS_close_range, 3, ~0U, 0), "descriptor quarantine");
  signal(SIGTERM, SIG_IGN);
  filter();
  int body = open("body", O_RDWR | O_NOFOLLOW); must(body, "body");
  void *mapped = mmap(NULL, 32, PROT_READ | PROT_WRITE, MAP_SHARED, body, 0);
  if (mapped == MAP_FAILED) fail("mapping");
  char gate; read_exact(0, &gate, 1); if (gate != 'G') _exit(25);
  pid_t child = syscall(SYS_fork); must(child, "fork");
  if (!child) actor(body, mapped, 2);
  actor(body, mapped, 0);
}
int main(int argc, char **argv) {
  if (argc != 4 || geteuid() || strncmp(argv[1], "/lab/remediation-r14-writers-", 29)
      || strstr(argv[1], "..") || strncmp(argv[2], "/sys/fs/cgroup/", 15) || strstr(argv[2], "..")) return 64;
  const char *leaf = strrchr(argv[2], '/');
  if (!leaf || strncmp(leaf + 1, "pi-r14-", 7)) return 64;
  /* Open W/view only after entering the private namespace. An fd pinned in
   * another mount namespace cannot serve as a legacy bind-mount source.
   * The trusted supervisor shares this namespace; the child gets separate
   * fs root/cwd state (no CLONE_FS), then chroots before dropping privilege. */
  must(unshare(CLONE_NEWNS), "supervisor mount namespace");
  must(mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL), "private mounts");
  int base = directory(argv[1], 0700), cg = directory(argv[2], 0755);
  int w = openat(base, "W", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC); must(w, "W");
  int view = openat(base, "view", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC); must(view, "view");
  int events = openat(cg, "cgroup.events", O_RDONLY | O_CLOEXEC); must(events, "events");
  event_wait(events, "populated 0\n");
  cg_write(cg, "cgroup.max.depth", "0"); cg_write(cg, "cgroup.max.descendants", "0");
  int parent = syscall(SYS_pidfd_open, getpid(), 0); must(parent, "parent self pidfd");
  int gate[2], output[2]; must(pipe2(gate, O_CLOEXEC), "gate"); must(pipe2(output, O_CLOEXEC), "output");
  int pidfd = -1;
  struct clone_args args = { .flags = CLONE_PIDFD | CLONE_INTO_CGROUP | CLONE_NEWPID | CLONE_NEWNET | CLONE_NEWIPC,
    .pidfd = (uintptr_t)&pidfd, .exit_signal = SIGCHLD, .cgroup = (uint64_t)cg };
  pid_t pid = syscall(SYS_clone3, &args, sizeof(args)); must(pid, "clone3");
  if (!pid) { worker(w, view, parent, gate[0], output[1], argv[3]); _exit(112); }
  close(gate[0]); close(output[1]); close(parent);
  struct stat st; must(fstat(pidfd, &st), "child pidfd stat");
  printf("{\"stage\":\"birth\",\"owner\":%d,\"worker\":%d,\"pidfdInode\":%llu}\n",
    getpid(), pid, (unsigned long long)st.st_ino); fflush(stdout);
  char command; read_exact(0, &command, 1); if (command != 'G') fail("owner gate");
  write_all(gate[1], "G", 1); close(gate[1]);
  for (int i = 0; i < 2; ++i) {
    struct report r; read_exact(output[0], &r, sizeof(r));
    if (r.magic != 0x52573134 || r.uid != 2000 || r.gid != 2000 || r.fd_count != 4) fail("worker report");
    printf("{\"stage\":\"actor\",\"pid\":%u,\"fds\":%u,\"socket\":%d,\"socketpair\":%d,\"unshare\":%d,\"clone3\":%d,\"dumpable\":%d,\"handle\":%d,\"ptrace\":%d,\"ring\":%d,\"migration\":%d,\"sendmsg\":%d,\"pidfdGetfd\":%d}\n",
      r.pid, r.fd_count, r.socket_error, r.pair_error, r.namespace_error, r.clone_error,
      r.dumpable_error, r.handle_error, r.ptrace_error, r.ring_error, r.migration_error, r.transfer_error, r.pidfd_error);
  }
  puts("{\"stage\":\"ready\"}"); fflush(stdout);
  while (read(0, &command, 1) == 1) {
    if (command == 'K') { kill(getpid(), SIGKILL); pause(); }
    if (command == 'F') {
      cg_write(cg, "cgroup.freeze", "1"); event_wait(events, "frozen 1\n");
      puts("{\"stage\":\"frozen\"}"); fflush(stdout);
    } else if (command == 'T') {
      must(syscall(SYS_pidfd_send_signal, pidfd, SIGTERM, NULL, 0), "TERM");
      puts("{\"stage\":\"term-sent\"}"); fflush(stdout);
    } else if (command == 'W') {
      must(syscall(SYS_pidfd_send_signal, pidfd, SIGKILL, NULL, 0), "worker KILL");
      puts("{\"stage\":\"worker-kill-sent\"}"); fflush(stdout);
    } else if (command == 'D') break;
    else fail("owner command");
  }
  cg_write(cg, "cgroup.kill", "1");
  event_wait(events, "populated 0\n");
  struct pollfd dead = { .fd = pidfd, .events = POLLIN };
  if (poll(&dead, 1, 3000) != 1 || !(dead.revents & POLLIN)) fail("worker death deadline");
  siginfo_t info = {0}; must(waitid(P_PIDFD, pidfd, &info, WEXITED), "waitid");
  printf("{\"stage\":\"drained\",\"code\":%d,\"status\":%d}\n", info.si_code, info.si_status);
  fflush(stdout);
  close(output[0]); close(pidfd); close(events); close(cg); close(view); close(w); close(base);
  return 0;
}
