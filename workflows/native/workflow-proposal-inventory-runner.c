#define _GNU_SOURCE

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <inttypes.h>
#include <linux/capability.h>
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
#include <sys/wait.h>
#include <systemd/sd-bus.h>
#include <unistd.h>

#define SOURCE_FD 3
#define TARGET_FD 4
#define OUTPUT_FD 5
#define RECEIPT_FD 6
#define COLLECTOR_UID 2000U
#define COLLECTOR_GID 2000U
#define STORAGE_UID 1000U
#define STORAGE_GID 1000U
#define MAXIMUM_PACKET_BYTES 32768
#define MAXIMUM_BROKER_OUTPUT 16384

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

static bool uuid(const char *value)
{
	if (strlen(value) != 36)
		return false;
	for (size_t index = 0; index < 36; index++) {
		if (index == 8 || index == 13 ||
		    index == 18 || index == 23) {
			if (value[index] != '-')
				return false;
			continue;
		}
		const char byte = value[index];
		if (!((byte >= '0' && byte <= '9') ||
		      (byte >= 'a' && byte <= 'f')))
			return false;
	}
	return true;
}

static bool safe_absolute_path(const char *value)
{
	const size_t length = strlen(value);
	if (length < 2 || length > 4096 || value[0] != '/' ||
	    value[length - 1] == '/')
		return false;
	const char *component = value + 1;
	for (const char *cursor = component;; cursor++) {
		const char byte = *cursor;
		if (byte != '/' && byte != '\0') {
			if (!((byte >= 'a' && byte <= 'z') ||
			      (byte >= 'A' && byte <= 'Z') ||
			      (byte >= '0' && byte <= '9') ||
			      byte == '.' || byte == '_' || byte == '-' ||
			      byte == '@' || byte == '+'))
				return false;
			continue;
		}
		const size_t size = (size_t)(cursor - component);
		if (size == 0 ||
		    (size == 1 && component[0] == '.') ||
		    (size == 2 && component[0] == '.' &&
		     component[1] == '.'))
			return false;
		if (byte == '\0')
			return true;
		component = cursor + 1;
	}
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

static bool collector_unit(
	const char *unit, const char *transition)
{
	static const char prefix[] = "pi-workflow-collector-";
	static const char suffix[] = ".service";
	if (!fixed_id(transition, "transition_", 32) ||
	    strlen(unit) != sizeof(prefix) - 1 + 32 +
		    sizeof(suffix) - 1 ||
	    memcmp(unit, prefix, sizeof(prefix) - 1) != 0 ||
	    memcmp(
		    unit + sizeof(prefix) - 1,
		    transition + strlen("transition_"), 32) != 0 ||
	    memcmp(
		    unit + sizeof(prefix) - 1 + 32,
		    suffix, sizeof(suffix) - 1) != 0)
		return false;
	return true;
}

static int write_all(int fd, const char *value, size_t length)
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

static int controlled_regular(const char *path)
{
	const int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
	if (fd < 0)
		return -1;
	struct stat status;
	if (fstat(fd, &status) < 0 || !S_ISREG(status.st_mode) ||
	    status.st_uid != 0 || status.st_gid != 0 ||
	    (status.st_mode & 0022) != 0 || status.st_nlink != 1 ||
	    (status.st_mode & 0111) == 0) {
		const int saved = errno != 0 ? errno : EPERM;
		close(fd);
		errno = saved;
		return -1;
	}
	return fd;
}

static int exact_directory(int fd)
{
	struct stat status;
	if (fstat(fd, &status) < 0)
		return errno;
	const int flags = fcntl(fd, F_GETFL);
	if (!S_ISDIR(status.st_mode) || flags < 0 ||
	    (flags & O_ACCMODE) == O_WRONLY)
		return EINVAL;
	return 0;
}

static int exact_regular(
	int fd, uint64_t device, uint64_t inode)
{
	struct stat status;
	if (fstat(fd, &status) < 0)
		return errno;
	const int flags = fcntl(fd, F_GETFL);
	if (!S_ISREG(status.st_mode) || status.st_nlink != 1 ||
	    status.st_uid != STORAGE_UID ||
	    status.st_gid != STORAGE_GID ||
	    (status.st_mode & 0777) != 0600 ||
	    status.st_size != 0 || flags < 0 ||
	    (flags & O_ACCMODE) == O_RDONLY ||
	    (flags & O_APPEND) ||
	    (uint64_t)status.st_dev != device ||
	    (uint64_t)status.st_ino != inode ||
	    lseek(fd, 0, SEEK_CUR) != 0)
		return ESTALE;
	return 0;
}

static int uid_population_empty(void)
{
	DIR *processes = opendir("/proc");
	if (!processes)
		return errno;
	int result = 0;
	struct dirent *entry;
	while ((entry = readdir(processes)) != NULL) {
		char *end = NULL;
		errno = 0;
		const long pid = strtol(entry->d_name, &end, 10);
		if (errno || !end || *end != '\0' || pid <= 0)
			continue;
		char status_path[128];
		const int length = snprintf(
			status_path, sizeof(status_path),
			"/proc/%ld/status", pid);
		if (length < 1 || (size_t)length >= sizeof(status_path)) {
			result = EOVERFLOW;
			break;
		}
		FILE *status = fopen(status_path, "re");
		if (!status)
			continue;
		char line[512];
		while (fgets(line, sizeof(line), status)) {
			unsigned int real = 0;
			unsigned int effective = 0;
			unsigned int saved = 0;
			unsigned int filesystem = 0;
			if (sscanf(
				    line, "Uid:\t%u\t%u\t%u\t%u",
				    &real, &effective, &saved,
				    &filesystem) == 4 &&
			    (real == COLLECTOR_UID ||
			     effective == COLLECTOR_UID ||
			     saved == COLLECTOR_UID ||
			     filesystem == COLLECTOR_UID)) {
				result = EBUSY;
				break;
			}
		}
		fclose(status);
		if (result)
			break;
	}
	closedir(processes);
	return result;
}

static int property_s(
	sd_bus_message *message, const char *name, const char *value)
{
	return sd_bus_message_append(message, "(sv)", name, "s", value);
}

static int property_b(
	sd_bus_message *message, const char *name, int value)
{
	return sd_bus_message_append(message, "(sv)", name, "b", value);
}

static int property_t(
	sd_bus_message *message, const char *name, uint64_t value)
{
	return sd_bus_message_append(message, "(sv)", name, "t", value);
}

static int property_u(
	sd_bus_message *message, const char *name, uint32_t value)
{
	return sd_bus_message_append(message, "(sv)", name, "u", value);
}

static int property_h(
	sd_bus_message *message, const char *name, int fd)
{
	return sd_bus_message_append(message, "(sv)", name, "h", fd);
}

static int empty_string_array(
	sd_bus_message *message, const char *name)
{
	int result = sd_bus_message_open_container(message, 'r', "sv");
	if (result < 0)
		return result;
	if ((result = sd_bus_message_append(message, "s", name)) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'v', "as")) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'a', "s")) < 0)
		return result;
	for (int index = 0; index < 3; index++) {
		result = sd_bus_message_close_container(message);
		if (result < 0)
			return result;
	}
	return 0;
}

