// Included by addon.c. Keep C calling conventions and numeric conversions at
// the ABI boundary; string handling uses the runtime's regular codecs.
#define MAKE_VALUE(name, type, expr) \
    NAPI(name)(napi_env env, type input, napi_value *result) { \
        CHECK(); REQUIRE(result); return value_out(env, (expr), result); \
    }

MAKE_VALUE(napi_get_boolean, bool, JS_NewBool(env->ctx, input))
MAKE_VALUE(napi_create_int32, int32_t, JS_NewInt32(env->ctx, input))
MAKE_VALUE(napi_create_uint32, uint32_t, JS_NewUint32(env->ctx, input))
MAKE_VALUE(napi_create_int64, int64_t, JS_NewInt64(env->ctx, input))
MAKE_VALUE(napi_create_double, double, JS_NewFloat64(env->ctx, input))
MAKE_VALUE(napi_create_bigint_int64, int64_t, JS_NewBigInt64(env->ctx, input))
MAKE_VALUE(napi_create_bigint_uint64, uint64_t, JS_NewBigUint64(env->ctx, input))
#undef MAKE_VALUE

#define MAKE_SIMPLE(name, expr) \
    NAPI(name)(napi_env env, napi_value *result) { \
        CHECK(); REQUIRE(result); return value_out(env, (expr), result); \
    }

MAKE_SIMPLE(napi_get_undefined, JS_UNDEFINED)
MAKE_SIMPLE(napi_get_null, JS_NULL)
MAKE_SIMPLE(napi_get_global, JS_GetGlobalObject(env->ctx))
MAKE_SIMPLE(napi_create_object, JS_NewObject(env->ctx))
MAKE_SIMPLE(napi_create_array, JS_NewArray(env->ctx))
#undef MAKE_SIMPLE

NAPI(napi_create_array_with_length)(napi_env env, size_t length, napi_value *result) {
    CHECK();
    REQUIRE(result);
    // The public ABI takes size_t, but Node's native array constructor
    // consumes a signed 32-bit count and treats negative counts as zero.
    int32_t count = (int32_t)(uint32_t)length;
    JSValue array = JS_NewArray(env->ctx);
    if (JS_IsException(array)) return save_exception(env);
    if (count > 0 && JS_SetPropertyStr(env->ctx, array, "length", JS_NewInt32(env->ctx, count)) < 0) {
        JS_FreeValue(env->ctx, array);
        return save_exception(env);
    }
    return value_out(env, array, result);
}

NAPI(napi_typeof)(napi_env env, napi_value value, napi_valuetype *result) {
    CHECK();
    REQUIRE(value && result);
    JSValueConst x = VALUE(value);
    if (JS_IsUndefined(x)) *result = napi_undefined;
    else if (JS_IsNull(x)) *result = napi_null;
    else if (JS_IsBool(x)) *result = napi_boolean;
    else if (JS_IsNumber(x)) *result = napi_number;
    else if (JS_IsBigInt(env->ctx, x)) *result = napi_bigint;
    else if (JS_IsString(x)) *result = napi_string;
    else if (JS_IsSymbol(x)) *result = napi_symbol;
    else if (JS_IsFunction(env->ctx, x)) *result = napi_function;
    else if (JS_GetClassID(x) == external_class) *result = napi_external;
    else *result = napi_object;
    OK();
}

NAPI(napi_get_value_bool)(napi_env env, napi_value value, bool *result) {
    CHECK();
    REQUIRE(value && result);
    EXPECT(JS_IsBool(VALUE(value)), napi_boolean_expected);
    *result = JS_ToBool(env->ctx, VALUE(value));
    OK();
}

#define GET_NUMBER(name, type, convert) \
    NAPI(name)(napi_env env, napi_value value, type *result) { \
        CHECK(); REQUIRE(value && result); \
        EXPECT(JS_IsNumber(VALUE(value)), napi_number_expected); \
        if (convert(env->ctx, result, VALUE(value))) return save_exception(env); \
        OK(); \
    }

GET_NUMBER(napi_get_value_int32, int32_t, JS_ToInt32)
GET_NUMBER(napi_get_value_uint32, uint32_t, JS_ToUint32)
GET_NUMBER(napi_get_value_double, double, JS_ToFloat64)
#undef GET_NUMBER

