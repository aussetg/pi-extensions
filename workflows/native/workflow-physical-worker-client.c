#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <linux/limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#ifndef WORKER_ROLE
#define WORKER_ROLE "invalid-build"
#endif

#define PHYSICAL_SOCKET_PATH "/run/pi-workflows/physical.sock"
#define MAXIMUM_REQUEST_BYTES (64U * 1024U)
#define MAXIMUM_RESPONSE_BYTES 64U
#define MAXIMUM_DESCRIPTORS 8U

static int connect_broker(void)
{
	const int broker = socket(
		AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0);
	if (broker < 0)
		return -1;
	const struct sockaddr_un address = {
		.sun_family = AF_UNIX,
		.sun_path = PHYSICAL_SOCKET_PATH,
	};
	if (connect(
		    broker, (const struct sockaddr *)&address,
		    sizeof(address)) < 0) {
		const int saved = errno;
		(void)close(broker);
		errno = saved;
		return -1;
	}
	return broker;
}

static unsigned int descriptor_count(void)
{
	unsigned int count = 0;
	while (count < MAXIMUM_DESCRIPTORS &&
	       fcntl((int)count, F_GETFD) >= 0)
		count++;
	return count;
}

static int send_request(
	int broker, const char *bytes, size_t length,
	unsigned int descriptors)
{
	char control[CMSG_SPACE(sizeof(int) * MAXIMUM_DESCRIPTORS)] = {0};
	struct iovec vector = {
		.iov_base = (void *)bytes,
		.iov_len = length,
	};
	struct msghdr message = {
		.msg_iov = &vector,
		.msg_iovlen = 1,
		.msg_control = control,
		.msg_controllen = CMSG_SPACE(sizeof(int) * descriptors),
	};
	struct cmsghdr *header = CMSG_FIRSTHDR(&message);
	if (header == NULL)
		return EIO;
	header->cmsg_level = SOL_SOCKET;
	header->cmsg_type = SCM_RIGHTS;
	header->cmsg_len = CMSG_LEN(sizeof(int) * descriptors);
	int values[MAXIMUM_DESCRIPTORS];
	for (unsigned int index = 0; index < descriptors; index++)
		values[index] = (int)index;
	memcpy(CMSG_DATA(header), values, sizeof(int) * descriptors);
	ssize_t sent;
	do {
		sent = sendmsg(broker, &message, MSG_NOSIGNAL);
	} while (sent < 0 && errno == EINTR);
	if (sent < 0)
		return errno;
	return (size_t)sent == length ? 0 : EIO;
}

static int response_status(int broker)
{
	char response[MAXIMUM_RESPONSE_BYTES + 1];
	ssize_t received;
	do {
		received = recv(
			broker, response, MAXIMUM_RESPONSE_BYTES, 0);
	} while (received < 0 && errno == EINTR);
	if (received < 0)
		return 126;
	if (received < 10 || received > (ssize_t)MAXIMUM_RESPONSE_BYTES)
		return 126;
	response[received] = '\0';
	static const char prefix[] = "exit-v1 ";
	if (memcmp(response, prefix, sizeof(prefix) - 1) != 0 ||
	    response[received - 1] != '\n')
		return 126;
	response[received - 1] = '\0';
	errno = 0;
	char *end = NULL;
	const long value = strtol(response + sizeof(prefix) - 1, &end, 10);
	if (errno != 0 || end == NULL || *end != '\0' ||
	    value < 0 || value > 255)
		return 126;
	return (int)value;
}

int main(int argc, char **argv)
{
	if (argc < 2 || argc > 64)
		return 2;
	size_t length = strlen("exec-v1") + 1 +
		strlen(WORKER_ROLE) + 1;
	for (int index = 1; index < argc; index++) {
		const size_t size = strnlen(argv[index], PATH_MAX);
		if (size == 0 || size >= PATH_MAX)
			return 2;
		length += size + 1;
	}
	if (length > MAXIMUM_REQUEST_BYTES)
		return 2;
	char *request = calloc(length, 1);
	if (request == NULL)
		return 126;
	size_t offset = 0;
#define APPEND(value) \
	do { \
		const size_t size = strlen(value) + 1; \
		memcpy(request + offset, value, size); \
		offset += size; \
	} while (0)
	APPEND("exec-v1");
	APPEND(WORKER_ROLE);
	for (int index = 1; index < argc; index++)
		APPEND(argv[index]);
#undef APPEND
	const unsigned int descriptors = descriptor_count();
	if (descriptors < 3) {
		free(request);
		return 126;
	}
	const int broker = connect_broker();
	if (broker < 0) {
		free(request);
		return 126;
	}
	const int error = send_request(
		broker, request, length, descriptors);
	free(request);
	if (error != 0) {
		(void)close(broker);
		return 126;
	}
	const int status = response_status(broker);
	(void)close(broker);
	return status;
}
