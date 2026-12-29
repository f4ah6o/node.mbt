"""Give vm.Module its own resolution step and object identity in QuickJS."""

from pathlib import Path


def adapt_vm_modules(adapt):
    adapt('    int nm_vm_queues;',
          '''    int nm_vm_queues;
    int (*nm_vm_interrupted)(void);
    JSValue (*nm_vm_eval_module)(JSContext *, JSValueConst, uint32_t, JSValueConst);''')
    # VM eval and Function may run after the creating script has returned.
    # The fallback loader belongs to the realm, while the direct loader
    # belongs to bytecode and must travel with every nested function.
    adapt('    BOOL nm_vm_isolated, nm_vm_draining;',
          '    BOOL nm_vm_isolated, nm_vm_draining;\n    int nm_vm_policy;\n    JSValue nm_vm_loader;')
    adapt('    JS_MarkValue(rt, ctx->global_obj, mark_func);',
          '    JS_MarkValue(rt, ctx->nm_vm_loader, mark_func);\n    JS_MarkValue(rt, ctx->global_obj, mark_func);')
    adapt('    js_free_modules(ctx, JS_FREE_MODULE_ALL);',
          '    JS_FreeValueRT(rt, ctx->nm_vm_loader);\n    js_free_modules(ctx, JS_FREE_MODULE_ALL);')
    # The promise returned from evaluate() belongs to the host realm,
    # even if the module has a private microtask queue.
    adapt('    m->promise = JS_NewPromiseCapability(ctx, m->resolving_funcs);',
          '    JSContext *host = m->nm_vm_realm ? ctx->rt->nm_vm_main : ctx;\n'
          '    m->promise = JS_NewPromiseCapability(host, m->resolving_funcs);')
    # A deadline terminates evaluation. The public wrapper reports a
    # timeout, while the interrupted module graph records null errors and
    # leaves its inner evaluation promise unsettled.
    adapt("    if (js_inner_module_evaluation(ctx, m, 0, &stack_top, &result) < 0) {",
          """    if (js_inner_module_evaluation(ctx, m, 0, &stack_top, &result) < 0) {
        if (m->nm_vm_realm && ctx->rt->nm_vm_interrupted()) {
            m->nm_vm_aborted = TRUE;
            JS_FreeValue(ctx, result);
            result = JS_NULL;
        }""")
    adapt("        assert(m->eval_has_exception);\n        ret_val = JS_Call(ctx, m->resolving_funcs[1], JS_UNDEFINED,",
          """        assert(m->eval_has_exception);
        if (m->nm_vm_aborted)
            return JS_DupValue(ctx, m->promise);
        ret_val = JS_Call(ctx, m->resolving_funcs[1], JS_UNDEFINED,""")
    adapt_vm_phases(adapt)
    # Compile the module body without calling the application's loader.
    # Only modules created by nm_qjs_vm_module use this private flag.
    adapt('''    /* Could add a flag to avoid resolution if necessary */
    if (m) {
        m->func_obj = fun_obj;
        if (js_resolve_module(ctx, m) < 0)''',
          '''    if (m) {
        m->func_obj = fun_obj;
        if (!(flags & NM_VM_DEFER_LINK) && js_resolve_module(ctx, m) < 0)''')

    # Detached modules are owned by their handles, not the main loader's
    # map. Namespace accessors and functions exported by the module may
    # outlive the public JS instance. Retain the record while either can
    # still need a re-export, import.meta or import().
    adapt('    JSAtom nm_import_type;',
          '''    JSAtom nm_import_type;
    JSContext *nm_vm_realm;
    BOOL nm_vm_aborted;''')
    adapt('    JS_MarkValue(rt, m->private_value, mark_func);',
          '''    JS_MarkValue(rt, m->private_value, mark_func);
    if (m->nm_vm_realm)
        mark_func(rt, &m->nm_vm_realm->header);''')
    adapt('    JS_FreeValueRT(rt, m->private_value);',
          '''    JS_FreeValueRT(rt, m->private_value);
    if (m->nm_vm_realm)
        JS_FreeContext(m->nm_vm_realm);''')
    adapt('''        if (!m->has_tla)
            JS_SetModulePrivateValue(ctx, m, JS_UNDEFINED);''',
          '''        if (!m->has_tla && !m->nm_vm_realm)
            JS_SetModulePrivateValue(ctx, m, JS_UNDEFINED);''')
    adapt('    JSAtom func_name, nm_source_url;',
          '''    JSAtom func_name, nm_source_url;
    JSModuleDef *nm_vm_module;
    JSValue nm_vm_loader;''')
    adapt('''            if (b->realm)
                mark_func(rt, &b->realm->header);''',
          '''            if (b->realm)
                mark_func(rt, &b->realm->header);
            JS_MarkValue(rt, b->nm_vm_loader, mark_func);
            if (b->nm_vm_module)
                mark_func(rt, &b->nm_vm_module->header);''')
    adapt('''    if (b->realm)
        JS_FreeContext(b->realm);''',
          '''    if (b->realm)
        JS_FreeContext(b->realm);
    JS_FreeValueRT(rt, b->nm_vm_loader);
    if (b->nm_vm_module)
        JS_FreeValueRT(rt, JS_MKPTR(JS_TAG_MODULE, b->nm_vm_module));''')
    marker = 'static void js_free_module_def(JSRuntime *rt, JSModuleDef *m);'
    adapt(marker, marker + '''

static void nm_vm_namespace_finalizer(JSRuntime *rt, JSValue val)
{
    JSModuleDef *m = JS_VALUE_GET_OBJ(val)->u.opaque;
    if (m)
        JS_FreeValueRT(rt, JS_MKPTR(JS_TAG_MODULE, m));
}

static void nm_vm_namespace_mark(JSRuntime *rt, JSValueConst val,
                                 JS_MarkFunc *mark_func)
{
    JSModuleDef *m = JS_VALUE_GET_OBJ(val)->u.opaque;
    if (m)
        mark_func(rt, &m->header);
}''')
    adapt('    { JS_ATOM_Object, NULL, NULL },                             /* JS_CLASS_MODULE_NS */',
          '    { JS_ATOM_Object, nm_vm_namespace_finalizer, nm_vm_namespace_mark }, /* JS_CLASS_MODULE_NS */')
    marker = '''    obj = JS_NewObjectClass(ctx, JS_CLASS_MODULE_NS);
    if (JS_IsException(obj))
        return obj;
    p = JS_VALUE_GET_OBJ(obj);'''
    adapt(marker, marker + '''
    p->u.opaque = NULL;
    if (m->nm_vm_realm) {
        js_rc(m)->ref_count++;
        p->u.opaque = m;
    }''')
    adapt('''    if (m->func_created)
        return 0;

    is_c_module = (m->init_func != NULL);''',
          '''    if (m->func_created)
        return 0;
    if (m->nm_vm_realm && !m->resolved && m->req_module_entries_count) {
        JS_ThrowTypeError(ctx, "Missing VM module dependencies");
        return -1;
    }
    if (m->nm_vm_realm && js_check_stack_overflow(ctx->rt, 0)) {
        JS_ThrowStackOverflow(ctx);
        return -1;
    }

    is_c_module = (m->init_func != NULL);''')

    marker = '''static JSValue js_import_meta(JSContext *ctx)
{
    JSAtom filename;
    JSModuleDef *m;'''
    adapt(marker, marker + '''
    JSStackFrame *frame = ctx->rt->current_stack_frame;
    JSFunctionBytecode *b = frame ? JS_GetFunctionBytecode(frame->cur_func) : NULL;
    if (b && b->nm_vm_module) {
        m = b->nm_vm_module;
        BOOL first = JS_IsUndefined(m->meta_obj);
        JSValue meta = JS_GetImportMeta(ctx, m);
        if (first && !JS_IsException(meta)) {
            JSValue ret = JS_Call(ctx, m->private_value, JS_UNDEFINED, 1, &meta);
            if (JS_IsException(ret)) {
                JS_FreeValue(ctx, meta);
                return JS_EXCEPTION;
            }
            JS_FreeValue(ctx, ret);
        }
        return meta;
    }''')
    # All C routines below need access to the private module structures.
    # Read the checked-in implementation at generation time, never at run time.
    return (Path(__file__).resolve().parents[1] / 'native/vm_modules.inc').read_text()