NAPI(napi_get_value_int64)(napi_env env, napi_value value, int64_t *result) {
    double number;
    OWNER();
    REQUIRE(result);
    napi_status code = napi_get_value_double(env, value, &number);
    if (code != napi_ok) return code;
    *result = !isfinite(number) ? 0 : number >= 0x1p63 ? INT64_MAX :
              number <= -0x1p63 ? INT64_MIN : (int64_t)number;
    OK();
}

NAPI(napi_get_value_bigint_int64)(napi_env env, napi_value value, int64_t *result, bool *lossless) {
    CHECK();
    REQUIRE(value && result && lossless);
    EXPECT(JS_IsBigInt(env->ctx, VALUE(value)), napi_bigint_expected);
    if (JS_ToBigInt64(env->ctx, result, VALUE(value))) return save_exception(env);
    JSValue roundtrip = JS_NewBigInt64(env->ctx, *result);
    if (JS_IsException(roundtrip)) return save_exception(env);
    *lossless = JS_StrictEq(env->ctx, VALUE(value), roundtrip);
    JS_FreeValue(env->ctx, roundtrip);
    OK();
}

NAPI(napi_get_value_bigint_uint64)(napi_env env, napi_value value, uint64_t *result, bool *lossless) {
    int64_t signed_value;
    CHECK();
    REQUIRE(result && lossless && value);
    EXPECT(JS_IsBigInt(env->ctx, VALUE(value)), napi_bigint_expected);
    if (JS_ToBigInt64(env->ctx, &signed_value, VALUE(value))) return save_exception(env);
    *result = (uint64_t)signed_value;
    JSValue roundtrip = JS_NewBigUint64(env->ctx, *result);
    if (JS_IsException(roundtrip)) return save_exception(env);
    *lossless = JS_StrictEq(env->ctx, VALUE(value), roundtrip);
    JS_FreeValue(env->ctx, roundtrip);
    OK();
}

NAPI(napi_create_bigint_words)(napi_env env, int sign, size_t count, const uint64_t *words,
                               napi_value *result) {
    CHECK();
    REQUIRE(result && words && count <= INT32_MAX);
    // QuickJS bounds BigInts at 2^20 bits. Reject a larger request before
    // touching the caller's storage or multiplying its word count.
    if (count > (1024 * 1024) / 64) {
        JS_ThrowRangeError(env->ctx, "Maximum BigInt size exceeded");
        return save_exception(env);
    }
    JSValue array = JS_NewArrayBufferCopy(env->ctx, (const uint8_t *)words, count * sizeof(uint64_t));
    if (JS_IsException(array)) return save_exception(env);
    JSValue args[] = { array, JS_NewBool(env->ctx, sign & 1) };
    JSValue value = invoke(env, "wordsToBigInt", 2, args);
    JS_FreeValue(env->ctx, array);
    return value_out(env, value, result);
}

NAPI(napi_get_value_bigint_words)(napi_env env, napi_value value, int *sign, size_t *count,
                                  uint64_t *words) {
    CHECK();
    REQUIRE(value && count && ((!words && !sign) || (words && sign)));
    EXPECT(JS_IsBigInt(env->ctx, VALUE(value)), napi_bigint_expected);
    JSValue array = invoke(env, "bigIntToWords", 1, &VALUE(value));
    if (JS_IsException(array)) return save_exception(env);
    size_t size;
    uint8_t *bytes = JS_GetArrayBuffer(env->ctx, &size, array);
    if (!bytes) {
        JS_FreeValue(env->ctx, array);
        return save_exception(env);
    }
    size_t n = size / sizeof(uint64_t) - 1;
    if (words) {
        *sign = bytes[0];
        if (n > *count) n = *count;
        memcpy(words, bytes + sizeof(uint64_t), n * sizeof(uint64_t));
    }
    *count = n;
    JS_FreeValue(env->ctx, array);
    OK();
}

enum { STRING_LATIN1, STRING_UTF8, STRING_UTF16 };

static napi_status new_string(napi_env env, const void *data, size_t length,
                              int kind, napi_value *result) {
    CHECK();
    REQUIRE(result && (data || !length));
    if (!length) return value_out(env, JS_NewString(env->ctx, ""), result);
    size_t width = kind == STRING_UTF16 ? 2 : 1;
    if (length == NAPI_AUTO_LENGTH) {
        if (width == 1) length = strlen(data);
        else {
            const char16_t *chars = data;
            for (length = 0; chars[length]; ++length) {}
        }
    }
    REQUIRE(length <= INT32_MAX / width);
    JSValue bytes = JS_NewArrayBufferCopy(env->ctx, data, length * width);
    if (JS_IsException(bytes)) return save_exception(env);
    JSValue args[] = { bytes, JS_NewInt32(env->ctx, kind) };
    JSValue string = invoke(env, "stringFromBytes", 2, args);
    JS_FreeValue(env->ctx, bytes);
    return value_out(env, string, result);
}

