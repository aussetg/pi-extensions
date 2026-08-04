#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <inttypes.h>
#include <linux/btrfs.h>
#include <linux/capability.h>
#include <linux/fs.h>
#include <linux/openat2.h>
#include <linux/stat.h>
#include <linux/xattr.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>

#define PUBLISHER_UID 2000U
#define PUBLISHER_GID 2000U
#define PROPOSAL_PATH "/proposal"
#define CANDIDATE_PATH "/candidate"
#define PROPOSAL_AUTHORITY_PATH "/proposal-authority"
#define CANDIDATE_AUTHORITY_PATH "/candidate-authority"
#define MAXIMUM_ENTRIES 10000U
#define MAXIMUM_PLAN_BYTES (16U * 1024U * 1024U)
#define MAXIMUM_FILE_BYTES (UINT64_C(512) * 1024U * 1024U)
#define MAXIMUM_AGGREGATE_BYTES (UINT64_C(4) * 1024U * 1024U * 1024U)
#define MAXIMUM_PATH_BYTES 4096U
#define MAXIMUM_COMPONENT_BYTES 255U
#define MAXIMUM_SYMLINK_BYTES 4096U
#define MAXIMUM_DEPTH 128U
#define MAXIMUM_PACKET_BYTES 32768U

enum state_kind {
	STATE_ABSENT,
	STATE_DIRECTORY,
	STATE_FILE,
	STATE_SYMLINK,
};

struct expected_state {
	enum state_kind kind;
	mode_t mode;
	uint64_t bytes;
	uint8_t digest[32];
	bool has_digest;
	char state_hash[72];
};

struct actual_state {
	enum state_kind kind;
	mode_t mode;
	uint64_t bytes;
	uint8_t digest[32];
	bool has_digest;
	uint64_t inode;
};

struct plan_entry {
	char change_id[40];
	char operation;
	char *path;
	struct expected_state before;
	struct expected_state after;
	struct actual_state source;
	struct actual_state result;
	uint64_t bytes_copied;
};

struct physical_authority {
	uint8_t filesystem_uuid[BTRFS_FSID_SIZE];
	uint8_t metadata_uuid[BTRFS_FSID_SIZE];
	struct btrfs_ioctl_get_subvol_info_args subvolume;
	uint64_t flags;
	struct statx root;
	uint64_t mount_id;
	uint64_t device;
	uint64_t inode;
};

struct sha256_context {
	uint32_t state[8];
	uint64_t bytes;
	uint8_t block[64];
	size_t used;
};

static const char *failure_stage = "startup";
static const char *failure_action = "none";
static size_t failure_entry = 0;

static uint32_t rotate_right(uint32_t value, unsigned int count)
{
	return (value >> count) | (value << (32U - count));
}

static void sha256_transform(
	struct sha256_context *context, const uint8_t block[64])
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

static void sha256_update(
	struct sha256_context *context, const uint8_t *input, size_t length)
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

static void sha256_final(
	struct sha256_context *context, uint8_t output[32])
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

static void sha256_bytes(
	const uint8_t *input, size_t length, uint8_t output[32])
{
	struct sha256_context context;
	sha256_init(&context);
	sha256_update(&context, input, length);
	sha256_final(&context, output);
}

