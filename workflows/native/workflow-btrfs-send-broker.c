#define _GNU_SOURCE

#include "workflow-btrfs-broker-common.h"
#include <time.h>

#define SOURCE_FD 3
#define TARGET_FD 4
#define OUTPUT_FD 5
#define SEND_PROTOCOL_VERSION 1U
#define SEND_FLAGS (BTRFS_SEND_FLAG_NO_FILE_DATA | BTRFS_SEND_FLAG_VERSION)
#define MINIMUM_STREAM_BYTES (64ULL * 1024ULL)
#define MAXIMUM_STREAM_BYTES (1024ULL * 1024ULL * 1024ULL)
#define MINIMUM_DEADLINE_MS 100ULL
#define MAXIMUM_DEADLINE_MS 300000ULL
#define MINIMUM_PIPE_BYTES 4096ULL
#define MAXIMUM_PIPE_BYTES (1024ULL * 1024ULL)

static int validate_output(uint64_t expected_capacity,
			   uint64_t *device,
			   uint64_t *inode)
{
	struct stat status;
	if (fstat(OUTPUT_FD, &status) < 0)
		return errno;
	if (!S_ISFIFO(status.st_mode) || status.st_nlink != 1 ||
	    status.st_uid != 1000 || status.st_gid != 1000 ||
	    (status.st_mode & 0777) != 0600)
		return ESTALE;
	const int flags = fcntl(OUTPUT_FD, F_GETFL);
	if (flags < 0)
		return errno;
	if ((flags & O_ACCMODE) != O_WRONLY ||
	    !(flags & O_NONBLOCK) || (flags & O_APPEND))
		return EINVAL;
	const int capacity = fcntl(OUTPUT_FD, F_GETPIPE_SZ);
	if (capacity < 0)
		return errno;
	if ((uint64_t)capacity != expected_capacity)
		return ESTALE;
	*device = (uint64_t)status.st_dev;
	*inode = (uint64_t)status.st_ino;
	return 0;
}

static uint64_t monotonic_nanoseconds(void)
{
	struct timespec value;
	if (clock_gettime(CLOCK_MONOTONIC, &value) < 0)
		return 0;
	return (uint64_t)value.tv_sec * UINT64_C(1000000000) +
	       (uint64_t)value.tv_nsec;
}

static void print_result(bool ok, int error, uint64_t duration,
			 uint64_t maximum_stream_bytes,
			 uint64_t pipe_capacity,
			 uint64_t pipe_device,
			 uint64_t pipe_inode,
			 const struct broker_subvolume *source,
			 const struct broker_subvolume *target)
{
	(void)dprintf(
		STDOUT_FILENO,
		"{\"ok\":%s,\"operation\":\"send-no-data-pipe\","
		"\"errno\":%d,\"flags\":%" PRIu64 ","
		"\"protocolVersion\":%u,\"durationNanoseconds\":\"%" PRIu64
		"\",\"maximumStreamBytes\":\"%" PRIu64
		"\",\"pipeCapacity\":\"%" PRIu64
		"\",\"pipeDevice\":\"%" PRIu64
		"\",\"pipeInode\":\"%" PRIu64
		"\",\"sourceRootId\":\"%" PRIu64
		"\",\"targetRootId\":\"%" PRIu64 "\"}\n",
		ok ? "true" : "false", error,
		(uint64_t)SEND_FLAGS, SEND_PROTOCOL_VERSION,
		duration, maximum_stream_bytes, pipe_capacity,
		pipe_device, pipe_inode,
		(uint64_t)source->subvolume.treeid,
		(uint64_t)target->subvolume.treeid);
}

