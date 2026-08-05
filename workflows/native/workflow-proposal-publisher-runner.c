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
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/mount.h>
#include <sys/types.h>
#include <systemd/sd-bus.h>
#include <unistd.h>

#define PLAN_FD 3
#define RECEIPT_FD 4
#define PUBLISHER_UID 2000U
#define PUBLISHER_GID 2000U
#define STORAGE_UID 1000U
#define STORAGE_GID 1000U
#define MAXIMUM_PACKET_BYTES 32768U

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

static bool safe_relative_path(const char *value)
{
	if (strcmp(value, ".") == 0)
		return true;
	const size_t length = strlen(value);
	if (length < 1 || length > 4096 || value[0] == '/' ||
	    value[length - 1] == '/')
		return false;
	const char *component = value;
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

static int semantic_view(
	const char *root, const char *relative, char output[8192])
{
	const int length = strcmp(relative, ".") == 0
		? snprintf(output, 8192, "%s", root)
		: snprintf(output, 8192, "%s/%s", root, relative);
	if (length < 1 || length >= 8192)
		return EOVERFLOW;
	return safe_absolute_path(output) ? 0 : EINVAL;
}

static bool parse_u64(const char *input, uint64_t *output)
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
	*output = (uint64_t)parsed;
	return true;
}

static bool publisher_unit(
	const char *unit, const char *transition, const char *selection)
{
	static const char prefix[] = "pi-workflow-publisher-";
	static const char middle[] = "-";
	static const char suffix[] = ".service";
	const size_t expected = sizeof(prefix) - 1 + 32 +
		sizeof(middle) - 1 + 8 + sizeof(suffix) - 1;
	if (!fixed_id(transition, "transition_", 32) ||
	    !fixed_id(selection, "selection_", 32) ||
	    strlen(unit) != expected ||
	    memcmp(unit, prefix, sizeof(prefix) - 1) != 0 ||
	    memcmp(
		    unit + sizeof(prefix) - 1,
		    transition + strlen("transition_"), 32) != 0 ||
	    memcmp(
		    unit + sizeof(prefix) - 1 + 32,
		    middle, sizeof(middle) - 1) != 0 ||
	    memcmp(
		    unit + sizeof(prefix) - 1 + 32 +
			    sizeof(middle) - 1,
		    selection + strlen("selection_"), 8) != 0 ||
	    memcmp(
		    unit + expected - (sizeof(suffix) - 1),
		    suffix, sizeof(suffix) - 1) != 0)
		return false;
	return true;
}