def adapt_vm_phases(adapt):
    # Parse source-phase requests in a VM compilation. Use the parser's
    # normal token handling for escapes, comments and the contextual
    # keyword: 'import source from "x"' is an ordinary default import.
    adapt('typedef struct JSParseState {',
          '''#define NM_VM_DEFER_LINK (1 << 16)
#define NM_VM_SCRIPT (1 << 17)
typedef struct JSParseState {
    BOOL nm_vm_parse;''')
    adapt('    int flags = JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY;',
          '    int flags = JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY | NM_VM_SCRIPT;')
    marker = '    js_parse_init(ctx, s, input, input_len, filename);'
    adapt(marker, marker + '''
    s->nm_vm_parse = (flags & (NM_VM_DEFER_LINK | NM_VM_SCRIPT)) != 0;''')
    adapt('typedef struct JSReqModuleEntry {',
          '''typedef struct JSReqModuleEntry {
    BOOL nm_source_phase;''')
    adapt('    rme->module = NULL;', '    rme->nm_source_phase = FALSE;\n    rme->module = NULL;')
    marker = '    first_import = m->import_entries_count;'
    adapt(marker, marker + '''
    BOOL nm_source_phase = FALSE;
    if (s->nm_vm_parse && token_is_pseudo_keyword(s, JS_ATOM_source) &&
        peek_token(s, FALSE) == TOK_IDENT) {
        JSParsePos pos;
        js_parse_get_pos(s, &pos);
        if (next_token(s)) return -1;
        int lookahead = peek_token(s, FALSE);
        if (token_is_pseudo_keyword(s, JS_ATOM_from) && (lookahead == 34 || lookahead == 39)) {
            if (js_parse_seek_token(s, &pos)) return -1;
        } else {
            nm_source_phase = TRUE;
            if (s->token.val != TOK_IDENT)
                return js_parse_error(s, "identifier expected");
            if (lookahead != TOK_IDENT)
                return js_parse_error(s, "Unexpected identifier '%.*s'",
                    (int)(s->buf_ptr - s->token.ptr), s->token.ptr);
        }
    }''')
    marker = '    for(i = first_import; i < m->import_entries_count; i++) {'
    adapt(marker, '''    if (nm_source_phase) {
        if (!JS_IsUndefined(m->req_module_entries[idx].attributes))
            return js_parse_error(s, "Unexpected token 'with'");
        m->req_module_entries[idx].nm_source_phase = TRUE;
    }
''' + marker)

    # Use a private operand for import.source(). Neither the operand nor
    # any VM handles are available to JavaScript.
    adapt('    OP_SPECIAL_OBJECT_IMPORT_META,',
          '    OP_SPECIAL_OBJECT_IMPORT_META,\n    OP_SPECIAL_OBJECT_IMPORT_SOURCE,')
    adapt('                case OP_SPECIAL_OBJECT_IMPORT_META:',
          '''                case OP_SPECIAL_OBJECT_IMPORT_SOURCE:
                    *sp++ = JS_UNINITIALIZED;
                    break;
                case OP_SPECIAL_OBJECT_IMPORT_META:''')
    marker = '            if (!token_is_pseudo_keyword(s, JS_ATOM_meta))'
    adapt(marker, '''            if (s->nm_vm_parse && token_is_pseudo_keyword(s, JS_ATOM_source)) {
                if (!accept_lparen)
                    return js_parse_error(s, "invalid use of 'import.source()'");
                if (next_token(s) || js_parse_expect(s, '(') ||
                    js_parse_assign_expr(s) || js_parse_expect(s, ')'))
                    return -1;
                emit_op(s, OP_special_object);
                emit_u8(s, OP_SPECIAL_OBJECT_IMPORT_SOURCE);
                emit_op(s, OP_import);
                break;
            }
''' + marker)
    marker = '    JSValue specifier_str = JS_UNDEFINED, attributes = JS_UNDEFINED, attributes_obj = JS_UNDEFINED;'
    adapt(marker, marker + '''
    BOOL source_phase = JS_IsUninitialized(options);''')
    adapt('    if (!JS_IsUndefined(options)) {\n        if (!JS_IsObject(options)) {',
          '    if (!source_phase && !JS_IsUndefined(options)) {\n        if (!JS_IsObject(options)) {')
    adapt('    args[2] = basename_val;',
          '''    if (source_phase) {
        JS_ThrowSyntaxError(ctx, "Source phase import object is not defined");
        goto nm_reject_import;
    }
    args[2] = basename_val;''')
