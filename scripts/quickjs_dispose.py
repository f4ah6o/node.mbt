"""Explicit resource management for the pinned QuickJS parser.

Compile each using declaration as a lexical constant followed by a protected
region covering the remaining statements in the same scope. QuickJS already
routes break, continue and return through finally subroutines. No user source
is replaced, and ordinary expressions named "using" retain their meaning.
"""


def adapt_dispose(source: str) -> str:
    def replace(marker: str, replacement: str) -> None:
        nonlocal source
        if source.count(marker) != 1:
            raise SystemExit("Review QuickJS using integration at " + marker[:65])
        source = source.replace(marker, replacement)

    def insert(marker: str, extra: str) -> None:
        replace(marker, marker + extra)

    insert("    JSValue global_obj; /* global object */", "\n    JSValue nm_resource_factory;")
    insert("    ctx->promise_ctor = JS_NULL;", "\n    ctx->nm_resource_factory = JS_UNDEFINED;")
    insert("    JS_MarkValue(rt, ctx->global_obj, mark_func);",
           "\n    JS_MarkValue(rt, ctx->nm_resource_factory, mark_func);")
    insert("    JS_FreeValue(ctx, ctx->global_obj);",
           "\n    JS_FreeValue(ctx, ctx->nm_resource_factory);")
    insert("""static __exception int js_parse_statement_or_decl(JSParseState *s,
                                                  int decl_mask);""", PARSER)
    insert("""static __exception int js_parse_statement_or_decl(JSParseState *s,
                                                  int decl_mask)
{""", """
    NMUsing *using_head = NULL;
    int using_kind = nm_using_kind(s, FALSE);
    if (using_kind < 0) return -1;
    if (using_kind) {
        if (!(decl_mask & DECL_MASK_OTHER))
            return js_parse_error(s, "using declaration outside a block");
        return nm_parse_using(s, using_kind == 2, FALSE);
    }
""")
    insert("""static __exception int js_parse_source_element(JSParseState *s)
{""", """
    int using_kind = nm_using_kind(s, FALSE);
    if (using_kind < 0) return -1;
    if (using_kind) {
        if (s->cur_func->is_eval && !s->cur_func->module)
            return js_parse_error(s, "using at script top level");
        return nm_parse_using(s, using_kind == 2, TRUE);
    }
""")
    # A resource in a classic for initializer lives until the whole loop
    # ends. In a for-of header, register and dispose once per iteration.
    replace("""            /* initial expression */
            tok = s->token.val;
            if (tok != ';') {""", """            /* initial expression */
            tok = s->token.val;
            using_kind = nm_using_kind(s, FALSE);
            if (using_kind < 0) goto fail;
            if (using_kind) {
                if (nm_bind_using(s, using_kind == 2, 0, &using_head))
                    goto fail;
                close_scopes(s, s->cur_func->scope_level, block_scope_level);
            } else if (tok != ';') {""")
    replace("""            pop_break_entry(s->cur_func);
            pop_scope(s);
        }
        break;
    case TOK_BREAK:""", """            pop_break_entry(s->cur_func);
            nm_end_list(s, using_head, TRUE);
            using_head = NULL;
            pop_scope(s);
        }
        break;
    case TOK_BREAK:""")
    replace("""fail:
    JS_FreeAtom(ctx, label_name);""", """fail:
    nm_end_list(s, using_head, FALSE);
    JS_FreeAtom(ctx, label_name);""")
    insert("    int pos_next, pos_expr;", """
    int using_kind, using_slot = -1;
    NMUsing item_scope;""")
    replace("""    tok = s->token.val;
    switch (is_let(s, DECL_MASK_OTHER)) {""", """    using_kind = nm_using_kind(s, TRUE);
    if (using_kind < 0) return -1;
    tok = using_kind ? TOK_CONST : s->token.val;
    switch (is_let(s, DECL_MASK_OTHER)) {""")
    insert("""            if (js_define_var(s, var_name, tok)) {
                JS_FreeAtom(s->ctx, var_name);
                return -1;
            }""", """
            if (using_kind) {
                if (!token_is_pseudo_keyword(s, JS_ATOM_of)) {
                    JS_FreeAtom(ctx, var_name);
                    return js_parse_error(s, "using requires for-of");
                }
                using_slot = nm_capture_using(s, using_kind == 2);
                if (using_slot < 0) {
                    JS_FreeAtom(ctx, var_name);
                    return -1;
                }
            }""")
    replace("""    emit_label(s, label_body);
    if (js_parse_statement(s))
        return -1;""", """    emit_label(s, label_body);
    if (using_kind)
        nm_begin_using(s, &item_scope, using_slot, using_kind == 2);
    if (js_parse_statement(s))
        return -1;
    if (using_kind)
        nm_end_using(s, &item_scope, TRUE);""")
    insert("""                        js_parse_error(s, "invalid switch statement");
                        goto fail;
                    }""", """
                    if (nm_using_kind(s, FALSE)) {
                        js_parse_error(s, "using in switch requires a block");
                        goto fail;
                    }""")
    return source + """
void nm_qjs_resource_factory(JSContext *ctx, JSValueConst factory)
{
    JS_FreeValue(ctx, ctx->nm_resource_factory);
    ctx->nm_resource_factory = JS_DupValue(ctx, factory);
}
"""


