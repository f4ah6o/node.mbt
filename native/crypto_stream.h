/* Streaming Cipheriv and Decipheriv use an EVP context owned by one realm.
 * Web Crypto's authenticated one-shot jobs have separate completion rules. */
#include <openssl/objects.h>
#include <openssl/params.h>
#include <stdio.h>

static int usable_cipher(const EVP_CIPHER *cipher) {
    if (!cipher || EVP_CIPHER_is_a(cipher, "NULL")) return 0;
    const char *name = EVP_CIPHER_get0_name(cipher);
    /* Combined TLS record ciphers require record-layer controls. */
    return name && !strstr(name, "CBC-HMAC") && !strstr(name, "cbc-hmac");
}

static EVP_CIPHER *load_cipher(JSContext *ctx, JSValueConst selector) {
    const char *lookup = NULL;
    const char *allocated = NULL;
    if (JS_IsNumber(selector)) {
        int32_t nid;
        if (JS_ToInt32(ctx, &nid, selector) < 0) return NULL;
        if (nid > 0) lookup = OBJ_nid2sn(nid);
    } else if (JS_IsString(selector)) {
        size_t bytes;
        allocated = JS_ToCStringLen(ctx, &bytes, selector);
        if (!allocated) return NULL;
        if (strlen(allocated) == bytes) lookup = allocated;
    }
    EVP_CIPHER *cipher = lookup ? EVP_CIPHER_fetch(NULL, lookup, NULL) : NULL;
    if (allocated) JS_FreeCString(ctx, allocated);
    if (!usable_cipher(cipher)) {
        EVP_CIPHER_free(cipher);
        cipher = NULL;
    }
    ERR_clear_error();
    return cipher;
}

static void add_cipher(EVP_CIPHER *cipher, void *data) {
    if (usable_cipher(cipher)) EVP_CIPHER_names_do_all(cipher, add_provider_name, data);
}

static JSValue cipher_names(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    Algorithms a = {ctx, JS_NewArray(ctx), 0};
    if (JS_IsException(a.list)) return JS_EXCEPTION;
    EVP_CIPHER_do_all_provided(NULL, add_cipher, &a);
    ERR_clear_error();
    return a.list;
}

static const char *cipher_mode_name(int mode) {
    switch (mode) {
    case EVP_CIPH_ECB_MODE: return "ecb";
    case EVP_CIPH_CBC_MODE: return "cbc";
    case EVP_CIPH_CFB_MODE: return "cfb";
    case EVP_CIPH_OFB_MODE: return "ofb";
    case EVP_CIPH_CTR_MODE: return "ctr";
    case EVP_CIPH_GCM_MODE: return "gcm";
    case EVP_CIPH_CCM_MODE: return "ccm";
    case EVP_CIPH_XTS_MODE: return "xts";
    case EVP_CIPH_WRAP_MODE: return "wrap";
    case EVP_CIPH_OCB_MODE: return "ocb";
    case EVP_CIPH_SIV_MODE: return "siv";
#ifdef EVP_CIPH_GCM_SIV_MODE
    case EVP_CIPH_GCM_SIV_MODE: return "gcm-siv";
#endif
    default: return "stream";
    }
}

static JSValue cipher_info(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (!argc) return JS_UNDEFINED;
    EVP_CIPHER *cipher = load_cipher(ctx, argv[0]);
    if (!cipher) return JS_HasException(ctx) ? JS_EXCEPTION : JS_UNDEFINED;
    int nid = EVP_CIPHER_get_nid(cipher);
    int mode = EVP_CIPHER_get_mode(cipher);
    const char *name = nid ? OBJ_nid2sn(nid) : NULL;
    if (!name) name = EVP_CIPHER_get0_name(cipher);
    JSValue info = JS_NewObjectProto(ctx, JS_NULL);
    if (JS_IsException(info)) goto done;
    int iv = EVP_CIPHER_get_iv_length(cipher);
    int key = EVP_CIPHER_get_key_length(cipher);
    int block = EVP_CIPHER_get_block_size(cipher);
    if (JS_SetPropertyStr(ctx, info, "mode", JS_NewString(ctx, cipher_mode_name(mode))) < 0 ||
        JS_SetPropertyStr(ctx, info, "name", JS_NewString(ctx, name)) < 0 ||
        (nid && JS_SetPropertyStr(ctx, info, "nid", JS_NewInt32(ctx, nid)) < 0) ||
        JS_SetPropertyStr(ctx, info, "keyLength", JS_NewInt32(ctx, key)) < 0 ||
        (mode != EVP_CIPH_STREAM_CIPHER &&
         JS_SetPropertyStr(ctx, info, "blockSize", JS_NewInt32(ctx, block)) < 0) ||
        (iv && JS_SetPropertyStr(ctx, info, "ivLength", JS_NewInt32(ctx, iv)) < 0)) {
        JS_FreeValue(ctx, info);
        info = JS_EXCEPTION;
    }
done:
    EVP_CIPHER_free(cipher);
    return info;
}

