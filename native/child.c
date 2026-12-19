/* Explicit child_process requests only. The synchronous variant has a
 * private loop so it cannot accidentally re-enter application callbacks. */
#include "host.h"
#include "net.h"
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

enum { IPC = 3, CHANNELS = 4 };

typedef struct Child Child;
typedef struct {
    uv_pipe_t pipe;
    Child *child;
    int index, open;
    size_t size, capacity;
    unsigned char *bytes;
} Channel;

struct Child {
    JSContext *ctx;
    JSValue callback;
    uv_process_t process;
    uv_timer_t timer;
    Channel streams[CHANNELS];
    Child *next;
    uint32_t id;
    int handles, running, timed, exited, signo, error, kill_signal, synchronous, closing;
    int64_t status;
    size_t limit;
};

typedef struct {
    uv_write_t request;
    uv_buf_t buffer;
    uv_stream_t *transfer;
    JSValue cb;
    char data[];
} Write;

static _Thread_local Child *children;
static _Thread_local uint32_t last_id;

static Child *lookup(JSContext *ctx, uint32_t id) {
    for (Child *c = children; c; c = c->next)
        if (c->ctx == ctx && c->id == id) return c;
    return NULL;
}

static void notify(Child *c, const char *event, int channel, JSValue value) {
    JSContext *ctx = c->ctx;
    if (!c->synchronous && !c->closing) {
        JSValue args[] = { JS_NewString(ctx, event), JS_NewInt32(ctx, channel), value };
        nm_enqueue(ctx, c->callback, 3, args);
        JS_FreeValue(ctx, args[0]);
    }
    JS_FreeValue(ctx, value);
}

static void release(Child *c) {
    if (c->id) {
        Child **cursor = &children;
        while (*cursor && *cursor != c) cursor = &(*cursor)->next;
        if (*cursor) *cursor = c->next;
    }
    for (int i = 0; i < CHANNELS; ++i) free(c->streams[i].bytes);
    JS_FreeValue(c->ctx, c->callback);
    free(c);
}

static void closed(uv_handle_t *handle) {
    Child *c = handle->type == UV_NAMED_PIPE ? ((Channel *)handle->data)->child : handle->data;
    if (!--c->handles && !c->synchronous) {
        notify(c, "close", 0, JS_UNDEFINED);
        release(c);
    }
}

static void end_channel(Channel *stream) {
    if (!stream->open) return;
    stream->open = 0;
    uv_close((uv_handle_t *)&stream->pipe, closed);
}

static void close_all(Child *c) {
    c->closing = 1;
    for (int i = 0; i < CHANNELS; ++i) end_channel(&c->streams[i]);
    if (c->running) {
        c->running = 0;
        uv_close((uv_handle_t *)&c->process, closed);
    }
    if (c->timed) {
        c->timed = 0;
        uv_close((uv_handle_t *)&c->timer, closed);
    }
}

static void exited(uv_process_t *process, int64_t status, int signo) {
    Child *c = process->data;
    c->status = status;
    c->signo = signo;
    c->exited = 1;
    c->running = 0;
    end_channel(&c->streams[0]);
    uv_close((uv_handle_t *)process, closed);
    if (c->timed) {
        c->timed = 0;
        uv_close((uv_handle_t *)&c->timer, closed);
    }
    notify(c, "exit", signo, JS_NewInt64(c->ctx, status));
}

static void interrupt(Child *c, int rc) {
    if (c->error) return;
    c->error = rc;
    if (c->running) uv_process_kill(&c->process, c->kill_signal);
    for (int i = 0; i < CHANNELS; ++i) end_channel(&c->streams[i]);
}
static void timed_out(uv_timer_t *timer) {
    interrupt(timer->data, UV_ETIMEDOUT);
}

static void allocate_read(uv_handle_t *stream, size_t hint, uv_buf_t *buf) {
    size_t capacity = hint > 65536 ? 65536 : hint;
    char *p = malloc(capacity);
    *buf = uv_buf_init(p, p ? capacity : 0);
}

