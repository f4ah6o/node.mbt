/* libuv owns the handles until their close callbacks. No application JS runs
 * inside uv_run: accepted sockets, bytes and completions go on the host queue. */
#include "net.h"
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

typedef struct Tcp Tcp;
struct Tcp {
    uv_tcp_t tcp;
    JSContext *ctx;
    JSValue callback;
    uint32_t id;
    uint32_t read_size;
    unsigned transfers;
    int closing, reset, read_queued, reserved;
    Tcp *next, *prev;
};

/* IDs, not addresses, cross the engine boundary. A stale queued close cannot
 * refer to a freed handle even if the allocator recycles its memory. */
static _Thread_local Tcp *sockets;
static _Thread_local uint32_t next_id;

static Tcp *find_socket(JSContext *ctx, uint32_t id) {
    for (Tcp *s = sockets; s; s = s->next)
        if (s->ctx == ctx && s->id == id) return s;
    return NULL;
}

static int new_socket(JSContext *ctx, JSValueConst callback, Tcp **out) {
    Tcp *s = calloc(1, sizeof(*s));
    if (!s) return UV_ENOMEM;
    int rc = uv_tcp_init(nm_loop(ctx), &s->tcp);
    if (rc < 0) {
        free(s);
        return rc;
    }
    s->ctx = ctx;
    s->callback = JS_DupValue(ctx, callback);
    s->tcp.data = s;
    do { s->id = ++next_id; } while (!s->id || find_socket(ctx, s->id));
    s->next = sockets;
    if (sockets) sockets->prev = s;
    sockets = s;
    *out = s;
    return 0;
}

static Tcp *get_socket(JSContext *ctx, JSValueConst value) {
    uint32_t id;
    if (JS_ToUint32(ctx, &id, value) < 0) return NULL;
    Tcp *s = find_socket(ctx, id);
    if (!s || s->closing || uv_is_closing((uv_handle_t *)&s->tcp)) {
        JS_Throw(ctx, nm_error(ctx, UV_EBADF, "socket", NULL));
        return NULL;
    }
    return s;
}

static JSValue fail_uv(JSContext *ctx, int rc, const char *op) {
    return JS_Throw(ctx, nm_error(ctx, rc, op, NULL));
}

static void event(Tcp *s, const char *name, JSValue a, JSValue b, JSValue c) {
    JSContext *ctx = s->ctx;
    if (!JS_IsUndefined(s->callback)) {
        JSValue args[] = { JS_NewString(ctx, name), a, b, c };
        nm_enqueue(ctx, s->callback, 4, args);
        JS_FreeValue(ctx, args[0]);
    }
    JS_FreeValue(ctx, a);
    JS_FreeValue(ctx, b);
    JS_FreeValue(ctx, c);
}

static void tcp_error(Tcp *s, int status, const char *op) {
    event(s, "error", nm_error(s->ctx, status, op, NULL), JS_UNDEFINED, JS_UNDEFINED);
}

static void on_close(uv_handle_t *handle) {
    Tcp *s = handle->data;
    if (s->prev) s->prev->next = s->next;
    else sockets = s->next;
    if (s->next) s->next->prev = s->prev;
    event(s, "close", JS_UNDEFINED, JS_UNDEFINED, JS_UNDEFINED);
    JS_FreeValue(s->ctx, s->callback);
    free(s);
}

static JSValue tcp_open(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1 || !JS_IsFunction(ctx, argv[0])) return JS_ThrowTypeError(ctx, "TCP callback required");
    Tcp *s;
    int rc = new_socket(ctx, argv[0], &s);
    if (rc < 0) return fail_uv(ctx, rc, "socket");
    return JS_NewUint32(ctx, s->id);
}

static JSValue tcp_attach(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2 || !JS_IsFunction(ctx, argv[1])) return JS_ThrowTypeError(ctx, "TCP callback required");
    Tcp *s = get_socket(ctx, argv[0]);
    if (!s) return JS_EXCEPTION;
    if (!JS_IsUndefined(s->callback)) return JS_ThrowTypeError(ctx, "Socket already attached");
    s->callback = JS_DupValue(ctx, argv[1]);
    return JS_UNDEFINED;
}

/* uv_write2 may be queued behind a full pipe. Keep the sending descriptor
 * valid until libuv has either passed it to the kernel or cancelled the write. */
static void finish_close(Tcp *s) {
    if (s->transfers || uv_is_closing((uv_handle_t *)&s->tcp)) return;
    if (s->reset && uv_tcp_close_reset(&s->tcp, on_close) == 0) return;
    uv_close((uv_handle_t *)&s->tcp, on_close);
}

static JSValue tcp_close(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    uint32_t id;
    if (argc < 1) return JS_ThrowTypeError(ctx, "Socket ID required");
    if (JS_ToUint32(ctx, &id, argv[0]) < 0) return JS_EXCEPTION;
    Tcp *s = find_socket(ctx, id);
    if (s && !s->closing) {
        s->closing = 1;
        s->reset = argc > 1 && JS_ToBool(ctx, argv[1]);
        finish_close(s);
    }
    return JS_UNDEFINED;
}

