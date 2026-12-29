// SharedArrayBuffer wrappers can outlive one another. The QuickJS shared
// memory callbacks keep one reference per wrapper, independent of JS GC.
#include "host.h"

#include <stddef.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unicode/ucnv.h>
#include <unicode/ucnv_cb.h>
#include <unicode/ustring.h>

typedef struct {
    atomic_size_t references;
    atomic_int length;
    _Alignas(max_align_t) unsigned char bytes[];
} SharedBytes;

static SharedBytes *owner(void *bytes) {
    return (SharedBytes *)((unsigned char *)bytes - offsetof(SharedBytes, bytes));
}

static void *shared_allocate(void *opaque, size_t size) {
    if (size > SIZE_MAX - sizeof(SharedBytes)) return NULL;
    SharedBytes *store = calloc(1, sizeof(*store) + size);
    if (!store) return NULL;
    atomic_init(&store->references, 1);
    atomic_init(&store->length, -1);
    return store->bytes;
}

#ifndef NM_FEAT_WASM
#define NM_FEAT_WASM 1
#endif
// Wasmtime owns external linear memories, which have no SharedBytes header.
#if NM_FEAT_WASM
int nm_wasm_shared_retain(void *bytes);
int nm_wasm_shared_release(void *bytes);
int nm_wasm_shared_length(void *bytes, int length);
#else
static inline int nm_wasm_shared_retain(void *bytes) { (void)bytes; return 0; }
static inline int nm_wasm_shared_release(void *bytes) { (void)bytes; return 0; }
static inline int nm_wasm_shared_length(void *bytes, int length) { (void)bytes; (void)length; return -2; }
#endif

static void shared_retain(void *opaque, void *bytes) {
    if (nm_wasm_shared_retain(bytes)) return;
    atomic_fetch_add_explicit(&owner(bytes)->references, 1, memory_order_relaxed);
}

static void shared_release(void *opaque, void *bytes) {
    if (nm_wasm_shared_release(bytes)) return;
    SharedBytes *store = owner(bytes);
    if (atomic_fetch_sub_explicit(&store->references, 1, memory_order_acq_rel) == 1)
        free(store);
}

int nm_qjs_view_flags(JSValueConst value);
JSValue nm_qjs_protect_buffer(JSContext *, JSValueConst, int, JSValueConst *);

static JSValue protect_pool(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc != 1) return JS_ThrowTypeError(ctx, "Expected a buffer pool");
    JSValue status = nm_qjs_protect_buffer(ctx, self, argc, argv);
    if (JS_IsException(status)) return status;
    size_t length;
    uint8_t *base = JS_GetArrayBuffer(ctx, &length, argv[0]);
    if (!base) return JS_EXCEPTION;
    // Align each pool's first allocation to a cache line, without exposing
    // the backing store's address to JS.
    return JS_NewUint32(ctx, (0u - (uintptr_t)base) & 63u);
}

// The caller has reserved a full alignment unit of trailing padding.
// Return only the in-buffer displacement required by the requested view.
static JSValue aligned_offset(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    uint32_t alignment;
    if (argc != 2) return JS_ThrowTypeError(ctx, "Expected a buffer and alignment");
    if (JS_ToUint32(ctx, &alignment, argv[1])) return JS_EXCEPTION;
    size_t length;
    uint8_t *base = JS_GetArrayBuffer(ctx, &length, argv[0]);
    if (!base) return JS_EXCEPTION;
    if (!alignment || alignment > length || (alignment & (alignment - 1)))
        return JS_ThrowRangeError(ctx, "Invalid buffer alignment");
    return JS_NewUint32(ctx, (0u - (uintptr_t)base) & (alignment - 1));
}

static JSValue view_flags(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    return JS_NewInt32(ctx, argc ? nm_qjs_view_flags(argv[0]) : -1);
}

// A growable SharedArrayBuffer reserves its maximum size when created by
// QuickJS. The logical length, like the payload, belongs to the shared store.
// Only the thread that owns a JS wrapper updates that wrapper and its views.
static int shared_length(void *bytes, int desired) {
    int external = nm_wasm_shared_length(bytes, desired);
    if (external != -2) return external;
    atomic_int *length = &owner(bytes)->length;
    int current = atomic_load(length);
    if (desired < 0) return current;
    for (;;) {
        if (desired < current) return -1;
        if (desired == current || atomic_compare_exchange_weak(length, &current, desired))
            return desired;
    }
}

void nm_qjs_shared_length(JSRuntime *rt, int (*length)(void *, int));
JSValue nm_qjs_clone_shared(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv);

