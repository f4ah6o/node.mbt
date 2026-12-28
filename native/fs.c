/* Thin libuv bindings. Async requests own their paths and byte snapshots, so
 * workers never access values retained by QuickJS or a detached ArrayBuffer.
 * Both entry points use the same request decoder and result conversion. */
#include "host.h"
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <math.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#ifdef __linux__
#include <sys/vfs.h>
#endif
#include <unistd.h>

/* Directory cursors outlive an individual libuv request. Never expose a
 * native pointer to guest JavaScript, or free a cursor during a pending read. */
typedef struct FsDir FsDir;
struct FsDir {
    JSContext *ctx;
    uv_dir_t *value;
    uint32_t id;
    int busy;
    FsDir *next, *prev;
};
static _Thread_local FsDir *directories;
static _Thread_local uint32_t dir_sequence;

static void close_cursor(uv_dir_t *dir) {
    uv_fs_t q;
    uv_fs_closedir(NULL, &q, dir, NULL);
    uv_fs_req_cleanup(&q);
}

static void discard_cursor(FsDir *dir, int close_native) {
    if (close_native) close_cursor(dir->value);
    if (dir->prev) dir->prev->next = dir->next;
    else directories = dir->next;
    if (dir->next) dir->next->prev = dir->prev;
    free(dir);
}

static JSValue save_cursor(JSContext *ctx, uv_dir_t *value) {
    FsDir *dir = calloc(1, sizeof(*dir));
    if (!dir) {
        close_cursor(value);
        return JS_ThrowOutOfMemory(ctx);
    }
    dir->ctx = ctx;
    dir->value = value;
    dir->id = ++dir_sequence;
    dir->next = directories;
    if (directories) directories->prev = dir;
    directories = dir;
    return JS_NewUint32(ctx, dir->id);
}

typedef struct FsRequest FsRequest;

/* Operations with no direct libuv equivalent share its worker pool and the
 * usual fs completion. A path read can return bytes or hand an fd back to
 * the event loop for the chunked protocol. */
typedef struct {
    uv_work_t work;
    enum { FS_RESULT_DEFAULT, FS_RESULT_BYTES, FS_RESULT_FD } result;
    uint64_t size;
#ifdef __linux__
    struct statfs value;
#endif
} FsWork;

struct FsRequest {
    uv_fs_t req;
    JSContext *ctx;
    JSValue callback;
    const char *name;
    uv_fs_type op;
    uint32_t id;
    char *path, *dest;
    uv_buf_t data;
    uv_buf_t *vectors;
    unsigned n_vectors;
    FsDir *directory;
    uv_dirent_t *entries;
    int fd, a, b;
    int64_t position, lease;
    double atime, mtime;
    int raw;  /* byte names, or bigint for stat */
    int managed, no_links;
    FsWork *custom;
    FsRequest *prev, *next;
};

/* A context never moves between threads. The list allows shutdown to release
 * callbacks and cancel work still waiting in libuv's pool. */
static _Thread_local FsRequest *pending;
static _Thread_local uint32_t request_sequence;

/* A worker shares the process descriptor table. Closing a descriptor in a
 * different thread must invalidate its original owner's cleanup entry before
 * the kernel can reuse the number. Keep a stale entry only for the warning
 * when that worker subsequently opens the same descriptor. */
typedef struct FsOwnedFd FsOwnedFd;
struct FsOwnedFd {
    JSContext *owner;
    int fd, live;
    int64_t lease;
    FsOwnedFd *next;
    void *packet;
};
static pthread_mutex_t descriptor_mutex = PTHREAD_MUTEX_INITIALIZER;
static FsOwnedFd *owned_descriptors;
static _Thread_local int track_descriptors;
static _Thread_local JSValue descriptor_warning;
static _Thread_local JSContext *draining_owner;
static _Thread_local int64_t lease_sequence;

static JSValue fs_track(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    if (argc > 1) {
        JS_FreeValue(ctx, descriptor_warning);
        descriptor_warning = JS_DupValue(ctx, argv[1]);
    }
    track_descriptors = argc && JS_ToBool(ctx, argv[0]);
    return JS_UNDEFINED;
}

static void fs_warn_fd(JSContext *ctx, int fd, int duplicate) {
    if (!track_descriptors || !JS_IsFunction(ctx, descriptor_warning)) return;
    JSValue args[] = { JS_NewInt32(ctx, fd), JS_NewBool(ctx, duplicate) };
    nm_enqueue(ctx, descriptor_warning, 2, args);
}

static int fs_track_open(JSContext *ctx, int fd, int64_t lease) {
    if (!track_descriptors && !lease) return 0;
    pthread_mutex_lock(&descriptor_mutex);
    FsOwnedFd *entry = owned_descriptors;
    while (entry && (entry->owner != ctx || entry->fd != fd)) entry = entry->next;
    int duplicate = entry != NULL;
    if (!entry) {
        entry = malloc(sizeof(*entry));
        if (!entry) {
            pthread_mutex_unlock(&descriptor_mutex);
            close(fd);
            JS_ThrowOutOfMemory(ctx);
            return -1;
        }
        *entry = (FsOwnedFd){ctx, fd, 1, lease, owned_descriptors, NULL};
        owned_descriptors = entry;
    }
    entry->live = 1;
    entry->lease = lease;
    pthread_mutex_unlock(&descriptor_mutex);
    if (duplicate) fs_warn_fd(ctx, fd, 1);
    return 0;
}

/* A binding FileHandle may be constructed before an invalid descriptor is
 * discovered. Give it an unmatchable lease in that case, so close reports
 * EBADF without affecting a later open or another owner's descriptor. */
static JSValue fs_claim_descriptor(JSContext *ctx, JSValueConst self, int argc,
                                   JSValueConst *argv) {
    (void)self;
    int32_t fd;
    int64_t lease = -1;
    if (argc < 1) return JS_ThrowTypeError(ctx, "file descriptor required");
    if (JS_ToInt32(ctx, &fd, argv[0])) return JS_EXCEPTION;
    pthread_mutex_lock(&descriptor_mutex);
    for (FsOwnedFd *entry = owned_descriptors; entry; entry = entry->next) {
        if (entry->owner == ctx && entry->fd == fd && entry->live &&
            !entry->lease && !entry->packet) {
            entry->lease = lease = ++lease_sequence;
            break;
        }
    }
    pthread_mutex_unlock(&descriptor_mutex);
    return JS_NewInt64(ctx, lease);
}

static int fs_track_close(JSContext *ctx, int fd, int64_t lease) {
    int owned = 0;
    pthread_mutex_lock(&descriptor_mutex);
    for (FsOwnedFd **slot = &owned_descriptors; *slot; ) {
        FsOwnedFd *entry = *slot;
        /* A FileHandle finalizer must never close a reused descriptor. */
        if (entry->fd == fd && (!lease || (entry->owner == ctx && entry->lease == lease))) {
            if (entry->owner == ctx) {
                owned = entry->live;
                *slot = entry->next;
                free(entry);
                continue;
            }
            entry->live = 0;
        }
        slot = &entry->next;
    }
    pthread_mutex_unlock(&descriptor_mutex);
    if (lease && !owned) return UV_EBADF;
    if (!owned) fs_warn_fd(ctx, fd, 0);
    return 0;
}

static void fs_drain_descriptors(void) {
    if (!draining_owner || pending) return;
    pthread_mutex_lock(&descriptor_mutex);
    for (FsOwnedFd **slot = &owned_descriptors; *slot; ) {
        FsOwnedFd *entry = *slot;
        if (entry->owner != draining_owner) {
            slot = &entry->next;
            continue;
        }
        *slot = entry->next;
        if (entry->live) close(entry->fd);
        free(entry);
    }
    pthread_mutex_unlock(&descriptor_mutex);
    draining_owner = NULL;
}

