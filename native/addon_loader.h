// Shared libraries are process-scoped. Their registration callbacks instead
// get a separate environment for each load, including loads from Workers.
typedef struct NativeLibrary {
    struct NativeLibrary *next;
    dev_t device;
    ino_t inode;
    void *handle;
    napi_addon_register_func init;
    int32_t version;
} NativeLibrary;

static NativeLibrary *libraries;
static pthread_mutex_t library_lock = PTHREAD_MUTEX_INITIALIZER;
static _Thread_local napi_addon_register_func legacy_initializer;
static _Thread_local bool loading_library;

void NAPI_CDECL napi_module_register(napi_module *module) {
    if (loading_library && module && module->nm_version == NAPI_MODULE_VERSION)
        legacy_initializer = module->nm_register_func;
}

static JSValue load_error(JSContext *ctx, const char *message) {
    JSValue err = JS_NewError(ctx);
    if (JS_IsException(err)) return err;
    JS_SetPropertyStr(ctx, err, "code", JS_NewString(ctx, "ERR_DLOPEN_FAILED"));
    JS_SetPropertyStr(ctx, err, "message", JS_NewString(ctx, message));
    return JS_Throw(ctx, err);
}

static NativeLibrary *open_library(JSContext *ctx, const char *filename) {
    struct stat info;
    if (stat(filename, &info)) {
        load_error(ctx, "Cannot stat native module");
        return NULL;
    }
    pthread_mutex_lock(&library_lock);
    for (NativeLibrary *lib = libraries; lib; lib = lib->next) {
        if (lib->device == info.st_dev && lib->inode == info.st_ino) {
            pthread_mutex_unlock(&library_lock);
            return lib;
        }
    }
    NativeLibrary *lib = calloc(1, sizeof(*lib));
    if (!lib) {
        pthread_mutex_unlock(&library_lock);
        JS_ThrowOutOfMemory(ctx);
        return NULL;
    }
    legacy_initializer = NULL;
    loading_library = true;
    // Eager, local resolution ensures unsupported symbols fail on import.
    // Never make private runtime symbols available with RTLD_GLOBAL.
    lib->handle = dlopen(filename, RTLD_NOW | RTLD_LOCAL);
    loading_library = false;
    if (!lib->handle) {
        const char *message = dlerror();
        free(lib);
        pthread_mutex_unlock(&library_lock);
        load_error(ctx, message ? message : "Failed to load native module");
        return NULL;
    }
    lib->device = info.st_dev;
    lib->inode = info.st_ino;
    lib->init = dlsym(lib->handle, "napi_register_module_v1");
    if (!lib->init) lib->init = legacy_initializer;
    legacy_initializer = NULL;
    int32_t (*version)(void) = dlsym(lib->handle, "node_api_module_get_api_version_v1");
    lib->version = version ? version() : 8;
    // Native libraries may have process-global callbacks or thread-local
    // destructors. Keep their code mapped until process termination.
    lib->next = libraries;
    libraries = lib;
    pthread_mutex_unlock(&library_lock);
    return lib;
}

static JSValue addon_load(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc != 4 || !JS_IsString(argv[0]) || !JS_IsString(argv[1]) || !JS_IsObject(argv[3]))
        return JS_ThrowTypeError(ctx, "Invalid Node-API loader arguments");
    const char *filename = JS_ToCString(ctx, argv[0]);
    if (!filename) return JS_EXCEPTION;
    NativeLibrary *lib = open_library(ctx, filename);
    JS_FreeCString(ctx, filename);
    if (!lib) return JS_EXCEPTION;
    if (!lib->init) return load_error(ctx, "Module has no declared entry point.");
    if (lib->version <= 0 || lib->version > NAPI_VERSION)
        return load_error(ctx, "Unsupported Node-API version");
    const char *url = JS_ToCString(ctx, argv[1]);
    if (!url) return JS_EXCEPTION;
    napi_env env = calloc(1, sizeof(*env));
    if (env) env->filename = strdup(url);
    JS_FreeCString(ctx, url);
    if (!env || !env->filename) {
        free(env);
        return JS_ThrowOutOfMemory(ctx);
    }
    if (uv_async_init(nm_loop(ctx), &env->drain, drain_resources)) {
        free(env->filename);
        free(env);
        return load_error(ctx, "Cannot initialize Node-API cleanup queue");
    }
    env->drain.data = env;
    uv_unref((uv_handle_t *)&env->drain);
    env->ctx = ctx;
    env->owner = pthread_self();
    env->version = lib->version;
    env->bridge = JS_DupValue(ctx, argv[3]);
    env->exception = JS_UNDEFINED;
    env->next = environments;
    environments = env;
    HandleScope scope;
    open_scope(env, &scope);
    napi_value exports = NULL, result = NULL;
    if (value_out(env, JS_DupValue(ctx, argv[2]), &exports) == napi_ok)
        result = lib->init(env, exports);
    JSValue value = env->pending ? JS_Throw(ctx, take_exception(env))
        : JS_DupValue(ctx, result ? VALUE(result) : argv[2]);
    close_scope(env, &scope);
    return value;
}

