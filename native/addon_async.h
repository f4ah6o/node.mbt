struct napi_deferred__ {
    napi_env env;
    napi_deferred next;
    napi_deferred *slot;
    JSValue settle[2];
};

struct napi_async_context__ {
    napi_env env;
    napi_async_context next;
    napi_async_context *slot;
    JSValue resource;
};

struct napi_callback_scope__ {
    napi_callback_scope previous;
    JSValue resource;
    JSValue previous_frame;
};

struct napi_async_work__ {
    napi_env env;
    napi_async_work next;
    napi_async_work *slot;
    uv_work_t request;
    napi_async_context context;
    napi_async_execute_callback execute;
    napi_async_complete_callback complete;
    void *data;
    napi_status outcome;
    bool queued;
    bool finished;
};

static void delete_deferred(napi_deferred deferred) {
    *deferred->slot = deferred->next;
    if (deferred->next) deferred->next->slot = deferred->slot;
    JS_FreeValue(deferred->env->ctx, deferred->settle[0]);
    JS_FreeValue(deferred->env->ctx, deferred->settle[1]);
    free(deferred);
}

NAPI(napi_create_promise)(napi_env env, napi_deferred *out, napi_value *promise) {
    CHECK();
    REQUIRE(out && promise);
    napi_deferred deferred = calloc(1, sizeof(*deferred));
    EXPECT(deferred, napi_generic_failure);
    JSValue value = JS_NewPromiseCapability(env->ctx, deferred->settle);
    if (JS_IsException(value)) {
        free(deferred);
        return save_exception(env);
    }
    deferred->env = env;
    deferred->next = env->deferred;
    deferred->slot = &env->deferred;
    if (deferred->next) deferred->next->slot = &deferred->next;
    env->deferred = deferred;
    napi_status rc = value_out(env, value, promise);
    if (rc != napi_ok) delete_deferred(deferred);
    else *out = deferred;
    return rc;
}

static napi_status settle(napi_env env, napi_deferred deferred, napi_value value, int reject) {
    CHECK();
    REQUIRE(value && deferred && deferred->env == env);
    JSValue result = JS_Call(env->ctx, deferred->settle[reject], JS_UNDEFINED, 1, &VALUE(value));
    delete_deferred(deferred);
    return optional_out(env, result, NULL);
}

NAPI(napi_resolve_deferred)(napi_env env, napi_deferred deferred, napi_value value) {
    return settle(env, deferred, value, 0);
}

NAPI(napi_reject_deferred)(napi_env env, napi_deferred deferred, napi_value value) {
    return settle(env, deferred, value, 1);
}

NAPI(napi_async_init)(napi_env env, napi_value owner, napi_value name, napi_async_context *out) {
    CHECK();
    REQUIRE(out && name && (!owner || JS_IsObject(VALUE(owner))));
    napi_async_context context = calloc(1, sizeof(*context));
    EXPECT(context, napi_generic_failure);
    JSValue args[] = {VALUE(name), owner ? VALUE(owner) : JS_UNDEFINED};
    context->resource = invoke(env, "asyncResource", 2, args);
    if (JS_IsException(context->resource)) {
        free(context);
        return save_exception(env);
    }
    context->env = env;
    context->next = env->async_contexts;
    context->slot = &env->async_contexts;
    if (context->next) context->next->slot = &context->next;
    env->async_contexts = context;
    *out = context;
    OK();
}

NAPI(napi_async_destroy)(napi_env env, napi_async_context context) {
    OWNER();
    REQUIRE(context && context->env == env);
    *context->slot = context->next;
    if (context->next) context->next->slot = context->slot;
    JSValue result = env->closing ? JS_UNDEFINED : invoke(env, "asyncDestroy", 1, &context->resource);
    JS_FreeValue(env->ctx, context->resource);
    free(context);
    return optional_out(env, result, NULL);
}

