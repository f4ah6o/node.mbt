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
                                 b && b->has_debug ? b->debug.filename : JS_ATOM_NULL, 0, 0 };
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
    # vm.compileFunction supplies a body, not a complete program. The
    # parser must consume that entire body in its single function before
    # any wrapper may run. Use token boundaries so comments, templates and
    # nested declarations require no second JavaScript lexer.
    adapt('    JSValue global_obj; /* global object */',
          '''    JSValue global_obj; /* global object */
    struct NMVMBody {
        const uint8_t *start, *end;
        BOOL complete;
    } *nm_vm_body;''')
    adapt('''    if (!fd->strip_source) {
        /* save the function source code */
        fd->source_len = s->buf_ptr - ptr;''',
          '''    if (unlikely(ctx->nm_vm_body && ptr == ctx->nm_vm_body->start)) {
        if (s->token.ptr != ctx->nm_vm_body->end) {
            js_parse_error(s, "Unexpected token '}'");
            goto fail;
        }
        ctx->nm_vm_body->complete = TRUE;
    }
    if (!fd->strip_source) {
        /* save the function source code */
        fd->source_len = s->buf_ptr - ptr;''')
    adapt('''JSValue nm_qjs_vm_execute(JSContext *ctx, JSValue code, int *line, int *column)
{
    JSFunctionBytecode *b = JS_VALUE_GET_PTR(code);''',
          '''JSValue nm_qjs_vm_compile(JSContext *ctx, const char *source, size_t length,
                          const char *name, int body_start)
{
    int flags = JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY;
    if (body_start < 0)
        return JS_Eval(ctx, source, length, name, flags);
    if (length < 2 || (size_t)body_start >= length - 2)
        return JS_ThrowSyntaxError(ctx, "Invalid function body");
    struct NMVMBody body = { (const uint8_t *)source + body_start,
                             (const uint8_t *)source + length - 2, FALSE };
    struct NMVMBody *saved = ctx->nm_vm_body;
    ctx->nm_vm_body = &body;
    JSValue result = JS_Eval(ctx, source, length, name, flags);
    ctx->nm_vm_body = saved;
    if (!JS_IsException(result) && !body.complete) {
        JS_FreeValue(ctx, result);
        return JS_ThrowSyntaxError(ctx, "Invalid function body");
    }
    return result;
}

JSValue nm_qjs_vm_instantiate(JSContext *ctx, JSValueConst code, JSValueConst extensions)
{
    if (JS_VALUE_GET_TAG(code) != JS_TAG_FUNCTION_BYTECODE)
        return JS_ThrowTypeError(ctx, "Expected compiled function");
    JSFunctionBytecode *b = JS_VALUE_GET_PTR(code);
    return JS_EvalFunctionInternal(b->realm, JS_DupValue(ctx, code), extensions, NULL, NULL);
}

JSValue nm_qjs_vm_execute(JSContext *ctx, JSValue code, int *line, int *column)
{
    JSFunctionBytecode *b = NULL;
    if (JS_VALUE_GET_TAG(code) == JS_TAG_FUNCTION_BYTECODE) {
        b = JS_VALUE_GET_PTR(code);
        ctx = b->realm;
    } else if (JS_VALUE_GET_TAG(code) != JS_TAG_MODULE) {
        JS_FreeValue(ctx, code);
        return JS_ThrowTypeError(ctx, "Expected compiled script or module");
    }''')
    # For a leading unresolved identifier the reported position is the
    # return/throw keyword. Once evaluation has emitted an operand, keep
    # the individual expression's coordinates. Positions belong to the
    # current function, so nested closures cannot inherit a pending site.
    adapt('    const uint8_t *last_opcode_source_ptr;',
          '''    const uint8_t *last_opcode_source_ptr;
    const uint8_t *nm_statement;
    int nm_statement_pos;''')
    for indent, last in [(16, 'emit_return(s, TRUE);'), (12, 'emit_op(s, OP_throw);')]:
        pad = ' ' * indent
        expr = 'if (js_parse_expr(s))\n' + pad + '    goto fail;'
        tail = pad + 'emit_source_pos(s, op_token_ptr);\n' + pad + last
        adapt(expr + '\n' + tail,
              f'''if (unlikely(ctx->nm_vm_body)) {{
{pad}    s->cur_func->nm_statement = op_token_ptr;
{pad}    s->cur_func->nm_statement_pos = s->cur_func->last_opcode_pos;
{pad}}}
{pad}{expr}
{pad}s->cur_func->nm_statement = NULL;
{tail}''')
    adapt('''            do_get_var:
                emit_source_pos(s, source_ptr);''',
          '''            do_get_var:
                if (unlikely(s->cur_func->nm_statement && s->cur_func->last_opcode_pos == s->cur_func->nm_statement_pos))
                    source_ptr = s->cur_func->nm_statement;
                emit_source_pos(s, source_ptr);''')


