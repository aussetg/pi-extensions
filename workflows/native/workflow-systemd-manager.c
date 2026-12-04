#define _GNU_SOURCE

#include <errno.h>
#include <inttypes.h>
#include <linux/capability.h>
#include <linux/limits.h>
#include <linux/prctl.h>
#include <signal.h>
#include <stdbool.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <systemd/sd-bus.h>
#include <time.h>
#include <unistd.h>

#define STORAGE_UID 1000U
#define MAXIMUM_WAIT_MS UINT64_C(43200000)
#define ZERO_CAPABILITIES UINT64_C(0)

struct unit_state {
	bool found;
	char description[512];
	char load_state[64];
	char active_state[64];
	char sub_state[64];
	char result[64];
	char control_group[PATH_MAX];
	char freezer_state[64];
	char invocation_id[33];
	uint32_t main_pid;
	int32_t exec_main_code;
	int32_t exec_main_status;
};

static bool hexadecimal(const char *value, size_t length)
{
	for (size_t index = 0; index < length; index++)
		if (!((value[index] >= '0' && value[index] <= '9') ||
		      (value[index] >= 'a' && value[index] <= 'f')))
			return false;
	return true;
}

#ifndef WORKFLOW_USER_MANAGER
static bool fixed_id(
	const char *value, const char *prefix, size_t hexadecimal_length)
{
	const size_t prefix_length = strlen(prefix);
	return strlen(value) == prefix_length + hexadecimal_length &&
	       memcmp(value, prefix, prefix_length) == 0 &&
	       hexadecimal(value + prefix_length, hexadecimal_length);
}

static bool proposal_system_unit(const char *unit, bool coordinator)
{
	static const char coordinator_prefix[] =
		"pi-workflow-proposal-coordinator-";
	static const char collector[] = "pi-workflow-collector-";
	static const char publisher[] = "pi-workflow-publisher-";
	static const char suffix[] = ".service";
	const size_t length = strlen(unit);
	const size_t suffix_length = sizeof(suffix) - 1;
	if (length <= suffix_length ||
	    memcmp(unit + length - suffix_length,
		   suffix, suffix_length) != 0)
		return false;
	if (coordinator &&
	    memcmp(unit, coordinator_prefix,
		   sizeof(coordinator_prefix) - 1) == 0)
		return length == sizeof(coordinator_prefix) - 1 + 32 +
			       suffix_length &&
		       hexadecimal(
			       unit + sizeof(coordinator_prefix) - 1, 32);
	if (memcmp(unit, collector, sizeof(collector) - 1) == 0)
		return length == sizeof(collector) - 1 + 32 +
			       suffix_length &&
		       hexadecimal(unit + sizeof(collector) - 1, 32);
	if (memcmp(unit, publisher, sizeof(publisher) - 1) == 0)
		return length == sizeof(publisher) - 1 + 32 + 1 + 8 +
			       suffix_length &&
		       unit[sizeof(publisher) - 1 + 32] == '-' &&
		       hexadecimal(
			       unit + sizeof(publisher) - 1, 32) &&
		       hexadecimal(
			       unit + sizeof(publisher) - 1 + 33, 8);
	return false;
}
#endif

#ifdef WORKFLOW_USER_MANAGER
static bool workflow_user_unit(const char *unit)
{
	static const char *const prefixes[] = {
		"pi-workflow-coordinator-",
		"pi-workflow-agent-",
		"pi-workflow-command-",
		"pi-workflow-verification-",
		"pi-workflow-measurement-",
	};
	static const char suffix[] = ".service";
	const size_t length = strlen(unit);
	const size_t suffix_length = sizeof(suffix) - 1;
	if (length <= suffix_length ||
	    memcmp(unit + length - suffix_length,
		   suffix, suffix_length) != 0)
		return false;
	for (size_t index = 0;
	     index < sizeof(prefixes) / sizeof(prefixes[0]); index++) {
		const size_t prefix_length = strlen(prefixes[index]);
		if (length == prefix_length + 32 + suffix_length &&
		    memcmp(unit, prefixes[index], prefix_length) == 0 &&
		    hexadecimal(unit + prefix_length, 32))
			return true;
	}
	return false;
}
#endif

