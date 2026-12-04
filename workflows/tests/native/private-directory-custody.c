#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void must(int result, const char *operation) {
  if (result < 0) { perror(operation); exit(111); }
}

#include "../../native/workflow-private-evidence.h"

/* Exercise the actual descriptor checks, never the privileged worker main. */
int main(int argc, char **argv) {
  if (argc != 2) return 2;
  int reopened;
  if (!strcmp(argv[1], "project")) reopened = issued_project_directory(3);
  else if (!strcmp(argv[1], "private")) reopened = issued_directory(3);
  else return 2;
  must(close(reopened), "reopened close");
  puts("descriptor accepted");
  return 0;
}
