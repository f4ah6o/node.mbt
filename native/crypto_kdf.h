/* The worker receives an owned snapshot, never a pointer into a JS view.
 * Only the originating libuv loop may enter QuickJS or dispatch a callback. */
#include <openssl/kdf.h>

typedef enum { KDF_PBKDF2, KDF_HKDF, KDF_SCRYPT } KDFKind;

typedef struct {
    uint32_t cost, block_size, parallel;
    uint64_t maxmem;
} ScryptParams;

typedef struct {
    CryptoWork work;
    EVP_MD *digest;
    KDFKind kind;
    ScryptParams scrypt;
    int key_size, salt_size, info_size, iterations, length, ok;
    unsigned long error;
    size_t allocation;
    unsigned char data[];
} Derivation;

static void free_derivation(CryptoWork *work) {
    Derivation *job = (Derivation *)work;
    EVP_MD_free(job->digest);
    OPENSSL_clear_free(job, job->allocation);
}

static const char *derivation_name(KDFKind kind) {
    if (kind == KDF_SCRYPT) return "scrypt";
    return kind == KDF_HKDF ? "hkdf" : "pbkdf2";
}

static unsigned char *derivation_output(Derivation *job) {
    return job->data + job->key_size + job->salt_size + job->info_size;
}

static int derive_hkdf(Derivation *job, unsigned char *salt, unsigned char *result) {
    EVP_KDF *kdf = EVP_KDF_fetch(NULL, "HKDF", NULL);
    if (!kdf) return 0;
    EVP_KDF_CTX *ctx = EVP_KDF_CTX_new(kdf);
    EVP_KDF_free(kdf);
    if (!ctx) return 0;
    OSSL_PARAM params[] = {
        OSSL_PARAM_construct_utf8_string(OSSL_KDF_PARAM_DIGEST,
                                        (char *)EVP_MD_get0_name(job->digest), 0),
        OSSL_PARAM_construct_octet_string(OSSL_KDF_PARAM_KEY, job->data, job->key_size),
        OSSL_PARAM_construct_octet_string(OSSL_KDF_PARAM_SALT, salt, job->salt_size),
        OSSL_PARAM_construct_octet_string(OSSL_KDF_PARAM_INFO, salt + job->salt_size,
                                         job->info_size),
        OSSL_PARAM_construct_end()
    };
    int ok = EVP_KDF_derive(ctx, result, job->length, params);
    EVP_KDF_CTX_free(ctx);
    return ok;
}

static void derive(uv_work_t *request) {
    Derivation *job = request->data;
    unsigned char *salt = job->data + job->key_size;
    unsigned char *result = derivation_output(job);
    ERR_clear_error();
    if (job->kind == KDF_HKDF)
        job->ok = derive_hkdf(job, salt, result);
#ifndef OPENSSL_NO_SCRYPT
    else if (job->kind == KDF_SCRYPT)
        job->ok = EVP_PBE_scrypt((const char *)job->data, job->key_size,
                                 salt, job->salt_size, job->scrypt.cost,
                                 job->scrypt.block_size, job->scrypt.parallel,
                                 job->scrypt.maxmem, result, job->length);
#endif
    else
        job->ok = PKCS5_PBKDF2_HMAC((const char *)job->data, job->key_size,
                                    salt, job->salt_size, job->iterations, job->digest,
                                    job->length, result);
    job->error = ERR_peek_last_error();
    ERR_clear_error();
}

static JSValue derived_bytes(JSContext *ctx, CryptoWork *work) {
    Derivation *job = (Derivation *)work;
    if (job->ok != 1 || (!job->length && job->kind != KDF_SCRYPT)) {
        if (job->kind == KDF_SCRYPT) return fail(ctx, NULL, "Scrypt derivation failed");
        if (job->kind == KDF_HKDF) return fail(ctx, NULL, "HKDF derivation failed");
        const char *code = NULL;
        if (ERR_GET_LIB(job->error) == ERR_LIB_PROV &&
            ERR_GET_REASON(job->error) == PROV_R_XOF_DIGESTS_NOT_ALLOWED)
            code = "ERR_OSSL_XOF_DIGESTS_NOT_ALLOWED";
        return fail(ctx, code, "PBKDF2 derivation failed");
    }
    return JS_NewArrayBufferCopy(ctx, derivation_output(job), job->length);
}

/* PBKDF2 / HKDF use key, salt, iterations or info, length, digest, callback.
 * Scrypt uses password, salt, N, r, p, maxmem, length, callback.
 * Null (unknown digest), false (HKDF length) and string (scrypt provider
 * detail) all report invalid requests before the async resource is created. */