#ifndef WORKFLOW_USER_MANAGER
static bool safe_absolute_path(const char *value)
{
	const size_t length = strlen(value);
	if (length < 2 || length >= PATH_MAX || value[0] != '/' ||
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
	return strlen(value) == 71 &&
	       memcmp(value, "sha256:", 7) == 0 &&
	       hexadecimal(value + 7, 64);
}

static bool joined_path(
	const char *parent, const char *suffix, const char *value)
{
	char expected[PATH_MAX];
	const int length = snprintf(
		expected, sizeof(expected), "%s/%s", parent, suffix);
	return length > 0 && (size_t)length < sizeof(expected) &&
	       strcmp(expected, value) == 0;
}

static bool contained_path(const char *parent, const char *child)
{
	const size_t parent_length = strlen(parent);
	return strncmp(parent, child, parent_length) == 0 &&
	       child[parent_length] == '/' && child[parent_length + 1] != '\0';
}
#endif

static bool parse_u64(
	const char *source, uint64_t minimum, uint64_t maximum,
	uint64_t *output)
{
	if (*source == '\0' ||
	    (*source == '0' && source[1] != '\0'))
		return false;
	errno = 0;
	char *end = NULL;
	const unsigned long long parsed = strtoull(source, &end, 10);
	if (errno != 0 || end == NULL || *end != '\0' ||
	    parsed < minimum || parsed > maximum)
		return false;
	*output = (uint64_t)parsed;
	return true;
}

static int drop_capabilities(void)
{
	if (prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0) < 0)
		return errno;
	struct __user_cap_header_struct header = {
		.version = _LINUX_CAPABILITY_VERSION_3,
		.pid = 0,
	};
	struct __user_cap_data_struct data[_LINUX_CAPABILITY_U32S_3] = {0};
	if (syscall(SYS_capset, &header, &data) < 0 ||
	    prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0)
		return errno;
	return 0;
}

static int copy_property(
	sd_bus *bus, const char *path, const char *interface,
	const char *name, char *output, size_t output_size)
{
	sd_bus_error error = SD_BUS_ERROR_NULL;
	char *value = NULL;
	const int result = sd_bus_get_property_string(
		bus, "org.freedesktop.systemd1", path,
		interface, name, &error, &value);
	if (result >= 0) {
		const size_t length = strlen(value);
		if (length >= output_size ||
		    memchr(value, '\n', length) != NULL ||
		    memchr(value, '\r', length) != NULL) {
			free(value);
			sd_bus_error_free(&error);
			return -EPROTO;
		}
		memcpy(output, value, length + 1);
	}
	free(value);
	sd_bus_error_free(&error);
	return result;
}

static int trivial_property(
	sd_bus *bus, const char *path, const char *interface,
	const char *name, char type, void *output)
{
	sd_bus_error error = SD_BUS_ERROR_NULL;
	const int result = sd_bus_get_property_trivial(
		bus, "org.freedesktop.systemd1", path,
		interface, name, &error, type, output);
	sd_bus_error_free(&error);
	return result;
}

static int invocation_property(
	sd_bus *bus, const char *path, char output[33])
{
	sd_bus_error error = SD_BUS_ERROR_NULL;
	sd_bus_message *reply = NULL;
	int result = sd_bus_get_property(
		bus, "org.freedesktop.systemd1", path,
		"org.freedesktop.systemd1.Unit", "InvocationID",
		&error, &reply, "ay");
	const void *bytes = NULL;
	size_t length = 0;
	if (result >= 0)
		result = sd_bus_message_read_array(
			reply, 'y', &bytes, &length);
	/* systemd clears this property when no invocation exists. Keep absence
	 * distinct from an invented identity; active-instance users require 16.
	 */
	if (result >= 0 && length != 0 && length != 16)
		result = -EPROTO;
	if (result >= 0) {
		static const char digits[] = "0123456789abcdef";
		const uint8_t *identity = bytes;
		for (size_t index = 0; index < length; index++) {
			output[index * 2] = digits[identity[index] >> 4];
			output[index * 2 + 1] =
				digits[identity[index] & 0x0f];
		}
		output[length * 2] = '\0';
	}
	sd_bus_message_unref(reply);
	sd_bus_error_free(&error);
	return result;
}

