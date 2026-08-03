#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <inttypes.h>
#include <linux/capability.h>
#include <linux/prctl.h>
#include <openssl/evp.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#define COLLECTOR_UID 2000U
#define COLLECTOR_GID 2000U
#define STORAGE_UID 1000U
#define STORAGE_GID 1000U
#define MINIMUM_STREAM_BYTES (64ULL * 1024ULL)
#define MAXIMUM_STREAM_BYTES (1024ULL * 1024ULL * 1024ULL)
#define MINIMUM_PIPE_BYTES 4096
#define MAXIMUM_PIPE_BYTES (1024 * 1024)
#define MINIMUM_DEADLINE_MS 100ULL
#define MAXIMUM_DEADLINE_MS 300000ULL

static bool fixed_id(
	const char *value, const char *prefix, size_t hexadecimal)
{
	const size_t prefix_length = strlen(prefix);
	if (strlen(value) != prefix_length + hexadecimal ||
	    memcmp(value, prefix, prefix_length) != 0)
		return false;
	for (size_t index = prefix_length;
	     index < prefix_length + hexadecimal; index++) {
		const char byte = value[index];
		if (!((byte >= '0' && byte <= '9') ||
		      (byte >= 'a' && byte <= 'f')))
			return false;
	}
	return true;
}

static bool fixed_hash(const char *value)
{
	return fixed_id(value, "sha256:", 64);
}

static bool parse_u64(
	const char *input, uint64_t minimum, uint64_t maximum,
	uint64_t *output)
{
	if (!input[0] || (input[0] == '0' && input[1] != '\0'))
		return false;
	for (const char *cursor = input; *cursor; cursor++)
		if (*cursor < '0' || *cursor > '9')
			return false;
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

static uint64_t monotonic_milliseconds(void)
{
	struct timespec value;
	if (clock_gettime(CLOCK_MONOTONIC, &value) < 0)
		return 0;
	return (uint64_t)value.tv_sec * UINT64_C(1000) +
	       (uint64_t)value.tv_nsec / UINT64_C(1000000);
}

static int write_all(int fd, const uint8_t *value, size_t length)
{
	while (length > 0) {
		const ssize_t written = write(fd, value, length);
		if (written < 0) {
			if (errno == EINTR)
				continue;
			return errno;
		}
		if (written == 0)
			return EIO;
		value += written;
		length -= (size_t)written;
	}
	return 0;
}

static int send_packet(const char *value)
{
	const size_t length = strlen(value);
	if (length == 0 || length > 32768)
		return EOVERFLOW;
	const ssize_t sent = send(
		STDERR_FILENO, value, length, MSG_NOSIGNAL);
	if (sent < 0)
		return errno;
	return (size_t)sent == length ? 0 : EIO;
}

static int exact_credentials(const char **failure)
{
	uid_t real_uid;
	uid_t effective_uid;
	uid_t saved_uid;
	gid_t real_gid;
	gid_t effective_gid;
	gid_t saved_gid;
	if (getresuid(&real_uid, &effective_uid, &saved_uid) < 0 ||
	    getresgid(&real_gid, &effective_gid, &saved_gid) < 0) {
		*failure = "identity-read";
		return errno;
	}
	if (real_uid != COLLECTOR_UID ||
	    effective_uid != COLLECTOR_UID ||
	    saved_uid != COLLECTOR_UID ||
	    real_gid != COLLECTOR_GID ||
	    effective_gid != COLLECTOR_GID ||
	    saved_gid != COLLECTOR_GID) {
		*failure = "identity";
		return EPERM;
	}
	gid_t groups[1] = {0};
	const int count = getgroups(1, groups);
	if (count != 1 || groups[0] != COLLECTOR_GID) {
		*failure = "groups";
		return EPERM;
	}
	if (prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) != 1) {
		*failure = "no-new-privileges";
		return EPERM;
	}

	struct __user_cap_header_struct header = {
		.version = _LINUX_CAPABILITY_VERSION_3,
		.pid = 0,
	};
	struct __user_cap_data_struct data[2] = {{0}, {0}};
	if (syscall(SYS_capget, &header, &data) < 0) {
		*failure = "capability-read";
		return errno;
	}
	for (size_t index = 0; index < 2; index++) {
		if (data[index].effective != 0 ||
		    data[index].permitted != 0 ||
		    data[index].inheritable != 0) {
			*failure = "capability-process-sets";
			return EPERM;
		}
	}
	for (int capability = 0;; capability++) {
		const int bounded = prctl(
			PR_CAPBSET_READ, capability, 0, 0, 0);
		if (bounded < 0) {
			if (errno == EINVAL)
				break;
			*failure = "capability-bounding-read";
			return errno;
		}
		if (bounded != 0) {
			*failure = "capability-bounding-set";
			return EPERM;
		}
		const int ambient = prctl(
			PR_CAP_AMBIENT, PR_CAP_AMBIENT_IS_SET,
			capability, 0, 0);
		if (ambient < 0) {
			*failure = "capability-ambient-read";
			return errno;
		}
		if (ambient != 0) {
			*failure = "capability-ambient-set";
			return EPERM;
		}
	}
	return 0;
}

