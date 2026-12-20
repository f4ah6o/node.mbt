"""Prepare the pinned engine in build/. Never edit the downloaded archive."""
from pathlib import Path
import sys
from quickjs_async import adapt_async
from quickjs_utilities import adapt_utilities
from quickjs_worker import adapt_worker
from quickjs_wasm import adapt_wasm

source = Path(sys.argv[1]).read_text()


def adapt(before, after):
    global source
    if source.count(before) != 1:
        raise SystemExit("QuickJS source changed; recheck the adaptation for " + before[:60])
    source = source.replace(before, after)


# Match V8/Node.js single-line native function toString format so intrinsic
# constructor checks (e.g. DSH json-schema.ts hasIntrinsicConstructor) match.
adapt('        suff = "() {\\n    [native code]\\n}";',
      '        suff = "() { [native code] }";')

# Keep the syntax diagnostic attached to the real parser failure, including
# the original line and column when a worker compiles its input as a module.
adapt('"missing initializer for const variable"', '"Missing initializer in const declaration"')
adapt("""    default:
        return js_parse_error(s, "unexpected token in expression: '%.*s'",\n""",
      """    case '@':
        return js_parse_error(s, "Invalid or unexpected token");
    default:
        return js_parse_error(s, "unexpected token in expression: '%.*s'",\n""")

# A private name is an operand too. Treating division following it as a
# regexp in the parenthesis lookahead leaves an unrelated pending SyntaxError.
adapt("    case TOK_IDENT:\n        return FALSE;\n    default:\n        return TRUE;\n    }\n}\n\n#define SKIP_HAS_SEMI",
      "    case TOK_IDENT:\n    case TOK_PRIVATE_NAME:\n        return FALSE;\n    default:\n        return TRUE;\n    }\n}\n\n#define SKIP_HAS_SEMI")

# The automatic heap threshold and explicit requests both enter JS_RunGC.
# Keep the observer per runtime, so a worker never reports on another loop.
# The collector used by runtime teardown stays outside the observed path.
adapt("struct JSRuntime {\n    JSMallocContext malloc_ctx;", """
struct JSRuntime {
    JSMallocContext malloc_ctx;
    void *nm_gc_monitor;""")
adapt("""void JS_RunGC(JSRuntime *rt)
{
    JS_RunGCInternal(rt, TRUE);
}""", """
void *nm_qjs_gc_observer(JSRuntime *rt) { return rt->nm_gc_monitor; }
void nm_qjs_set_gc_observer(JSRuntime *rt, void *monitor) { rt->nm_gc_monitor = monitor; }
void JS_RunGC(JSRuntime *rt)
{
    extern uint64_t nm_gc_now(void);
    extern void nm_gc_complete(void *, uint64_t);
    void *monitor = rt->nm_gc_monitor;
    uint64_t start = monitor ? nm_gc_now() : 0;
    JS_RunGCInternal(rt, TRUE);
    if (monitor) nm_gc_complete(monitor, start);
}""")

# Recognize actual ES module frames. A .mjs-looking script name supplied
# by vm is not by itself an ES module.
adapt('''static JSValue JS_ThrowReferenceErrorNotDefined(JSContext *ctx, JSAtom name)
{
    char buf[ATOM_GET_STR_BUF_SIZE];
    return JS_ThrowReferenceError(ctx, "'%s' is not defined",
                                  JS_AtomGetStr(ctx, buf, sizeof(buf), name));
}''','''static JSModuleDef *js_find_loaded_module(JSContext *ctx, JSAtom name);
static JSValue JS_ThrowReferenceErrorNotDefined(JSContext *ctx, JSAtom name)
{
    char buf[ATOM_GET_STR_BUF_SIZE];
    const char *identifier = JS_AtomGetStr(ctx, buf, sizeof(buf), name);
    if (!strcmp(identifier, "require") || !strcmp(identifier, "exports") ||
        !strcmp(identifier, "module") || !strcmp(identifier, "__filename") ||
        !strcmp(identifier, "__dirname")) {
        JSAtom file = JS_GetScriptOrModuleName(ctx, 0);
        BOOL esm = file != JS_ATOM_NULL && js_find_loaded_module(ctx, file);
        JS_FreeAtom(ctx, file);
        if (esm)
            return JS_ThrowReferenceError(ctx, "%s is not defined in ES module scope%s",
                                          identifier,
                                          !strcmp(identifier, "require") ? ", you can use import instead" : "");
    }
    return JS_ThrowReferenceError(ctx, "%s is not defined", identifier);
}''')

