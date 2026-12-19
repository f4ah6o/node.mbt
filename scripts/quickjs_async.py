"""Carry an opaque async context through the pinned QuickJS job queue.

An await does not call the public Promise.prototype.then. The context belongs
to the *registration* of each reaction, not to the subsequently resolving
thread, timer or native completion. Retain values with the same GC ownership
as the neighboring QuickJS runtime, reaction and job fields.
"""

from quickjs_dispose import adapt_dispose


def adapt_async(source: str) -> str:
    source = adapt_dispose(source)

    def replace(before, after, count=1):
        nonlocal source
        if source.count(before) != count:
            raise SystemExit("QuickJS async context layout changed: " + before[:70])
        source = source.replace(before, after)

    # A vm.Context is a separate realm on the same job queue. Keep the
    # active frame on the owning runtime (one per worker), like its current
    # exception. These strong roots are released before the shutdown GC.
    marker = "    JSValue current_exception;"
    replace(marker, marker + """
    JSValue nm_async_frame, nm_async_observer;
    BOOL nm_observing, nm_tracking;""")
    marker = "    memset(rt, 0, sizeof(*rt));"
    replace(marker, marker + """
    rt->nm_async_frame = JS_UNDEFINED;
    rt->nm_async_observer = JS_UNDEFINED;""")
    marker = "    JS_FreeValueRT(rt, rt->current_exception);"
    replace(marker, marker + """
    JSValue frame = rt->nm_async_frame, observer = rt->nm_async_observer;
    rt->nm_async_frame = rt->nm_async_observer = JS_UNDEFINED;
    JS_FreeValueRT(rt, frame);
    JS_FreeValueRT(rt, observer);""")

    replace("    JSJobFunc *job_func;\n    int argc;",
            "    JSJobFunc *job_func;\n    JSValue nm_async_frame;\n    int argc;")
    signature = """static int JS_EnqueueJob2(JSContext *ctx, JSJobFunc *job_func,
                          int argc, JSValueConst *argv, BOOL no_exception)"""
    replace(signature, """static int nm_enqueue_job(JSContext *ctx, JSJobFunc *job_func,
                          int argc, JSValueConst *argv, BOOL no_exception,
                          JSValueConst nm_frame)""")
    replace("    e->job_func = job_func;",
            "    e->job_func = job_func;\n    e->nm_async_frame = JS_DupValue(ctx, nm_frame);")
    marker = "/* return 0 if OK, < 0 if exception */\nint JS_EnqueueJob("
    replace(marker, signature + """
{
    return nm_enqueue_job(ctx, job_func, argc, argv, no_exception, ctx->rt->nm_async_frame);
}

""" + marker)
    replace("        JS_FreeContext(e->realm);",
            "        JS_FreeValueRT(rt, e->nm_async_frame);\n        JS_FreeContext(e->realm);")
    # Move the job's reference into the runtime, preserving the previous
    # reference locally. The callback itself may replace its frame (enterWith).
    replace("    res = e->job_func(ctx, e->argc, (JSValueConst *)e->argv);",
            """    JSValue nm_previous = ctx->rt->nm_async_frame;
    ctx->rt->nm_async_frame = e->nm_async_frame;
    res = e->job_func(ctx, e->argc, (JSValueConst *)e->argv);
    JSValue nm_completed = ctx->rt->nm_async_frame;
    ctx->rt->nm_async_frame = nm_previous;
    JS_FreeValue(ctx, nm_completed);""")

    replace("    JSValue handler;\n} JSPromiseReactionData;",
            "    JSValue handler;\n    JSValue nm_async_frame;\n} JSPromiseReactionData;")
    replace("    JS_FreeValueRT(rt, rd->handler);",
            "    JS_FreeValueRT(rt, rd->handler);\n    JS_FreeValueRT(rt, rd->nm_async_frame);")
    replace("            JS_MarkValue(rt, rd->handler, mark_func);",
            "            JS_MarkValue(rt, rd->handler, mark_func);\n"
            "            JS_MarkValue(rt, rd->nm_async_frame, mark_func);")
    replace("        rd->handler = JS_DupValue(ctx, handler);",
            "        rd->handler = JS_DupValue(ctx, handler);\n"
            "        rd->nm_async_frame = JS_UNDEFINED;")
    replace("JS_EnqueueJob(ctx, promise_reaction_job, 5, args);",
            "nm_enqueue_job(ctx, promise_reaction_job, 5, args, FALSE, rd->nm_async_frame);", 2)

    add_promise_hooks(replace)
    add_async_iterator_close(replace)
    return source + """
void nm_qjs_async_observer(JSContext *ctx, JSValueConst observer, int enabled)
{
    JSValue previous = ctx->rt->nm_async_observer;
    ctx->rt->nm_async_observer = JS_DupValue(ctx, observer);
    JS_FreeValue(ctx, previous);
    ctx->rt->nm_tracking = enabled;
}

JSValue nm_qjs_async_frame(JSContext *ctx, JSValueConst frame, int replace)
{
    if (!replace)
        return JS_DupValue(ctx, ctx->rt->nm_async_frame);
    JSValue previous = ctx->rt->nm_async_frame;
    ctx->rt->nm_async_frame = JS_DupValue(ctx, frame);
    return previous;
}
"""


