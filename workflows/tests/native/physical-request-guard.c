#define main workflow_physical_broker_main
#include "../../native/workflow-physical-broker.c"
#undef main

#include <assert.h>

static void finish(int client)
{
	assert(send(client, "ok", 2, MSG_NOSIGNAL) == 2);
}

static void block_output(int client)
{
	(void)client;
	int output[2];
	assert(pipe2(output, O_CLOEXEC) == 0);
	char bytes[8192] = {0};
	/* Retain the undrained reader and block exactly as the native helper
	 * does when its caller-supplied stdout is full. */
	for (;;)
		assert(write(output[1], bytes, sizeof(bytes)) > 0);
}

static void block_source(int client)
{
	int input[2];
	assert(pipe2(input, O_CLOEXEC) == 0);
	const pid_t child = fork();
	assert(child >= 0);
	if (!child) {
		assert(send(client, "ready", 5, MSG_NOSIGNAL) == 5);
		char byte;
		assert(read(input[0], &byte, 1) == 1);
		_exit(0);
	}
	/* A descendant owns blocked source I/O while the worker waits. */
	assert(waitpid(child, NULL, 0) == child);
}

static void leave_descendant(int client)
{
	const pid_t child = fork();
	assert(child >= 0);
	if (!child)
		for (;;) pause();
	finish(client);
}

static void run_case(void (*work)(int), bool disconnect, int expected)
{
	int sockets[2];
	assert(socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, sockets) == 0);
	const pid_t supervisor = fork();
	assert(supervisor >= 0);
	if (!supervisor) {
		close(sockets[0]);
		uint64_t start, end;
		assert(physical_monotonic_ms(&start) == 0);
		assert(physical_request_guard(sockets[1], 150, work) == expected);
		assert(physical_monotonic_ms(&end) == 0 && end - start < 2000);
		/* The subreaper has no live or unreaped descendants. */
		assert(waitpid(-1, NULL, WNOHANG) == -1 && errno == ECHILD);
		close(sockets[1]);
		_exit(0);
	}
	close(sockets[1]);
	if (disconnect) {
		char bytes[16];
		assert(recv(sockets[0], bytes, sizeof(bytes), 0) == 5);
		close(sockets[0]);
	}
	int status;
	assert(waitpid(supervisor, &status, 0) == supervisor);
	assert(WIFEXITED(status) && WEXITSTATUS(status) == 0);
	if (!disconnect)
		close(sockets[0]);
}

int main(void)
{
	assert(geteuid() != 0);
	run_case(finish, false, 0);
	run_case(block_output, false, ETIMEDOUT);
	run_case(block_source, false, ETIMEDOUT);
	run_case(block_source, true, ECANCELED);
	run_case(leave_descendant, false, 0);
	/* Even a deliberately permissive socket cannot grant a semantic peer
	 * generic root operations. No cgroup-name interpretation is involved. */
	int sockets[2];
	assert(socketpair(AF_UNIX, SOCK_SEQPACKET, 0, sockets) == 0);
	assert(validate_peer(sockets[0]) == EPERM);
	close(sockets[0]); close(sockets[1]);
	puts("physical request guard: cancellation and containment cases passed");
	return 0;
}
