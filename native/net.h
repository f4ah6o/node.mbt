#ifndef NM_NET_H
#define NM_NET_H

#include "host.h"

int nm_net_parse_address(JSContext *ctx, JSValueConst host, JSValueConst port,
                         struct sockaddr_storage *addr, int listener);
JSValue nm_net_address(JSContext *ctx, const struct sockaddr *address, int endpoint);
uv_stream_t *nm_net_transfer(JSContext *ctx, uint32_t id);
void nm_net_sent(uv_stream_t *stream);
JSValue nm_net_adopt(JSContext *ctx, uv_pipe_t *source);

#endif