def add_promise_hooks(replace):
    # Async functions called from a different realm create their outer
    # promise in the function realm. This also keeps domain metadata out of
    # vm.Context promises even when the caller lives in the main context.
    marker = "    promise = JS_NewPromiseCapability(ctx, s->resolving_funcs);"
    replace(marker, """    JSContext *realm = JS_GetFunctionRealm(ctx, func_obj);
    if (!realm) {
        async_func_free(ctx->rt, s);
        return JS_EXCEPTION;
    }
    promise = JS_NewPromiseCapability(realm, s->resolving_funcs);""")
    # Initialization must precede executor invocation. Pass the parent only
    # to the private capability executor of .then(), so a subclass constructor
    # creating additional promises cannot accidentally inherit that parent.
    marker = "static JSValue promise_reaction_job(JSContext *ctx, int argc,"
    replace(marker, OBSERVER + marker)
    replace("""static JSValue js_promise_executor_new(JSContext *ctx)
{
    JSValueConst func_data[2];""", """static JSValue js_promise_executor_new(JSContext *ctx, JSValueConst parent)
{
    JSValueConst func_data[3];
    func_data[2] = parent;""")
    replace("""    return JS_NewCFunctionData(ctx, js_promise_executor, 2,
                               0, 2, func_data);""",
            """    return JS_NewCFunctionData(ctx, js_promise_executor, 2,
                               0, JS_IsUndefined(parent) ? 2 : 3, func_data);""")
    cap = """static JSValue js_new_promise_capability(JSContext *ctx,
                                         JSValue *resolving_funcs,
                                         JSValueConst ctor)"""
    replace(cap + "\n{", """static JSValue nm_promise_capability(JSContext *ctx, JSValue *resolving_funcs,
                                     JSValueConst ctor, JSValueConst parent)
{""")
    replace("    executor = js_promise_executor_new(ctx);",
            "    executor = js_promise_executor_new(ctx, parent);")
    marker = "JSValue JS_NewPromiseCapability(JSContext *ctx, JSValue *resolving_funcs)"
    replace(marker, cap + """
{
    return nm_promise_capability(ctx, resolving_funcs, ctor, JS_UNDEFINED);
}

""" + marker)
    replace("    result_promise = js_new_promise_capability(ctx, resolving_funcs, ctor);",
            """    result_promise = nm_promise_capability(ctx, resolving_funcs, ctor,
        (ctx->rt->nm_tracking && !ctx->rt->nm_observing) ? this_val : JS_UNDEFINED);""")
    marker = "    ret = JS_Call(ctx, executor, JS_UNDEFINED, 2, (JSValueConst *)args);"
    replace(marker, """    if (ctx->rt->nm_tracking && !ctx->rt->nm_observing) {
        JSCFunctionDataRecord *cap = JS_GetOpaque(executor, JS_CLASS_C_FUNCTION_DATA);
        JSValueConst parent = JS_UNDEFINED;
        if (cap && cap->func == js_promise_executor && cap->data_len == 3)
            parent = cap->data[2];
        JS_FreeValue(ctx, nm_promise_event(ctx, NM_INIT, obj, parent));
    }
""" + marker)
    marker = "    set_value(ctx, &s->promise_result, JS_DupValue(ctx, value));"
    replace(marker, """    if (ctx->rt->nm_tracking)
        JS_FreeValue(ctx, nm_promise_event(ctx, NM_RESOLVE, promise, JS_UNDEFINED));
""" + marker)

    # QuickJS normally avoids allocating an intermediate result promise for
    # await. When hooks are active, its identity is observable. Allocate the
    # usual capability and let the existing reaction job resolve it.
    perform = """static __exception int perform_promise_then(JSContext *ctx,
                                            JSValueConst promise,
                                            JSValueConst *resolve_reject,
                                            JSValueConst *cap_resolving_funcs)"""
    replace(perform + "\n{", perform.replace("perform_promise_then", "nm_perform_then") + "\n{")
    marker = """static JSValue js_promise_then(JSContext *ctx, JSValueConst this_val,
                               int argc, JSValueConst *argv)
{"""
    replace(marker, perform + """
{
    if (ctx->rt->nm_tracking && !ctx->rt->nm_observing && JS_IsUndefined(cap_resolving_funcs[0])) {
        JSValue funcs[2];
        JSValue result = nm_promise_capability(ctx, funcs, JS_UNDEFINED, promise);
        if (JS_IsException(result)) return -1;
        int status = nm_perform_then(ctx, promise, resolve_reject, (JSValueConst *)funcs);
        JS_FreeValue(ctx, funcs[0]);
        JS_FreeValue(ctx, funcs[1]);
        JS_FreeValue(ctx, result);
        return status;
    }
    return nm_perform_then(ctx, promise, resolve_reject, cap_resolving_funcs);
}

""" + marker)
    marker = "        rd_array[i] = rd;\n    }"
    replace(marker, marker + """
    JSPromiseFunctionData *child = JS_GetOpaque(cap_resolving_funcs[0],
                                                JS_CLASS_PROMISE_RESOLVE_FUNCTION);
    JSValue frame = nm_promise_event(ctx, NM_CAPTURE,
                                    child ? child->promise : JS_UNDEFINED, promise);
    if (JS_IsUndefined(frame))
        frame = JS_DupValue(ctx, ctx->rt->nm_async_frame);
    rd_array[0]->nm_async_frame = frame;
    rd_array[1]->nm_async_frame = JS_DupValue(ctx, frame);""")
    marker = "    assert(argc == 5);\n    handler = argv[2];"
    replace(marker, """    JSPromiseFunctionData *child = JS_GetOpaque(argv[0],
                                                  JS_CLASS_PROMISE_RESOLVE_FUNCTION);
    JSValueConst resource = child ? child->promise : JS_UNDEFINED;
    if (ctx->rt->nm_tracking)
        JS_FreeValue(ctx, nm_promise_event(ctx, NM_BEFORE, resource, JS_UNDEFINED));
""" + marker)
    marker = "    JS_FreeValue(ctx, res);\n\n    return res2;"
    replace(marker, """    JS_FreeValue(ctx, res);
    if (ctx->rt->nm_tracking && !JS_IsException(res2))
        JS_FreeValue(ctx, nm_promise_event(ctx, NM_AFTER, resource, JS_UNDEFINED));
    return res2;""")

    # Thenables are assimilated by their own job, whose resource is the
    # promise being resolved rather than a new .then() result.
    marker = "    res = JS_Call(ctx, then, thenable, 2, (JSValueConst *)args);"
    replace(marker, """    if (ctx->rt->nm_tracking)
        JS_FreeValue(ctx, nm_promise_event(ctx, NM_BEFORE, promise, JS_UNDEFINED));
""" + marker)
    marker = """    return res;
}

static void js_promise_resolve_function_free_resolved"""
    replace(marker, """    if (ctx->rt->nm_tracking && !JS_IsException(res))
        JS_FreeValue(ctx, nm_promise_event(ctx, NM_AFTER, promise, JS_UNDEFINED));
""" + marker)

    # Promise.resolve wrapping a non-promise operand of await has the async
    # function's outer promise as its trigger. No additional promise is
    # allocated when the operand is already an intrinsic promise.
    signature = """static JSValue js_promise_resolve(JSContext *ctx, JSValueConst this_val,
                                  int argc, JSValueConst *argv, int magic)"""
    replace(signature + ";", signature + """;
static JSValue nm_resolve(JSContext *ctx, JSValueConst this_val, int argc,
                          JSValueConst *argv, int magic, JSValueConst resolver);""")
    replace(signature + "\n{", signature + """
{
    return nm_resolve(ctx, this_val, argc, argv, magic, JS_UNDEFINED);
}

static JSValue nm_resolve(JSContext *ctx, JSValueConst this_val, int argc,
                          JSValueConst *argv, int magic, JSValueConst resolver)
{""")
    replace("""    result_promise = js_new_promise_capability(ctx, resolving_funcs, this_val);
    if (JS_IsException(result_promise))
        return result_promise;
    ret = JS_Call(ctx, resolving_funcs[is_reject], JS_UNDEFINED, 1, argv);""",
            """    JSPromiseFunctionData *outer = JS_GetOpaque(resolver, JS_CLASS_PROMISE_RESOLVE_FUNCTION);
    result_promise = nm_promise_capability(ctx, resolving_funcs, this_val,
        ctx->rt->nm_tracking && outer ? outer->promise : JS_UNDEFINED);
    if (JS_IsException(result_promise))
        return result_promise;
    ret = JS_Call(ctx, resolving_funcs[is_reject], JS_UNDEFINED, 1, argv);""")
    replace("""        promise = js_promise_resolve(ctx, ctx->promise_ctor,
                                     1, (JSValueConst *)&value, 0);
        JS_FreeValue(ctx, value);
        if (JS_IsException(promise))
            goto fail;
        if (js_async_function_resolve_create""",
            """        promise = nm_resolve(ctx, ctx->promise_ctor, 1,
                             (JSValueConst *)&value, 0, s->resolving_funcs[0]);
        JS_FreeValue(ctx, value);
        if (JS_IsException(promise))
            goto fail;
        if (js_async_function_resolve_create""")


