/* Descriptor-only immutable filesystem evidence. Called before worker birth,
 * in the native owner's new mount namespace. No worker stdout or filesystem
 * metadata chooses a source. All sources are rechecked against inherited fds.
 */
#ifndef PI_PRIVATE_EVIDENCE_H
#define PI_PRIVATE_EVIDENCE_H
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <fcntl.h>
#include <linux/btrfs.h>
#include <linux/mount.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static void must(int, const char *);

#define PRIVATE_EVIDENCE_MAX 192
static int evidence_count;
static int evidence_sources[PRIVATE_EVIDENCE_MAX];
static char **evidence_targets;

/* Project roots keep their imported permission bits. Execution, state and
 * input directories are private storage and must still be exactly 0700.
 * Neither kind may change the root-issued owner or held inode identity. */
static int reopen_issued_directory(int issued, int project_tree) {
  struct stat before, after;
  must(fstat(issued, &before), "issued scoped directory");
  mode_t mode = before.st_mode & 07777;
  int valid_mode = project_tree
    ? !(mode & 07000) && (mode & 0500) == 0500
    : mode == 0700;
  if (!S_ISDIR(before.st_mode) || before.st_uid != 1000 || before.st_gid != 1000
      || !valid_mode) {
    fputs(project_tree ? "Private project tree custody refused\n"
                       : "Private storage directory custody refused\n", stderr);
    exit(64);
  }
  char name[4096], fdpath[64];
  snprintf(fdpath, sizeof(fdpath), "/proc/self/fd/%d", issued);
  ssize_t n = readlink(fdpath, name, sizeof(name) - 1);
  if (n <= 0 || (size_t)n >= sizeof(name) - 1) exit(64);
  name[n] = '\0';
  if (name[0] != '/' || strstr(name, " (deleted)")) exit(64);
  /* The original fd, not this pathname, is authority. Reopening is required
   * by open_tree after unshare. Replacements cannot match a still-held inode.
   * Scoped launchers may supply roots from different owner-held directories. */
  int result = open(name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  must(result, "reopened scoped directory");
  must(fstat(result, &after), "reopened scoped directory stat");
  if (before.st_dev != after.st_dev || before.st_ino != after.st_ino) exit(64);
  return result;
}

static int issued_directory(int issued) {
  return reopen_issued_directory(issued, 0);
}

static int issued_project_directory(int issued) {
  return reopen_issued_directory(issued, 1);
}

static void prepare_evidence(int count, char **targets) {
  if (count < 0 || count > PRIVATE_EVIDENCE_MAX) exit(64);
  evidence_count = count;
  evidence_targets = targets;
  for (int i = 0; i < count; ++i) {
    const char *prefix = "/inputs/incoming/";
    const size_t length = strlen(prefix);
    if (strncmp(targets[i], prefix, length) || strlen(targets[i]) > 256) exit(64);
    const char *cursor = targets[i] + length, *start = cursor;
    for (; (*cursor >= 'a' && *cursor <= 'z') || (*cursor >= '0' && *cursor <= '9')
           || *cursor == '-' || *cursor == '_'; ++cursor) {}
    if (cursor == start || strcmp(cursor, "/workspace")) exit(64);
    for (int j = 0; j < i; ++j) if (!strcmp(targets[i], targets[j])) exit(64);
    int source = issued_project_directory(15 + i);
    struct stat stat;
    uint64_t flags = 0;
    must(fstat(source, &stat), "evidence root stat");
    must(ioctl(source, BTRFS_IOC_SUBVOL_GETFLAGS, &flags), "evidence subvolume flags");
    if (stat.st_ino != 256 || flags != BTRFS_SUBVOL_RDONLY) exit(64);
    evidence_sources[i] = source;
  }
}

static void mount_evidence(int map) {
  for (int i = 0; i < evidence_count; ++i) {
    /* Open every destination component without following symlinks. The input
     * directory is already mounted read-only. Never create a point in P or
     * follow a model-authored link while mounting an immutable filesystem. */
    char target[257];
    strcpy(target, evidence_targets[i] + 1);
    int point = open(".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    must(point, "evidence view root");
    char *save = NULL;
    for (char *part = strtok_r(target, "/", &save); part; part = strtok_r(NULL, "/", &save)) {
      int next = openat(point, part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
      must(next, "evidence mount point"); must(close(point), "evidence point close");
      point = next;
    }
    int tree = syscall(SYS_open_tree, evidence_sources[i], "",
      AT_EMPTY_PATH | OPEN_TREE_CLONE | OPEN_TREE_CLOEXEC);
    must(tree, "evidence tree");
    struct mount_attr attr = {
      .attr_set = MOUNT_ATTR_IDMAP | MOUNT_ATTR_RDONLY | MOUNT_ATTR_NOSUID
        | MOUNT_ATTR_NODEV | MOUNT_ATTR_NOEXEC,
      .userns_fd = (uint64_t)map,
    };
    must(syscall(SYS_mount_setattr, tree, "", AT_EMPTY_PATH, &attr, sizeof(attr)), "evidence attributes");
    must(syscall(SYS_move_mount, tree, "", point, "",
      MOVE_MOUNT_F_EMPTY_PATH | MOVE_MOUNT_T_EMPTY_PATH), "evidence mount");
    must(close(tree), "evidence tree close");
    must(close(point), "evidence mount point close");
  }
}
#endif
