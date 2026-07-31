#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/btrfs.h>
#include <linux/openat2.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#define SOURCE_FD 3
#define PARENT_FD 4

struct inspected_subvolume {
	uint8_t filesystem_uuid[BTRFS_FSID_SIZE];
	uint8_t metadata_uuid[BTRFS_FSID_SIZE];
	struct btrfs_ioctl_get_subvol_info_args subvolume;
	uint64_t subvolume_flags;
};

static void print_error(const char *operation, int error)
{
	printf("{\"ok\":false,\"operation\":\"%s\",\"errno\":%d}\n",
	       operation, error > 0 ? error : EIO);
}

static void format_uuid(const uint8_t input[BTRFS_UUID_SIZE], char output[37])
{
	static const char hex[] = "0123456789abcdef";
	static const uint8_t groups[] = {4, 2, 2, 2, 6};
	size_t input_at = 0;
	size_t output_at = 0;

	for (size_t group = 0; group < sizeof(groups); group++) {
		if (group)
			output[output_at++] = '-';
		for (uint8_t byte = 0; byte < groups[group]; byte++) {
			const uint8_t value = input[input_at++];
			output[output_at++] = hex[value >> 4];
			output[output_at++] = hex[value & 0x0f];
		}
	}
	output[output_at] = '\0';
}

static int hex_nibble(char value)
{
	if (value >= '0' && value <= '9')
		return value - '0';
	if (value >= 'a' && value <= 'f')
		return value - 'a' + 10;
	return -1;
}

static bool parse_uuid(const char *input, uint8_t output[BTRFS_UUID_SIZE])
{
	if (strlen(input) != 36)
		return false;

	size_t input_at = 0;
	size_t output_at = 0;
	while (input_at < 36) {
		if (input_at == 8 || input_at == 13 || input_at == 18 ||
		    input_at == 23) {
			if (input[input_at++] != '-')
				return false;
			continue;
		}
		const int high = hex_nibble(input[input_at++]);
		const int low = hex_nibble(input[input_at++]);
		if (high < 0 || low < 0 || output_at >= BTRFS_UUID_SIZE)
			return false;
		output[output_at++] = (uint8_t)((high << 4) | low);
	}
	return output_at == BTRFS_UUID_SIZE;
}

static bool uuid_is_zero(const uint8_t value[BTRFS_UUID_SIZE])
{
	static const uint8_t zero[BTRFS_UUID_SIZE];
	return memcmp(value, zero, sizeof(zero)) == 0;
}

static int inspect_filesystem(int fd,
			      uint8_t filesystem_uuid[BTRFS_FSID_SIZE],
			      uint8_t metadata_uuid[BTRFS_FSID_SIZE])
{
	struct btrfs_ioctl_fs_info_args filesystem = {0};
	filesystem.flags = BTRFS_FS_INFO_FLAG_METADATA_UUID;

	if (ioctl(fd, BTRFS_IOC_FS_INFO, &filesystem) < 0)
		return errno;
	if (!(filesystem.flags & BTRFS_FS_INFO_FLAG_METADATA_UUID))
		return EOPNOTSUPP;

	memcpy(filesystem_uuid, filesystem.fsid, BTRFS_FSID_SIZE);
	memcpy(metadata_uuid, filesystem.metadata_uuid, BTRFS_FSID_SIZE);
	return 0;
}

static int inspect_subvolume(int fd, struct inspected_subvolume *output)
{
	struct stat status;
	memset(output, 0, sizeof(*output));

	if (fstat(fd, &status) < 0)
		return errno;
	if (!S_ISDIR(status.st_mode))
		return ENOTDIR;
	if (ioctl(fd, BTRFS_IOC_SUBVOL_GETFLAGS, &output->subvolume_flags) < 0)
		return errno;
	if (output->subvolume_flags & ~BTRFS_SUBVOL_RDONLY)
		return EOPNOTSUPP;

	const int filesystem_error = inspect_filesystem(
		fd, output->filesystem_uuid, output->metadata_uuid);
	if (filesystem_error)
		return filesystem_error;

	/*
	 * Some Btrfs information ioctls return a positive success value.
	 * Only a negative libc return is failure.
	 */
	if (ioctl(fd, BTRFS_IOC_GET_SUBVOL_INFO, &output->subvolume) < 0)
		return errno;
	return 0;
}