int nm_net_parse_address(JSContext *ctx, JSValueConst host, JSValueConst port,
                         struct sockaddr_storage *addr, int listener) {
    int32_t n;
    if (JS_ToInt32(ctx, &n, port) < 0) return -1;
    size_t len;
    const char *ip = JS_ToCStringLen(ctx, &len, host);
    if (!ip) return -1;
    int rc;
    memset(addr, 0, sizeof(*addr));
    if (n < 0 || n > 65535 || memchr(ip, 0, len)) rc = UV_EINVAL;
    else if (listener && (n != 0 || (strcmp(ip, "127.0.0.1") && strcmp(ip, "::1")))) rc = UV_EACCES;
    else if (strchr(ip, ':')) rc = uv_ip6_addr(ip, n, (struct sockaddr_in6 *)addr);
    else rc = uv_ip4_addr(ip, n, (struct sockaddr_in *)addr);
    JS_FreeCString(ctx, ip);
    if (rc < 0) fail_uv(ctx, rc, "address");
    return rc;
}

JSValue nm_net_address(JSContext *ctx, const struct sockaddr *sa, int endpoint) {
    char ip[INET6_ADDRSTRLEN];
    if (uv_ip_name(sa, ip, sizeof(ip)) < 0) return JS_UNDEFINED;
    int v4 = sa->sa_family == AF_INET;
    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "address", JS_NewString(ctx, ip));
    if (endpoint) {
        int port = v4 ? ntohs(((const struct sockaddr_in *)sa)->sin_port)
                      : ntohs(((const struct sockaddr_in6 *)sa)->sin6_port);
        JS_SetPropertyStr(ctx, obj, "family", JS_NewString(ctx, v4 ? "IPv4" : "IPv6"));
        JS_SetPropertyStr(ctx, obj, "port", JS_NewInt32(ctx, port));
    } else {
        JS_SetPropertyStr(ctx, obj, "family", JS_NewInt32(ctx, v4 ? 4 : 6));
    }
    return obj;
}

static JSValue ip_info(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "IP address required");
    struct sockaddr_storage addr;
    if (nm_net_parse_address(ctx, argv[0], JS_NewInt32(ctx, 0), &addr, 0) < 0) return JS_EXCEPTION;
    JSValue out = nm_net_address(ctx, (const struct sockaddr *)&addr, 0);
    int v4 = addr.ss_family == AF_INET;
    const uint8_t *raw = v4 ? (const uint8_t *)&((struct sockaddr_in *)&addr)->sin_addr
                            : (const uint8_t *)&((struct sockaddr_in6 *)&addr)->sin6_addr;
    JS_SetPropertyStr(ctx, out, "bytes", JS_NewArrayBufferCopy(ctx, raw, v4 ? 4 : 16));
    return out;
}

static JSValue socket_address(Tcp *s, int remote) {
    struct sockaddr_storage addr;
    struct sockaddr *sa = (struct sockaddr *)&addr;
    int size = sizeof(addr);
    int rc = remote ? uv_tcp_getpeername(&s->tcp, sa, &size) : uv_tcp_getsockname(&s->tcp, sa, &size);
    if (rc < 0) return JS_UNDEFINED;
    return nm_net_address(s->ctx, sa, 1);
}

uv_stream_t *nm_net_transfer(JSContext *ctx, uint32_t id) {
    Tcp *socket = find_socket(ctx, id);
    if (!socket || socket->closing || socket->read_queued || socket->reserved ||
        uv_is_closing((uv_handle_t *)&socket->tcp)) return NULL;
    ++socket->transfers;
    return (uv_stream_t *)&socket->tcp;
}

void nm_net_sent(uv_stream_t *stream) {
    Tcp *s = stream->data;
    --s->transfers;
    if (s->closing) finish_close(s);
}

/* libuv marks the descriptor received over IPC close-on-exec. The new
 * owner assigns its own monotonic id before allowing the JS callback to run. */
JSValue nm_net_adopt(JSContext *ctx, uv_pipe_t *source) {
    Tcp *socket;
    int rc = new_socket(ctx, JS_UNDEFINED, &socket);
    if (rc < 0) return fail_uv(ctx, rc, "socket");
    rc = uv_accept((uv_stream_t *)source, (uv_stream_t *)&socket->tcp);
    if (rc < 0) {
        uv_close((uv_handle_t *)&socket->tcp, on_close);
        return fail_uv(ctx, rc, "accept");
    }
    JSValue out = JS_NewObject(ctx);
    if (JS_IsException(out) ||
        JS_SetPropertyStr(ctx, out, "id", JS_NewUint32(ctx, socket->id)) < 0 ||
        JS_SetPropertyStr(ctx, out, "local", socket_address(socket, 0)) < 0 ||
        JS_SetPropertyStr(ctx, out, "remote", socket_address(socket, 1)) < 0) {
        JS_FreeValue(ctx, out);
        uv_close((uv_handle_t *)&socket->tcp, on_close);
        return JS_EXCEPTION;
    }
    return out;
}