static int exec_start(
	sd_bus_message *message, const char *collector,
	char **collector_arguments)
{
	int result = sd_bus_message_open_container(message, 'r', "sv");
	if (result < 0)
		return result;
	if ((result = sd_bus_message_append(
		     message, "s", "ExecStart")) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'v', "a(sasb)")) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'a', "(sasb)")) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'r', "sasb")) < 0 ||
	    (result = sd_bus_message_append(
		     message, "s", collector)) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'a', "s")) < 0)
		return result;
	for (size_t index = 0; collector_arguments[index]; index++) {
		result = sd_bus_message_append(
			message, "s", collector_arguments[index]);
		if (result < 0)
			return result;
	}
	if ((result = sd_bus_message_close_container(message)) < 0 ||
	    (result = sd_bus_message_append(message, "b", 0)) < 0)
		return result;
	for (int index = 0; index < 4; index++) {
		result = sd_bus_message_close_container(message);
		if (result < 0)
			return result;
	}
	return 0;
}

static int launch_collector(
	const char *unit, const char *collector,
	char **collector_arguments, int input, int control,
	uint64_t runtime_microseconds, sd_bus **bus_output)
{
	sd_bus *bus = NULL;
	sd_bus_message *call = NULL;
	sd_bus_message *reply = NULL;
	sd_bus_error error = SD_BUS_ERROR_NULL;
	int result = sd_bus_open_system(&bus);
	if (result < 0)
		goto finish;
	result = sd_bus_message_new_method_call(
		bus, &call, "org.freedesktop.systemd1",
		"/org/freedesktop/systemd1",
		"org.freedesktop.systemd1.Manager",
		"StartTransientUnit");
	if (result < 0)
		goto finish;
	if ((result = sd_bus_message_append(
		     call, "ss", unit, "fail")) < 0 ||
	    (result = sd_bus_message_open_container(
		     call, 'a', "(sv)")) < 0)
		goto finish;
#define PROPERTY(expression) \
	do { \
		result = (expression); \
		if (result < 0) \
			goto finish; \
	} while (0)
	PROPERTY(property_s(
		call, "Description",
		"pi workflow bounded proposal collector"));
	PROPERTY(property_s(call, "Type", "exec"));
	PROPERTY(property_s(
		call, "CollectMode", "inactive-or-failed"));
	PROPERTY(property_s(call, "User", "2000"));
	PROPERTY(property_s(call, "Group", "2000"));
	PROPERTY(empty_string_array(call, "SupplementaryGroups"));
	PROPERTY(property_b(call, "Delegate", 0));
	PROPERTY(property_s(call, "KillMode", "control-group"));
	PROPERTY(property_t(
		call, "TimeoutStopUSec", UINT64_C(5000000)));
	PROPERTY(property_t(
		call, "RuntimeMaxUSec", runtime_microseconds));
	PROPERTY(property_t(
		call, "MemoryMax", UINT64_C(268435456)));
	PROPERTY(property_t(call, "MemorySwapMax", 0));
	PROPERTY(property_t(call, "MemoryZSwapMax", 0));
	/* systemd needs one short-lived namespace helper before ExecStart. */
	PROPERTY(property_t(call, "TasksMax", 4));
	PROPERTY(property_u(call, "UMask", 0077));
	PROPERTY(property_b(call, "NoNewPrivileges", 1));
	PROPERTY(property_t(call, "CapabilityBoundingSet", 0));
	PROPERTY(property_t(call, "AmbientCapabilities", 0));
	PROPERTY(property_s(call, "PrivatePIDs", "yes"));
	PROPERTY(property_b(call, "PrivateNetwork", 1));
	PROPERTY(property_b(call, "PrivateIPC", 1));
	PROPERTY(property_b(call, "PrivateDevices", 1));
	PROPERTY(property_b(call, "PrivateTmp", 1));
	PROPERTY(property_s(call, "ProtectSystem", "strict"));
	PROPERTY(property_s(call, "ProtectHome", "yes"));
	PROPERTY(property_b(call, "ProtectControlGroups", 1));
	PROPERTY(property_b(call, "ProtectKernelTunables", 1));
	PROPERTY(property_b(call, "ProtectKernelModules", 1));
	PROPERTY(property_b(call, "ProtectKernelLogs", 1));
	PROPERTY(property_b(call, "ProtectClock", 1));
	PROPERTY(property_b(call, "ProtectHostname", 1));
	PROPERTY(property_s(call, "ProtectProc", "invisible"));
	PROPERTY(property_s(call, "ProcSubset", "pid"));
	PROPERTY(property_t(call, "RestrictNamespaces", 0));
	PROPERTY(property_b(call, "RestrictSUIDSGID", 1));
	PROPERTY(property_b(call, "RestrictRealtime", 1));
	PROPERTY(property_b(call, "LockPersonality", 1));
	PROPERTY(property_b(call, "MemoryDenyWriteExecute", 1));
	PROPERTY(property_s(call, "KeyringMode", "private"));
	PROPERTY(property_b(call, "RemoveIPC", 1));
	PROPERTY(property_h(
		call, "StandardInputFileDescriptor", input));
	PROPERTY(property_h(
		call, "StandardOutputFileDescriptor", OUTPUT_FD));
	PROPERTY(property_h(
		call, "StandardErrorFileDescriptor", control));
	PROPERTY(exec_start(
		call, collector, collector_arguments));
	PROPERTY(sd_bus_message_close_container(call));
	PROPERTY(sd_bus_message_append(call, "a(sa(sv))", 0));
	result = sd_bus_call(
		bus, call, UINT64_C(30000000), &error, &reply);
finish:
	sd_bus_error_free(&error);
	sd_bus_message_unref(reply);
	sd_bus_message_unref(call);
	if (result < 0) {
		sd_bus_unref(bus);
		return result;
	}
	*bus_output = bus;
	return 0;
}