static int write_all(int fd, const void *input, size_t length)
{
	const uint8_t *value = input;
	while (length > 0) {
		const ssize_t written = write(fd, value, length);
		if (written < 0) {
			if (errno == EINTR)
				continue;
			return errno;
		}
		if (written == 0)
			return EIO;
		value += (size_t)written;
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

static int controlled_private_root(const char *path)
{
	const int root = open(
		path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
	if (root < 0)
		return errno;
	struct stat status;
	int result = fstat(root, &status) < 0 ? errno : 0;
	if (!result &&
	    (status.st_uid != STORAGE_UID ||
	     status.st_gid != STORAGE_GID ||
	     (status.st_mode & 07777) != 0755))
		result = EPERM;
	const char *names[6] = {
		"proposal", "proposal-authority", "candidate",
		"candidate-authority", "publisher", "empty",
	};
	for (size_t index = 0; !result && index < 6; index++) {
		if (fstatat(
			    root, names[index], &status,
			    AT_SYMLINK_NOFOLLOW) < 0) {
			result = errno;
			break;
		}
		if (status.st_uid != STORAGE_UID ||
		    status.st_gid != STORAGE_GID ||
		    status.st_nlink < 1)
			result = EPERM;
		else if (index != 4 &&
			 (!S_ISDIR(status.st_mode) ||
			  (status.st_mode & 07777) != 0755))
			result = EPERM;
		else if (index == 4 &&
			 (!S_ISREG(status.st_mode) ||
			  status.st_size != 0 ||
			  status.st_nlink != 1 ||
			  (status.st_mode & 07777) != 0555))
			result = EPERM;
	}
	DIR *directory = !result ? fdopendir(dup(root)) : NULL;
	if (!result && !directory)
		result = errno;
	size_t entries = 0;
	while (!result && directory) {
		errno = 0;
		struct dirent *entry = readdir(directory);
		if (!entry) {
			if (errno)
				result = errno;
			break;
		}
		if (strcmp(entry->d_name, ".") == 0 ||
		    strcmp(entry->d_name, "..") == 0)
			continue;
		if (strcmp(entry->d_name, "proposal") != 0 &&
		    strcmp(entry->d_name, "proposal-authority") != 0 &&
		    strcmp(entry->d_name, "candidate") != 0 &&
		    strcmp(entry->d_name, "candidate-authority") != 0 &&
		    strcmp(entry->d_name, "publisher") != 0 &&
		    strcmp(entry->d_name, "empty") != 0)
			result = ENOTEMPTY;
		entries++;
	}
	if (!result && entries != 6)
		result = ENOTEMPTY;
	if (directory)
		closedir(directory);
	close(root);
	return result;
}

static int exact_file(
	int fd, bool writable, uint64_t device, uint64_t inode,
	mode_t mode)
{
	struct stat status;
	if (fstat(fd, &status) < 0)
		return errno;
	const int flags = fcntl(fd, F_GETFL);
	if (!S_ISREG(status.st_mode) || status.st_nlink != 1 ||
	    status.st_uid != STORAGE_UID ||
	    status.st_gid != STORAGE_GID ||
	    (status.st_mode & 0777) != mode ||
	    flags < 0 ||
	    (writable
		     ? (flags & O_ACCMODE) == O_RDONLY ||
			       (flags & O_APPEND) || status.st_size != 0
		     : (flags & O_ACCMODE) != O_RDONLY) ||
	    (uint64_t)status.st_dev != device ||
	    (uint64_t)status.st_ino != inode ||
	    lseek(fd, 0, SEEK_CUR) != 0)
		return ESTALE;
	return 0;
}

static int validate_view(
	const char *path, bool read_only, uint64_t mount_id,
	uint64_t device, uint64_t inode)
{
	const int fd = open(
		path, O_PATH | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
	if (fd < 0)
		return errno;
	struct stat status;
	struct statx extended;
	struct statvfs filesystem;
	int error = fstat(fd, &status) < 0 ? errno : 0;
	if (!error &&
	    statx(
		    fd, "", AT_EMPTY_PATH | AT_SYMLINK_NOFOLLOW,
		    STATX_BASIC_STATS | STATX_MNT_ID, &extended) < 0)
		error = errno;
	if (!error && fstatvfs(fd, &filesystem) < 0)
		error = errno;
	if (!error &&
	    (!S_ISDIR(status.st_mode) ||
	     !((status.st_uid == PUBLISHER_UID &&
		status.st_gid == PUBLISHER_GID) ||
	       (status.st_uid == 0 && status.st_gid == 0)) ||
	     (uint64_t)status.st_dev != device ||
	     (uint64_t)status.st_ino != inode ||
	     (uint64_t)extended.stx_mnt_id != mount_id ||
	     !!(filesystem.f_flag & ST_RDONLY) != read_only))
		error = ESTALE;
	const int close_error = close(fd) < 0 ? errno : 0;
	return error != 0 ? error : close_error;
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
		if (length < 1 ||
		    (size_t)length >= sizeof(status_path)) {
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
			    (real == PUBLISHER_UID ||
			     effective == PUBLISHER_UID ||
			     saved == PUBLISHER_UID ||
			     filesystem == PUBLISHER_UID)) {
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

static int one_string_array(
	sd_bus_message *message, const char *name, const char *value)
{
	int result = sd_bus_message_open_container(message, 'r', "sv");
	if (result < 0)
		return result;
	if ((result = sd_bus_message_append(message, "s", name)) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'v', "as")) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'a', "s")) < 0 ||
	    (result = sd_bus_message_append(message, "s", value)) < 0)
		return result;
	for (int index = 0; index < 3; index++) {
		result = sd_bus_message_close_container(message);
		if (result < 0)
			return result;
	}
	return 0;
}

static int bind_path(
	sd_bus_message *message, const char *property,
	const char *source, const char *destination)
{
	int result = sd_bus_message_open_container(message, 'r', "sv");
	if (result < 0)
		return result;
	if ((result = sd_bus_message_append(message, "s", property)) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'v', "a(ssbt)")) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'a', "(ssbt)")) < 0 ||
	    (result = sd_bus_message_append(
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

static int bind_five_paths(
	sd_bus_message *message, const char *property,
	const char *first_source, const char *first_destination,
	const char *second_source, const char *second_destination,
	const char *third_source, const char *third_destination,
	const char *fourth_source, const char *fourth_destination,
	const char *fifth_source, const char *fifth_destination)
{
	int result = sd_bus_message_open_container(message, 'r', "sv");
	if (result < 0)
		return result;
	if ((result = sd_bus_message_append(message, "s", property)) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'v', "a(ssbt)")) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'a', "(ssbt)")) < 0)
		return result;
	const char *sources[5] = {
		first_source, second_source, third_source,
		fourth_source, fifth_source,
	};
	const char *destinations[5] = {
		first_destination, second_destination, third_destination,
		fourth_destination, fifth_destination,
	};
	for (size_t index = 0; index < 5; index++) {
		if ((result = sd_bus_message_append(
			     message, "(ssbt)", sources[index],
			     destinations[index], 0,
			     (uint64_t)MS_REC)) < 0)
			return result;
	}
	for (int index = 0; index < 3; index++) {
		result = sd_bus_message_close_container(message);
		if (result < 0)
			return result;
	}
	return 0;
}

