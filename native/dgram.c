/* A UDP datagram retains its boundaries, including a zero-length payload.
 * libuv callbacks only enqueue the corresponding application event. */
#include "net.h"
#include <stdlib.h>
#include <string.h>

typedef struct Datagram Datagram;
struct Datagram {
    uv_udp_t udp;
    JSContext *ctx;
    JSValue callback;
    uint32_t id;
    int bound;
    Datagram *next, *prev;
};

typedef struct {
    uv_udp_send_t send;
    Datagram *socket;
    uv_buf_t buf;
    JSValue callback;
} Packet;

static _Thread_local Datagram *sockets;
static _Thread_local uint32_t sequence;

static Datagram *find_udp(JSContext *ctx, uint32_t id) {
    for (Datagram *s = sockets; s; s = s->next)
        if (s->ctx == ctx && id == s->id) return s;
    return NULL;
}

static Datagram *get_udp(JSContext *ctx, JSValueConst value) {
    uint32_t id;
    if (JS_ToUint32(ctx, &id, value) < 0) return NULL;
    Datagram *s = find_udp(ctx, id);
    if (!s || uv_is_closing((uv_handle_t *)&s->udp)) {
        JS_Throw(ctx, nm_error(ctx, UV_EBADF, "udp", NULL));
        return NULL;
    }
    return s;
}

static void event(Datagram *s, const char *kind, JSValue value, JSValue peer) {
    JSContext *ctx = s->ctx;
    if (!JS_IsUndefined(s->callback)) {
        JSValue argv[] = { JS_NewString(ctx, kind), value, peer };
        nm_enqueue(ctx, s->callback, 3, argv);
        JS_FreeValue(ctx, argv[0]);
    }
    JS_FreeValue(ctx, value);
    JS_FreeValue(ctx, peer);
}

static void closed(uv_handle_t *handle) {
    Datagram *s = handle->data;
    if (s->next) s->next->prev = s->prev;
    if (s->prev) s->prev->next = s->next;
    else sockets = s->next;
    event(s, "close", JS_UNDEFINED, JS_UNDEFINED);
    JS_FreeValue(s->ctx, s->callback);
    free(s);
}

static JSValue udp_open(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1 || !JS_IsFunction(ctx, argv[0])) return JS_ThrowTypeError(ctx, "UDP callback required");
    Datagram *s = calloc(1, sizeof(*s));
    if (!s) return JS_ThrowOutOfMemory(ctx);
    int rc = uv_udp_init(nm_loop(ctx), &s->udp);
    if (rc < 0) {
        free(s);
        return JS_Throw(ctx, nm_error(ctx, rc, "udp", NULL));
    }
    s->ctx = ctx;
    s->callback = JS_DupValue(ctx, argv[0]);
    s->udp.data = s;
    do { s->id = ++sequence; } while (!s->id || find_udp(ctx, s->id));
    s->next = sockets;
    if (sockets) sockets->prev = s;
    sockets = s;
    return JS_NewUint32(ctx, s->id);
}

static JSValue udp_close(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "UDP handle required");
    Datagram *s = get_udp(ctx, argv[0]);
    if (!s) return JS_EXCEPTION;
    uv_close((uv_handle_t *)&s->udp, closed);
    return JS_UNDEFINED;
}

static void allocate(uv_handle_t *handle, size_t suggested, uv_buf_t *buf) {
    buf->base = malloc(65536);
    buf->len = buf->base ? 65536 : 0;
}

static void received(uv_udp_t *udp, ssize_t count, const uv_buf_t *buf,
                     const struct sockaddr *peer, unsigned flags) {
    Datagram *s = udp->data;
    JSContext *ctx = s->ctx;
    if (count < 0 || (flags & UV_UDP_PARTIAL)) {
        event(s, "error", nm_error(ctx, count < 0 ? (int)count : UV_EMSGSIZE, "recvmsg", NULL), JS_UNDEFINED);
    } else if (peer) {
        JSValue data = JS_NewArrayBufferCopy(ctx, (const uint8_t *)buf->base, (size_t)count);
        if (JS_IsException(data)) event(s, "error", JS_GetException(ctx), JS_UNDEFINED);
        else event(s, "message", data, nm_net_address(ctx, peer, 1));
    }
    free(buf->base);
}

