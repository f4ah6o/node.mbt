/* OpenSSL handles record protection, the handshake, trust and peer identity.
 * Memory BIOs keep network ownership in net.Socket. No client key or
 * certificate material is sent through the JSON bridge. */
#include "host.h"
#include "x509.h"
#include <limits.h>
#include <openssl/err.h>
#include <openssl/pem.h>
#include <openssl/pkcs12.h>
#include <openssl/ssl.h>
#include <openssl/x509v3.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    SSL *ssl;
    unsigned char *alpn;
    unsigned int alpn_size;
    enum { STATIC_ALPN, CHECK_OFFER, WAIT_SELECTION, REJECT_OFFER } selection;
    int dynamic_alpn, dynamic_sni;
    unsigned char *offer;
    size_t offer_size;
    char servername[256];
    int failure_depth;
    STACK_OF(X509) *rejected_chain;
} Session;

typedef struct {
    JSValue root;
    const uint8_t *data;
    int size;
} View;

static JSClassID context_class, session_class;
static uv_once_t class_once = UV_ONCE_INIT;

static void register_ids(void) {
    JS_NewClassID(&context_class);
    JS_NewClassID(&session_class);
}

static void free_session(Session *s) {
    if (!s) return;
    SSL_free(s->ssl);
    sk_X509_pop_free(s->rejected_chain, X509_free);
    free(s->alpn);
    free(s->offer);
    free(s);
}

static void context_finalizer(JSRuntime *rt, JSValue value) {
    SSL_CTX_free(JS_GetOpaque(value, context_class));
}

static void session_finalizer(JSRuntime *rt, JSValue value) {
    free_session(JS_GetOpaque(value, session_class));
}

static int get_view(JSContext *ctx, JSValueConst value, View *v) {
    v->root = JS_UNDEFINED;
    v->data = NULL;
    v->size = 0;
    if (JS_IsNull(value) || JS_IsUndefined(value)) return 0;
    size_t size, offset, length;
    JSValue root = JS_GetTypedArrayBuffer(ctx, value, &offset, &length, NULL);
    if (JS_IsException(root)) return -1;
    uint8_t *data = JS_GetArrayBuffer(ctx, &size, root);
    if (!data || offset > size || length > size - offset || length > INT_MAX) {
        JS_FreeValue(ctx, root);
        if (data) JS_ThrowRangeError(ctx, "Invalid TLS byte range");
        return -1;
    }
    v->root = root;
    v->data = data + offset;
    v->size = (int)length;
    return 0;
}

static void set_text(JSContext *ctx, JSValueConst obj, const char *key, const char *text) {
    if (text) JS_SetPropertyStr(ctx, obj, key, JS_NewString(ctx, text));
}

static JSValue tls_error(JSContext *ctx, const char *code, const char *reason) {
    JSValue err = JS_NewError(ctx);
    set_text(ctx, err, "code", code);
    set_text(ctx, err, "message", reason ? reason : "TLS operation failed");
    ERR_clear_error();
    return err;
}

/* This callback never changes OpenSSL's verdict. Keep the failure depth for
 * issuer errors and, only on a name mismatch, copy the public chain to
 * populate error.cert. Failed chains never enter the verified-chain path. */
static int record_verification(int ok, X509_STORE_CTX *store) {
    if (!ok) {
        SSL *ssl = X509_STORE_CTX_get_ex_data(store, SSL_get_ex_data_X509_STORE_CTX_idx());
        Session *s = ssl ? SSL_get_app_data(ssl) : NULL;
        if (s) {
            int code = X509_STORE_CTX_get_error(store);
            s->failure_depth = X509_STORE_CTX_get_error_depth(store);
            if (!s->rejected_chain &&
                (code == X509_V_ERR_HOSTNAME_MISMATCH || code == X509_V_ERR_IP_ADDRESS_MISMATCH))
                s->rejected_chain = X509_STORE_CTX_get1_chain(store);
        }
    }
    return ok;
}