def adapt_vm_jobs(adapt):
    # A context with microtaskMode: 'afterEvaluate' owns its pending
    # promises. The runtime's event loop must never drain them. Local jobs
    # borrow the context; mark and release their values with the context
    # so an abandoned realm with pending jobs is still collectible.
    adapt('    struct list_head job_list; /* list of JSJobEntry.link */',
          '''    struct list_head job_list; /* list of JSJobEntry.link */
    int nm_vm_queues;''')
    adapt('    JSValue global_obj; /* global object */',
          '''    JSValue global_obj; /* global object */
    struct list_head nm_vm_jobs;
    BOOL nm_vm_isolated, nm_vm_draining;''')
    adapt('    list_add_tail(&ctx->link, &rt->context_list);',
          '''    init_list_head(&ctx->nm_vm_jobs);
    list_add_tail(&ctx->link, &rt->context_list);''')
    adapt('    e->realm = JS_DupContext(ctx);',
          '    e->realm = ctx->nm_vm_isolated ? ctx : JS_DupContext(ctx);')
    adapt('    list_add_tail(&e->link, &rt->job_list);',
          '    list_add_tail(&e->link, ctx->nm_vm_isolated ? &ctx->nm_vm_jobs : &rt->job_list);')
    adapt('    JS_MarkValue(rt, ctx->global_obj, mark_func);',
          '''    list_for_each(el, &ctx->nm_vm_jobs) {
        JSJobEntry *e = list_entry(el, JSJobEntry, link);
        JS_MarkValue(rt, e->nm_async_frame, mark_func);
        for (i = 0; i < e->argc; i++)
            JS_MarkValue(rt, e->argv[i], mark_func);
    }
    JS_MarkValue(rt, ctx->global_obj, mark_func);''')
    adapt('void JS_FreeContext(JSContext *ctx)\n{',
          '''static void nm_drop_vm_jobs(JSContext *ctx)
{
    JSRuntime *rt = ctx->rt;
    while (!list_empty(&ctx->nm_vm_jobs)) {
        JSJobEntry *e = list_entry(ctx->nm_vm_jobs.next, JSJobEntry, link);
        list_del(&e->link);
        for (int j = 0; j < e->argc; j++)
            JS_FreeValueRT(rt, e->argv[j]);
        JS_FreeValueRT(rt, e->nm_async_frame);
        js_free_rt(rt, e);
    }
}

void JS_FreeContext(JSContext *ctx)
{''')
    adapt('    js_free_modules(ctx, JS_FREE_MODULE_ALL);',
          '''    if (ctx->nm_vm_isolated) {
        rt->nm_vm_queues--;
        nm_drop_vm_jobs(ctx);
    }
    js_free_modules(ctx, JS_FREE_MODULE_ALL);''')

    # Share the same job implementation (including AsyncLocalStorage
    # save/restore) between global and private queues.
    adapt('''int JS_ExecutePendingJob(JSRuntime *rt, JSContext **pctx)
{''',
          '''static int nm_execute_next(JSRuntime *rt, JSContext **pctx, struct list_head *queue);

int JS_ExecutePendingJob(JSRuntime *rt, JSContext **pctx)
{
    if (list_empty(&rt->job_list))
        nm_qjs_clear_kept(rt);
    return nm_execute_next(rt, pctx, &rt->job_list);
}

static int nm_execute_next(JSRuntime *rt, JSContext **pctx, struct list_head *queue)
{''')
    adapt('''    if (list_empty(&rt->job_list))
        nm_qjs_clear_kept(rt);
    if (list_empty(&rt->job_list)) {''',
          '''    if (list_empty(queue)) {''')
    adapt('    e = list_entry(rt->job_list.next, JSJobEntry, link);',
          '    e = list_entry(queue->next, JSJobEntry, link);')
    adapt('''    JS_FreeContext(ctx);
    return ret;
}

static inline uint32_t atom_get_free''',
          '''    if (queue == &rt->job_list)
        JS_FreeContext(ctx);
    return ret;
}

static inline uint32_t atom_get_free''')

    # ECMAScript assigns a reaction to the realm of its handler, and
    # a thenable job to the realm of the then method. Calling a resolver
    # from a different realm must not move the continuation to the caller.
    marker = 'static JSValue promise_reaction_job(JSContext *ctx, int argc,'
    adapt(marker, '''static JSContext *nm_job_realm(JSContext *ctx, JSValueConst fn)
{
    if (likely(!ctx->rt->nm_vm_queues))
        return ctx;
    while (JS_IsObject(fn)) {
        JSObject *p = JS_VALUE_GET_OBJ(fn);
        switch (p->class_id) {
        case JS_CLASS_PROXY: {
            JSProxyData *s = p->u.opaque;
            if (!s || s->is_revoked) return ctx;
            fn = s->target;
            break;
        }
        case JS_CLASS_BOUND_FUNCTION:
            fn = p->u.bound_function->func_obj;
            break;
        case JS_CLASS_ASYNC_FUNCTION_RESOLVE:
        case JS_CLASS_ASYNC_FUNCTION_REJECT: {
            JSAsyncFunctionState *s = p->u.async_function_data;
            if (!s || s->is_completed) return ctx;
            fn = s->frame.cur_func;
            break;
        }
        default: {
            JSContext *realm = JS_GetFunctionRealm(ctx, fn);
            return (ctx->nm_vm_isolated || realm->nm_vm_isolated) ? realm : ctx;
        }
        }
    }
    return ctx;
}

''' + marker)
    for arg in ['value', 's->promise_result']:
        prefix = f'        args[4] = {arg};\n        nm_enqueue_job('
        adapt(prefix + 'ctx, promise_reaction_job, 5, args, FALSE, rd->nm_async_frame);',
              prefix + '''nm_job_realm(ctx, args[2]), promise_reaction_job,
                       5, args, FALSE, rd->nm_async_frame);''')
    adapt('JS_EnqueueJob(ctx, js_promise_resolve_thenable_job, 3, args);',
          'JS_EnqueueJob(nm_job_realm(ctx, then), js_promise_resolve_thenable_job, 3, args);')

    marker = 'JSValue nm_qjs_vm_execute(JSContext *ctx, JSValue code, int *line, int *column)'
    adapt(marker, '''void nm_qjs_vm_after_evaluate(JSContext *ctx)
{
    ctx->nm_vm_isolated = TRUE;
    ctx->rt->nm_vm_queues++;
}

''' + marker)
    adapt('''    JSValue result = JS_EvalFunction(ctx, code);
    ctx->nm_vm_position = saved;''',
          '''    JSValue result = JS_EvalFunction(ctx, code);
    ctx->nm_vm_position = saved;
    if (!JS_IsException(result) && ctx->nm_vm_isolated && !ctx->nm_vm_draining) {
        ctx->nm_vm_draining = TRUE;
        while (!list_empty(&ctx->nm_vm_jobs)) {
            if (js_poll_interrupts(ctx) || nm_execute_next(ctx->rt, NULL, &ctx->nm_vm_jobs) < 0) {
                JS_FreeValue(ctx, result);
                result = JS_EXCEPTION;
                break;
            }
        }
        ctx->nm_vm_draining = FALSE;
    }
    if (ctx->nm_vm_isolated && JS_IsException(result) && ctx->rt->current_exception_is_uncatchable)
        nm_drop_vm_jobs(ctx);''')

    # An engine interruption (deadline or worker termination) belongs
    # to the VM call. Converting it into a rejected promise would lose the
    # exception and allow remaining reactions to run on the next entry.
    adapt('''    is_reject = JS_IsException(res);
    if (is_reject)
        res = JS_GetException(ctx);
    func = argv[is_reject];''',
          '''    is_reject = JS_IsException(res);
    if (is_reject && ctx->nm_vm_isolated && ctx->rt->current_exception_is_uncatchable)
        return JS_EXCEPTION;
    if (is_reject)
        res = JS_GetException(ctx);
    func = argv[is_reject];''')
    adapt('''    res = JS_Call(ctx, then, thenable, 2, (JSValueConst *)args);
    if (JS_IsException(res)) {''',
          '''    res = JS_Call(ctx, then, thenable, 2, (JSValueConst *)args);
    if (JS_IsException(res) &&
        !(ctx->nm_vm_isolated && ctx->rt->current_exception_is_uncatchable)) {''')
    adapt('''        fail:
            error = JS_GetException(ctx);
            ret2 = JS_Call(ctx, s->resolving_funcs[1], JS_UNDEFINED,''',
          '''        fail:
            if (ctx->nm_vm_isolated && ctx->rt->current_exception_is_uncatchable)
                return;
            error = JS_GetException(ctx);
            ret2 = JS_Call(ctx, s->resolving_funcs[1], JS_UNDEFINED,''')
    adapt('''    js_async_function_resume(ctx, s);
    return JS_UNDEFINED;''',
          '''    js_async_function_resume(ctx, s);
    if (ctx->nm_vm_isolated && ctx->rt->current_exception_is_uncatchable)
        return JS_EXCEPTION;
    return JS_UNDEFINED;''')
    adapt('''    async_func_free(ctx->rt, s);

    return promise;''',
          '''    async_func_free(ctx->rt, s);
    if (ctx->nm_vm_isolated && ctx->rt->current_exception_is_uncatchable) {
        JS_FreeValue(ctx, promise);
        return JS_EXCEPTION;
    }
    return promise;''')
