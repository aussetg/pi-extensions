#define _GNU_SOURCE

#include <errno.h>
#include <dirent.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/btrfs.h>
#include <linux/fs.h>
#include <linux/mount.h>
#include <linux/openat2.h>
#include <linux/stat.h>
#include <sched.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef OPEN_TREE_CLONE
#define OPEN_TREE_CLONE 1
#endif
#ifndef OPEN_TREE_CLOEXEC
#define OPEN_TREE_CLOEXEC O_CLOEXEC
#endif
#ifndef MOVE_MOUNT_F_EMPTY_PATH
#define MOVE_MOUNT_F_EMPTY_PATH 0x00000004
#endif
#ifndef MOUNT_ATTR_RDONLY
#define MOUNT_ATTR_RDONLY 0x00000001
#endif
#ifndef MOUNT_ATTR_IDMAP
#define MOUNT_ATTR_IDMAP 0x00100000
#endif

#define STORAGE_UID 1000U
#define STORAGE_GID 1000U
#define PUBLISHER_UID 2000U
#define PUBLISHER_GID 2000U

struct physical_authority {
	uint8_t filesystem_uuid[BTRFS_FSID_SIZE];
	uint8_t metadata_uuid[BTRFS_FSID_SIZE];
	struct btrfs_ioctl_get_subvol_info_args subvolume;
	uint64_t flags;
};

static const char *failure_stage = "arguments";
static char failure_detail[512];

static void failure(const char *operation, int error)
{
	printf("{\"ok\":false,\"operation\":\"%s\",\"errno\":%d,"
	       "\"stage\":\"%s\",\"detail\":\"%s\","
	       "\"productionAdmission\":false}\n",
	       operation, error > 0 ? error : EIO, failure_stage,
	       failure_detail);
}

static bool safe_absolute_path(const char *value)
{
	const size_t length = strlen(value);
	if (length < 2 || length > 4096 || value[0] != '/' ||
	    value[length - 1] == '/')
		return false;
	const char *component = value + 1;
	for (const char *cursor = component;; cursor++) {
		const char byte = *cursor;
		if (byte != '/' && byte != '\0') {
			if (!((byte >= 'a' && byte <= 'z') ||
			      (byte >= 'A' && byte <= 'Z') ||
			      (byte >= '0' && byte <= '9') ||
			      byte == '.' || byte == '_' || byte == '-' ||
			      byte == '@' || byte == '+'))
				return false;
			continue;
		}
		const size_t size = (size_t)(cursor - component);
		if (size == 0 ||
		    (size == 1 && component[0] == '.') ||
		    (size == 2 && component[0] == '.' &&
		     component[1] == '.'))
			return false;
		if (byte == '\0')
			return true;
		component = cursor + 1;
	}
}

static bool valid_object_name(const char *name)
{
	if (strlen(name) != 36 || memcmp(name, "obj_", 4) != 0)
		return false;
	for (size_t index = 4; index < 36; index++) {
		const char byte = name[index];
		if (!((byte >= '0' && byte <= '9') ||
		      (byte >= 'a' && byte <= 'f')))
			return false;
	}
	return true;
}

static bool safe_relative_path(const char *value)
{
	if (strcmp(value, ".") == 0)
		return true;
	const size_t length = strlen(value);
	if (length < 1 || length > 4096 || value[0] == '/' ||
	    value[length - 1] == '/')
		return false;
	const char *component = value;
	for (const char *cursor = component;; cursor++) {
		const char byte = *cursor;
		if (byte != '/' && byte != '\0') {
			if (!((byte >= 'a' && byte <= 'z') ||
			      (byte >= 'A' && byte <= 'Z') ||
			      (byte >= '0' && byte <= '9') ||
			      byte == '.' || byte == '_' || byte == '-' ||
			      byte == '@' || byte == '+'))
				return false;
			continue;
		}
		const size_t size = (size_t)(cursor - component);
		if (size == 0 ||
		    (size == 1 && component[0] == '.') ||
		    (size == 2 && component[0] == '.' &&
		     component[1] == '.'))
			return false;
		if (byte == '\0')
			return true;
		component = cursor + 1;
	}
}

static bool parse_uuid(const char *text, uint8_t output[BTRFS_UUID_SIZE])
{
	if (strlen(text) != 36)
		return false;
	size_t at = 0;
	for (size_t index = 0; index < 36; index++) {
		if (index == 8 || index == 13 || index == 18 || index == 23) {
			if (text[index] != '-')
				return false;
			continue;
		}
		const char byte = text[index];
		const int nibble = byte >= '0' && byte <= '9'
			? byte - '0'
			: byte >= 'a' && byte <= 'f'
				? byte - 'a' + 10
				: -1;
		if (nibble < 0)
			return false;
		if ((at & 1U) == 0)
			output[at / 2] = (uint8_t)((unsigned int)nibble << 4);
		else
			output[at / 2] |= (uint8_t)nibble;
		at++;
	}
	return at == BTRFS_UUID_SIZE * 2;
}

static bool parse_u64(const char *text, uint64_t *output)
{
	if (*text == '\0' || (*text == '0' && text[1] != '\0'))
		return false;
	errno = 0;
	char *end = NULL;
	const unsigned long long value = strtoull(text, &end, 10);
	if (errno != 0 || end == NULL || *end != '\0')
		return false;
	*output = (uint64_t)value;
	return true;
}

