#define _GNU_SOURCE

#include "workflow-btrfs-broker-common.h"

#define PARENT_FD 3
#define MINIMUM_DEADLINE_MS 100ULL
#define MAXIMUM_DEADLINE_MS 300000ULL

static int child_subvolume_preflight(int child_fd)
{
	struct btrfs_ioctl_get_subvol_rootref_args references = {0};
	const int result = ioctl(child_fd, BTRFS_IOC_GET_SUBVOL_ROOTREF,
				 &references);
	if (result < 0)
		return errno == EOVERFLOW ? ENOTEMPTY : errno;
	return references.num_items == 0 ? 0 : ENOTEMPTY;
}

int main(int argc, char **argv)
{
	const char *operation = "delete-subvolume";
	if (argc != 11 || strcmp(argv[1], operation) != 0 ||
	    fcntl(PARENT_FD, F_GETFD) < 0 ||
	    !broker_valid_object_name(argv[2]) ||
	    (strcmp(argv[7], "0") != 0 && strcmp(argv[7], "1") != 0)) {
		broker_print_error(operation, EINVAL);
		return 1;
	}

	uint8_t filesystem_uuid[BTRFS_FSID_SIZE];
	uint8_t metadata_uuid[BTRFS_FSID_SIZE];
	uint8_t subvolume_uuid[BTRFS_UUID_SIZE];
	uint8_t parent_uuid[BTRFS_UUID_SIZE];
	uint64_t expected_parent_device;
	uint64_t expected_parent_inode;
	uint64_t deadline_ms;
	if (!broker_parse_uuid(argv[3], filesystem_uuid) ||
	    !broker_parse_uuid(argv[4], metadata_uuid) ||
	    !broker_parse_uuid(argv[5], subvolume_uuid) ||
	    !broker_parse_uuid(argv[6], parent_uuid) ||
	    !broker_parse_u64(argv[8], 1, UINT64_MAX,
			      &expected_parent_device) ||
	    !broker_parse_u64(argv[9], 1, UINT64_MAX,
			      &expected_parent_inode) ||
	    !broker_parse_u64(argv[10], MINIMUM_DEADLINE_MS,
			      MAXIMUM_DEADLINE_MS, &deadline_ms)) {
		broker_print_error(operation, EINVAL);
		return 1;
	}
	const bool expected_read_only = strcmp(argv[7], "1") == 0;

	int error = broker_harden(4);
	if (error) {
		broker_print_error(operation, error);
		return 1;
	}
	struct stat parent_status;
	if (fstat(PARENT_FD, &parent_status) < 0)
		error = errno;
	else if (!S_ISDIR(parent_status.st_mode) ||
		 (uint64_t)parent_status.st_dev != expected_parent_device ||
		 (uint64_t)parent_status.st_ino != expected_parent_inode)
		error = ESTALE;
	uint8_t parent_filesystem[BTRFS_FSID_SIZE];
	uint8_t parent_metadata[BTRFS_FSID_SIZE];
	if (!error)
		error = broker_inspect_filesystem(
			PARENT_FD, parent_filesystem, parent_metadata);
	if (!error &&
	    (memcmp(parent_filesystem, filesystem_uuid,
		    BTRFS_FSID_SIZE) != 0 ||
	     memcmp(parent_metadata, metadata_uuid,
		    BTRFS_FSID_SIZE) != 0))
		error = EXDEV;
	if (error) {
		broker_print_error(operation, error);
		return 1;
	}

	const int child_fd = broker_open_child(PARENT_FD, argv[2]);
	if (child_fd < 0) {
		broker_print_error(operation, errno);
		return 1;
	}
	struct broker_subvolume child;
	error = broker_inspect_subvolume(child_fd, &child);
	if (!error &&
	    !broker_subvolume_matches(&child, filesystem_uuid, metadata_uuid,
				      subvolume_uuid, parent_uuid,
				      expected_read_only))
		error = ESTALE;
	if (!error)
		error = child_subvolume_preflight(child_fd);
	const int close_error = close(child_fd) < 0 ? errno : 0;
	if (!error && close_error)
		error = close_error;
	if (!error) {
		const int named_fd = broker_open_child(PARENT_FD, argv[2]);
		if (named_fd < 0) {
			error = errno;
		} else {
			struct broker_subvolume named;
			error = broker_inspect_subvolume(named_fd, &named);
			if (!error &&
			    !broker_subvolume_matches(
				    &named, filesystem_uuid, metadata_uuid,
				    subvolume_uuid, parent_uuid,
				    expected_read_only))
				error = ESTALE;
			const int named_close_error =
				close(named_fd) < 0 ? errno : 0;
			if (!error && named_close_error)
				error = named_close_error;
		}
	}
	if (error) {
		broker_print_error(operation, error);
		return 1;
	}

	error = broker_start_deadline(deadline_ms);
	if (error) {
		broker_print_error(operation, error);
		return 1;
	}
	struct btrfs_ioctl_vol_args_v2 arguments = {0};
	memcpy(arguments.name, argv[2], strlen(argv[2]) + 1);
	if (ioctl(PARENT_FD, BTRFS_IOC_SNAP_DESTROY_V2, &arguments) < 0)
		error = errno;
	if (broker_deadline_expired)
		error = ETIMEDOUT;
	if (!error) {
		const int remaining = broker_open_child(PARENT_FD, argv[2]);
		if (remaining >= 0) {
			(void)close(remaining);
			error = ESTALE;
		} else if (errno != ENOENT) {
			error = errno;
		}
	}
	if (!error && ioctl(PARENT_FD, BTRFS_IOC_SYNC) < 0)
		error = errno;
	const int timer_error = broker_stop_deadline();
	if (!error && timer_error)
		error = timer_error;
	if (error) {
		broker_print_error(operation, error);
		return 1;
	}

	(void)dprintf(
		STDOUT_FILENO,
		"{\"ok\":true,\"operation\":\"delete-subvolume\","
		"\"name\":\"%s\",\"subvolumeId\":\"%" PRIu64 "\","
		"\"synced\":true}\n",
		argv[2], (uint64_t)child.subvolume.treeid);
	return 0;
}
