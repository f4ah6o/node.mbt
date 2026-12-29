"""QuickJS metadata and job-lifetime hooks. Applied only in build/."""


def adapt_utilities(source: str) -> str:
    # Avoid storing receivers, functions or other JS values in frame snapshots.
    # The active frame borrows its receiver from the caller (or the async
    # function state's this_val). Only primitive labels enter the snapshot.
    def replace(old: str, new: str) -> None:
        nonlocal source
        if source.count(old) != 1:
            raise SystemExit("QuickJS layout changed; review " + old)
        source = source.replace(old, new)

    # Host classes with dynamic data properties can enumerate their keys
    # without evaluating a value getter. The QuickJS default is still used
    # for proxies and every class that has not explicitly opted in.
    replace("    const JSClassExoticMethods *exotic;\n};",
            "    const JSClassExoticMethods *exotic;\n    uint8_t keys_have_enumerability;\n};")
    register = "int JS_NewClass(JSRuntime *rt, JSClassID class_id, const JSClassDef *class_def)\n{"
    replace(register, """void nm_qjs_keys_have_enumerability(JSRuntime *rt, JSClassID id)
{
    if (JS_IsRegisteredClass(rt, id))
        rt->class_array[id].keys_have_enumerability = 1;
}

""" + register)
    replace("""                        if (flags & (JS_GPN_SET_ENUM | JS_GPN_ENUM_ONLY)) {
                            JSPropertyDescriptor desc;""",
            """                        if (ctx->rt->class_array[p->class_id].keys_have_enumerability) {
                            is_enumerable = tab_exotic[i].is_enumerable;
                        } else if (flags & (JS_GPN_SET_ENUM | JS_GPN_ENUM_ONLY)) {
                            JSPropertyDescriptor desc;""")
    # Object.keys may prefilter these classes because no user code runs
    # between keys. Values and entries must recheck after each getter.
    replace("""    if (JS_GetOwnPropertyNamesInternal(ctx, &atoms, &len, p, flags & ~JS_GPN_ENUM_ONLY))
        goto exception;""", """    int prefilter = kind == JS_ITERATOR_KIND_KEY &&
        ctx->rt->class_array[p->class_id].keys_have_enumerability;
    if (JS_GetOwnPropertyNamesInternal(ctx, &atoms, &len, p,
                                       prefilter ? flags : flags & ~JS_GPN_ENUM_ONLY))
        goto exception;
    if (prefilter)
        flags &= ~JS_GPN_ENUM_ONLY;""")
    # A refusal by a host object has no Proxy trap. Reflect keeps returning
    # false, while the Object methods throw for the requested operation.
    replace("""        if (!ret)
            return JS_ThrowTypeError(ctx, "proxy preventExtensions handler returned false");""",
            """        if (!ret)
            return JS_ThrowTypeError(ctx, JS_VALUE_GET_OBJ(obj)->class_id == JS_CLASS_PROXY ?
                "'preventExtensions' on proxy: trap returned falsish" : "Cannot prevent extensions");""")
    replace("""    if (!res) {
        return JS_ThrowTypeError(ctx, "proxy preventExtensions handler returned false");
    }""",
            """    if (!res) {
        if (JS_VALUE_GET_OBJ(obj)->class_id == JS_CLASS_PROXY)
            return JS_ThrowTypeError(ctx, "'preventExtensions' on proxy: trap returned falsish");
        return JS_ThrowTypeError(ctx, freeze_flag ? "Cannot freeze" : "Cannot seal");
    }""")

    # The comparator is observable even for identical values. For small
    # arrays, compare the incoming element against the existing prefix in
    # the direction used by V8. Keep all value slots owned by the original
    # array on both success and exception.
    replace("""        /* custom sort function is specified as returning 0 for identical
         * objects: avoid method call overhead.
         */
        if (!memcmp(&ap->val, &bp->val, sizeof(ap->val)))
            goto cmp_same;
""", "")
    replace("cmp_same:\n    /* make sort stable: compare array offsets */",
            "    /* make sort stable: compare array offsets */")
    field = "    rqsort(array, pos, sizeof(*array), js_array_cmp_generic, &asc);"
    replace(field, """    if (asc.has_method && pos <= 64) {
        size_t prefix = 1;
        if (pos >= 8) {
            int descending = js_array_cmp_generic(array + 1, array, &asc) < 0;
            prefix = 2;
            while (!asc.exception && prefix < pos &&
                   (js_array_cmp_generic(array + prefix, array + prefix - 1, &asc) < 0) == descending)
                ++prefix;
            if (descending && !asc.exception) {
                for (size_t j = 0; j < prefix / 2; ++j) {
                    ValueSlot saved = array[j];
                    array[j] = array[prefix - j - 1];
                    array[prefix - j - 1] = saved;
                }
            }
        }
        for (; !asc.exception && prefix < pos; ++prefix) {
            size_t left = 0, right = prefix;
            while (!asc.exception && left < right) {
                size_t mid = left + (right - left) / 2;
                if (js_array_cmp_generic(array + prefix, array + mid, &asc) < 0)
                    right = mid;
                else
                    left = mid + 1;
            }
            if (!asc.exception && left < prefix) {
                ValueSlot saved = array[prefix];
                memmove(array + left + 1, array + left, (prefix - left) * sizeof(*array));
                array[left] = saved;
            }
        }
    } else {
        rqsort(array, pos, sizeof(*array), js_array_cmp_generic, &asc);
    }""")

    # A missing accessor's property name belongs in the TypeError. Only
    # consult built-in class metadata. Never invoke getters or toString.
    replace("static int call_setter(JSContext *ctx, JSObject *setter,",
            "static int call_setter(JSContext *ctx, JSAtom prop, JSObject *setter,")
    for callee in ("pr->u.getset.setter", "setter"):
        old = f"call_setter(ctx, {callee}, this_obj, val, flags)"
        if source.count(old) != (2 if callee.startswith("pr") else 1):
            raise SystemExit("QuickJS setter layout changed")
        source = source.replace(old, f"call_setter(ctx, prop, {callee}, this_obj, val, flags)")
    replace('            JS_ThrowTypeError(ctx, "no setter for property");',
            "            nm_assignment_error(ctx, this_obj, prop, TRUE);")
    # Keep JS assignment diagnostics separate from lexical binding errors.
    # Use the actual receiver, even for a property found on its prototype.
    field = "static int JS_ThrowTypeErrorReadOnly(JSContext *ctx, int flags, JSAtom atom)"
    replace(field, r"""const char *nm_qjs_object_kind(JSValueConst value);

static const char *nm_assignment_label(JSContext *ctx, JSValueConst value,
                                      char *buf, size_t capacity)
{
    if (!JS_IsObject(value)) {
        if (JS_IsString(value)) {
            const char *text = JS_ToCString(ctx, value);
            snprintf(buf, capacity, "%s", text ? text : "");
            JS_FreeCString(ctx, text);
            return "string";
        }
        snprintf(buf, capacity, "[object Object]");
        return "object";
    }
    JSObject *obj = JS_VALUE_GET_OBJ(value);
    int id = obj->class_id;
    if (id == JS_CLASS_ERROR) {
        const char *name = get_prop_string(ctx, value, JS_ATOM_name);
        const char *message = get_prop_string(ctx, value, JS_ATOM_message);
        snprintf(buf, capacity, "%s%s%s", name ? name : "Error",
                 message && *message ? ": " : "", message ? message : "");
        JS_FreeCString(ctx, name);
        JS_FreeCString(ctx, message);
        return "object";
    }
    if (JS_IsFunction(ctx, value)) {
        if (js_class_has_bytecode(id)) {
            JSFunctionBytecode *b = obj->u.func.function_bytecode;
            if (b->has_debug && b->debug.source) {
                char file[ATOM_GET_STR_BUF_SIZE];
                const char *name = JS_AtomGetStr(ctx, file, sizeof(file), b->debug.filename);
                if (strcmp(name, "node.mbt:bootstrap")) {
                    snprintf(buf, capacity, "%.*s", (int)b->debug.source_len, b->debug.source);
                    return "function";
                }
            }
        }
        const char *name = get_prop_string(ctx, value, JS_ATOM_name);
        snprintf(buf, capacity, "function %s() { [native code] }", name ? name : "");
        JS_FreeCString(ctx, name);
        return "function";
    }
    // A custom toString changes the diagnostic to the object's tag. Read
    // only data descriptors, never invoke toString, accessors or proxy traps.
    JSValueConst base_value = ctx->class_proto[JS_CLASS_OBJECT];
    JSObject *base = JS_IsObject(base_value) ? JS_VALUE_GET_OBJ(base_value) : NULL;
    JSProperty *standard;
    JSShapeProperty *original = base ? find_own_property(&standard, base, JS_ATOM_toString) : NULL;
    int seen_method = FALSE, ordinary = FALSE, seen_tag = FALSE;
    const char *tag = NULL;
    for (JSObject *p = obj; p && p->class_id != JS_CLASS_PROXY; p = p->shape->proto) {
        JSProperty *prop;
        JSShapeProperty *shape;
        if (!seen_method && (shape = find_own_property(&prop, p, JS_ATOM_toString))) {
            seen_method = TRUE;
            ordinary = p == base ||
                (original && (original->flags & JS_PROP_TMASK) == JS_PROP_NORMAL &&
                 (shape->flags & JS_PROP_TMASK) == JS_PROP_NORMAL &&
                 JS_StrictEq(ctx, standard->u.value, prop->u.value));
        }
        if (!seen_tag && (shape = find_own_property(&prop, p, JS_ATOM_Symbol_toStringTag))) {
            seen_tag = TRUE;
            if ((shape->flags & JS_PROP_TMASK) == JS_PROP_NORMAL && JS_IsString(prop->u.value))
                tag = JS_ToCString(ctx, prop->u.value);
        }
        if (seen_method && seen_tag) break;
    }
    const char *kind = ctx->nm_vm_intrinsics && JS_VALUE_GET_OBJ(ctx->global_obj) == obj ?
        "Object" : nm_qjs_object_kind(value);
    if (!ordinary && id != JS_CLASS_PROXY) {
        snprintf(buf, capacity, "[object %s]", tag ? tag : kind ? kind : "Object");
        JS_FreeCString(ctx, tag);
        return "object";
    }
    JS_FreeCString(ctx, tag);
    const char *name = NULL;
    for (JSObject *p = obj; p; p = p->shape->proto) {
        if (p->class_id == JS_CLASS_PROXY) break;
        JSProperty *pr;
        JSShapeProperty *desc = find_own_property(&pr, p, JS_ATOM_constructor);
        if (!desc) continue;
        if ((desc->flags & JS_PROP_TMASK) == JS_PROP_NORMAL && JS_IsFunction(ctx, pr->u.value))
            name = get_prop_string(ctx, pr->u.value, JS_ATOM_name);
        break;
    }
    if (name && *name)
        snprintf(buf, capacity, "#<%s>", name);
    else if (id == JS_CLASS_PROXY)
        snprintf(buf, capacity, "#<Object>");
    else
        snprintf(buf, capacity, "[object %s]", kind ? kind : "Object");
    JS_FreeCString(ctx, name);
    return "object";
}

static int nm_assignment_error(JSContext *ctx, JSValueConst receiver, JSAtom prop, int getter)
{
    char name[ATOM_GET_STR_BUF_SIZE], key[ATOM_GET_STR_BUF_SIZE + 9], label[384];
    const char *text = JS_AtomGetStr(ctx, name, sizeof(name), prop);
    if (!JS_AtomIsString(ctx, prop)) {
        snprintf(key, sizeof(key), "Symbol(%s)", text);
        text = key;
    }
    const char *type = nm_assignment_label(ctx, receiver, label, sizeof(label));
    if (getter)
        JS_ThrowTypeError(ctx, "Cannot set property %s of %s which has only a getter", text, label);
    else
        JS_ThrowTypeError(ctx, "Cannot assign to read only property '%s' of %s '%s'", text, type, label);
    return -1;
}

static int nm_read_only(JSContext *ctx, JSValueConst receiver, JSAtom prop, int flags)
{
    if ((flags & JS_PROP_THROW) || ((flags & JS_PROP_THROW_STRICT) && is_strict_mode(ctx)))
        return nm_assignment_error(ctx, receiver, prop, FALSE);
    return FALSE;
}

""" + field)
    # Strict deletion should identify the failing receiver without
    # consulting user-defined getters. Use the same descriptor-only
    # labels as assignment errors and the original borrowed receiver.
    # Preserve the engine's throw-vs-false behavior for Reflect.defineProperty
    # and use the original property key in Object.defineProperty errors.
    replace("""        not_configurable:
            return JS_ThrowTypeErrorOrFalse(ctx, flags, "property is not configurable");""",
            """        not_configurable: {
            char key[ATOM_GET_STR_BUF_SIZE];
            return JS_ThrowTypeErrorOrFalse(ctx, flags, "Cannot redefine property: %s",
                JS_AtomGetStr(ctx, key, sizeof(key), prop));
        }""")
    # All invalid URI encodings (including lone surrogates) are reported
    # by the same exception in Node, regardless of the decoder branch.
    replace("    JS_ThrowError(ctx, JS_URI_ERROR, fmt, ap);",
            '    JS_ThrowError(ctx, JS_URI_ERROR, "URI malformed", ap);')
    replace('        JS_ThrowTypeError(ctx, "could not delete property");', """
        char name[ATOM_GET_STR_BUF_SIZE], key[ATOM_GET_STR_BUF_SIZE + 9], label[384];
        const char *text = JS_AtomGetStr(ctx, name, sizeof(name), prop);
        if (!JS_AtomIsString(ctx, prop)) {
            snprintf(key, sizeof(key), "Symbol(%s)", text);
            text = key;
        }
        nm_assignment_label(ctx, obj, label, sizeof(label));
        JS_ThrowTypeError(ctx, "Cannot delete property '%s' of %s", text, label);""")
    replace("return JS_ThrowTypeErrorReadOnly(ctx, flags, prop);",
            "return nm_read_only(ctx, this_obj, prop, flags);")
    old = "return JS_ThrowTypeErrorReadOnly(ctx, flags, JS_ATOM_length);"
    if source.count(old) != 3:
        raise SystemExit("QuickJS array length handling changed")
    source = source.replace(old, "return nm_read_only(ctx, JS_MKPTR(JS_TAG_OBJECT, p), JS_ATOM_length, flags);")
    field = "                /* even on a primitive type we can have setters on the prototype */"
    replace(field, """                if (JS_IsString(this_obj)) {
                    uint32_t idx;
                    if (JS_AtomIsArrayIndex(ctx, &idx, prop) && idx < JS_VALUE_GET_STRING(this_obj)->len) {
                        JS_FreeValue(ctx, val);
                        return nm_read_only(ctx, this_obj, prop, flags);
                    }
                }
""" + field)
    replace("""                if (type == JS_THROW_VAR_RO)
                    JS_ThrowTypeErrorReadOnly(ctx, JS_PROP_THROW, atom);""",
            """                if (type == JS_THROW_VAR_RO)
                    JS_ThrowTypeError(ctx, "Assignment to constant variable.");""")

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
    replace(field, """void nm_qjs_clear_kept(JSRuntime *rt)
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
        nm_qjs_clear_kept(rt);
""" + field)
    field = "    JS_FreeValueRT(rt, rt->current_exception);"
    replace(field, """    nm_qjs_clear_kept(rt);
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
    replace(field, field + "\n    uint8_t nm_constructor, nm_toplevel;\n    JSValueConst nm_receiver;")
    replace("    sf->js_mode = 0;", """    sf->js_mode = 0;
    sf->nm_constructor = 0;
    sf->nm_receiver = JS_UNDEFINED;
    sf->nm_toplevel = 1;""")
    replace("    sf->js_mode = b->js_mode;", """    sf->js_mode = b->js_mode;
    sf->nm_constructor = (flags & JS_CALL_FLAG_CONSTRUCTOR) != 0;
    sf->nm_receiver = this_obj;
    sf->nm_toplevel = JS_IsUndefined(this_obj) || JS_IsNull(this_obj) ||
        JS_StrictEq(caller_ctx, this_obj, b->realm->global_obj);""")
    replace("    sf->js_mode = b->js_mode | JS_MODE_ASYNC;", """    sf->js_mode = b->js_mode | JS_MODE_ASYNC;
    sf->nm_constructor = 0;
    sf->nm_receiver = this_obj;
    sf->nm_toplevel = JS_IsUndefined(this_obj) || JS_IsNull(this_obj) ||
        JS_StrictEq(ctx, this_obj, b->realm->global_obj);""")
    # Error constructor frames are captured when the object is created. The
    # guest's prepareStackTrace hook may run only when .stack is first read.
    field = "    JSValue global_obj; /* global object */"
    replace(field, field + "\n    JSValue nm_error_ctor, nm_stack_renderer, nm_generated_metadata;\n    BOOL nm_reading_metadata, nm_capturing_error;\n    int nm_wrapper_width;")
    replace("    ctx->promise_ctor = JS_NULL;", """    ctx->promise_ctor = JS_NULL;
    ctx->nm_error_ctor = JS_UNDEFINED;
    ctx->nm_stack_renderer = JS_UNDEFINED;
    ctx->nm_generated_metadata = JS_UNDEFINED;""")
    replace("    JS_MarkValue(rt, ctx->global_obj, mark_func);", """    JS_MarkValue(rt, ctx->global_obj, mark_func);
    JS_MarkValue(rt, ctx->nm_error_ctor, mark_func);
    JS_MarkValue(rt, ctx->nm_stack_renderer, mark_func);
    JS_MarkValue(rt, ctx->nm_generated_metadata, mark_func);""")
    replace("    JS_FreeValue(ctx, ctx->global_obj);", """    JS_FreeValue(ctx, ctx->global_obj);
    JS_FreeValue(ctx, ctx->nm_error_ctor);
    JS_FreeValue(ctx, ctx->nm_stack_renderer);
    JS_FreeValue(ctx, ctx->nm_generated_metadata);""")
    # Keep the compiler's referrer unchanged. The display alias belongs to
    # the generated script, including functions returned from eval after
    # its caller has finished. Child definitions borrow only while parsing,
    # bytecode owns an atom and snapshots expose only a primitive string.
    field = "    JSAtom func_name; /* JS_ATOM_NULL if no name */"
    replace(field, field + "\n    struct JSFunctionDef *nm_generated_script;\n    JSAtom nm_source_url;")
    field = "    JSAtom func_name;\n    JSBytecodeVarDef *vardefs;"
    replace(field, "    JSAtom func_name, nm_source_url;\n    uint8_t nm_generated, nm_function_ctor;\n    int nm_wrapper_width;\n    JSBytecodeVarDef *vardefs;")
    field = """    JS_FreeValue(ctx, s);
    if (JS_IsException(obj))
        goto fail1;
    if (!JS_IsUndefined(new_target)) {"""
    replace(field, """    JS_FreeValue(ctx, s);
    if (JS_IsException(obj))
        goto fail1;
    if (js_class_has_bytecode(JS_GetClassID(obj)))
        JS_VALUE_GET_OBJ(obj)->u.func.function_bytecode->nm_function_ctor = TRUE;
    if (!JS_IsUndefined(new_target)) {""")
    field = "        fd->parent_scope_level = parent->scope_level;"
    replace(field, field + "\n        fd->nm_generated_script = parent->nm_generated_script;")
    field = "    fd->func_name = JS_DupAtom(ctx, JS_ATOM__eval_);"
    replace(field, field + """
    if (eval_type == JS_EVAL_TYPE_DIRECT || eval_type == JS_EVAL_TYPE_INDIRECT)
        fd->nm_generated_script = fd;""")
    field = "    /* create the function object and all the enclosed functions */"
    replace(field, """
    if (fd->nm_generated_script && !ctx->nm_reading_metadata &&
        !JS_IsUndefined(ctx->nm_generated_metadata) && strstr(input, "sourceURL=")) {
        JSValue text = JS_NewStringLen(ctx, input, input_len);
        if (JS_IsException(text)) goto fail;
        ctx->nm_reading_metadata = TRUE;
        JSValue alias = JS_Call(ctx, ctx->nm_generated_metadata, JS_UNDEFINED, 1, &text);
        ctx->nm_reading_metadata = FALSE;
        JS_FreeValue(ctx, text);
        if (JS_IsException(alias)) goto fail;
        if (JS_IsString(alias)) {
            fd->nm_source_url = JS_ValueToAtom(ctx, alias);
            JS_FreeValue(ctx, alias);
            if (fd->nm_source_url == JS_ATOM_NULL) goto fail;
        } else {
            JS_FreeValue(ctx, alias);
        }
    }
""" + field)
    field = "    b->func_name = fd->func_name;"
    replace(field, field + """
    b->nm_wrapper_width = ctx->nm_wrapper_width;
    if (fd->nm_generated_script) {
        b->nm_generated = TRUE;
        if (fd == fd->nm_generated_script) {
            b->nm_source_url = fd->nm_source_url;
            fd->nm_source_url = JS_ATOM_NULL;
        } else if (fd->nm_generated_script->nm_source_url != JS_ATOM_NULL) {
            b->nm_source_url = JS_DupAtom(ctx, fd->nm_generated_script->nm_source_url);
        }
    }""")
    field = "    JS_FreeAtom(ctx, fd->func_name);"
    replace(field, field + "\n    JS_FreeAtom(ctx, fd->nm_source_url);")
    field = "    JS_FreeAtomRT(rt, b->func_name);"
    replace(field, field + "\n    JS_FreeAtomRT(rt, b->nm_source_url);")
    definition = "static void build_backtrace(JSContext *ctx, JSValueConst error_obj,"
    replace(definition, """static int nm_capture_error(JSContext *ctx, JSValueConst obj, JSValueConst target,
                            const char *filename, int line, int column);

""" + definition)
    # The VM may already have a pending exception when it builds the
    # backtrace. Save the owned reference, including its uncatchable flag,
    # across allocation of the lazy accessors. This path never calls JS.
    field = """            return;
        }
    }
    for(sf = ctx->rt->current_stack_frame; sf != NULL; sf = sf->prev_frame) {"""
    replace(field, """            dbuf_free(&dbuf);
            return;
        }
    }
    if (!JS_IsUndefined(ctx->nm_stack_renderer) && !ctx->nm_capturing_error &&
        !ctx->rt->in_out_of_memory && JS_GetClassID(error_obj) == JS_CLASS_ERROR &&
        JS_VALUE_GET_OBJ(error_obj)->extensible &&
        !find_own_property1(JS_VALUE_GET_OBJ(error_obj), JS_ATOM_stack)) {
        JSRuntime *rt = ctx->rt;
        BOOL uncatchable = rt->current_exception_is_uncatchable;
        JSValue pending = JS_GetException(ctx);
        ctx->nm_capturing_error = TRUE;
        int captured = nm_capture_error(ctx, error_obj, JS_UNDEFINED, filename, line_num, col_num);
        JS_FreeValue(ctx, JS_GetException(ctx));
        ctx->nm_capturing_error = FALSE;
        rt->current_exception = pending;
        rt->current_exception_is_uncatchable = uncatchable;
        if (captured >= 0) {
            dbuf_free(&dbuf);
            return;
        }
    }
    for(sf = ctx->rt->current_stack_frame; sf != NULL; sf = sf->prev_frame) {""")
    replace("    build_backtrace(ctx, obj, NULL, 0, 0, JS_BACKTRACE_FLAG_SKIP_FIRST_LEVEL);",
            """    if (JS_IsUndefined(ctx->nm_stack_renderer)) {
        build_backtrace(ctx, obj, NULL, 0, 0, JS_BACKTRACE_FLAG_SKIP_FIRST_LEVEL);
    } else if (nm_capture_error(ctx, obj, new_target, NULL, 0, 0) < 0) {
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
            emit_source_pos(s, s->ctx->nm_vm_body ? nm_call_ptr : op_token_ptr);""")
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
    # The tail-call optimizer folds a return opcode into the call. Keep
    # the call's source coordinates instead of the return keyword's.
    field = """                /* detect and transform tail calls */
                int argc;
                argc = get_u16(bc_buf + pos + 1);
                if (code_match(&cc, pos_next, OP_return, -1)) {"""
    replace(field + "\n                    if (cc.line_num >= 0) line_num = cc.line_num;", field)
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
// Compile the wrapper with a first-line prefix. Restore the context before
// evaluating anything, so nested scripts keep their own source coordinates.
JSValue nm_qjs_compile_wrapper(JSContext *ctx, const char *source, size_t len,
                               const char *name, int width)
{
    int saved = ctx->nm_wrapper_width;
    ctx->nm_wrapper_width = width;
    JSValue script = JS_Eval(ctx, source, len, name,
                             JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY);
    ctx->nm_wrapper_width = saved;
    return JS_IsException(script) ? script : JS_EvalFunction(ctx, script);
}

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

// Look up a class/function label without calling getters, proxy traps or
// user conversions. Do not expose any of the original values to the guest.
static JSValue nm_receiver_type(JSContext *ctx, JSValueConst receiver)
{
    if (!JS_IsObject(receiver)) {
        const char *name = JS_IsNumber(receiver) ? "Number" :
            JS_IsString(receiver) ? "String" : JS_IsBool(receiver) ? "Boolean" :
            JS_IsSymbol(receiver) ? "Symbol" : JS_IsBigInt(ctx, receiver) ? "BigInt" : NULL;
        return name ? JS_NewString(ctx, name) : JS_NULL;
    }
    JSObject *obj = JS_VALUE_GET_OBJ(receiver);
    if (obj->class_id == JS_CLASS_PROXY) return JS_NewString(ctx, "Proxy");
    const char *name = NULL;
    if (JS_IsFunction(ctx, receiver)) name = get_prop_string(ctx, receiver, JS_ATOM_name);
    for (JSObject *p = obj->shape->proto; !name && p; p = p->shape->proto) {
        if (p->class_id == JS_CLASS_PROXY) break;
        JSProperty *pr;
        JSShapeProperty *desc = find_own_property(&pr, p, JS_ATOM_constructor);
        if (!desc) continue;
        if ((desc->flags & JS_PROP_TMASK) == JS_PROP_NORMAL && JS_IsFunction(ctx, pr->u.value))
            name = get_prop_string(ctx, pr->u.value, JS_ATOM_name);
        break;
    }
    JSValue label = JS_NewString(ctx, name && *name ? name : "Object");
    JS_FreeCString(ctx, name);
    return label;
}

static JSValue nm_receiver_method(JSContext *ctx, JSStackFrame *sf)
{
    if (!JS_IsObject(sf->nm_receiver)) return JS_NULL;
    JSObject *fn = JS_VALUE_GET_OBJ(sf->cur_func);
    JSFunctionBytecode *b = fn->u.func.function_bytecode;
    JSAtom candidate = JS_ATOM_NULL;
    BOOL ambiguous = FALSE;
    for (JSObject *p = JS_VALUE_GET_OBJ(sf->nm_receiver); p; p = p->shape->proto) {
        if (p->class_id == JS_CLASS_PROXY) break;
        if (b->func_name != JS_ATOM_NULL && JS_AtomIsString(ctx, b->func_name)) {
            JSProperty *direct;
            JSShapeProperty *desc = find_own_property(&direct, p, b->func_name);
            if (desc && (desc->flags & JS_PROP_TMASK) == JS_PROP_NORMAL &&
                JS_StrictEq(ctx, direct->u.value, sf->cur_func))
                return JS_AtomToString(ctx, b->func_name);
        }
        JSShapeProperty *props = get_shape_prop(p->shape);
        for (uint32_t i = 0; i < p->shape->prop_count; i++) {
            JSAtom key = props[i].atom;
            if (key == JS_ATOM_NULL || !JS_AtomIsString(ctx, key)) continue;
            JSProperty *pr = &p->prop[i];
            int kind = props[i].flags & JS_PROP_TMASK;
            if (kind == JS_PROP_NORMAL) {
                if (!JS_StrictEq(ctx, pr->u.value, sf->cur_func)) continue;
            } else if (kind == JS_PROP_GETSET) {
                if (pr->u.getset.getter != fn && pr->u.getset.setter != fn) continue;
            } else continue;
            if (key == b->func_name) return JS_AtomToString(ctx, key);
            if (candidate != JS_ATOM_NULL && candidate != key) ambiguous = TRUE;
            candidate = key;
        }
    }
    return ambiguous || candidate == JS_ATOM_NULL ? JS_NULL : JS_AtomToString(ctx, candidate);
}

static JSValue nm_collect_sites(JSContext *ctx, JSValueConst skip, uint32_t limit,
                                const char *filename, int line, int column)
{
    JSValue frames = JS_NewArray(ctx);
    if (JS_IsException(frames)) return frames;
    uint32_t index = 0;
    int found = JS_IsUndefined(skip);
    // Parser errors in a script have a location before any function can
    // run. A failed direct eval, in contrast, reports its active caller.
    if (filename && strcmp(filename, "<input>") && limit && line > 0) {
        JSValue frame = JS_NewObjectProto(ctx, JS_NULL);
        if (JS_IsException(frame)) goto fail;
        if (nm_site_field(ctx, frame, "functionName", JS_NewString(ctx, "")) < 0 ||
            nm_site_field(ctx, frame, "scriptName", JS_NewString(ctx, filename)) < 0 ||
            nm_site_field(ctx, frame, "lineNumber", JS_NewInt32(ctx, line)) < 0 ||
            nm_site_field(ctx, frame, "columnNumber", JS_NewInt32(ctx, column)) < 0 ||
            nm_site_field(ctx, frame, "firstLine", JS_NewInt32(ctx, 1)) < 0 ||
            nm_site_field(ctx, frame, "firstColumn", JS_NewInt32(ctx, 1)) < 0) {
            JS_FreeValue(ctx, frame);
            goto fail;
        }
        if (JS_DefinePropertyValueUint32(ctx, frames, index++, frame,
                                        JS_PROP_C_W_E | JS_PROP_THROW) < 0) goto fail;
    }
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
        if (b->nm_wrapper_width) {
            if (line == 1) column = max_int(1, column - b->nm_wrapper_width);
            if (first_line == 1) first_column = max_int(1, first_column - b->nm_wrapper_width);
        }
        // Only the first physical line uses the column offset. Use a
        // wider type for INT32_MAX offsets plus a non-zero source position.
        // A compileFunction body starts one physical line into its
        // parser wrapper. This applies to every nested closure too.
        int64_t display_line = (int64_t)line + b->nm_vm_line - b->nm_vm_body;
        int64_t display_column = (int64_t)column + (line == 1 + b->nm_vm_body ? b->nm_vm_column : 0);
        int64_t start_line = (int64_t)first_line + b->nm_vm_line - b->nm_vm_body;
        int64_t start_column = (int64_t)first_column + (first_line == 1 + b->nm_vm_body ? b->nm_vm_column : 0);
        JSValue frame = JS_NewObjectProto(ctx, JS_NULL);
        if (JS_IsException(frame)) goto fail;
        const char *name = get_prop_string(ctx, sf->cur_func, JS_ATOM_name);
        JSValue function_name = JS_NewString(ctx, b->nm_function_ctor ? "eval" : (name ? name : ""));
        JS_FreeCString(ctx, name);
        if (nm_site_field(ctx, frame, "functionName", function_name) < 0 ||
            (!sf->nm_toplevel && !sf->nm_constructor &&
             (nm_site_field(ctx, frame, "typeName", nm_receiver_type(ctx, sf->nm_receiver)) < 0 ||
              nm_site_field(ctx, frame, "methodName", nm_receiver_method(ctx, sf)) < 0)) ||
            nm_site_field(ctx, frame, "scriptName", JS_AtomToString(ctx, b->debug.filename)) < 0 ||
            nm_site_field(ctx, frame, "lineNumber", JS_NewInt64(ctx, display_line)) < 0 ||
            nm_site_field(ctx, frame, "columnNumber", JS_NewInt64(ctx, display_column)) < 0 ||
            nm_site_field(ctx, frame, "firstLine", JS_NewInt64(ctx, start_line)) < 0 ||
            nm_site_field(ctx, frame, "firstColumn", JS_NewInt64(ctx, start_column)) < 0 ||
            nm_site_field(ctx, frame, "constructorCall", JS_NewBool(ctx, sf->nm_constructor)) < 0 ||
            nm_site_field(ctx, frame, "topLevel", JS_NewBool(ctx, sf->nm_toplevel)) < 0 ||
            (b->nm_source_url != JS_ATOM_NULL &&
             nm_site_field(ctx, frame, "sourceURL", JS_AtomToString(ctx, b->nm_source_url)) < 0) ||
            nm_site_field(ctx, frame, "evalCall", JS_NewBool(ctx, b->nm_generated)) < 0) {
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

JSValue nm_qjs_call_sites(JSContext *ctx, JSValueConst skip, uint32_t limit)
{
    return nm_collect_sites(ctx, skip, limit, NULL, 0, 0);
}

void nm_qjs_stack_renderer(JSContext *ctx, JSValueConst ctor, JSValueConst renderer,
                           JSValueConst generated)
{
    JS_FreeValue(ctx, ctx->nm_error_ctor);
    JS_FreeValue(ctx, ctx->nm_stack_renderer);
    JS_FreeValue(ctx, ctx->nm_generated_metadata);
    ctx->nm_error_ctor = JS_DupValue(ctx, ctor);
    ctx->nm_stack_renderer = JS_DupValue(ctx, renderer);
    ctx->nm_generated_metadata = JS_DupValue(ctx, generated);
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

static int nm_capture_error(JSContext *ctx, JSValueConst obj, JSValueConst target,
                            const char *filename, int line, int column)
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
        JSValue frames = nm_collect_sites(ctx, target, limit, filename, line, column);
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
