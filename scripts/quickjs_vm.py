"""Keep the ordinary engine fast paths intact outside contextified realms."""


def adapt_vm(adapt):
    # QuickJS normally caches global object properties as direct JSVarRefs.
    # A contextified property can instead be changed by the caller, by another
    # script, or while a saved callback is running. Use the engine's existing
    # unresolved-variable path for those references. Lexicals still have their
    # own ordinary var-ref table and can shadow earlier unresolved names.
    adapt('    JSValue global_obj; /* global object */',
          '''    JSValue global_obj; /* global object */
    /* Borrowed from a contextified global. See native/vm_global.c. */
    struct JSObject *nm_vm_intrinsics, *nm_vm_bindings;
    JSValue (*nm_vm_lookup)(JSContext *, JSValueConst, JSAtom, JSValueConst, int);''')
    adapt('/* XXX: could support exotic global object. */',
          '''void nm_qjs_vm_install_global(JSContext *ctx, JSValue global, JSValueConst bindings,
                              JSValue (*lookup)(JSContext *, JSValueConst, JSAtom, JSValueConst, int))
{
    /* The exotic object retains both the old global and the bindings. */
    ctx->nm_vm_intrinsics = JS_VALUE_GET_OBJ(ctx->global_obj);
    ctx->nm_vm_bindings = JS_VALUE_GET_OBJ(bindings);
    ctx->nm_vm_lookup = lookup;
    JSValue previous = ctx->global_obj;
    JS_FreeValue(ctx, previous);
    ctx->global_obj = global;
}

int nm_qjs_vm_should_throw(JSContext *ctx, int flags)
{
    return (flags & JS_PROP_THROW) ||
        ((flags & JS_PROP_THROW_STRICT) && is_strict_mode(ctx));
}

''')
    adapt('''    p = JS_VALUE_GET_OBJ(ctx->global_obj);
    prs = find_own_property1(p, prop);''',
          '''    p = ctx->nm_vm_intrinsics ? ctx->nm_vm_intrinsics : JS_VALUE_GET_OBJ(ctx->global_obj);
    prs = find_own_property1(p, prop);''')
    adapt('    JSObject *p = JS_VALUE_GET_OBJ(p1->u.global_object.uninitialized_vars);',
          '''    JSObject *p = (ctx->nm_vm_bindings && p1 == JS_VALUE_GET_OBJ(ctx->global_obj))
        ? ctx->nm_vm_bindings : JS_VALUE_GET_OBJ(p1->u.global_object.uninitialized_vars);''')
    adapt('''    p1 = JS_VALUE_GET_OBJ(p->u.global_object.uninitialized_vars);
    prs = find_own_property(&pr, p1, atom);''',
          '''    p1 = (ctx->nm_vm_bindings && p == JS_VALUE_GET_OBJ(ctx->global_obj))
        ? ctx->nm_vm_bindings : JS_VALUE_GET_OBJ(p->u.global_object.uninitialized_vars);
    prs = find_own_property(&pr, p1, atom);''')
    # A var declaration creates an inner property even before its first
    # assignment. Initializing the binding goes through the exotic setter.
    adapt('''    } else {
        p = JS_VALUE_GET_OBJ(ctx->global_obj);
        flags = JS_PROP_ENUMERABLE | JS_PROP_WRITABLE;''',
          '''    } else {
        p = JS_VALUE_GET_OBJ(ctx->global_obj);
        if (unlikely(ctx->nm_vm_intrinsics)) {
            JSObject *inner = ctx->nm_vm_intrinsics;
            if (!find_own_property1(inner, cv->var_name)) {
                flags = JS_PROP_ENUMERABLE | JS_PROP_WRITABLE;
                if (is_direct_or_indirect_eval)
                    flags |= JS_PROP_CONFIGURABLE;
                if (JS_DefinePropertyValue(ctx, JS_MKPTR(JS_TAG_OBJECT, inner),
                                           cv->var_name, JS_UNDEFINED, flags) < 0)
                    return NULL;
            }
            return js_global_object_get_uninitialized_var(ctx, p, cv->var_name);
        }
        flags = JS_PROP_ENUMERABLE | JS_PROP_WRITABLE;''')
    # Exotic get_property lacks the throw_ref_error flag. Dispatch a
    # bare identifier lookup with this flag so it can distinguish a
    # missing name from an inherited property whose value is undefined.
    adapt('''                        retval = em->get_property(ctx, obj1, prop, this_obj);''',
          '''                        if (unlikely(throw_ref_error && ctx->nm_vm_lookup &&
                                     p == JS_VALUE_GET_OBJ(ctx->global_obj)))
                            retval = ctx->nm_vm_lookup(ctx, obj1, prop, this_obj, 1);
                        else
                            retval = em->get_property(ctx, obj1, prop, this_obj);''')
    # Check both the real global's restrictions and an own descriptor
    # supplied by the sandbox. Never evaluate its getter for this check.
    adapt('''    prs = find_own_property1(p, prop);
    /* XXX: should handle JS_PROP_AUTOINIT */''',
          '''    prs = find_own_property1(p, prop);
    if (unlikely(ctx->nm_vm_intrinsics && flags)) {
        JSPropertyDescriptor desc;
        int found = JS_GetOwnProperty(ctx, &desc, ctx->global_obj, prop);
        if (found < 0)
            return -1;
        if (found) {
            int attributes = desc.flags;
            JS_FreeValue(ctx, desc.getter);
            JS_FreeValue(ctx, desc.setter);
            JS_FreeValue(ctx, desc.value);
            if (!(attributes & JS_PROP_CONFIGURABLE) &&
                ((flags & DEFINE_GLOBAL_LEX_VAR) ||
                 (attributes & JS_PROP_GETSET) ||
                 (attributes & (JS_PROP_WRITABLE | JS_PROP_ENUMERABLE)) !=
                 (JS_PROP_WRITABLE | JS_PROP_ENUMERABLE)))
                goto fail_redeclaration;
        }
    }
    /* XXX: should handle JS_PROP_AUTOINIT */''')
    adapt('''    fail_redeclaration:
        JS_ThrowSyntaxErrorVarRedeclaration(ctx, prop);''',
          '''    fail_redeclaration:
        if (ctx->nm_vm_intrinsics)
            JS_ThrowSyntaxErrorAtom(ctx, "Identifier '%s' has already been declared", prop);
        else
            JS_ThrowSyntaxErrorVarRedeclaration(ctx, prop);''')
    # Hoisted functions normally write a direct reference, even when a
    # declaration is followed by no expression that reads it. Contextified
    # scripts require the global property setter at initialization too.
    adapt('''            if (!has_var_obj) {
                dbuf_putc(bc, OP_put_var_ref);''',
          '''            if (!has_var_obj) {
                JSClosureVar *binding = &s->closure_var[idx];
                dbuf_putc(bc, s->ctx->nm_vm_intrinsics &&
                           binding->closure_type == JS_CLOSURE_GLOBAL_DECL &&
                           !binding->is_lexical ? OP_put_var_init : OP_put_var_ref);''')
    # Strict identifier assignment has a different diagnostic from an
    # explicit property assignment, e.g. x=1 and this.x=1.
    adapt('''                        ret = JS_SetPropertyInternal(ctx, ctx->global_obj, cv->var_name, sp[-1],
                                                     ctx->global_obj, JS_PROP_THROW_STRICT);''',
          '''                        ret = JS_SetPropertyInternal(ctx, ctx->global_obj, cv->var_name, sp[-1],
                                                     ctx->global_obj,
                                                     ctx->nm_vm_intrinsics ? 0 : JS_PROP_THROW_STRICT);
                        if (unlikely(!ret && ctx->nm_vm_intrinsics))
                            ret = nm_read_only(ctx, ctx->global_obj, cv->var_name, JS_PROP_THROW_STRICT);''')
    # Preserve the explicit throw statement's coordinates separately from
    # the Error construction site. No stack getter is used during unwinding.
    adapt('    JSValue global_obj; /* global object */',
          '''    JSValue global_obj; /* global object */
    struct NMVMPosition {
        JSValue thrown;
        JSAtom filename;
        int line, column;
    } *nm_vm_position;''')
    adapt('''        CASE(OP_throw):
            JS_Throw(ctx, *--sp);''',
          '''        CASE(OP_throw):
            if (unlikely(ctx->nm_vm_position && b->has_debug &&
                         ctx->nm_vm_position->filename == b->debug.filename)) {
                struct NMVMPosition *site = ctx->nm_vm_position;
                JS_FreeValue(ctx, site->thrown);
                site->thrown = JS_DupValue(ctx, sp[-1]);
                site->line = find_line_num(ctx, b, pc - b->byte_code_buf - 1, &site->column);
            }
            JS_Throw(ctx, *--sp);''')
    adapt('JSValue JS_EvalFunction(JSContext *ctx, JSValue fun_obj)\n{',
          '''JSValue nm_qjs_vm_execute(JSContext *ctx, JSValue code, int *line, int *column)
{
    JSFunctionBytecode *b = JS_VALUE_GET_PTR(code);
    struct NMVMPosition site = { JS_UNDEFINED,
                                 b->has_debug ? b->debug.filename : JS_ATOM_NULL, 0, 0 };
    struct NMVMPosition *saved = ctx->nm_vm_position;
    ctx->nm_vm_position = &site;
    JSValue result = JS_EvalFunction(ctx, code);
    ctx->nm_vm_position = saved;
    if (JS_IsException(result) && JS_IsObject(site.thrown) &&
        JS_StrictEq(ctx, site.thrown, ctx->rt->current_exception)) {
        *line = site.line;
        *column = site.column;
    }
    JS_FreeValue(ctx, site.thrown);
    return result;
}

JSValue JS_EvalFunction(JSContext *ctx, JSValue fun_obj)
{''')
