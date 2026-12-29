"""Fixed ArrayBuffers with 64-bit byte lengths and view offsets.

Keep QuickJS's resizable, shared and element-indexed storage limits
independent of the backing allocation. Adapt after the worker and Wasm
changes, since both extend JSArrayBuffer and its constructor.
"""


def adapt_buffers(source):
    def change(old, new, count=1):
        nonlocal source
        if source.count(old) != count:
            raise SystemExit("QuickJS ArrayBuffer source changed: " + old[:60])
        source = source.replace(old, new)

    change("    int byte_length; /* 0 if detached */",
           "    int64_t byte_length; /* 0 if detached */")
    change("    uint32_t offset; /* byte offset in the array buffer */",
           "    int64_t offset; /* byte offset in the array buffer */")
    change("    uint32_t length; /* byte length in the array buffer */",
           "    int64_t length; /* byte length in the array buffer */")
    change("    int len, size_elem;\n    int64_t end;",
           "    int size_elem;\n    int64_t len, end;")
    change("    uint64_t offset;\n    uint32_t len;\n    JSValueConst buffer;",
           "    uint64_t offset, len;\n    JSValueConst buffer;")
    for expr, count in (("abuf->byte_length", 2), ("ta->length", 2),
                        ("ta->offset", 2), ("abuf->byte_length - ta->offset", 1)):
        change("return JS_NewUint32(ctx, " + expr + ");",
               "return JS_NewInt64(ctx, " + expr + ");", count)
    change("int len, start, final, count, shift, offset;",
           "int len, start, final, count, shift;\n    int64_t offset;")
    change("offset = ta->offset + (start << shift);",
           "offset = ta->offset + ((int64_t)start << shift);")
    change("args[2] = JS_NewInt32(ctx, offset);",
           "args[2] = JS_NewInt64(ctx, offset);")

    # A large, zero-filled allocation should not eagerly touch every page.
    # Use calloc through the same block header, accounting, worker quota,
    # GC iteration list and release path as the normal allocator.
    change("""static no_inline void *js_malloc_large(JSMallocContext *s, size_t size)
{
    JSMallocLargeBlockHeader *b;
    b = s->mf.js_malloc(&s->malloc_state, sizeof(JSMallocLargeBlockHeader) + size);""",
           """static no_inline void *js_malloc_large(JSMallocContext *s, size_t size,
                                      void *(*allocate)(JSMallocState *, size_t))
{
    JSMallocLargeBlockHeader *b;
    if (size > SIZE_MAX - sizeof(*b))
        return NULL;
    b = allocate(&s->malloc_state, sizeof(*b) + size);""")
    change("return js_malloc_large(s, size);", "return js_malloc_large(s, size, s->mf.js_malloc);")
    change("static void *js_def_malloc(JSMallocState *s, size_t size)",
           "static void *nm_def_alloc(JSMallocState *s, size_t size, BOOL zero)")
    change("""    if (unlikely(s->malloc_size + size > s->malloc_limit))
        return NULL;

    ptr = malloc(size);""", """    if (unlikely(size > s->malloc_limit || s->malloc_size > s->malloc_limit - size))
        return NULL;

    ptr = zero ? calloc(1, size) : malloc(size);""")
    change("static void js_def_free(JSMallocState *s, void *ptr)", """static void *js_def_malloc(JSMallocState *s, size_t size)
{
    return nm_def_alloc(s, size, FALSE);
}

static void *nm_def_calloc(JSMallocState *s, size_t size)
{
    return nm_def_alloc(s, size, TRUE);
}

static void js_def_free(JSMallocState *s, void *ptr)""")
    change("""    /* XXX: we are currently limited to 2 GB */
    if (len > INT32_MAX) {""", """    if (len > MAX_SAFE_INTEGER || len > SIZE_MAX / 2 ||
        (len > INT32_MAX && (class_id == JS_CLASS_SHARED_ARRAY_BUFFER || max_len))) {""")
    change("""            abuf->data = js_mallocz(ctx, max_int(len, 1));
            if (!abuf->data)
                goto fail;""", """            if (len >= 1024 * 1024 && rt->malloc_ctx.mf.js_malloc == js_def_malloc) {
                abuf->data = js_malloc_large(&rt->malloc_ctx, len, nm_def_calloc);
                if (!abuf->data) {
                    nm_oom(rt);
                    JS_ThrowRangeError(ctx, "Array buffer allocation failed");
                    goto fail;
                }
            } else {
                abuf->data = js_mallocz(ctx, len ? len : 1);
                if (!abuf->data)
                    goto fail;
            }""")
    # Transfer can move the existing storage unchanged. For growth across
    # the signed size boundary use fresh zeroed storage, copying the prefix.
    change("""            /* XXX: we are currently limited to 2 GB */
            if (new_len > INT32_MAX)
                return JS_ThrowRangeError(ctx, "invalid array buffer length");

            if (abuf->free_func != js_array_buffer_free) {""",
           """            if (abuf->free_func != js_array_buffer_free || new_len > INT32_MAX) {""")
    change("memcpy(new_abuf->data, abuf->data, min_int(old_len, new_len));",
           "memcpy(new_abuf->data, abuf->data, old_len < new_len ? old_len : new_len);")
    # Typed-array builtins use signed indices. Reject a too-large view
    # before installing a truncated count. Short views can start anywhere.
    change("    return js_array_buffer_constructor2(ctx, new_target, len, max_len,\n",
           """    if (len > INT32_MAX)
        return JS_ThrowRangeError(ctx, "invalid typed array length");
    return js_array_buffer_constructor2(ctx, new_target, len, max_len,
""")
    change("""    size_log2 = typed_array_size_log2(p->class_id);
    ta = js_malloc(ctx, sizeof(*ta));""", """    size_log2 = typed_array_size_log2(p->class_id);
    if (len > (INT32_MAX >> size_log2)) {
        JS_FreeValue(ctx, buffer);
        JS_ThrowRangeError(ctx, "invalid typed array length");
        return -1;
    }
    ta = js_malloc(ctx, sizeof(*ta));""")
    # QuickJS bytecode stores lengths and offsets as 32-bit LEB128.
    change("    bc_put_u8(s, BC_TAG_TYPED_ARRAY);", """    if (ta->offset > UINT32_MAX) {
        JS_ThrowRangeError(s->ctx, "TypedArray offset too large to serialize");
        return -1;
    }
    bc_put_u8(s, BC_TAG_TYPED_ARRAY);""")
    change("    bc_put_u8(s, BC_TAG_ARRAY_BUFFER);", """    if (abuf->byte_length > INT32_MAX) {
        JS_ThrowRangeError(s->ctx, "ArrayBuffer too large to serialize");
        return -1;
    }
    bc_put_u8(s, BC_TAG_ARRAY_BUFFER);""")
    return source + """
/* Borrow the actual byte range without calling JS accessors. Keep the
   value rooted and finish using the range before reentering JS. */
int nm_qjs_byte_span(JSValueConst value, const uint8_t **data, size_t *size)
{
    JSClassID id = JS_GetClassID(value);
    if (id == JS_CLASS_ARRAY_BUFFER || id == JS_CLASS_SHARED_ARRAY_BUFFER) {
        JSArrayBuffer *buf = JS_VALUE_GET_OBJ(value)->u.array_buffer;
        nm_refresh_shared(buf);
        *size = buf->byte_length;
        *data = buf->data;
        return 0;
    }
    if (id < JS_CLASS_UINT8C_ARRAY || id > JS_CLASS_DATAVIEW)
        return -1;
    JSObject *obj = JS_VALUE_GET_OBJ(value);
    JSTypedArray *view = obj->u.typed_array;
    if (!view)
        return -1;
    if (id == JS_CLASS_DATAVIEW ? dataview_is_oob(obj) : typed_array_is_oob(obj)) {
        *data = NULL;
        *size = 0;
        return 1;
    }
    JSArrayBuffer *buf = view->buffer->u.array_buffer;
    size_t length = id == JS_CLASS_DATAVIEW ? view->length
        : (size_t)obj->u.array.count << typed_array_size_log2(id);
    if (view->offset > buf->byte_length || length > buf->byte_length - view->offset)
        return -1;
    *data = buf->data + view->offset;
    *size = length;
    return 1;
}
"""