static void on_connection(uv_stream_t *listener, int status) {
    Tcp *s = listener->data;
    if (status < 0) {
        tcp_error(s, status, "accept");
        return;
    }
    Tcp *client;
    int rc = new_socket(s->ctx, JS_UNDEFINED, &client);
    if (rc < 0) {
        tcp_error(s, rc, "socket");
        return;
    }
    rc = uv_accept(listener, (uv_stream_t *)&client->tcp);
    if (rc < 0 || JS_IsUndefined(s->callback)) {
        uv_close((uv_handle_t *)&client->tcp, on_close);
        if (rc < 0) tcp_error(s, rc, "accept");
        return;
    }
    event(s, "connection", JS_NewUint32(s->ctx, client->id),
          socket_address(client, 0), socket_address(client, 1));
}

static JSValue reservation_info(Tcp *s) {
    JSContext *ctx = s->ctx;
    struct sockaddr_storage addr;
    int size = sizeof(addr);
    uv_os_fd_t fd;
    /* libuv can defer a bind failure to the first getsockname call. */
    int rc = uv_tcp_getsockname(&s->tcp, (struct sockaddr *)&addr, &size);
    char address[INET6_ADDRSTRLEN];
    if (!rc) rc = uv_ip_name((struct sockaddr *)&addr, address, sizeof(address));
    if (!rc && strcmp(address, "127.0.0.1") && strcmp(address, "::1")) rc = UV_EACCES;
    if (!rc) rc = uv_fileno((uv_handle_t *)&s->tcp, &fd);
    if (rc < 0) {
        uv_close((uv_handle_t *)&s->tcp, on_close);
        return fail_uv(ctx, rc, "bind");
    }
    s->reserved = 1;
    JSValue out = JS_NewObject(ctx);
    if (JS_IsException(out) ||
        JS_SetPropertyStr(ctx, out, "id", JS_NewUint32(ctx, s->id)) < 0 ||
        JS_SetPropertyStr(ctx, out, "fd", JS_NewInt32(ctx, (int)fd)) < 0 ||
        JS_SetPropertyStr(ctx, out, "address", nm_net_address(ctx, (struct sockaddr *)&addr, 1)) < 0) {
        JS_FreeValue(ctx, out);
        uv_close((uv_handle_t *)&s->tcp, on_close);
        return JS_EXCEPTION;
    }
    return out;
}

/* Bind synchronously without entering listen mode. The handle stays owned by
 * this loop and initially has no event callback. A later tcpAttach adopts the
 * same descriptor, so a caller never has to release and rebind its port. */
static JSValue tcp_reserve(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 3) return JS_ThrowTypeError(ctx, "Incomplete bind arguments");
    struct sockaddr_storage addr;
    if (nm_net_parse_address(ctx, argv[0], argv[1], &addr, 1) < 0) return JS_EXCEPTION;
    Tcp *s;
    int rc = new_socket(ctx, JS_UNDEFINED, &s);
    if (rc < 0) return fail_uv(ctx, rc, "socket");
    unsigned flags = JS_ToBool(ctx, argv[2]) ? UV_TCP_IPV6ONLY : 0;
    rc = uv_tcp_bind(&s->tcp, (struct sockaddr *)&addr, flags);
    if (rc < 0) {
        uv_close((uv_handle_t *)&s->tcp, on_close);
        return fail_uv(ctx, rc, "bind");
    }
    return reservation_info(s);
}

/* Worker messages carry a private duplicate, never a loop's uv_tcp_t or
 * an fd chosen by the receiving JS code. Check both the live reservation
 * and its descriptor before duplication. The sender retains ownership
 * until the whole transfer list has been accepted. */
static Tcp *unclaimed(JSContext *ctx, uint32_t id) {
    Tcp *s = find_socket(ctx, id);
    if (!s || !s->reserved || s->closing || uv_is_closing((uv_handle_t *)&s->tcp) ||
        !JS_IsUndefined(s->callback)) return NULL;
    return s;
}

int nm_net_dup_reservation(JSContext *ctx, uint32_t id, int expected_fd) {
    Tcp *s = unclaimed(ctx, id);
    uv_os_fd_t fd;
    if (!s || uv_fileno((uv_handle_t *)&s->tcp, &fd) < 0 || fd != expected_fd)
        return UV_EBADF;
    int copy = fcntl(fd, F_DUPFD_CLOEXEC, 3);
    return copy < 0 ? uv_translate_sys_error(errno) : copy;
}