static int open_beneath_root(const char *path)
{
	const int root = open("/", O_PATH | O_DIRECTORY | O_CLOEXEC);
	if (root < 0)
		return -1;
	struct open_how how = {
		.flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW,
		.resolve = RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS |
			   RESOLVE_NO_SYMLINKS,
	};
	const int result = (int)syscall(
		SYS_openat2, root, path + 1, &how, sizeof(how));
	const int saved = errno;
	close(root);
	errno = saved;
	return result;
}

static int open_child(int parent, const char *name, bool cross_mount)
{
	struct open_how how = {
		.flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW,
		.resolve = RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS |
			   RESOLVE_NO_SYMLINKS |
			   (cross_mount ? 0U : RESOLVE_NO_XDEV),
	};
	return (int)syscall(SYS_openat2, parent, name, &how, sizeof(how));
}

static int open_child_path(int parent, const char *name, bool cross_mount)
{
	struct open_how how = {
		.flags = O_PATH | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW,
		.resolve = RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS |
			   RESOLVE_NO_SYMLINKS |
			   (cross_mount ? 0U : RESOLVE_NO_XDEV),
	};
	return (int)syscall(SYS_openat2, parent, name, &how, sizeof(how));
}

static int controlled_parent(
	int fd, uid_t uid, gid_t gid, mode_t mode)
{
	struct stat status;
	if (fstat(fd, &status) < 0)
		return errno;
	if (!S_ISDIR(status.st_mode) || status.st_uid != uid ||
	    status.st_gid != gid || (status.st_mode & 07777) != mode)
		return EPERM;
	return 0;
}

static int inspect_physical(int fd, struct physical_authority *output)
{
	struct btrfs_ioctl_fs_info_args filesystem = {0};
	filesystem.flags = BTRFS_FS_INFO_FLAG_METADATA_UUID;
	if (ioctl(fd, BTRFS_IOC_FS_INFO, &filesystem) < 0)
		return errno;
	if (!(filesystem.flags & BTRFS_FS_INFO_FLAG_METADATA_UUID))
		return EOPNOTSUPP;
	memset(output, 0, sizeof(*output));
	memcpy(output->filesystem_uuid, filesystem.fsid, BTRFS_FSID_SIZE);
	memcpy(output->metadata_uuid, filesystem.metadata_uuid,
	       BTRFS_FSID_SIZE);
	if (ioctl(fd, BTRFS_IOC_GET_SUBVOL_INFO, &output->subvolume) < 0)
		return errno;
	if (ioctl(fd, BTRFS_IOC_SUBVOL_GETFLAGS, &output->flags) < 0)
		return errno;
	return 0;
}

static int validate_physical(
	const struct physical_authority *actual, const char *role, char **argv,
	int authority_index)
{
	uint8_t filesystem[BTRFS_FSID_SIZE];
	uint8_t metadata[BTRFS_FSID_SIZE];
	uint8_t subvolume[BTRFS_UUID_SIZE];
	uint8_t parent[BTRFS_UUID_SIZE];
	uint8_t received[BTRFS_UUID_SIZE];
	uint64_t subvolume_id = 0;
	if (!parse_uuid(argv[authority_index], filesystem) ||
	    !parse_uuid(argv[authority_index + 1], metadata) ||
	    !parse_uuid(argv[authority_index + 2], subvolume) ||
	    !parse_uuid(argv[authority_index + 3], parent) ||
	    !parse_uuid(argv[authority_index + 4], received) ||
	    !parse_u64(argv[authority_index + 5], &subvolume_id))
		return EINVAL;
	failure_stage = "authority-filesystem-uuid";
	if (memcmp(actual->filesystem_uuid, filesystem,
		   BTRFS_FSID_SIZE) != 0)
		return ESTALE;
	failure_stage = "authority-metadata-uuid";
	if (memcmp(actual->metadata_uuid, metadata,
		   BTRFS_FSID_SIZE) != 0)
		return ESTALE;
	failure_stage = "authority-subvolume-uuid";
	if (memcmp(actual->subvolume.uuid, subvolume,
		   BTRFS_UUID_SIZE) != 0)
		return ESTALE;
	failure_stage = "authority-parent-uuid";
	if (memcmp(actual->subvolume.parent_uuid, parent,
		   BTRFS_UUID_SIZE) != 0)
		return ESTALE;
	failure_stage = "authority-received-uuid";
	if (memcmp(actual->subvolume.received_uuid, received,
		   BTRFS_UUID_SIZE) != 0)
		return ESTALE;
	failure_stage = "authority-subvolume-id";
	if (actual->subvolume.treeid != subvolume_id)
		return ESTALE;
	failure_stage = "authority-read-only";
	const bool source_read_only =
		strcmp(role, "proposal") == 0 ||
		strcmp(role, "inventory") == 0;
	if (strcmp(role, "workspace-read-only") == 0) {
		if (!!(actual->flags & BTRFS_SUBVOL_RDONLY))
			return ESTALE;
		return 0;
	}
	if (!!(actual->flags & BTRFS_SUBVOL_RDONLY) != source_read_only)
		return ESTALE;
	return 0;
}

