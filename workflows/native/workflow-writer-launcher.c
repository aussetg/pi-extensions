#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <inttypes.h>
#include <linux/capability.h>
#include <linux/prctl.h>
#include <linux/stat.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/un.h>
#include <systemd/sd-bus.h>
#include <unistd.h>

#define WRITER_UID 2000U
#define WRITER_GID 2000U
#define PROVIDER_UID 1000U
#define PROVIDER_GID 1000U
#define RECEIPT_FD 3
#define ZERO_CAPABILITIES UINT64_C(0)

static int write_all(int fd, const char *value, size_t length)
{
	while (length > 0) {
		const ssize_t written = write(fd, value, length);
		if (written < 0) {
			if (errno == EINTR)
				continue;
			return errno;
		}
		value += written;
		length -= (size_t)written;
	}
	return 0;
}

static int json_escape(
	const char *input, char *output, size_t output_size)
{
	static const char hexadecimal[] = "0123456789abcdef";
	size_t at = 0;
	for (const unsigned char *cursor =
	     (const unsigned char *)input; *cursor != '\0'; cursor++) {
		const unsigned char byte = *cursor;
		if (byte == '"' || byte == '\\') {
			if (at + 2 >= output_size)
				return EOVERFLOW;
			output[at++] = '\\';
			output[at++] = (char)byte;
		} else if (byte < 0x20) {
			if (at + 6 >= output_size)
				return EOVERFLOW;
			output[at++] = '\\';
			output[at++] = 'u';
			output[at++] = '0';
			output[at++] = '0';
			output[at++] = hexadecimal[byte >> 4];
			output[at++] = hexadecimal[byte & 0x0f];
		} else {
			if (at + 1 >= output_size)
				return EOVERFLOW;
			output[at++] = (char)byte;
		}
	}
	output[at] = '\0';
	return 0;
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

static bool fixed_hash(const char *value)
{
	if (strlen(value) != 71 || memcmp(value, "sha256:", 7) != 0)
		return false;
	for (size_t index = 7; index < 71; index++) {
		const char byte = value[index];
		if (!((byte >= '0' && byte <= '9') ||
		      (byte >= 'a' && byte <= 'f')))
			return false;
	}
	return true;
}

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

static bool writer_unit(const char *unit, const char *transition)
{
	static const char prefix[] = "pi-workflow-writer-";
	static const char suffix[] = ".service";
	if (!fixed_id(transition, "transition_", 32) ||
	    strlen(unit) != sizeof(prefix) - 1 + 32 + sizeof(suffix) - 1 ||
	    memcmp(unit, prefix, sizeof(prefix) - 1) != 0 ||
	    memcmp(unit + sizeof(prefix) - 1,
		   transition + strlen("transition_"), 32) != 0 ||
	    memcmp(unit + sizeof(prefix) - 1 + 32,
		   suffix, sizeof(suffix) - 1) != 0)
		return false;
	return true;
}

static bool parse_u64(const char *text, uint64_t *output)
{
	if (*text == '\0' || (*text == '0' && text[1] != '\0'))
		return false;
	errno = 0;
	char *end = NULL;
	const unsigned long long value = strtoull(text, &end, 10);
	if (errno != 0 || end == NULL || *end != '\0')
		return false;
	*output = (uint64_t)value;
	return true;
}

static int controlled_regular(const char *path)
{
	const int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
	if (fd < 0)
		return -1;
	struct stat status;
	if (fstat(fd, &status) < 0 || !S_ISREG(status.st_mode) ||
	    status.st_uid != 0 || status.st_gid != 0 ||
	    (status.st_mode & 0022) != 0 || status.st_nlink != 1) {
		const int saved = errno != 0 ? errno : EPERM;
		close(fd);
		errno = saved;
		return -1;
	}
	return fd;
}

static int validate_control_descriptor(int fd, bool input)
{
	struct stat status;
	if (fstat(fd, &status) < 0)
		return errno;
	if ((!S_ISFIFO(status.st_mode) && !S_ISSOCK(status.st_mode)) ||
	    (status.st_uid != 0 && status.st_uid != PROVIDER_UID) ||
	    (status.st_gid != 0 && status.st_gid != PROVIDER_GID) ||
	    (S_ISFIFO(status.st_mode) && (status.st_mode & 0007) != 0) ||
	    (S_ISSOCK(status.st_mode) && status.st_nlink != 1))
		return EPERM;
	if (S_ISSOCK(status.st_mode)) {
		struct sockaddr_un local = {0};
		struct sockaddr_un peer = {0};
		socklen_t local_length = sizeof(local);
		socklen_t peer_length = sizeof(peer);
		if (getsockname(
			    fd, (struct sockaddr *)&local, &local_length) < 0 ||
		    getpeername(
			    fd, (struct sockaddr *)&peer, &peer_length) < 0)
			return errno;
		if (local.sun_family != AF_UNIX ||
		    peer.sun_family != AF_UNIX ||
		    local_length > offsetof(struct sockaddr_un, sun_path) ||
		    peer_length > offsetof(struct sockaddr_un, sun_path))
			return EPERM;
	}
	const int flags = fcntl(fd, F_GETFL);
	if (flags < 0)
		return errno;
	const int access = flags & O_ACCMODE;
	if ((input && access == O_WRONLY) || (!input && access == O_RDONLY))
		return EBADF;
	return 0;
}

static int validate_receipt_descriptor(void)
{
	struct stat status;
	if (fstat(RECEIPT_FD, &status) < 0)
		return errno;
	if (!S_ISREG(status.st_mode) || status.st_nlink != 1 ||
	    status.st_size != 0 || (status.st_mode & 0077) != 0 ||
	    (status.st_uid != 0 && status.st_uid != PROVIDER_UID) ||
	    (status.st_gid != 0 && status.st_gid != PROVIDER_GID))
		return EPERM;
	const int flags = fcntl(RECEIPT_FD, F_GETFL);
	if (flags < 0 || (flags & O_ACCMODE) == O_RDONLY)
		return EBADF;
	return 0;
}

static int validate_writer_view(
	const char *path, uint64_t expected_mount,
	uint64_t expected_device, uint64_t expected_inode)
{
	const int fd = open(path, O_PATH | O_DIRECTORY |
			    O_CLOEXEC | O_NOFOLLOW);
	if (fd < 0)
		return errno;
	struct stat status;
	struct statx extended;
	struct statvfs filesystem;
	int error = fstat(fd, &status) < 0 ? errno : 0;
	if (error == 0 &&
	    statx(fd, "", AT_EMPTY_PATH | AT_SYMLINK_NOFOLLOW,
		  STATX_BASIC_STATS | STATX_MNT_ID, &extended) < 0)
		error = errno;
	if (error == 0 && fstatvfs(fd, &filesystem) < 0)
		error = errno;
	if (error == 0 &&
	    (!S_ISDIR(status.st_mode) ||
	     status.st_uid != WRITER_UID || status.st_gid != WRITER_GID ||
	     (uint64_t)status.st_dev != expected_device ||
	     (uint64_t)status.st_ino != expected_inode ||
	     (uint64_t)extended.stx_mnt_id != expected_mount ||
	     (filesystem.f_flag & ST_RDONLY) != 0))
		error = ESTALE;
	const int close_error = close(fd) < 0 ? errno : 0;
	return error != 0 ? error : close_error;
}

static int property_s(
	sd_bus_message *message, const char *name, const char *value)
{
	return sd_bus_message_append(message, "(sv)", name, "s", value);
}

static int property_b(sd_bus_message *message, const char *name, int value)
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

static int property_h(sd_bus_message *message, const char *name, int fd)
{
	return sd_bus_message_append(message, "(sv)", name, "h", fd);
}

static int empty_string_array(sd_bus_message *message, const char *name)
{
	int result = sd_bus_message_open_container(message, 'r', "sv");
	if (result < 0)
		return result;
	if ((result = sd_bus_message_append(message, "s", name)) < 0)
		return result;
	if ((result = sd_bus_message_open_container(message, 'v', "as")) < 0)
		return result;
	if ((result = sd_bus_message_open_container(message, 'a', "s")) < 0)
		return result;
	for (int index = 0; index < 3; index++) {
		result = sd_bus_message_close_container(message);
		if (result < 0)
			return result;
	}
	return 0;
}

static int one_string_array(
	sd_bus_message *message, const char *name, const char *value)
{
	int result = sd_bus_message_open_container(message, 'r', "sv");
	if (result < 0)
		return result;
	if ((result = sd_bus_message_append(message, "s", name)) < 0)
		return result;
	if ((result = sd_bus_message_open_container(message, 'v', "as")) < 0)
		return result;
	if ((result = sd_bus_message_open_container(message, 'a', "s")) < 0)
		return result;
	if ((result = sd_bus_message_append(message, "s", value)) < 0)
		return result;
	for (int index = 0; index < 3; index++) {
		result = sd_bus_message_close_container(message);
		if (result < 0)
			return result;
	}
	return 0;
}

static int bind_path(
	sd_bus_message *message, const char *source, const char *destination)
{
	int result = sd_bus_message_open_container(message, 'r', "sv");
	if (result < 0)
		return result;
	if ((result = sd_bus_message_append(message, "s", "BindPaths")) < 0)
		return result;
	if ((result = sd_bus_message_open_container(
		     message, 'v', "a(ssbt)")) < 0)
		return result;
	if ((result = sd_bus_message_open_container(
		     message, 'a', "(ssbt)")) < 0)
		return result;
	if ((result = sd_bus_message_append(
		     message, "(ssbt)", source, destination, 0,
		     (uint64_t)MS_REC)) < 0)
		return result;
	for (int index = 0; index < 3; index++) {
		result = sd_bus_message_close_container(message);
		if (result < 0)
			return result;
	}
	return 0;
}

static int exec_start(
	sd_bus_message *message, const char *node, const char *supervisor,
	const char *transition, const char *object, const char *policy)
{
	int result = sd_bus_message_open_container(message, 'r', "sv");
	if (result < 0)
		return result;
	if ((result = sd_bus_message_append(message, "s", "ExecStart")) < 0)
		return result;
	if ((result = sd_bus_message_open_container(
		     message, 'v', "a(sasb)")) < 0)
		return result;
	if ((result = sd_bus_message_open_container(
		     message, 'a', "(sasb)")) < 0)
		return result;
	if ((result = sd_bus_message_open_container(
		     message, 'r', "sasb")) < 0)
		return result;
	if ((result = sd_bus_message_append(message, "s", node)) < 0)
		return result;
	if ((result = sd_bus_message_open_container(message, 'a', "s")) < 0)
		return result;
	const char *arguments[] = {
		node, "--jitless", "--no-expose-wasm", supervisor,
		transition, object, policy, "/workspace",
	};
	for (size_t index = 0;
	     index < sizeof(arguments) / sizeof(arguments[0]); index++) {
		if ((result = sd_bus_message_append(
			     message, "s", arguments[index])) < 0)
			return result;
	}
	if ((result = sd_bus_message_close_container(message)) < 0)
		return result;
	if ((result = sd_bus_message_append(message, "b", 0)) < 0)
		return result;
	for (int index = 0; index < 4; index++) {
		result = sd_bus_message_close_container(message);
		if (result < 0)
			return result;
	}
	return 0;
}

static int drop_all(void)
{
	int last = -1;
	FILE *maximum = fopen("/proc/sys/kernel/cap_last_cap", "re");
	if (maximum == NULL || fscanf(maximum, "%d", &last) != 1 ||
	    fclose(maximum) != 0 || last < 0 || last > 1024)
		return errno != 0 ? errno : EINVAL;
	for (int capability = 0; capability <= last; capability++) {
		if (prctl(PR_CAPBSET_DROP, capability, 0, 0, 0) < 0)
			return errno;
	}
	if (prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0) < 0 ||
	    setgroups(0, NULL) < 0 ||
	    setresgid(PROVIDER_GID, PROVIDER_GID, PROVIDER_GID) < 0 ||
	    setresuid(PROVIDER_UID, PROVIDER_UID, PROVIDER_UID) < 0)
		return errno;
	struct __user_cap_header_struct header = {
		.version = _LINUX_CAPABILITY_VERSION_3,
		.pid = 0,
	};
	struct __user_cap_data_struct data[2] = {{0}, {0}};
	if (syscall(SYS_capset, &header, &data) < 0 ||
	    prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0)
		return errno;
	return 0;
}

