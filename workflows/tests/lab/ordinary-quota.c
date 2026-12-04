/* Guest-only fd-custody probe: unchanged production quota parser/effect,
 * stdout instead of socket transport. No installed endpoint is used. */
#define main reviewed_physical_broker_main
#include "../../native/workflow-physical-broker.c"
#undef main

int main(int argc, char **argv)
{
	const char prefix[] = "/lab/workspaces/remediation-r05-objects-";
	char target[4096];
	ssize_t length = readlink("/proc/self/fd/3", target, sizeof(target) - 1);
	if (geteuid() != 0 || length <= 0 || (size_t)length >= sizeof(target) - 1)
		return 1;
	target[length] = '\0';
	size_t end = sizeof(prefix) - 1 + 12;
	if ((size_t)length <= end || strncmp(target, prefix, sizeof(prefix) - 1) || target[end] != '/')
		return 1;
	for (size_t i = sizeof(prefix) - 1; i < end; i++)
		if (!((target[i] >= 'a' && target[i] <= 'f') || (target[i] >= '0' && target[i] <= '9')))
			return 1;
	if ((argc != 6 && argc != 7) || strcmp(argv[1], "quota"))
		return 1;
	char report[4096];
	snprintf(report, sizeof(report), "%.*s/quota-fd-%ld.txt", (int)end, target, (long)getpid());
	int output = open(report, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
	struct stat st;
	if (output < 0 || fstat(3, &st)) return 1;
	dprintf(output, "path=%s\ndevice=%ju\ninode=%ju\noperation=%s\nrun=%s\n",
		target, (uintmax_t)st.st_dev, (uintmax_t)st.st_ino, argv[2], argv[3]);
	fsync(output);
	close(output);
	char request[1024];
	int size = snprintf(request, sizeof(request), "quota-v2 %s %s %s %s%s%s\n",
		argv[2], argv[3], argv[4], argv[5], argc == 7 ? " " : "", argc == 7 ? argv[6] : "");
	if (size < 1 || (size_t)size >= sizeof(request)) return 1;
	serve_quota(STDOUT_FILENO, request, (size_t)size, 3);
	return 0;
}