static int exec_start(
	sd_bus_message *message, const char *publisher,
	char **publisher_arguments)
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
		     message, "s", publisher)) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'a', "s")) < 0)
		return result;
	for (size_t index = 0; publisher_arguments[index]; index++) {
		result = sd_bus_message_append(
			message, "s", publisher_arguments[index]);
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

static int launch_publisher(
	const char *unit, const char *proposal_view,
	const char *proposal_semantic, const char *candidate_view,
	const char *candidate_semantic, const char *publisher,
	const char *root_directory, char **publisher_arguments,
	int control, sd_bus **bus_output)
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
		"pi workflow trusted proposal publisher"));
	PROPERTY(property_s(call, "Type", "exec"));
	PROPERTY(property_s(
		call, "CollectMode", "inactive-or-failed"));
	PROPERTY(property_s(call, "RootDirectory", root_directory));
	PROPERTY(one_string_array(
		call, "InaccessiblePaths", "/usr"));
	PROPERTY(property_s(call, "User", "2000"));
	PROPERTY(property_s(call, "Group", "2000"));
	PROPERTY(empty_string_array(call, "SupplementaryGroups"));
	PROPERTY(property_b(call, "Delegate", 0));
	PROPERTY(property_s(call, "KillMode", "control-group"));
	PROPERTY(property_t(
		call, "TimeoutStopUSec", UINT64_C(5000000)));
	PROPERTY(property_t(
		call, "RuntimeMaxUSec", UINT64_C(120000000)));
	PROPERTY(property_t(
		call, "MemoryMax", UINT64_C(536870912)));
	PROPERTY(property_t(call, "MemorySwapMax", 0));
	PROPERTY(property_t(call, "MemoryZSwapMax", 0));
	/* One short-lived helper creates the private PID namespace. */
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
	/*
	 * RestrictSUIDSGID is intentionally absent: on the selected systemd
	 * version it blocks descriptor-safe openat2 with ENOSYS. Empty
	 * capabilities and NoNewPrivileges make set-ID execution inert.
	 */
	PROPERTY(property_b(call, "RestrictRealtime", 1));
	PROPERTY(property_b(call, "LockPersonality", 1));
	PROPERTY(property_b(call, "MemoryDenyWriteExecute", 1));
	PROPERTY(property_s(call, "KeyringMode", "private"));
	PROPERTY(property_b(call, "RemoveIPC", 1));
	char empty_directory[4096];
	const int empty_length = snprintf(
		empty_directory, sizeof(empty_directory),
		"%s/empty", root_directory);
	if (empty_length < 1 ||
	    (size_t)empty_length >= sizeof(empty_directory)) {
		result = -ENAMETOOLONG;
		goto finish;
	}
	PROPERTY(bind_five_paths(
		call, "BindReadOnlyPaths",
		proposal_semantic, "/proposal",
		proposal_view, "/proposal-authority",
		candidate_view, "/candidate-authority",
		publisher, "/publisher",
		empty_directory, "/usr"));
	PROPERTY(bind_path(
		call, "BindPaths",
		candidate_semantic, "/candidate"));
	PROPERTY(property_h(
		call, "StandardInputFileDescriptor", PLAN_FD));
	PROPERTY(property_h(
		call, "StandardOutputFileDescriptor", RECEIPT_FD));
	PROPERTY(property_h(
		call, "StandardErrorFileDescriptor", control));
	PROPERTY(exec_start(
		call, "/publisher", publisher_arguments));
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

