"""Match Node's string limit and constructor range diagnostics.

Run after the fixed-buffer and external-string adaptations. Keep the
engine's existing representation and its independent typed-view limits.
"""


def adapt_lengths(source):
    def replace(old, new, count=1):
        nonlocal source
        if source.count(old) != count:
            raise SystemExit("Recheck QuickJS length conversion: " + old[:64])
        source = source.replace(old, new)

    # The external-string adapter has already checked the original layout.
    # Keep all builders and joins on Buffer.constants.MAX_STRING_LENGTH.
    replace('#define JS_STRING_LEN_MAX ((1 << 30) - 1)',
            '#define JS_STRING_LEN_MAX 0x1fffffe8')
    for ctx, count in [('s->ctx', 2), ('ctx', 3)]:
        replace(f'JS_ThrowInternalError({ctx}, "string too long")',
                f'JS_ThrowRangeError({ctx}, "Invalid string length")', count)
    for message in ('invalid string length', 'string too long', 'UTF-16 string is too long'):
        replace(f'JS_ThrowRangeError(ctx, "{message}")',
                'JS_ThrowRangeError(ctx, "Invalid string length")',
                2 if message == 'invalid string length' else 1)
    replace('"cannot convert bigint to number"', '"Cannot convert a BigInt value to a number"')
    replace('"cannot convert symbol to number"', '"Cannot convert a Symbol value to a number"')

    # Formatting a range error must never repeat an object conversion or
    # mask the exception thrown by a user-supplied valueOf.
    anchor = 'int JS_ToIndex(JSContext *ctx, uint64_t *plen, JSValueConst val)'
    replace(anchor, '''static JSValue nm_bad_length(JSContext *ctx, JSValueConst value,
                             const char *format)
{
    if (JS_IsObject(value))
        return JS_ThrowRangeError(ctx, format, "[object Object]");
    const char *str = JS_ToCString(ctx, value);
    if (!str) return JS_EXCEPTION;
    JS_ThrowRangeError(ctx, format, str);
    JS_FreeCString(ctx, str);
    return JS_EXCEPTION;
}

static int nm_view_index(JSContext *ctx, uint64_t *result,
                         JSValueConst value, const char *format)
{
    int64_t converted;
    if (JS_ToInt64Sat(ctx, &converted, value))
        return -1;
    if (converted < 0 || converted > MAX_SAFE_INTEGER) {
        if (format)
            nm_bad_length(ctx, value, format);
        else
            JS_ThrowRangeError(ctx, "Invalid array buffer length");
        return -1;
    }
    *result = converted;
    return 0;
}

''' + anchor)
    # Reject infinite counts, but permit arbitrarily large finite counts
    # when the result is empty. Check the product before narrowing to int.
    replace('''    int64_t val;
    int n, len;

    str = JS_ToStringCheckObject(ctx, this_val);
    if (JS_IsException(str))
        goto fail;
    if (JS_ToInt64Sat(ctx, &val, argv[0]))
        goto fail;
    if (val < 0 || val > 2147483647) {
        JS_ThrowRangeError(ctx, "invalid repeat count");
        goto fail;
    }
    n = val;
    p = JS_VALUE_GET_STRING(str);
    len = p->len;
    if (len == 0 || n == 1)
        return str;
    // XXX: potential arithmetic overflow
    if (val * len > JS_STRING_LEN_MAX) {
        JS_ThrowRangeError(ctx, "Invalid string length");
        goto fail;
    }''', '''    double val;
    int n, len;

    str = JS_ToStringCheckObject(ctx, this_val);
    if (JS_IsException(str))
        goto fail;
    if (JS_ToFloat64(ctx, &val, argv[0]))
        goto fail;
    val = isnan(val) ? 0 : trunc(val);
    if (val < 0 || isinf(val)) {
        nm_bad_length(ctx, argv[0], "Invalid count value: %s");
        goto fail;
    }
    p = JS_VALUE_GET_STRING(str);
    len = p->len;
    if (len == 0 || val == 1)
        return str;
    if (val > JS_STRING_LEN_MAX / len) {
        JS_ThrowRangeError(ctx, "Invalid string length");
        goto fail;
    }
    n = (int)val;''')

    # A bad offset fails before an explicit length is converted. A valid
    # offset paired with an oversized view reports the original length.
    replace('''     if (JS_ToIndex(ctx, &len, argv[0]))
         return JS_EXCEPTION;''', '''    if (nm_view_index(ctx, &len, argv[0], NULL))
        return JS_EXCEPTION;''')
    replace('''        if (JS_ToIndex(ctx, &len, argv[0]))
            return JS_EXCEPTION;''', '''        if (nm_view_index(ctx, &len, argv[0], "Invalid typed array length: %s"))
            return JS_EXCEPTION;
        if (len > (INT32_MAX >> size_log2))
            return nm_bad_length(ctx, argv[0], "Invalid typed array length: %s");''')
    replace('''            if (JS_ToIndex(ctx, &offset, argv[1]))
                goto fail;
            if ((offset & ((1 << size_log2) - 1)) != 0)
                goto invalid_offset;''', '''            if (nm_view_index(ctx, &offset, argv[1],
                              "Start offset %s is outside the bounds of the buffer"))
                goto fail;
            if ((offset & ((1 << size_log2) - 1)) != 0) {
                char buf[64];
                JS_ThrowRangeError(ctx, "start offset of %s should be a multiple of %d",
                    JS_AtomGetStrRT(ctx->rt, buf, sizeof(buf),
                                    ctx->rt->class_array[classid].class_name),
                    1 << size_log2);
                goto fail;
            }''')
    replace('''                invalid_offset:
                    JS_ThrowRangeError(ctx, "invalid offset");''', '''                    nm_bad_length(ctx, argv[1],
                                  "Start offset %s is outside the bounds of the buffer");''')
    replace('''                    if ((abuf->byte_length & ((1 << size_log2) - 1)) != 0)
                        goto invalid_length;''', '''                    if ((abuf->byte_length & ((1 << size_log2) - 1)) != 0) {
                        char buf[64];
                        JS_ThrowRangeError(ctx, "byte length of %s should be a multiple of %d",
                            JS_AtomGetStrRT(ctx->rt, buf, sizeof(buf),
                                            ctx->rt->class_array[classid].class_name),
                            1 << size_log2);
                        goto fail;
                    }''')
    replace('if (JS_ToIndex(ctx, &len, argv[2]))',
            'if (nm_view_index(ctx, &len, argv[2], "Invalid typed array length: %s"))')
    replace('''                invalid_length:
                    JS_ThrowRangeError(ctx, "invalid length");''', '''                    nm_bad_length(ctx, argv[2], "Invalid typed array length: %s");''')
    replace('''    if (len > INT32_MAX)
        return JS_ThrowRangeError(ctx, "invalid typed array length");''', '''    if (len > INT32_MAX)
        return JS_ThrowRangeError(ctx, "Array buffer allocation failed");''')
    # DataView diagnostics report the converted integer, including
    # infinities. Keep ToIndex independent of the subsequent bounds check,
    # since setters convert the input value between these two steps.
    anchor = 'static JSValue js_dataview_constructor(JSContext *ctx,\n'
    replace(anchor, '''static int nm_data_view_index(JSContext *ctx, uint64_t *result,
                              JSValueConst value, const char *format)
{
    double n;
    if (JS_ToFloat64(ctx, &n, value))
        return -1;
    n = isnan(n) ? 0 : trunc(n);
    if (n < 0 || n > MAX_SAFE_INTEGER) {
        if (format)
            nm_bad_length(ctx, JS_NewFloat64(ctx, n), format);
        else
            JS_ThrowRangeError(ctx, "Offset is outside the bounds of the DataView");
        return -1;
    }
    *result = (uint64_t)n;
    return 0;
}

''' + anchor)
    replace('if (JS_ToIndex(ctx, &offset, argv[1]))',
            '''if (nm_data_view_index(ctx, &offset, argv[1],
                               "Start offset %s is outside the bounds of the buffer"))''')
    replace('return JS_ThrowRangeError(ctx, "invalid byteOffset");',
            '''return nm_bad_length(ctx, JS_NewInt64(ctx, offset),
                             "Start offset %s is outside the bounds of the buffer");''')
    replace('if (JS_ToIndex(ctx, &l, argv[2]))',
            'if (nm_data_view_index(ctx, &l, argv[2], "Invalid DataView length %s"))')
    replace('return JS_ThrowRangeError(ctx, "invalid byteLength");',
            'return nm_bad_length(ctx, JS_NewInt64(ctx, l), "Invalid DataView length %s");')
    replace('if (JS_ToIndex(ctx, &pos, argv[0]))',
            'if (nm_data_view_index(ctx, &pos, argv[0], NULL))', 2)
    replace('return JS_ThrowRangeError(ctx, "out of bound");',
            'return JS_ThrowRangeError(ctx, "Offset is outside the bounds of the DataView");', 2)
    replace('''    if (JS_ToInt64Free(ctx, &i, val))
        return JS_EXCEPTION;
    // don't have to check i < 0 because len >= 0
    if (len > i || i > MAX_SAFE_INTEGER)
        return JS_ThrowRangeError(ctx, "invalid array buffer max length");''', '''    if (JS_ToInt64SatFree(ctx, &i, val))
        return JS_EXCEPTION;
    if (i < 0 || len > (uint64_t)i || i > MAX_SAFE_INTEGER)
        return JS_ThrowRangeError(ctx, "Invalid array buffer max length");''')
    replace('"invalid max array buffer length"', '"Invalid array buffer max length"')
    return source