static int publish_receipt(
	const char *unit, const char *plan_hash, const char *job,
	int bus_result, const char *message)
{
	char escaped_message[3072];
	const int escape_error = json_escape(
		message != NULL ? message : "",
		escaped_message, sizeof(escaped_message));
	if (escape_error != 0)
		return escape_error;
	char output[4096];
	const int length = snprintf(
		output, sizeof(output),
		"{\"error\":\"%s\",\"format\":\"pi-workflow-writer-launcher\","
		"\"job\":\"%s\",\"launcherPid\":\"%ld\","
		"\"planHash\":\"%s\",\"productionAdmission\":false,"
		"\"submitted\":%s,\"unit\":\"%s\"}\n",
		escaped_message,
		job != NULL ? job : "",
		(long)getpid(), plan_hash,
		bus_result >= 0 ? "true" : "false", unit);
	if (length < 1 || (size_t)length >= sizeof(output))
		return EOVERFLOW;
	const int write_error = write_all(
		RECEIPT_FD, output, (size_t)length);
	if (write_error != 0)
		return write_error;
	if (fsync(RECEIPT_FD) < 0)
		return errno;
	return close(RECEIPT_FD) < 0 ? errno : 0;
}

static int create_control_fifo(int argc, char **argv)
{
	if (geteuid() != 0 || argc != 3 ||
	    strcmp(argv[1], "create-control-fifo") != 0 ||
	    !safe_absolute_path(argv[2]))
		return EINVAL;
	(void)umask(0077);
	if (mkfifo(argv[2], 0600) < 0)
		return errno;
	if (chown(argv[2], PROVIDER_UID, PROVIDER_GID) < 0)
		return errno;
	struct stat status;
	if (lstat(argv[2], &status) < 0)
		return errno;
	if (!S_ISFIFO(status.st_mode) ||
	    status.st_uid != PROVIDER_UID ||
	    status.st_gid != PROVIDER_GID || status.st_nlink != 1 ||
	    (status.st_mode & 07777) != 0600)
		return EPERM;
	printf("{\"ok\":true,\"operation\":\"create-control-fifo\","
	       "\"productionAdmission\":false}\n");
	return 0;
}

