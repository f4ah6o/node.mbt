// nghttp2 owns HPACK and the HTTP/2 wire protocol. A step synchronously returns
// frame bytes and events to the JS thread. Neither nghttp2 callbacks nor the
// data providers invoke guest functions, even when the peer changes a window.
#include "host.h"
#include <nghttp2/nghttp2.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct Upload {
    struct Upload *next;
    int32_t id;
    uint8_t *bytes;
    size_t length, offset;
    int pending, deferred, final, retired;
} Upload;

typedef struct {
    JSContext *ctx;
    nghttp2_session *session;
    Upload *uploads;
    JSValue events, fields;
    uint32_t nevents, nfields, max_header_pairs, local_header_limit, padding_strategy;
    uint64_t bytes_in, bytes_out, frames_in, frames_out;
    uint64_t available, queued;
    size_t header_bytes;
    int busy, server;
} Session;

static JSClassID session_id;
static uv_once_t initialized = UV_ONCE_INIT;

static void init_class_id(void) { JS_NewClassID(&session_id); }

static void collect_uploads(Session *s, int all) {
    for (Upload **p = &s->uploads; *p;) {
        Upload *u = *p;
        if (all || u->retired) {
            *p = u->next;
            free(u->bytes);
            free(u);
        } else {
            p = &u->next;
        }
    }
}

static Upload *upload_for(Session *s, int32_t stream_id) {
    for (Upload *u = s->uploads; u; u = u->next)
        if (u->id == stream_id && !u->retired) return u;
    return NULL;
}

static void release(JSRuntime *rt, Session *s) {
    if (!s) return;
    if (s->session) nghttp2_session_del(s->session);
    collect_uploads(s, 1);
    JS_FreeValueRT(rt, s->events);
    JS_FreeValueRT(rt, s->fields);
    free(s);
}

static void finalize(JSRuntime *rt, JSValue obj) {
    release(rt, JS_GetOpaque(obj, session_id));
}

static void mark(JSRuntime *rt, JSValueConst obj, JS_MarkFunc *visit) {
    Session *s = JS_GetOpaque(obj, session_id);
    if (!s) return;
    JS_MarkValue(rt, s->events, visit);
    JS_MarkValue(rt, s->fields, visit);
}

// Use own data properties. A guest-defined Array.prototype setter must not be
// able to re-enter a session from inside a library callback.
static int put(JSContext *ctx, JSValueConst array, uint32_t i, JSValue val) {
    if (JS_IsException(val)) return -1;
    return JS_DefinePropertyValueUint32(ctx, array, i, val, JS_PROP_C_W_E);
}

static int event(Session *s, const char *name, int32_t id, uint32_t flags,
                 JSValue payload) {
    JSContext *ctx = s->ctx;
    JSValue row = JS_NewArray(ctx);
    if (JS_IsException(row) ||
        put(ctx, row, 0, JS_NewString(ctx, name)) < 0 ||
        put(ctx, row, 1, JS_NewInt32(ctx, id)) < 0 ||
        put(ctx, row, 2, JS_NewUint32(ctx, flags)) < 0) {
        JS_FreeValue(ctx, payload);
        JS_FreeValue(ctx, row);
        return NGHTTP2_ERR_CALLBACK_FAILURE;
    }
    if (put(ctx, row, 3, payload) < 0) {
        JS_FreeValue(ctx, row);
        return NGHTTP2_ERR_CALLBACK_FAILURE;
    }
    return put(ctx, s->events, s->nevents++, row) < 0 ?
        NGHTTP2_ERR_CALLBACK_FAILURE : 0;
}

static int begin_headers(nghttp2_session *session, const nghttp2_frame *frame, void *ptr) {
    Session *s = ptr;
    JS_FreeValue(s->ctx, s->fields);
    s->fields = JS_NewArray(s->ctx);
    s->nfields = 0;
    s->header_bytes = 0;
    return JS_IsException(s->fields) ? NGHTTP2_ERR_CALLBACK_FAILURE : 0;
}

// MoonBit accounts for application data and fields across calls. Within one
// receive operation frames can be interleaved, and none of their events can
// be delivered to a JS listener until nghttp2 returns.
static void reserve(Session *s, size_t amount) {
    s->available = amount < s->available ? s->available - amount : 0;
}

