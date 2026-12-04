#define _GNU_SOURCE

#include <errno.h>
#include <dirent.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/btrfs.h>
#include <linux/fs.h>
#include <linux/limits.h>
#include <linux/openat2.h>
#include <linux/stat.h>
#include <linux/xattr.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#include "workflow-storage-policy.h"

#define SOURCE_FD 3
#define PARENT_FD 4
#define MAX_STATE_FILE_BYTES WORKFLOW_INVENTORY_MAXIMUM_FILE_BYTES
#define MAX_STATE_PATH_BYTES 4096
#define MAX_STATE_COMPONENT_BYTES 255
#define MAX_STATE_SYMLINK_BYTES 4096
#define MAX_STATE_XATTRS 64
#define MAX_STATE_XATTR_BYTES (256 * 1024)
#define MAX_BOOTSTRAP_ENTRIES WORKFLOW_INVENTORY_MAXIMUM_ENTRIES
#define MAX_BOOTSTRAP_DEPTH WORKFLOW_INVENTORY_MAXIMUM_DEPTH
#define MAX_BOOTSTRAP_AGGREGATE_BYTES WORKFLOW_INVENTORY_MAXIMUM_AGGREGATE_BYTES
#define MAX_EXCLUSION_BYTES (16 * 1024 * 1024)
#define MAX_BOOTSTRAP_GIT_POINTER_BYTES (8 * 1024)
#define WORKFLOW_STORE_NAME ".pi-workflow-store"

/* Root-private clean import: every new inode belongs to the one storage
 * identity. A source entry is admitted when that identity could read it
 * (and traverse it, for a directory) under plain DAC without supplementary
 * groups. Its owner, link count and set-ID bits are never inherited: a
 * hardlinked or root-owned source becomes one fresh storage-owned inode.
 * No source inode is changed; ordinary bootstrap keeps its existing policy. */
static bool storage_bootstrap;
static uid_t bootstrap_uid(void) { return storage_bootstrap ? 1000 : geteuid(); }
static gid_t bootstrap_gid(void) { return storage_bootstrap ? 1000 : getegid(); }
static bool storage_readable(const struct statx *s)
{
	if (S_ISLNK(s->stx_mode))
		return true;
	const unsigned int shift = s->stx_uid == 1000 ? 6
		: s->stx_gid == 1000 ? 3 : 0;
	const unsigned int need = S_ISDIR(s->stx_mode) ? 05U : 04U;
	return ((s->stx_mode >> shift) & need) == need;
}

/* Copied mode: permission bits only, and always owner-readable so the
 * storage identity keeps the access that admitted the source. */
static mode_t bootstrap_mode(const struct statx *s)
{
	const mode_t mode = s->stx_mode & 0777U;
	return S_ISDIR(s->stx_mode) ? mode | 0500U
	     : S_ISREG(s->stx_mode) ? mode | 0400U : mode;
}

/* Exact semantic paths, strictly sorted, never imported or walked. The
 * caller names them on stdin; the count in argv says how many to expect. */
static char *exclusion_bytes;
static char **exclusion_paths;
static size_t exclusion_count;

static bool valid_semantic_path(const char *path);

static int read_exclusions(const char *count_argument)
{
	char *end = NULL;
	errno = 0;
	const unsigned long long expected =
		strtoull(count_argument, &end, 10);
	if (errno || !end || *end || end == count_argument ||
	    (count_argument[0] == '0' && count_argument[1]) ||
	    expected > MAX_BOOTSTRAP_ENTRIES)
		return EINVAL;
	if (expected == 0)
		return 0;
	size_t length = 0, capacity = 64 * 1024;
	char *bytes = malloc(capacity);
	if (!bytes)
		return ENOMEM;
	for (;;) {
		if (length == capacity) {
			if (capacity >= MAX_EXCLUSION_BYTES) {
				free(bytes);
				return E2BIG;
			}
			char *grown = realloc(bytes, capacity * 2);
			if (!grown) {
				free(bytes);
				return ENOMEM;
			}
			bytes = grown;
			capacity *= 2;
		}
		const ssize_t amount = read(
			STDIN_FILENO, bytes + length, capacity - length);
		if (amount < 0 && errno == EINTR)
			continue;
		if (amount < 0) {
			const int error = errno;
			free(bytes);
			return error;
		}
		if (amount == 0)
			break;
		length += (size_t)amount;
	}
	char **paths = calloc((size_t)expected, sizeof(*paths));
	if (!paths) {
		free(bytes);
		return ENOMEM;
	}
	size_t count = 0;
	int error = length && bytes[length - 1] == '\0' ? 0 : EINVAL;
	for (size_t at = 0; !error && at < length;) {
		char *path = bytes + at;
		if (count == expected || !valid_semantic_path(path) ||
		    (count && strcmp(paths[count - 1], path) >= 0))
			error = EINVAL;
		else
			paths[count++] = path;
		at += strlen(path) + 1;
	}
	if (!error && count != expected)
		error = EINVAL;
	if (error) {
		free(paths);
		free(bytes);
		return error;
	}
	exclusion_bytes = bytes;
	exclusion_paths = paths;
	exclusion_count = count;
	return 0;
}

static int compare_exclusion(const void *key, const void *entry)
{
	return strcmp(key, *(char *const *)entry);
}

static bool excluded(const char *path)
{
	return exclusion_count &&
	       bsearch(path, exclusion_paths, exclusion_count,
		       sizeof(*exclusion_paths), compare_exclusion);
}

enum path_state_kind {
	PATH_STATE_ABSENT,
	PATH_STATE_FILE,
	PATH_STATE_DIRECTORY,
	PATH_STATE_SYMLINK,
	PATH_STATE_UNSUPPORTED,
};

struct inspected_subvolume {
	uint8_t filesystem_uuid[BTRFS_FSID_SIZE];
	uint8_t metadata_uuid[BTRFS_FSID_SIZE];
	struct btrfs_ioctl_get_subvol_info_args subvolume;
	uint64_t subvolume_flags;
};

struct sha256_context {
	uint32_t state[8];
	uint64_t bytes;
	uint8_t block[64];
	size_t used;
};

struct state_xattr {
	char *name;
	size_t name_length;
	uint8_t *value;
	size_t value_length;
};

struct state_xattrs {
	struct state_xattr values[MAX_STATE_XATTRS];
	size_t count;
	size_t aggregate_bytes;
};

struct file_properties {
	unsigned long inode_flags;
	struct fsxattr fsx;
};

struct inspected_path_state {
	enum path_state_kind kind;
	struct statx status;
	struct state_xattrs xattrs;
	bool has_file_properties;
	struct file_properties file_properties;
	bool sparse;
	uint8_t content_sha256[32];
	uint8_t *symlink_target;
	size_t symlink_target_length;
	const char *unsupported_type;
};

enum bootstrap_git_kind {
	BOOTSTRAP_GIT_ABSENT,
	BOOTSTRAP_GIT_DIRECTORY,
	BOOTSTRAP_GIT_FILE,
};

struct bootstrap_git_state {
	enum bootstrap_git_kind kind;
	struct statx status;
	uint8_t bytes[MAX_BOOTSTRAP_GIT_POINTER_BYTES];
	size_t length;
	uint8_t digest[32];
};

struct bootstrap_manifest {
	struct sha256_context hash;
	uint64_t entries;
	uint64_t directories;
	uint64_t files;
	uint64_t symlinks;
	uint64_t bytes;
	uint64_t excluded;
};

static void print_error(const char *operation, int error)
{
	printf("{\"ok\":false,\"operation\":\"%s\",\"errno\":%d}\n",
	       operation, error > 0 ? error : EIO);
}

static uint32_t rotate_right(uint32_t value, unsigned int count)
{
	return (value >> count) | (value << (32U - count));
}

static void sha256_transform(struct sha256_context *context,
			     const uint8_t block[64])
{
	static const uint32_t constants[64] = {
		0x428a2f98U, 0x71374491U, 0xb5c0fbcfU, 0xe9b5dba5U,
		0x3956c25bU, 0x59f111f1U, 0x923f82a4U, 0xab1c5ed5U,
		0xd807aa98U, 0x12835b01U, 0x243185beU, 0x550c7dc3U,
		0x72be5d74U, 0x80deb1feU, 0x9bdc06a7U, 0xc19bf174U,
		0xe49b69c1U, 0xefbe4786U, 0x0fc19dc6U, 0x240ca1ccU,
		0x2de92c6fU, 0x4a7484aaU, 0x5cb0a9dcU, 0x76f988daU,
		0x983e5152U, 0xa831c66dU, 0xb00327c8U, 0xbf597fc7U,
		0xc6e00bf3U, 0xd5a79147U, 0x06ca6351U, 0x14292967U,
		0x27b70a85U, 0x2e1b2138U, 0x4d2c6dfcU, 0x53380d13U,
		0x650a7354U, 0x766a0abbU, 0x81c2c92eU, 0x92722c85U,
		0xa2bfe8a1U, 0xa81a664bU, 0xc24b8b70U, 0xc76c51a3U,
		0xd192e819U, 0xd6990624U, 0xf40e3585U, 0x106aa070U,
		0x19a4c116U, 0x1e376c08U, 0x2748774cU, 0x34b0bcb5U,
		0x391c0cb3U, 0x4ed8aa4aU, 0x5b9cca4fU, 0x682e6ff3U,
		0x748f82eeU, 0x78a5636fU, 0x84c87814U, 0x8cc70208U,
		0x90befffaU, 0xa4506cebU, 0xbef9a3f7U, 0xc67178f2U,
	};
	uint32_t words[64];

	for (size_t index = 0; index < 16; index++) {
		const size_t offset = index * 4;
		words[index] = ((uint32_t)block[offset] << 24) |
			       ((uint32_t)block[offset + 1] << 16) |
			       ((uint32_t)block[offset + 2] << 8) |
			       (uint32_t)block[offset + 3];
	}
	for (size_t index = 16; index < 64; index++) {
		const uint32_t left = words[index - 15];
		const uint32_t right = words[index - 2];
		const uint32_t small_zero =
			rotate_right(left, 7) ^ rotate_right(left, 18) ^
			(left >> 3);
		const uint32_t small_one =
			rotate_right(right, 17) ^ rotate_right(right, 19) ^
			(right >> 10);
		words[index] = words[index - 16] + small_zero +
			       words[index - 7] + small_one;
	}

	uint32_t a = context->state[0];
	uint32_t b = context->state[1];
	uint32_t c = context->state[2];
	uint32_t d = context->state[3];
	uint32_t e = context->state[4];
	uint32_t f = context->state[5];
	uint32_t g = context->state[6];
	uint32_t h = context->state[7];
	for (size_t index = 0; index < 64; index++) {
		const uint32_t big_one =
			rotate_right(e, 6) ^ rotate_right(e, 11) ^
			rotate_right(e, 25);
		const uint32_t choose = (e & f) ^ (~e & g);
		const uint32_t temporary_one =
			h + big_one + choose + constants[index] + words[index];
		const uint32_t big_zero =
			rotate_right(a, 2) ^ rotate_right(a, 13) ^
			rotate_right(a, 22);
		const uint32_t majority = (a & b) ^ (a & c) ^ (b & c);
		const uint32_t temporary_two = big_zero + majority;
		h = g;
		g = f;
		f = e;
		e = d + temporary_one;
		d = c;
		c = b;
		b = a;
		a = temporary_one + temporary_two;
	}
	context->state[0] += a;
	context->state[1] += b;
	context->state[2] += c;
	context->state[3] += d;
	context->state[4] += e;
	context->state[5] += f;
	context->state[6] += g;
	context->state[7] += h;
}

static void sha256_init(struct sha256_context *context)
{
	*context = (struct sha256_context){
		.state = {
			0x6a09e667U, 0xbb67ae85U, 0x3c6ef372U,
			0xa54ff53aU, 0x510e527fU, 0x9b05688cU,
			0x1f83d9abU, 0x5be0cd19U,
		},
	};
}

static void sha256_update(struct sha256_context *context,
			  const uint8_t *input, size_t length)
{
	context->bytes += (uint64_t)length;
	while (length > 0) {
		const size_t available = sizeof(context->block) - context->used;
		const size_t take = length < available ? length : available;
		memcpy(context->block + context->used, input, take);
		context->used += take;
		input += take;
		length -= take;
		if (context->used == sizeof(context->block)) {
			sha256_transform(context, context->block);
			context->used = 0;
		}
	}
}

static void sha256_final(struct sha256_context *context, uint8_t output[32])
{
	const uint64_t bits = context->bytes * 8;
	context->block[context->used++] = 0x80;
	if (context->used > 56) {
		memset(context->block + context->used, 0,
		       sizeof(context->block) - context->used);
		sha256_transform(context, context->block);
		context->used = 0;
	}
	memset(context->block + context->used, 0, 56 - context->used);
	for (size_t index = 0; index < 8; index++)
		context->block[63 - index] =
			(uint8_t)(bits >> (unsigned int)(index * 8));
	sha256_transform(context, context->block);

	for (size_t index = 0; index < 8; index++) {
		output[index * 4] = (uint8_t)(context->state[index] >> 24);
		output[index * 4 + 1] =
			(uint8_t)(context->state[index] >> 16);
		output[index * 4 + 2] =
			(uint8_t)(context->state[index] >> 8);
		output[index * 4 + 3] =
			(uint8_t)context->state[index];
	}
}

static void format_uuid(const uint8_t input[BTRFS_UUID_SIZE], char output[37])
{
	static const char hex[] = "0123456789abcdef";
	static const uint8_t groups[] = {4, 2, 2, 2, 6};
	size_t input_at = 0;
	size_t output_at = 0;

	for (size_t group = 0; group < sizeof(groups); group++) {
		if (group)
			output[output_at++] = '-';
		for (uint8_t byte = 0; byte < groups[group]; byte++) {
			const uint8_t value = input[input_at++];
			output[output_at++] = hex[value >> 4];
			output[output_at++] = hex[value & 0x0f];
		}
	}
	output[output_at] = '\0';
}

static int hex_nibble(char value)
{
	if (value >= '0' && value <= '9')
		return value - '0';
	if (value >= 'a' && value <= 'f')
		return value - 'a' + 10;
	return -1;
}

static bool parse_uuid(const char *input, uint8_t output[BTRFS_UUID_SIZE])
{
	if (strlen(input) != 36)
		return false;

	size_t input_at = 0;
	size_t output_at = 0;
	while (input_at < 36) {
		if (input_at == 8 || input_at == 13 || input_at == 18 ||
		    input_at == 23) {
			if (input[input_at++] != '-')
				return false;
			continue;
		}
		const int high = hex_nibble(input[input_at++]);
		const int low = hex_nibble(input[input_at++]);
		if (high < 0 || low < 0 || output_at >= BTRFS_UUID_SIZE)
			return false;
		output[output_at++] = (uint8_t)((high << 4) | low);
	}
	return output_at == BTRFS_UUID_SIZE;
}