static JSValue ssl_error(JSContext *ctx, SSL *ssl) {
    Session *s = SSL_get_app_data(ssl);
    long rc = SSL_get_verify_result(ssl);
    const char *code;
    switch (rc) {
    case X509_V_OK: {
        unsigned long reason = ERR_peek_last_error();
        switch (ERR_GET_REASON(reason)) {
        case SSL_R_PEER_DID_NOT_RETURN_A_CERTIFICATE: code = "ERR_SSL_PEER_DID_NOT_RETURN_A_CERTIFICATE"; break;
        case SSL_R_TLSV13_ALERT_CERTIFICATE_REQUIRED: code = "ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED"; break;
        case SSL_R_TLSV1_ALERT_UNKNOWN_CA: code = "ERR_SSL_TLSV1_ALERT_UNKNOWN_CA"; break;
        case SSL_R_NO_APPLICATION_PROTOCOL: code = "ERR_SSL_NO_APPLICATION_PROTOCOL"; break;
        case SSL_R_WRONG_VERSION_NUMBER: code = "ERR_SSL_WRONG_VERSION_NUMBER"; break;
        case SSL_R_UNSUPPORTED_PROTOCOL: code = "ERR_SSL_UNSUPPORTED_PROTOCOL"; break;
        default: code = "ERR_SSL_TLS_FAILURE"; break;
        }
        return tls_error(ctx, code, ERR_reason_error_string(reason));
    }
    case X509_V_ERR_CERT_NOT_YET_VALID: code = "CERT_NOT_YET_VALID"; break;
    case X509_V_ERR_CERT_HAS_EXPIRED: code = "CERT_HAS_EXPIRED"; break;
    case X509_V_ERR_CERT_REVOKED: code = "CERT_REVOKED"; break;
    case X509_V_ERR_UNABLE_TO_GET_CRL: code = "UNABLE_TO_GET_CRL"; break;
    case X509_V_ERR_CRL_NOT_YET_VALID: code = "CRL_NOT_YET_VALID"; break;
    case X509_V_ERR_CRL_HAS_EXPIRED: code = "CRL_HAS_EXPIRED"; break;
    case X509_V_ERR_CRL_SIGNATURE_FAILURE: code = "CRL_SIGNATURE_FAILURE"; break;
    case X509_V_ERR_DEPTH_ZERO_SELF_SIGNED_CERT: code = "DEPTH_ZERO_SELF_SIGNED_CERT"; break;
    case X509_V_ERR_SELF_SIGNED_CERT_IN_CHAIN: code = "SELF_SIGNED_CERT_IN_CHAIN"; break;
    case X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT_LOCALLY:
        code = s && s->failure_depth == 0 ? "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
                                         : "UNABLE_TO_GET_ISSUER_CERT_LOCALLY";
        break;
    case X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT: code = "UNABLE_TO_GET_ISSUER_CERT"; break;
    case X509_V_ERR_CERT_SIGNATURE_FAILURE: code = "CERT_SIGNATURE_FAILURE"; break;
    case X509_V_ERR_INVALID_CA: code = "INVALID_CA"; break;
    case X509_V_ERR_UNABLE_TO_VERIFY_LEAF_SIGNATURE: code = "UNABLE_TO_VERIFY_LEAF_SIGNATURE"; break;
    case X509_V_ERR_HOSTNAME_MISMATCH:
    case X509_V_ERR_IP_ADDRESS_MISMATCH: code = "ERR_TLS_CERT_ALTNAME_INVALID"; break;
    default: code = "ERR_TLS_CERT_VERIFICATION_FAILED"; break;
    }
    return tls_error(ctx, code, X509_verify_cert_error_string(rc));
}

/* Never let PEM decoding fall back to an interactive terminal prompt. */
static int password(char *buf, int size, int writing, void *data) {
    const View *pass = data;
    if (!pass || !pass->size || pass->size > size || writing) return 0;
    memcpy(buf, pass->data, (size_t)pass->size);
    return pass->size;
}

static int certificates(SSL_CTX *context, const View *input, int trust) {
    BIO *bio = BIO_new_mem_buf(input->data, input->size);
    if (!bio) return 0;
    int count = 0, ok = 1;
    for (;;) {
        ERR_clear_error();
        X509 *cert = PEM_read_bio_X509_AUX(bio, NULL, password, NULL);
        if (!cert) {
            unsigned long err = ERR_peek_last_error();
            ok = count && ERR_GET_LIB(err) == ERR_LIB_PEM && ERR_GET_REASON(err) == PEM_R_NO_START_LINE;
            if (ok) ERR_clear_error();
            break;
        }
        if (trust) ok = X509_STORE_add_cert(SSL_CTX_get_cert_store(context), cert);
        else if (!count) ok = SSL_CTX_use_certificate(context, cert);
        else ok = SSL_CTX_add1_chain_cert(context, cert);
        X509_free(cert);
        if (ok != 1) break;
        count++;
    }
    BIO_free(bio);
    return ok == 1;
}

static int private_key(SSL_CTX *context, const View *key, View *pass) {
    BIO *bio = BIO_new_mem_buf(key->data, key->size);
    if (!bio) return 0;
    EVP_PKEY *pkey = PEM_read_bio_PrivateKey(bio, NULL, password, pass);
    int ok = pkey && SSL_CTX_use_PrivateKey(context, pkey) == 1 && SSL_CTX_check_private_key(context) == 1;
    EVP_PKEY_free(pkey);
    BIO_free(bio);
    return ok;
}

static size_t read_u16(const unsigned char *p) {
    return ((size_t)p[0] << 8) | p[1];
}

/* Suspend the handshake before calling JavaScript. A user ALPNCallback may
 * destroy the socket and SNICallback may complete asynchronously. */
