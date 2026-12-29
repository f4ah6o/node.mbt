"""Prepare the pinned engine in build/. Never edit the downloaded archive."""
from pathlib import Path
import sys
from quickjs_async import adapt_async
from quickjs_dates import adapt_dates
from quickjs_strings import adapt_strings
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

# V8 does not expose the bound function's "bound <name>" name property through
# Function.prototype.toString; it prints an anonymous native function instead.
adapt('''        suff = "() { [native code] }";
        name = JS_GetProperty(ctx, this_val, JS_ATOM_name);
        if (JS_IsUndefined(name))
            name = JS_AtomToString(ctx, JS_ATOM_empty_string);
        return JS_ConcatString3(ctx, pref, name, suff);''',
      '''        suff = "() { [native code] }";
        if (p->class_id == JS_CLASS_BOUND_FUNCTION) {
            name = JS_AtomToString(ctx, JS_ATOM_empty_string);
        } else {
            name = JS_GetProperty(ctx, this_val, JS_ATOM_name);
            if (JS_IsUndefined(name))
                name = JS_AtomToString(ctx, JS_ATOM_empty_string);
        }
        return JS_ConcatString3(ctx, pref, name, suff);''')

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

# vm.Script and vm.compileFunction can share filenames and outlive their
# callers. Attach their import policy to freshly compiled bytecode, including
# every nested function. Ordinary bytecode retains the zero policy.
adapt("    /* XXX: 10 bits available */",
      "    uint8_t nm_vm_import : 2; /* see lib/vm.js importPolicy */")
adapt("    BOOL module_loader_has_attr;",
      "    JSValue (*nm_vm_before_import)(JSContext *, int);\n    BOOL module_loader_has_attr;")
adapt("static JSValue js_dynamic_import(JSContext *ctx, JSValueConst specifier, JSValueConst options)\n{", """
void nm_qjs_vm_import_hook(JSRuntime *rt, JSValue (*hook)(JSContext *, int))
{
    rt->nm_vm_before_import = hook;
}

int nm_qjs_vm_tag(JSContext *ctx, JSValueConst fn, int policy, JSAtom filename)
{
    JSFunctionBytecode *b = JS_VALUE_GET_TAG(fn) == JS_TAG_FUNCTION_BYTECODE ?
        JS_VALUE_GET_PTR(fn) : JS_GetFunctionBytecode(fn);
    if (!b) {
        JS_ThrowTypeError(ctx, "Expected compiled function");
        return -1;
    }
    if (js_check_stack_overflow(ctx->rt, 0)) {
        JS_ThrowStackOverflow(ctx);
        return -1;
    }
    b->nm_vm_import = policy;
    if (filename != JS_ATOM_NULL && b->has_debug) {
        JS_FreeAtom(ctx, b->debug.filename);
        b->debug.filename = JS_DupAtom(ctx, filename);
    }
    for (int i = 0; i < b->cpool_count; i++) {
        if (JS_VALUE_GET_TAG(b->cpool[i]) == JS_TAG_FUNCTION_BYTECODE &&
            nm_qjs_vm_tag(ctx, b->cpool[i], policy, filename) < 0)
            return -1;
    }
    return 0;
}

static JSValue js_dynamic_import(JSContext *ctx, JSValueConst specifier, JSValueConst options)
{""")

# Direct eval retains the VM script's loader and referrer. Indirect eval
# and Function constructors in VM code start with a missing callback.
adapt("    /* Could add a flag to avoid resolution if necessary */", """
    if (eval_type == JS_EVAL_TYPE_DIRECT || eval_type == JS_EVAL_TYPE_INDIRECT) {
        JSStackFrame *caller = ctx->rt->current_stack_frame;
        if (caller && eval_type == JS_EVAL_TYPE_INDIRECT)
            caller = caller->prev_frame;
        JSFunctionBytecode *owner = caller ? JS_GetFunctionBytecode(caller->cur_func) : NULL;
        if (owner && owner->nm_vm_import) {
            int direct = eval_type == JS_EVAL_TYPE_DIRECT;
            int policy = direct ? owner->nm_vm_import : 1;
            JSAtom name = direct && owner->has_debug ? owner->debug.filename : JS_ATOM_NULL;
            if (nm_qjs_vm_tag(ctx, fun_obj, policy, name) < 0) {
                JS_FreeValue(ctx, fun_obj);
                goto fail1;
            }
        }
    }
    /* Could add a flag to avoid resolution if necessary */""")