static int unit_path(
	sd_bus *bus, const char *unit, char output[PATH_MAX], bool *found)
{
	sd_bus_error error = SD_BUS_ERROR_NULL;
	sd_bus_message *reply = NULL;
	int result = sd_bus_call_method(
		bus, "org.freedesktop.systemd1",
		"/org/freedesktop/systemd1",
		"org.freedesktop.systemd1.Manager", "GetUnit",
		&error, &reply, "s", unit);
	if (result < 0 &&
	    error.name != NULL &&
	    strcmp(
		    error.name,
		    "org.freedesktop.systemd1.NoSuchUnit") == 0) {
		*found = false;
		result = 0;
		goto finish;
	}
	const char *path = NULL;
	if (result >= 0)
		result = sd_bus_message_read(reply, "o", &path);
	if (result >= 0) {
		const size_t length = strlen(path);
		if (length >= PATH_MAX)
			result = -EOVERFLOW;
		else {
			memcpy(output, path, length + 1);
			*found = true;
		}
	}
finish:
	sd_bus_message_unref(reply);
	sd_bus_error_free(&error);
	return result;
}

static int read_state(
	sd_bus *bus, const char *unit, struct unit_state *state)
{
	memset(state, 0, sizeof(*state));
	memcpy(state->load_state, "not-found", sizeof("not-found"));
	memcpy(state->active_state, "inactive", sizeof("inactive"));
	memcpy(state->sub_state, "dead", sizeof("dead"));
	memcpy(state->result, "success", sizeof("success"));
	char path[PATH_MAX];
	int result = unit_path(bus, unit, path, &state->found);
	if (result < 0 || !state->found)
		return result;
#define COPY(interface, property, target) \
	do { \
		result = copy_property( \
			bus, path, interface, property, \
			target, sizeof(target)); \
		if (result < 0) { \
			(void)dprintf( \
				STDERR_FILENO, "%s.%s: %s\n", \
				interface, property, strerror(-result)); \
			return result; \
		} \
	} while (0)
	COPY("org.freedesktop.systemd1.Unit",
	     "Description", state->description);
	COPY("org.freedesktop.systemd1.Unit",
	     "LoadState", state->load_state);
	COPY("org.freedesktop.systemd1.Unit",
	     "ActiveState", state->active_state);
	COPY("org.freedesktop.systemd1.Unit",
	     "SubState", state->sub_state);
	COPY("org.freedesktop.systemd1.Service",
	     "ControlGroup", state->control_group);
	COPY("org.freedesktop.systemd1.Unit",
	     "FreezerState", state->freezer_state);
	COPY("org.freedesktop.systemd1.Service",
	     "Result", state->result);
#undef COPY
	result = trivial_property(
		bus, path, "org.freedesktop.systemd1.Service",
		"MainPID", 'u', &state->main_pid);
	if (result < 0) {
		(void)dprintf(
			STDERR_FILENO, "Service.MainPID: %s\n",
			strerror(-result));
		return result;
	}
	result = trivial_property(
		bus, path, "org.freedesktop.systemd1.Service",
		"ExecMainCode", 'i', &state->exec_main_code);
	if (result < 0) {
		(void)dprintf(
			STDERR_FILENO, "Service.ExecMainCode: %s\n",
			strerror(-result));
		return result;
	}
	result = trivial_property(
		bus, path, "org.freedesktop.systemd1.Service",
		"ExecMainStatus", 'i', &state->exec_main_status);
	if (result < 0) {
		(void)dprintf(
			STDERR_FILENO, "Service.ExecMainStatus: %s\n",
			strerror(-result));
		return result;
	}
	result = invocation_property(bus, path, state->invocation_id);
	if (result < 0) {
		(void)dprintf(
			STDERR_FILENO, "Unit.InvocationID: %s\n",
			strerror(-result));
#ifdef WORKFLOW_USER_MANAGER
		state->invocation_id[0] = '\0';
		result = 0;
#endif
	}
	return result;
}

