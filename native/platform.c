// Query OS values when requested. The JS adapter supplies the Node shape
// and the MoonBit core interprets environment and option precedence.
#include "host.h"
#include <dlfcn.h>
#include <errno.h>
#include <limits.h>
#include <link.h>
#ifdef __GLIBC__
#include <gnu/libc-version.h>
#endif
#include <string.h>
#include <sys/stat.h>
#include <sys/ioctl.h>
#include <sys/resource.h>
#include <unistd.h>

#define HOST(name) static JSValue name(JSContext *ctx, JSValueConst self, int argc, JSValueConst *args)
#define PUT(obj, name, value) JS_SetPropertyStr(ctx, obj, name, value)
#define NUM(obj, name, value) PUT(obj, name, JS_NewFloat64(ctx, (double)(value)))
#define TEXT(obj, name, value) PUT(obj, name, JS_NewString(ctx, value))

// Only the standalone CLI links with --wrap=main. A tool that links the
// platform helpers into a different executable keeps its own entry point.
extern int __real_main(int argc, char **argv) __attribute__((weak));
static int title_ready;
static uv_thread_t title_owner;

int __wrap_main(int argc, char **argv) {
    if (!__real_main) return 1;
    if (argc > 0) {
        char **copy = uv_setup_args(argc, argv);
        if (copy && copy != argv) {
            title_owner = uv_thread_self();
            title_ready = 1;
            argv = copy;
        }
    }
    return __real_main(argc, argv);
}

static JSValue fail(JSContext *ctx, int status, const char *call) {
    return JS_Throw(ctx, nm_error(ctx, status, call, NULL));
}

HOST(process_title) {
    if (argc) {
        uv_thread_t self_id = uv_thread_self();
        if (!title_ready || !uv_thread_equal(&self_id, &title_owner))
            return JS_ThrowTypeError(ctx, "Cannot set the process title from this thread");
        const char *title = JS_ToCString(ctx, args[0]);
        if (!title) return JS_EXCEPTION;
        int rc = uv_set_process_title(title);
        JS_FreeCString(ctx, title);
        return rc < 0 ? fail(ctx, rc, "uv_set_process_title") : JS_UNDEFINED;
    }
    // uv_get_process_title returns UV_ENOBUFS even if setup was skipped.
    // Bound retries and read the title afresh so worker threads see updates.
    if (title_ready) {
        char small[256];
        for (size_t size = sizeof(small); size <= 1024 * 1024; size *= 2) {
            char *buf = size == sizeof(small) ? small : js_malloc(ctx, size);
            if (!buf) return JS_EXCEPTION;
            int rc = uv_get_process_title(buf, size);
            JSValue result = rc == 0 ? JS_NewString(ctx, buf) : JS_UNDEFINED;
            if (buf != small) js_free(ctx, buf);
            if (rc == 0) return result;
            if (rc != UV_ENOBUFS) break;
        }
    }
    return JS_UNDEFINED;
}

