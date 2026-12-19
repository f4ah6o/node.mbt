/* Use the system resolver for packet encoding and bounded DNS name expansion.
 * No JS values are used in worker threads. Custom servers are driven by dgram
 * and net, so only the OS default resolver needs a worker. */
#include "host.h"
#include <arpa/nameser.h>
#include <errno.h>
#include <limits.h>
#include <netdb.h>
#include <resolv.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unicode/uidna.h>

typedef struct {
    JSValue root;
    uint8_t *bytes;
    int size;
} Message;

static int view(JSContext *ctx, JSValueConst input, Message *m) {
    size_t offset, length, size;
    JSValue root = JS_GetTypedArrayBuffer(ctx, input, &offset, &length, NULL);
    if (JS_IsException(root)) return -1;
    uint8_t *data = JS_GetArrayBuffer(ctx, &size, root);
    if (!data || offset > size || length > size - offset || length > NS_MAXMSG) {
        JS_FreeValue(ctx, root);
        if (data) JS_ThrowRangeError(ctx, "Invalid DNS message length");
        return -1;
    }
    m->root = root;
    m->bytes = data + offset;
    m->size = (int)length;
    return 0;
}

static JSValue dns_servers(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    struct __res_state config = {0};
    if (res_ninit(&config) < 0) return JS_Throw(ctx, nm_error(ctx, UV_EIO, "res_ninit", NULL));
    JSValue servers = JS_NewArray(ctx);
    uint32_t count = 0;
    for (int i = 0; i < config.nscount && i < MAXNS; i++) {
        const struct sockaddr *sa = (const struct sockaddr *)&config.nsaddr_list[i];
#ifdef __GLIBC__
        if (sa->sa_family != AF_INET && config._u._ext.nsaddrs[i])
            sa = (const struct sockaddr *)config._u._ext.nsaddrs[i];
#endif
        char address[INET6_ADDRSTRLEN];
        if (!uv_ip_name(sa, address, sizeof(address)))
            JS_SetPropertyUint32(ctx, servers, count++, JS_NewString(ctx, address));
    }
    res_nclose(&config);
    return servers;
}

/* A DNS name is not a URL host. UTS #46 conversion must leave percent
 * escapes, slashes and numeric labels alone. The request object still
 * carries the caller's original spelling for errors and diagnostics. */
static JSValue dns_name(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (!argc) return JS_ThrowTypeError(ctx, "DNS hostname required");
    size_t len;
    const char *input = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!input) return JS_EXCEPTION;
    UErrorCode status = U_ZERO_ERROR;
    UIDNA *idna = uidna_openUTS46(UIDNA_CHECK_BIDI | UIDNA_CHECK_CONTEXTJ |
                                  UIDNA_NONTRANSITIONAL_TO_ASCII, &status);
    UIDNAInfo info = UIDNA_INFO_INITIALIZER;
    char output[NS_MAXDNAME];
    int32_t n = -1;
    if (idna && len <= INT32_MAX && !memchr(input, 0, len)) {
        n = uidna_nameToASCII_UTF8(idna, input, (int32_t)len, output, sizeof output, &info, &status);
    }
    uidna_close(idna);
    JS_FreeCString(ctx, input);
    const uint32_t hyphens = UIDNA_ERROR_LEADING_HYPHEN | UIDNA_ERROR_TRAILING_HYPHEN |
                              UIDNA_ERROR_HYPHEN_3_4;
    if (status == U_MEMORY_ALLOCATION_ERROR) return JS_ThrowOutOfMemory(ctx);
    if (U_FAILURE(status) || (info.errors & ~hyphens) || n <= 0 || n >= (int32_t)sizeof output ||
        memchr(output, 0, (size_t)n)) {
        return JS_Throw(ctx, nm_error(ctx, UV_EAI_NONAME, "getaddrinfo", NULL));
    }
    return JS_NewStringLen(ctx, output, (size_t)n);
}

static JSValue dns_query(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "DNS hostname and type required");
    int32_t type;
    if (JS_ToInt32(ctx, &type, argv[1]) < 0) return JS_EXCEPTION;
    size_t len;
    const char *name = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!name) return JS_EXCEPTION;
    unsigned char query[NS_PACKETSZ];
    struct __res_state config = {0};
    int n = -1;
    if (len && !memchr(name, 0, len) && res_ninit(&config) == 0) {
        n = res_nmkquery(&config, ns_o_query, name, ns_c_in, type, NULL, 0, NULL, query, sizeof(query));
        res_nclose(&config);
    }
    JS_FreeCString(ctx, name);
    if (n < 0) return JS_Throw(ctx, nm_error(ctx, UV_EINVAL, "query", NULL));
    return JS_NewArrayBufferCopy(ctx, query, (size_t)n);
}