static void read_chunk(uv_stream_t *handle, ssize_t count, const uv_buf_t *buf) {
    Channel *s = handle->data;
    Child *c = s->child;
    if (count < 0) {
        if (count != UV_EOF && count != UV_ECONNRESET) {
            if (c->synchronous) interrupt(c, (int)count);
            else notify(c, "error", s->index, nm_error(c->ctx, (int)count, "read", NULL));
        } else notify(c, "end", s->index, JS_UNDEFINED);
        end_channel(s);
    } else if (count > 0 && c->synchronous) {
        size_t size = s->size + (size_t)count;
        if (size > s->capacity) {
            size_t cap = size + size / 2;
            void *data = realloc(s->bytes, cap);
            if (!data) {
                free(buf->base);
                interrupt(c, UV_ENOMEM);
                return;
            }
            s->bytes = data;
            s->capacity = cap;
        }
        memcpy(s->bytes + s->size, buf->base, count);
        s->size = size;
        if (c->streams[1].size + c->streams[2].size > c->limit)
            interrupt(c, UV_ENOBUFS);
    } else if (count > 0) {
        if (s->index == IPC) {
            while (uv_pipe_pending_count(&s->pipe) > 0) {
                if (uv_pipe_pending_type(&s->pipe) != UV_TCP) {
                    notify(c, "error", IPC, nm_error(c->ctx, UV_ENOTSUP, "recvmsg", NULL));
                    end_channel(s);
                    free(buf->base);
                    return;
                }
                JSValue info = nm_net_adopt(c->ctx, &s->pipe);
                if (JS_IsException(info)) {
                    notify(c, "error", IPC, JS_GetException(c->ctx));
                    end_channel(s);
                    free(buf->base);
                    return;
                }
                notify(c, "handle", IPC, info);
            }
        }
        notify(c, "data", s->index, JS_NewArrayBufferCopy(c->ctx, (uint8_t *)buf->base, count));
    }
    free(buf->base);
}

static void write_done(uv_write_t *req, int status) {
    Write *write = (Write *)req;
    if (write->transfer) nm_net_sent(write->transfer);
    Channel *s = req->handle->data;
    Child *c = s->child;
    if (c->synchronous) {
        if (status < 0 && status != UV_EPIPE && status != UV_ECANCELED) interrupt(c, status);
        end_channel(s);
    } else if (!c->closing) {
        JSValue error = status < 0 ? nm_error(c->ctx, status, "write", NULL) : JS_NULL;
        nm_enqueue(c->ctx, write->cb, 1, &error);
        JS_FreeValue(c->ctx, error);
    }
    JS_FreeValue(c->ctx, write->cb);
    free(write);
}

static int send_bytes(Channel *s, JSValueConst bytes, JSValueConst cb, uv_stream_t *transfer) {
    JSContext *ctx = s->child->ctx;
    size_t size;
    uint8_t *data = JS_GetArrayBuffer(ctx, &size, bytes);
    if (!data && JS_HasException(ctx)) return UV_EINVAL;
    if (size > UINT_MAX) return UV_ENOBUFS;
    Write *write = malloc(sizeof(*write) + size);
    if (!write) return UV_ENOMEM;
    if (size) memcpy(write->data, data, size);
    write->cb = JS_DupValue(ctx, cb);
    write->transfer = transfer;
    write->buffer = uv_buf_init(write->data, size);
    int rc = uv_write2(&write->request, (uv_stream_t *)&s->pipe, &write->buffer, 1,
                       transfer, write_done);
    if (rc < 0) {
        JS_FreeValue(ctx, write->cb);
        free(write);
    }
    return rc;
}

static void free_list(JSContext *ctx, char **list) {
    if (!list) return;
    for (int i = 0; list[i]; ++i) JS_FreeCString(ctx, list[i]);
    free(list);
}

static const char *cstring(JSContext *ctx, JSValueConst value) {
    size_t n;
    const char *s = JS_ToCStringLen(ctx, &n, value);
    if (s && memchr(s, 0, n)) {
        JS_FreeCString(ctx, s);
        JS_ThrowTypeError(ctx, "NUL in child process argument");
        return NULL;
    }
    return s;
}