static void allocate_addon_classes(void) {
    JS_NewClassID(&callback_class);
    JS_NewClassID(&resource_class);
    JS_NewClassID(&external_class);
    JS_NewClassID(&ticket_class);
}

int nm_install_addon(JSContext *ctx, JSValueConst host) {
    uv_once(&addon_once, allocate_addon_classes);
    JSRuntime *rt = JS_GetRuntime(ctx);
    const JSClassDef callback = {.class_name = "NodeApiCallback", .finalizer = finalize_callback};
    const JSClassDef resource = {.class_name = "NodeApiResource", .finalizer = finalize_resource};
    const JSClassDef external = {.class_name = "External", .finalizer = finalize_resource};
    const JSClassDef ticket = {.class_name = "NodeApiTicket", .finalizer = free_ticket};
    if (JS_NewClass(rt, callback_class, &callback) < 0 ||
        JS_NewClass(rt, resource_class, &resource) < 0 ||
        JS_NewClass(rt, external_class, &external) < 0 ||
        JS_NewClass(rt, ticket_class, &ticket) < 0) return -1;
    return nm_bind(ctx, host, "addonLoad", addon_load, 4);
}

// An external Buffer's backing memory belongs to its producer. Detach
// live views before calling the deleter. When shutdown interrupts an active
// job we defer cleanup until libuv has drained all native operations.
static void detach_external_buffers(napi_env env) {
    for (NativeResource *item = env->resources; item; item = item->next) {
        if (item->dead || JS_IsUndefined(item->buffer_weak)) continue;
        JSValue array = invoke(env, "deref", 1, &item->buffer_weak);
        if (JS_IsException(array)) {
            JS_FreeValue(env->ctx, JS_GetException(env->ctx));
            continue;
        }
        if (nm_qjs_can_detach(array)) JS_DetachArrayBuffer(env->ctx, array);
        JS_FreeValue(env->ctx, array);
    }
    // JS_DetachArrayBuffer transfers release responsibility to the drain
    // queue. Process it on the JS thread before ordinary cleanup hooks.
    drain_resources(&env->drain);
}

void nm_shutdown_addon(JSContext *ctx) {
    bool busy = uv_loop_alive(nm_loop(ctx));
    for (napi_env env = environments; env; env = env->next) {
        if (env->ctx == ctx && (env->work || env->thread_functions)) busy = true;
    }
    for (napi_env env = environments; env; env = env->next) {
        if (env->ctx != ctx || env->closing) continue;
        env->closing = true;
        HandleScope scope;
        open_scope(env, &scope);
        if (!busy) detach_external_buffers(env);
        // Both hook types share one LIFO order. An async hook can remove
        // itself or a pending hook, so do not retain its address across a call.
        for (;;) {
            napi_async_cleanup_hook_handle h = env->async_hooks;
            while (h && h->started) h = h->next;
            Cleanup *hook = env->hooks;
            if (!hook && !h) break;
            if (h && (!hook || h->sequence > hook->sequence)) {
                h->started = true;
                h->callback(h, h->data);
            } else {
                env->hooks = hook->next;
                hook->callback(hook->data);
                free(hook);
            }
        }
        for (napi_async_work work = env->work; work; work = work->next)
            if (work->queued) uv_cancel((uv_req_t *)&work->request);
        for (napi_threadsafe_function fn = env->thread_functions; fn; fn = fn->next) tsfn_close(fn);
        uv_handle_t *drain = (uv_handle_t *)&env->drain;
        if (env->async_hooks) uv_ref(drain);
        else if (!uv_is_closing(drain)) uv_close(drain, NULL);
        close_scope(env, &scope);
    }
}

void nm_free_addon(JSContext *ctx) {
    // All libuv work has settled. Disable every JS-to-addon callback before
    // releasing strong references, then retire surviving native resources.
    for (napi_env env = environments; env; env = env->next)
        if (env->ctx == ctx) env->destroying = true;
    for (napi_env env = environments; env; env = env->next) {
        if (env->ctx != ctx) continue;
        while (env->scope) release_scope(env);
        while (env->callback_scopes) napi_close_callback_scope(env, env->callback_scopes);
        while (env->work) {
            // A queued completion can be abandoned when the engine stops.
            env->work->queued = false;
            napi_delete_async_work(env, env->work);
        }
        while (env->async_contexts) napi_async_destroy(env, env->async_contexts);
        while (env->deferred) delete_deferred(env->deferred);
        while (env->resources) release_native(env->resources);
        call_finalize(env, env->instance_finalize, env->instance, env->instance_hint);
        while (env->refs) napi_delete_reference(env, env->refs);
        JS_FreeValue(ctx, env->bridge);
        JS_FreeValue(ctx, env->exception);
    }
    napi_env *slot = &environments;
    while (*slot) {
        napi_env env = *slot;
        if (env->ctx != ctx) {
            slot = &env->next;
            continue;
        }
        *slot = env->next;
        free(env->filename);
        free(env);
    }
}