static int statx_fd(int fd, struct statx *output)
{
	memset(output, 0, sizeof(*output));
	const unsigned int requested = STATX_BASIC_STATS | STATX_MNT_ID;
	if (statx(fd, "", AT_EMPTY_PATH | AT_SYMLINK_NOFOLLOW,
		  requested, output) < 0)
		return errno;
	if ((output->stx_mask & requested) != requested)
		return EOPNOTSUPP;
	return 0;
}

static int write_all(int fd, const char *value, size_t length)
{
	while (length > 0) {
		const ssize_t written = write(fd, value, length);
		if (written < 0) {
			if (errno == EINTR)
				continue;
			return errno;
		}
		value += written;
		length -= (size_t)written;
	}
	return 0;
}

static int write_proc_file(pid_t pid, const char *name, const char *value)
{
	char path[128];
	const int length = snprintf(
		path, sizeof(path), "/proc/%ld/%s", (long)pid, name);
	if (length < 1 || (size_t)length >= sizeof(path))
		return EOVERFLOW;
	const int fd = open(path, O_WRONLY | O_CLOEXEC);
	if (fd < 0)
		return errno;
	const int result = write_all(fd, value, strlen(value));
	const int close_error = close(fd) < 0 ? errno : 0;
	return result != 0 ? result : close_error;
}

static int user_namespace(uid_t view_uid, uid_t source_uid,
			  gid_t view_gid, gid_t source_gid,
			  bool map_root_identity)
{
	int ready[2];
	int release[2];
	if (pipe2(ready, O_CLOEXEC) < 0 || pipe2(release, O_CLOEXEC) < 0)
		return -1;
	const pid_t child = fork();
	if (child < 0)
		return -1;
	if (child == 0) {
		close(ready[0]);
		close(release[1]);
		if (unshare(CLONE_NEWUSER) < 0 ||
		    write_all(ready[1], "1", 1) != 0)
			_exit(1);
		char byte;
		const ssize_t count = read(release[0], &byte, 1);
		_exit(count == 1 ? 0 : 1);
	}
	close(ready[1]);
	close(release[0]);
	char byte;
	if (read(ready[0], &byte, 1) != 1) {
		close(ready[0]);
		close(release[1]);
		waitpid(child, NULL, 0);
		errno = EPERM;
		return -1;
	}
	close(ready[0]);
	char uid_map[96];
	char gid_map[96];
	/*
	 * For an idmapped mount, this order presents the on-disk source ID
	 * as the requested view ID.  Reversing it presents overflow IDs.
	 */
	if (snprintf(
		uid_map, sizeof(uid_map), "%s%u %u 1\n",
		map_root_identity ? "0 0 1\n" : "",
		(unsigned int)source_uid, (unsigned int)view_uid) < 1 ||
	    snprintf(
		gid_map, sizeof(gid_map), "%s%u %u 1\n",
		map_root_identity ? "0 0 1\n" : "",
		(unsigned int)source_gid, (unsigned int)view_gid) < 1) {
		errno = EOVERFLOW;
		return -1;
	}
	int error = write_proc_file(child, "setgroups", "deny\n");
	if (error == 0)
		error = write_proc_file(child, "uid_map", uid_map);
	if (error == 0)
		error = write_proc_file(child, "gid_map", gid_map);
	char namespace_path[128];
	snprintf(namespace_path, sizeof(namespace_path),
		 "/proc/%ld/ns/user", (long)child);
	const int namespace_fd = error == 0
		? open(namespace_path, O_RDONLY | O_CLOEXEC)
		: -1;
	const int open_error = namespace_fd < 0 ? errno : 0;
	if (write_all(release[1], "1", 1) != 0 && error == 0)
		error = EIO;
	close(release[1]);
	int status = 0;
	if (waitpid(child, &status, 0) != child && error == 0)
		error = errno;
	if ((!WIFEXITED(status) || WEXITSTATUS(status) != 0) && error == 0)
		error = EPERM;
	if (error != 0 || open_error != 0) {
		if (namespace_fd >= 0)
			close(namespace_fd);
		errno = error != 0 ? error : open_error;
		return -1;
	}
	return namespace_fd;
}