# Validate after specifier coercion and attribute extraction, before the
# loader job is enqueued. The engine already owns the rejection promise.
adapt("    args[2] = basename_val;", """
    JSStackFrame *frame = ctx->rt->current_stack_frame;
    JSFunctionBytecode *source = frame ? JS_GetFunctionBytecode(frame->cur_func) : NULL;
    if (source && source->nm_vm_import && ctx->rt->nm_vm_before_import) {
        ret = ctx->rt->nm_vm_before_import(ctx, source->nm_vm_import);
        if (JS_IsException(ret))
            goto nm_reject_import;
        JS_FreeValue(ctx, ret);
    }
    args[2] = basename_val;""")
adapt("    JS_FreeValue(ctx, attributes_obj);\n    err = JS_GetException(ctx);",
      "    JS_FreeValue(ctx, attributes_obj);\n nm_reject_import:\n    err = JS_GetException(ctx);")

# On the calling thread node:module.register() finishes resolve and load
# before import() returns, then evaluates in a job. Pass the resolvers to
# the host after coercion, import attributes and the VM policy check.
# Ordinary imports and compile-only runtimes do not install this callback.
adapt("    BOOL module_loader_has_attr;",
      "    int (*nm_async_import)(JSContext *, JSValueConst *);\n    BOOL module_loader_has_attr;")
adapt("static JSValue js_dynamic_import_job(JSContext *ctx,", """
void nm_qjs_async_import(JSRuntime *rt, int (*hook)(JSContext *, JSValueConst *))
{
    rt->nm_async_import = hook;
}

int nm_qjs_has_module(JSContext *ctx, JSValueConst name)
{
    JSAtom atom = JS_ValueToAtom(ctx, name);
    if (atom == JS_ATOM_NULL)
        return -1;
    int found = js_find_loaded_module(ctx, atom) != NULL;
    JS_FreeAtom(ctx, atom);
    return found;
}

/* A built-in's named imports are live slots, not writable properties
   on a namespace object. Only update initialized synthetic entries and
   keep their original key set. Never write into a source module. */
int nm_qjs_sync_exports(JSContext *ctx, JSValueConst name, JSValueConst obj,
                        JSModuleInitFunc *init)
{
    JSAtom atom = JS_ValueToAtom(ctx, name);
    if (atom == JS_ATOM_NULL)
        return -1;
    JSModuleDef *m = js_find_loaded_module(ctx, atom);
    JS_FreeAtom(ctx, atom);
    if (!m || m->init_func != init || m->status != JS_MODULE_STATUS_EVALUATED)
        return 0;
    for (int i = 0; i < m->export_entries_count; i++) {
        JSExportEntry *entry = &m->export_entries[i];
        JSAtom key = entry->export_name;
        if (key == JS_ATOM_default || entry->export_type != JS_EXPORT_TYPE_LOCAL ||
            !entry->u.local.var_ref)
            continue;
        int own = JS_GetOwnProperty(ctx, NULL, obj, key);
        if (own < 0)
            return -1;
        JSValue value = own ? JS_GetProperty(ctx, obj, key) : JS_UNDEFINED;
        if (JS_IsException(value))
            return -1;
        set_value(ctx, entry->u.local.var_ref->pvalue, value);
    }
    return 0;
}

static JSValue js_dynamic_import_job(JSContext *ctx,""")
# Never evaluate the graph recursively in this callback. The loader
# schedules evaluation and handles both outcomes of its promise.
adapt("    JS_EnqueueJob(ctx, js_dynamic_import_job, 5, args);", """
    int handled = ctx->rt->nm_async_import ? ctx->rt->nm_async_import(ctx, args) : 0;
    if (handled < 0)
        goto nm_reject_import;
    if (!handled)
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
    BOOL nm_retired : 8;
#ifdef NM_DUMP_LEAKS
    uint32_t nm_mod_id;
#endif
    BOOL has_tla : 8; /* true if func_obj contains await */""")

# Imported modules can retain direct pointers to the original definitions.
# Keep existing graphs intact until context teardown, but do not offer
# detached VFS definitions to the next import under the same path.
adapt("        if (m->module_name == name)\n            return m;",
      "        if (!m->nm_retired && m->module_name == name)\n            return m;")