static char **to_list(JSContext *ctx, JSValueConst array) {
    JSValue len = JS_GetPropertyStr(ctx, array, "length");
    uint32_t size;
    int rc = JS_ToUint32(ctx, &size, len);
    JS_FreeValue(ctx, len);
    if (rc < 0) return NULL;
    char **out = calloc((size_t)size + 1, sizeof(*out));
    if (!out) { JS_ThrowOutOfMemory(ctx); return NULL; }
    for (uint32_t i = 0; i < size; i++) {
        JSValue value = JS_GetPropertyUint32(ctx, array, i);
        if (!JS_IsException(value)) out[i] = (char *)cstring(ctx, value);
        JS_FreeValue(ctx, value);
        if (!out[i]) {
            free_list(ctx, out);
            return NULL;
        }
    }
    return out;
}

static JSValue spawn_result(Child *c, const int modes[]) {
    JSContext *ctx = c->ctx;
    JSValue result = JS_NewObject(ctx);
    if (c->process.pid > 0)
        JS_SetPropertyStr(ctx, result, "pid", JS_NewInt32(ctx, c->process.pid));
    if (c->error)
        JS_SetPropertyStr(ctx, result, "error", nm_error(ctx, c->error, c->synchronous ? "spawnSync" : "spawn", NULL));
    if (!c->synchronous) {
        JS_SetPropertyStr(ctx, result, "id", JS_NewUint32(ctx, c->id));
        return result;
    }
    JS_SetPropertyStr(ctx, result, "status", c->exited && !c->signo ? JS_NewInt64(ctx, c->status) : JS_NULL);
    JS_SetPropertyStr(ctx, result, "signal", JS_NewInt32(ctx, c->signo));
    for (int i = 1; i <= 2; ++i) {
        Channel *s = &c->streams[i];
        JSValue bytes = modes[i] == -1 && c->exited ?
                JS_NewArrayBufferCopy(ctx, s->bytes ? s->bytes : (unsigned char *)"", s->size) : JS_NULL;
        JS_SetPropertyStr(ctx, result, i == 1 ? "stdout" : "stderr", bytes);
    }
    return result;
}

