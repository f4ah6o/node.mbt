// ArrayBuffer storage stays rooted by the caller's incoming napi_value.
// Only the backing store's actual extent is trusted for exposing a pointer.
extern int nm_qjs_can_detach(JSValueConst value);

// Byte counts and offsets pass through JavaScript Number values.
static const uint64_t max_byte_index = 9007199254740991ULL;

#define IS_OBJECT_KIND(name, method) \
    NAPI(name)(napi_env env, napi_value value, bool *result) { \
        CHECK(); \
        REQUIRE(value && result); \
        return boolean_out(env, invoke(env, method, 1, &VALUE(value)), result); \
    }
IS_OBJECT_KIND(napi_is_arraybuffer, "isArrayBuffer")
IS_OBJECT_KIND(napi_is_detached_arraybuffer, "isDetached")
IS_OBJECT_KIND(napi_is_buffer, "isView")
IS_OBJECT_KIND(napi_is_typedarray, "isTyped")
IS_OBJECT_KIND(napi_is_dataview, "isDataView")
IS_OBJECT_KIND(napi_is_date, "isDate")
IS_OBJECT_KIND(napi_is_promise, "isPromise")
#undef IS_OBJECT_KIND

NAPI(napi_get_arraybuffer_info)(napi_env env, napi_value value, void **data, size_t *length) {
    CHECK();
    REQUIRE(value);
    bool valid, detached;
    napi_status rc = napi_is_arraybuffer(env, value, &valid);
    if (rc != napi_ok) return rc;
    REQUIRE(valid);
    rc = napi_is_detached_arraybuffer(env, value, &detached);
    if (rc != napi_ok) return rc;
    size_t size = 0;
    uint8_t *base = detached ? NULL : JS_GetArrayBuffer(env->ctx, &size, VALUE(value));
    if (!base && JS_HasException(env->ctx)) return save_exception(env);
    if (data) *data = size ? base : NULL;
    if (length) *length = size;
    OK();
}

NAPI(napi_create_arraybuffer)(napi_env env, size_t length, void **data, napi_value *result) {
    CHECK();
    REQUIRE(result && length <= max_byte_index);
    JSValue size = JS_NewInt64(env->ctx, (int64_t)length);
    napi_status rc = value_out(env, invoke(env, "allocArrayBuffer", 1, &size), result);
    return rc == napi_ok && data ? napi_get_arraybuffer_info(env, *result, data, NULL) : rc;
}

NAPI(napi_detach_arraybuffer)(napi_env env, napi_value value) {
    CHECK();
    REQUIRE(value);
    bool valid;
    napi_status rc = napi_is_arraybuffer(env, value, &valid);
    if (rc != napi_ok) return rc;
    EXPECT(valid, napi_arraybuffer_expected);
    EXPECT(nm_qjs_can_detach(VALUE(value)), napi_detachable_arraybuffer_expected);
    JS_DetachArrayBuffer(env->ctx, VALUE(value));
    OK();
}

static void external_storage_free(JSRuntime *rt, void *opaque, void *data) {
    // The detached shell may be finalized again with a null backing address.
    // A non-null address follows ownership through ArrayBuffer.transfer().
    if (data) collect_resource(opaque);
}

static napi_status external_bytes(napi_env env, void *data, size_t length, napi_finalize finalize,
                                  void *hint, bool buffer, napi_value *result) {
    static uint8_t empty;
    CHECK();
    REQUIRE(result && (data || !length) && length <= INT32_MAX);
    NativeResource *item = new_resource(env, data, finalize, hint);
    EXPECT(item, napi_generic_failure);
    JSValue array = JS_NewArrayBuffer(env->ctx, data ? data : &empty, length,
                                       external_storage_free, item, false);
    if (JS_IsException(array)) {
        unlink_resource(item);
        free(item);
        return save_exception(env);
    }
    if (!buffer && !data) JS_DetachArrayBuffer(env->ctx, array);
    JSValue out = array;
    if (buffer) {
        // The environment may outlive a view or its backing store. The
        // shutdown list cannot itself keep every external Buffer alive.
        JSValue weak = invoke(env, "weak", 1, &array);
        if (JS_IsException(weak)) {
            item->finalize = NULL;
            JS_FreeValue(env->ctx, array);
            return save_exception(env);
        }
        item->buffer_weak = weak;
        out = invoke(env, "bufferFrom", 1, &array);
        JS_FreeValue(env->ctx, array);
    }
    napi_status rc = value_out(env, out, result);
    if (rc != napi_ok) item->finalize = NULL;
    return rc;
}

NAPI(napi_create_external_arraybuffer)(napi_env env, void *data, size_t length,
                                       node_api_basic_finalize cb, void *hint, napi_value *result) {
    return external_bytes(env, data, length, cb, hint, false, result);
}

NAPI(napi_create_external_buffer)(napi_env env, size_t length, void *data,
                                  node_api_basic_finalize cb, void *hint, napi_value *result) {
    return external_bytes(env, data, length, cb, hint, true, result);
}

enum { VIEW_BUFFER = -2, VIEW_DATA = -1 };

