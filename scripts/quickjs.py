"""Prepare the pinned engine in build/. Never edit the downloaded archive."""
from pathlib import Path
import sys
from quickjs_async import adapt_async
from quickjs_utilities import adapt_utilities
from quickjs_worker import adapt_worker

source = Path(sys.argv[1]).read_text()


def adapt(before, after):
    global source
    if source.count(before) != 1:
        raise SystemExit("QuickJS source changed; recheck the adaptation for " + before[:60])
    source = source.replace(before, after)


# Expose stack depth failures as the standard JS exception used by V8.
adapt('    return JS_ThrowInternalError(ctx, "stack overflow");',
      '    return JS_ThrowRangeError(ctx, "Maximum call stack size exceeded");')

# A sync module evaluation consumes its own rejected promise and forwards
# the error to the importer's promise. Without the handled notification a
# *caught* import() failure still looks unhandled at the next checkpoint.
adapt("            *pvalue = JS_PromiseResult(ctx, promise);", """
            *pvalue = JS_PromiseResult(ctx, promise);
            if (ctx->rt->host_promise_rejection_tracker)
                ctx->rt->host_promise_rejection_tracker(ctx, promise, *pvalue, TRUE,
                    ctx->rt->host_promise_rejection_tracker_opaque);""")

# The engine distinguishes scripts explicitly submitted to a vm context
# from eval / function constructors inside that realm. Enforce the policy at
# the common compilation entry, independently of any dynamic JS properties.
adapt("    JSValue global_obj; /* global object */",
      "    JS_BOOL nm_no_dynamic_code;\n    JSValue global_obj; /* global object */")
adapt("/* the indirection is needed to make 'eval' optional */", """
void nm_qjs_disallow_dynamic_code(JSContext *ctx) {
    ctx->nm_no_dynamic_code = TRUE;
}

static JSValue nm_throw_eval_error(JSContext *ctx, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    JSValue ret = JS_ThrowError(ctx, JS_EVAL_ERROR, fmt, ap);
    va_end(ap);
    return ret;
}
/* the indirection is needed to make 'eval' optional */""")
adapt("    if (unlikely(!ctx->eval_internal)) {", """
    int nm_type = flags & JS_EVAL_TYPE_MASK;
    if (unlikely(ctx->nm_no_dynamic_code) &&
        (nm_type == JS_EVAL_TYPE_DIRECT || nm_type == JS_EVAL_TYPE_INDIRECT))
        return nm_throw_eval_error(ctx, "Code generation from strings disallowed for this context");
    if (unlikely(!ctx->eval_internal)) {""")

# Dynamic import in a Function constructor needs the creating script's
# referrer even if the function is saved and invoked by a different script.
adapt('    obj = JS_EvalObject(ctx, ctx->global_obj, s, JS_EVAL_TYPE_INDIRECT, -1);', """
    JSAtom creator = JS_GetScriptOrModuleName(ctx, 1);
    if (creator == JS_ATOM_NULL) {
        obj = JS_EvalObject(ctx, ctx->global_obj, s, JS_EVAL_TYPE_INDIRECT, -1);
    } else {
        size_t length;
        const char *source_text = JS_ToCStringLen(ctx, &length, s);
        const char *filename = JS_AtomToCString(ctx, creator);
        obj = (source_text && filename) ?
            JS_EvalInternal(ctx, ctx->global_obj, source_text, length, filename,
                            JS_EVAL_TYPE_INDIRECT, -1) : JS_EXCEPTION;
        JS_FreeCString(ctx, filename);
        JS_FreeCString(ctx, source_text);
        JS_FreeAtom(ctx, creator);
    }""")

# Node rejects synchronous require() of async graphs *before* evaluating
# any body. QuickJS exposes no public query for parsed top-level await.
adapt("    BOOL has_tla : 8; /* true if func_obj contains await */", """
    uint64_t nm_visit;
    BOOL has_tla : 8; /* true if func_obj contains await */""")
source += """
static int nm_visit_async(JSModuleDef *m, uint64_t tag) {
    if (!m || m->nm_visit == tag) return 0;
    m->nm_visit = tag;
    if (m->has_tla) return 1;
    for (int i = 0; i < m->req_module_entries_count; ++i)
        if (nm_visit_async(m->req_module_entries[i].module, tag)) return 1;
    return 0;
}
int nm_qjs_async_graph(JSModuleDef *m) {
    static _Thread_local uint64_t before = 0;
    return nm_visit_async(m, ++before);
}
"""
Path(sys.argv[2]).write_text(adapt_worker(adapt_utilities(adapt_async(source))))
