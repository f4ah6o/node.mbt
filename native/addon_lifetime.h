struct napi_ref__ {
    napi_env env;
    napi_ref next;
    napi_ref *slot;
    JSValue strong;
    JSValue weak;
    uint32_t count;
};

struct NativeResource {
    napi_env env;
    NativeResource *next;
    NativeResource **slot;
    NativeResource *queued;
    void *data;
    void *hint;
    napi_finalize finalize;
    napi_type_tag tag;
    JSValue buffer_weak;
    void *string;
    bool dead;
};

struct Cleanup {
    Cleanup *next;
    napi_cleanup_hook callback;
    void *data;
    uint64_t sequence;
};

struct napi_async_cleanup_hook_handle__ {
    napi_env env;
    napi_async_cleanup_hook_handle next;
    napi_async_cleanup_hook callback;
    void *data;
    bool started;
    uint64_t sequence;
};

NAPI(napi_create_reference)(napi_env env, napi_value object, uint32_t count, napi_ref *out) {
    CHECK();
    REQUIRE(out && object);
    bool can_weaken = JS_IsObject(VALUE(object)) || JS_IsSymbol(VALUE(object));
    REQUIRE(can_weaken || env->version >= 10);
    napi_ref ref = calloc(1, sizeof(*ref));
    EXPECT(ref, napi_generic_failure);
    ref->env = env;
    ref->strong = JS_UNDEFINED;
    ref->weak = JS_UNDEFINED;
    if (can_weaken) {
        ref->weak = invoke(env, "weak", 1, &VALUE(object));
        if (JS_IsException(ref->weak)) {
            free(ref);
            return save_exception(env);
        }
    }
    ref->count = count;
    if (count) ref->strong = JS_DupValue(env->ctx, VALUE(object));
    ref->slot = &env->refs;
    ref->next = env->refs;
    if (ref->next) ref->next->slot = &ref->next;
    env->refs = ref;
    *out = ref;
    OK();
}

NAPI(napi_delete_reference)(node_api_basic_env env, napi_ref ref) {
    OWNER();
    REQUIRE(ref && ref->env == env);
    *ref->slot = ref->next;
    if (ref->next) ref->next->slot = ref->slot;
    JS_FreeValue(env->ctx, ref->strong);
    JS_FreeValue(env->ctx, ref->weak);
    free(ref);
    OK();
}

static JSValue reference_value(napi_env env, napi_ref ref) {
    if (ref->count) return JS_DupValue(env->ctx, ref->strong);
    if (JS_IsUndefined(ref->weak)) return JS_UNDEFINED;
    return invoke(env, "deref", 1, &ref->weak);
}

NAPI(napi_get_reference_value)(napi_env env, napi_ref ref, napi_value *result) {
    OWNER();
    REQUIRE(ref && ref->env == env && result);
    // A wrap finalizer may inspect and delete a weak reference during
    // teardown. There is no live target to resurrect in this environment.
    if (env->destroying && !ref->count) {
        *result = NULL;
        OK();
    }
    EXPECT(!env->pending, napi_pending_exception);
    JSValue value = reference_value(env, ref);
    if (!ref->count && JS_IsUndefined(value)) {
        *result = NULL;
        OK();
    }
    return value_out(env, value, result);
}

NAPI(napi_reference_ref)(napi_env env, napi_ref ref, uint32_t *result) {
    CHECK();
    REQUIRE(ref && ref->env == env);
    EXPECT(ref->count < UINT32_MAX, napi_generic_failure);
    if (!ref->count) {
        JSValue value = reference_value(env, ref);
        if (JS_IsException(value)) return save_exception(env);
        if (JS_IsUndefined(value)) {
            if (result) *result = 0;
            OK();
        }
        ref->strong = value;
    }
    ++ref->count;
    if (result) *result = ref->count;
    OK();
}

NAPI(napi_reference_unref)(napi_env env, napi_ref ref, uint32_t *result) {
    OWNER();
    REQUIRE(ref && ref->env == env);
    EXPECT(ref->count, napi_generic_failure);
    if (!--ref->count) {
        JS_FreeValue(env->ctx, ref->strong);
        ref->strong = JS_UNDEFINED;
    }
    if (result) *result = ref->count;
    OK();
}

static NativeResource *new_resource(napi_env env, void *data, napi_finalize finalize, void *hint) {
    NativeResource *item = calloc(1, sizeof(*item));
    if (!item) return NULL;
    item->env = env;
    item->data = data;
    item->buffer_weak = JS_UNDEFINED;
    item->hint = hint;
    item->finalize = finalize;
    item->slot = &env->resources;
    item->next = env->resources;
    if (item->next) item->next->slot = &item->next;
    env->resources = item;
    return item;
}

