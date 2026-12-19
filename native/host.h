#ifndef NM_HOST_H
#define NM_HOST_H

#include <quickjs.h>
#include <uv.h>

uv_loop_t *nm_loop(JSContext *ctx);
// Ownership stays with the caller. The queue roots a copy until dispatch or shutdown.
void nm_enqueue(JSContext *ctx, JSValueConst fn, int argc, JSValueConst *argv);
JSValue nm_error(JSContext *ctx, int uv_negative, const char *syscall, const char *path);
int nm_bind(JSContext *ctx, JSValueConst host, const char *name, JSCFunction *func, int arity);

int nm_install_fs(JSContext *ctx, JSValueConst host);
void nm_shutdown_fs(JSContext *ctx);
#endif