static bool uuid_is_zero(const uint8_t value[BTRFS_UUID_SIZE])
{
	static const uint8_t zero[BTRFS_UUID_SIZE];
	return memcmp(value, zero, sizeof(zero)) == 0;
}

static int inspect_filesystem(int fd,
			      uint8_t filesystem_uuid[BTRFS_FSID_SIZE],
			      uint8_t metadata_uuid[BTRFS_FSID_SIZE])
{
	struct btrfs_ioctl_fs_info_args filesystem = {0};
	filesystem.flags = BTRFS_FS_INFO_FLAG_METADATA_UUID;

	if (ioctl(fd, BTRFS_IOC_FS_INFO, &filesystem) < 0)
		return errno;
	if (!(filesystem.flags & BTRFS_FS_INFO_FLAG_METADATA_UUID))
		return EOPNOTSUPP;

	memcpy(filesystem_uuid, filesystem.fsid, BTRFS_FSID_SIZE);
	memcpy(metadata_uuid, filesystem.metadata_uuid, BTRFS_FSID_SIZE);
	return 0;
}

static int inspect_subvolume(int fd, struct inspected_subvolume *output)
{
	struct stat status;
	memset(output, 0, sizeof(*output));

	if (fstat(fd, &status) < 0)
		return errno;
	if (!S_ISDIR(status.st_mode))
		return ENOTDIR;
	if (ioctl(fd, BTRFS_IOC_SUBVOL_GETFLAGS, &output->subvolume_flags) < 0)
		return errno;
	if (output->subvolume_flags & ~BTRFS_SUBVOL_RDONLY)
		return EOPNOTSUPP;

	const int filesystem_error = inspect_filesystem(
		fd, output->filesystem_uuid, output->metadata_uuid);
	if (filesystem_error)
		return filesystem_error;

	/*
	 * Some Btrfs information ioctls return a positive success value.
	 * Only a negative libc return is failure.
	 */
	if (ioctl(fd, BTRFS_IOC_GET_SUBVOL_INFO, &output->subvolume) < 0)
		return errno;
	return 0;
}

static void print_inspection(const char *operation,
			     const struct inspected_subvolume *value,
			     int snapshot_ioctl_errno)
{
	char filesystem_uuid[37];
	char metadata_uuid[37];
	char subvolume_uuid[37];
	char parent_uuid[37];
	char received_uuid[37];

	format_uuid(value->filesystem_uuid, filesystem_uuid);
	format_uuid(value->metadata_uuid, metadata_uuid);
	format_uuid(value->subvolume.uuid, subvolume_uuid);
	format_uuid(value->subvolume.parent_uuid, parent_uuid);
	format_uuid(value->subvolume.received_uuid, received_uuid);

	printf("{\"ok\":true,\"operation\":\"%s\","
	       "\"format\":\"pi-workflow-btrfs-inspection\","
	       "\"filesystemUuid\":\"%s\","
	       "\"metadataUuid\":\"%s\","
	       "\"subvolumeUuid\":\"%s\","
	       "\"parentUuid\":\"%s\","
	       "\"receivedUuid\":\"%s\","
	       "\"readOnly\":%s,"
	       "\"subvolumeId\":\"%" PRIu64 "\","
	       "\"generation\":\"%" PRIu64 "\","
	       "\"changeTransaction\":\"%" PRIu64 "\","
	       "\"creationTransaction\":\"%" PRIu64 "\","
	       "\"rootItemFlags\":\"%" PRIu64 "\"",
	       operation,
	       filesystem_uuid,
	       metadata_uuid,
	       subvolume_uuid,
	       parent_uuid,
	       received_uuid,
	       value->subvolume_flags & BTRFS_SUBVOL_RDONLY ? "true" : "false",
	       (uint64_t)value->subvolume.treeid,
	       (uint64_t)value->subvolume.generation,
	       (uint64_t)value->subvolume.ctransid,
	       (uint64_t)value->subvolume.otransid,
	       (uint64_t)value->subvolume.flags);
	if (snapshot_ioctl_errno >= 0)
		printf(",\"snapshotIoctlErrno\":%d", snapshot_ioctl_errno);
	printf("}\n");
}

static bool valid_object_name(const char *name)
{
	if (strlen(name) != 36 || memcmp(name, "obj_", 4) != 0)
		return false;
	for (size_t index = 4; index < 36; index++) {
		if (!((name[index] >= '0' && name[index] <= '9') ||
		      (name[index] >= 'a' && name[index] <= 'f')))
			return false;
	}
	return true;
}

static bool valid_leaf_name(const char *name)
{
	const size_t length = strlen(name);
	return length > 0 && length <= 255 && strcmp(name, ".") != 0 &&
	       strcmp(name, "..") != 0 && strchr(name, '/') == NULL;
}

static bool valid_relative_directory(const char *name)
{
	const size_t length = strlen(name);
	if (length == 0 || length > 4096 || name[0] == '/')
		return false;
	if (strcmp(name, ".") == 0)
		return true;

	const char *segment = name;
	for (const char *cursor = name;; cursor++) {
		if (*cursor != '/' && *cursor != '\0')
			continue;
		const size_t segment_length = (size_t)(cursor - segment);
		if (segment_length == 0 ||
		    (segment_length == 1 && segment[0] == '.') ||
		    (segment_length == 2 && segment[0] == '.' &&
		     segment[1] == '.'))
			return false;
		if (*cursor == '\0')
			return true;
		segment = cursor + 1;
	}
}

static int open_child(int parent_fd, const char *name)
{
	struct open_how how = {
		.flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW,
		.resolve = RESOLVE_BENEATH | RESOLVE_NO_XDEV |
			   RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS,
	};
	return (int)syscall(SYS_openat2, parent_fd, name, &how, sizeof(how));
}

static int open_relative_directory(int root_fd, const char *name)
{
	if (strcmp(name, ".") == 0)
		return fcntl(root_fd, F_DUPFD_CLOEXEC, 3);

	struct open_how how = {
		.flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW,
		.resolve = RESOLVE_BENEATH | RESOLVE_NO_XDEV |
			   RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS,
	};
	return (int)syscall(SYS_openat2, root_fd, name, &how, sizeof(how));
}

static bool valid_utf8(const uint8_t *value, size_t length)
{
	for (size_t at = 0; at < length;) {
		const uint8_t first = value[at++];
		if (first <= 0x7f)
			continue;
		if (first >= 0xc2 && first <= 0xdf) {
			if (at >= length || value[at] < 0x80 ||
			    value[at] > 0xbf)
				return false;
			at++;
			continue;
		}
		if (first == 0xe0) {
			if (at + 1 >= length || value[at] < 0xa0 ||
			    value[at] > 0xbf || value[at + 1] < 0x80 ||
			    value[at + 1] > 0xbf)
				return false;
			at += 2;
			continue;
		}
		if ((first >= 0xe1 && first <= 0xec) ||
		    (first >= 0xee && first <= 0xef)) {
			if (at + 1 >= length || value[at] < 0x80 ||
			    value[at] > 0xbf || value[at + 1] < 0x80 ||
			    value[at + 1] > 0xbf)
				return false;
			at += 2;
			continue;
		}
		if (first == 0xed) {
			if (at + 1 >= length || value[at] < 0x80 ||
			    value[at] > 0x9f || value[at + 1] < 0x80 ||
			    value[at + 1] > 0xbf)
				return false;
			at += 2;
			continue;
		}
		if (first == 0xf0) {
			if (at + 2 >= length || value[at] < 0x90 ||
			    value[at] > 0xbf || value[at + 1] < 0x80 ||
			    value[at + 1] > 0xbf || value[at + 2] < 0x80 ||
			    value[at + 2] > 0xbf)
				return false;
			at += 3;
			continue;
		}
		if (first >= 0xf1 && first <= 0xf3) {
			if (at + 2 >= length || value[at] < 0x80 ||
			    value[at] > 0xbf || value[at + 1] < 0x80 ||
			    value[at + 1] > 0xbf || value[at + 2] < 0x80 ||
			    value[at + 2] > 0xbf)
				return false;
			at += 3;
			continue;
		}
		if (first == 0xf4) {
			if (at + 2 >= length || value[at] < 0x80 ||
			    value[at] > 0x8f || value[at + 1] < 0x80 ||
			    value[at + 1] > 0xbf || value[at + 2] < 0x80 ||
			    value[at + 2] > 0xbf)
				return false;
			at += 3;
			continue;
		}
		return false;
	}
	return true;
}

static bool valid_semantic_path(const char *path)
{
	const size_t length = strlen(path);
	if (length == 0 || length > MAX_STATE_PATH_BYTES ||
	    path[0] == '/' || path[length - 1] == '/' ||
	    !valid_utf8((const uint8_t *)path, length))
		return false;

	const char *segment = path;
	for (const char *cursor = path;; cursor++) {
		const unsigned char byte = (unsigned char)*cursor;
		if (byte != '/' && byte != '\0') {
			if (byte <= 0x1f || byte == 0x7f || byte == '\\')
				return false;
			continue;
		}
		const size_t segment_length = (size_t)(cursor - segment);
		if (segment_length == 0 ||
		    segment_length > MAX_STATE_COMPONENT_BYTES ||
		    (segment_length == 1 && segment[0] == '.') ||
		    (segment_length == 2 && segment[0] == '.' &&
		     segment[1] == '.') ||
		    (segment_length >= 13 &&
		     memcmp(segment, ".pi-workflow-", 13) == 0))
			return false;
		if (*cursor == '\0')
			return true;
		segment = cursor + 1;
	}
}

