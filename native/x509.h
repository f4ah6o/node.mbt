#ifndef NM_X509_H
#define NM_X509_H
#include "host.h"
#include <openssl/ssl.h>

int nm_install_x509(JSContext *ctx, JSValueConst host);
JSValue nm_certificate_chain(JSContext *ctx, SSL *ssl, int local, int verified);
#endif