static bool sha256_self_test(void)
{
	static const uint8_t expected[32] = {
		0xba, 0x78, 0x16, 0xbf, 0x8f, 0x01, 0xcf, 0xea,
		0x41, 0x41, 0x40, 0xde, 0x5d, 0xae, 0x22, 0x23,
		0xb0, 0x03, 0x61, 0xa3, 0x96, 0x17, 0x7a, 0x9c,
		0xb4, 0x10, 0xff, 0x61, 0xf2, 0x00, 0x15, 0xad,
	};
	uint8_t actual[32];
	sha256_bytes((const uint8_t *)"abc", 3, actual);
	return memcmp(actual, expected, sizeof(expected)) == 0;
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

static bool fixed_hash(const char *value)
{
	return fixed_id(value, "sha256:", 64);
}

static bool parse_uuid(const char *text, uint8_t output[BTRFS_UUID_SIZE])
{
	if (strlen(text) != 36)
		return false;
	size_t at = 0;
	for (size_t index = 0; index < 36; index++) {
		if (index == 8 || index == 13 || index == 18 || index == 23) {
			if (text[index] != '-')
				return false;
			continue;
		}
		const char byte = text[index];
		const int nibble = byte >= '0' && byte <= '9'
			? byte - '0'
			: byte >= 'a' && byte <= 'f'
				? byte - 'a' + 10
				: -1;
		if (nibble < 0)
			return false;
		if ((at & 1U) == 0)
			output[at / 2] =
				(uint8_t)((unsigned int)nibble << 4);
		else
			output[at / 2] |= (uint8_t)nibble;
		at++;
	}
	return at == BTRFS_UUID_SIZE * 2;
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

static int send_packet(const char *value)
{
	const size_t length = strlen(value);
	if (length == 0 || length > MAXIMUM_PACKET_BYTES)
		return EOVERFLOW;
	const ssize_t sent = send(
		STDERR_FILENO, value, length, MSG_NOSIGNAL);
	if (sent < 0)
		return errno;
	return (size_t)sent == length ? 0 : EIO;
}

static void send_failure(int error)
{
	char packet[512];
	const int length = snprintf(
		packet, sizeof(packet),
		"{\"event\":\"error\",\"stage\":\"%s\","
		"\"action\":\"%s\",\"entry\":%zu,\"errno\":%d}\n",
		failure_stage, failure_action, failure_entry,
		error > 0 ? error : EIO);
	if (length > 0 && (size_t)length < sizeof(packet))
		(void)send_packet(packet);
}

static int exact_credentials(void)
{
	uid_t real_uid;
	uid_t effective_uid;
	uid_t saved_uid;
	gid_t real_gid;
	gid_t effective_gid;
	gid_t saved_gid;
	if (getresuid(&real_uid, &effective_uid, &saved_uid) < 0 ||
	    getresgid(&real_gid, &effective_gid, &saved_gid) < 0)
		return errno;
	if (real_uid != PUBLISHER_UID ||
	    effective_uid != PUBLISHER_UID ||
	    saved_uid != PUBLISHER_UID ||
	    real_gid != PUBLISHER_GID ||
	    effective_gid != PUBLISHER_GID ||
	    saved_gid != PUBLISHER_GID)
		return EPERM;
	gid_t groups[1] = {0};
	const int group_count = getgroups(1, groups);
	if (group_count != 1 || groups[0] != PUBLISHER_GID)
		return EPERM;
	if (prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) != 1)
		return EPERM;
	struct __user_cap_header_struct header = {
		.version = _LINUX_CAPABILITY_VERSION_3,
		.pid = 0,
	};
	struct __user_cap_data_struct data[2] = {{0}, {0}};
	if (syscall(SYS_capget, &header, &data) < 0)
		return errno;
	for (size_t index = 0; index < 2; index++) {
		if (data[index].effective != 0 ||
		    data[index].permitted != 0 ||
		    data[index].inheritable != 0)
			return EPERM;
	}
	for (int capability = 0;; capability++) {
		const int bounded = prctl(
			PR_CAPBSET_READ, capability, 0, 0, 0);
		if (bounded < 0) {
			if (errno == EINVAL)
				break;
			return errno;
		}
		if (bounded != 0)
			return EPERM;
		const int ambient = prctl(
			PR_CAP_AMBIENT, PR_CAP_AMBIENT_IS_SET,
			capability, 0, 0);
		if (ambient < 0)
			return errno;
		if (ambient != 0)
			return EPERM;
	}
	return 0;
}

static int private_root_isolated(void)
{
	const char *forbidden[] = {
		"/etc/passwd",
		"/home",
		"/var/lib",
		"/var/log",
		"/usr/bin",
	};
	const int access_modes[] = {
		R_OK,
		R_OK | X_OK,
		R_OK | X_OK,
		R_OK | X_OK,
		R_OK | X_OK,
	};
	for (size_t index = 0;
	     index < sizeof(forbidden) / sizeof(forbidden[0]);
	     index++) {
		errno = 0;
		if (faccessat(
			    AT_FDCWD, forbidden[index],
			    access_modes[index],
			    AT_SYMLINK_NOFOLLOW) == 0 ||
		    (errno != ENOENT && errno != EACCES))
			return EPERM;
	}
	return 0;
}

static int statx_fd(int fd, struct statx *output)
{
	const unsigned int requested =
		STATX_BASIC_STATS | STATX_MNT_ID_UNIQUE | STATX_SUBVOL;
	memset(output, 0, sizeof(*output));
	if (statx(fd, "", AT_EMPTY_PATH | AT_SYMLINK_NOFOLLOW,
		  requested, output) < 0)
		return errno;
	if ((output->stx_mask & requested) != requested)
		return EOPNOTSUPP;
	return 0;
}

static int inspect_physical(
	const char *path, bool expected_read_only, char **arguments,
	struct physical_authority *output)
{
	const int root = open(
		path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
	if (root < 0)
		return -1;
	memset(output, 0, sizeof(*output));
	struct btrfs_ioctl_fs_info_args filesystem = {0};
	filesystem.flags = BTRFS_FS_INFO_FLAG_METADATA_UUID;
	int error = ioctl(root, BTRFS_IOC_FS_INFO, &filesystem) < 0
		? errno : 0;
	if (!error &&
	    !(filesystem.flags & BTRFS_FS_INFO_FLAG_METADATA_UUID))
		error = EOPNOTSUPP;
	if (!error) {
		memcpy(
			output->filesystem_uuid, filesystem.fsid,
			BTRFS_FSID_SIZE);
		memcpy(
			output->metadata_uuid, filesystem.metadata_uuid,
			BTRFS_FSID_SIZE);
		if (ioctl(
			    root, BTRFS_IOC_GET_SUBVOL_INFO,
			    &output->subvolume) < 0 ||
		    ioctl(root, BTRFS_IOC_SUBVOL_GETFLAGS, &output->flags) < 0)
			error = errno;
	}
	struct stat native;
	struct statvfs mounted;
	if (!error)
		error = statx_fd(root, &output->root);
	if (!error && fstat(root, &native) < 0)
		error = errno;
	if (!error && fstatvfs(root, &mounted) < 0)
		error = errno;
	uint8_t expected_filesystem[BTRFS_FSID_SIZE];
	uint8_t expected_metadata[BTRFS_FSID_SIZE];
	uint8_t expected_subvolume[BTRFS_UUID_SIZE];
	uint8_t expected_parent[BTRFS_UUID_SIZE];
	uint64_t expected_subvolume_id = 0;
	if (!error &&
	    (!parse_uuid(arguments[0], expected_filesystem) ||
	     !parse_uuid(arguments[1], expected_metadata) ||
	     !parse_uuid(arguments[2], expected_subvolume) ||
	     !parse_uuid(arguments[3], expected_parent) ||
	     !parse_u64(
		     arguments[4], 1, UINT64_MAX,
		     &expected_subvolume_id)))
		error = EINVAL;
	if (!error &&
	    (memcmp(
		     output->filesystem_uuid, expected_filesystem,
		     BTRFS_FSID_SIZE) != 0 ||
	     memcmp(
		     output->metadata_uuid, expected_metadata,
		     BTRFS_FSID_SIZE) != 0 ||
	     memcmp(
		     output->subvolume.uuid, expected_subvolume,
		     BTRFS_UUID_SIZE) != 0 ||
	     memcmp(
		     output->subvolume.parent_uuid, expected_parent,
		     BTRFS_UUID_SIZE) != 0 ||
	     output->subvolume.treeid != expected_subvolume_id ||
	     memcmp(
		     output->subvolume.received_uuid,
		     (uint8_t[BTRFS_UUID_SIZE]){0},
		     BTRFS_UUID_SIZE) != 0 ||
	     !!(output->flags & BTRFS_SUBVOL_RDONLY) != expected_read_only ||
	     !(mounted.f_flag & ST_RDONLY) ||
	     output->root.stx_subvol != expected_subvolume_id ||
	     !((output->root.stx_uid == PUBLISHER_UID &&
		output->root.stx_gid == PUBLISHER_GID) ||
	       (output->root.stx_uid == 0 &&
		output->root.stx_gid == 0))))
		error = ESTALE;
	if (!error) {
		output->mount_id = output->root.stx_mnt_id;
		output->device = (uint64_t)native.st_dev;
		output->inode = (uint64_t)native.st_ino;
		return root;
	}
	close(root);
	errno = error;
	return -1;
}

static int open_semantic_root(
	const char *path, const struct physical_authority *authority,
	bool expected_read_only)
{
	const int root = open(
		path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
	if (root < 0)
		return -1;
	struct statx status;
	struct statvfs filesystem;
	int error = statx_fd(root, &status);
	if (!error && fstatvfs(root, &filesystem) < 0)
		error = errno;
	if (!error &&
	    (status.stx_subvol != authority->subvolume.treeid ||
	     status.stx_uid != PUBLISHER_UID ||
	     status.stx_gid != PUBLISHER_GID ||
	     !!(filesystem.f_flag & ST_RDONLY) != expected_read_only))
		error = ESTALE;
	if (!error)
		return root;
	close(root);
	errno = error;
	return -1;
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
		size_t continuation = 0;
		if (first == 0xe0) {
			if (at >= length || value[at] < 0xa0 ||
			    value[at] > 0xbf)
				return false;
			continuation = 2;
		} else if ((first >= 0xe1 && first <= 0xec) ||
			   (first >= 0xee && first <= 0xef)) {
			continuation = 2;
		} else if (first == 0xed) {
			if (at >= length || value[at] < 0x80 ||
			    value[at] > 0x9f)
				return false;
			continuation = 2;
		} else if (first == 0xf0) {
			if (at >= length || value[at] < 0x90 ||
			    value[at] > 0xbf)
				return false;
			continuation = 3;
		} else if (first >= 0xf1 && first <= 0xf3) {
			continuation = 3;
		} else if (first == 0xf4) {
			if (at >= length || value[at] < 0x80 ||
			    value[at] > 0x8f)
				return false;
			continuation = 3;
		} else {
			return false;
		}
		for (size_t index = 0; index < continuation; index++) {
			if (at >= length || value[at] < 0x80 ||
			    value[at] > 0xbf)
				return false;
			at++;
		}
	}
	return true;
}

static bool protected_component(const char *value, size_t length)
{
	return (length == 4 && memcmp(value, ".git", 4) == 0) ||
	       (length >= 13 &&
		memcmp(value, ".pi-workflow-", 13) == 0);
}

static bool valid_semantic_path(const char *path)
{
	const size_t length = strlen(path);
	if (length == 0 || length > MAXIMUM_PATH_BYTES ||
	    path[0] == '/' || path[length - 1] == '/' ||
	    !valid_utf8((const uint8_t *)path, length))
		return false;
	unsigned int depth = 0;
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
		    segment_length > MAXIMUM_COMPONENT_BYTES ||
		    (segment_length == 1 && segment[0] == '.') ||
		    (segment_length == 2 && segment[0] == '.' &&
		     segment[1] == '.') ||
		    protected_component(segment, segment_length) ||
		    ++depth > MAXIMUM_DEPTH)
			return false;
		if (*cursor == '\0')
			return true;
		segment = cursor + 1;
	}
}