static void unlink_resource(NativeResource *item) {
    *item->slot = item->next;
    if (item->next) item->next->slot = item->slot;
    JS_FreeValue(item->env->ctx, item->buffer_weak);
    item->buffer_weak = JS_UNDEFINED;
    item->env = NULL;
}

// QuickJS finalizers may run during a collection or while freeing the runtime.
// Never invoke an add-on from inside the collector. The primary event loop
// drains the queue on its owner thread and shutdown visits surviving records.
static void collect_resource(NativeResource *item) {
    if (!item) return;
    napi_env env = item->env;
    if (!env) {
        free(item);
        return;
    }
    item->dead = true;
    item->queued = env->garbage;
    env->garbage = item;
    if (!env->closing) {
        uv_ref((uv_handle_t *)&env->drain);
        uv_async_send(&env->drain);
    }
}

// QuickJS holds a view of the add-on's immutable storage, including embedded
// NULs. Its release hook runs in the collector and can only queue a finalizer.
JSValue nm_new_external_string(JSContext *, void *, size_t, int, void (*)(void *), void *, void **);
void nm_invalidate_external_string(void *);

static void collect_external_string(void *opaque) {
    NativeResource *item = opaque;
    item->string = NULL;
    collect_resource(item);
}

static napi_status external_string(napi_env env, void *data, size_t length, bool wide,
                                   node_api_basic_finalize finalize, void *hint,
                                   napi_value *result, bool *copied) {
    CHECK();
    REQUIRE(result && (data || !length));
    if (length == NAPI_AUTO_LENGTH) {
        if (wide) {
            const char16_t *chars = data;
            for (length = 0; chars[length]; ++length) {}
        } else {
            length = strlen(data);
        }
    }
    REQUIRE(length <= 0x3fffffff);
    if (length == 0) {
        // An empty primitive has no backing to retain. Node releases the
        // supplied storage before returning, without reporting a copy.
        napi_status rc = value_out(env, JS_NewString(env->ctx, ""), result);
        if (rc != napi_ok) return rc;
        if (copied) *copied = false;
        if (finalize) finalize(env, data, hint);
        OK();
    }
    // Reserve the handle before transferring ownership. On any failure
    // the caller still owns the buffer, even when a finalizer was supplied.
    napi_value handle;
    napi_status rc = value_out(env, JS_UNDEFINED, &handle);
    if (rc != napi_ok) return rc;
    NativeResource *item = new_resource(env, data, finalize, hint);
    if (!item) {
        JS_ThrowOutOfMemory(env->ctx);
        return save_exception(env);
    }
    JSValue string = nm_new_external_string(env->ctx, data, length, wide,
                                            collect_external_string, item, &item->string);
    if (JS_IsException(string)) {
        unlink_resource(item);
        free(item);
        return save_exception(env);
    }
    handle->value = string;
    *result = handle;
    if (copied) *copied = false;
    OK();
}

NAPI(node_api_create_external_string_latin1)(napi_env env, char *data, size_t length,
        node_api_basic_finalize finalize, void *hint, napi_value *result, bool *copied) {
    return external_string(env, data, length, false, finalize, hint, result, copied);
}

NAPI(node_api_create_external_string_utf16)(napi_env env, char16_t *data, size_t length,
        node_api_basic_finalize finalize, void *hint, napi_value *result, bool *copied) {
    return external_string(env, data, length, true, finalize, hint, result, copied);
}

static void finalize_resource(JSRuntime *rt, JSValue holder) {
    JSClassID id = JS_GetClassID(holder);
    collect_resource(JS_GetOpaque(holder, id));
}

static void report_exception(napi_env env) {
    if (!env->pending) return;
    JSValue exception = take_exception(env);
    if (!env->closing) {
        JSValue fn = JS_GetPropertyStr(env->ctx, env->bridge, "rethrow");
        if (!JS_IsException(fn)) {
            nm_enqueue(env->ctx, fn, 1, &exception);
            JS_FreeValue(env->ctx, fn);
        } else {
            JS_FreeValue(env->ctx, JS_GetException(env->ctx));
        }
    }
    JS_FreeValue(env->ctx, exception);
}

