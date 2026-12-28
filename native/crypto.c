/* Provider-owned digest, HMAC, random and constant-time operations.
 * No state or key material leaves the owning JS runtime. */
#include "host.h"
#include <openssl/crypto.h>
#include <openssl/core_names.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/evperr.h>
#include <openssl/rand.h>
#include <openssl/proverr.h>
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

static JSClassID digest_class, secret_class, stream_cipher_class;
static uv_once_t once = UV_ONCE_INIT;

static void register_classes(void) {
    JS_NewClassID(&digest_class);
    JS_NewClassID(&secret_class);
    JS_NewClassID(&stream_cipher_class);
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

static JSValue provider_error(JSContext *ctx, const char *code, unsigned long error) {
    char message[256];
    ERR_error_string_n(error, message, sizeof(message));
    return fail(ctx, code, message);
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

/* OpenSSL publishes some aliases through its legacy name registry and
 * others through the provider. Always fetch an implementation using the
 * active provider properties, even when the alias came from the registry. */
static const char *digest_name(const char *name) {
    const EVP_MD *legacy = EVP_get_digestbyname(name);
    const char *canonical = legacy ? EVP_MD_get0_name(legacy) : NULL;
    return canonical ? canonical : name;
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
        EVP_MD *md = EVP_MD_fetch(NULL, digest_name(name), NULL);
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
                OSSL_PARAM_construct_utf8_string(OSSL_MAC_PARAM_DIGEST, (char *)digest_name(name), 0),
                OSSL_PARAM_construct_end()
            };
            ok = d->mac && EVP_MAC_init(d->mac, key ? key : (const unsigned char *)"", length, params) == 1;
        }
    }
    if (!ok) {
        unsigned long error = ERR_peek_last_error();
        EVP_MD *known = JS_IsNull(argv[1]) ? NULL : EVP_MD_fetch(NULL, digest_name(name), NULL);
        JS_FreeCString(ctx, name);
        dispose_digest(d);
        if (known) {
            EVP_MD_free(known);
            return provider_error(ctx, NULL, error);
        }
        return fail(ctx, NULL, JS_IsNull(argv[1]) ? "Digest method not supported" : "Invalid digest");
    }
    JS_FreeCString(ctx, name);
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
    const EVP_MD *md = d->md ? EVP_MD_CTX_get0_md(d->md) : NULL;
    const int xof = md && (EVP_MD_get_flags(md) & EVP_MD_FLAG_XOF);
    size_t capacity;
    if (d->mac) {
        capacity = EVP_MAC_CTX_get_mac_size(d->mac);
    } else {
        int size = EVP_MD_CTX_get_size(d->md);
        // OpenSSL 3.4+ can report an unspecified XOF size until the caller
        // supplies one. Keep Node's default lengths, including for aliases
        // and copies, without converting an error sentinel to size_t.
        if (size <= 0 && xof && requested < 0) {
            if (EVP_MD_is_a(md, "SHAKE-128")) size = 16;
            else if (EVP_MD_is_a(md, "SHAKE-256")) size = 32;
        }
        if (size < 0 && !(xof && requested >= 0))
            return fail(ctx, "ERR_CRYPTO_HASH_FINAL_FAILED", "Invalid digest size");
        capacity = size > 0 ? (size_t)size : 0;
    }
    if (requested >= 0) {
        if ((!xof && (uint64_t)requested != capacity) || requested > INT_MAX)
            return provider_error(ctx, "ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH",
                                  ERR_PACK(ERR_LIB_EVP, 0, EVP_R_NOT_XOF_OR_INVALID_LENGTH));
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

#include "crypto_work.h"
#include "crypto_kdf.h"
#include "crypto_web.h"
#include "crypto_keygen.h"
#include "crypto_cipher.h"

static JSValue crypto_fips(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    return JS_NewInt32(ctx, EVP_default_properties_is_fips_enabled(NULL) ? 1 : 0);
}

static JSValue crypto_random(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "Missing output buffer");
    size_t length;
    uint8_t *data = JS_GetArrayBuffer(ctx, &length, argv[0]);
    if (!data && JS_HasException(ctx)) return JS_EXCEPTION;
    int32_t offset = 0, size = 0;
    if (argc >= 3) {
        if (JS_ToInt32(ctx, &offset, argv[1]) < 0 || JS_ToInt32(ctx, &size, argv[2]) < 0)
            return JS_EXCEPTION;
        if (offset < 0 || size < 0 || (size_t)offset > length || (size_t)size > length - offset)
            return JS_ThrowRangeError(ctx, "Invalid random fill bounds");
        length = (size_t)size;
    }
    if (length && RAND_bytes_ex(NULL, data + offset, length, 0) != 1)
        return fail(ctx, "ERR_CRYPTO_OPERATION_FAILED", "Unable to generate random bytes");
    return JS_UNDEFINED;
}

/* Consume one six-byte sample from the RAND_bytes pool. Discard the
 * incomplete interval at the end of the domain to avoid modulo bias. */
