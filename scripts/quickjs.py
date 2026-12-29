"""Prepare the pinned engine in build/. Never edit the downloaded archive."""
from pathlib import Path
import sys
from quickjs_async import adapt_async
from quickjs_buffers import adapt_buffers
from quickjs_dates import adapt_dates
from quickjs_json import adapt_json
from quickjs_lengths import adapt_lengths
from quickjs_strings import adapt_strings
from quickjs_utilities import adapt_utilities
from quickjs_vm import adapt_vm, adapt_vm_jobs
from quickjs_vm_modules import adapt_vm_modules
from quickjs_worker import adapt_worker
from quickjs_wasm import adapt_wasm

source = Path(sys.argv[1]).read_text()


def adapt(before, after):
    global source
    if source.count(before) != 1:
        raise SystemExit("QuickJS source changed; recheck the adaptation for " + before[:60])
    source = source.replace(before, after)


adapt_json(adapt)
adapt_vm(adapt)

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
        if (s->cur_func->module && s->token.val == TOK_EOF)
            return js_parse_error(s, "Unexpected end of input");
        return js_parse_error(s, s->cur_func->module ? "Unexpected token '%.*s'" :
                              "unexpected token in expression: '%.*s'",\n""")

# The statement parser knows the offending token and the current strict
# mode. Preserve that location and use the decoded identifier, rather than
# trying to infer a token by scanning source from a catch block.
adapt("""static __exception int js_parse_expr_paren(JSParseState *s)
{
    if (js_parse_expect(s, '('))
        return -1;
    if (js_parse_expr(s))
        return -1;
    if (js_parse_expect(s, ')'))
        return -1;
    return 0;
}""", """static int mbt_unexpected_token(JSParseState *s)
{
    int token = s->token.val;
    if (token == TOK_EOF)
        return js_parse_error(s, "Unexpected end of input");
    if (token == TOK_NUMBER)
        return js_parse_error(s, "Unexpected number");
    if (token == TOK_STRING)
        return js_parse_error(s, "Unexpected string");
    if (token == TOK_TEMPLATE)
        return js_parse_error(s, "Unexpected template string");
    if (token == TOK_ENUM || token == TOK_AWAIT)
        return js_parse_error(s, "Unexpected reserved word");
    if (token >= TOK_IMPLEMENTS && token <= TOK_YIELD)
        return js_parse_error(s, "Unexpected strict mode reserved word");
    if (token == TOK_IDENT || token == TOK_PRIVATE_NAME) {
        if (token == TOK_IDENT && s->token.u.ident.is_reserved)
            return js_parse_error(s, "Keyword must not contain escaped characters");
        JSAtom atom = s->token.u.ident.atom;
        if (atom == JS_ATOM_await)
            return js_parse_error(s, "Unexpected reserved word");
        const char *name = JS_AtomToCString(s->ctx, atom);
        if (!name)
            return -1;
        BOOL contextual = token == TOK_IDENT && !s->token.u.ident.has_escape &&
            (atom == JS_ATOM_async || atom == JS_ATOM_of || atom == JS_ATOM_get ||
             atom == JS_ATOM_set || !strcmp(name, "using") || !strcmp(name, "accessor"));
        int result = js_parse_error(s, contextual ? "Unexpected token '%s'" :
                                    "Unexpected identifier '%s'", name);
        JS_FreeCString(s->ctx, name);
        return result;
    }
    return js_parse_error(s, "Unexpected token '%.*s'",
                          (int)(s->buf_ptr - s->token.ptr), s->token.ptr);
}

static __exception int js_parse_expr_paren(JSParseState *s)
{
    if (s->token.val != '(')
        return mbt_unexpected_token(s);
    if (next_token(s))
        return -1;
    if (s->token.val == TOK_EOF)
        return mbt_unexpected_token(s);
    if (js_parse_expr(s))
        return -1;
    if (s->token.val != ')')
        return mbt_unexpected_token(s);
    return next_token(s);
}""")
adapt("""            if (js_parse_expect(s, '('))
                goto fail;

            if (!(bits & SKIP_HAS_SEMI))""",
      """            if (s->token.val != '(') {
                mbt_unexpected_token(s);
                goto fail;
            }
            if (next_token(s))
                goto fail;

            if (!(bits & SKIP_HAS_SEMI))""")

# Report the actual parameter binding, including destructuring and escapes.
adapt('return js_parse_error(s, "invalid redefinition of parameter name");',
      """char redeclared[ATOM_GET_STR_BUF_SIZE];
            return js_parse_error(s, "Identifier '%s' has already been declared",
                                  JS_AtomGetStr(ctx, redeclared, sizeof(redeclared), name));""")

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
        if (esm) {
            JSValue hint = JS_UNDEFINED;
            if (ctx->rt->nm_package_hint) {
                JSValue url = JS_AtomToString(ctx, file);
                if (!JS_IsException(url)) hint = ctx->rt->nm_package_hint(ctx, &url);
                JS_FreeValue(ctx, url);
                if (JS_IsException(hint)) JS_FreeValue(ctx, JS_GetException(ctx));
            }
            JS_FreeAtom(ctx, file);
            JS_ThrowReferenceError(ctx, "%s is not defined in ES module scope%s", identifier,
                                   !strcmp(identifier, "require") ? ", you can use import instead" : "");
            if (JS_IsString(hint) && JS_IsObject(ctx->rt->current_exception)) {
                // Keep the original JS stack. The full manifest path need
                // not fit in the engine's fixed-size printf buffer.
                JSValue error = JS_GetException(ctx);
                JSValue text = JS_GetProperty(ctx, error, JS_ATOM_message);
                JSValue message = JS_ConcatString(ctx, text, hint);
                if (!JS_IsException(message))
                    JS_SetProperty(ctx, error, JS_ATOM_message, message);
                return JS_Throw(ctx, error);
            }
            JS_FreeValue(ctx, hint);
            return JS_EXCEPTION;
        }
        JS_FreeAtom(ctx, file);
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
      "    uint8_t nm_vm_import : 2, nm_vm_body : 1; /* see lib/vm.js importPolicy */\n    int32_t nm_vm_line, nm_vm_column;")
adapt("    BOOL module_loader_has_attr;",
      "    JSContext *nm_vm_main; /* borrowed until runtime teardown */\n    JSValue (*nm_vm_before_import)(JSContext *, int);\n    BOOL module_loader_has_attr;")
adapt("static JSValue js_dynamic_import(JSContext *ctx, JSValueConst specifier, JSValueConst options)\n{", """
void nm_qjs_vm_import_hook(JSContext *main, JSValue (*hook)(JSContext *, int))
{
    main->rt->nm_vm_main = main;
    main->rt->nm_vm_before_import = hook;
}

int nm_qjs_vm_tag(JSContext *ctx, JSValueConst fn, int policy, JSAtom filename,
                  int32_t line_offset, int32_t column_offset, int body, JSValueConst loader)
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
    JS_FreeValue(ctx, b->nm_vm_loader);
    b->nm_vm_loader = JS_DupValue(ctx, loader);
    b->nm_vm_import = policy;
    b->nm_vm_body = body;
    b->nm_vm_line = line_offset;
    b->nm_vm_column = column_offset;
    if (filename != JS_ATOM_NULL && b->nm_function_ctor) {
        b->nm_function_ctor = FALSE;
        b->nm_generated = FALSE;
    }
    if (filename != JS_ATOM_NULL && b->has_debug) {
        JS_FreeAtom(ctx, b->debug.filename);
        b->debug.filename = JS_DupAtom(ctx, filename);
    }
    for (int i = 0; i < b->cpool_count; i++) {
        if (JS_VALUE_GET_TAG(b->cpool[i]) == JS_TAG_FUNCTION_BYTECODE &&
            nm_qjs_vm_tag(ctx, b->cpool[i], policy, filename, line_offset, column_offset, body, loader) < 0)
            return -1;
    }
    return 0;
}