/* Transfer is transactional with native message delivery. A packet owns its
 * descriptors until the target adopts them, the send rolls back, or the
 * packet is discarded. These hooks run without touching a JS runtime. */
int nm_fs_transfer(JSContext *from, int fd, int64_t lease, void *packet) {
    if (!from || !packet || !lease) return -1;
    int result = -1;
    pthread_mutex_lock(&descriptor_mutex);
    for (FsOwnedFd *entry = owned_descriptors; entry; entry = entry->next) {
        if (entry->owner != from || entry->fd != fd || entry->lease != lease || !entry->live)
            continue;
        entry->owner = NULL;
        entry->packet = packet;
        result = 0;
        break;
    }
    pthread_mutex_unlock(&descriptor_mutex);
    return result;
}

void nm_fs_rollback(JSContext *from, void *packet) {
    if (!from || !packet) return;
    pthread_mutex_lock(&descriptor_mutex);
    for (FsOwnedFd *entry = owned_descriptors; entry; entry = entry->next) {
        if (entry->packet == packet) {
            entry->owner = from;
            entry->packet = NULL;
        }
    }
    pthread_mutex_unlock(&descriptor_mutex);
}

int64_t nm_fs_adopt(JSContext *ctx, int fd, void *packet) {
    if (!ctx || !packet) return 0;
    int64_t lease = 0;
    pthread_mutex_lock(&descriptor_mutex);
    for (FsOwnedFd *entry = owned_descriptors; entry; entry = entry->next) {
        if (entry->packet != packet || entry->fd != fd || !entry->live) continue;
        entry->owner = ctx;
        entry->packet = NULL;
        entry->lease = lease = ++lease_sequence;
        break;
    }
    pthread_mutex_unlock(&descriptor_mutex);
    return lease;
}

void nm_fs_discard(void *packet) {
    if (!packet) return;
    pthread_mutex_lock(&descriptor_mutex);
    for (FsOwnedFd **slot = &owned_descriptors; *slot; ) {
        FsOwnedFd *entry = *slot;
        if (entry->packet != packet) {
            slot = &entry->next;
            continue;
        }
        *slot = entry->next;
        if (entry->live) close(entry->fd);
        free(entry);
    }
    pthread_mutex_unlock(&descriptor_mutex);
}

static int fs_bytes(JSContext *ctx, JSValueConst value, uv_buf_t *out) {
    size_t start, len, size;
    JSValue ab = JS_GetTypedArrayBuffer(ctx, value, &start, &len, NULL);
    if (JS_IsException(ab)) return -1;
    uint8_t *bytes = JS_GetArrayBuffer(ctx, &size, ab);
    if (!bytes || start > size || len > size - start || len > INT_MAX) {
        JS_FreeValue(ctx, ab);
        if (bytes) JS_ThrowRangeError(ctx, "Invalid fs byte range");
        return -1;
    }
    char *copy = malloc(len + 1);
    if (copy) {
        memcpy(copy, bytes + start, len);
        copy[len] = 0;
        *out = uv_buf_init(copy, (unsigned)len);
    }
    JS_FreeValue(ctx, ab);
    if (copy) return 0;
    JS_ThrowOutOfMemory(ctx);
    return -1;
}

static char *fs_path(JSContext *ctx, JSValueConst value) {
    size_t len;
    char *path;
    if (JS_IsString(value)) {
        const char *str = JS_ToCStringLen(ctx, &len, value);
        if (!str) return NULL;
        path = malloc(len + 1);
        if (path) memcpy(path, str, len + 1);
        JS_FreeCString(ctx, str);
        if (!path) {
            JS_ThrowOutOfMemory(ctx);
            return NULL;
        }
    } else {
        uv_buf_t bytes;
        if (fs_bytes(ctx, value, &bytes)) return NULL;
        path = bytes.base;
        len = bytes.len;
    }
    if (memchr(path, 0, len)) {
        free(path);
        JS_ThrowTypeError(ctx, "File path contains a null byte");
        return NULL;
    }
    return path;
}

static void fs_release(FsRequest *r) {
    if (r->ctx) JS_FreeValue(r->ctx, r->callback);
    free(r->path);
    free(r->dest);
    if (r->directory) {
        FsDir *dir = r->directory;
        dir->busy = 0;
        if (r->op == UV_FS_CLOSEDIR) discard_cursor(dir, 0);
        else {
            dir->value->dirents = NULL;
            dir->value->nentries = 0;
            if (!dir->ctx) discard_cursor(dir, 1);
        }
    }
    free(r->entries);
    free(r->vectors);
    free(r->data.base);
    free(r->custom);
    free(r);
}

/* Keep libuv's native vector boundaries for partial reads and append writes.
 * The worker only sees this request's storage, never a pointer to JS memory.
 * A contiguous payload also lets the completion return just the filled prefix. */
static int fs_vector(FsRequest *r, JSValueConst views) {
    JSContext *ctx = r->ctx;
    JSValue size = JS_GetPropertyStr(ctx, views, "length");
    if (JS_IsException(size)) return -1;
    uint32_t count;
    int rc = JS_ToUint32(ctx, &count, size);
    JS_FreeValue(ctx, size);
    if (rc) return -1;
    r->vectors = calloc(count ? count : 1, sizeof(*r->vectors));
    if (!r->vectors) {
        JS_ThrowOutOfMemory(ctx);
        return -1;
    }
    r->n_vectors = count;
    size_t at = 0;
    for (uint32_t i = 0; i < count; i++) {
        JSValue view = JS_GetPropertyUint32(ctx, views, i);
        if (JS_IsException(view)) return -1;
        size_t start, len, capacity;
        JSValue ab = JS_GetTypedArrayBuffer(ctx, view, &start, &len, NULL);
        JS_FreeValue(ctx, view);
        if (JS_IsException(ab)) return -1;
        const uint8_t *source = JS_GetArrayBuffer(ctx, &capacity, ab);
        if (!source || start > capacity || len > capacity - start || len > r->data.len - at) {
            JS_FreeValue(ctx, ab);
            if (source) JS_ThrowRangeError(ctx, "Invalid fs vector range");
            return -1;
        }
        char *slice = r->data.base + at;
        r->vectors[i] = uv_buf_init(slice, (unsigned)len);
        if (r->op == UV_FS_WRITE && len) memcpy(slice, source + start, len);
        at += len;
        JS_FreeValue(ctx, ab);
    }
    if (at != r->data.len) {
        JS_ThrowRangeError(ctx, "Inconsistent fs vector length");
        return -1;
    }
    return 0;
}

