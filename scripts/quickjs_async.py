"""Carry an opaque async context through the pinned QuickJS job queue.

An await does not call the public Promise.prototype.then. The context belongs
to the *registration* of each reaction, not to the subsequently resolving
thread, timer or native completion. Retain values with the same GC ownership
as the neighboring QuickJS context, reaction and job fields.
"""


def adapt_async(source: str) -> str:
    def replace(before, after, count=1):
        nonlocal source
        if source.count(before) != count:
            raise SystemExit("QuickJS async context layout changed: " + before[:70])
        source = source.replace(before, after)

    replace("    JSValue global_obj; /* global object */",
            "    JSValue global_obj; /* global object */\n    JSValue nm_async_frame;")
    replace("    ctx->promise_ctor = JS_NULL;",
            "    ctx->promise_ctor = JS_NULL;\n    ctx->nm_async_frame = JS_UNDEFINED;")
    replace("    JS_MarkValue(rt, ctx->global_obj, mark_func);",
            "    JS_MarkValue(rt, ctx->global_obj, mark_func);\n"
            "    JS_MarkValue(rt, ctx->nm_async_frame, mark_func);")
    replace("    JS_FreeValue(ctx, ctx->global_obj);",
            "    JS_FreeValue(ctx, ctx->global_obj);\n    JS_FreeValue(ctx, ctx->nm_async_frame);")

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
    return nm_enqueue_job(ctx, job_func, argc, argv, no_exception, ctx->nm_async_frame);
}

""" + marker)
    replace("        JS_FreeContext(e->realm);",
            "        JS_FreeValueRT(rt, e->nm_async_frame);\n        JS_FreeContext(e->realm);")
    # Move the job's reference into the context, preserving the previous
    # reference locally. The callback itself may replace its frame (enterWith).
    replace("    res = e->job_func(ctx, e->argc, (JSValueConst *)e->argv);",
            """    JSValue nm_previous = ctx->nm_async_frame;
    ctx->nm_async_frame = e->nm_async_frame;
    res = e->job_func(ctx, e->argc, (JSValueConst *)e->argv);
    JS_FreeValue(ctx, ctx->nm_async_frame);
    ctx->nm_async_frame = nm_previous;""")

    replace("    JSValue handler;\n} JSPromiseReactionData;",
            "    JSValue handler;\n    JSValue nm_async_frame;\n} JSPromiseReactionData;")
    replace("    JS_FreeValueRT(rt, rd->handler);",
            "    JS_FreeValueRT(rt, rd->handler);\n    JS_FreeValueRT(rt, rd->nm_async_frame);")
    replace("            JS_MarkValue(rt, rd->handler, mark_func);",
            "            JS_MarkValue(rt, rd->handler, mark_func);\n"
            "            JS_MarkValue(rt, rd->nm_async_frame, mark_func);")
    replace("        rd->handler = JS_DupValue(ctx, handler);",
            "        rd->handler = JS_DupValue(ctx, handler);\n"
            "        rd->nm_async_frame = JS_DupValue(ctx, ctx->nm_async_frame);")
    replace("JS_EnqueueJob(ctx, promise_reaction_job, 5, args);",
            "nm_enqueue_job(ctx, promise_reaction_job, 5, args, FALSE, rd->nm_async_frame);", 2)

    return source + """
JSValue nm_qjs_async_frame(JSContext *ctx, JSValueConst frame, int replace)
{
    if (!replace)
        return JS_DupValue(ctx, ctx->nm_async_frame);
    JSValue previous = ctx->nm_async_frame;
    ctx->nm_async_frame = JS_DupValue(ctx, frame);
    return previous;
}
"""