static napi_status copy_string(napi_env env, napi_value input, void *out, size_t capacity,
                               size_t *written, int kind) {
    CHECK();
    REQUIRE(input);
    EXPECT(JS_IsString(VALUE(input)), napi_string_expected);
    REQUIRE(out || written);
    JSValue args[] = { VALUE(input), JS_NewInt32(env->ctx, kind) };
    JSValue buffer = invoke(env, "stringToBytes", 2, args);
    if (JS_IsException(buffer)) return save_exception(env);
    size_t size;
    uint8_t *bytes = JS_GetArrayBuffer(env->ctx, &size, buffer);
    if (!bytes) {
        JS_FreeValue(env->ctx, buffer);
        return save_exception(env);
    }
    size_t width = kind == STRING_UTF16 ? 2 : 1;
    size_t count = size / width;
    if (out) {
        if (!capacity) count = 0;
        else {
            if (count >= capacity) {
                count = capacity - 1;
                // A short UTF-8 destination never gets a partial scalar.
                if (kind == STRING_UTF8) while (count && (bytes[count] & 0xc0) == 0x80) --count;
            }
            memcpy(out, bytes, count * width);
            memset((uint8_t *)out + count * width, 0, width);
        }
    }
    if (written) *written = count;
    JS_FreeValue(env->ctx, buffer);
    OK();
}

#define STRINGS(suffix, type, kind) \
    NAPI(napi_create_string_##suffix)(napi_env env, const type *data, size_t len, napi_value *out) { \
        return new_string(env, data, len, kind, out); \
    } \
    NAPI(node_api_create_property_key_##suffix)(napi_env env, const type *data, size_t len, napi_value *out) { \
        return new_string(env, data, len, kind, out); \
    } \
    NAPI(napi_get_value_string_##suffix)(napi_env env, napi_value value, type *buf, size_t n, size_t *out) { \
        return copy_string(env, value, buf, n, out, kind); \
    }
STRINGS(latin1, char, STRING_LATIN1)
STRINGS(utf8, char, STRING_UTF8)
STRINGS(utf16, char16_t, STRING_UTF16)
#undef STRINGS

#define EXTERNAL_STRING(suffix, type, kind) \
    NAPI(node_api_create_external_string_##suffix)(napi_env env, type *data, size_t len, \
                node_api_basic_finalize finalize, void *hint, napi_value *out, bool *copied) { \
        napi_status code = new_string(env, data, len, kind, out); \
        if (code != napi_ok) return code; \
        if (copied) *copied = true; \
        if (finalize) finalize(env, data, hint); \
        OK(); \
    }
EXTERNAL_STRING(latin1, char, STRING_LATIN1)
EXTERNAL_STRING(utf16, char16_t, STRING_UTF16)
#undef EXTERNAL_STRING

NAPI(napi_create_symbol)(napi_env env, napi_value description, napi_value *result) {
    CHECK();
    REQUIRE(result);
    EXPECT(!description || JS_IsString(VALUE(description)), napi_string_expected);
    JSValue arg = description ? VALUE(description) : JS_UNDEFINED;
    return value_out(env, invoke(env, "symbol", 1, &arg), result);
}

NAPI(node_api_symbol_for)(napi_env env, const char *data, size_t length, napi_value *result) {
    napi_value key;
    napi_status code = new_string(env, data, length, STRING_UTF8, &key);
    if (code != napi_ok) return code;
    return value_out(env, invoke(env, "symbolFor", 1, &VALUE(key)), result);
}

#define COERCE(name, method) \
    NAPI(name)(napi_env env, napi_value input, napi_value *result) { \
        CHECK(); REQUIRE(input && result); \
        return value_out(env, invoke(env, method, 1, &VALUE(input)), result); \
    }
COERCE(napi_coerce_to_bool, "bool")
COERCE(napi_coerce_to_number, "number")
COERCE(napi_coerce_to_string, "string")
COERCE(napi_coerce_to_object, "object")
#undef COERCE