/* Consume a packet-owned duplicate, including on a failed open. Query the
 * kernel again instead of accepting the sender's mutable address object. */
JSValue nm_net_receive_reservation(JSContext *ctx, int fd, uint32_t *id) {
    Tcp *s;
    int rc = new_socket(ctx, JS_UNDEFINED, &s);
    if (rc < 0) {
        close(fd);
        return fail_uv(ctx, rc, "socket");
    }
    rc = uv_tcp_open(&s->tcp, fd);
    if (rc < 0) {
        uv_os_fd_t owned;
        if (uv_fileno((uv_handle_t *)&s->tcp, &owned) < 0) close(fd);
        uv_close((uv_handle_t *)&s->tcp, on_close);
        return fail_uv(ctx, rc, "open");
    }
    JSValue info = reservation_info(s);
    if (!JS_IsException(info)) *id = s->id;
    return info;
}

void nm_net_drop_reservation(JSContext *ctx, uint32_t id) {
    Tcp *s = unclaimed(ctx, id);
    if (s) uv_close((uv_handle_t *)&s->tcp, on_close);
}

static JSValue tcp_listen(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 5) return JS_ThrowTypeError(ctx, "Incomplete listen arguments");
    Tcp *s = get_socket(ctx, argv[0]);
    struct sockaddr_storage addr;
    int32_t backlog;
    if (!s || nm_net_parse_address(ctx, argv[1], argv[2], &addr, 1) < 0 ||
        JS_ToInt32(ctx, &backlog, argv[3]) < 0) return JS_EXCEPTION;
    unsigned flags = JS_ToBool(ctx, argv[4]) && addr.ss_family == AF_INET6 ? UV_TCP_IPV6ONLY : 0;
    if (!s->reserved) {
        int rc = uv_tcp_bind(&s->tcp, (struct sockaddr *)&addr, flags);
        if (rc < 0) return fail_uv(ctx, rc, "bind");
    }
    s->reserved = 0;
    int rc = uv_listen((uv_stream_t *)&s->tcp, backlog, on_connection);
    if (rc < 0) return fail_uv(ctx, rc, "listen");
    return socket_address(s, 0);
}

static void on_connect(uv_connect_t *req, int status) {
    Tcp *s = req->data;
    free(req);
    if (status < 0)
        event(s, "error", nm_error(s->ctx, status, "connect", NULL),
              socket_address(s, 0), JS_UNDEFINED);
    else event(s, "connect", socket_address(s, 0), socket_address(s, 1), JS_UNDEFINED);
}

/* The client source endpoint must be selected before connectionAttempt.
 * A bind error is terminal for this address and is not a failed connect. */
static JSValue tcp_bind_local(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 4) return JS_ThrowTypeError(ctx, "Incomplete local bind arguments");
    Tcp *s = get_socket(ctx, argv[0]);
    struct sockaddr_storage local;
    int32_t family, port;
    if (!s || JS_ToInt32(ctx, &family, argv[3]) < 0 || JS_ToInt32(ctx, &port, argv[2]) < 0 ||
        nm_net_parse_address(ctx, argv[1], argv[2], &local, 0) < 0) return JS_EXCEPTION;
    int v4 = local.ss_family == AF_INET;
    if (s->reserved || family != (v4 ? 4 : 6)) return fail_uv(ctx, UV_EINVAL, "bind");
    int rc = uv_tcp_bind(&s->tcp, (struct sockaddr *)&local, 0);
    /* libuv can defer EADDRINUSE until getsockname. Never submit a
     * connection that silently uses a different ephemeral source port. */
    int size = sizeof(local);
    if (!rc) rc = uv_tcp_getsockname(&s->tcp, (struct sockaddr *)&local, &size);
    if (rc < 0) return fail_uv(ctx, rc, "bind");
    int actual = v4 ? ntohs(((struct sockaddr_in *)&local)->sin_port)
                    : ntohs(((struct sockaddr_in6 *)&local)->sin6_port);
    if (port && actual != port) return fail_uv(ctx, UV_EADDRINUSE, "bind");
    return nm_net_address(ctx, (struct sockaddr *)&local, 1);
}

static JSValue tcp_connect(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 3) return JS_ThrowTypeError(ctx, "Incomplete connect arguments");
    Tcp *s = get_socket(ctx, argv[0]);
    struct sockaddr_storage addr;
    if (!s || nm_net_parse_address(ctx, argv[1], argv[2], &addr, 0) < 0) return JS_EXCEPTION;
    uv_connect_t *req = malloc(sizeof(*req));
    if (!req) return JS_ThrowOutOfMemory(ctx);
    req->data = s;
    s->reserved = 0;
    int rc = uv_tcp_connect(req, &s->tcp, (struct sockaddr *)&addr, on_connect);
    if (rc < 0) {
        free(req);
        return fail_uv(ctx, rc, "connect");
    }
    return JS_UNDEFINED;
}