static void call_finalize(napi_env env, napi_finalize callback, void *data, void *hint) {
    if (!callback) return;
    HandleScope scope;
    open_scope(env, &scope);
    callback(env, data, hint);
    report_exception(env);
    close_scope(env, &scope);
}

static void release_native(NativeResource *item) {
    napi_env env = item->env;
    napi_finalize callback = item->finalize;
    void *data = item->data, *hint = item->hint;
    if (item->string) {
        // Only environment teardown releases live resources. No more user
        // script can run, but QuickJS will drop its remaining references later.
        nm_invalidate_external_string(item->string);
        item->dead = true;
    }
    unlink_resource(item);
    // A live token may later be reclaimed by JS_FreeRuntime. Its finalizer
    // will only free the inert record after this point.
    if (item->dead) free(item);
    call_finalize(env, callback, data, hint);
}

static void drain_resources(uv_async_t *handle) {
    napi_env env = handle->data;
    uv_unref((uv_handle_t *)handle);
    while (env->garbage) {
        NativeResource *item = env->garbage;
        env->garbage = item->queued;
        release_native(item);
    }
}

static JSValue resource_token(napi_env env, JSClassID id, void *data,
                              napi_finalize finalize, void *hint) {
    JSValue token = JS_NewObjectClass(env->ctx, id);
    if (JS_IsException(token)) return token;
    NativeResource *item = new_resource(env, data, finalize, hint);
    if (!item) {
        JS_FreeValue(env->ctx, token);
        return JS_ThrowOutOfMemory(env->ctx);
    }
    JS_SetOpaque(token, item);
    return token;
}

NAPI(napi_create_external)(napi_env env, void *data, node_api_basic_finalize cb,
                            void *hint, napi_value *result) {
    CHECK();
    REQUIRE(result);
    return value_out(env, resource_token(env, external_class, data, cb, hint), result);
}

NAPI(napi_get_value_external)(napi_env env, napi_value value, void **result) {
    CHECK();
    REQUIRE(value && result);
    NativeResource *item = JS_GetOpaque(VALUE(value), external_class);
    REQUIRE(item && item->env);
    *result = item->data;
    OK();
}

enum { WRAPPED, FINALIZER, TYPE_TAG };

static napi_status attach_resource(napi_env env, napi_value object, int kind, void *data,
                                    napi_finalize callback, void *hint, napi_ref *ref,
                                    const napi_type_tag *tag) {
    CHECK();
    REQUIRE(object && JS_IsObject(VALUE(object)));
    JSValue token = resource_token(env, resource_class, data, callback, hint);
    if (JS_IsException(token)) return save_exception(env);
    NativeResource *item = JS_GetOpaque(token, resource_class);
    if (tag) item->tag = *tag;
    JSValue args[] = {VALUE(object), token, JS_NewInt32(env->ctx, kind)};
    JSValue linked = invoke(env, "attach", 3, args);
    bool failed = JS_IsException(linked) || !JS_ToBool(env->ctx, linked);
    if (failed) item->finalize = NULL;
    JS_FreeValue(env->ctx, token);
    if (JS_IsException(linked)) return save_exception(env);
    JS_FreeValue(env->ctx, linked);
    REQUIRE(!failed);
    if (ref) return napi_create_reference(env, object, 0, ref);
    OK();
}

NAPI(napi_wrap)(napi_env env, napi_value object, void *data, node_api_basic_finalize callback,
                 void *hint, napi_ref *ref) {
    OWNER();
    REQUIRE(!ref || callback);
    return attach_resource(env, object, WRAPPED, data, callback, hint, ref, NULL);
}

NAPI(napi_add_finalizer)(napi_env env, napi_value object, void *data, node_api_basic_finalize callback,
                         void *hint, napi_ref *ref) {
    OWNER();
    REQUIRE(callback);
    return attach_resource(env, object, FINALIZER, data, callback, hint, ref, NULL);
}

static napi_status unwrap(napi_env env, napi_value object, void **result, bool remove) {
    CHECK();
    REQUIRE(object && (remove || result));
    JSValue args[] = {VALUE(object), JS_NewBool(env->ctx, remove)};
    JSValue holder = invoke(env, "unwrap", 2, args);
    if (JS_IsException(holder)) return save_exception(env);
    NativeResource *item = JS_GetOpaque(holder, resource_class);
    if (item) {
        if (result) *result = item->data;
        if (remove) item->finalize = NULL;
    }
    JS_FreeValue(env->ctx, holder);
    REQUIRE(item);
    OK();
}

NAPI(napi_unwrap)(napi_env env, napi_value object, void **result) {
    return unwrap(env, object, result, false);
}

