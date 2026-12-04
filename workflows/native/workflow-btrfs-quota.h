/* Run-quota parsing, observation and settlement for one held Btrfs root.
 * Shared by the physical broker (socket requests) and the private quota
 * tool (held-descriptor requests). Header-only, like the other native
 * shared units: each program compiles one translation unit. */
#ifndef PI_WORKFLOW_BTRFS_QUOTA_H
#define PI_WORKFLOW_BTRFS_QUOTA_H

#include "workflow-btrfs-broker-common.h"
#include "workflow-storage-policy.h"

#include <linux/btrfs_tree.h>
#include <time.h>

#define QUOTA_REMOVAL_ATTEMPTS 300U
#define QUOTA_REMOVAL_RETRY_NANOSECONDS 100000000L

struct quota_request {
	enum {
		QUOTA_ENSURE,
		QUOTA_INSPECT,
		QUOTA_INSPECT_MEMBER,
		QUOTA_REMOVE,
	} operation;
	char run_id[WORKFLOW_RUN_ID_BYTES + 1];
	uint8_t filesystem_uuid[BTRFS_FSID_SIZE];
	uint8_t metadata_uuid[BTRFS_FSID_SIZE];
	uint64_t qgroup_id;
	uint64_t subvolume_id;
};

struct quota_observation {
	uint64_t status_flags;
	uint64_t referenced;
	uint64_t exclusive;
	uint64_t limit_flags;
	uint64_t maximum_exclusive;
	bool relation;
};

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

static int physical_error(int fd, int error)
{
	char response[128];
	const int length = snprintf(
		response, sizeof(response), "error-v1 %d\n",
		error > 0 ? error : EIO);
	if (length < 1 || (size_t)length >= sizeof(response))
		return EOVERFLOW;
	return write_all(fd, response, (size_t)length);
}

static uint64_t little_u64(const void *input)
{
	const uint8_t *bytes = input;
	uint64_t value = 0;
	for (unsigned int index = 0; index < 8; index++)
		value |= (uint64_t)bytes[index] << (index * 8);
	return value;
}

static int search_one(
	int fd, uint64_t object_id, uint32_t type, uint64_t offset,
	void *output, size_t output_size, bool *found)
{
	struct btrfs_ioctl_search_args arguments = {0};
	arguments.key.tree_id = BTRFS_QUOTA_TREE_OBJECTID;
	arguments.key.min_objectid = object_id;
	arguments.key.max_objectid = object_id;
	arguments.key.min_type = type;
	arguments.key.max_type = type;
	arguments.key.min_offset = offset;
	arguments.key.max_offset = offset;
	arguments.key.max_transid = UINT64_MAX;
	arguments.key.nr_items = 1;
	if (ioctl(fd, BTRFS_IOC_TREE_SEARCH, &arguments) < 0)
		return errno;
	if (arguments.key.nr_items == 0) {
		*found = false;
		return 0;
	}
	struct btrfs_ioctl_search_header *header =
		(struct btrfs_ioctl_search_header *)arguments.buf;
	if (header->objectid != object_id ||
	    header->type != type ||
	    header->offset != offset ||
	    header->len != output_size ||
	    sizeof(*header) + output_size > sizeof(arguments.buf))
		return EPROTO;
	memcpy(output, arguments.buf + sizeof(*header), output_size);
	*found = true;
	return 0;
}

static int relation_exists(
	int fd, uint64_t child, uint64_t parent, bool *found)
{
	struct btrfs_ioctl_search_args arguments = {0};
	arguments.key.tree_id = BTRFS_QUOTA_TREE_OBJECTID;
	arguments.key.min_objectid = child;
	arguments.key.max_objectid = child;
	arguments.key.min_type = BTRFS_QGROUP_RELATION_KEY;
	arguments.key.max_type = BTRFS_QGROUP_RELATION_KEY;
	arguments.key.min_offset = parent;
	arguments.key.max_offset = parent;
	arguments.key.max_transid = UINT64_MAX;
	arguments.key.nr_items = 1;
	if (ioctl(fd, BTRFS_IOC_TREE_SEARCH, &arguments) < 0)
		return errno;
	*found = arguments.key.nr_items == 1;
	if (!*found)
		return 0;
	struct btrfs_ioctl_search_header *header =
		(struct btrfs_ioctl_search_header *)arguments.buf;
	return header->objectid == child &&
	       header->type == BTRFS_QGROUP_RELATION_KEY &&
	       header->offset == parent &&
	       header->len == 0 ? 0 : EPROTO;
}