static int validate_expected_immutable_authority(
	char **argv, struct inspected_subvolume *actual)
{
	uint8_t expected_filesystem[BTRFS_FSID_SIZE];
	uint8_t expected_metadata[BTRFS_FSID_SIZE];
	uint8_t expected_subvolume[BTRFS_UUID_SIZE];
	uint8_t expected_parent[BTRFS_UUID_SIZE];
	uint8_t expected_received[BTRFS_UUID_SIZE];
	if (!parse_uuid(argv[2], expected_filesystem) ||
	    !parse_uuid(argv[3], expected_metadata) ||
	    !parse_uuid(argv[4], expected_subvolume) ||
	    !parse_uuid(argv[5], expected_parent) ||
	    !parse_uuid(argv[6], expected_received) ||
	    strcmp(argv[7], "1") != 0)
		return EINVAL;

	const int error = inspect_subvolume(SOURCE_FD, actual);
	if (error)
		return error;
	if (memcmp(actual->filesystem_uuid, expected_filesystem,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(actual->metadata_uuid, expected_metadata,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(actual->subvolume.uuid, expected_subvolume,
		   BTRFS_UUID_SIZE) != 0 ||
	    memcmp(actual->subvolume.parent_uuid, expected_parent,
		   BTRFS_UUID_SIZE) != 0 ||
	    memcmp(actual->subvolume.received_uuid, expected_received,
		   BTRFS_UUID_SIZE) != 0 ||
	    !uuid_is_zero(actual->subvolume.received_uuid) ||
	    !(actual->subvolume_flags & BTRFS_SUBVOL_RDONLY))
		return ESTALE;
	return 0;
}

static bool same_subvolume_inspection(
	const struct inspected_subvolume *left,
	const struct inspected_subvolume *right)
{
	return memcmp(left->filesystem_uuid, right->filesystem_uuid,
		      BTRFS_FSID_SIZE) == 0 &&
	       memcmp(left->metadata_uuid, right->metadata_uuid,
		      BTRFS_FSID_SIZE) == 0 &&
	       memcmp(&left->subvolume, &right->subvolume,
		      sizeof(left->subvolume)) == 0 &&
	       left->subvolume_flags == right->subvolume_flags;
}

static int statx_fd(int fd, struct statx *output)
{
	const unsigned int requested = STATX_BASIC_STATS |
				       STATX_MNT_ID_UNIQUE | STATX_SUBVOL;
	memset(output, 0, sizeof(*output));
	if (statx(fd, "", AT_EMPTY_PATH | AT_SYMLINK_NOFOLLOW, requested,
		  output) < 0)
		return errno;
	if ((output->stx_mask & requested) != requested)
		return EOPNOTSUPP;
	return 0;
}

static bool same_statx_state(const struct statx *left,
			     const struct statx *right)
{
	return left->stx_mask == right->stx_mask &&
	       left->stx_attributes == right->stx_attributes &&
	       left->stx_nlink == right->stx_nlink &&
	       left->stx_uid == right->stx_uid &&
	       left->stx_gid == right->stx_gid &&
	       left->stx_mode == right->stx_mode &&
	       left->stx_ino == right->stx_ino &&
	       left->stx_size == right->stx_size &&
	       left->stx_blocks == right->stx_blocks &&
	       left->stx_attributes_mask == right->stx_attributes_mask &&
	       left->stx_btime.tv_sec == right->stx_btime.tv_sec &&
	       left->stx_btime.tv_nsec == right->stx_btime.tv_nsec &&
	       left->stx_ctime.tv_sec == right->stx_ctime.tv_sec &&
	       left->stx_ctime.tv_nsec == right->stx_ctime.tv_nsec &&
	       left->stx_mtime.tv_sec == right->stx_mtime.tv_sec &&
	       left->stx_mtime.tv_nsec == right->stx_mtime.tv_nsec &&
	       left->stx_dev_major == right->stx_dev_major &&
	       left->stx_dev_minor == right->stx_dev_minor &&
	       left->stx_mnt_id == right->stx_mnt_id &&
	       left->stx_subvol == right->stx_subvol;
}

static bool same_statx_identity(const struct statx *left,
				const struct statx *right)
{
	return (left->stx_mode & S_IFMT) == (right->stx_mode & S_IFMT) &&
	       left->stx_ino == right->stx_ino &&
	       left->stx_dev_major == right->stx_dev_major &&
	       left->stx_dev_minor == right->stx_dev_minor &&
	       left->stx_mnt_id == right->stx_mnt_id &&
	       left->stx_subvol == right->stx_subvol;
}

static int open_semantic_path(int root_fd, const char *path, int flags)
{
	struct open_how how = {
		.flags = (uint64_t)(unsigned int)(
			flags | O_CLOEXEC | O_NOFOLLOW),
		.resolve = RESOLVE_BENEATH | RESOLVE_NO_XDEV |
			   RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS,
	};
	return (int)syscall(SYS_openat2, root_fd, path, &how, sizeof(how));
}

static int split_semantic_path(const char *path, char **parent, char **leaf)
{
	char *copy = strdup(path);
	if (!copy)
		return ENOMEM;
	char *separator = strrchr(copy, '/');
	if (!separator) {
		*parent = strdup(".");
		*leaf = copy;
		if (!*parent) {
			free(copy);
			return ENOMEM;
		}
		return 0;
	}
	*separator = '\0';
	*parent = copy;
	*leaf = strdup(separator + 1);
	if (!*leaf) {
		free(copy);
		return ENOMEM;
	}
	return 0;
}

static int compare_xattrs(const void *left_input, const void *right_input)
{
	const struct state_xattr *left = left_input;
	const struct state_xattr *right = right_input;
	const size_t common = left->name_length < right->name_length
		? left->name_length
		: right->name_length;
	const int compared = memcmp(left->name, right->name, common);
	if (compared)
		return compared;
	if (left->name_length < right->name_length)
		return -1;
	if (left->name_length > right->name_length)
		return 1;
	return 0;
}

static void free_state_xattrs(struct state_xattrs *xattrs)
{
	for (size_t index = 0; index < MAX_STATE_XATTRS; index++) {
		free(xattrs->values[index].name);
		free(xattrs->values[index].value);
	}
	memset(xattrs, 0, sizeof(*xattrs));
}

static void free_inspected_path_state(struct inspected_path_state *state)
{
	free_state_xattrs(&state->xattrs);
	free(state->symlink_target);
	memset(state, 0, sizeof(*state));
}

static int read_xattrs_at(int directory_fd, const char *name,
			  unsigned int flags, struct state_xattrs *output)
{
	memset(output, 0, sizeof(*output));
	const ssize_t queried = (ssize_t)syscall(
		SYS_listxattrat, directory_fd, name, flags, NULL, 0);
	if (queried < 0)
		return errno;
	if ((uint64_t)queried > MAX_STATE_XATTR_BYTES)
		return E2BIG;
	if (queried == 0)
		return 0;

	const size_t list_size = (size_t)queried;
	char *list = malloc(list_size);
	if (!list)
		return ENOMEM;
	const ssize_t listed = (ssize_t)syscall(
		SYS_listxattrat, directory_fd, name, flags, list, list_size);
	if (listed < 0) {
		const int error = errno;
		free(list);
		return error;
	}
	if (listed != queried) {
		free(list);
		return ESTALE;
	}

	int result = 0;
	size_t at = 0;
	while (at < list_size) {
		const size_t remaining = list_size - at;
		const size_t name_length = strnlen(list + at, remaining);
		if (name_length == 0 || name_length == remaining ||
		    name_length > XATTR_NAME_MAX ||
		    output->count >= MAX_STATE_XATTRS) {
			result = E2BIG;
			break;
		}
		struct state_xattr *xattr = &output->values[output->count];
		xattr->name = strndup(list + at, name_length);
		if (!xattr->name) {
			result = ENOMEM;
			break;
		}
		xattr->name_length = name_length;

		struct xattr_args arguments = {0};
		const ssize_t value_size = (ssize_t)syscall(
			SYS_getxattrat, directory_fd, name, flags, xattr->name,
			&arguments, sizeof(arguments));
		if (value_size < 0) {
			result = errno;
			break;
		}
		if ((uint64_t)value_size > XATTR_SIZE_MAX ||
		    output->aggregate_bytes + name_length +
			    (size_t)value_size > MAX_STATE_XATTR_BYTES) {
			result = E2BIG;
			break;
		}
		if (value_size > 0) {
			xattr->value = malloc((size_t)value_size);
			if (!xattr->value) {
				result = ENOMEM;
				break;
			}
		}
		arguments.value = (uint64_t)(uintptr_t)xattr->value;
		arguments.size = (uint32_t)value_size;
		const ssize_t received = (ssize_t)syscall(
			SYS_getxattrat, directory_fd, name, flags, xattr->name,
			&arguments, sizeof(arguments));
		if (received < 0) {
			result = errno;
			break;
		}
		if (received != value_size) {
			result = ESTALE;
			break;
		}
		xattr->value_length = (size_t)value_size;
		output->aggregate_bytes += name_length + (size_t)value_size;
		output->count++;
		at += name_length + 1;
	}
	free(list);
	if (result) {
		free_state_xattrs(output);
		return result;
	}
	qsort(output->values, output->count, sizeof(output->values[0]),
	      compare_xattrs);
	for (size_t index = 1; index < output->count; index++) {
		if (compare_xattrs(&output->values[index - 1],
				   &output->values[index]) == 0) {
			free_state_xattrs(output);
			return EIO;
		}
	}
	return 0;
}

static int read_file_properties(int fd, struct file_properties *output)
{
	memset(output, 0, sizeof(*output));
	if (ioctl(fd, FS_IOC_GETFLAGS, &output->inode_flags) < 0)
		return errno;
	if (ioctl(fd, FS_IOC_FSGETXATTR, &output->fsx) < 0)
		return errno;
	return 0;
}

static int inspect_file_content(int fd, uint64_t expected_size,
				bool *sparse, uint8_t digest[32])
{
	if (expected_size > MAX_STATE_FILE_BYTES)
		return EFBIG;
	*sparse = false;
	if (expected_size > 0) {
		errno = 0;
		const off_t data = lseek(fd, 0, SEEK_DATA);
		if (data < 0) {
			if (errno == ENXIO)
				*sparse = true;
			else
				return errno;
		} else if ((uint64_t)data != 0) {
			*sparse = true;
		} else {
			const off_t hole = lseek(fd, data, SEEK_HOLE);
			if (hole < 0)
				return errno;
			if ((uint64_t)hole > expected_size)
				return EIO;
			*sparse = (uint64_t)hole != expected_size;
		}
	}
	if (lseek(fd, 0, SEEK_SET) < 0)
		return errno;

	struct sha256_context hash;
	sha256_init(&hash);
	uint8_t buffer[128 * 1024];
	uint64_t received = 0;
	for (;;) {
		const ssize_t amount = read(fd, buffer, sizeof(buffer));
		if (amount < 0) {
			if (errno == EINTR)
				continue;
			return errno;
		}
		if (amount == 0)
			break;
		received += (uint64_t)amount;
		if (received > expected_size || received > MAX_STATE_FILE_BYTES)
			return ESTALE;
		sha256_update(&hash, buffer, (size_t)amount);
	}
	if (received != expected_size)
		return ESTALE;
	sha256_final(&hash, digest);
	return 0;
}

static int inspect_symlink_target(int fd, uint64_t expected_size,
				  struct inspected_path_state *output)
{
	if (expected_size > MAX_STATE_SYMLINK_BYTES)
		return E2BIG;
	uint8_t *target = malloc(MAX_STATE_SYMLINK_BYTES + 1);
	if (!target)
		return ENOMEM;
	const ssize_t length = readlinkat(fd, "", (char *)target,
					  MAX_STATE_SYMLINK_BYTES + 1);
	if (length < 0) {
		const int error = errno;
		free(target);
		return error;
	}
	if ((uint64_t)length != expected_size ||
	    (size_t)length > MAX_STATE_SYMLINK_BYTES) {
		free(target);
		return ESTALE;
	}
	output->symlink_target = target;
	output->symlink_target_length = (size_t)length;
	return 0;
}

static void print_base64(const uint8_t *value, size_t length)
{
	static const char alphabet[] =
		"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	for (size_t at = 0; at < length; at += 3) {
		const size_t remaining = length - at;
		const uint32_t first = value[at];
		const uint32_t second = remaining > 1 ? value[at + 1] : 0;
		const uint32_t third = remaining > 2 ? value[at + 2] : 0;
		const uint32_t block = (first << 16) | (second << 8) | third;
		putchar(alphabet[(block >> 18) & 0x3fU]);
		putchar(alphabet[(block >> 12) & 0x3fU]);
		putchar(remaining > 1 ? alphabet[(block >> 6) & 0x3fU] : '=');
		putchar(remaining > 2 ? alphabet[block & 0x3fU] : '=');
	}
}

static void print_sha256(const uint8_t digest[32])
{
	static const char hex[] = "0123456789abcdef";
	for (size_t index = 0; index < 32; index++) {
		putchar(hex[digest[index] >> 4]);
		putchar(hex[digest[index] & 0x0f]);
	}
}

static void print_state_xattrs(const struct state_xattrs *xattrs)
{
	printf("\"xattrVisibility\":\"caller\",\"xattrs\":[");
	for (size_t index = 0; index < xattrs->count; index++) {
		if (index)
			putchar(',');
		printf("{\"nameBase64\":\"");
		print_base64((const uint8_t *)xattrs->values[index].name,
			     xattrs->values[index].name_length);
		printf("\",\"valueBase64\":\"");
		print_base64(xattrs->values[index].value,
			     xattrs->values[index].value_length);
		printf("\"}");
	}
	putchar(']');
}

static void print_common_path_state(const struct inspected_path_state *state)
{
	printf("\"mode\":%u,\"uid\":\"%u\",\"gid\":\"%u\","
	       "\"linkCount\":\"%u\","
	       "\"statxAttributes\":\"%" PRIu64 "\","
	       "\"statxAttributeMask\":\"%" PRIu64 "\",",
	       (unsigned int)(state->status.stx_mode & 07777U),
	       state->status.stx_uid,
	       state->status.stx_gid,
	       state->status.stx_nlink,
	       (uint64_t)state->status.stx_attributes,
	       (uint64_t)state->status.stx_attributes_mask);
	if (state->has_file_properties) {
		printf("\"inodeFlags\":\"%lu\",\"fsxFlags\":\"%u\","
		       "\"projectId\":\"%u\",\"extentSizeHint\":\"%u\","
		       "\"cowExtentSizeHint\":\"%u\",",
		       state->file_properties.inode_flags,
		       state->file_properties.fsx.fsx_xflags,
		       state->file_properties.fsx.fsx_projid,
		       state->file_properties.fsx.fsx_extsize,
		       state->file_properties.fsx.fsx_cowextsize);
	}
	print_state_xattrs(&state->xattrs);
}

static void print_state_object(const struct inspected_path_state *state)
{
	printf("{\"format\":\"pi-workflow-btrfs-path-state\",");
	if (state->kind == PATH_STATE_ABSENT) {
		printf("\"kind\":\"absent\"}");
		return;
	}
	if (state->kind == PATH_STATE_FILE)
		printf("\"kind\":\"file\",");
	else if (state->kind == PATH_STATE_DIRECTORY)
		printf("\"kind\":\"directory\",");
	else if (state->kind == PATH_STATE_SYMLINK)
		printf("\"kind\":\"symlink\",");
	else
		printf("\"kind\":\"unsupported\",");
	print_common_path_state(state);
	if (state->kind == PATH_STATE_FILE) {
		printf(",\"bytes\":\"%" PRIu64 "\",\"sha256\":\"sha256:",
		       (uint64_t)state->status.stx_size);
		print_sha256(state->content_sha256);
		printf("\",\"sparse\":%s", state->sparse ? "true" : "false");
	} else if (state->kind == PATH_STATE_SYMLINK) {
		printf(",\"targetBase64\":\"");
		print_base64(state->symlink_target,
			     state->symlink_target_length);
		putchar('"');
	} else if (state->kind == PATH_STATE_UNSUPPORTED) {
		const mode_t type = state->status.stx_mode & S_IFMT;
		const char *file_type = state->unsupported_type
			? state->unsupported_type
			: type == S_IFIFO ? "fifo"
			: type == S_IFSOCK ? "socket"
			: type == S_IFBLK ? "block-device"
			: type == S_IFCHR ? "character-device"
			: "other";
		printf(",\"fileType\":\"%s\",\"rdevMajor\":\"%u\","
		       "\"rdevMinor\":\"%u\"",
		       file_type, state->status.stx_rdev_major,
		       state->status.stx_rdev_minor);
	}
	putchar('}');
}

static void print_path_state(const char *operation,
			     const struct inspected_path_state *state)
{
	printf("{\"ok\":true,\"operation\":\"%s\",\"state\":", operation);
	print_state_object(state);
	printf("}\n");
}

static int inspect_one_path(const struct statx *root_status,
			    uint64_t root_subvolume_id, const char *path,
			    bool inspect_root,
			    struct inspected_path_state *output)
{
	memset(output, 0, sizeof(*output));
	int leaf_fd = -1;
	int readable_fd = -1;
	int parent_fd = -1;
	char *parent = NULL;
	char *leaf = NULL;
	struct statx parent_status = {0};
	bool have_parent_status = false;
	int result = 0;

	if (inspect_root) {
		leaf_fd = fcntl(SOURCE_FD, F_DUPFD_CLOEXEC, 3);
		if (leaf_fd < 0)
			return errno;
	} else {
		leaf_fd = open_semantic_path(SOURCE_FD, path, O_PATH);
		if (leaf_fd < 0) {
			if (errno == ENOENT || errno == ENOTDIR) {
				output->kind = PATH_STATE_ABSENT;
				return 0;
			}
			return errno;
		}
	}

	result = statx_fd(leaf_fd, &output->status);
	if (result)
		goto out;
	if (output->status.stx_mnt_id != root_status->stx_mnt_id) {
		result = EXDEV;
		goto out;
	}

	const mode_t type = output->status.stx_mode & S_IFMT;
	if (output->status.stx_subvol != root_subvolume_id) {
		output->kind = PATH_STATE_UNSUPPORTED;
		output->unsupported_type = "subvolume";
	} else if (type == S_IFREG)
		output->kind = PATH_STATE_FILE;
	else if (type == S_IFDIR)
		output->kind = PATH_STATE_DIRECTORY;
	else if (type == S_IFLNK)
		output->kind = PATH_STATE_SYMLINK;
	else
		output->kind = PATH_STATE_UNSUPPORTED;
	if (inspect_root && output->kind != PATH_STATE_DIRECTORY) {
		result = ENOTDIR;
		goto out;
	}

	if (inspect_root) {
		result = read_xattrs_at(SOURCE_FD, "", AT_EMPTY_PATH,
					&output->xattrs);
	} else {
		result = split_semantic_path(path, &parent, &leaf);
		if (result)
			goto out;
		parent_fd = open_relative_directory(SOURCE_FD, parent);
		if (parent_fd < 0) {
			result = errno;
			goto out;
		}
		result = statx_fd(parent_fd, &parent_status);
		if (result)
			goto out;
		have_parent_status = true;
		if (parent_status.stx_mnt_id != root_status->stx_mnt_id ||
		    parent_status.stx_subvol != root_subvolume_id) {
			result = EXDEV;
			goto out;
		}
		result = read_xattrs_at(parent_fd, leaf, AT_SYMLINK_NOFOLLOW,
					&output->xattrs);
	}
	if (result)
		goto out;

	if (output->kind == PATH_STATE_SYMLINK) {
		result = inspect_symlink_target(
			leaf_fd, output->status.stx_size, output);
		if (result)
			goto out;
	} else if (output->kind != PATH_STATE_UNSUPPORTED) {
		if (inspect_root) {
			readable_fd = fcntl(SOURCE_FD, F_DUPFD_CLOEXEC, 3);
		} else {
			const int flags = output->kind == PATH_STATE_DIRECTORY
				? O_RDONLY | O_DIRECTORY
				: O_RDONLY;
			readable_fd = open_semantic_path(SOURCE_FD, path, flags);
		}
		if (readable_fd < 0) {
			result = errno;
			goto out;
		}
		struct statx readable_status;
		result = statx_fd(readable_fd, &readable_status);
		if (result)
			goto out;
		if (!same_statx_identity(&output->status, &readable_status)) {
			result = ESTALE;
			goto out;
		}
		result = read_file_properties(
			readable_fd, &output->file_properties);
		if (result)
			goto out;
		output->has_file_properties = true;
		if (output->kind == PATH_STATE_FILE) {
			result = inspect_file_content(
				readable_fd, output->status.stx_size,
				&output->sparse, output->content_sha256);
			if (result)
				goto out;
		}
	}

	if (have_parent_status) {
		struct statx final_parent_status;
		result = statx_fd(parent_fd, &final_parent_status);
		if (result)
			goto out;
		if (!same_statx_state(
			    &parent_status, &final_parent_status)) {
			result = ESTALE;
			goto out;
		}
	}
	struct statx final_status;
	result = statx_fd(leaf_fd, &final_status);
	if (result)
		goto out;
	if (!same_statx_state(&output->status, &final_status))
		result = ESTALE;

out:
	if (readable_fd >= 0 && close(readable_fd) < 0 && !result)
		result = errno;
	if (parent_fd >= 0 && close(parent_fd) < 0 && !result)
		result = errno;
	if (leaf_fd >= 0 && close(leaf_fd) < 0 && !result)
		result = errno;
	free(parent);
	free(leaf);
	if (result)
		free_inspected_path_state(output);
	return result;
}

static int command_state(int argc, char **argv, bool inspect_root)
{
	const char *operation = inspect_root ? "root-state" : "state";
	if ((inspect_root && argc != 8) ||
	    (!inspect_root && (argc != 9 ||
			      !valid_semantic_path(argv[8])))) {
		print_error(operation, EINVAL);
		return 1;
	}

	struct inspected_subvolume before;
	int error = validate_expected_immutable_authority(argv, &before);
	if (error) {
		print_error(operation, error);
		return 1;
	}
	struct statx root_before;
	error = statx_fd(SOURCE_FD, &root_before);
	if (error) {
		print_error(operation, error);
		return 1;
	}
	if (!S_ISDIR(root_before.stx_mode) ||
	    root_before.stx_subvol != before.subvolume.treeid) {
		print_error(operation, ESTALE);
		return 1;
	}

	struct inspected_path_state state;
	error = inspect_one_path(
		&root_before, before.subvolume.treeid,
		inspect_root ? NULL : argv[8], inspect_root, &state);
	if (error) {
		print_error(operation, error);
		return 1;
	}

	struct inspected_subvolume after;
	error = validate_expected_immutable_authority(argv, &after);
	struct statx root_after;
	if (!error)
		error = statx_fd(SOURCE_FD, &root_after);
	if (!error && (!same_subvolume_inspection(&before, &after) ||
		       !same_statx_state(&root_before, &root_after)))
		error = ESTALE;
	if (error) {
		free_inspected_path_state(&state);
		print_error(operation, error);
		return 1;
	}
	print_path_state(operation, &state);
	free_inspected_path_state(&state);
	return 0;
}

static int command_host_state(int argc, char **argv)
{
	const char *operation = "host-state";
	if (argc != 3 || !valid_semantic_path(argv[2])) {
		print_error(operation, EINVAL);
		return 1;
	}
	struct statx root_before;
	int error = statx_fd(SOURCE_FD, &root_before);
	if (error || !S_ISDIR(root_before.stx_mode)) {
		print_error(operation, error ? error : ENOTDIR);
		return 1;
	}
	struct inspected_path_state state;
	error = inspect_one_path(
		&root_before, root_before.stx_subvol, argv[2], false, &state);
	if (error) {
		print_error(operation, error);
		return 1;
	}
	struct statx root_after;
	error = statx_fd(SOURCE_FD, &root_after);
	if (!error && !same_statx_state(&root_before, &root_after))
		error = ESTALE;
	if (error) {
		free_inspected_path_state(&state);
		print_error(operation, error);
		return 1;
	}
	print_path_state(operation, &state);
	free_inspected_path_state(&state);
	return 0;
}

static int command_identity(int argc, char **argv, bool inspect_root)
{
	const char *operation = inspect_root ? "root-identity" : "identity";
	if ((inspect_root && argc != 8) ||
	    (!inspect_root && (argc != 9 ||
			      !valid_semantic_path(argv[8])))) {
		print_error(operation, EINVAL);
		return 1;
	}
	struct inspected_subvolume before;
	int error = validate_expected_immutable_authority(argv, &before);
	if (error) {
		print_error(operation, error);
		return 1;
	}
	struct statx root_before;
	error = statx_fd(SOURCE_FD, &root_before);
	if (error || root_before.stx_subvol != before.subvolume.treeid) {
		print_error(operation, error ? error : ESTALE);
		return 1;
	}
	const int leaf_fd = inspect_root
		? fcntl(SOURCE_FD, F_DUPFD_CLOEXEC, 3)
		: open_semantic_path(SOURCE_FD, argv[8], O_PATH);
	if (leaf_fd < 0) {
		if (inspect_root || errno != ENOENT) {
			print_error(operation, errno);
			return 1;
		}
		struct inspected_subvolume after;
		error = validate_expected_immutable_authority(argv, &after);
		struct statx root_after;
		if (!error)
			error = statx_fd(SOURCE_FD, &root_after);
		if (!error && (!same_subvolume_inspection(&before, &after) ||
			       !same_statx_state(&root_before, &root_after)))
			error = ESTALE;
		if (error) {
			print_error(operation, error);
			return 1;
		}
		printf("{\"ok\":true,\"operation\":\"%s\","
		       "\"identity\":{\"format\":"
		       "\"pi-workflow-btrfs-path-identity\","
		       "\"kind\":\"absent\"}}\n", operation);
		return 0;
	}
	struct statx leaf_before;
	error = statx_fd(leaf_fd, &leaf_before);
	if (!error && leaf_before.stx_mnt_id != root_before.stx_mnt_id)
		error = EXDEV;
	const mode_t type = leaf_before.stx_mode & S_IFMT;
	const char *kind = leaf_before.stx_subvol != before.subvolume.treeid
		? "unsupported"
		: type == S_IFREG ? "file"
		: type == S_IFDIR ? "directory"
		: type == S_IFLNK ? "symlink"
		: "unsupported";
	if (!error && inspect_root && type != S_IFDIR)
		error = ENOTDIR;
	struct statx leaf_after;
	if (!error)
		error = statx_fd(leaf_fd, &leaf_after);
	if (!error && !same_statx_state(&leaf_before, &leaf_after))
		error = ESTALE;
	const int close_error = close(leaf_fd) < 0 ? errno : 0;
	if (!error && close_error)
		error = close_error;
	struct inspected_subvolume after;
	if (!error)
		error = validate_expected_immutable_authority(argv, &after);
	struct statx root_after;
	if (!error)
		error = statx_fd(SOURCE_FD, &root_after);
	if (!error && (!same_subvolume_inspection(&before, &after) ||
		       !same_statx_state(&root_before, &root_after)))
		error = ESTALE;
	if (error) {
		print_error(operation, error);
		return 1;
	}
	printf("{\"ok\":true,\"operation\":\"%s\","
	       "\"identity\":{\"format\":"
	       "\"pi-workflow-btrfs-path-identity\","
	       "\"kind\":\"%s\",\"inode\":\"%" PRIu64 "\","
	       "\"subvolumeId\":\"%" PRIu64 "\","
	       "\"mountId\":\"%" PRIu64 "\","
	       "\"deviceMajor\":\"%u\",\"deviceMinor\":\"%u\"}}\n",
	       operation,
	       kind,
	       (uint64_t)leaf_before.stx_ino,
	       (uint64_t)leaf_before.stx_subvol,
	       (uint64_t)leaf_before.stx_mnt_id,
	       leaf_before.stx_dev_major,
	       leaf_before.stx_dev_minor);
	return 0;
}

static int bootstrap_statx_fd(int fd, struct statx *output)
{
	const unsigned int requested = STATX_BASIC_STATS |
				       STATX_MNT_ID_UNIQUE | STATX_SUBVOL;
	memset(output, 0, sizeof(*output));
	if (statx(fd, "", AT_EMPTY_PATH | AT_SYMLINK_NOFOLLOW, requested,
		  output) < 0)
		return errno;
	const unsigned int required = STATX_BASIC_STATS | STATX_MNT_ID_UNIQUE;
	if ((output->stx_mask & required) != required)
		return EOPNOTSUPP;
	return 0;
}

static bool same_bootstrap_tree(const struct statx *root,
				const struct statx *entry)
{
	if (root->stx_dev_major != entry->stx_dev_major ||
	    root->stx_dev_minor != entry->stx_dev_minor ||
	    root->stx_mnt_id != entry->stx_mnt_id)
		return false;
	if (root->stx_mask & STATX_SUBVOL)
		return (entry->stx_mask & STATX_SUBVOL) &&
		       root->stx_subvol == entry->stx_subvol;
	return !(entry->stx_mask & STATX_SUBVOL) || entry->stx_subvol == 0;
}

static bool valid_bootstrap_name(const char *name)
{
	const size_t length = strlen(name);
	if (length == 0 || length > MAX_STATE_COMPONENT_BYTES ||
	    strcmp(name, ".") == 0 || strcmp(name, "..") == 0 ||
	    (length >= 13 &&
	     memcmp(name, ".pi-workflow-", 13) == 0) ||
	    !valid_utf8((const uint8_t *)name, length))
		return false;
	for (size_t index = 0; index < length; index++) {
		const unsigned char byte = (unsigned char)name[index];
		if (byte <= 0x1f || byte == 0x7f || byte == '\\' ||
		    byte == '/')
			return false;
	}
	return true;
}

static int compare_bootstrap_names(const void *left_input,
				   const void *right_input)
{
	const char *const *left = left_input;
	const char *const *right = right_input;
	return strcmp(*left, *right);
}

static void free_bootstrap_names(char **names, size_t count)
{
	for (size_t index = 0; index < count; index++)
		free(names[index]);
	free(names);
}

static int read_bootstrap_names(int directory_fd, char ***output,
				size_t *output_count)
{
	*output = NULL;
	*output_count = 0;
	/* A fresh open file description, never a dup: a dup shares the held
	 * descriptor's directory position and, on Btrfs, the last directory
	 * index fixed when that descriptor was opened. Entries created since
	 * (a publisher's new top-level directory in C) would be silently
	 * missing from the listing. */
	const int copied_fd = openat(directory_fd, ".",
		O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
	if (copied_fd < 0)
		return errno;
	struct stat held, fresh;
	if (fstat(directory_fd, &held) < 0 || fstat(copied_fd, &fresh) < 0) {
		const int error = errno;
		close(copied_fd);
		return error;
	}
	if (held.st_dev != fresh.st_dev || held.st_ino != fresh.st_ino) {
		close(copied_fd);
		return ESTALE;
	}
	DIR *directory = fdopendir(copied_fd);
	if (!directory) {
		const int error = errno;
		close(copied_fd);
		return error;
	}

	char **names = NULL;
	size_t count = 0;
	size_t capacity = 0;
	int result = 0;
	for (;;) {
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
		if (!valid_bootstrap_name(entry->d_name)) {
			result = EILSEQ;
			break;
		}
		if (count >= MAX_BOOTSTRAP_ENTRIES) {
			result = E2BIG;
			break;
		}
		if (count == capacity) {
			const size_t next = capacity ? capacity * 2 : 16;
			char **resized = realloc(names, next * sizeof(*names));
			if (!resized) {
				result = ENOMEM;
				break;
			}
			names = resized;
			capacity = next;
		}
		names[count] = strdup(entry->d_name);
		if (!names[count]) {
			result = ENOMEM;
			break;
		}
		count++;
	}
	if (closedir(directory) < 0 && !result)
		result = errno;
	if (result) {
		free_bootstrap_names(names, count);
		return result;
	}
	if (count)
		qsort(names, count, sizeof(*names), compare_bootstrap_names);
	*output = names;
	*output_count = count;
	return 0;
}

static int open_bootstrap_entry(int directory_fd, const char *name,
				int flags)
{
	struct open_how how = {
		.flags = (uint64_t)(unsigned int)(
			flags | O_CLOEXEC | O_NOFOLLOW),
		.resolve = RESOLVE_BENEATH | RESOLVE_NO_XDEV |
			   RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS,
	};
	return (int)syscall(
		SYS_openat2, directory_fd, name, &how, sizeof(how));
}

static int bootstrap_join_path(const char *parent, const char *name,
			       char output[MAX_STATE_PATH_BYTES + 1])
{
	const int written = parent[0]
		? snprintf(output, MAX_STATE_PATH_BYTES + 1, "%s/%s",
			   parent, name)
		: snprintf(output, MAX_STATE_PATH_BYTES + 1, "%s", name);
	if (written < 0 || written > MAX_STATE_PATH_BYTES)
		return ENAMETOOLONG;
	return 0;
}

static void bootstrap_hash_u64(struct sha256_context *hash, uint64_t value)
{
	uint8_t encoded[8];
	for (size_t index = 0; index < sizeof(encoded); index++)
		encoded[sizeof(encoded) - 1 - index] =
			(uint8_t)(value >> (unsigned int)(index * 8));
	sha256_update(hash, encoded, sizeof(encoded));
}

static void bootstrap_manifest_init(struct bootstrap_manifest *manifest)
{
	memset(manifest, 0, sizeof(*manifest));
	sha256_init(&manifest->hash);
	static const uint8_t domain[] =
		"pi-workflow-bootstrap-manifest-v1";
	sha256_update(&manifest->hash, domain, sizeof(domain) - 1);
}

static int bootstrap_manifest_entry(
	struct bootstrap_manifest *manifest, uint8_t kind, const char *path,
	mode_t mode, uint64_t bytes, const uint8_t digest[32])
{
	if (manifest->entries >= MAX_BOOTSTRAP_ENTRIES ||
	    bytes > MAX_STATE_FILE_BYTES ||
	    manifest->bytes > MAX_BOOTSTRAP_AGGREGATE_BYTES - bytes)
		return EFBIG;
	const size_t path_length = strlen(path);
	sha256_update(&manifest->hash, &kind, 1);
	bootstrap_hash_u64(&manifest->hash, (uint64_t)path_length);
	sha256_update(
		&manifest->hash, (const uint8_t *)path, path_length);
	bootstrap_hash_u64(&manifest->hash, (uint64_t)(mode & 0777U));
	bootstrap_hash_u64(&manifest->hash, bytes);
	if (digest)
		sha256_update(&manifest->hash, digest, 32);
	else {
		static const uint8_t zero[32];
		sha256_update(&manifest->hash, zero, sizeof(zero));
	}
	manifest->entries++;
	manifest->bytes += bytes;
	if (kind == 'd')
		manifest->directories++;
	else if (kind == 'f')
		manifest->files++;
	else if (kind == 'l')
		manifest->symlinks++;
	else
		return EINVAL;
	return 0;
}

static bool admitted_bootstrap_mode(mode_t type, mode_t mode)
{
	if (type == S_IFDIR)
		return (mode & S_IRUSR) && (mode & S_IXUSR);
	if (type == S_IFREG)
		return mode & S_IRUSR;
	return type == S_IFLNK;
}

static bool confined_bootstrap_symlink(const char *semantic_path,
				       const uint8_t *target,
				       size_t target_length)
{
	if (target_length == 0 || target_length > MAX_STATE_SYMLINK_BYTES ||
	    target[0] == '/')
		return false;
	size_t depth = 0;
	for (const char *cursor = semantic_path; *cursor; cursor++)
		if (*cursor == '/')
			depth++;

	size_t at = 0;
	while (at <= target_length) {
		size_t end = at;
		while (end < target_length && target[end] != '/')
			end++;
		const size_t length = end - at;
		if (length == 2 && target[at] == '.' &&
		    target[at + 1] == '.') {
			if (depth == 0)
				return false;
			depth--;
		} else if (length != 0 &&
			   !(length == 1 && target[at] == '.')) {
			depth++;
			if (depth > MAX_BOOTSTRAP_DEPTH)
				return false;
		}
		if (end == target_length)
			break;
		at = end + 1;
	}
	return true;
}

static int hash_bounded_file(int fd, uint64_t expected_size,
			     uint64_t maximum_size, uint8_t digest[32],
			     uint8_t *retained)
{
	if (expected_size > maximum_size)
		return EFBIG;
	if (lseek(fd, 0, SEEK_SET) < 0)
		return errno;
	struct sha256_context hash;
	sha256_init(&hash);
	uint8_t buffer[128 * 1024];
	uint64_t received = 0;
	for (;;) {
		const ssize_t amount = read(fd, buffer, sizeof(buffer));
		if (amount < 0) {
			if (errno == EINTR)
				continue;
			return errno;
		}
		if (amount == 0)
			break;
		if ((uint64_t)amount > expected_size ||
		    received > expected_size - (uint64_t)amount)
			return ESTALE;
		if (retained)
			memcpy(retained + (size_t)received, buffer,
			       (size_t)amount);
		sha256_update(&hash, buffer, (size_t)amount);
		received += (uint64_t)amount;
	}
	if (received != expected_size)
		return ESTALE;
	sha256_final(&hash, digest);
	return 0;
}

static int inspect_bootstrap_git(const struct statx *source_root,
				 struct bootstrap_git_state *output)
{
	memset(output, 0, sizeof(*output));
	const int path_fd = open_bootstrap_entry(SOURCE_FD, ".git", O_PATH);
	if (path_fd < 0) {
		if (errno == ENOENT) {
			output->kind = BOOTSTRAP_GIT_ABSENT;
			return 0;
		}
		return errno;
	}
	int result = bootstrap_statx_fd(path_fd, &output->status);
	if (!result && !same_bootstrap_tree(source_root, &output->status))
		result = EXDEV;
	const mode_t type = output->status.stx_mode & S_IFMT;
	if (!result && type == S_IFDIR) {
		output->kind = BOOTSTRAP_GIT_DIRECTORY;
	} else if (!result && type == S_IFREG) {
		if (output->status.stx_size > MAX_BOOTSTRAP_GIT_POINTER_BYTES) {
			result = EFBIG;
		} else {
			const int readable = open_bootstrap_entry(
				SOURCE_FD, ".git", O_RDONLY);
			if (readable < 0) {
				result = errno;
			} else {
				struct statx readable_status;
				result = bootstrap_statx_fd(
					readable, &readable_status);
				if (!result && !same_statx_identity(
				    &output->status, &readable_status))
					result = ESTALE;
				if (!result)
					result = hash_bounded_file(
						readable,
						output->status.stx_size,
						MAX_BOOTSTRAP_GIT_POINTER_BYTES,
						output->digest,
						output->bytes);
				struct statx final_status;
				if (!result)
					result = bootstrap_statx_fd(
						readable, &final_status);
				if (!result && !same_statx_state(
				    &output->status, &final_status))
					result = ESTALE;
				const int close_error =
					close(readable) < 0 ? errno : 0;
				if (!result && close_error)
					result = close_error;
				if (!result) {
					output->kind = BOOTSTRAP_GIT_FILE;
					output->length =
						(size_t)output->status.stx_size;
				}
			}
		}
	} else if (!result) {
		result = EOPNOTSUPP;
	}
	const int close_error = close(path_fd) < 0 ? errno : 0;
	if (!result && close_error)
		result = close_error;
	return result;
}

static int verify_bootstrap_git(const struct statx *source_root,
				const struct bootstrap_git_state *expected)
{
	struct bootstrap_git_state current;
	const int result = inspect_bootstrap_git(source_root, &current);
	if (result)
		return result;
	if (current.kind != expected->kind)
		return ESTALE;
	if (current.kind == BOOTSTRAP_GIT_ABSENT)
		return 0;
	if (!same_statx_state(&current.status, &expected->status))
		return ESTALE;
	if (current.kind == BOOTSTRAP_GIT_FILE &&
	    (current.length != expected->length ||
	     memcmp(current.digest, expected->digest, 32) != 0 ||
	     memcmp(current.bytes, expected->bytes, current.length) != 0))
		return ESTALE;
	return 0;
}

static int empty_bootstrap_xattrs(int directory_fd, const char *name,
				  unsigned int flags)
{
	struct state_xattrs xattrs;
	const int result = read_xattrs_at(directory_fd, name, flags, &xattrs);
	if (result)
		return result;
	const bool empty = xattrs.count == 0;
	free_state_xattrs(&xattrs);
	return empty ? 0 : EOPNOTSUPP;
}

static bool empty_bootstrap_file_properties(
	const struct file_properties *properties)
{
	return properties->inode_flags == 0 &&
	       properties->fsx.fsx_xflags == 0 &&
	       properties->fsx.fsx_extsize == 0 &&
	       properties->fsx.fsx_projid == 0 &&
	       properties->fsx.fsx_cowextsize == 0;
}

static int validate_bootstrap_parent(void)
{
	struct stat status;
	if (fstat(PARENT_FD, &status) < 0)
		return errno;
	if (!S_ISDIR(status.st_mode) || (status.st_mode & 07777U) != 0700 ||
	    status.st_uid != geteuid() || status.st_gid != getegid())
		return EACCES;
	int result = empty_bootstrap_xattrs(PARENT_FD, "", AT_EMPTY_PATH);
	if (result)
		return result;
	struct file_properties properties;
	result = read_file_properties(PARENT_FD, &properties);
	if (result)
		return result;
	if (!empty_bootstrap_file_properties(&properties))
		return EOPNOTSUPP;
	uint8_t filesystem_uuid[BTRFS_FSID_SIZE];
	uint8_t metadata_uuid[BTRFS_FSID_SIZE];
	return inspect_filesystem(
		PARENT_FD, filesystem_uuid, metadata_uuid);
}

static int copy_bootstrap_file(
	int source_directory, int target_directory, const char *name,
	const char *semantic_path, const struct statx *expected,
	struct bootstrap_manifest *manifest)
{
	if (expected->stx_size > MAX_STATE_FILE_BYTES)
		return EFBIG;
	const int source = open_bootstrap_entry(
		source_directory, name, O_RDONLY);
	if (source < 0)
		return errno;
	struct statx opened;
	int result = bootstrap_statx_fd(source, &opened);
	if (!result && !same_statx_identity(expected, &opened))
		result = ESTALE;
	const int target = result ? -1 : openat(
		target_directory, name,
		O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW,
		0600);
	if (!result && target < 0)
		result = errno;

	/* Share extents when source and storage are one filesystem: no data is
	 * written and the run quota is charged nothing for unchanged bytes. The
	 * hash still reads the source, and verification rereads the target. */
	struct sha256_context content_hash;
	sha256_init(&content_hash);
	uint8_t buffer[128 * 1024];
	uint64_t copied = 0;
	bool cloned = false;
	uint8_t digest[32];
	if (!result && ioctl(target, FICLONE, source) == 0) {
		cloned = true;
		result = hash_bounded_file(source, expected->stx_size,
					   MAX_STATE_FILE_BYTES, digest, NULL);
		copied = expected->stx_size;
	} else if (!result && errno != EXDEV && errno != EOPNOTSUPP &&
		   errno != EINVAL) {
		result = errno;
	}
	while (!result && !cloned) {
		const ssize_t amount = read(source, buffer, sizeof(buffer));
		if (amount < 0) {
			if (errno == EINTR)
				continue;
			result = errno;
			break;
		}
		if (amount == 0)
			break;
		if ((uint64_t)amount > expected->stx_size ||
		    copied > expected->stx_size - (uint64_t)amount) {
			result = ESTALE;
			break;
		}
		sha256_update(&content_hash, buffer, (size_t)amount);
		size_t written = 0;
		while (written < (size_t)amount) {
			const ssize_t value = write(
				target, buffer + written,
				(size_t)amount - written);
			if (value < 0) {
				if (errno == EINTR)
					continue;
				result = errno;
				break;
			}
			if (value == 0) {
				result = EIO;
				break;
			}
			written += (size_t)value;
		}
		copied += (uint64_t)amount;
	}
	if (!result && copied != expected->stx_size)
		result = ESTALE;
	const mode_t admitted_mode = bootstrap_mode(expected);
	if (!result && storage_bootstrap && fchown(target, 1000, 1000) < 0)
		result = errno;
	if (!result && fchmod(target, admitted_mode) < 0)
		result = errno;

	struct statx source_after;
	if (!result)
		result = bootstrap_statx_fd(source, &source_after);
	if (!result && !same_statx_state(expected, &source_after))
		result = ESTALE;
	struct stat target_status;
	if (!result && fstat(target, &target_status) < 0)
		result = errno;
	if (!result &&
	    (!S_ISREG(target_status.st_mode) ||
	     (target_status.st_mode & 07777U) != admitted_mode ||
	     target_status.st_uid != bootstrap_uid() ||
	     target_status.st_gid != bootstrap_gid() ||
	     target_status.st_nlink != 1 ||
	     (uint64_t)target_status.st_size != copied))
		result = ESTALE;

	if (!result && !cloned)
		sha256_final(&content_hash, digest);
	const int target_close_error =
		target >= 0 && close(target) < 0 ? errno : 0;
	const int source_close_error = close(source) < 0 ? errno : 0;
	if (!result && target_close_error)
		result = target_close_error;
	if (!result && source_close_error)
		result = source_close_error;
	if (!result)
		result = bootstrap_manifest_entry(
			manifest, 'f', semantic_path, admitted_mode,
			copied, digest);
	return result;
}

static int copy_bootstrap_symlink(
	int source_directory, int target_directory, const char *name,
	const char *semantic_path, const struct statx *expected,
	struct bootstrap_manifest *manifest)
{
	if (expected->stx_size == 0 ||
	    expected->stx_size > MAX_STATE_SYMLINK_BYTES)
		return E2BIG;
	uint8_t target_bytes[MAX_STATE_SYMLINK_BYTES + 1];
	const ssize_t length = readlinkat(
		source_directory, name, (char *)target_bytes,
		MAX_STATE_SYMLINK_BYTES + 1);
	if (length < 0)
		return errno;
	if ((uint64_t)length != expected->stx_size ||
	    length > MAX_STATE_SYMLINK_BYTES)
		return ESTALE;
	if (!confined_bootstrap_symlink(
	    semantic_path, target_bytes, (size_t)length))
		return EXDEV;
	target_bytes[length] = '\0';
	if (symlinkat(
	    (const char *)target_bytes, target_directory, name) < 0)
		return errno;
	if (storage_bootstrap &&
	    fchownat(target_directory, name, 1000, 1000, AT_SYMLINK_NOFOLLOW) < 0)
		return errno;

	uint8_t digest[32];
	struct sha256_context hash;
	sha256_init(&hash);
	sha256_update(&hash, target_bytes, (size_t)length);
	sha256_final(&hash, digest);
	return bootstrap_manifest_entry(
		manifest, 'l', semantic_path, 0777,
		(uint64_t)length, digest);
}

static int copy_bootstrap_directory(
	int source_directory, int target_directory, const char *semantic_path,
	const struct statx *source_root, unsigned int depth,
	struct bootstrap_manifest *manifest);

static int copy_bootstrap_child_directory(
	int source_directory, int target_directory, const char *name,
	const char *semantic_path, const struct statx *source_root,
	const struct statx *expected, unsigned int depth,
	struct bootstrap_manifest *manifest)
{
	if (depth >= MAX_BOOTSTRAP_DEPTH)
		return ELOOP;
	const int source = open_bootstrap_entry(
		source_directory, name, O_RDONLY | O_DIRECTORY);
	if (source < 0)
		return errno;
	struct statx opened;
	int result = bootstrap_statx_fd(source, &opened);
	if (!result && (!same_statx_identity(expected, &opened) ||
			!same_bootstrap_tree(source_root, &opened)))
		result = ESTALE;
	if (!result && mkdirat(target_directory, name, 0700) < 0)
		result = errno;
	const int target = result ? -1 : open_bootstrap_entry(
		target_directory, name, O_RDONLY | O_DIRECTORY);
	if (!result && target < 0)
		result = errno;

	const mode_t admitted_mode = bootstrap_mode(expected);
	if (!result)
		result = bootstrap_manifest_entry(
			manifest, 'd', semantic_path, admitted_mode, 0, NULL);
	if (!result)
		result = copy_bootstrap_directory(
			source, target, semantic_path, source_root,
			depth + 1, manifest);
	if (!result && storage_bootstrap && fchown(target, 1000, 1000) < 0)
		result = errno;
	if (!result && fchmod(target, admitted_mode) < 0)
		result = errno;
	struct statx source_after;
	if (!result)
		result = bootstrap_statx_fd(source, &source_after);
	if (!result && !same_statx_state(expected, &source_after))
		result = ESTALE;
	const int target_close_error =
		target >= 0 && close(target) < 0 ? errno : 0;
	const int source_close_error = close(source) < 0 ? errno : 0;
	if (!result && target_close_error)
		result = target_close_error;
	if (!result && source_close_error)
		result = source_close_error;
	return result;
}

static int copy_bootstrap_directory(
	int source_directory, int target_directory, const char *semantic_path,
	const struct statx *source_root, unsigned int depth,
	struct bootstrap_manifest *manifest)
{
	struct statx directory_before;
	int result = bootstrap_statx_fd(
		source_directory, &directory_before);
	if (result)
		return result;
	if (!same_bootstrap_tree(source_root, &directory_before))
		return EXDEV;

	char **names;
	size_t name_count;
	result = read_bootstrap_names(
		source_directory, &names, &name_count);
	if (result)
		return result;
	for (size_t index = 0; index < name_count && !result; index++) {
		const char *name = names[index];
		if (strcmp(name, ".git") == 0) {
			if (depth == 0)
				continue;
			result = EACCES;
			break;
		}
		char child_path[MAX_STATE_PATH_BYTES + 1];
		result = bootstrap_join_path(
			semantic_path, name, child_path);
		if (result)
			break;
		if (excluded(child_path)) {
			manifest->excluded++;
			continue;
		}
		const int path_fd = open_bootstrap_entry(
			source_directory, name, O_PATH);
		if (path_fd < 0) {
			result = errno;
			break;
		}
		struct statx before;
		result = bootstrap_statx_fd(path_fd, &before);
		if (!result && !same_bootstrap_tree(source_root, &before))
			result = EXDEV;
		const mode_t type = before.stx_mode & S_IFMT;
		if (!result && type != S_IFREG && type != S_IFDIR &&
		    type != S_IFLNK)
			result = EOPNOTSUPP;
		if (!result && !(storage_bootstrap
				 ? storage_readable(&before)
				 : admitted_bootstrap_mode(type, before.stx_mode)))
			result = EACCES;
		if (!result && type == S_IFREG)
			result = copy_bootstrap_file(
				source_directory, target_directory, name,
				child_path, &before, manifest);
		else if (!result && type == S_IFDIR)
			result = copy_bootstrap_child_directory(
				source_directory, target_directory, name,
				child_path, source_root, &before, depth,
				manifest);
		else if (!result && type == S_IFLNK)
			result = copy_bootstrap_symlink(
				source_directory, target_directory, name,
				child_path, &before, manifest);
		else if (!result)
			result = EOPNOTSUPP;

		struct statx after;
		if (!result)
			result = bootstrap_statx_fd(path_fd, &after);
		if (!result && !same_statx_state(&before, &after))
			result = ESTALE;
		const int close_error = close(path_fd) < 0 ? errno : 0;
		if (!result && close_error)
			result = close_error;
	}
	free_bootstrap_names(names, name_count);
	struct statx directory_after;
	if (!result)
		result = bootstrap_statx_fd(
			source_directory, &directory_after);
	if (!result &&
	    !same_statx_state(&directory_before, &directory_after))
		result = ESTALE;
	return result;
}

static int verify_bootstrap_inode_common(
	int parent_fd, const char *name, const struct statx *state,
	mode_t expected_type)
{
	if ((state->stx_mode & S_IFMT) != expected_type ||
	    state->stx_uid != bootstrap_uid() || state->stx_gid != bootstrap_gid() ||
	    (state->stx_mode & 07000U) != 0)
		return ESTALE;
	const unsigned int flags = expected_type == S_IFLNK
		? AT_SYMLINK_NOFOLLOW
		: 0;
	int result = empty_bootstrap_xattrs(parent_fd, name, flags);
	if (result)
		return result;
	if (expected_type == S_IFLNK)
		return 0;
	const int readable = open_bootstrap_entry(
		parent_fd, name,
		expected_type == S_IFDIR
			? O_RDONLY | O_DIRECTORY
			: O_RDONLY);
	if (readable < 0)
		return errno;
	struct file_properties properties;
	result = read_file_properties(readable, &properties);
	if (!result && !empty_bootstrap_file_properties(&properties))
		result = EOPNOTSUPP;
	const int close_error = close(readable) < 0 ? errno : 0;
	if (!result && close_error)
		result = close_error;
	return result;
}

static int verify_bootstrap_directory(
	int directory_fd, const char *semantic_path,
	const struct statx *target_root, unsigned int depth,
	struct bootstrap_manifest *manifest)
{
	if (depth > MAX_BOOTSTRAP_DEPTH)
		return ELOOP;
	struct statx directory_before;
	int result = bootstrap_statx_fd(
		directory_fd, &directory_before);
	if (result)
		return result;
	if (!same_bootstrap_tree(target_root, &directory_before))
		return EXDEV;

	char **names;
	size_t name_count;
	result = read_bootstrap_names(directory_fd, &names, &name_count);
	if (result)
		return result;
	for (size_t index = 0; index < name_count && !result; index++) {
		const char *name = names[index];
		if (strcmp(name, ".git") == 0) {
			result = EACCES;
			break;
		}
		char child_path[MAX_STATE_PATH_BYTES + 1];
		result = bootstrap_join_path(
			semantic_path, name, child_path);
		if (result)
			break;
		const int path_fd = open_bootstrap_entry(
			directory_fd, name, O_PATH);
		if (path_fd < 0) {
			result = errno;
			break;
		}
		struct statx before;
		result = bootstrap_statx_fd(path_fd, &before);
		if (!result && !same_bootstrap_tree(target_root, &before))
			result = EXDEV;
		const mode_t type = before.stx_mode & S_IFMT;
		if (!result && type != S_IFREG && type != S_IFDIR &&
		    type != S_IFLNK)
			result = EOPNOTSUPP;
		if (!result)
			result = verify_bootstrap_inode_common(
				directory_fd, name, &before, type);
		if (!result && type == S_IFREG) {
			if (before.stx_nlink != 1 ||
			    before.stx_size > MAX_STATE_FILE_BYTES) {
				result = EOPNOTSUPP;
			} else {
				const int file = open_bootstrap_entry(
					directory_fd, name, O_RDONLY);
				if (file < 0) {
					result = errno;
				} else {
					uint8_t digest[32];
					if (!result)
						result = hash_bounded_file(
							file,
							before.stx_size,
							MAX_STATE_FILE_BYTES,
							digest, NULL);
					const int close_error =
						close(file) < 0 ? errno : 0;
					if (!result && close_error)
						result = close_error;
					if (!result)
						result = bootstrap_manifest_entry(
							manifest, 'f',
							child_path,
							before.stx_mode,
							before.stx_size,
							digest);
				}
			}
		} else if (!result && type == S_IFDIR) {
			const int child = open_bootstrap_entry(
				directory_fd, name,
				O_RDONLY | O_DIRECTORY);
			if (child < 0) {
				result = errno;
			} else {
				result = bootstrap_manifest_entry(
					manifest, 'd', child_path,
					before.stx_mode, 0, NULL);
				if (!result)
					result = verify_bootstrap_directory(
						child, child_path,
						target_root, depth + 1,
						manifest);
				const int close_error =
					close(child) < 0 ? errno : 0;
				if (!result && close_error)
					result = close_error;
			}
		} else if (!result && type == S_IFLNK) {
			if (before.stx_size == 0 ||
			    before.stx_size > MAX_STATE_SYMLINK_BYTES) {
				result = E2BIG;
			} else {
				uint8_t target[MAX_STATE_SYMLINK_BYTES + 1];
				const ssize_t length = readlinkat(
					directory_fd, name, (char *)target,
					MAX_STATE_SYMLINK_BYTES + 1);
				if (length < 0)
					result = errno;
				else if ((uint64_t)length != before.stx_size)
					result = ESTALE;
				else if (!confined_bootstrap_symlink(
				    child_path, target, (size_t)length))
					result = EXDEV;
				else {
					struct sha256_context hash;
					uint8_t digest[32];
					sha256_init(&hash);
					sha256_update(
						&hash, target, (size_t)length);
					sha256_final(&hash, digest);
					result = bootstrap_manifest_entry(
						manifest, 'l', child_path,
						0777, (uint64_t)length,
						digest);
				}
			}
		} else if (!result) {
			result = EOPNOTSUPP;
		}
		struct statx after;
		if (!result)
			result = bootstrap_statx_fd(path_fd, &after);
		if (!result && !same_statx_state(&before, &after))
			result = ESTALE;
		const int close_error = close(path_fd) < 0 ? errno : 0;
		if (!result && close_error)
			result = close_error;
	}
	free_bootstrap_names(names, name_count);
	struct statx directory_after;
	if (!result)
		result = bootstrap_statx_fd(
			directory_fd, &directory_after);
	if (!result &&
	    !same_statx_state(&directory_before, &directory_after))
		result = ESTALE;
	return result;
}

static void print_bootstrap_source_identity(const struct statx *state)
{
	printf("{\"inode\":\"%" PRIu64 "\","
	       "\"subvolumeId\":\"%" PRIu64 "\","
	       "\"mountId\":\"%" PRIu64 "\","
	       "\"deviceMajor\":\"%u\",\"deviceMinor\":\"%u\","
	       "\"mode\":%u,\"uid\":\"%u\",\"gid\":\"%u\"}",
	       (uint64_t)state->stx_ino,
	       (uint64_t)state->stx_subvol,
	       (uint64_t)state->stx_mnt_id,
	       state->stx_dev_major,
	       state->stx_dev_minor,
	       (unsigned int)(state->stx_mode & 07777U),
	       state->stx_uid,
	       state->stx_gid);
}

static void print_bootstrap_git(
	const struct bootstrap_git_state *git)
{
	if (git->kind == BOOTSTRAP_GIT_ABSENT) {
		printf("{\"kind\":\"absent\"}");
		return;
	}
	printf("{\"kind\":\"%s\",\"identity\":",
	       git->kind == BOOTSTRAP_GIT_DIRECTORY
		       ? "directory"
		       : "file");
	print_bootstrap_source_identity(&git->status);
	if (git->kind == BOOTSTRAP_GIT_FILE) {
		printf(",\"bytesBase64\":\"");
		print_base64(git->bytes, git->length);
		printf("\",\"bytes\":%zu,\"sha256\":\"sha256:",
		       git->length);
		print_sha256(git->digest);
		putchar('"');
	}
	putchar('}');
}

static void print_bootstrap_result(
	const struct inspected_subvolume *target,
	const struct statx *source_root,
	const struct bootstrap_git_state *git,
	const struct bootstrap_manifest *manifest,
	const uint8_t manifest_digest[32])
{
	char filesystem_uuid[37];
	char metadata_uuid[37];
	char subvolume_uuid[37];
	char parent_uuid[37];
	char received_uuid[37];
	format_uuid(target->filesystem_uuid, filesystem_uuid);
	format_uuid(target->metadata_uuid, metadata_uuid);
	format_uuid(target->subvolume.uuid, subvolume_uuid);
	format_uuid(target->subvolume.parent_uuid, parent_uuid);
	format_uuid(target->subvolume.received_uuid, received_uuid);

	printf("{\"ok\":true,\"operation\":\"bootstrap\","
	       "\"format\":\"pi-workflow-btrfs-inspection\","
	       "\"filesystemUuid\":\"%s\","
	       "\"metadataUuid\":\"%s\","
	       "\"subvolumeUuid\":\"%s\","
	       "\"parentUuid\":\"%s\","
	       "\"receivedUuid\":\"%s\",\"readOnly\":true,"
	       "\"subvolumeId\":\"%" PRIu64 "\","
	       "\"generation\":\"%" PRIu64 "\","
	       "\"changeTransaction\":\"%" PRIu64 "\","
	       "\"creationTransaction\":\"%" PRIu64 "\","
	       "\"rootItemFlags\":\"%" PRIu64 "\","
	       "\"createIoctlErrno\":0,\"sourceRoot\":",
	       filesystem_uuid,
	       metadata_uuid,
	       subvolume_uuid,
	       parent_uuid,
	       received_uuid,
	       (uint64_t)target->subvolume.treeid,
	       (uint64_t)target->subvolume.generation,
	       (uint64_t)target->subvolume.ctransid,
	       (uint64_t)target->subvolume.otransid,
	       (uint64_t)target->subvolume.flags);
	print_bootstrap_source_identity(source_root);
	printf(",\"rootGit\":");
	print_bootstrap_git(git);
	printf(",\"construction\":{"
	       "\"format\":\"pi-workflow-btrfs-bootstrap-construction\","
	       "\"entries\":\"%" PRIu64 "\","
	       "\"directories\":\"%" PRIu64 "\","
	       "\"files\":\"%" PRIu64 "\","
	       "\"symlinks\":\"%" PRIu64 "\","
	       "\"bytes\":\"%" PRIu64 "\","
	       "\"excluded\":\"%" PRIu64 "\","
	       "\"manifestHash\":\"sha256:",
	       manifest->entries,
	       manifest->directories,
	       manifest->files,
	       manifest->symlinks,
	       manifest->bytes,
	       manifest->excluded);
	print_sha256(manifest_digest);
	printf("\"}}\n");
}

static int command_bootstrap(int argc, char **argv)
{
	storage_bootstrap = strcmp(argv[1], "bootstrap-storage") == 0;
	if ((!storage_bootstrap && argc != 3) ||
	    (storage_bootstrap && ((argc != 5 && argc != 6) || geteuid() != 0 || !workflow_valid_run_id(argv[3]) ||
	      (argc == 6 && strcmp(argv[5], "unlimited")))) ||
	    !valid_object_name(argv[2])) {
		print_error("bootstrap", EINVAL);
		return 1;
	}
	int error = storage_bootstrap ? read_exclusions(argv[4]) : 0;
	if (!error)
		error = validate_bootstrap_parent();
	if (error) {
		print_error("bootstrap", error);
		return 1;
	}

	struct statx source_before;
	error = bootstrap_statx_fd(SOURCE_FD, &source_before);
	if (error || !S_ISDIR(source_before.stx_mode) ||
	    !(storage_bootstrap
	      ? storage_readable(&source_before)
	      : admitted_bootstrap_mode(S_IFDIR, source_before.stx_mode))) {
		print_error("bootstrap", error ? error : EACCES);
		return 1;
	}
	struct bootstrap_git_state git;
	error = inspect_bootstrap_git(&source_before, &git);
	if (!error && storage_bootstrap && git.kind != BOOTSTRAP_GIT_ABSENT &&
	    !storage_readable(&git.status))
		error = EACCES;
	if (error) {
		print_error("bootstrap", error);
		return 1;
	}

	uint8_t parent_filesystem[BTRFS_FSID_SIZE];
	uint8_t parent_metadata[BTRFS_FSID_SIZE];
	error = inspect_filesystem(
		PARENT_FD, parent_filesystem, parent_metadata);
	if (error) {
		print_error("bootstrap", error);
		return 1;
	}
	const mode_t old_mask = umask(077);
	struct btrfs_ioctl_vol_args_v2 arguments = {0};
	uint8_t inheritance_bytes[sizeof(struct btrfs_qgroup_inherit) + sizeof(uint64_t)] = {0};
	if (storage_bootstrap && argc == 5) {
		char uuid[37]; format_uuid(parent_filesystem, uuid);
		uint64_t qgroup;
		error = workflow_run_qgroup_id(argv[3], uuid, &qgroup);
		if (error) { umask(old_mask); print_error("bootstrap", error); return 1; }
		struct btrfs_qgroup_inherit *inheritance = (struct btrfs_qgroup_inherit *)inheritance_bytes;
		inheritance->num_qgroups = 1; inheritance->qgroups[0] = qgroup;
		arguments.flags = BTRFS_SUBVOL_QGROUP_INHERIT;
		arguments.size = sizeof(inheritance_bytes);
		arguments.qgroup_inherit = inheritance;
	}
	memcpy(arguments.name, argv[2], strlen(argv[2]) + 1);
	if (ioctl(PARENT_FD, BTRFS_IOC_SUBVOL_CREATE_V2, &arguments) < 0)
		error = errno;
	umask(old_mask);
	if (error) {
		print_error("bootstrap", error);
		return 1;
	}

	const int target_fd = open_child(PARENT_FD, argv[2]);
	if (target_fd < 0) {
		print_error("bootstrap", errno);
		return 1;
	}
	struct inspected_subvolume created;
	error = inspect_subvolume(target_fd, &created);
	if (!error &&
	    (memcmp(created.filesystem_uuid, parent_filesystem,
		    BTRFS_FSID_SIZE) != 0 ||
	     memcmp(created.metadata_uuid, parent_metadata,
		    BTRFS_FSID_SIZE) != 0 ||
	     !uuid_is_zero(created.subvolume.parent_uuid) ||
	     !uuid_is_zero(created.subvolume.received_uuid) ||
	     created.subvolume_flags != 0))
		error = ESTALE;
	struct statx target_root;
	if (!error)
		error = bootstrap_statx_fd(target_fd, &target_root);
	if (!error &&
	    (!S_ISDIR(target_root.stx_mode) ||
	     target_root.stx_subvol != created.subvolume.treeid))
		error = ESTALE;

	struct bootstrap_manifest expected;
	bootstrap_manifest_init(&expected);
	if (!error)
		error = bootstrap_manifest_entry(
			&expected, 'd', "",
			bootstrap_mode(&source_before), 0, NULL);
	if (!error)
		error = copy_bootstrap_directory(
			SOURCE_FD, target_fd, "", &source_before, 0,
			&expected);
	if (!error && storage_bootstrap && fchown(target_fd, 1000, 1000) < 0)
		error = errno;
	if (!error &&
	    fchmod(target_fd, bootstrap_mode(&source_before)) < 0)
		error = errno;
	/* The new tree is still private and unadmitted. Commit all its data and
	 * metadata once below, before sealing it, rather than fsyncing every
	 * imported file and directory. No receipt precedes that commit. */

	struct statx source_after;
	if (!error)
		error = bootstrap_statx_fd(SOURCE_FD, &source_after);
	if (!error && !same_statx_state(&source_before, &source_after))
		error = ESTALE;
	if (!error)
		error = verify_bootstrap_git(&source_before, &git);
	if (!error && ioctl(target_fd, BTRFS_IOC_SYNC) < 0)
		error = errno;

	uint64_t flags = 0;
	if (!error && ioctl(target_fd, BTRFS_IOC_SUBVOL_GETFLAGS, &flags) < 0)
		error = errno;
	if (!error && flags != 0)
		error = EOPNOTSUPP;
	if (!error) {
		flags = BTRFS_SUBVOL_RDONLY;
		if (ioctl(target_fd, BTRFS_IOC_SUBVOL_SETFLAGS, &flags) < 0)
			error = errno;
	}
	if (!error && ioctl(PARENT_FD, BTRFS_IOC_SYNC) < 0)
		error = errno;

	struct inspected_subvolume frozen;
	if (!error)
		error = inspect_subvolume(target_fd, &frozen);
	if (!error &&
	    (memcmp(frozen.filesystem_uuid, parent_filesystem,
		    BTRFS_FSID_SIZE) != 0 ||
	     memcmp(frozen.metadata_uuid, parent_metadata,
		    BTRFS_FSID_SIZE) != 0 ||
	     memcmp(frozen.subvolume.uuid, created.subvolume.uuid,
		    BTRFS_UUID_SIZE) != 0 ||
	     !uuid_is_zero(frozen.subvolume.parent_uuid) ||
	     !uuid_is_zero(frozen.subvolume.received_uuid) ||
	     frozen.subvolume_flags != BTRFS_SUBVOL_RDONLY))
		error = ESTALE;
	struct btrfs_ioctl_get_subvol_rootref_args references = {0};
	if (!error) {
		const int value = ioctl(
			target_fd, BTRFS_IOC_GET_SUBVOL_ROOTREF,
			&references);
		if (value < 0 && errno != EOVERFLOW)
			error = errno;
		else if (references.num_items != 0)
			error = EXDEV;
	}

	const int verification_fd = error
		? -1
		: open_child(PARENT_FD, argv[2]);
	if (!error && verification_fd < 0)
		error = errno;
	struct statx frozen_root;
	if (!error)
		error = bootstrap_statx_fd(verification_fd, &frozen_root);
	if (!error &&
	    (!same_bootstrap_tree(&target_root, &frozen_root) ||
	     frozen_root.stx_subvol != frozen.subvolume.treeid ||
	     frozen_root.stx_uid != bootstrap_uid() ||
	     frozen_root.stx_gid != bootstrap_gid() ||
	     (frozen_root.stx_mode & 07777U) !=
		     bootstrap_mode(&source_before)))
		error = ESTALE;
	if (!error)
		error = empty_bootstrap_xattrs(
			verification_fd, "", AT_EMPTY_PATH);
	struct file_properties root_properties;
	if (!error)
		error = read_file_properties(
			verification_fd, &root_properties);
	if (!error && !empty_bootstrap_file_properties(&root_properties))
		error = EOPNOTSUPP;

	struct bootstrap_manifest observed;
	bootstrap_manifest_init(&observed);
	if (!error)
		error = bootstrap_manifest_entry(
			&observed, 'd', "", frozen_root.stx_mode, 0, NULL);
	if (!error)
		error = verify_bootstrap_directory(
			verification_fd, "", &frozen_root, 0, &observed);
	uint8_t expected_digest[32];
	uint8_t observed_digest[32];
	if (!error) {
		sha256_final(&expected.hash, expected_digest);
		sha256_final(&observed.hash, observed_digest);
		if (memcmp(expected_digest, observed_digest, 32) != 0 ||
		    expected.entries != observed.entries ||
		    expected.directories != observed.directories ||
		    expected.files != observed.files ||
		    expected.symlinks != observed.symlinks ||
		    expected.bytes != observed.bytes) {
			error = EIO;
		}
	}

	const int verification_close_error =
		verification_fd >= 0 && close(verification_fd) < 0 ? errno : 0;
	const int target_close_error = close(target_fd) < 0 ? errno : 0;
	if (!error && verification_close_error)
		error = verification_close_error;
	if (!error && target_close_error)
		error = target_close_error;
	if (error) {
		print_error("bootstrap", error);
		return 1;
	}
	observed.excluded = expected.excluded;
	print_bootstrap_result(
		&frozen, &source_before, &git, &observed,
		observed_digest);
	return 0;
}

struct tree_walk {
	const struct statx *root;
	uint64_t subvolume;
	uint64_t entries;
	uint64_t bytes;
	uint64_t excluded;
};

static void print_json_path(const char *path)
{
	putchar('"');
	for (const char *cursor = path; *cursor; cursor++) {
		if (*cursor == '"' || *cursor == '\\')
			putchar('\\');
		putchar(*cursor);
	}
	putchar('"');
}

/* Pre-order, bytewise-sorted walk of one held immutable tree. Each entry goes
 * through the same inspect_one_path as `state`, so every emitted line equals
 * that verb's answer for the path. Excluded paths are neither inspected nor
 * descended into. */
static int walk_tree(int directory_fd, const char *prefix,
		     unsigned int depth, struct tree_walk *walk)
{
	if (depth > MAX_BOOTSTRAP_DEPTH)
		return ELOOP;
	char **names;
	size_t count;
	int result = read_bootstrap_names(directory_fd, &names, &count);
	if (result)
		return result;
	for (size_t index = 0; index < count && !result; index++) {
		char path[MAX_STATE_PATH_BYTES + 1];
		result = bootstrap_join_path(prefix, names[index], path);
		if (result)
			break;
		if (excluded(path)) {
			walk->excluded++;
			continue;
		}
		if (++walk->entries > MAX_BOOTSTRAP_ENTRIES) {
			result = E2BIG;
			break;
		}
		struct inspected_path_state state;
		result = inspect_one_path(walk->root, walk->subvolume, path,
					  false, &state);
		if (result)
			break;
		if (state.kind == PATH_STATE_ABSENT)
			result = ESTALE;
		if (!result && state.kind == PATH_STATE_FILE) {
			const uint64_t size = state.status.stx_size;
			if (size > MAX_BOOTSTRAP_AGGREGATE_BYTES - walk->bytes)
				result = EFBIG;
			else
				walk->bytes += size;
		}
		if (!result) {
			printf("{\"path\":");
			print_json_path(path);
			printf(",\"state\":");
			print_state_object(&state);
			printf("}\n");
		}
		if (!result && state.kind == PATH_STATE_DIRECTORY) {
			const int child = open_bootstrap_entry(
				directory_fd, names[index],
				O_RDONLY | O_DIRECTORY);
			if (child < 0) {
				result = errno;
			} else {
				struct statx opened;
				result = statx_fd(child, &opened);
				if (!result && !same_statx_identity(
					    &state.status, &opened))
					result = ESTALE;
				if (!result)
					result = walk_tree(child, path,
							   depth + 1, walk);
				if (close(child) < 0 && !result)
					result = errno;
			}
		}
		free_inspected_path_state(&state);
	}
	free_bootstrap_names(names, count);
	return result;
}

/* tree FS META SUBVOLUME PARENT RECEIVED 1 EXCLUSIONS: one line per entry,
 * then one summary line carrying the root state, or one error line. The
 * authority is checked before and after; nothing in between may change. */
static int command_tree(int argc, char **argv)
{
	if (argc != 9) {
		print_error("tree", EINVAL);
		return 1;
	}
	struct inspected_subvolume before;
	struct statx root_before;
	int error = read_exclusions(argv[8]);
	if (!error)
		error = validate_expected_immutable_authority(argv, &before);
	if (!error)
		error = statx_fd(SOURCE_FD, &root_before);
	if (!error && (!S_ISDIR(root_before.stx_mode) ||
		       root_before.stx_subvol != before.subvolume.treeid))
		error = ESTALE;
	struct inspected_path_state root;
	if (!error)
		error = inspect_one_path(&root_before, before.subvolume.treeid,
					 NULL, true, &root);
	if (error) {
		print_error("tree", error);
		return 1;
	}
	struct tree_walk walk = {
		.root = &root_before,
		.subvolume = before.subvolume.treeid,
	};
	error = walk_tree(SOURCE_FD, "", 0, &walk);
	struct inspected_subvolume after;
	struct statx root_after;
	if (!error)
		error = validate_expected_immutable_authority(argv, &after);
	if (!error)
		error = statx_fd(SOURCE_FD, &root_after);
	if (!error && (!same_subvolume_inspection(&before, &after) ||
		       !same_statx_state(&root_before, &root_after)))
		error = ESTALE;
	if (error) {
		free_inspected_path_state(&root);
		print_error("tree", error);
		return 1;
	}
	printf("{\"ok\":true,\"operation\":\"tree\",\"root\":");
	print_state_object(&root);
	printf(",\"entries\":\"%" PRIu64 "\",\"bytes\":\"%" PRIu64
	       "\",\"excluded\":\"%" PRIu64 "\"}\n",
	       walk.entries, walk.bytes, walk.excluded);
	free_inspected_path_state(&root);
	return 0;
}

static int command_inspect(void)
{
	struct inspected_subvolume inspected;
	const int error = inspect_subvolume(SOURCE_FD, &inspected);
	if (error) {
		print_error("inspect", error);
		return 1;
	}
	print_inspection("inspect", &inspected, -1);
	return 0;
}

static int command_store(int argc, char **argv)
{
	const char *operation = "store";
	if (argc != 4 || geteuid() != 0) {
		print_error(operation, argc == 4 ? EPERM : EINVAL);
		return 1;
	}

	uint8_t expected_filesystem[BTRFS_FSID_SIZE];
	uint8_t expected_metadata[BTRFS_FSID_SIZE];
	if (!parse_uuid(argv[2], expected_filesystem) ||
	    !parse_uuid(argv[3], expected_metadata)) {
		print_error(operation, EINVAL);
		return 1;
	}
	/* Creation and the following child open must share a parent that an
	 * ordinary caller cannot rename entries in. Filesystem identity alone
	 * does not establish that custody. Check before the creating ioctl. */
	struct stat parent_status;
	if (fstat(SOURCE_FD, &parent_status) < 0) {
		print_error(operation, errno);
		return 1;
	}
	if (!S_ISDIR(parent_status.st_mode) ||
	    parent_status.st_uid != 0 || parent_status.st_gid != 0 ||
	    (parent_status.st_mode & 0022U) != 0) {
		print_error(operation, EACCES);
		return 1;
	}
	uint8_t filesystem_uuid[BTRFS_FSID_SIZE];
	uint8_t metadata_uuid[BTRFS_FSID_SIZE];
	int error = inspect_filesystem(
		SOURCE_FD, filesystem_uuid, metadata_uuid);
	if (error ||
	    memcmp(filesystem_uuid, expected_filesystem,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(metadata_uuid, expected_metadata,
		   BTRFS_FSID_SIZE) != 0) {
		print_error(operation, error ? error : ESTALE);
		return 1;
	}

	const mode_t old_mask = umask(077);
	struct btrfs_ioctl_vol_args_v2 arguments = {0};
	memcpy(arguments.name, WORKFLOW_STORE_NAME,
	       sizeof(WORKFLOW_STORE_NAME));
	bool created = true;
	if (ioctl(SOURCE_FD, BTRFS_IOC_SUBVOL_CREATE_V2, &arguments) < 0) {
		error = errno;
		created = false;
	}
	umask(old_mask);
	if (error && error != EEXIST) {
		print_error(operation, error);
		return 1;
	}
	if (error == EEXIST)
		error = 0;

	const int store_fd = open_child(SOURCE_FD, WORKFLOW_STORE_NAME);
	if (store_fd < 0) {
		print_error(operation, errno);
		return 1;
	}
	if (created &&
	    (fchown(store_fd, 0, 0) < 0 ||
	     fchmod(store_fd, 0700) < 0 ||
	     fsync(store_fd) < 0 ||
	     fsync(SOURCE_FD) < 0))
		error = errno;

	struct inspected_subvolume store;
	struct stat status;
	if (!error)
		error = inspect_subvolume(store_fd, &store);
	if (!error && fstat(store_fd, &status) < 0)
		error = errno;
	if (!error &&
	    (memcmp(store.filesystem_uuid, expected_filesystem,
		    BTRFS_FSID_SIZE) != 0 ||
	     memcmp(store.metadata_uuid, expected_metadata,
		    BTRFS_FSID_SIZE) != 0 ||
	     !uuid_is_zero(store.subvolume.parent_uuid) ||
	     !uuid_is_zero(store.subvolume.received_uuid) ||
	     store.subvolume_flags != 0 ||
	     status.st_uid != 0 ||
	     status.st_gid != 0 ||
	     (status.st_mode & 07777U) != 0700))
		error = ESTALE;
	const int close_error = close(store_fd) < 0 ? errno : 0;
	if (error || close_error) {
		print_error(operation, error ? error : close_error);
		return 1;
	}
	printf("{\"ok\":true,\"operation\":\"store\",\"created\":%s}\n",
	       created ? "true" : "false");
	return 0;
}

static int command_path_identity(void)
{
	struct statx state;
	const int error = bootstrap_statx_fd(SOURCE_FD, &state);
	if (error || !S_ISDIR(state.stx_mode)) {
		print_error("path-identity", error ? error : ENOTDIR);
		return 1;
	}
	printf("{\"ok\":true,\"operation\":\"path-identity\","
	       "\"identity\":");
	print_bootstrap_source_identity(&state);
	printf("}\n");
	return 0;
}

static int command_snapshot(int argc, char **argv)
{
	uint64_t qgroup_id = 0;
	if ((argc != 8 && argc != 9) || !valid_object_name(argv[2]) ||
	    (argc == 9 && !workflow_valid_run_id(argv[8]))) {
		print_error("snapshot", EINVAL);
		return 1;
	}

	uint8_t expected_filesystem[BTRFS_FSID_SIZE];
	uint8_t expected_metadata[BTRFS_FSID_SIZE];
	uint8_t expected_source[BTRFS_UUID_SIZE];
	if (!parse_uuid(argv[3], expected_filesystem) ||
	    !parse_uuid(argv[4], expected_metadata) ||
	    !parse_uuid(argv[5], expected_source) ||
	    (strcmp(argv[6], "0") != 0 && strcmp(argv[6], "1") != 0) ||
	    (strcmp(argv[7], "0") != 0 && strcmp(argv[7], "1") != 0)) {
		print_error("snapshot", EINVAL);
		return 1;
	}
	if (argc == 9) {
		const int qgroup_error = workflow_run_qgroup_id(
			argv[8], argv[3], &qgroup_id);
		if (qgroup_error) {
			print_error("snapshot", qgroup_error);
			return 1;
		}
	}
	const bool expected_source_read_only = strcmp(argv[6], "1") == 0;
	const bool target_read_only = strcmp(argv[7], "1") == 0;

	struct inspected_subvolume source;
	int error = inspect_subvolume(SOURCE_FD, &source);
	if (error) {
		print_error("snapshot", error);
		return 1;
	}
	if (memcmp(source.filesystem_uuid, expected_filesystem,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(source.metadata_uuid, expected_metadata,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(source.subvolume.uuid, expected_source,
		   BTRFS_UUID_SIZE) != 0 ||
	    !uuid_is_zero(source.subvolume.received_uuid) ||
	    !!(source.subvolume_flags & BTRFS_SUBVOL_RDONLY) !=
		    expected_source_read_only) {
		print_error("snapshot", ESTALE);
		return 1;
	}

	uint8_t parent_filesystem[BTRFS_FSID_SIZE];
	uint8_t parent_metadata[BTRFS_FSID_SIZE];
	error = inspect_filesystem(PARENT_FD, parent_filesystem, parent_metadata);
	if (error) {
		print_error("snapshot", error);
		return 1;
	}
	if (memcmp(parent_filesystem, expected_filesystem,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(parent_metadata, expected_metadata,
		   BTRFS_FSID_SIZE) != 0) {
		print_error("snapshot", EXDEV);
		return 1;
	}

	struct btrfs_ioctl_vol_args_v2 arguments = {0};
	arguments.fd = SOURCE_FD;
	arguments.flags = target_read_only ? BTRFS_SUBVOL_RDONLY : 0;
	uint8_t inheritance_bytes[
		sizeof(struct btrfs_qgroup_inherit) + sizeof(uint64_t)
	] = {0};
	struct btrfs_qgroup_inherit *inheritance =
		(struct btrfs_qgroup_inherit *)inheritance_bytes;
	if (qgroup_id != 0) {
		inheritance->num_qgroups = 1;
		inheritance->qgroups[0] = qgroup_id;
		arguments.flags |= BTRFS_SUBVOL_QGROUP_INHERIT;
		arguments.size = sizeof(inheritance_bytes);
		arguments.qgroup_inherit = inheritance;
	}
	memcpy(arguments.name, argv[2], strlen(argv[2]) + 1);

	int snapshot_ioctl_errno = 0;
	if (ioctl(PARENT_FD, BTRFS_IOC_SNAP_CREATE_V2, &arguments) < 0)
		snapshot_ioctl_errno = errno;

	const int target_fd = open_child(PARENT_FD, argv[2]);
	if (target_fd < 0) {
		print_error("snapshot",
			    snapshot_ioctl_errno ? snapshot_ioctl_errno : errno);
		return 1;
	}

	struct inspected_subvolume target;
	error = inspect_subvolume(target_fd, &target);
	const int close_error = close(target_fd) < 0 ? errno : 0;
	if (error || close_error) {
		print_error("snapshot", error ? error : close_error);
		return 1;
	}
	if (memcmp(target.filesystem_uuid, expected_filesystem,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(target.metadata_uuid, expected_metadata,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(target.subvolume.parent_uuid, expected_source,
		   BTRFS_UUID_SIZE) != 0 ||
	    memcmp(target.subvolume.uuid, expected_source,
		   BTRFS_UUID_SIZE) == 0 ||
	    !uuid_is_zero(target.subvolume.received_uuid) ||
	    !!(target.subvolume_flags & BTRFS_SUBVOL_RDONLY) !=
		    target_read_only) {
		print_error("snapshot", ESTALE);
		return 1;
	}

	print_inspection("snapshot", &target, snapshot_ioctl_errno);
	return 0;
}

static int command_sync(void)
{
	uint8_t filesystem_uuid[BTRFS_FSID_SIZE];
	uint8_t metadata_uuid[BTRFS_FSID_SIZE];
	const int inspection_error = inspect_filesystem(
		SOURCE_FD, filesystem_uuid, metadata_uuid);
	if (inspection_error) {
		print_error("sync", inspection_error);
		return 1;
	}
	if (ioctl(SOURCE_FD, BTRFS_IOC_SYNC) < 0) {
		print_error("sync", errno);
		return 1;
	}
	printf("{\"ok\":true,\"operation\":\"sync\"}\n");
	return 0;
}

static int command_children(void)
{
	struct inspected_subvolume source;
	const int inspection_error = inspect_subvolume(SOURCE_FD, &source);
	if (inspection_error) {
		print_error("children", inspection_error);
		return 1;
	}

	struct btrfs_ioctl_get_subvol_rootref_args references = {0};
	const int result = ioctl(
		SOURCE_FD, BTRFS_IOC_GET_SUBVOL_ROOTREF, &references);
	if (result < 0 && errno != EOVERFLOW) {
		print_error("children", errno);
		return 1;
	}

	printf("{\"ok\":true,\"operation\":\"children\","
	       "\"hasChildren\":%s,\"visibleCount\":%u",
	       references.num_items ? "true" : "false",
	       references.num_items);
	if (references.num_items) {
		printf(",\"firstSubvolumeId\":\"%" PRIu64 "\","
		       "\"firstDirectoryId\":\"%" PRIu64 "\"",
		       (uint64_t)references.rootref[0].treeid,
		       (uint64_t)references.rootref[0].dirid);
	}
	printf("}\n");
	return 0;
}

static int command_rename(int argc, char **argv)
{
	if (argc != 12 ||
	    (strcmp(argv[2], "exchange") != 0 &&
	     strcmp(argv[2], "noreplace") != 0) ||
	    (strcmp(argv[8], "0") != 0 && strcmp(argv[8], "1") != 0) ||
	    !valid_relative_directory(argv[9]) ||
	    !valid_leaf_name(argv[10]) || !valid_leaf_name(argv[11]) ||
	    strcmp(argv[10], argv[11]) == 0) {
		print_error("rename", EINVAL);
		return 1;
	}

	uint8_t expected_filesystem[BTRFS_FSID_SIZE];
	uint8_t expected_metadata[BTRFS_FSID_SIZE];
	uint8_t expected_subvolume[BTRFS_UUID_SIZE];
	uint8_t expected_parent[BTRFS_UUID_SIZE];
	uint8_t expected_received[BTRFS_UUID_SIZE];
	if (!parse_uuid(argv[3], expected_filesystem) ||
	    !parse_uuid(argv[4], expected_metadata) ||
	    !parse_uuid(argv[5], expected_subvolume) ||
	    !parse_uuid(argv[6], expected_parent) ||
	    !parse_uuid(argv[7], expected_received)) {
		print_error("rename", EINVAL);
		return 1;
	}
	const bool expected_read_only = strcmp(argv[8], "1") == 0;

	struct inspected_subvolume root;
	int error = inspect_subvolume(SOURCE_FD, &root);
	if (error) {
		print_error("rename", error);
		return 1;
	}
	if (memcmp(root.filesystem_uuid, expected_filesystem,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(root.metadata_uuid, expected_metadata,
		   BTRFS_FSID_SIZE) != 0 ||
	    memcmp(root.subvolume.uuid, expected_subvolume,
		   BTRFS_UUID_SIZE) != 0 ||
	    memcmp(root.subvolume.parent_uuid, expected_parent,
		   BTRFS_UUID_SIZE) != 0 ||
	    memcmp(root.subvolume.received_uuid, expected_received,
		   BTRFS_UUID_SIZE) != 0 ||
	    !!(root.subvolume_flags & BTRFS_SUBVOL_RDONLY) !=
		    expected_read_only) {
		print_error("rename", ESTALE);
		return 1;
	}

	const int parent_fd = open_relative_directory(SOURCE_FD, argv[9]);
	if (parent_fd < 0) {
		print_error("rename", errno);
		return 1;
	}
	const unsigned int flags = strcmp(argv[2], "exchange") == 0
		? RENAME_EXCHANGE
		: RENAME_NOREPLACE;
	if (syscall(SYS_renameat2, parent_fd, argv[10], parent_fd, argv[11],
		    flags) < 0)
		error = errno;
	const int close_error = close(parent_fd) < 0 ? errno : 0;
	if (error || close_error) {
		print_error("rename", error ? error : close_error);
		return 1;
	}

	printf("{\"ok\":true,\"operation\":\"rename\",\"mode\":\"%s\"}\n",
	       argv[2]);
	return 0;
}

static int command_host_rename(int argc, char **argv)
{
	const char *operation = "host-rename";
	if (argc != 6 ||
	    (strcmp(argv[2], "exchange") != 0 &&
	     strcmp(argv[2], "noreplace") != 0) ||
	    !valid_relative_directory(argv[3]) ||
	    !valid_leaf_name(argv[4]) || !valid_leaf_name(argv[5]) ||
	    strcmp(argv[4], argv[5]) == 0) {
		print_error(operation, EINVAL);
		return 1;
	}
	struct statx root_status;
	int error = statx_fd(SOURCE_FD, &root_status);
	if (error || !S_ISDIR(root_status.stx_mode)) {
		print_error(operation, error ? error : ENOTDIR);
		return 1;
	}
	const int parent_fd = open_relative_directory(SOURCE_FD, argv[3]);
	if (parent_fd < 0) {
		print_error(operation, errno);
		return 1;
	}
	struct statx parent_status;
	error = statx_fd(parent_fd, &parent_status);
	if (!error &&
	    (parent_status.stx_mnt_id != root_status.stx_mnt_id ||
	     parent_status.stx_subvol != root_status.stx_subvol))
		error = EXDEV;
	const unsigned int flags = strcmp(argv[2], "exchange") == 0
		? RENAME_EXCHANGE
		: RENAME_NOREPLACE;
	if (!error && syscall(SYS_renameat2, parent_fd, argv[4], parent_fd,
			      argv[5], flags) < 0)
		error = errno;
	if (!error && fsync(parent_fd) < 0)
		error = errno;
	const int close_error = close(parent_fd) < 0 ? errno : 0;
	if (error || close_error) {
		print_error(operation, error ? error : close_error);
		return 1;
	}
	printf("{\"ok\":true,\"operation\":\"host-rename\","
	       "\"mode\":\"%s\"}\n", argv[2]);
	return 0;
}

/* Root owner retirement only: exact held lineage, one-way read-only seal.
 * A worker cannot use this operation to clear flags or select a path. */
static int command_seal(int argc, char **argv)
{
	uint8_t expected[5][BTRFS_UUID_SIZE];
	if (geteuid() || argc != 8 ||
	    (strcmp(argv[7], "0") && strcmp(argv[7], "1"))) {
		print_error("seal", EINVAL);
		return 1;
	}
	for (int i = 0; i < 5; ++i)
		if (!parse_uuid(argv[i + 2], expected[i])) {
			print_error("seal", EINVAL);
			return 1;
		}
	struct inspected_subvolume source;
	int error = inspect_subvolume(SOURCE_FD, &source);
	const uint8_t *actual[] = { source.filesystem_uuid, source.metadata_uuid,
		source.subvolume.uuid, source.subvolume.parent_uuid,
		source.subvolume.received_uuid };
	for (int i = 0; !error && i < 5; ++i)
		if (memcmp(actual[i], expected[i], BTRFS_UUID_SIZE)) error = ESTALE;
	if (!error && !!(source.subvolume_flags & BTRFS_SUBVOL_RDONLY) !=
	    (strcmp(argv[7], "1") == 0)) error = ESTALE;
	if (!error) {
		uint64_t flags = source.subvolume_flags | BTRFS_SUBVOL_RDONLY;
		if (ioctl(SOURCE_FD, BTRFS_IOC_SUBVOL_SETFLAGS, &flags) < 0) error = errno;
	}
	if (!error) error = inspect_subvolume(SOURCE_FD, &source);
	if (error) {
		print_error("seal", error);
		return 1;
	}
	print_inspection("seal", &source, -1);
	return 0;
}

int main(int argc, char **argv)
{
	if (argc < 2 || fcntl(SOURCE_FD, F_GETFD) < 0) {
		print_error("arguments", EINVAL);
		return 1;
	}
	if (strcmp(argv[1], "inspect") == 0 && argc == 2)
		return command_inspect();
	if (strcmp(argv[1], "seal") == 0)
		return command_seal(argc, argv);
	if (strcmp(argv[1], "store") == 0)
		return command_store(argc, argv);
	if (strcmp(argv[1], "path-identity") == 0 && argc == 2)
		return command_path_identity();
	if (strcmp(argv[1], "snapshot") == 0 &&
	    fcntl(PARENT_FD, F_GETFD) >= 0)
		return command_snapshot(argc, argv);
	if (strcmp(argv[1], "tree") == 0)
		return command_tree(argc, argv);
	if ((strcmp(argv[1], "bootstrap") == 0 || strcmp(argv[1], "bootstrap-storage") == 0) &&
	    fcntl(PARENT_FD, F_GETFD) >= 0)
		return command_bootstrap(argc, argv);
	if (strcmp(argv[1], "sync") == 0 && argc == 2)
		return command_sync();
	if (strcmp(argv[1], "children") == 0 && argc == 2)
		return command_children();
	if (strcmp(argv[1], "rename") == 0)
		return command_rename(argc, argv);
	if (strcmp(argv[1], "host-rename") == 0)
		return command_host_rename(argc, argv);
	if (strcmp(argv[1], "state") == 0)
		return command_state(argc, argv, false);
	if (strcmp(argv[1], "root-state") == 0)
		return command_state(argc, argv, true);
	if (strcmp(argv[1], "host-state") == 0)
		return command_host_state(argc, argv);
	if (strcmp(argv[1], "identity") == 0)
		return command_identity(argc, argv, false);
	if (strcmp(argv[1], "root-identity") == 0)
		return command_identity(argc, argv, true);

	print_error("arguments", EINVAL);
	return 1;
}
