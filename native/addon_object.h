// JS wrapper functions preserve this, new.target and the full argument list.
// The native callback's argv and handle scopes live only during this call.
static void finalize_callback(JSRuntime *rt, JSValue object) {
    free(JS_GetOpaque(object, callback_class));
}

static JSValue dispatch_callback(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv,
                                 int magic, JSValue *data) {
    Callback *cb = JS_GetOpaque(data[0], callback_class);
    if (!cb || argc != 3) return JS_ThrowInternalError(ctx, "Invalid Node-API callback");
    napi_env env = cb->env;
    if (env->ctx != ctx || env->destroying || !pthread_equal(env->owner, pthread_self()))
        return JS_ThrowInternalError(ctx, "Inactive Node-API environment");
    HandleScope scope;
    open_scope(env, &scope);
    struct napi_callback_info__ info = {argv[0], argv[1], argv[2], cb->data};
    status(env, napi_ok);
    napi_value returned = cb->call(env, &info);
    JSValue result = env->pending ? JS_Throw(ctx, take_exception(env))
        : returned ? JS_DupValue(ctx, VALUE(returned)) : JS_UNDEFINED;
    close_scope(env, &scope);
    return result;
}

static napi_status make_function(napi_env env, JSValueConst name, napi_callback cb, void *data,
                                 bool constructor, napi_value *result) {
    JSValue holder = JS_NewObjectClass(env->ctx, callback_class);
    if (JS_IsException(holder)) return save_exception(env);
    Callback *record = malloc(sizeof(*record));
    if (!record) {
        JS_FreeValue(env->ctx, holder);
        return status(env, napi_generic_failure);
    }
    *record = (Callback){env, cb, data};
    JS_SetOpaque(holder, record);
    JSValue fn = JS_NewCFunctionData(env->ctx, dispatch_callback, 3, 0, 1, &holder);
    JS_FreeValue(env->ctx, holder);
    if (JS_IsException(fn)) return save_exception(env);
    JSValue args[] = {fn, name, JS_NewBool(env->ctx, constructor)};
    JSValue wrapper = invoke(env, "callback", 3, args);
    JS_FreeValue(env->ctx, fn);
    return value_out(env, wrapper, result);
}

NAPI(napi_create_function)(napi_env env, const char *name, size_t length, napi_callback cb,
                            void *data, napi_value *result) {
    CHECK();
    REQUIRE(cb && result);
    if (!name) length = 0;
    else if (length == NAPI_AUTO_LENGTH) length = strlen(name);
    REQUIRE(length <= INT32_MAX);
    JSValue label = JS_NewStringLen(env->ctx, name ? name : "", length);
    if (JS_IsException(label)) return save_exception(env);
    napi_status code = make_function(env, label, cb, data, false, result);
    JS_FreeValue(env->ctx, label);
    return code;
}

NAPI(napi_get_cb_info)(napi_env env, napi_callback_info info, size_t *argc, napi_value *argv,
                        napi_value *receiver, void **data) {
    CHECK();
    REQUIRE(info && (!argv || argc));
    if (argc) {
        JSValue length = JS_GetPropertyStr(env->ctx, info->arguments, "length");
        if (JS_IsException(length)) return save_exception(env);
        uint32_t n;
        int failed = JS_ToUint32(env->ctx, &n, length);
        JS_FreeValue(env->ctx, length);
        if (failed) return save_exception(env);
        if (argv) {
            REQUIRE(*argc <= INT32_MAX);
            for (size_t i = 0; i < *argc; ++i) {
                JSValue arg = i < n ? JS_GetPropertyUint32(env->ctx, info->arguments, i) : JS_UNDEFINED;
                napi_status code = value_out(env, arg, &argv[i]);
                if (code != napi_ok) return code;
            }
        }
        *argc = n;
    }
    if (data) *data = info->data;
    if (receiver) return value_out(env, JS_DupValue(env->ctx, info->receiver), receiver);
    OK();
}

NAPI(napi_get_new_target)(napi_env env, napi_callback_info info, napi_value *result) {
    CHECK();
    REQUIRE(info && result);
    if (JS_IsUndefined(info->target)) {
        *result = NULL;
        OK();
    }
    return value_out(env, JS_DupValue(env->ctx, info->target), result);
}

