#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/fsverity.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <unistd.h>

struct workflow_fsverity_digest {
	uint16_t digest_algorithm;
	uint16_t digest_size;
	uint8_t bytes[64];
};

static bool safe_absolute_path(const char *value)
{
	if (value == NULL)
		return false;
	const size_t length = strlen(value);
	if (length < 2 || length >= PATH_MAX || value[0] != '/' ||
	    value[length - 1] == '/')
		return false;
	const char *component = value + 1;
	for (const char *cursor = component;; cursor++) {
		const char byte = *cursor;
		if (byte != '/' && byte != '\0') {
			if ((unsigned char)byte < 0x20U || byte == 0x7f ||
			    byte == '\\')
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

static int controlled_regular(const char *path, struct stat *status)
{
	const int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
	if (fd < 0)
		return -1;
	if (fstat(fd, status) < 0 || !S_ISREG(status->st_mode) ||
	    status->st_uid != 0 || status->st_gid != 0 ||
	    (status->st_mode & 0022) != 0 || status->st_nlink != 1) {
		const int saved = errno != 0 ? errno : EPERM;
		close(fd);
		errno = saved;
		return -1;
	}
	return fd;
}

static int measure(int fd, struct workflow_fsverity_digest *digest)
{
	memset(digest, 0, sizeof(*digest));
	digest->digest_size = sizeof(digest->bytes);
	if (ioctl(fd, FS_IOC_MEASURE_VERITY, digest) < 0)
		return errno;
	if (digest->digest_algorithm != FS_VERITY_HASH_ALG_SHA256 ||
	    digest->digest_size != 32)
		return EPROTO;
	return 0;
}

int main(int argc, char **argv)
{
	if (argc != 3 || geteuid() != 0 ||
	    (strcmp(argv[1], "seal") != 0 &&
	     strcmp(argv[1], "measure") != 0) ||
	    !safe_absolute_path(argv[2])) {
		(void)fprintf(
			stderr,
			"usage: workflow-fsverity seal|measure ABSOLUTE_FILE\n");
		return 2;
	}
	struct stat before;
	const int fd = controlled_regular(argv[2], &before);
	if (fd < 0) {
		perror("workflow-fsverity open");
		return 1;
	}
	if (strcmp(argv[1], "seal") == 0) {
		const struct fsverity_enable_arg enable = {
			.version = 1,
			.hash_algorithm = FS_VERITY_HASH_ALG_SHA256,
			.block_size = 4096,
		};
		if (ioctl(fd, FS_IOC_ENABLE_VERITY, &enable) < 0 &&
		    errno != EEXIST) {
			perror("workflow-fsverity seal");
			close(fd);
			return 1;
		}
	}
	struct workflow_fsverity_digest digest;
	const int measured = measure(fd, &digest);
	struct stat after;
	struct stat named;
	if (measured != 0 || fstat(fd, &after) < 0 ||
	    lstat(argv[2], &named) < 0 ||
	    before.st_dev != after.st_dev ||
	    before.st_ino != after.st_ino ||
	    before.st_size != after.st_size ||
	    after.st_dev != named.st_dev ||
	    after.st_ino != named.st_ino ||
	    !S_ISREG(named.st_mode) || named.st_nlink != 1) {
		errno = measured != 0 ? measured : EPERM;
		perror("workflow-fsverity measure");
		close(fd);
		return 1;
	}
	if (printf("fsverity-v1 sha256:") < 0) {
		close(fd);
		return 1;
	}
	for (uint16_t index = 0; index < digest.digest_size; index++) {
		if (printf("%02x", digest.bytes[index]) < 0) {
			close(fd);
			return 1;
		}
	}
	if (printf(" %lld\n", (long long)after.st_size) < 0 ||
	    fflush(stdout) != 0) {
		close(fd);
		return 1;
	}
	close(fd);
	return 0;
}
