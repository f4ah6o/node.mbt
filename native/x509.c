/* OpenSSL owns all certificate parsing, key handling and signature checks.
 * Opaque references outlive the associated connection when retained by JS. */
#include "x509.h"
#include <limits.h>
#include <openssl/core_names.h>
#include <openssl/err.h>
#include <openssl/pem.h>
#include <openssl/x509v3.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static JSClassID cert_class, public_class, private_class;
static uv_once_t class_once = UV_ONCE_INIT;

static void register_ids(void) {
    JS_NewClassID(&cert_class);
    JS_NewClassID(&public_class);
    JS_NewClassID(&private_class);
}

static void certificate_finalizer(JSRuntime *rt, JSValue value) {
    X509_free(JS_GetOpaque(value, cert_class));
}

static void public_finalizer(JSRuntime *rt, JSValue value) {
    EVP_PKEY_free(JS_GetOpaque(value, public_class));
}

static void text(JSContext *ctx, JSValueConst obj, const char *key, const char *value) {
    if (value) JS_SetPropertyStr(ctx, obj, key, JS_NewString(ctx, value));
}

static JSValue fail(JSContext *ctx, const char *code, const char *message) {
    ERR_clear_error();
    JSValue err = JS_NewError(ctx);
    text(ctx, err, "code", code);
    text(ctx, err, "message", message);
    return JS_Throw(ctx, err);
}

static JSValue wrap_cert(JSContext *ctx, X509 *cert) {
    JSValue out = JS_NewObjectClass(ctx, cert_class);
    if (JS_IsException(out)) X509_free(cert);
    else JS_SetOpaque(out, cert);
    return out;
}

static int password(char *buf, int size, int writing, void *user) {
    return 0;
}

typedef struct {
    JSValue root;
    const uint8_t *bytes;
    int size;
} Input;

static int get_input(JSContext *ctx, JSValueConst value, Input *out) {
    size_t offset, length, size;
    JSValue root = JS_GetTypedArrayBuffer(ctx, value, &offset, &length, NULL);
    if (JS_IsException(root)) return -1;
    uint8_t *data = JS_GetArrayBuffer(ctx, &size, root);
    if (!data || length > INT_MAX || offset > size || length > size - offset) {
        JS_FreeValue(ctx, root);
        if (data) JS_ThrowRangeError(ctx, "Invalid X509 byte range");
        return -1;
    }
    out->root = root;
    out->bytes = data + offset;
    out->size = (int)length;
    return 0;
}

static JSValue decode(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "X509 certificate required");
    Input input;
    if (get_input(ctx, argv[0], &input) < 0) return JS_EXCEPTION;
    const unsigned char *cursor = input.bytes;
    int length = input.size;
    ERR_clear_error();
    X509 *cert = NULL;
    if (length && cursor[0] == 0x30) cert = d2i_X509(NULL, &cursor, (long)length);
    else {
        BIO *bio = BIO_new_mem_buf(cursor, (int)length);
        if (bio) cert = PEM_read_bio_X509_AUX(bio, NULL, password, NULL);
        BIO_free(bio);
    }
    JS_FreeValue(ctx, input.root);
    if (!cert) return fail(ctx, "ERR_OSSL_PEM_NO_START_LINE", "Unable to decode X509 certificate");
    return wrap_cert(ctx, cert);
}

static JSValue encode(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "X509 certificate required");
    X509 *cert = JS_GetOpaque2(ctx, argv[0], cert_class);
    if (!cert) return JS_EXCEPTION;
    unsigned char *raw = NULL;
    int length = i2d_X509(cert, &raw);
    JSValue result = length > 0 && raw ? JS_NewArrayBufferCopy(ctx, raw, (size_t)length)
        : fail(ctx, "ERR_CRYPTO_OPERATION_FAILED", "Unable to encode X509 certificate");
    OPENSSL_free(raw);
    return result;
}

static JSValue wrap_chain(JSContext *ctx, X509 *leaf, const STACK_OF(X509) *chain) {
    JSValue out = JS_NewArray(ctx);
    int count = chain ? sk_X509_num(chain) : 0;
    if (JS_IsException(out) || !leaf) return out;
    // SSL_get_peer_cert_chain omits the leaf on server-side connections.
    int skip = count > 0 && X509_cmp(leaf, sk_X509_value(chain, 0)) == 0;
    for (int i = 0; i < count + 1 - skip; i++) {
        X509 *cert = i ? sk_X509_value(chain, i - 1 + skip) : leaf;
        if (!cert || X509_up_ref(cert) != 1) {
            JS_FreeValue(ctx, out);
            return JS_ThrowOutOfMemory(ctx);
        }
        JSValue wrapper = wrap_cert(ctx, cert);
        if (JS_IsException(wrapper) || JS_SetPropertyUint32(ctx, out, (uint32_t)i, wrapper) < 0) {
            JS_FreeValue(ctx, out);
            return JS_EXCEPTION;
        }
    }
    return out;
}

