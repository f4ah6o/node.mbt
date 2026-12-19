"""Small QuickJS metadata hooks used by node:util. Applied only in build/."""


def adapt_utilities(source: str) -> str:
    # Avoid storing receivers, functions or other JS values in frame snapshots.
    # Two flags supplied at entry are sufficient to describe a constructor call
    # and distinguish a plain function call from one with a receiver.
    def replace(old: str, new: str) -> None:
        nonlocal source
        if source.count(old) != 1:
            raise SystemExit("QuickJS stack frame layout changed; review " + old)
        source = source.replace(old, new)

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
    replace(definition, "static int nm_capture_error(JSContext *ctx, JSValueConst obj);\n\n" + definition)
    replace("    build_backtrace(ctx, obj, NULL, 0, 0, JS_BACKTRACE_FLAG_SKIP_FIRST_LEVEL);",
            """    if (JS_IsUndefined(ctx->nm_stack_renderer)) {
        build_backtrace(ctx, obj, NULL, 0, 0, JS_BACKTRACE_FLAG_SKIP_FIRST_LEVEL);
    } else if (nm_capture_error(ctx, obj) < 0) {
        goto exception;
    }""")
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
        if (stop - start > 8192) break;
        int offset = column - (line == first ? first_column : 1);
        // Engine positions count Unicode code points, JS uses UTF-16.
        int units = 0;
        for (const char *p = start; p < stop && offset > 0; ++p) {
            uint8_t c = (uint8_t)*p;
            if ((c & 0xc0) != 0x80) {
                units += c >= 0xf0 ? 2 : 1;
                offset--;
            }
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

static int nm_capture_error(JSContext *ctx, JSValueConst obj)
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
        JSValue frames = nm_qjs_call_sites(ctx, JS_GetActiveFunction(ctx), limit);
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