static int open_semantic_path(int root, const char *path, int flags)
{
	struct open_how how = {
		.flags = (uint64_t)(unsigned int)(
			flags | O_CLOEXEC | O_NOFOLLOW),
		.resolve = RESOLVE_BENEATH | RESOLVE_NO_XDEV |
			   RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS,
	};
	return (int)syscall(
		SYS_openat2, root, path, &how, sizeof(how));
}

static int split_path(const char *path, char **parent, char **leaf)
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

static int open_parent(
	int root, const char *path, char **leaf_output)
{
	char *parent = NULL;
	char *leaf = NULL;
	int error = split_path(path, &parent, &leaf);
	if (error) {
		errno = error;
		return -1;
	}
	int result;
	if (strcmp(parent, ".") == 0)
		result = fcntl(root, F_DUPFD_CLOEXEC, 3);
	else
		result = open_semantic_path(
			root, parent, O_RDONLY | O_DIRECTORY);
	const int saved = errno;
	free(parent);
	if (result < 0) {
		free(leaf);
		errno = saved;
		return -1;
	}
	*leaf_output = leaf;
	return result;
}

static int empty_xattrs(int parent, const char *leaf)
{
	const long size = syscall(
		SYS_listxattrat, parent, leaf,
		AT_SYMLINK_NOFOLLOW, NULL, 0);
	if (size < 0)
		return errno;
	return size == 0 ? 0 : EOPNOTSUPP;
}

static int empty_file_properties(int fd)
{
	unsigned long flags = 0;
	struct fsxattr extended = {0};
	if (ioctl(fd, FS_IOC_GETFLAGS, &flags) < 0 ||
	    ioctl(fd, FS_IOC_FSGETXATTR, &extended) < 0)
		return errno;
	return flags == 0 && extended.fsx_xflags == 0 &&
		       extended.fsx_extsize == 0 &&
		       extended.fsx_projid == 0 &&
		       extended.fsx_cowextsize == 0
		? 0
		: EOPNOTSUPP;
}

static int hash_file(
	int fd, uint64_t expected_bytes, uint8_t digest[32], bool *sparse)
{
	if (expected_bytes > MAXIMUM_FILE_BYTES)
		return EFBIG;
	*sparse = false;
	if (expected_bytes > 0) {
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
			if ((uint64_t)hole > expected_bytes)
				return EIO;
			*sparse = (uint64_t)hole != expected_bytes;
		}
	}
	if (lseek(fd, 0, SEEK_SET) < 0)
		return errno;
	struct sha256_context context;
	sha256_init(&context);
	int result = 0;
	uint8_t buffer[128 * 1024];
	uint64_t received = 0;
	while (!result) {
		const ssize_t amount = read(fd, buffer, sizeof(buffer));
		if (amount < 0) {
			if (errno == EINTR)
				continue;
			result = errno;
			break;
		}
		if (amount == 0)
			break;
		received += (uint64_t)amount;
		if (received > expected_bytes) {
			result = ESTALE;
			break;
		}
		sha256_update(&context, buffer, (size_t)amount);
	}
	if (!result && received != expected_bytes)
		result = ESTALE;
	if (!result)
		sha256_final(&context, digest);
	return result;
}

static bool confined_symlink(
	const char *semantic_path, const uint8_t *target, size_t target_length)
{
	if (target_length == 0 || target_length > MAXIMUM_SYMLINK_BYTES ||
	    target[0] == '/' || !valid_utf8(target, target_length))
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
		if (length == 0 ||
		    (length == 1 && target[at] == '.'))
			return false;
		if (length == 2 && target[at] == '.' &&
		    target[at + 1] == '.') {
			if (depth == 0)
				return false;
			depth--;
		} else {
			if (protected_component(
			    (const char *)target + at, length))
				return false;
			depth++;
			if (depth > MAXIMUM_DEPTH)
				return false;
		}
		if (end == target_length)
			break;
		at = end + 1;
	}
	return depth > 0;
}

static int inspect_state(
	int root, const struct physical_authority *authority,
	const char *path, struct actual_state *output)
{
	memset(output, 0, sizeof(*output));
	const int object = open_semantic_path(root, path, O_PATH);
	if (object < 0) {
		if (errno == ENOENT || errno == ENOTDIR) {
			output->kind = STATE_ABSENT;
			return 0;
		}
		return errno;
	}
	struct statx status;
	int result = statx_fd(object, &status);
	if (!result &&
	    (status.stx_subvol != authority->subvolume.treeid ||
	     status.stx_uid != PUBLISHER_UID ||
	     status.stx_gid != PUBLISHER_GID ||
	     (status.stx_mode & 07000U) != 0 ||
	     status.stx_attributes != 0))
		result = ESTALE;
	const mode_t type = status.stx_mode & S_IFMT;
	if (!result) {
		output->kind = type == S_IFDIR ? STATE_DIRECTORY
			: type == S_IFREG ? STATE_FILE
			: type == S_IFLNK ? STATE_SYMLINK
			: STATE_ABSENT;
		if (type != S_IFDIR && type != S_IFREG && type != S_IFLNK)
			result = EOPNOTSUPP;
		output->mode = status.stx_mode & 0777U;
		output->bytes = status.stx_size;
		output->inode = status.stx_ino;
	}
	char *leaf = NULL;
	const int parent = !result ? open_parent(root, path, &leaf) : -1;
	if (!result && parent < 0)
		result = errno;
	if (!result)
		result = empty_xattrs(parent, leaf);
	if (!result &&
	    (output->kind == STATE_FILE ||
	     output->kind == STATE_SYMLINK) &&
	    status.stx_nlink != 1)
		result = EMLINK;
	if (!result && output->kind == STATE_SYMLINK) {
		if (status.stx_size == 0 ||
		    status.stx_size > MAXIMUM_SYMLINK_BYTES) {
			result = E2BIG;
		} else {
			uint8_t target[MAXIMUM_SYMLINK_BYTES + 1];
			const ssize_t length = readlinkat(
				object, "", (char *)target,
				MAXIMUM_SYMLINK_BYTES + 1);
			if (length < 0)
				result = errno;
			else if ((uint64_t)length != status.stx_size ||
				 !confined_symlink(
					 path, target, (size_t)length))
				result = EXDEV;
			else {
				sha256_bytes(
					target, (size_t)length,
					output->digest);
				output->has_digest = true;
			}
		}
	} else if (!result) {
		const int readable = open_semantic_path(
			root, path,
			output->kind == STATE_DIRECTORY
				? O_RDONLY | O_DIRECTORY : O_RDONLY);
		if (readable < 0) {
			result = errno;
		} else {
			result = empty_file_properties(readable);
			if (!result && output->kind == STATE_FILE) {
				bool sparse = false;
				result = hash_file(
					readable, status.stx_size,
					output->digest, &sparse);
				if (!result && sparse)
					result = EOPNOTSUPP;
				if (!result)
					output->has_digest = true;
			}
			const int close_error =
				close(readable) < 0 ? errno : 0;
			if (!result && close_error)
				result = close_error;
		}
	}
	if (parent >= 0)
		close(parent);
	free(leaf);
	const int close_error = close(object) < 0 ? errno : 0;
	return result != 0 ? result : close_error;
}