JSValue nm_certificate_chain(JSContext *ctx, SSL *ssl, int local, int verified) {
    STACK_OF(X509) *chain = local ? NULL :
        verified ? SSL_get0_verified_chain(ssl) : SSL_get_peer_cert_chain(ssl);
    X509 *leaf = local ? SSL_get_certificate(ssl) : SSL_get0_peer_certificate(ssl);
    return wrap_chain(ctx, leaf, chain);
}

JSValue nm_rejected_chain(JSContext *ctx, const STACK_OF(X509) *chain) {
    return wrap_chain(ctx, sk_X509_value(chain, 0), chain);
}

static JSValue certificate_name(JSContext *ctx, X509_NAME *name) {
    JSValue out = JS_NewObjectProto(ctx, JS_NULL);
    for (int i = 0; i < X509_NAME_entry_count(name); i++) {
        X509_NAME_ENTRY *entry = X509_NAME_get_entry(name, i);
        int nid = OBJ_obj2nid(X509_NAME_ENTRY_get_object(entry));
        if (nid == NID_undef) continue;
        const char *key = OBJ_nid2sn(nid);
        unsigned char *data = NULL;
        int length = ASN1_STRING_to_UTF8(&data, X509_NAME_ENTRY_get_data(entry));
        if (key && length >= 0)
            JS_SetPropertyStr(ctx, out, key, JS_NewStringLen(ctx, (const char *)data, (size_t)length));
        OPENSSL_free(data);
    }
    return out;
}

static JSValue bio_text(JSContext *ctx, BIO *bio) {
    char *buffer;
    long length = BIO_get_mem_data(bio, &buffer);
    return length > 0 ? JS_NewStringLen(ctx, buffer, (size_t)length) : JS_UNDEFINED;
}

static void der(JSContext *ctx, JSValueConst obj, const char *key, unsigned char *data, int len) {
    if (data && len > 0)
        JS_SetPropertyStr(ctx, obj, key, JS_NewArrayBufferCopy(ctx, data, (size_t)len));
    OPENSSL_free(data);
}

static void oid(JSContext *ctx, JSValueConst obj, const char *key, const ASN1_OBJECT *object) {
    int n = OBJ_obj2txt(NULL, 0, object, 1);
    if (n <= 0 || n == INT_MAX) return;
    char *str = malloc((size_t)n + 1);
    if (!str) return;
    if (OBJ_obj2txt(str, n + 1, object, 1) == n) text(ctx, obj, key, str);
    free(str);
}

static JSValue formatted_name(JSContext *ctx, X509_NAME *name) {
    BIO *bio = BIO_new(BIO_s_mem());
    if (!bio) return JS_ThrowOutOfMemory(ctx);
    unsigned long flags = XN_FLAG_SEP_MULTILINE | XN_FLAG_FN_SN | ASN1_STRFLGS_UTF8_CONVERT | ASN1_STRFLGS_ESC_CTRL;
    JSValue out = X509_NAME_print_ex(bio, name, 0, flags) >= 0 ? bio_text(ctx, bio) : JS_UNDEFINED;
    BIO_free(bio);
    return out;
}

