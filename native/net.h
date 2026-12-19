#ifndef NM_NET_H
#define NM_NET_H

#include "host.h"

int nm_net_parse_address(JSContext *ctx, JSValueConst host, JSValueConst port,
                         struct sockaddr_storage *addr, int listener);
JSValue nm_net_address(JSContext *ctx, const struct sockaddr *address, int endpoint);

#endif