static void print_inspection(const char *operation,
			     const struct inspected_subvolume *value,
			     int snapshot_ioctl_errno)
{
	char filesystem_uuid[37];
	char metadata_uuid[37];
	char subvolume_uuid[37];
	char parent_uuid[37];
	char received_uuid[37];

	format_uuid(value->filesystem_uuid, filesystem_uuid);
	format_uuid(value->metadata_uuid, metadata_uuid);
	format_uuid(value->subvolume.uuid, subvolume_uuid);
	format_uuid(value->subvolume.parent_uuid, parent_uuid);
	format_uuid(value->subvolume.received_uuid, received_uuid);

	printf("{\"ok\":true,\"operation\":\"%s\","
	       "\"format\":\"pi-workflow-btrfs-inspection-v1\","
	       "\"filesystemUuid\":\"%s\","
	       "\"metadataUuid\":\"%s\","
	       "\"subvolumeUuid\":\"%s\","
	       "\"parentUuid\":\"%s\","
	       "\"receivedUuid\":\"%s\","
	       "\"readOnly\":%s,"
	       "\"subvolumeId\":\"%" PRIu64 "\","
	       "\"generation\":\"%" PRIu64 "\","
	       "\"changeTransaction\":\"%" PRIu64 "\","
	       "\"creationTransaction\":\"%" PRIu64 "\","
	       "\"rootItemFlags\":\"%" PRIu64 "\"",
	       operation,
	       filesystem_uuid,
	       metadata_uuid,
	       subvolume_uuid,
	       parent_uuid,
	       received_uuid,
	       value->subvolume_flags & BTRFS_SUBVOL_RDONLY ? "true" : "false",
	       (uint64_t)value->subvolume.treeid,
	       (uint64_t)value->subvolume.generation,
	       (uint64_t)value->subvolume.ctransid,
	       (uint64_t)value->subvolume.otransid,
	       (uint64_t)value->subvolume.flags);
	if (snapshot_ioctl_errno >= 0)
		printf(",\"snapshotIoctlErrno\":%d", snapshot_ioctl_errno);
	printf("}\n");
}

static bool valid_object_name(const char *name)
{
	if (strlen(name) != 36 || memcmp(name, "obj_", 4) != 0)
		return false;
	for (size_t index = 4; index < 36; index++) {
		if (!((name[index] >= '0' && name[index] <= '9') ||
		      (name[index] >= 'a' && name[index] <= 'f')))
			return false;
	}
	return true;
}

static bool valid_leaf_name(const char *name)
{
	const size_t length = strlen(name);
	return length > 0 && length <= 255 && strcmp(name, ".") != 0 &&
	       strcmp(name, "..") != 0 && strchr(name, '/') == NULL;
}

static bool valid_relative_directory(const char *name)
{
	const size_t length = strlen(name);
	if (length == 0 || length > 4096 || name[0] == '/')
		return false;
	if (strcmp(name, ".") == 0)
		return true;

	const char *segment = name;
	for (const char *cursor = name;; cursor++) {
		if (*cursor != '/' && *cursor != '\0')
			continue;
		const size_t segment_length = (size_t)(cursor - segment);
		if (segment_length == 0 ||
		    (segment_length == 1 && segment[0] == '.') ||
		    (segment_length == 2 && segment[0] == '.' &&
		     segment[1] == '.'))
			return false;
		if (*cursor == '\0')
			return true;
		segment = cursor + 1;
	}
}

static int open_child(int parent_fd, const char *name)
{
	struct open_how how = {
		.flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW,
		.resolve = RESOLVE_BENEATH | RESOLVE_NO_XDEV |
			   RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS,
	};
	return (int)syscall(SYS_openat2, parent_fd, name, &how, sizeof(how));
}

static int open_relative_directory(int root_fd, const char *name)
{
	if (strcmp(name, ".") == 0)
		return fcntl(root_fd, F_DUPFD_CLOEXEC, 3);

	struct open_how how = {
		.flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW,
		.resolve = RESOLVE_BENEATH | RESOLVE_NO_XDEV |
			   RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS,
	};
	return (int)syscall(SYS_openat2, root_fd, name, &how, sizeof(how));
}

static int command_inspect(void)
{
	struct inspected_subvolume inspected;
	const int error = inspect_subvolume(SOURCE_FD, &inspected);
	if (error) {
		print_error("inspect", error);
		return 1;
	}
	print_inspection("inspect", &inspected, -1);
	return 0;
}

