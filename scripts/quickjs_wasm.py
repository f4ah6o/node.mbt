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
    replace(field, field + "\n    int (*nm_resize)(void *, int, uint8_t **);")
    init = "    abuf->shared = (class_id == JS_CLASS_SHARED_ARRAY_BUFFER);"
    replace(init, init + "\n    abuf->nm_resize = NULL;")
    check = '        return JS_ThrowTypeError(ctx, "cannot transfer a SharedArrayBuffer");'
    replace(check, check + """
    if (abuf->nm_resize)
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

int nm_qjs_interrupt_requested(JSRuntime *rt)
{
    return rt->interrupt_handler && rt->interrupt_handler(rt, rt->interrupt_opaque);
}
"""