static void stop_unit(sd_bus *bus, const char *unit)
{
	if (!bus)
		return;
	sd_bus_error error = SD_BUS_ERROR_NULL;
	sd_bus_message *reply = NULL;
	(void)sd_bus_call_method(
		bus, "org.freedesktop.systemd1",
		"/org/freedesktop/systemd1",
		"org.freedesktop.systemd1.Manager", "StopUnit",
		&error, &reply, "ss", unit, "replace");
	sd_bus_error_free(&error);
	sd_bus_message_unref(reply);
}

static int wait_collector_absent(void)
{
	for (int attempt = 0; attempt < 250; attempt++) {
		const int error = uid_population_empty();
		if (!error)
			return 0;
		if (error != EBUSY)
			return error;
		(void)usleep(20000);
	}
	return EBUSY;
}

static int receive_packet(
	int fd, char output[MAXIMUM_PACKET_BYTES + 1],
	uint64_t timeout_ms)
{
	struct pollfd descriptor = {
		.fd = fd,
		.events = POLLIN | POLLHUP | POLLERR,
	};
	const int timeout = timeout_ms > (uint64_t)INT32_MAX
		? INT32_MAX
		: (int)timeout_ms;
	int polled;
	do {
		polled = poll(&descriptor, 1, timeout);
	} while (polled < 0 && errno == EINTR);
	if (polled < 0)
		return -errno;
	if (polled == 0)
		return -ETIMEDOUT;
	const ssize_t received = recv(
		fd, output, MAXIMUM_PACKET_BYTES, 0);
	if (received < 0)
		return -errno;
	if (received == 0)
		return 0;
	if ((size_t)received > MAXIMUM_PACKET_BYTES)
		return -EOVERFLOW;
	output[received] = '\0';
	return (int)received;
}