/* Preserve RDN group boundaries and raw encodings alongside display text. */
static JSValue name_parts(JSContext *ctx, X509_NAME *name) {
    JSValue out = JS_NewObject(ctx), groups = JS_NewArray(ctx), group = JS_UNDEFINED;
    unsigned char *raw = NULL;
    int size = i2d_X509_NAME(name, &raw);
    der(ctx, out, "raw", raw, size);
    int previous = -1;
    uint32_t row = 0, col = 0;
    for (int i = 0; i < X509_NAME_entry_count(name); i++) {
        X509_NAME_ENTRY *entry = X509_NAME_get_entry(name, i);
        int index = X509_NAME_ENTRY_set(entry);
        if (index != previous || JS_IsUndefined(group)) {
            previous = index;
            JS_FreeValue(ctx, group);
            group = JS_NewArray(ctx);
            JS_SetPropertyUint32(ctx, groups, row++, JS_DupValue(ctx, group));
            col = 0;
        }
        JSValue item = JS_NewObject(ctx);
        oid(ctx, item, "oid", X509_NAME_ENTRY_get_object(entry));
        unsigned char *data = NULL;
        int length = ASN1_STRING_to_UTF8(&data, X509_NAME_ENTRY_get_data(entry));
        if (length >= 0) JS_SetPropertyStr(ctx, item, "value", JS_NewStringLen(ctx, (const char *)data, (size_t)length));
        OPENSSL_free(data);
        JS_SetPropertyUint32(ctx, group, col++, item);
    }
    JS_FreeValue(ctx, group);
    JS_SetPropertyStr(ctx, out, "rdns", groups);
    return out;
}

static void certificate_time(JSContext *ctx, JSValueConst out, const char *key, const char *epoch, const ASN1_TIME *time) {
    BIO *bio = BIO_new(BIO_s_mem());
    if (!bio) return;
    if (ASN1_TIME_print(bio, time)) JS_SetPropertyStr(ctx, out, key, bio_text(ctx, bio));
    BIO_free(bio);
    struct tm utc = {0};
    if (ASN1_TIME_to_tm(time, &utc) == 1)
        JS_SetPropertyStr(ctx, out, epoch, JS_NewInt64(ctx, (int64_t)timegm(&utc) * 1000));
}

static void fingerprint(JSContext *ctx, JSValueConst out, const char *key, X509 *cert, const EVP_MD *algorithm) {
    unsigned char bytes[EVP_MAX_MD_SIZE];
    unsigned int length;
    if (X509_digest(cert, algorithm, bytes, &length) != 1 || !length) return;
    static const char hex[] = "0123456789ABCDEF";
    char str[3 * EVP_MAX_MD_SIZE];
    for (unsigned i = 0; i < length; i++) {
        str[3*i] = hex[bytes[i] >> 4];
        str[3*i + 1] = hex[bytes[i] & 15];
        str[3*i + 2] = ':';
    }
    str[3*length - 1] = 0;
    text(ctx, out, key, str);
}

static void extension_text(JSContext *ctx, JSValueConst out, X509 *cert, const char *key, int nid) {
    int index = X509_get_ext_by_NID(cert, nid, -1);
    if (index < 0) return;
    BIO *bio = BIO_new(BIO_s_mem());
    if (bio && X509V3_EXT_print(bio, X509_get_ext(cert, index), 0, 0) == 1) {
        JS_SetPropertyStr(ctx, out, key, bio_text(ctx, bio));
    }
    BIO_free(bio);
}

static void extensions(JSContext *ctx, JSValueConst out, X509 *cert) {
    JSValue all = JS_NewArray(ctx);
    for (int i = 0; i < X509_get_ext_count(cert); i++) {
        X509_EXTENSION *ext = X509_get_ext(cert, i);
        JSValue item = JS_NewObject(ctx);
        oid(ctx, item, "oid", X509_EXTENSION_get_object(ext));
        JS_SetPropertyStr(ctx, item, "critical", JS_NewBool(ctx, X509_EXTENSION_get_critical(ext)));
        ASN1_OCTET_STRING *value = X509_EXTENSION_get_data(ext);
        JS_SetPropertyStr(ctx, item, "value", JS_NewArrayBufferCopy(ctx, ASN1_STRING_get0_data(value), (size_t)ASN1_STRING_length(value)));
        JS_SetPropertyUint32(ctx, all, (uint32_t)i, item);
    }
    JS_SetPropertyStr(ctx, out, "extensions", all);
    EXTENDED_KEY_USAGE *eku = X509_get_ext_d2i(cert, NID_ext_key_usage, NULL, NULL);
    if (eku) {
        JSValue usage = JS_NewArray(ctx);
        for (int i = 0; i < sk_ASN1_OBJECT_num(eku); i++) {
            char key[16];
            snprintf(key, sizeof(key), "%d", i);
            oid(ctx, usage, key, sk_ASN1_OBJECT_value(eku, i));
        }
        JS_SetPropertyStr(ctx, out, "keyUsage", usage);
        EXTENDED_KEY_USAGE_free(eku);
    }
}