static int header(nghttp2_session *session, const nghttp2_frame *frame,
                  const uint8_t *name, size_t namelen,
                  const uint8_t *value, size_t valuelen, uint8_t flags, void *ptr) {
    Session *s = ptr;
    JSContext *ctx = s->ctx;
    // Account for the per-field overhead defined in RFC 9113 section 6.5.2.
    const size_t limit = nghttp2_session_get_local_settings(session, NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE);
    int32_t id = frame->hd.type == NGHTTP2_PUSH_PROMISE ?
        frame->push_promise.promised_stream_id : frame->hd.stream_id;
    // A response must still be deliverable while this client's request
    // body is held by the peer's flow-control window. Peer-created streams
    // (including pushed responses) retain the outbound memory charge.
    uint64_t queued = !s->server && (id & 1) ? 0 : s->queued;
    s->header_bytes += namelen + valuelen + 32;
    if (s->nfields / 3 >= s->max_header_pairs ||
        s->header_bytes > limit || s->header_bytes > s->local_header_limit ||
        queued > s->available || s->header_bytes > s->available - queued ||
        s->header_bytes > 1024 * 1024) {
        nghttp2_submit_rst_stream(session, NGHTTP2_FLAG_NONE, id, NGHTTP2_ENHANCE_YOUR_CALM);
        return NGHTTP2_ERR_TEMPORAL_CALLBACK_FAILURE;
    }
    if (put(ctx, s->fields, s->nfields++, JS_NewStringLen(ctx, (const char *)name, namelen)) < 0 ||
        put(ctx, s->fields, s->nfields++, JS_NewArrayBufferCopy(ctx, value, valuelen)) < 0 ||
        put(ctx, s->fields, s->nfields++, JS_NewBool(ctx, flags & NGHTTP2_NV_FLAG_NO_INDEX)) < 0)
        return NGHTTP2_ERR_CALLBACK_FAILURE;
    return 0;
}

static int invalid_frame(nghttp2_session *session, const nghttp2_frame *frame,
                         int reason, void *ptr) {
    // Match Node's OnInvalidFrame classification by nghttp2 error code.
    // A malformed connection-level frame can carry a nonzero stream ID;
    // ordinary per-stream header/messaging errors must not kill the session.
    Session *s = ptr;
    if (!nghttp2_is_fatal(reason) && reason != NGHTTP2_ERR_STREAM_CLOSED &&
        reason != NGHTTP2_ERR_FLOW_CONTROL && reason != NGHTTP2_ERR_PROTO)
        return 0;
    return event(s, "sessionError", 0, (uint32_t)reason,
                 JS_NewString(s->ctx, nghttp2_strerror(reason)));
}

static int received(nghttp2_session *session, const nghttp2_frame *frame, void *ptr) {
    Session *s = ptr;
    s->frames_in++;
    JSContext *ctx = s->ctx;
    int32_t id = frame->hd.stream_id;
    uint8_t flags = frame->hd.flags;
    switch (frame->hd.type) {
    case NGHTTP2_RST_STREAM:
        // A received reset and an ordinary END_STREAM may both close
        // with NO_ERROR, but only the reset cancels outstanding writes.
        return event(s, "reset", id, frame->rst_stream.error_code, JS_UNDEFINED);
    case NGHTTP2_HEADERS:
    case NGHTTP2_PUSH_PROMISE: {
        reserve(s, s->header_bytes);
        JSValue fields = s->fields;
        s->fields = JS_UNDEFINED;
        if (frame->hd.type == NGHTTP2_PUSH_PROMISE)
            return event(s, "promise", frame->push_promise.promised_stream_id, id, fields);
        return event(s, "headers", id, flags, fields);
    }
    case NGHTTP2_DATA:
        if (flags & NGHTTP2_FLAG_END_STREAM)
            return event(s, "end", id, flags, JS_UNDEFINED);
        break;
    case NGHTTP2_SETTINGS: {
        JSValue pairs = JS_NewArray(ctx);
        if (JS_IsException(pairs)) return NGHTTP2_ERR_CALLBACK_FAILURE;
        for (size_t i = 0; i < frame->settings.niv; i++) {
            const nghttp2_settings_entry *p = frame->settings.iv + i;
            if (put(ctx, pairs, i * 2, JS_NewInt32(ctx, p->settings_id)) < 0 ||
                put(ctx, pairs, i * 2 + 1, JS_NewUint32(ctx, p->value)) < 0) {
                JS_FreeValue(ctx, pairs);
                return NGHTTP2_ERR_CALLBACK_FAILURE;
            }
        }
        return event(s, "settings", 0, flags, pairs);
    }
    case NGHTTP2_PING:
        return event(s, "ping", 0, flags, JS_NewArrayBufferCopy(ctx, frame->ping.opaque_data, 8));
    case NGHTTP2_ALTSVC: {
        const nghttp2_ext_altsvc *value = frame->ext.payload;
        if (!value) break;
        JSValue fields = JS_NewArray(ctx);
        if (JS_IsException(fields) ||
            put(ctx, fields, 0, JS_NewArrayBufferCopy(ctx, value->field_value,
                                                     value->field_value_len)) < 0 ||
            put(ctx, fields, 1, JS_NewStringLen(ctx, value->origin_len ?
                (const char *)value->origin : "", value->origin_len)) < 0) {
            JS_FreeValue(ctx, fields);
            return NGHTTP2_ERR_CALLBACK_FAILURE;
        }
        return event(s, "altsvc", id, flags, fields);
    }
    case NGHTTP2_ORIGIN: {
        const nghttp2_ext_origin *value = frame->ext.payload;
        if (!value) break;
        JSValue origins = JS_NewArray(ctx);
        if (JS_IsException(origins)) return NGHTTP2_ERR_CALLBACK_FAILURE;
        for (size_t i = 0; i < value->nov; ++i) {
            const nghttp2_origin_entry *entry = &value->ov[i];
            if (put(ctx, origins, i, JS_NewStringLen(ctx, entry->origin_len ?
                    (const char *)entry->origin : "", entry->origin_len)) < 0) {
                JS_FreeValue(ctx, origins);
                return NGHTTP2_ERR_CALLBACK_FAILURE;
            }
        }
        return event(s, "origin", id, flags, origins);
    }
    case NGHTTP2_GOAWAY:
        return event(s, "goaway", frame->goaway.last_stream_id, frame->goaway.error_code,
                     JS_NewArrayBufferCopy(ctx, frame->goaway.opaque_data, frame->goaway.opaque_data_len));
    default:
        break;
    }
    return 0;
}

