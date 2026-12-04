#define main workflow_physical_broker_main
#include "../../native/workflow-physical-broker.c"
#undef main

#include <assert.h>

static void check_tokens(size_t count, size_t token_bytes, int expected)
{
	char packet[MAXIMUM_REQUEST_BYTES] = "exec-v1\0btrfs";
	size_t used = sizeof("exec-v1") + sizeof("btrfs");
	for (size_t index = 0; index < count; index++) {
		assert(used + token_bytes + 1 < sizeof(packet));
		memset(packet + used, 'x', token_bytes);
		used += token_bytes;
		packet[used++] = '\0';
	}
	const int descriptors[MAXIMUM_DESCRIPTORS] = {-1};
	struct exec_request request = {0};
	assert(parse_exec_request(packet, used, descriptors, 4,
				  &request) == expected);
	if (!expected) {
		assert(request.argc == count + 1);
		assert(request.argv[0] == request.worker);
		assert(request.argv[request.argc] == NULL);
		assert(request.descriptors == 4);
		for (size_t index = 1; index < request.argc; index++)
			assert(strlen(request.argv[index]) == token_bytes);
	}
}

int main(void)
{
	/* Pure parser coverage: no broker socket, worker, or privileged syscall. */
	assert(geteuid() != 0);
	check_tokens(0, 1, EINVAL);
	check_tokens(1, 1, 0);
	check_tokens(63, 1, 0);
	check_tokens(64, 1, EPROTO);
	check_tokens(65, 1, EPROTO);
	check_tokens(1, 0, EPROTO);
	check_tokens(1, PATH_MAX - 1, 0);
	check_tokens(1, PATH_MAX, EPROTO);

	char packet[] = "exec-v1\0btrfs\0inspect";
	const int descriptors[MAXIMUM_DESCRIPTORS] = {-1};
	struct exec_request request = {0};
	assert(parse_exec_request(packet, sizeof(packet) - 1, descriptors, 4,
				  &request) == EPROTO);
	assert(parse_exec_request(packet, sizeof(packet), descriptors, 3,
				  &request) == EPROTO);
	puts("physical exec parser: boundary cases passed");
	return 0;
}