int main(int argc, char **argv)
{
	const char *operation = "send-no-data-pipe";
	if (argc != 11 || strcmp(argv[1], operation) != 0 ||
	    fcntl(SOURCE_FD, F_GETFD) < 0 ||
	    fcntl(TARGET_FD, F_GETFD) < 0 ||
	    fcntl(OUTPUT_FD, F_GETFD) < 0) {
		broker_print_error(operation, EINVAL);
		return 1;
	}

	uint8_t filesystem_uuid[BTRFS_FSID_SIZE];
	uint8_t metadata_uuid[BTRFS_FSID_SIZE];
	uint8_t source_uuid[BTRFS_UUID_SIZE];
	uint8_t source_parent_uuid[BTRFS_UUID_SIZE];
	uint8_t target_uuid[BTRFS_UUID_SIZE];
	uint8_t target_parent_uuid[BTRFS_UUID_SIZE];
	uint64_t maximum_stream_bytes;
	uint64_t deadline_ms;
	uint64_t pipe_capacity;
	if (!broker_parse_uuid(argv[2], filesystem_uuid) ||
	    !broker_parse_uuid(argv[3], metadata_uuid) ||
	    !broker_parse_uuid(argv[4], source_uuid) ||
	    !broker_parse_uuid(argv[5], source_parent_uuid) ||
	    !broker_parse_uuid(argv[6], target_uuid) ||
	    !broker_parse_uuid(argv[7], target_parent_uuid) ||
	    !broker_parse_u64(argv[8], MINIMUM_STREAM_BYTES,
			      MAXIMUM_STREAM_BYTES, &maximum_stream_bytes) ||
	    !broker_parse_u64(argv[9], MINIMUM_DEADLINE_MS,
			      MAXIMUM_DEADLINE_MS, &deadline_ms) ||
	    !broker_parse_u64(argv[10], MINIMUM_PIPE_BYTES,
			      MAXIMUM_PIPE_BYTES, &pipe_capacity) ||
	    memcmp(source_uuid, target_uuid, BTRFS_UUID_SIZE) == 0) {
		broker_print_error(operation, EINVAL);
		return 1;
	}

	int error = broker_harden(6);
	if (error) {
		broker_print_error(operation, error);
		return 1;
	}
	struct sigaction pipe_action = {0};
	pipe_action.sa_handler = SIG_IGN;
	if (sigemptyset(&pipe_action.sa_mask) < 0 ||
	    sigaction(SIGPIPE, &pipe_action, NULL) < 0) {
		broker_print_error(operation, errno);
		return 1;
	}
	uint64_t pipe_device = 0;
	uint64_t pipe_inode = 0;
	error = validate_output(
		pipe_capacity, &pipe_device, &pipe_inode);
	if (error) {
		broker_print_error(operation, error);
		return 1;
	}

	struct broker_subvolume source;
	struct broker_subvolume target;
	error = broker_inspect_subvolume(SOURCE_FD, &source);
	if (!error)
		error = broker_inspect_subvolume(TARGET_FD, &target);
	if (error ||
	    !broker_subvolume_matches(&source, filesystem_uuid, metadata_uuid,
				      source_uuid, source_parent_uuid, true) ||
	    !broker_subvolume_matches(&target, filesystem_uuid, metadata_uuid,
				      target_uuid, target_parent_uuid, true)) {
		broker_print_error(operation, error ? error : ESTALE);
		return 1;
	}

	error = broker_start_deadline(deadline_ms);
	if (error) {
		broker_print_error(operation, error);
		return 1;
	}
	struct btrfs_ioctl_send_args arguments = {0};
	arguments.send_fd = OUTPUT_FD;
	arguments.clone_sources_count = 0;
	arguments.clone_sources = 0;
	arguments.parent_root = source.subvolume.treeid;
	arguments.flags = SEND_FLAGS;
	arguments.version = SEND_PROTOCOL_VERSION;
	const uint64_t started = monotonic_nanoseconds();
	if (ioctl(TARGET_FD, BTRFS_IOC_SEND, &arguments) < 0)
		error = errno;
	const uint64_t completed = monotonic_nanoseconds();
	if (broker_deadline_expired)
		error = ETIMEDOUT;
	const int timer_error = broker_stop_deadline();
	if (!error && timer_error)
		error = timer_error;
	const uint64_t duration =
		completed >= started ? completed - started : 0;
	print_result(
		error == 0, error, duration, maximum_stream_bytes,
		pipe_capacity, pipe_device, pipe_inode, &source, &target);
	return error ? 1 : 0;
}
