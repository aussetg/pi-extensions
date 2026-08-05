#ifndef PI_WORKFLOW_BTRFS_BROKER_COMMON_H
#define PI_WORKFLOW_BTRFS_BROKER_COMMON_H

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/btrfs.h>
#include <linux/btrfs_tree.h>
#include <linux/close_range.h>
#include <linux/openat2.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <sys/types.h>
#include <unistd.h>

struct broker_subvolume {
	uint8_t filesystem_uuid[BTRFS_FSID_SIZE];
	uint8_t metadata_uuid[BTRFS_FSID_SIZE];
	struct btrfs_ioctl_get_subvol_info_args subvolume;
	uint64_t subvolume_flags;
};

static volatile sig_atomic_t broker_deadline_expired;

static __attribute__((unused)) void broker_print_error(
	const char *operation, int error)
{
	(void)dprintf(STDOUT_FILENO,
		      "{\"ok\":false,\"operation\":\"%s\",\"errno\":%d}\n",
		      operation, error > 0 ? error : EIO);
}

static int broker_hex_nibble(char value)
{
	if (value >= '0' && value <= '9')
		return value - '0';
	if (value >= 'a' && value <= 'f')
		return value - 'a' + 10;
	return -1;
}

static bool broker_parse_uuid(const char *input,
			      uint8_t output[BTRFS_UUID_SIZE])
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
		const int high = broker_hex_nibble(input[input_at++]);
		const int low = broker_hex_nibble(input[input_at++]);
		if (high < 0 || low < 0 || output_at >= BTRFS_UUID_SIZE)
			return false;
		output[output_at++] = (uint8_t)((high << 4) | low);
	}
	return output_at == BTRFS_UUID_SIZE;
}

static bool broker_uuid_is_zero(const uint8_t value[BTRFS_UUID_SIZE])
{
	static const uint8_t zero[BTRFS_UUID_SIZE] = {0};
	return memcmp(value, zero, sizeof(zero)) == 0;
}

static bool broker_parse_u64(const char *input, uint64_t minimum,
			     uint64_t maximum, uint64_t *output)
{
	if (!input[0] || (input[0] == '0' && input[1] != '\0'))
		return false;
	for (const char *cursor = input; *cursor; cursor++) {
		if (*cursor < '0' || *cursor > '9')
			return false;
	}
	errno = 0;
	char *end = NULL;
	const unsigned long long parsed = strtoull(input, &end, 10);
	if (errno || !end || *end != '\0')
		return false;
	const uint64_t value = (uint64_t)parsed;
	if (value < minimum || value > maximum)
		return false;
	*output = value;
	return true;
}

