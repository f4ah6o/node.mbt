// SharedArrayBuffer wrappers can outlive one another. The QuickJS shared
// memory callbacks keep one reference per wrapper, independent of JS GC.
#include "host.h"

#include <stddef.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <unicode/ucnv.h>
#include <unicode/ucnv_cb.h>
#include <unicode/ustring.h>

typedef struct {
    atomic_size_t references;
    _Alignas(max_align_t) unsigned char bytes[];
} SharedBytes;

static SharedBytes *owner(void *bytes) {
    return (SharedBytes *)((unsigned char *)bytes - offsetof(SharedBytes, bytes));
}

static void *shared_allocate(void *opaque, size_t size) {
    if (size > SIZE_MAX - sizeof(SharedBytes)) return NULL;
    SharedBytes *store = malloc(sizeof(*store) + size);
    if (!store) return NULL;
    atomic_init(&store->references, 1);
    return store->bytes;
}

static void shared_retain(void *opaque, void *bytes) {
    atomic_fetch_add_explicit(&owner(bytes)->references, 1, memory_order_relaxed);
}

static void shared_release(void *opaque, void *bytes) {
    SharedBytes *store = owner(bytes);
    if (atomic_fetch_sub_explicit(&store->references, 1, memory_order_acq_rel) == 1)
        free(store);
}

int nm_qjs_view_flags(JSValueConst value);

static JSValue view_flags(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    return JS_NewInt32(ctx, argc ? nm_qjs_view_flags(argv[0]) : -1);
}

static JSValue clone_shared(JSContext *ctx, JSValueConst self, int argc,
                            JSValueConst *argv, int shared_class) {
    // JS_GetArrayBuffer accepts ordinary detachable buffers too. Only a
    // genuine SharedArrayBuffer has storage allocated by shared_allocate.
    if (argc < 1 || JS_GetClassID(argv[0]) != (JSClassID)shared_class)
        return JS_ThrowTypeError(ctx, "Expected SharedArrayBuffer");
    size_t length;
    uint8_t *data = JS_GetArrayBuffer(ctx, &length, argv[0]);
    if (!data) return JS_EXCEPTION;
    return JS_NewArrayBuffer(ctx, data, length, NULL, NULL, 1);
}

// Check a view without materializing a JS string or copying its backing
// store. This also handles an overlong all-ASCII input to StringDecoder.
static JSValue ascii_only(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    size_t offset, length, size;
    JSValue backing = JS_GetTypedArrayBuffer(ctx, argv[0], &offset, &length, NULL);
    if (JS_IsException(backing)) return JS_EXCEPTION;
    const uint8_t *bytes = JS_GetArrayBuffer(ctx, &size, backing);
    if (!bytes) {
        JS_FreeValue(ctx, backing);
        return JS_EXCEPTION;
    }
    if (offset > size || length > size - offset) {
        JS_FreeValue(ctx, backing);
        return JS_ThrowRangeError(ctx, "Invalid byte view");
    }
    size_t i = 0;
    while (i < length && __atomic_load_n(&bytes[offset + i], __ATOMIC_RELAXED) < 128)
        i++;
    JS_FreeValue(ctx, backing);
    return JS_NewBool(ctx, i == length);
}

// No converter or callback crosses a runtime boundary. A single converter
// belongs to its TextDecoder, including the shift state of ISO-2022-JP.
static JSClassID decoder_class;
static uv_once_t decoder_once = UV_ONCE_INIT;

static void register_decoder(void) { JS_NewClassID(&decoder_class); }

static void release_decoder(JSRuntime *rt, JSValue value) {
    UConverter *converter = JS_GetOpaque(value, decoder_class);
    if (converter) ucnv_close(converter);
}

static JSValue from_unicode(JSContext *ctx, const UChar *units, int32_t count) {
    if (!count) return JS_NewStringLen(ctx, "", 0);
    int32_t size = 0;
    UErrorCode err = U_ZERO_ERROR;
    u_strToUTF8(NULL, 0, &size, units, count, &err);
    if (err != U_BUFFER_OVERFLOW_ERROR || size <= 0)
        return JS_ThrowRangeError(ctx, "TextDecoder output is too large");
    char *bytes = js_malloc(ctx, size);
    if (!bytes) return JS_EXCEPTION;
    err = U_ZERO_ERROR;
    u_strToUTF8(bytes, size, NULL, units, count, &err);
    JSValue result = U_SUCCESS(err) ? JS_NewStringLen(ctx, bytes, size) : JS_NULL;
    js_free(ctx, bytes);
    return result;
}

static JSValue decoder_index(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    UErrorCode err = U_ZERO_ERROR;
    UConverter *converter = ucnv_open(name, &err);
    JS_FreeCString(ctx, name);
    if (U_FAILURE(err)) return JS_NULL;
    ucnv_setToUCallBack(converter, UCNV_TO_U_CALLBACK_STOP, NULL, NULL, NULL, &err);
    if (U_FAILURE(err) || ucnv_getMaxCharSize(converter) != 1) {
        ucnv_close(converter);
        return JS_NULL;
    }
    UChar index[128];
    for (int i = 0; i < 128; ++i) {
        char byte = (char)(i + 128);
        const char *source = &byte;
        err = U_ZERO_ERROR;
        UChar32 code = ucnv_getNextUChar(converter, &source, source + 1, &err);
        index[i] = U_FAILURE(err) || code < 0 || code > 0xffff ? 0xfffd : (UChar)code;
    }
    ucnv_close(converter);
    return from_unicode(ctx, index, 128);
}

