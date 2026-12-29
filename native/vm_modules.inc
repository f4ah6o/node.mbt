/* Compiled inside the pinned engine. Do not expose a JS_TAG_MODULE,
 * JSModuleDef pointer, or this dispatcher through the public JS module.
 * The dispatcher holds the module and its original code in GC-traced
 * function data. It accepts only sibling dispatchers as dependencies. */
void nm_qjs_vm_module_hook(JSContext *ctx,
    JSValue (*execute)(JSContext *, JSValueConst, uint32_t, JSValueConst), int (*interrupted)(void))
{
    ctx->rt->nm_vm_eval_module = execute;
    ctx->rt->nm_vm_interrupted = interrupted;
}

void nm_qjs_vm_context(JSContext *ctx, int policy, JSValueConst loader)
{
    ctx->nm_vm_policy = policy;
    ctx->nm_vm_loader = JS_DupValue(ctx, loader);
}

static JSValue nm_vm_module_op(JSContext *caller, JSValueConst self,
                               int argc, JSValueConst *args, int magic, JSValue *data);

static JSModuleDef *nm_vm_module_handle(JSContext *ctx, JSValueConst handle)
{
    JSCFunctionDataRecord *rec = JS_GetOpaque(handle, JS_CLASS_C_FUNCTION_DATA);
    if (!rec || rec->func != nm_vm_module_op || rec->data_len != 2 ||
        JS_VALUE_GET_TAG(rec->data[0]) != JS_TAG_MODULE)
        return NULL;
    JSModuleDef *m = JS_VALUE_GET_PTR(rec->data[0]);
    return m->nm_vm_realm == ctx ? m : NULL;
}

static JSValue nm_vm_requests(JSContext *ctx, JSModuleDef *m)
{
    JSValue list = JS_NewArray(ctx);
    if (JS_IsException(list)) return list;
    for (int i = 0; i < m->req_module_entries_count; i++) {
        JSReqModuleEntry *req = &m->req_module_entries[i];
        JSValue name = JS_AtomToString(ctx, req->module_name);
        if (JS_IsException(name) ||
            JS_DefinePropertyValueUint32(ctx, list, 3 * i, name, JS_PROP_C_W_E) < 0 ||
            JS_DefinePropertyValueUint32(ctx, list, 3 * i + 1,
                                         JS_DupValue(ctx, req->attributes), JS_PROP_C_W_E) < 0 ||
            JS_DefinePropertyValueUint32(ctx, list, 3 * i + 2,
                                         JS_NewBool(ctx, req->nm_source_phase), JS_PROP_C_W_E) < 0) {
            JS_FreeValue(ctx, list);
            return JS_EXCEPTION;
        }
    }
    return list;
}

static JSValue nm_vm_module_op(JSContext *caller, JSValueConst self,
                               int argc, JSValueConst *args, int magic, JSValue *data)
{
    JSModuleDef *m = JS_VALUE_GET_PTR(data[0]);
    JSContext *ctx = m->nm_vm_realm;
    int32_t op;
    if (!argc || JS_ToInt32(ctx, &op, args[0]) < 0)
        return JS_ThrowTypeError(ctx, "Missing module operation");
    switch (op) {
    case 0: /* requests */
        return nm_vm_requests(ctx, m);
    case 1: /* linkRequests. The private host record owns the graph. */
        if (m->status != JS_MODULE_STATUS_UNLINKED || m->func_created ||
            argc != m->req_module_entries_count + 1)
            break;
        for (int i = 1; i < argc; i++) {
            if (!nm_vm_module_handle(ctx, args[i]))
                return JS_ThrowTypeError(ctx, "Invalid module dependency");
        }
        for (int i = 1; i < argc; i++)
            m->req_module_entries[i-1].module = nm_vm_module_handle(ctx, args[i]);
        m->resolved = TRUE;
        return JS_UNDEFINED;
    case 2: /* instantiate */
        if (m->status != JS_MODULE_STATUS_UNLINKED || !m->resolved)
            break;
        if (js_create_module_function(ctx, m) < 0 || js_link_module(ctx, m) < 0)
            return JS_EXCEPTION;
        return JS_UNDEFINED;
    case 3: /* status */
        if (m->eval_has_exception) return JS_NewString(ctx, "errored");
        switch (m->status) {
        case JS_MODULE_STATUS_UNLINKED: return JS_NewString(ctx, "unlinked");
        case JS_MODULE_STATUS_LINKING: return JS_NewString(ctx, "linking");
        case JS_MODULE_STATUS_LINKED: return JS_NewString(ctx, "linked");
        case JS_MODULE_STATUS_EVALUATING: return JS_NewString(ctx, "evaluating");
        default: return JS_NewString(ctx, "evaluated");
        }
    case 4: /* namespace */
        if (m->status < JS_MODULE_STATUS_LINKED) break;
        return JS_GetModuleNamespace(ctx, m);
    case 5: /* evaluation error */
        return JS_DupValue(ctx, m->eval_exception);
    case 6: { /* evaluate */
        uint32_t timeout;
        if (argc < 2 || JS_ToUint32(ctx, &timeout, args[1]) < 0)
            break;
        if (m->status != JS_MODULE_STATUS_LINKED &&
            m->status != JS_MODULE_STATUS_EVALUATING_ASYNC &&
            m->status != JS_MODULE_STATUS_EVALUATED)
            break;
        if (m->eval_has_exception && m->cycle_root != m && m->cycle_root &&
            m->cycle_root->nm_vm_aborted)
            return JS_Throw(ctx, JS_NULL);
        return ctx->rt->nm_vm_eval_module(ctx, data[0], timeout, JS_UNDEFINED);
    }
    case 7:
        return JS_NewBool(ctx, m->has_tla);
    case 8: { /* setExport */
        if (argc < 3 || !m->init_func || m->status < JS_MODULE_STATUS_LINKED)
            break;
        JSAtom atom = JS_ValueToAtom(ctx, args[1]);
        if (atom == JS_ATOM_NULL) return JS_EXCEPTION;
        JSExportEntry *entry = find_export_entry(ctx, m, atom);
        JS_FreeAtom(ctx, atom);
        if (!entry || !entry->u.local.var_ref)
            return JS_FALSE;
        set_value(ctx, entry->u.local.var_ref->pvalue, JS_DupValue(ctx, args[2]));
        return JS_TRUE;
    }
    case 9: { /* createCachedData, before or after instantiation */
        if (m->init_func) break;
        size_t size;
        uint8_t *bytes = JS_WriteObject(ctx, &size, data[1], JS_WRITE_OBJ_BYTECODE);
        if (!bytes) return JS_EXCEPTION;
        JSValue cache = JS_NewArrayBufferCopy(ctx, bytes, size);
        js_free(ctx, bytes);
        return cache;
    }
    }
    return JS_ThrowTypeError(ctx, "Invalid module operation");
}