static void signature(JSContext *ctx, JSValueConst out, X509 *cert) {
    const ASN1_BIT_STRING *sig;
    const X509_ALGOR *algorithm;
    X509_get0_signature(&sig, &algorithm, cert);
    const ASN1_OBJECT *object;
    int type;
    const void *param;
    X509_ALGOR_get0(&object, &type, &param, algorithm);
    oid(ctx, out, "signatureAlgorithmOid", object);
    int nid = OBJ_obj2nid(object);
    if (nid != NID_undef) text(ctx, out, "signatureAlgorithm", OBJ_nid2ln(nid));
    JSValue desc = JS_NewObject(ctx), algo = JS_NewObject(ctx);
    oid(ctx, algo, "oid", object);
    if (type != V_ASN1_UNDEF) {
        ASN1_TYPE *value = ASN1_TYPE_new();
        if (value && ASN1_TYPE_set1(value, type, param) == 1) {
            unsigned char *raw = NULL;
            int size = i2d_ASN1_TYPE(value, &raw);
            der(ctx, algo, "parameters", raw, size);
        }
        ASN1_TYPE_free(value);
    }
    JS_SetPropertyStr(ctx, desc, "algorithm", algo);
    JS_SetPropertyStr(ctx, desc, "value", JS_NewArrayBufferCopy(ctx, ASN1_STRING_get0_data(sig), (size_t)ASN1_STRING_length(sig)));
    JS_SetPropertyStr(ctx, out, "signature", desc);
}

static JSValue describe(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (!argc) return JS_ThrowTypeError(ctx, "X509 certificate required");
    X509 *cert = JS_GetOpaque2(ctx, argv[0], cert_class);
    if (!cert) return JS_EXCEPTION;
    JSValue out = JS_NewObject(ctx);
    X509_NAME *subject = X509_get_subject_name(cert), *issuer = X509_get_issuer_name(cert);
    JS_SetPropertyStr(ctx, out, "subject", formatted_name(ctx, subject));
    JS_SetPropertyStr(ctx, out, "issuer", formatted_name(ctx, issuer));
    JS_SetPropertyStr(ctx, out, "subjectObject", certificate_name(ctx, subject));
    JS_SetPropertyStr(ctx, out, "issuerObject", certificate_name(ctx, issuer));
    JS_SetPropertyStr(ctx, out, "subjectName", name_parts(ctx, subject));
    JS_SetPropertyStr(ctx, out, "issuerName", name_parts(ctx, issuer));
    JS_SetPropertyStr(ctx, out, "ca", JS_NewBool(ctx, X509_check_ca(cert) > 0));
    JS_SetPropertyStr(ctx, out, "version", JS_NewInt32(ctx, (int)X509_get_version(cert) + 1));
    extension_text(ctx, out, cert, "subjectAltName", NID_subject_alt_name);
    extension_text(ctx, out, cert, "infoAccess", NID_info_access);
    certificate_time(ctx, out, "validFrom", "fromEpoch", X509_get0_notBefore(cert));
    certificate_time(ctx, out, "validTo", "toEpoch", X509_get0_notAfter(cert));
    /* SHA-1 is only the legacy display field. Trust comes from OpenSSL's
     * certificate path and hostname checks during the handshake. */
    fingerprint(ctx, out, "fingerprint", cert, EVP_sha1());
    fingerprint(ctx, out, "fingerprint256", cert, EVP_sha256());
    fingerprint(ctx, out, "fingerprint512", cert, EVP_sha512());
    BIGNUM *serial = ASN1_INTEGER_to_BN(X509_get0_serialNumber(cert), NULL);
    if (serial) {
        char *str = BN_bn2hex(serial);
        text(ctx, out, "serialNumber", str);
        OPENSSL_free(str);
        BN_free(serial);
    }
    extensions(ctx, out, cert);
    signature(ctx, out, cert);
    unsigned char *bytes = NULL;
    int n = i2d_X509(cert, &bytes);
    der(ctx, out, "raw", bytes, n);
    X509 *copy = X509_dup(cert);
    if (copy) {
        bytes = NULL;
        n = i2d_re_X509_tbs(copy, &bytes);
        der(ctx, out, "tbs", bytes, n);
        X509_free(copy);
    }
    BIO *bio = BIO_new(BIO_s_mem());
    if (bio && PEM_write_bio_X509(bio, cert) == 1) JS_SetPropertyStr(ctx, out, "pem", bio_text(ctx, bio));
    BIO_free(bio);
    ERR_clear_error();
    return out;
}

