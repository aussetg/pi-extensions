#define _GNU_SOURCE

#include "workflow-btrfs-broker-common.h"

#include <limits.h>
#include <sys/socket.h>
#include <sys/un.h>

#define PARENT_FD 3
#define BROKER_FD 4
#define MINIMUM_DEADLINE_MS 100ULL
#define MAXIMUM_DEADLINE_MS 300000ULL
#define MAXIMUM_REQUEST_BYTES 384U
#define MAXIMUM_RESPONSE_BYTES 128U
#define PHYSICAL_SOCKET_PATH "/run/pi-workflows/physical.sock"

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
	if (broker != BROKER_FD) {
		if (dup3(broker, BROKER_FD, O_CLOEXEC) < 0) {
			const int saved = errno;
			(void)close(broker);
			errno = saved;
			return -1;
		}
		(void)close(broker);
	}
	return BROKER_FD;
}

static int send_request(int broker, const char *request, size_t length)
{
	char control[CMSG_SPACE(sizeof(int))] = {0};
	struct iovec vector = {
		.iov_base = (void *)request,
		.iov_len = length,
	};
	struct msghdr message = {
		.msg_iov = &vector,
		.msg_iovlen = 1,
		.msg_control = control,
		.msg_controllen = sizeof(control),
	};
	struct cmsghdr *header = CMSG_FIRSTHDR(&message);
	if (header == NULL)
		return EIO;
	header->cmsg_level = SOL_SOCKET;
	header->cmsg_type = SCM_RIGHTS;
	header->cmsg_len = CMSG_LEN(sizeof(int));
	memcpy(CMSG_DATA(header), &(int){PARENT_FD}, sizeof(int));
	ssize_t sent;
	do {
		sent = sendmsg(broker, &message, MSG_NOSIGNAL);
	} while (sent < 0 && errno == EINTR);
	if (sent < 0)
		return errno;
	return (size_t)sent == length ? 0 : EIO;
}

static int receive_response(
	int broker, char response[MAXIMUM_RESPONSE_BYTES + 1],
	size_t *length)
{
	ssize_t received;
	do {
		received = recv(
			broker, response, MAXIMUM_RESPONSE_BYTES, 0);
	} while (received < 0 && errno == EINTR);
	if (received < 0)
		return errno;
	if (received == 0 || (size_t)received > MAXIMUM_RESPONSE_BYTES)
		return EPROTO;
	response[received] = '\0';
	*length = (size_t)received;
	return 0;
}

static bool parse_error(const char *response, int *error)
{
	static const char prefix[] = "error-v1 ";
	const size_t length = strlen(response);
	if (length < sizeof(prefix) + 1 ||
	    memcmp(response, prefix, sizeof(prefix) - 1) != 0 ||
	    response[length - 1] != '\n')
		return false;
	char value[16];
	const size_t digits = length - (sizeof(prefix) - 1) - 1;
	if (digits < 1 || digits >= sizeof(value))
		return false;
	memcpy(value, response + sizeof(prefix) - 1, digits);
	value[digits] = '\0';
	uint64_t parsed;
	if (!broker_parse_u64(value, 1, INT_MAX, &parsed))
		return false;
	*error = (int)parsed;
	return true;
}

static bool parse_success(
	char *response, const char *name, uint64_t *subvolume_id)
{
	static const char prefix[] = "ok-v1 ";
	const size_t length = strlen(response);
	if (length < sizeof(prefix) + 1 ||
	    memcmp(response, prefix, sizeof(prefix) - 1) != 0 ||
	    response[length - 1] != '\n')
		return false;
	response[length - 1] = '\0';
	char *received_name = response + sizeof(prefix) - 1;
	char *space = strchr(received_name, ' ');
	if (space == NULL || strchr(space + 1, ' ') != NULL)
		return false;
	*space = '\0';
	return strcmp(received_name, name) == 0 &&
	       broker_parse_u64(
		       space + 1, 1, UINT64_MAX, subvolume_id);
}

int main(int argc, char **argv)
{
	const char *operation = "delete-subvolume";
	uint8_t uuid[BTRFS_UUID_SIZE];
	uint64_t parent_device;
	uint64_t parent_inode;
	uint64_t deadline_ms;
	if (argc != 11 || strcmp(argv[1], operation) != 0 ||
	    fcntl(PARENT_FD, F_GETFD) < 0 ||
	    !broker_valid_object_name(argv[2]) ||
	    !broker_parse_uuid(argv[3], uuid) ||
	    !broker_parse_uuid(argv[4], uuid) ||
	    !broker_parse_uuid(argv[5], uuid) ||
	    !broker_parse_uuid(argv[6], uuid) ||
	    (strcmp(argv[7], "0") != 0 &&
	     strcmp(argv[7], "1") != 0) ||
	    !broker_parse_u64(
		    argv[8], 1, UINT64_MAX, &parent_device) ||
	    !broker_parse_u64(
		    argv[9], 1, UINT64_MAX, &parent_inode) ||
	    !broker_parse_u64(
		    argv[10], MINIMUM_DEADLINE_MS,
		    MAXIMUM_DEADLINE_MS, &deadline_ms)) {
		broker_print_error(operation, EINVAL);
		return 1;
	}
	const int broker = connect_broker();
	if (broker < 0) {
		broker_print_error(operation, errno);
		return 1;
	}
	const int hardening_error = broker_harden_physical_client(5);
	if (hardening_error) {
		broker_print_error(operation, hardening_error);
		return 1;
	}
	char request[MAXIMUM_REQUEST_BYTES + 1];
	const int request_length = snprintf(
		request, sizeof(request),
		"retire-v1 %s %s %s %s %s %s %s %s %s\n",
		argv[2], argv[3], argv[4], argv[5], argv[6],
		argv[7], argv[8], argv[9], argv[10]);
	if (request_length < 1 ||
	    (size_t)request_length > MAXIMUM_REQUEST_BYTES) {
		broker_print_error(operation, EOVERFLOW);
		return 1;
	}
	const int send_error = send_request(
		broker, request, (size_t)request_length);
	if (send_error) {
		broker_print_error(operation, send_error);
		return 1;
	}
	char response[MAXIMUM_RESPONSE_BYTES + 1];
	size_t response_length;
	const int receive_error = receive_response(
		broker, response, &response_length);
	(void)response_length;
	if (receive_error) {
		broker_print_error(operation, receive_error);
		return 1;
	}
	int physical_error;
	if (parse_error(response, &physical_error)) {
		broker_print_error(operation, physical_error);
		return 1;
	}
	uint64_t subvolume_id;
	if (!parse_success(response, argv[2], &subvolume_id)) {
		broker_print_error(operation, EPROTO);
		return 1;
	}
	(void)dprintf(
		STDOUT_FILENO,
		"{\"ok\":true,\"operation\":\"delete-subvolume\","
		"\"name\":\"%s\",\"subvolumeId\":\"%" PRIu64 "\","
		"\"synced\":true}\n",
		argv[2], subvolume_id);
	return 0;
}