static int sent(nghttp2_session *session, const nghttp2_frame *frame, void *ptr) {
    Session *s = ptr;
    s->frames_out++;
    return 0;
}

static int chunk(nghttp2_session *session, uint8_t flags, int32_t id,
                 const uint8_t *bytes, size_t length, void *ptr) {
    Session *s = ptr;
    if (length) reserve(s, length + 128);
    return event(s, "data", id, flags, JS_NewArrayBufferCopy(s->ctx, bytes, length));
}

static int closed(nghttp2_session *session, int32_t id, uint32_t code, void *ptr) {
    Session *s = ptr;
    Upload *u = upload_for(s, id);
    if (u) {
        s->queued -= u->length - u->offset;
        u->retired = 1;
    }
    return event(s, "close", id, code, JS_UNDEFINED);
}

static ssize_t provide(nghttp2_session *session, int32_t id, uint8_t *dest,
                       size_t capacity, uint32_t *flags,
                       nghttp2_data_source *source, void *ptr) {
    Session *s = ptr;
    Upload *u = source->ptr;
    if (!u->pending) {
        u->deferred = 1;
        return NGHTTP2_ERR_DEFERRED;
    }
    size_t n = u->length - u->offset;
    if (n > capacity) n = capacity;
    if (n) memcpy(dest, u->bytes + u->offset, n);
    u->offset += n;
    s->queued -= n;
    if (u->offset == u->length) {
        free(u->bytes);
        u->bytes = NULL;
        u->pending = 0;
        if (u->final) {
            *flags |= NGHTTP2_DATA_FLAG_EOF;
            if (u->final == 2) *flags |= NGHTTP2_DATA_FLAG_NO_END_STREAM;
        }
        if (event(s, "sent", id, u->final, JS_NewInt64(s->ctx, (int64_t)u->length)) < 0)
            return NGHTTP2_ERR_CALLBACK_FAILURE;
    }
    return (ssize_t)n;
}

static ssize_t select_padding(nghttp2_session *session, const nghttp2_frame *frame,
                              size_t max_payload, void *ptr) {
    Session *s = ptr;
    size_t length = frame->hd.length;
    if (s->padding_strategy == 2) return (ssize_t)max_payload;
    // The 9-byte frame header counts toward alignment but not the payload
    // limit. nghttp2 supplies the limit including any padding length field.
    size_t missing = (8 - ((length + 9) % 8)) % 8;
    return (ssize_t)(length + missing > max_payload ? max_payload : length + missing);
}