static int validate_view(
	const char *operation, const char *role, int authority_fd,
	int source_fd, int target_parent_fd, const char *target_name,
	char **argv, int authority_index)
{
	failure_stage = "view-open";
	const int view_fd = open_child_path(
		target_parent_fd, target_name, true);
	if (view_fd < 0)
		return errno;
	struct physical_authority source;
	struct statx source_status;
	struct statx view_status;
	struct stat view_native;
	struct statvfs filesystem;
	failure_stage = "view-physical-authority";
	int error = inspect_physical(authority_fd, &source);
	if (error == 0)
		error = validate_physical(
			&source, role, argv, authority_index);
	if (error == 0) {
		failure_stage = "view-stat";
		error = statx_fd(source_fd, &source_status);
	}
	if (error == 0)
		error = statx_fd(view_fd, &view_status);
	if (error == 0 && fstat(view_fd, &view_native) < 0)
		error = errno;
	if (error == 0 && fstatvfs(view_fd, &filesystem) < 0)
		error = errno;
	const bool provider = strcmp(role, "provider") == 0;
	const bool inventory = strcmp(role, "inventory") == 0;
	const bool workspace = strcmp(role, "workspace") == 0;
	const bool workspace_read_only =
		strcmp(role, "workspace-read-only") == 0;
	const uid_t expected_uid =
		source_status.stx_uid == 0
			? source_status.stx_uid
			: provider || inventory || workspace ||
				  workspace_read_only
				? STORAGE_UID : PUBLISHER_UID;
	const gid_t expected_gid =
		source_status.stx_gid == 0
			? source_status.stx_gid
			: provider || inventory || workspace ||
				  workspace_read_only
				? STORAGE_GID : PUBLISHER_GID;
	const bool expected_read_only =
		provider || inventory || workspace_read_only ||
		strcmp(role, "proposal") == 0;
	if (error == 0) {
		failure_stage = "view-shape";
		if (source_status.stx_mnt_id == view_status.stx_mnt_id ||
		    source_status.stx_dev_major != view_status.stx_dev_major ||
		    source_status.stx_dev_minor != view_status.stx_dev_minor ||
		    source_status.stx_ino != view_status.stx_ino ||
		    view_status.stx_uid != expected_uid ||
		    view_status.stx_gid != expected_gid ||
		    !!(filesystem.f_flag & ST_RDONLY) != expected_read_only) {
			snprintf(
				failure_detail, sizeof(failure_detail),
				"sourceMount=%" PRIu64
				";viewMount=%" PRIu64
				";sourceDevice=%u:%u;viewDevice=%u:%u"
				";sourceInode=%" PRIu64
				";viewInode=%" PRIu64
				";viewUid=%u;viewGid=%u;readOnly=%u",
				(uint64_t)source_status.stx_mnt_id,
				(uint64_t)view_status.stx_mnt_id,
				source_status.stx_dev_major,
				source_status.stx_dev_minor,
				view_status.stx_dev_major,
				view_status.stx_dev_minor,
				(uint64_t)source_status.stx_ino,
				(uint64_t)view_status.stx_ino,
				view_status.stx_uid, view_status.stx_gid,
				(unsigned int)!!(
					filesystem.f_flag & ST_RDONLY));
			error = ESTALE;
		}
	}
	if (error == 0) {
		printf("{\"ok\":true,\"operation\":\"%s\",\"role\":\"%s\","
		       "\"sourceMountId\":\"%" PRIu64 "\","
		       "\"viewMountId\":\"%" PRIu64 "\","
		       "\"device\":\"%" PRIu64 "\","
		       "\"deviceMajor\":\"%u\",\"deviceMinor\":\"%u\","
		       "\"inode\":\"%" PRIu64 "\","
		       "\"sourceUid\":\"%u\",\"sourceGid\":\"%u\","
		       "\"viewUid\":\"%u\",\"viewGid\":\"%u\","
		       "\"readOnly\":%s,\"productionAdmission\":false}\n",
		       operation, role,
		       (uint64_t)source_status.stx_mnt_id,
		       (uint64_t)view_status.stx_mnt_id,
		       (uint64_t)view_native.st_dev,
		       view_status.stx_dev_major, view_status.stx_dev_minor,
		       (uint64_t)view_status.stx_ino,
		       source_status.stx_uid, source_status.stx_gid,
		       (unsigned int)view_status.stx_uid,
		       (unsigned int)view_status.stx_gid,
		       expected_read_only ? "true" : "false");
	}
	const int close_error = close(view_fd) < 0 ? errno : 0;
	return error != 0 ? error : close_error;
}

static int directory_empty(int fd)
{
	const int copied = fcntl(fd, F_DUPFD_CLOEXEC, 3);
	if (copied < 0)
		return -1;
	DIR *directory = fdopendir(copied);
	if (!directory) {
		const int saved = errno;
		close(copied);
		errno = saved;
		return -1;
	}
	int result = 1;
	for (;;) {
		errno = 0;
		struct dirent *entry = readdir(directory);
		if (!entry) {
			if (errno)
				result = -1;
			break;
		}
		if (strcmp(entry->d_name, ".") != 0 &&
		    strcmp(entry->d_name, "..") != 0) {
			result = 0;
			break;
		}
	}
	const int saved = errno;
	const int close_error = closedir(directory) < 0 ? errno : 0;
	if (close_error != 0 && result >= 0) {
		errno = close_error;
		return -1;
	}
	errno = saved;
	return result;
}