static int observe_quota(
	int fd, const struct quota_request *request,
	struct quota_observation *observation)
{
	struct btrfs_qgroup_status_item status = {0};
	struct btrfs_qgroup_info_item info = {0};
	struct btrfs_qgroup_limit_item limit = {0};
	bool found = false;
	int error = search_one(
		fd, 0, BTRFS_QGROUP_STATUS_KEY, 0,
		&status, sizeof(status), &found);
	if (error)
		return error;
	if (!found)
		return ENOENT;
	observation->status_flags = little_u64(&status.flags);
	if (!(observation->status_flags & BTRFS_QGROUP_STATUS_FLAG_ON))
		return ENOENT;
	error = search_one(
		fd, 0, BTRFS_QGROUP_INFO_KEY, request->qgroup_id,
		&info, sizeof(info), &found);
	if (error)
		return error;
	if (!found)
		return ENOENT;
	observation->referenced = little_u64(&info.rfer);
	observation->exclusive = little_u64(&info.excl);
	error = search_one(
		fd, 0, BTRFS_QGROUP_LIMIT_KEY, request->qgroup_id,
		&limit, sizeof(limit), &found);
	if (error)
		return error;
	if (!found)
		return ENOENT;
	observation->limit_flags = little_u64(&limit.flags);
	observation->maximum_exclusive =
		little_u64(&limit.max_excl);
	if (request->operation == QUOTA_INSPECT_MEMBER) {
		error = relation_exists(
			fd, request->subvolume_id,
			request->qgroup_id, &found);
		if (error)
			return error;
		observation->relation = found;
	}
	return 0;
}

static int split_quota_request(
	char *bytes, size_t length, struct quota_request *request)
{
	if (length < 2 || bytes[length - 1] != '\n' ||
	    memchr(bytes, '\0', length) != NULL)
		return EPROTO;
	bytes[length - 1] = '\0';
	char *tokens[6] = {0};
	size_t count = 0;
	char *save = NULL;
	for (char *token = strtok_r(bytes, " ", &save);
	     token != NULL; token = strtok_r(NULL, " ", &save)) {
		if (count >= 6)
			return EPROTO;
		tokens[count++] = token;
	}
	if (count < 5 || strcmp(tokens[0], "quota-v2") != 0 ||
	    !workflow_valid_run_id(tokens[2]) ||
	    !broker_parse_uuid(tokens[3], request->filesystem_uuid) ||
	    !broker_parse_uuid(tokens[4], request->metadata_uuid))
		return EINVAL;
	memcpy(
		request->run_id, tokens[2],
		WORKFLOW_RUN_ID_BYTES + 1);
	int error = workflow_run_qgroup_id(
		request->run_id, tokens[3], &request->qgroup_id);
	if (error)
		return error;
	if (strcmp(tokens[1], "ensure") == 0 && count == 5) {
		request->operation = QUOTA_ENSURE;
		return 0;
	}
	if (strcmp(tokens[1], "inspect") == 0 && count == 5) {
		request->operation = QUOTA_INSPECT;
		return 0;
	}
	if (strcmp(tokens[1], "inspect-member") == 0 && count == 6) {
		request->operation = QUOTA_INSPECT_MEMBER;
		return broker_parse_u64(
			tokens[5], 256, (UINT64_C(1) << 48) - 1,
			&request->subvolume_id) ? 0 : EINVAL;
	}
	if (strcmp(tokens[1], "remove") == 0 && count == 5) {
		request->operation = QUOTA_REMOVE;
		return 0;
	}
	return EINVAL;
}

static int apply_quota(
	int root_fd, const struct quota_request *request,
	struct quota_observation *observation)
{
	uint8_t filesystem[BTRFS_FSID_SIZE];
	uint8_t metadata[BTRFS_FSID_SIZE];
	int error = broker_inspect_filesystem(
		root_fd, filesystem, metadata);
	if (!error &&
	    (memcmp(filesystem, request->filesystem_uuid,
		    BTRFS_FSID_SIZE) != 0 ||
	     memcmp(metadata, request->metadata_uuid,
		    BTRFS_FSID_SIZE) != 0))
		error = EXDEV;
	if (error)
		return error;
	if (request->operation == QUOTA_ENSURE) {
		struct btrfs_ioctl_qgroup_create_args create = {
			.create = 1,
			.qgroupid = request->qgroup_id,
		};
		const int created =
			ioctl(root_fd, BTRFS_IOC_QGROUP_CREATE, &create);
		if (created < 0 && errno != EEXIST)
			return errno;
		if (created == 0) {
			struct btrfs_ioctl_qgroup_limit_args limit = {
				.qgroupid = request->qgroup_id,
				.lim = {
					.flags = BTRFS_QGROUP_LIMIT_MAX_EXCL,
					.max_excl =
						WORKFLOW_RUN_QUOTA_MAXIMUM_EXCLUSIVE,
				},
			};
			if (ioctl(
				    root_fd, BTRFS_IOC_QGROUP_LIMIT,
				    &limit) < 0)
				return errno;
		}
	}
	if (request->operation == QUOTA_REMOVE) {
		struct btrfs_ioctl_qgroup_create_args remove = {
			.create = 0,
			.qgroupid = request->qgroup_id,
		};
		if (ioctl(root_fd, BTRFS_IOC_QGROUP_CREATE, &remove) < 0) {
			if (errno != ENOENT)
				return errno;
			struct btrfs_qgroup_status_item status = {0};
			bool found = false;
			error = search_one(
				root_fd, 0, BTRFS_QGROUP_STATUS_KEY, 0,
				&status, sizeof(status), &found);
			if (error || !found)
				return error ? error : ENOENT;
			const uint64_t flags = little_u64(&status.flags);
			if (
				!(flags & BTRFS_QGROUP_STATUS_FLAG_ON) ||
				(flags &
				 (BTRFS_QGROUP_STATUS_FLAG_RESCAN |
				  BTRFS_QGROUP_STATUS_FLAG_INCONSISTENT |
				  BTRFS_QGROUP_STATUS_FLAG_SIMPLE_MODE))
			)
				return EUCLEAN;
		}
		return ioctl(root_fd, BTRFS_IOC_SYNC) < 0 ? errno : 0;
	}
	if (ioctl(root_fd, BTRFS_IOC_SYNC) < 0)
		return errno;
	error = observe_quota(root_fd, request, observation);
	if (error)
		return error;
	if (
		(observation->status_flags &
		 (BTRFS_QGROUP_STATUS_FLAG_RESCAN |
		  BTRFS_QGROUP_STATUS_FLAG_INCONSISTENT |
		  BTRFS_QGROUP_STATUS_FLAG_SIMPLE_MODE)) != 0 ||
		observation->limit_flags != BTRFS_QGROUP_LIMIT_MAX_EXCL ||
		observation->maximum_exclusive !=
			WORKFLOW_RUN_QUOTA_MAXIMUM_EXCLUSIVE ||
		(request->operation == QUOTA_INSPECT_MEMBER &&
		 !observation->relation))
		return EUCLEAN;
	if (observation->exclusive > observation->maximum_exclusive)
		return EDQUOT;
	return 0;
}