OBSERVER = """
static JSCFunctionData js_promise_executor;
enum { NM_INIT, NM_RESOLVE, NM_CAPTURE, NM_BEFORE, NM_AFTER };

static JSValue nm_hook_error(JSContext *ctx, int argc, JSValueConst *argv)
{
    return JS_Throw(ctx, JS_DupValue(ctx, argv[0]));
}

static JSValue nm_promise_event(JSContext *ctx, int event,
                                JSValueConst resource, JSValueConst parent)
{
    if (ctx->rt->nm_observing || JS_IsUndefined(ctx->rt->nm_async_observer) ||
        JS_HasException(ctx))
        return JS_UNDEFINED;
    JSValueConst args[] = { JS_NewInt32(ctx, event), resource, parent };
    JSValue observer = JS_DupValue(ctx, ctx->rt->nm_async_observer);
    ctx->rt->nm_observing = TRUE;
    JSValue result = JS_Call(ctx, observer, JS_UNDEFINED, 3, args);
    ctx->rt->nm_observing = FALSE;
    JS_FreeValue(ctx, observer);
    if (JS_IsException(result)) {
        /* The callback is an observer. Report a failure as a job, without
           turning the guest's fulfillment into an unrelated rejection. */
        JSValue error = JS_GetException(ctx);
        JS_EnqueueJob(ctx, nm_hook_error, 1, (JSValueConst *)&error);
        JS_FreeValue(ctx, error);
        return JS_UNDEFINED;
    }
    return result;
}

"""