adapt("static int add_req_module_entry(JSContext *ctx, JSModuleDef *m,", """
int nm_qjs_retired(JSModuleDef *m)
{
    return m->nm_retired;
}

int nm_qjs_retire_layer(JSContext *ctx, const char *prefix)
{
    struct list_head *el;
    size_t size = strlen(prefix);
    list_for_each(el, &ctx->loaded_modules) {
        JSModuleDef *m = list_entry(el, JSModuleDef, link);
        if (m->nm_retired)
            continue;
        const char *name = JS_AtomToCString(ctx, m->module_name);
        if (!name)
            return -1;
        if (!strncmp(name, prefix, size) && (name[size] == '/' || name[size] == 0))
            m->nm_retired = TRUE;
        JS_FreeCString(ctx, name);
    }
    return 0;
}

static int add_req_module_entry(JSContext *ctx, JSModuleDef *m,""")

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
# Diagnostic-only JSVarRef origin/module tracking (zero strong refs, zero overhead
# in normal builds; active only under make diag / NM_DUMP_LEAKS=1).
adapt(
    "    union {\n"
    "        JSValue value; /* used when is_detached = TRUE */\n"
    "        struct {\n"
    "            uint16_t var_ref_idx; /* index in JSStackFrame.var_refs[] */\n"
    "            JSStackFrame *stack_frame;\n"
    "        }; /* used when is_detached = FALSE */\n"
    "    };\n"
    "} JSVarRef;",
    "    union {\n"
    "        JSValue value; /* used when is_detached = TRUE */\n"
    "        struct {\n"
    "            uint16_t var_ref_idx; /* index in JSStackFrame.var_refs[] */\n"
    "            JSStackFrame *stack_frame;\n"
    "        }; /* used when is_detached = FALSE */\n"
    "    };\n"
    "#ifdef NM_DUMP_LEAKS\n"
    "    uint32_t nm_id;\n"
    "    uint8_t nm_origin;\n"
    "    int32_t nm_idx;\n"
    "    uint32_t nm_mod_id;\n"
    "#endif\n"
    "} JSVarRef;",
)
adapt(
    "    m->private_value = JS_UNDEFINED;\n"
    "    list_add_tail(&m->link, &ctx->loaded_modules);",
    "    m->private_value = JS_UNDEFINED;\n"
    "#ifdef NM_DUMP_LEAKS\n"
    "    { static _Thread_local uint32_t nm_next_mod_id = 0; m->nm_mod_id = ++nm_next_mod_id; }\n"
    "#endif\n"
    "    list_add_tail(&m->link, &ctx->loaded_modules);",
)
adapt(
    "    var_ref->is_const = FALSE;\n"
    "    add_gc_object(ctx->rt, &var_ref->header, JS_GC_OBJ_TYPE_VAR_REF);\n"
    "    return var_ref;",
    "    var_ref->is_const = FALSE;\n"
    "#ifdef NM_DUMP_LEAKS\n"
    "    { static _Thread_local uint32_t nm_next_vr_id = 0;\n"
    "      var_ref->nm_id = ++nm_next_vr_id; var_ref->nm_origin = 1; var_ref->nm_idx = -1; var_ref->nm_mod_id = 0; }\n"
    "#endif\n"
    "    add_gc_object(ctx->rt, &var_ref->header, JS_GC_OBJ_TYPE_VAR_REF);\n"
    "    return var_ref;",
)
adapt(
    "    var_ref->is_detached = FALSE;\n"
    "    var_ref->is_lexical = FALSE;\n"
    "    var_ref->is_const = FALSE;\n"
    "    var_ref->var_ref_idx = var_ref_idx;",
    "    var_ref->is_detached = FALSE;\n"
    "    var_ref->is_lexical = FALSE;\n"
    "    var_ref->is_const = FALSE;\n"
    "#ifdef NM_DUMP_LEAKS\n"
    "    { static _Thread_local uint32_t nm_next_vr_id2 = 0;\n"
    "      var_ref->nm_id = 0x80000000u | (++nm_next_vr_id2); var_ref->nm_origin = is_arg ? 22 : 2; var_ref->nm_idx = var_idx; var_ref->nm_mod_id = 0; }\n"
    "#endif\n"
    "    var_ref->var_ref_idx = var_ref_idx;",
)
adapt(
    "                var_ref = js_create_var_ref(ctx, FALSE);\n"
    "                if (!var_ref)\n"
    "                    return -1;\n"
    "                me->u.local.var_ref = var_ref;",
    "                var_ref = js_create_var_ref(ctx, FALSE);\n"
    "                if (!var_ref)\n"
    "                    return -1;\n"
    "#ifdef NM_DUMP_LEAKS\n"
    "                var_ref->nm_origin = 3; var_ref->nm_mod_id = m->nm_mod_id; var_ref->nm_idx = i;\n"
    "#endif\n"
    "                me->u.local.var_ref = var_ref;",
)
adapt(
    "                    var_ref = js_create_var_ref(ctx, TRUE);\n"
    "                    if (!var_ref) {\n"
    "                        JS_FreeValue(ctx, val);\n"
    "                        goto fail;\n"
    "                    }\n"
    "                    set_value(ctx, &var_ref->value, val);",
    "                    var_ref = js_create_var_ref(ctx, TRUE);\n"
    "                    if (!var_ref) {\n"
    "                        JS_FreeValue(ctx, val);\n"
    "                        goto fail;\n"
    "                    }\n"
    "#ifdef NM_DUMP_LEAKS\n"
    "                    var_ref->nm_origin = 4; var_ref->nm_mod_id = m->nm_mod_id; var_ref->nm_idx = mi->var_idx;\n"
    "#endif\n"
    "                    set_value(ctx, &var_ref->value, val);",
)
adapt(
    "            case JS_CLOSURE_MODULE_DECL:\n"
    "                var_ref = js_create_var_ref(ctx, cv->is_lexical);\n"
    "                break;",
    "            case JS_CLOSURE_MODULE_DECL:\n"
    "                var_ref = js_create_var_ref(ctx, cv->is_lexical);\n"
    "#ifdef NM_DUMP_LEAKS\n"
    "                if (var_ref) { var_ref->nm_origin = 8; var_ref->nm_mod_id = m ? m->nm_mod_id : 0; var_ref->nm_idx = i; }\n"
    "#endif\n"
    "                break;",
)
adapt(
    "    var_ref = js_create_var_ref(ctx, TRUE);\n"
    "    if (!var_ref)\n"
    "        return NULL;\n"
    "    pr = add_property(ctx, p, atom, JS_PROP_C_W_E | JS_PROP_VARREF);",
    "    var_ref = js_create_var_ref(ctx, TRUE);\n"
    "    if (!var_ref)\n"
    "        return NULL;\n"
    "#ifdef NM_DUMP_LEAKS\n"
    "    var_ref->nm_origin = 5;\n"
    "#endif\n"
    "    pr = add_property(ctx, p, atom, JS_PROP_C_W_E | JS_PROP_VARREF);",
)
adapt(
    "        var_ref = js_create_var_ref(ctx, is_lexical);\n"
    "        if (!var_ref)\n"
    "            return NULL;",
    "        var_ref = js_create_var_ref(ctx, is_lexical);\n"
    "        if (!var_ref)\n"
    "            return NULL;\n"
    "#ifdef NM_DUMP_LEAKS\n"
    "        var_ref->nm_origin = 6;\n"
    "#endif",
)
adapt(
    "            var_ref1 = js_create_var_ref(ctx, FALSE);\n"
    "            if (!var_ref1)\n"
    "                return NULL;",
    "            var_ref1 = js_create_var_ref(ctx, FALSE);\n"
    "            if (!var_ref1)\n"
    "                return NULL;\n"
    "#ifdef NM_DUMP_LEAKS\n"
    "            var_ref1->nm_origin = 7;\n"
    "#endif",
)