static int print_state(const char *unit, const struct unit_state *state)
{
	if (printf(
		    "Unit=%s\nDescription=%s\nLoadState=%s\n"
		    "ActiveState=%s\nSubState=%s\nResult=%s\n"
		    "MainPID=%" PRIu32 "\nControlGroup=%s\n"
		    "InvocationID=%s\nFreezerState=%s\n"
		    "ExecMainCode=%" PRId32 "\n"
		    "ExecMainStatus=%" PRId32 "\n",
		    unit, state->description, state->load_state,
		    state->active_state, state->sub_state, state->result,
		    state->main_pid, state->control_group,
		    state->invocation_id, state->freezer_state,
		    state->exec_main_code,
		    state->exec_main_status) < 0)
		return EIO;
	return fflush(stdout) == 0 ? 0 : errno;
}

#ifdef WORKFLOW_USER_MANAGER
static int print_manager_state(sd_bus *bus)
{
	char control_group[PATH_MAX];
	const int result = copy_property(
		bus,
		"/org/freedesktop/systemd1",
		"org.freedesktop.systemd1.Manager",
		"ControlGroup",
		control_group,
		sizeof(control_group));
	if (result < 0)
		return result;
	if (printf("ControlGroup=%s\n", control_group) < 0)
		return -EIO;
	return fflush(stdout) == 0 ? 0 : -errno;
}
#endif

static int manager_call(
	sd_bus *bus, const char *method, const char *types, ...)
{
	sd_bus_error error = SD_BUS_ERROR_NULL;
	sd_bus_message *reply = NULL;
	va_list arguments;
	va_start(arguments, types);
	const int result = sd_bus_call_methodv(
		bus, "org.freedesktop.systemd1",
		"/org/freedesktop/systemd1",
		"org.freedesktop.systemd1.Manager", method,
		&error, &reply, types, arguments);
	va_end(arguments);
	if (result < 0 && error.message != NULL)
		(void)dprintf(STDERR_FILENO, "%s\n", error.message);
	sd_bus_message_unref(reply);
	sd_bus_error_free(&error);
	return result;
}

static int control_unit(sd_bus *bus, const char *command, const char *unit)
{
	if (strcmp(command, "freeze") == 0)
		return manager_call(bus, "FreezeUnit", "s", unit);
	if (strcmp(command, "thaw") == 0)
		return manager_call(bus, "ThawUnit", "s", unit);
	if (strcmp(command, "stop") == 0)
		return manager_call(bus, "StopUnit", "ss", unit, "replace");
	if (strcmp(command, "reset-failed") == 0)
		return manager_call(bus, "ResetFailedUnit", "s", unit);
	if (strcmp(command, "kill-term") == 0)
		return manager_call(
			bus, "KillUnit", "ssi", unit, "all", SIGTERM);
	if (strcmp(command, "kill-kill") == 0)
		return manager_call(
			bus, "KillUnit", "ssi", unit, "all", SIGKILL);
	return -EINVAL;
}

#ifndef WORKFLOW_USER_MANAGER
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

static int string_array_property(
	sd_bus_message *message, const char *name,
	const char *const *values, size_t count)
{
	int result = sd_bus_message_open_container(message, 'r', "sv");
	if (result < 0)
		return result;
	if ((result = sd_bus_message_append(message, "s", name)) < 0 ||
	    (result = sd_bus_message_open_container(message, 'v', "as")) < 0 ||
	    (result = sd_bus_message_open_container(message, 'a', "s")) < 0)
		return result;
	for (size_t index = 0; index < count; index++)
		if ((result = sd_bus_message_append(
			     message, "s", values[index])) < 0)
			return result;
	for (int index = 0; index < 3; index++)
		if ((result = sd_bus_message_close_container(message)) < 0)
			return result;
	return 0;
}

static int exec_start(
	sd_bus_message *message, const char *node,
	const char *entry, const char *run_id)
{
	int result = sd_bus_message_open_container(message, 'r', "sv");
	if (result < 0)
		return result;
	if ((result = sd_bus_message_append(message, "s", "ExecStart")) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'v', "a(sasb)")) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'a', "(sasb)")) < 0 ||
	    (result = sd_bus_message_open_container(
		     message, 'r', "sasb")) < 0 ||
	    (result = sd_bus_message_append(message, "s", node)) < 0 ||
	    (result = sd_bus_message_open_container(message, 'a', "s")) < 0)
		return result;
	const char *arguments[] = {
		node, entry, "--run-id", run_id,
	};
	for (size_t index = 0;
	     index < sizeof(arguments) / sizeof(arguments[0]); index++)
		if ((result = sd_bus_message_append(
			     message, "s", arguments[index])) < 0)
			return result;
	if ((result = sd_bus_message_close_container(message)) < 0 ||
	    (result = sd_bus_message_append(message, "b", 0)) < 0)
		return result;
	for (int index = 0; index < 4; index++)
		if ((result = sd_bus_message_close_container(message)) < 0)
			return result;
	return 0;
}