static napi_status call_function(napi_env env, napi_value receiver, napi_value fn, size_t count,
                                 const napi_value *args, napi_value *result, bool construct) {
    CHECK();
    REQUIRE(fn && (!count || args) && count <= INT_MAX && (construct || receiver));
    EXPECT(JS_IsFunction(env->ctx, VALUE(fn)), napi_function_expected);
    JSValue small[8];
    JSValue *values = count <= 8 ? small : malloc(count * sizeof(*values));
    EXPECT(values, napi_generic_failure);
    for (size_t i = 0; i < count; ++i) {
        if (!args[i]) {
            if (values != small) free(values);
            return status(env, napi_invalid_arg);
        }
        values[i] = VALUE(args[i]);
    }
    JSValue answer = construct
        ? JS_CallConstructor(env->ctx, VALUE(fn), count, values)
        : JS_Call(env->ctx, VALUE(fn), VALUE(receiver), count, values);
    if (values != small) free(values);
    return optional_out(env, answer, result);
}

NAPI(napi_call_function)(napi_env env, napi_value receiver, napi_value fn, size_t argc,
                          const napi_value *argv, napi_value *result) {
    return call_function(env, receiver, fn, argc, argv, result, false);
}

NAPI(napi_new_instance)(napi_env env, napi_value fn, size_t argc, const napi_value *argv,
                         napi_value *result) {
    CHECK();
    REQUIRE(result);
    return call_function(env, NULL, fn, argc, argv, result, true);
}

NAPI(napi_run_script)(napi_env env, napi_value script, napi_value *result) {
    CHECK();
    REQUIRE(script && result);
    EXPECT(JS_IsString(VALUE(script)), napi_string_expected);
    size_t length;
    const char *text = JS_ToCStringLen(env->ctx, &length, VALUE(script));
    if (!text) return save_exception(env);
    JSValue value = JS_Eval(env->ctx, text, length, "<anonymous>", JS_EVAL_TYPE_GLOBAL);
    JS_FreeCString(env->ctx, text);
    return value_out(env, value, result);
}

NAPI(napi_instanceof)(napi_env env, napi_value object, napi_value ctor, bool *result) {
    CHECK();
    REQUIRE(object && ctor && result);
    if (!JS_IsFunction(env->ctx, VALUE(ctor))) {
        napi_throw_type_error(env, "ERR_NAPI_CONS_FUNCTION", "Constructor must be a function");
        return status(env, napi_function_expected);
    }
    int res = JS_IsInstanceOf(env->ctx, VALUE(object), VALUE(ctor));
    if (res < 0) return save_exception(env);
    *result = !!res;
    OK();
}

NAPI(napi_get_prototype)(napi_env env, napi_value object, napi_value *result) {
    CHECK();
    REQUIRE(object && result);
    EXPECT(JS_IsObject(VALUE(object)), napi_object_expected);
    return value_out(env, JS_GetPrototype(env->ctx, VALUE(object)), result);
}

NAPI(napi_get_all_property_names)(napi_env env, napi_value object, napi_key_collection_mode mode,
                                   napi_key_filter filter, napi_key_conversion conversion,
                                   napi_value *result) {
    CHECK();
    REQUIRE(object && result);
    JSValue args[] = {VALUE(object), JS_NewInt32(env->ctx, mode),
                      JS_NewInt32(env->ctx, filter), JS_NewInt32(env->ctx, conversion)};
    return value_out(env, invoke(env, "names", 4, args), result);
}

NAPI(napi_get_property_names)(napi_env env, napi_value object, napi_value *result) {
    return napi_get_all_property_names(env, object, napi_key_include_prototypes,
            napi_key_enumerable | napi_key_skip_symbols, napi_key_numbers_to_strings, result);
}

NAPI(napi_get_property)(napi_env env, napi_value object, napi_value key, napi_value *result) {
    CHECK();
    REQUIRE(object && key && result);
    JSValue args[] = {VALUE(object), VALUE(key)};
    return value_out(env, invoke(env, "get", 2, args), result);
}
NAPI(napi_set_property)(napi_env env, napi_value object, napi_value key, napi_value value) {
    CHECK();
    REQUIRE(object && key && value);
    JSValue args[] = {VALUE(object), VALUE(key), VALUE(value)};
    return optional_out(env, invoke(env, "set", 3, args), NULL);
}
NAPI(napi_has_property)(napi_env env, napi_value object, napi_value key, bool *result) {
    CHECK();
    REQUIRE(object && key && result);
    JSValue args[] = {VALUE(object), VALUE(key)};
    return boolean_out(env, invoke(env, "has", 2, args), result);
}
NAPI(napi_has_own_property)(napi_env env, napi_value object, napi_value key, bool *result) {
    CHECK();
    REQUIRE(object && key && result);
    EXPECT(JS_IsString(VALUE(key)) || JS_IsSymbol(VALUE(key)), napi_name_expected);
    JSValue args[] = {VALUE(object), VALUE(key)};
    return boolean_out(env, invoke(env, "own", 2, args), result);
}
NAPI(napi_delete_property)(napi_env env, napi_value object, napi_value key, bool *result) {
    CHECK();
    REQUIRE(object && key);
    JSValue args[] = {VALUE(object), VALUE(key)};
    bool ignored;
    return boolean_out(env, invoke(env, "remove", 2, args), result ? result : &ignored);
}