static int fs_decode(FsRequest *r, const char *name, int argc, JSValueConst *args) {
    /* p,d paths; f descriptor; a,b integers; o offset; l payload length; V views;
     * w write bytes; t,u timestamps; ? optional result representation;
     * M managed open; N no symlink components; G descriptor generation. */
    static const struct {
        const char *name;
        uv_fs_type op;
        const char *layout;
    } operations[] = {
        {"stat",      UV_FS_STAT,      "p?"},
        {"lstat",     UV_FS_LSTAT,     "p?"},
        {"fstat",     UV_FS_FSTAT,     "f?"},
        {"statfs",    UV_FS_STATFS,    "p?"},
        {"realpath",  UV_FS_REALPATH,  "p?"},
        {"readlink",  UV_FS_READLINK,  "p?"},
        {"scandir",   UV_FS_SCANDIR,   "p?"},
        {"readdirRecursive", UV_FS_CUSTOM, "p"},
        {"opendir",   UV_FS_OPENDIR,   "p"},
        {"readdir",   UV_FS_READDIR,   "fa?"},
        {"closedir",  UV_FS_CLOSEDIR,  "f"},
        {"open",      UV_FS_OPEN,      "pabMN"},
        {"close",     UV_FS_CLOSE,     "fG"},
        {"read",      UV_FS_READ,      "flo"},
        {"write",     UV_FS_WRITE,     "fwo"},
        {"readFileJob",  UV_FS_CUSTOM, "pabM"},
        {"writeFileJob", UV_FS_CUSTOM, "pabw"},
        {"access",    UV_FS_ACCESS,    "pa"},
        {"fsync",     UV_FS_FSYNC,     "f"},
        {"fdatasync", UV_FS_FDATASYNC, "f"},
        {"ftruncate", UV_FS_FTRUNCATE, "fo"},
        {"mkdir",     UV_FS_MKDIR,     "pa"},
        {"mkdtemp",   UV_FS_MKDTEMP,   "p?"},
        {"mkstemp",   UV_FS_MKSTEMP,   "p?M"},
        {"rmdir",     UV_FS_RMDIR,     "p"},
        {"unlink",    UV_FS_UNLINK,    "p"},
        {"rename",    UV_FS_RENAME,    "pd"},
        {"link",      UV_FS_LINK,      "pd"},
        {"symlink",   UV_FS_SYMLINK,   "pda"},
        {"copyfile",  UV_FS_COPYFILE,  "pda"},
        {"chmod",     UV_FS_CHMOD,     "pa"},
        {"fchmod",    UV_FS_FCHMOD,    "fa"},
        {"chown",     UV_FS_CHOWN,     "pab"},
        {"fchown",    UV_FS_FCHOWN,    "fab"},
        {"lchown",    UV_FS_LCHOWN,    "pab"},
        {"utime",     UV_FS_UTIME,     "ptu"},
        {"futime",    UV_FS_FUTIME,    "ftu"},
        {"lutime",    UV_FS_LUTIME,    "ptu"},
    };
    JSContext *ctx = r->ctx;
    const char *fmt = NULL;
    for (size_t i = 0; i < sizeof(operations)/sizeof(operations[0]); ++i) {
        if (strcmp(operations[i].name, name)) continue;
        r->op = operations[i].op;
        r->name = operations[i].name;
        fmt = operations[i].layout;
        break;
    }
    if (!fmt) {
        JS_ThrowTypeError(ctx, "Unknown fs operation: %s", name);
        return -1;
    }
    /* Vector calls supply the total byte length and the individual views. */
    if (argc == 4 && (r->op == UV_FS_READ || r->op == UV_FS_WRITE)) fmt = "floV";
    for (int i = 0; fmt[i]; ++i) {
        if (i >= argc) {
            if (strchr("?MGN", fmt[i])) break;
            JS_ThrowTypeError(ctx, "Missing fs argument for %s", name);
            return -1;
        }
        JSValueConst v = args[i];
        switch (fmt[i]) {
        case 'p': if (!(r->path = fs_path(ctx, v))) return -1; break;
        case 'd': if (!(r->dest = fs_path(ctx, v))) return -1; break;
        case 'f': if (JS_ToInt32(ctx, &r->fd, v)) return -1; break;
        case 'a': if (JS_ToInt32(ctx, &r->a, v)) return -1; break;
        case 'b': if (JS_ToInt32(ctx, &r->b, v)) return -1; break;
        case 't': if (JS_ToFloat64(ctx, &r->atime, v)) return -1; break;
        case 'u': if (JS_ToFloat64(ctx, &r->mtime, v)) return -1; break;
        case 'o': if (JS_ToInt64Ext(ctx, &r->position, v)) return -1; break;
        case 'V': if (fs_vector(r, v)) return -1; break;
        case 'w': if (fs_bytes(ctx, v, &r->data)) return -1; break;
        case '?': r->raw = JS_ToBool(ctx, v); break;
        case 'M': r->managed = JS_ToBool(ctx, v); break;
        case 'N': r->no_links = JS_ToBool(ctx, v); break;
        case 'G': if (JS_ToInt64Ext(ctx, &r->lease, v)) return -1; break;
        case 'l': {
            int32_t n;
            if (JS_ToInt32(ctx, &n, v)) return -1;
            if (n < 0) {
                JS_ThrowRangeError(ctx, "Invalid fs.read length");
                return -1;
            }
            char *buf = malloc(n ? (size_t)n : 1);
            if (!buf) {
                JS_ThrowOutOfMemory(ctx);
                return -1;
            }
            r->data = uv_buf_init(buf, (unsigned)n);
            break;
        }
        }
    }
    return 0;
}

static void fs_done(uv_fs_t *req);

/* ZIP carrier files and sources must be existing files. Walk an absolute
 * path relative to retained directory descriptors. Testing a canonical name
 * before a separate open would allow a changed parent to redirect the open.
 * The caller owns the path, so restore separators before returning errors. */
static int open_no_links(char *path, int flags) {
    const int common = O_CLOEXEC | O_NOFOLLOW;
    int directory = common | O_DIRECTORY;
#ifdef O_PATH
    directory |= O_PATH;
#else
    directory |= O_RDONLY;
#endif
    if (path[0] != '/' || !path[1] ||
        (flags & ~(O_RDONLY | O_RDWR | O_NOFOLLOW | O_NONBLOCK))) return UV_EINVAL;
    int base;
    do base = open("/", directory);
    while (base < 0 && errno == EINTR);
    if (base < 0) return uv_translate_sys_error(errno);
    char *part = path + 1;
    for (;;) {
        char *slash = strchr(part, '/');
        if (slash) *slash = '\0';
        int fd = -1, err = EINVAL;
        if (*part && strcmp(part, ".") != 0 && strcmp(part, "..") != 0) {
            int mode = slash ? directory : flags | common | O_NONBLOCK;
            do fd = openat(base, part, mode);
            while (fd < 0 && errno == EINTR);
            err = errno;
        }
        if (slash) *slash = '/';
        close(base);
        if (fd < 0) return uv_translate_sys_error(err);
        if (!slash) return fd;
        base = fd;
        part = slash + 1;
    }
}

static void open_work(uv_work_t *work) {
    FsRequest *r = work->data;
    r->req.result = open_no_links(r->path, r->a);
}

#ifdef __linux__
/* libuv 1.48 does not expose f_frsize. Obtain both block units in one call. */
static void volume_work(uv_work_t *work) {
    FsRequest *r = work->data;
    int rc;
    do rc = statfs(r->path, &r->custom->value);
    while (rc < 0 && errno == EINTR);
    r->req.result = rc < 0 ? uv_translate_sys_error(errno) : 0;
}

/* libuv 1.48 rounds file timestamps to microseconds. Keep the nanoseconds
 * observable through stat({ bigint: true }) and Temporal.Instant instead.
 * Truncate toward zero first, then normalize pre-epoch times for Linux. */
static int fs_time(double value, struct timespec *out) {
    if (!isfinite(value)) {
        *out = (struct timespec){ .tv_nsec = isnan(value) ? UTIME_OMIT : UTIME_NOW };
        return 0;
    }
    if (value < -0x1p63 || value >= 0x1p63) return UV_EINVAL;
    double whole;
    long ns = (long)(modf(value, &whole) * 1e9);
    out->tv_sec = (time_t)whole - (ns < 0);
    out->tv_nsec = ns < 0 ? ns + 1000000000L : ns;
    return 0;
}