static int exact_descriptors(
	uint64_t expected_capacity,
	uint64_t *pipe_device,
	uint64_t *pipe_inode,
	uint64_t *output_device,
	uint64_t *output_inode)
{
	struct stat pipe_status;
	struct stat output_status;
	if (fstat(STDIN_FILENO, &pipe_status) < 0 ||
	    fstat(STDOUT_FILENO, &output_status) < 0)
		return errno;
	if (!S_ISFIFO(pipe_status.st_mode) ||
	    pipe_status.st_uid != STORAGE_UID ||
	    pipe_status.st_gid != STORAGE_GID ||
	    pipe_status.st_nlink != 1 ||
	    (pipe_status.st_mode & 0777) != 0600 ||
	    !S_ISREG(output_status.st_mode) ||
	    output_status.st_uid != STORAGE_UID ||
	    output_status.st_gid != STORAGE_GID ||
	    output_status.st_nlink != 1 ||
	    (output_status.st_mode & 0777) != 0600 ||
	    output_status.st_size != 0)
		return ESTALE;
	const int pipe_flags = fcntl(STDIN_FILENO, F_GETFL);
	const int output_flags = fcntl(STDOUT_FILENO, F_GETFL);
	const int capacity = fcntl(STDIN_FILENO, F_GETPIPE_SZ);
	if (pipe_flags < 0 || output_flags < 0 || capacity < 0)
		return errno;
	if ((pipe_flags & O_ACCMODE) != O_RDONLY ||
	    !(pipe_flags & O_NONBLOCK) ||
	    (output_flags & O_ACCMODE) == O_RDONLY ||
	    (output_flags & O_APPEND) ||
	    (uint64_t)capacity != expected_capacity)
		return EINVAL;
	if (lseek(STDOUT_FILENO, 0, SEEK_CUR) != 0)
		return EINVAL;
	int socket_type = 0;
	socklen_t type_size = sizeof(socket_type);
	struct ucred peer = {0};
	socklen_t peer_size = sizeof(peer);
	if (getsockopt(
		    STDERR_FILENO, SOL_SOCKET, SO_TYPE,
		    &socket_type, &type_size) < 0 ||
	    socket_type != SOCK_SEQPACKET ||
	    getsockopt(
		    STDERR_FILENO, SOL_SOCKET, SO_PEERCRED,
		    &peer, &peer_size) < 0 ||
	    peer.uid != 0 || peer.gid != 0)
		return EPERM;
	*pipe_device = (uint64_t)pipe_status.st_dev;
	*pipe_inode = (uint64_t)pipe_status.st_ino;
	*output_device = (uint64_t)output_status.st_dev;
	*output_inode = (uint64_t)output_status.st_ino;
	return 0;
}

static void digest_hex(
	const unsigned char *digest, size_t length, char output[65])
{
	static const char hexadecimal[] = "0123456789abcdef";
	for (size_t index = 0; index < length; index++) {
		output[index * 2] = hexadecimal[digest[index] >> 4];
		output[index * 2 + 1] =
			hexadecimal[digest[index] & 0x0f];
	}
	output[length * 2] = '\0';
}

static int collect_stream(
	uint64_t maximum, uint64_t deadline_ms,
	uint64_t *total, char digest_output[65])
{
	EVP_MD_CTX *digest = EVP_MD_CTX_new();
	if (!digest)
		return ENOMEM;
	int result = EVP_DigestInit_ex(
		digest, EVP_sha256(), NULL) == 1 ? 0 : EIO;
	uint8_t buffer[64 * 1024];
	const uint64_t started = monotonic_milliseconds();
	while (!result) {
		const uint64_t now = monotonic_milliseconds();
		if (now == 0 || now < started ||
		    now - started > deadline_ms) {
			result = ETIMEDOUT;
			break;
		}
		const int remaining_timeout = (int)(
			deadline_ms - (now - started) > 10000
				? 10000
				: deadline_ms - (now - started));
		struct pollfd descriptor = {
			.fd = STDIN_FILENO,
			.events = POLLIN | POLLHUP | POLLERR,
		};
		const int polled = poll(&descriptor, 1, remaining_timeout);
		if (polled < 0) {
			if (errno == EINTR)
				continue;
			result = errno;
			break;
		}
		if (polled == 0)
			continue;
		const uint64_t room = maximum - *total;
		const size_t requested = room < sizeof(buffer)
			? (size_t)room + 1
			: sizeof(buffer);
		const ssize_t amount = read(
			STDIN_FILENO, buffer, requested);
		if (amount < 0) {
			if (errno == EINTR || errno == EAGAIN)
				continue;
			result = errno;
			break;
		}
		if (amount == 0)
			break;
		if ((uint64_t)amount > room) {
			result = EFBIG;
			break;
		}
		result = write_all(
			STDOUT_FILENO, buffer, (size_t)amount);
		if (!result &&
		    EVP_DigestUpdate(
			    digest, buffer, (size_t)amount) != 1)
			result = EIO;
		*total += (uint64_t)amount;
	}
	if (!result && fdatasync(STDOUT_FILENO) < 0)
		result = errno;
	unsigned char digest_bytes[EVP_MAX_MD_SIZE];
	unsigned int digest_length = 0;
	if (!result &&
	    EVP_DigestFinal_ex(
		    digest, digest_bytes, &digest_length) != 1)
		result = EIO;
	if (!result && digest_length != 32)
		result = EIO;
	if (!result)
		digest_hex(
			digest_bytes, (size_t)digest_length,
			digest_output);
	EVP_MD_CTX_free(digest);
	return result;
}