static int nm_vm_synthetic_init(JSContext *ctx, JSModuleDef *m)
{
    JSValue result = JS_Call(ctx, m->private_value, JS_UNDEFINED, 0, NULL);
    if (JS_IsException(result)) return -1;
    /* Synthetic evaluation steps run synchronously, even when a
     * callback returns a promise. Only a synchronous throw fails it. */
    JS_FreeValue(ctx, result);
    return 0;
}

static int nm_vm_module_owner(JSContext *ctx, JSValueConst code, JSModuleDef *m)
{
    if (js_check_stack_overflow(ctx->rt, 0)) {
        JS_ThrowStackOverflow(ctx);
        return -1;
    }
    JSFunctionBytecode *b = JS_VALUE_GET_PTR(code);
    if (b->nm_vm_module) return 0;
    b->nm_vm_module = m;
    js_rc(m)->ref_count++;
    for (int i = 0; i < b->cpool_count; i++) {
        if (JS_VALUE_GET_TAG(b->cpool[i]) == JS_TAG_FUNCTION_BYTECODE &&
            nm_vm_module_owner(ctx, b->cpool[i], m) < 0)
            return -1;
    }
    return 0;
}

JSValue nm_qjs_vm_module(JSContext *ctx, JSValueConst self, int argc, JSValueConst *args)
{
    if (argc < 6 || !JS_IsFunction(ctx, args[2]))
        return JS_ThrowTypeError(ctx, "Missing module inputs");
    int32_t line, column, policy;
    if (JS_ToInt32(ctx, &line, args[3]) < 0 || JS_ToInt32(ctx, &column, args[4]) < 0 ||
        JS_ToInt32(ctx, &policy, args[5]) < 0) return JS_EXCEPTION;
    const char *identifier = JS_ToCString(ctx, args[1]);
    if (!identifier) return JS_EXCEPTION;
    JSValue compiled = JS_EXCEPTION, handle = JS_EXCEPTION;
    if (JS_IsString(args[0])) {
        size_t length;
        const char *code = JS_ToCStringLen(ctx, &length, args[0]);
        if (code) {
            compiled = JS_Eval(ctx, code, length, identifier,
                               JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY | NM_VM_DEFER_LINK);
            JS_FreeCString(ctx, code);
        }
    } else {
        JSModuleDef *synthetic = JS_NewCModule(ctx, identifier, nm_vm_synthetic_init);
        if (synthetic) compiled = JS_NewModuleValue(ctx, synthetic);
    }
    JS_FreeCString(ctx, identifier);
    if (JS_IsException(compiled)) return JS_EXCEPTION;

    /* Drop the loader's reference immediately. Duplicate identifiers are
     * valid, and a future import by URL must never find a VM record. */
    JSModuleDef *m = JS_VALUE_GET_PTR(compiled);
    list_del(&m->link);
    m->link.prev = m->link.next = NULL;
    JS_FreeValue(ctx, JS_MKPTR(JS_TAG_MODULE, m));
    m->nm_vm_realm = JS_DupContext(ctx);
    JS_SetModulePrivateValue(ctx, m, JS_DupValue(ctx, args[2]));
    if (m->init_func) {
        JSPropertyEnum *props = NULL;
        uint32_t count;
        if (JS_GetOwnPropertyNames(ctx, &props, &count, args[0],
                                   JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) < 0)
            goto done;
        for (uint32_t i = 0; i < count; i++) {
            if (nm_qjs_synthetic_binding(ctx, m, props[i].atom, args[0], TRUE) < 0) {
                JS_FreePropertyEnum(ctx, props, count);
                goto done;
            }
        }
        JS_FreePropertyEnum(ctx, props, count);
        m->resolved = TRUE;
    } else {
        if (nm_qjs_vm_tag(ctx, m->func_obj, policy, JS_ATOM_NULL, line, column, FALSE,
                          argc > 6 ? args[6] : JS_UNDEFINED) < 0 ||
            nm_vm_module_owner(ctx, m->func_obj, m) < 0)
            goto done;
    }
    JSValueConst data[2] = { compiled, m->func_obj };
    handle = JS_NewCFunctionData(ctx, nm_vm_module_op, 1, 0, 2, data);
 done:
    JS_FreeValue(ctx, compiled);
    return handle;
}
