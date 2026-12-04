#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/fsverity.h>
#include <signal.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <systemd/sd-daemon.h>
#include <unistd.h>

#define STORAGE_UID 1000U
#define STORAGE_GID 1000U
#define MINIMUM_REQUEST_BYTES 46U
#define MAXIMUM_REQUEST_BYTES 51U
#define RESPONSE_BYTES 64U
#define LISTEN_FD 3

struct workflow_fsverity_digest {
	uint16_t digest_algorithm;
	uint16_t digest_size;
	uint8_t bytes[64];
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

static int reject_fd(int fd, const char *code)
{
	char response[80];
	const int length = snprintf(
		response, sizeof(response), "error-v1 %s\n", code);
	if (length > 0 && (size_t)length < sizeof(response))
		(void)write_all(fd, response, (size_t)length);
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

static int root_fsverity_regular(const char *path, bool executable)
{
	const int fd = root_regular(path, executable);
	if (fd < 0)
		return -1;
	struct workflow_fsverity_digest digest = {
		.digest_size = sizeof(digest.bytes),
	};
	if (ioctl(fd, FS_IOC_MEASURE_VERITY, &digest) < 0 ||
	    digest.digest_algorithm != FS_VERITY_HASH_ALG_SHA256 ||
	    digest.digest_size != 32) {
		const int saved = errno != 0 ? errno : EPERM;
		close(fd);
		errno = saved;
		return -1;
	}
	return fd;
}

static int root_fsverity_digest(
	const char *path, const char *expected_digest)
{
	const int fd = root_fsverity_regular(path, false);
	if (fd < 0)
		return -1;
	struct workflow_fsverity_digest digest = {
		.digest_size = sizeof(digest.bytes),
	};
	if (ioctl(fd, FS_IOC_MEASURE_VERITY, &digest) < 0) {
		const int saved = errno;
		close(fd);
		errno = saved;
		return -1;
	}
	char actual[72];
	memcpy(actual, "sha256:", 7);
	for (uint16_t index = 0; index < digest.digest_size; index++)
		(void)snprintf(
			actual + 7 + (size_t)index * 2, 3,
			"%02x", digest.bytes[index]);
	actual[71] = '\0';
	if (strcmp(actual, expected_digest) != 0) {
		close(fd);
		errno = EPERM;
		return -1;
	}
	return fd;
}

static int validate_socket_peer(int fd)
{
	struct stat status;
	if (fstat(fd, &status) < 0 || !S_ISSOCK(status.st_mode))
		return errno != 0 ? errno : ENOTSOCK;
	struct sockaddr_un local = {0};
	struct sockaddr_un remote = {0};
	socklen_t local_length = sizeof(local);
	socklen_t remote_length = sizeof(remote);
	if (getsockname(
		    fd, (struct sockaddr *)&local,
		    &local_length) < 0 ||
	    getpeername(
		    fd, (struct sockaddr *)&remote,
		    &remote_length) < 0)
		return errno;
	if (local.sun_family != AF_UNIX || remote.sun_family != AF_UNIX)
		return EPERM;
	struct ucred peer = {0};
	socklen_t peer_length = sizeof(peer);
	if (getsockopt(
		    fd, SOL_SOCKET, SO_PEERCRED,
		    &peer, &peer_length) < 0)
		return errno;
	if (peer_length != sizeof(peer) || peer.pid < 1 ||
	    peer.uid != STORAGE_UID || peer.gid != STORAGE_GID)
		return EPERM;
	return 0;
}

static int read_request(
	int fd, char output[MAXIMUM_REQUEST_BYTES + 1],
	size_t *request_length)
{
	size_t length = 0;
	while (length < MAXIMUM_REQUEST_BYTES) {
		const ssize_t count = read(
			fd, output + length,
			MAXIMUM_REQUEST_BYTES - length);
		if (count < 0) {
			if (errno == EINTR)
				continue;
			return errno;
		}
		if (count == 0)
			break;
		length += (size_t)count;
		if (output[length - 1] == '\n')
			break;
	}
	if (length < MINIMUM_REQUEST_BYTES ||
	    length > MAXIMUM_REQUEST_BYTES)
		return EPROTO;
	char extra;
	ssize_t count;
	do {
		count = recv(
			fd, &extra, sizeof(extra),
			MSG_PEEK | MSG_DONTWAIT);
	} while (count < 0 && errno == EINTR);
	if (count > 0)
		return EPROTO;
	if (count < 0 && errno != EAGAIN && errno != EWOULDBLOCK)
		return errno;
	output[length] = '\0';
	static const char launch[] = "launch-v1 flow_";
	static const char storage[] = "storage-v1 flow_";
	static const char stop[] = "stop-v1 flow_";
	static const char reconcile[] = "reconcile-v1 flow_";
	size_t prefix_length;
	if (length == 48 &&
	    memcmp(output, launch, sizeof(launch) - 1) == 0) {
		prefix_length = sizeof(launch) - 1;
	} else if (
		length == 49 &&
		memcmp(output, storage, sizeof(storage) - 1) == 0
	) {
		prefix_length = sizeof(storage) - 1;
	} else if (
		length == 46 &&
		memcmp(output, stop, sizeof(stop) - 1) == 0
	) {
		prefix_length = sizeof(stop) - 1;
	} else if (
		length == 51 &&
		memcmp(output, reconcile, sizeof(reconcile) - 1) == 0
	) {
		prefix_length = sizeof(reconcile) - 1;
	} else {
		return EPROTO;
	}
	if (output[length - 1] != '\n')
		return EPROTO;
	for (size_t index = prefix_length;
	     index < length - 1; index++) {
		const char byte = output[index];
		if (!((byte >= '0' && byte <= '9') ||
		      (byte >= 'a' && byte <= 'f')))
			return EPROTO;
	}
	*request_length = length;
	return 0;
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
	socklen_t accepting_length = sizeof(accepting);
	struct sockaddr_un local = {0};
	socklen_t local_length = sizeof(local);
	if (fstat(LISTEN_FD, &status) < 0 || !S_ISSOCK(status.st_mode) ||
	    getsockopt(
		    LISTEN_FD, SOL_SOCKET, SO_ACCEPTCONN,
		    &accepting, &accepting_length) < 0 ||
	    accepting_length != sizeof(accepting) || accepting != 1 ||
	    getsockname(
		    LISTEN_FD, (struct sockaddr *)&local,
		    &local_length) < 0 ||
	    local.sun_family != AF_UNIX)
		return -1;
	(void)unsetenv("LISTEN_PID");
	(void)unsetenv("LISTEN_FDS");
	(void)unsetenv("LISTEN_FDNAMES");
	return LISTEN_FD;
}

static pid_t spawn_launcher(
	int listener, int *request_fd, int *response_fd)
{
	const char *release_root = getenv("PI_WORKFLOW_RELEASE_ROOT");
	const char *release_hash = getenv("PI_WORKFLOW_RELEASE_HASH");
	const char *release_attestation =
		getenv("PI_WORKFLOW_RELEASE_ATTESTATION");
	const char *release_manifest_verity =
		getenv("PI_WORKFLOW_RELEASE_MANIFEST_VERITY");
	const char *run_root = getenv("PI_WORKFLOW_PRIVILEGED_RUN_ROOT");
	const char *binding_root =
		getenv("PI_WORKFLOW_PRIVILEGED_BINDING_ROOT");
	const char *agent_dir = getenv("PI_CODING_AGENT_DIR");
	const char *home = getenv("HOME");
	const char *admission =
		getenv("PI_WORKFLOW_PRIVILEGED_ADMISSION");
	if (!safe_absolute_path(release_root) ||
	    !safe_absolute_path(release_attestation) ||
	    !safe_absolute_path(run_root) ||
	    !safe_absolute_path(binding_root) ||
	    !safe_absolute_path(agent_dir) ||
	    !safe_absolute_path(home) ||
	    !fixed_hash(release_hash) ||
	    !fixed_hash(release_manifest_verity) ||
	    !exact_admission(admission))
		return -1;
	if (strlen(release_root) < 65)
		return -1;
	if (strcmp(
		    release_root + strlen(release_root) - 64,
		    release_hash + 7) != 0)
		return -1;

	char entry[PATH_MAX];
	const int entry_length = snprintf(
		entry, sizeof(entry),
		"%s/src/runtime/privileged-launcher-entry.js",
		release_root);
	if (entry_length < 1 || (size_t)entry_length >= sizeof(entry))
		return -1;
	char manifest[PATH_MAX];
	const int manifest_length = snprintf(
		manifest, sizeof(manifest), "%s/release.json", release_root);
	if (manifest_length < 1 ||
	    (size_t)manifest_length >= sizeof(manifest))
		return -1;
	const int node = root_regular("/usr/bin/node", true);
	const int launcher = root_fsverity_regular(entry, false);
	const int attestation = root_fsverity_regular(
		release_attestation, false);
	const int release_manifest = root_fsverity_digest(
		manifest, release_manifest_verity);
	if (node < 0 || launcher < 0 || attestation < 0 ||
	    release_manifest < 0) {
		if (node >= 0)
			close(node);
		if (launcher >= 0)
			close(launcher);
		if (attestation >= 0)
			close(attestation);
		if (release_manifest >= 0)
			close(release_manifest);
		return -1;
	}
	close(node);
	close(launcher);
	close(attestation);
	close(release_manifest);

	char *const arguments[] = {
		"/usr/bin/node",
		entry,
		"--broker",
		NULL,
	};
	char release_root_environment[PATH_MAX + 32];
	char release_hash_environment[128];
	char release_attestation_environment[PATH_MAX + 40];
	char release_manifest_verity_environment[128];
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
			return -1; \
	} while (0)
	ENVIRONMENT(
		release_root_environment,
		"PI_WORKFLOW_RELEASE_ROOT", release_root);
	ENVIRONMENT(
		release_hash_environment,
		"PI_WORKFLOW_RELEASE_HASH", release_hash);
	ENVIRONMENT(
		release_attestation_environment,
		"PI_WORKFLOW_RELEASE_ATTESTATION", release_attestation);
	ENVIRONMENT(
		release_manifest_verity_environment,
		"PI_WORKFLOW_RELEASE_MANIFEST_VERITY",
		release_manifest_verity);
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
		release_attestation_environment,
		release_manifest_verity_environment,
		run_root_environment,
		binding_root_environment,
		agent_dir_environment,
		home_environment,
		admission_environment,
		NULL,
	};
	int requests[2];
	int responses[2];
	if (pipe2(requests, O_CLOEXEC) < 0)
		return -1;
	if (pipe2(responses, O_CLOEXEC) < 0) {
		const int saved = errno;
		close(requests[0]);
		close(requests[1]);
		errno = saved;
		return -1;
	}
	const pid_t child = fork();
	if (child < 0) {
		const int saved = errno;
		close(requests[0]);
		close(requests[1]);
		close(responses[0]);
		close(responses[1]);
		errno = saved;
		return -1;
	}
	if (child == 0) {
		if (dup2(requests[0], STDIN_FILENO) < 0 ||
		    dup2(responses[1], STDOUT_FILENO) < 0)
			_exit(126);
		close(listener);
		close(requests[0]);
		close(requests[1]);
		close(responses[0]);
		close(responses[1]);
		execve("/usr/bin/node", arguments, environment);
		_exit(127);
	}
	close(requests[0]);
	close(responses[1]);
	*request_fd = requests[1];
	*response_fd = responses[0];
	return child;
}