static JSValue child_start(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 11) return JS_ThrowTypeError(ctx, "Missing child process options");
    uv_loop_t private_loop;
    uv_loop_t *loop = nm_loop(ctx);
    uv_stdio_container_t io[CHANNELS] = {0};
    int modes[CHANNELS];
    int rc = 0;
    int64_t limit, timeout;
    int32_t signo;
    if (JS_ToInt64(ctx, &limit, argv[8]) < 0 || JS_ToInt64(ctx, &timeout, argv[9]) < 0 ||
        JS_ToInt32(ctx, &signo, argv[10]) < 0) return JS_EXCEPTION;
    for (int i = 0; i < CHANNELS; ++i) {
        JSValue mode = JS_GetPropertyUint32(ctx, argv[4], i);
        rc = JS_ToInt32(ctx, &modes[i], mode);
        JS_FreeValue(ctx, mode);
        if (rc < 0) return JS_EXCEPTION;
    }
    Child *c = calloc(1, sizeof(*c));
    if (!c) return JS_ThrowOutOfMemory(ctx);
    c->ctx = ctx;
    c->synchronous = JS_IsNull(argv[6]);
    c->callback = JS_DupValue(ctx, argv[6]);
    c->limit = limit < 0 ? SIZE_MAX : (size_t)limit;
    c->kill_signal = signo;
    uv_process_options_t options = {0};
    options.file = cstring(ctx, argv[0]);
    if (options.file) options.args = to_list(ctx, argv[1]);
    if (options.args) options.env = to_list(ctx, argv[2]);
    if (options.env && !JS_IsNull(argv[3])) options.cwd = cstring(ctx, argv[3]);
    options.flags = JS_ToBool(ctx, argv[5]) ? UV_PROCESS_DETACHED : 0;
    options.exit_cb = exited;
    options.stdio_count = modes[IPC] == -1 ? CHANNELS : 3;
    options.stdio = io;
    int private_initialized = 0;
    if (!options.env || (!JS_IsNull(argv[3]) && !options.cwd)) {
        rc = UV_EINVAL;
        goto done;
    }
    if (c->synchronous) {
        rc = uv_loop_init(&private_loop);
        if (rc < 0) goto done;
        private_initialized = 1;
        loop = &private_loop;
    }
    for (int i = 0; i < CHANNELS; ++i) {
        if (modes[i] == -1) {
            Channel *s = &c->streams[i];
            s->child = c;
            s->index = i;
            rc = uv_pipe_init(loop, &s->pipe, i == IPC);
            if (rc < 0) goto done;
            s->pipe.data = s;
            s->open = 1;
            ++c->handles;
            io[i].flags = UV_CREATE_PIPE | (i ? UV_WRITABLE_PIPE : UV_READABLE_PIPE);
            if (i == IPC) io[i].flags |= UV_READABLE_PIPE;
            io[i].data.stream = (uv_stream_t *)&s->pipe;
        } else if (modes[i] >= 0) {
            io[i].flags = UV_INHERIT_FD;
            io[i].data.fd = modes[i];
        } else io[i].flags = UV_IGNORE;
    }
    rc = uv_spawn(loop, &c->process, &options);
    if (c->process.type == UV_PROCESS) {
        c->process.data = c;
        c->running = 1;
        ++c->handles;
    }
    if (rc < 0) goto done;
    if (!c->synchronous) {
        do { c->id = ++last_id; } while (!c->id || lookup(ctx, c->id));
        c->next = children;
        children = c;
    }
    for (int i = 1; i < CHANNELS; ++i) {
        if (!c->streams[i].open) continue;
        rc = uv_read_start((uv_stream_t *)&c->streams[i].pipe, allocate_read, read_chunk);
        if (rc < 0) { interrupt(c, rc); break; }
    }
    if (c->synchronous && !c->error) {
        if (timeout > 0) {
            rc = uv_timer_init(loop, &c->timer);
            if (!rc) {
                c->timer.data = c;
                c->timed = 1;
                ++c->handles;
                rc = uv_timer_start(&c->timer, timed_out, (uint64_t)timeout, 0);
            }
            if (rc < 0) interrupt(c, rc);
        }
        if (c->streams[0].open) {
            if (JS_IsNull(argv[7])) end_channel(&c->streams[0]);
            else {
                rc = send_bytes(&c->streams[0], argv[7], JS_UNDEFINED, NULL);
                if (rc < 0) interrupt(c, rc);
            }
        }
    }
    rc = 0;
done:
    JS_FreeCString(ctx, options.file);
    JS_FreeCString(ctx, options.cwd);
    free_list(ctx, options.args);
    free_list(ctx, options.env);
    if (rc < 0) {
        c->error = rc;
        close_all(c);
    }
    if (private_initialized) {
        uv_run(loop, UV_RUN_DEFAULT);
        uv_loop_close(loop);
    }
    JSValue result = JS_HasException(ctx) ? JS_EXCEPTION : spawn_result(c, modes);
    if (!c->handles) release(c);
    return result;
}