static JSValue match_name(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 4) return JS_ThrowTypeError(ctx, "X509 identity required");
    X509 *cert = JS_GetOpaque2(ctx, argv[0], cert_class);
    int32_t kind, options;
    if (!cert || JS_ToInt32(ctx, &kind, argv[1]) < 0 || JS_ToInt32(ctx, &options, argv[3]) < 0) return JS_EXCEPTION;
    size_t size;
    const char *name = JS_ToCStringLen(ctx, &size, argv[2]);
    if (!name) return JS_EXCEPTION;
    unsigned flags = 0;
    if (options & 1) flags |= X509_CHECK_FLAG_NEVER_CHECK_SUBJECT;
    if (options & 2) flags |= X509_CHECK_FLAG_NO_WILDCARDS;
    if (options & 4) flags |= X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS;
    int result = 0;
    char *matched = NULL;
    if (size && !memchr(name, 0, size)) {
        if (kind == 0) result = X509_check_host(cert, name, size, flags, &matched);
        else if (kind == 1) result = X509_check_email(cert, name, size, flags);
        else if (kind == 2) result = X509_check_ip_asc(cert, name, 0);
    }
    JSValue out = result == 1 ? JS_NewString(ctx, matched ? matched : name) : JS_UNDEFINED;
    OPENSSL_free(matched);
    JS_FreeCString(ctx, name);
    ERR_clear_error();
    return out;
}

static JSValue issued(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "X509 issuer required");
    X509 *cert = JS_GetOpaque2(ctx, argv[0], cert_class);
    if (!cert) return JS_EXCEPTION;
    X509 *issuer = JS_GetOpaque2(ctx, argv[1], cert_class);
    if (!issuer) return JS_EXCEPTION;
    return JS_NewBool(ctx, X509_check_issued(issuer, cert) == X509_V_OK);
}

static JSValue wrap_public(JSContext *ctx, EVP_PKEY *key) {
    JSValue out = JS_NewObjectClass(ctx, public_class);
    if (JS_IsException(out)) EVP_PKEY_free(key);
    else JS_SetOpaque(out, key);
    return out;
}

static JSValue public_key(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (!argc) return JS_ThrowTypeError(ctx, "X509 certificate required");
    X509 *cert = JS_GetOpaque2(ctx, argv[0], cert_class);
    if (!cert) return JS_EXCEPTION;
    EVP_PKEY *key = X509_get_pubkey(cert);
    if (!key) return fail(ctx, "ERR_CRYPTO_INVALID_KEYTYPE", "Certificate public key unavailable");
    return wrap_public(ctx, key);
}

static JSValue import_public(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "Public key and format required");
    Input input;
    if (get_input(ctx, argv[0], &input) < 0) return JS_EXCEPTION;
    int binary = JS_ToBool(ctx, argv[1]);
    EVP_PKEY *key = NULL;
    ERR_clear_error();
    if (binary) {
        const unsigned char *cursor = input.bytes;
        key = d2i_PUBKEY(NULL, &cursor, input.size);
    } else {
        BIO *bio = BIO_new_mem_buf(input.bytes, input.size);
        if (bio) key = PEM_read_bio_PUBKEY(bio, NULL, password, NULL);
        if (!key && bio && BIO_reset(bio) == 1) {
            ERR_clear_error();
            X509 *cert = PEM_read_bio_X509_AUX(bio, NULL, password, NULL);
            if (cert) key = X509_get_pubkey(cert);
            X509_free(cert);
        }
        BIO_free(bio);
    }
    JS_FreeValue(ctx, input.root);
    if (!key) return fail(ctx, binary ? "ERR_OSSL_ASN1_WRONG_TAG" : "ERR_OSSL_UNSUPPORTED",
                          "Unable to decode public key");
    ERR_clear_error();
    return wrap_public(ctx, key);
}

#include "x509_private.h"

