"""Keep Atomics.wait interruptible in every realm of a pinned QuickJS runtime."""


def adapt_worker(source: str) -> str:
    start = "static JSValue js_atomics_wait(JSContext *ctx,"
    end = "static JSValue js_atomics_notify(JSContext *ctx,"
    if source.count(start) != 1 or source.count(end) != 1:
        raise SystemExit("QuickJS Atomics.wait changed; review worker interruption")
    first = source.index(start)
    last = source.index(end, first)
    wait = source[first:last]

    def replace(old: str, new: str) -> None:
        nonlocal wait
        if wait.count(old) != 1:
            raise SystemExit("QuickJS Atomics.wait changed; review " + old)
        wait = wait.replace(old, new)

    # Compare atomically with stores happening on another worker.
    for width in ("32", "64"):
        replace(f"res = *(int{width}_t *)ptr != v;",
                f"res = atomic_load((_Atomic(int{width}_t) *)ptr) != v;")

    replace("    pthread_cond_init(&waiter->cond, NULL);", """
    clockid_t wait_clock = CLOCK_REALTIME;
    pthread_condattr_t attributes;
    ret = pthread_condattr_init(&attributes);
    if (ret == 0) {
#ifdef __linux__
        if (pthread_condattr_setclock(&attributes, CLOCK_MONOTONIC) == 0)
            wait_clock = CLOCK_MONOTONIC;
#endif
        ret = pthread_cond_init(&waiter->cond, &attributes);
        pthread_condattr_destroy(&attributes);
    }
    if (ret != 0) {
        pthread_mutex_unlock(&js_atomics_mutex);
        return JS_ThrowInternalError(ctx, "Cannot initialize Atomics.wait");
    }""")

    # Stay in QuickJS's waiter list throughout. Calling wait repeatedly from
    # JS would introduce gaps where notify() could miss a blocked worker, and
    # would convert the value/index repeatedly. A notification always wins
    # over a simultaneous timer wake while the queue mutex is held.
    old_start = "    if (timeout == INT64_MAX) {"
    old_end = "    if (waiter->linked)"
    if (wait.count(old_start) != 1 or wait.count(old_end) != 1 or
            wait.count("pthread_cond_wait(") != 1 or
            wait.count("pthread_cond_timedwait(") != 1):
        raise SystemExit("QuickJS wait registration changed; review worker interruption")
    replace(wait[wait.index(old_start):wait.index(old_end)], """
    struct timespec deadline;
    if (timeout != INT64_MAX) {
        clock_gettime(wait_clock, &deadline);
        deadline.tv_sec += timeout / 1000;
        deadline.tv_nsec += (timeout % 1000) * 1000000;
        if (d > 0) deadline.tv_nsec += (long)((d - (double)timeout) * 1000000.0);
        if (deadline.tv_nsec >= 1000000000) {
            deadline.tv_nsec -= 1000000000;
            deadline.tv_sec++;
        }
    }
    for (;;) {
        JSRuntime *rt = ctx->rt;
        if (rt->interrupt_handler && rt->interrupt_handler(rt, rt->interrupt_opaque)) {
            ret = EINTR;
            break;
        }
        clock_gettime(wait_clock, &ts);
        if (timeout != INT64_MAX &&
            (ts.tv_sec > deadline.tv_sec ||
             (ts.tv_sec == deadline.tv_sec && ts.tv_nsec >= deadline.tv_nsec))) {
            ret = ETIMEDOUT;
            break;
        }
        ts.tv_nsec += 16000000;
        if (ts.tv_nsec >= 1000000000) {
            ts.tv_nsec -= 1000000000;
            ts.tv_sec++;
        }
        if (timeout != INT64_MAX &&
            (ts.tv_sec > deadline.tv_sec ||
             (ts.tv_sec == deadline.tv_sec && ts.tv_nsec > deadline.tv_nsec)))
            ts = deadline;
        ret = pthread_cond_timedwait(&waiter->cond, &js_atomics_mutex, &ts);
        if (!waiter->linked) {
            ret = 0;
            break;
        }
        if (ret != 0 && ret != ETIMEDOUT) break;
    }
""")
    replace("    pthread_cond_destroy(&waiter->cond);", """
    pthread_cond_destroy(&waiter->cond);
    if (ret == EINTR) {
        JS_ThrowInterrupted(ctx);
        return JS_EXCEPTION;
    }
    if (ret != 0 && ret != ETIMEDOUT)
        return JS_ThrowInternalError(ctx, "Atomics.wait failed");""")
    return source[:first] + wait + source[last:]