static JSValue child_control(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    uint32_t id;
    int op, n;
    if (argc < 3 || JS_ToUint32(ctx, &id, argv[0]) < 0 || JS_ToInt32(ctx, &op, argv[1]) < 0 ||
        JS_ToInt32(ctx, &n, argv[2]) < 0) return JS_EXCEPTION;
    Child *c = lookup(ctx, id);
    if (!c || c->closing) return JS_FALSE;
    int rc = 0;
    if (op == 0) {
        if (!c->running) return JS_FALSE;
        rc = uv_process_kill(&c->process, n);
        if (rc == UV_ESRCH) return JS_FALSE;
    } else if (op == 1) {
        if (!c->running) return JS_FALSE;
        if (n) uv_ref((uv_handle_t *)&c->process);
        else uv_unref((uv_handle_t *)&c->process);
    } else {
        if (n < 0 || n >= CHANNELS || !c->streams[n].open) return JS_FALSE;
        Channel *s = &c->streams[n];
        if (op == 2) end_channel(s);
        else if (op == 3 && n && argc >= 4) {
            if (JS_ToBool(ctx, argv[3])) rc = uv_read_start((uv_stream_t *)&s->pipe, allocate_read, read_chunk);
            else rc = uv_read_stop((uv_stream_t *)&s->pipe);
            if (rc == UV_EALREADY) rc = 0;
        } else if (op == 4 && (!n || n == IPC) && argc >= 5) {
            uv_stream_t *transfer = NULL;
            if (n == IPC && argc >= 6 && !JS_IsUndefined(argv[5])) {
                uint32_t tcp_id;
                if (JS_ToUint32(ctx, &tcp_id, argv[5]) < 0) return JS_EXCEPTION;
                transfer = nm_net_transfer(ctx, tcp_id);
                if (!transfer) return JS_Throw(ctx, nm_error(ctx, UV_EBADF, "sendmsg", NULL));
            }
            rc = send_bytes(s, argv[3], argv[4], transfer);
            if (rc < 0 && transfer) nm_net_sent(transfer);
        } else if (op == 6 && n == IPC) {
            return JS_NewFloat64(ctx, (double)uv_stream_get_write_queue_size((uv_stream_t *)&s->pipe));
        } else if (op == 5 && argc >= 4) {
            if (JS_ToBool(ctx, argv[3])) uv_ref((uv_handle_t *)&s->pipe);
            else uv_unref((uv_handle_t *)&s->pipe);
        } else return JS_FALSE;
    }
    if (rc < 0) return JS_Throw(ctx, nm_error(ctx, rc, op == 0 ? "kill" : "pipe", NULL));
    return JS_TRUE;
}

/* An IPC child owns its inherited, bidirectional descriptor. It has no
 * local uv_process_t. Reuse the ordinary read, write and shutdown paths. */
static JSValue adopt_ipc(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    int32_t fd;
    if (argc < 2 || !JS_IsFunction(ctx, argv[1]) ||
        JS_ToInt32(ctx, &fd, argv[0]) < 0) return JS_ThrowTypeError(ctx, "Invalid IPC options");
    if (fd < 3 || fcntl(fd, F_GETFD) != 0 || uv_guess_handle(fd) != UV_NAMED_PIPE)
        return JS_Throw(ctx, nm_error(ctx, UV_EBADF, "open", NULL));
    Child *c = calloc(1, sizeof(*c));
    if (!c) return JS_ThrowOutOfMemory(ctx);
    c->ctx = ctx;
    c->callback = JS_DupValue(ctx, argv[1]);
    Channel *s = &c->streams[IPC];
    s->child = c;
    s->index = IPC;
    int rc = uv_pipe_init(nm_loop(ctx), &s->pipe, 1);
    if (rc < 0) {
        release(c);
        return JS_Throw(ctx, nm_error(ctx, rc, "pipe", NULL));
    }
    s->pipe.data = s;
    s->open = 1;
    ++c->handles;
    rc = uv_pipe_open(&s->pipe, fd);
    if (!rc) rc = uv_read_start((uv_stream_t *)&s->pipe, allocate_read, read_chunk);
    if (rc < 0) {
        close_all(c);
        return JS_Throw(ctx, nm_error(ctx, rc, "open", NULL));
    }
    uv_unref((uv_handle_t *)&s->pipe);
    do { c->id = ++last_id; } while (!c->id || lookup(ctx, c->id));
    c->next = children;
    children = c;
    return JS_NewUint32(ctx, c->id);
}

int nm_install_child(JSContext *ctx, JSValueConst host) {
    if (nm_bind(ctx, host, "adoptIPC", adopt_ipc, 2) < 0) return -1;
    if (nm_bind(ctx, host, "spawn", child_start, 11) < 0) return -1;
    return nm_bind(ctx, host, "child", child_control, 3);
}

void nm_shutdown_child(JSContext *ctx) {
    for (Child *c = children; c; c = c->next) {
        if (c->ctx == ctx) close_all(c);
    }
}
