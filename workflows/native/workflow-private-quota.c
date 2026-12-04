/* Root-only held-descriptor quota entry. No service-name or supplied-path
 * authorization. Uses the same bounded quota parser and UAPI as the broker. */
#define _GNU_SOURCE

#include "workflow-btrfs-quota.h"

#ifndef WORKFLOW_PRIVATE_SCRATCH_MAXIMUM_REFERENCED
#define WORKFLOW_PRIVATE_SCRATCH_MAXIMUM_REFERENCED UINT64_C(268435456)
#endif

/* Absence is accepted only after validating the held filesystem and reading
 * kernel quota status. Permissions, I/O errors and unsupported quota modes
 * are not permission to run unmetered. Never enable filesystem quotas. */
static int quota_enabled(int fd, const struct quota_request *request, bool *enabled)
{
	uint8_t filesystem[BTRFS_FSID_SIZE], metadata[BTRFS_FSID_SIZE];
	int error = broker_inspect_filesystem(fd, filesystem, metadata);
	if (error) return error;
	if (memcmp(filesystem, request->filesystem_uuid, BTRFS_FSID_SIZE) ||
	    memcmp(metadata, request->metadata_uuid, BTRFS_FSID_SIZE)) return EXDEV;
	struct btrfs_qgroup_status_item status = {0};
	bool found = false;
	error = search_one(fd, 0, BTRFS_QGROUP_STATUS_KEY, 0, &status, sizeof(status), &found);
	if (error == ENOENT || error == ENOTCONN) {
		*enabled = false;
		return 0;
	}
	if (error) return error;
	uint64_t flags = little_u64(&status.flags);
	*enabled = found && (flags & BTRFS_QGROUP_STATUS_FLAG_ON);
	if (*enabled && (flags & BTRFS_QGROUP_STATUS_FLAG_SIMPLE_MODE)) return EUCLEAN;
	return 0;
}

/* Fixed child of a root-held workspace. Scratch has its own referenced-byte
 * ceiling as well as the run parent: reflinking cannot evade its leaf limit.
 * Root lifecycle records deliberately stay on the enclosing filesystem. */