static JSValue endpoint(Datagram *s, int peer) {
    struct sockaddr_storage addr;
    struct sockaddr *sa = (struct sockaddr *)&addr;
    int size = sizeof(addr);
    int rc = peer ? uv_udp_getpeername(&s->udp, sa, &size) : uv_udp_getsockname(&s->udp, sa, &size);
    if (rc < 0) return JS_Throw(s->ctx, nm_error(s->ctx, rc, peer ? "getpeername" : "getsockname", NULL));
    return nm_net_address(s->ctx, sa, 1);
}

static JSValue udp_address(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "UDP address required");
    Datagram *s = get_udp(ctx, argv[0]);
    return s ? endpoint(s, JS_ToBool(ctx, argv[1])) : JS_EXCEPTION;
}

static JSValue udp_bind(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 5) return JS_ThrowTypeError(ctx, "Incomplete UDP bind");
    Datagram *s = get_udp(ctx, argv[0]);
    struct sockaddr_storage addr;
    if (!s || nm_net_parse_address(ctx, argv[1], argv[2], &addr, 1) < 0) return JS_EXCEPTION;
    unsigned flags = JS_ToBool(ctx, argv[3]) ? UV_UDP_REUSEADDR : 0;
    if (JS_ToBool(ctx, argv[4])) flags |= UV_UDP_IPV6ONLY;
    int rc = uv_udp_bind(&s->udp, (struct sockaddr *)&addr, flags);
    if (rc < 0) return JS_Throw(ctx, nm_error(ctx, rc, "bind", NULL));
    s->bound = 1;
    return JS_UNDEFINED;
}

static JSValue udp_connect(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "UDP handle required");
    Datagram *s = get_udp(ctx, argv[0]);
    if (!s) return JS_EXCEPTION;
    struct sockaddr_storage addr;
    struct sockaddr *sa = NULL;
    if (argc >= 3) {
        if (nm_net_parse_address(ctx, argv[1], argv[2], &addr, 0) < 0) return JS_EXCEPTION;
        sa = (struct sockaddr *)&addr;
    }
    int rc = uv_udp_connect(&s->udp, sa);
    if (rc < 0) return JS_Throw(ctx, nm_error(ctx, rc, "connect", NULL));
    return sa ? endpoint(s, 1) : JS_UNDEFINED;
}

static void release_packet(Packet *packet) {
    JS_FreeValue(packet->socket->ctx, packet->callback);
    free(packet->buf.base);
    free(packet);
}

static void sent(uv_udp_send_t *req, int status) {
    Packet *packet = req->data;
    Datagram *s = packet->socket;
    if (!JS_IsUndefined(s->callback)) {
        JSValue args[] = {
            status < 0 ? nm_error(s->ctx, status, "send", NULL) : JS_NULL,
            JS_NewInt64(s->ctx, status < 0 ? 0 : (int64_t)packet->buf.len),
        };
        nm_enqueue(s->ctx, packet->callback, 2, args);
        JS_FreeValue(s->ctx, args[0]);
        JS_FreeValue(s->ctx, args[1]);
    }
    release_packet(packet);
}

static JSValue udp_send(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 5 || !JS_IsFunction(ctx, argv[4])) return JS_ThrowTypeError(ctx, "Incomplete UDP send");
    Datagram *s = get_udp(ctx, argv[0]);
    if (!s) return JS_EXCEPTION;
    struct sockaddr_storage addr;
    struct sockaddr *sa = NULL;
    if (!JS_IsNull(argv[2])) {
        if (nm_net_parse_address(ctx, argv[2], argv[3], &addr, 0) < 0) return JS_EXCEPTION;
        sa = (struct sockaddr *)&addr;
    }
    size_t offset, length, size;
    JSValue ab = JS_GetTypedArrayBuffer(ctx, argv[1], &offset, &length, NULL);
    if (JS_IsException(ab)) return JS_EXCEPTION;
    uint8_t *base = JS_GetArrayBuffer(ctx, &size, ab);
    if (!base || offset > size || length > size - offset || length > 65535) {
        JS_FreeValue(ctx, ab);
        if (base) JS_Throw(ctx, nm_error(ctx, UV_EMSGSIZE, "send", NULL));
        return JS_EXCEPTION;
    }
    /* libuv can usually send a local datagram before returning. The buffer
       stays rooted for the call; only queued sends need a private copy. A
       numeric zero is a completed empty datagram, not an outstanding send. */
    uv_buf_t bytes = uv_buf_init((char *)base + offset, (unsigned int)length);
    int immediate = uv_udp_try_send(&s->udp, &bytes, 1, sa);
    if (immediate != UV_EAGAIN && immediate != UV_ENOSYS) {
        JS_FreeValue(ctx, ab);
        if (immediate < 0) return JS_Throw(ctx, nm_error(ctx, immediate, "send", NULL));
        if ((size_t)immediate != length) return JS_Throw(ctx, nm_error(ctx, UV_EIO, "send", NULL));
        return JS_NewInt32(ctx, immediate);
    }
    Packet *packet = calloc(1, sizeof(*packet));
    if (!packet || !(packet->buf.base = malloc(length ? length : 1))) {
        JS_FreeValue(ctx, ab);
        free(packet);
        return JS_ThrowOutOfMemory(ctx);
    }
    packet->buf.len = length;
    memcpy(packet->buf.base, base + offset, length);
    JS_FreeValue(ctx, ab);
    packet->socket = s;
    packet->callback = JS_DupValue(ctx, argv[4]);
    packet->send.data = packet;
    int rc = uv_udp_send(&packet->send, &s->udp, &packet->buf, 1, sa, sent);
    if (rc < 0) {
        release_packet(packet);
        return JS_Throw(ctx, nm_error(ctx, rc, "send", NULL));
    }
    return JS_UNDEFINED;
}

