/* Root-only disposable lab probes; never a host executable or installed API. */
#define main workflow_physical_broker_main
#include "../../native/workflow-physical-broker.c"
#undef main

#include <assert.h>
#include <sys/ioctl.h>

static const char *helper;
static int source;
static int output[2];

static void inspect_worker(int client)
{
	(void)client;
	struct exec_request request = {
		.worker = helper,
		.argv = { (char *)helper, "inspect", NULL },
		.argc = 2,
		.descriptors = 4,
	};
	int descriptors[MAXIMUM_DESCRIPTORS] = {
		open("/dev/null", O_RDONLY), output[1],
		open("/dev/null", O_WRONLY), source,
	};
	int status;
	assert(run_exec_worker(&request, descriptors, &status) == 0);
	assert(status == 0);
}

static void peer_server(const char *path, int expected)
{
	int listener = socket(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0);
	assert(listener >= 0);
	struct sockaddr_un address = { .sun_family = AF_UNIX };
	assert(strlen(path) < sizeof(address.sun_path));
	strcpy(address.sun_path, path);
	assert(bind(listener, (struct sockaddr *)&address, sizeof(address)) == 0);
	/* Deliberately bypass the socket DAC barrier: SO_PEERCRED must still
	 * refuse the original caller-controlled coordinator-name route. */
	assert(chmod(path, 0666) == 0);
	assert(listen(listener, 1) == 0);
	puts("ready"); fflush(stdout);
	int client = accept4(listener, NULL, NULL, SOCK_CLOEXEC);
	assert(client >= 0);
	assert(validate_peer(client) == expected);
	if (expected)
		assert(send(client, "refused", 7, MSG_NOSIGNAL) == 7);
	else
		assert(send(client, "root-only", 9, MSG_NOSIGNAL) == 9);
	close(client); close(listener);
	assert(unlink(path) == 0);
	puts("peer cases passed");
}

int main(int argc, char **argv)
{
	assert(geteuid() == 0 && getegid() == 0);
	if (argc == 4 && !strcmp(argv[1], "peer")) {
		peer_server(argv[2], !strcmp(argv[3], "root") ? 0 : EPERM);
		return 0;
	}
	assert(argc == 4 && !strcmp(argv[1], "blocked-inspect"));
	helper = argv[2];
	source = open(argv[3], O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
	assert(source >= 0);
	assert(pipe2(output, O_CLOEXEC | O_NONBLOCK) == 0);
	char bytes[4096] = {0};
	while (write(output[1], bytes, sizeof(bytes)) > 0) {}
	assert(errno == EAGAIN);
	int flags = fcntl(output[1], F_GETFL);
	assert(flags >= 0 && fcntl(output[1], F_SETFL, flags & ~O_NONBLOCK) == 0);
	int sockets[2];
	assert(socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, sockets) == 0);
	uint64_t start = 0, end = 0;
	assert(physical_monotonic_ms(&start) == 0);
	assert(physical_request_guard(sockets[0], 250, inspect_worker) == ETIMEDOUT);
	assert(physical_monotonic_ms(&end) == 0 && end - start < 2000);
	assert(waitpid(-1, NULL, WNOHANG) == -1 && errno == ECHILD);
	/* The output pipe still contains only our original full-pipe fixture. */
	int used = 0; assert(ioctl(output[0], FIONREAD, &used) == 0 && used > 0);
	close(sockets[0]); close(sockets[1]);
	close(output[0]); close(output[1]); close(source);
	puts("actual Btrfs helper blocked-output cases passed");
	return 0;
}