static bool same_expected(
	const struct actual_state *actual,
	const struct expected_state *expected)
{
	if (actual->kind != expected->kind)
		return false;
	if (actual->kind == STATE_ABSENT)
		return true;
	if (actual->mode != expected->mode)
		return false;
	if (actual->kind == STATE_DIRECTORY)
		return true;
	return actual->bytes == expected->bytes &&
	       actual->has_digest && expected->has_digest &&
	       memcmp(actual->digest, expected->digest, 32) == 0;
}

static int decode_hex_hash(const char *input, uint8_t output[32])
{
	if (!fixed_hash(input))
		return EINVAL;
	for (size_t index = 0; index < 32; index++) {
		const char high = input[7 + index * 2];
		const char low = input[8 + index * 2];
		const int first = high <= '9' ? high - '0' : high - 'a' + 10;
		const int second = low <= '9' ? low - '0' : low - 'a' + 10;
		output[index] = (uint8_t)((unsigned int)first << 4 |
					 (unsigned int)second);
	}
	return 0;
}

static int parse_state(
	char **fields, struct expected_state *output)
{
	memset(output, 0, sizeof(*output));
	if (strlen(fields[0]) != 1)
		return EINVAL;
	output->kind = fields[0][0] == 'a' ? STATE_ABSENT
		: fields[0][0] == 'd' ? STATE_DIRECTORY
		: fields[0][0] == 'f' ? STATE_FILE
		: fields[0][0] == 'l' ? STATE_SYMLINK
		: -1;
	if ((int)output->kind < 0)
		return EINVAL;
	if (output->kind == STATE_ABSENT)
		return strcmp(fields[1], "-") == 0 &&
			       strcmp(fields[2], "-") == 0 &&
			       strcmp(fields[3], "-") == 0
			? 0 : EINVAL;
	uint64_t mode = 0;
	if (!parse_u64(fields[1], 0, 0777, &mode) ||
	    !parse_u64(
		    fields[2], 0,
		    output->kind == STATE_FILE
			    ? MAXIMUM_FILE_BYTES
			    : output->kind == STATE_SYMLINK
				    ? MAXIMUM_SYMLINK_BYTES : 0,
		    &output->bytes))
		return EINVAL;
	output->mode = (mode_t)mode;
	if ((output->mode & 07000U) != 0 ||
	    (output->kind == STATE_DIRECTORY &&
	     (output->mode & 0500U) != 0500U) ||
	    (output->kind == STATE_FILE &&
	     (output->mode & 0400U) == 0) ||
	    (output->kind == STATE_SYMLINK &&
	     (output->mode != 0777U || output->bytes == 0)))
		return EACCES;
	if (output->kind == STATE_DIRECTORY)
		return strcmp(fields[3], "-") == 0 ? 0 : EINVAL;
	const int error = decode_hex_hash(fields[3], output->digest);
	if (!error)
		output->has_digest = true;
	return error;
}

static int decode_base64_path(const char *input, char **output)
{
	const size_t encoded = strlen(input);
	if (encoded == 0 || encoded % 4 != 0 ||
	    encoded > ((MAXIMUM_PATH_BYTES + 2) / 3) * 4)
		return EINVAL;
	uint8_t *decoded = malloc(encoded / 4 * 3 + 1);
	if (!decoded)
		return ENOMEM;
	size_t length = 0;
	static const char alphabet[] =
		"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	for (size_t at = 0; at < encoded; at += 4) {
		uint8_t values[4] = {0};
		size_t padding = 0;
		for (size_t index = 0; index < 4; index++) {
			const char byte = input[at + index];
			if (byte == '=') {
				padding++;
				if (at + 4 != encoded || index < 2)
					goto invalid;
				continue;
			}
			if (padding != 0)
				goto invalid;
			const char *found = strchr(alphabet, byte);
			if (!found)
				goto invalid;
			values[index] = (uint8_t)(found - alphabet);
		}
		if (padding > 2 ||
		    (padding == 1 && (values[2] & 0x03U) != 0) ||
		    (padding == 2 && (values[1] & 0x0fU) != 0))
			goto invalid;
		decoded[length++] =
			(uint8_t)((values[0] << 2) | (values[1] >> 4));
		if (padding < 2)
			decoded[length++] =
				(uint8_t)((values[1] << 4) |
					  (values[2] >> 2));
		if (padding == 0)
			decoded[length++] =
				(uint8_t)((values[2] << 6) | values[3]);
	}
	if (length == 0 || length > MAXIMUM_PATH_BYTES ||
	    memchr(decoded, '\0', length) != NULL) {
		goto invalid;
	}
	decoded[length] = '\0';
	if (!valid_semantic_path((const char *)decoded)) {
		free(decoded);
		return EINVAL;
	}
	*output = (char *)decoded;
	return 0;
invalid:
	free(decoded);
	return EINVAL;
}

static int split_fields(char *line, char **fields, size_t count)
{
	char *cursor = line;
	for (size_t index = 0; index < count; index++) {
		fields[index] = cursor;
		char *separator = strchr(cursor, '\t');
		if (index + 1 == count) {
			if (separator)
				return EINVAL;
			return *cursor ? 0 : EINVAL;
		}
		if (!separator)
			return EINVAL;
		*separator = '\0';
		cursor = separator + 1;
	}
	return EINVAL;
}

static int parse_entry(char *line, struct plan_entry *entry)
{
	char *fields[13];
	int error = split_fields(line, fields, 13);
	if (error)
		return error;
	if (!fixed_id(fields[0], "change_", 32) ||
	    strlen(fields[1]) != 1 ||
	    !strchr("cdr", fields[1][0]) ||
	    !fixed_hash(fields[10]) ||
	    !fixed_hash(fields[11]))
		return EINVAL;
	memcpy(entry->change_id, fields[0], 40);
	entry->operation = fields[1][0];
	error = parse_state(&fields[2], &entry->before);
	if (!error)
		error = parse_state(&fields[6], &entry->after);
	if (!error) {
		memcpy(entry->before.state_hash, fields[10], 72);
		memcpy(entry->after.state_hash, fields[11], 72);
		error = decode_base64_path(fields[12], &entry->path);
	}
	if (error)
		return error;
	const bool operation_valid =
		(entry->operation == 'c' &&
		 entry->before.kind == STATE_ABSENT &&
		 entry->after.kind != STATE_ABSENT) ||
		(entry->operation == 'd' &&
		 entry->before.kind != STATE_ABSENT &&
		 entry->after.kind == STATE_ABSENT) ||
		(entry->operation == 'r' &&
		 entry->before.kind != STATE_ABSENT &&
		 entry->after.kind != STATE_ABSENT);
	return operation_valid ? 0 : EINVAL;
}

