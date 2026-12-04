#define main workflow_btrfs_helper_main
#include "../../native/workflow-btrfs-helper.c"
#undef main
#include <assert.h>
#include <sys/mman.h>

/* Runs on an ordinary Btrfs directory, unprivileged: the walk and the per-path
 * inspection need STATX_SUBVOL, not a read-only subvolume. The read-only
 * authority checks of the `tree` verb are exercised on real storage in the VM. */

static void reset_exclusions(void)
{
	free(exclusion_paths);
	free(exclusion_bytes);
	exclusion_paths = NULL;
	exclusion_bytes = NULL;
	exclusion_count = 0;
}

static int exclusions_from(const char *bytes, size_t length, const char *count)
{
	int pipes[2];
	assert(pipe(pipes) == 0);
	assert(write(pipes[1], bytes, length) == (ssize_t)length);
	close(pipes[1]);
	const int saved = dup(STDIN_FILENO);
	assert(dup2(pipes[0], STDIN_FILENO) == STDIN_FILENO);
	close(pipes[0]);
	reset_exclusions();
	const int error = read_exclusions(count);
	assert(dup2(saved, STDIN_FILENO) == STDIN_FILENO);
	close(saved);
	return error;
}

/* Run `work` with stdout captured in a memfd; return the NUL-terminated text. */
static char *captured(int (*work)(void *), void *context, int *result)
{
	fflush(stdout);
	const int saved = dup(STDOUT_FILENO);
	const int memory = memfd_create("captured", MFD_CLOEXEC);
	assert(saved >= 0 && memory >= 0);
	assert(dup2(memory, STDOUT_FILENO) == STDOUT_FILENO);
	*result = work(context);
	fflush(stdout);
	assert(dup2(saved, STDOUT_FILENO) == STDOUT_FILENO);
	close(saved);
	const off_t length = lseek(memory, 0, SEEK_END);
	char *text = calloc((size_t)length + 1, 1);
	assert(text && pread(memory, text, (size_t)length, 0) == length);
	close(memory);
	return text;
}

struct walk_case {
	struct statx root;
	struct tree_walk walk;
};

static int run_walk(void *input)
{
	struct walk_case *value = input;
	value->walk = (struct tree_walk){ .root = &value->root,
					  .subvolume = value->root.stx_subvol };
	return walk_tree(SOURCE_FD, "", 0, &value->walk);
}

struct state_case {
	const struct statx *root;
	const char *path;
};

static int run_state(void *input)
{
	struct state_case *value = input;
	struct inspected_path_state state;
	const int error = inspect_one_path(value->root, value->root->stx_subvol,
					   value->path, false, &state);
	if (!error) {
		print_state_object(&state);
		free_inspected_path_state(&state);
	}
	return error;
}

static void write_file(const char *name, const char *body)
{
	const int file = openat(SOURCE_FD, name, O_CREAT | O_EXCL | O_WRONLY, 0640);
	assert(file >= 0);
	assert(write(file, body, strlen(body)) == (ssize_t)strlen(body));
	close(file);
}

static void check_readable_rule(void)
{
	struct statx s = {0};
	s.stx_uid = 0; s.stx_gid = 0;
	s.stx_mode = S_IFREG | 0644; assert(storage_readable(&s));
	s.stx_mode = S_IFREG | 0640; assert(!storage_readable(&s));
	s.stx_gid = 1000; assert(storage_readable(&s));
	s.stx_uid = 1000; s.stx_mode = S_IFREG | 0240; assert(!storage_readable(&s));
	s.stx_uid = 0; s.stx_gid = 0;
	s.stx_mode = S_IFDIR | 0755; assert(storage_readable(&s));
	s.stx_mode = S_IFDIR | 0754; assert(!storage_readable(&s));
	s.stx_uid = 1000; s.stx_mode = S_IFDIR | 0600; assert(!storage_readable(&s));
	s.stx_mode = S_IFLNK | 0777; assert(storage_readable(&s));
	s.stx_uid = 0; s.stx_mode = S_IFREG | 04004; assert(bootstrap_mode(&s) == 0404);
	s.stx_mode = S_IFDIR | 01005; assert(bootstrap_mode(&s) == 0505);
	s.stx_uid = 1000; s.stx_mode = S_IFREG | 0600; assert(bootstrap_mode(&s) == 0600);
}