HOST(errors) {
    JSValue result = JS_NewArray(ctx);
    uint32_t index = 0;
#define ENTRY(code, message) do { \
        JSValue item = JS_NewArray(ctx); \
        JS_SetPropertyUint32(ctx, item, 0, JS_NewInt32(ctx, UV_##code)); \
        JS_SetPropertyUint32(ctx, item, 1, JS_NewString(ctx, #code)); \
        JS_SetPropertyUint32(ctx, item, 2, JS_NewString(ctx, message)); \
        JS_SetPropertyUint32(ctx, result, index++, item); \
    } while (0);
    UV_ERRNO_MAP(ENTRY)
#undef ENTRY
    return result;
}

HOST(change_directory) {
    size_t n;
    const char *dir = JS_ToCStringLen(ctx, &n, args[0]);
    if (!dir) return JS_EXCEPTION;
    int rc = strlen(dir) == n ? uv_chdir(dir) : UV_EINVAL;
    JSValue result = rc ? JS_Throw(ctx, nm_error(ctx, rc, "chdir", dir)) : JS_UNDEFINED;
    JS_FreeCString(ctx, dir);
    return result;
}

HOST(mask) {
    if (argc && !JS_IsUndefined(args[0])) {
        uint32_t mode;
        if (JS_ToUint32(ctx, &mode, args[0]) < 0) return JS_EXCEPTION;
        return JS_NewUint32(ctx, umask((mode_t)mode));
    }
    // A read must not briefly change the process-wide mask on worker threads.
    FILE *status = fopen("/proc/self/status", "r");
    if (!status) return fail(ctx, -errno, "umask");
    unsigned value = 0;
    char line[256];
    int found = 0;
    while (fgets(line, sizeof(line), status)) {
        if (sscanf(line, "Umask: %o", &value) == 1) { found = 1; break; }
    }
    fclose(status);
    return found ? JS_NewUint32(ctx, value) : fail(ctx, UV_ENOSYS, "umask");
}

HOST(user_info) {
    uv_passwd_t info;
    int rc = uv_os_get_passwd(&info);
    if (rc < 0) return fail(ctx, rc, "getpwuid");
    JSValue result = JS_NewObject(ctx);
    NUM(result, "uid", info.uid);
    NUM(result, "gid", info.gid);
    TEXT(result, "username", info.username);
    TEXT(result, "homedir", info.homedir);
    if (info.shell) TEXT(result, "shell", info.shell);
    else PUT(result, "shell", JS_NULL);
    uv_os_free_passwd(&info);
    return result;
}

HOST(system_info) {
    uv_utsname_t name;
    char hostname[UV_MAXHOSTNAMESIZE];
    size_t n = sizeof(hostname);
    int rc = uv_os_uname(&name);
    if (rc < 0) return fail(ctx, rc, "uname");
    rc = uv_os_gethostname(hostname, &n);
    if (rc < 0) return fail(ctx, rc, "gethostname");
    JSValue obj = JS_NewObject(ctx);
    TEXT(obj, "type", name.sysname);
    TEXT(obj, "release", name.release);
    TEXT(obj, "version", name.version);
    TEXT(obj, "machine", name.machine);
    TEXT(obj, "hostname", hostname);
    return obj;
}

HOST(cpus) {
    uv_cpu_info_t *data;
    int count;
    int rc = uv_cpu_info(&data, &count);
    if (rc < 0) return fail(ctx, rc, "uv_cpu_info");
    JSValue array = JS_NewArray(ctx);
    for (int i = 0; i < count; ++i) {
        JSValue cpu = JS_NewObject(ctx);
        JSValue times = JS_NewObject(ctx);
        TEXT(cpu, "model", data[i].model);
        NUM(cpu, "speed", data[i].speed);
        NUM(times, "user", data[i].cpu_times.user);
        NUM(times, "nice", data[i].cpu_times.nice);
        NUM(times, "sys", data[i].cpu_times.sys);
        NUM(times, "idle", data[i].cpu_times.idle);
        NUM(times, "irq", data[i].cpu_times.irq);
        PUT(cpu, "times", times);
        JS_SetPropertyUint32(ctx, array, i, cpu);
    }
    uv_free_cpu_info(data, count);
    return array;
}

HOST(interfaces) {
    uv_interface_address_t *data;
    int count;
    int rc = uv_interface_addresses(&data, &count);
    if (rc < 0) return fail(ctx, rc, "uv_interface_addresses");
    JSValue array = JS_NewArray(ctx);
    for (int i = 0; i < count; ++i) {
        char address[INET6_ADDRSTRLEN], mask_text[INET6_ADDRSTRLEN], mac[18];
        int ipv6 = data[i].address.address4.sin_family == AF_INET6;
        if (uv_ip_name((const struct sockaddr *)&data[i].address, address, sizeof(address)) ||
            uv_ip_name((const struct sockaddr *)&data[i].netmask, mask_text, sizeof(mask_text)))
            continue;
        const unsigned char *hw = (const unsigned char *)data[i].phys_addr;
        snprintf(mac, sizeof(mac), "%02x:%02x:%02x:%02x:%02x:%02x",
                 hw[0], hw[1], hw[2], hw[3], hw[4], hw[5]);
        const uint8_t *bits = ipv6 ? data[i].netmask.netmask6.sin6_addr.s6_addr :
                              (const uint8_t *)&data[i].netmask.netmask4.sin_addr;
        int prefix = 0;
        for (int j = 0; j < (ipv6 ? 16 : 4); ++j) prefix += __builtin_popcount(bits[j]);
        JSValue item = JS_NewObject(ctx);
        TEXT(item, "name", data[i].name);
        TEXT(item, "address", address);
        TEXT(item, "netmask", mask_text);
        TEXT(item, "mac", mac);
        TEXT(item, "family", ipv6 ? "IPv6" : "IPv4");
        PUT(item, "internal", JS_NewBool(ctx, data[i].is_internal));
        NUM(item, "prefix", prefix);
        if (ipv6) NUM(item, "scopeid", data[i].address.address6.sin6_scope_id);
        JS_SetPropertyUint32(ctx, array, i, item);
    }
    uv_free_interface_addresses(data, count);
    return array;
}

HOST(sys_number) {
    int32_t id;
    if (JS_ToInt32(ctx, &id, args[0]) < 0) return JS_EXCEPTION;
    switch (id) {
    case 0: return JS_NewInt64(ctx, uv_get_total_memory());
    case 1: return JS_NewInt64(ctx, uv_get_free_memory());
    case 2: return JS_NewUint32(ctx, uv_available_parallelism());
    case 3: return JS_NewInt64(ctx, uv_get_constrained_memory());
    case 4: {
        typedef uint64_t (*avail_fn)(void);
        avail_fn fn = (avail_fn)dlsym(RTLD_DEFAULT, "uv_get_available_memory");
        return JS_NewInt64(ctx, fn ? fn() : uv_get_free_memory());
    }
    case 5: return JS_NewUint32(ctx, getuid());
    case 6: return JS_NewUint32(ctx, getgid());
    case 7: return JS_NewUint32(ctx, geteuid());
    case 8: return JS_NewUint32(ctx, getegid());
    case 9: return JS_NewBigUint64(ctx, uv_hrtime());
    case 10: {
        double value;
        int rc = uv_uptime(&value);
        return rc < 0 ? fail(ctx, rc, "uv_uptime") : JS_NewFloat64(ctx, value);
    }
    default: return JS_ThrowTypeError(ctx, "Invalid OS operation");
    }
}

HOST(loadavg) {
    double items[3];
    uv_loadavg(items);
    JSValue array = JS_NewArray(ctx);
    for (int i = 0; i < 3; i++) JS_SetPropertyUint32(ctx, array, i, JS_NewFloat64(ctx, items[i]));
    return array;
}

HOST(resident) {
    size_t rss;
    int rc = uv_resident_set_memory(&rss);
    return rc < 0 ? fail(ctx, rc, "uv_resident_set_memory") : JS_NewInt64(ctx, rss);
}

HOST(heap) {
    JSMemoryUsage mem;
    JS_ComputeMemoryUsage(JS_GetRuntime(ctx), &mem);
    JSValue obj = JS_NewObject(ctx);
    struct rlimit limit;
    if (getrlimit(RLIMIT_AS, &limit) == 0 && limit.rlim_cur != RLIM_INFINITY)
        NUM(obj, "addressLimit", limit.rlim_cur);
    NUM(obj, "engineLimit", mem.malloc_limit);
    NUM(obj, "used", mem.memory_used_size);
    NUM(obj, "allocated", mem.malloc_size);
    NUM(obj, "binary", mem.binary_object_size);
    return obj;
}

HOST(stack_limit) {
    int64_t bytes;
    if (argc < 1 || JS_ToInt64(ctx, &bytes, args[0]) < 0) return JS_EXCEPTION;
    // Never raise the main runtime's limit above its native stack budget.
    if (bytes < 65536 || bytes > 4 * 1024 * 1024)
        return JS_ThrowRangeError(ctx, "Stack size outside the supported range");
    JS_SetMaxStackSize(JS_GetRuntime(ctx), (size_t)bytes);
    return JS_UNDEFINED;
}

HOST(heap_limit) {
    int64_t limit;
    if (argc < 1 || JS_ToInt64(ctx, &limit, args[0]) < 0) return JS_EXCEPTION;
    JSMemoryUsage mem;
    JS_ComputeMemoryUsage(JS_GetRuntime(ctx), &mem);
    if (limit <= mem.malloc_size)
        return JS_ThrowRangeError(ctx, "Heap limit below current runtime allocation");
    if (mem.malloc_limit < 0 || limit < mem.malloc_limit)
        JS_SetMemoryLimit(JS_GetRuntime(ctx), (size_t)limit);
    return JS_UNDEFINED;
}

typedef struct {
    JSContext *ctx;
    JSValue entries;
    uint32_t count;
} Images;

static int shared_image(struct dl_phdr_info *info, size_t size, void *data) {
    Images *images = data;
    if (!info->dlpi_name || !*info->dlpi_name) return 0;
    JSValue name = JS_NewString(images->ctx, info->dlpi_name);
    if (JS_IsException(name)) return 1;
    return JS_DefinePropertyValueUint32(images->ctx, images->entries,
                                        images->count++, name, JS_PROP_C_W_E) < 0;
}

HOST(libraries) {
    Images images = {ctx, JS_NewArray(ctx), 0};
    if (JS_IsException(images.entries)) return JS_EXCEPTION;
    if (dl_iterate_phdr(shared_image, &images)) {
        JS_FreeValue(ctx, images.entries);
        return JS_EXCEPTION;
    }
    return images.entries;
}

HOST(usage) {
    uv_rusage_t r;
    int rc = uv_getrusage(&r);
    if (rc < 0) return fail(ctx, rc, "getrusage");
    JSValue obj = JS_NewObject(ctx);
    NUM(obj, "userCPUTime", (double)r.ru_utime.tv_sec * 1e6 + r.ru_utime.tv_usec);
    NUM(obj, "systemCPUTime", (double)r.ru_stime.tv_sec * 1e6 + r.ru_stime.tv_usec);
    NUM(obj, "maxRSS", r.ru_maxrss);
    NUM(obj, "sharedMemorySize", r.ru_ixrss);
    NUM(obj, "unsharedDataSize", r.ru_idrss);
    NUM(obj, "unsharedStackSize", r.ru_isrss);
    NUM(obj, "minorPageFault", r.ru_minflt);
    NUM(obj, "majorPageFault", r.ru_majflt);
    NUM(obj, "swappedOut", r.ru_nswap);
    NUM(obj, "fsRead", r.ru_inblock);
    NUM(obj, "fsWrite", r.ru_oublock);
    NUM(obj, "ipcSent", r.ru_msgsnd);
    NUM(obj, "ipcReceived", r.ru_msgrcv);
    NUM(obj, "signalsCount", r.ru_nsignals);
    NUM(obj, "voluntaryContextSwitches", r.ru_nvcsw);
    NUM(obj, "involuntaryContextSwitches", r.ru_nivcsw);
    return obj;
}

HOST(output_type) {
    int32_t fd;
    if (JS_ToInt32(ctx, &fd, args[0]) < 0) return JS_EXCEPTION;
    if (fd != 1 && fd != 2) return JS_NULL;
    switch (uv_guess_handle(fd)) {
    case UV_FILE: return JS_NewString(ctx, "fs");
    case UV_NAMED_PIPE:
    case UV_TCP: return JS_NewString(ctx, "pipe");
    default: return JS_NULL;
    }
}

HOST(terminal) {
    int32_t fd;
    if (JS_ToInt32(ctx, &fd, args[0]) < 0) return JS_EXCEPTION;
    if (!isatty(fd)) return JS_NULL;
    struct winsize size = {0};
    if (ioctl(fd, TIOCGWINSZ, &size) < 0) return fail(ctx, -errno, "ioctl");
    JSValue result = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, result, 0, JS_NewUint32(ctx, size.ws_col));
    JS_SetPropertyUint32(ctx, result, 1, JS_NewUint32(ctx, size.ws_row));
    return result;
}

HOST(priority) {
    int32_t pid;
    if (JS_ToInt32(ctx, &pid, args[0]) < 0) return JS_EXCEPTION;
    int value;
    int rc = uv_os_getpriority(pid, &value);
    return rc < 0 ? fail(ctx, rc, "getpriority") : JS_NewInt32(ctx, value);
}

int nm_install_platform(JSContext *ctx, JSValueConst host) {
#ifdef __GLIBC__
    if (TEXT(host, "runtimeLibc", gnu_get_libc_version()) < 0) return -1;
    char version[32];
    snprintf(version, sizeof(version), "%d.%d", __GLIBC__, __GLIBC_MINOR__);
    if (TEXT(host, "compilerLibc", version) < 0) return -1;
#endif
    struct { const char *name; JSCFunction *fn; int arity; } methods[] = {
        {"processTitle", process_title, 0},
        {"libraries", libraries, 0},
        {"systemErrors", errors, 0}, {"chdir", change_directory, 1}, {"umask", mask, 0},
        {"userInfo", user_info, 0}, {"systemInfo", system_info, 0},
        {"cpus", cpus, 0}, {"interfaces", interfaces, 0}, {"systemNumber", sys_number, 1},
        {"loadavg", loadavg, 0}, {"resident", resident, 0}, {"heap", heap, 0},
        {"setHeapLimit", heap_limit, 1}, {"setStackLimit", stack_limit, 1},
        {"outputType", output_type, 1},
        {"resourceUsage", usage, 0}, {"terminal", terminal, 1}, {"priority", priority, 1}
    };
    for (size_t i = 0; i < sizeof(methods) / sizeof(methods[0]); ++i)
        if (nm_bind(ctx, host, methods[i].name, methods[i].fn, methods[i].arity)) return -1;
    return 0;
}
