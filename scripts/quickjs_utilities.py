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
    return source + r"""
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
"""