NAPI(napi_remove_wrap)(napi_env env, napi_value object, void **result) {
    return unwrap(env, object, result, true);
}

NAPI(napi_type_tag_object)(napi_env env, napi_value object, const napi_type_tag *tag) {
    OWNER();
    REQUIRE(tag);
    return attach_resource(env, object, TYPE_TAG, NULL, NULL, NULL, NULL, tag);
}

NAPI(napi_check_object_type_tag)(napi_env env, napi_value object, const napi_type_tag *tag,
                                 bool *result) {
    CHECK();
    REQUIRE(object && tag && result);
    JSValue holder = invoke(env, "typeTag", 1, &VALUE(object));
    if (JS_IsException(holder)) return save_exception(env);
    NativeResource *item = JS_GetOpaque(holder, resource_class);
    *result = item && item->tag.lower == tag->lower && item->tag.upper == tag->upper;
    JS_FreeValue(env->ctx, holder);
    OK();
}

NAPI(napi_set_instance_data)(node_api_basic_env env, void *data, napi_finalize callback, void *hint) {
    OWNER();
    env->instance = data;
    env->instance_finalize = callback;
    env->instance_hint = hint;
    OK();
}

NAPI(napi_get_instance_data)(node_api_basic_env env, void **result) {
    OWNER();
    REQUIRE(result);
    *result = env->instance;
    OK();
}

NAPI(napi_adjust_external_memory)(node_api_basic_env env, int64_t delta, int64_t *result) {
    OWNER();
    REQUIRE(result && (delta <= 0 || env->external_memory <= INT64_MAX - delta) &&
            (delta >= 0 || env->external_memory >= INT64_MIN - delta));
    env->external_memory += delta;
    *result = env->external_memory;
    // QuickJS does not account for an add-on's malloc storage. Collect on
    // positive pressure in bounded increments, not on every small increase.
    int64_t step = 8 * 1024 * 1024;
    if (env->external_memory < env->gc_watermark)
        env->gc_watermark = env->external_memory > 0 ? env->external_memory : 0;
    if (!env->closing && delta > 0 && env->external_memory >= step &&
        env->external_memory - step >= env->gc_watermark) {
        env->gc_watermark = env->external_memory;
        JS_RunGC(JS_GetRuntime(env->ctx));
    }
    OK();
}

NAPI(napi_add_env_cleanup_hook)(node_api_basic_env env, napi_cleanup_hook callback, void *data) {
    OWNER();
    REQUIRE(callback);
    for (Cleanup *p = env->hooks; p; p = p->next)
        REQUIRE(p->callback != callback || p->data != data);
    Cleanup *hook = malloc(sizeof(*hook));
    EXPECT(hook, napi_generic_failure);
    *hook = (Cleanup){env->hooks, callback, data, ++env->hook_sequence};
    env->hooks = hook;
    OK();
}

NAPI(napi_remove_env_cleanup_hook)(node_api_basic_env env, napi_cleanup_hook callback, void *data) {
    OWNER();
    REQUIRE(callback);
    Cleanup **p = &env->hooks;
    while (*p && ((*p)->callback != callback || (*p)->data != data)) p = &(*p)->next;
    REQUIRE(*p);
    Cleanup *hook = *p;
    *p = hook->next;
    free(hook);
    OK();
}

NAPI(napi_add_async_cleanup_hook)(node_api_basic_env env, napi_async_cleanup_hook fn, void *data,
                                  napi_async_cleanup_hook_handle *out) {
    OWNER();
    REQUIRE(fn && !env->closing);
    napi_async_cleanup_hook_handle h = malloc(sizeof(*h));
    EXPECT(h, napi_generic_failure);
    *h = (struct napi_async_cleanup_hook_handle__){env, env->async_hooks, fn, data, false, ++env->hook_sequence};
    env->async_hooks = h;
    if (out) *out = h;
    OK();
}

NAPI(napi_remove_async_cleanup_hook)(napi_async_cleanup_hook_handle h) {
    if (!h) return napi_invalid_arg;
    napi_env env = h->env;
    OWNER();
    napi_async_cleanup_hook_handle *p = &env->async_hooks;
    while (*p && *p != h) p = &(*p)->next;
    REQUIRE(*p);
    *p = h->next;
    free(h);
    if (env->closing && !env->async_hooks && !uv_is_closing((uv_handle_t *)&env->drain))
        uv_close((uv_handle_t *)&env->drain, NULL);
    OK();
}