static void times_work(uv_work_t *work) {
    FsRequest *r = work->data;
    struct timespec times[2];
    if (fs_time(r->atime, &times[0]) || fs_time(r->mtime, &times[1])) {
        r->req.result = UV_EINVAL;
        return;
    }
    const int flags = r->op == UV_FS_LUTIME ? AT_SYMLINK_NOFOLLOW : 0;
    int rc;
    do {
        rc = r->op == UV_FS_FUTIME ? futimens(r->fd, times) :
             utimensat(AT_FDCWD, r->path, times, flags);
    } while (rc < 0 && errno == EINTR);
    r->req.result = rc < 0 ? uv_translate_sys_error(errno) : 0;
}
#endif

/* Paths and write data are already copied by fs_decode. Keep the descriptor
 * private to this worker unless a read explicitly hands it back. */
static int job_open(FsRequest *r, int mode) {
    uv_fs_t operation;
    int fd = uv_fs_open(NULL, &operation, r->path, r->a, mode, NULL);
    uv_fs_req_cleanup(&operation);
    if (fd < 0) r->req.result = fd;
    return fd;
}

static void job_close(FsRequest *r, int fd, int status) {
    uv_fs_t operation;
    int rc = uv_fs_close(NULL, &operation, fd, NULL);
    uv_fs_req_cleanup(&operation);
    if (status >= 0 && rc < 0) {
        r->name = "close";
        status = rc;
    }
    r->req.result = status;
}

static void write_file_work(uv_work_t *work) {
    FsRequest *r = work->data;
    int fd = job_open(r, r->b);
    if (fd < 0) return;

    r->name = "write";
    int status = 0;
    uv_fs_t operation;
    const size_t limit = 256u * 1024u * 1024u;
    for (size_t offset = 0; offset < r->data.len;) {
        size_t left = r->data.len - offset;
        uv_buf_t part = uv_buf_init(r->data.base + offset, (unsigned)(left < limit ? left : limit));
        int n = uv_fs_write(NULL, &operation, fd, &part, 1, -1, NULL);
        uv_fs_req_cleanup(&operation);
        if (n <= 0) {
            status = n < 0 ? n : UV_EIO;
            break;
        }
        offset += (size_t)n;
    }
    job_close(r, fd, status);
}

static void hand_off_read(FsRequest *r, int fd, uint64_t size) {
    r->custom->result = FS_RESULT_FD;
    r->custom->size = size;
    r->req.result = fd;
}

static void read_file_work(uv_work_t *work) {
    FsRequest *r = work->data;
    int fd = job_open(r, 0666);
    if (fd < 0) return;

    uv_fs_t operation;
    r->name = "fstat";
    int status = uv_fs_fstat(NULL, &operation, fd, NULL);
    int regular = !status && S_ISREG(operation.statbuf.st_mode);
    uint64_t size = regular ? operation.statbuf.st_size : 0;
    uv_fs_req_cleanup(&operation);
    if (status < 0) {
        job_close(r, fd, status);
        return;
    }
    if (!regular || size > (uint64_t)r->b) {
        hand_off_read(r, fd, size);
        return;
    }

    /* A regular file with reported size zero can still produce bytes.
     * Bound each syscall and never grow beyond the JS whole-file limit. */
    r->name = "read";
    size_t used = 0, capacity = size ? (size_t)size : 65536;
    char *data = malloc(capacity);
    if (!data) status = UV_ENOMEM;
    while (!status) {
        if (used == capacity) {
            if (size) break;
            if (capacity == INT_MAX) {
                free(data);
                hand_off_read(r, fd, (uint64_t)INT_MAX + 1);
                return;
            }
            size_t next = capacity > INT_MAX / 2 ? INT_MAX : capacity * 2;
            char *larger = realloc(data, next);
            if (!larger) { status = UV_ENOMEM; break; }
            data = larger;
            capacity = next;
        }
        const size_t limit = 256u * 1024u * 1024u;
        size_t available = capacity - used;
        uv_buf_t part = uv_buf_init(data + used, (unsigned)(available < limit ? available : limit));
        int n = uv_fs_read(NULL, &operation, fd, &part, 1, -1, NULL);
        uv_fs_req_cleanup(&operation);
        if (n <= 0) { status = n; break; }
        used += (size_t)n;
    }
    r->data = uv_buf_init(data, (unsigned)capacity);
    r->custom->result = FS_RESULT_BYTES;
    job_close(r, fd, status < 0 ? status : (int)used);
}

/* Recursive readdir is a single request. Each pending directory owns its
 * relative bytes. The worker scans in breadth-first order and leaves the
 * requested text encoding and Dirent construction to the event loop. */
typedef struct FsScanDir {
    struct FsScanDir *next;
    char *relative;
} FsScanDir;

static char *scan_join(const char *parent, const char *name) {
    size_t n = strlen(parent);
    const char *sep = n && *name && parent[n - 1] != '/' ? "/" : "";
    char *result;
    if (asprintf(&result, "%s%s%s", parent, sep, name) < 0) return NULL;
    return result;
}

/* One tag byte followed by a NUL-terminated raw name. 0xff starts a
 * directory, all other tags are UV_DIRENT_* values. No POSIX entry name
 * can contain a NUL. The same request buffer is used by sync and async. */
static int scan_append(FsRequest *r, unsigned char tag, const char *name) {
    size_t length = strlen(name) + 1;
    size_t used = r->custom->size;
    if (length >= INT_MAX - used) return UV_EFBIG;
    size_t needed = used + length + 1;
    if (needed > r->data.len) {
        size_t cap = r->data.len ? r->data.len : 4096;
        while (cap < needed) cap = cap > INT_MAX / 2 ? INT_MAX : cap * 2;
        char *base = realloc(r->data.base, cap);
        if (!base) return UV_ENOMEM;
        r->data.base = base;
        r->data.len = cap;
    }
    r->data.base[used] = (char)tag;
    memcpy(r->data.base + used + 1, name, length);
    r->custom->size = needed;
    return 0;
}

static uv_dirent_type_t scan_type(mode_t mode) {
    if (S_ISDIR(mode)) return UV_DIRENT_DIR;
    if (S_ISREG(mode)) return UV_DIRENT_FILE;
    if (S_ISLNK(mode)) return UV_DIRENT_LINK;
    if (S_ISFIFO(mode)) return UV_DIRENT_FIFO;
    if (S_ISSOCK(mode)) return UV_DIRENT_SOCKET;
    if (S_ISCHR(mode)) return UV_DIRENT_CHAR;
    if (S_ISBLK(mode)) return UV_DIRENT_BLOCK;
    return UV_DIRENT_UNKNOWN;
}

static int scan_directory(FsRequest *r, const char *path, const char *relative, FsScanDir **tail) {
    int rc = scan_append(r, 0xff, relative);
    if (rc < 0) return rc;
    uv_fs_t scan;
    rc = uv_fs_scandir(NULL, &scan, path, 0, NULL);
    while (rc >= 0) {
        uv_dirent_t entry;
        rc = uv_fs_scandir_next(&scan, &entry);
        if (rc == UV_EOF) { rc = 0; break; }
        if (rc < 0) break;
        int follow = 0;
        if (entry.type == UV_DIRENT_LINK || entry.type == UV_DIRENT_UNKNOWN) {
            char *file = scan_join(path, entry.name);
            if (!file) { rc = UV_ENOMEM; break; }
            struct stat st;
            if (entry.type == UV_DIRENT_UNKNOWN && lstat(file, &st) == 0)
                entry.type = scan_type(st.st_mode);
            /* Preserve the link type even when its target is a directory.
             * Broken links and failed lookups remain leaf entries. */
            if (entry.type == UV_DIRENT_LINK && stat(file, &st) == 0)
                follow = S_ISDIR(st.st_mode);
            free(file);
        }
        rc = scan_append(r, entry.type, entry.name);
        if (rc < 0) break;
        if (entry.type == UV_DIRENT_DIR || follow) {
            FsScanDir *dir = calloc(1, sizeof(*dir));
            if (!dir) { rc = UV_ENOMEM; break; }
            dir->relative = scan_join(relative, entry.name);
            if (!dir->relative) { free(dir); rc = UV_ENOMEM; break; }
            (*tail)->next = dir;
            *tail = dir;
        }
    }
    uv_fs_req_cleanup(&scan);
    return rc;
}