static JSValue key_info(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (!argc) return JS_ThrowTypeError(ctx, "Public key required");
    EVP_PKEY *key = asymmetric_key(ctx, argv[0]);
    if (!key) return JS_EXCEPTION;
    JSValue out = JS_NewObject(ctx);
    const char *type = EVP_PKEY_get0_type_name(key);
    if (EVP_PKEY_is_a(key, "RSA-PSS")) type = "rsa-pss";
    text(ctx, out, "type", type);
    JS_SetPropertyStr(ctx, out, "bits", JS_NewInt32(ctx, EVP_PKEY_get_bits(key)));
    if (EVP_PKEY_is_a(key, "EC")) {
        char group[256];
        size_t size;
        if (EVP_PKEY_get_group_name(key, group, sizeof(group), &size) == 1) {
            text(ctx, out, "asn1Curve", group);
            text(ctx, out, "nistCurve", EC_curve_nid2nist(OBJ_txt2nid(group)));
        }
        unsigned char *point = NULL;
        size_t n = EVP_PKEY_get1_encoded_public_key(key, &point);
        if (point && n) JS_SetPropertyStr(ctx, out, "pubkey", JS_NewArrayBufferCopy(ctx, point, n));
        OPENSSL_free(point);
    } else if (EVP_PKEY_is_a(key, "RSA") || EVP_PKEY_is_a(key, "RSA-PSS")) {
        BIGNUM *n = NULL, *e = NULL;
        if (EVP_PKEY_get_bn_param(key, OSSL_PKEY_PARAM_RSA_N, &n) == 1 &&
            EVP_PKEY_get_bn_param(key, OSSL_PKEY_PARAM_RSA_E, &e) == 1) {
            char *modulus = BN_bn2hex(n), *exponent = BN_bn2hex(e);
            text(ctx, out, "modulus", modulus);
            text(ctx, out, "exponent", exponent);
            OPENSSL_free(modulus);
            OPENSSL_free(exponent);
        }
        BN_free(n);
        BN_free(e);
    }
    unsigned char *spki = NULL;
    int length = i2d_PUBKEY(key, &spki);
    der(ctx, out, "spki", spki, length);
    BIO *bio = BIO_new(BIO_s_mem());
    if (bio && PEM_write_bio_PUBKEY(bio, key) == 1) JS_SetPropertyStr(ctx, out, "pem", bio_text(ctx, bio));
    BIO_free(bio);
    ERR_clear_error();
    return out;
}

static JSValue verify(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "Certificate and public key required");
    X509 *cert = JS_GetOpaque2(ctx, argv[0], cert_class);
    if (!cert) return JS_EXCEPTION;
    EVP_PKEY *key = JS_GetOpaque2(ctx, argv[1], public_class);
    if (!key) return JS_EXCEPTION;
    int value = X509_verify(cert, key);
    ERR_clear_error();
    return JS_NewBool(ctx, value == 1);
}

static JSValue equal_keys(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "Two public keys required");
    EVP_PKEY *a = asymmetric_key(ctx, argv[0]);
    if (!a) return JS_EXCEPTION;
    EVP_PKEY *b = asymmetric_key(ctx, argv[1]);
    if (!b) return JS_EXCEPTION;
    int value = EVP_PKEY_eq(a, b);
    ERR_clear_error();
    return JS_NewBool(ctx, value == 1);
}

int nm_install_x509(JSContext *ctx, JSValueConst host) {
    uv_once(&class_once, register_ids);
    JSRuntime *rt = JS_GetRuntime(ctx);
    const JSClassDef cert = { .class_name = "X509Certificate", .finalizer = certificate_finalizer };
    const JSClassDef key = { .class_name = "PublicKey", .finalizer = public_finalizer };
    const JSClassDef priv = { .class_name = "PrivateKey", .finalizer = private_finalizer };
    if ((!JS_IsRegisteredClass(rt, private_class) && JS_NewClass(rt, private_class, &priv) < 0) ||
        (!JS_IsRegisteredClass(rt, cert_class) && JS_NewClass(rt, cert_class, &cert) < 0) ||
        (!JS_IsRegisteredClass(rt, public_class) && JS_NewClass(rt, public_class, &key) < 0))
        return -1;
    const struct { const char *name; JSCFunction *func; int argc; } methods[] = {
        {"x509Decode", decode, 1}, {"x509Encode", encode, 1}, {"x509Describe", describe, 1},
        {"x509Match", match_name, 4}, {"x509Issued", issued, 2},
        {"x509ImportPublic", import_public, 2}, {"x509ImportPrivate", import_private, 4},
        {"x509ExportPrivate", export_private, 5}, {"x509CheckPrivate", check_private, 2},
        {"x509PublicKey", public_key, 1}, {"x509KeyInfo", key_info, 1},
        {"x509Verify", verify, 2}, {"x509EqualKeys", equal_keys, 2}
    };
    for (size_t i = 0; i < sizeof(methods) / sizeof(*methods); i++)
        if (nm_bind(ctx, host, methods[i].name, methods[i].func, methods[i].argc) < 0) return -1;
    return 0;
}
