/* BufferSource inputs are snapshotted before scheduling. No result is
 * published until the provider accepts the final block and any AEAD tag. */
typedef enum { AES_CTR, AES_CBC, AES_GCM, AES_OCB, AES_KW } CipherMode;
typedef struct {
    CryptoWork work;
    EVP_CIPHER *cipher;
    CipherMode mode;
    int encrypt, key_len, input_len, iv_len, aad_len, tag_len, counter_bits;
    int ok, written;
    size_t allocation;
    unsigned char *key, *iv, *aad, *input, *output;
    unsigned char storage[];
} CipherOperation;

static void cipher_dispose(CryptoWork *work) {
    CipherOperation *job = (CipherOperation *)work;
    EVP_CIPHER_free(job->cipher);
    OPENSSL_clear_free(job, job->allocation);
}

/* EVP increments the entire counter. At the Web Crypto field boundary
 * restart the provider with the same prefix and the low field reset. */
static int cipher_ctr(CipherOperation *job, EVP_CIPHER_CTX *ctx) {
    int bits = job->counter_bits;
    if (job->iv_len != 16 || bits < 1 || bits > 128) return 0;
    size_t blocks = ((size_t)job->input_len + 15) / 16;
    if (bits < 32 && blocks > (1u << bits)) return 0;
    unsigned char reset[16];
    memcpy(reset, job->iv, sizeof(reset));
    size_t remaining = 0;
    for (int i = bits - 1; i >= 0; --i) {
        unsigned char mask = (unsigned char)(1u << (i % 8));
        int index = 15 - i / 8;
        if (remaining < blocks)
            remaining = remaining * 2 + ((job->iv[index] & mask) == 0);
        reset[index] &= (unsigned char)~mask;
    }
    ++remaining;
    int first = remaining < blocks ? (int)(remaining * 16) : job->input_len;
    int n = 0;
    if (EVP_CipherInit_ex2(ctx, job->cipher, job->key, job->iv, job->encrypt, NULL) != 1 ||
        EVP_CipherUpdate(ctx, job->output, &n, job->input, first) != 1 || n != first)
        return 0;
    if (first < job->input_len &&
        (EVP_CipherInit_ex2(ctx, NULL, NULL, reset, job->encrypt, NULL) != 1 ||
         EVP_CipherUpdate(ctx, job->output + first, &n, job->input + first, job->input_len - first) != 1 ||
         n != job->input_len - first)) return 0;
    job->written = job->input_len;
    return EVP_CipherFinal_ex(ctx, job->output + job->written, &n) == 1 && n == 0;
}

static int cipher_apply(CipherOperation *job, EVP_CIPHER_CTX *ctx) {
    if (job->mode == AES_CTR) return cipher_ctr(job, ctx);
    int aead = job->mode == AES_GCM || job->mode == AES_OCB;
    int size = job->input_len, tag = job->tag_len;
    if (job->mode == AES_KW) {
        if (size % 8 != 0 || size < (job->encrypt ? 16 : 24)) return 0;
        EVP_CIPHER_CTX_set_flags(ctx, EVP_CIPHER_CTX_FLAG_WRAP_ALLOW);
    } else if (job->mode == AES_CBC && job->iv_len != 16) return 0;
    if (EVP_CipherInit_ex2(ctx, job->cipher, NULL, NULL, job->encrypt, NULL) != 1) return 0;
    if (aead) {
        if (tag < 4 || tag > 16 || (!job->encrypt && size < tag) || !job->iv_len)
            return 0;
        if (EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_AEAD_SET_IVLEN, job->iv_len, NULL) != 1)
            return 0;
        if (job->mode == AES_OCB && EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_AEAD_SET_TAG, tag, NULL) != 1)
            return 0;
    }
    if (EVP_CipherInit_ex2(ctx, NULL, job->key, job->mode == AES_KW ? NULL : job->iv,
                           job->encrypt, NULL) != 1) return 0;
    int n = 0;
    if (aead) {
        if (!job->encrypt) {
            size -= tag;
            if (EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_AEAD_SET_TAG, tag, job->input + size) != 1)
                return 0;
        }
        if (job->aad_len && EVP_CipherUpdate(ctx, NULL, &n, job->aad, job->aad_len) != 1)
            return 0;
    }
    if (EVP_CipherUpdate(ctx, job->output, &n, job->input, size) != 1) return 0;
    job->written = n;
    if (EVP_CipherFinal_ex(ctx, job->output + job->written, &n) != 1) return 0;
    job->written += n;
    if (aead && job->encrypt) {
        if (EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_AEAD_GET_TAG, tag, job->output + job->written) != 1)
            return 0;
        job->written += tag;
    }
    return 1;
}

