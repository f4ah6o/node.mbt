"""Per-runtime worker budgets and interruptible waits for pinned QuickJS."""


def _budgets(source: str) -> str:
    def replace(old: str, new: str) -> None:
        nonlocal source
        if source.count(old) != 1:
            raise SystemExit("QuickJS memory policy changed; review " + old)
        source = source.replace(old, new)

    # The default growth allowance is 50% of the live QuickJS allocation.
    # QuickJS has no nursery. Bound the allowance after *every* collection,
    # keeping the engine's earlier trigger when the heap is still small.
    replace("    size_t malloc_gc_threshold;", """
    size_t malloc_gc_threshold;
    size_t nm_worker_gc_budget;
    BOOL nm_worker_exhausted;
    void (*nm_worker_oom)(void);""")
    replace("""        rt->malloc_gc_threshold = rt->malloc_ctx.malloc_state.malloc_size +
            (rt->malloc_ctx.malloc_state.malloc_size >> 1);""", """
        size_t live = rt->malloc_ctx.malloc_state.malloc_size;
        size_t growth = live >> 1;
        if (rt->nm_worker_gc_budget && growth > rt->nm_worker_gc_budget)
            growth = rt->nm_worker_gc_budget;
        JS_SetGCThreshold(rt, growth > SIZE_MAX - live ? SIZE_MAX : live + growth);""")
    # The parent must receive ERR_WORKER_OUT_OF_MEMORY even if the child
    # cannot allocate a JS error, serialize it or enqueue another callback.
    # Parser scratch buffers use the runtime allocator directly. A failed
    # allocation there may otherwise be reported as a syntax error.
    replace("void *js_malloc_rt(JSRuntime *rt, size_t size)\n{", """
static void nm_oom(JSRuntime *rt) {
    if (rt->nm_worker_oom && !rt->nm_worker_exhausted) {
        rt->nm_worker_exhausted = TRUE;
        rt->nm_worker_oom();
    }
}

void *js_malloc_rt(JSRuntime *rt, size_t size)
{""")
    for call in ("__js_malloc(&rt->malloc_ctx, size)",
                 "__js_realloc(&rt->malloc_ctx, ptr, size)"):
        replace("    return " + call + ";", f"""
    void *result = {call};
    if (!result && size) nm_oom(rt);
    return result;""")
    replace('        JS_ThrowInternalError(ctx, "out of memory");', """
        if (rt->nm_worker_oom) {
            nm_oom(rt);
            JS_Throw(ctx, JS_NULL);
            JS_SetUncatchableException(ctx, TRUE);
        } else {
            JS_ThrowInternalError(ctx, "out of memory");
        }""")
    # Building an exception stack can hit the cap itself. Keep the object
    # alive while adding its properties, since a nested exception replaces
    # rt->current_exception. Release the partial buffer on all error paths.
    replace("    js_dbuf_init(ctx, &dbuf);\n    if (filename) {", """
    if (ctx->rt->nm_worker_exhausted) return;
    JSValue retained_error = JS_DupValue(ctx, error_obj);
    js_dbuf_init(ctx, &dbuf);
    if (filename) {""")
    replace("""        if (JS_IsException(str))
            return;
        /* Note: SpiderMonkey""", """        if (JS_IsException(str))
            goto end_trace;
        /* Note: SpiderMonkey""")
    replace("""            return;
        }
    }
    for(sf = ctx->rt->current_stack_frame;""", """            goto end_trace;
        }
    }
    for(sf = ctx->rt->current_stack_frame;""")
    replace("""    dbuf_free(&dbuf);
    JS_DefinePropertyValue(ctx, error_obj, JS_ATOM_stack, str,
                           JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);""", """
    if (!JS_IsException(str))
        JS_DefinePropertyValue(ctx, error_obj, JS_ATOM_stack, str,
                               JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
 end_trace:
    dbuf_free(&dbuf);
    JS_FreeValue(ctx, retained_error);""")
    return source + """
void nm_qjs_worker_budget(JSRuntime *rt, size_t growth, size_t limit,
                          void (*oom)(void)) {
    size_t live = rt->malloc_ctx.malloc_state.malloc_size;
    rt->nm_worker_gc_budget = growth;
    if (growth && growth <= SIZE_MAX - live && rt->malloc_gc_threshold > live + growth)
        JS_SetGCThreshold(rt, live + growth);
    if (limit) {
        rt->nm_worker_oom = oom;
        JS_SetMemoryLimit(rt, limit);
        if (live >= limit) nm_oom(rt);
    }
}
"""


