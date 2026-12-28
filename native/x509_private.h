/* Private EVP_PKEY handles are a separate QuickJS class. The existing
 * public-key serializer is used to project a private key to a fresh SPKI.
 * No interactive passphrase callback is ever installed. */
#include <openssl/asn1err.h>
#include <openssl/evperr.h>
#include <openssl/proverr.h>

static void private_finalizer(JSRuntime *rt, JSValue obj) {
    EVP_PKEY_free(JS_GetOpaque(obj, private_class));
}

static EVP_PKEY *asymmetric_key(JSContext *ctx, JSValueConst value) {
    EVP_PKEY *key = JS_GetOpaque(value, private_class);
    return key ? key : JS_GetOpaque2(ctx, value, public_class);
}

static int key_password(char *out, int size, int writing, void *user) {
    const Input *passphrase = user;
    if (!passphrase || !passphrase->bytes || passphrase->size > size) return -1;
    if (passphrase->size) memcpy(out, passphrase->bytes, passphrase->size);
    return passphrase->size;
}

static JSValue key_failure(JSContext *ctx, const char *fallback) {
    unsigned long error = ERR_peek_last_error();
    const char *code = fallback;
    if (!error) return fail(ctx, code, "Unable to decode private key");
    // Decoders can append a generic unsupported error after a failed
    // decryption. Preserve the actual earlier reason, not just the tail.
    unsigned long current, bad_decrypt = 0, truncated = 0;
    while ((current = ERR_get_error()) != 0) {
        int lib = ERR_GET_LIB(current), reason = ERR_GET_REASON(current);
        if ((lib == ERR_LIB_PROV && reason == PROV_R_BAD_DECRYPT) ||
            (lib == ERR_LIB_EVP && reason == EVP_R_BAD_DECRYPT))
            bad_decrypt = current;
        else if (lib == ERR_LIB_ASN1 && reason == ASN1_R_NOT_ENOUGH_DATA)
            truncated = current;
    }
    if (bad_decrypt) {
        error = bad_decrypt;
        code = "ERR_OSSL_BAD_DECRYPT";
    } else if (truncated) {
        error = truncated;
        code = "ERR_OSSL_ASN1_NOT_ENOUGH_DATA";
    }
    char message[256];
    ERR_error_string_n(error, message, sizeof(message));
    return fail(ctx, code, message);
}

static JSValue import_private(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 4) return JS_ThrowTypeError(ctx, "Private key and format required");
    Input input, pass = { .root = JS_UNDEFINED };
    if (get_input(ctx, argv[0], &input) < 0) return JS_EXCEPTION;
    if (!JS_IsNull(argv[3]) && get_input(ctx, argv[3], &pass) < 0) {
        JS_FreeValue(ctx, input.root);
        return JS_EXCEPTION;
    }
    int binary = JS_ToBool(ctx, argv[1]), pkcs8 = JS_ToBool(ctx, argv[2]);
    ERR_clear_error();
    BIO *bio = BIO_new_mem_buf(input.bytes, input.size);
    EVP_PKEY *key = NULL;
    if (bio) {
        if (!binary) {
            key = PEM_read_bio_PrivateKey(bio, NULL, key_password, &pass);
        } else if (pkcs8) {
            PKCS8_PRIV_KEY_INFO *info = d2i_PKCS8_PRIV_KEY_INFO_bio(bio, NULL);
            if (info) {
                key = EVP_PKCS82PKEY(info);
                PKCS8_PRIV_KEY_INFO_free(info);
            } else if (BIO_reset(bio) == 1) {
                ERR_clear_error();
                key = d2i_PKCS8PrivateKey_bio(bio, NULL, key_password, &pass);
            }
        } else {
            key = d2i_PrivateKey_bio(bio, NULL);
        }
        BIO_free(bio);
    }
    JS_FreeValue(ctx, input.root);
    JS_FreeValue(ctx, pass.root);
    if (!key) return key_failure(ctx, "ERR_OSSL_UNSUPPORTED");
    ERR_clear_error();
    JSValue out = JS_NewObjectClass(ctx, private_class);
    if (JS_IsException(out)) EVP_PKEY_free(key);
    else JS_SetOpaque(out, key);
    return out;
}