static int release_requested(void)
{
	char input[8];
	size_t used = 0;
	while (used < sizeof(input)) {
		const ssize_t amount = read(
			STDIN_FILENO, input + used,
			sizeof(input) - used);
		if (amount < 0) {
			if (errno == EINTR)
				continue;
			return errno;
		}
		if (amount == 0)
			return ECANCELED;
		used += (size_t)amount;
		if (used >= 8)
			break;
	}
	return used == 8 &&
	       memcmp(input, "release\n", 8) == 0
		? 0
		: EINVAL;
}

static int read_bounded(
	int fd, char *output, size_t maximum, size_t *used)
{
	*used = 0;
	for (;;) {
		if (*used == maximum)
			return EOVERFLOW;
		const ssize_t amount = read(
			fd, output + *used, maximum - *used);
		if (amount < 0) {
			if (errno == EINTR)
				continue;
			return errno;
		}
		if (amount == 0)
			return 0;
		*used += (size_t)amount;
	}
}

static int run_broker(
	const char *broker, char **broker_arguments,
	int pipe_output, char response[MAXIMUM_BROKER_OUTPUT + 1],
	size_t *response_bytes, pid_t *broker_pid)
{
	int standard_output[2];
	if (pipe2(standard_output, O_CLOEXEC) < 0)
		return errno;
	const pid_t child = fork();
	if (child < 0) {
		const int error = errno;
		close(standard_output[0]);
		close(standard_output[1]);
		return error;
	}
	if (child == 0) {
		if (dup2(SOURCE_FD, 3) < 0 ||
		    dup2(TARGET_FD, 4) < 0 ||
		    dup2(pipe_output, 5) < 0 ||
		    dup2(standard_output[1], STDOUT_FILENO) < 0) {
			_exit(126);
		}
		const int diagnostics = open(
			"/dev/null", O_WRONLY | O_CLOEXEC);
		if (diagnostics < 0 ||
		    dup2(diagnostics, STDERR_FILENO) < 0)
			_exit(126);
		(void)syscall(
			SYS_close_range, 6U, ~0U, 0);
		if (chdir("/") < 0 || clearenv() < 0 ||
		    setenv("HOME", "/nonexistent", 1) < 0 ||
		    setenv("LANG", "C.UTF-8", 1) < 0 ||
		    setenv("LC_ALL", "C.UTF-8", 1) < 0 ||
		    setenv("PATH", "/usr/bin:/bin", 1) < 0)
			_exit(126);
		execv(broker, broker_arguments);
		_exit(127);
	}
	*broker_pid = child;
	close(standard_output[1]);
	close(pipe_output);
	const int read_error = read_bounded(
		standard_output[0], response,
		MAXIMUM_BROKER_OUTPUT, response_bytes);
	close(standard_output[0]);
	int status = 0;
	pid_t waited;
	do {
		waited = waitpid(child, &status, 0);
	} while (waited < 0 && errno == EINTR);
	if (waited < 0)
		return errno;
	if (read_error)
		return read_error;
	response[*response_bytes] = '\0';
	if (!WIFEXITED(status) || WEXITSTATUS(status) != 0)
		return EIO;
	return 0;
}