NAPI(napi_open_callback_scope)(napi_env env, napi_value owner, napi_async_context context,
                                napi_callback_scope *out) {
    CHECK();
    REQUIRE(out && (!context || context->env == env));
    napi_callback_scope scope = calloc(1, sizeof(*scope));
    EXPECT(scope, napi_generic_failure);
    scope->previous_frame = scope->resource = JS_UNDEFINED;
    if (context) {
        scope->resource = JS_DupValue(env->ctx, context->resource);
        scope->previous_frame = invoke(env, "asyncEnter", 1, &context->resource);
        if (JS_IsException(scope->previous_frame)) {
            JS_FreeValue(env->ctx, scope->resource);
            free(scope);
            return save_exception(env);
        }
    }
    scope->previous = env->callback_scopes;
    env->callback_scopes = scope;
    *out = scope;
    OK();
}

NAPI(napi_close_callback_scope)(napi_env env, napi_callback_scope scope) {
    OWNER();
    REQUIRE(scope);
    EXPECT(scope == env->callback_scopes, napi_callback_scope_mismatch);
    env->callback_scopes = scope->previous;
    JSValue args[] = {scope->resource, scope->previous_frame};
    JSValue result = JS_IsUndefined(scope->resource) ? JS_UNDEFINED : invoke(env, "asyncLeave", 2, args);
    JS_FreeValue(env->ctx, scope->resource);
    JS_FreeValue(env->ctx, scope->previous_frame);
    free(scope);
    return optional_out(env, result, NULL);
}

NAPI(napi_make_callback)(napi_env env, napi_async_context context, napi_value receiver, napi_value fn,
                          size_t argc, const napi_value *argv, napi_value *result) {
    CHECK();
    napi_callback_scope scope;
    napi_status rc = napi_open_callback_scope(env, NULL, context, &scope);
    if (rc != napi_ok) return rc;
    rc = napi_call_function(env, receiver, fn, argc, argv, result);
    napi_status closed = napi_close_callback_scope(env, scope);
    return status(env, rc == napi_ok ? closed : rc);
}

// Queue native completions through the host so nextTick and Promise jobs run
// between them. The private function-data object is never exposed to guests.
typedef struct {
    void (*run)(void *);
    void *data;
} Ticket;

static JSValue dispatch_ticket(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv,
                               int magic, JSValue *data) {
    Ticket *ticket = JS_GetOpaque(data[0], ticket_class);
    ticket->run(ticket->data);
    return JS_UNDEFINED;
}

static void free_ticket(JSRuntime *rt, JSValue value) {
    free(JS_GetOpaque(value, ticket_class));
}

static void queue_ticket(napi_env env, void (*run)(void *), void *data) {
    JSValue token = JS_NewObjectClass(env->ctx, ticket_class);
    if (!JS_IsException(token)) {
        Ticket *ticket = malloc(sizeof(*ticket));
        if (ticket) {
            *ticket = (Ticket){run, data};
            JS_SetOpaque(token, ticket);
            JSValue fn = JS_NewCFunctionData(env->ctx, dispatch_ticket, 0, 0, 1, &token);
            JS_FreeValue(env->ctx, token);
            if (!JS_IsException(fn)) {
                nm_enqueue(env->ctx, fn, 0, NULL);
                JS_FreeValue(env->ctx, fn);
                return;
            }
        } else {
            JS_FreeValue(env->ctx, token);
            JS_ThrowOutOfMemory(env->ctx);
        }
    }
    save_exception(env);
    report_exception(env);
    run(data);
}

static void execute_work(uv_work_t *request) {
    napi_async_work work = request->data;
    // Only the native payload crosses the libuv thread boundary. API calls
    // that would touch JS values reject this non-owner thread in OWNER().
    work->execute(work->env, work->data);
}

static void complete_work(void *data) {
    napi_async_work work = data;
    napi_env env = work->env;
    work->queued = false;
    work->finished = true;
    HandleScope scope;
    napi_callback_scope callback = NULL;
    open_scope(env, &scope);
    if (!env->closing) napi_open_callback_scope(env, NULL, work->context, &callback);
    // An add-on normally deletes the work inside this callback.
    work->complete(env, work->outcome, work->data);
    if (callback) napi_close_callback_scope(env, callback);
    report_exception(env);
    close_scope(env, &scope);
}

static void after_work(uv_work_t *request, int result) {
    napi_async_work work = request->data;
    work->outcome = result == 0 ? napi_ok : result == UV_ECANCELED ? napi_cancelled : napi_generic_failure;
    if (work->env->closing) complete_work(work);
    else queue_ticket(work->env, complete_work, work);
}