# Free any previously stored import JSVarRef before overwriting var_refs[mi->var_idx]
# during repeated module linking (e.g. a failed link retried on the same importer).
# Swap the new ref into the slot first so self-assignment stays safe; emit a minimal
# structured nm-relink line under NM_DUMP_LEAKS to confirm the real-world path.
_NM_VAR_REF_STORE = "var_refs[mi->var_idx] = var_ref;"
if source.count(_NM_VAR_REF_STORE) != 2:
    raise SystemExit(
        f"QuickJS source changed; expected 2 occurrences of '{_NM_VAR_REF_STORE}', "
        f"got {source.count(_NM_VAR_REF_STORE)}"
    )
source = source.replace(
    _NM_VAR_REF_STORE,
    "{\n"
    "                    JSVarRef *nm_old_vr = var_refs[mi->var_idx];\n"
    "#ifdef NM_DUMP_LEAKS\n"
    "                    if (nm_old_vr) {\n"
    "                        fprintf(stderr, \"nm-relink: mod_id=%u idx=%d old_id=%u old_origin=%u new_id=%u new_origin=%u\\n\",\n"
    "                                m->nm_mod_id, mi->var_idx,\n"
    "                                nm_old_vr->nm_id, (unsigned)nm_old_vr->nm_origin,\n"
    "                                var_ref->nm_id, (unsigned)var_ref->nm_origin);\n"
    "                        fflush(stderr);\n"
    "                    }\n"
    "#endif\n"
    "                    var_refs[mi->var_idx] = var_ref;\n"
    "                    if (nm_old_vr)\n"
    "                        free_var_ref(ctx->rt, nm_old_vr);\n"
    "                }",
)

