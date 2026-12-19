"""QuickJS metadata and job-lifetime hooks. Applied only in build/."""


def adapt_utilities(source: str) -> str:
    # Avoid storing receivers, functions or other JS values in frame snapshots.
    # Two flags supplied at entry are sufficient to describe a constructor call
    # and distinguish a plain function call from one with a receiver.
    def replace(old: str, new: str) -> None:
        nonlocal source
        if source.count(old) != 1:
            raise SystemExit("QuickJS layout changed; review " + old)
        source = source.replace(old, new)

    # Match the public TypeError text at the engine throw site. A computed
    # key that is an object must never run user-defined coercion on this path.
    for base in ("null", "undefined"):
        for operation, gerund in (("read", "reading"), ("set", "setting")):
            replace(f"cannot {operation} property '%s' of {base}",
                    f"Cannot {operation} properties of {base} ({gerund} '%s')")
    replace("""        if (JS_IsNull(this_obj) || JS_IsUndefined(this_obj)) {
            JS_FreeValue(ctx, prop);
            return JS_ThrowTypeError(ctx, "cannot read property of %s", JS_IsNull(this_obj) ? "null" : "undefined");
        }""", """        if ((JS_IsNull(this_obj) || JS_IsUndefined(this_obj)) &&
            (JS_IsObject(prop) || JS_IsSymbol(prop))) {
            JS_FreeValue(ctx, prop);
            return JS_ThrowTypeError(ctx, "Cannot read properties of %s", JS_IsNull(this_obj) ? "null" : "undefined");
        }""")

    # ECMA-262 AddToKeptObjects. QuickJS uses reference counting, so a weak
    # target can otherwise disappear even before its constructor returns.
    # Keep one strong reference per WeakRef used in a checkpoint. Worker
    # runtimes have their own job queue and release their own roots.
    field = "    struct list_head weakref_list; /* list of JSWeakRefHeader.link */"
    replace(field, field + """
    JSValue *nm_kept;
    int nm_kept_size, nm_kept_capacity;
    uint64_t nm_kept_epoch;""")
    field = "BOOL JS_IsJobPending(JSRuntime *rt)"
    replace(field, """static void nm_clear_kept(JSRuntime *rt)
{
    if (rt->nm_kept_size == 0)
        return;
    ++rt->nm_kept_epoch;
    while (rt->nm_kept_size > 0)
        JS_FreeValueRT(rt, rt->nm_kept[--rt->nm_kept_size]);
    if (rt->nm_kept_capacity > 1024) {
        js_free_rt(rt, rt->nm_kept);
        rt->nm_kept = NULL;
        rt->nm_kept_capacity = 0;
    }
}

""" + field)
    field = "    if (list_empty(&rt->job_list)) {\n        if (pctx)"
    replace(field, """    if (list_empty(&rt->job_list))
        nm_clear_kept(rt);
""" + field)
    field = "    JS_FreeValueRT(rt, rt->current_exception);"
    replace(field, """    nm_clear_kept(rt);
    js_free_rt(rt, rt->nm_kept);
    rt->nm_kept = NULL;
""" + field)
    field = "} JSWeakRefData;"
    replace(field, """    uint64_t nm_kept_epoch;
} JSWeakRefData;

static int nm_keep_weak_target(JSContext *ctx, JSWeakRefData *wrd, JSValueConst target)
{
    JSRuntime *rt = ctx->rt;
    if (wrd->nm_kept_epoch == rt->nm_kept_epoch)
        return 0;
    if (rt->nm_kept_size == INT32_MAX) {
        JS_ThrowOutOfMemory(ctx);
        return -1;
    }
    if (js_resize_array(ctx, (void **)&rt->nm_kept, sizeof(JSValue),
                        &rt->nm_kept_capacity, rt->nm_kept_size + 1) < 0)
        return -1;
    rt->nm_kept[rt->nm_kept_size++] = JS_DupValue(ctx, target);
    wrd->nm_kept_epoch = rt->nm_kept_epoch;
    return 0;
}""")
    field = "    wrd->target = js_weakref_new(ctx, arg);"
    replace(field, """    wrd->nm_kept_epoch = ~ctx->rt->nm_kept_epoch;
    if (nm_keep_weak_target(ctx, wrd, arg) < 0) {
        js_free(ctx, wrd);
        JS_FreeValue(ctx, obj);
        return JS_EXCEPTION;
    }
""" + field)
    replace("    if (js_weakref_is_live(wrd->target)) \n        return JS_DupValue(ctx, wrd->target);",
            """    if (js_weakref_is_live(wrd->target)) {
        if (nm_keep_weak_target(ctx, wrd, wrd->target) < 0)
            return JS_EXCEPTION;
        return JS_DupValue(ctx, wrd->target);
    }""")

    field = "    int js_mode; /* not supported for C functions */"
    replace(field, field + "\n    uint8_t nm_constructor, nm_toplevel;")
    replace("    sf->js_mode = 0;", """    sf->js_mode = 0;
    sf->nm_constructor = 0;
    sf->nm_toplevel = 1;""")
    replace("    sf->js_mode = b->js_mode;", """    sf->js_mode = b->js_mode;
    sf->nm_constructor = (flags & JS_CALL_FLAG_CONSTRUCTOR) != 0;
    sf->nm_toplevel = JS_IsUndefined(this_obj) || JS_IsNull(this_obj) ||
        JS_StrictEq(caller_ctx, this_obj, b->realm->global_obj);""")
    replace("    sf->js_mode = b->js_mode | JS_MODE_ASYNC;", """    sf->js_mode = b->js_mode | JS_MODE_ASYNC;
    sf->nm_constructor = 0;
    sf->nm_toplevel = JS_IsUndefined(this_obj) || JS_IsNull(this_obj) ||
        JS_StrictEq(ctx, this_obj, b->realm->global_obj);""")
    # Error constructor frames are captured when the object is created. The
    # guest's prepareStackTrace hook may run only when .stack is first read.
    field = "    JSValue global_obj; /* global object */"
    replace(field, field + "\n    JSValue nm_error_ctor, nm_stack_renderer;")
    replace("    ctx->promise_ctor = JS_NULL;", """    ctx->promise_ctor = JS_NULL;
    ctx->nm_error_ctor = JS_UNDEFINED;
    ctx->nm_stack_renderer = JS_UNDEFINED;""")
    replace("    JS_MarkValue(rt, ctx->global_obj, mark_func);", """    JS_MarkValue(rt, ctx->global_obj, mark_func);
    JS_MarkValue(rt, ctx->nm_error_ctor, mark_func);
    JS_MarkValue(rt, ctx->nm_stack_renderer, mark_func);""")
    replace("    JS_FreeValue(ctx, ctx->global_obj);", """    JS_FreeValue(ctx, ctx->global_obj);
    JS_FreeValue(ctx, ctx->nm_error_ctor);
    JS_FreeValue(ctx, ctx->nm_stack_renderer);""")
    definition = "static JSValue js_error_constructor(JSContext *ctx, JSValueConst new_target,"
    replace(definition, "static int nm_capture_error(JSContext *ctx, JSValueConst obj, JSValueConst target);\n\n" + definition)
    replace("    build_backtrace(ctx, obj, NULL, 0, 0, JS_BACKTRACE_FLAG_SKIP_FIRST_LEVEL);",
            """    if (JS_IsUndefined(ctx->nm_stack_renderer)) {
        build_backtrace(ctx, obj, NULL, 0, 0, JS_BACKTRACE_FLAG_SKIP_FIRST_LEVEL);
    } else if (nm_capture_error(ctx, obj, new_target) < 0) {
        goto exception;
    }""")
    # Point invocation metadata at the callee or 'new', as V8 does. Keep
    # the opening parenthesis for computed calls and optional invocations.
    # This changes line/column records only, without rewriting guest source.
    field = "    BOOL accept_lparen = (parse_flags & PF_POSTFIX_CALL) != 0;"
    replace(field, field + """
    const uint8_t *nm_call_ptr = (s->token.val == TOK_IDENT ||
        s->token.val == TOK_NEW || s->token.val == TOK_SUPER) ? s->token.ptr : NULL;""")
    replace("        parse_func_call:\n            op_token_ptr = s->token.ptr;",
            """        parse_func_call:
            op_token_ptr = nm_call_ptr && !has_optional_chain ? nm_call_ptr : s->token.ptr;""")
    replace("        parse_property:\n            emit_source_pos(s, op_token_ptr);",
            """        parse_property:
            nm_call_ptr = s->token.ptr;
            emit_source_pos(s, op_token_ptr);""")
    replace("        parse_array_access:\n            prev_op = get_prev_opcode(fd);",
            """        parse_array_access:
            nm_call_ptr = NULL;
            prev_op = get_prev_opcode(fd);""")
    replace("            call_type = FUNC_CALL_NORMAL;\n        } else if (s->token.val == '.') {",
            """            call_type = FUNC_CALL_NORMAL;
            nm_call_ptr = NULL;
        } else if (s->token.val == '.') {""")
    replace("                /* new operator on an object */\n                emit_source_pos(s, s->token.ptr);",
            """                /* new operator on an object */
                emit_source_pos(s, nm_call_ptr);""")
    # util.inspect needs an object's construction name even after a class
    # instance loses its prototype. Keep only an atom, never the constructor.
    # JS_CLASS_OBJECT has no dedicated union member. Preserve its opaque slot
    # and avoid expanding JSObject or defining a property visible to guests.
    member = "        struct JSBoundFunction *bound_function; /* JS_CLASS_BOUND_FUNCTION */"
    replace(member, """        struct { void *opaque; JSAtom name; } nm_instance; /* JS_CLASS_OBJECT */
""" + member)
    replace("    switch(class_id) {\n    case JS_CLASS_OBJECT:\n        break;\n    case JS_CLASS_ARRAY:",
            """    switch(class_id) {
    case JS_CLASS_OBJECT:
        p->u.nm_instance.name = JS_ATOM_NULL;
        break;
    case JS_CLASS_ARRAY:""")
    replace("        ret = JS_CallInternal(ctx, func_obj, obj, new_target, argc, argv, flags);",
            """        if (JS_StrictEq(ctx, func_obj, new_target)) {
            JSAtom name = JS_ATOM_NULL;
            if (b->func_name != JS_ATOM_NULL) {
                name = JS_DupAtom(ctx, b->func_name);
            } else {
                // The implicit constructor generated for a class has a name
                // on its function object but no bytecode name atom.
                JSProperty *property;
                JSShapeProperty *desc = find_own_property(&property, p, JS_ATOM_name);
                if (desc && (desc->flags & JS_PROP_TMASK) == JS_PROP_NORMAL &&
                    JS_IsString(property->u.value)) {
                    name = JS_ValueToAtom(ctx, property->u.value);
                    if (name == JS_ATOM_NULL) {
                        JS_FreeValue(ctx, obj);
                        return JS_EXCEPTION;
                    }
                }
            }
            JS_VALUE_GET_OBJ(obj)->u.nm_instance.name = name;
        }
        ret = JS_CallInternal(ctx, func_obj, obj, new_target, argc, argv, flags);""")
    replace("    finalizer = rt->class_array[p->class_id].finalizer;",
            """    if (p->class_id == JS_CLASS_OBJECT && p->u.nm_instance.name != JS_ATOM_NULL)
        JS_FreeAtomRT(rt, p->u.nm_instance.name);
    finalizer = rt->class_array[p->class_id].finalizer;""")
    # Private access still uses QuickJS's brand checks. Only distinguish a
    # failed read from a failed write in the resulting TypeError diagnostic.
    replace("private class field '%s' does not exist",
            "Cannot read private member %s from an object whose class did not declare it")
    replace('JS_ThrowTypeError(ctx, "proxy: target property must be present in proxy ownKeys");',
            """JS_ThrowTypeErrorAtom(ctx, "'ownKeys' on proxy: trap result did not include '%s'", tab2[i].atom);""")
    replace("        JS_ThrowTypeErrorPrivateNotFound(ctx, prop);\n    fail:",
            """        JS_ThrowTypeErrorAtom(ctx, "Cannot write private member %s to an object whose class did not declare it", prop);
    fail:""")
    # QuickJS keeps function source, but normally drops script and eval
    # source. Retain small scripts for the lifetime of their own bytecode
    # so assert.ok can identify a call without reopening a guest path.
    replace("    err = js_parse_program(s);", """    if (!fd->strip_debug && input_len <= (4u << 20) &&
        filename && strcmp(filename, "node.mbt:bootstrap") != 0) {
        fd->source = js_strndup(ctx, input, input_len);
        if (!fd->source) goto fail;
        fd->source_len = (int)input_len;
    }
    err = js_parse_program(s);""")
    return source + r"""
JSValue nm_qjs_constructor_name(JSContext *ctx, JSValueConst obj)
{
    if (JS_GetClassID(obj) != JS_CLASS_OBJECT) return JS_UNDEFINED;
    JSAtom name = JS_VALUE_GET_OBJ(obj)->u.nm_instance.name;
    return name == JS_ATOM_NULL ? JS_UNDEFINED : JS_AtomToString(ctx, name);
}
// JS_GetClassID reads the engine tag without invoking JS getters or unwrapping
// proxies. Do not export class IDs or raw opaque handles through the adapter.
// Typed arrays store integer indices in their backing buffer. Only their
// additional own properties live in the shape. Preserve string-before-symbol
// order without allocating a JS key for each byte of a multi-megabyte view.
JSValue nm_qjs_view_keys(JSContext *ctx, JSValueConst value, int symbols, int enumerable_only)
{
    if (!JS_IsObject(value))
        return JS_UNDEFINED;
    JSObject *obj = JS_VALUE_GET_OBJ(value);
    if (obj->class_id < JS_CLASS_UINT8C_ARRAY || obj->class_id > JS_CLASS_FLOAT64_ARRAY)
        return JS_UNDEFINED;
    JSValue result = JS_NewArray(ctx);
    if (JS_IsException(result))
        return JS_EXCEPTION;
    JSShape *shape = obj->shape;
    uint32_t index = 0;
    for (int pass = 0; pass <= !!symbols; pass++) {
        JSShapeProperty *prop = get_shape_prop(shape);
        JSAtomKindEnum kind = pass ? JS_ATOM_KIND_SYMBOL : JS_ATOM_KIND_STRING;
        for (uint32_t i = 0; i < shape->prop_count; i++, prop++) {
            if (prop->atom == JS_ATOM_NULL ||
                (enumerable_only && !(prop->flags & JS_PROP_ENUMERABLE)) ||
                JS_AtomGetKind(ctx, prop->atom) != kind)
                continue;
            JSValue key = JS_AtomToValue(ctx, prop->atom);
            if (JS_IsException(key) ||
                JS_DefinePropertyValueUint32(ctx, result, index++, key, JS_PROP_C_W_E) < 0) {
                JS_FreeValue(ctx, result);
                return JS_EXCEPTION;
            }
        }
    }
    return result;
}

/* Only public Map/Set records are visible. Don't call next() or unlock the
   record pinned by an existing iterator. Its owner remains rooted throughout
   the walk. Defining own properties avoids invoking user-provided setters. */
JSValue nm_qjs_preview_entries(JSContext *ctx, JSValueConst value,
                               uint32_t limit, int count)
{
    JSClassID id = JS_GetClassID(value);
    JSMapIteratorData *it = NULL;
    if (id == JS_CLASS_MAP_ITERATOR || id == JS_CLASS_SET_ITERATOR) {
        it = JS_GetOpaque(value, id);
        if (!it) return JS_UNDEFINED;
        value = it->obj;
        id = id == JS_CLASS_MAP_ITERATOR ? JS_CLASS_MAP : JS_CLASS_SET;
    }
    if (id != JS_CLASS_MAP && id != JS_CLASS_SET) return JS_UNDEFINED;
    BOOL is_set = id == JS_CLASS_SET;
    JSIteratorKindEnum kind = it ? it->kind :
        (is_set ? JS_ITERATOR_KIND_VALUE : JS_ITERATOR_KIND_KEY_AND_VALUE);
    BOOL pairs = kind == JS_ITERATOR_KIND_KEY_AND_VALUE;
    JSMapState *state = JS_GetOpaque(value, id);
    JSValue entries = JS_NewArray(ctx);
    if (JS_IsException(entries)) return JS_EXCEPTION;
    uint32_t total = 0;
    if (state) {
        struct list_head *el = it && it->cur_record ?
            it->cur_record->link.next : state->records.next;
        for (; el != &state->records; el = el->next) {
            JSMapRecord *record = list_entry(el, JSMapRecord, link);
            if (record->empty) continue;
            if (total++ >= limit) continue;
            JSValueConst fields[2] = {record->key, is_set ? record->key : record->value};
            JSValue item = pairs ? js_create_array(ctx, 2, fields) :
                JS_DupValue(ctx, fields[kind == JS_ITERATOR_KIND_VALUE]);
            if (JS_IsException(item) ||
                JS_DefinePropertyValueUint32(ctx, entries, total - 1, item, JS_PROP_C_W_E) < 0) {
                JS_FreeValue(ctx, entries);
                return JS_EXCEPTION;
            }
        }
    }
    JSValue fields[3] = { entries, JS_NewBool(ctx, pairs), JS_NewUint32(ctx, total) };
    return js_create_array_free(ctx, count ? 3 : 2, fields);
}

/* Query revocation without a trap or exposing the target and handler. */
int nm_qjs_proxy_revoked(JSValueConst value)
{
    JSProxyData *data = JS_GetOpaque(value, JS_CLASS_PROXY);
    return data && data->is_revoked;
}

const char *nm_qjs_object_kind(JSValueConst value)
{
    JSClassID id = JS_GetClassID(value);
    switch (id) {
    case JS_INVALID_CLASS_ID: return NULL;
    case JS_CLASS_ARRAY: return "Array";
    case JS_CLASS_ERROR: return "Error";
    case JS_CLASS_NUMBER: return "Number";
    case JS_CLASS_STRING: return "String";
    case JS_CLASS_BOOLEAN: return "Boolean";
    case JS_CLASS_SYMBOL: return "Symbol";
    case JS_CLASS_BIG_INT: return "BigInt";
    case JS_CLASS_ARGUMENTS:
    case JS_CLASS_MAPPED_ARGUMENTS: return "Arguments";
    case JS_CLASS_DATE: return "Date";
    case JS_CLASS_MODULE_NS: return "Module";
    case JS_CLASS_GENERATOR_FUNCTION: return "GeneratorFunction";
    case JS_CLASS_ASYNC_FUNCTION: return "AsyncFunction";
    case JS_CLASS_ASYNC_GENERATOR_FUNCTION: return "AsyncGeneratorFunction";
    case JS_CLASS_GENERATOR: return "Generator";
    case JS_CLASS_ASYNC_GENERATOR: return "AsyncGenerator";
    case JS_CLASS_REGEXP: return "RegExp";
    case JS_CLASS_ARRAY_BUFFER: return "ArrayBuffer";
    case JS_CLASS_SHARED_ARRAY_BUFFER: return "SharedArrayBuffer";
    case JS_CLASS_UINT8C_ARRAY: return "Uint8ClampedArray";
    case JS_CLASS_INT8_ARRAY: return "Int8Array";
    case JS_CLASS_UINT8_ARRAY: return "Uint8Array";
    case JS_CLASS_INT16_ARRAY: return "Int16Array";
    case JS_CLASS_UINT16_ARRAY: return "Uint16Array";
    case JS_CLASS_INT32_ARRAY: return "Int32Array";
    case JS_CLASS_UINT32_ARRAY: return "Uint32Array";
    case JS_CLASS_BIG_INT64_ARRAY: return "BigInt64Array";
    case JS_CLASS_BIG_UINT64_ARRAY: return "BigUint64Array";
    case JS_CLASS_FLOAT16_ARRAY: return "Float16Array";
    case JS_CLASS_FLOAT32_ARRAY: return "Float32Array";
    case JS_CLASS_FLOAT64_ARRAY: return "Float64Array";
    case JS_CLASS_DATAVIEW: return "DataView";
    case JS_CLASS_MAP: return "Map";
    case JS_CLASS_SET: return "Set";
    case JS_CLASS_WEAKMAP: return "WeakMap";
    case JS_CLASS_WEAKSET: return "WeakSet";
    case JS_CLASS_MAP_ITERATOR: return "Map Iterator";
    case JS_CLASS_SET_ITERATOR: return "Set Iterator";
    case JS_CLASS_PROXY: return "Proxy";
    case JS_CLASS_PROMISE: return "Promise";
    default: return id >= JS_CLASS_INIT_COUNT ? "External" : "Object";
    }
}

int nm_qjs_mark_promise_handled(JSContext *ctx, JSValueConst promise)
{
    JSPromiseData *data = JS_GetOpaque(promise, JS_CLASS_PROMISE);
    if (!data) return 0;
    if (!data->is_handled) {
        data->is_handled = TRUE;
        JSRuntime *rt = ctx->rt;
        if (data->promise_state == JS_PROMISE_REJECTED && rt->host_promise_rejection_tracker)
            rt->host_promise_rejection_tracker(ctx, promise, data->promise_result, TRUE,
                                              rt->host_promise_rejection_tracker_opaque);
    }
    return 1;
}

static int nm_site_field(JSContext *ctx, JSValueConst frame, const char *key, JSValue value)
{
    if (JS_IsException(value)) return -1;
    return JS_DefinePropertyValueStr(ctx, frame, key, value, JS_PROP_C_W_E | JS_PROP_THROW);
}

// Inspect only the closest guest frame. Do not follow nested calls into a
// different realm or return a reference to a function, its file or scope.
JSValue nm_qjs_assertion_line(JSContext *ctx)
{
    for (JSStackFrame *sf = ctx->rt->current_stack_frame; sf; sf = sf->prev_frame) {
        if (sf->js_mode & JS_MODE_BACKTRACE_BARRIER) break;
        if (!js_class_has_bytecode(JS_GetClassID(sf->cur_func))) continue;
        JSFunctionBytecode *b = JS_VALUE_GET_OBJ(sf->cur_func)->u.func.function_bytecode;
        if (ctx != b->realm || !b->has_debug || !sf->cur_pc) break;
        const char *file = JS_AtomToCString(ctx, b->debug.filename);
        if (!file) return JS_EXCEPTION;
        int bootstrap = !strcmp(file, "node.mbt:bootstrap");
        JS_FreeCString(ctx, file);
        if (bootstrap) continue;
        if (!b->debug.source || b->debug.source_len <= 0) break;
        int column, first_column;
        int pc = sf->cur_pc - b->byte_code_buf - 1;
        int line = find_line_num(ctx, b, pc, &column);
        int first = find_line_num(ctx, b, -1, &first_column);
        if (line < first || first < 1) break;
        const char *start = b->debug.source;
        const char *end = start + b->debug.source_len;
        for (int n = first; n < line; n++) {
            const char *next = memchr(start, '\n', end - start);
            if (!next) return JS_UNDEFINED;
            start = next + 1;
        }
        const char *stop = memchr(start, '\n', end - start);
        if (!stop) stop = end;
        int offset = column - (line == first ? first_column : 1);
        // Engine positions count Unicode code points, JS uses UTF-16.
        int units = 0;
        const char *at = start;
        while (at < stop && offset > 0) {
            uint8_t c = (uint8_t)*at++;
            if ((c & 0xc0) != 0x80) {
                units += c >= 0xf0 ? 2 : 1;
                offset--;
            }
        }
        // Bound source retained for diagnostics around the call, not the
        // beginning of the line. Minified files can contain very long lines.
        if (at - start > 4096) {
            start = at - 4096;
            while (start < stop && ((uint8_t)*start & 0xc0) == 0x80) start++;
            units = 0;
            for (const char *p = start; p < at; ++p) {
                uint8_t c = (uint8_t)*p;
                if ((c & 0xc0) != 0x80) units += c >= 0xf0 ? 2 : 1;
            }
        }
        if (stop - start > 8192) {
            stop = start + 8192;
            while (stop > start && ((uint8_t)*stop & 0xc0) == 0x80) stop--;
        }
        JSValue out = JS_NewObjectProto(ctx, JS_NULL);
        if (JS_IsException(out)) return out;
        if (nm_site_field(ctx, out, "text", JS_NewStringLen(ctx, start, stop - start)) < 0 ||
            nm_site_field(ctx, out, "offset", JS_NewInt32(ctx, units)) < 0) {
            JS_FreeValue(ctx, out);
            return JS_EXCEPTION;
        }
        return out;
    }
    return JS_UNDEFINED;
}

JSValue nm_qjs_call_sites(JSContext *ctx, JSValueConst skip, uint32_t limit)
{
    JSValue frames = JS_NewArray(ctx);
    if (JS_IsException(frames)) return frames;
    uint32_t index = 0;
    int found = 0;
    for (JSStackFrame *sf = ctx->rt->current_stack_frame; sf && index < limit; sf = sf->prev_frame) {
        if (sf->js_mode & JS_MODE_BACKTRACE_BARRIER) break;
        if (!found) {
            found = JS_StrictEq(ctx, sf->cur_func, skip);
            continue;
        }
        if (!js_class_has_bytecode(JS_GetClassID(sf->cur_func))) continue;
        JSFunctionBytecode *b = JS_VALUE_GET_OBJ(sf->cur_func)->u.func.function_bytecode;
        if (!b->has_debug || !sf->cur_pc) continue;
        int column, first_column;
        int pc = sf->cur_pc - b->byte_code_buf - 1;
        int line = find_line_num(ctx, b, pc, &column);
        int first_line = find_line_num(ctx, b, -1, &first_column);
        JSValue frame = JS_NewObjectProto(ctx, JS_NULL);
        if (JS_IsException(frame)) goto fail;
        const char *name = get_prop_string(ctx, sf->cur_func, JS_ATOM_name);
        JSValue function_name = JS_NewString(ctx, name ? name : "");
        JS_FreeCString(ctx, name);
        if (nm_site_field(ctx, frame, "functionName", function_name) < 0 ||
            nm_site_field(ctx, frame, "scriptName", JS_AtomToString(ctx, b->debug.filename)) < 0 ||
            nm_site_field(ctx, frame, "lineNumber", JS_NewInt32(ctx, line)) < 0 ||
            nm_site_field(ctx, frame, "columnNumber", JS_NewInt32(ctx, column)) < 0 ||
            nm_site_field(ctx, frame, "firstLine", JS_NewInt32(ctx, first_line)) < 0 ||
            nm_site_field(ctx, frame, "firstColumn", JS_NewInt32(ctx, first_column)) < 0 ||
            nm_site_field(ctx, frame, "constructorCall", JS_NewBool(ctx, sf->nm_constructor)) < 0 ||
            nm_site_field(ctx, frame, "topLevel", JS_NewBool(ctx, sf->nm_toplevel)) < 0 ||
            nm_site_field(ctx, frame, "evalCall", JS_NewBool(ctx, b->is_direct_or_indirect_eval)) < 0) {
            JS_FreeValue(ctx, frame);
            goto fail;
        }
        // Define an own data property even if a guest installed array setters.
        if (JS_DefinePropertyValueUint32(ctx, frames, index++, frame,
                                        JS_PROP_C_W_E | JS_PROP_THROW) < 0) goto fail;
    }
    return frames;
fail:
    JS_FreeValue(ctx, frames);
    return JS_EXCEPTION;
}

void nm_qjs_stack_renderer(JSContext *ctx, JSValueConst ctor, JSValueConst renderer)
{
    JS_FreeValue(ctx, ctx->nm_error_ctor);
    JS_FreeValue(ctx, ctx->nm_stack_renderer);
    ctx->nm_error_ctor = JS_DupValue(ctx, ctor);
    ctx->nm_stack_renderer = JS_DupValue(ctx, renderer);
}

// The two accessor functions share an internal, null-prototype state object.
// Its frame array is released after any successful read or explicit write.
static JSValue nm_stack_accessor(JSContext *ctx, JSValueConst receiver, int argc,
                                 JSValueConst *argv, int setter, JSValue *data)
{
    JSValueConst state = data[0];
    JSValue value;
    if (setter) {
        value = argc ? JS_DupValue(ctx, argv[0]) : JS_UNDEFINED;
    } else {
        JSValue frames = JS_GetPropertyUint32(ctx, state, 0);
        if (JS_IsException(frames)) return JS_EXCEPTION;
        if (JS_IsUndefined(frames)) return JS_GetPropertyUint32(ctx, state, 1);
        JSValueConst args[] = { receiver, frames };
        value = JS_Call(ctx, ctx->nm_stack_renderer, JS_UNDEFINED, 2, args);
        JS_FreeValue(ctx, frames);
        if (JS_IsException(value)) return JS_EXCEPTION;
    }
    if (JS_SetPropertyUint32(ctx, state, 1, JS_DupValue(ctx, value)) < 0 ||
        JS_SetPropertyUint32(ctx, state, 0, JS_UNDEFINED) < 0) {
        JS_FreeValue(ctx, value);
        return JS_EXCEPTION;
    }
    if (!setter) return value;
    JS_FreeValue(ctx, value);
    return JS_UNDEFINED;
}

static int nm_capture_error(JSContext *ctx, JSValueConst obj, JSValueConst target)
{
    JSAtom key = JS_NewAtom(ctx, "stackTraceLimit");
    if (key == JS_ATOM_NULL) return -1;
    JSProperty *property;
    JSShapeProperty *shape = find_own_property(&property, JS_VALUE_GET_OBJ(ctx->nm_error_ctor), key);
    JS_FreeAtom(ctx, key);
    // Do not run user-supplied property getters during construction.
    int enabled = shape && (shape->flags & JS_PROP_TMASK) == JS_PROP_NORMAL &&
        JS_IsNumber(property->u.value);
    JSValue state = JS_NewObjectProto(ctx, JS_NULL);
    if (JS_IsException(state)) return -1;
    if (enabled) {
        double count;
        if (JS_ToFloat64(ctx, &count, property->u.value) < 0) goto fail;
        uint32_t limit = !(count > 0) ? 0 : count >= UINT32_MAX ? UINT32_MAX : (uint32_t)count;
        // In a derived error class, skip through the outermost constructor
        // (new.target), including intermediate super() calls.
        JSValue frames = nm_qjs_call_sites(ctx, target, limit);
        if (JS_IsException(frames) || JS_SetPropertyUint32(ctx, state, 0, frames) < 0) goto fail;
    }
    JSValue getter = JS_NewCFunctionData(ctx, nm_stack_accessor, 0, 0, 1, &state);
    if (JS_IsException(getter)) goto fail;
    JSValue setter = JS_NewCFunctionData(ctx, nm_stack_accessor, 1, 1, 1, &state);
    if (JS_IsException(setter)) {
        JS_FreeValue(ctx, getter);
        goto fail;
    }
    JS_FreeValue(ctx, state);
    return JS_DefinePropertyGetSet(ctx, obj, JS_ATOM_stack, getter, setter,
                                   JS_PROP_CONFIGURABLE | JS_PROP_THROW);
fail:
    JS_FreeValue(ctx, state);
    return -1;
}
"""