static JSValue udp_setting(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 3) return JS_ThrowTypeError(ctx, "UDP setting required");
    Datagram *s = get_udp(ctx, argv[0]);
    if (!s) return JS_EXCEPTION;
    int32_t value;
    if (JS_ToInt32(ctx, &value, argv[2]) < 0) return JS_EXCEPTION;
    const char *key = JS_ToCString(ctx, argv[1]);
    if (!key) return JS_EXCEPTION;
    int rc = 0;
    uv_handle_t *handle = (uv_handle_t *)&s->udp;
    if (!strcmp(key, "ref")) {
        if (value) uv_ref(handle);
        else uv_unref(handle);
    } else if (!strcmp(key, "fd")) {
        uv_os_fd_t fd;
        rc = uv_fileno(handle, &fd);
        value = rc < 0 ? rc : (int32_t)fd;
        rc = 0;
    } else if (!strcmp(key, "receiving")) {
        /* recv_start on an unbound libuv handle would bind all interfaces.
           Only enable it after a successful, checked loopback bind. */
        if (!value) rc = uv_udp_recv_stop(&s->udp);
        else if (!s->bound) rc = UV_EBADF;
        else rc = uv_udp_recv_start(&s->udp, allocate, received);
        if (rc == UV_EALREADY) rc = 0;
    } else if (!strcmp(key, "recv")) rc = value < 0 ? UV_EINVAL : uv_recv_buffer_size(handle, &value);
    else if (!strcmp(key, "send")) rc = value < 0 ? UV_EINVAL : uv_send_buffer_size(handle, &value);
    else if (!strcmp(key, "ttl")) rc = uv_udp_set_ttl(&s->udp, value);
    else if (!strcmp(key, "count")) value = (int32_t)uv_udp_get_send_queue_count(&s->udp);
    else if (!strcmp(key, "size")) value = (int32_t)uv_udp_get_send_queue_size(&s->udp);
    else rc = UV_EINVAL;
    JS_FreeCString(ctx, key);
    if (rc < 0) return JS_Throw(ctx, nm_error(ctx, rc, "setsockopt", NULL));
    return JS_NewInt32(ctx, value);
}

int nm_install_dgram(JSContext *ctx, JSValueConst host) {
    const struct { const char *name; JSCFunction *func; int argc; } methods[] = {
        {"udpOpen", udp_open, 1}, {"udpBind", udp_bind, 5}, {"udpAddress", udp_address, 2},
        {"udpConnect", udp_connect, 3}, {"udpSend", udp_send, 5},
        {"udpSetting", udp_setting, 3}, {"udpClose", udp_close, 1}
    };
    for (size_t i = 0; i < sizeof(methods) / sizeof(*methods); i++)
        if (nm_bind(ctx, host, methods[i].name, methods[i].func, methods[i].argc) < 0) return -1;
    return 0;
}

void nm_shutdown_dgram(JSContext *ctx) {
    for (Datagram *s = sockets; s; s = s->next) {
        if (s->ctx != ctx) continue;
        JS_FreeValue(ctx, s->callback);
        s->callback = JS_UNDEFINED;
        if (!uv_is_closing((uv_handle_t *)&s->udp)) uv_close((uv_handle_t *)&s->udp, closed);
    }
}