static bool retryable_quota_observation(
	const struct quota_request *request, int error)
{
	return request->operation != QUOTA_REMOVE &&
	       (error == ENOENT || error == EUCLEAN);
}

static int settle_quota_accounting(int root_fd)
{
	struct btrfs_ioctl_quota_rescan_args status = {0};
	if (ioctl(
		    root_fd, BTRFS_IOC_QUOTA_RESCAN_STATUS,
		    &status) < 0)
		return errno;
	if (status.flags == 0) {
		struct btrfs_ioctl_quota_rescan_args start = {0};
		if (ioctl(
			    root_fd, BTRFS_IOC_QUOTA_RESCAN,
			    &start) < 0 && errno != EINPROGRESS)
			return errno;
	}
	if (ioctl(root_fd, BTRFS_IOC_QUOTA_RESCAN_WAIT) < 0)
		return errno;
	return 0;
}

static int wait_for_quota(
	int root_fd, const struct quota_request *request,
	struct quota_observation *observation)
{
	if (request->operation == QUOTA_REMOVE) {
		for (unsigned int attempt = 0;
		     attempt < QUOTA_REMOVAL_ATTEMPTS; attempt++) {
			const int error = apply_quota(
				root_fd, request, observation);
			if (error != EBUSY)
				return error;
			if (ioctl(root_fd, BTRFS_IOC_SYNC) < 0)
				return errno;
			struct timespec delay = {
				.tv_nsec =
					QUOTA_REMOVAL_RETRY_NANOSECONDS,
			};
			while (nanosleep(&delay, &delay) < 0)
				if (errno != EINTR)
					return errno;
		}
		return EBUSY;
	}
	const int error = apply_quota(
		root_fd, request, observation);
	if (!retryable_quota_observation(request, error))
		return error;
	const int settle_error = settle_quota_accounting(root_fd);
	return settle_error ? settle_error : apply_quota(
		root_fd, request, observation);
}

static int serve_quota(
	int client, char *bytes, size_t length, int root_fd)
{
	struct quota_request request = {0};
	struct quota_observation observation = {0};
	int error = split_quota_request(bytes, length, &request);
	if (!error)
		error = wait_for_quota(
			root_fd, &request, &observation);
	if (error) {
		(void)physical_error(client, error);
		return 1;
	}
	char response[1024];
	const int response_length = request.operation == QUOTA_REMOVE
		? snprintf(
			response, sizeof(response),
			"{\"ok\":true,\"operation\":\"quota-remove\","
			"\"qgroupId\":\"%" PRIu64 "\",\"synced\":true}\n",
			request.qgroup_id)
		: snprintf(
			response, sizeof(response),
			"{\"ok\":true,\"operation\":\"quota\","
			"\"qgroupId\":\"%" PRIu64 "\","
			"\"statusFlags\":\"%" PRIu64 "\","
			"\"referencedBytes\":\"%" PRIu64 "\","
			"\"exclusiveBytes\":\"%" PRIu64 "\","
			"\"maximumExclusiveBytes\":\"%" PRIu64 "\","
			"\"relation\":%s,\"synced\":true}\n",
			request.qgroup_id, observation.status_flags,
			observation.referenced, observation.exclusive,
			observation.maximum_exclusive,
			observation.relation ? "true" : "false");
	if (response_length < 1 ||
	    (size_t)response_length >= sizeof(response)) {
		(void)physical_error(client, EOVERFLOW);
		return 1;
	}
	return write_all(client, response, (size_t)response_length) ? 1 : 0;
}

#endif
