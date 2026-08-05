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

#define PHYSICAL_SOCKET_PATH "/run/pi-workflows/physical.sock"
#define MAXIMUM_PACKET_BYTES (64U * 1024U)

static bool exact_arguments(int argc, char **argv)
{
	if (argc < 2)
		return false;
	const char *operation = argv[1];
	const bool valid =
		((strcmp(operation, "create") == 0 ||
		  strcmp(operation, "inspect") == 0) && argc == 12) ||
		((strcmp(operation, "create-prefix") == 0 ||
		  strcmp(operation, "inspect-prefix") == 0) && argc == 13) ||
		((strcmp(operation, "graft-prefix") == 0 ||
		  strcmp(operation, "inspect-graft") == 0) && argc == 15) ||
		(strcmp(operation, "detach") == 0 && argc == 5) ||
		(strcmp(operation, "retire-private-root") == 0 && argc == 4);
	if (!valid)
		return false;
	for (int index = 1; index < argc; index++) {
		const size_t length = strlen(argv[index]);
		if (length < 1 || length >= PATH_MAX)
			return false;
	}
	return true;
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

static int emit_error(const char *operation, int error)
{
	(void)dprintf(
		STDOUT_FILENO,
		"{\"ok\":false,\"operation\":\"%s\","
		"\"stage\":\"physical-broker\","
		"\"errno\":%d,\"productionAdmission\":false}\n",
		operation, error > 0 ? error : EIO);
	return 1;
}

int main(int argc, char **argv)
{
	if (!exact_arguments(argc, argv))
		return emit_error(
			argc >= 2 ? argv[1] : "arguments", EINVAL);
	size_t packet_bytes = strlen("view-v1") + 1;
	for (int index = 1; index < argc; index++)
		packet_bytes += strlen(argv[index]) + 1;
	if (packet_bytes > MAXIMUM_PACKET_BYTES)
		return emit_error(argv[1], EOVERFLOW);
	char *packet = calloc(packet_bytes, 1);
	if (packet == NULL)
		return emit_error(argv[1], errno);
	size_t offset = 0;
	memcpy(packet + offset, "view-v1", strlen("view-v1") + 1);
	offset += strlen("view-v1") + 1;
	for (int index = 1; index < argc; index++) {
		const size_t length = strlen(argv[index]) + 1;
		memcpy(packet + offset, argv[index], length);
		offset += length;
	}
	const int broker = connect_broker();
	if (broker < 0) {
		const int saved = errno;
		free(packet);
		return emit_error(argv[1], saved);
	}
	ssize_t sent;
	do {
		sent = send(
			broker, packet, packet_bytes, MSG_NOSIGNAL);
	} while (sent < 0 && errno == EINTR);
	free(packet);
	if (sent < 0 || (size_t)sent != packet_bytes) {
		const int saved = sent < 0 ? errno : EIO;
		(void)close(broker);
		return emit_error(argv[1], saved);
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
			argv[1], received < 0 ? errno : EPROTO);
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