static int graft_or_inspect(int argc, char **argv, bool create)
{
	const char *operation = create ? "graft-prefix" : "inspect-graft";
	if (argc != 15 ||
	    (strcmp(argv[2], "workspace") != 0 &&
	     strcmp(argv[2], "workspace-read-only") != 0 &&
	     strcmp(argv[2], "inventory") != 0 &&
	     strcmp(argv[2], "proposal") != 0 &&
	     strcmp(argv[2], "candidate") != 0) ||
	    !safe_absolute_path(argv[3]) ||
	    !valid_object_name(argv[4]) ||
	    !safe_relative_path(argv[5]) ||
	    !safe_absolute_path(argv[6]) ||
	    !safe_relative_path(argv[7]))
		return EINVAL;
	uint64_t expected_target_mount = 0;
	if (!parse_u64(argv[8], &expected_target_mount))
		return EINVAL;

	failure_stage = "graft-controlled-paths";
	const int source_parent = open_beneath_root(argv[3]);
	if (source_parent < 0)
		return errno;
	const int target_root = open_beneath_root(argv[6]);
	if (target_root < 0) {
		const int saved = errno;
		close(source_parent);
		return saved;
	}
	int error = controlled_parent(source_parent, 0, 0, 0755);
	const int source_object = error == 0
		? open_child(source_parent, argv[4], false) : -1;
	if (source_object < 0 && error == 0)
		error = errno;
	const int source = error == 0
		? (strcmp(argv[5], ".") == 0
			? dup(source_object)
			: open_child(source_object, argv[5], false))
		: -1;
	if (source < 0 && error == 0)
		error = errno;
	struct physical_authority authority;
	if (error == 0) {
		failure_stage = "graft-source-authority";
		error = inspect_physical(source_object, &authority);
	}
	if (error == 0)
		error = validate_physical(&authority, argv[2], argv, 9);

	struct stat source_status;
	struct statx target_root_status;
	if (error == 0 && fstat(source, &source_status) < 0)
		error = errno;
	if (error == 0) {
		failure_stage = "graft-target-root";
		error = statx_fd(target_root, &target_root_status);
	}
	if (error == 0 &&
	    target_root_status.stx_mnt_id != expected_target_mount)
		error = ESTALE;

	if (error == 0)
		failure_stage = "graft-target-open";
	const int target = error == 0
		? open_child(target_root, argv[7], true) : -1;
	if (target < 0 && error == 0)
		error = errno;
	struct statx target_status;
	if (error == 0)
		error = statx_fd(target, &target_status);
	if (create && error == 0) {
		failure_stage = "graft-empty-target";
		const bool nested_boundary =
			target_status.stx_mnt_id != expected_target_mount &&
			target_status.stx_ino == 2 &&
			target_status.stx_dev_major ==
				target_root_status.stx_dev_major &&
			target_status.stx_dev_minor ==
				target_root_status.stx_dev_minor;
		if (target_status.stx_mnt_id != expected_target_mount &&
		    !nested_boundary) {
			snprintf(
				failure_detail, sizeof(failure_detail),
				"targetMount=%" PRIu64
				";expectedMount=%" PRIu64
				";targetInode=%" PRIu64
				";targetDevice=%u:%u;rootDevice=%u:%u",
				(uint64_t)target_status.stx_mnt_id,
				expected_target_mount,
				(uint64_t)target_status.stx_ino,
				target_status.stx_dev_major,
				target_status.stx_dev_minor,
				target_root_status.stx_dev_major,
				target_root_status.stx_dev_minor);
			error = ESTALE;
		} else {
			const int empty = directory_empty(target);
			if (empty < 0)
				error = errno;
			else if (!empty)
				error = ENOTEMPTY;
		}
	}

	bool attached = false;
	if (create && error == 0) {
		const bool provider = strcmp(argv[2], "provider") == 0;
		const bool inventory = strcmp(argv[2], "inventory") == 0;
		const bool workspace = strcmp(argv[2], "workspace") == 0;
		const bool workspace_read_only =
			strcmp(argv[2], "workspace-read-only") == 0;
		const uid_t view_uid =
			provider || inventory || workspace ||
				workspace_read_only
				? STORAGE_UID : PUBLISHER_UID;
		const gid_t view_gid =
			provider || inventory || workspace ||
				workspace_read_only
				? STORAGE_GID : PUBLISHER_GID;
		failure_stage = "graft-user-namespace";
		const int userns = user_namespace(
			view_uid, STORAGE_UID, view_gid, STORAGE_GID,
			source_status.st_uid == 0 &&
				source_status.st_gid == 0);
		if (userns < 0)
			error = errno;
		const int tree = error == 0
			? (int)syscall(
				SYS_open_tree, source, "",
				AT_EMPTY_PATH | AT_RECURSIVE |
					OPEN_TREE_CLONE | OPEN_TREE_CLOEXEC)
			: -1;
		if (tree < 0 && error == 0)
			error = errno;
		if (error == 0) {
			failure_stage = "graft-apply-idmap";
			struct mount_attr attributes = {
				.attr_set = MOUNT_ATTR_IDMAP |
					((provider || inventory ||
					  workspace_read_only ||
					  strcmp(argv[2], "proposal") == 0)
					 ? MOUNT_ATTR_RDONLY : 0),
				.userns_fd =
					(uint64_t)(unsigned int)userns,
				.propagation = MS_PRIVATE,
			};
			if (syscall(
				SYS_mount_setattr, tree, "",
				AT_EMPTY_PATH | AT_RECURSIVE,
				&attributes, sizeof(attributes)) < 0)
				error = errno;
		}
		if (error == 0) {
			failure_stage = "graft-attach";
			if (syscall(
				SYS_move_mount, tree, "", target_root,
				argv[7], MOVE_MOUNT_F_EMPTY_PATH) < 0)
				error = errno;
			else
				attached = true;
		}
		if (tree >= 0)
			close(tree);
		if (userns >= 0)
			close(userns);
	}
	if (target >= 0)
		close(target);
	if (error == 0) {
		failure_stage = "graft-validate";
		error = validate_view(
			operation, argv[2], source_object, source,
			target_root, argv[7], argv, 9);
	}
	if (error != 0 && attached) {
		const int original = error;
		char target_path[8192];
		const int length = snprintf(
			target_path, sizeof(target_path), "%s/%s",
			argv[6], argv[7]);
		if (length < 1 || (size_t)length >= sizeof(target_path) ||
		    umount2(target_path, MNT_DETACH) < 0)
			error = length < 1 ||
				(size_t)length >= sizeof(target_path)
				? EOVERFLOW : errno;
		else
			error = original;
	}
	if (source >= 0)
		close(source);
	if (source_object >= 0)
		close(source_object);
	close(target_root);
	close(source_parent);
	return error;
}