static JSValue open_session(JSContext *ctx, JSValueConst this_val,
                            int argc, JSValueConst *argv) {
    // Numeric limits are captured at session creation. libnghttp2 retains
    // its defaults for options the caller did not supply.
    uint32_t limits[7] = { 0 };
    for (int i = 1; i < argc && i <= 7; ++i) {
        if (!JS_IsUndefined(argv[i]) && JS_ToUint32(ctx, &limits[i - 1], argv[i]) < 0)
            return JS_EXCEPTION;
    }
    Session *s = calloc(1, sizeof(*s));
    if (!s) return JS_ThrowOutOfMemory(ctx);
    s->ctx = ctx;
    s->server = argc && JS_ToBool(ctx, argv[0]);
    s->max_header_pairs = limits[0] ? limits[0] : 128;
    s->padding_strategy = limits[6];
    // Keep the default receiver-side budget even when SETTINGS does not
    // advertise an explicit MAX_HEADER_LIST_SIZE on the wire.
    s->local_header_limit = 65535;
    s->events = s->fields = JS_UNDEFINED;
    nghttp2_session_callbacks *callbacks = NULL;
    nghttp2_option *options = NULL;
    if (nghttp2_session_callbacks_new(&callbacks) < 0 ||
        nghttp2_option_new(&options) < 0) {
        nghttp2_session_callbacks_del(callbacks);
        free(s);
        return JS_ThrowOutOfMemory(ctx);
    }
    nghttp2_session_callbacks_set_on_begin_headers_callback(callbacks, begin_headers);
    nghttp2_session_callbacks_set_on_header_callback(callbacks, header);
    nghttp2_session_callbacks_set_on_frame_recv_callback(callbacks, received);
    nghttp2_session_callbacks_set_on_invalid_frame_recv_callback(callbacks, invalid_frame);
    nghttp2_session_callbacks_set_on_frame_send_callback(callbacks, sent);
    nghttp2_session_callbacks_set_on_data_chunk_recv_callback(callbacks, chunk);
    nghttp2_session_callbacks_set_on_stream_close_callback(callbacks, closed);
    if (s->padding_strategy == 1 || s->padding_strategy == 2)
        nghttp2_session_callbacks_set_select_padding_callback(callbacks, select_padding);
    nghttp2_option_set_no_auto_window_update(options, 1);
    if (argc > 2 && !JS_IsUndefined(argv[2]))
        nghttp2_option_set_max_settings(options, limits[1]);
    if (argc > 3 && !JS_IsUndefined(argv[3]))
        nghttp2_option_set_max_reserved_remote_streams(options, limits[2]);
    if (argc > 4 && !JS_IsUndefined(argv[4]))
        nghttp2_option_set_peer_max_concurrent_streams(options, limits[3]);
    if (argc > 5 && !JS_IsUndefined(argv[5]))
        nghttp2_option_set_max_deflate_dynamic_table_size(options, limits[4]);
    if (argc > 6 && !JS_IsUndefined(argv[6]))
        nghttp2_option_set_max_send_header_block_length(options, limits[5]);
    nghttp2_option_set_builtin_recv_extension_type(options, NGHTTP2_ALTSVC);
    nghttp2_option_set_builtin_recv_extension_type(options, NGHTTP2_ORIGIN);
    int rc = s->server ?
        nghttp2_session_server_new2(&s->session, callbacks, s, options) :
        nghttp2_session_client_new2(&s->session, callbacks, s, options);
    nghttp2_session_callbacks_del(callbacks);
    nghttp2_option_del(options);
    if (rc < 0) {
        free(s);
        return JS_ThrowInternalError(ctx, "%s", nghttp2_strerror(rc));
    }
    JSValue obj = JS_NewObjectClass(ctx, session_id);
    if (JS_IsException(obj)) {
        release(JS_GetRuntime(ctx), s);
        return JS_EXCEPTION;
    }
    JS_SetOpaque(obj, s);
    return obj;
}

static JSValue close_session(JSContext *ctx, JSValueConst this_val,
                             int argc, JSValueConst *argv) {
    Session *s = argc ? JS_GetOpaque(argv[0], session_id) : NULL;
    if (!s) return JS_UNDEFINED;
    if (s->busy) return JS_ThrowInternalError(ctx, "HTTP/2 session is busy");
    JS_SetOpaque(argv[0], NULL);
    release(JS_GetRuntime(ctx), s);
    return JS_UNDEFINED;
}

// All buffers passed by the adapter are Uint8Array views. Check both the
// offset and length before promptly copying any data that survives this step.
static int span(JSContext *ctx, JSValueConst view, uint8_t **ptr, size_t *len) {
    size_t offset, total;
    JSValue buffer = JS_GetTypedArrayBuffer(ctx, view, &offset, len, NULL);
    if (JS_IsException(buffer)) return NGHTTP2_ERR_CALLBACK_FAILURE;
    uint8_t *base = JS_GetArrayBuffer(ctx, &total, buffer);
    JS_FreeValue(ctx, buffer);
    if (!base && JS_HasException(ctx)) return NGHTTP2_ERR_CALLBACK_FAILURE;
    if (offset > total || *len > total - offset) return NGHTTP2_ERR_INVALID_ARGUMENT;
    *ptr = base ? base + offset : NULL;
    return 0;
}