static void check_exclusion_parser(void)
{
	assert(exclusions_from("a\0b/c\0", 6, "2") == 0);
	assert(exclusion_count == 2 && excluded("b/c") && !excluded("b"));
	assert(exclusions_from("b\0a\0", 4, "2") == EINVAL);
	assert(exclusions_from("a\0a\0", 4, "2") == EINVAL);
	assert(exclusions_from("a\0", 2, "2") == EINVAL);
	assert(exclusions_from("a\0b\0", 4, "1") == EINVAL);
	assert(exclusions_from("a", 1, "1") == EINVAL);
	assert(exclusions_from("/a\0", 3, "1") == EINVAL);
	assert(exclusions_from("a/../b\0", 7, "1") == EINVAL);
	assert(exclusions_from("", 0, "01") == EINVAL);
	assert(exclusions_from("", 0, "0") == 0 && exclusion_count == 0);
	reset_exclusions();
}

int main(int argc, char **argv)
{
	assert(geteuid() != 0 && argc == 2);
	check_readable_rule();
	check_exclusion_parser();

	char template[PATH_MAX];
	assert(snprintf(template, sizeof(template), "%s/tree-walk-XXXXXX", argv[1]) > 0);
	char *root = mkdtemp(template);
	assert(root);
	const int directory = open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
	assert(directory >= 0 && dup2(directory, SOURCE_FD) == SOURCE_FD);
	write_file("a", "alpha");
	assert(linkat(SOURCE_FD, "a", SOURCE_FD, "hard", 0) == 0);
	assert(mkdirat(SOURCE_FD, "d", 0750) == 0);
	write_file("d/x", "x");
	write_file("d/y", "ignored file");
	write_file("q\"uote", "quote");
	assert(symlinkat("a", SOURCE_FD, "link") == 0);
	assert(mkdirat(SOURCE_FD, "skip", 0700) == 0);
	write_file("skip/bad\\name", "never listed");
	assert(mkdirat(SOURCE_FD, "skip/deep", 0700) == 0);
	/* Btrfs fixes a directory's last index when it is opened: reopen it. */
	const int populated = open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
	assert(populated >= 0 && dup2(populated, SOURCE_FD) == SOURCE_FD);
	close(populated);

	struct walk_case walk = {0};
	assert(statx_fd(SOURCE_FD, &walk.root) == 0);
	assert(exclusions_from("d/y\0skip\0", 9, "2") == 0);
	int result;
	char *text = captured(run_walk, &walk, &result);
	assert(result == 0);
	assert(walk.walk.entries == 6 && walk.walk.excluded == 2);
	assert(walk.walk.bytes == 5 + 5 + 1 + 5);

	/* Bytewise pre-order, and each line is exactly `state` for its path. */
	const char *expected[] = { "a", "d", "d/x", "hard", "link", "q\"uote" };
	const char *escaped[] = { "a", "d", "d/x", "hard", "link", "q\\\"uote" };
	char *line = text;
	for (size_t index = 0; index < 6; index++) {
		char *end = strchr(line, '\n');
		assert(end);
		*end = '\0';
		struct state_case state = { &walk.root, expected[index] };
		char *body = captured(run_state, &state, &result);
		assert(result == 0);
		char *want = NULL;
		assert(asprintf(&want, "{\"path\":\"%s\",\"state\":%s}", escaped[index], body) > 0);
		assert(strcmp(line, want) == 0);
		free(want);
		free(body);
		line = end + 1;
	}
	assert(*line == '\0');
	assert(strstr(text, "\"linkCount\":\"2\""));
	free(text);

	/* Without its exclusion the unrepresentable name refuses the walk. The
	 * helper walks once per process; this second walk rewinds the shared
	 * directory offset first. */
	assert(lseek(SOURCE_FD, 0, SEEK_SET) == 0);
	assert(exclusions_from("d/y\0", 4, "1") == 0);
	text = captured(run_walk, &walk, &result);
	assert(result == EILSEQ);
	free(text);
	reset_exclusions();

	assert(unlinkat(SOURCE_FD, "skip/bad\\name", 0) == 0);
	assert(unlinkat(SOURCE_FD, "skip/deep", AT_REMOVEDIR) == 0);
	assert(unlinkat(SOURCE_FD, "skip", AT_REMOVEDIR) == 0);
	for (const char *name = "a\0hard\0link\0q\"uote\0d/x\0d/y\0"; *name; name += strlen(name) + 1)
		assert(unlinkat(SOURCE_FD, name, 0) == 0);
	assert(unlinkat(SOURCE_FD, "d", AT_REMOVEDIR) == 0);
	close(SOURCE_FD);
	if (directory != SOURCE_FD) close(directory);
	assert(rmdir(root) == 0);
	puts("immutable tree walk: parity, exclusion and storage-source cases passed");
	return 0;
}