static int create_or_inspect(
	int argc, char **argv, bool create, bool prefixed)
{
	const char *operation = create
		? (prefixed ? "create-prefix" : "create")
		: (prefixed ? "inspect-prefix" : "inspect");
	const int authority_index = prefixed ? 7 : 6;
	if (argc != (prefixed ? 13 : 12) ||
	    (strcmp(argv[2], "workspace") != 0 &&
	     strcmp(argv[2], "workspace-read-only") != 0 &&
	     strcmp(argv[2], "inventory") != 0 &&
	     strcmp(argv[2], "proposal") != 0 &&
	     strcmp(argv[2], "candidate") != 0) ||
	    !safe_absolute_path(argv[3]) ||
	    !valid_object_name(argv[4]) ||
	    !safe_absolute_path(argv[5]) ||
	    (prefixed && !safe_relative_path(argv[6])))
		return EINVAL;
	const char *target_name = argv[2];
	failure_stage = "controlled-paths";
	const int source_parent = open_beneath_root(argv[3]);
	if (source_parent < 0)
		return errno;
	const int target_parent = open_beneath_root(argv[5]);
	if (target_parent < 0) {
		const int error = errno;
		close(source_parent);
		return error;
	}
	bool attached = false;
	int error = controlled_parent(source_parent, 0, 0, 0755);
	if (error == 0)
		error = controlled_parent(
			target_parent, STORAGE_UID, STORAGE_GID, 0711);
	const int source_object = error == 0
		? open_child(source_parent, argv[4], false) : -1;
	if (source_object < 0 && error == 0)
		error = errno;
	const int source = error == 0
		? (prefixed && strcmp(argv[6], ".") != 0
			? open_child(source_object, argv[6], false)
			: dup(source_object))
		: -1;
	if (source < 0 && error == 0)
		error = errno;
	struct physical_authority authority;
	if (error == 0) {
		failure_stage = "source-inspection";
		error = inspect_physical(source_object, &authority);
	}
	if (error == 0) {
		failure_stage = "source-expected-authority";
		error = validate_physical(
			&authority, argv[2], argv, authority_index);
	}
	struct stat source_status;
	if (error == 0) {
		failure_stage = "source-stat";
		if (fstat(source, &source_status) < 0)
			error = errno;
	}
	if (error == 0) {
		failure_stage = "source-shape";
		const bool expected_read_only =
			strcmp(argv[2], "proposal") == 0 ||
			strcmp(argv[2], "inventory") == 0;
		const bool admitted_ancestor_root =
			(strcmp(argv[2], "inventory") == 0 ||
			 strcmp(argv[2], "proposal") == 0 ||
			 strcmp(argv[2], "candidate") == 0) &&
			source_status.st_uid == 0 &&
			source_status.st_gid == 0;
		if ((!admitted_ancestor_root &&
		     (source_status.st_uid != STORAGE_UID ||
		      source_status.st_gid != STORAGE_GID)) ||
		    !!(authority.flags & BTRFS_SUBVOL_RDONLY) !=
			    expected_read_only)
			error = ESTALE;
	}
	if (create && error == 0) {
		failure_stage = "empty-target";
		const int target = open_child(target_parent, target_name, false);
		if (target < 0)
			error = errno;
		struct stat target_status;
		if (error == 0 && fstat(target, &target_status) < 0)
			error = errno;
		if (error == 0 &&
		    (target_status.st_uid != STORAGE_UID ||
		     target_status.st_gid != STORAGE_GID ||
		     (target_status.st_mode & 07777) != 0700))
			error = EPERM;
		if (target >= 0)
			close(target);
	}
	if (create && error == 0) {
		failure_stage = "user-namespace";
		const bool provider = strcmp(argv[2], "provider") == 0;
		const bool inventory =
			strcmp(argv[2], "inventory") == 0;
		const bool workspace =
			strcmp(argv[2], "workspace") == 0;
		const bool workspace_read_only =
			strcmp(argv[2], "workspace-read-only") == 0;
		const uid_t view_uid =
			provider || inventory || workspace ||
				workspace_read_only
				? STORAGE_UID : PUBLISHER_UID;
		const gid_t view_gid =
			provider || inventory || workspace ||
				workspace_read_only
				? STORAGE_GID : PUBLISHER_GID;
		const int userns = user_namespace(
			view_uid, STORAGE_UID, view_gid, STORAGE_GID,
			source_status.st_uid == 0 &&
				source_status.st_gid == 0);
		if (userns < 0)
			error = errno;
		if (error == 0)
			failure_stage = "clone-mount";
		const int tree = error == 0
			? (int)syscall(
				SYS_open_tree, source, "",
				AT_EMPTY_PATH | AT_RECURSIVE |
				OPEN_TREE_CLONE | OPEN_TREE_CLOEXEC)
			: -1;
		if (tree < 0 && error == 0)
			error = errno;
		if (error == 0) {
			failure_stage = "apply-idmap";
			struct mount_attr attributes = {
				.attr_set = MOUNT_ATTR_IDMAP |
					((strcmp(argv[2], "provider") == 0 ||
					  strcmp(argv[2], "inventory") == 0 ||
					  workspace_read_only ||
					  strcmp(argv[2], "proposal") == 0)
					 ? MOUNT_ATTR_RDONLY : 0),
				.userns_fd = (uint64_t)(unsigned int)userns,
				.propagation = MS_PRIVATE,
			};
			if (syscall(
				SYS_mount_setattr, tree, "",
				AT_EMPTY_PATH | AT_RECURSIVE,
				&attributes, sizeof(attributes)) < 0)
				error = errno;
		}
		if (error == 0)
			failure_stage = "attach-mount";
		if (error == 0) {
			if (syscall(
				SYS_move_mount, tree, "", target_parent,
				target_name, MOVE_MOUNT_F_EMPTY_PATH) < 0)
				error = errno;
			else
				attached = true;
		}
		if (tree >= 0)
			close(tree);
		if (userns >= 0)
			close(userns);
	}
	if (error == 0) {
		failure_stage = "validate-view";
		error = validate_view(
			operation, argv[2], source_object, source,
			target_parent, target_name, argv, authority_index);
	}
	if (error != 0 && attached) {
		const int original = error;
		char target[4200];
		const int length = snprintf(
			target, sizeof(target), "%s/%s", argv[5], target_name);
		if (length < 1 || (size_t)length >= sizeof(target) ||
		    umount2(target, 0) < 0) {
			failure_stage = "rollback-mount";
			error = length < 1 || (size_t)length >= sizeof(target)
				? EOVERFLOW : errno;
		} else {
			error = original;
		}
	}
	if (source >= 0)
		close(source);
	if (source_object >= 0)
		close(source_object);
	close(target_parent);
	close(source_parent);
	return error;
}

