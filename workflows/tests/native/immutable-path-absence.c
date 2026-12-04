#define main workflow_btrfs_helper_main
#include "../../native/workflow-btrfs-helper.c"
#undef main
#include <assert.h>

int main(void)
{
	assert(geteuid() != 0);
	char template[] = "/tmp/immutable-path-absence-XXXXXX";
	char *root = mkdtemp(template);
	assert(root);
	int directory = open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
	assert(directory >= 0);
	assert(dup2(directory, SOURCE_FD) == SOURCE_FD);
	int file = openat(SOURCE_FD, "node", O_CREAT | O_EXCL | O_WRONLY, 0600);
	assert(file >= 0);
	close(file);
	assert(symlinkat("node", SOURCE_FD, "link") == 0);
	struct statx status = {0};
	/* These cases stop at openat2, before any root metadata is consulted.
	 * Full immutable-root authority is checked on real Btrfs in the VM. */
	struct inspected_path_state state = {0};
	for (size_t i = 0; i < 3; i++) {
		const char *paths[] = {"node/child", "node/child/grandchild", "missing/child"};
		assert(inspect_one_path(&status, status.stx_subvol, paths[i], false, &state) == 0);
		assert(state.kind == PATH_STATE_ABSENT);
	}
	assert(inspect_one_path(&status, status.stx_subvol, "link/child", false, &state) == ELOOP);
	assert(unlinkat(SOURCE_FD, "link", 0) == 0);
	assert(unlinkat(SOURCE_FD, "node", 0) == 0);
	close(SOURCE_FD);
	if (directory != SOURCE_FD) close(directory);
	assert(rmdir(root) == 0);
	puts("immutable path absence: non-directory and symlink boundary cases passed");
	return 0;
}
