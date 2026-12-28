/* Web Crypto digest jobs copy the input before returning to JS. Both
 * provider execution and storage ownership follow the shared libuv path. */
typedef struct {
    CryptoWork work;
    EVP_MD *md;
    size_t input_size, length;
    int xof, ok;
    unsigned char data[];
} WebDigest;

static void web_digest_dispose(CryptoWork *work) {
    WebDigest *job = (WebDigest *)work;
    EVP_MD_free(job->md);
    OPENSSL_clear_free(job, sizeof(*job) + job->input_size + job->length);
}

static void web_digest_run(uv_work_t *request) {
    WebDigest *job = request->data;
    unsigned char *out = job->data + job->input_size;
    ERR_clear_error();
    EVP_MD_CTX *ctx = EVP_MD_CTX_new();
    if (ctx && EVP_DigestInit_ex2(ctx, job->md, NULL) == 1 &&
        EVP_DigestUpdate(ctx, job->data, job->input_size) == 1) {
        if (job->xof) job->ok = EVP_DigestFinalXOF(ctx, out, job->length);
        else {
            unsigned int written = 0;
            job->ok = EVP_DigestFinal_ex(ctx, out, &written) == 1 && written == job->length;
        }
    }
    EVP_MD_CTX_free(ctx);
    ERR_clear_error();
}

static JSValue web_digest_finish(JSContext *ctx, CryptoWork *work) {
    WebDigest *job = (WebDigest *)work;
    if (!job->ok) return fail(ctx, "ERR_CRYPTO_OPERATION_FAILED", "Digest operation failed");
    return JS_NewArrayBufferCopy(ctx, job->data + job->input_size, job->length);
}

static JSValue web_digest_async(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 4 || !JS_IsFunction(ctx, argv[3]))
        return JS_ThrowTypeError(ctx, "Invalid digest request");
    int32_t length;
    if (JS_ToInt32(ctx, &length, argv[2]) < 0) return JS_EXCEPTION;
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    ERR_clear_error();
    EVP_MD *md = EVP_MD_fetch(NULL, name, NULL);
    JS_FreeCString(ctx, name);
    if (!md) return fail(ctx, "ERR_CRYPTO_INVALID_DIGEST", "Unsupported digest");
    int xof = (EVP_MD_get_flags(md) & EVP_MD_FLAG_XOF) != 0;
    if (!xof) length = EVP_MD_get_size(md);
    size_t size = 0;
    const uint8_t *bytes = JS_GetArrayBuffer(ctx, &size, argv[1]);
    if (!bytes && JS_HasException(ctx)) {
        EVP_MD_free(md);
        return JS_EXCEPTION;
    }
    if (length < 0 || (!xof && !length) || size > INT_MAX ||
        size > SIZE_MAX - sizeof(WebDigest) - (size_t)length) {
        EVP_MD_free(md);
        return JS_ThrowRangeError(ctx, "Invalid digest size");
    }
    WebDigest *job = OPENSSL_malloc(sizeof(*job) + size + (size_t)length);
    if (!job) {
        EVP_MD_free(md);
        return JS_ThrowOutOfMemory(ctx);
    }
    memset(job, 0, sizeof(*job));
    job->md = md;
    job->input_size = size;
    job->length = (size_t)length;
    job->xof = xof;
    if (size) memcpy(job->data, bytes, size);
    return queue_crypto_work(ctx, &job->work, argv[3], "digest", web_digest_run,
                             web_digest_finish, web_digest_dispose);
}