static int read_response(int fd, char output[RESPONSE_BYTES], size_t *length)
{
	*length = 0;
	while (*length < RESPONSE_BYTES) {
		const ssize_t count = read(fd, output + *length, 1);
		if (count < 0) {
			if (errno == EINTR)
				continue;
			return errno;
		}
		if (count == 0)
			return EPIPE;
		(*length)++;
		if (output[*length - 1] == '\n')
			return 0;
	}
	return EOVERFLOW;
}

static int serve_client(int client, int request_fd, int response_fd)
{
	const struct timeval timeout = {
		.tv_sec = 5,
		.tv_usec = 0,
	};
	if (setsockopt(
		    client, SOL_SOCKET, SO_RCVTIMEO,
		    &timeout, sizeof(timeout)) < 0)
		return reject_fd(client, "invalid-request");
	const int peer_error = validate_socket_peer(client);
	char request[MAXIMUM_REQUEST_BYTES + 1];
	size_t request_length = 0;
	const int request_error = read_request(
		client, request, &request_length);
	if (peer_error != 0)
		return reject_fd(client, "peer-not-authorized");
	if (request_error != 0)
		return reject_fd(client, "invalid-request");
	if (write_all(request_fd, request, request_length) != 0)
		return -1;
	char response[RESPONSE_BYTES];
	size_t response_length;
	if (read_response(response_fd, response, &response_length) != 0)
		return -1;
	if (write_all(client, response, response_length) != 0)
		return 0;
	return 0;
}