// Check a view without materializing a JS string or copying its backing
// store. This also handles an overlong all-ASCII input to StringDecoder.
static JSValue ascii_only(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "Expected a typed array");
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
    const uint8_t *p = bytes + offset;
    size_t i = 0;
    while (i < length && (((uintptr_t)(p + i)) & 7U)) {
        if (__atomic_load_n(&p[i], __ATOMIC_RELAXED) >= 128) {
            JS_FreeValue(ctx, backing);
            return JS_FALSE;
        }
        i++;
    }
    while (i + 8 <= length) {
        uint64_t w = __atomic_load_n((const uint64_t *)(p + i), __ATOMIC_RELAXED);
        if (w & 0x8080808080808080ULL) break;
        i += 8;
    }
    while (i < length && __atomic_load_n(&p[i], __ATOMIC_RELAXED) < 128)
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
    JSValue result = U_SUCCESS(err)
        ? JS_NewStringLen(ctx, bytes, size)
        : JS_ThrowRangeError(ctx, "UTF-8 output conversion failed");
    js_free(ctx, bytes);
    return result;
}

JSValue nm_qjs_utf16le_read(JSContext *ctx, const uint8_t *src, size_t bytes);
JSValue nm_qjs_utf16le_write(JSContext *ctx, uint8_t *dest, size_t bytes, JSValueConst text);

// Keep the backing store rooted across the string allocation. Callers
// leave shared buffers on the existing typed-array path.
static JSValue utf16le(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "Expected a typed array");
    size_t offset, length, size;
    JSValue backing = JS_GetTypedArrayBuffer(ctx, argv[0], &offset, &length, NULL);
    if (JS_IsException(backing)) return JS_EXCEPTION;
    uint8_t *data = JS_GetArrayBuffer(ctx, &size, backing);
    JSValue result;
    if (!data) result = JS_EXCEPTION;
    else if (offset > size || length > size - offset)
        result = JS_ThrowRangeError(ctx, "Invalid UTF-16 byte range");
    else if (argc > 1)
        result = nm_qjs_utf16le_write(ctx, data + offset, length, argv[1]);
    else
        result = nm_qjs_utf16le_read(ctx, data + offset, length);
    JS_FreeValue(ctx, backing);
    return result;
}

// The caller replaces lone surrogates before handing the string to QuickJS.
// JS_ToCStringLen preserves embedded NULs. Copy the result into an ordinary,
// transferable ArrayBuffer that owns its data independently of the string.
static JSValue encode_utf8(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1 || !JS_IsString(argv[0]))
        return JS_ThrowTypeError(ctx, "Expected a UTF-16 string");
    int byte_len_only = 0;
    if (argc > 1) {
        byte_len_only = JS_ToBool(ctx, argv[1]);
        if (byte_len_only < 0) return JS_EXCEPTION;
    }
    size_t length;
    const char *text = JS_ToCStringLen(ctx, &length, argv[0]);
    if (!text) return JS_EXCEPTION;
    JSValue result = byte_len_only
        ? JS_NewFloat64(ctx, (double)length)
        : JS_NewArrayBufferCopy(ctx, (const uint8_t *)text, length);
    JS_FreeCString(ctx, text);
    return result;
}

// Buffer and SQLite TEXT use the same replacement rules for invalid UTF-8.
JSValue nm_utf8_string(JSContext *ctx, const uint8_t *p, size_t length) {
    if (length == 0) return JS_NewStringLen(ctx, "", 0);
    if (length > INT32_MAX) return JS_ThrowRangeError(ctx, "Invalid UTF-8 byte range");
    /* Fast strict RFC 3629 UTF-8 validation avoids a 2x UTF-16 temp buffer and
     * ICU round-trip on the common valid-UTF-8 path while preserving exact ICU
     * U+FFFD replacement semantics on invalid sequences. */
    size_t i = 0;
    int valid = 1;
    while (i < length) {
        while (i + 8 <= length) {
            uint64_t w;
            memcpy(&w, p + i, 8);
            if (w & 0x8080808080808080ULL) break;
            i += 8;
        }
        if (i >= length) break;
        uint8_t c = p[i];
        if (c < 0x80) {
            i++;
        } else if (c >= 0xC2 && c <= 0xDF) {
            if (i + 1 >= length || (p[i + 1] & 0xC0) != 0x80) { valid = 0; break; }
            i += 2;
        } else if (c >= 0xE0 && c <= 0xEF) {
            if (i + 2 >= length || (p[i + 1] & 0xC0) != 0x80 || (p[i + 2] & 0xC0) != 0x80) { valid = 0; break; }
            if ((c == 0xE0 && p[i + 1] < 0xA0) || (c == 0xED && p[i + 1] >= 0xA0)) { valid = 0; break; }
            i += 3;
        } else if (c >= 0xF0 && c <= 0xF4) {
            if (i + 3 >= length || (p[i + 1] & 0xC0) != 0x80 || (p[i + 2] & 0xC0) != 0x80 || (p[i + 3] & 0xC0) != 0x80) { valid = 0; break; }
            if ((c == 0xF0 && p[i + 1] < 0x90) || (c == 0xF4 && p[i + 1] >= 0x90)) { valid = 0; break; }
            i += 4;
        } else {
            valid = 0;
            break;
        }
    }
    if (valid) return JS_NewStringLen(ctx, (const char *)p, length);
    UChar *units = js_malloc(ctx, length * sizeof(*units));
    if (!units) return JS_EXCEPTION;
    UErrorCode err = U_ZERO_ERROR;
    int32_t written, replaced;
    JSValue result;
    u_strFromUTF8WithSub(units, (int32_t)length, &written, (const char *)p,
                         (int32_t)length, 0xfffd, &replaced, &err);
    if (U_FAILURE(err)) result = JS_ThrowRangeError(ctx, "UTF-8 conversion failed");
    else if (replaced) result = from_unicode(ctx, units, written);
    else result = JS_NewStringLen(ctx, (const char *)p, length);
    js_free(ctx, units);
    return result;
}