static int parse_done(
	const char *packet, uint64_t *bytes, char digest[65])
{
	char bytes_text[32] = "";
	char hash[65] = "";
	int consumed = 0;
	if (sscanf(
		    packet,
		    "{\"event\":\"done\",\"outcome\":\"eof\","
		    "\"bytes\":\"%31[0-9]\","
		    "\"sha256\":\"sha256:%64[a-f0-9]\"}\n%n",
		    bytes_text, hash, &consumed) != 2 ||
	    consumed <= 0 || packet[consumed] != '\0' ||
	    strlen(hash) != 64 ||
	    !parse_u64(bytes_text, 1, UINT64_MAX, bytes))
		return EINVAL;
	memcpy(digest, hash, 65);
	return 0;
}

static int write_receipt(
	const char *unit, const char *transition,
	const char *source_object, const char *proposal_object,
	const char *policy_hash, uint64_t pipe_device,
	uint64_t pipe_inode, uint64_t pipe_capacity,
	uint64_t output_device, uint64_t output_inode,
	uint64_t stream_bytes, const char *stream_hash,
	pid_t broker_pid, const char *broker_response)
{
	if (!strstr(broker_response, "\"ok\":true") ||
	    strchr(broker_response, '\n') !=
		    broker_response + strlen(broker_response) - 1)
		return EINVAL;
	const size_t broker_length = strlen(broker_response) - 1;
	char output[32768];
	const int length = snprintf(
		output, sizeof(output),
		"{\"format\":\"pi-workflow-proposal-native-collection\","
		"\"formatVersion\":1,\"transitionId\":\"%s\","
		"\"sourceObjectId\":\"%s\",\"proposalObjectId\":\"%s\","
		"\"policyHash\":\"%s\",\"collectorMechanism\":"
		"\"direct-systemd-dedicated-uid\","
		"\"unit\":\"%s\",\"runnerPid\":\"%ld\","
		"\"brokerPid\":\"%ld\",\"pipeDevice\":\"%" PRIu64 "\","
		"\"pipeInode\":\"%" PRIu64 "\","
		"\"pipeCapacity\":%" PRIu64 ","
		"\"outputDevice\":\"%" PRIu64 "\","
		"\"outputInode\":\"%" PRIu64 "\","
		"\"streamBytes\":\"%" PRIu64 "\","
		"\"streamSha256\":\"sha256:%s\","
		"\"broker\":%.*s,\"collectorComplete\":true,"
		"\"outputSynchronized\":true,"
		"\"productionAdmission\":false}\n",
		transition, source_object, proposal_object,
		policy_hash, unit, (long)getpid(), (long)broker_pid,
		pipe_device, pipe_inode, pipe_capacity,
		output_device, output_inode, stream_bytes, stream_hash,
		(int)broker_length, broker_response);
	if (length < 1 || (size_t)length >= sizeof(output))
		return EOVERFLOW;
	int error = write_all(
		RECEIPT_FD, output, (size_t)length);
	if (!error && fsync(RECEIPT_FD) < 0)
		error = errno;
	return error;
}