int main(void)
{
	if (geteuid() != 0)
		return 1;
	const int listener = inherited_listener();
	if (listener < 0)
		return 1;
	if (signal(SIGPIPE, SIG_IGN) == SIG_ERR)
		return 1;
	int request_fd;
	int response_fd;
	const pid_t launcher = spawn_launcher(
		listener, &request_fd, &response_fd);
	if (launcher < 1)
		return 1;
	char ready[RESPONSE_BYTES];
	size_t ready_length;
	if (read_response(
		    response_fd, ready, &ready_length) != 0 ||
	    ready_length != strlen("ready-v1\n") ||
	    memcmp(ready, "ready-v1\n", ready_length) != 0 ||
	    sd_notify(0, "READY=1") <= 0) {
		close(request_fd);
		close(response_fd);
		(void)kill(launcher, SIGTERM);
		(void)waitpid(launcher, NULL, 0);
		return 1;
	}
	for (;;) {
		const int client = accept4(
			listener, NULL, NULL, SOCK_CLOEXEC);
		if (client < 0) {
			if (errno == EINTR)
				continue;
			break;
		}
		const int result = serve_client(
			client, request_fd, response_fd);
		(void)shutdown(client, SHUT_RDWR);
		(void)close(client);
		if (result < 0)
			break;
		int status;
		if (waitpid(launcher, &status, WNOHANG) == launcher)
			break;
	}
	close(request_fd);
	close(response_fd);
	(void)kill(launcher, SIGTERM);
	(void)waitpid(launcher, NULL, 0);
	return 1;
}