def add_async_iterator_close(replace):
    """Compile AsyncIteratorClose in the VM so break, return and throw can await.

    The regular QuickJS iterator-close opcode is synchronous. Put an ordinary
    catch record around binding and body evaluation only. next() errors and
    normal exhaustion do not invoke return(). The stack verifier can then
    use its existing catch/leave rules even across labelled jumps.
    """
    replace("    uint8_t has_iterator : 1;", """    uint8_t has_iterator : 1;
    uint8_t nm_async_iterator : 1;""")
    replace("    be->has_iterator = FALSE;", """    be->has_iterator = FALSE;
    be->nm_async_iterator = FALSE;""")
    marker = "static __exception int emit_break(JSParseState *s, JSAtom name, int is_cont)\n{"
    replace(marker, """/* Pop one iterator. GetMethod(return) may be absent. */
static void nm_await_iterator_return(JSParseState *s)
{
    int absent, done;
    emit_op(s, OP_get_field2);
    emit_atom(s, JS_ATOM_return);
    emit_op(s, OP_dup);
    emit_op(s, OP_is_undefined_or_null);
    absent = emit_goto(s, OP_if_true, -1);
    emit_op(s, OP_call_method);
    emit_u16(s, 0);
    emit_op(s, OP_await);
    emit_op(s, OP_iterator_check_object);
    done = emit_goto(s, OP_goto, -1);
    emit_label(s, absent);
    emit_op(s, OP_drop);
    emit_label(s, done);
    emit_op(s, OP_drop);
}

static void nm_close_async_loop(JSParseState *s)
{
    emit_op(s, OP_drop); /* body catch */
    emit_op(s, OP_drop); /* next */
    nm_await_iterator_return(s);
}

""" + marker)
    replace("""        if (top->has_iterator) {
            emit_op(s, OP_iterator_close);
            i += 3;""", """        if (top->has_iterator) {
            if (top->nm_async_iterator)
                nm_close_async_loop(s);
            else
                emit_op(s, OP_iterator_close);
            i += 3;""")
    replace("""            if (top->has_iterator) {
                if (s->cur_func->func_kind == JS_FUNC_ASYNC_GENERATOR) {
                    int label_next, label_next2;
                    emit_op(s, OP_nip); /* next */
                    emit_op(s, OP_swap);
                    emit_op(s, OP_get_field2);
                    emit_atom(s, JS_ATOM_return);
                    /* stack: iter_obj return_func */
                    emit_op(s, OP_dup);
                    emit_op(s, OP_is_undefined_or_null);
                    label_next = emit_goto(s, OP_if_true, -1);
                    emit_op(s, OP_call_method);
                    emit_u16(s, 0);
                    emit_op(s, OP_iterator_check_object);
                    emit_op(s, OP_await);
                    label_next2 = emit_goto(s, OP_goto, -1);
                    emit_label(s, label_next);
                    emit_op(s, OP_drop);
                    emit_label(s, label_next2);
                    emit_op(s, OP_drop);
                } else {""", """            if (top->has_iterator) {
                if (top->nm_async_iterator) {
                    emit_op(s, OP_nip); /* next */
                    emit_op(s, OP_swap);
                    nm_await_iterator_return(s);
                } else {""")
    replace("    int label_next, label_expr, label_cont, label_body, label_break;",
            """    int label_next, label_expr, label_cont, label_body, label_break;
    int nm_enter = -1, nm_error = -1, nm_slot = -1;""")
    replace("""        if (is_async)
            emit_op(s, OP_for_await_of_start);
        else""", """        if (is_async) {
            break_entry.nm_async_iterator = TRUE;
            nm_enter = new_label(s);
            nm_error = new_label(s);
            nm_slot = add_var(s->ctx, fd, JS_ATOM__ret_);
            if (nm_slot < 0)
                return -1;
            emit_op(s, OP_for_await_of_start);
            emit_op(s, OP_drop); /* replace the synchronous sentinel */
        } else""")
    replace("""        /* on stack: enum_obj */
    }
    emit_goto(s, OP_goto, label_cont);""", """        /* on stack: enum_obj */
    }
    emit_goto(s, OP_goto, is_async ? nm_enter : label_cont);""")
    replace("""    emit_label(s, label_cont);
    if (is_for_of) {
        if (is_async) {
            /* stack: iter_obj next catch_offset */""", """    emit_label(s, label_cont);
    if (is_for_of) {
        if (is_async) {
            emit_op(s, OP_drop); /* completed the previous body */
            emit_label(s, nm_enter);
            emit_op(s, OP_undefined); /* space for the iterator sentinel */
            /* stack: iter_obj next catch_offset */""")
    replace("""    /* on stack: enum_rec / enum_obj value bool */
    emit_goto(s, OP_if_false, label_next);""", """    /* on stack: enum_rec / enum_obj value bool */
    if (is_async) {
        int exhausted = emit_goto(s, OP_if_true, -1);
        int ignored = new_label(s), done = new_label(s);
        /* Keep the catch exactly below the value being bound. */
        emit_op(s, OP_nip); /* remove temporary iterator sentinel */
        emit_op(s, OP_put_loc);
        emit_u16(s, nm_slot);
        emit_goto(s, OP_catch, nm_error);
        emit_op(s, OP_get_loc);
        emit_u16(s, nm_slot);
        emit_op(s, OP_undefined);
        emit_op(s, OP_put_loc);
        emit_u16(s, nm_slot);
        emit_goto(s, OP_goto, label_next);

        emit_label(s, exhausted);
        emit_op(s, OP_drop); /* value */
        emit_op(s, OP_drop); /* sentinel */
        emit_op(s, OP_drop); /* next */
        emit_op(s, OP_drop); /* iterator */
        emit_goto(s, OP_goto, done);

        emit_label(s, label_break);
        nm_close_async_loop(s);
        emit_goto(s, OP_goto, done);

        emit_label(s, nm_error); /* iterator, next, original error */
        emit_op(s, OP_nip);
        emit_op(s, OP_swap);
        emit_goto(s, OP_catch, ignored);
        emit_op(s, OP_dup1);
        emit_op(s, OP_swap);
        nm_await_iterator_return(s);
        emit_op(s, OP_drop); /* cleanup catch */
        emit_op(s, OP_drop); /* iterator */
        emit_op(s, OP_throw);
        emit_label(s, ignored);
        emit_op(s, OP_drop); /* cleanup error */
        emit_op(s, OP_drop); /* iterator */
        emit_op(s, OP_throw);

        emit_label(s, done);
        pop_break_entry(s->cur_func);
        pop_scope(s);
        return 0;
    }
    emit_goto(s, OP_if_false, label_next);""")