static void recursive_readdir_work(uv_work_t *work) {
    FsRequest *r = work->data;
    FsScanDir root = { .relative = "" };
    FsScanDir *tail = &root;
    int rc = 0;
    for (FsScanDir *dir = &root; dir;) {
        if (rc == 0) {
            char *path = scan_join(r->path, dir->relative);
            if (!path) rc = UV_ENOMEM;
            else {
                rc = scan_directory(r, path, dir->relative, &tail);
                if (rc < 0) {
                    /* Surface the directory whose scan failed. */
                    free(r->path);
                    r->path = path;
                } else free(path);
            }
        }
        FsScanDir *next = dir->next;
        if (dir != &root) {
            free(dir->relative);
            free(dir);
        }
        dir = next;
    }
    r->custom->result = FS_RESULT_BYTES;
    r->req.result = rc < 0 ? rc : (int)r->custom->size;
}

/* Only the event-loop thread changes the dispatch type. Cancellation can
 * inspect it while the worker is still running. Reuse the normal open path
 * for fd tracking, including shutdown before JS receives the result. */
static void custom_result(FsRequest *r) {
    if (r->req.result < 0) return;
    if (r->custom->result == FS_RESULT_FD) r->op = UV_FS_OPEN;
    if (r->custom->result == FS_RESULT_BYTES) r->op = UV_FS_READ;
}

static void custom_done(uv_work_t *work, int status) {
    FsRequest *r = work->data;
    if (status < 0) r->req.result = status;
    custom_result(r);
    fs_done(&r->req);
}

static int custom_submit(FsRequest *r, uv_loop_t *loop, uv_fs_cb cb, uv_work_cb fn) {
    r->custom = calloc(1, sizeof(*r->custom));
    if (!r->custom) return UV_ENOMEM;
    uv_work_t *work = &r->custom->work;
    work->data = r;
    if (cb) return uv_queue_work(loop, work, fn, custom_done);
    fn(work);
    custom_result(r);
    return (int)r->req.result;
}

static int fs_submit(FsRequest *r, uv_loop_t *loop, uv_fs_cb cb) {
    uv_fs_t *q = &r->req;
    const char *p = r->path;
    q->data = r;
    switch (r->op) {
    case UV_FS_CUSTOM: {
        if (!strcmp(r->name, "readdirRecursive")) {
            r->name = "scandir";
            return custom_submit(r, loop, cb, recursive_readdir_work);
        }
        uv_work_cb fn = !strcmp(r->name, "readFileJob") ? read_file_work : write_file_work;
        r->name = "open";
        return custom_submit(r, loop, cb, fn);
    }
    case UV_FS_OPEN:
        if (r->no_links) return custom_submit(r, loop, cb, open_work);
        return uv_fs_open(loop, q, p, r->a, r->b, cb);
    case UV_FS_CLOSE:
        if (fs_track_close(r->ctx, r->fd, r->lease) < 0) return UV_EBADF;
        return uv_fs_close(loop, q, r->fd, cb);
    case UV_FS_READ:
    case UV_FS_WRITE: {
        uv_buf_t *buffers = r->vectors ? r->vectors : &r->data;
        unsigned count = r->vectors ? r->n_vectors : 1;
        if (!count) return UV_EINVAL;
        if (r->op == UV_FS_READ) return uv_fs_read(loop, q, r->fd, buffers, count, r->position, cb);
        return uv_fs_write(loop, q, r->fd, buffers, count, r->position, cb);
    }
    case UV_FS_STAT:      return uv_fs_stat(loop, q, p, cb);
    case UV_FS_LSTAT:     return uv_fs_lstat(loop, q, p, cb);
    case UV_FS_FSTAT:     return uv_fs_fstat(loop, q, r->fd, cb);
    case UV_FS_STATFS:
#ifdef __linux__
        return custom_submit(r, loop, cb, volume_work);
#else
        return uv_fs_statfs(loop, q, p, cb);
#endif
    case UV_FS_REALPATH:  return uv_fs_realpath(loop, q, p, cb);
    case UV_FS_READLINK:  return uv_fs_readlink(loop, q, p, cb);
    case UV_FS_SCANDIR:   return uv_fs_scandir(loop, q, p, 0, cb);
    case UV_FS_OPENDIR:   return uv_fs_opendir(loop, q, p, cb);
    case UV_FS_READDIR:
    case UV_FS_CLOSEDIR: {
        FsDir *dir = directories;
        while (dir && (dir->ctx != r->ctx || dir->id != (uint32_t)r->fd)) dir = dir->next;
        if (!dir) return UV_EBADF;
        if (dir->busy) return UV_EBUSY;
        dir->busy = 1;
        r->directory = dir;
        if (r->op == UV_FS_CLOSEDIR) return uv_fs_closedir(loop, q, dir->value, cb);
        if (r->a < 1) return UV_EINVAL;
        size_t count = (size_t)r->a;
        r->entries = calloc(count, sizeof(*r->entries));
        if (!r->entries) return UV_ENOMEM;
        dir->value->dirents = r->entries;
        dir->value->nentries = count;
        return uv_fs_readdir(loop, q, dir->value, cb);
    }
    case UV_FS_ACCESS:    return uv_fs_access(loop, q, p, r->a, cb);
    case UV_FS_FSYNC:     return uv_fs_fsync(loop, q, r->fd, cb);
    case UV_FS_FDATASYNC: return uv_fs_fdatasync(loop, q, r->fd, cb);
    case UV_FS_FTRUNCATE: return uv_fs_ftruncate(loop, q, r->fd, r->position, cb);
    case UV_FS_MKDIR:     return uv_fs_mkdir(loop, q, p, r->a, cb);
    case UV_FS_MKDTEMP:   return uv_fs_mkdtemp(loop, q, p, cb);
    case UV_FS_MKSTEMP:   return uv_fs_mkstemp(loop, q, p, cb);
    case UV_FS_RMDIR:     return uv_fs_rmdir(loop, q, p, cb);
    case UV_FS_UNLINK:    return uv_fs_unlink(loop, q, p, cb);
    case UV_FS_RENAME:    return uv_fs_rename(loop, q, p, r->dest, cb);
    case UV_FS_LINK:      return uv_fs_link(loop, q, p, r->dest, cb);
    case UV_FS_SYMLINK:   return uv_fs_symlink(loop, q, p, r->dest, r->a, cb);
    case UV_FS_COPYFILE:  return uv_fs_copyfile(loop, q, p, r->dest, r->a, cb);
    case UV_FS_CHMOD:     return uv_fs_chmod(loop, q, p, r->a, cb);
    case UV_FS_FCHMOD:    return uv_fs_fchmod(loop, q, r->fd, r->a, cb);
    case UV_FS_CHOWN:     return uv_fs_chown(loop, q, p, r->a, r->b, cb);
    case UV_FS_FCHOWN:    return uv_fs_fchown(loop, q, r->fd, r->a, r->b, cb);
    case UV_FS_LCHOWN:    return uv_fs_lchown(loop, q, p, r->a, r->b, cb);
#ifdef __linux__
    case UV_FS_UTIME:
    case UV_FS_FUTIME:
    case UV_FS_LUTIME:    return custom_submit(r, loop, cb, times_work);
#else
    case UV_FS_UTIME:     return uv_fs_utime(loop, q, p, r->atime, r->mtime, cb);
    case UV_FS_FUTIME:    return uv_fs_futime(loop, q, r->fd, r->atime, r->mtime, cb);
    case UV_FS_LUTIME:    return uv_fs_lutime(loop, q, p, r->atime, r->mtime, cb);
#endif
    default:              return UV_EINVAL;
    }
}