// StringDecoder keeps incomplete sequences in MoonBit/JS. Once a large
// chunk is complete, use the same ICU replacement semantics in a single
// native conversion and avoid one interpreted loop iteration per byte.
static JSValue utf8_chunk(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "Expected a typed array");
    size_t offset, length, size;
    JSValue backing = JS_GetTypedArrayBuffer(ctx, argv[0], &offset, &length, NULL);
    if (JS_IsException(backing)) return JS_EXCEPTION;
    const uint8_t *data = JS_GetArrayBuffer(ctx, &size, backing);
    JSValue result = JS_EXCEPTION;
    if (!data) goto done;
    if (offset > size || length > size - offset || length > INT32_MAX) {
        result = JS_ThrowRangeError(ctx, "Invalid UTF-8 byte range");
        goto done;
    }
    UErrorCode err = U_ZERO_ERROR;
    int32_t written, replaced;
    int len_only = 0;
    if (argc > 1) {
        len_only = JS_ToBool(ctx, argv[1]);
        if (len_only < 0) goto done;
    }
    if (len_only) {
        u_strFromUTF8WithSub(NULL, 0, &written, (const char *)data + offset,
                             (int32_t)length, 0xfffd, &replaced, &err);
        result = U_SUCCESS(err) || err == U_BUFFER_OVERFLOW_ERROR
            ? JS_NewInt32(ctx, written)
            : JS_ThrowRangeError(ctx, "UTF-8 length calculation failed");
        goto done;
    }
    result = nm_utf8_string(ctx, data + offset, length);
done:
    JS_FreeValue(ctx, backing);
    return result;
}

static JSValue decoder_index(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "Expected an encoding name");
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
    if (argc < 2) return JS_ThrowTypeError(ctx, "Expected an encoding name and fatal flag");
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    UErrorCode err = U_ZERO_ERROR;
    UConverter *converter = ucnv_open(name, &err);
    JS_FreeCString(ctx, name);
    if (U_FAILURE(err)) return JS_NULL;
    int fatal = JS_ToBool(ctx, argv[1]);
    if (fatal < 0) {
        ucnv_close(converter);
        return JS_EXCEPTION;
    }
    UConverterToUCallback callback = fatal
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
    if (argc < 3) return JS_ThrowTypeError(ctx, "Expected a decoder, typed array, and stream flag");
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
    int stream = JS_ToBool(ctx, argv[2]);
    if (stream < 0) {
        js_free(ctx, units);
        goto finish;
    }
    const int flush = !stream;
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
    nm_qjs_shared_length(JS_GetRuntime(ctx), shared_length);
    if (nm_bind(ctx, host, "cloneSharedBuffer", nm_qjs_clone_shared, 1) < 0)
        return -1;
    uv_once(&decoder_once, register_decoder);
    JSClassDef klass = { .class_name = "TextDecoderState", .finalizer = release_decoder };
    JSRuntime *rt = JS_GetRuntime(ctx);
    if (!JS_IsRegisteredClass(rt, decoder_class) && JS_NewClass(rt, decoder_class, &klass) < 0)
        return -1;
    if (nm_bind(ctx, host, "viewFlags", view_flags, 1) < 0 ||
        nm_bind(ctx, host, "protectBuffer", protect_pool, 1) < 0 ||
        nm_bind(ctx, host, "bufferAlignedOffset", aligned_offset, 2) < 0 ||
        nm_bind(ctx, host, "utf16le", utf16le, 1) < 0 ||
        nm_bind(ctx, host, "encodeUtf8", encode_utf8, 2) < 0 ||
        nm_bind(ctx, host, "utf8Chunk", utf8_chunk, 2) < 0 ||
        nm_bind(ctx, host, "asciiOnly", ascii_only, 1) < 0 ||
        nm_bind(ctx, host, "decoderIndex", decoder_index, 1) < 0 ||
        nm_bind(ctx, host, "decoderOpen", decoder_open, 2) < 0 ||
        nm_bind(ctx, host, "decoderRead", decoder_read, 3) < 0) return -1;
    return 0;
}

// A cross-thread packet owns a reference while neither JS context can see it.
void nm_retain_shared(void *bytes) { shared_retain(NULL, bytes); }
void nm_release_shared(void *bytes) { shared_release(NULL, bytes); }