static int command_snapshot(int argc, char **argv)
{
	if (argc != 8 || !valid_object_name(argv[2])) {
		print_error("snapshot", EINVAL);
		return 1;
	}

	uint8_t expected_filesystem[BTRFS_FSID_SIZE];
	uint8_t expected_metadata[BTRFS_FSID_SIZE];
	uint8_t expected_source[BTRFS_UUID_SIZE];
	if (!parse_uuid(argv[3], expected_filesystem) ||
	    !parse_uuid(argv[4], expected_metadata) ||
	    !parse_uuid(argv[5], expected_source) ||
	    (strcmp(argv[6], "0") != 0 && strcmp(argv[6], "1") != 0) ||
	    (strcmp(argv[7], "0") != 0 && strcmp(argv[7], "1") != 0)) {
		print_error("snapshot", EINVAL);
		return 1;
	}
	const bool expected_source_read_only = strcmp(argv[6], "1") == 0;
	const bool target_read_only = strcmp(argv[7], "1") == 0;

	struct inspected_subvolume source;
	int error = inspect_subvolume(SOURCE_FD, &source);
	if (error) {
		print_error("snapshot", error);
		return 1;
	}
	if (memcmp(source.filesystem_uuid, expected_filesystem,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(source.metadata_uuid, expected_metadata,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(source.subvolume.uuid, expected_source,
		   BTRFS_UUID_SIZE) != 0 ||
	    !uuid_is_zero(source.subvolume.received_uuid) ||
	    !!(source.subvolume_flags & BTRFS_SUBVOL_RDONLY) !=
		    expected_source_read_only) {
		print_error("snapshot", ESTALE);
		return 1;
	}

	uint8_t parent_filesystem[BTRFS_FSID_SIZE];
	uint8_t parent_metadata[BTRFS_FSID_SIZE];
	error = inspect_filesystem(PARENT_FD, parent_filesystem, parent_metadata);
	if (error) {
		print_error("snapshot", error);
		return 1;
	}
	if (memcmp(parent_filesystem, expected_filesystem,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(parent_metadata, expected_metadata,
		   BTRFS_FSID_SIZE) != 0) {
		print_error("snapshot", EXDEV);
		return 1;
	}

	struct btrfs_ioctl_vol_args_v2 arguments = {0};
	arguments.fd = SOURCE_FD;
	arguments.flags = target_read_only ? BTRFS_SUBVOL_RDONLY : 0;
	memcpy(arguments.name, argv[2], strlen(argv[2]) + 1);

	int snapshot_ioctl_errno = 0;
	if (ioctl(PARENT_FD, BTRFS_IOC_SNAP_CREATE_V2, &arguments) < 0)
		snapshot_ioctl_errno = errno;

	const int target_fd = open_child(PARENT_FD, argv[2]);
	if (target_fd < 0) {
		print_error("snapshot",
			    snapshot_ioctl_errno ? snapshot_ioctl_errno : errno);
		return 1;
	}

	struct inspected_subvolume target;
	error = inspect_subvolume(target_fd, &target);
	const int close_error = close(target_fd) < 0 ? errno : 0;
	if (error || close_error) {
		print_error("snapshot", error ? error : close_error);
		return 1;
	}
	if (memcmp(target.filesystem_uuid, expected_filesystem,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(target.metadata_uuid, expected_metadata,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(target.subvolume.parent_uuid, expected_source,
		   BTRFS_UUID_SIZE) != 0 ||
	    memcmp(target.subvolume.uuid, expected_source,
		   BTRFS_UUID_SIZE) == 0 ||
	    !uuid_is_zero(target.subvolume.received_uuid) ||
	    !!(target.subvolume_flags & BTRFS_SUBVOL_RDONLY) !=
		    target_read_only) {
		print_error("snapshot", ESTALE);
		return 1;
	}

	print_inspection("snapshot", &target, snapshot_ioctl_errno);
	return 0;
}

static int command_sync(void)
{
	uint8_t filesystem_uuid[BTRFS_FSID_SIZE];
	uint8_t metadata_uuid[BTRFS_FSID_SIZE];
	const int inspection_error = inspect_filesystem(
		SOURCE_FD, filesystem_uuid, metadata_uuid);
	if (inspection_error) {
		print_error("sync", inspection_error);
		return 1;
	}
	if (ioctl(SOURCE_FD, BTRFS_IOC_SYNC) < 0) {
		print_error("sync", errno);
		return 1;
	}
	printf("{\"ok\":true,\"operation\":\"sync\"}\n");
	return 0;
}

static int command_children(void)
{
	struct inspected_subvolume source;
	const int inspection_error = inspect_subvolume(SOURCE_FD, &source);
	if (inspection_error) {
		print_error("children", inspection_error);
		return 1;
	}

	struct btrfs_ioctl_get_subvol_rootref_args references = {0};
	const int result = ioctl(
		SOURCE_FD, BTRFS_IOC_GET_SUBVOL_ROOTREF, &references);
	if (result < 0 && errno != EOVERFLOW) {
		print_error("children", errno);
		return 1;
	}

	printf("{\"ok\":true,\"operation\":\"children\","
	       "\"hasChildren\":%s,\"visibleCount\":%u",
	       references.num_items ? "true" : "false",
	       references.num_items);
	if (references.num_items) {
		printf(",\"firstSubvolumeId\":\"%" PRIu64 "\","
		       "\"firstDirectoryId\":\"%" PRIu64 "\"",
		       (uint64_t)references.rootref[0].treeid,
		       (uint64_t)references.rootref[0].dirid);
	}
	printf("}\n");
	return 0;
}

static int command_rename(int argc, char **argv)
{
	if (argc != 12 ||
	    (strcmp(argv[2], "exchange") != 0 &&
	     strcmp(argv[2], "noreplace") != 0) ||
	    (strcmp(argv[8], "0") != 0 && strcmp(argv[8], "1") != 0) ||
	    !valid_relative_directory(argv[9]) ||
	    !valid_leaf_name(argv[10]) || !valid_leaf_name(argv[11]) ||
	    strcmp(argv[10], argv[11]) == 0) {
		print_error("rename", EINVAL);
		return 1;
	}

	uint8_t expected_filesystem[BTRFS_FSID_SIZE];
	uint8_t expected_metadata[BTRFS_FSID_SIZE];
	uint8_t expected_subvolume[BTRFS_UUID_SIZE];
	uint8_t expected_parent[BTRFS_UUID_SIZE];
	uint8_t expected_received[BTRFS_UUID_SIZE];
	if (!parse_uuid(argv[3], expected_filesystem) ||
	    !parse_uuid(argv[4], expected_metadata) ||
	    !parse_uuid(argv[5], expected_subvolume) ||
	    !parse_uuid(argv[6], expected_parent) ||
	    !parse_uuid(argv[7], expected_received)) {
		print_error("rename", EINVAL);
		return 1;
	}
	const bool expected_read_only = strcmp(argv[8], "1") == 0;

	struct inspected_subvolume root;
	int error = inspect_subvolume(SOURCE_FD, &root);
	if (error) {
		print_error("rename", error);
		return 1;
	}
	if (memcmp(root.filesystem_uuid, expected_filesystem,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(root.metadata_uuid, expected_metadata,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(root.subvolume.uuid, expected_subvolume,
		   BTRFS_UUID_SIZE) != 0 ||
	    memcmp(root.subvolume.parent_uuid, expected_parent,
		   BTRFS_UUID_SIZE) != 0 ||
	    memcmp(root.subvolume.received_uuid, expected_received,
		   BTRFS_UUID_SIZE) != 0 ||
	    !!(root.subvolume_flags & BTRFS_SUBVOL_RDONLY) !=
		    expected_read_only) {
		print_error("rename", ESTALE);
		return 1;
	}

	const int parent_fd = open_relative_directory(SOURCE_FD, argv[9]);
	if (parent_fd < 0) {
		print_error("rename", errno);
		return 1;
	}
	const unsigned int flags = strcmp(argv[2], "exchange") == 0
		? RENAME_EXCHANGE
		: RENAME_NOREPLACE;
	if (syscall(SYS_renameat2, parent_fd, argv[10], parent_fd, argv[11],
		    flags) < 0)
		error = errno;
	const int close_error = close(parent_fd) < 0 ? errno : 0;
	if (error || close_error) {
		print_error("rename", error ? error : close_error);
		return 1;
	}

	printf("{\"ok\":true,\"operation\":\"rename\",\"mode\":\"%s\"}\n",
	       argv[2]);
	return 0;
}

int main(int argc, char **argv)
{
	if (argc < 2 || fcntl(SOURCE_FD, F_GETFD) < 0) {
		print_error("arguments", EINVAL);
		return 1;
	}
	if (strcmp(argv[1], "inspect") == 0 && argc == 2)
		return command_inspect();
	if (strcmp(argv[1], "snapshot") == 0 &&
	    fcntl(PARENT_FD, F_GETFD) >= 0)
		return command_snapshot(argc, argv);
	if (strcmp(argv[1], "sync") == 0 && argc == 2)
		return command_sync();
	if (strcmp(argv[1], "children") == 0 && argc == 2)
		return command_children();
	if (strcmp(argv[1], "rename") == 0)
		return command_rename(argc, argv);

	print_error("arguments", EINVAL);
	return 1;
}