static JSValue fs_number(JSContext *ctx, uint64_t value, int bigint) {
    return bigint ? JS_NewBigUint64(ctx, value) : JS_NewFloat64(ctx, (double)value);
}

static JSValue fs_stat(JSContext *ctx, const uv_stat_t *s, int bigint) {
    JSValue obj = JS_NewObjectProto(ctx, JS_NULL);
    if (JS_IsException(obj)) return obj;
#define FIELD(key) JS_SetPropertyStr(ctx, obj, #key, fs_number(ctx, s->st_##key, bigint))
    FIELD(dev); FIELD(mode); FIELD(nlink); FIELD(uid); FIELD(gid);
    FIELD(rdev); FIELD(blksize); FIELD(ino); FIELD(size); FIELD(blocks);
#undef FIELD
    const uv_timespec_t times[] = {s->st_atim, s->st_mtim, s->st_ctim, s->st_birthtim};
    const char *names[] = {"atime", "mtime", "ctime", "birthtime"};
    for (int i = 0; i < 4; i++) {
        JSValue parts = JS_NewArray(ctx);
        JS_SetPropertyUint32(ctx, parts, 0, JS_NewInt64(ctx, times[i].tv_sec));
        JS_SetPropertyUint32(ctx, parts, 1, JS_NewInt64(ctx, times[i].tv_nsec));
        JS_SetPropertyStr(ctx, obj, names[i], parts);
    }
    return obj;
}

static JSValue fs_statfs(JSContext *ctx, FsRequest *r) {
#ifdef __linux__
    const struct statfs *s = &r->custom->value;
#else
    const uv_statfs_t *s = r->req.ptr;
#endif
    const int bigint = r->raw;
    JSValue obj = JS_NewObjectProto(ctx, JS_NULL);
    if (JS_IsException(obj)) return obj;
#define FIELD(key) JS_SetPropertyStr(ctx, obj, #key, fs_number(ctx, s->f_##key, bigint))
    FIELD(type); FIELD(bsize);
#ifdef __linux__
    FIELD(frsize);
#else
    JS_SetPropertyStr(ctx, obj, "frsize", fs_number(ctx, s->f_bsize, bigint));
#endif
    FIELD(blocks); FIELD(bfree); FIELD(bavail); FIELD(files); FIELD(ffree);
#undef FIELD
    return obj;
}

static void fs_free_buf(JSRuntime *rt, void *opaque, void *ptr) {
    (void)rt;
    (void)opaque;
    free(ptr);
}

static JSValue fs_wrap_ab(JSContext *ctx, JSValue bytes) {
    if (JS_IsException(bytes)) return bytes;
    /* QuickJS's direct C constructor expects offset and length slots even
     * when a JavaScript caller could omit both arguments. */
    JSValue args[] = { bytes, JS_UNDEFINED, JS_UNDEFINED };
    JSValue view = JS_NewTypedArray(ctx, 3, args, JS_TYPED_ARRAY_UINT8);
    JS_FreeValue(ctx, bytes);
    return view;
}

static JSValue fs_uint8(JSContext *ctx, const char *buf, size_t n) {
    return fs_wrap_ab(ctx, JS_NewArrayBufferCopy(ctx, (const uint8_t *)buf, n));
}

static JSValue fs_uint8_take(JSContext *ctx, char **buf_ptr, size_t cap, size_t n) {
    if (n == 0 || !*buf_ptr) return fs_uint8(ctx, "", 0);
    char *p = *buf_ptr;
    *buf_ptr = NULL;
    if (n < cap / 2) {
        char *shrunk = realloc(p, n);
        if (shrunk) p = shrunk;
    }
    JSValue ab = JS_NewArrayBuffer(ctx, (uint8_t *)p, n, fs_free_buf, NULL, 0);
    if (JS_IsException(ab)) {
        free(p);
        return JS_EXCEPTION;
    }
    return fs_wrap_ab(ctx, ab);
}

static JSValue fs_name(JSContext *ctx, const char *name, int raw) {
    return raw ? fs_uint8(ctx, name, strlen(name)) : JS_NewString(ctx, name);
}

static JSValue fs_entries(FsRequest *r) {
    JSContext *ctx = r->ctx;
    JSValue array = JS_NewArray(ctx);
    if (JS_IsException(array)) return array;
    uv_dirent_t ent;
    uint32_t n = 0;
    int rc = UV_EOF;
    for (;;) {
        if (r->op == UV_FS_READDIR) {
            if (n / 2 >= (uint32_t)r->req.result) break;
            ent = r->entries[n / 2];
        } else if ((rc = uv_fs_scandir_next(&r->req, &ent)) != 0) break;
        JSValue name = fs_name(ctx, ent.name, r->raw);
        if (JS_IsException(name) ||
            JS_SetPropertyUint32(ctx, array, n++, name) < 0 ||
            JS_SetPropertyUint32(ctx, array, n++, JS_NewInt32(ctx, ent.type)) < 0) {
            JS_FreeValue(ctx, array);
            return JS_EXCEPTION;
        }
    }
    if (rc == UV_EOF) return array;
    JS_FreeValue(ctx, array);
    return JS_Throw(ctx, nm_error(ctx, rc, "scandir", r->path));
}

static JSValue fs_value(FsRequest *r, int status) {
    JSContext *ctx = r->ctx;
    uv_fs_t *q = &r->req;
    if (status < 0) {
        const char *path = r->op == UV_FS_OPENDIR && JS_IsUndefined(r->callback) ? NULL : r->path;
        if (r->op == UV_FS_CUSTOM && strcmp(r->name, "open") && strcmp(r->name, "scandir"))
            path = NULL;
        JSValue err = nm_error(ctx, status, r->name, path);
        /* Error properties can have inherited setters. Do not replace an
         * exception raised while constructing the error with the I/O error. */
        if (JS_HasException(ctx) ||
            (r->dest && JS_SetPropertyStr(ctx, err, "dest", JS_NewString(ctx, r->dest)) < 0)) {
            JS_FreeValue(ctx, err);
            return JS_EXCEPTION;
        }
        if (r->dest) {
            char *text;
            if (asprintf(&text, "%s: %s, %s '%s' -> '%s'", uv_err_name(status),
                         uv_strerror(status), r->name, path, r->dest) < 0) {
                JS_FreeValue(ctx, err);
                return JS_ThrowOutOfMemory(ctx);
            }
            JSValue message = JS_NewString(ctx, text);
            free(text);
            if (JS_IsException(message) || JS_SetPropertyStr(ctx, err, "message", message) < 0) {
                JS_FreeValue(ctx, err);
                return JS_EXCEPTION;
            }
        }
        return JS_Throw(ctx, err);
    }
    switch (r->op) {
    case UV_FS_STAT:
    case UV_FS_LSTAT:
    case UV_FS_FSTAT:    return fs_stat(ctx, &q->statbuf, r->raw);
    case UV_FS_STATFS:   return fs_statfs(ctx, r);
    case UV_FS_MKDTEMP:  return fs_name(ctx, q->path, r->raw);
    case UV_FS_OPEN:
    case UV_FS_MKSTEMP: {
        int64_t lease = r->managed ? ++lease_sequence : 0;
        if (fs_track_open(ctx, status, lease) < 0) return JS_EXCEPTION;
        int handoff = r->custom && r->custom->result == FS_RESULT_FD;
        if (r->op == UV_FS_OPEN && !lease && !handoff) return JS_NewInt32(ctx, status);
        JSValue file = JS_NewObjectProto(ctx, JS_NULL);
        if (JS_IsException(file)) {
            fs_track_close(ctx, status, lease);
            close(status);
            return JS_EXCEPTION;
        }
        JS_SetPropertyStr(ctx, file, "fd", JS_NewInt32(ctx, status));
        if (lease) JS_SetPropertyStr(ctx, file, "lease", JS_NewInt64(ctx, lease));
        if (handoff) JS_SetPropertyStr(ctx, file, "size", JS_NewFloat64(ctx, (double)r->custom->size));
        if (r->op == UV_FS_MKSTEMP)
            JS_SetPropertyStr(ctx, file, "path", fs_name(ctx, q->path, r->raw));
        return file;
    }
    case UV_FS_REALPATH:
    case UV_FS_READLINK: return fs_name(ctx, q->ptr, r->raw);
    case UV_FS_OPENDIR:  return save_cursor(ctx, q->ptr);
    case UV_FS_READDIR:
    case UV_FS_SCANDIR:  return fs_entries(r);
    case UV_FS_WRITE:    return JS_NewInt32(ctx, status);
    case UV_FS_READ:     return fs_uint8_take(ctx, &r->data.base, r->data.len, (size_t)status);
    default:             return JS_UNDEFINED;
    }
}