def _async_wait(source: str) -> str:
    def replace(old: str, new: str) -> None:
        nonlocal source
        if source.count(old) != 1:
            raise SystemExit("QuickJS wait queue changed; review " + old)
        source = source.replace(old, new)

    # Share the engine's type/index/value conversions and FIFO queue with
    # synchronous Atomics.wait. A separate JS list would lose notifications
    # between testing the value and registering, especially across realms.
    replace("    size_t malloc_gc_threshold;", """
    size_t malloc_gc_threshold;
    JSValue (*nm_wait_async)(JSContext *, JSValueConst, void *, int, int64_t, double);""")
    replace("} JSAtomicsWaiter;", """
    void (*nm_wake)(void *);
    void *nm_opaque;
} JSAtomicsWaiter;""")
    replace("""static JSValue js_atomics_wait(JSContext *ctx,
                               JSValueConst this_obj,
                               int argc, JSValueConst *argv)""", """
static JSValue js_atomics_wait(JSContext *ctx, JSValueConst this_obj,
                               int argc, JSValueConst *argv, int async_wait)""")
    replace("    if (!ctx->rt->can_block)", """
    if (async_wait) {
        if (!ctx->rt->nm_wait_async)
            return JS_ThrowInternalError(ctx, "No event loop for Atomics.waitAsync");
        return ctx->rt->nm_wait_async(ctx, argv[0], ptr, size_log2, v, d);
    }
    if (!ctx->rt->can_block)""")
    replace("    waiter = &waiter_s;", """
    waiter = &waiter_s;
    waiter->nm_wake = NULL;""")
    replace("            pthread_cond_signal(&waiter->cond);", """
            if (waiter->nm_wake)
                waiter->nm_wake(waiter->nm_opaque);
            else
                pthread_cond_signal(&waiter->cond);""")
    replace('    JS_CFUNC_DEF("wait", 4, js_atomics_wait ),', """
    JS_CFUNC_MAGIC_DEF("wait", 4, js_atomics_wait, 0),
    JS_CFUNC_MAGIC_DEF("waitAsync", 4, js_atomics_wait, 1),""")
    return source + """
void nm_qjs_wait_hook(JSRuntime *rt,
    JSValue (*fn)(JSContext *, JSValueConst, void *, int, int64_t, double)) {
    rt->nm_wait_async = fn;
}

int nm_qjs_wait_begin(JSContext *ctx, void *ptr, int size_log2, int64_t expected,
                      double timeout, void (*wake)(void *), void *opaque, void **out) {
    JSAtomicsWaiter *w = js_mallocz(ctx, sizeof(*w));
    if (!w) return -1;
    w->ptr = ptr;
    w->nm_wake = wake;
    w->nm_opaque = opaque;
    pthread_mutex_lock(&js_atomics_mutex);
    int64_t value = size_log2 == 3 ? atomic_load((_Atomic(int64_t) *)ptr)
                                   : atomic_load((_Atomic(int32_t) *)ptr);
    int result = value != expected ? 1 : (timeout <= 0 ? 2 : 0);
    if (!result) {
        w->linked = TRUE;
        list_add_tail(&w->link, &js_atomics_waiter_list);
        *out = w;
    }
    pthread_mutex_unlock(&js_atomics_mutex);
    if (result) js_free(ctx, w);
    return result;
}

/* Remove on timeout/teardown or synchronize with a completed notify. The
   caller can release its retained view and wake target immediately after. */
int nm_qjs_wait_end(JSContext *ctx, void *handle) {
    JSAtomicsWaiter *w = handle;
    pthread_mutex_lock(&js_atomics_mutex);
    int notified = !w->linked;
    if (!notified) list_del(&w->link);
    pthread_mutex_unlock(&js_atomics_mutex);
    js_free(ctx, w);
    return notified;
}
"""


