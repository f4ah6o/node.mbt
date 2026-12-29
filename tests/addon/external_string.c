// Compile against the generated QuickJS engine, as in tests/worker/budget.c.
// This checks storage identity that cannot be observed by JavaScript.
#include "quickjs.c"
#undef malloc
#undef free

int nm_import_type(JSContext *ctx, const char *name, JSValueConst attributes, JSAtom *out) { abort(); }
int nm_cached_import(JSContext *ctx, const char *name, JSValueConst attributes) { abort(); }
JSValue nm_trace_dynamic_import(JSContext *ctx, JSValueConst promise,
                                JSValueConst specifier, JSValueConst parent) { abort(); }
uint64_t nm_gc_now(void) { abort(); }
void nm_gc_complete(void *observer, uint64_t start) { abort(); }

typedef struct {
    void *data;
    int freed;
} Payload;

static void release(void *opaque) {
    Payload *payload = opaque;
    assert(!payload->freed);
    payload->freed = 1;
    free(payload->data);
}

static void check(JSContext *ctx, int wide, int teardown) {
    // Neither allocation has room for a terminator.
    const uint16_t unicode[] = {'z', 0x03bb, 'q'};
    const uint8_t ascii[] = {'z', '8', 'q'};
    const size_t size = wide ? sizeof(unicode) : sizeof(ascii);
    Payload payload = {malloc(size), 0};
    assert(payload.data);
    memcpy(payload.data, wide ? (const void *)unicode : (const void *)ascii, size);
    void *token = NULL;
    JSValue value = nm_new_external_string(ctx, payload.data, 3, wide, release, &payload, &token);
    assert(JS_IsString(value) && token);
    JSString *string = JS_VALUE_GET_STRING(value);
    assert(string->is_external && string->len == 3);
    if (wide)
        assert(nm_chars16(string) == payload.data);
    else
        assert(nm_chars8(string) == payload.data);
    const char *expected = wide ? "z\xce\xbbq" : "z8q";
    size_t len;
    const char *bytes = JS_ToCStringLen(ctx, &len, value);
    assert(bytes && bytes != payload.data && len == strlen(expected));
    assert(!memcmp(bytes, expected, len + 1));
    JS_FreeCString(ctx, bytes);
    JSAtom key = JS_ValueToAtom(ctx, value);
    assert(key != JS_ATOM_NULL && !payload.freed);
    if (teardown) {
        nm_invalidate_external_string(token);
        release(&payload);
        JS_FreeValue(ctx, value);
    } else {
        // A single reference would normally allow in-place concatenation.
        JSValue joined = JS_ConcatString(ctx, value, JS_NewString(ctx, "!"));
        bytes = JS_ToCString(ctx, joined);
        assert(bytes && !strncmp(bytes, expected, len) && !strcmp(bytes + len, "!"));
        JS_FreeCString(ctx, bytes);
        JS_FreeValue(ctx, joined);
    }
    assert(payload.freed);
    bytes = JS_AtomToCString(ctx, key);
    assert(bytes && !strcmp(bytes, expected));
    JS_FreeCString(ctx, bytes);
    JS_FreeAtom(ctx, key);
}

int main(void) {
    JSRuntime *rt = JS_NewRuntime();
    assert(rt);
    JSContext *ctx = JS_NewContext(rt);
    assert(ctx);
    for (int wide = 0; wide < 2; wide++)
        for (int teardown = 0; teardown < 2; teardown++)
            check(ctx, wide, teardown);
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    puts("external string storage and lifetime passed");
    return 0;
}