typedef struct {
    EVP_CIPHER_CTX *ctx;
    int mode, encrypt, authenticated, tag_length, has_tag, updated, one_shot;
    int auth_failed, has_payload, ccm_limit, aad_count;
    unsigned char tag[16];
} StreamCipher;

static void release_stream_cipher(StreamCipher *cipher) {
    if (!cipher) return;
    EVP_CIPHER_CTX_free(cipher->ctx);
    OPENSSL_clear_free(cipher, sizeof(*cipher));
}

static void finalize_stream_cipher(JSRuntime *rt, JSValue obj) {
    release_stream_cipher(JS_GetOpaque(obj, stream_cipher_class));
}

static JSValue cipher_provider_error(JSContext *ctx, unsigned long err) {
    const char *reason = ERR_reason_error_string(err);
    const char *library = ERR_lib_error_string(err);
    if (!reason || !library) return fail(ctx, NULL, "Unsupported state or unable to authenticate data");
    char message[256], code[160] = "ERR_OSSL_";
    size_t j = strlen(code);
    for (const unsigned char *p = (const unsigned char *)reason; *p && j + 1 < sizeof(code); p++)
        code[j++] = *p == ' ' ? '_' : (*p >= 'a' && *p <= 'z' ? *p - 'a' + 'A' : *p);
    code[j] = 0;
    ERR_error_string_n(err, message, sizeof(message));
    JSValue error = JS_NewError(ctx);
    JS_DefinePropertyValueStr(ctx, error, "message", JS_NewString(ctx, message),
                              JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
    JS_SetPropertyStr(ctx, error, "library", JS_NewString(ctx, library));
    JS_SetPropertyStr(ctx, error, "reason", JS_NewString(ctx, reason));
    JS_SetPropertyStr(ctx, error, "code", JS_NewString(ctx, code));
    ERR_clear_error();
    return JS_Throw(ctx, error);
}

static int set_stream_mode(EVP_CIPHER_CTX *ctx, const char *name, const char *value) {
    OSSL_PARAM params[] = {
        OSSL_PARAM_construct_utf8_string(name, (char *)value, 0),
        OSSL_PARAM_construct_end()
    };
    return EVP_CIPHER_CTX_set_params(ctx, params);
}

static JSValue cipher_open(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 7) return JS_ThrowTypeError(ctx, "Missing cipher arguments");
    int32_t tag, cts, xts;
    int encrypt = JS_ToBool(ctx, argv[3]);
    if (JS_ToInt32(ctx, &tag, argv[4]) < 0 || JS_ToInt32(ctx, &cts, argv[5]) < 0 ||
        JS_ToInt32(ctx, &xts, argv[6]) < 0) return JS_EXCEPTION;
    Secret *secret = JS_GetOpaque(argv[1], secret_class);
    size_t key_len = secret ? secret->size : 0, iv_len = 0;
    const unsigned char *key = secret ? secret->bytes : JS_GetArrayBuffer(ctx, &key_len, argv[1]);
    if (!key && JS_HasException(ctx)) return JS_EXCEPTION;
    const unsigned char *iv = JS_GetArrayBuffer(ctx, &iv_len, argv[2]);
    if (!iv && JS_HasException(ctx)) return JS_EXCEPTION;

    ERR_clear_error();
    EVP_CIPHER *cipher = load_cipher(ctx, argv[0]);
    if (!cipher) return JS_HasException(ctx) ? JS_EXCEPTION :
        fail(ctx, "ERR_CRYPTO_UNKNOWN_CIPHER", "Unknown cipher");
    StreamCipher *s = OPENSSL_zalloc(sizeof(*s));
    if (!s || !(s->ctx = EVP_CIPHER_CTX_new())) {
        EVP_CIPHER_free(cipher);
        release_stream_cipher(s);
        return JS_ThrowOutOfMemory(ctx);
    }
    JSValue result;
    int mode = s->mode = EVP_CIPHER_get_mode(cipher);
    s->encrypt = encrypt;
    s->authenticated = !!(EVP_CIPHER_get_flags(cipher) & EVP_CIPH_FLAG_AEAD_CIPHER);
    int stealing = !!(EVP_CIPHER_get_flags(cipher) & EVP_CIPH_FLAG_CTS);
    s->one_shot = mode == EVP_CIPH_XTS_MODE || mode == EVP_CIPH_WRAP_MODE ||
                  stealing || mode == EVP_CIPH_SIV_MODE;
#ifdef EVP_CIPH_GCM_SIV_MODE
    s->one_shot |= mode == EVP_CIPH_GCM_SIV_MODE;
#endif
    if (s->authenticated) {
        if (tag < 0 || tag > (int)sizeof(s->tag)) {
            result = fail(ctx, "ERR_CRYPTO_INVALID_AUTH_TAG", "Invalid authentication tag length");
            goto end;
        }
        s->tag_length = tag;
    }
    int fixed_iv = EVP_CIPHER_get_iv_length(cipher);
    int variable_iv = mode == EVP_CIPH_GCM_MODE || mode == EVP_CIPH_CCM_MODE || mode == EVP_CIPH_OCB_MODE;
    if (iv_len > INT_MAX || (!variable_iv && iv_len != (size_t)fixed_iv) || (variable_iv && !iv_len))
        goto invalid_iv;
    if (mode == EVP_CIPH_WRAP_MODE)
        EVP_CIPHER_CTX_set_flags(s->ctx, EVP_CIPHER_CTX_FLAG_WRAP_ALLOW);
    if (!EVP_CipherInit_ex2(s->ctx, cipher, NULL, NULL, encrypt, NULL)) goto provider;
    if (variable_iv && EVP_CIPHER_CTX_ctrl(s->ctx, EVP_CTRL_AEAD_SET_IVLEN, (int)iv_len, NULL) <= 0)
        goto invalid_iv;
    if (mode == EVP_CIPH_CCM_MODE) {
        if (iv_len < 7 || iv_len > 13) goto invalid_iv;
        s->ccm_limit = iv_len == 13 ? 0xffff : iv_len == 12 ? 0xffffff : INT_MAX;
    }
    if ((mode == EVP_CIPH_OCB_MODE || mode == EVP_CIPH_CCM_MODE) &&
        EVP_CIPHER_CTX_ctrl(s->ctx, EVP_CTRL_AEAD_SET_TAG, tag, NULL) <= 0) goto provider;
    if (key_len > INT_MAX || EVP_CIPHER_CTX_set_key_length(s->ctx, (int)key_len) <= 0) {
        result = fail(ctx, "ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length");
        goto end;
    }
    if (!EVP_CipherInit_ex2(s->ctx, NULL, key, iv_len ? iv : NULL, encrypt, NULL)) goto provider;
    if (cts && (!stealing || !set_stream_mode(s->ctx, OSSL_CIPHER_PARAM_CTS_MODE,
                                              cts == 1 ? "CS1" : cts == 2 ? "CS2" : "CS3"))) goto provider;
#ifdef OSSL_CIPHER_PARAM_XTS_STANDARD
    if (xts && !set_stream_mode(s->ctx, OSSL_CIPHER_PARAM_XTS_STANDARD,
                                xts == 1 ? "GB" : "IEEE")) goto provider;
#else
    if (xts) {
        result = fail(ctx, "ERR_CRYPTO_UNSUPPORTED_OPERATION", "Unsupported XTS standard");
        goto end;
    }
#endif
    result = JS_NewObjectClass(ctx, stream_cipher_class);
    if (JS_IsException(result)) goto end;
    JS_SetOpaque(result, s);
    s = NULL;
    goto end;
invalid_iv:
    result = fail(ctx, "ERR_CRYPTO_INVALID_IV", "Invalid initialization vector");
    goto end;
provider:
    result = cipher_provider_error(ctx, ERR_peek_last_error());
end:
    EVP_CIPHER_free(cipher);
    release_stream_cipher(s);
    ERR_clear_error();
    return result;
}

