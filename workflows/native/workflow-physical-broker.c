#define _GNU_SOURCE

#include "workflow-btrfs-broker-common.h"
#include "workflow-storage-policy.h"

#include <linux/capability.h>
#include <linux/btrfs_tree.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>

#define LISTEN_FD 3
#define MAXIMUM_REQUEST_BYTES (64U * 1024U)
#define MAXIMUM_RESPONSE_BYTES (64U * 1024U)
#define MINIMUM_DEADLINE_MS 100ULL
#define MAXIMUM_DEADLINE_MS 300000ULL
#define PHYSICAL_SOCKET_PATH "/run/pi-workflows/physical.sock"
#define IDMAP_WORKER_PATH \
	"/usr/lib/pi-workflows/launcher/workflow-idmap-mount-worker"
#define SEND_WORKER_PATH \
	"/usr/lib/pi-workflows/launcher/workflow-btrfs-send-broker-worker"
#define BTRFS_WORKER_PATH \
	"/usr/lib/pi-workflows/launcher/workflow-btrfs-helper-worker"
#define INVENTORY_WORKER_PATH \
	"/usr/lib/pi-workflows/launcher/workflow-proposal-inventory-runner-worker"
#define PUBLISHER_WORKER_PATH \
	"/usr/lib/pi-workflows/launcher/workflow-proposal-publisher-runner-worker"
#define SYSTEMD_WORKER_PATH \
	"/usr/lib/pi-workflows/launcher/workflow-systemd-manager-worker"
#define MAXIMUM_DESCRIPTORS 8U
#define QUOTA_REMOVAL_ATTEMPTS 300U
#define QUOTA_REMOVAL_RETRY_NANOSECONDS 100000000L

struct retirement_request {
	char *name;
	uint8_t filesystem_uuid[BTRFS_FSID_SIZE];
	uint8_t metadata_uuid[BTRFS_FSID_SIZE];
	uint8_t subvolume_uuid[BTRFS_UUID_SIZE];
	uint8_t parent_uuid[BTRFS_UUID_SIZE];
	bool read_only;
	uint64_t parent_device;
	uint64_t parent_inode;
	uint64_t deadline_ms;
};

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

static int write_all(int fd, const char *value, size_t length);
static int physical_error(int fd, int error);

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

