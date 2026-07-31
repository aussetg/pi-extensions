#define _GNU_SOURCE

#include "workflow-btrfs-broker-common.h"

#define SOURCE_FD 3
#define TARGET_FD 4
#define OUTPUT_FD 5
#define SEND_PROTOCOL_VERSION 1U
#define SEND_FLAGS (BTRFS_SEND_FLAG_NO_FILE_DATA | BTRFS_SEND_FLAG_VERSION)
#define MINIMUM_STREAM_BYTES (64ULL * 1024ULL)
#define MAXIMUM_STREAM_BYTES (1024ULL * 1024ULL * 1024ULL)
#define MINIMUM_DEADLINE_MS 100ULL
#define MAXIMUM_DEADLINE_MS 300000ULL

static int validate_output(uint64_t expected_device,
			   uint64_t expected_inode)
{
	struct stat status;
	if (fstat(OUTPUT_FD, &status) < 0)
		return errno;
	if (!S_ISREG(status.st_mode) || status.st_nlink != 1 ||
	    (status.st_mode & 0077) != 0 || status.st_size != 0 ||
	    (uint64_t)status.st_dev != expected_device ||
	    (uint64_t)status.st_ino != expected_inode)
		return ESTALE;
	const int flags = fcntl(OUTPUT_FD, F_GETFL);
	if (flags < 0)
		return errno;
	if ((flags & O_ACCMODE) == O_RDONLY || (flags & O_APPEND))
		return EINVAL;
	const off_t offset = lseek(OUTPUT_FD, 0, SEEK_CUR);
	if (offset < 0)
		return errno;
	return offset == 0 ? 0 : EINVAL;
}

static int limit_output(uint64_t maximum_stream_bytes)
{
	struct rlimit limit = {
		.rlim_cur = (rlim_t)maximum_stream_bytes,
		.rlim_max = (rlim_t)maximum_stream_bytes,
	};
	if ((uint64_t)limit.rlim_cur != maximum_stream_bytes)
		return EOVERFLOW;
	struct sigaction action = {0};
	action.sa_handler = SIG_IGN;
	if (sigemptyset(&action.sa_mask) < 0)
		return errno;
	if (sigaction(SIGXFSZ, &action, NULL) < 0)
		return errno;
	if (setrlimit(RLIMIT_FSIZE, &limit) < 0)
		return errno;
	return 0;
}

int main(int argc, char **argv)
{
	const char *operation = "send-no-data";
	if (argc != 12 || strcmp(argv[1], operation) != 0 ||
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
	uint64_t output_device;
	uint64_t output_inode;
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
	    !broker_parse_u64(argv[10], 1, UINT64_MAX, &output_device) ||
	    !broker_parse_u64(argv[11], 1, UINT64_MAX, &output_inode) ||
	    memcmp(source_uuid, target_uuid, BTRFS_UUID_SIZE) == 0) {
		broker_print_error(operation, EINVAL);
		return 1;
	}

	int error = broker_harden(6);
	if (error) {
		broker_print_error(operation, error);
		return 1;
	}
	error = validate_output(output_device, output_inode);
	if (!error)
		error = limit_output(maximum_stream_bytes);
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
	if (ioctl(TARGET_FD, BTRFS_IOC_SEND, &arguments) < 0)
		error = errno;
	if (broker_deadline_expired)
		error = ETIMEDOUT;
	if (!error && fdatasync(OUTPUT_FD) < 0)
		error = errno;
	const int timer_error = broker_stop_deadline();
	if (!error && timer_error)
		error = timer_error;
	if (error) {
		broker_print_error(operation, error);
		return 1;
	}

	struct stat output;
	if (fstat(OUTPUT_FD, &output) < 0) {
		broker_print_error(operation, errno);
		return 1;
	}
	if (output.st_size < 0 ||
	    (uint64_t)output.st_size > maximum_stream_bytes) {
		broker_print_error(operation, EFBIG);
		return 1;
	}
	(void)dprintf(
		STDOUT_FILENO,
		"{\"ok\":true,\"operation\":\"send-no-data\","
		"\"flags\":%" PRIu64 ",\"protocolVersion\":%u,"
		"\"bytes\":\"%" PRIu64 "\","
		"\"sourceRootId\":\"%" PRIu64 "\","
		"\"targetRootId\":\"%" PRIu64 "\"}\n",
		(uint64_t)SEND_FLAGS, SEND_PROTOCOL_VERSION,
		(uint64_t)output.st_size,
		(uint64_t)source.subvolume.treeid,
		(uint64_t)target.subvolume.treeid);
	return 0;
}