static JSValue js_dynamic_import(JSContext *ctx, JSValueConst specifier, JSValueConst options)
{""")

# Direct eval retains the VM script's loader and referrer. Indirect eval
# and Function constructors inherit the context loader.
adapt("    /* Could add a flag to avoid resolution if necessary */", """
    if (eval_type == JS_EVAL_TYPE_DIRECT || eval_type == JS_EVAL_TYPE_INDIRECT) {
        JSStackFrame *caller = ctx->rt->current_stack_frame;
        if (caller && eval_type == JS_EVAL_TYPE_INDIRECT)
            caller = caller->prev_frame;
        JSFunctionBytecode *owner = caller ? JS_GetFunctionBytecode(caller->cur_func) : NULL;
        if ((owner && owner->nm_vm_import) || ctx->nm_vm_policy) {
            int direct = eval_type == JS_EVAL_TYPE_DIRECT && owner && owner->nm_vm_import;
            int policy = direct ? owner->nm_vm_import : (ctx->nm_vm_policy ? ctx->nm_vm_policy : 1);
            JSValueConst loader = direct ? owner->nm_vm_loader : ctx->nm_vm_loader;
            JSAtom name = direct && owner->has_debug ? owner->debug.filename : JS_ATOM_NULL;
            if (nm_qjs_vm_tag(ctx, fun_obj, policy, name, 0, 0, 0, loader) < 0) {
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
    if (source && JS_IsObject(source->nm_vm_loader)) {
        JSValueConst inputs[5] = { specifier_str, attributes, resolving_funcs[0], resolving_funcs[1],
                                   JS_NewBool(ctx, source_phase) };
        ret = JS_Call(ctx, source->nm_vm_loader, JS_UNDEFINED, 5, inputs);
        if (JS_IsException(ret))
            goto nm_reject_import;
        JS_FreeValue(ctx, ret);
        goto done;
    }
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

// Ambiguous source can enter through a synthetic CommonJS import, then
// request ESM evaluation for its own URL. Never compile a second record
// while the first is evaluating, and preserve its original failed job.
int nm_qjs_cjs_reentry(JSContext *ctx, JSValueConst name)
{
    JSAtom atom = JS_ValueToAtom(ctx, name);
    if (atom == JS_ATOM_NULL) return -1;
    JSModuleDef *m = js_find_loaded_module(ctx, atom);
    JS_FreeAtom(ctx, atom);
    if (!m || !m->nm_commonjs) return 0;
    if (m->eval_has_exception) {
        JS_Throw(ctx, JS_DupValue(ctx, m->eval_exception));
        return -1;
    }
    return m->status == JS_MODULE_STATUS_EVALUATING;
}

int nm_qjs_has_module(JSContext *ctx, JSValueConst name, int evaluating, JSValueConst type)
{
    JSAtom atom = JS_ValueToAtom(ctx, name);
    if (atom == JS_ATOM_NULL)
        return -1;
    JSAtom kind = JS_ATOM_NULL;
    if (!JS_IsUndefined(type) && (kind = JS_ValueToAtom(ctx, type)) == JS_ATOM_NULL) {
        JS_FreeAtom(ctx, atom);
        return -1;
    }
    JSModuleDef *m = nm_find_typed_module(ctx, atom, kind);
    JS_FreeAtom(ctx, kind);
    int found = m && (!evaluating || (!m->init_func && m->status == JS_MODULE_STATUS_EVALUATING));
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
# Node's synchronous hooks run during import(), including a recursive
# resolve of static dependencies. Only evaluation belongs in a job: calling
# js_evaluate_module() again from its own stack is invalid. Transfer a
# retained module value (or the thrown exception) to the pending job.
adapt("""static void JS_LoadModuleInternal(JSContext *ctx, const char *basename,
                                  const char *filename,
                                  JSValueConst *resolving_funcs,
                                  JSValueConst attributes)
{
    JSValue evaluate_promise;
    JSModuleDef *m;
    JSValue ret, err, func_obj, evaluate_resolving_funcs[2];
    JSValueConst func_data[3];

    m = js_host_resolve_imported_module(ctx, basename, filename, attributes);
    if (!m)
        goto fail;

    if (js_resolve_module(ctx, m) < 0) {
        js_free_modules(ctx, JS_FREE_MODULE_NOT_RESOLVED);
        goto fail;
    }
""", """
static JSModuleDef *nm_resolve_module(JSContext *ctx, const char *basename,
                                      const char *filename, JSValueConst attributes)
{
    JSModuleDef *m = js_host_resolve_imported_module(ctx, basename, filename, attributes);
    if (m && js_resolve_module(ctx, m) < 0) {
        js_free_modules(ctx, JS_FREE_MODULE_NOT_RESOLVED);
        return NULL;
    }
    return m;
}

static void nm_evaluate_module(JSContext *ctx, JSModuleDef *m, JSValueConst *resolving_funcs)
{
    JSValue evaluate_promise;
    JSValue ret, err, func_obj, evaluate_resolving_funcs[2];
    JSValueConst func_data[3];
    if (!m)
        goto fail;
""")
adapt("""    JS_LoadModuleInternal(ctx, basename, filename,
                          (JSValueConst *)resolving_funcs, JS_UNDEFINED);""",
      """    JSModuleDef *m = nm_resolve_module(ctx, basename, filename, JS_UNDEFINED);
    nm_evaluate_module(ctx, m, (JSValueConst *)resolving_funcs);""")
adapt("static JSValue js_dynamic_import_job(JSContext *ctx,", """
static JSValue nm_dynamic_evaluate(JSContext *ctx, int argc, JSValueConst *argv)
{
    if (JS_VALUE_GET_TAG(argv[2]) != JS_TAG_MODULE)
        return JS_Call(ctx, argv[1], JS_UNDEFINED, 1, argv + 2);
    nm_evaluate_module(ctx, JS_VALUE_GET_PTR(argv[2]), argv);
    return JS_UNDEFINED;
}

static JSValue nm_dynamic_prepare(JSContext *ctx,""")
adapt("""    JS_LoadModuleInternal(ctx, basename, filename,
                          resolving_funcs, attributes);
    JS_FreeCString(ctx, filename);""", """
    JSModuleDef *m = nm_resolve_module(ctx, basename, filename, attributes);
    JSValueConst args[3] = { resolving_funcs[0], resolving_funcs[1],
                             m ? JS_NewModuleValue(ctx, m) : JS_GetException(ctx) };
    int queued = JS_EnqueueJob(ctx, nm_dynamic_evaluate, 3, args);
    JS_FreeValue(ctx, args[2]);
    JS_FreeCString(ctx, filename);
    if (queued < 0)
        goto exception;""")
adapt("""    /* cannot run JS_LoadModuleInternal synchronously because it would
       cause an unexpected recursion in js_evaluate_module() */
    JS_EnqueueJob(ctx, js_dynamic_import_job, 5, args);""", """
    /* A VM import creates its promise in the calling realm, but the
       default loader owns the module identity, evaluation and cache. */
    JSContext *loader = source && source->nm_vm_import == 3 && ctx->rt->nm_vm_main
        ? ctx->rt->nm_vm_main : ctx;
    int handled = ctx->rt->nm_async_import ? ctx->rt->nm_async_import(loader, args) : 0;
    if (handled < 0)
        goto nm_reject_import;
    if (!handled)
        nm_dynamic_prepare(loader, 5, args);
    extern JSValue nm_trace_dynamic_import(JSContext *, JSValueConst, JSValueConst, JSValueConst);
    ret = nm_trace_dynamic_import(loader, promise, specifier_str, basename_val);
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

adapt("""        return js_parse_error(s, "expecting '%c'", ';');""", """
        if (s->is_module && s->token.val == TOK_IDENT) {
            char buf[ATOM_GET_STR_BUF_SIZE];
            return js_parse_error(s, "Unexpected identifier '%s'",
                                  JS_AtomGetStr(s->ctx, buf, sizeof(buf), s->token.u.ident.atom));
        }
        return js_parse_error(s, "expecting '%c'", ';');""")

# Use the request spelling in link diagnostics, including indirect exports.
# The resolved URL belongs to the module map, not the import declaration.
start = source.index("static void js_resolve_export_throw_error(")
end = source.index("typedef enum {", start)
diagnostics = source[start:end]
adapt(diagnostics, diagnostics.replace("JSModuleDef *m,", "JSAtom request,")
                              .replace("m->module_name", "request"))
adapt("js_resolve_export_throw_error(ctx, res, m, atom);",
      "js_resolve_export_throw_error(ctx, res, m->module_name, atom);")
adapt("js_resolve_export_throw_error(ctx, res, m, en->export_name);",
      "js_resolve_export_throw_error(ctx, res, m->module_name, en->export_name);")
# Keep the statement location for the CJS named-import hint. The parser,
# rather than a search through the source, determines the offending line.
adapt("    BOOL module_loader_has_attr;",
      "    JSValue (*nm_cjs_error)(JSContext *, JSValueConst *);\n    JSValue (*nm_package_hint)(JSContext *, JSValueConst *);\n    BOOL module_loader_has_attr;")
for kind, entry in [("import", "JSImportEntry"), ("export", "JSExportEntry")]:
    start = f"typedef struct {entry} {{"
    adapt(start, start + "\n    int nm_line;")
    start = "static __exception int js_parse_" + kind + "(JSParseState *s)\n{"
    adapt(start, start + """
    int nm_column;
    int nm_line = 1 + get_line_col_cached(&s->get_line_col_cache, &nm_column, s->token.ptr);""")
adapt("                me->export_type = JS_EXPORT_TYPE_INDIRECT;\n                me->u.req_module_idx = idx;",
      """                me->export_type = JS_EXPORT_TYPE_INDIRECT;
                me->u.req_module_idx = idx;
                me->nm_line = nm_line;""")
adapt("""    for(i = first_import; i < m->import_entries_count; i++)
        m->import_entries[i].req_module_idx = idx;""", """
    for(i = first_import; i < m->import_entries_count; i++) {
        m->import_entries[i].req_module_idx = idx;
        m->import_entries[i].nm_line = nm_line;
    }""")
adapt("static void js_resolve_export_throw_error(JSContext *ctx,", """
void nm_qjs_module_diagnostics(JSRuntime *rt, JSValue (*missing)(JSContext *, JSValueConst *),
                               JSValue (*hint)(JSContext *, JSValueConst *)) {
    rt->nm_cjs_error = missing;
    rt->nm_package_hint = hint;
}
void nm_qjs_commonjs(JSModuleDef *m, int suggest) {
    m->nm_commonjs = TRUE;
    m->nm_cjs_hint = suggest;
}
static void js_resolve_export_throw_error(JSContext *ctx,""")
adapt("static JSValue js_build_module_ns(JSContext *ctx, JSModuleDef *m)", """
// V8 resolves ordinary imports in local binding name order. On a missing
// import, select the earliest missing binding without reordering QuickJS's
// indexed closure table or changing the cost of successful links.
static JSImportEntry *nm_first_missing_import(JSContext *ctx, JSModuleDef *m,
                                               JSFunctionBytecode *b, int start) {
    JSImportEntry *first = &m->import_entries[start];
    ExportedNameEntry best = { .export_name = b->closure_var[first->var_idx].var_name };
    if (best.export_name == JS_ATOM_NULL) return first;
    for (int j = start + 1; j < m->import_entries_count; ++j) {
        JSImportEntry *next = &m->import_entries[j];
        if (next->is_star) continue;
        ExportedNameEntry local = { .export_name = b->closure_var[next->var_idx].var_name };
        if (local.export_name == JS_ATOM_NULL || exported_names_cmp(&local, &best, ctx) >= 0) continue;
        JSModuleDef *resolved, *dep = m->req_module_entries[next->req_module_idx].module;
        JSExportEntry *entry;
        JSResolveResultEnum result = js_resolve_export(ctx, &resolved, &entry, dep, next->import_name);
        if (result == JS_RESOLVE_RES_EXCEPTION) return NULL;
        if (result == JS_RESOLVE_RES_NOT_FOUND) {
            first = next;
            best = local;
        }
    }
    return first;
}
static void nm_throw_import_error(JSContext *ctx, JSResolveResultEnum result,
                                  JSModuleDef *m, int index, JSAtom name, int line) {
    JSReqModuleEntry *req = &m->req_module_entries[index];
    // Only the linking job's direct imports receive CommonJS suggestions.
    // The root gets DFS index zero before descending into dependencies.
    if (result == JS_RESOLVE_RES_NOT_FOUND && m->dfs_index == 0 &&
        req->module->nm_cjs_hint && ctx->rt->nm_cjs_error) {
        JSValue args[] = { JS_AtomToString(ctx, req->module_name), JS_AtomToString(ctx, name),
                           JS_AtomToString(ctx, m->module_name), m->private_value, JS_NewInt32(ctx, line) };
        JSValue ret = ctx->rt->nm_cjs_error(ctx, args);
        for (int i = 0; i < 3; i++) JS_FreeValue(ctx, args[i]);
        if (JS_IsException(ret)) return;
        JS_FreeValue(ctx, ret);
    }
    js_resolve_export_throw_error(ctx, result, req->module_name, name);
}
static JSValue js_build_module_ns(JSContext *ctx, JSModuleDef *m)""")
adapt("js_resolve_export_throw_error(ctx, ret, m1, mi->import_name);",
      """if (ret == JS_RESOLVE_RES_NOT_FOUND) {
                        mi = nm_first_missing_import(ctx, m, p->u.func.function_bytecode, i);
                        if (!mi) goto fail;
                    }
                    nm_throw_import_error(ctx, ret, m, mi->req_module_idx, mi->import_name, mi->nm_line);""")
adapt("js_resolve_export_throw_error(ctx, ret, m, me->export_name);",
      "nm_throw_import_error(ctx, ret, m, me->u.req_module_idx, me->local_name, me->nm_line);")
adapt("        /* initialize the global variables */", """
        if (!m->has_tla)
            JS_SetModulePrivateValue(ctx, m, JS_UNDEFINED);
        /* initialize the global variables */""")

# Node's require(esm) facade is a second real module namespace. Share the
# live cells, adding only the synthetic __esModule cell before sorting.
adapt("static JSValue js_build_module_ns(JSContext *ctx, JSModuleDef *m)\n{",
      """static JSValue js_build_module_ns(JSContext *ctx, JSModuleDef *m, BOOL facade)
{
    JSAtom marker = JS_ATOM_NULL;
    JSVarRef *flag = NULL;""")
adapt("    /* sort the exported names */", """
    if (facade) {
        marker = JS_NewAtom(ctx, "__esModule");
        if (marker == JS_ATOM_NULL ||
            js_resize_array(ctx, (void **)&s->exported_names, sizeof(s->exported_names[0]),
                            &s->exported_names_size, s->exported_names_count + 1))
            goto fail;
        flag = js_create_var_ref(ctx, FALSE);
        if (!flag)
            goto fail;
        set_value(ctx, &flag->value, JS_TRUE);
        ExportedNameEntry *en = &s->exported_names[s->exported_names_count++];
        en->export_name = marker;
        en->export_type = EXPORTED_NAME_NORMAL;
        en->u.var_ref = flag;
    }

    /* sort the exported names */""")
start = source.index("static JSValue js_build_module_ns(")
end = source.index("JSValue JS_GetModuleNamespace(", start)
namespace = source[start:end]
cleanup = "    js_free(ctx, s->exported_names);"
if namespace.count(cleanup) != 2:
    raise SystemExit("QuickJS changed namespace ownership")
adapt(namespace, namespace.replace(cleanup, """    if (flag)
        free_var_ref(ctx->rt, flag);
    JS_FreeAtom(ctx, marker);
    js_free(ctx, s->exported_names);"""))
adapt("val = js_build_module_ns(ctx, m);", "val = js_build_module_ns(ctx, m, FALSE);")
source += """
// Names are already atoms in the host's export table. Keep the full name,
// including embedded NULs, through both declaration and initialization.
int nm_qjs_synthetic_binding(JSContext *ctx, JSModuleDef *m, JSAtom name,
                             JSValueConst table, int declare) {
    if (declare)
        return add_export_entry2(ctx, NULL, m, JS_ATOM_NULL, name,
                                 JS_EXPORT_TYPE_LOCAL) ? 0 : -1;
    JSExportEntry *entry = find_export_entry(ctx, m, name);
    if (!entry || !entry->u.local.var_ref) {
        JS_ThrowInternalError(ctx, "Undeclared synthetic binding");
        return -1;
    }
    JSValue value = JS_GetProperty(ctx, table, name);
    if (JS_IsException(value)) return -1;
    set_value(ctx, entry->u.local.var_ref->pvalue, value);
    return 0;
}

JSValue nm_qjs_require_facade(JSContext *ctx, JSModuleDef *m) {
    return js_build_module_ns(ctx, m, TRUE);
}
"""

# A typed request can use the very same URL as a JavaScript request, even
# inside one static import list. Keep the original URL for import.meta,
# relative resolution, diagnostics and VFS invalidation. A retained atom
# carries only the effective type, after any resolve hook override.
adapt("    JS_FreeAtomRT(rt, m->module_name);",
      "    JS_FreeAtomRT(rt, m->nm_import_type);\n    JS_FreeAtomRT(rt, m->module_name);")
adapt("static JSModuleDef *js_find_loaded_module(JSContext *ctx, JSAtom name)\n{",
      "static JSModuleDef *nm_find_typed_module(JSContext *ctx, JSAtom name, JSAtom type)\n{")
adapt("static JSModuleDef *js_host_resolve_imported_module(JSContext *ctx,", """
static JSModuleDef *js_find_loaded_module(JSContext *ctx, JSAtom name)
{
    return nm_find_typed_module(ctx, name, JS_ATOM_NULL);
}
static JSModuleDef *js_host_resolve_imported_module(JSContext *ctx,""")
adapt("""    m = js_find_loaded_module(ctx, module_name);
    if (m) {
        js_free(ctx, cname);""", """    JSAtom type = JS_ATOM_NULL;
    extern int nm_import_type(JSContext *, const char *, JSValueConst, JSAtom *);
    if (nm_import_type(ctx, cname, attributes, &type) < 0) {
        JS_FreeAtom(ctx, module_name);
        js_free(ctx, cname);
        return NULL;
    }
    m = nm_find_typed_module(ctx, module_name, type);
    if (m) {
        JS_FreeAtom(ctx, type);
        extern int nm_cached_import(JSContext *, const char *, JSValueConst);
        if (nm_cached_import(ctx, cname, attributes) < 0)
            m = NULL;
        js_free(ctx, cname);""")
adapt("    if (!rt->u.module_loader_func) {",
      "    if (!rt->u.module_loader_func) {\n        JS_FreeAtom(ctx, type);")
adapt("""        m = rt->u.module_loader_func(ctx, cname, rt->module_loader_opaque);
    }
    js_free(ctx, cname);""","""        m = rt->u.module_loader_func(ctx, cname, rt->module_loader_opaque);
    }
    if (m)
        m->nm_import_type = type;
    else
        JS_FreeAtom(ctx, type);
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
    size_t *nm_tla_offsets;
    int nm_tla_count, nm_tla_size;
    JSAtom nm_import_type;
    BOOL nm_retired : 8;
    BOOL nm_commonjs : 8;
    BOOL nm_cjs_hint : 8;
#ifdef NM_DUMP_LEAKS
    uint32_t nm_mod_id;
#endif
    BOOL has_tla : 8; /* true if func_obj contains await */""")

# Imported modules can retain direct pointers to the original definitions.
# Keep existing graphs intact until context teardown, but do not offer
# detached VFS definitions to the next import under the same path.
adapt("        if (m->module_name == name)\n            return m;",
      "        if (!m->nm_retired && m->module_name == name && m->nm_import_type == type)\n            return m;")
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

# --experimental-print-required-tla reports even unreachable awaits before
# any bytecode runs. Store parser offsets only on the module's own function.
adapt("""    JS_FreeAtomRT(rt, m->module_name);

    for(i = 0; i < m->req_module_entries_count; i++)""", """    JS_FreeAtomRT(rt, m->module_name);
    js_free_rt(rt, m->nm_tla_offsets);

    for(i = 0; i < m->req_module_entries_count; i++)""")
adapt("""static __exception int js_parse_unary(JSParseState *s, int parse_flags)
{""", """
static int nm_note_tla(JSParseState *s, const uint8_t *token)
{
    JSModuleDef *m = s->cur_func->module;
    if (!m) return 0;
    size_t offset = token - s->buf_start;
    if (m->nm_tla_count && m->nm_tla_offsets[m->nm_tla_count - 1] >= offset)
        return 0;
    if (js_resize_array(s->ctx, (void **)&m->nm_tla_offsets, sizeof(size_t),
                        &m->nm_tla_size, m->nm_tla_count + 1))
        return -1;
    m->nm_tla_offsets[m->nm_tla_count++] = offset;
    return 0;
}

static __exception int js_parse_unary(JSParseState *s, int parse_flags)
{""")
adapt("""            int pos_cont, pos_body, block_scope_level;
            BlockEnv break_entry;""", """            int pos_cont, pos_body, block_scope_level;
            const uint8_t *nm_for_token = s->token.ptr;
            BlockEnv break_entry;""")
adapt("""                is_async = TRUE;
                if (next_token(s))
                    goto fail;
                s->cur_func->has_await = TRUE;""", """                if (nm_note_tla(s, nm_for_token))
                    goto fail;
                is_async = TRUE;
                if (next_token(s))
                    goto fail;
                s->cur_func->has_await = TRUE;""")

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
        if (nm_note_tla(s, op_token_ptr))
            return -1;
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

// A CJS dependency can call require() while a parent is still being
// resolved or evaluated. Never re-enter QuickJS linking in those states.
static int nm_visit_require(JSModuleDef *m, uint64_t tag) {
    if (!m || m->status == JS_MODULE_STATUS_LINKING ||
        m->status == JS_MODULE_STATUS_EVALUATING) return 2;
    if (m->nm_visit == tag) return 0;
    m->nm_visit = tag;
    int async = m->has_tla;
    for (int i = 0; i < m->req_module_entries_count; ++i) {
        int state = nm_visit_require(m->req_module_entries[i].module, tag);
        if (state == 2) return 2;
        if (state == 1) async = 1;
    }
    return async;
}
int nm_qjs_prepare_require(JSContext *ctx, JSModuleDef *m) {
    int state = nm_visit_require(m, ++nm_module_walk);
    // Link errors take precedence over ERR_REQUIRE_ASYNC_MODULE. No user
    // code should run just because the caller attempted require().
    if (state == 1 && (js_create_module_function(ctx, m) < 0 ||
                       js_link_module(ctx, m) < 0)) return -1;
    return state;
}

void nm_qjs_keep_source(JSContext *ctx, JSModuleDef *m, JSValueConst source_text) {
    BOOL keep = m->has_tla;
    for (int i = 0; i < m->req_module_entries_count && !keep; i++) {
        JSModuleDef *dep = m->req_module_entries[i].module;
        if (dep && dep->nm_commonjs) keep = TRUE;
    }
    if (keep) JS_SetModulePrivateValue(ctx, m, JS_DupValue(ctx, source_text));
}

// Convert the original UTF-8 token offsets lazily. JavaScript columns are
// measured in UTF-16 code units, including both halves of non-BMP values.
static int nm_collect_tla(JSContext *ctx, JSModuleDef *m, uint64_t tag,
                          JSValueConst list, uint32_t *index) {
    if (!m || m->nm_visit == tag) return 0;
    m->nm_visit = tag;
    if (m->has_tla && m->nm_tla_count && JS_IsString(m->private_value)) {
        size_t n, pos = 0;
        const char *text = JS_ToCStringLen(ctx, &n, m->private_value);
        if (!text) return -1;
        const uint8_t *s = (const uint8_t *)text;
        uint32_t line = 1, col = 1;
        for (int i = 0; i < m->nm_tla_count; i++) {
            size_t offset = m->nm_tla_offsets[i];
            if (offset >= n) break;
            while (pos < offset) {
                unsigned c = s[pos++];
                if (c == 13 || c == 10 ||
                    (c == 0xe2 && pos + 1 < n && s[pos] == 0x80 &&
                     (s[pos+1] == 0xa8 || s[pos+1] == 0xa9))) {
                    if (c == 13 && pos < n && s[pos] == 10) pos++;
                    if (c == 0xe2) pos += 2;
                    line++;
                    col = 1;
                } else if ((c & 0xc0) != 0x80) {
                    col += c >= 0xf0 ? 2 : 1;
                }
            }
            JSValue item = JS_NewArray(ctx);
            if (JS_IsException(item) ||
                JS_DefinePropertyValueUint32(ctx, item, 0, JS_AtomToString(ctx, m->module_name), JS_PROP_C_W_E) < 0 ||
                JS_DefinePropertyValueUint32(ctx, item, 1, JS_DupValue(ctx, m->private_value), JS_PROP_C_W_E) < 0 ||
                JS_DefinePropertyValueUint32(ctx, item, 2, JS_NewUint32(ctx, line), JS_PROP_C_W_E) < 0 ||
                JS_DefinePropertyValueUint32(ctx, item, 3, JS_NewUint32(ctx, col), JS_PROP_C_W_E) < 0) {
                JS_FreeValue(ctx, item);
                JS_FreeCString(ctx, text);
                return -1;
            }
            if (JS_DefinePropertyValueUint32(ctx, list, (*index)++, item, JS_PROP_C_W_E) < 0) {
                JS_FreeCString(ctx, text);
                return -1;
            }
        }
        JS_FreeCString(ctx, text);
    }
    // The ESM loader visits the most recently enqueued dependency first.
    for (int i = m->req_module_entries_count; i-- > 0;)
        if (nm_collect_tla(ctx, m->req_module_entries[i].module, tag, list, index) < 0)
            return -1;
    return 0;
}

JSValue nm_qjs_required_tla(JSContext *ctx, JSModuleDef *m) {
    JSValue list = JS_NewArray(ctx);
    uint32_t count = 0;
    if (JS_IsException(list)) return list;
    if (nm_collect_tla(ctx, m, ++nm_module_walk, list, &count) < 0) {
        JS_FreeValue(ctx, list);
        return JS_EXCEPTION;
    }
    return list;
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
source = adapt_buffers(source)
adapt_vm_jobs(adapt)
vm_modules = adapt_vm_modules(adapt)
source += "\n" + vm_modules
Path(sys.argv[2]).write_text(adapt_lengths(adapt_dates(adapt_strings(source))))
