#define _GNU_SOURCE

#include "workflow-btrfs-broker-common.h"

#include <linux/capability.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>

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
#define WRITER_WORKER_PATH \
	"/usr/lib/pi-workflows/launcher/workflow-writer-launcher-worker"
#define INVENTORY_WORKER_PATH \
	"/usr/lib/pi-workflows/launcher/workflow-proposal-inventory-runner-worker"
#define PUBLISHER_WORKER_PATH \
	"/usr/lib/pi-workflows/launcher/workflow-proposal-publisher-runner-worker"
#define SYSTEMCTL_WORKER_PATH "/usr/bin/systemctl"
#define MAXIMUM_DESCRIPTORS 8U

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

static int validate_peer(int fd)
{
	struct ucred peer = {0};
	socklen_t length = sizeof(peer);
	if (getsockopt(
		    fd, SOL_SOCKET, SO_PEERCRED,
		    &peer, &length) < 0)
		return errno;
	if (length != sizeof(peer) || peer.pid < 1)
		return EPERM;
	if (peer.uid == 0 && peer.gid == 0)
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
	static const char suffix[] = ".service\n";
	const size_t suffix_length = sizeof(suffix) - 1;
	if ((size_t)count != prefix_length + 32 + suffix_length ||
	    memcmp(bytes, prefix, prefix_length) != 0 ||
	    memcmp(
		    bytes + prefix_length + 32,
		    suffix, suffix_length) != 0)
		return EPERM;
	for (size_t index = prefix_length;
	     index < prefix_length + 32; index++)
		if (!((bytes[index] >= '0' && bytes[index] <= '9') ||
		      (bytes[index] >= 'a' && bytes[index] <= 'f')))
			return EPERM;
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
	static const char writer[] = "pi-workflow-writer-";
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
	if (memcmp(unit, writer, sizeof(writer) - 1) == 0)
		return length == sizeof(writer) - 1 + 32 + suffix_length &&
		       hexadecimal(unit + sizeof(writer) - 1, 32);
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

static bool exact_systemctl(size_t argc, char **argv)
{
	if (argc == 2 &&
	    (strcmp(argv[0], "freeze") == 0 ||
	     strcmp(argv[0], "thaw") == 0 ||
	     strcmp(argv[0], "stop") == 0 ||
	     strcmp(argv[0], "reset-failed") == 0))
		return proposal_system_unit(argv[1]);
	if (argc == 4 && strcmp(argv[0], "kill") == 0 &&
	    strcmp(argv[1], "--kill-whom=all") == 0 &&
	    (strcmp(argv[2], "--signal=SIGTERM") == 0 ||
	     strcmp(argv[2], "--signal=SIGKILL") == 0))
		return proposal_system_unit(argv[3]);
	if (argc == 4 && strcmp(argv[0], "show") == 0 &&
	    proposal_system_unit(argv[1]) &&
	    strcmp(
		    argv[2],
		    "--property=Description,LoadState,ActiveState,SubState,"
		    "Result,MainPID,ControlGroup,InvocationID,FreezerState,"
		    "ExecMainCode,ExecMainStatus") == 0 &&
	    strcmp(argv[3], "--no-pager") == 0)
		return true;
	return false;
}

struct exec_request {
	const char *worker;
	char *argv[65];
	size_t argc;
	unsigned int descriptors;
};

static int parse_exec_request(
	char *bytes, size_t length, unsigned int descriptor_count,
	struct exec_request *request)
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
	} else if (strcmp(role, "writer") == 0) {
		request->worker = WRITER_WORKER_PATH;
		if (descriptor_count < 3 || descriptor_count > 4)
			return EPROTO;
	} else if (strcmp(role, "inventory") == 0) {
		request->worker = INVENTORY_WORKER_PATH;
		if (descriptor_count != 7)
			return EPROTO;
	} else if (strcmp(role, "publisher") == 0) {
		request->worker = PUBLISHER_WORKER_PATH;
		if (descriptor_count != 5)
			return EPROTO;
	} else if (strcmp(role, "systemctl") == 0) {
		request->worker = SYSTEMCTL_WORKER_PATH;
		if (descriptor_count != 3 ||
		    !exact_systemctl(request->argc, request->argv))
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
	unsigned int descriptor_count)
{
	struct exec_request request = {0};
	int error = parse_exec_request(
		bytes, length, descriptor_count, &request);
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
	int error = validate_peer(client);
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
				descriptor_values, descriptor_count);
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
