#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/un.h>
#include <unistd.h>

#define STORAGE_UID 1000U
#define STORAGE_GID 1000U
#define REQUEST_BYTES 48U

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

static int reject(const char *code)
{
	char response[80];
	const int length = snprintf(
		response, sizeof(response), "error-v1 %s\n", code);
	if (length > 0 && (size_t)length < sizeof(response))
		(void)write_all(STDOUT_FILENO, response, (size_t)length);
	return 0;
}

static bool fixed_hash(const char *value)
{
	if (value == NULL || strlen(value) != 71 ||
	    memcmp(value, "sha256:", 7) != 0)
		return false;
	for (size_t index = 7; index < 71; index++) {
		const char byte = value[index];
		if (!((byte >= '0' && byte <= '9') ||
		      (byte >= 'a' && byte <= 'f')))
			return false;
	}
	return true;
}

static bool safe_absolute_path(const char *value)
{
	if (value == NULL)
		return false;
	const size_t length = strlen(value);
	if (length < 2 || length >= PATH_MAX || value[0] != '/' ||
	    value[length - 1] == '/')
		return false;
	const char *component = value + 1;
	for (const char *cursor = component;; cursor++) {
		const char byte = *cursor;
		if (byte != '/' && byte != '\0') {
			if (byte < 0x20 || byte == 0x7f || byte == '\\')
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

static bool exact_admission(const char *value)
{
	return value != NULL &&
		(strcmp(value, "guest") == 0 ||
		 strcmp(value, "disposable-host") == 0);
}

static int root_regular(const char *path, bool executable)
{
	const int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
	if (fd < 0)
		return -1;
	struct stat status;
	if (fstat(fd, &status) < 0 || !S_ISREG(status.st_mode) ||
	    status.st_uid != 0 || status.st_gid != 0 ||
	    (status.st_mode & 0022) != 0 || status.st_nlink != 1 ||
	    (executable && (status.st_mode & 0111) == 0)) {
		const int saved = errno != 0 ? errno : EPERM;
		close(fd);
		errno = saved;
		return -1;
	}
	return fd;
}

static int validate_socket_peer(void)
{
	struct stat status;
	if (fstat(STDIN_FILENO, &status) < 0 || !S_ISSOCK(status.st_mode))
		return errno != 0 ? errno : ENOTSOCK;
	struct sockaddr_un local = {0};
	struct sockaddr_un remote = {0};
	socklen_t local_length = sizeof(local);
	socklen_t remote_length = sizeof(remote);
	if (getsockname(
		    STDIN_FILENO, (struct sockaddr *)&local,
		    &local_length) < 0 ||
	    getpeername(
		    STDIN_FILENO, (struct sockaddr *)&remote,
		    &remote_length) < 0)
		return errno;
	if (local.sun_family != AF_UNIX || remote.sun_family != AF_UNIX)
		return EPERM;
	struct ucred peer = {0};
	socklen_t peer_length = sizeof(peer);
	if (getsockopt(
		    STDIN_FILENO, SOL_SOCKET, SO_PEERCRED,
		    &peer, &peer_length) < 0)
		return errno;
	if (peer_length != sizeof(peer) || peer.pid < 1 ||
	    peer.uid != STORAGE_UID || peer.gid != STORAGE_GID)
		return EPERM;
	return 0;
}

static int read_request(char output[REQUEST_BYTES + 1])
{
	size_t length = 0;
	while (length < REQUEST_BYTES) {
		const ssize_t count = read(
			STDIN_FILENO, output + length,
			REQUEST_BYTES - length);
		if (count < 0) {
			if (errno == EINTR)
				continue;
			return errno;
		}
		if (count == 0)
			break;
		length += (size_t)count;
	}
	if (length != REQUEST_BYTES)
		return EPROTO;
	char extra;
	ssize_t count;
	do {
		count = recv(
			STDIN_FILENO, &extra, sizeof(extra),
			MSG_PEEK | MSG_DONTWAIT);
	} while (count < 0 && errno == EINTR);
	if (count > 0)
		return EPROTO;
	if (count < 0 && errno != EAGAIN && errno != EWOULDBLOCK)
		return errno;
	output[REQUEST_BYTES] = '\0';
	static const char prefix[] = "launch-v1 flow_";
	if (memcmp(output, prefix, sizeof(prefix) - 1) != 0 ||
	    output[REQUEST_BYTES - 1] != '\n')
		return EPROTO;
	for (size_t index = sizeof(prefix) - 1;
	     index < REQUEST_BYTES - 1; index++) {
		const char byte = output[index];
		if (!((byte >= '0' && byte <= '9') ||
		      (byte >= 'a' && byte <= 'f')))
			return EPROTO;
	}
	return 0;
}

int main(void)
{
	if (geteuid() != 0)
		return reject("peer-not-authorized");
	const int peer_error = validate_socket_peer();
	const struct timeval timeout = {
		.tv_sec = 5,
		.tv_usec = 0,
	};
	if (setsockopt(
		    STDIN_FILENO, SOL_SOCKET, SO_RCVTIMEO,
		    &timeout, sizeof(timeout)) < 0)
		return reject("invalid-request");

	char request[REQUEST_BYTES + 1];
	const int request_error = read_request(request);
	if (peer_error != 0)
		return reject("peer-not-authorized");
	if (request_error != 0)
		return reject("invalid-request");

	const char *release_root = getenv("PI_WORKFLOW_RELEASE_ROOT");
	const char *release_hash = getenv("PI_WORKFLOW_RELEASE_HASH");
	const char *run_root = getenv("PI_WORKFLOW_PRIVILEGED_RUN_ROOT");
	const char *binding_root =
		getenv("PI_WORKFLOW_PRIVILEGED_BINDING_ROOT");
	const char *agent_dir = getenv("PI_CODING_AGENT_DIR");
	const char *home = getenv("HOME");
	const char *admission =
		getenv("PI_WORKFLOW_PRIVILEGED_ADMISSION");
	if (!safe_absolute_path(release_root) ||
	    !safe_absolute_path(run_root) ||
	    !safe_absolute_path(binding_root) ||
	    !safe_absolute_path(agent_dir) ||
	    !safe_absolute_path(home) ||
	    !fixed_hash(release_hash) ||
	    !exact_admission(admission))
		return reject("run-not-admitted");
	if (strlen(release_root) < 65)
		return reject("runtime-unavailable");
	if (strcmp(
		    release_root + strlen(release_root) - 64,
		    release_hash + 7) != 0)
		return reject("runtime-unavailable");

	char entry[PATH_MAX];
	const int entry_length = snprintf(
		entry, sizeof(entry),
		"%s/src/runtime/privileged-launcher-entry.js",
		release_root);
	if (entry_length < 1 || (size_t)entry_length >= sizeof(entry))
		return reject("runtime-unavailable");
	const int node = root_regular("/usr/bin/node", true);
	const int launcher = root_regular(entry, false);
	if (node < 0 || launcher < 0) {
		if (node >= 0)
			close(node);
		if (launcher >= 0)
			close(launcher);
		return reject("runtime-unavailable");
	}
	close(node);
	close(launcher);

	char run_id[38];
	memcpy(run_id, request + strlen("launch-v1 "), 37);
	run_id[37] = '\0';
	char *const arguments[] = {
		"/usr/bin/node",
		entry,
		"--run-id",
		run_id,
		NULL,
	};
	char release_root_environment[PATH_MAX + 32];
	char release_hash_environment[128];
	char run_root_environment[PATH_MAX + 48];
	char binding_root_environment[PATH_MAX + 56];
	char agent_dir_environment[PATH_MAX + 32];
	char home_environment[PATH_MAX + 8];
	char admission_environment[96];
#define ENVIRONMENT(target, name, value) \
	do { \
		const int count = snprintf( \
			target, sizeof(target), "%s=%s", name, value); \
		if (count < 1 || (size_t)count >= sizeof(target)) \
			return reject("runtime-unavailable"); \
	} while (0)
	ENVIRONMENT(
		release_root_environment,
		"PI_WORKFLOW_RELEASE_ROOT", release_root);
	ENVIRONMENT(
		release_hash_environment,
		"PI_WORKFLOW_RELEASE_HASH", release_hash);
	ENVIRONMENT(
		run_root_environment,
		"PI_WORKFLOW_PRIVILEGED_RUN_ROOT", run_root);
	ENVIRONMENT(
		binding_root_environment,
		"PI_WORKFLOW_PRIVILEGED_BINDING_ROOT", binding_root);
	ENVIRONMENT(agent_dir_environment, "PI_CODING_AGENT_DIR", agent_dir);
	ENVIRONMENT(home_environment, "HOME", home);
	ENVIRONMENT(
		admission_environment,
		"PI_WORKFLOW_PRIVILEGED_ADMISSION", admission);
	char *const environment[] = {
		"PATH=/usr/bin",
		"LANG=C.UTF-8",
		"LC_ALL=C.UTF-8",
		"NODE_NO_WARNINGS=1",
		release_root_environment,
		release_hash_environment,
		run_root_environment,
		binding_root_environment,
		agent_dir_environment,
		home_environment,
		admission_environment,
		NULL,
	};
	execve("/usr/bin/node", arguments, environment);
	return reject("runtime-unavailable");
}
