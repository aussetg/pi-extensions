/* One deadline and disconnect guard around the entire native request.
 * Only fixed, reviewed workers run here; they must not leave this process
 * group. systemd-owned services have their own independently bounded owners. */
#ifndef WORKFLOW_PHYSICAL_REQUEST_H
#define WORKFLOW_PHYSICAL_REQUEST_H
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static int physical_monotonic_ms(uint64_t *value)
{
	struct timespec now;
	if (clock_gettime(CLOCK_MONOTONIC, &now) < 0)
		return errno;
	*value = (uint64_t)now.tv_sec * 1000U +
		(uint64_t)now.tv_nsec / 1000000U;
	return 0;
}

static int physical_request_guard(
	int client, uint64_t timeout_ms, void (*serve)(int))
{
	uint64_t start = 0;
	int error = physical_monotonic_ms(&start);
	if (error)
		return error;
	if (timeout_ms < 100U || timeout_ms > 300000U)
		return EINVAL;
	if (prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) < 0)
		return errno;
	const pid_t owner = getpid();
	const pid_t child = fork();
	if (child < 0)
		return errno;
	if (!child) {
		if (setpgid(0, 0) < 0 ||
		    prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0) < 0 ||
		    getppid() != owner)
			_exit(126);
		serve(client);
		_exit(0);
	}
	/* Both sides establish the group before dispatch. An already exec'd or
	 * exited child has established it itself; all other failures refuse. */
	if (setpgid(child, child) < 0 && errno != EACCES && errno != ESRCH)
		error = errno;
	const int pidfd = (int)syscall(SYS_pidfd_open, child, 0);
	if (pidfd < 0 && !error)
		error = errno;
	while (!error) {
		uint64_t now = 0;
		error = physical_monotonic_ms(&now);
		if (error)
			break;
		if (now - start >= timeout_ms) {
			error = ETIMEDOUT;
			break;
		}
		const uint64_t remaining = timeout_ms - (now - start);
		struct pollfd events[2] = {
			{ .fd = client, .events = POLLRDHUP },
			{ .fd = pidfd, .events = POLLIN },
		};
		const int ready = poll(events, 2,
			(int)(remaining < 50U ? remaining : 50U));
		if (ready < 0) {
			if (errno == EINTR)
				continue;
			error = errno;
			break;
		}
		if (events[0].revents & (POLLRDHUP | POLLHUP | POLLERR | POLLNVAL)) {
			error = ECANCELED;
			break;
		}
		if (events[1].revents & POLLIN)
			break;
		if (events[1].revents & (POLLERR | POLLNVAL)) {
			error = EIO;
			break;
		}
	}
	if (pidfd >= 0)
		(void)close(pidfd);
	/* Signal before reaping the leader, so its PID/group cannot be reused.
	 * Even a successful response cannot leave a direct worker descendant. */
	if (kill(-child, SIGKILL) < 0 && errno != ESRCH && !error)
		error = errno;
	if (kill(child, SIGKILL) < 0 && errno != ESRCH && !error)
		error = errno;
	uint64_t drain_start = 0;
	const int clock_error = physical_monotonic_ms(&drain_start);
	if (clock_error)
		return clock_error;
	for (;;) {
		int status;
		const pid_t reaped = waitpid(-1, &status, WNOHANG);
		if (reaped > 0) {
			if (reaped == child && !error &&
			    (!WIFEXITED(status) || WEXITSTATUS(status)))
				error = EIO;
			continue;
		}
		if (reaped < 0) {
			if (errno == EINTR)
				continue;
			return errno == ECHILD ? error : errno;
		}
		uint64_t now = 0;
		const int clock = physical_monotonic_ms(&now);
		if (clock || now - drain_start >= 3000U) {
			/* In particular, SIGKILL does not prove absence of a task
			 * stuck in kernel I/O. Retain an explicit service-level
			 * containment failure; never report successful drain. */
			(void)dprintf(STDERR_FILENO,
				"physical broker: request group %ld containment pending\n",
				(long)child);
			return clock ? clock : EBUSY;
		}
		struct timespec pause = { .tv_nsec = 2000000L };
		(void)nanosleep(&pause, NULL);
	}
}
#endif
