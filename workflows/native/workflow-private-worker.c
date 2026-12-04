/* Private process launcher. Authority arrives only on inherited
 * root descriptors: 3 private control, 4 execution view, 5 lease, 6 cgroup, 7 base.
 * argv: cwd, RLIMIT_CPU seconds, [command: CPU affinity], evidence mounts.
 * The root owner writes the cgroup limits before birth.
 * Worker stdout is never a lifecycle/control channel. */
#ifdef PI_SEMANTIC_WORKER
static void semantic_views(int map);
#endif
#include "workflow-private-exec.h"
#include <sys/vfs.h>
#include <linux/magic.h>
#include "workflow-private-evidence.h"

/* Once birth succeeds, every ordinary exit must retain the inherited custody
 * leases until the entire issued group is empty. In particular, setup failures
 * must not bypass drain by going through fail()/exit(). SIGKILL of this native
 * owner still requires the outer owner's independent fencing; it is not
 * handled by atexit or by a cooperative signal handler. */
static int owned_pidfd = -1;
static int owned_events = -1;
static volatile sig_atomic_t owner_stop;

static void request_owner_stop(int number) {
  (void)number;
  owner_stop = 1;
}

static void drain_owned_group(void) {
  if (owned_pidfd < 0) return;
  int complained = 0;
  for (;;) {
    int killfd = openat(6, "cgroup.kill", O_WRONLY | O_NOFOLLOW | O_CLOEXEC);
    ssize_t written = -1;
    if (killfd >= 0) {
      do { written = write(killfd, "1", 1); } while (written < 0 && errno == EINTR);
      close(killfd);
    }
    char buffer[256] = {0};
    ssize_t size = pread(owned_events, buffer, sizeof(buffer) - 1, 0);
    if (size > 0 && strstr(buffer, "populated 0\n")) break;
    if ((written != 1 || size <= 0) && !complained) {
      fprintf(stderr, "Private owner cannot prove group drain; retaining custody\n");
      complained = 1;
    }
    /* No timeout exit: releasing a lease with live writers is not cleanup.
     * Kernel-blocked writers require external reconciliation, not a false
     * absence receipt. Signals do not bypass this retained lifetime. */
    struct timespec pause = { .tv_nsec = 2000000 };
    nanosleep(&pause, NULL);
  }
  siginfo_t info = {0};
  int waited;
  do { waited = waitid(P_PIDFD, owned_pidfd, &info, WEXITED); }
  while (waited < 0 && errno == EINTR);
  if (waited == 0)
    dprintf(3, "{\"stage\":\"drained\",\"code\":%d,\"status\":%d}\n", info.si_code, info.si_status);
  else
    perror("Private owner drained group but failed worker wait");
  /* Failure to collect the child's exit is not a successful drain report.
   * Current whole-group absence was nonetheless observed above. */
  owned_pidfd = -1;
}

#ifdef PI_SEMANTIC_WORKER
static int project, agent_state, agent_evidence;
#ifdef PI_SDK_WORKER
static int agent_inputs, agent_capsule;
#endif

static void semantic_views(int map) {
  const int sources[] = { project, agent_state, agent_evidence,
#ifdef PI_SDK_WORKER
    agent_inputs, agent_capsule,
#endif
  };
  const char *targets[] = { "workspace", "state", "evidence",
#ifdef PI_SDK_WORKER
    "inputs", "runtime/capsule",
#endif
  };
  for (unsigned i = 0; i < sizeof(sources) / sizeof(sources[0]); ++i) {
    int tree = syscall(SYS_open_tree, sources[i], "", AT_EMPTY_PATH | OPEN_TREE_CLONE | OPEN_TREE_CLOEXEC);
    must(tree, "semantic view tree");
    struct mount_attr attr = {
      .attr_set = MOUNT_ATTR_IDMAP | MOUNT_ATTR_NOSUID | MOUNT_ATTR_NODEV | MOUNT_ATTR_NOEXEC
        | (i == 0 || i >= 3 ? MOUNT_ATTR_RDONLY : 0),
      .userns_fd = (uint64_t)map,
    };
    must(syscall(SYS_mount_setattr, tree, "", AT_EMPTY_PATH, &attr, sizeof(attr)), "semantic view attributes");
    must(syscall(SYS_move_mount, tree, "", AT_FDCWD, targets[i], MOVE_MOUNT_F_EMPTY_PATH), "semantic view mount");
    must(close(tree), "semantic tree close");
  }
  mount_evidence(map);
}
#endif