static JSValue stream_state_error(JSContext *ctx, const char *name) {
    char message[96];
    snprintf(message, sizeof(message), "Invalid state for operation %s", name);
    return fail(ctx, "ERR_CRYPTO_INVALID_STATE", message);
}

static JSValue stream_update(JSContext *ctx, StreamCipher *s, const unsigned char *input, int len) {
    if (!s->ctx || ((s->one_shot || s->mode == EVP_CIPH_CCM_MODE) && s->updated))
        return fail(ctx, NULL, "Trying to add data in unsupported state");
    if (s->mode == EVP_CIPH_CCM_MODE && len > s->ccm_limit)
        return fail(ctx, "ERR_CRYPTO_INVALID_MESSAGELEN", "Invalid message length");
    /* EVP can buffer a partial block. Key wrapping can also expand by an
     * integrity block and up to one padding block. Never size by a narrow
     * signed addition or by the amount the provider eventually returns. */
    if (len > INT_MAX - 2 * EVP_MAX_BLOCK_LENGTH)
        return JS_ThrowRangeError(ctx, "Cipher input is too large");
    size_t capacity = (size_t)len + 2 * EVP_MAX_BLOCK_LENGTH;
    unsigned char *out = OPENSSL_malloc(capacity);
    if (!out) return JS_ThrowOutOfMemory(ctx);
    int written = 0;
    static const unsigned char empty = 0;
    int ok = EVP_CipherUpdate(s->ctx, out, &written, input ? input : &empty, len);
    if (!ok && !s->encrypt && (s->mode == EVP_CIPH_CCM_MODE ||
                               (s->one_shot && s->authenticated))) {
        /* CCM and SIV check their tags on update, but the caller observes the failure
         * when finalizing. Do not expose bytes from a failed operation. */
        s->auth_failed = 1;
        written = 0;
        ok = 1;
    }
    JSValue result;
    if (!ok || written < 0 || (size_t)written > capacity) {
        result = fail(ctx, NULL, "Trying to add data in unsupported state");
    } else {
        s->updated = 1;
        s->has_payload |= len != 0;
        result = JS_NewArrayBufferCopy(ctx, out, (size_t)written);
    }
    OPENSSL_clear_free(out, capacity);
    return result;
}