static int client_hello(SSL *ssl, int *alert, void *unused) {
    Session *s = SSL_get_app_data(ssl);
    if (s && s->selection == WAIT_SELECTION) return SSL_CLIENT_HELLO_RETRY;
    if (!s || s->selection != CHECK_OFFER) return SSL_CLIENT_HELLO_SUCCESS;
    const unsigned char *data;
    size_t size;
    *alert = SSL_AD_DECODE_ERROR;
    if (s->dynamic_alpn &&
        SSL_client_hello_get0_ext(ssl, TLSEXT_TYPE_application_layer_protocol_negotiation, &data, &size)) {
        if (size < 4 || read_u16(data) != size - 2) return SSL_CLIENT_HELLO_ERROR;
        for (size_t i = 2; i < size;) {
            size_t len = data[i++];
            if (!len || len > size - i) return SSL_CLIENT_HELLO_ERROR;
            i += len;
        }
        s->offer_size = size - 2;
        s->offer = malloc(s->offer_size);
        if (!s->offer) {
            *alert = SSL_AD_INTERNAL_ERROR;
            return SSL_CLIENT_HELLO_ERROR;
        }
        memcpy(s->offer, data + 2, s->offer_size);
    }
    if (SSL_client_hello_get0_ext(ssl, TLSEXT_TYPE_server_name, &data, &size)) {
        if (size < 6 || read_u16(data) != size - 2 || data[2] != TLSEXT_NAMETYPE_host_name ||
            read_u16(data + 3) != size - 5 || size - 5 >= sizeof(s->servername) ||
            memchr(data + 5, 0, size - 5)) return SSL_CLIENT_HELLO_ERROR;
        memcpy(s->servername, data + 5, size - 5);
        s->servername[size - 5] = '\0';
    }
    if (!s->offer && !(s->dynamic_sni && *s->servername)) {
        s->selection = STATIC_ALPN;
        return SSL_CLIENT_HELLO_SUCCESS;
    }
    s->selection = WAIT_SELECTION;
    return SSL_CLIENT_HELLO_RETRY;
}

static int select_alpn(SSL *ssl, const unsigned char **out, unsigned char *outlen,
                       const unsigned char *in, unsigned int inlen, void *unused) {
    Session *s = SSL_get_app_data(ssl);
    if (s && s->selection == REJECT_OFFER) return SSL_TLSEXT_ERR_ALERT_FATAL;
    if (!s || !s->alpn_size) return SSL_TLSEXT_ERR_NOACK;
    unsigned char *chosen;
    if (SSL_select_next_proto(&chosen, outlen, s->alpn, s->alpn_size, in, inlen) != OPENSSL_NPN_NEGOTIATED)
        return SSL_TLSEXT_ERR_ALERT_FATAL;
    *out = chosen;
    return SSL_TLSEXT_ERR_OK;
}

static JSValue tls_context(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 6) return JS_ThrowTypeError(ctx, "Incomplete TLS context");
    int32_t minimum, maximum;
    if (JS_ToInt32(ctx, &minimum, argv[4]) < 0 || JS_ToInt32(ctx, &maximum, argv[5]) < 0)
        return JS_EXCEPTION;
    if (minimum < TLS1_2_VERSION || maximum > TLS1_3_VERSION || maximum < minimum)
        return JS_ThrowRangeError(ctx, "Invalid TLS version range");
    View inputs[4];
    for (int i = 0; i < 4; i++) {
        if (get_view(ctx, argv[i], &inputs[i]) < 0) {
            while (i > 0) JS_FreeValue(ctx, inputs[--i].root);
            return JS_EXCEPTION;
        }
    }
    ERR_clear_error();
    SSL_CTX *context = SSL_CTX_new(TLS_method());
    int ok = context && SSL_CTX_set_min_proto_version(context, minimum) == 1 &&
             SSL_CTX_set_max_proto_version(context, maximum) == 1;
    if (ok) {
        SSL_CTX_set_options(context, SSL_OP_NO_COMPRESSION | SSL_OP_NO_RENEGOTIATION);
        SSL_CTX_set_alpn_select_cb(context, select_alpn, NULL);
        SSL_CTX_set_client_hello_cb(context, client_hello, NULL);
        if (!inputs[2].data) ok = SSL_CTX_set_default_verify_paths(context);
        else if (inputs[2].size) ok = certificates(context, &inputs[2], 1);
    }
    if (ok && inputs[0].data) ok = certificates(context, &inputs[0], 0);
    if (ok && inputs[1].data) ok = private_key(context, &inputs[1], &inputs[3]);
    for (int i = 0; i < 4; i++) JS_FreeValue(ctx, inputs[i].root);
    if (!ok) {
        JSValue err = tls_error(ctx, "ERR_TLS_INVALID_CONTEXT", ERR_reason_error_string(ERR_peek_last_error()));
        SSL_CTX_free(context);
        return JS_Throw(ctx, err);
    }
    JSValue obj = JS_NewObjectClass(ctx, context_class);
    if (JS_IsException(obj)) SSL_CTX_free(context);
    else JS_SetOpaque(obj, context);
    return obj;
}

/* Import one PKCS#12 identity. Additional certificates can accompany the
 * leaf on the wire but must never expand the configured peer trust store. */