static int wait_publisher_absent(void)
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
	int fd, char output[MAXIMUM_PACKET_BYTES + 1])
{
	struct pollfd descriptor = {
		.fd = fd,
		.events = POLLIN | POLLHUP | POLLERR,
	};
	int polled;
	do {
		polled = poll(&descriptor, 1, 130000);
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
	}
	return memcmp(input, "release\n", 8) == 0 ? 0 : EINVAL;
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

int main(int argc, char **argv)
{
	/*
	 * unit, P view, C view, publisher, transition, selection, attempt,
	 * manifest, projection policy, plan SHA, P object, C object,
	 * five P authority fields, five C authority fields,
	 * P mount/device/inode, C mount/device/inode,
	 * plan device/inode, receipt device/inode, private root,
	 * project-relative prefix.
	 */
	if (geteuid() != 0 || argc != 35 ||
	    !publisher_unit(argv[1], argv[5], argv[6]) ||
	    !safe_absolute_path(argv[2]) ||
	    !safe_absolute_path(argv[3]) ||
	    !safe_absolute_path(argv[4]) ||
	    !safe_absolute_path(argv[33]) ||
	    !safe_relative_path(argv[34]) ||
	    !fixed_id(argv[5], "transition_", 32) ||
	    !fixed_id(argv[6], "selection_", 32) ||
	    !fixed_id(argv[7], "publication_", 32) ||
	    !fixed_hash(argv[8]) || !fixed_hash(argv[9]) ||
	    !fixed_hash(argv[10]) ||
	    !fixed_id(argv[11], "obj_", 32) ||
	    !fixed_id(argv[12], "obj_", 32) ||
	    !uuid(argv[13]) || !uuid(argv[14]) ||
	    !uuid(argv[15]) || !uuid(argv[16]) ||
	    !uuid(argv[18]) || !uuid(argv[19]) ||
	    !uuid(argv[20]) || !uuid(argv[21]) ||
	    prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) < 0)
		return 2;
	uint64_t values[12];
	const size_t positions[12] = {
		17, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
	};
	for (size_t index = 0; index < 12; index++)
		if (!parse_u64(argv[positions[index]], &values[index]))
			return 2;
	const char *preflight_stage = "plan";
	int error = exact_file(
		PLAN_FD, false, values[8], values[9], 0400);
	if (!error) {
		preflight_stage = "receipt";
		error = exact_file(
			RECEIPT_FD, true, values[10], values[11], 0600);
	}
	if (!error) {
		preflight_stage = "proposal-view";
		error = validate_view(
			argv[2], true, values[2], values[3], values[4]);
	}
	if (!error) {
		preflight_stage = "candidate-view";
		error = validate_view(
			argv[3], false, values[5], values[6], values[7]);
	}
	if (!error) {
		preflight_stage = "private-root";
		error = controlled_private_root(argv[33]);
	}
	char proposal_semantic[8192];
	char candidate_semantic[8192];
	if (!error) {
		preflight_stage = "project-prefix";
		error = semantic_view(
			argv[2], argv[34], proposal_semantic);
	}
	if (!error)
		error = semantic_view(
			argv[3], argv[34], candidate_semantic);
	if (!error)
		preflight_stage = "publisher-executable";
	const int publisher = !error ? controlled_regular(argv[4]) : -1;
	if (publisher < 0 && !error)
		error = errno;
	if (publisher >= 0)
		close(publisher);
	if (!error) {
		preflight_stage = "publisher-population";
		error = uid_population_empty();
	}
	if (error) {
		publish_error(preflight_stage, error);
		return 1;
	}

	int control[2];
	if (socketpair(
	    AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC,
	    0, control) < 0) {
		publish_error("control", errno);
		return 1;
	}
	char *publisher_arguments[] = {
		"/publisher", argv[5], argv[6], argv[7], argv[8], argv[9],
		argv[10], argv[11], argv[12],
		argv[13], argv[14], argv[15], argv[16], argv[17],
		argv[18], argv[19], argv[20], argv[21], argv[22], NULL,
	};
	sd_bus *bus = NULL;
	error = launch_publisher(
		argv[1], argv[2], proposal_semantic,
		argv[3], candidate_semantic, argv[4],
		argv[33], publisher_arguments, control[1], &bus);
	close(control[1]);
	if (error < 0)
		error = -error;
	if (error) {
		close(control[0]);
		publish_error("launch", error);
		return 1;
	}

	char packet[MAXIMUM_PACKET_BYTES + 1];
	int packet_bytes = receive_packet(control[0], packet);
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
	if (send(
	    control[0], "release\n", 8, MSG_NOSIGNAL) != 8) {
		error = errno != 0 ? errno : EIO;
		goto fail;
	}
	packet_bytes = receive_packet(control[0], packet);
	if (packet_bytes <= 0 ||
	    !strstr(packet, "\"event\":\"done\"")) {
		if (packet_bytes > 0)
			(void)write_all(
				STDOUT_FILENO, packet,
				(size_t)packet_bytes);
		error = packet_bytes < 0 ? -packet_bytes : EPROTO;
		goto fail;
	}
	close(control[0]);
	const int absent = wait_publisher_absent();
	sd_bus_unref(bus);
	if (absent) {
		publish_error("cleanup", absent);
		return 1;
	}
	const char completed[] =
		"{\"event\":\"complete\",\"receiptDurable\":true}\n";
	return write_all(
		STDOUT_FILENO, completed,
		sizeof(completed) - 1) == 0 ? 0 : 1;

fail:
	stop_unit(bus, argv[1]);
	const int cleanup_error = wait_publisher_absent();
	close(control[0]);
	sd_bus_unref(bus);
	if (cleanup_error) {
		publish_error("cleanup", cleanup_error);
		return 1;
	}
	publish_error("publication", error);
	return 1;
}