static JSValue crypto_integer(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    int64_t width;
    int32_t offset;
    if (argc < 3) return JS_ThrowTypeError(ctx, "Missing random sample");
    if (JS_ToInt64(ctx, &width, argv[0]) < 0 || JS_ToInt32(ctx, &offset, argv[2]) < 0)
        return JS_EXCEPTION;
    size_t length;
    uint8_t *bytes = JS_GetArrayBuffer(ctx, &length, argv[1]);
    if (!bytes && JS_HasException(ctx)) return JS_EXCEPTION;
    const uint64_t limit = (UINT64_C(1) << 48) - 1;
    if (width <= 0 || (uint64_t)width > limit || offset < 0 ||
        (size_t)offset > length || length - (size_t)offset < 6)
        return JS_ThrowRangeError(ctx, "Invalid random sample");
    uint64_t draw = 0;
    for (int i = 0; i < 6; i++) draw = (draw << 8) | bytes[offset + i];
    OPENSSL_cleanse(bytes + offset, 6);
    if (draw >= limit - (limit % width)) return JS_NewInt32(ctx, -1);
    return JS_NewInt64(ctx, (int64_t)(draw % width));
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

static void add_provider_name(const char *name, void *data) {
    if (!name || !*name || strspn(name, "0123456789.") == strlen(name)) return;
    Algorithms *a = data;
    char *lower = OPENSSL_strdup(name);
    if (!lower) return;
    for (char *c = lower; *c; ++c)
        if (*c >= 'A' && *c <= 'Z') *c += 'a' - 'A';
    if (strcmp(lower, "null"))
        JS_SetPropertyUint32(a->ctx, a->list, a->index++, JS_NewString(a->ctx, lower));
    OPENSSL_free(lower);
}

static void add_legacy_name(const EVP_MD *legacy, const char *from, const char *to, void *data) {
    if (!from) return;
    EVP_MD *md = EVP_MD_fetch(NULL, digest_name(from), NULL);
    if (md && EVP_MD_get_size(md) > 0) add_algorithm(from, data);
    EVP_MD_free(md);
    ERR_clear_error();
}

static void add_digest(EVP_MD *md, void *data) {
    EVP_MD_names_do_all(md, add_provider_name, data);
}

static JSValue crypto_hash_names(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    Algorithms a = { ctx, JS_NewArray(ctx), 0 };
    EVP_MD_do_all_sorted(add_legacy_name, &a);
    EVP_MD_do_all_provided(NULL, add_digest, &a);
    return a.list;
}

#include "crypto_stream.h"

int nm_install_crypto(JSContext *ctx, JSValueConst host) {
    uv_once(&once, register_classes);
    JSRuntime *rt = JS_GetRuntime(ctx);
    const JSClassDef def = {.class_name = "Digest", .finalizer = finalize_digest};
    const JSClassDef stream_cipher = {.class_name = "CipherBase", .finalizer = finalize_stream_cipher};
    const JSClassDef secret = {.class_name = "SecretKey", .finalizer = finalize_secret};
    if (!JS_IsRegisteredClass(rt, stream_cipher_class) && JS_NewClass(rt, stream_cipher_class, &stream_cipher) < 0) return -1;
    if (!JS_IsRegisteredClass(rt, digest_class) && JS_NewClass(rt, digest_class, &def) < 0) return -1;
    if (!JS_IsRegisteredClass(rt, secret_class) && JS_NewClass(rt, secret_class, &secret) < 0) return -1;
    const struct { const char *name; JSCFunction *fn; int argc; } methods[] = {
        {"cipherOpen", cipher_open, 7}, {"cipherStep", cipher_step, 4},
        {"cipherInfo", cipher_info, 1}, {"cipherNames", cipher_names, 0},
        {"digestBegin", digest_begin, 2}, {"digestStep", digest_step, 3},
        {"secretKey", secret_key, 1}, {"secretGenerate", secret_generate, 1},
        {"secretSize", secret_size, 1}, {"keyPair", crypto_keypair, 5},
        {"secretGenerateAsync", secret_generate_async, 2}, {"cipher", crypto_cipher, 9},
        {"secretEqual", secret_equal, 2}, {"secretExport", secret_export, 1},
        {"getFips", crypto_fips, 0}, {"digestAsync", web_digest_async, 4},
        {"pbkdf2", crypto_pbkdf2, 6}, {"hkdf", crypto_hkdf, 6}, {"scrypt", crypto_scrypt, 8},
        {"randomBytes", crypto_random, 3}, {"randomBytesAsync", crypto_random_async, 2},
        {"randomInt", crypto_integer, 3},
        {"timingSafeEqual", crypto_equal, 2}, {"hashNames", crypto_hash_names, 0}
    };
    for (size_t i = 0; i < sizeof(methods)/sizeof(*methods); ++i)
        if (nm_bind(ctx, host, methods[i].name, methods[i].fn, methods[i].argc) < 0) return -1;
    return 0;
}