def adapt_worker(source: str) -> str:
    source = _shared_growth(source)
    start = "static JSValue js_atomics_wait(JSContext *ctx,"
    end = "static JSValue js_atomics_notify(JSContext *ctx,"
    if source.count(start) != 1 or source.count(end) != 1:
        raise SystemExit("QuickJS Atomics.wait changed; review worker interruption")
    first = source.index(start)
    last = source.index(end, first)
    wait = source[first:last]

    def replace(old: str, new: str) -> None:
        nonlocal wait
        if wait.count(old) != 1:
            raise SystemExit("QuickJS Atomics.wait changed; review " + old)
        wait = wait.replace(old, new)

    # Compare atomically with stores happening on another worker.
    for width in ("32", "64"):
        replace(f"res = *(int{width}_t *)ptr != v;",
                f"res = atomic_load((_Atomic(int{width}_t) *)ptr) != v;")

    replace("    pthread_cond_init(&waiter->cond, NULL);", """
    clockid_t wait_clock = CLOCK_REALTIME;
    pthread_condattr_t attributes;
    ret = pthread_condattr_init(&attributes);
    if (ret == 0) {
#ifdef __linux__
        if (pthread_condattr_setclock(&attributes, CLOCK_MONOTONIC) == 0)
            wait_clock = CLOCK_MONOTONIC;
#endif
        ret = pthread_cond_init(&waiter->cond, &attributes);
        pthread_condattr_destroy(&attributes);
    }
    if (ret != 0) {
        pthread_mutex_unlock(&js_atomics_mutex);
        return JS_ThrowInternalError(ctx, "Cannot initialize Atomics.wait");
    }""")

    # Stay in QuickJS's waiter list throughout. Calling wait repeatedly from
    # JS would introduce gaps where notify() could miss a blocked worker, and
    # would convert the value/index repeatedly. A notification always wins
    # over a simultaneous timer wake while the queue mutex is held.
    old_start = "    if (timeout == INT64_MAX) {"
    old_end = "    if (waiter->linked)"
    if (wait.count(old_start) != 1 or wait.count(old_end) != 1 or
            wait.count("pthread_cond_wait(") != 1 or
            wait.count("pthread_cond_timedwait(") != 1):
        raise SystemExit("QuickJS wait registration changed; review worker interruption")
    replace(wait[wait.index(old_start):wait.index(old_end)], """
    struct timespec deadline;
    if (timeout != INT64_MAX) {
        clock_gettime(wait_clock, &deadline);
        deadline.tv_sec += timeout / 1000;
        deadline.tv_nsec += (timeout % 1000) * 1000000;
        if (d > 0) deadline.tv_nsec += (long)((d - (double)timeout) * 1000000.0);
        if (deadline.tv_nsec >= 1000000000) {
            deadline.tv_nsec -= 1000000000;
            deadline.tv_sec++;
        }
    }
    for (;;) {
        JSRuntime *rt = ctx->rt;
        if (rt->interrupt_handler && rt->interrupt_handler(rt, rt->interrupt_opaque)) {
            ret = EINTR;
            break;
        }
        clock_gettime(wait_clock, &ts);
        if (timeout != INT64_MAX &&
            (ts.tv_sec > deadline.tv_sec ||
             (ts.tv_sec == deadline.tv_sec && ts.tv_nsec >= deadline.tv_nsec))) {
            ret = ETIMEDOUT;
            break;
        }
        ts.tv_nsec += 16000000;
        if (ts.tv_nsec >= 1000000000) {
            ts.tv_nsec -= 1000000000;
            ts.tv_sec++;
        }
        if (timeout != INT64_MAX &&
            (ts.tv_sec > deadline.tv_sec ||
             (ts.tv_sec == deadline.tv_sec && ts.tv_nsec > deadline.tv_nsec)))
            ts = deadline;
        ret = pthread_cond_timedwait(&waiter->cond, &js_atomics_mutex, &ts);
        if (!waiter->linked) {
            ret = 0;
            break;
        }
        if (ret != 0 && ret != ETIMEDOUT) break;
    }
""")
    replace("    pthread_cond_destroy(&waiter->cond);", """
    pthread_cond_destroy(&waiter->cond);
    if (ret == EINTR) {
        JS_ThrowInterrupted(ctx);
        return JS_EXCEPTION;
    }
    if (ret != 0 && ret != ETIMEDOUT)
        return JS_ThrowInternalError(ctx, "Atomics.wait failed");""")
    # Length tracking on a resizable backing store is an internal slot. The
    # public accessors cannot distinguish a tracking view from a fixed view at
    # the initial length without changing the buffer, which may destroy data.
    return _async_wait(_budgets(source[:first] + wait + source[last:])) + """
int nm_qjs_view_flags(JSValueConst value)
{
    JSClassID id = JS_GetClassID(value);
    if (id < JS_CLASS_UINT8C_ARRAY || id > JS_CLASS_DATAVIEW)
        return -1;
    JSObject *obj = JS_VALUE_GET_OBJ(value);
    JSTypedArray *view = obj->u.typed_array;
    if (!view || (id == JS_CLASS_DATAVIEW ? dataview_is_oob(obj)
                                             : typed_array_is_oob(obj)))
        return -1;
    JSArrayBuffer *buffer = view->buffer->u.array_buffer;
    int rab = !buffer->shared && array_buffer_is_resizable(buffer);
    return (view->track_rab ? 1 : 0) | (rab ? 2 : 0);
}
"""


