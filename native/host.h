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
int nm_install_buffer(JSContext *ctx, JSValueConst host);
JSValue nm_utf8_string(JSContext *ctx, const uint8_t *data, size_t length);
int nm_install_js_stream(JSContext *ctx, JSValueConst host);
int nm_install_net(JSContext *ctx, JSValueConst host);
void nm_shutdown_net(JSContext *ctx);
typedef struct ModuleStore ModuleStore;
ModuleStore *nm_modules(JSContext *ctx);
ModuleStore *nm_install_modules(JSContext *ctx, JSValueConst host);
void nm_free_modules(JSContext *ctx, ModuleStore *store);
JSValue nm_call(JSContext *ctx, const char *name, int argc, JSValueConst *argv);
void nm_mark_handled(JSContext *ctx, JSValueConst promise);
void *nm_open_raw(const char *args, size_t length);
int nm_install_tls(JSContext *ctx, JSValueConst host);
int nm_install_worker(JSContext *ctx, JSValueConst host);
void nm_worker_loop_started(void);
void nm_shutdown_worker(JSContext *ctx);
int nm_worker_error(JSContext *ctx, JSValueConst error);
int nm_worker_cancelled(void);
int nm_install_tty(JSContext *ctx, JSValueConst host);
void nm_shutdown_tty(JSContext *ctx);
int nm_install_platform(JSContext *ctx, JSValueConst host);
int nm_install_performance(JSContext *ctx, JSValueConst host);
void nm_shutdown_performance(JSContext *ctx);
void nm_force_gc(JSContext *ctx);
JSValue nm_qjs_async_frame(JSContext *ctx, JSValueConst frame, int replace);
int nm_install_async_hooks(JSContext *ctx, JSValueConst host);
int nm_install_dgram(JSContext *ctx, JSValueConst host);
int nm_install_http2(JSContext *ctx, JSValueConst host);
int nm_install_zlib(JSContext *ctx, JSValueConst host);
void nm_shutdown_zlib(JSContext *ctx);
void nm_shutdown_dgram(JSContext *ctx);
int nm_install_child(JSContext *ctx, JSValueConst host);
void nm_shutdown_child(JSContext *ctx);
int nm_install_dns(JSContext *ctx, JSValueConst host);
void nm_shutdown_dns(JSContext *ctx);
int nm_install_utilities(JSContext *ctx, JSValueConst host);
int nm_install_crypto(JSContext *ctx, JSValueConst host);
void nm_shutdown_crypto(JSContext *ctx);
int nm_install_vm(JSContext *ctx, JSValueConst host);
int nm_install_intl(JSContext *ctx, JSValueConst host);
int nm_install_signals(JSContext *ctx, JSValueConst host);
void nm_shutdown_signals(JSContext *ctx);
int nm_install_wasm(JSContext *ctx, JSValueConst host);
int nm_install_sqlite(JSContext *ctx, JSValueConst host);
int nm_install_addon(JSContext *ctx, JSValueConst host);
void nm_shutdown_addon(JSContext *ctx);
void nm_free_addon(JSContext *ctx);
#endif