static void publish_error(const char *stage, int error)
{
	char output[256];
	const int length = snprintf(
		output, sizeof(output),
		"{\"event\":\"error\",\"stage\":\"%s\","
		"\"errno\":%d}\n", stage, error > 0 ? error : EIO);
	if (length > 0 && (size_t)length < sizeof(output))
		(void)write_all(
			STDOUT_FILENO, output, (size_t)length);
}

static void publish_broker_failure(
	const char *response, size_t response_bytes)
{
	if (response_bytes < 2 ||
	    response[response_bytes - 1] != '\n' ||
	    memchr(response, '\n', response_bytes - 1) != NULL)
		return;
	char output[MAXIMUM_BROKER_OUTPUT + 128];
	const int length = snprintf(
		output, sizeof(output),
		"{\"event\":\"broker-failure\",\"broker\":%.*s}\n",
		(int)(response_bytes - 1), response);
	if (length > 0 && (size_t)length < sizeof(output))
		(void)write_all(
			STDOUT_FILENO, output, (size_t)length);
}

int main(int argc, char **argv)
{
	/*
	 * unit, collector, broker, transition, Q, P, inventory policy,
	 * filesystem UUID, metadata UUID, Q UUID, Q parent UUID,
	 * P UUID, P parent UUID, maximum bytes, deadline ms, pipe capacity,
	 * output device/inode, receipt device/inode.
	 */
	uint64_t maximum = 0;
	uint64_t deadline_ms = 0;
	uint64_t capacity = 0;
	uint64_t output_device = 0;
	uint64_t output_inode = 0;
	uint64_t receipt_device = 0;
	uint64_t receipt_inode = 0;
	if (geteuid() != 0 || argc != 21 ||
	    !collector_unit(argv[1], argv[4]) ||
	    !safe_absolute_path(argv[2]) ||
	    !safe_absolute_path(argv[3]) ||
	    !fixed_id(argv[4], "transition_", 32) ||
	    !fixed_id(argv[5], "obj_", 32) ||
	    !fixed_id(argv[6], "obj_", 32) ||
	    !fixed_hash(argv[7]) ||
	    !uuid(argv[8]) || !uuid(argv[9]) ||
	    !uuid(argv[10]) || !uuid(argv[11]) ||
	    !uuid(argv[12]) || !uuid(argv[13]) ||
	    !parse_u64(
		    argv[14], 64 * 1024,
		    UINT64_C(1024) * 1024 * 1024, &maximum) ||
	    !parse_u64(argv[15], 100, 300000, &deadline_ms) ||
	    !parse_u64(
		    argv[16], 4096, 1024 * 1024, &capacity) ||
	    !parse_u64(argv[17], 1, UINT64_MAX, &output_device) ||
	    !parse_u64(argv[18], 1, UINT64_MAX, &output_inode) ||
	    !parse_u64(argv[19], 1, UINT64_MAX, &receipt_device) ||
	    !parse_u64(argv[20], 1, UINT64_MAX, &receipt_inode) ||
	    prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) < 0)
		return 2;

	int error = exact_directory(SOURCE_FD);
	if (!error)
		error = exact_directory(TARGET_FD);
	if (!error)
		error = exact_regular(
			OUTPUT_FD, output_device, output_inode);
	if (!error)
		error = exact_regular(
			RECEIPT_FD, receipt_device, receipt_inode);
	const int collector = !error
		? controlled_regular(argv[2])
		: -1;
	if (collector < 0 && !error)
		error = errno;
	const int broker = !error
		? controlled_regular(argv[3])
		: -1;
	if (broker < 0 && !error)
		error = errno;
	if (collector >= 0)
		close(collector);
	if (broker >= 0)
		close(broker);
	if (!error)
		error = uid_population_empty();
	if (error) {
		publish_error("preflight", error);
		return 1;
	}

	int stream_pipe[2];
	int control[2];
	if (pipe2(stream_pipe, O_CLOEXEC | O_NONBLOCK) < 0 ||
	    socketpair(
		    AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC,
		    0, control) < 0) {
		publish_error("descriptors", errno);
		return 1;
	}
	if (fchown(stream_pipe[0], STORAGE_UID, STORAGE_GID) < 0 ||
	    fchmod(stream_pipe[0], 0600) < 0 ||
	    fcntl(
		    stream_pipe[0], F_SETPIPE_SZ,
		    (int)capacity) != (int)capacity) {
		error = errno != 0 ? errno : ESTALE;
		publish_error("pipe", error);
		return 1;
	}
	struct stat pipe_status;
	if (fstat(stream_pipe[0], &pipe_status) < 0) {
		publish_error("pipe", errno);
		return 1;
	}

	char maximum_text[32];
	char deadline_text[32];
	char capacity_text[32];
	(void)snprintf(
		maximum_text, sizeof(maximum_text), "%" PRIu64, maximum);
	(void)snprintf(
		deadline_text, sizeof(deadline_text), "%" PRIu64,
		deadline_ms);
	(void)snprintf(
		capacity_text, sizeof(capacity_text), "%" PRIu64,
		capacity);
	char *collector_arguments[] = {
		argv[2], argv[7], argv[4], argv[5], argv[6],
		maximum_text, deadline_text, capacity_text, NULL,
	};
	sd_bus *bus = NULL;
	error = launch_collector(
		argv[1], argv[2], collector_arguments,
		stream_pipe[0], control[1],
		(deadline_ms + UINT64_C(10000)) * 1000, &bus);
	close(stream_pipe[0]);
	close(control[1]);
	if (error < 0)
		error = -error;
	if (error) {
		close(stream_pipe[1]);
		close(control[0]);
		publish_error("launch", error);
		return 1;
	}

	char packet[MAXIMUM_PACKET_BYTES + 1];
	int packet_bytes = receive_packet(
		control[0], packet, 10000);
	if (packet_bytes > 0)
		(void)write_all(
			STDOUT_FILENO, packet, (size_t)packet_bytes);
	if (packet_bytes <= 0 ||
	    !strstr(packet, "\"event\":\"ready\"")) {
		error = packet_bytes < 0 ? -packet_bytes : EPROTO;
		goto fail;
	}
	error = release_requested();
	if (error)
		goto fail;

	char *broker_arguments[] = {
		argv[3], "send-no-data-pipe",
		argv[8], argv[9], argv[10], argv[11],
		argv[12], argv[13], maximum_text,
		deadline_text, capacity_text, NULL,
	};
	char broker_response[MAXIMUM_BROKER_OUTPUT + 1];
	size_t broker_response_bytes = 0;
	pid_t broker_pid = 0;
	error = run_broker(
		argv[3], broker_arguments, stream_pipe[1],
		broker_response, &broker_response_bytes, &broker_pid);
	stream_pipe[1] = -1;
	if (error)
		publish_broker_failure(
			broker_response, broker_response_bytes);
	packet_bytes = receive_packet(
		control[0], packet, deadline_ms + 10000);
	if (!error && (packet_bytes <= 0 ||
	    !strstr(packet, "\"event\":\"done\"")))
		error = packet_bytes < 0 ? -packet_bytes : EPROTO;
	uint64_t stream_bytes = 0;
	char stream_hash[65] = "";
	if (!error)
		error = parse_done(
			packet, &stream_bytes, stream_hash);
	struct stat final_output;
	if (!error && fstat(OUTPUT_FD, &final_output) < 0)
		error = errno;
	if (!error &&
	    ((uint64_t)final_output.st_size != stream_bytes ||
	     (uint64_t)final_output.st_dev != output_device ||
	     (uint64_t)final_output.st_ino != output_inode))
		error = ESTALE;
	if (!error)
		error = write_receipt(
			argv[1], argv[4], argv[5], argv[6], argv[7],
			(uint64_t)pipe_status.st_dev,
			(uint64_t)pipe_status.st_ino, capacity,
			output_device, output_inode, stream_bytes,
			stream_hash, broker_pid, broker_response);
	if (error)
		goto fail;
	close(control[0]);
	sd_bus_unref(bus);
	const char completed[] =
		"{\"event\":\"complete\",\"receiptDurable\":true}\n";
	if (write_all(
		    STDOUT_FILENO, completed,
		    sizeof(completed) - 1) != 0)
		return 1;
	return 0;

fail:
	if (stream_pipe[1] >= 0)
		close(stream_pipe[1]);
	stop_unit(bus, argv[1]);
	const int cleanup_error = wait_collector_absent();
	close(control[0]);
	sd_bus_unref(bus);
	if (cleanup_error) {
		publish_error("cleanup", cleanup_error);
		return 1;
	}
	publish_error("collection", error);
	return 1;
}