static int read_plan(
	const char *transition, const char *selection,
	const char *manifest, const char *policy,
	const char *expected_sha256, struct plan_entry **entries_output,
	size_t *count_output, uint64_t *aggregate_output)
{
	uint8_t *bytes = malloc(MAXIMUM_PLAN_BYTES + 1);
	if (!bytes)
		return ENOMEM;
	size_t used = 0;
	int result = 0;
	for (;;) {
		if (used == MAXIMUM_PLAN_BYTES) {
			result = EOVERFLOW;
			break;
		}
		const ssize_t amount = read(
			STDIN_FILENO, bytes + used,
			MAXIMUM_PLAN_BYTES - used);
		if (amount < 0) {
			if (errno == EINTR)
				continue;
			result = errno;
			break;
		}
		if (amount == 0)
			break;
		used += (size_t)amount;
	}
	if (!result && (used == 0 || bytes[used - 1] != '\n' ||
			memchr(bytes, '\0', used) != NULL))
		result = EINVAL;
	uint8_t digest[32];
	if (!result)
		sha256_bytes(bytes, used, digest);
	uint8_t expected_digest[32];
	if (!result)
		result = decode_hex_hash(expected_sha256, expected_digest);
	if (!result && memcmp(digest, expected_digest, 32) != 0)
		result = ESTALE;
	if (result) {
		free(bytes);
		return result;
	}
	bytes[used] = '\0';
	char *save = NULL;
	char *line = strtok_r((char *)bytes, "\n", &save);
	const char *headers[7] = {
		"pi-workflow-projection-plan-v1",
		transition,
		selection,
		manifest,
		policy,
		NULL,
		NULL,
	};
	uint64_t count_u64 = 0;
	uint64_t aggregate = 0;
	for (size_t index = 0; index < 7 && !result; index++) {
		if (!line)
			result = EINVAL;
		else if (index < 5 && strcmp(line, headers[index]) != 0)
			result = ESTALE;
		else if (index == 5 &&
			 !parse_u64(line, 0, MAXIMUM_ENTRIES, &count_u64))
			result = EINVAL;
		else if (index == 6 &&
			 !parse_u64(
				 line, 0, MAXIMUM_AGGREGATE_BYTES,
				 &aggregate))
			result = EINVAL;
		line = strtok_r(NULL, "\n", &save);
	}
	struct plan_entry *entries = !result && count_u64
		? calloc((size_t)count_u64, sizeof(*entries)) : NULL;
	if (!result && count_u64 && !entries)
		result = ENOMEM;
	uint64_t observed_aggregate = 0;
	for (size_t index = 0;
	     index < (size_t)count_u64 && !result; index++) {
		if (!line)
			result = EINVAL;
		else
			result = parse_entry(line, &entries[index]);
		if (!result && index > 0 &&
		    strcmp(entries[index - 1].path, entries[index].path) >= 0)
			result = EINVAL;
		if (!result) {
			const struct expected_state *after =
				&entries[index].after;
			const uint64_t copied =
				after->kind == STATE_FILE ||
					after->kind == STATE_SYMLINK
				? after->bytes : 0;
			if (observed_aggregate >
			    MAXIMUM_AGGREGATE_BYTES - copied)
				result = EFBIG;
			else
				observed_aggregate += copied;
		}
		line = strtok_r(NULL, "\n", &save);
	}
	if (!result && (line != NULL || observed_aggregate != aggregate))
		result = EINVAL;
	if (result) {
		for (size_t index = 0; index < (size_t)count_u64; index++)
			free(entries[index].path);
		free(entries);
		free(bytes);
		return result;
	}
	free(bytes);
	*entries_output = entries;
	*count_output = (size_t)count_u64;
	*aggregate_output = aggregate;
	return 0;
}

static unsigned int path_depth(const char *path)
{
	unsigned int depth = 1;
	for (const char *cursor = path; *cursor; cursor++)
		if (*cursor == '/')
			depth++;
	return depth;
}

static int compare_deepest(const void *left_input, const void *right_input)
{
	const struct plan_entry *const left =
		*(const struct plan_entry *const *)left_input;
	const struct plan_entry *const right =
		*(const struct plan_entry *const *)right_input;
	const unsigned int left_depth = path_depth(left->path);
	const unsigned int right_depth = path_depth(right->path);
	if (left_depth != right_depth)
		return left_depth > right_depth ? -1 : 1;
	return strcmp(right->path, left->path);
}

static int compare_shallowest(
	const void *left_input, const void *right_input)
{
	return -compare_deepest(left_input, right_input);
}

static int sync_parent(int parent)
{
	return fsync(parent) < 0 ? errno : 0;
}

static int remove_before(int candidate, struct plan_entry *entry)
{
	char *leaf = NULL;
	const int parent = open_parent(candidate, entry->path, &leaf);
	if (parent < 0)
		return errno;
	const int flags = entry->before.kind == STATE_DIRECTORY
		? AT_REMOVEDIR : 0;
	int result = unlinkat(parent, leaf, flags) < 0 ? errno : 0;
	if (!result)
		result = sync_parent(parent);
	const int close_error = close(parent) < 0 ? errno : 0;
	free(leaf);
	return result != 0 ? result : close_error;
}