typedef struct {
    const unsigned char *base, *end, *data, *limit;
} Cursor;

static int domain(Cursor *r, char *name) {
    if (r->data >= r->limit) return 0;
    int used = ns_name_uncompress(r->base, r->end, r->data, name, NS_MAXDNAME);
    if (used <= 0 || used > r->limit - r->data) return 0;
    r->data += used;
    return 1;
}

static int label(JSContext *ctx, Cursor *r, JSValueConst value, const char *key) {
    if (r->data >= r->limit) return 0;
    size_t n = *r->data++;
    if (n > (size_t)(r->limit - r->data)) return 0;
    JS_SetPropertyStr(ctx, value, key, JS_NewStringLen(ctx, (const char *)r->data, n));
    r->data += n;
    return 1;
}

static void prop(JSContext *ctx, JSValueConst obj, const char *key, const char *text) {
    JS_SetPropertyStr(ctx, obj, key, JS_NewString(ctx, text));
}

static void number(JSContext *ctx, JSValueConst obj, const char *key, uint32_t v) {
    JS_SetPropertyStr(ctx, obj, key, JS_NewUint32(ctx, v));
}

static JSValue record_value(JSContext *ctx, ns_msg *msg, ns_rr *rr) {
    const unsigned char *data = ns_rr_rdata(*rr);
    size_t n = ns_rr_rdlen(*rr);
    Cursor r = { ns_msg_base(*msg), ns_msg_end(*msg), data, data + n };
    JSValue value = JS_UNDEFINED;
    char name[NS_MAXDNAME];
    switch (ns_rr_type(*rr)) {
    case ns_t_a:
    case ns_t_aaaa: {
        int v4 = ns_rr_type(*rr) == ns_t_a;
        if (n != (v4 ? 4 : 16) ||
            uv_inet_ntop(v4 ? AF_INET : AF_INET6, data, name, sizeof(name))) goto bad;
        return JS_NewString(ctx, name);
    }
    case ns_t_ns: case ns_t_ptr: case ns_t_cname:
        if (!domain(&r, name) || r.data != r.limit) goto bad;
        return JS_NewString(ctx, name);
    case ns_t_txt: {
        value = JS_NewArray(ctx);
        uint32_t i = 0;
        while (r.data < r.limit) {
            size_t size = *r.data++;
            if (size > (size_t)(r.limit - r.data)) goto bad;
            JS_SetPropertyUint32(ctx, value, i++, JS_NewStringLen(ctx, (const char *)r.data, size));
            r.data += size;
        }
        return value;
    }
    case ns_t_mx:
        if (n < 3) goto bad;
        r.data += 2;
        if (!domain(&r, name) || r.data != r.limit) goto bad;
        value = JS_NewObject(ctx);
        prop(ctx, value, "exchange", name);
        number(ctx, value, "priority", ns_get16(data));
        return value;
    case ns_t_srv:
        if (n < 7) goto bad;
        r.data += 6;
        if (!domain(&r, name) || r.data != r.limit) goto bad;
        value = JS_NewObject(ctx);
        prop(ctx, value, "name", name);
        number(ctx, value, "port", ns_get16(data + 4));
        number(ctx, value, "priority", ns_get16(data));
        number(ctx, value, "weight", ns_get16(data + 2));
        return value;
    case ns_t_soa: {
        if (!domain(&r, name)) goto bad;
        value = JS_NewObject(ctx);
        prop(ctx, value, "nsname", name);
        if (!domain(&r, name) || r.limit - r.data != 20) goto bad;
        prop(ctx, value, "hostmaster", name);
        const char *keys[] = { "serial", "refresh", "retry", "expire", "minttl" };
        for (int i = 0; i < 5; i++) number(ctx, value, keys[i], (uint32_t)ns_get32(r.data + 4 * i));
        return value;
    }
    case ns_t_naptr:
        if (n < 8) goto bad;
        r.data += 4;
        value = JS_NewObject(ctx);
        if (!label(ctx, &r, value, "flags") || !label(ctx, &r, value, "service") ||
            !label(ctx, &r, value, "regexp") || !domain(&r, name) || r.data != r.limit) goto bad;
        prop(ctx, value, "replacement", name);
        number(ctx, value, "order", ns_get16(data));
        number(ctx, value, "preference", ns_get16(data + 2));
        return value;
    case ns_t_caa:
        if (n < 3) goto bad;
        value = JS_NewObject(ctx);
        number(ctx, value, "critical", *r.data++);
        if (!label(ctx, &r, value, "tag")) goto bad;
        JS_SetPropertyStr(ctx, value, "value", JS_NewStringLen(ctx, (const char *)r.data, r.limit - r.data));
        return value;
    case ns_t_tlsa:
        if (n < 4) goto bad;
        value = JS_NewObject(ctx);
        number(ctx, value, "certUsage", data[0]);
        number(ctx, value, "selector", data[1]);
        number(ctx, value, "match", data[2]);
        JS_SetPropertyStr(ctx, value, "data", JS_NewArrayBufferCopy(ctx, data + 3, n - 3));
        return value;
    default: return JS_UNDEFINED;
    }
bad:
    JS_FreeValue(ctx, value);
    return JS_NULL;
}