static JSValue export_private(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 5) return JS_ThrowTypeError(ctx, "Private key and format required");
    EVP_PKEY *key = JS_GetOpaque2(ctx, argv[0], private_class);
    if (!key) return JS_EXCEPTION;
    int binary = JS_ToBool(ctx, argv[1]), pkcs8 = JS_ToBool(ctx, argv[2]);
    EVP_CIPHER *cipher = NULL;
    Input pass = { .root = JS_UNDEFINED };
    ERR_clear_error();
    if (!JS_IsNull(argv[3])) {
        if (binary && !pkcs8)
            return fail(ctx, "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS", "Cannot encrypt this DER format");
        const char *name = JS_ToCString(ctx, argv[3]);
        if (!name) return JS_EXCEPTION;
        cipher = EVP_CIPHER_fetch(NULL, name, NULL);
        JS_FreeCString(ctx, name);
        if (!cipher) return fail(ctx, "ERR_CRYPTO_UNKNOWN_CIPHER", "Unknown cipher");
        if (get_input(ctx, argv[4], &pass) < 0) {
            EVP_CIPHER_free(cipher);
            return JS_EXCEPTION;
        }
    }
    BIO *bio = BIO_new(BIO_s_mem());
    int ok = 0;
    if (bio) {
        if (pkcs8) {
            if (binary) ok = i2d_PKCS8PrivateKey_bio(bio, key, cipher, (char *)pass.bytes,
                                                     pass.size, key_password, &pass);
            else ok = PEM_write_bio_PKCS8PrivateKey(bio, key, cipher, (char *)pass.bytes,
                                                    pass.size, key_password, &pass);
        } else if (binary) {
            ok = i2d_PrivateKey_bio(bio, key);
        } else {
            ok = PEM_write_bio_PrivateKey_traditional(bio, key, cipher, pass.bytes,
                                                      pass.size, key_password, &pass);
        }
    }
    EVP_CIPHER_free(cipher);
    JS_FreeValue(ctx, pass.root);
    char *data = NULL;
    long length = bio ? BIO_get_mem_data(bio, &data) : 0;
    JSValue result;
    if (ok != 1 || length <= 0)
        result = key_failure(ctx, "ERR_CRYPTO_OPERATION_FAILED");
    else if (binary)
        result = JS_NewArrayBufferCopy(ctx, (const uint8_t *)data, (size_t)length);
    else
        result = JS_NewStringLen(ctx, data, (size_t)length);
    if (length > 0) OPENSSL_cleanse(data, (size_t)length);
    BIO_free(bio);
    ERR_clear_error();
    return result;
}

static JSValue check_private(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "Certificate and private key required");
    X509 *cert = JS_GetOpaque2(ctx, argv[0], cert_class);
    if (!cert) return JS_EXCEPTION;
    EVP_PKEY *key = JS_GetOpaque2(ctx, argv[1], private_class);
    if (!key) return JS_EXCEPTION;
    int match = X509_check_private_key(cert, key);
    ERR_clear_error();
    return JS_NewBool(ctx, match == 1);
}

/* Takes ownership on every path, including allocation failure. */
JSValue nm_wrap_keypair(JSContext *ctx, EVP_PKEY *key) {
    unsigned char *spki = NULL;
    int size = i2d_PUBKEY(key, &spki);
    const unsigned char *cursor = spki;
    EVP_PKEY *pub = size > 0 ? d2i_PUBKEY(NULL, &cursor, size) : NULL;
    OPENSSL_free(spki);
    if (!pub) {
        EVP_PKEY_free(key);
        return fail(ctx, "ERR_CRYPTO_OPERATION_FAILED", "Unable to extract public key");
    }
    JSValue out = JS_NewArray(ctx);
    if (JS_IsException(out)) {
        EVP_PKEY_free(pub);
        EVP_PKEY_free(key);
        return JS_EXCEPTION;
    }
    JSValue public_value = wrap_public(ctx, pub);
    if (JS_IsException(public_value) || JS_SetPropertyUint32(ctx, out, 0, public_value) < 0) {
        JS_FreeValue(ctx, out);
        EVP_PKEY_free(key);
        return JS_EXCEPTION;
    }
    JSValue private_value = JS_NewObjectClass(ctx, private_class);
    if (JS_IsException(private_value)) {
        JS_FreeValue(ctx, out);
        EVP_PKEY_free(key);
        return JS_EXCEPTION;
    }
    JS_SetOpaque(private_value, key);
    if (JS_SetPropertyUint32(ctx, out, 1, private_value) < 0) {
        JS_FreeValue(ctx, out);
        return JS_EXCEPTION;
    }
    return out;
}