adapt('''JS_ThrowSyntaxError(ctx, "Could not find export '%s' in module '%s'",
                            JS_AtomGetStr(ctx, buf1, sizeof(buf1), export_name),
                            JS_AtomGetStr(ctx, buf2, sizeof(buf2), m->module_name));''',
      '''JS_ThrowSyntaxError(ctx, "The requested module '%s' does not provide an export named '%s'",
                            JS_AtomGetStr(ctx, buf2, sizeof(buf2), m->module_name),
                            JS_AtomGetStr(ctx, buf1, sizeof(buf1), export_name));''')

# Expose stack depth failures as the standard JS exception used by V8.
adapt('    return JS_ThrowInternalError(ctx, "stack overflow");',
      '    return JS_ThrowRangeError(ctx, "Maximum call stack size exceeded");')

# Expose the dynamic import promise to the loader once per import() call.
# The queued job retains the original resolvers. It may settle a chained
# promise returned by tracing, without changing how modules are evaluated.
adapt("    JS_EnqueueJob(ctx, js_dynamic_import_job, 5, args);", """
    JS_EnqueueJob(ctx, js_dynamic_import_job, 5, args);
    extern JSValue nm_trace_dynamic_import(JSContext *, JSValueConst, JSValueConst, JSValueConst);
    ret = nm_trace_dynamic_import(ctx, promise, specifier_str, basename_val);
    JS_FreeValue(ctx, promise);
    promise = ret;""")

# The legacy normalize callback omits attributes. Keep them on the JS
# runtime only for the synchronous callback, restoring an outer resolution
# when a hook itself requests another module.
adapt("    JSModuleNormalizeFunc *module_normalize_func;",
      "    JSValue nm_import_attributes;\n    JSModuleNormalizeFunc *module_normalize_func;")
adapt("""        cname = rt->module_normalize_func(ctx, base_cname, cname1,
                                          rt->module_loader_opaque);""", """
        JSValue previous = rt->nm_import_attributes;
        rt->nm_import_attributes = attributes;
        cname = rt->module_normalize_func(ctx, base_cname, cname1,
                                          rt->module_loader_opaque);
        rt->nm_import_attributes = previous;""")
adapt("static JSModuleDef *js_host_resolve_imported_module(JSContext *ctx,", """
JSValueConst nm_qjs_import_attributes(JSContext *ctx) {
    return ctx->rt->nm_import_attributes;
}
static JSModuleDef *js_host_resolve_imported_module(JSContext *ctx,""")

# The engine's module map is keyed solely by name. The host must also
# validate a new import's type when it hits a previously loaded module.
adapt("""    m = js_find_loaded_module(ctx, module_name);
    if (m) {
        js_free(ctx, cname);""", """    m = js_find_loaded_module(ctx, module_name);
    if (m) {
        extern int nm_cached_import(JSContext *, const char *, JSValueConst);
        if (nm_cached_import(ctx, cname, attributes) < 0)
            m = NULL;
        js_free(ctx, cname);""")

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

# For outstanding top-level awaits, report the instruction that actually
# suspended. A source search cannot distinguish earlier awaits, comments,
# nested functions, or skipped branches. The module has its own bytecode.
adapt("    int byte_code_len;\n    JSAtom func_name;", """
    int byte_code_len;
    uint32_t nm_await_pc;
    JSAtom func_name;""")
adapt("""    case TOK_AWAIT:
        if (!(s->cur_func->func_kind & JS_FUNC_ASYNC))""", """    case TOK_AWAIT:
        op_token_ptr = s->token.ptr;
        if (!(s->cur_func->func_kind & JS_FUNC_ASYNC))""")
adapt("""        s->cur_func->has_await = TRUE;
        emit_op(s, OP_await);
        parse_flags = 0;""", """        s->cur_func->has_await = TRUE;
        emit_source_pos(s, op_token_ptr);
        emit_op(s, OP_await);
        parse_flags = 0;""")
adapt("        CASE(OP_await):", """        CASE(OP_await):
            b->nm_await_pc = pc - b->byte_code_buf;""")