static int detach_view(int argc, char **argv)
{
	uint64_t expected_mount = 0;
	if (argc != 5 ||
	    (strcmp(argv[2], "workspace") != 0 &&
	     strcmp(argv[2], "workspace-read-only") != 0 &&
	     strcmp(argv[2], "inventory") != 0 &&
	     strcmp(argv[2], "proposal") != 0 &&
	     strcmp(argv[2], "candidate") != 0) ||
	    !safe_absolute_path(argv[3]) ||
	    !parse_u64(argv[4], &expected_mount))
		return EINVAL;
	const int parent = open_beneath_root(argv[3]);
	if (parent < 0)
		return errno;
	int error = controlled_parent(
		parent, STORAGE_UID, STORAGE_GID, 0711);
	const int view = error == 0
		? open_child_path(parent, argv[2], true) : -1;
	if (view < 0 && error == 0)
		error = errno;
	struct statx state;
	if (error == 0)
		error = statx_fd(view, &state);
	if (error == 0 && state.stx_mnt_id != expected_mount)
		error = ESTALE;
	char target[4200];
	const int length = snprintf(
		target, sizeof(target), "%s/%s", argv[3], argv[2]);
	if (error == 0 &&
	    (length < 1 || (size_t)length >= sizeof(target)))
		error = EOVERFLOW;
	if (view >= 0)
		close(view);
	if (error == 0 && umount2(target, MNT_DETACH) < 0)
		error = errno;
	if (error == 0) {
		const int plain = open_child(parent, argv[2], false);
		if (plain < 0)
			error = errno;
		else
			close(plain);
	}
	close(parent);
	if (error == 0) {
		printf("{\"ok\":true,\"operation\":\"detach\","
		       "\"role\":\"%s\",\"mountId\":\"%" PRIu64 "\","
		       "\"productionAdmission\":false}\n",
		       argv[2], expected_mount);
	}
	return error;
}

static bool fixed_hexadecimal(const char *value, size_t length)
{
	for (size_t index = 0; index < length; index++)
		if (!((value[index] >= '0' && value[index] <= '9') ||
		      (value[index] >= 'a' && value[index] <= 'f')))
			return false;
	return true;
}

static bool fixed_private_id(
	const char *value, const char *prefix, size_t hexadecimal_length)
{
	const size_t prefix_length = strlen(prefix);
	return strlen(value) == prefix_length + hexadecimal_length &&
	       memcmp(value, prefix, prefix_length) == 0 &&
	       fixed_hexadecimal(value + prefix_length, hexadecimal_length);
}

