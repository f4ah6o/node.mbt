// libuv may reopen a terminal and may close its descriptor. Only pass it
// descriptors owned by this handle, including for inherited standard streams.
#include "host.h"
#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <unistd.h>

typedef struct Terminal {
    uv_tty_t tty;
    struct Terminal *next;
    JSContext *ctx;
    JSValue owner;      // Borrowed. The opaque object owns the handle.
    JSValue onread;     // Root the receiver only while reading.
    int fd, raw;
} Terminal;

static _Thread_local Terminal *terminals;
static JSClassID terminal_class;
static uv_once_t terminal_once = UV_ONCE_INIT;

static void new_class(void) {
    JS_NewClassID(&terminal_class);
}

static void release(uv_handle_t *handle) {
    free(handle);
}

static void stop_read(Terminal *t) {
    JSValue callback = t->onread;
    t->onread = JS_UNDEFINED;
    uv_read_stop((uv_stream_t *)&t->tty);
    JS_FreeValue(t->ctx, callback);
}

static void close_terminal(Terminal *t) {
    Terminal **link = &terminals;
    while (*link != t) link = &(*link)->next;
    *link = t->next;
    JS_SetOpaque(t->owner, NULL);
    if (t->raw) uv_tty_set_mode(&t->tty, UV_TTY_MODE_NORMAL);
    stop_read(t);
    uv_close((uv_handle_t *)&t->tty, release);
}

static void finalize(JSRuntime *rt, JSValue owner) {
    Terminal *t = JS_GetOpaque(owner, terminal_class);
    if (t) close_terminal(t);
}

void nm_shutdown_tty(JSContext *ctx) {
    for (Terminal *t = terminals, *next; t; t = next) {
        next = t->next;
        if (t->ctx == ctx && !uv_is_closing((uv_handle_t *)&t->tty))
            close_terminal(t);
    }
}

#define HOST(name) static JSValue name(JSContext *ctx, JSValueConst self, int argc, JSValueConst *args)
#define GET_TERMINAL() \
    Terminal *t = JS_GetOpaque(args[0], terminal_class); \
    if (!t) return JS_NewInt32(ctx, UV_EBADF)

HOST(tty_is) {
    int32_t fd;
    if (JS_ToInt32(ctx, &fd, args[0]) < 0) return JS_EXCEPTION;
    return JS_NewBool(ctx, isatty(fd));
}

HOST(tty_open) {
    int32_t fd;
    if (JS_ToInt32(ctx, &fd, args[0]) < 0) return JS_EXCEPTION;
    uv_handle_type kind = uv_guess_handle(fd);
    if (kind == UV_FILE || kind == UV_UNKNOWN_HANDLE)
        return JS_Throw(ctx, nm_error(ctx, UV_EINVAL, "uv_tty_init", NULL));
    JSValue owner = JS_NewObjectClass(ctx, terminal_class);
    if (JS_IsException(owner)) return owner;
    Terminal *t = calloc(1, sizeof(*t));
    if (!t) {
        JS_FreeValue(ctx, owner);
        return JS_ThrowOutOfMemory(ctx);
    }
    int copy;
    do copy = fcntl(fd, F_DUPFD_CLOEXEC, 3); while (copy < 0 && errno == EINTR);
    int rc = copy < 0 ? -errno : uv_tty_init(nm_loop(ctx), &t->tty, copy, 0);
    if (rc) {
        if (copy >= 0) close(copy);
        JS_FreeValue(ctx, owner);
        free(t);
        return JS_Throw(ctx, nm_error(ctx, rc, "uv_tty_init", NULL));
    }
    t->ctx = ctx;
    t->tty.data = t;
    t->onread = JS_UNDEFINED;
    t->owner = owner;
    t->next = terminals;
    terminals = t;
    JS_SetOpaque(owner, t);
    // uv_tty_init can leave both the input descriptor and a newly
    // opened descriptor. Retain just the one owned by libuv.
    rc = uv_fileno((uv_handle_t *)&t->tty, &t->fd);
    if (!rc && copy != t->fd) close(copy);
    if (rc) {
        JS_FreeValue(ctx, owner);
        return JS_Throw(ctx, nm_error(ctx, rc, "uv_fileno", NULL));
    }
    return owner;
}

HOST(tty_fd) {
    GET_TERMINAL();
    return JS_NewInt32(ctx, t->fd);
}