// ICU's substitution character depends on the converter. The web decoder
// always uses the Unicode replacement character for invalid input.
static void U_CALLCONV replace_invalid(const void *opaque, UConverterToUnicodeArgs *args,
                                      const char *bytes, int32_t size,
                                      UConverterCallbackReason reason, UErrorCode *err) {
    if (reason > UCNV_IRREGULAR) return;
    const UChar replacement = 0xfffd;
    *err = U_ZERO_ERROR;
    ucnv_cbToUWriteUChars(args, &replacement, 1, 0, err);
}

static JSValue decoder_open(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    UErrorCode err = U_ZERO_ERROR;
    UConverter *converter = ucnv_open(name, &err);
    JS_FreeCString(ctx, name);
    if (U_FAILURE(err)) return JS_NULL;
    UConverterToUCallback callback = JS_ToBool(ctx, argv[1])
        ? UCNV_TO_U_CALLBACK_STOP : replace_invalid;
    ucnv_setToUCallBack(converter, callback, NULL, NULL, NULL, &err);
    if (U_FAILURE(err)) {
        ucnv_close(converter);
        return JS_NULL;
    }
    JSValue token = JS_NewObjectClass(ctx, decoder_class);
    if (JS_IsException(token)) ucnv_close(converter);
    else JS_SetOpaque(token, converter);
    return token;
}

static JSValue decoder_read(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    UConverter *converter = JS_GetOpaque2(ctx, argv[0], decoder_class);
    if (!converter) return JS_EXCEPTION;
    size_t offset, length, size;
    JSValue backing = JS_GetTypedArrayBuffer(ctx, argv[1], &offset, &length, NULL);
    if (JS_IsException(backing)) return JS_EXCEPTION;
    const uint8_t *data = JS_GetArrayBuffer(ctx, &size, backing);
    JSValue result = JS_EXCEPTION;
    if (!data) goto finish;
    if (offset > size || length > size - offset || length > INT32_MAX - 16) {
        JS_ThrowRangeError(ctx, "Invalid TextDecoder input length");
        goto finish;
    }
    const char *source = (const char *)data + offset;
    const char *end = source + length;
    // Leave room for a partial sequence retained on the previous call.
    // Handle overflow explicitly in case a converter expands its output.
    int32_t capacity = (int32_t)length + 16;
    UChar *units = js_malloc(ctx, (size_t)capacity * sizeof(*units));
    if (!units) goto finish;
    UChar *out = units;
    const int flush = !JS_ToBool(ctx, argv[2]);
    for (;;) {
        UErrorCode err = U_ZERO_ERROR;
        ucnv_toUnicode(converter, &out, units + capacity, &source, end, NULL, flush, &err);
        if (err != U_BUFFER_OVERFLOW_ERROR) {
            if (flush || U_FAILURE(err)) ucnv_resetToUnicode(converter);
            result = U_FAILURE(err) ? JS_NULL : from_unicode(ctx, units, (int32_t)(out - units));
            break;
        }
        if (capacity > INT32_MAX / 2) {
            JS_ThrowRangeError(ctx, "TextDecoder output is too large");
            break;
        }
        int32_t written = (int32_t)(out - units);
        capacity *= 2;
        UChar *more = js_realloc(ctx, units, (size_t)capacity * sizeof(*units));
        if (!more) break;
        units = more;
        out = units + written;
    }
    js_free(ctx, units);
finish:
    if (JS_IsException(result)) ucnv_resetToUnicode(converter);
    JS_FreeValue(ctx, backing);
    return result;
}

int nm_install_buffer(JSContext *ctx, JSValueConst host) {
    // Install before guest code or any shared allocation in this runtime.
    const JSSharedArrayBufferFunctions functions = {
        .sab_alloc = shared_allocate,
        .sab_free = shared_release,
        .sab_dup = shared_retain,
    };
    JS_SetSharedArrayBufferFunctions(JS_GetRuntime(ctx), &functions);
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue ctor = JS_GetPropertyStr(ctx, global, "SharedArrayBuffer");
    JS_FreeValue(ctx, global);
    if (JS_IsException(ctor)) return -1;
    JSValue zero = JS_NewInt32(ctx, 0);
    JSValue sample = JS_CallConstructor(ctx, ctor, 1, &zero);
    JS_FreeValue(ctx, ctor);
    if (JS_IsException(sample)) return -1;
    JSClassID shared_class = JS_GetClassID(sample);
    JS_FreeValue(ctx, sample);
    JSValue fn = JS_NewCFunctionMagic(ctx, clone_shared, "cloneSharedBuffer", 1,
                                      JS_CFUNC_generic_magic, (int)shared_class);
    if (JS_IsException(fn)) return -1;
    if (JS_SetPropertyStr(ctx, host, "cloneSharedBuffer", fn) < 0) return -1;
    uv_once(&decoder_once, register_decoder);
    JSClassDef klass = { .class_name = "TextDecoderState", .finalizer = release_decoder };
    JSRuntime *rt = JS_GetRuntime(ctx);
    if (!JS_IsRegisteredClass(rt, decoder_class) && JS_NewClass(rt, decoder_class, &klass) < 0)
        return -1;
    if (nm_bind(ctx, host, "viewFlags", view_flags, 1) < 0 ||
        nm_bind(ctx, host, "asciiOnly", ascii_only, 1) < 0 ||
        nm_bind(ctx, host, "decoderIndex", decoder_index, 1) < 0 ||
        nm_bind(ctx, host, "decoderOpen", decoder_open, 2) < 0 ||
        nm_bind(ctx, host, "decoderRead", decoder_read, 3) < 0) return -1;
    return 0;
}

// A cross-thread packet owns a reference while neither JS context can see it.
void nm_retain_shared(void *bytes) { shared_retain(NULL, bytes); }
void nm_release_shared(void *bytes) { shared_release(NULL, bytes); }