static JSValue tls_pfx(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 3) return JS_ThrowTypeError(ctx, "Incomplete PKCS#12 configuration");
    SSL_CTX *context = JS_GetOpaque2(ctx, argv[0], context_class);
    View input, pass;
    if (!context || get_view(ctx, argv[1], &input) < 0) return JS_EXCEPTION;
    if (get_view(ctx, argv[2], &pass) < 0) {
        JS_FreeValue(ctx, input.root);
        return JS_EXCEPTION;
    }
    ERR_clear_error();
    int ok = 0;
    const unsigned char *cursor = input.data;
    PKCS12 *bundle = input.size ? d2i_PKCS12(NULL, &cursor, input.size) : NULL;
    X509 *cert = NULL;
    EVP_PKEY *key = NULL;
    STACK_OF(X509) *chain = NULL;
    char *password_bytes = NULL;
    if (!bundle || cursor != input.data + input.size || !PKCS12_mac_present(bundle)) goto done;
    if (pass.size) {
        if (memchr(pass.data, 0, (size_t)pass.size)) goto done;
        password_bytes = OPENSSL_malloc((size_t)pass.size + 1);
        if (!password_bytes) goto done;
        memcpy(password_bytes, pass.data, (size_t)pass.size);
        password_bytes[pass.size] = '\0';
    }
    ok = PKCS12_parse(bundle, password_bytes, &key, &cert, &chain) == 1 && cert && key &&
         SSL_CTX_use_cert_and_key(context, cert, key, chain, 1) == 1 &&
         SSL_CTX_check_private_key(context) == 1;
done:
    OPENSSL_clear_free(password_bytes, (size_t)pass.size + 1);
    sk_X509_pop_free(chain, X509_free);
    EVP_PKEY_free(key);
    X509_free(cert);
    PKCS12_free(bundle);
    JS_FreeValue(ctx, pass.root);
    JS_FreeValue(ctx, input.root);
    ERR_clear_error();
    if (!ok) return JS_Throw(ctx, tls_error(ctx, "ERR_CRYPTO_OPERATION_FAILED",
                                            "Unable to import PKCS#12 identity"));
    return JS_UNDEFINED;
}

/* Set the policy on the context's private trust store before constructing
 * a session. OpenSSL validates both CRL signatures and the complete chain. */
static JSValue tls_add_crl(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "TLS context and CRL required");
    SSL_CTX *context = JS_GetOpaque2(ctx, argv[0], context_class);
    View input;
    if (!context || get_view(ctx, argv[1], &input) < 0) return JS_EXCEPTION;
    ERR_clear_error();
    BIO *bio = input.size ? BIO_new_mem_buf(input.data, input.size) : NULL;
    X509_CRL *crl = bio ? PEM_read_bio_X509_CRL(bio, NULL, password, NULL) : NULL;
    BIO_free(bio);
    JS_FreeValue(ctx, input.root);
    if (!crl) return JS_Throw(ctx, tls_error(ctx, "ERR_CRYPTO_OPERATION_FAILED", "Failed to parse CRL"));
    X509_STORE *store = SSL_CTX_get_cert_store(context);
    int ok = store && X509_STORE_add_crl(store, crl) == 1 &&
             X509_STORE_set_flags(store, X509_V_FLAG_CRL_CHECK | X509_V_FLAG_CRL_CHECK_ALL) == 1;
    X509_CRL_free(crl);
    if (!ok) return JS_Throw(ctx, tls_error(ctx, "ERR_CRYPTO_OPERATION_FAILED", "Failed to configure CRL"));
    return JS_UNDEFINED;
}

static int verify_peer(SSL *ssl, const char *host, size_t length, int send_sni) {
    if (!length || length != strlen(host) || host[0] == '.' || strchr(host, '*')) return 0;
    SSL_set_verify(ssl, SSL_VERIFY_PEER, record_verification);
    SSL_set_hostflags(ssl, X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS);
    unsigned char bytes[16];
    if (!uv_inet_pton(AF_INET, host, bytes) || !uv_inet_pton(AF_INET6, host, bytes))
        return X509_VERIFY_PARAM_set1_ip_asc(SSL_get0_param(ssl), host) == 1;
    if (send_sni && SSL_set_tlsext_host_name(ssl, host) != 1) return 0;
    return SSL_set1_host(ssl, host) == 1;
}

static int configure_alpn(Session *s, const View *wire, int server) {
    if (wire->size == 0) return 1;
    if (wire->size > 65535) return 0;
    for (int i = 0; i < wire->size;) {
        int n = wire->data[i++];
        if (!n || n > wire->size - i) return 0;
        i += n;
    }
    if (!server) return SSL_set_alpn_protos(s->ssl, wire->data, (unsigned)wire->size) == 0;
    s->alpn = malloc((size_t)wire->size);
    if (!s->alpn) return 0;
    s->alpn_size = (unsigned)wire->size;
    memcpy(s->alpn, wire->data, (size_t)wire->size);
    return 1;
}

