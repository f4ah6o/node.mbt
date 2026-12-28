/* Shared libuv lifetime for cryptographic provider operations. Worker
 * functions only touch owned native storage. Completion and cancellation
 * are always processed by the originating loop. */
typedef struct CryptoWork {
    uv_work_t request;
    struct CryptoWork *next, *prev;
    JSContext *ctx;
    JSValue callback;
    const char *name;
    JSValue (*finish)(JSContext *, struct CryptoWork *);
    void (*dispose)(struct CryptoWork *);
} CryptoWork;

static _Thread_local CryptoWork *crypto_work;

static void crypto_work_done(uv_work_t *request, int status) {
    CryptoWork *work = request->data;
    if (work->next) work->next->prev = work->prev;
    if (work->prev) work->prev->next = work->next;
    else crypto_work = work->next;
    if (!JS_IsUndefined(work->callback)) {
        JSContext *ctx = work->ctx;
        JSValue args[] = { JS_NULL, JS_UNDEFINED };
        if (status < 0) {
            args[0] = nm_error(ctx, status, work->name, NULL);
        } else {
            args[1] = work->finish(ctx, work);
            if (JS_IsException(args[1])) {
                args[0] = JS_GetException(ctx);
                args[1] = JS_UNDEFINED;
            }
        }
        nm_enqueue(ctx, work->callback, 2, args);
        JS_FreeValue(ctx, args[0]);
        JS_FreeValue(ctx, args[1]);
        JS_FreeValue(ctx, work->callback);
    }
    work->dispose(work);
}

static JSValue queue_crypto_work(JSContext *ctx, CryptoWork *work, JSValueConst callback,
                                 const char *name, uv_work_cb run,
                                 JSValue (*finish)(JSContext *, CryptoWork *),
                                 void (*dispose)(CryptoWork *)) {
    work->request.data = work;
    work->name = name;
    work->ctx = ctx;
    work->finish = finish;
    work->dispose = dispose;
    int rc = uv_queue_work(nm_loop(ctx), &work->request, run, crypto_work_done);
    if (rc < 0) {
        dispose(work);
        return JS_Throw(ctx, nm_error(ctx, rc, name, NULL));
    }
    work->callback = JS_DupValue(ctx, callback);
    work->prev = NULL;
    work->next = crypto_work;
    if (work->next) work->next->prev = work;
    crypto_work = work;
    return JS_UNDEFINED;
}

void nm_shutdown_crypto(JSContext *ctx) {
    for (CryptoWork *work = crypto_work; work; work = work->next) {
        if (work->ctx != ctx) continue;
        JS_FreeValue(ctx, work->callback);
        work->callback = JS_UNDEFINED;
        uv_cancel((uv_req_t *)&work->request);
    }
}

typedef struct {
    CryptoWork work;
    size_t size;
    int ok;
    unsigned char bytes[];
} RandomBytes;

static void generate_random(uv_work_t *request) {
    RandomBytes *job = request->data;
    ERR_clear_error();
    job->ok = RAND_bytes_ex(NULL, job->bytes, job->size, 0);
    ERR_clear_error();
}

static JSValue finish_random(JSContext *ctx, CryptoWork *work) {
    RandomBytes *job = (RandomBytes *)work;
    if (job->ok != 1)
        return fail(ctx, "ERR_CRYPTO_OPERATION_FAILED", "Unable to generate random bytes");
    return JS_NewArrayBufferCopy(ctx, job->bytes, job->size);
}

static void free_random(CryptoWork *work) {
    RandomBytes *job = (RandomBytes *)work;
    OPENSSL_clear_free(job, sizeof(*job) + job->size);
}

static JSValue crypto_random_async(JSContext *ctx, JSValueConst self,
                                   int argc, JSValueConst *argv) {
    if (argc < 2 || !JS_IsFunction(ctx, argv[1]))
        return JS_ThrowTypeError(ctx, "Invalid random fill request");
    int32_t size;
    if (JS_ToInt32(ctx, &size, argv[0]) < 0) return JS_EXCEPTION;
    if (size < 0 || (size_t)size > SIZE_MAX - sizeof(RandomBytes))
        return JS_ThrowRangeError(ctx, "Invalid random fill size");
    RandomBytes *job = OPENSSL_malloc(sizeof(*job) + (size_t)size);
    if (!job) return JS_ThrowOutOfMemory(ctx);
    memset(job, 0, sizeof(*job));
    job->size = (size_t)size;
    return queue_crypto_work(ctx, &job->work, argv[1], "randomBytes", generate_random,
                             finish_random, free_random);
}