static int submit_headers(Session *s, const char *op, int32_t id,
                          JSValueConst fields, int end_stream) {
    JSContext *ctx = s->ctx;
    JSValue size = JS_GetPropertyStr(ctx, fields, "length");
    uint32_t n;
    int rc = JS_ToUint32(ctx, &n, size);
    JS_FreeValue(ctx, size);
    if (rc < 0) return NGHTTP2_ERR_CALLBACK_FAILURE;
    if (n % 3 || n > 3U * 65535) return NGHTTP2_ERR_INVALID_ARGUMENT;
    n /= 3;
    nghttp2_nv *nv = calloc(n ? n : 1, sizeof(*nv));
    if (!nv) return NGHTTP2_ERR_NOMEM;
    rc = NGHTTP2_ERR_CALLBACK_FAILURE;
    for (uint32_t i = 0; i < n; i++) {
        JSValue name = JS_GetPropertyUint32(ctx, fields, i * 3);
        if (JS_IsException(name)) goto done;
        nv[i].name = (uint8_t *)JS_ToCStringLen(ctx, &nv[i].namelen, name);
        JS_FreeValue(ctx, name);
        if (!nv[i].name) goto done;
        JSValue val = JS_GetPropertyUint32(ctx, fields, i * 3 + 1);
        if (JS_IsException(val)) goto done;
        uint8_t *bytes;
        int rv = span(ctx, val, &bytes, &nv[i].valuelen);
        if (rv < 0) {
            JS_FreeValue(ctx, val);
            rc = rv;
            goto done;
        }
        // A following conversion can run arbitrary JS and detach the input.
        nv[i].value = malloc(nv[i].valuelen ? nv[i].valuelen : 1);
        if (!nv[i].value) {
            JS_FreeValue(ctx, val);
            rc = NGHTTP2_ERR_NOMEM;
            goto done;
        }
        if (nv[i].valuelen) memcpy(nv[i].value, bytes, nv[i].valuelen);
        JS_FreeValue(ctx, val);
        JSValue sensitive = JS_GetPropertyUint32(ctx, fields, i * 3 + 2);
        if (JS_IsException(sensitive)) goto done;
        nv[i].flags = JS_ToBool(ctx, sensitive) ? NGHTTP2_NV_FLAG_NO_INDEX : NGHTTP2_NV_FLAG_NONE;
        JS_FreeValue(ctx, sensitive);
    }
    if (!strcmp(op, "trailers")) {
        rc = nghttp2_submit_trailer(s->session, id, nv, n);
    } else if (!strcmp(op, "inform")) {
        rc = nghttp2_submit_headers(s->session, NGHTTP2_FLAG_NONE, id, NULL, nv, n, NULL);
    } else if (!strcmp(op, "push")) {
        rc = nghttp2_submit_push_promise(s->session, NGHTTP2_FLAG_NONE, id, nv, n, NULL);
    } else {
        Upload *u = NULL;
        nghttp2_data_provider provider = {0};
        if (!end_stream) {
            u = calloc(1, sizeof(*u));
            if (!u) { rc = NGHTTP2_ERR_NOMEM; goto done; }
            provider.source.ptr = u;
            provider.read_callback = provide;
        }
        if (!strcmp(op, "request"))
            rc = nghttp2_submit_request(s->session, NULL, nv, n, u ? &provider : NULL, NULL);
        else
            rc = nghttp2_submit_response(s->session, id, nv, n, u ? &provider : NULL);
        if (rc < 0) {
            free(u);
            // A request always reserves a positive ID on success. Return
            // zero for exhaustion so JS can fail just the returned stream.
            if (rc == NGHTTP2_ERR_STREAM_ID_NOT_AVAILABLE && !strcmp(op, "request"))
                rc = 0;
        } else if (u) {
            u->id = id ? id : rc;
            u->next = s->uploads;
            s->uploads = u;
        }
    }
done:
    for (uint32_t i = 0; i < n; i++) {
        if (nv[i].name) JS_FreeCString(ctx, (const char *)nv[i].name);
        free(nv[i].value);
    }
    free(nv);
    return rc;
}

static int submit_settings(Session *s, const uint8_t *bytes, size_t length) {
    if (length % 6 || length > 6U * 65535) return NGHTTP2_ERR_INVALID_ARGUMENT;
    size_t count = length / 6;
    nghttp2_settings_entry *kv = calloc(count ? count : 1, sizeof(*kv));
    if (!kv) return NGHTTP2_ERR_NOMEM;
    for (size_t i = 0; i < count; i++, bytes += 6) {
        kv[i].settings_id = bytes[0] * 256 + bytes[1];
        kv[i].value = ((uint32_t)bytes[2] << 24) | ((uint32_t)bytes[3] << 16) |
                      ((uint32_t)bytes[4] << 8) | bytes[5];
    }
    int rc = nghttp2_submit_settings(s->session, NGHTTP2_FLAG_NONE, kv, count);
    if (rc == 0) {
        for (size_t i = 0; i < count; i++)
            if (kv[i].settings_id == NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE)
                s->local_header_limit = kv[i].value;
    }
    free(kv);
    return rc;
}