NAPI(napi_create_async_work)(napi_env env, napi_value owner, napi_value name,
                              napi_async_execute_callback execute, napi_async_complete_callback complete,
                              void *data, napi_async_work *out) {
    CHECK();
    REQUIRE(name && execute && complete && out);
    EXPECT(!env->closing, napi_closing);
    napi_async_work work = calloc(1, sizeof(*work));
    EXPECT(work, napi_generic_failure);
    napi_status rc = napi_async_init(env, owner, name, &work->context);
    if (rc != napi_ok) {
        free(work);
        return rc;
    }
    work->env = env;
    work->execute = execute;
    work->complete = complete;
    work->data = data;
    work->request.data = work;
    work->next = env->work;
    work->slot = &env->work;
    if (work->next) work->next->slot = &work->next;
    env->work = work;
    *out = work;
    OK();
}

NAPI(napi_queue_async_work)(node_api_basic_env env, napi_async_work work) {
    OWNER();
    REQUIRE(work && work->env == env);
    EXPECT(!env->closing, napi_closing);
    EXPECT(!work->queued && !work->finished, napi_generic_failure);
    int rc = uv_queue_work(nm_loop(env->ctx), &work->request, execute_work, after_work);
    EXPECT(!rc, napi_generic_failure);
    work->queued = true;
    OK();
}

NAPI(napi_cancel_async_work)(node_api_basic_env env, napi_async_work work) {
    OWNER();
    REQUIRE(work && work->env == env);
    EXPECT(work->queued && !uv_cancel((uv_req_t *)&work->request), napi_generic_failure);
    OK();
}

NAPI(napi_delete_async_work)(napi_env env, napi_async_work work) {
    OWNER();
    REQUIRE(work && work->env == env);
    EXPECT(!work->queued, napi_generic_failure);
    *work->slot = work->next;
    if (work->next) work->next->slot = work->slot;
    napi_status rc = napi_async_destroy(env, work->context);
    free(work);
    return rc;
}

NAPI(napi_fatal_exception)(napi_env env, napi_value exception) {
    CHECK();
    REQUIRE(exception);
    env->exception = JS_DupValue(env->ctx, VALUE(exception));
    env->pending = true;
    report_exception(env);
    OK();
}

void NAPI_CDECL napi_fatal_error(const char *where, size_t where_size,
                                 const char *message, size_t message_size) {
    fputs("FATAL ERROR: ", stderr);
    if (where) {
        fwrite(where, 1, where_size == NAPI_AUTO_LENGTH ? strlen(where) : where_size, stderr);
        fputc(' ', stderr);
    }
    if (message) fwrite(message, 1, message_size == NAPI_AUTO_LENGTH ? strlen(message) : message_size, stderr);
    fputc('\n', stderr);
    abort();
}

typedef struct ThreadCall {
    struct ThreadCall *next;
    void *data;
} ThreadCall;

struct napi_threadsafe_function__ {
    napi_env env;
    napi_threadsafe_function next;
    napi_threadsafe_function *slot;
    uv_async_t wake;
    uv_mutex_t gate;
    uv_cond_t space;
    ThreadCall *first, *last;
    size_t count, maximum, threads;
    bool queued, aborted, closed;
    JSValue fn;
    napi_async_context async;
    napi_threadsafe_function_call_js call_js;
    void *context;
    void *finalize_data;
    napi_finalize finalize;
};

// The native queue is separately owned by the loop and by the acquired
// producer threads. A producer finishing after an unref'ed environment has
// shut down must not touch the loop or the freed JavaScript context.
static void free_tsfn(napi_threadsafe_function fn) {
    uv_cond_destroy(&fn->space);
    uv_mutex_destroy(&fn->gate);
    free(fn);
}