HOST(tty_size) {
    GET_TERMINAL();
    int width, height;
    int rc = uv_tty_get_winsize(&t->tty, &width, &height);
    if (!rc && (JS_SetPropertyUint32(ctx, args[1], 0, JS_NewInt32(ctx, width)) < 0 ||
                JS_SetPropertyUint32(ctx, args[1], 1, JS_NewInt32(ctx, height)) < 0))
        return JS_EXCEPTION;
    return JS_NewInt32(ctx, rc);
}

HOST(tty_mode) {
    GET_TERMINAL();
    int32_t mode;
    if (JS_ToInt32(ctx, &mode, args[1]) < 0) return JS_EXCEPTION;
    if (mode < 0 || mode > 3) return JS_NewInt32(ctx, UV_EINVAL);
#if UV_VERSION_HEX < 0x013400
    // Before libuv 1.52 the Unix raw mode had no separate VT variant.
    if (mode == 3) mode = UV_TTY_MODE_RAW;
#endif
    int rc = uv_tty_set_mode(&t->tty, (uv_tty_mode_t)mode);
    if (!rc) t->raw = mode != UV_TTY_MODE_NORMAL;
    return JS_NewInt32(ctx, rc);
}

HOST(tty_blocking) {
    GET_TERMINAL();
    return JS_NewInt32(ctx, uv_stream_set_blocking((uv_stream_t *)&t->tty, JS_ToBool(ctx, args[1])));
}

HOST(tty_ref) {
    GET_TERMINAL();
    uv_handle_t *handle = (uv_handle_t *)&t->tty;
    if (JS_IsBool(args[1])) {
        if (JS_ToBool(ctx, args[1])) uv_ref(handle);
        else uv_unref(handle);
    }
    return JS_NewBool(ctx, uv_has_ref(handle));
}

static void allocate(uv_handle_t *handle, size_t size, uv_buf_t *buf) {
    buf->base = malloc(size);
    buf->len = buf->base ? size : 0;
}

static void receive(uv_stream_t *stream, ssize_t count, const uv_buf_t *buf) {
    Terminal *t = stream->data;
    if (count != 0 && !JS_IsUndefined(t->onread)) {
        JSContext *ctx = t->ctx;
        JSValue data = count < 0 ? JS_UNDEFINED :
            JS_NewArrayBufferCopy(ctx, (const uint8_t *)buf->base, count);
        if (JS_IsException(data)) {
            JS_FreeValue(ctx, JS_GetException(ctx));
            count = UV_ENOMEM;
            data = JS_UNDEFINED;
        }
        JSValue values[] = { JS_NewInt64(ctx, count), data };
        nm_enqueue(ctx, t->onread, 2, values);
        JS_FreeValue(ctx, data);
        if (count < 0) stop_read(t);
    }
    free(buf->base);
}

HOST(tty_read) {
    GET_TERMINAL();
    if (!JS_IsFunction(ctx, args[1])) {
        stop_read(t);
        return JS_NewInt32(ctx, 0);
    }
    if (!JS_IsUndefined(t->onread)) return JS_NewInt32(ctx, 0);
    int rc = uv_read_start((uv_stream_t *)&t->tty, allocate, receive);
    if (rc == 0) t->onread = JS_DupValue(ctx, args[1]);
    return JS_NewInt32(ctx, rc);
}

HOST(tty_close) {
    GET_TERMINAL();
    close_terminal(t);
    return JS_UNDEFINED;
}

int nm_install_tty(JSContext *ctx, JSValueConst host) {
    uv_once(&terminal_once, new_class);
    const JSClassDef definition = { .class_name = "TTYHandle", .finalizer = finalize };
    if (JS_NewClass(JS_GetRuntime(ctx), terminal_class, &definition) < 0) return -1;
    struct { const char *name; JSCFunction *fn; int arity; } methods[] = {
        {"isTTY", tty_is, 1}, {"ttyOpen", tty_open, 1}, {"ttyFd", tty_fd, 1}, {"ttySize", tty_size, 2},
        {"ttyMode", tty_mode, 2}, {"ttyBlocking", tty_blocking, 2},
        {"ttyRef", tty_ref, 2}, {"ttyRead", tty_read, 2}, {"ttyClose", tty_close, 1}
    };
    for (size_t i = 0; i < sizeof(methods) / sizeof(methods[0]); ++i)
        if (nm_bind(ctx, host, methods[i].name, methods[i].fn, methods[i].arity)) return -1;
    return 0;
}