static JSValue tls_session(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 6) return JS_ThrowTypeError(ctx, "Incomplete TLS session");
    SSL_CTX *context = JS_GetOpaque2(ctx, argv[0], context_class);
    if (!context) return JS_EXCEPTION;
    int server = JS_ToBool(ctx, argv[1]);
    int send_sni = JS_ToBool(ctx, argv[3]);
    int request_cert = JS_ToBool(ctx, argv[4]);
    View alpn;
    if (get_view(ctx, argv[5], &alpn) < 0) return JS_EXCEPTION;
    size_t length = 0;
    const char *host = server ? NULL : JS_ToCStringLen(ctx, &length, argv[2]);
    if (!server && !host) {
        JS_FreeValue(ctx, alpn.root);
        return JS_EXCEPTION;
    }
    ERR_clear_error();
    Session *s = calloc(1, sizeof(*s));
    if (s) s->ssl = SSL_new(context);
    BIO *rbio = BIO_new(BIO_s_mem());
    BIO *wbio = BIO_new(BIO_s_mem());
    int ok = s && s->ssl && rbio && wbio;
    if (ok) {
        SSL_set0_rbio(s->ssl, rbio);
        SSL_set0_wbio(s->ssl, wbio);
        s->failure_depth = -1;
        SSL_set_app_data(s->ssl, s);
        if (server) {
            SSL_set_accept_state(s->ssl);
            s->dynamic_alpn = argc > 6 && JS_ToBool(ctx, argv[6]);
            s->dynamic_sni = argc > 7 && JS_ToBool(ctx, argv[7]);
            if (s->dynamic_alpn || s->dynamic_sni) s->selection = CHECK_OFFER;
            if (request_cert)
                SSL_set_verify(s->ssl, SSL_VERIFY_PEER | SSL_VERIFY_FAIL_IF_NO_PEER_CERT, record_verification);
        } else {
            SSL_set_connect_state(s->ssl);
            ok = verify_peer(s->ssl, host, length, send_sni);
        }
        if (ok) ok = configure_alpn(s, &alpn, server);
    } else {
        BIO_free(rbio);
        BIO_free(wbio);
    }
    JS_FreeValue(ctx, alpn.root);
    JS_FreeCString(ctx, host);
    if (!ok) {
        JSValue err = tls_error(ctx, "ERR_TLS_INVALID_SESSION", ERR_reason_error_string(ERR_peek_last_error()));
        free_session(s);
        return JS_Throw(ctx, err);
    }
    JSValue result = JS_NewObjectClass(ctx, session_class);
    if (JS_IsException(result)) free_session(s);
    else JS_SetOpaque(result, s);
    return result;
}

/* Install only the selected identity on this server session. The listener's
 * authentication mode and protocol bounds remain in force on rotation. */
static JSValue tls_identity(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 3) return JS_ThrowTypeError(ctx, "TLS session and server identity required");
    Session *s = JS_GetOpaque2(ctx, argv[0], session_class);
    if (!s) return JS_EXCEPTION;
    SSL_CTX *config = JS_GetOpaque2(ctx, argv[1], context_class);
    if (!config) return JS_EXCEPTION;
    SSL_CTX *trust = NULL;
    if (!JS_IsNull(argv[2])) {
        trust = JS_GetOpaque2(ctx, argv[2], context_class);
        if (!trust) return JS_EXCEPTION;
    }
    SSL *ssl = s->ssl;
    if (!SSL_is_server(ssl) || SSL_is_init_finished(ssl))
        return JS_Throw(ctx, tls_error(ctx, "ERR_TLS_INVALID_STATE", "Identity selection requires a pending server handshake"));
    ERR_clear_error();
    X509 *cert = SSL_CTX_get0_certificate(config);
    EVP_PKEY *key = SSL_CTX_get0_privatekey(config);
    STACK_OF(X509) *chain = NULL;
    SSL_CTX_get0_chain_certs(config, &chain);
    SSL_certs_clear(ssl);
    int ok = cert && key && SSL_use_cert_and_key(ssl, cert, key, chain, 1) == 1 && SSL_check_private_key(ssl) == 1;
    if (ok && trust)
        ok = SSL_set1_verify_cert_store(ssl, SSL_CTX_get_cert_store(trust)) == 1;
    if (!ok) return JS_Throw(ctx, tls_error(ctx, "ERR_TLS_INVALID_CONTEXT", "Invalid TLS server identity"));
    return JS_UNDEFINED;
}

static JSValue tls_close(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "TLS session required");
    Session *s = JS_GetOpaque(argv[0], session_class);
    if (s) {
        JS_SetOpaque(argv[0], NULL);
        free_session(s);
    }
    return JS_UNDEFINED;
}

static JSValue tls_fragment(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "TLS session and record size required");
    Session *s = JS_GetOpaque2(ctx, argv[0], session_class);
    int32_t size;
    if (!s || JS_ToInt32(ctx, &size, argv[1]) < 0) return JS_EXCEPTION;
    return JS_NewBool(ctx, SSL_set_max_send_fragment(s->ssl, size) == 1);
}

static int bytes_from_bio(JSContext *ctx, JSValueConst obj, const char *name, BIO *bio) {
    char *buf = NULL;
    long length = BIO_get_mem_data(bio, &buf);
    if (length <= 0) return 0;
    JSValue bytes = JS_NewArrayBufferCopy(ctx, (uint8_t *)buf, (size_t)length);
    if (JS_IsException(bytes)) return -1;
    BIO_reset(bio);
    return JS_SetPropertyStr(ctx, obj, name, bytes);
}

/* Return TLS alerts too, so the adapter can notify the peer before closing.
 * SSL_get_error must immediately follow the failing operation on this thread. */