PARSER = r"""
static __exception int js_parse_source_element(JSParseState *s);

/* A contextual keyword with no LineTerminator before the binding. */
static BOOL nm_using_token(JSParseState *s)
{
    return s->token.val == TOK_IDENT && !s->token.u.ident.has_escape &&
           s->buf_ptr - s->token.ptr == 5 && !memcmp(s->token.ptr, "using", 5);
}

static int nm_using_kind(JSParseState *s, BOOL for_of)
{
    BOOL async = s->token.val == TOK_AWAIT;
    JSParsePos start, keyword;
    int kind = 0;
    if (!async && !nm_using_token(s))
        return 0;
    js_parse_get_pos(s, &start);
    if (async) {
        if (peek_token(s, TRUE) != TOK_IDENT) return 0;
        if (next_token(s)) return -1;
    }
    if (nm_using_token(s) && (!async || !s->got_lf)) {
        int tok = peek_token(s, TRUE);
        if (tok == TOK_IDENT || (tok == TOK_OF && !for_of)) {
            js_parse_get_pos(s, &keyword);
            if (next_token(s)) return -1;
            if (s->token.val == TOK_IDENT && !s->got_lf &&
                !s->token.u.ident.is_reserved)
                kind = async ? 2 : 1;
        }
    }
    /* Preserve an ordinary expression such as using instanceof Object,
       or await using(value), including automatic semicolon insertion. */
    JSParsePos *pos = kind ? &keyword : &start;
    if (js_parse_seek_token(s, pos)) return -1;
    s->got_lf = pos->got_lf;
    return kind;
}

typedef struct NMUsing {
    BlockEnv scope;
    int on_error, cleanup, done, slot;
    BOOL async;
    struct NMUsing *previous;
} NMUsing;

/* Input: resource on stack. Leave it there for the lexical initializer. */
static int nm_capture_using(JSParseState *s, BOOL async)
{
    JSFunctionDef *fd = s->cur_func;
    if (async && (!(fd->func_kind & JS_FUNC_ASYNC) || !fd->in_function_body))
        return js_parse_error(s, "await using outside async context");
    if (JS_IsUndefined(s->ctx->nm_resource_factory))
        return js_parse_error(s, "resource management unavailable");
    int slot = add_var(s->ctx, fd, JS_ATOM__ret_);
    emit_op(s, OP_dup);
    if (slot < 0 || emit_push_const(s, s->ctx->nm_resource_factory, FALSE) < 0)
        return -1;
    emit_op(s, OP_swap);
    emit_op(s, async ? OP_push_true : OP_push_false);
    emit_op(s, OP_call);
    emit_u16(s, 2);
    emit_op(s, OP_put_loc);
    emit_u16(s, slot);
    return slot;
}

static void nm_dispose_call(JSParseState *s, int slot, BOOL async, BOOL failure)
{
    /* Keep the original exception for rethrow when cleanup succeeds. */
    if (failure) emit_op(s, OP_dup);
    emit_op(s, OP_get_loc);
    emit_u16(s, slot);
    emit_op(s, OP_undefined);
    emit_op(s, OP_put_loc);
    emit_u16(s, slot);
    if (failure) emit_op(s, OP_swap);
    emit_op(s, OP_call);
    emit_u16(s, failure ? 1 : 0);
    if (async) {
        s->cur_func->has_await = TRUE;
        emit_op(s, OP_await);
    }
    emit_op(s, OP_drop);
}

static void nm_begin_using(JSParseState *s, NMUsing *item, int slot, BOOL async)
{
    item->slot = slot;
    item->async = async;
    item->on_error = new_label(s);
    item->cleanup = new_label(s);
    item->done = new_label(s);
    emit_goto(s, OP_catch, item->on_error);
    push_break_entry(s->cur_func, &item->scope, JS_ATOM_NULL, -1, -1, 1);
    item->scope.label_finally = item->cleanup;
}

static void nm_end_using(JSParseState *s, NMUsing *item, BOOL success)
{
    s->cur_func->top_break = item->scope.prev;
    if (!success) return;
    if (js_is_live_code(s)) {
        emit_op(s, OP_drop);
        emit_op(s, OP_undefined);
        emit_goto(s, OP_gosub, item->cleanup);
        emit_op(s, OP_drop);
        emit_goto(s, OP_goto, item->done);
    }
    emit_label(s, item->on_error);
    nm_dispose_call(s, item->slot, item->async, TRUE);
    emit_op(s, OP_throw);
    emit_label(s, item->cleanup);
    nm_dispose_call(s, item->slot, item->async, FALSE);
    emit_op(s, OP_ret);
    emit_label(s, item->done);
}

static void nm_end_list(JSParseState *s, NMUsing *head, BOOL success)
{
    while (head) {
        NMUsing *previous = head->previous;
        nm_end_using(s, head, success);
        js_free(s->ctx, head);
        head = previous;
    }
}

static int nm_bind_using(JSParseState *s, BOOL async, int flags, NMUsing **head)
{
    JSContext *ctx = s->ctx;
    do {
        if (next_token(s)) return -1;
        if (s->token.val != TOK_IDENT || s->token.u.ident.is_reserved ||
            s->token.u.ident.atom == JS_ATOM_let)
            return js_parse_error(s, "using requires a binding identifier");
        JSAtom name = JS_DupAtom(ctx, s->token.u.ident.atom);
        if (next_token(s) || js_define_var(s, name, TOK_CONST) ||
            js_parse_expect(s, '=') || js_parse_assign_expr2(s, flags)) {
            JS_FreeAtom(ctx, name);
            return -1;
        }
        set_object_name(s, name);
        int slot = nm_capture_using(s, async);
        if (slot < 0) {
            JS_FreeAtom(ctx, name);
            return -1;
        }
        emit_op(s, OP_scope_put_var_init);
        emit_atom(s, name);
        emit_u16(s, s->cur_func->scope_level);
        JS_FreeAtom(ctx, name);
        NMUsing *item = js_malloc(ctx, sizeof(*item));
        if (!item) return -1;
        item->previous = *head;
        *head = item;
        nm_begin_using(s, item, slot, async);
    } while (s->token.val == ',');
    return 0;
}

static __exception int nm_parse_using(JSParseState *s, BOOL async, BOOL source)
{
    NMUsing *head = NULL;
    if (js_check_stack_overflow(s->ctx->rt, 0))
        return js_parse_error(s, "stack overflow");
    int error = nm_bind_using(s, async, PF_IN_ACCEPTED, &head);
    if (!error) error = js_parse_expect_semi(s);
    while (!error && s->token.val != '}' && s->token.val != TOK_EOF) {
        error = source ? js_parse_source_element(s)
                       : js_parse_statement_or_decl(s, DECL_MASK_ALL);
    }
    nm_end_list(s, head, !error);
    return error;
}
"""