#define NAMED(op, dest) \
    NAPI(napi_##op##_named_property)(napi_env env, napi_value object, const char *key, dest out) { \
        CHECK(); REQUIRE(key); \
        struct napi_value__ prop = { .value = JS_NewString(env->ctx, key) }; \
        if (JS_IsException(prop.value)) return save_exception(env); \
        napi_status result = napi_##op##_property(env, object, &prop, out); \
        JS_FreeValue(env->ctx, prop.value); \
        return result; \
    }

NAMED(get, napi_value *)
NAMED(set, napi_value)
NAMED(has, bool *)
#undef NAMED

#define ELEMENT(op, dest) \
    NAPI(napi_##op##_element)(napi_env env, napi_value object, uint32_t index, dest out) { \
        CHECK(); \
        struct napi_value__ prop = { .value = JS_NewUint32(env->ctx, index) }; \
        return napi_##op##_property(env, object, &prop, out); \
    }

ELEMENT(get, napi_value *)
ELEMENT(set, napi_value)
ELEMENT(has, bool *)
ELEMENT(delete, bool *)
#undef ELEMENT

NAPI(napi_object_freeze)(napi_env env, napi_value object) {
    CHECK();
    REQUIRE(object);
    EXPECT(JS_IsObject(VALUE(object)), napi_object_expected);
    return optional_out(env, invoke(env, "freeze", 1, &VALUE(object)), NULL);
}

NAPI(napi_object_seal)(napi_env env, napi_value object) {
    CHECK();
    REQUIRE(object);
    EXPECT(JS_IsObject(VALUE(object)), napi_object_expected);
    return optional_out(env, invoke(env, "seal", 1, &VALUE(object)), NULL);
}

static napi_status define(napi_env env, napi_value obj, const napi_property_descriptor *desc,
                          bool class_member) {
    napi_value key = desc->name;
    if (desc->utf8name) {
        napi_status code = napi_create_string_utf8(env, desc->utf8name, NAPI_AUTO_LENGTH, &key);
        if (code != napi_ok) return code;
    }
    EXPECT(key && (JS_IsString(VALUE(key)) || JS_IsSymbol(VALUE(key))), napi_name_expected);
    JSValue args[] = {VALUE(obj), VALUE(key), JS_UNDEFINED, JS_UNDEFINED, JS_UNDEFINED,
                      JS_NewUint32(env->ctx, desc->attributes)};
    napi_callback callbacks[] = {desc->method, desc->getter, desc->setter};
    for (int i = 0; i < 3; ++i) {
        if (!callbacks[i]) continue;
        napi_value fn;
        napi_status code = make_function(env, class_member ? VALUE(key) : JS_UNDEFINED,
                                         callbacks[i], desc->data, false, &fn);
        if (code != napi_ok) return code;
        args[i + 2] = VALUE(fn);
    }
    if (!desc->method && desc->value) args[2] = VALUE(desc->value);
    return optional_out(env, invoke(env, "define", 6, args), NULL);
}

NAPI(napi_define_properties)(napi_env env, napi_value object, size_t count,
                             const napi_property_descriptor *properties) {
    CHECK();
    REQUIRE(object && (!count || properties));
    EXPECT(JS_IsObject(VALUE(object)), napi_object_expected);
    for (size_t i = 0; i < count; ++i) {
        napi_status code = define(env, object, &properties[i], false);
        if (code != napi_ok) return code;
    }
    OK();
}

NAPI(napi_define_class)(napi_env env, const char *name, size_t length, napi_callback ctor,
                        void *data, size_t count, const napi_property_descriptor *properties,
                        napi_value *result) {
    CHECK();
    REQUIRE(name && ctor && result && (!count || properties));
    napi_value label, prototype;
    napi_status code = napi_create_string_utf8(env, name, length, &label);
    if (code != napi_ok) return code;
    code = make_function(env, VALUE(label), ctor, data, true, result);
    if (code != napi_ok) return code;
    code = napi_get_named_property(env, *result, "prototype", &prototype);
    if (code != napi_ok) return code;
    for (size_t i = 0; i < count; ++i) {
        const napi_property_descriptor *desc = &properties[i];
        napi_value target = desc->attributes & napi_static ? *result : prototype;
        code = define(env, target, desc, true);
        if (code != napi_ok) return code;
    }
    OK();
}