NAPI(napi_create_date)(napi_env env, double time, napi_value *result) {
    CHECK();
    REQUIRE(result);
    JSValue arg = JS_NewFloat64(env->ctx, time);
    return value_out(env, invoke(env, "date", 1, &arg), result);
}

NAPI(napi_get_date_value)(napi_env env, napi_value value, double *result) {
    CHECK();
    REQUIRE(result && value);
    JSValue date = invoke(env, "dateValue", 1, &VALUE(value));
    if (JS_IsException(date)) return save_exception(env);
    if (JS_IsUndefined(date)) return status(env, napi_date_expected);
    int failed = JS_ToFloat64(env->ctx, result, date);
    JS_FreeValue(env->ctx, date);
    if (failed) return save_exception(env);
    OK();
}

NAPI(napi_strict_equals)(napi_env env, napi_value a, napi_value b, bool *result) {
    CHECK();
    REQUIRE(a && b && result);
    *result = JS_StrictEq(env->ctx, VALUE(a), VALUE(b));
    OK();
}

NAPI(napi_is_array)(napi_env env, napi_value value, bool *result) {
    CHECK();
    REQUIRE(value && result);
    int is_array = JS_IsArray(env->ctx, VALUE(value));
    if (is_array < 0) return save_exception(env);
    *result = !!is_array;
    OK();
}

NAPI(napi_get_array_length)(napi_env env, napi_value value, uint32_t *result) {
    CHECK();
    REQUIRE(result);
    bool array;
    napi_status code = napi_is_array(env, value, &array);
    if (code != napi_ok) return code;
    EXPECT(array, napi_array_expected);
    JSValue length = JS_GetPropertyStr(env->ctx, VALUE(value), "length");
    if (JS_IsException(length)) return save_exception(env);
    int failed = JS_ToUint32(env->ctx, result, length);
    JS_FreeValue(env->ctx, length);
    if (failed) return save_exception(env);
    OK();
}

NAPI(napi_is_error)(napi_env env, napi_value value, bool *result) {
    CHECK();
    REQUIRE(value && result);
    *result = JS_IsError(env->ctx, VALUE(value));
    OK();
}

NAPI(napi_is_exception_pending)(napi_env env, bool *result) {
    OWNER();
    REQUIRE(result);
    *result = env->pending;
    OK();
}

NAPI(napi_get_and_clear_last_exception)(napi_env env, napi_value *result) {
    OWNER();
    REQUIRE(result);
    return value_out(env, take_exception(env), result);
}

NAPI(napi_throw)(napi_env env, napi_value value) {
    CHECK();
    REQUIRE(value);
    env->pending = true;
    env->exception = JS_DupValue(env->ctx, VALUE(value));
    OK();
}

static napi_status create_error(napi_env env, int kind, napi_value code,
                                napi_value message, napi_value *result) {
    CHECK();
    REQUIRE(message && result);
    EXPECT(JS_IsString(VALUE(message)) && (!code || JS_IsString(VALUE(code))), napi_string_expected);
    JSValue args[] = {JS_NewInt32(env->ctx, kind), code ? VALUE(code) : JS_UNDEFINED, VALUE(message)};
    return value_out(env, invoke(env, "error", 3, args), result);
}

static napi_status throw_message(napi_env env, int kind, const char *code, const char *message) {
    CHECK();
    REQUIRE(message);
    napi_value id = NULL, msg, error;
    napi_status st;
    if (code && (st = napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &id)) != napi_ok) return st;
    if ((st = napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &msg)) != napi_ok) return st;
    if ((st = create_error(env, kind, id, msg, &error)) != napi_ok) return st;
    return napi_throw(env, error);
}

#define ERRORS(create, throw_fn, kind) \
    NAPI(create)(napi_env env, napi_value code, napi_value msg, napi_value *out) { \
        return create_error(env, kind, code, msg, out); \
    } \
    NAPI(throw_fn)(napi_env env, const char *code, const char *msg) { \
        return throw_message(env, kind, code, msg); \
    }
ERRORS(napi_create_error, napi_throw_error, 0)
ERRORS(napi_create_type_error, napi_throw_type_error, 1)
ERRORS(napi_create_range_error, napi_throw_range_error, 2)
ERRORS(node_api_create_syntax_error, node_api_throw_syntax_error, 3)
#undef ERRORS