static void read_alloc(uv_handle_t *handle, size_t suggested, uv_buf_t *buf) {
    Tcp *s = handle->data;
    size_t n = suggested > 65536 ? 65536 : suggested;
    if (s->read_size && n > s->read_size) n = s->read_size;
    buf->base = malloc(n);
    buf->len = buf->base ? n : 0;
}

static void net_free_buf(JSRuntime *rt, void *opaque, void *ptr) {
    (void)rt;
    (void)opaque;
    free(ptr);
}

static void on_read(uv_stream_t *stream, ssize_t n, const uv_buf_t *buf) {
    Tcp *s = stream->data;
    if (n != 0) {
        uv_read_stop(stream);
        s->read_queued = 1;
    }
    if (n == UV_EOF) {
        free(buf->base);
        event(s, "end", JS_UNDEFINED, JS_UNDEFINED, JS_UNDEFINED);
    } else if (n < 0) {
        free(buf->base);
        tcp_error(s, (int)n, "read");
    } else if (n > 0) {
        char *p = buf->base;
        if ((size_t)n < buf->len / 2) {
            char *shrunk = realloc(p, (size_t)n);
            if (shrunk) p = shrunk;
        }
        JSValue bytes = JS_NewArrayBuffer(s->ctx, (uint8_t *)p, (size_t)n, net_free_buf, NULL, 0);
        if (JS_IsException(bytes)) {
            free(p);
            bytes = JS_GetException(s->ctx);
        }
        event(s, JS_IsError(s->ctx, bytes) ? "error" : "data", bytes, JS_UNDEFINED, JS_UNDEFINED);
    } else {
        free(buf->base);
    }
}

/* The HTTP agent can ask about an idle socket between two callbacks of
 * the same uv_run. Include data that libuv already removed from the kernel
 * but that the host has not yet dispatched. A zero-timeout poll also sees
 * FIN and errors, which checking a byte count alone would miss. IPC only
 * needs the host queue: bytes still in the kernel move with the descriptor. */
static JSValue tcp_pending(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "Socket ID required");
    uint32_t id;
    if (JS_ToUint32(ctx, &id, argv[0]) < 0) return JS_EXCEPTION;
    Tcp *s = find_socket(ctx, id);
    if (!s || s->closing || uv_is_closing((uv_handle_t *)&s->tcp)) return JS_FALSE;
    if (argc > 1) {
        if (!JS_IsBool(argv[1])) return JS_ThrowTypeError(ctx, "Read acknowledgement must be boolean");
        if (JS_ToBool(ctx, argv[1])) s->read_queued = 0;
        return JS_NewBool(ctx, s->read_queued);
    }
    if (s->read_queued) return JS_TRUE;
    uv_os_fd_t fd;
    if (uv_fileno((uv_handle_t *)&s->tcp, &fd) < 0) return JS_FALSE;
    struct pollfd pfd = { .fd = fd, .events = POLLIN };
    int rc;
    do {
        rc = poll(&pfd, 1, 0);
    } while (rc < 0 && errno == EINTR);
    return JS_NewBool(ctx, rc > 0 && (pfd.revents & (POLLIN | POLLHUP | POLLERR)));
}

static JSValue tcp_read(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "Socket ID required");
    Tcp *s = get_socket(ctx, argv[0]);
    if (!s) return JS_EXCEPTION;
    s->read_size = 0;
    if (argc > 1 && JS_IsNull(argv[1])) {
        int rc = uv_read_stop((uv_stream_t *)&s->tcp);
        return rc < 0 ? fail_uv(ctx, rc, "read") : JS_UNDEFINED;
    }
    if (argc > 1 && JS_ToUint32(ctx, &s->read_size, argv[1]) < 0) return JS_EXCEPTION;
    int rc = uv_read_start((uv_stream_t *)&s->tcp, read_alloc, on_read);
    if (rc < 0 && rc != UV_EALREADY) return fail_uv(ctx, rc, "read");
    return JS_UNDEFINED;
}

/* libuv 1.48 exposes keepalive and initial delay. The per-socket probe
 * interval/count and traffic class use the OS descriptor owned by libuv. */
static int configure_keepalive(Tcp *s, int enabled, int delay, int interval, int count) {
    uv_os_fd_t fd;
    int rc = uv_fileno((uv_handle_t *)&s->tcp, &fd);
    if (!enabled || rc == UV_EBADF)
        return uv_tcp_keepalive(&s->tcp, enabled, (unsigned)delay);
    if (rc < 0) return rc;
    /* Like uv_tcp_keepalive_ex, set SO_KEEPALIVE before validating the
     * probe options. In particular zero does not mean a one-second idle. */
    if (delay == 0 || interval == 0 || count == 0) {
        if (setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &enabled, sizeof(enabled)) < 0)
            return uv_translate_sys_error(errno);
        return UV_EINVAL;
    }
    rc = uv_tcp_keepalive(&s->tcp, enabled, (unsigned)delay);
    if (rc) return rc;