static void fs_cleanup(FsRequest *r) {
    if (r->custom) return;
    uv_fs_req_cleanup(&r->req);
}

static void fs_done(uv_fs_t *req) {
    FsRequest *r = req->data;
    JSContext *ctx = r->ctx;
    if (r->prev) r->prev->next = r->next;
    else pending = r->next;
    if (r->next) r->next->prev = r->prev;
    if (ctx) {
        JSValue args[] = { JS_NULL, fs_value(r, (int)req->result) };
        if (JS_IsException(args[1])) {
            args[0] = JS_GetException(ctx);
            args[1] = JS_UNDEFINED;
        }
        nm_enqueue(ctx, r->callback, 2, args);
        JS_FreeValue(ctx, args[0]);
        JS_FreeValue(ctx, args[1]);
    } else if (r->op == UV_FS_OPENDIR && req->result >= 0) {
        close_cursor(req->ptr);
    } else if ((r->op == UV_FS_OPEN || r->op == UV_FS_MKSTEMP) && req->result >= 0) {
        close((int)req->result);
    }
    fs_cleanup(r);
    fs_release(r);
    fs_drain_descriptors();
}

static JSValue fs_call(JSContext *ctx, int argc, JSValueConst *argv, int async) {
    const int skip = async ? 2 : 1;
    if (argc < skip || (async && !JS_IsFunction(ctx, argv[1]))) {
        return JS_ThrowTypeError(ctx, "Missing fs operation or callback");
    }
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    if (!async && !strcmp(name, "retryDelay") && argc == 2) {
        uint32_t ms;
        JS_FreeCString(ctx, name);
        if (JS_ToUint32(ctx, &ms, argv[1])) return JS_EXCEPTION;
        uv_sleep(ms);
        return JS_UNDEFINED;
    }
    FsRequest *r = calloc(1, sizeof(*r));
    if (!r) {
        JS_FreeCString(ctx, name);
        return JS_ThrowOutOfMemory(ctx);
    }
    r->ctx = ctx;
    r->callback = async ? JS_DupValue(ctx, argv[1]) : JS_UNDEFINED;
    int rc = fs_decode(r, name, argc - skip, argv + skip);
    JS_FreeCString(ctx, name);
    if (rc < 0) {
        fs_release(r);
        return JS_EXCEPTION;
    }

    if (async) {
        const uint32_t id = ++request_sequence;
        r->id = id;
        r->next = pending;
        if (pending) pending->prev = r;
        pending = r;
        rc = fs_submit(r, nm_loop(ctx), fs_done);
        if (rc < 0) {
            /* A failed submission has no libuv callback. Schedule the error
             * through the same host queue, exactly once. */
            r->req.result = rc;
            fs_done(&r->req);
        }
        return JS_NewUint32(ctx, id);
    }

    rc = fs_submit(r, NULL, NULL);
    JSValue result = fs_value(r, rc);
    fs_cleanup(r);
    fs_release(r);
    return result;
}

static JSValue fs_sync(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    return fs_call(ctx, argc, argv, 0);
}

static JSValue fs_async(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    return fs_call(ctx, argc, argv, 1);
}

/* Only metadata reads are cancellable here. In particular, an open or a
 * close must finish its descriptor bookkeeping even after caller abort. */
static JSValue fs_cancel(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    uint32_t id;
    if (argc < 1) return JS_UNDEFINED;
    if (JS_ToUint32(ctx, &id, argv[0])) return JS_EXCEPTION;
    for (FsRequest *r = pending; r; r = r->next) {
        if (r->ctx != ctx || r->id != id) continue;
        if (r->op == UV_FS_STAT || r->op == UV_FS_LSTAT || r->op == UV_FS_FSTAT)
            uv_cancel((uv_req_t *)&r->req);
        break;
    }
    return JS_UNDEFINED;
}

typedef struct FsWatch FsWatch;
struct FsWatch {
    union { uv_fs_event_t event; uv_fs_poll_t poll; } handle;
    JSContext *ctx;
    JSValue listener;
    char *path;
    uint32_t id;
    int polling;
    int bigint;
    FsWatch *next;
};

static _Thread_local FsWatch *watches;
static _Thread_local uint32_t watch_sequence;

static uv_handle_t *watch_handle(FsWatch *watch) {
    return watch->polling ? (uv_handle_t *)&watch->handle.poll
                          : (uv_handle_t *)&watch->handle.event;
}

static void watch_closed(uv_handle_t *handle) {
    FsWatch *watch = handle->data;
    free(watch->path);
    free(watch);
}

static void watch_stop(FsWatch **slot) {
    FsWatch *watch = *slot;
    *slot = watch->next;
    JS_FreeValue(watch->ctx, watch->listener);
    watch->ctx = NULL;
    uv_close(watch_handle(watch), watch_closed);
}

static void watch_emit(FsWatch *watch, JSValue a, JSValue b, JSValue c) {
    JSValue args[] = { a, b, c };
    JSContext *ctx = watch->ctx;
    if (JS_IsException(a) || JS_IsException(b) || JS_IsException(c)) {
        JS_FreeValue(ctx, a);
        JS_FreeValue(ctx, b);
        JS_FreeValue(ctx, c);
        args[0] = JS_GetException(ctx);
        args[1] = args[2] = JS_UNDEFINED;
    }
    nm_enqueue(ctx, watch->listener, 3, args);
    for (int i = 0; i < 3; i++) JS_FreeValue(ctx, args[i]);
}

static void watch_event(uv_fs_event_t *handle, const char *filename, int events, int status) {
    FsWatch *watch = handle->data;
    JSContext *ctx = watch->ctx;
    if (!ctx) return;
    if (status < 0) {
        watch_emit(watch, nm_error(ctx, status, "watch", watch->path), JS_UNDEFINED, JS_UNDEFINED);
        return;
    }
    JSValue name = filename ? fs_name(ctx, filename, 1) : JS_NULL;
    watch_emit(watch, JS_NULL, JS_NewInt32(ctx, events), name);
}