static napi_status make_view(napi_env env, int type, napi_value array, size_t offset,
                              size_t length, napi_value *result) {
    CHECK();
    REQUIRE(array && result && offset <= max_byte_index &&
            length <= (type == VIEW_DATA ? max_byte_index : INT32_MAX));
    bool valid;
    napi_status rc = napi_is_arraybuffer(env, array, &valid);
    if (rc != napi_ok) return rc;
    REQUIRE(valid);
    JSValue args[] = {JS_NewInt32(env->ctx, type), VALUE(array),
                      JS_NewInt64(env->ctx, (int64_t)offset), JS_NewInt64(env->ctx, (int64_t)length)};
    return value_out(env, invoke(env, "view", 4, args), result);
}

NAPI(node_api_create_buffer_from_arraybuffer)(napi_env env, napi_value array,
                                              size_t offset, size_t length, napi_value *result) {
    return make_view(env, VIEW_BUFFER, array, offset, length, result);
}

NAPI(napi_create_dataview)(napi_env env, size_t length, napi_value array,
                            size_t offset, napi_value *result) {
    return make_view(env, VIEW_DATA, array, offset, length, result);
}

NAPI(napi_create_typedarray)(napi_env env, napi_typedarray_type type, size_t length,
                              napi_value array, size_t offset, napi_value *result) {
    OWNER();
    REQUIRE((unsigned)type <= napi_float16_array);
    return make_view(env, type, array, offset, length, result);
}

static napi_status view_info(napi_env env, napi_value value, int requested, napi_typedarray_type *type,
                              size_t *length, void **data, napi_value *array, size_t *offset) {
    CHECK();
    REQUIRE(value);
    JSValue info = invoke(env, "viewInfo", 1, &VALUE(value));
    if (JS_IsException(info)) return save_exception(env);
    if (JS_IsNull(info)) return status(env, napi_invalid_arg);
    int64_t attrs[4];
    for (uint32_t i = 0; i < 4; ++i) {
        JSValue item = JS_GetPropertyUint32(env->ctx, info, i);
        int failed = JS_IsException(item) || JS_ToInt64(env->ctx, &attrs[i], item);
        JS_FreeValue(env->ctx, item);
        if (failed) {
            JS_FreeValue(env->ctx, info);
            return save_exception(env);
        }
    }
    // Keep byte offsets intact even for a short view past the 4 GiB mark.
    for (int i = 1; i < 4; ++i) {
        if (attrs[i] < 0 || (uint64_t)attrs[i] > SIZE_MAX) {
            JS_FreeValue(env->ctx, info);
            return status(env, napi_invalid_arg);
        }
    }
    int kind = (int)attrs[0];
    if ((requested == VIEW_DATA && kind != VIEW_DATA) || (requested >= 0 && kind < 0)) {
        JS_FreeValue(env->ctx, info);
        return status(env, napi_invalid_arg);
    }
    JSValue backing = JS_GetPropertyUint32(env->ctx, info, 4);
    JS_FreeValue(env->ctx, info);
    if (JS_IsException(backing)) return save_exception(env);
    size_t pos = (size_t)attrs[1], bytes = (size_t)attrs[2];
    if (data) {
        *data = NULL;
        if (bytes || pos) {
            size_t extent;
            uint8_t *base = JS_GetArrayBuffer(env->ctx, &extent, backing);
            if (!base || pos > extent || bytes > extent - pos) {
                JS_FreeValue(env->ctx, backing);
                return JS_HasException(env->ctx) ? save_exception(env) : status(env, napi_invalid_arg);
            }
            *data = base + pos;
        }
    }
    if (type) *type = kind;
    if (length) *length = requested >= 0 ? (size_t)attrs[3] : bytes;
    if (offset) *offset = pos;
    return optional_out(env, backing, array);
}

NAPI(napi_get_typedarray_info)(napi_env env, napi_value value, napi_typedarray_type *type,
                                size_t *length, void **data, napi_value *array, size_t *offset) {
    return view_info(env, value, 0, type, length, data, array, offset);
}

NAPI(napi_get_dataview_info)(napi_env env, napi_value value, size_t *length,
                              void **data, napi_value *array, size_t *offset) {
    return view_info(env, value, VIEW_DATA, NULL, length, data, array, offset);
}

NAPI(napi_get_buffer_info)(napi_env env, napi_value value, void **data, size_t *length) {
    return view_info(env, value, VIEW_BUFFER, NULL, length, data, NULL, NULL);
}

NAPI(napi_create_buffer)(napi_env env, size_t length, void **data, napi_value *result) {
    CHECK();
    REQUIRE(result && length <= INT32_MAX);
    JSValue size = JS_NewUint32(env->ctx, (uint32_t)length);
    napi_status rc = value_out(env, invoke(env, "allocBuffer", 1, &size), result);
    return rc == napi_ok && data ? napi_get_buffer_info(env, *result, data, NULL) : rc;
}

NAPI(napi_create_buffer_copy)(napi_env env, size_t length, const void *data, void **copy,
                               napi_value *result) {
    OWNER();
    REQUIRE(data || !length);
    void *ptr;
    napi_status rc = napi_create_buffer(env, length, &ptr, result);
    if (rc != napi_ok) return rc;
    if (length) memcpy(ptr, data, length);
    if (copy) *copy = ptr;
    OK();
}