static void tsfn_closed(uv_handle_t *handle) {
    napi_threadsafe_function fn = handle->data;
    napi_env env = fn->env;
    *fn->slot = fn->next;
    if (fn->next) fn->next->slot = fn->slot;
    call_finalize(env, fn->finalize, fn->finalize_data, fn->context);
    napi_async_destroy(env, fn->async);
    JS_FreeValue(env->ctx, fn->fn);
    uv_mutex_lock(&fn->gate);
    fn->closed = true;
    fn->env = NULL;
    bool done = !fn->threads;
    uv_mutex_unlock(&fn->gate);
    if (done) free_tsfn(fn);
}

static void tsfn_close(napi_threadsafe_function fn) {
    uv_mutex_lock(&fn->gate);
    fn->aborted = true;
    uv_cond_broadcast(&fn->space);
    ThreadCall *pending = fn->first;
    fn->first = fn->last = NULL;
    fn->count = 0;
    uv_mutex_unlock(&fn->gate);
    while (pending) {
        ThreadCall *next = pending->next;
        if (fn->call_js) fn->call_js(NULL, NULL, fn->context, pending->data);
        free(pending);
        pending = next;
    }
    uv_handle_t *handle = (uv_handle_t *)&fn->wake;
    if (!uv_is_closing(handle)) uv_close(handle, tsfn_closed);
}

static void dispatch_tsfn(void *data) {
    napi_threadsafe_function fn = data;
    napi_env env = fn->env;
    fn->queued = false;
    for (unsigned i = 0; i < 128; ++i) {
        uv_mutex_lock(&fn->gate);
        ThreadCall *call = fn->first;
        if (fn->aborted || !call) {
            bool closing = fn->aborted || !fn->threads;
            uv_mutex_unlock(&fn->gate);
            if (closing) tsfn_close(fn);
            return;
        }
        fn->first = call->next;
        if (!fn->first) fn->last = NULL;
        --fn->count;
        if (fn->maximum) uv_cond_signal(&fn->space);
        uv_mutex_unlock(&fn->gate);

        HandleScope scope;
        napi_callback_scope callback = NULL;
        napi_value js = NULL;
        open_scope(env, &scope);
        napi_open_callback_scope(env, NULL, fn->async, &callback);
        if (!JS_IsUndefined(fn->fn)) value_out(env, JS_DupValue(env->ctx, fn->fn), &js);
        if (fn->call_js) fn->call_js(env, js, fn->context, call->data);
        else if (js) {
            JSValue result = JS_Call(env->ctx, VALUE(js), JS_UNDEFINED, 0, NULL);
            optional_out(env, result, NULL);
        }
        if (callback) napi_close_callback_scope(env, callback);
        report_exception(env);
        close_scope(env, &scope);
        free(call);
    }
    uv_async_send(&fn->wake);
}

static void tsfn_ready(uv_async_t *handle) {
    napi_threadsafe_function fn = handle->data;
    if (!fn->queued && !fn->env->closing) {
        fn->queued = true;
        queue_ticket(fn->env, dispatch_tsfn, fn);
    }
}

NAPI(napi_create_threadsafe_function)(napi_env env, napi_value callback, napi_value owner,
                                     napi_value name, size_t maximum, size_t threads,
                                     void *finalize_data, napi_finalize finalize,
                                     void *context, napi_threadsafe_function_call_js call_js,
                                     napi_threadsafe_function *out) {
    CHECK();
    REQUIRE(name && threads && out && (callback || call_js));
    EXPECT(!callback || JS_IsFunction(env->ctx, VALUE(callback)), napi_function_expected);
    EXPECT(!env->closing, napi_closing);
    napi_threadsafe_function fn = calloc(1, sizeof(*fn));
    EXPECT(fn, napi_generic_failure);
    napi_status rc = napi_async_init(env, owner, name, &fn->async);
    if (rc != napi_ok) {
        free(fn);
        return rc;
    }
    if (uv_mutex_init(&fn->gate)) goto fail;
    if (uv_cond_init(&fn->space)) goto fail_mutex;
    if (uv_async_init(nm_loop(env->ctx), &fn->wake, tsfn_ready)) goto fail_cond;
    fn->wake.data = fn;
    fn->env = env;
    fn->threads = threads;
    fn->maximum = maximum;
    fn->fn = callback ? JS_DupValue(env->ctx, VALUE(callback)) : JS_UNDEFINED;
    fn->call_js = call_js;
    fn->context = context;
    fn->finalize_data = finalize_data;
    fn->finalize = finalize;
    fn->next = env->thread_functions;
    fn->slot = &env->thread_functions;
    if (fn->next) fn->next->slot = &fn->next;
    env->thread_functions = fn;
    *out = fn;
    OK();
fail_cond:
    uv_cond_destroy(&fn->space);
fail_mutex:
    uv_mutex_destroy(&fn->gate);
fail:
    napi_async_destroy(env, fn->async);
    free(fn);
    return status(env, napi_generic_failure);
}