int main(int argc, char **argv)
{
	/*
	 * policy hash, transition, source Q, proposal P,
	 * maximum stream bytes, deadline milliseconds, pipe capacity.
	 */
	uint64_t maximum = 0;
	uint64_t deadline_ms = 0;
	uint64_t capacity = 0;
	if (argc != 8 || !fixed_hash(argv[1]) ||
	    !fixed_id(argv[2], "transition_", 32) ||
	    !fixed_id(argv[3], "obj_", 32) ||
	    !fixed_id(argv[4], "obj_", 32) ||
	    !parse_u64(
		    argv[5], MINIMUM_STREAM_BYTES,
		    MAXIMUM_STREAM_BYTES, &maximum) ||
	    !parse_u64(
		    argv[6], MINIMUM_DEADLINE_MS,
		    MAXIMUM_DEADLINE_MS, &deadline_ms) ||
	    !parse_u64(
		    argv[7], MINIMUM_PIPE_BYTES,
		    MAXIMUM_PIPE_BYTES, &capacity) ||
	    prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) < 0)
		return 2;

	uint64_t pipe_device = 0;
	uint64_t pipe_inode = 0;
	uint64_t output_device = 0;
	uint64_t output_inode = 0;
	const char *preflight_stage = "credentials";
	const char *preflight_detail = "credentials";
	int error = exact_credentials(&preflight_detail);
	if (!error) {
		preflight_stage = "descriptors";
		preflight_detail = "descriptor-contract";
		error = exact_descriptors(
			capacity, &pipe_device, &pipe_inode,
			&output_device, &output_inode);
	}
	if (error) {
		char packet[256];
		(void)snprintf(
			packet, sizeof(packet),
			"{\"event\":\"error\",\"stage\":\"%s\","
			"\"detail\":\"%s\",\"errno\":%d}\n",
			preflight_stage, preflight_detail, error);
		(void)send_packet(packet);
		return 1;
	}

	char ready[2048];
	const int ready_length = snprintf(
		ready, sizeof(ready),
		"{\"event\":\"ready\","
		"\"format\":\"pi-workflow-proposal-collector-ready\","
		"\"formatVersion\":1,\"transitionId\":\"%s\","
		"\"sourceObjectId\":\"%s\",\"proposalObjectId\":\"%s\","
		"\"policyHash\":\"%s\",\"namespacePid\":\"%ld\","
		"\"uid\":\"2000\",\"gid\":\"2000\","
		"\"groups\":[\"2000\"],"
		"\"capabilities\":\"all-five-empty\","
		"\"noNewPrivileges\":true,"
		"\"pipeDevice\":\"%" PRIu64 "\","
		"\"pipeInode\":\"%" PRIu64 "\","
		"\"pipeCapacity\":%" PRIu64 ","
		"\"outputDevice\":\"%" PRIu64 "\","
		"\"outputInode\":\"%" PRIu64 "\","
		"\"maximumStreamBytes\":%" PRIu64 ","
		"\"productionAdmission\":false}\n",
		argv[2], argv[3], argv[4], argv[1],
		(long)getpid(), pipe_device, pipe_inode, capacity,
		output_device, output_inode, maximum);
	if (ready_length < 1 ||
	    (size_t)ready_length >= sizeof(ready) ||
	    send_packet(ready) != 0)
		return 1;

	uint64_t total = 0;
	char digest[65] = "";
	error = collect_stream(
		maximum, deadline_ms, &total, digest);
	if (error) {
		char packet[512];
		(void)snprintf(
			packet, sizeof(packet),
			"{\"event\":\"error\",\"stage\":\"collect\","
			"\"errno\":%d,\"bytes\":\"%" PRIu64 "\"}\n",
			error, total);
		(void)send_packet(packet);
		return 1;
	}
	char done[512];
	const int done_length = snprintf(
		done, sizeof(done),
		"{\"event\":\"done\",\"outcome\":\"eof\","
		"\"bytes\":\"%" PRIu64 "\","
		"\"sha256\":\"sha256:%s\"}\n",
		total, digest);
	if (done_length < 1 || (size_t)done_length >= sizeof(done) ||
	    send_packet(done) != 0)
		return 1;
	return 0;
}