static int submit_origins(Session *s, JSValueConst values, uint32_t count) {
    // Each entry needs a two-byte length prefix in the 16 KiB frame.
    if (!count || count > 8192) return NGHTTP2_ERR_INVALID_ARGUMENT;
    JSContext *ctx = s->ctx;
    nghttp2_origin_entry *entries = calloc(count, sizeof(*entries));
    if (!entries) return NGHTTP2_ERR_NOMEM;
    int rc = NGHTTP2_ERR_CALLBACK_FAILURE;
    uint32_t used = 0;
    for (; used < count; ++used) {
        JSValue value = JS_GetPropertyUint32(ctx, values, used);
        if (JS_IsException(value)) goto done;
        const char *text = JS_ToCStringLen(ctx, &entries[used].origin_len, value);
        JS_FreeValue(ctx, value);
        if (!text) goto done;
        entries[used].origin = (uint8_t *)text;
    }
    rc = nghttp2_submit_origin(s->session, NGHTTP2_FLAG_NONE, entries, count);
done:
    for (uint32_t i = 0; i < used; ++i)
        JS_FreeCString(ctx, (const char *)entries[i].origin);
    free(entries);
    return rc;
}

static int operate(Session *s, const char *op, int32_t id, JSValueConst value, uint32_t flags) {
    nghttp2_session *h = s->session;
    if (!strcmp(op, "request") || !strcmp(op, "respond") || !strcmp(op, "trailers") ||
        !strcmp(op, "inform") || !strcmp(op, "push")) return submit_headers(s, op, id, value, flags);
    if (!strcmp(op, "flush")) return 0;
    if (!strcmp(op, "reset")) return nghttp2_submit_rst_stream(h, NGHTTP2_FLAG_NONE, id, flags);
    if (!strcmp(op, "credit")) {
        return id ? nghttp2_session_consume_stream(h, id, flags) :
            nghttp2_session_consume_connection(h, flags);
    }
    if (!strcmp(op, "window"))
        return nghttp2_session_set_local_window_size(h, NGHTTP2_FLAG_NONE, id, flags);
    if (!strcmp(op, "next")) {
        int result = nghttp2_session_set_next_stream_id(h, id);
        // Node ignores unusable or already allocated stream IDs. Other
        // failures still have to be surfaced to the caller.
        return result == NGHTTP2_ERR_INVALID_ARGUMENT ? 0 : result;
    }
    if (!strcmp(op, "close"))
        return nghttp2_session_terminate_session(h, flags);
    if (!strcmp(op, "origin"))
        return submit_origins(s, value, flags);
    uint8_t *bytes;
    size_t length;
    int rc = span(s->ctx, value, &bytes, &length);
    if (rc < 0) return rc;
    if (!strcmp(op, "recv")) {
        reserve(s, nghttp2_session_get_hd_deflate_dynamic_table_size(h));
        reserve(s, nghttp2_session_get_hd_inflate_dynamic_table_size(h));
        while (length) {
            ssize_t n = nghttp2_session_mem_recv(h, bytes, length);
            if (n < 0) return (int)n;
            if (!n) return NGHTTP2_ERR_PROTO;
            s->bytes_in += (size_t)n;
            bytes += n;
            length -= (size_t)n;
        }
        return 0;
    }
    if (!strcmp(op, "settings")) return submit_settings(s, bytes, length);
    if (!strcmp(op, "altsvc")) {
        if (flags > length || length > 16382) return NGHTTP2_ERR_INVALID_ARGUMENT;
        return nghttp2_submit_altsvc(h, NGHTTP2_FLAG_NONE, id,
                                     flags ? bytes : NULL, flags,
                                     length > flags ? bytes + flags : NULL, length - flags);
    }
    if (!strcmp(op, "ping"))
        return length == 8 ? nghttp2_submit_ping(h, NGHTTP2_FLAG_NONE, bytes) : NGHTTP2_ERR_INVALID_ARGUMENT;
    if (!strcmp(op, "goaway"))
        return nghttp2_submit_goaway(h, NGHTTP2_FLAG_NONE,
            id < 0 ? nghttp2_session_get_last_proc_stream_id(h) : id, flags, bytes, length);
    if (!strcmp(op, "data")) {
        Upload *u = upload_for(s, id);
        if (!u || u->final) return NGHTTP2_ERR_STREAM_CLOSED;
        if (u->pending) return NGHTTP2_ERR_DATA_EXIST;
        if (length) {
            u->bytes = malloc(length);
            if (!u->bytes) return NGHTTP2_ERR_NOMEM;
            memcpy(u->bytes, bytes, length);
        }
        u->length = length;
        u->offset = 0;
        s->queued += length;
        u->pending = 1;
        u->final = (int)flags;
        if (u->deferred) {
            u->deferred = 0;
            return nghttp2_session_resume_data(h, id);
        }
        return 0;
    }
    return NGHTTP2_ERR_INVALID_ARGUMENT;
}