static int create_directory(int candidate, struct plan_entry *entry)
{
	char *leaf = NULL;
	const int parent = open_parent(candidate, entry->path, &leaf);
	if (parent < 0)
		return errno;
	int result = mkdirat(parent, leaf, 0700) < 0 ? errno : 0;
	const int directory = !result
		? openat(
			parent, leaf,
			O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
		: -1;
	if (!result && directory < 0)
		result = errno;
	if (!result && fsync(directory) < 0)
		result = errno;
	if (!result)
		result = sync_parent(parent);
	if (directory >= 0)
		close(directory);
	const int close_error = close(parent) < 0 ? errno : 0;
	free(leaf);
	return result != 0 ? result : close_error;
}

static int copy_regular_file(
	int proposal, int candidate, struct plan_entry *entry, size_t ordinal)
{
	const int source = open_semantic_path(
		proposal, entry->path, O_RDONLY);
	if (source < 0)
		return errno;
	char *leaf = NULL;
	const int parent = open_parent(candidate, entry->path, &leaf);
	if (parent < 0) {
		const int error = errno;
		close(source);
		return error;
	}
	char temporary[96];
	const int temporary_length = snprintf(
		temporary, sizeof(temporary),
		".pi-workflow-publish-%ld-%zu",
		(long)getpid(), ordinal);
	int result =
		temporary_length < 1 ||
			(size_t)temporary_length >= sizeof(temporary)
		? EOVERFLOW : 0;
	const int target = !result
		? openat(
			parent, temporary,
			O_WRONLY | O_CREAT | O_EXCL |
				O_CLOEXEC | O_NOFOLLOW,
			0600)
		: -1;
	if (!result && target < 0)
		result = errno;
	struct sha256_context hash;
	if (!result)
		sha256_init(&hash);
	uint8_t buffer[128 * 1024];
	uint64_t copied = 0;
	while (!result) {
		const ssize_t amount = read(source, buffer, sizeof(buffer));
		if (amount < 0) {
			if (errno == EINTR)
				continue;
			result = errno;
			break;
		}
		if (amount == 0)
			break;
		if ((uint64_t)amount > entry->after.bytes ||
		    copied > entry->after.bytes - (uint64_t)amount) {
			result = ESTALE;
			break;
		}
		sha256_update(&hash, buffer, (size_t)amount);
		size_t written = 0;
		while (!result && written < (size_t)amount) {
			const ssize_t value = write(
				target, buffer + written,
				(size_t)amount - written);
			if (value < 0) {
				if (errno == EINTR)
					continue;
				result = errno;
			} else if (value == 0) {
				result = EIO;
			} else {
				written += (size_t)value;
			}
		}
		copied += (uint64_t)amount;
	}
	uint8_t digest[32];
	if (!result && copied != entry->after.bytes)
		result = ESTALE;
	if (!result) {
		sha256_final(&hash, digest);
		if (memcmp(digest, entry->after.digest, 32) != 0)
			result = ESTALE;
	}
	if (!result && fchmod(target, entry->after.mode) < 0)
		result = errno;
	if (!result && fsync(target) < 0)
		result = errno;
	const unsigned int rename_flags =
		entry->before.kind == STATE_FILE ? 0U : RENAME_NOREPLACE;
	if (!result &&
	    syscall(
		    SYS_renameat2, parent, temporary, parent, leaf,
		    rename_flags) < 0)
		result = errno;
	if (!result)
		result = sync_parent(parent);
	if (result)
		(void)unlinkat(parent, temporary, 0);
	if (target >= 0)
		close(target);
	const int source_close_error = close(source) < 0 ? errno : 0;
	const int parent_close_error = close(parent) < 0 ? errno : 0;
	free(leaf);
	if (!result && source_close_error)
		result = source_close_error;
	if (!result && parent_close_error)
		result = parent_close_error;
	if (!result)
		entry->bytes_copied = copied;
	return result;
}

static int copy_symlink(
	int proposal, int candidate, struct plan_entry *entry, size_t ordinal)
{
	const int source = open_semantic_path(
		proposal, entry->path, O_PATH);
	if (source < 0)
		return errno;
	uint8_t target[MAXIMUM_SYMLINK_BYTES + 1];
	const ssize_t target_length = readlinkat(
		source, "", (char *)target, MAXIMUM_SYMLINK_BYTES + 1);
	int result = target_length < 0 ? errno : 0;
	if (!result &&
	    ((uint64_t)target_length != entry->after.bytes ||
	     !confined_symlink(
		     entry->path, target, (size_t)target_length)))
		result = ESTALE;
	if (!result)
		target[target_length] = '\0';
	char *leaf = NULL;
	const int parent = !result
		? open_parent(candidate, entry->path, &leaf) : -1;
	if (!result && parent < 0)
		result = errno;
	char temporary[96];
	const int temporary_length = snprintf(
		temporary, sizeof(temporary),
		".pi-workflow-publish-%ld-%zu",
		(long)getpid(), ordinal);
	if (!result &&
	    (temporary_length < 1 ||
	     (size_t)temporary_length >= sizeof(temporary)))
		result = EOVERFLOW;
	if (!result &&
	    symlinkat((const char *)target, parent, temporary) < 0)
		result = errno;
	const unsigned int rename_flags =
		entry->before.kind == STATE_SYMLINK ? 0U : RENAME_NOREPLACE;
	if (!result &&
	    syscall(
		    SYS_renameat2, parent, temporary, parent, leaf,
		    rename_flags) < 0)
		result = errno;
	if (!result)
		result = sync_parent(parent);
	if (result && parent >= 0)
		(void)unlinkat(parent, temporary, 0);
	const int source_close_error = close(source) < 0 ? errno : 0;
	const int parent_close_error =
		parent >= 0 && close(parent) < 0 ? errno : 0;
	free(leaf);
	if (!result && source_close_error)
		result = source_close_error;
	if (!result && parent_close_error)
		result = parent_close_error;
	if (!result)
		entry->bytes_copied = (uint64_t)target_length;
	return result;
}

static int set_directory_mode(int candidate, struct plan_entry *entry)
{
	const int directory = open_semantic_path(
		candidate, entry->path, O_RDONLY | O_DIRECTORY);
	if (directory < 0)
		return errno;
	int result = fchmod(directory, entry->after.mode) < 0 ? errno : 0;
	if (!result && fsync(directory) < 0)
		result = errno;
	const int close_error = close(directory) < 0 ? errno : 0;
	return result != 0 ? result : close_error;
}

static int publish_entries(
	int proposal, int candidate,
	const struct physical_authority *proposal_authority,
	const struct physical_authority *candidate_authority,
	struct plan_entry *entries, size_t count)
{
	for (size_t index = 0; index < count; index++) {
		failure_action = "preflight-candidate";
		failure_entry = index;
		int result = inspect_state(
			candidate, candidate_authority,
			entries[index].path, &entries[index].result);
		if (!result && !same_expected(
		    &entries[index].result, &entries[index].before))
			result = EBADE;
		if (!result)
			failure_action = "preflight-proposal";
		if (!result)
			result = inspect_state(
				proposal, proposal_authority,
				entries[index].path, &entries[index].source);
		if (!result && !same_expected(
		    &entries[index].source, &entries[index].after))
			result = EBADE;
		if (result)
			return result;
	}

	struct plan_entry **ordered = count
		? malloc(count * sizeof(*ordered)) : NULL;
	if (count && !ordered)
		return ENOMEM;
	for (size_t index = 0; index < count; index++)
		ordered[index] = &entries[index];
	qsort(ordered, count, sizeof(*ordered), compare_deepest);
	for (size_t index = 0; index < count; index++) {
		struct plan_entry *entry = ordered[index];
		if (entry->before.kind != STATE_ABSENT &&
		    (entry->after.kind == STATE_ABSENT ||
		     entry->before.kind != entry->after.kind)) {
			failure_action = "remove";
			failure_entry = (size_t)(entry - entries);
			const int result = remove_before(candidate, entry);
			if (result) {
				free(ordered);
				return result;
			}
		}
	}
	qsort(ordered, count, sizeof(*ordered), compare_shallowest);
	for (size_t index = 0; index < count; index++) {
		struct plan_entry *entry = ordered[index];
		if (entry->after.kind == STATE_DIRECTORY &&
		    entry->before.kind != STATE_DIRECTORY) {
			failure_action = "create-directory";
			failure_entry = (size_t)(entry - entries);
			const int result = create_directory(candidate, entry);
			if (result) {
				free(ordered);
				return result;
			}
		}
	}
	for (size_t index = 0; index < count; index++) {
		struct plan_entry *entry = &entries[index];
		failure_entry = index;
		int result = 0;
		if (entry->after.kind == STATE_FILE) {
			failure_action = "copy-file";
			result = copy_regular_file(
				proposal, candidate, entry, index);
		} else if (entry->after.kind == STATE_SYMLINK) {
			failure_action = "copy-symlink";
			result = copy_symlink(
				proposal, candidate, entry, index);
		}
		if (result) {
			free(ordered);
			return result;
		}
	}
	qsort(ordered, count, sizeof(*ordered), compare_deepest);
	for (size_t index = 0; index < count; index++) {
		struct plan_entry *entry = ordered[index];
		if (entry->after.kind == STATE_DIRECTORY) {
			failure_action = "directory-mode";
			failure_entry = (size_t)(entry - entries);
			const int result =
				set_directory_mode(candidate, entry);
			if (result) {
				free(ordered);
				return result;
			}
		}
	}
	free(ordered);

	for (size_t index = 0; index < count; index++) {
		failure_action = "verify";
		failure_entry = index;
		const int result = inspect_state(
			candidate, candidate_authority,
			entries[index].path, &entries[index].result);
		if (result)
			return result;
		if (!same_expected(
		    &entries[index].result, &entries[index].after))
			return ESTALE;
	}
	return 0;
}

static int print_base64(int fd, const uint8_t *value, size_t length)
{
	static const char alphabet[] =
		"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	char block[4];
	for (size_t at = 0; at < length; at += 3) {
		const size_t remaining = length - at;
		const uint32_t first = value[at];
		const uint32_t second = remaining > 1 ? value[at + 1] : 0;
		const uint32_t third = remaining > 2 ? value[at + 2] : 0;
		const uint32_t combined =
			(first << 16) | (second << 8) | third;
		block[0] = alphabet[(combined >> 18) & 0x3fU];
		block[1] = alphabet[(combined >> 12) & 0x3fU];
		block[2] = remaining > 1
			? alphabet[(combined >> 6) & 0x3fU] : '=';
		block[3] = remaining > 2
			? alphabet[combined & 0x3fU] : '=';
		const int error = write_all(fd, block, sizeof(block));
		if (error)
			return error;
	}
	return 0;
}

static int print_digest(int fd, const uint8_t digest[32])
{
	static const char hexadecimal[] = "0123456789abcdef";
	char output[64];
	for (size_t index = 0; index < 32; index++) {
		output[index * 2] = hexadecimal[digest[index] >> 4];
		output[index * 2 + 1] =
			hexadecimal[digest[index] & 0x0f];
	}
	return write_all(fd, output, sizeof(output));
}

static int write_receipt(
	const char *transition, const char *selection,
	const char *attempt, const char *manifest, const char *policy,
	const char *plan_sha256, const char *proposal_object,
	const char *candidate_object,
	const struct physical_authority *proposal_authority,
	const struct physical_authority *candidate_authority,
	const struct plan_entry *entries, size_t count,
	uint64_t aggregate)
{
	char prefix[2048];
	const int prefix_length = snprintf(
		prefix, sizeof(prefix),
		"{\"format\":\"pi-workflow-native-publication\","
		"\"formatVersion\":1,\"transitionId\":\"%s\","
		"\"selectionId\":\"%s\",\"publicationAttemptId\":\"%s\","
		"\"manifestHash\":\"%s\",\"projectionPolicyHash\":\"%s\","
		"\"planSha256\":\"%s\",\"proposalObjectId\":\"%s\","
		"\"candidateObjectId\":\"%s\","
		"\"proposalSubvolumeId\":\"%" PRIu64 "\","
		"\"candidateSubvolumeId\":\"%" PRIu64 "\","
		"\"publisherNamespacePid\":\"%ld\",\"entries\":[",
		transition, selection, attempt, manifest, policy,
		plan_sha256, proposal_object, candidate_object,
		(uint64_t)proposal_authority->subvolume.treeid,
		(uint64_t)candidate_authority->subvolume.treeid,
		(long)getpid());
	if (prefix_length < 1 ||
	    (size_t)prefix_length >= sizeof(prefix))
		return EOVERFLOW;
	int result = write_all(
		STDOUT_FILENO, prefix, (size_t)prefix_length);
	for (size_t index = 0; index < count && !result; index++) {
		const struct plan_entry *entry = &entries[index];
		char row[2048];
		const int row_length = snprintf(
			row, sizeof(row),
			"%s{\"pathBase64\":\"",
			index ? "," : "");
		if (row_length < 1 ||
		    (size_t)row_length >= sizeof(row)) {
			result = EOVERFLOW;
			break;
		}
		result = write_all(
			STDOUT_FILENO, row, (size_t)row_length);
		if (!result)
			result = print_base64(
				STDOUT_FILENO,
				(const uint8_t *)entry->path,
				strlen(entry->path));
		const int details_length = snprintf(
			row, sizeof(row),
			"\",\"changeId\":\"%s\","
			"\"beforeStateHash\":\"%s\","
			"\"sourceStateHash\":\"%s\","
			"\"resultStateHash\":\"%s\","
			"\"bytesCopied\":%" PRIu64 ","
			"\"mode\":",
			entry->change_id,
			entry->before.state_hash,
			entry->after.state_hash,
			entry->after.state_hash,
			entry->bytes_copied);
		if (!result &&
		    (details_length < 1 ||
		     (size_t)details_length >= sizeof(row)))
			result = EOVERFLOW;
		if (!result)
			result = write_all(
				STDOUT_FILENO, row,
				(size_t)details_length);
		if (!result) {
			if (entry->after.kind == STATE_ABSENT) {
				result = write_all(
					STDOUT_FILENO, "null", 4);
			} else {
				const int length = snprintf(
					row, sizeof(row), "%u",
					(unsigned int)entry->after.mode);
				if (length < 1 ||
				    (size_t)length >= sizeof(row))
					result = EOVERFLOW;
				else
					result = write_all(
						STDOUT_FILENO, row,
						(size_t)length);
			}
		}
		const bool source_present =
			entry->source.kind != STATE_ABSENT;
		const bool result_present =
			entry->result.kind != STATE_ABSENT;
		char source_inode[40];
		char result_inode[40];
		const int source_inode_length = source_present
			? snprintf(
				source_inode, sizeof(source_inode),
				"\"%" PRIu64 "\"", entry->source.inode)
			: snprintf(
				source_inode, sizeof(source_inode), "null");
		const int result_inode_length = result_present
			? snprintf(
				result_inode, sizeof(result_inode),
				"\"%" PRIu64 "\"", entry->result.inode)
			: snprintf(
				result_inode, sizeof(result_inode), "null");
		const int identity_length = snprintf(
			row, sizeof(row),
			",\"sourceInode\":%s,"
			"\"resultInode\":%s,"
			"\"sourceContentHash\":",
			source_inode, result_inode);
		if (!result &&
		    (source_inode_length < 1 ||
		     (size_t)source_inode_length >= sizeof(source_inode) ||
		     result_inode_length < 1 ||
		     (size_t)result_inode_length >= sizeof(result_inode) ||
		     identity_length < 1 ||
		     (size_t)identity_length >= sizeof(row)))
			result = EOVERFLOW;
		if (!result)
			result = write_all(
				STDOUT_FILENO, row,
				(size_t)identity_length);
		if (!result && entry->source.has_digest) {
			result = write_all(
				STDOUT_FILENO, "\"sha256:", 8);
			if (!result)
				result = print_digest(
					STDOUT_FILENO,
					entry->source.digest);
			if (!result)
				result = write_all(
					STDOUT_FILENO, "\"", 1);
		} else if (!result) {
			result = write_all(
				STDOUT_FILENO, "null", 4);
		}
		if (!result)
			result = write_all(
				STDOUT_FILENO,
				",\"resultContentHash\":", 21);
		if (!result && entry->result.has_digest) {
			result = write_all(
				STDOUT_FILENO, "\"sha256:", 8);
			if (!result)
				result = print_digest(
					STDOUT_FILENO,
					entry->result.digest);
			if (!result)
				result = write_all(
					STDOUT_FILENO, "\"}", 2);
		} else if (!result) {
			result = write_all(
				STDOUT_FILENO, "null}", 5);
		}
	}
	char suffix[512];
	const int suffix_length = snprintf(
		suffix, sizeof(suffix),
		"],\"aggregateBytesCopied\":%" PRIu64 ","
		"\"synchronized\":true,\"complete\":true,"
		"\"productionAdmission\":false}\n",
		aggregate);
	if (!result &&
	    (suffix_length < 1 ||
	     (size_t)suffix_length >= sizeof(suffix)))
		result = EOVERFLOW;
	if (!result)
		result = write_all(
			STDOUT_FILENO, suffix, (size_t)suffix_length);
	if (!result && fsync(STDOUT_FILENO) < 0)
		result = errno;
	return result;
}

static int wait_release(void)
{
	char packet[32];
	const ssize_t amount = recv(
		STDERR_FILENO, packet, sizeof(packet), 0);
	if (amount < 0)
		return errno;
	return amount == 8 && memcmp(packet, "release\n", 8) == 0
		? 0 : ECANCELED;
}

int main(int argc, char **argv)
{
	/*
	 * transition, selection, attempt, manifest, projection policy,
	 * plan SHA-256, P object, C object,
	 * P filesystem/metadata/subvolume/parent/subvolume-id,
	 * C filesystem/metadata/subvolume/parent/subvolume-id.
	 */
	if (argc != 19 ||
	    !fixed_id(argv[1], "transition_", 32) ||
	    !fixed_id(argv[2], "selection_", 32) ||
	    !fixed_id(argv[3], "publication_", 32) ||
	    !fixed_hash(argv[4]) || !fixed_hash(argv[5]) ||
	    !fixed_hash(argv[6]) ||
	    !fixed_id(argv[7], "obj_", 32) ||
	    !fixed_id(argv[8], "obj_", 32) ||
	    prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) < 0) {
		send_failure(EINVAL);
		return 2;
	}
	if (!sha256_self_test()) {
		failure_stage = "self-test";
		send_failure(EIO);
		return 1;
	}
	failure_stage = "credentials";
	int error = exact_credentials();
	if (!error) {
		failure_stage = "root-isolation";
		error = private_root_isolated();
	}
	if (error) {
		send_failure(error);
		return 1;
	}
	failure_stage = "proposal-authority";
	struct physical_authority proposal_authority;
	const int proposal_physical = inspect_physical(
		PROPOSAL_AUTHORITY_PATH, true, &argv[9],
		&proposal_authority);
	if (proposal_physical < 0) {
		send_failure(errno);
		return 1;
	}
	failure_stage = "candidate-authority";
	struct physical_authority candidate_authority;
	const int candidate_physical = inspect_physical(
		CANDIDATE_AUTHORITY_PATH, false, &argv[14],
		&candidate_authority);
	if (candidate_physical < 0) {
		error = errno;
		close(proposal_physical);
		send_failure(error);
		return 1;
	}
	if (memcmp(
	    proposal_authority.filesystem_uuid,
	    candidate_authority.filesystem_uuid,
	    BTRFS_FSID_SIZE) != 0 ||
	    memcmp(
		    proposal_authority.metadata_uuid,
		    candidate_authority.metadata_uuid,
		    BTRFS_FSID_SIZE) != 0) {
		close(proposal_physical);
		close(candidate_physical);
		send_failure(EXDEV);
		return 1;
	}
	failure_stage = "proposal-project-view";
	const int proposal = open_semantic_root(
		PROPOSAL_PATH, &proposal_authority, true);
	if (proposal < 0) {
		error = errno;
		close(proposal_physical);
		close(candidate_physical);
		send_failure(error);
		return 1;
	}
	failure_stage = "candidate-project-view";
	const int candidate = open_semantic_root(
		CANDIDATE_PATH, &candidate_authority, false);
	if (candidate < 0) {
		error = errno;
		close(proposal);
		close(proposal_physical);
		close(candidate_physical);
		send_failure(error);
		return 1;
	}
	char ready[MAXIMUM_PACKET_BYTES];
	const int ready_length = snprintf(
		ready, sizeof(ready),
		"{\"event\":\"ready\",\"transitionId\":\"%s\","
		"\"selectionId\":\"%s\",\"namespacePid\":\"%ld\","
		"\"proposalDevice\":\"%" PRIu64 "\","
		"\"proposalInode\":\"%" PRIu64 "\","
		"\"proposalMountId\":\"%" PRIu64 "\","
		"\"candidateDevice\":\"%" PRIu64 "\","
		"\"candidateInode\":\"%" PRIu64 "\","
		"\"candidateMountId\":\"%" PRIu64 "\","
		"\"credentials\":\"all-five-empty\","
		"\"rootIsolation\":\"private-empty-root\","
		"\"proposalReadOnly\":true,"
		"\"candidateReadOnly\":false,"
		"\"projectionPolicyHash\":\"%s\"}\n",
		argv[1], argv[2], (long)getpid(),
		proposal_authority.device,
		proposal_authority.inode,
		proposal_authority.mount_id,
		candidate_authority.device,
		candidate_authority.inode,
		candidate_authority.mount_id,
		argv[5]);
	if (ready_length < 1 ||
	    (size_t)ready_length >= sizeof(ready) ||
	    send_packet(ready) != 0) {
		close(proposal);
		close(candidate);
		close(proposal_physical);
		close(candidate_physical);
		return 1;
	}
	failure_stage = "release";
	error = wait_release();
	struct plan_entry *entries = NULL;
	size_t count = 0;
	uint64_t aggregate = 0;
	if (!error) {
		failure_stage = "plan";
		error = read_plan(
			argv[1], argv[2], argv[4], argv[5], argv[6],
			&entries, &count, &aggregate);
	}
	if (!error) {
		failure_stage = "publication";
		error = publish_entries(
			proposal, candidate,
			&proposal_authority, &candidate_authority,
			entries, count);
	}
	if (!error) {
		failure_stage = "receipt";
		error = write_receipt(
			argv[1], argv[2], argv[3], argv[4], argv[5],
			argv[6], argv[7], argv[8],
			&proposal_authority, &candidate_authority,
			entries, count, aggregate);
	}
	for (size_t index = 0; index < count; index++)
		free(entries[index].path);
	free(entries);
	const int proposal_close_error = close(proposal) < 0 ? errno : 0;
	const int candidate_close_error = close(candidate) < 0 ? errno : 0;
	const int proposal_physical_close_error =
		close(proposal_physical) < 0 ? errno : 0;
	const int candidate_physical_close_error =
		close(candidate_physical) < 0 ? errno : 0;
	if (!error && proposal_close_error)
		error = proposal_close_error;
	if (!error && candidate_close_error)
		error = candidate_close_error;
	if (!error && proposal_physical_close_error)
		error = proposal_physical_close_error;
	if (!error && candidate_physical_close_error)
		error = candidate_physical_close_error;
	if (error) {
		send_failure(error);
		return 1;
	}
	const char done[] =
		"{\"event\":\"done\",\"receiptDurable\":true}\n";
	return send_packet(done) == 0 ? 0 : 1;
}