def _shared_growth(source: str) -> str:
    """Track growable SAB length across QuickJS contexts and native threads."""
    def replace(old: str, new: str) -> None:
        nonlocal source
        if source.count(old) != 1:
            raise SystemExit("QuickJS growable SharedArrayBuffer changed; review " + old)
        source = source.replace(old, new)

    # All wrappers keep the same stable pointer, backed by the existing SAB
    # allocation hooks. The length hook atomically accesses just the header.
    # A context never follows a JSObject pointer owned by another thread.
    callback = "    int (*nm_shared_length)(void *, int);"
    field = "    JSSharedArrayBufferFunctions sab_funcs;"
    replace(field, field + "\n" + callback)
    field = "    int byte_length; /* 0 if detached */"
    replace(field, field + "\n" + callback)
    # shared_allocate returns zeroed storage. Repeating the memset over a
    # growable buffer's full maximum would commit even its unused tail.
    replace("            memset(abuf->data, 0, sab_alloc_len);",
            "            if (!rt->nm_shared_length) memset(abuf->data, 0, sab_alloc_len);")
    init = "    abuf->shared = (class_id == JS_CLASS_SHARED_ARRAY_BUFFER);"
    replace(init, init + """
    abuf->nm_shared_length = abuf->shared && max_len ? rt->nm_shared_length : NULL;
    if (abuf->nm_shared_length)
        abuf->byte_length = abuf->nm_shared_length(abuf->data, alloc_flag ? (int)len : -1);""")
    decl = "static BOOL typed_array_is_oob(JSObject *p);"
    replace(decl, decl + """
static void js_array_buffer_update_typed_arrays(JSArrayBuffer *abuf);

static inline void nm_refresh_shared(JSArrayBuffer *abuf)
{
    if (unlikely(abuf && abuf->nm_shared_length != NULL)) {
        int len = abuf->nm_shared_length(abuf->data, -1);
        if (len > abuf->byte_length) {
            abuf->byte_length = len;
            js_array_buffer_update_typed_arrays(abuf);
        }
    }
}

static inline void nm_refresh_view(JSObject *p)
{
    if (p->class_id >= JS_CLASS_UINT8C_ARRAY && p->class_id <= JS_CLASS_FLOAT64_ARRAY &&
        p->u.typed_array)
        nm_refresh_shared(p->u.typed_array->buffer->u.array_buffer);
}
""")
    # The original engine serializes the maximum size, but supplies a null
    # deallocator when reading it back. Shared stores always use sab_free.
    replace("""                                       JS_CLASS_SHARED_ARRAY_BUFFER,
                                       data_ptr,
                                       NULL, NULL, FALSE);""", """                                       JS_CLASS_SHARED_ARRAY_BUFFER,
                                       data_ptr,
                                       ctx->rt->nm_shared_length ? js_array_buffer_free : NULL,
                                       NULL, FALSE);""")
    replace("static BOOL typed_array_is_oob(JSObject *p);",
            "static BOOL typed_array_is_oob(JSObject *p);\n"
            "static void js_array_buffer_free(JSRuntime *, void *, void *);")
    # The original resize path uses a length field local to one wrapper.
    anchor = "    // TODO(bnoordhuis) support externally managed RABs\n    if (abuf->free_func != js_array_buffer_free)"
    replace(anchor, """    if (abuf->nm_shared_length) {
        if (len < 0 || len > abuf->max_byte_length ||
            abuf->nm_shared_length(abuf->data, (int)len) < 0)
            return JS_ThrowRangeError(ctx, "invalid array buffer length");
        nm_refresh_shared(abuf);
        return JS_UNDEFINED;
    }
""" + anchor)
    # Refresh before observing the logical size or attaching a new view.
    def before(line: str, call: str) -> None:
        indent = line[:len(line) - len(line.lstrip())]
        replace(line, indent + call + "\n" + line)

    for line in (
        "    /* return 0 if detached */\n    return JS_NewUint32(ctx, abuf->byte_length);",
        "    len = abuf->byte_length;\n\n    if (JS_ToInt64Clamp(ctx, &start, argv[0], 0, len, len))",
        "    if (offset > abuf->byte_length)\n        return JS_ThrowRangeError(ctx, \"invalid byteOffset\");",
        "    // RAB could have been resized in js_create_from_ctor()",
        "    old_len = p->u.array.count;\n    \n    if (JS_ToIndex(ctx, &idx, idx_val))",
        "    bc_put_u8(s, BC_TAG_SHARED_ARRAY_BUFFER);",
        "                if ((offset + (len << size_log2)) > abuf->byte_length) {",
    ):
        before(line, "nm_refresh_shared(abuf);")
    before("    return p->u.array_buffer;\n}\n\n/* return NULL if exception.",
           "nm_refresh_shared(p->u.array_buffer);")
    replace("            abuf = p->u.array_buffer;\n            if (JS_IsUndefined(argv[2])) {",
            "            abuf = p->u.array_buffer;\n            nm_refresh_shared(abuf);\n"
            "            if (JS_IsUndefined(argv[2])) {")
    for typ in ("typed_array", "dataview"):
        index = source.index("static BOOL " + typ + "_is_oob(JSObject *p)\n{")
        pos = source.index("    if (abuf->detached)", index)
        if pos > index + 600:
            raise SystemExit("Review QuickJS view bounds")
        source = source[:pos] + "    nm_refresh_shared(abuf);\n" + source[pos:]
    # The fast path for direct access remains valid for existing indices.
    # A miss goes to GetPropertyInternal. SetPropertyValue can instead
    # return immediately, so it needs its own check for newly valid indices.
    for line in (
        "                    if (idx < p->u.array.count) {\n                        /* we avoid duplicating the code */",
        "                num_keys_count += p->u.array.count;",
        "                if (idx < p->u.array.count) {\n                    if (desc) {",
        "            if (JS_AtomIsArrayIndex(ctx, &idx, atom) &&\n                idx < p->u.array.count) {",
        "            /* if the typed array is detached, p->u.array.count = 0 */",
        "        it->atom_count = p->u.array.count;",
        "                return js_typed_array_constructor_ta(ctx, new_target, argv[0],",
        "    return p;\n}\n\n// is the typed array detached or out of bounds relative to its RAB?",
    ):
        before(line, "nm_refresh_view(p);")
    before("                    if (idx < p1->u.array.count) {", "nm_refresh_view(p1);")
    before("        idx = JS_VALUE_GET_INT(prop);\n        switch(p->class_id) {\n        case JS_CLASS_ARRAY:\n"
           "            if (unlikely(idx >= (uint32_t)p->u.array.count)) {",
           "nm_refresh_view(p);")
    return source + """
void nm_qjs_shared_length(JSRuntime *rt, int (*length)(void *, int))
{
    rt->nm_shared_length = length;
}

JSValue nm_qjs_clone_shared(JSContext *ctx, JSValueConst self,
                            int argc, JSValueConst *argv)
{
    JSArrayBuffer *abuf = JS_GetOpaque2(ctx, argv[0], JS_CLASS_SHARED_ARRAY_BUFFER);
    if (!abuf) return JS_EXCEPTION;
    nm_refresh_shared(abuf);
    uint64_t maximum = abuf->max_byte_length;
    return js_array_buffer_constructor3(ctx, JS_UNDEFINED, abuf->byte_length,
                                       abuf->max_byte_length >= 0 ? &maximum : NULL,
                                       JS_CLASS_SHARED_ARRAY_BUFFER, abuf->data,
                                       js_array_buffer_free, NULL, FALSE);
}
"""