int main(int argc, char **argv)
{
  struct ucred peer; socklen_t size = sizeof(peer);
  int type; socklen_t typesize = sizeof(type);
  if (geteuid() ||
#ifdef PI_COMMAND_WORKER
      argc < 4 || argc > PRIVATE_EVIDENCE_MAX + 4 ||
#else
      argc < 3 || argc > PRIVATE_EVIDENCE_MAX + 3 ||
#endif
      strncmp(argv[1], "/workspace", 10) ||
      (argv[1][10] && argv[1][10] != '/') || strstr(argv[1], "..") ||
      getsockopt(3, SOL_SOCKET, SO_TYPE, &type, &typesize) || type != SOCK_STREAM ||
      getsockopt(3, SOL_SOCKET, SO_PEERCRED, &peer, &size) || peer.uid || peer.gid || peer.pid <= 1) return 64;
  rlim_t cpu_seconds;
  {
    const char *p = argv[2]; char *end; errno = 0;
    unsigned long value = strtoul(p, &end, 10);
    if (*p < '1' || *p > '9' || *end || errno || value > 1000000000UL) return 64;
    cpu_seconds = (rlim_t)value;
  }
#ifdef PI_COMMAND_WORKER
  /* Root-selected physical-core CPUs. Set on this owner before birth, so all
   * evaluator descendants inherit it; their syscall filter cannot widen it. */
  if (strcmp(argv[3], "-")) {
    cpu_set_t requested, allowed;
    CPU_ZERO(&requested);
    must(sched_getaffinity(0, sizeof(allowed), &allowed), "allowed CPUs");
    const char *p = argv[3];
    if (!*p || strlen(p) > 4096) return 64;
    for (;;) {
      if (*p < '0' || *p > '9') return 64;
      char *end; errno = 0;
      unsigned long cpu = strtoul(p, &end, 10);
      if (errno || cpu >= CPU_SETSIZE || !CPU_ISSET(cpu, &allowed) || CPU_ISSET(cpu, &requested)) return 64;
      CPU_SET(cpu, &requested);
      if (!*end) break;
      if (*end != ',') return 64;
      p = end + 1;
    }
    must(sched_setaffinity(0, sizeof(requested), &requested), "admitted CPU affinity");
  }
#endif
  signal(SIGPIPE, SIG_IGN);
  struct stat st, original; struct statfs cfs;
  must(fstat(5, &st), "lease");
  if (!S_ISDIR(st.st_mode) || st.st_uid || st.st_gid || (st.st_mode & 07777) != 0700) return 64;
  must(fstat(8, &st), "identity lease");
  if (!S_ISDIR(st.st_mode) || st.st_uid || st.st_gid || (st.st_mode & 07777) != 0700) return 64;
  must(fstat(6, &st), "cgroup");
  must(fstatfs(6, &cfs), "cgroup fs");
  if (st.st_uid || st.st_gid || cfs.f_type != CGROUP2_SUPER_MAGIC) return 64;
  must(fstat(7, &original), "base");
  if (!S_ISDIR(original.st_mode) || original.st_uid || original.st_gid || (original.st_mode & 07777) != 0700) return 64;
  must(fstat(4, &st), "W");
  if (!S_ISDIR(st.st_mode) || st.st_uid != 1000 || st.st_gid != 1000) return 64;
  must(unshare(CLONE_NEWNS), "supervisor namespace");
  must(mount(NULL, "/", NULL, MS_PRIVATE | MS_REC, NULL), "private propagation");
  // Reacquire only the root-controlled mount target in this new mount namespace.
  // A fd opened before unshare cannot serve as a mount target in the old mount.
  char basepath[4096];
  ssize_t n = readlink("/proc/self/fd/7", basepath, sizeof(basepath) - 1);
  if (n <= 0 || (size_t)n >= sizeof(basepath) - 1) return 64;
  basepath[n] = '\0';
  int base = directory(basepath, 0700); must(fstat(base, &st), "reopened base");
  if (st.st_dev != original.st_dev || st.st_ino != original.st_ino) return 64;
  // open_tree also needs a descriptor attached to the current mount namespace.
  // Reopen the exact direct child through the newly acquired root-owned parent,
  // and compare against the still-held issued W before any child is created.
  int w = issued_directory(4);
#ifdef PI_COMMAND_WORKER
  /* The private publisher needs immutable P beside writable C. These are
   * the same root-issued, no-follow, read-only evidence mounts as SDK lanes;
   * the affinity token is not an evidence destination. */
  prepare_evidence(argc - 4, argv + 4);
#else
  prepare_evidence(argc - 3, argv + 3);
#endif
#ifdef PI_SEMANTIC_WORKER
  /* Each view is the issued, distinct direct child of the held root parent
   * in this mount namespace. Names are not accepted from semantic code. */
  project = issued_project_directory(10);
  agent_state = issued_directory(11);
  agent_evidence = issued_directory(12);
#ifdef PI_SDK_WORKER
  agent_inputs = issued_directory(13);
  agent_capsule = issued_directory(14);
#endif
  const int sources[] = { w, project, agent_state, agent_evidence,
#ifdef PI_SDK_WORKER
    agent_inputs, agent_capsule,
#endif
  };
  for (unsigned i = 0; i < sizeof(sources) / sizeof(sources[0]); ++i) for (unsigned j = 0; j < i; ++j) {
    struct stat a, b; must(fstat(sources[i], &a), "view identity"); must(fstat(sources[j], &b), "view identity");
    if (a.st_dev == b.st_dev && a.st_ino == b.st_ino) return 64;
  }
#endif
  int view = openat(base, "view", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC); must(view, "view");
  must(fchdir(view), "runtime cwd"); bind_readonly("/usr", "usr");
#ifdef PI_SEMANTIC_WORKER
  /* Root-verified runtime. Reopen in this mount namespace, compare the held
   * identity, then bind through that fd; worker messages cannot select it. */
  struct stat issued_runtime; must(fstat(9, &issued_runtime), "issued runtime");
  char runtime_path[4096];
  n = readlink("/proc/self/fd/9", runtime_path, sizeof(runtime_path) - 1);
  if (n <= 0 || (size_t)n >= sizeof(runtime_path) - 1) return 64;
  runtime_path[n] = '\0';
  int runtime = open(runtime_path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  must(runtime, "runtime"); must(fstat(runtime, &st), "runtime stat");
  if (st.st_uid || st.st_gid || st.st_dev != issued_runtime.st_dev || st.st_ino != issued_runtime.st_ino) return 64;
  snprintf(runtime_path, sizeof(runtime_path), "/proc/self/fd/%d", runtime);
  bind_readonly(runtime_path, "runtime");
#endif
  must(mount("/dev/null", "dev/null", NULL, MS_BIND, NULL), "null");
  must(mount(NULL, "dev/null", NULL, MS_BIND | MS_REMOUNT | MS_RDONLY | MS_NOSUID | MS_NOEXEC, NULL), "null readonly");
  int map = idmap_namespace(), events = openat(6, "cgroup.events", O_RDONLY | O_CLOEXEC);
  must(events, "events"); event_wait(events, "populated 0\n");
  cg_write(6, "cgroup.max.depth", "0"); cg_write(6, "cgroup.max.descendants", "0");
  int parent = syscall(SYS_pidfd_open, getpid(), 0); must(parent, "parent");
  int gate[2], ready[2], ack[2], pidfd = -1;
  must(pipe2(gate, O_CLOEXEC), "gate"); must(pipe2(ready, O_CLOEXEC), "ready"); must(pipe2(ack, O_CLOEXEC), "ack");
  sigset_t stopping, previous;
  sigemptyset(&stopping);
  sigaddset(&stopping, SIGTERM); sigaddset(&stopping, SIGINT); sigaddset(&stopping, SIGHUP);
  must(sigprocmask(SIG_BLOCK, &stopping, &previous), "block owner interruption");
#ifndef PI_TEST_NO_FAILURE_DRAIN
  if (atexit(drain_owned_group)) fail("register owner drain");
#endif
  struct clone_args args = { .flags = CLONE_PIDFD | CLONE_INTO_CGROUP | CLONE_NEWPID | CLONE_NEWNET | CLONE_NEWIPC,
    .pidfd = (uintptr_t)&pidfd, .exit_signal = SIGCHLD, .cgroup = 6 };
  pid_t pid = syscall(SYS_clone3, &args, sizeof(args)); must(pid, "birth");
  if (!pid) {
    must(sigprocmask(SIG_SETMASK, &previous, NULL), "restore worker signals");
    worker(w, view, map, parent, gate[0], ready[1], ack[0], argv[1], cpu_seconds); _exit(112);
  }
  owned_pidfd = pidfd;
  owned_events = events;
  struct sigaction stop_action = { .sa_handler = request_owner_stop };
  sigemptyset(&stop_action.sa_mask);
  must(sigaction(SIGTERM, &stop_action, NULL), "owner SIGTERM");
  must(sigaction(SIGINT, &stop_action, NULL), "owner SIGINT");
  must(sigaction(SIGHUP, &stop_action, NULL), "owner SIGHUP");
  must(sigprocmask(SIG_SETMASK, &previous, NULL), "restore owner signals");
#ifdef PI_TEST_FAIL_AFTER_BIRTH
  errno = EIO;
  fail("injected owner setup failure after birth");
#endif
  close(gate[0]); close(ready[1]); close(ack[0]); close(map); close(parent);
  must(fstat(pidfd, &st), "pidfd");
  // Birth PID/inode are audit fields. This process retains the actual pidfd.
  dprintf(3, "{\"stage\":\"birth\",\"worker\":%d,\"pidfdInode\":%llu}\n", pid, (unsigned long long)st.st_ino);
  char c; read_exact(ready[0], &c, 1); if (c != 'M') fail("execution namespace");
  proc_write(pid, "setgroups", "deny");
  proc_write(pid, "uid_map", "0 0 1\n2000 2000 1\n");
  proc_write(pid, "gid_map", "0 0 1\n2000 2000 1\n");
  write_all(ack[1], "A", 1); close(ready[0]); close(ack[1]);
  unsigned state = 0;
  for (;;) {
    if (owner_stop) break;
    struct pollfd f[2] = {{ .fd = 3, .events = POLLIN }, { .fd = pidfd, .events = POLLIN }};
    int polled = poll(f, 2, -1);
    if (polled < 0 && errno == EINTR) continue;
    must(polled, "control poll");
    if ((f[0].revents & (POLLHUP | POLLERR)) || f[1].revents) break;
    if (read(3, &c, 1) != 1) break;
    if ((c == 'E' && state == 0) || (c == 'G' && state == 1)) {
      ssize_t written;
      do { written = write(gate[1], &c, 1); } while (written < 0 && errno == EINTR);
      if (written != 1) { perror("gate release"); break; }
      ++state;
      dprintf(3, "{\"stage\":\"gate\",\"value\":\"%c\"}\n", c);
    } else if (c == 'F' && state == 2) {
      cg_write(6, "cgroup.freeze", "1"); event_wait(events, "frozen 1\n"); state = 3;
      dprintf(3, "{\"stage\":\"frozen\"}\n");
#ifdef PI_SDK_WORKER
    } else if ((c == 'U' || c == 'W') && state == 3) {
      /* One trusted-owner grant, never a worker-issued thaw. The entire group
       * is frozen; its namespace shares this exact root-held mount target.
       * No path, descriptor or mode arrives on worker stdout here. */
      if (c == 'W') {
        int mounted = openat(view, "workspace", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        struct stat actual, issued;
        must(mounted, "issued writable view");
        must(fstat(mounted, &actual), "writable view stat");
        must(fstat(project, &issued), "issued project stat");
        if (actual.st_dev != issued.st_dev || actual.st_ino != issued.st_ino) exit(64);
        struct mount_attr writable = { .attr_clr = MOUNT_ATTR_RDONLY };
        must(syscall(SYS_mount_setattr, mounted, "", AT_EMPTY_PATH, &writable, sizeof(writable)), "writable project grant");
        must(close(mounted), "writable view close");
      }
      cg_write(6, "cgroup.freeze", "0"); event_wait(events, "frozen 0\n"); state = 4;
      dprintf(3, "{\"stage\":\"thawed\",\"access\":\"%s\"}\n", c == 'W' ? "write" : "read");
#endif
    } else if (c == 'D') break;
    else break; // Invalid/replayed command permanently consumes this scope.
  }
  drain_owned_group();
  // Lease fd5 is held until observed drain, including root-owner channel loss.
  return 0;
}
