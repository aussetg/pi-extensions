#define _GNU_SOURCE

#include "workflow-btrfs-broker-common.h"
#include "workflow-storage-policy.h"
#include "workflow-btrfs-quota.h"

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
#define BTRFS_WORKER_PATH \
	"/usr/lib/pi-workflows/launcher/workflow-btrfs-helper-worker"
#define MAXIMUM_DESCRIPTORS 8U

#include "workflow-physical-request.h"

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
	/* A service name is caller-controlled, not root-issued authority. The
	 * semantic UID has no generic physical API. Only the existing root
	 * custody owner may call this fixed-worker transport. */
	return peer.uid == 0 && peer.gid == 0 ? 0 : EPERM;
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
	struct exec_request *request)
{
	(void)descriptors;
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
		/* Reserve one slot for the worker and one for the NULL sentinel. */
		if (request->argc >=
		    sizeof(request->argv) / sizeof(request->argv[0]) - 2 ||
		    bytes[offset] == '\0')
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
	/* The sealed Btrfs helper is the only reviewed worker. */
	if (strcmp(role, "btrfs") != 0)
		return EINVAL;
	request->worker = BTRFS_WORKER_PATH;
	if (descriptor_count < 4 ||
	    descriptor_count > MAXIMUM_DESCRIPTORS)
		return EPROTO;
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
		bytes, length, descriptors, descriptor_count, &request);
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
	for (unsigned int index = 0;
	     index < descriptor_count; index++)
		(void)close(descriptor_values[index]);
	(void)physical_error(client, error ? error : EPROTO);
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
			int error = validate_peer(client);
			if (!error)
				error = physical_request_guard(
					client, MAXIMUM_DEADLINE_MS, serve_client);
			if (error) {
				(void)dprintf(STDERR_FILENO,
					"physical broker: request failed: %d\n", error);
				/* Error publication must not introduce another blocked
				 * write after the guard has drained the worker. */
				char response[64];
				const int length = snprintf(response, sizeof(response),
					"error-v1 %d\n", error);
				if (length > 0 && (size_t)length < sizeof(response))
					(void)send(client, response, (size_t)length,
						MSG_DONTWAIT | MSG_NOSIGNAL);
			}
			(void)shutdown(client, SHUT_RDWR);
			(void)close(client);
			_exit(0);
		}
		(void)close(client);
	}
}
