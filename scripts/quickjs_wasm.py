"""Expose VM interrupt checks and the detach key needed by WebAssembly.Memory."""


def adapt_wasm(source: str) -> str:
    def replace(old: str, new: str) -> None:
        nonlocal source
        if source.count(old) != 1:
            raise SystemExit("Review QuickJS WebAssembly buffer ownership: " + old)
        source = source.replace(old, new)

    # A managed buffer may only be detached by its owner on memory growth.
    # JS-side checks alone miss ArrayBuffer.prototype.transfer.call and calls
    # through a borrowed intrinsic from a different realm.
    field = "    uint8_t shared; /* if shared, the array buffer cannot be detached */"
    replace(field, field + "\n    uint8_t nm_protected;\n    int (*nm_resize)(void *, int, uint8_t **);")
    init = "    abuf->shared = (class_id == JS_CLASS_SHARED_ARRAY_BUFFER);"
    replace(init, init + "\n    abuf->nm_resize = NULL;\n    abuf->nm_protected = FALSE;")
    check = '        return JS_ThrowTypeError(ctx, "cannot transfer a SharedArrayBuffer");'
    replace(check, check + """
    if (abuf->nm_resize || abuf->nm_protected)
        return JS_ThrowTypeError(ctx, "ArrayBuffer is not detachable and could not be cloned.");""")
    resize = '        return JS_ThrowTypeError(ctx, "array buffer is not resizable");'
    replace(resize, resize + """
    if (abuf->nm_resize) {
        if (len < abuf->byte_length || len > abuf->max_byte_length ||
            abuf->nm_resize(abuf->opaque, (int)len, &abuf->data) != 0)
            return JS_ThrowRangeError(ctx, "ArrayBuffer.prototype.resize: Invalid length parameter");
        abuf->byte_length = (int)len;
        js_array_buffer_update_typed_arrays(abuf);
        return JS_UNDEFINED;
    }""")
    return source + """
JSValue nm_qjs_protect_buffer(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)
{
    JSArrayBuffer *abuf = JS_GetOpaque2(ctx, argv[0], JS_CLASS_ARRAY_BUFFER);
    if (!abuf) return JS_EXCEPTION;
    abuf->nm_protected = TRUE;
    return JS_UNDEFINED;
}

int nm_qjs_can_detach(JSValueConst value)
{
    JSArrayBuffer *abuf = JS_GetOpaque(value, JS_CLASS_ARRAY_BUFFER);
    return abuf && !abuf->nm_resize && !abuf->nm_protected;
}

void nm_qjs_wasm_buffer(JSValueConst value, uint8_t *base, int length, int maximum,
                           int (*resize)(void *, int, uint8_t **))
{
    JSArrayBuffer *abuf = JS_GetOpaque(value, JS_CLASS_ARRAY_BUFFER);
    if (abuf && !abuf->detached) {
        abuf->nm_resize = resize;
        abuf->max_byte_length = maximum;
        abuf->byte_length = length;
        abuf->data = base;
        js_array_buffer_update_typed_arrays(abuf);
    }
}

JSValue nm_qjs_managed_shared(JSContext *ctx, uint8_t *data, int length, int maximum)
{
    uint64_t limit = maximum;
    return js_array_buffer_constructor3(ctx, JS_UNDEFINED, length,
                                       maximum >= 0 ? &limit : NULL,
                                       JS_CLASS_SHARED_ARRAY_BUFFER, data,
                                       js_array_buffer_free, NULL, FALSE);
}

int nm_qjs_interrupt_requested(JSRuntime *rt)
{
    return rt->interrupt_handler && rt->interrupt_handler(rt, rt->interrupt_opaque);
}
"""
