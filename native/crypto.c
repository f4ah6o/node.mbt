/* Provider-owned digest, HMAC, random and constant-time operations.
 * No state or key material leaves the owning JS runtime. */
#include "host.h"
#include <openssl/crypto.h>
#include <openssl/core_names.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <openssl/bn.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    EVP_MD_CTX *md;
    EVP_MAC_CTX *mac;
} Digest;

static JSClassID digest_class;
static uv_once_t once = UV_ONCE_INIT;

static void register_digest(void) { JS_NewClassID(&digest_class); }

static void dispose_digest(Digest *d) {
    if (!d) return;
    EVP_MD_CTX_free(d->md);
    EVP_MAC_CTX_free(d->mac);
    free(d);
}

static void finalize_digest(JSRuntime *rt, JSValue obj) {
    dispose_digest(JS_GetOpaque(obj, digest_class));
}

static JSValue fail(JSContext *ctx, const char *code, const char *message) {
    ERR_clear_error();
    JSValue error = JS_NewError(ctx);
    JS_DefinePropertyValueStr(ctx, error, "message", JS_NewString(ctx, message), JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
    if (code) JS_SetPropertyStr(ctx, error, "code", JS_NewString(ctx, code));
    return JS_Throw(ctx, error);
}

static JSValue wrap_digest(JSContext *ctx, Digest *d) {
    JSValue result = JS_NewObjectClass(ctx, digest_class);
    if (JS_IsException(result)) dispose_digest(d);
    else JS_SetOpaque(result, d);
    return result;
}

static JSValue digest_begin(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "Missing digest");
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    Digest *d = calloc(1, sizeof(*d));
    if (!d) { JS_FreeCString(ctx, name); return JS_ThrowOutOfMemory(ctx); }
    int ok = 0;
    ERR_clear_error();
    if (JS_IsNull(argv[1])) {
        EVP_MD *md = EVP_MD_fetch(NULL, name, NULL);
        if (md) {
            d->md = EVP_MD_CTX_new();
            ok = d->md && EVP_DigestInit_ex2(d->md, md, NULL) == 1;
            EVP_MD_free(md);
        }
    } else {
        size_t length;
        unsigned char *key = JS_GetArrayBuffer(ctx, &length, argv[1]);
        if (!key && JS_HasException(ctx)) {
            JS_FreeCString(ctx, name); dispose_digest(d);
            return JS_EXCEPTION;
        }
        EVP_MAC *mac = EVP_MAC_fetch(NULL, "HMAC", NULL);
        if (mac) {
            d->mac = EVP_MAC_CTX_new(mac);
            EVP_MAC_free(mac);
            OSSL_PARAM params[] = {
                OSSL_PARAM_construct_utf8_string(OSSL_MAC_PARAM_DIGEST, (char *)name, 0),
                OSSL_PARAM_construct_end()
            };
            ok = d->mac && EVP_MAC_init(d->mac, key ? key : (const unsigned char *)"", length, params) == 1;
        }
    }
    JS_FreeCString(ctx, name);
    if (!ok) {
        dispose_digest(d);
        return fail(ctx, NULL, JS_IsNull(argv[1]) ? "Digest method not supported" : "Invalid digest");
    }
    return wrap_digest(ctx, d);
}

static JSValue digest_step(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 3) return JS_ThrowTypeError(ctx, "Missing digest input");
    int op;
    if (JS_ToInt32(ctx, &op, argv[1]) < 0) return JS_EXCEPTION;
    Digest *d = JS_GetOpaque2(ctx, argv[0], digest_class);
    if (!d) return JS_EXCEPTION;
    if (!d->md && !d->mac) return fail(ctx, "ERR_CRYPTO_HASH_FINALIZED", "Digest already called");
    if (op == 0) {
        size_t size;
        const uint8_t *data = JS_GetArrayBuffer(ctx, &size, argv[2]);
        if (!data && JS_HasException(ctx)) return JS_EXCEPTION;
        int ok = d->mac ? EVP_MAC_update(d->mac, data, size) : EVP_DigestUpdate(d->md, data, size);
        if (ok != 1) return fail(ctx, "ERR_CRYPTO_HASH_UPDATE_FAILED", "Digest update failed");
        return JS_UNDEFINED;
    }
    if (op == 2 && d->md) {
        Digest *copy = calloc(1, sizeof(*copy));
        if (!copy) return JS_ThrowOutOfMemory(ctx);
        copy->md = EVP_MD_CTX_new();
        if (!copy->md || EVP_MD_CTX_copy_ex(copy->md, d->md) != 1) {
            dispose_digest(copy);
            return fail(ctx, "ERR_CRYPTO_HASH_COPY_FAILED", "Digest copy failed");
        }
        return wrap_digest(ctx, copy);
    }
    int64_t requested;
    if (JS_ToInt64(ctx, &requested, argv[2]) < 0) return JS_EXCEPTION;
    size_t capacity = d->mac ? EVP_MAC_CTX_get_mac_size(d->mac) : (size_t)EVP_MD_CTX_get_size(d->md);
    int xof = d->md && (EVP_MD_get_flags(EVP_MD_CTX_get0_md(d->md)) & EVP_MD_FLAG_XOF);
    if (requested >= 0) {
        if ((!xof && (uint64_t)requested != capacity) || requested > INT_MAX)
            return fail(ctx, "ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH", "Invalid digest length");
        capacity = (size_t)requested;
    }
    if (op == 3) return JS_UNDEFINED;
    if (capacity > INT_MAX) return JS_ThrowRangeError(ctx, "Digest too large");
    unsigned char *output = js_malloc(ctx, capacity ? capacity : 1);
    if (!output) return JS_EXCEPTION;
    size_t length = capacity;
    int ok;
    if (d->mac) ok = EVP_MAC_final(d->mac, output, &length, capacity);
    else if (xof) ok = EVP_DigestFinalXOF(d->md, output, capacity);
    else {
        unsigned int written = 0;
        ok = EVP_DigestFinal_ex(d->md, output, &written);
        length = written;
    }
    EVP_MD_CTX_free(d->md);
    EVP_MAC_CTX_free(d->mac);
    d->md = NULL;
    d->mac = NULL;
    JSValue result = ok == 1 ? JS_NewArrayBufferCopy(ctx, output, length) :
        fail(ctx, "ERR_CRYPTO_HASH_FINAL_FAILED", "Digest finalization failed");
    OPENSSL_cleanse(output, capacity);
    js_free(ctx, output);
    return result;
}