NAPI(napi_get_threadsafe_function_context)(napi_threadsafe_function fn, void **out) {
    if (!fn || !out) return napi_invalid_arg;
    *out = fn->context;
    return napi_ok;
}

NAPI(napi_call_threadsafe_function)(napi_threadsafe_function fn, void *data,
                                    napi_threadsafe_function_call_mode mode) {
    if (!fn || (mode != napi_tsfn_nonblocking && mode != napi_tsfn_blocking)) return napi_invalid_arg;
    uv_mutex_lock(&fn->gate);
    while (!fn->aborted && fn->threads && fn->maximum && fn->count >= fn->maximum) {
        if (mode == napi_tsfn_nonblocking) {
            uv_mutex_unlock(&fn->gate);
            return napi_queue_full;
        }
        if (pthread_equal(fn->env->owner, pthread_self())) {
            uv_mutex_unlock(&fn->gate);
            return napi_would_deadlock;
        }
        uv_cond_wait(&fn->space, &fn->gate);
    }
    if (fn->aborted || !fn->threads) {
        // Receiving napi_closing relinquishes this caller's acquisition.
        if (fn->threads) --fn->threads;
        bool done = fn->closed && !fn->threads;
        uv_mutex_unlock(&fn->gate);
        if (done) free_tsfn(fn);
        return napi_closing;
    }
    ThreadCall *call = malloc(sizeof(*call));
    if (!call) {
        uv_mutex_unlock(&fn->gate);
        return napi_generic_failure;
    }
    *call = (ThreadCall){NULL, data};
    if (fn->last) fn->last->next = call;
    else fn->first = call;
    fn->last = call;
    ++fn->count;
    uv_async_send(&fn->wake);
    uv_mutex_unlock(&fn->gate);
    return napi_ok;
}

NAPI(napi_acquire_threadsafe_function)(napi_threadsafe_function fn) {
    if (!fn) return napi_invalid_arg;
    uv_mutex_lock(&fn->gate);
    napi_status rc = fn->aborted || !fn->threads ? napi_closing :
                     fn->threads == SIZE_MAX ? napi_generic_failure : napi_ok;
    if (rc == napi_ok) ++fn->threads;
    uv_mutex_unlock(&fn->gate);
    return rc;
}

NAPI(napi_release_threadsafe_function)(napi_threadsafe_function fn,
                                       napi_threadsafe_function_release_mode mode) {
    if (!fn || (mode != napi_tsfn_abort && mode != napi_tsfn_release)) return napi_invalid_arg;
    uv_mutex_lock(&fn->gate);
    if (!fn->threads) {
        uv_mutex_unlock(&fn->gate);
        return napi_invalid_arg;
    }
    --fn->threads;
    if (!fn->aborted && (mode == napi_tsfn_abort || !fn->threads)) {
        if (mode == napi_tsfn_abort) fn->aborted = true;
        uv_cond_broadcast(&fn->space);
        uv_async_send(&fn->wake);
    }
    bool done = fn->closed && !fn->threads;
    uv_mutex_unlock(&fn->gate);
    if (done) free_tsfn(fn);
    return napi_ok;
}

NAPI(napi_ref_threadsafe_function)(node_api_basic_env env, napi_threadsafe_function fn) {
    OWNER();
    REQUIRE(fn && fn->env == env);
    uv_ref((uv_handle_t *)&fn->wake);
    OK();
}

NAPI(napi_unref_threadsafe_function)(node_api_basic_env env, napi_threadsafe_function fn) {
    OWNER();
    REQUIRE(fn && fn->env == env);
    uv_unref((uv_handle_t *)&fn->wake);
    OK();
}