#if defined(TCP_KEEPINTVL) && defined(TCP_KEEPCNT)
    if (setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &interval, sizeof(interval)) < 0)
        return uv_translate_sys_error(errno);
    if (setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &count, sizeof(count)) < 0)
        return uv_translate_sys_error(errno);
    return 0;
#else
    return UV_ENOTSUP;
#endif
}

static int traffic_class(Tcp *s, int write, int *value) {
    uv_os_fd_t fd;
    struct sockaddr_storage address;
    int len = sizeof(address);
    int rc = uv_fileno((uv_handle_t *)&s->tcp, &fd);
    if (rc < 0) return rc;
    rc = uv_tcp_getsockname(&s->tcp, (struct sockaddr *)&address, &len);
    if (rc < 0) return rc;
    int ipv6 = address.ss_family == AF_INET6;
    int level = ipv6 ? IPPROTO_IPV6 : IPPROTO_IP;
    int option = ipv6 ? IPV6_TCLASS : IP_TOS;
    socklen_t size = sizeof(*value);
    rc = write ? setsockopt(fd, level, option, value, size) : getsockopt(fd, level, option, value, &size);
    return rc < 0 ? uv_translate_sys_error(errno) : 0;
}

static JSValue tcp_configure(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 3) return JS_ThrowTypeError(ctx, "Incomplete socket options");
    Tcp *s = get_socket(ctx, argv[0]);
    if (!s) return JS_EXCEPTION;
    int32_t delay = 0, interval = 0, count = 0;
    if (argc > 3 && JS_ToInt32(ctx, &delay, argv[3]) < 0) return JS_EXCEPTION;
    if (argc > 4 && JS_ToInt32(ctx, &interval, argv[4]) < 0) return JS_EXCEPTION;
    if (argc > 5 && JS_ToInt32(ctx, &count, argv[5]) < 0) return JS_EXCEPTION;
    int enabled = JS_ToBool(ctx, argv[2]);
    const char *op = JS_ToCString(ctx, argv[1]);
    if (!op) return JS_EXCEPTION;
    int rc = 0;
    if (!strcmp(op, "ref")) {
        if (enabled) uv_ref((uv_handle_t *)&s->tcp);
        else uv_unref((uv_handle_t *)&s->tcp);
    } else if (!strcmp(op, "noDelay")) rc = uv_tcp_nodelay(&s->tcp, enabled);
    else if (!strcmp(op, "keepAlive")) rc = configure_keepalive(s, enabled, delay, interval, count);
    else if (!strcmp(op, "writeQueueSize")) {
        JS_FreeCString(ctx, op);
        return JS_NewInt64(ctx, (int64_t)uv_stream_get_write_queue_size((uv_stream_t *)&s->tcp));
    }
    else if (!strcmp(op, "tos")) {
        int value = delay;
        JS_FreeCString(ctx, op);
        rc = traffic_class(s, enabled, &value);
        return JS_NewInt32(ctx, rc || enabled ? rc : value);
    }
    else rc = UV_EINVAL;
    JS_FreeCString(ctx, op);
    return JS_NewInt32(ctx, rc);
}

typedef struct {
    union { uv_write_t write; uv_shutdown_t shutdown; } req;
    Tcp *socket;
    JSValue callback;
    uv_buf_t buf;
} Transfer;

static void transfer_done(Transfer *t, int rc, const char *op) {
    JSContext *ctx = t->socket->ctx;
    if (op && !JS_IsUndefined(t->socket->callback)) {
        JSValue err = rc < 0 ? nm_error(ctx, rc, op, NULL) : JS_NULL;
        nm_enqueue(ctx, t->callback, 1, &err);
        JS_FreeValue(ctx, err);
    }
    JS_FreeValue(ctx, t->callback);
    free(t->buf.base);
    free(t);
}

static void on_write(uv_write_t *req, int rc) {
    transfer_done(req->data, rc, "write");
}

static void on_shutdown(uv_shutdown_t *req, int rc) {
    transfer_done(req->data, rc, "shutdown");
}