# Gate QuickJS's built-in DUMP_LEAKS diagnostic to explicit diagnostic builds
# (make diag / NM_DUMP_LEAKS=1) and emit structured leaked GC object summaries
# to stderr (no heap addresses or arbitrary strings) before unmodified asserts fire.
adapt(
    "        if (count != 0)\n            printf(\"Secondary object leaks: %d\\n\", count);\n    }\n#endif",
    "        if (count != 0)\n            printf(\"Secondary object leaks: %d\\n\", count);\n"
    "        int total_leaks = 0, logged = 0, truncated = 0;\n"
    "        list_for_each(el, &rt->gc_obj_list) {\n"
    "            p = list_entry(el, JSGCObjectHeader, link);\n"
    "            if (js_rc(p)->ref_count == 0) continue;\n"
    "            total_leaks++;\n"
    "            if (logged >= 20) { truncated = 1; continue; }\n"
    "            logged++;\n"
    "            if (js_rc(p)->gc_obj_type == JS_GC_OBJ_TYPE_JS_OBJECT) {\n"
    "                JSObject *obj = (JSObject *)p;\n"
    "                const char *cname = \"?\";\n"
    "                if (obj->class_id < rt->class_count && rt->class_array[obj->class_id].class_name != JS_ATOM_NULL) {\n"
    "                    JSString *cs = rt->atom_array[rt->class_array[obj->class_id].class_name];\n"
    "                    if (cs && !cs->is_wide_char) cname = (const char *)cs->u.str8;\n"
    "                }\n"
    "                fprintf(stderr, \"nm-leak: obj class=%u (%s) ref=%d\\n\", obj->class_id, cname, js_rc(p)->ref_count);\n"
    "            } else if (js_rc(p)->gc_obj_type == JS_GC_OBJ_TYPE_VAR_REF) {\n"
    "                JSVarRef *vr = (JSVarRef *)p;\n"
    "                int vtag = vr->is_detached ? (int)JS_VALUE_GET_TAG(vr->value) : -999;\n"
    "                fprintf(stderr, \"nm-leak: gc_type=%d ref=%d id=%u origin=%u detached=%d val_tag=%d mod_id=%u idx=%d\\n\",\n"
    "                        js_rc(p)->gc_obj_type, js_rc(p)->ref_count, vr->nm_id, (unsigned)vr->nm_origin,\n"
    "                        (int)vr->is_detached, vtag, vr->nm_mod_id, vr->nm_idx);\n"
    "            } else {\n"
    "                fprintf(stderr, \"nm-leak: gc_type=%d ref=%d\\n\", js_rc(p)->gc_obj_type, js_rc(p)->ref_count);\n"
    "            }\n"
    "        }\n"
    "        if (total_leaks > 0)\n"
    "            fprintf(stderr, \"nm-leak: summary total=%d truncated=%d\\n\", total_leaks, truncated);\n"
    "        fflush(stderr);\n"
    "        fflush(stdout);\n    }\n#endif",
)
source = "#ifdef NM_DUMP_LEAKS\n#define DUMP_LEAKS 1\n#endif\n" + source

source = adapt_wasm(adapt_worker(adapt_utilities(adapt_async(source))))
Path(sys.argv[2]).write_text(adapt_dates(adapt_strings(source)))
