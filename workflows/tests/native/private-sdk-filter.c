/* Evaluate the actual SDK BPF without installing a filter or sending signals. */
#define _GNU_SOURCE
#include <assert.h>
#include <stdarg.h>
#include <sys/prctl.h>
#include <linux/filter.h>
#include <linux/btrfs.h>
static struct sock_filter captured[512];
static unsigned captured_count;
static int capture_prctl(int option, ...);
#define prctl capture_prctl
#define PI_SEMANTIC_WORKER
#define PI_SDK_WORKER
static void semantic_views(int map) { (void)map; }
#include "../../native/workflow-private-exec.h"
#undef prctl

static int capture_prctl(int option, ...) {
  assert(option == PR_SET_SECCOMP);
  va_list args; va_start(args, option);
  assert(va_arg(args, int) == SECCOMP_MODE_FILTER);
  struct sock_fprog *program = va_arg(args, struct sock_fprog *);
  assert(program->len < 512);
  captured_count = program->len;
  memcpy(captured, program->filter, captured_count * sizeof(*captured));
  va_end(args); return 0;
}
static unsigned evaluate(int nr, uint64_t arg, uint64_t second) {
  struct seccomp_data input = { .nr = nr, .arch = AUDIT_ARCH_X86_64, .args = {arg, second} };
  uint32_t a = 0;
  for (unsigned pc = 0; pc < captured_count; pc++) {
    struct sock_filter i = captured[pc];
    switch (i.code) {
      case BPF_LD | BPF_W | BPF_ABS:
        assert(i.k <= sizeof(input) - sizeof(a));
        memcpy(&a, (char *)&input + i.k, sizeof(a)); break;
      case BPF_JMP | BPF_JEQ | BPF_K: pc += a == i.k ? i.jt : i.jf; break;
      case BPF_JMP | BPF_JGT | BPF_K: pc += a > i.k ? i.jt : i.jf; break;
      case BPF_JMP | BPF_JSET | BPF_K: pc += a & i.k ? i.jt : i.jf; break;
      case BPF_RET | BPF_K: return i.k;
      default: abort();
    }
  }
  abort();
}
int main(void) {
  filter();
  const unsigned deny = SECCOMP_RET_ERRNO | EPERM;
  uint64_t prohibited[] = {0, UINT32_MAX, UINT64_MAX, 0x80000000U, 0xffffffff80000000ULL, 0xffffffff00000000ULL};
  for (unsigned n = 0; n < sizeof(prohibited)/sizeof(*prohibited); n++)
    assert(evaluate(SYS_kill, prohibited[n], 0) == deny);
  uint64_t local[] = {1, INT32_MAX, (uint64_t)-2, UINT32_MAX-1, (uint64_t)-1234};
  for (unsigned n = 0; n < sizeof(local)/sizeof(*local); n++)
    assert(evaluate(SYS_kill, local[n], 0) == SECCOMP_RET_ALLOW);
  int forbidden[] = {SYS_socket, SYS_connect, SYS_unshare, SYS_setns, SYS_setuid,
    SYS_mount, SYS_ptrace, SYS_open_by_handle_at, SYS_bpf, SYS_io_uring_setup,
    SYS_mknod, SYS_mknodat};
  for (unsigned n = 0; n < sizeof(forbidden)/sizeof(*forbidden); n++)
    assert(evaluate(forbidden[n], 0, 0) == deny);
  assert(evaluate(SYS_setsid, 0, 0) == SECCOMP_RET_ALLOW);
  assert(evaluate(SYS_chdir, 0, 0) == SECCOMP_RET_ALLOW);
  assert(evaluate(SYS_symlink, 0, 0) == SECCOMP_RET_ALLOW);
  assert(evaluate(SYS_symlinkat, 0, 0) == SECCOMP_RET_ALLOW);
  assert(evaluate(SYS_rmdir, 0, 0) == SECCOMP_RET_ALLOW);
  assert(evaluate(SYS_inotify_init1, 0, 0) == SECCOMP_RET_ALLOW);
  assert(evaluate(SYS_inotify_add_watch, 0, 0) == SECCOMP_RET_ALLOW);
  assert(evaluate(SYS_inotify_rm_watch, 0, 0) == SECCOMP_RET_ALLOW);
  assert(evaluate(SYS_fanotify_init, 0, 0) == deny);
  assert(evaluate(SYS_ioctl, 0, FICLONE) == SECCOMP_RET_ALLOW);
  assert(evaluate(SYS_ioctl, 0, BTRFS_IOC_SNAP_CREATE) == deny);
  assert(evaluate(SYS_clone, CLONE_NEWUSER, 0) == deny);
  assert(evaluate(SYS_clone, CLONE_NEWCGROUP, 0) == deny);
  puts("private SDK filter cases passed");
  return 0;
}