static JSValue tcp_write(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 3 || !JS_IsFunction(ctx, argv[2])) return JS_ThrowTypeError(ctx, "Write callback required");
    Tcp *s = get_socket(ctx, argv[0]);
    if (!s) return JS_EXCEPTION;
    size_t offset, length, size;
    JSValue ab = JS_GetTypedArrayBuffer(ctx, argv[1], &offset, &length, NULL);
    if (JS_IsException(ab)) return JS_EXCEPTION;
    uint8_t *base = JS_GetArrayBuffer(ctx, &size, ab);
    if (!base || offset > size || length > size - offset || length > INT_MAX) {
        JS_FreeValue(ctx, ab);
        if (base) JS_ThrowRangeError(ctx, "Invalid TCP byte range");
        return JS_EXCEPTION;
    }
    /* Hold the view while trying a synchronous send. libuv leaves queued
       writes in order by returning EAGAIN if the stream is already busy. */
    uv_buf_t bytes = uv_buf_init((char *)base + offset, (unsigned int)length);
    int written = length ? uv_try_write((uv_stream_t *)&s->tcp, &bytes, 1) : 0;
    if (written == UV_EAGAIN || written == UV_ENOSYS) written = 0;
    if (written < 0 || (size_t)written > length) {
        JS_FreeValue(ctx, ab);
        return fail_uv(ctx, written < 0 ? written : UV_EIO, "write");
    }
    if ((size_t)written == length) {
        JS_FreeValue(ctx, ab);
        return JS_TRUE;
    }
    /* The guest may mutate or detach the view after we return. Copy just
       the unsent suffix so the prefix is never transmitted a second time. */
    offset += (size_t)written;
    length -= (size_t)written;
    Transfer *t = calloc(1, sizeof(*t));
    if (!t || !(t->buf.base = malloc(length))) {
        free(t);
        JS_FreeValue(ctx, ab);
        return JS_ThrowOutOfMemory(ctx);
    }
    t->buf.len = length;
    memcpy(t->buf.base, base + offset, length);
    JS_FreeValue(ctx, ab);
    t->socket = s;
    t->callback = JS_DupValue(ctx, argv[2]);
    t->req.write.data = t;
    int rc = uv_write(&t->req.write, (uv_stream_t *)&s->tcp, &t->buf, 1, on_write);
    if (rc < 0) {
        transfer_done(t, rc, NULL);
        return fail_uv(ctx, rc, "write");
    }
    return JS_UNDEFINED;
}

static JSValue tcp_shutdown(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2 || !JS_IsFunction(ctx, argv[1])) return JS_ThrowTypeError(ctx, "Shutdown callback required");
    Tcp *s = get_socket(ctx, argv[0]);
    if (!s) return JS_EXCEPTION;
    Transfer *t = calloc(1, sizeof(*t));
    if (!t) return JS_ThrowOutOfMemory(ctx);
    t->socket = s;
    t->callback = JS_DupValue(ctx, argv[1]);
    t->req.shutdown.data = t;
    int rc = uv_shutdown(&t->req.shutdown, (uv_stream_t *)&s->tcp, on_shutdown);
    if (rc < 0) {
        transfer_done(t, rc, NULL);
        return fail_uv(ctx, rc, "shutdown");
    }
    return JS_UNDEFINED;
}

typedef struct Lookup Lookup;
struct Lookup {
    union { uv_getaddrinfo_t address; uv_getnameinfo_t name; } req;
    JSContext *ctx;
    JSValue callback;
    Lookup *prev, *next;
};
static _Thread_local Lookup *lookups;

static Lookup *new_lookup(JSContext *ctx, JSValueConst callback) {
    Lookup *q = calloc(1, sizeof(*q));
    if (!q) return NULL;
    q->ctx = ctx;
    q->callback = JS_DupValue(ctx, callback);
    q->next = lookups;
    if (lookups) lookups->prev = q;
    lookups = q;
    return q;
}

static void release_lookup(Lookup *q) {
    if (q->prev) q->prev->next = q->next;
    else lookups = q->next;
    if (q->next) q->next->prev = q->prev;
    JS_FreeValue(q->ctx, q->callback);
    free(q);
}

static void on_address(uv_getaddrinfo_t *req, int status, struct addrinfo *result) {
    Lookup *q = req->data;
    JSContext *ctx = q->ctx;
    if (!JS_IsUndefined(q->callback)) {
        JSValue list = JS_NewArray(ctx);
        uint32_t count = 0;
        if (status == 0) {
            for (struct addrinfo *it = result; it; it = it->ai_next) {
                if (it->ai_family != AF_INET && it->ai_family != AF_INET6) continue;
                JS_SetPropertyUint32(ctx, list, count++, nm_net_address(ctx, it->ai_addr, 0));
            }
            if (!count) status = UV_EAI_NONAME;
        }
        JSValue args[] = { status < 0 ? nm_error(ctx, status, "getaddrinfo", NULL) : JS_NULL, list };
        nm_enqueue(ctx, q->callback, 2, args);
        JS_FreeValue(ctx, args[0]);
        JS_FreeValue(ctx, list);
    }
    if (result) uv_freeaddrinfo(result);
    release_lookup(q);
}