static JSValue crypto_random(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "Missing output buffer");
    size_t length;
    uint8_t *data = JS_GetArrayBuffer(ctx, &length, argv[0]);
    if (!data && JS_HasException(ctx)) return JS_EXCEPTION;
    if (length && RAND_bytes_ex(NULL, data, length, 0) != 1)
        return fail(ctx, "ERR_CRYPTO_OPERATION_FAILED", "Unable to generate random bytes");
    return JS_UNDEFINED;
}

static JSValue crypto_integer(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    int64_t width;
    if (argc < 1 || JS_ToInt64(ctx, &width, argv[0]) < 0) return JS_EXCEPTION;
    if (width <= 0 || width >= ((int64_t)1 << 48)) return JS_ThrowRangeError(ctx, "Invalid range");
    BIGNUM *limit = BN_new(), *number = BN_new();
    int ok = limit && number && BN_set_word(limit, (BN_ULONG)width) && BN_rand_range(number, limit);
    BN_ULONG result = ok ? BN_get_word(number) : 0;
    BN_free(limit);
    BN_clear_free(number);
    if (!ok) return fail(ctx, "ERR_CRYPTO_OPERATION_FAILED", "Unable to generate random integer");
    return JS_NewInt64(ctx, (int64_t)result);
}

static JSValue crypto_equal(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "Missing input buffer");
    size_t a, b;
    uint8_t *left = JS_GetArrayBuffer(ctx, &a, argv[0]);
    if (!left && JS_HasException(ctx)) return JS_EXCEPTION;
    uint8_t *right = JS_GetArrayBuffer(ctx, &b, argv[1]);
    if (!right && JS_HasException(ctx)) return JS_EXCEPTION;
    if (a != b) return fail(ctx, "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH", "Input buffers must have the same byte length");
    return JS_NewBool(ctx, !a || CRYPTO_memcmp(left, right, a) == 0);
}

typedef struct { JSContext *ctx; JSValue list; uint32_t index; } Algorithms;
static void add_algorithm(const char *name, void *data) {
    Algorithms *a = data;
    if (name && *name && (*name < '0' || *name > '9') && strcmp(name, "NULL"))
        JS_SetPropertyUint32(a->ctx, a->list, a->index++, JS_NewString(a->ctx, name));
}

static void add_digest(EVP_MD *md, void *data) {
    EVP_MD_names_do_all(md, add_algorithm, data);
}

static JSValue crypto_hash_names(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    Algorithms a = { ctx, JS_NewArray(ctx), 0 };
    EVP_MD_do_all_provided(NULL, add_digest, &a);
    return a.list;
}

int nm_install_crypto(JSContext *ctx, JSValueConst host) {
    uv_once(&once, register_digest);
    JSRuntime *rt = JS_GetRuntime(ctx);
    const JSClassDef def = {.class_name = "Digest", .finalizer = finalize_digest};
    if (!JS_IsRegisteredClass(rt, digest_class) && JS_NewClass(rt, digest_class, &def) < 0) return -1;
    const struct { const char *name; JSCFunction *fn; int argc; } methods[] = {
        {"digestBegin", digest_begin, 2}, {"digestStep", digest_step, 3},
        {"randomBytes", crypto_random, 1}, {"randomInt", crypto_integer, 1},
        {"timingSafeEqual", crypto_equal, 2}, {"hashNames", crypto_hash_names, 0}
    };
    for (size_t i = 0; i < sizeof(methods)/sizeof(*methods); ++i)
        if (nm_bind(ctx, host, methods[i].name, methods[i].fn, methods[i].argc) < 0) return -1;
    return 0;
}