static int broker_inspect_filesystem(
	int fd,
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

static __attribute__((unused)) int broker_inspect_subvolume(
	int fd, struct broker_subvolume *output)
{
	struct stat status;
	memset(output, 0, sizeof(*output));
	if (fstat(fd, &status) < 0)
		return errno;
	if (!S_ISDIR(status.st_mode))
		return ENOTDIR;
	if ((uint64_t)status.st_ino != BTRFS_FIRST_FREE_OBJECTID)
		return EINVAL;
	if (ioctl(fd, BTRFS_IOC_SUBVOL_GETFLAGS,
		  &output->subvolume_flags) < 0)
		return errno;
	if (output->subvolume_flags & ~BTRFS_SUBVOL_RDONLY)
		return EOPNOTSUPP;
	const int filesystem_error = broker_inspect_filesystem(
		fd, output->filesystem_uuid, output->metadata_uuid);
	if (filesystem_error)
		return filesystem_error;
	/* Positive information-ioctl returns are successful. */
	if (ioctl(fd, BTRFS_IOC_GET_SUBVOL_INFO, &output->subvolume) < 0)
		return errno;
	return 0;
}

static __attribute__((unused)) bool broker_subvolume_matches(
	const struct broker_subvolume *actual,
	const uint8_t filesystem_uuid[BTRFS_FSID_SIZE],
	const uint8_t metadata_uuid[BTRFS_FSID_SIZE],
	const uint8_t subvolume_uuid[BTRFS_UUID_SIZE],
	const uint8_t parent_uuid[BTRFS_UUID_SIZE],
	bool read_only)
{
	return memcmp(actual->filesystem_uuid, filesystem_uuid,
		      BTRFS_FSID_SIZE) == 0 &&
	       memcmp(actual->metadata_uuid, metadata_uuid,
		      BTRFS_FSID_SIZE) == 0 &&
	       memcmp(actual->subvolume.uuid, subvolume_uuid,
		      BTRFS_UUID_SIZE) == 0 &&
	       memcmp(actual->subvolume.parent_uuid, parent_uuid,
		      BTRFS_UUID_SIZE) == 0 &&
	       broker_uuid_is_zero(actual->subvolume.received_uuid) &&
	       !!(actual->subvolume_flags & BTRFS_SUBVOL_RDONLY) == read_only;
}

static __attribute__((unused)) bool broker_valid_object_name(const char *name)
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

static __attribute__((unused)) int broker_open_child(int parent_fd,
						     const char *name)
{
	struct open_how how = {
		.flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW,
		.resolve = RESOLVE_BENEATH | RESOLVE_NO_XDEV |
			   RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS,
	};
	return (int)syscall(SYS_openat2, parent_fd, name, &how, sizeof(how));
}

static int broker_harden_process(unsigned int close_from)
{
	if (prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) < 0)
		return errno;
	if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0)
		return errno;
	struct rlimit core_limit = {
		.rlim_cur = 0,
		.rlim_max = 0,
	};
	if (setrlimit(RLIMIT_CORE, &core_limit) < 0)
		return errno;
	(void)umask(0077);
	(void)close(STDIN_FILENO);
	if (syscall(SYS_close_range, close_from, ~0U,
		    CLOSE_RANGE_UNSHARE) < 0)
		return errno;
	return 0;
}

static __attribute__((unused)) int broker_harden(unsigned int close_from)
{
	if (geteuid() != 0)
		return EPERM;
	return broker_harden_process(close_from);
}

static __attribute__((unused)) int broker_harden_physical_client(
	unsigned int close_from)
{
	uid_t real_uid = 0;
	uid_t effective_uid = 0;
	uid_t saved_uid = 0;
	gid_t real_gid = 0;
	gid_t effective_gid = 0;
	gid_t saved_gid = 0;
	if (getresuid(&real_uid, &effective_uid, &saved_uid) < 0 ||
	    getresgid(&real_gid, &effective_gid, &saved_gid) < 0)
		return errno;
	const bool root =
		real_uid == 0 && effective_uid == 0 && saved_uid == 0 &&
		real_gid == 0 && effective_gid == 0 && saved_gid == 0;
	const bool storage =
		real_uid == 1000 && effective_uid == 1000 &&
		saved_uid == 1000 && real_gid == 1000 &&
		effective_gid == 1000 && saved_gid == 1000;
	if (!root && !storage)
		return EPERM;
	return broker_harden_process(close_from);
}

static void broker_deadline_handler(int signal_number)
{
	(void)signal_number;
	broker_deadline_expired = 1;
}

static __attribute__((unused)) int broker_start_deadline(
	uint64_t milliseconds)
{
	struct sigaction action = {0};
	action.sa_handler = broker_deadline_handler;
	if (sigemptyset(&action.sa_mask) < 0)
		return errno;
	if (sigaction(SIGALRM, &action, NULL) < 0)
		return errno;
	struct itimerval timer = {0};
	timer.it_value.tv_sec = (time_t)(milliseconds / 1000U);
	timer.it_value.tv_usec =
		(suseconds_t)((milliseconds % 1000U) * 1000U);
	broker_deadline_expired = 0;
	if (setitimer(ITIMER_REAL, &timer, NULL) < 0)
		return errno;
	return 0;
}

static __attribute__((unused)) int broker_stop_deadline(void)
{
	struct itimerval timer = {0};
	if (setitimer(ITIMER_REAL, &timer, NULL) < 0)
		return errno;
	return 0;
}

#endif