static int launch_private(sd_bus *bus, int argc, char **argv)
{
	if (argc != 14 || geteuid() != 0 ||
	    !fixed_id(argv[2], "flow_", 32) ||
	    strcmp(argv[3], "/usr/bin/node") != 0 ||
	    !safe_absolute_path(argv[4]) ||
	    !safe_absolute_path(argv[5]) ||
	    !safe_absolute_path(argv[6]) ||
	    !safe_absolute_path(argv[7]) ||
	    !safe_absolute_path(argv[8]) ||
	    !safe_absolute_path(argv[9]) ||
	    !safe_absolute_path(argv[10]) ||
	    !fixed_hash(argv[11]) ||
	    !safe_absolute_path(argv[12]) ||
	    (strcmp(argv[13], "guest") != 0 &&
	     strcmp(argv[13], "disposable-host") != 0))
		return -EINVAL;
	char release_suffix[65];
	memcpy(release_suffix, argv[11] + 7, 64);
	release_suffix[64] = '\0';
	const char *release_leaf = strrchr(argv[10], '/');
	if (release_leaf == NULL || strcmp(release_leaf + 1, release_suffix) != 0 ||
	    !joined_path(
		    argv[10], "src/runtime/privileged-launcher-entry.js", argv[4]) ||
	    !contained_path(argv[6], argv[7]) ||
	    !joined_path(argv[7], "workflow/runs", argv[9]) ||
	    !joined_path(argv[9], argv[2], argv[5]))
		return -EINVAL;
	char unit[128];
	const int unit_length = snprintf(
		unit, sizeof(unit),
		"pi-workflow-proposal-coordinator-%s.service",
		argv[2] + strlen("flow_"));
	if (unit_length < 1 || (size_t)unit_length >= sizeof(unit) ||
	    !proposal_system_unit(unit, true))
		return -EINVAL;
	char description[256];
	const int description_length = snprintf(
		description, sizeof(description),
		"pi workflow privileged proposal coordinator %s", argv[2]);
	if (description_length < 1 ||
	    (size_t)description_length >= sizeof(description))
		return -EOVERFLOW;
#define ENVIRONMENT(name, value, target) \
	do { \
		const int length = snprintf( \
			target, sizeof(target), "%s=%s", name, value); \
		if (length < 1 || (size_t)length >= sizeof(target)) \
			return -EOVERFLOW; \
	} while (0)
	char home[PATH_MAX + 16];
	char agent[PATH_MAX + 32];
	char unit_environment[256];
	char admission[128];
	char binding[PATH_MAX + 48];
	char run_root[PATH_MAX + 48];
	char release_hash[128];
	char attestation[PATH_MAX + 48];
	char release_root[PATH_MAX + 40];
	ENVIRONMENT("HOME", argv[6], home);
	ENVIRONMENT("PI_CODING_AGENT_DIR", argv[7], agent);
	ENVIRONMENT("PI_WORKFLOW_COORDINATOR_UNIT", unit, unit_environment);
	ENVIRONMENT("PI_WORKFLOW_PRIVILEGED_ADMISSION", argv[13], admission);
	ENVIRONMENT("PI_WORKFLOW_PRIVILEGED_BINDING_ROOT", argv[8], binding);
	ENVIRONMENT("PI_WORKFLOW_PRIVILEGED_RUN_ROOT", argv[9], run_root);
	ENVIRONMENT("PI_WORKFLOW_RELEASE_HASH", argv[11], release_hash);
	ENVIRONMENT("PI_WORKFLOW_RELEASE_ATTESTATION", argv[12], attestation);
	ENVIRONMENT("PI_WORKFLOW_RELEASE_ROOT", argv[10], release_root);
#undef ENVIRONMENT
	const char *environment[] = {
		home,
		"LANG=C.UTF-8",
		"LC_ALL=C.UTF-8",
		"NODE_NO_WARNINGS=1",
		"PATH=/usr/bin",
		agent,
		unit_environment,
		admission,
		binding,
		run_root,
		release_hash,
		attestation,
		release_root,
	};
	sd_bus_message *call = NULL;
	sd_bus_message *reply = NULL;
	sd_bus_error error = SD_BUS_ERROR_NULL;
	int result = sd_bus_message_new_method_call(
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
	PROPERTY(property_s(call, "Description", description));
	PROPERTY(property_s(call, "Type", "exec"));
	PROPERTY(property_s(call, "ExitType", "cgroup"));
	PROPERTY(property_s(call, "CollectMode", "inactive-or-failed"));
	PROPERTY(property_s(call, "Slice", "system.slice"));
	/* Only the private physical owner runs as root. It admits no authored
	 * control or SDK execution; all three workers drop into issued namespaces.
	 * Every issued group stays below this unit, including owner-loss cleanup. */
	PROPERTY(property_s(call, "User", "0"));
	PROPERTY(property_s(call, "Group", "0"));
	PROPERTY(property_b(call, "Delegate", 1));
	PROPERTY(property_s(call, "DelegateSubgroup", "owner"));
	PROPERTY(string_array_property(call, "SupplementaryGroups", NULL, 0));
	/* Stop is graceful: SIGTERM reaches only the root owner, which forwards
	 * it to authored control, cancels lanes and drains every issued group
	 * itself. A second SIGTERM to the owner aborts without the graceful path. */
	PROPERTY(property_s(call, "KillMode", "mixed"));
	/* Stop is bounded. A worker blocked in the kernel (NFS, FUSE, a stuck
	 * ioctl) keeps the owner draining forever. One timeout after the stop
	 * request systemd SIGKILLs the owner tree; after two more it fails the
	 * unit with only the stuck tasks left (measured on systemd 261). The
	 * identity and intake leases are flocks held by the owner tree, so they
	 * end with it. The unit stays loaded, and its name unusable, until the
	 * stuck tasks exit; every absence check refuses meanwhile. */
	PROPERTY(property_t(call, "TimeoutStopUSec", UINT64_C(60000000)));
	PROPERTY(property_b(call, "SendSIGKILL", 1));
	PROPERTY(property_u(call, "UMask", 0027));
	PROPERTY(property_b(call, "NoNewPrivileges", 1));
	const uint64_t owner_caps =
		(UINT64_C(1) << CAP_CHOWN) | (UINT64_C(1) << CAP_DAC_OVERRIDE) |
		(UINT64_C(1) << CAP_DAC_READ_SEARCH) | (UINT64_C(1) << CAP_FOWNER) |
		(UINT64_C(1) << CAP_FSETID) | (UINT64_C(1) << CAP_KILL) |
		(UINT64_C(1) << CAP_SETGID) | (UINT64_C(1) << CAP_SETUID) |
		(UINT64_C(1) << CAP_SETPCAP) | (UINT64_C(1) << CAP_SETFCAP) |
		(UINT64_C(1) << CAP_SYS_ADMIN) |
		(UINT64_C(1) << CAP_SYS_CHROOT) | (UINT64_C(1) << CAP_SYS_RESOURCE);
	PROPERTY(property_t(call, "CapabilityBoundingSet", owner_caps));
	/* NNP must not lose bootstrap capabilities across Node/native exec.
	 * The native worker clears all five sets before executing authored code. */
	PROPERTY(property_t(call, "AmbientCapabilities", owner_caps));
	PROPERTY(property_b(call, "ProtectClock", 1));
	PROPERTY(property_b(call, "ProtectHostname", 1));
	PROPERTY(property_b(call, "LockPersonality", 1));
	/* Whole-run ceiling above the default per-group budgets: four 4 GiB /
	 * 512-task lanes plus control, owner and inference. */
	PROPERTY(property_t(call, "TasksMax", UINT64_C(4096)));
	PROPERTY(property_t(call, "MemoryMax", UINT64_C(34359738368)));
	PROPERTY(property_t(call, "MemorySwapMax", 0));
	PROPERTY(property_t(call, "MemoryZSwapMax", 0));
	PROPERTY(property_t(
		call, "CPUQuotaPerSecUSec", UINT64_C(8000000)));
	PROPERTY(string_array_property(
		call, "Environment", environment,
		sizeof(environment) / sizeof(environment[0])));
	PROPERTY(property_s(call, "WorkingDirectory", "/"));
	PROPERTY(property_s(call, "StandardOutput", "journal"));
	PROPERTY(property_s(call, "StandardError", "journal"));
	PROPERTY(exec_start(call, argv[3], argv[4], argv[2]));
	PROPERTY(sd_bus_message_close_container(call));
	PROPERTY(sd_bus_message_append(call, "a(sa(sv))", 0));
#undef PROPERTY
	result = sd_bus_call(
		bus, call, UINT64_C(10000000), &error, &reply);
	if (result < 0 && error.message != NULL)
		(void)dprintf(STDERR_FILENO, "%s\n", error.message);
finish:
	if (result >= 0) {
		const char *job = NULL;
		result = sd_bus_message_read(reply, "o", &job);
		if (result >= 0)
			(void)printf(
				"submitted-v1 %s %s\n", unit, job);
	}
	sd_bus_error_free(&error);
	sd_bus_message_unref(reply);
	sd_bus_message_unref(call);
	return result;
}
#endif

static uint64_t monotonic_ms(void)
{
	struct timespec value;
	if (clock_gettime(CLOCK_MONOTONIC, &value) < 0)
		return 0;
	return (uint64_t)value.tv_sec * UINT64_C(1000) +
	       (uint64_t)value.tv_nsec / UINT64_C(1000000);
}

static bool inactive(const struct unit_state *state)
{
	return !state->found ||
	       (strcmp(state->active_state, "active") != 0 &&
		strcmp(state->active_state, "activating") != 0 &&
		strcmp(state->active_state, "reloading") != 0 &&
		strcmp(state->active_state, "deactivating") != 0);
}

static int wake_waiter(
	sd_bus_message *message, void *userdata, sd_bus_error *error)
{
	(void)message;
	(void)userdata;
	(void)error;
	return 0;
}

static int wait_state(
	sd_bus *bus, const char *unit, const char *condition,
	uint64_t timeout_ms)
{
	sd_bus_slot *properties = NULL;
	sd_bus_slot *removed = NULL;
	int result = sd_bus_add_match(
		bus, &properties,
		"type='signal',"
		"sender='org.freedesktop.systemd1',"
		"interface='org.freedesktop.DBus.Properties',"
		"member='PropertiesChanged'",
		wake_waiter, NULL);
	if (result < 0)
		goto finish;
	result = sd_bus_add_match(
		bus, &removed,
		"type='signal',"
		"sender='org.freedesktop.systemd1',"
		"interface='org.freedesktop.systemd1.Manager',"
		"member='UnitRemoved'",
		wake_waiter, NULL);
	if (result < 0)
		goto finish;
	const uint64_t started = monotonic_ms();
	if (started == 0) {
		result = -EIO;
		goto finish;
	}
	for (;;) {
		struct unit_state state;
		result = read_state(bus, unit, &state);
		if (result < 0)
			goto finish;
		const bool satisfied =
			(strcmp(condition, "inactive") == 0 &&
			 inactive(&state)) ||
			(strcmp(condition, "absent") == 0 &&
			 !state.found) ||
			(strcmp(condition, "started") == 0 &&
			 state.found &&
			 (state.main_pid != 0 || inactive(&state))) ||
			(strcmp(condition, "terminal") == 0 &&
			 inactive(&state)) ||
			(strcmp(condition, "frozen") == 0 &&
			 state.found &&
			 strcmp(state.freezer_state, "frozen") == 0);
		if (satisfied) {
			result = print_state(unit, &state) == 0 ? 0 : -EIO;
			goto finish;
		}
		const uint64_t now = monotonic_ms();
		if (now == 0 || now - started >= timeout_ms) {
			result = -ETIMEDOUT;
			goto finish;
		}
		const uint64_t remaining = timeout_ms - (now - started);
		bool processed = false;
		do {
			result = sd_bus_process(bus, NULL);
			if (result > 0)
				processed = true;
		} while (result > 0);
		if (result < 0)
			goto finish;
		if (processed)
			continue;
		result = sd_bus_wait(
			bus, remaining * UINT64_C(1000));
		if (result < 0)
			goto finish;
	}
finish:
	sd_bus_slot_unref(removed);
	sd_bus_slot_unref(properties);
	return result;
}

int main(int argc, char **argv)
{
	if (argc < 2)
		return 2;
#ifdef WORKFLOW_USER_MANAGER
	if (geteuid() != STORAGE_UID || getegid() != STORAGE_UID ||
	    drop_capabilities() != 0)
		return 2;
	sd_bus *bus = NULL;
	int result = sd_bus_open_user(&bus);
	if (result < 0)
		goto finish;
	if (argc == 2 && strcmp(argv[1], "manager-state") == 0) {
		result = print_manager_state(bus);
		goto finish;
	}
	if (argc == 3 && strcmp(argv[1], "inspect") == 0 &&
	    workflow_user_unit(argv[2])) {
		struct unit_state state;
		result = read_state(bus, argv[2], &state);
		if (result >= 0)
			result = print_state(argv[2], &state);
		goto finish;
	}
	if (argc == 5 && strcmp(argv[1], "wait") == 0 &&
	    workflow_user_unit(argv[2]) &&
	    (strcmp(argv[3], "started") == 0 ||
	     strcmp(argv[3], "terminal") == 0 ||
	     strcmp(argv[3], "inactive") == 0 ||
	     strcmp(argv[3], "absent") == 0)) {
		uint64_t timeout_ms = 0;
		if (!parse_u64(
			    argv[4], 1, MAXIMUM_WAIT_MS, &timeout_ms))
			result = -EINVAL;
		else
			result = wait_state(
				bus, argv[2], argv[3], timeout_ms);
		goto finish;
	}
	if (argc == 3 && workflow_user_unit(argv[2]) &&
	    (strcmp(argv[1], "kill-term") == 0 ||
	     strcmp(argv[1], "kill-kill") == 0 ||
	     strcmp(argv[1], "stop") == 0 ||
	     strcmp(argv[1], "reset-failed") == 0)) {
		result = control_unit(bus, argv[1], argv[2]);
		goto finish;
	}
	result = -EINVAL;
finish:
	sd_bus_unref(bus);
	if (result < 0) {
		(void)dprintf(
			STDERR_FILENO,
			"workflow user systemd manager: %s\n",
			strerror(-result));
		return result == -ETIMEDOUT ? 3 : 1;
	}
	return 0;
#else
	const uid_t caller = geteuid();
	const bool launch =
		strcmp(argv[1], "launch-private") == 0;
	const bool inspect =
		strcmp(argv[1], "inspect") == 0 ||
		strcmp(argv[1], "wait") == 0;
	if ((!inspect && caller != 0) ||
	    (inspect && caller != 0 && caller != STORAGE_UID))
		return 2;
	if (drop_capabilities() != 0)
		return 1;
	sd_bus *bus = NULL;
	int result = sd_bus_open_system(&bus);
	if (result < 0)
		goto finish;
	if (launch) {
		result = launch_private(bus, argc, argv);
		goto finish;
	}
	if (argc == 3 && strcmp(argv[1], "inspect") == 0 &&
	    proposal_system_unit(argv[2], true)) {
		struct unit_state state;
		result = read_state(bus, argv[2], &state);
		if (result >= 0)
			result = print_state(argv[2], &state);
		goto finish;
	}
	if (argc == 5 && strcmp(argv[1], "wait") == 0 &&
	    proposal_system_unit(argv[2], true) &&
	    (strcmp(argv[3], "inactive") == 0 ||
	     strcmp(argv[3], "absent") == 0 ||
	     strcmp(argv[3], "frozen") == 0)) {
		uint64_t timeout_ms = 0;
		if (!parse_u64(
			    argv[4], 1, MAXIMUM_WAIT_MS, &timeout_ms))
			result = -EINVAL;
		else
			result = wait_state(
				bus, argv[2], argv[3], timeout_ms);
		goto finish;
	}
	if (argc == 3 && proposal_system_unit(argv[2], true))
		result = control_unit(bus, argv[1], argv[2]);
	else
		result = -EINVAL;
finish:
	sd_bus_unref(bus);
	if (result < 0) {
		(void)dprintf(
			STDERR_FILENO,
			"workflow systemd manager: %s\n",
			strerror(-result));
		return result == -ETIMEDOUT ? 3 : 1;
	}
	return 0;
#endif
}
