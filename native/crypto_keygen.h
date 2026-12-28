/* Provider-managed key generation. A public handle is created by decoding
 * the SPKI in x509.c and never holds a reference to the private EVP_PKEY. */
#include "x509.h"
#include <openssl/rsa.h>

typedef struct {
    CryptoWork work;
    EVP_PKEY_CTX *ctx;
    EVP_PKEY *pair;
    int length, ok;
    unsigned char bytes[];
} KeyGeneration;

static void keygen_dispose(CryptoWork *work) {
    KeyGeneration *job = (KeyGeneration *)work;
    EVP_PKEY_CTX_free(job->ctx);
    EVP_PKEY_free(job->pair);
    OPENSSL_clear_free(job, sizeof(*job) + (size_t)job->length);
}

static void keygen_run(uv_work_t *request) {
    KeyGeneration *job = request->data;
    ERR_clear_error();
    if (job->ctx) job->ok = EVP_PKEY_generate(job->ctx, &job->pair);
    else job->ok = RAND_bytes_ex(NULL, job->bytes, (size_t)job->length, 0);
    ERR_clear_error();
}

static JSValue keygen_finish(JSContext *ctx, CryptoWork *work) {
    KeyGeneration *job = (KeyGeneration *)work;
    if (job->ok != 1) return fail(ctx, "ERR_CRYPTO_OPERATION_FAILED", "Key generation failed");
    if (!job->ctx) return create_secret(ctx, job->bytes, (size_t)job->length);
    EVP_PKEY *key = job->pair;
    job->pair = NULL;
    return nm_wrap_keypair(ctx, key);
}

static JSValue start_keygen(JSContext *ctx, EVP_PKEY_CTX *keyctx, int size, JSValueConst callback) {
    KeyGeneration *job = OPENSSL_malloc(sizeof(*job) + (size_t)size);
    if (!job) {
        EVP_PKEY_CTX_free(keyctx);
        return JS_ThrowOutOfMemory(ctx);
    }
    memset(job, 0, sizeof(*job));
    job->ctx = keyctx;
    job->length = size;
    if (JS_IsNull(callback)) {
        job->work.request.data = job;
        keygen_run(&job->work.request);
        JSValue result = keygen_finish(ctx, &job->work);
        keygen_dispose(&job->work);
        return result;
    }
    return queue_crypto_work(ctx, &job->work, callback, keyctx ? "generateKeyPair" : "generateKey",
                             keygen_run, keygen_finish, keygen_dispose);
}

static JSValue secret_generate_async(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2 || !JS_IsFunction(ctx, argv[1]))
        return JS_ThrowTypeError(ctx, "Invalid key generation request");
    int32_t size;
    if (JS_ToInt32(ctx, &size, argv[0]) < 0) return JS_EXCEPTION;
    if (size <= 0 || (size_t)size > SIZE_MAX - sizeof(KeyGeneration))
        return JS_ThrowRangeError(ctx, "Invalid key length");
    return start_keygen(ctx, NULL, size, argv[1]);
}

static JSValue crypto_keypair(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 5 || !(JS_IsNull(argv[4]) || JS_IsFunction(ctx, argv[4])))
        return JS_ThrowTypeError(ctx, "Invalid key pair request");
    int32_t bits;
    uint32_t exponent;
    if (JS_ToInt32(ctx, &bits, argv[2]) < 0 || JS_ToUint32(ctx, &exponent, argv[3]) < 0)
        return JS_EXCEPTION;
    const char *algorithm = JS_ToCString(ctx, argv[0]);
    if (!algorithm) return JS_EXCEPTION;
    int rsa = !strcmp(algorithm, "RSA") || !strcmp(algorithm, "RSA-PSS");
    int ec = !strcmp(algorithm, "EC");
    ERR_clear_error();
    EVP_PKEY_CTX *keyctx = EVP_PKEY_CTX_new_from_name(NULL, algorithm, NULL);
    JS_FreeCString(ctx, algorithm);
    int ok = keyctx && EVP_PKEY_keygen_init(keyctx) > 0;
    if (ok && ec) {
        const char *curve = JS_ToCString(ctx, argv[1]);
        if (!curve) {
            EVP_PKEY_CTX_free(keyctx);
            return JS_EXCEPTION;
        }
        ok = EVP_PKEY_CTX_set_group_name(keyctx, curve) > 0;
        JS_FreeCString(ctx, curve);
    } else if (ok && rsa) {
        BIGNUM *e = BN_new();
        ok = e && BN_set_word(e, exponent) && EVP_PKEY_CTX_set_rsa_keygen_bits(keyctx, bits) > 0 &&
            EVP_PKEY_CTX_set1_rsa_keygen_pubexp(keyctx, e) > 0;
        BN_free(e);
    }
    if (!ok) {
        EVP_PKEY_CTX_free(keyctx);
        return fail(ctx, "ERR_CRYPTO_OPERATION_FAILED", "Key pair initialization failed");
    }
    return start_keygen(ctx, keyctx, 0, argv[4]);
}
