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

#define SOURCE_FD 3
#define TARGET_FD 4
#define OUTPUT_FD 5
#define PHYSICAL_SOCKET_PATH "/run/pi-workflows/physical.sock"
#define MAXIMUM_PACKET_BYTES (64U * 1024U)

static int emit_error(int error)
{
	(void)dprintf(
		STDOUT_FILENO,
		"{\"ok\":false,\"operation\":\"send-no-data-pipe\","
		"\"errno\":%d}\n",
		error > 0 ? error : EIO);
	return 1;
}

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

int main(int argc, char **argv)
{
	if (argc != 11 ||
	    strcmp(argv[1], "send-no-data-pipe") != 0 ||
	    fcntl(SOURCE_FD, F_GETFD) < 0 ||
	    fcntl(TARGET_FD, F_GETFD) < 0 ||
	    fcntl(OUTPUT_FD, F_GETFD) < 0)
		return emit_error(EINVAL);
	size_t packet_bytes = strlen("send-v1") + 1;
	for (int index = 1; index < argc; index++) {
		const size_t length = strlen(argv[index]);
		if (length < 1 || length >= PATH_MAX)
			return emit_error(EINVAL);
		packet_bytes += length + 1;
	}
	if (packet_bytes > MAXIMUM_PACKET_BYTES)
		return emit_error(EOVERFLOW);
	char *packet = calloc(packet_bytes, 1);
	if (packet == NULL)
		return emit_error(errno);
	size_t offset = 0;
	memcpy(packet + offset, "send-v1", strlen("send-v1") + 1);
	offset += strlen("send-v1") + 1;
	for (int index = 1; index < argc; index++) {
		const size_t length = strlen(argv[index]) + 1;
		memcpy(packet + offset, argv[index], length);
		offset += length;
	}
	const int broker = connect_broker();
	if (broker < 0) {
		const int saved = errno;
		free(packet);
		return emit_error(saved);
	}
	const int descriptors[3] = {
		SOURCE_FD,
		TARGET_FD,
		OUTPUT_FD,
	};
	char control[CMSG_SPACE(sizeof(descriptors))] = {0};
	struct iovec vector = {
		.iov_base = packet,
		.iov_len = packet_bytes,
	};
	struct msghdr message = {
		.msg_iov = &vector,
		.msg_iovlen = 1,
		.msg_control = control,
		.msg_controllen = sizeof(control),
	};
	struct cmsghdr *header = CMSG_FIRSTHDR(&message);
	if (header == NULL) {
		free(packet);
		(void)close(broker);
		return emit_error(EIO);
	}
	header->cmsg_level = SOL_SOCKET;
	header->cmsg_type = SCM_RIGHTS;
	header->cmsg_len = CMSG_LEN(sizeof(descriptors));
	memcpy(CMSG_DATA(header), descriptors, sizeof(descriptors));
	ssize_t sent;
	do {
		sent = sendmsg(broker, &message, MSG_NOSIGNAL);
	} while (sent < 0 && errno == EINTR);
	free(packet);
	if (sent < 0 || (size_t)sent != packet_bytes) {
		const int saved = sent < 0 ? errno : EIO;
		(void)close(broker);
		return emit_error(saved);
	}
	uint8_t response[MAXIMUM_PACKET_BYTES];
	ssize_t received;
	do {
		received = recv(
			broker, response, sizeof(response), 0);
	} while (received < 0 && errno == EINTR);
	(void)close(broker);
	if (received < 1 ||
	    (response[0] != 0U && response[0] != 1U))
		return emit_error(
			received < 0 ? errno : EPROTO);
	const size_t output_bytes = (size_t)received - 1;
	size_t written = 0;
	while (written < output_bytes) {
		const ssize_t count = write(
			STDOUT_FILENO, response + 1 + written,
			output_bytes - written);
		if (count < 0) {
			if (errno == EINTR)
				continue;
			return 1;
		}
		written += (size_t)count;
	}
	return response[0] == 0U ? 0 : 1;
}