static void cipher_run(uv_work_t *request) {
    CipherOperation *job = request->data;
    ERR_clear_error();
    EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
    job->ok = ctx && cipher_apply(job, ctx);
    EVP_CIPHER_CTX_free(ctx);
    ERR_clear_error();
}

static JSValue cipher_finish(JSContext *ctx, CryptoWork *work) {
    CipherOperation *job = (CipherOperation *)work;
    if (!job->ok) return fail(ctx, "ERR_CRYPTO_OPERATION_FAILED", "Cipher operation failed");
    return JS_NewArrayBufferCopy(ctx, job->output, job->written);
}

static JSValue crypto_cipher(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    static const char *const suffix[] = {"CTR", "CBC", "GCM", "OCB", "WRAP"};
    if (argc < 9 || !JS_IsFunction(ctx, argv[8]))
        return JS_ThrowTypeError(ctx, "Invalid cipher request");
    int32_t mode, tag, counter;
    if (JS_ToInt32(ctx, &mode, argv[0]) < 0 || JS_ToInt32(ctx, &tag, argv[5]) < 0 ||
        JS_ToInt32(ctx, &counter, argv[6]) < 0) return JS_EXCEPTION;
    Secret *key = JS_GetOpaque2(ctx, argv[1], secret_class);
    if (!key) return JS_EXCEPTION;
    if (mode < AES_CTR || mode > AES_KW ||
        (key->size != 16 && key->size != 24 && key->size != 32))
        return JS_ThrowRangeError(ctx, "Invalid AES parameters");
    const uint8_t *input[3];
    size_t lens[3] = {0}, size = sizeof(CipherOperation) + key->size + 2 * EVP_MAX_BLOCK_LENGTH;
    for (int i = 0; i < 3; ++i) {
        input[i] = JS_GetArrayBuffer(ctx, &lens[i], argv[2+i]);
        if (!input[i] && JS_HasException(ctx)) return JS_EXCEPTION;
        size_t count = i == 0 ? 2 : 1;
        if (lens[i] > INT_MAX - 2 * EVP_MAX_BLOCK_LENGTH || lens[i] > (SIZE_MAX - size) / count)
            return JS_ThrowRangeError(ctx, "Cipher input too large");
        size += count * lens[i];
    }
    char name[32];
    snprintf(name, sizeof(name), "AES-%u-%s", (unsigned)(8 * key->size), suffix[mode]);
    CipherOperation *job = OPENSSL_malloc(size);
    if (!job) return JS_ThrowOutOfMemory(ctx);
    memset(job, 0, sizeof(*job));
    job->allocation = size;
    ERR_clear_error();
    job->cipher = EVP_CIPHER_fetch(NULL, name, NULL);
    if (!job->cipher) {
        cipher_dispose(&job->work);
        return fail(ctx, "ERR_CRYPTO_UNKNOWN_CIPHER", "Unsupported cipher");
    }
    job->mode = (CipherMode)mode;
    job->encrypt = JS_ToBool(ctx, argv[7]);
    job->tag_len = tag;
    job->counter_bits = counter;
    job->key_len = (int)key->size;
    job->input_len = (int)lens[0];
    job->iv_len = (int)lens[1];
    job->aad_len = (int)lens[2];
    job->key = job->storage;
    job->input = job->key + job->key_len;
    job->iv = job->input + job->input_len;
    job->aad = job->iv + job->iv_len;
    job->output = job->aad + job->aad_len;
    memcpy(job->key, key->bytes, key->size);
    if (lens[0]) memcpy(job->input, input[0], lens[0]);
    if (lens[1]) memcpy(job->iv, input[1], lens[1]);
    if (lens[2]) memcpy(job->aad, input[2], lens[2]);
    return queue_crypto_work(ctx, &job->work, argv[8], "cipher", cipher_run,
                             cipher_finish, cipher_dispose);
}