/* A resolver socket accepts datagrams from its connected peer only. Match the
 * original ID and question before relying on any response content. */
static JSValue parse_response(JSContext *ctx, Message *query, Message *answer) {
    ns_msg request, response;
    ns_rr sent, got;
    if (ns_initparse(query->bytes, query->size, &request) != 0 ||
        ns_initparse(answer->bytes, answer->size, &response) != 0 ||
        ns_msg_id(request) != ns_msg_id(response) ||
        !ns_msg_getflag(response, ns_f_qr) || ns_msg_getflag(response, ns_f_opcode) != ns_o_query ||
        ns_msg_count(response, ns_s_qd) != 1 ||
        ns_parserr(&request, ns_s_qd, 0, &sent) != 0 ||
        ns_parserr(&response, ns_s_qd, 0, &got) != 0 ||
        ns_rr_class(got) != ns_c_in || ns_rr_type(sent) != ns_rr_type(got) ||
        strcasecmp(ns_rr_name(sent), ns_rr_name(got))) return JS_NULL;
    JSValue out = JS_NewObject(ctx);
    prop(ctx, out, "name", ns_rr_name(got));
    number(ctx, out, "status", ns_msg_getflag(response, ns_f_rcode));
    if (ns_msg_getflag(response, ns_f_tc)) {
        JS_SetPropertyStr(ctx, out, "truncated", JS_TRUE);
        return out;
    }
    JSValue records = JS_NewArray(ctx);
    uint32_t count = 0;
    for (int i = 0; i < ns_msg_count(response, ns_s_an); i++) {
        ns_rr rr;
        if (ns_parserr(&response, ns_s_an, i, &rr) != 0) goto bad;
        if (ns_rr_class(rr) != ns_c_in) continue;
        JSValue value = record_value(ctx, &response, &rr);
        if (JS_IsUndefined(value)) continue;
        if (JS_IsNull(value) || JS_IsException(value)) goto bad;
        JSValue obj = JS_NewObject(ctx);
        prop(ctx, obj, "owner", ns_rr_name(rr));
        number(ctx, obj, "type", ns_rr_type(rr));
        number(ctx, obj, "ttl", ns_rr_ttl(rr));
        JS_SetPropertyStr(ctx, obj, "value", value);
        JS_SetPropertyUint32(ctx, records, count++, obj);
    }
    JS_SetPropertyStr(ctx, out, "records", records);
    return out;
bad:
    JS_FreeValue(ctx, records);
    JS_FreeValue(ctx, out);
    return JS_NULL;
}

static JSValue dns_read(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "DNS query and response required");
    Message query, answer;
    if (view(ctx, argv[0], &query) < 0) return JS_EXCEPTION;
    if (view(ctx, argv[1], &answer) < 0) {
        JS_FreeValue(ctx, query.root);
        return JS_EXCEPTION;
    }
    JSValue result = parse_response(ctx, &query, &answer);
    JS_FreeValue(ctx, query.root);
    JS_FreeValue(ctx, answer.root);
    return result;
}