static bool publisher_parent(const char *path)
{
	static const char prefix[] =
		"/run/user/1000/pi-workflow-publisher-";
	const size_t prefix_length = sizeof(prefix) - 1;
	return strlen(path) == prefix_length + 32 &&
	       memcmp(path, prefix, prefix_length) == 0 &&
	       fixed_hexadecimal(path + prefix_length, 32);
}

static int remove_private_contents(
	int directory, unsigned int depth, unsigned int *entries)
{
	if (depth > 64)
		return EOVERFLOW;
	const int copy = dup(directory);
	if (copy < 0)
		return errno;
	DIR *stream = fdopendir(copy);
	if (stream == NULL) {
		const int error = errno;
		close(copy);
		return error;
	}
	int error = 0;
	errno = 0;
	for (struct dirent *entry = readdir(stream);
	     entry != NULL;
	     entry = readdir(stream)) {
		if (strcmp(entry->d_name, ".") == 0 ||
		    strcmp(entry->d_name, "..") == 0)
			continue;
		if (++*entries > 256) {
			error = EOVERFLOW;
			break;
		}
		struct stat state;
		if (fstatat(
			    directory, entry->d_name, &state,
			    AT_SYMLINK_NOFOLLOW) < 0) {
			error = errno;
			break;
		}
		if (S_ISDIR(state.st_mode)) {
			const int child = openat(
				directory, entry->d_name,
				O_RDONLY | O_DIRECTORY | O_CLOEXEC |
					O_NOFOLLOW);
			if (child < 0) {
				error = errno;
				break;
			}
			error = remove_private_contents(
				child, depth + 1, entries);
			const int close_error = close(child) < 0
				? errno : 0;
			if (!error && close_error)
				error = close_error;
			if (!error &&
			    unlinkat(
				    directory, entry->d_name,
				    AT_REMOVEDIR) < 0)
				error = errno;
		} else if (
			depth == 0 && S_ISREG(state.st_mode) &&
			strcmp(entry->d_name, "publisher") == 0 &&
			state.st_size == 0) {
			if (unlinkat(directory, entry->d_name, 0) < 0)
				error = errno;
		} else {
			error = EPERM;
		}
		if (error)
			break;
		errno = 0;
	}
	if (!error && errno != 0)
		error = errno;
	if (closedir(stream) < 0 && !error)
		error = errno;
	return error;
}

static int retire_private_root(int argc, char **argv)
{
	if (argc != 4 || !publisher_parent(argv[2]) ||
	    !fixed_private_id(argv[3], "root-publication_", 32))
		return EINVAL;
	const int parent = open_beneath_root(argv[2]);
	if (parent < 0)
		return errno;
	int error = controlled_parent(
		parent, STORAGE_UID, STORAGE_GID, 0711);
	const int root = error == 0
		? open_child(parent, argv[3], false) : -1;
	if (root < 0 && error == 0) {
		if (errno == ENOENT) {
			close(parent);
			printf(
				"{\"ok\":true,\"operation\":"
				"\"retire-private-root\",\"entryCount\":0,"
				"\"productionAdmission\":false}\n");
			return 0;
		}
		error = errno;
	}
	struct statx parent_state;
	struct statx root_state;
	if (!error)
		error = statx_fd(parent, &parent_state);
	if (!error)
		error = statx_fd(root, &root_state);
	if (!error &&
	    (root_state.stx_mnt_id != parent_state.stx_mnt_id ||
	     root_state.stx_uid != STORAGE_UID ||
	     root_state.stx_gid != STORAGE_GID ||
	     (root_state.stx_mode & 07777U) != 0755U))
		error = ESTALE;
	unsigned int entries = 0;
	if (!error)
		error = remove_private_contents(root, 0, &entries);
	if (root >= 0)
		close(root);
	if (!error && unlinkat(parent, argv[3], AT_REMOVEDIR) < 0)
		error = errno;
	close(parent);
	if (!error) {
		printf("{\"ok\":true,\"operation\":\"retire-private-root\","
		       "\"entryCount\":%u,\"productionAdmission\":false}\n",
		       entries);
	}
	return error;
}

int main(int argc, char **argv)
{
	if (geteuid() != 0 || argc < 2) {
		failure("arguments", EINVAL);
		return 1;
	}
	int error;
	const char *operation = argv[1];
	if (strcmp(operation, "create") == 0)
		error = create_or_inspect(argc, argv, true, false);
	else if (strcmp(operation, "create-prefix") == 0)
		error = create_or_inspect(argc, argv, true, true);
	else if (strcmp(operation, "inspect") == 0)
		error = create_or_inspect(argc, argv, false, false);
	else if (strcmp(operation, "inspect-prefix") == 0)
		error = create_or_inspect(argc, argv, false, true);
	else if (strcmp(operation, "graft-prefix") == 0)
		error = graft_or_inspect(argc, argv, true);
	else if (strcmp(operation, "inspect-graft") == 0)
		error = graft_or_inspect(argc, argv, false);
	else if (strcmp(operation, "detach") == 0)
		error = detach_view(argc, argv);
	else if (strcmp(operation, "retire-private-root") == 0)
		error = retire_private_root(argc, argv);
	else
		error = EINVAL;
	if (error != 0) {
		failure(operation, error);
		return 1;
	}
	return 0;
}
