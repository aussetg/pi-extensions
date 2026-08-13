#define _GNU_SOURCE

#include "workflow-btrfs-broker-common.h"

#include <limits.h>
#include <sys/socket.h>
#include <sys/un.h>

#define ROOT_FD 3
#define BROKER_FD 4
#define MAXIMUM_REQUEST_BYTES 512U
#define MAXIMUM_RESPONSE_BYTES 1024U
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
	memcpy(CMSG_DATA(header), &(int){ROOT_FD}, sizeof(int));
	ssize_t sent;
	do {
		sent = sendmsg(broker, &message, MSG_NOSIGNAL);
	} while (sent < 0 && errno == EINTR);
	if (sent < 0)
		return errno;
	return (size_t)sent == length ? 0 : EIO;
}

static bool safe_token(const char *value)
{
	const size_t length = strnlen(value, 256);
	if (length < 1 || length >= 256)
		return false;
	for (size_t index = 0; index < length; index++)
		if (value[index] <= ' ' || value[index] == 0x7f)
			return false;
	return true;
}

static bool valid_run_id(const char *value)
{
	if (strlen(value) != 37 || memcmp(value, "flow_", 5) != 0)
		return false;
	for (size_t index = 5; index < 37; index++)
		if (!((value[index] >= '0' && value[index] <= '9') ||
		      (value[index] >= 'a' && value[index] <= 'f')))
			return false;
	return true;
}

int main(int argc, char **argv)
{
	const char *operation = "quota";
	uint8_t uuid[BTRFS_UUID_SIZE];
	uint64_t number;
	if (argc < 6 || argc > 7 || strcmp(argv[1], operation) != 0 ||
	    fcntl(ROOT_FD, F_GETFD) < 0 ||
	    !safe_token(argv[2]) ||
	    !valid_run_id(argv[3]) ||
	    !broker_parse_uuid(argv[4], uuid) ||
	    !broker_parse_uuid(argv[5], uuid)) {
		broker_print_error(operation, EINVAL);
		return 1;
	}
	for (int index = 3; index < argc; index++)
		if (!safe_token(argv[index])) {
			broker_print_error(operation, EINVAL);
			return 1;
		}
	if (
		(strcmp(argv[2], "remove") == 0 && argc != 6) ||
		((strcmp(argv[2], "ensure") == 0 ||
		  strcmp(argv[2], "inspect") == 0) && argc != 6) ||
		(strcmp(argv[2], "inspect-member") == 0 && argc != 7) ||
		(strcmp(argv[2], "remove") != 0 &&
		 strcmp(argv[2], "ensure") != 0 &&
		 strcmp(argv[2], "inspect") != 0 &&
		 strcmp(argv[2], "inspect-member") != 0) ||
		(argc == 7 &&
		 !broker_parse_u64(
			 argv[6], 256, (UINT64_C(1) << 48) - 1,
			 &number))
	) {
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
	int length = snprintf(
		request, sizeof(request), "quota-v2 %s %s %s %s",
		argv[2], argv[3], argv[4], argv[5]);
	for (int index = 6; index < argc && length > 0; index++)
		length += snprintf(
			request + length, sizeof(request) - (size_t)length,
			" %s", argv[index]);
	if (length < 1 || (size_t)length + 1 > MAXIMUM_REQUEST_BYTES) {
		broker_print_error(operation, EOVERFLOW);
		return 1;
	}
	request[length++] = '\n';
	const int send_error = send_request(
		broker, request, (size_t)length);
	if (send_error) {
		broker_print_error(operation, send_error);
		return 1;
	}
	char response[MAXIMUM_RESPONSE_BYTES + 1];
	ssize_t received;
	do {
		received = recv(
			broker, response, MAXIMUM_RESPONSE_BYTES, 0);
	} while (received < 0 && errno == EINTR);
	if (received < 1 || received > (ssize_t)MAXIMUM_RESPONSE_BYTES) {
		broker_print_error(operation, received < 0 ? errno : EPROTO);
		return 1;
	}
	return write(STDOUT_FILENO, response, (size_t)received) == received
		? 0 : 1;
}