typedef struct SystemQuery SystemQuery;
struct SystemQuery {
    uv_work_t req;
    JSContext *ctx;
    JSValue callback;
    SystemQuery *next, *prev;
    int retries, timeout, length, received, error;
    uint8_t query[NS_PACKETSZ], answer[NS_MAXMSG];
};
static _Thread_local SystemQuery *pending;

static void resolve_system(uv_work_t *work) {
    SystemQuery *q = work->data;
    struct __res_state config = {0};
    if (res_ninit(&config) < 0) {
        q->error = UV_EIO;
        return;
    }
    config.retry = q->retries;
    config.retrans = q->timeout;
    q->received = res_nsend(&config, q->query, q->length, q->answer, sizeof(q->answer));
    if (q->received < 0) q->error = errno ? -errno : UV_EIO;
    else if ((size_t)q->received > sizeof(q->answer)) q->error = UV_EMSGSIZE;
    res_nclose(&config);
}

static void resolved(uv_work_t *work, int status) {
    SystemQuery *q = work->data;
    if (q->next) q->next->prev = q->prev;
    if (q->prev) q->prev->next = q->next;
    else pending = q->next;
    if (!JS_IsUndefined(q->callback)) {
        JSContext *ctx = q->ctx;
        if (status == 0) status = q->error;
        JSValue args[] = {
            status < 0 ? nm_error(ctx, status, "query", NULL) : JS_NULL,
            status < 0 ? JS_UNDEFINED : JS_NewArrayBufferCopy(ctx, q->answer, (size_t)q->received),
        };
        nm_enqueue(ctx, q->callback, 2, args);
        JS_FreeValue(ctx, args[0]);
        JS_FreeValue(ctx, args[1]);
        JS_FreeValue(ctx, q->callback);
    }
    free(q);
}

static JSValue dns_system(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 4 || !JS_IsFunction(ctx, argv[3])) return JS_ThrowTypeError(ctx, "Incomplete resolver request");
    int32_t timeout, retries;
    if (JS_ToInt32(ctx, &timeout, argv[1]) < 0 || JS_ToInt32(ctx, &retries, argv[2]) < 0)
        return JS_EXCEPTION;
    Message query;
    if (view(ctx, argv[0], &query) < 0) return JS_EXCEPTION;
    if (query.size < NS_HFIXEDSZ || query.size > NS_PACKETSZ) {
        JS_FreeValue(ctx, query.root);
        return JS_ThrowRangeError(ctx, "Invalid DNS query size");
    }
    SystemQuery *q = calloc(1, sizeof(*q));
    if (!q) {
        JS_FreeValue(ctx, query.root);
        return JS_ThrowOutOfMemory(ctx);
    }
    memcpy(q->query, query.bytes, (size_t)query.size);
    q->length = query.size;
    JS_FreeValue(ctx, query.root);
    q->ctx = ctx;
    q->timeout = timeout < 1 ? 1 : timeout > RES_MAXRETRANS ? RES_MAXRETRANS : timeout;
    q->retries = retries < 1 ? 1 : retries > RES_MAXRETRY ? RES_MAXRETRY : retries;
    q->req.data = q;
    int rc = uv_queue_work(nm_loop(ctx), &q->req, resolve_system, resolved);
    if (rc < 0) {
        free(q);
        return JS_Throw(ctx, nm_error(ctx, rc, "query", NULL));
    }
    q->callback = JS_DupValue(ctx, argv[3]);
    q->next = pending;
    if (pending) pending->prev = q;
    pending = q;
    return JS_UNDEFINED;
}

int nm_install_dns(JSContext *ctx, JSValueConst host) {
    if (nm_bind(ctx, host, "dnsServers", dns_servers, 0) < 0 ||
        nm_bind(ctx, host, "dnsName", dns_name, 1) < 0 ||
        nm_bind(ctx, host, "dnsQuery", dns_query, 2) < 0 ||
        nm_bind(ctx, host, "dnsRead", dns_read, 2) < 0 ||
        nm_bind(ctx, host, "dnsSystem", dns_system, 4) < 0) return -1;
    return 0;
}

void nm_shutdown_dns(JSContext *ctx) {
    for (SystemQuery *q = pending; q; q = q->next) {
        if (q->ctx != ctx) continue;
        JS_FreeValue(ctx, q->callback);
        q->callback = JS_UNDEFINED;
        uv_cancel((uv_req_t *)&q->req);
    }
}