source += """
static _Thread_local uint64_t nm_module_walk;

static int nm_visit_async(JSModuleDef *m, uint64_t tag) {
    if (!m || m->nm_visit == tag) return 0;
    m->nm_visit = tag;
    if (m->has_tla) return 1;
    for (int i = 0; i < m->req_module_entries_count; ++i)
        if (nm_visit_async(m->req_module_entries[i].module, tag)) return 1;
    return 0;
}
int nm_qjs_async_graph(JSModuleDef *m) {
    return nm_visit_async(m, ++nm_module_walk);
}

void nm_qjs_keep_source(JSContext *ctx, JSModuleDef *m, JSValueConst source_text) {
    if (m->has_tla)
        JS_SetModulePrivateValue(ctx, m, JS_DupValue(ctx, source_text));
}

static int nm_pending_modules(JSContext *ctx, JSModuleDef *m, uint64_t tag,
                              JSValueConst list, uint32_t *index) {
    if (!m || m->nm_visit == tag || m->status != JS_MODULE_STATUS_EVALUATING_ASYNC)
        return 0;
    m->nm_visit = tag;
    if (m->has_tla && m->pending_async_dependencies == 0 &&
        JS_IsObject(m->func_obj) && JS_IsString(m->private_value)) {
        JSFunctionBytecode *b = JS_VALUE_GET_OBJ(m->func_obj)->u.func.function_bytecode;
        if (b->has_debug && b->nm_await_pc && b->nm_await_pc <= b->byte_code_len) {
            int col = 0;
            int line = find_line_num(ctx, b, b->nm_await_pc - 1, &col);
            JSValue item = JS_NewArray(ctx);
            if (JS_IsException(item)) return -1;
            if (JS_SetPropertyUint32(ctx, item, 0, JS_AtomToString(ctx, m->module_name)) < 0 ||
                JS_SetPropertyUint32(ctx, item, 1, JS_DupValue(ctx, m->private_value)) < 0 ||
                JS_SetPropertyUint32(ctx, item, 2, JS_NewInt32(ctx, line)) < 0 ||
                JS_SetPropertyUint32(ctx, item, 3, JS_NewInt32(ctx, col)) < 0) {
                JS_FreeValue(ctx, item);
                return -1;
            }
            if (JS_SetPropertyUint32(ctx, list, (*index)++, item) < 0) return -1;
        }
    }
    for (int i = 0; i < m->req_module_entries_count; ++i)
        if (nm_pending_modules(ctx, m->req_module_entries[i].module, tag, list, index) < 0)
            return -1;
    return 0;
}

JSValue nm_qjs_pending(JSContext *ctx, JSModuleDef *m) {
    JSValue list = JS_NewArray(ctx);
    uint32_t count = 0;
    if (JS_IsException(list)) return list;
    if (nm_pending_modules(ctx, m, ++nm_module_walk, list, &count) < 0) {
        JS_FreeValue(ctx, list);
        return JS_EXCEPTION;
    }
    return list;
}
"""
# Emit a concise diagnostic on stderr before QuickJS's own shutdown asserts fire
# when leaked objects or weakrefs remain in JS_FreeRuntime. Both asserts remain
# fully enabled.
adapt("""    assert(list_empty(&rt->gc_obj_list));
    assert(list_empty(&rt->weakref_list));""", """    if (!list_empty(&rt->gc_obj_list) || !list_empty(&rt->weakref_list)) {
        struct list_head *el;
        int gc_count = 0, wr_count = 0, shown = 0;
        list_for_each(el, &rt->gc_obj_list) {
            JSGCObjectHeader *p = list_entry(el, JSGCObjectHeader, link);
            gc_count++;
            if (shown < 16) {
                int cid = (p->gc_obj_type == JS_GC_OBJ_TYPE_JS_OBJECT) ? ((JSObject *)p)->class_id : -1;
                fprintf(stderr, "[nm-leak] gc_obj[%d] type=%d ref=%d class_id=%d\\n",
                        shown, (int)p->gc_obj_type, p->ref_count, cid);
                shown++;
            }
        }
        list_for_each(el, &rt->weakref_list) {
            wr_count++;
        }
        fprintf(stderr, "[nm-leak] summary gc_objs=%d weakrefs=%d class_count=%d\\n",
                gc_count, wr_count, rt->class_count);
    }
    assert(list_empty(&rt->gc_obj_list));
    assert(list_empty(&rt->weakref_list));""")

Path(sys.argv[2]).write_text(adapt_wasm(adapt_worker(adapt_utilities(adapt_async(source)))))
