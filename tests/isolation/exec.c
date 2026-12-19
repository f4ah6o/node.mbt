/* Test harness only. Restrict this process and its descendants to a fresh
 * filesystem tree, plus the kernel-selected program interpreter. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/landlock.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

static int allow_path(int rules, const char *name, uint64_t mask) {
    int path = open(name, O_PATH | O_CLOEXEC);
    if (path < 0) return -1;
    struct landlock_path_beneath_attr rule = {.allowed_access = mask, .parent_fd = path};
    int status = syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0);
    close(path);
    return status;
}

int main(int argc, char **argv) {
    if (argc < 4) return 2;
    long abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (abi < 1) { perror("Landlock unavailable"); return 125; }
    const uint64_t rx = LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE;
    const uint64_t tree = rx | LANDLOCK_ACCESS_FS_READ_DIR;
    uint64_t all = (1ULL << 13) - 1;
    if (abi >= 2) all |= LANDLOCK_ACCESS_FS_REFER;
    if (abi >= 3) all |= LANDLOCK_ACCESS_FS_TRUNCATE;
    struct landlock_ruleset_attr policy = {.handled_access_fs = all};
    int rules = syscall(SYS_landlock_create_ruleset, &policy, sizeof(policy), 0);
    if (rules < 0 || allow_path(rules, argv[1], tree) || allow_path(rules, argv[2], rx) ||
        prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0 || syscall(SYS_landlock_restrict_self, rules, 0)) {
        perror("Cannot install read-only test policy");
        return 125;
    }
    close(rules);
    /* Check the policy with a file that existed before restriction. */
    int fd = open("/bin/sh", O_RDONLY);
    if (fd >= 0 || errno != EACCES) {
        fprintf(stderr, "Negative control did not return EACCES\n");
        return 126;
    }
    execv(argv[3], argv + 3);
    perror("Failed to execute standalone CLI");
    return 127;
}
