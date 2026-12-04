/* Root-issued provider process, not a worker or an RPC server.
 * fd3: admitted resources, fd4: fresh inference journal, fd5: dedicated cgroup.
 * No credential bytes are read until after all privileges are dropped. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/magic.h>
#include <linux/seccomp.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <unistd.h>

static void check(int result) {
  if (result < 0) { fputs("Host inference bootstrap refused\n", stderr); exit(111); }
}

/* Provider code may create threads, not tools, shell helpers, or descendants.
 * The initial exec below is fixed by the verified release. This is not a
 * sandbox for authored code; none is loaded in this process. */
static void no_process_children(void) {
  struct sock_filter code[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
    BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, 0x40000000U, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone3, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_fork, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_vfork, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone, 0, 3),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, CLONE_THREAD, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog program = { .len = sizeof(code) / sizeof(code[0]), .filter = code };
  check(prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program));
}

int main(int argc, char **argv) {
  if (getuid() || geteuid() || argc != 6 || argv[1][0] != '/' || argv[2][0] != '/'
    || argv[3][0] != '/') return 64;
  struct stat source, journal, group;
  struct statfs filesystem;
  check(fstat(3, &source)); check(fstat(4, &journal)); check(fstat(5, &group));
  check(fstatfs(5, &filesystem));
  if (!S_ISREG(source.st_mode) || source.st_uid || source.st_gid || source.st_nlink != 1
    || (source.st_mode & 07777) != 0600 || (fcntl(3, F_GETFL) & O_ACCMODE) != O_RDONLY
    || !S_ISDIR(journal.st_mode) || journal.st_uid != 1000 || journal.st_gid != 1000
    || (journal.st_mode & 07777) != 0700 || !S_ISDIR(group.st_mode)
    || group.st_uid || group.st_gid || filesystem.f_type != CGROUP2_SUPER_MAGIC) return 64;
  int procs = openat(5, "cgroup.procs", O_WRONLY | O_NOFOLLOW | O_CLOEXEC);
  check(procs);
  if (write(procs, "0", 1) != 1) return 111;
  check(close(procs));
  pid_t owner = getppid();
  if (owner <= 1) return 64;
  struct rlimit core = {0, 0};
  check(setrlimit(RLIMIT_CORE, &core));
  check(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0));
  check(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0));
  for (int cap = 0; cap <= CAP_LAST_CAP; ++cap) check(prctl(PR_CAPBSET_DROP, cap, 0, 0, 0));
  check(setgroups(0, NULL));
  check(setresgid(1000, 1000, 1000)); check(setresuid(1000, 1000, 1000));
  struct __user_cap_header_struct header = { .version = _LINUX_CAPABILITY_VERSION_3 };
  struct __user_cap_data_struct caps[2] = {{0}, {0}};
  check((int)syscall(SYS_capset, &header, caps));
  // setuid clears PDEATHSIG. Arm only after the final credential transition.
  check(prctl(PR_SET_PDEATHSIG, SIGKILL));
  if (getppid() != owner) return 111;
  check(chdir("/")); umask(0077);
  check((int)syscall(SYS_close_range, 5U, ~0U, 0));
  no_process_children();
  check(clearenv());
  check(setenv("HOME", argv[2], 1)); check(setenv("PI_CODING_AGENT_DIR", argv[3], 1));
  check(setenv("PATH", "/usr/bin", 1)); check(setenv("LANG", "C.UTF-8", 1));
  check(setenv("PI_OFFLINE", "1", 1)); check(setenv("NODE_NO_WARNINGS", "1", 1));
  char *args[] = {"/usr/bin/node", argv[1], argv[3], argv[4], argv[5], NULL};
  execv(args[0], args);
  return 111;
}