static void watch_poll(uv_fs_poll_t *handle, int status, const uv_stat_t *prev,
                       const uv_stat_t *curr) {
    FsWatch *watch = handle->data;
    JSContext *ctx = watch->ctx;
    if (!ctx) return;
    const uv_stat_t missing = {0};
    JSValue before = fs_stat(ctx, prev ? prev : &missing, watch->bigint);
    JSValue after = fs_stat(ctx, status < 0 || !curr ? &missing : curr, watch->bigint);
    watch_emit(watch, JS_NULL, after, before);
}

static JSValue fs_watch(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    uint32_t interval;
    if (argc < 3 || !JS_IsFunction(ctx, argv[1])) {
        return JS_ThrowTypeError(ctx, "Expected fs watch listener");
    }
    if (JS_ToUint32(ctx, &interval, argv[2])) return JS_EXCEPTION;
    FsWatch *watch = calloc(1, sizeof(*watch));
    if (!watch) return JS_ThrowOutOfMemory(ctx);
    watch->path = fs_path(ctx, argv[0]);
    if (!watch->path) { free(watch); return JS_EXCEPTION; }
    watch->ctx = ctx;
    watch->polling = interval != 0;
    watch->bigint = argc > 3 && JS_ToBool(ctx, argv[3]);
    int rc = watch->polling ? uv_fs_poll_init(nm_loop(ctx), &watch->handle.poll)
                            : uv_fs_event_init(nm_loop(ctx), &watch->handle.event);
    if (rc < 0) {
        JSValue error = nm_error(ctx, rc, "watch", watch->path);
        free(watch->path);
        free(watch);
        return JS_Throw(ctx, error);
    }
    watch_handle(watch)->data = watch;
    rc = watch->polling ? uv_fs_poll_start(&watch->handle.poll, watch_poll, watch->path, interval)
                        : uv_fs_event_start(&watch->handle.event, watch_event, watch->path, 0);
    if (rc < 0) {
        JSValue error = nm_error(ctx, rc, "watch", watch->path);
        JS_SetPropertyStr(ctx, error, "filename", JS_NewString(ctx, watch->path));
        uv_close(watch_handle(watch), watch_closed);
        return JS_Throw(ctx, error);
    }
    watch->listener = JS_DupValue(ctx, argv[1]);
    watch->id = ++watch_sequence;
    watch->next = watches;
    watches = watch;
    return JS_NewUint32(ctx, watch->id);
}

static JSValue fs_watch_control(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    uint32_t id;
    if (argc < 2) return JS_ThrowTypeError(ctx, "Missing fs watch state");
    if (JS_ToUint32(ctx, &id, argv[0])) return JS_EXCEPTION;
    for (FsWatch **slot = &watches; *slot; slot = &(*slot)->next) {
        FsWatch *watch = *slot;
        if (watch->ctx != ctx || watch->id != id) continue;
        if (JS_IsNull(argv[1])) watch_stop(slot);
        else if (JS_ToBool(ctx, argv[1])) uv_ref(watch_handle(watch));
        else uv_unref(watch_handle(watch));
        break;
    }
    return JS_UNDEFINED;
}

void nm_shutdown_fs(JSContext *ctx) {
    FsWatch **slot = &watches;
    while (*slot) {
        if ((*slot)->ctx == ctx) watch_stop(slot);
        else slot = &(*slot)->next;
    }
    for (FsDir *dir = directories; dir; ) {
        FsDir *next = dir->next;
        if (dir->ctx == ctx) {
            if (dir->busy) dir->ctx = NULL;
            else discard_cursor(dir, 1);
        }
        dir = next;
    }
    for (FsRequest *r = pending; r; r = r->next) {
        if (r->ctx != ctx) continue;
        JS_FreeValue(ctx, r->callback);
        r->ctx = NULL;
        if (r->custom) {
            uv_cancel((uv_req_t *)&r->custom->work);
            continue;
        }
        if (r->op != UV_FS_CLOSE && r->op != UV_FS_CLOSEDIR) uv_cancel((uv_req_t *)&r->req);
    }
    track_descriptors = 0;
    JS_FreeValue(ctx, descriptor_warning);
    descriptor_warning = JS_UNDEFINED;
    draining_owner = ctx;
    fs_drain_descriptors();
}

int nm_install_fs(JSContext *ctx, JSValueConst host) {
    JSValue c = JS_NewObjectProto(ctx, JS_NULL);
    if (JS_IsException(c)) return -1;
#define ADD(x) JS_SetPropertyStr(ctx, c, #x, JS_NewInt32(ctx, x))
    ADD(UV_FS_SYMLINK_DIR); ADD(UV_FS_SYMLINK_JUNCTION);
    ADD(UV_DIRENT_UNKNOWN); ADD(UV_DIRENT_FILE); ADD(UV_DIRENT_DIR);
    ADD(UV_DIRENT_LINK); ADD(UV_DIRENT_FIFO); ADD(UV_DIRENT_SOCKET);
    ADD(UV_DIRENT_CHAR); ADD(UV_DIRENT_BLOCK);
    ADD(S_IFMT); ADD(S_IFREG); ADD(S_IFDIR); ADD(S_IFCHR); ADD(S_IFBLK);
    ADD(S_IFIFO); ADD(S_IFLNK); ADD(S_IFSOCK);
    ADD(O_RDONLY); ADD(O_WRONLY); ADD(O_RDWR); ADD(O_CREAT); ADD(O_EXCL);
    ADD(O_NOCTTY); ADD(O_TRUNC); ADD(O_APPEND); ADD(O_DIRECTORY); ADD(O_NOFOLLOW);
    ADD(O_SYNC); ADD(O_DSYNC); ADD(O_NONBLOCK);
#ifdef O_NOATIME
    ADD(O_NOATIME);
#endif
#ifdef O_DIRECT
    ADD(O_DIRECT);
#endif
    ADD(S_IRWXU); ADD(S_IRUSR); ADD(S_IWUSR); ADD(S_IXUSR);
    ADD(S_IRWXG); ADD(S_IRGRP); ADD(S_IWGRP); ADD(S_IXGRP);
    ADD(S_IRWXO); ADD(S_IROTH); ADD(S_IWOTH); ADD(S_IXOTH);
    ADD(F_OK); ADD(R_OK); ADD(W_OK); ADD(X_OK);
    ADD(UV_FS_COPYFILE_EXCL); ADD(UV_FS_COPYFILE_FICLONE); ADD(UV_FS_COPYFILE_FICLONE_FORCE);
    ADD(UV_FS_O_FILEMAP); ADD(UV_FS_O_TEMPORARY); ADD(UV_FS_O_SHORT_LIVED);
    ADD(UV_FS_O_SEQUENTIAL); ADD(UV_FS_O_RANDOM);
#undef ADD
    if (JS_SetPropertyStr(ctx, host, "fsConstants", c) < 0) return -1;
    if (nm_bind(ctx, host, "fsWatch", fs_watch, 3) < 0) return -1;
    if (nm_bind(ctx, host, "fsWatchControl", fs_watch_control, 2) < 0) return -1;
    if (nm_bind(ctx, host, "fsTrackDescriptors", fs_track, 1) < 0) return -1;
    if (nm_bind(ctx, host, "fsClaimDescriptor", fs_claim_descriptor, 1) < 0) return -1;
    if (nm_bind(ctx, host, "fsSync", fs_sync, 1) < 0) return -1;
    if (nm_bind(ctx, host, "fsCancel", fs_cancel, 1) < 0) return -1;
    return nm_bind(ctx, host, "fsAsync", fs_async, 2);
}