static int scratch(int argc, char **argv)
{
	if (argc != 6 ||
	    (strcmp(argv[2], "create") && strcmp(argv[2], "inspect")))
		return EINVAL;
	struct quota_request request = { .operation = QUOTA_ENSURE };
	if (!workflow_valid_run_id(argv[3]) ||
	    !broker_parse_uuid(argv[4], request.filesystem_uuid) ||
	    !broker_parse_uuid(argv[5], request.metadata_uuid))
		return EINVAL;
	memcpy(request.run_id, argv[3], sizeof(request.run_id));
	int error = workflow_run_qgroup_id(argv[3], argv[4], &request.qgroup_id);
	struct quota_observation run = {0};
	bool enabled = false;
	if (!error) error = quota_enabled(3, &request, &enabled);
	/* Inspection must never recreate a removed parent quota. */
	if (!strcmp(argv[2], "inspect")) request.operation = QUOTA_INSPECT;
	if (!error && enabled) error = wait_for_quota(3, &request, &run);
	if (error) return error;
	if (!strcmp(argv[2], "create")) {
		uint8_t bytes[sizeof(struct btrfs_qgroup_inherit) + sizeof(uint64_t)] = {0};
		struct btrfs_qgroup_inherit *inheritance = (struct btrfs_qgroup_inherit *)bytes;
		inheritance->num_qgroups = 1;
		inheritance->qgroups[0] = request.qgroup_id;
		struct btrfs_ioctl_vol_args_v2 create = {
			.flags = enabled ? BTRFS_SUBVOL_QGROUP_INHERIT : 0,
			.size = enabled ? sizeof(bytes) : 0,
			.qgroup_inherit = enabled ? inheritance : NULL,
		};
		memcpy(create.name, "scratch", sizeof("scratch"));
		mode_t previous = umask(077);
		int result = ioctl(3, BTRFS_IOC_SUBVOL_CREATE_V2, &create);
		error = result < 0 ? errno : 0;
		umask(previous);
		/* A partial previous attempt is retained, never adopted or reset. */
		if (error) return error;
	}
	int fd = openat(3, "scratch", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
	if (fd < 0) return errno;
	struct stat st;
	struct btrfs_ioctl_get_subvol_info_args info = {0};
	uint64_t flags = 0;
	if (fstat(fd, &st) < 0 || ioctl(fd, BTRFS_IOC_GET_SUBVOL_INFO, &info) < 0 ||
	    ioctl(fd, BTRFS_IOC_SUBVOL_GETFLAGS, &flags) < 0)
		error = errno;
	if (!error && (st.st_uid || st.st_gid || (st.st_mode & 07777) != 0700 ||
	    st.st_ino != 256 || info.treeid < 256))
		error = EACCES;
	if (!error && enabled && !strcmp(argv[2], "create")) {
		struct btrfs_ioctl_qgroup_limit_args limit = {
			.qgroupid = info.treeid,
			.lim = { .flags = BTRFS_QGROUP_LIMIT_MAX_RFER,
				.max_rfer = WORKFLOW_PRIVATE_SCRATCH_MAXIMUM_REFERENCED },
		};
		if (ioctl(fd, BTRFS_IOC_QGROUP_LIMIT, &limit) < 0) error = errno;
	}
	if (!error && !strcmp(argv[2], "create") && (fsync(fd) < 0 || fsync(3) < 0)) error = errno;
	if (!error && ioctl(fd, BTRFS_IOC_SYNC) < 0) error = errno;
	struct btrfs_qgroup_limit_item limit = {0};
	struct btrfs_qgroup_info_item usage = {0};
	bool found = false, relation = false;
	if (!error && enabled) error = search_one(fd, 0, BTRFS_QGROUP_LIMIT_KEY, info.treeid, &limit, sizeof(limit), &found);
	if (!error && enabled && (!found || little_u64(&limit.flags) != BTRFS_QGROUP_LIMIT_MAX_RFER ||
	    little_u64(&limit.max_rfer) != WORKFLOW_PRIVATE_SCRATCH_MAXIMUM_REFERENCED)) error = EUCLEAN;
	if (!error && enabled) error = search_one(fd, 0, BTRFS_QGROUP_INFO_KEY, info.treeid, &usage, sizeof(usage), &found);
	if (!error && enabled && !found) error = EUCLEAN;
	if (!error && enabled) error = relation_exists(fd, info.treeid, request.qgroup_id, &relation);
	if (!error && enabled && !relation) error = EUCLEAN;
	if (!error && enabled && little_u64(&usage.rfer) > WORKFLOW_PRIVATE_SCRATCH_MAXIMUM_REFERENCED) error = EDQUOT;
	if (!error && enabled) {
		/* Recheck traditional, settled parent accounting after the ioctl. */
		request.operation = QUOTA_INSPECT_MEMBER;
		request.subvolume_id = info.treeid;
		error = wait_for_quota(fd, &request, &run);
	}
	if (!error) {
		char uuid[37];
		snprintf(uuid, sizeof(uuid),
			"%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x",
			info.uuid[0], info.uuid[1], info.uuid[2], info.uuid[3],
			info.uuid[4], info.uuid[5], info.uuid[6], info.uuid[7],
			info.uuid[8], info.uuid[9], info.uuid[10], info.uuid[11],
			info.uuid[12], info.uuid[13], info.uuid[14], info.uuid[15]);
		printf("{\"format\":\"pi-workflow-private-scratch\","
			"\"subvolumeId\":\"%" PRIu64 "\",\"subvolumeUuid\":\"%s\","
			"\"mode\":\"%s\",\"readOnly\":%s,",
			(uint64_t)info.treeid, uuid, enabled ? "qgroup" : "unlimited",
			(flags & BTRFS_SUBVOL_RDONLY) ? "true" : "false");
		if (enabled) printf(
			"\"qgroupId\":\"%" PRIu64 "\",\"maximumReferencedBytes\":\"%" PRIu64 "\","
			"\"referencedBytes\":\"%" PRIu64 "\"}\n",
			request.qgroup_id, (uint64_t)WORKFLOW_PRIVATE_SCRATCH_MAXIMUM_REFERENCED, little_u64(&usage.rfer));
		else printf("\"qgroupId\":null,\"maximumReferencedBytes\":null,\"referencedBytes\":null}\n");
	}
	if (close(fd) && !error) error = errno;
	return error;
}

int main(int argc, char **argv)
{
	struct stat st;
	if (geteuid() || (argc != 6 && argc != 7) ||
	    fstat(3, &st) || !S_ISDIR(st.st_mode) || st.st_uid || st.st_gid ||
	    (st.st_mode & 07777) != 0700) return 64;
	if (!strcmp(argv[1], "scratch")) {
		int error = scratch(argc, argv);
		if (error) { (void)physical_error(1, error); return 1; }
		return 0;
	}
	if (strcmp(argv[1], "quota")) return 64;
	char request[1024];
	int n = snprintf(request, sizeof(request), "quota-v2 %s %s %s %s%s%s\n",
		argv[2], argv[3], argv[4], argv[5], argc == 7 ? " " : "", argc == 7 ? argv[6] : "");
	if (n <= 0 || (size_t)n >= sizeof(request)) return 64;
	struct quota_request parsed = {0};
	bool enabled = false;
	int error = split_quota_request(request, (size_t)n, &parsed);
	if (!error) error = quota_enabled(3, &parsed, &enabled);
	if (!error && !enabled) {
		if (ioctl(3, BTRFS_IOC_SYNC) < 0) error = errno;
		else {
			printf("{\"ok\":true,\"operation\":\"quota\",\"mode\":\"unlimited\",\"synced\":true}\n");
			return 0;
		}
	}
	if (error) { (void)physical_error(1, error); return 1; }
	/* The parser consumes its buffer. Recreate it for the shared qgroup path. */
	n = snprintf(request, sizeof(request), "quota-v2 %s %s %s %s%s%s\n",
		argv[2], argv[3], argv[4], argv[5], argc == 7 ? " " : "", argc == 7 ? argv[6] : "");
	if (n <= 0 || (size_t)n >= sizeof(request)) return 64;
	return serve_quota(1, request, (size_t)n, 3);
}