static JSValue tls_exchange(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 3) return JS_ThrowTypeError(ctx, "Incomplete TLS exchange");
    Session *s = JS_GetOpaque2(ctx, argv[0], session_class);
    if (!s) return JS_EXCEPTION;
    SSL *ssl = s->ssl;
    const char *op = JS_ToCString(ctx, argv[1]);
    if (!op) return JS_EXCEPTION;
    View v;
    if (get_view(ctx, argv[2], &v) < 0) {
        JS_FreeCString(ctx, op);
        return JS_EXCEPTION;
    }
    JSValue err = JS_UNDEFINED;
    BIO *clear = NULL;
    int rc = 0;
    if (!strcmp(op, "select")) {
        if (s->selection != WAIT_SELECTION || (s->offer && (s->alpn || !configure_alpn(s, &v, 1)))) {
            err = tls_error(ctx, "ERR_TLS_ALPN_CALLBACK_INVALID_RESULT", "Invalid ALPN selection");
        } else {
            s->selection = s->offer && !v.size ? REJECT_OFFER : STATIC_ALPN;
            free(s->offer);
            s->offer = NULL;
            v.size = 0;
        }
    }
    if (!strcmp(op, "start") || !strcmp(op, "feed") || !strcmp(op, "select")) {
        if (!JS_IsUndefined(err)) goto complete;
        if (v.size && BIO_write(SSL_get_rbio(ssl), v.data, v.size) != v.size) {
            err = tls_error(ctx, "ERR_TLS_INPUT", "Unable to queue a TLS record");
        } else if (!SSL_is_init_finished(ssl)) {
            ERR_clear_error();
            rc = SSL_do_handshake(ssl);
            if (rc != 1) {
                int status = SSL_get_error(ssl, rc);
                if (status != SSL_ERROR_WANT_READ && status != SSL_ERROR_WANT_WRITE &&
                    status != SSL_ERROR_WANT_CLIENT_HELLO_CB)
                    err = ssl_error(ctx, ssl);
            }
        }
        if (JS_IsUndefined(err) && SSL_is_init_finished(ssl)) {
            while (!(SSL_get_shutdown(ssl) & SSL_RECEIVED_SHUTDOWN)) {
                uint8_t buf[16384];
                size_t size = 0;
                ERR_clear_error();
                rc = SSL_read_ex(ssl, buf, sizeof(buf), &size);
                if (rc != 1) {
                    int status = SSL_get_error(ssl, rc);
                    if (status != SSL_ERROR_WANT_READ && status != SSL_ERROR_WANT_WRITE &&
                        status != SSL_ERROR_ZERO_RETURN) err = ssl_error(ctx, ssl);
                    break;
                }
                if (!size) break;
                if (!clear) clear = BIO_new(BIO_s_mem());
                if (!clear || BIO_write(clear, buf, (int)size) != (int)size) {
                    err = tls_error(ctx, "ERR_TLS_OUTPUT", "Unable to buffer decrypted data");
                    break;
                }
            }
        }
    } else if (!strcmp(op, "write")) {
        size_t written = 0;
        ERR_clear_error();
        if (!SSL_is_init_finished(ssl)) {
            err = tls_error(ctx, "ERR_TLS_HANDSHAKE_PENDING", "Cannot write before TLS negotiation");
        } else if (v.size && (SSL_write_ex(ssl, v.data, (size_t)v.size, &written) != 1 ||
                              written != (size_t)v.size)) err = ssl_error(ctx, ssl);
    } else if (!strcmp(op, "shutdown")) {
        ERR_clear_error();
        rc = SSL_shutdown(ssl);
        if (rc < 0) {
            int status = SSL_get_error(ssl, rc);
            if (status != SSL_ERROR_WANT_READ && status != SSL_ERROR_WANT_WRITE)
                err = ssl_error(ctx, ssl);
        }
    } else err = tls_error(ctx, "ERR_TLS_INVALID_OPERATION", "Unknown TLS operation");
complete:
    JS_FreeCString(ctx, op);
    JS_FreeValue(ctx, v.root);
    JSValue out = JS_NewObject(ctx);
    if (JS_IsException(out) ||
        bytes_from_bio(ctx, out, "encrypted", SSL_get_wbio(ssl)) < 0 ||
        (clear && bytes_from_bio(ctx, out, "clear", clear) < 0)) {
        BIO_free(clear);
        JS_FreeValue(ctx, out);
        JS_FreeValue(ctx, err);
        return JS_EXCEPTION;
    }
    BIO_free(clear);
    if (s->selection == WAIT_SELECTION && JS_IsUndefined(err)) {
        JS_SetPropertyStr(ctx, out, "hello", JS_TRUE);
        if (s->offer)
            JS_SetPropertyStr(ctx, out, "offer", JS_NewArrayBufferCopy(ctx, s->offer, s->offer_size));
        if (*s->servername) set_text(ctx, out, "servername", s->servername);
    }
    JS_SetPropertyStr(ctx, out, "secure", JS_NewBool(ctx, SSL_is_init_finished(ssl)));
    JS_SetPropertyStr(ctx, out, "ended", JS_NewBool(ctx, SSL_get_shutdown(ssl) & SSL_RECEIVED_SHUTDOWN));
    if (!JS_IsUndefined(err)) {
        JS_SetPropertyStr(ctx, out, "error", err);
        if (SSL_get_verify_result(ssl) != X509_V_OK)
            JS_SetPropertyStr(ctx, out, "verificationFailed", JS_TRUE);
        if (s->rejected_chain) {
            JSValue rejected = nm_rejected_chain(ctx, s->rejected_chain);
            if (JS_IsException(rejected) || JS_SetPropertyStr(ctx, out, "rejectedChain", rejected) < 0) {
                JS_FreeValue(ctx, out);
                return JS_EXCEPTION;
            }
        }
    }
    return out;
}