static JSValue derive_start(JSContext *ctx, int argc, JSValueConst *argv, KDFKind kind) {
    int last = kind == KDF_SCRYPT ? 7 : 5;
    if (argc <= last || !(JS_IsNull(argv[last]) || JS_IsFunction(ctx, argv[last])))
        return JS_ThrowTypeError(ctx, "Invalid derivation request");
    int32_t iterations = 1, length;
    if (JS_ToInt32(ctx, &length, argv[kind == KDF_SCRYPT ? 6 : 3]) < 0) return JS_EXCEPTION;
    ScryptParams scrypt = {0};
    if (kind == KDF_SCRYPT) {
#ifdef OPENSSL_NO_SCRYPT
        return fail(ctx, "ERR_CRYPTO_SCRYPT_NOT_SUPPORTED", "Scrypt algorithm not supported");
#else
        int64_t limit;
        if (JS_ToUint32(ctx, &scrypt.cost, argv[2]) < 0 ||
            JS_ToUint32(ctx, &scrypt.block_size, argv[3]) < 0 ||
            JS_ToUint32(ctx, &scrypt.parallel, argv[4]) < 0 ||
            JS_ToInt64(ctx, &limit, argv[5]) < 0) return JS_EXCEPTION;
        if (limit <= 0) return JS_ThrowRangeError(ctx, "Invalid memory limit");
        scrypt.maxmem = (uint64_t)limit;
        // A null output asks the provider to check N, r, p and maxmem
        // without deriving any bytes. An invalid request throws synchronously.
        ERR_clear_error();
        int valid = EVP_PBE_scrypt(NULL, 0, NULL, 0, scrypt.cost, scrypt.block_size,
                                   scrypt.parallel, scrypt.maxmem, NULL, 0);
        unsigned long error = ERR_peek_last_error();
        ERR_clear_error();
        if (valid != 1) {
            char detail[256] = {0};
            if (error) ERR_error_string_n(error, detail, sizeof(detail));
            return JS_NewString(ctx, detail);
        }
#endif
    }
    size_t key_size = 0, salt_size = 0, info_size = 0;
    const uint8_t *key, *info = NULL;
    Secret *secret = JS_GetOpaque(argv[0], secret_class);
    if (secret) {
        key = secret->bytes;
        key_size = secret->size;
    } else {
        key = JS_GetArrayBuffer(ctx, &key_size, argv[0]);
        if (!key && JS_HasException(ctx)) return JS_EXCEPTION;
    }
    const uint8_t *salt = JS_GetArrayBuffer(ctx, &salt_size, argv[1]);
    if (!salt && JS_HasException(ctx)) return JS_EXCEPTION;
    if (kind == KDF_HKDF) {
        info = JS_GetArrayBuffer(ctx, &info_size, argv[2]);
        if (!info && JS_HasException(ctx)) return JS_EXCEPTION;
    } else if (kind == KDF_PBKDF2 && JS_ToInt32(ctx, &iterations, argv[2]) < 0) {
        return JS_EXCEPTION;
    }
    if (key_size > INT_MAX || salt_size > INT_MAX || info_size > 1024 ||
        iterations < 1 || length < 0 ||
        key_size > SIZE_MAX - sizeof(Derivation) - salt_size - info_size ||
        (size_t)length > SIZE_MAX - sizeof(Derivation) - key_size - salt_size - info_size)
        return JS_ThrowRangeError(ctx, "Invalid derivation parameters");

    EVP_MD *md = NULL;
    if (kind != KDF_SCRYPT) {
        const char *name = JS_ToCString(ctx, argv[4]);
        if (!name) return JS_EXCEPTION;
        ERR_clear_error();
        md = EVP_MD_fetch(NULL, digest_name(name), NULL);
        JS_FreeCString(ctx, name);
        // XOFs are known digests even though they have no fixed size. The
        // provider reports their incompatibility as a derivation failure.
        if (!md || (EVP_MD_get_size(md) <= 0 && !(EVP_MD_get_flags(md) & EVP_MD_FLAG_XOF))) {
            EVP_MD_free(md);
            ERR_clear_error();
            return JS_NULL;
        }
    }
    if (kind == KDF_HKDF) {
        // Node's synchronous jobs use a fetched digest. Async jobs use the
        // legacy descriptor, which carries a default size even for SHAKE.
        const EVP_MD *legacy = JS_IsNull(argv[last]) ? NULL : EVP_get_digestbyname(EVP_MD_get0_name(md));
        int width = EVP_MD_get_size(legacy ? legacy : md);
        if (width < 0 || length > 255 * width) {
            EVP_MD_free(md);
            return JS_FALSE;
        }
    }
    size_t allocation = sizeof(Derivation) + key_size + salt_size + info_size + (size_t)length;
    Derivation *job = OPENSSL_malloc(allocation);
    if (!job) {
        EVP_MD_free(md);
        return JS_ThrowOutOfMemory(ctx);
    }
    memset(job, 0, sizeof(*job));
    job->allocation = allocation;
    job->work.request.data = job;
    job->digest = md;
    job->kind = kind;
    job->scrypt = scrypt;
    job->iterations = iterations;
    job->length = length;
    job->key_size = (int)key_size;
    job->salt_size = (int)salt_size;
    job->info_size = (int)info_size;
    if (key_size) memcpy(job->data, key, key_size);
    if (salt_size) memcpy(job->data + key_size, salt, salt_size);
    if (info_size) memcpy(job->data + key_size + salt_size, info, info_size);
    if (JS_IsNull(argv[last])) {
        derive(&job->work.request);
        JSValue result = derived_bytes(ctx, &job->work);
        free_derivation(&job->work);
        return result;
    }
    return queue_crypto_work(ctx, &job->work, argv[last], derivation_name(kind), derive,
                             derived_bytes, free_derivation);
}

static JSValue crypto_pbkdf2(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    return derive_start(ctx, argc, argv, KDF_PBKDF2);
}

static JSValue crypto_hkdf(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    return derive_start(ctx, argc, argv, KDF_HKDF);
}

static JSValue crypto_scrypt(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    return derive_start(ctx, argc, argv, KDF_SCRYPT);
}