static JSValue step(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    if (argc < 6) return JS_ThrowTypeError(ctx, "Missing HTTP/2 operation parameters");
    Session *s = JS_GetOpaque2(ctx, argv[0], session_id);
    if (!s) return JS_EXCEPTION;
    if (s->busy) return JS_ThrowInternalError(ctx, "HTTP/2 session is busy");
    s->busy = 1;
    JSValue output = JS_EXCEPTION, frames = JS_UNDEFINED;
    int32_t id;
    int64_t capacity;
    uint32_t flags;
    int rc = NGHTTP2_ERR_CALLBACK_FAILURE;
    const char *op = JS_ToCString(ctx, argv[1]);
    if (!op || JS_ToInt32(ctx, &id, argv[2]) < 0 || JS_ToUint32(ctx, &flags, argv[4]) < 0 ||
        JS_ToInt64(ctx, &capacity, argv[5]) < 0)
        goto done;
    s->available = capacity > 0 ? (uint64_t)capacity : 0;
    s->nevents = 0;
    s->events = JS_NewArray(ctx);
    if (JS_IsException(s->events)) goto done;
    rc = operate(s, op, id, argv[3], flags);
    if (rc < 0) goto done;
    frames = JS_NewArray(ctx);
    if (JS_IsException(frames)) goto done;
    // Keep non-final response HEADERS queued until the next operation.
    // A reset may still cancel them before HPACK changes peer-visible state.
    int defer_response = !strcmp(op, "respond") && !flags;
    for (uint32_t i = 0; !defer_response; i++) {
        const uint8_t *wire = NULL;
        ssize_t length = nghttp2_session_mem_send(s->session, &wire);
        if (length < 0) { rc = (int)length; goto done; }
        if (length == 0) break;
        s->bytes_out += (size_t)length;
        if (put(ctx, frames, i, JS_NewArrayBufferCopy(ctx, wire, length)) < 0) goto done;
    }
    output = JS_NewArray(ctx);
    if (!JS_IsException(output) &&
        (put(ctx, output, 0, JS_NewInt32(ctx, rc)) < 0 ||
         put(ctx, output, 1, JS_DupValue(ctx, frames)) < 0 ||
         put(ctx, output, 2, JS_DupValue(ctx, s->events)) < 0 ||
         put(ctx, output, 3, JS_NewBool(ctx, nghttp2_session_want_read(s->session) ||
                                          nghttp2_session_want_write(s->session))) < 0)) {
        JS_FreeValue(ctx, output);
        output = JS_EXCEPTION;
    }
done:
    s->busy = 0;
    collect_uploads(s, 0);
    if (op) JS_FreeCString(ctx, op);
    JS_FreeValue(ctx, frames);
    JS_FreeValue(ctx, s->events);
    s->events = JS_UNDEFINED;
    if (rc < 0 && !JS_HasException(ctx))
        return JS_ThrowInternalError(ctx, "nghttp2: %s", nghttp2_strerror(rc));
    return output;
}

