// Run a local npm fixture with read access to its pinned code and runtime.
// No inherited user configuration, npm lifecycle tools, or TCP access.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/landlock.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

static void fail(const char *what) {
  perror(what);
  exit(125);
}

static void allow(int fd, const char *name, unsigned long long rights) {
  const int path = open(name, O_PATH | O_CLOEXEC);
  if (path < 0) fail("opening Landlock path");
  const struct landlock_path_beneath_attr rule = {
      .allowed_access = rights, .parent_fd = path,
  };
  if (syscall(SYS_landlock_add_rule, fd, LANDLOCK_RULE_PATH_BENEATH, &rule, 0) != 0)
    fail("allowing Landlock path");
  close(path);
}

int main(int argc, char **argv) {
  if (argc < 4) return 125;
  const int abi = syscall(SYS_landlock_create_ruleset, NULL, 0,
                          LANDLOCK_CREATE_RULESET_VERSION);
  if (abi < 4) {
    fprintf(stderr, "Landlock ABI 4 or later is required\n");
    return 125;
  }

  const struct landlock_ruleset_attr rules = {
      .handled_access_fs = (LANDLOCK_ACCESS_FS_TRUNCATE << 1) - 1,
      .handled_access_net = LANDLOCK_ACCESS_NET_BIND_TCP | LANDLOCK_ACCESS_NET_CONNECT_TCP,
  };
  const int fd = syscall(SYS_landlock_create_ruleset, &rules, sizeof(rules), 0);
  if (fd < 0) fail("creating Landlock ruleset");
  const unsigned long long read_only = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
  allow(fd, "/usr/lib", read_only | LANDLOCK_ACCESS_FS_EXECUTE);
  allow(fd, "/lib", read_only | LANDLOCK_ACCESS_FS_EXECUTE);
  if (access("/lib64", F_OK) == 0) allow(fd, "/lib64", read_only | LANDLOCK_ACCESS_FS_EXECUTE);
  allow(fd, "/dev/null", LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE);
  allow(fd, "/dev/urandom", LANDLOCK_ACCESS_FS_READ_FILE);
  // Required at startup by the system OpenSSL provider and getpwuid().
  allow(fd, "/etc/ssl/openssl.cnf", LANDLOCK_ACCESS_FS_READ_FILE);
  allow(fd, "/etc/passwd", LANDLOCK_ACCESS_FS_READ_FILE);
  // The host observes its own memory use and umask for process.report.
  allow(fd, "/proc/self/stat", LANDLOCK_ACCESS_FS_READ_FILE);
  allow(fd, "/proc/self/statm", LANDLOCK_ACCESS_FS_READ_FILE);
  allow(fd, "/proc/self/status", LANDLOCK_ACCESS_FS_READ_FILE);
  allow(fd, argv[1], read_only);
  allow(fd, argv[2], LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE);
  allow(fd, ".", read_only | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE |
                 LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE |
                 LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG |
                 LANDLOCK_ACCESS_FS_MAKE_SYM | LANDLOCK_ACCESS_FS_REFER);
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) fail("setting no_new_privs");
  if (syscall(SYS_landlock_restrict_self, fd, 0) != 0) fail("applying Landlock ruleset");
  close(fd);
  // The runner creates this dummy file outside the disposable project.
  // Refuse to start if the negative read check fails for any other reason.
  if (open("../outside-dummy", O_RDONLY) != -1 || errno != EACCES) {
    fprintf(stderr, "Landlock read isolation check failed\n");
    return 125;
  }
  execv(argv[2], argv + 2);
  fail("starting runtime");
}
