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

/* A secret key is copied once on import. Neither property enumeration nor
 * HMAC operations create a JS-visible copy of its bytes. */
typedef struct {
    size_t size;
    unsigned char bytes[];
} Secret;

static JSClassID digest_class, secret_class;
static uv_once_t once = UV_ONCE_INIT;

static void register_classes(void) {
    JS_NewClassID(&digest_class);
    JS_NewClassID(&secret_class);
}

static void finalize_secret(JSRuntime *rt, JSValue obj) {
    Secret *key = JS_GetOpaque(obj, secret_class);
    if (key) OPENSSL_clear_free(key, sizeof(*key) + key->size);
}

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

static JSValue create_secret(JSContext *ctx, const unsigned char *data, size_t size) {
    if (size > SIZE_MAX - sizeof(Secret)) return JS_ThrowOutOfMemory(ctx);
    Secret *key = OPENSSL_malloc(sizeof(*key) + size);
    if (!key) return JS_ThrowOutOfMemory(ctx);
    key->size = size;
    if (size && data) memcpy(key->bytes, data, size);
    if (size && !data && RAND_priv_bytes_ex(NULL, key->bytes, size, 0) != 1) {
        OPENSSL_clear_free(key, sizeof(*key) + size);
        return fail(ctx, "ERR_CRYPTO_OPERATION_FAILED", "Secret key generation failed");
    }
    JSValue obj = JS_NewObjectClass(ctx, secret_class);
    if (JS_IsException(obj)) OPENSSL_clear_free(key, sizeof(*key) + size);
    else JS_SetOpaque(obj, key);
    return obj;
}

static JSValue secret_key(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "Missing key");
    size_t size = 0;
    unsigned char *data = JS_GetArrayBuffer(ctx, &size, argv[0]);
    if (!data && JS_HasException(ctx)) return JS_EXCEPTION;
    return create_secret(ctx, data, size);
}

static JSValue secret_generate(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "Missing key length");
    int32_t size;
    if (JS_ToInt32(ctx, &size, argv[0]) < 0) return JS_EXCEPTION;
    if (size < 1) return JS_ThrowRangeError(ctx, "Invalid key length");
    return create_secret(ctx, NULL, (size_t)size);
}

static JSValue secret_size(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "Missing key");
    Secret *key = JS_GetOpaque2(ctx, argv[0], secret_class);
    if (!key) return JS_EXCEPTION;
    return JS_NewInt64(ctx, (int64_t)key->size);
}

static JSValue secret_export(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "Missing key");
    Secret *key = JS_GetOpaque2(ctx, argv[0], secret_class);
    if (!key) return JS_EXCEPTION;
    return JS_NewArrayBufferCopy(ctx, key->bytes, key->size);
}

static JSValue secret_equal(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "Two keys required");
    Secret *a = JS_GetOpaque2(ctx, argv[0], secret_class);
    if (!a) return JS_EXCEPTION;
    Secret *b = JS_GetOpaque2(ctx, argv[1], secret_class);
    if (!b) return JS_EXCEPTION;
    return JS_NewBool(ctx, a->size == b->size && CRYPTO_memcmp(a->bytes, b->bytes, a->size) == 0);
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
        Secret *secret = JS_GetOpaque(argv[1], secret_class);
        size_t length = secret ? secret->size : 0;
        unsigned char *key = secret ? secret->bytes : JS_GetArrayBuffer(ctx, &length, argv[1]);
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
    if (op == 3) return JS_NewBool(ctx, xof);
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
    uv_once(&once, register_classes);
    JSRuntime *rt = JS_GetRuntime(ctx);
    const JSClassDef def = {.class_name = "Digest", .finalizer = finalize_digest};
    const JSClassDef secret = {.class_name = "SecretKey", .finalizer = finalize_secret};
    if (!JS_IsRegisteredClass(rt, digest_class) && JS_NewClass(rt, digest_class, &def) < 0) return -1;
    if (!JS_IsRegisteredClass(rt, secret_class) && JS_NewClass(rt, secret_class, &secret) < 0) return -1;
    const struct { const char *name; JSCFunction *fn; int argc; } methods[] = {
        {"digestBegin", digest_begin, 2}, {"digestStep", digest_step, 3},
        {"secretKey", secret_key, 1}, {"secretGenerate", secret_generate, 1},
        {"secretSize", secret_size, 1},
        {"secretEqual", secret_equal, 2}, {"secretExport", secret_export, 1},
        {"randomBytes", crypto_random, 1}, {"randomInt", crypto_integer, 1},
        {"timingSafeEqual", crypto_equal, 2}, {"hashNames", crypto_hash_names, 0}
    };
    for (size_t i = 0; i < sizeof(methods)/sizeof(*methods); ++i)
        if (nm_bind(ctx, host, methods[i].name, methods[i].fn, methods[i].argc) < 0) return -1;
    return 0;
}