static int qgroups_enabled(int fd, bool *enabled)
{
	struct btrfs_qgroup_status_item status = {0};
	bool found = false;
	const int error = search_one(
		fd, 0, BTRFS_QGROUP_STATUS_KEY, 0,
		&status, sizeof(status), &found);
	if (error == ENOENT || error == ENOTCONN) {
		*enabled = false;
		return 0;
	}
	if (error)
		return error;
	*enabled = found &&
		(little_u64(&status.flags) &
		 BTRFS_QGROUP_STATUS_FLAG_ON) != 0;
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

static void serve_quota(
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
		return;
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
		return;
	}
	(void)write_all(client, response, (size_t)response_length);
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

static int worker_error(int fd, int error)
{
	uint8_t response[256] = {1U};
	const int length = snprintf(
		(char *)response + 1, sizeof(response) - 1,
		"{\"ok\":false,\"operation\":\"physical-worker\","
		"\"stage\":\"broker\",\"errno\":%d,"
		"\"productionAdmission\":false}\n",
		error > 0 ? error : EIO);
	if (length < 1 || (size_t)length >= sizeof(response) - 1)
		return EOVERFLOW;
	return write_all(
		fd, (const char *)response, (size_t)length + 1);
}

static int inherited_listener(void)
{
	const char *listen_pid = getenv("LISTEN_PID");
	const char *listen_fds = getenv("LISTEN_FDS");
	char expected_pid[32];
	const int length = snprintf(
		expected_pid, sizeof(expected_pid), "%ld", (long)getpid());
	if (length < 1 || (size_t)length >= sizeof(expected_pid) ||
	    listen_pid == NULL || strcmp(listen_pid, expected_pid) != 0 ||
	    listen_fds == NULL || strcmp(listen_fds, "1") != 0)
		return -1;

	struct stat status;
	int accepting = 0;
	int socket_type = 0;
	socklen_t accepting_length = sizeof(accepting);
	socklen_t type_length = sizeof(socket_type);
	struct sockaddr_un local = {0};
	socklen_t local_length = sizeof(local);
	if (fstat(LISTEN_FD, &status) < 0 || !S_ISSOCK(status.st_mode) ||
	    getsockopt(
		    LISTEN_FD, SOL_SOCKET, SO_ACCEPTCONN,
		    &accepting, &accepting_length) < 0 ||
	    getsockopt(
		    LISTEN_FD, SOL_SOCKET, SO_TYPE,
		    &socket_type, &type_length) < 0 ||
	    accepting_length != sizeof(accepting) || accepting != 1 ||
	    type_length != sizeof(socket_type) ||
	    socket_type != SOCK_SEQPACKET ||
	    getsockname(
		    LISTEN_FD, (struct sockaddr *)&local,
		    &local_length) < 0 ||
	    local.sun_family != AF_UNIX ||
	    strcmp(local.sun_path, PHYSICAL_SOCKET_PATH) != 0)
		return -1;
	(void)unsetenv("LISTEN_PID");
	(void)unsetenv("LISTEN_FDS");
	(void)unsetenv("LISTEN_FDNAMES");
	return LISTEN_FD;
}

static int exact_capabilities(void)
{
	struct __user_cap_header_struct header = {
		.version = _LINUX_CAPABILITY_VERSION_3,
		.pid = 0,
	};
	struct __user_cap_data_struct data[_LINUX_CAPABILITY_U32S_3] = {0};
	if (syscall(SYS_capget, &header, data) < 0)
		return errno;
	const uint32_t expected_capabilities[2] = {
		CAP_TO_MASK(CAP_CHOWN) |
			CAP_TO_MASK(CAP_DAC_OVERRIDE) |
			CAP_TO_MASK(CAP_DAC_READ_SEARCH) |
			CAP_TO_MASK(CAP_FOWNER) |
			CAP_TO_MASK(CAP_SETGID) |
			CAP_TO_MASK(CAP_SETFCAP) |
			CAP_TO_MASK(CAP_SETPCAP) |
			CAP_TO_MASK(CAP_SETUID) |
			CAP_TO_MASK(CAP_SYS_ADMIN),
		0U,
	};
	for (unsigned int at = 0; at < _LINUX_CAPABILITY_U32S_3; at++) {
		const uint32_t expected = expected_capabilities[at];
		if (data[at].effective != expected ||
		    data[at].permitted != expected ||
		    (data[at].inheritable & ~expected) != 0U) {
			(void)dprintf(
				STDERR_FILENO,
				"physical broker: capability set %u: "
				"%08" PRIx32 " %08" PRIx32 " %08" PRIx32
				" expected %08" PRIx32 "\n",
				at, data[at].effective, data[at].permitted,
				data[at].inheritable, expected);
			return EPERM;
		}
	}
	return 0;
}

static int validate_peer(
	int fd, char run_id[WORKFLOW_RUN_ID_BYTES + 1],
	bool *root_peer)
{
	struct ucred peer = {0};
	socklen_t length = sizeof(peer);
	if (getsockopt(
		    fd, SOL_SOCKET, SO_PEERCRED,
		    &peer, &length) < 0)
		return errno;
	if (length != sizeof(peer) || peer.pid < 1)
		return EPERM;
	*root_peer = peer.uid == 0 && peer.gid == 0;
	run_id[0] = '\0';
	if (*root_peer)
		return 0;
	if (peer.uid != 1000 || peer.gid != 1000)
		return EPERM;
	char target[64];
	const int target_length = snprintf(
		target, sizeof(target), "/proc/%ld/cgroup",
		(long)peer.pid);
	if (target_length < 1 ||
	    (size_t)target_length >= sizeof(target))
		return EOVERFLOW;
	const int cgroup = open(
		target, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
	if (cgroup < 0)
		return errno;
	char bytes[512];
	const ssize_t count = read(cgroup, bytes, sizeof(bytes) - 1);
	const int saved = errno;
	(void)close(cgroup);
	if (count < 1)
		return count < 0 ? saved : EPROTO;
	bytes[count] = '\0';
	static const char prefix[] =
		"0::/system.slice/pi-workflow-proposal-coordinator-";
	const size_t prefix_length = sizeof(prefix) - 1;
	static const char ordinary_prefix[] =
		"/pi-workflow-coordinator-";
	const size_t ordinary_prefix_length =
		sizeof(ordinary_prefix) - 1;
	static const char suffix[] = ".service\n";
	const size_t suffix_length = sizeof(suffix) - 1;
	size_t id_at;
	if ((size_t)count == prefix_length + 32 + suffix_length &&
	    memcmp(bytes, prefix, prefix_length) == 0 &&
	    memcmp(bytes + prefix_length + 32,
		   suffix, suffix_length) == 0) {
		id_at = prefix_length;
	} else {
		char *ordinary = strstr(bytes, ordinary_prefix);
		if (
			ordinary == NULL ||
			ordinary == bytes ||
			memcmp(
				bytes + count - suffix_length,
				suffix, suffix_length) != 0 ||
			(size_t)(ordinary - bytes) +
				ordinary_prefix_length + 32 +
				suffix_length != (size_t)count
		)
			return EPERM;
		id_at = (size_t)(ordinary - bytes) +
			ordinary_prefix_length;
	}
	for (size_t index = id_at;
	     index < id_at + 32; index++)
		if (!((bytes[index] >= '0' && bytes[index] <= '9') ||
		      (bytes[index] >= 'a' && bytes[index] <= 'f')))
			return EPERM;
	memcpy(run_id, "flow_", 5);
	memcpy(run_id + 5, bytes + id_at, 32);
	run_id[WORKFLOW_RUN_ID_BYTES] = '\0';
	return 0;
}

static int receive_request(
	int client,
	char bytes[MAXIMUM_REQUEST_BYTES + 1],
	size_t *length,
	int descriptors[MAXIMUM_DESCRIPTORS],
	unsigned int *descriptor_count)
{
	char control[
		CMSG_SPACE(sizeof(int) * MAXIMUM_DESCRIPTORS)
	] = {0};
	struct iovec vector = {
		.iov_base = bytes,
		.iov_len = MAXIMUM_REQUEST_BYTES,
	};
	struct msghdr message = {
		.msg_iov = &vector,
		.msg_iovlen = 1,
		.msg_control = control,
		.msg_controllen = sizeof(control),
	};
	ssize_t received;
	do {
		received = recvmsg(client, &message, MSG_CMSG_CLOEXEC);
	} while (received < 0 && errno == EINTR);
	if (received < 0)
		return errno;
	unsigned int count = 0;
	for (unsigned int index = 0;
	     index < MAXIMUM_DESCRIPTORS; index++)
		descriptors[index] = -1;
	bool invalid_control =
		(message.msg_flags & (MSG_TRUNC | MSG_CTRUNC)) != 0;
	for (struct cmsghdr *header = CMSG_FIRSTHDR(&message);
	     header != NULL; header = CMSG_NXTHDR(&message, header)) {
		if (header->cmsg_level != SOL_SOCKET ||
		    header->cmsg_type != SCM_RIGHTS ||
		    header->cmsg_len < CMSG_LEN(sizeof(int))) {
			invalid_control = true;
			continue;
		}
		const size_t payload =
			header->cmsg_len - CMSG_LEN(0);
		if (payload % sizeof(int) != 0) {
			invalid_control = true;
			continue;
		}
		const unsigned int received_count =
			(unsigned int)(payload / sizeof(int));
		const int *received_descriptors =
			(const int *)CMSG_DATA(header);
		for (unsigned int index = 0;
		     index < received_count; index++) {
			if (count < MAXIMUM_DESCRIPTORS) {
				descriptors[count++] =
					received_descriptors[index];
			} else {
				(void)close(received_descriptors[index]);
				invalid_control = true;
			}
		}
	}
	if (
		received == 0
		|| (size_t)received > MAXIMUM_REQUEST_BYTES
		|| invalid_control
	) {
		for (unsigned int index = 0; index < count; index++)
			(void)close(descriptors[index]);
		return received == 0 || invalid_control ? EPROTO : EOVERFLOW;
	}
	bytes[received] = '\0';
	*length = (size_t)received;
	*descriptor_count = count;
	return 0;
}

static bool exact_view_arguments(size_t argc, char **argv)
{
	if (argc < 2)
		return false;
	const char *operation = argv[1];
	return
		((strcmp(operation, "create") == 0 ||
		  strcmp(operation, "inspect") == 0) && argc == 12) ||
		((strcmp(operation, "create-prefix") == 0 ||
		  strcmp(operation, "inspect-prefix") == 0) && argc == 13) ||
		((strcmp(operation, "graft-prefix") == 0 ||
		  strcmp(operation, "inspect-graft") == 0) && argc == 15) ||
		(strcmp(operation, "detach") == 0 && argc == 5) ||
		(strcmp(operation, "retire-private-root") == 0 && argc == 4);
}

static int parse_view_request(
	char *bytes, size_t length,
	char *argv[16], size_t *argc)
{
	static const char prefix[] = "view-v1";
	if (length <= sizeof(prefix) ||
	    memcmp(bytes, prefix, sizeof(prefix)) != 0 ||
	    bytes[length - 1] != '\0')
		return EPROTO;
	argv[0] = (char *)IDMAP_WORKER_PATH;
	*argc = 1;
	size_t offset = sizeof(prefix);
	while (offset < length) {
		if (*argc >= 15 || bytes[offset] == '\0')
			return EPROTO;
		argv[(*argc)++] = bytes + offset;
		const size_t remaining = length - offset;
		const size_t token = strnlen(bytes + offset, remaining);
		if (token == remaining || token >= PATH_MAX)
			return EPROTO;
		offset += token + 1;
	}
	argv[*argc] = NULL;
	return exact_view_arguments(*argc, argv) ? 0 : EINVAL;
}

static int run_worker(
	const char *worker,
	char *const argv[16],
	const int inherited[3],
	unsigned int inherited_count,
	uint8_t response[MAXIMUM_RESPONSE_BYTES],
	size_t *response_length)
{
	int output[2];
	if (pipe2(output, O_CLOEXEC) < 0)
		return errno;
	const pid_t child = fork();
	if (child < 0) {
		const int saved = errno;
		(void)close(output[0]);
		(void)close(output[1]);
		return saved;
	}
	if (child == 0) {
		int copies[3] = {-1, -1, -1};
		for (unsigned int index = 0;
		     index < inherited_count; index++) {
			copies[index] = fcntl(
				inherited[index], F_DUPFD_CLOEXEC, 16);
			if (copies[index] < 0)
				_exit(126);
		}
		for (unsigned int index = 0;
		     index < inherited_count; index++) {
			if (dup2(copies[index], 3 + (int)index) < 0)
				_exit(126);
			(void)close(copies[index]);
		}
		if (dup2(output[1], STDOUT_FILENO) < 0)
			_exit(126);
		(void)close(output[0]);
		(void)close(output[1]);
		char *const environment[] = {
			"PATH=/usr/bin",
			"LANG=C.UTF-8",
			"LC_ALL=C.UTF-8",
			NULL,
		};
		execve(worker, argv, environment);
		_exit(127);
	}
	(void)close(output[1]);
	size_t used = 1;
	int error = 0;
	for (;;) {
		const ssize_t count = read(
			output[0], response + used,
			MAXIMUM_RESPONSE_BYTES - used);
		if (count < 0) {
			if (errno == EINTR)
				continue;
			error = errno;
			break;
		}
		if (count == 0)
			break;
		used += (size_t)count;
		if (used == MAXIMUM_RESPONSE_BYTES) {
			char extra;
			const ssize_t more = read(output[0], &extra, 1);
			if (more != 0)
				error = EOVERFLOW;
			break;
		}
	}
	(void)close(output[0]);
	int status = 0;
	if (waitpid(child, &status, 0) != child && !error)
		error = errno;
	if (error)
		return error;
	response[0] = (uint8_t)(
		WIFEXITED(status) && WEXITSTATUS(status) == 0
			? 0U : 1U);
	*response_length = used;
	return 0;
}

static int serve_view(
	int client, char *bytes, size_t length)
{
	char *arguments[16] = {0};
	size_t argument_count = 0;
	int error = parse_view_request(
		bytes, length, arguments, &argument_count);
	(void)argument_count;
	uint8_t response[MAXIMUM_RESPONSE_BYTES];
	size_t response_length = 0;
	if (!error)
		error = run_worker(
			IDMAP_WORKER_PATH, arguments, NULL, 0,
			response, &response_length);
	if (error)
		return worker_error(client, error);
	return write_all(
		client, (const char *)response, response_length);
}

static int parse_send_request(
	char *bytes, size_t length,
	char *argv[16])
{
	static const char prefix[] = "send-v1";
	if (length <= sizeof(prefix) ||
	    memcmp(bytes, prefix, sizeof(prefix)) != 0 ||
	    bytes[length - 1] != '\0')
		return EPROTO;
	argv[0] = (char *)SEND_WORKER_PATH;
	size_t argc = 1;
	size_t offset = sizeof(prefix);
	while (offset < length) {
		if (argc >= 11 || bytes[offset] == '\0')
			return EPROTO;
		argv[argc++] = bytes + offset;
		const size_t remaining = length - offset;
		const size_t token = strnlen(bytes + offset, remaining);
		if (token == remaining || token >= PATH_MAX)
			return EPROTO;
		offset += token + 1;
	}
	argv[argc] = NULL;
	return argc == 11 &&
	       strcmp(argv[1], "send-no-data-pipe") == 0
		? 0 : EINVAL;
}

static int serve_send(
	int client, char *bytes, size_t length,
	const int descriptors[3])
{
	char *arguments[16] = {0};
	int error = parse_send_request(
		bytes, length, arguments);
	uint8_t response[MAXIMUM_RESPONSE_BYTES];
	size_t response_length = 0;
	int root_descriptors[3] = {
		descriptors[0], descriptors[1], descriptors[2],
	};
	if (!error) {
		root_descriptors[0] = openat(
			descriptors[0], ".",
			O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
		root_descriptors[1] = openat(
			descriptors[1], ".",
			O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
		if (root_descriptors[0] < 0 || root_descriptors[1] < 0)
			error = errno;
	}
	if (!error)
		error = run_worker(
			SEND_WORKER_PATH, arguments, root_descriptors, 3,
			response, &response_length);
	for (unsigned int index = 0; index < 2; index++)
		if (root_descriptors[index] >= 0 &&
		    root_descriptors[index] != descriptors[index])
			(void)close(root_descriptors[index]);
	if (error)
		return worker_error(client, error);
	return write_all(
		client, (const char *)response, response_length);
}

static bool hexadecimal(const char *value, size_t length)
{
	for (size_t index = 0; index < length; index++)
		if (!((value[index] >= '0' && value[index] <= '9') ||
		      (value[index] >= 'a' && value[index] <= 'f')))
			return false;
	return true;
}

static bool proposal_system_unit(const char *unit)
{
	static const char collector[] = "pi-workflow-collector-";
	static const char publisher[] = "pi-workflow-publisher-";
	const size_t length = strlen(unit);
	static const char suffix[] = ".service";
	const size_t suffix_length = sizeof(suffix) - 1;
	if (length <= suffix_length ||
	    memcmp(
		    unit + length - suffix_length,
		    suffix, suffix_length) != 0)
		return false;
	if (memcmp(unit, collector, sizeof(collector) - 1) == 0)
		return length == sizeof(collector) - 1 + 32 + suffix_length &&
		       hexadecimal(unit + sizeof(collector) - 1, 32);
	if (memcmp(unit, publisher, sizeof(publisher) - 1) == 0)
		return length ==
			       sizeof(publisher) - 1 + 32 + 1 + 8 +
				       suffix_length &&
		       unit[sizeof(publisher) - 1 + 32] == '-' &&
		       hexadecimal(unit + sizeof(publisher) - 1, 32) &&
		       hexadecimal(
			       unit + sizeof(publisher) - 1 + 33, 8);
	return false;
}

static bool exact_systemd(size_t argc, char **argv)
{
	if (argc == 2 &&
	    (strcmp(argv[0], "inspect") == 0 ||
	     strcmp(argv[0], "freeze") == 0 ||
	     strcmp(argv[0], "thaw") == 0 ||
	     strcmp(argv[0], "stop") == 0 ||
	     strcmp(argv[0], "reset-failed") == 0 ||
	     strcmp(argv[0], "kill-term") == 0 ||
	     strcmp(argv[0], "kill-kill") == 0))
		return proposal_system_unit(argv[1]);
	if (argc == 4 && strcmp(argv[0], "wait") == 0 &&
	    proposal_system_unit(argv[1]) &&
	    (strcmp(argv[2], "inactive") == 0 ||
	     strcmp(argv[2], "absent") == 0 ||
	     strcmp(argv[2], "frozen") == 0)) {
		uint64_t timeout = 0;
		return broker_parse_u64(
			argv[3], 1, UINT64_C(30000), &timeout);
	}
	return false;
}

struct exec_request {
	const char *worker;
	char *argv[65];
	size_t argc;
	unsigned int descriptors;
};

static int parse_exec_request(
	char *bytes, size_t length,
	const int descriptors[MAXIMUM_DESCRIPTORS],
	unsigned int descriptor_count,
	struct exec_request *request,
	const char peer_run_id[WORKFLOW_RUN_ID_BYTES + 1],
	bool root_peer)
{
	if (length < strlen("exec-v1") + 3 ||
	    memcmp(bytes, "exec-v1", strlen("exec-v1") + 1) != 0 ||
	    bytes[length - 1] != '\0')
		return EPROTO;
	size_t offset = strlen("exec-v1") + 1;
	char *role = bytes + offset;
	const size_t role_length = strnlen(role, length - offset);
	if (role_length == length - offset)
		return EPROTO;
	offset += role_length + 1;
	request->argc = 0;
	while (offset < length) {
		if (request->argc >= 64 || bytes[offset] == '\0')
			return EPROTO;
		request->argv[request->argc++] = bytes + offset;
		const size_t token = strnlen(
			bytes + offset, length - offset);
		if (token == length - offset || token >= PATH_MAX)
			return EPROTO;
		offset += token + 1;
	}
	if (request->argc < 1)
		return EINVAL;
	if (strcmp(role, "btrfs") == 0) {
		request->worker = BTRFS_WORKER_PATH;
		if (descriptor_count < 4 ||
		    descriptor_count > MAXIMUM_DESCRIPTORS)
			return EPROTO;
		if (!root_peer &&
		    strcmp(request->argv[0], "snapshot") == 0) {
			if (request->argc == 8) {
				if (strcmp(request->argv[7], peer_run_id) != 0)
					return EPERM;
			} else if (request->argc == 7) {
				bool enabled = false;
				const int error = qgroups_enabled(
					descriptors[3], &enabled);
				if (error)
					return error;
				if (enabled)
					return EPERM;
			} else {
				return EPERM;
			}
		}
	} else if (strcmp(role, "inventory") == 0) {
		request->worker = INVENTORY_WORKER_PATH;
		if (descriptor_count != 7)
			return EPROTO;
	} else if (strcmp(role, "publisher") == 0) {
		request->worker = PUBLISHER_WORKER_PATH;
		if (descriptor_count != 5)
			return EPROTO;
	} else if (strcmp(role, "systemd") == 0) {
		request->worker = SYSTEMD_WORKER_PATH;
		if (descriptor_count != 3 ||
		    !exact_systemd(request->argc, request->argv))
			return EPROTO;
	} else {
		return EINVAL;
	}
	request->descriptors = descriptor_count;
	for (size_t index = request->argc; index > 0; index--)
		request->argv[index] = request->argv[index - 1];
	request->argv[0] = (char *)request->worker;
	request->argc++;
	request->argv[request->argc] = NULL;
	return 0;
}

static int run_exec_worker(
	const struct exec_request *request,
	const int descriptors[MAXIMUM_DESCRIPTORS],
	int *exit_status)
{
	const pid_t child = fork();
	if (child < 0)
		return errno;
	if (child == 0) {
		int copies[MAXIMUM_DESCRIPTORS];
		for (unsigned int index = 0;
		     index < request->descriptors; index++) {
			copies[index] =
				strcmp(
					request->worker,
					BTRFS_WORKER_PATH) == 0 &&
						index >= 3
					? openat(
						descriptors[index], ".",
						O_RDONLY | O_DIRECTORY |
							O_CLOEXEC | O_NOFOLLOW)
					: fcntl(
						descriptors[index],
						F_DUPFD_CLOEXEC, 16);
			if (copies[index] < 0) {
				(void)dprintf(
					STDERR_FILENO,
					"physical broker: %s descriptor %u: %d\n",
					request->worker, index, errno);
				_exit(126);
			}
		}
		for (unsigned int index = 0;
		     index < request->descriptors; index++) {
			if (dup2(copies[index], (int)index) < 0) {
				(void)dprintf(
					STDERR_FILENO,
					"physical broker: %s descriptor map %u: %d\n",
					request->worker, index, errno);
				_exit(126);
			}
			(void)close(copies[index]);
		}
		char *const environment[] = {
			"PATH=/usr/bin",
			"LANG=C.UTF-8",
			"LC_ALL=C.UTF-8",
			NULL,
		};
		execve(
			request->worker,
			(char *const *)request->argv,
			environment);
		(void)dprintf(
			STDERR_FILENO,
			"physical broker: %s exec: %d\n",
			request->worker, errno);
		_exit(127);
	}
	int status = 0;
	if (waitpid(child, &status, 0) != child)
		return errno;
	*exit_status = WIFEXITED(status)
		? WEXITSTATUS(status)
		: WIFSIGNALED(status) ? 128 + WTERMSIG(status) : 126;
	return 0;
}

static int serve_exec(
	int client, char *bytes, size_t length,
	const int descriptors[MAXIMUM_DESCRIPTORS],
	unsigned int descriptor_count,
	const char peer_run_id[WORKFLOW_RUN_ID_BYTES + 1],
	bool root_peer)
{
	struct exec_request request = {0};
	int error = parse_exec_request(
		bytes, length, descriptors, descriptor_count, &request,
		peer_run_id, root_peer);
	int status = 126;
	if (error)
		(void)dprintf(
			STDERR_FILENO,
			"physical broker: exec request descriptors=%u error=%d\n",
			descriptor_count, error);
	if (!error)
		error = run_exec_worker(
			&request, descriptors, &status);
	if (error) {
		(void)dprintf(
			STDERR_FILENO,
			"physical broker: %s worker error=%d\n",
			request.worker != NULL
				? request.worker : "unknown",
			error);
		status = 126;
	}
	char response[32];
	const int response_length = snprintf(
		response, sizeof(response), "exit-v1 %d\n", status);
	if (response_length < 1 ||
	    (size_t)response_length >= sizeof(response))
		return EOVERFLOW;
	return write_all(
		client, response, (size_t)response_length);
}

static int split_request(
	char *bytes, size_t length,
	struct retirement_request *request)
{
	if (length < 2 || bytes[length - 1] != '\n' ||
	    memchr(bytes, '\0', length) != NULL)
		return EPROTO;
	bytes[length - 1] = '\0';
	char *tokens[10] = {0};
	size_t count = 0;
	char *cursor = bytes;
	while (*cursor != '\0') {
		if (count >= sizeof(tokens) / sizeof(tokens[0]))
			return EPROTO;
		tokens[count++] = cursor;
		char *space = strchr(cursor, ' ');
		if (space == NULL)
			break;
		*space = '\0';
		cursor = space + 1;
		if (*cursor == '\0' || *cursor == ' ')
			return EPROTO;
	}
	if (count != 10 || strcmp(tokens[0], "retire-v1") != 0 ||
	    !broker_valid_object_name(tokens[1]) ||
	    !broker_parse_uuid(tokens[2], request->filesystem_uuid) ||
	    !broker_parse_uuid(tokens[3], request->metadata_uuid) ||
	    !broker_parse_uuid(tokens[4], request->subvolume_uuid) ||
	    !broker_parse_uuid(tokens[5], request->parent_uuid) ||
	    (strcmp(tokens[6], "0") != 0 &&
	     strcmp(tokens[6], "1") != 0) ||
	    !broker_parse_u64(
		    tokens[7], 1, UINT64_MAX,
		    &request->parent_device) ||
	    !broker_parse_u64(
		    tokens[8], 1, UINT64_MAX,
		    &request->parent_inode) ||
	    !broker_parse_u64(
		    tokens[9], MINIMUM_DEADLINE_MS,
		    MAXIMUM_DEADLINE_MS,
		    &request->deadline_ms))
		return EINVAL;
	request->name = tokens[1];
	request->read_only = strcmp(tokens[6], "1") == 0;
	return 0;
}

static int child_subvolume_preflight(int child_fd)
{
	struct btrfs_ioctl_get_subvol_rootref_args references = {0};
	const int result = ioctl(child_fd, BTRFS_IOC_GET_SUBVOL_ROOTREF,
				 &references);
	if (result < 0)
		return errno == EOVERFLOW ? ENOTEMPTY : errno;
	return references.num_items == 0 ? 0 : ENOTEMPTY;
}

static int retire_subvolume(
	int parent_fd,
	const struct retirement_request *request,
	uint64_t *subvolume_id)
{
	const int root_parent = openat(
		parent_fd, ".",
		O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
	if (root_parent < 0)
		return errno;
	parent_fd = root_parent;
	int error = 0;
	struct stat parent_status;
	if (fstat(parent_fd, &parent_status) < 0) {
		error = errno;
		goto finish;
	}
	if (!S_ISDIR(parent_status.st_mode) ||
	    (uint64_t)parent_status.st_dev != request->parent_device ||
	    (uint64_t)parent_status.st_ino != request->parent_inode)
		goto stale;

	uint8_t parent_filesystem[BTRFS_FSID_SIZE];
	uint8_t parent_metadata[BTRFS_FSID_SIZE];
	error = broker_inspect_filesystem(
		parent_fd, parent_filesystem, parent_metadata);
	if (!error &&
	    (memcmp(parent_filesystem, request->filesystem_uuid,
		    BTRFS_FSID_SIZE) != 0 ||
	     memcmp(parent_metadata, request->metadata_uuid,
		    BTRFS_FSID_SIZE) != 0))
		error = EXDEV;
	if (error)
		goto finish;

	const int child_fd = broker_open_child(parent_fd, request->name);
	if (child_fd < 0)
		goto finish_errno;
	struct broker_subvolume child;
	error = broker_inspect_subvolume(child_fd, &child);
	if (!error &&
	    !broker_subvolume_matches(
		    &child, request->filesystem_uuid,
		    request->metadata_uuid, request->subvolume_uuid,
		    request->parent_uuid, request->read_only))
		error = ESTALE;
	if (!error)
		error = child_subvolume_preflight(child_fd);
	const int close_error = close(child_fd) < 0 ? errno : 0;
	if (!error && close_error)
		error = close_error;
	if (error)
		goto finish;

	const int named_fd = broker_open_child(parent_fd, request->name);
	if (named_fd < 0)
		goto finish_errno;
	struct broker_subvolume named;
	error = broker_inspect_subvolume(named_fd, &named);
	if (!error &&
	    !broker_subvolume_matches(
		    &named, request->filesystem_uuid,
		    request->metadata_uuid, request->subvolume_uuid,
		    request->parent_uuid, request->read_only))
		error = ESTALE;
	const int named_close_error = close(named_fd) < 0 ? errno : 0;
	if (!error && named_close_error)
		error = named_close_error;
	if (error)
		goto finish;

	error = broker_start_deadline(request->deadline_ms);
	if (error)
		goto finish;
	struct btrfs_ioctl_vol_args_v2 arguments = {0};
	memcpy(
		arguments.name, request->name,
		strlen(request->name) + 1);
	if (ioctl(parent_fd, BTRFS_IOC_SNAP_DESTROY_V2, &arguments) < 0)
		error = errno;
	if (broker_deadline_expired)
		error = ETIMEDOUT;
	if (!error) {
		const int remaining = broker_open_child(
			parent_fd, request->name);
		if (remaining >= 0) {
			(void)close(remaining);
			error = ESTALE;
		} else if (errno != ENOENT) {
			error = errno;
		}
	}
	if (!error && ioctl(parent_fd, BTRFS_IOC_SYNC) < 0)
		error = errno;
	const int timer_error = broker_stop_deadline();
	if (!error && timer_error)
		error = timer_error;
	if (!error)
		*subvolume_id = (uint64_t)child.subvolume.treeid;
finish:
	(void)close(root_parent);
	return error;
finish_errno:
	error = errno;
	goto finish;
stale:
	error = ESTALE;
	goto finish;
}

static void serve_client(int client)
{
	const struct timeval receive_timeout = {
		.tv_sec = 5,
		.tv_usec = 0,
	};
	if (setsockopt(
		    client, SOL_SOCKET, SO_RCVTIMEO,
		    &receive_timeout, sizeof(receive_timeout)) < 0) {
		(void)physical_error(client, errno);
		return;
	}
	char peer_run_id[WORKFLOW_RUN_ID_BYTES + 1];
	bool root_peer = false;
	int error = validate_peer(
		client, peer_run_id, &root_peer);
	char request_bytes[MAXIMUM_REQUEST_BYTES + 1];
	size_t request_length = 0;
	int descriptor_values[MAXIMUM_DESCRIPTORS];
	unsigned int descriptor_count = 0;
	if (!error)
		error = receive_request(
			client, request_bytes, &request_length,
			descriptor_values, &descriptor_count);
	if (!error &&
	    request_length >= strlen("exec-v1") + 1 &&
	    memcmp(
		    request_bytes, "exec-v1",
		    strlen("exec-v1") + 1) == 0) {
		if (descriptor_count < 3)
			error = EPROTO;
		if (error)
			(void)physical_error(client, error);
		else
			(void)serve_exec(
				client, request_bytes, request_length,
				descriptor_values, descriptor_count,
				peer_run_id, root_peer);
		for (unsigned int index = 0;
		     index < descriptor_count; index++)
			(void)close(descriptor_values[index]);
		return;
	}
	if (!error &&
	    request_length >= strlen("view-v1") + 1 &&
	    memcmp(
		    request_bytes, "view-v1",
		    strlen("view-v1") + 1) == 0) {
		if (descriptor_count != 0)
			error = EPROTO;
		for (unsigned int index = 0;
		     index < descriptor_count; index++)
			(void)close(descriptor_values[index]);
		if (error)
			(void)worker_error(client, error);
		else
			(void)serve_view(
				client, request_bytes, request_length);
		return;
	}
	if (!error &&
	    request_length >= strlen("send-v1") + 1 &&
	    memcmp(
		    request_bytes, "send-v1",
		    strlen("send-v1") + 1) == 0) {
		if (descriptor_count != 3)
			error = EPROTO;
		if (error)
			(void)worker_error(client, error);
		else
			(void)serve_send(
				client, request_bytes, request_length,
				descriptor_values);
		for (unsigned int index = 0;
		     index < descriptor_count; index++)
			(void)close(descriptor_values[index]);
		return;
	}
	if (!error &&
	    request_length >= strlen("quota-v2") + 1 &&
	    memcmp(
		    request_bytes, "quota-v2",
		    strlen("quota-v2")) == 0) {
		if (descriptor_count != 1)
			error = EPROTO;
		if (!error) {
			char copy[MAXIMUM_REQUEST_BYTES + 1];
			struct quota_request quota = {0};
			memcpy(copy, request_bytes, request_length);
			error = split_quota_request(
				copy, request_length, &quota);
			if (
				!error && !root_peer &&
				strcmp(quota.run_id, peer_run_id) != 0
			)
				error = EPERM;
		}
		if (error)
			(void)physical_error(client, error);
		else
			serve_quota(
				client, request_bytes, request_length,
				descriptor_values[0]);
		for (unsigned int index = 0;
		     index < descriptor_count; index++)
			(void)close(descriptor_values[index]);
		return;
	}
	if (!error && descriptor_count != 1)
		error = EPROTO;
	struct retirement_request request = {0};
	if (!error)
		error = split_request(
			request_bytes, request_length, &request);
	uint64_t subvolume_id = 0;
	if (!error)
		error = retire_subvolume(
			descriptor_values[0], &request, &subvolume_id);
	for (unsigned int index = 0;
	     index < descriptor_count; index++)
		(void)close(descriptor_values[index]);
	if (error) {
		(void)physical_error(client, error);
		return;
	}
	char response[MAXIMUM_RESPONSE_BYTES];
	const int length = snprintf(
		response, sizeof(response), "ok-v1 %s %" PRIu64 "\n",
		request.name, subvolume_id);
	if (length < 1 || (size_t)length >= sizeof(response)) {
		(void)physical_error(client, EOVERFLOW);
		return;
	}
	(void)write_all(client, response, (size_t)length);
}

int main(void)
{
	if (geteuid() != 0) {
		(void)dprintf(STDERR_FILENO, "physical broker: uid\n");
		return 1;
	}
	const int capability_error = exact_capabilities();
	if (capability_error != 0) {
		(void)dprintf(
			STDERR_FILENO,
			"physical broker: capabilities: %d\n",
			capability_error);
		return 1;
	}
	const int listener = inherited_listener();
	if (listener < 0) {
		(void)dprintf(
			STDERR_FILENO,
			"physical broker: listener: %d\n",
			errno);
		return 1;
	}
	const int hardening_error = broker_harden(4);
	if (hardening_error != 0) {
		(void)dprintf(
			STDERR_FILENO,
			"physical broker: hardening: %d\n",
			hardening_error);
		return 1;
	}
	if (signal(SIGPIPE, SIG_IGN) == SIG_ERR) {
		(void)dprintf(
			STDERR_FILENO,
			"physical broker: signal: %d\n",
			errno);
		return 1;
	}
	for (;;) {
		while (waitpid(-1, NULL, WNOHANG) > 0)
			;
		const int client = accept4(
			listener, NULL, NULL, SOCK_CLOEXEC);
		if (client < 0) {
			if (errno == EINTR)
				continue;
			return 1;
		}
		const pid_t child = fork();
		if (child < 0) {
			(void)physical_error(client, errno);
			(void)close(client);
			continue;
		}
		if (child == 0) {
			(void)close(listener);
			serve_client(client);
			(void)shutdown(client, SHUT_RDWR);
			(void)close(client);
			_exit(0);
		}
		(void)close(client);
	}
}