int main(int argc, char **argv)
{
	if (argc >= 2 && strcmp(argv[1], "create-control-fifo") == 0) {
		const int error = create_control_fifo(argc, argv);
		return error == 0 ? 0 : 1;
	}
	/*
	 * unit, view, node, supervisor, transition, W, writer-policy,
	 * plan-hash, expected-mount-id, expected-device, expected-inode.
	 */
	if (geteuid() != 0 || argc != 12 ||
	    !writer_unit(argv[1], argv[5]) ||
	    !safe_absolute_path(argv[2]) ||
	    !safe_absolute_path(argv[3]) ||
	    !safe_absolute_path(argv[4]) ||
	    !fixed_id(argv[6], "obj_", 32) ||
	    !fixed_hash(argv[7]) || !fixed_hash(argv[8])) {
		return 2;
	}
	uint64_t mount_id = 0;
	uint64_t device = 0;
	uint64_t inode = 0;
	if (!parse_u64(argv[9], &mount_id) ||
	    !parse_u64(argv[10], &device) ||
	    !parse_u64(argv[11], &inode))
		return 2;
	const char *preflight_stage = "control-input";
	int error = validate_control_descriptor(STDIN_FILENO, true);
	if (error == 0) {
		preflight_stage = "control-output";
		error = validate_control_descriptor(STDOUT_FILENO, false);
	}
	if (error == 0) {
		preflight_stage = "receipt-output";
		error = validate_receipt_descriptor();
	}
	if (error == 0) {
		preflight_stage = "writer-view";
		error = validate_writer_view(argv[2], mount_id, device, inode);
	}
	preflight_stage = error == 0 ? "node" : preflight_stage;
	const int node = error == 0 ? controlled_regular(argv[3]) : -1;
	if (node < 0 && error == 0)
		error = errno;
	preflight_stage = error == 0 ? "supervisor" : preflight_stage;
	const int supervisor = error == 0
		? controlled_regular(argv[4]) : -1;
	if (supervisor < 0 && error == 0)
		error = errno;
	if (node >= 0)
		close(node);
	if (supervisor >= 0)
		close(supervisor);
	if (error != 0) {
		if (drop_all() == 0) {
			char message[256];
			(void)snprintf(
				message, sizeof(message),
				"preflight rejected at %s with errno %d",
				preflight_stage, error);
			(void)publish_receipt(
				argv[1], argv[8], "", -error,
				message);
		}
		return 1;
	}

	sd_bus *bus = NULL;
	sd_bus_message *call = NULL;
	sd_bus_message *reply = NULL;
	sd_bus_error bus_error = SD_BUS_ERROR_NULL;
	int result = sd_bus_open_system(&bus);
	if (result < 0)
		goto finish;
	result = sd_bus_message_new_method_call(
		bus, &call, "org.freedesktop.systemd1",
		"/org/freedesktop/systemd1",
		"org.freedesktop.systemd1.Manager", "StartTransientUnit");
	if (result < 0)
		goto finish;
	if ((result = sd_bus_message_append(
		     call, "ss", argv[1], "fail")) < 0 ||
	    (result = sd_bus_message_open_container(
		     call, 'a', "(sv)")) < 0)
		goto finish;
#define PROPERTY(expression) \
	do { \
		result = (expression); \
		if (result < 0) \
			goto finish; \
	} while (0)
	PROPERTY(property_s(call, "Description",
			    "pi workflow immutable proposal writer"));
	PROPERTY(property_s(call, "Type", "exec"));
	PROPERTY(property_s(call, "ExitType", "cgroup"));
	PROPERTY(property_s(call, "CollectMode", "inactive-or-failed"));
	PROPERTY(property_s(call, "User", "2000"));
	PROPERTY(property_s(call, "Group", "2000"));
	PROPERTY(empty_string_array(call, "SupplementaryGroups"));
	PROPERTY(property_b(call, "Delegate", 0));
	PROPERTY(property_s(call, "KillMode", "control-group"));
	PROPERTY(property_t(call, "TimeoutStopUSec", UINT64_C(2000000)));
	PROPERTY(property_t(call, "MemoryMax", UINT64_C(4294967296)));
	PROPERTY(property_t(call, "MemorySwapMax", 0));
	PROPERTY(property_t(call, "MemoryZSwapMax", 0));
	PROPERTY(property_t(call, "TasksMax", UINT64_C(512)));
	PROPERTY(property_t(call, "CPUQuotaPerSecUSec", UINT64_C(4000000)));
	PROPERTY(property_u(call, "UMask", 0077));
	PROPERTY(property_b(call, "NoNewPrivileges", 1));
	PROPERTY(property_t(call, "CapabilityBoundingSet", ZERO_CAPABILITIES));
	PROPERTY(property_t(call, "AmbientCapabilities", ZERO_CAPABILITIES));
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
	PROPERTY(property_t(
		call, "RestrictNamespaces",
		UINT64_C(0)));
	PROPERTY(property_b(call, "RestrictSUIDSGID", 1));
	PROPERTY(property_b(call, "LockPersonality", 1));
	PROPERTY(property_b(call, "MemoryDenyWriteExecute", 1));
	PROPERTY(property_s(call, "KeyringMode", "private"));
	PROPERTY(property_b(call, "RemoveIPC", 1));
	PROPERTY(property_h(call, "StandardInputFileDescriptor", STDIN_FILENO));
	PROPERTY(property_h(call, "StandardOutputFileDescriptor", STDOUT_FILENO));
	PROPERTY(property_s(call, "StandardError", "journal"));
	PROPERTY(bind_path(call, argv[2], "/workspace"));
	PROPERTY(one_string_array(call, "ReadWritePaths", "/workspace"));
	PROPERTY(property_s(call, "WorkingDirectory", "/workspace"));
	PROPERTY(exec_start(
		call, argv[3], argv[4], argv[5], argv[6], argv[7]));
	PROPERTY(sd_bus_message_close_container(call));
	PROPERTY(sd_bus_message_append(call, "a(sa(sv))", 0));
	result = sd_bus_call(
		bus, call, UINT64_C(30000000), &bus_error, &reply);

finish:;
	const char *job = "";
	if (result >= 0 && reply != NULL)
		(void)sd_bus_message_read(reply, "o", &job);
	char message[512] = "";
	if (bus_error.message != NULL) {
		(void)snprintf(
			message, sizeof(message), "%.*s", 500,
			bus_error.message);
	}
	sd_bus_error_free(&bus_error);
	sd_bus_message_unref(reply);
	sd_bus_message_unref(call);
	sd_bus_unref(bus);
	const int drop_error = drop_all();
	const int receipt_error = drop_error == 0
		? publish_receipt(
			argv[1], argv[8], job, result,
			message[0] != '\0' ? message : NULL)
		: drop_error;
	return result < 0 || receipt_error != 0 ? 1 : 0;
}
