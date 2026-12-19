// Stable Node-API ABI over QuickJS. A handle owns exactly one QuickJS value
// until its scope closes. No JSValue crosses a worker or libuv work thread.
#include "host.h"
#define NAPI_VERSION 10
#include <node_api.h>
#include <dlfcn.h>
#include <limits.h>
#include <math.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unicode/ustring.h>

#define NAPI(fn) napi_status NAPI_CDECL fn
#define VALUE(handle) ((handle)->value)

typedef struct HandleScope {
    struct HandleScope *parent;
    napi_value values;
    bool escapable;
    bool escaped;
    bool implicit;
} HandleScope;

struct napi_value__ {
    JSValue value;
    napi_value next;
};

struct napi_callback_info__ {
    JSValueConst receiver;
    JSValueConst target;
    JSValueConst arguments;
    void *data;
};

typedef struct Callback {
    napi_env env;
    napi_callback call;
    void *data;
} Callback;

typedef struct NativeResource NativeResource;
typedef struct Cleanup Cleanup;

struct napi_env__ {
    napi_env next;
    JSContext *ctx;
    pthread_t owner;
    char *filename;
    int32_t version;
    HandleScope *scope;
    napi_extended_error_info last;
    JSValue bridge;
    JSValue exception;
    bool pending;
    bool closing;
    bool destroying;
    int64_t external_memory;
    int64_t gc_watermark;
    void *instance;
    napi_finalize instance_finalize;
    void *instance_hint;
    napi_ref refs;
    NativeResource *resources;
    NativeResource *garbage;
    uv_async_t drain;
    uint64_t hook_sequence;
    Cleanup *hooks;
    napi_async_cleanup_hook_handle async_hooks;
    napi_deferred deferred;
    napi_async_work work;
    napi_threadsafe_function thread_functions;
    napi_async_context async_contexts;
    napi_callback_scope callback_scopes;
};

static _Thread_local napi_env environments;
static JSClassID callback_class, resource_class, external_class, ticket_class;
static uv_once_t addon_once = UV_ONCE_INIT;

static const char *const messages[] = {
    NULL, "Invalid argument", "An object was expected", "A string was expected",
    "A string or symbol was expected", "A function was expected", "A number was expected",
    "A boolean was expected", "An array was expected", "Unknown failure",
    "An exception is pending", "The async work item was cancelled",
    "napi_escape_handle already called on scope", "Invalid handle scope usage",
    "Invalid callback scope usage", "Thread-safe function queue is full",
    "Thread-safe function is closing", "A bigint was expected", "A date was expected",
    "An arraybuffer was expected", "A detachable arraybuffer was expected",
    "Operation would deadlock", "External buffers are not allowed", "Cannot run JavaScript"
};

static napi_status status(napi_env env, napi_status code) {
    env->last.error_code = code;
    env->last.error_message = messages[code];
    env->last.engine_reserved = NULL;
    env->last.engine_error_code = 0;
    return code;
}

static napi_status save_exception(napi_env env) {
    JSValue value = JS_GetException(env->ctx);
    if (env->pending) JS_FreeValue(env->ctx, value);
    else {
        env->exception = value;
        env->pending = true;
    }
    return status(env, napi_pending_exception);
}

static JSValue take_exception(napi_env env) {
    JSValue value = env->exception;
    env->exception = JS_UNDEFINED;
    env->pending = false;
    return value;
}

#define OWNER() do { \
    if (!env) return napi_invalid_arg; \
    if (!pthread_equal(env->owner, pthread_self())) return napi_cannot_run_js; \
} while (0)
#define CHECK() do { \
    OWNER(); \
    if (env->destroying) return status(env, napi_cannot_run_js); \
    if (env->pending) return status(env, napi_pending_exception); \
} while (0)
#define REQUIRE(expr) do { if (!(expr)) return status(env, napi_invalid_arg); } while (0)
#define EXPECT(expr, code) do { if (!(expr)) return status(env, code); } while (0)
#define OK() return status(env, napi_ok)

static JSValue invoke(napi_env env, const char *name, int argc, JSValueConst *argv) {
    JSValue fn = JS_GetPropertyStr(env->ctx, env->bridge, name);
    if (JS_IsException(fn)) return fn;
    JSValue result = JS_Call(env->ctx, fn, JS_UNDEFINED, argc, argv);
    JS_FreeValue(env->ctx, fn);
    return result;
}

static void open_scope(napi_env env, HandleScope *scope) {
    *scope = (HandleScope){ .parent = env->scope, .implicit = true };
    env->scope = scope;
}

static void release_scope(napi_env env) {
    HandleScope *scope = env->scope;
    env->scope = scope->parent;
    while (scope->values) {
        napi_value handle = scope->values;
        scope->values = handle->next;
        JS_FreeValue(env->ctx, handle->value);
        free(handle);
    }
    if (!scope->implicit) free(scope);
}