static JSValue stream_final(JSContext *ctx, StreamCipher *s) {
    if (!s->ctx) return fail(ctx, "ERR_CRYPTO_INVALID_STATE", "Invalid state");
    unsigned char output[2 * EVP_MAX_BLOCK_LENGTH];
    int length = 0;
    int ok = !s->auth_failed && (!s->one_shot || s->updated) &&
             (!s->authenticated || s->encrypt || s->has_tag);
    if (ok && !s->updated && s->mode == EVP_CIPH_CCM_MODE) {
        /* CCM authenticates during update. Decryption requires an explicit
         * update even for empty input. For encryption, make that call here
         * so older providers can also generate the tag of an empty message. */
        static const unsigned char empty = 0;
        ok = s->encrypt && EVP_CipherUpdate(s->ctx, output, &length, &empty, 0) > 0;
    }
    if (ok && (s->encrypt || s->mode != EVP_CIPH_CCM_MODE))
        ok = EVP_CipherFinal_ex(s->ctx, output, &length) > 0;
    if (ok && s->authenticated && s->encrypt) {
        ok = EVP_CIPHER_CTX_ctrl(s->ctx, EVP_CTRL_AEAD_GET_TAG, s->tag_length, s->tag);
        s->has_tag = ok > 0;
    }
    unsigned long error = ERR_peek_last_error();
    EVP_CIPHER_CTX_free(s->ctx);
    s->ctx = NULL;
    JSValue result;
    if (ok <= 0 || length < 0 || (size_t)length > sizeof(output)) {
        result = !s->authenticated && error ? cipher_provider_error(ctx, error)
             : fail(ctx, NULL, s->authenticated ? "Unsupported state or unable to authenticate data" :
                    "Unsupported state");
    } else {
        result = JS_NewArrayBufferCopy(ctx, output, (size_t)length);
    }
    OPENSSL_cleanse(output, sizeof(output));
    return result;
}