static JSValue tls_info(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "TLS session required");
    Session *s = JS_GetOpaque2(ctx, argv[0], session_class);
    if (!s) return JS_EXCEPTION;
    SSL *ssl = s->ssl;
    JSValue out = JS_NewObject(ctx);
    if (!SSL_is_init_finished(ssl)) return out;
    int verified = (SSL_get_verify_mode(ssl) & SSL_VERIFY_PEER) &&
                   SSL_get0_peer_certificate(ssl) && SSL_get_verify_result(ssl) == X509_V_OK;
    JS_SetPropertyStr(ctx, out, "authorized", JS_NewBool(ctx, verified));
    JS_SetPropertyStr(ctx, out, "reused", JS_NewBool(ctx, SSL_session_reused(ssl)));
    set_text(ctx, out, "protocol", SSL_get_version(ssl));
    set_text(ctx, out, "servername", SSL_get_servername(ssl, TLSEXT_NAMETYPE_host_name));
    const unsigned char *alpn;
    unsigned int length;
    SSL_get0_alpn_selected(ssl, &alpn, &length);
    if (length) JS_SetPropertyStr(ctx, out, "alpn", JS_NewStringLen(ctx, (const char *)alpn, length));
    const SSL_CIPHER *cipher = SSL_get_current_cipher(ssl);
    if (cipher) {
        JSValue desc = JS_NewObject(ctx);
        set_text(ctx, desc, "name", SSL_CIPHER_get_name(cipher));
        set_text(ctx, desc, "standardName", SSL_CIPHER_standard_name(cipher));
        set_text(ctx, desc, "version", SSL_CIPHER_get_version(cipher));
        JS_SetPropertyStr(ctx, out, "cipher", desc);
    }
    return out;
}

/* Keep the provider's actual order and duplicates. MoonBit gives the
 * public algorithm aliases their Node.js spellings. */
static JSValue tls_shared(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "TLS session required");
    Session *s = JS_GetOpaque2(ctx, argv[0], session_class);
    if (!s) return JS_EXCEPTION;
    JSValue names = JS_NewArray(ctx);
    if (JS_IsException(names)) return names;
    int count = SSL_get_shared_sigalgs(s->ssl, 0, NULL, NULL, NULL, NULL, NULL);
    for (int i = 0; i < count; i++) {
        int sign = NID_undef, hash = NID_undef;
        if (SSL_get_shared_sigalgs(s->ssl, i, &sign, &hash, NULL, NULL, NULL) <= 0) {
            JS_FreeValue(ctx, names);
            return JS_Throw(ctx, tls_error(ctx, "ERR_TLS_INVALID_STATE", "No shared algorithm metadata"));
        }
        const char *sig = OBJ_nid2sn(sign), *md = OBJ_nid2sn(hash);
        JSValue pair = JS_NewArray(ctx);
        if (JS_IsException(pair) ||
            JS_SetPropertyUint32(ctx, pair, 0, JS_NewString(ctx, sig ? sig : "UNDEF")) < 0 ||
            JS_SetPropertyUint32(ctx, pair, 1, JS_NewString(ctx, md ? md : "UNDEF")) < 0) {
            JS_FreeValue(ctx, pair);
            JS_FreeValue(ctx, names);
            return JS_EXCEPTION;
        }
        if (JS_SetPropertyUint32(ctx, names, (uint32_t)i, pair) < 0) {
            JS_FreeValue(ctx, names);
            return JS_EXCEPTION;
        }
    }
    return names;
}

/* Metadata only. The short-lived OpenSSL reference never escapes this call. */
static JSValue tls_ephemeral(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "TLS session required");
    Session *s = JS_GetOpaque2(ctx, argv[0], session_class);
    if (!s) return JS_EXCEPTION;
    if (SSL_is_server(s->ssl)) return JS_NULL;
    JSValue info = JS_NewObject(ctx);
    if (JS_IsException(info) || !SSL_is_init_finished(s->ssl)) return info;
    EVP_PKEY *peer = NULL;
    char curve[128];
    const char *type = NULL, *name = NULL;
    int bits = 0;
    if (SSL_get_peer_tmp_key(s->ssl, &peer) == 1 && peer) {
        if (EVP_PKEY_is_a(peer, "DH")) type = "DH";
        else if (EVP_PKEY_is_a(peer, "X25519")) name = "X25519";
        else if (EVP_PKEY_is_a(peer, "X448")) name = "X448";
        else if (EVP_PKEY_is_a(peer, "EC") &&
                 EVP_PKEY_get_group_name(peer, curve, sizeof(curve), NULL) == 1) name = curve;
        if (name) type = "ECDH";
        if (type) bits = EVP_PKEY_get_bits(peer);
    }
    EVP_PKEY_free(peer);
    if (!type) {
        int group = SSL_get_negotiated_group(s->ssl);
        if (group && (name = SSL_group_to_name(s->ssl, group))) type = "TLSGroup";
    }
    set_text(ctx, info, "type", type);
    set_text(ctx, info, "name", name);
    if (bits > 0) JS_SetPropertyStr(ctx, info, "size", JS_NewInt32(ctx, bits));
    return info;
}