static void close_scope(napi_env env, HandleScope *scope) {
    while (env->scope != scope) release_scope(env);
    release_scope(env);
}

static napi_status into_scope(napi_env env, HandleScope *scope, JSValue value, napi_value *result) {
    if (JS_IsException(value)) return save_exception(env);
    if (!scope || !result) {
        JS_FreeValue(env->ctx, value);
        return status(env, napi_invalid_arg);
    }
    napi_value handle = malloc(sizeof(*handle));
    if (!handle) {
        JS_FreeValue(env->ctx, value);
        JS_ThrowOutOfMemory(env->ctx);
        return save_exception(env);
    }
    *handle = (struct napi_value__){ .value = value, .next = scope->values };
    scope->values = handle;
    *result = handle;
    OK();
}

static napi_status value_out(napi_env env, JSValue value, napi_value *result) {
    return into_scope(env, env->scope, value, result);
}

static napi_status optional_out(napi_env env, JSValue value, napi_value *result) {
    if (result) return value_out(env, value, result);
    if (JS_IsException(value)) return save_exception(env);
    JS_FreeValue(env->ctx, value);
    OK();
}

static napi_status boolean_out(napi_env env, JSValue value, bool *result) {
    if (JS_IsException(value)) return save_exception(env);
    *result = JS_ToBool(env->ctx, value);
    JS_FreeValue(env->ctx, value);
    OK();
}

NAPI(napi_get_last_error_info)(node_api_basic_env env, const napi_extended_error_info **result) {
    OWNER();
    if (!result) return napi_invalid_arg;
    *result = &env->last;
    return napi_ok;
}

NAPI(napi_get_version)(node_api_basic_env env, uint32_t *result) {
    OWNER();
    REQUIRE(result);
    *result = NAPI_VERSION;
    OK();
}

NAPI(napi_get_node_version)(node_api_basic_env env, const napi_node_version **result) {
    static const napi_node_version version = {26, 15, 0, "node-mbt"};
    OWNER();
    REQUIRE(result);
    *result = &version;
    OK();
}

NAPI(node_api_get_module_file_name)(node_api_basic_env env, const char **result) {
    OWNER();
    REQUIRE(result);
    *result = env->filename;
    OK();
}

NAPI(napi_get_uv_event_loop)(node_api_basic_env env, struct uv_loop_s **result) {
    OWNER();
    REQUIRE(result);
    *result = nm_loop(env->ctx);
    OK();
}

NAPI(napi_open_handle_scope)(napi_env env, napi_handle_scope *result) {
    OWNER();
    REQUIRE(result);
    HandleScope *scope = malloc(sizeof(*scope));
    EXPECT(scope, napi_generic_failure);
    open_scope(env, scope);
    scope->implicit = false;
    *result = (napi_handle_scope)scope;
    OK();
}

NAPI(napi_close_handle_scope)(napi_env env, napi_handle_scope handle) {
    OWNER();
    REQUIRE(handle);
    EXPECT(env->scope == (HandleScope *)handle && !env->scope->implicit &&
           !env->scope->escapable, napi_handle_scope_mismatch);
    release_scope(env);
    OK();
}

NAPI(napi_open_escapable_handle_scope)(napi_env env, napi_escapable_handle_scope *result) {
    OWNER();
    REQUIRE(result);
    napi_handle_scope scope;
    napi_status code = napi_open_handle_scope(env, &scope);
    if (code != napi_ok) return code;
    env->scope->escapable = true;
    *result = (napi_escapable_handle_scope)scope;
    OK();
}

NAPI(napi_close_escapable_handle_scope)(napi_env env, napi_escapable_handle_scope handle) {
    OWNER();
    REQUIRE(handle);
    EXPECT(env->scope == (HandleScope *)handle && env->scope->escapable, napi_handle_scope_mismatch);
    release_scope(env);
    OK();
}

NAPI(napi_escape_handle)(napi_env env, napi_escapable_handle_scope handle,
                          napi_value value, napi_value *result) {
    OWNER();
    REQUIRE(handle && value && result);
    HandleScope *scope = (HandleScope *)handle;
    EXPECT(env->scope == scope && scope->escapable, napi_handle_scope_mismatch);
    EXPECT(!scope->escaped, napi_escape_called_twice);
    scope->escaped = true;
    return into_scope(env, scope->parent, JS_DupValue(env->ctx, VALUE(value)), result);
}

#include "addon_values.h"
#include "addon_object.h"
#include "addon_lifetime.h"
#include "addon_bytes.h"
#include "addon_async.h"
#include "addon_loader.h"