static JSValue lookup(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 4 || !JS_IsFunction(ctx, argv[3])) return JS_ThrowTypeError(ctx, "Lookup callback required");
    int32_t family, flags;
    if (JS_ToInt32(ctx, &family, argv[1]) < 0 || JS_ToInt32(ctx, &flags, argv[2]) < 0)
        return JS_EXCEPTION;
    struct addrinfo hints = {0};
    hints.ai_family = family == 4 ? AF_INET : family == 6 ? AF_INET6 : AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    hints.ai_flags = flags;
    size_t length;
    const char *host = JS_ToCStringLen(ctx, &length, argv[0]);
    if (!host) return JS_EXCEPTION;
    if (memchr(host, 0, length)) {
        JS_FreeCString(ctx, host);
        return JS_ThrowTypeError(ctx, "Host contains a null byte");
    }
    Lookup *q = new_lookup(ctx, argv[3]);
    if (!q) {
        JS_FreeCString(ctx, host);
        return JS_ThrowOutOfMemory(ctx);
    }
    q->req.address.data = q;
    int rc = uv_getaddrinfo(nm_loop(ctx), &q->req.address, on_address, host, NULL, &hints);
    JS_FreeCString(ctx, host);
    if (rc < 0) {
        release_lookup(q);
        return fail_uv(ctx, rc, "getaddrinfo");
    }
    return JS_UNDEFINED;
}

static void on_name(uv_getnameinfo_t *req, int status, const char *host, const char *service) {
    Lookup *q = req->data;
    JSContext *ctx = q->ctx;
    if (!JS_IsUndefined(q->callback)) {
        JSValue args[] = {
            status < 0 ? nm_error(ctx, status, "getnameinfo", NULL) : JS_NULL,
            status < 0 || !host ? JS_UNDEFINED : JS_NewString(ctx, host),
            status < 0 || !service ? JS_UNDEFINED : JS_NewString(ctx, service)
        };
        nm_enqueue(ctx, q->callback, 3, args);
        for (int i = 0; i < 3; i++) JS_FreeValue(ctx, args[i]);
    }
    release_lookup(q);
}

static JSValue lookup_service(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 3 || !JS_IsFunction(ctx, argv[2])) return JS_ThrowTypeError(ctx, "Lookup callback required");
    struct sockaddr_storage addr;
    if (nm_net_parse_address(ctx, argv[0], argv[1], &addr, 0) < 0) return JS_EXCEPTION;
    Lookup *q = new_lookup(ctx, argv[2]);
    if (!q) return JS_ThrowOutOfMemory(ctx);
    q->req.name.data = q;
    int rc = uv_getnameinfo(nm_loop(ctx), &q->req.name, on_name, (struct sockaddr *)&addr, NI_NAMEREQD);
    if (rc < 0) {
        release_lookup(q);
        return fail_uv(ctx, rc, "getnameinfo");
    }
    return JS_UNDEFINED;
}

int nm_install_net(JSContext *ctx, JSValueConst host) {
    const struct { const char *name; JSCFunction *func; int argc; } methods[] = {
        {"tcpOpen", tcp_open, 1}, {"tcpAttach", tcp_attach, 2},
        {"tcpReserve", tcp_reserve, 3},
        {"tcpListen", tcp_listen, 5}, {"tcpBindLocal", tcp_bind_local, 4},
        {"tcpConnect", tcp_connect, 3},
        {"tcpRead", tcp_read, 2}, {"tcpPending", tcp_pending, 2}, {"tcpWrite", tcp_write, 3},
        {"tcpShutdown", tcp_shutdown, 2}, {"tcpClose", tcp_close, 2},
        {"tcpConfigure", tcp_configure, 6},
        {"ipInfo", ip_info, 1}, {"lookup", lookup, 4}, {"lookupService", lookup_service, 3}
    };
    for (size_t i = 0; i < sizeof(methods) / sizeof(*methods); i++)
        if (nm_bind(ctx, host, methods[i].name, methods[i].func, methods[i].argc) < 0) return -1;
    if (JS_SetPropertyStr(ctx, host, "AF_INET", JS_NewInt32(ctx, AF_INET)) < 0 ||
        JS_SetPropertyStr(ctx, host, "AF_INET6", JS_NewInt32(ctx, AF_INET6)) < 0) return -1;
    JSValue flags = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, flags, "ADDRCONFIG", JS_NewInt32(ctx, AI_ADDRCONFIG));
    JS_SetPropertyStr(ctx, flags, "V4MAPPED", JS_NewInt32(ctx, AI_V4MAPPED));
    JS_SetPropertyStr(ctx, flags, "ALL", JS_NewInt32(ctx, AI_ALL));
    return JS_SetPropertyStr(ctx, host, "dnsFlags", flags) < 0 ? -1 : 0;
}

void nm_shutdown_net(JSContext *ctx) {
    for (Tcp *s = sockets; s; s = s->next) {
        if (s->ctx != ctx) continue;
        JS_FreeValue(ctx, s->callback);
        s->callback = JS_UNDEFINED;
        s->closing = 1;
        finish_close(s);
    }
    for (Lookup *q = lookups; q; q = q->next) {
        if (q->ctx != ctx) continue;
        JS_FreeValue(ctx, q->callback);
        q->callback = JS_UNDEFINED;
        uv_cancel((uv_req_t *)&q->req);
    }
}