static JSValue tls_disable_renegotiation(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "TLS session required");
    Session *s = JS_GetOpaque2(ctx, argv[0], session_class);
    if (!s) return JS_EXCEPTION;
    if (!(SSL_set_options(s->ssl, SSL_OP_NO_RENEGOTIATION) & SSL_OP_NO_RENEGOTIATION))
        return JS_Throw(ctx, tls_error(ctx, "ERR_TLS_INVALID_STATE", "Cannot disable renegotiation"));
    return JS_UNDEFINED;
}

static JSValue tls_chain(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "Incomplete certificate request");
    Session *s = JS_GetOpaque2(ctx, argv[0], session_class);
    if (!s) return JS_EXCEPTION;
    return nm_certificate_chain(ctx, s->ssl, JS_ToBool(ctx, argv[1]), argc > 2 && JS_ToBool(ctx, argv[2]));
}

static JSValue tls_check_name(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "Peer name and certificate required");
    size_t length;
    const char *host = JS_ToCStringLen(ctx, &length, argv[0]);
    if (!host) return JS_EXCEPTION;
    View v;
    if (get_view(ctx, argv[1], &v) < 0) {
        JS_FreeCString(ctx, host);
        return JS_EXCEPTION;
    }
    const unsigned char *raw = v.data;
    X509 *cert = v.size ? d2i_X509(NULL, &raw, v.size) : NULL;
    int ok = 0;
    if (cert && length && length == strlen(host) && host[0] != '.' && !strchr(host, '*')) {
        uint8_t bytes[16];
        if (!uv_inet_pton(AF_INET, host, bytes) || !uv_inet_pton(AF_INET6, host, bytes))
            ok = X509_check_ip_asc(cert, host, 0);
        else ok = X509_check_host(cert, host, length, X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS, NULL);
    }
    X509_free(cert);
    JS_FreeValue(ctx, v.root);
    JS_FreeCString(ctx, host);
    ERR_clear_error();
    return JS_NewBool(ctx, ok == 1);
}

static JSValue tls_ciphers(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    SSL_CTX *config = SSL_CTX_new(TLS_method());
    if (!config) return JS_Throw(ctx, tls_error(ctx, "ERR_TLS_INVALID_CONTEXT", "Failed to load TLS ciphers"));
    STACK_OF(SSL_CIPHER) *list = SSL_CTX_get_ciphers(config);
    JSValue result = JS_NewArray(ctx);
    for (int i = 0; i < sk_SSL_CIPHER_num(list); i++)
        JS_SetPropertyUint32(ctx, result, (uint32_t)i, JS_NewString(ctx, SSL_CIPHER_get_name(sk_SSL_CIPHER_value(list, i))));
    SSL_CTX_free(config);
    return result;
}

int nm_install_tls(JSContext *ctx, JSValueConst host) {
    if (nm_install_x509(ctx, host) < 0) return -1;
    uv_once(&class_once, register_ids);
    JSRuntime *rt = JS_GetRuntime(ctx);
    const JSClassDef secure_context = { .class_name = "SecureContext", .finalizer = context_finalizer };
    const JSClassDef session = { .class_name = "TLS", .finalizer = session_finalizer };
    if ((!JS_IsRegisteredClass(rt, context_class) && JS_NewClass(rt, context_class, &secure_context) < 0) ||
        (!JS_IsRegisteredClass(rt, session_class) && JS_NewClass(rt, session_class, &session) < 0))
        return -1;
    const struct { const char *name; JSCFunction *func; int argc; } methods[] = {
        {"tlsContext", tls_context, 6}, {"tlsSession", tls_session, 8},
        {"tlsAddCRL", tls_add_crl, 2}, {"tlsPfx", tls_pfx, 3},
        {"tlsIdentity", tls_identity, 3}, {"tlsFragment", tls_fragment, 2},
        {"tlsExchange", tls_exchange, 3}, {"tlsClose", tls_close, 1},
        {"tlsInfo", tls_info, 1}, {"tlsChain", tls_chain, 3},
        {"tlsShared", tls_shared, 1}, {"tlsEphemeral", tls_ephemeral, 1},
        {"tlsDisableRenegotiation", tls_disable_renegotiation, 1},
        {"tlsCheckName", tls_check_name, 2}, {"tlsCiphers", tls_ciphers, 0}
    };
    for (size_t i = 0; i < sizeof(methods) / sizeof(*methods); i++)
        if (nm_bind(ctx, host, methods[i].name, methods[i].func, methods[i].argc) < 0) return -1;
    set_text(ctx, host, "opensslVersion", OpenSSL_version(OPENSSL_VERSION));
    return 0;
}