// A snapshot does not flush the session. Reading .state from a JS handler
// must not cause pending DATA, PING or SETTINGS operations to run early.
static JSValue inspect_state(JSContext *ctx, JSValueConst this_val,
                             int argc, JSValueConst *argv) {
    int32_t id;
    if (argc < 2 || !JS_IsNumber(argv[1]) || JS_ToInt32(ctx, &id, argv[1]) < 0)
        return JS_ThrowTypeError(ctx, "HTTP/2 state requires a numeric stream ID");
    Session *s = JS_GetOpaque2(ctx, argv[0], session_id);
    if (!s) return JS_EXCEPTION;
    if (s->busy) return JS_ThrowInternalError(ctx, "HTTP/2 session is busy");
    nghttp2_session *h = s->session;
    JSValue result = JS_NewObject(ctx);
    if (JS_IsException(result)) return JS_EXCEPTION;
#define ADD_NAME(key, expression) \
    do { \
        JSValue number = JS_NewInt64(ctx, (int64_t)(expression)); \
        if (JS_DefinePropertyValueStr(ctx, result, key, number, JS_PROP_C_W_E) < 0) \
            goto fail; \
    } while (0)
    if (id == -1) {
        // This private snapshot is separate from Http2Session.state.
        ADD_NAME("bytesWritten", s->bytes_out);
        ADD_NAME("bytesRead", s->bytes_in);
        ADD_NAME("framesReceived", s->frames_in);
        ADD_NAME("framesSent", s->frames_out);
    } else if (id) {
        nghttp2_stream *stream = nghttp2_session_find_stream(h, id);
        if (!stream) return result;
        ADD_NAME("state", nghttp2_stream_get_state(stream));
        ADD_NAME("weight", nghttp2_stream_get_weight(stream));
        ADD_NAME("sumDependencyWeight", nghttp2_stream_get_sum_dependency_weight(stream));
        ADD_NAME("localClose", nghttp2_session_get_stream_local_close(h, id));
        ADD_NAME("remoteClose", nghttp2_session_get_stream_remote_close(h, id));
        ADD_NAME("localWindowSize", nghttp2_session_get_stream_local_window_size(h, id));
    } else {
        ADD_NAME("effectiveLocalWindowSize", nghttp2_session_get_effective_local_window_size(h));
        ADD_NAME("effectiveRecvDataLength", nghttp2_session_get_effective_recv_data_length(h));
        ADD_NAME("nextStreamID", nghttp2_session_get_next_stream_id(h));
        ADD_NAME("localWindowSize", nghttp2_session_get_local_window_size(h));
        ADD_NAME("lastProcStreamID", nghttp2_session_get_last_proc_stream_id(h));
        ADD_NAME("remoteWindowSize", nghttp2_session_get_remote_window_size(h));
        ADD_NAME("outboundQueueSize", nghttp2_session_get_outbound_queue_size(h));
        ADD_NAME("deflateDynamicTableSize", nghttp2_session_get_hd_deflate_dynamic_table_size(h));
        ADD_NAME("inflateDynamicTableSize", nghttp2_session_get_hd_inflate_dynamic_table_size(h));
    }
#undef ADD_NAME
    return result;
fail:
    JS_FreeValue(ctx, result);
    return JS_EXCEPTION;
}

static int private_constants(JSContext *ctx, JSValueConst host) {
    // Keep the non-enumerable library constants tied to the linked nghttp2
    // headers. JS adds the protocol names and Node's stream option bits.
    JSValue values = JS_NewObject(ctx);
    if (JS_IsException(values)) return -1;
#define NG_VALUE(name) \
    if (JS_DefinePropertyValueStr(ctx, values, #name, JS_NewInt32(ctx, name), 0) < 0) goto fail
    NG_VALUE(NGHTTP2_HCAT_REQUEST);
    NG_VALUE(NGHTTP2_HCAT_RESPONSE);
    NG_VALUE(NGHTTP2_HCAT_PUSH_RESPONSE);
    NG_VALUE(NGHTTP2_HCAT_HEADERS);
    NG_VALUE(NGHTTP2_NV_FLAG_NONE);
    NG_VALUE(NGHTTP2_NV_FLAG_NO_INDEX);
    NG_VALUE(NGHTTP2_ERR_DEFERRED);
    NG_VALUE(NGHTTP2_ERR_STREAM_ID_NOT_AVAILABLE);
    NG_VALUE(NGHTTP2_ERR_INVALID_ARGUMENT);
    NG_VALUE(NGHTTP2_ERR_STREAM_CLOSED);
    NG_VALUE(NGHTTP2_ERR_NOMEM);
#undef NG_VALUE
    return JS_SetPropertyStr(ctx, host, "h2Constants", values) < 0 ? -1 : 0;
fail:
    JS_FreeValue(ctx, values);
    return -1;
}

int nm_install_http2(JSContext *ctx, JSValueConst host) {
    uv_once(&initialized, init_class_id);
    JSClassDef def = { .class_name = "Http2Codec", .finalizer = finalize, .gc_mark = mark };
    JSRuntime *rt = JS_GetRuntime(ctx);
    if (!JS_IsRegisteredClass(rt, session_id) && JS_NewClass(rt, session_id, &def) < 0)
        return -1;
    if (private_constants(ctx, host) < 0 ||
        nm_bind(ctx, host, "h2Open", open_session, 8) < 0 ||
        nm_bind(ctx, host, "h2Step", step, 6) < 0 ||
        nm_bind(ctx, host, "h2State", inspect_state, 2) < 0 ||
        nm_bind(ctx, host, "h2Close", close_session, 1) < 0) return -1;
    return JS_SetPropertyStr(ctx, host, "nghttp2Version",
                             JS_NewString(ctx, nghttp2_version(0)->version_str)) < 0 ? -1 : 0;
}