static JSValue cipher_step(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "Missing cipher operation");
    StreamCipher *s = JS_GetOpaque2(ctx, argv[0], stream_cipher_class);
    int32_t op;
    if (!s || JS_ToInt32(ctx, &op, argv[1]) < 0) return JS_EXCEPTION;
    ERR_clear_error();
    if (op == 1) {
        JSValue result = stream_final(ctx, s);
        ERR_clear_error();
        return result;
    }
    if (op == 2) {
        if (!s->encrypt || !s->authenticated || !s->has_tag || s->ctx)
            return stream_state_error(ctx, "getAuthTag");
        return JS_NewArrayBufferCopy(ctx, s->tag, s->tag_length);
    }
    if (argc < 3) return JS_ThrowTypeError(ctx, "Missing cipher data");
    if (op == 3) {
        if (!s->ctx || !EVP_CIPHER_CTX_set_padding(s->ctx, JS_ToBool(ctx, argv[2])))
            return stream_state_error(ctx, "setAutoPadding");
        return JS_UNDEFINED;
    }
    size_t length = 0;
    const unsigned char *data = JS_GetArrayBuffer(ctx, &length, argv[2]);
    if (!data && JS_HasException(ctx)) return JS_EXCEPTION;
    if (length > INT_MAX) return JS_ThrowRangeError(ctx, "Cipher input is too large");
    if (op == 0) {
        JSValue result = stream_update(ctx, s, data, (int)length);
        ERR_clear_error();
        return result;
    }
    if (op == 4) {
        if (!s->ctx || !s->authenticated || s->encrypt || s->has_tag ||
            (s->one_shot && s->updated))
            return stream_state_error(ctx, "setAuthTag");
        if (length != (size_t)s->tag_length || length > sizeof(s->tag)) {
            char message[80];
            snprintf(message, sizeof(message), "Invalid authentication tag length: %zu", length);
            return fail(ctx, "ERR_CRYPTO_INVALID_AUTH_TAG", message);
        }
        if (length) memcpy(s->tag, data, length);
        if (EVP_CIPHER_CTX_ctrl(s->ctx, EVP_CTRL_AEAD_SET_TAG, s->tag_length, s->tag) <= 0)
            return stream_state_error(ctx, "setAuthTag");
        s->has_tag = 1;
        return JS_UNDEFINED;
    }
    if (op == 5) {
        if (!s->ctx || !s->authenticated ||
            (s->has_payload && s->mode == EVP_CIPH_STREAM_CIPHER) ||
            (s->mode == EVP_CIPH_SIV_MODE && s->aad_count == 126) ||
            (s->one_shot && s->updated)) return stream_state_error(ctx, "setAAD");
        int32_t plain = -1;
        int written = 0;
        if (argc > 3 && JS_ToInt32(ctx, &plain, argv[3]) < 0) return JS_EXCEPTION;
        if (s->mode == EVP_CIPH_CCM_MODE) {
            if (plain == -1) return fail(ctx, "ERR_MISSING_ARGS", "options.plaintextLength required for CCM mode with AAD");
            if (plain < 0 || plain > s->ccm_limit)
                return fail(ctx, "ERR_CRYPTO_INVALID_MESSAGELEN", "Invalid message length");
            if (!EVP_CipherUpdate(s->ctx, NULL, &written, NULL, plain)) return stream_state_error(ctx, "setAAD");
        }
        static const unsigned char empty = 0;
        if (!EVP_CipherUpdate(s->ctx, NULL, &written, data ? data : &empty, (int)length))
            return stream_state_error(ctx, "setAAD");
        if (s->mode == EVP_CIPH_SIV_MODE) s->aad_count++;
        return JS_UNDEFINED;
    }
    return JS_ThrowTypeError(ctx, "Unknown cipher operation");
}
