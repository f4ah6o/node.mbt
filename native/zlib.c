/* Stateful codecs. Libuv workers see only copied input and native library
 * state. A strong QuickJS reference pins each handle until its after-work
 * callback. Output and JS exceptions are constructed on the owner thread. */
#include "host.h"
#include <brotli/decode.h>
#include <brotli/encode.h>
#ifndef HAVE_BROTLI_SHARED_DICTIONARY
#  if defined(__has_include)
#    if __has_include(<brotli/shared_dictionary.h>)
#      define HAVE_BROTLI_SHARED_DICTIONARY 1
#    else
#      define HAVE_BROTLI_SHARED_DICTIONARY 0
#    endif
#  else
#    define HAVE_BROTLI_SHARED_DICTIONARY 1
#  endif
#endif
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>
#include <zstd.h>
#include <zstd_errors.h>

enum {
    DEFLATE = 1, INFLATE, GZIP, GUNZIP, DEFLATERAW, INFLATERAW, UNZIP,
    BROTLI_DECODE, BROTLI_ENCODE, ZSTD_COMPRESS, ZSTD_DECOMPRESS
};

typedef struct {
    int mode, encode, initialized, busy, closing, ended, chain, reject_trailing;
    z_stream z;
    gz_header header;
    BrotliEncoderState *br_enc;
    BrotliDecoderState *br_dec;
#if HAVE_BROTLI_SHARED_DICTIONARY
    BrotliEncoderPreparedDictionary *br_dict;
#endif
    ZSTD_CCtx *zs_enc;
    ZSTD_DCtx *zs_dec;
    int64_t pledged;
    uint64_t supplied;
    uint8_t prefix[3];
    size_t prefix_size;
    uint8_t *dict, *input;
    size_t dict_size, length, cursor;
} Codec;

typedef struct Work Work;
struct Work {
    uv_work_t req;
    Work *prev, *next;
    JSContext *ctx;
    JSValue owner, callback;
    Codec *codec;
    uint8_t *output;
    size_t capacity, produced, consumed;
    int flush, more, error;
    const char *code, *message;
};

static JSClassID codec_class;
static uv_once_t codec_once = UV_ONCE_INIT;
static _Thread_local Work *pending_work;

static void register_codec(void) { JS_NewClassID(&codec_class); }

static void release_codec(Codec *codec) {
    if (!codec) return;
    if (codec->initialized && codec->mode <= UNZIP) {
        if (codec->encode) deflateEnd(&codec->z);
        else inflateEnd(&codec->z);
    }
    if (codec->br_enc) BrotliEncoderDestroyInstance(codec->br_enc);
    if (codec->br_dec) BrotliDecoderDestroyInstance(codec->br_dec);
#if HAVE_BROTLI_SHARED_DICTIONARY
    if (codec->br_dict) BrotliEncoderDestroyPreparedDictionary(codec->br_dict);
#endif
    if (codec->zs_enc) ZSTD_freeCCtx(codec->zs_enc);
    if (codec->zs_dec) ZSTD_freeDCtx(codec->zs_dec);
    free(codec->dict);
    free(codec->input);
    free(codec);
}

static void finalize_codec(JSRuntime *rt, JSValue obj) {
    (void)rt;
    release_codec(JS_GetOpaque(obj, codec_class));
}

static JSValue codec_error(JSContext *ctx, const char *name, const char *message, int number) {
    JSValue err = JS_NewError(ctx);
    if (JS_IsException(err)) return err;
    JS_DefinePropertyValueStr(ctx, err, "message", JS_NewString(ctx, message),
                              JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
    JS_SetPropertyStr(ctx, err, "code", JS_NewString(ctx, name));
    if (number) JS_SetPropertyStr(ctx, err, "errno", JS_NewInt32(ctx, number));
    return JS_Throw(ctx, err);
}

static int copy_prefixed(JSContext *ctx, JSValueConst view, uint8_t **copy, size_t *length,
                         const uint8_t *prefix, size_t prefix_size) {
    size_t offset, n, size;
    JSValue root = JS_GetTypedArrayBuffer(ctx, view, &offset, &n, NULL);
    if (JS_IsException(root)) return -1;
    uint8_t *ptr = JS_GetArrayBuffer(ctx, &size, root);
    if (!ptr || offset > size || n > size - offset || n > INT_MAX - prefix_size) {
        JS_FreeValue(ctx, root);
        if (ptr) JS_ThrowRangeError(ctx, "Invalid compression input range");
        return -1;
    }
    size_t total = n + prefix_size;
    uint8_t *data = malloc(total ? total : 1);
    if (data && prefix_size) memcpy(data, prefix, prefix_size);
    if (data) memcpy(data + prefix_size, ptr + offset, n);
    JS_FreeValue(ctx, root);
    if (!data) {
        JS_ThrowOutOfMemory(ctx);
        return -1;
    }
    *copy = data;
    *length = total;
    return 0;
}

static int copy_bytes(JSContext *ctx, JSValueConst view, uint8_t **copy, size_t *length) {
    return copy_prefixed(ctx, view, copy, length, NULL, 0);
}

static JSValue uint8_result(JSContext *ctx, const uint8_t *bytes, size_t size) {
    JSValue args[] = { JS_NewArrayBufferCopy(ctx, bytes, size), JS_UNDEFINED, JS_UNDEFINED };
    if (JS_IsException(args[0])) return JS_EXCEPTION;
    JSValue result = JS_NewTypedArray(ctx, 3, args, JS_TYPED_ARRAY_UINT8);
    JS_FreeValue(ctx, args[0]);
    return result;
}

static int init_codec(Codec *c, int bits, int level, int mem, int strategy) {
    c->encode = c->mode == DEFLATE || c->mode == GZIP || c->mode == DEFLATERAW;
    switch (c->mode) {
    case BROTLI_ENCODE:
        c->br_enc = BrotliEncoderCreateInstance(NULL, NULL, NULL);
        return c->br_enc != NULL;
    case BROTLI_DECODE:
        c->br_dec = BrotliDecoderCreateInstance(NULL, NULL, NULL);
        return c->br_dec != NULL;
    case ZSTD_COMPRESS:
        c->zs_enc = ZSTD_createCCtx();
        return c->zs_enc != NULL;
    case ZSTD_DECOMPRESS:
        c->zs_dec = ZSTD_createDCtx();
        return c->zs_dec != NULL;
    default: break;
    }
    if (c->mode < DEFLATE || c->mode > UNZIP) return 0;
    int rc = c->encode ? deflateInit2(&c->z, level, Z_DEFLATED, bits, mem, strategy)
                       : inflateInit2(&c->z, bits);
    if (rc != Z_OK) return 0;
    c->initialized = 1;
    if (c->mode == UNZIP) inflateGetHeader(&c->z, &c->header);
    if (c->dict_size) {
        if (c->mode == DEFLATE || c->mode == DEFLATERAW)
            return deflateSetDictionary(&c->z, c->dict, (uInt)c->dict_size) == Z_OK;
        if (c->mode == INFLATERAW)
            return inflateSetDictionary(&c->z, c->dict, (uInt)c->dict_size) == Z_OK;
    }
    return 1;
}

static int set_parameter(Codec *c, int key, int value) {
    switch (c->mode) {
    case BROTLI_ENCODE:
        return BrotliEncoderSetParameter(c->br_enc, (BrotliEncoderParameter)key, (uint32_t)value);
    case BROTLI_DECODE:
        return BrotliDecoderSetParameter(c->br_dec, (BrotliDecoderParameter)key, (uint32_t)value);
    case ZSTD_COMPRESS:
        return !ZSTD_isError(ZSTD_CCtx_setParameter(c->zs_enc, (ZSTD_cParameter)key, value));
    case ZSTD_DECOMPRESS:
        return !ZSTD_isError(ZSTD_DCtx_setParameter(c->zs_dec, (ZSTD_dParameter)key, value));
    default:
        return 0;
    }
}

static int attach_dictionary(Codec *c) {
    if (!c->dict_size) return 1;
#if HAVE_BROTLI_SHARED_DICTIONARY
    if (c->br_enc) {
        c->br_dict = BrotliEncoderPrepareDictionary(BROTLI_SHARED_DICTIONARY_RAW,
            c->dict_size, c->dict, BROTLI_MAX_QUALITY, NULL, NULL, NULL);
        return c->br_dict && BrotliEncoderAttachPreparedDictionary(c->br_enc, c->br_dict);
    }
    if (c->br_dec)
        return BrotliDecoderAttachDictionary(c->br_dec, BROTLI_SHARED_DICTIONARY_RAW,
                                             c->dict_size, c->dict);
#else
    if (c->br_enc || c->br_dec) return 0;
#endif
    if (c->zs_enc)
        return !ZSTD_isError(ZSTD_CCtx_loadDictionary(c->zs_enc, c->dict, c->dict_size));
    if (c->zs_dec)
        return !ZSTD_isError(ZSTD_DCtx_loadDictionary(c->zs_dec, c->dict, c->dict_size));
    return 1;
}

static JSValue codec_open(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    int mode, bits, level, mem, strategy;
    int64_t pledged;
    if (argc < 8 || (argc & 1)) return JS_ThrowTypeError(ctx, "Incomplete codec options");
    if (JS_ToInt32(ctx, &mode, argv[0]) || JS_ToInt32(ctx, &bits, argv[1]) ||
        JS_ToInt32(ctx, &level, argv[2]) || JS_ToInt32(ctx, &mem, argv[3]) ||
        JS_ToInt32(ctx, &strategy, argv[4]) || JS_ToInt64Ext(ctx, &pledged, argv[6]))
        return JS_EXCEPTION;
    Codec *c = calloc(1, sizeof(*c));
    if (!c) return JS_ThrowOutOfMemory(ctx);
    c->mode = mode;
    c->reject_trailing = JS_ToBool(ctx, argv[--argc]);
    if (!JS_IsNull(argv[5]) && copy_bytes(ctx, argv[5], &c->dict, &c->dict_size)) goto fail;
    if (!init_codec(c, bits, level, mem, strategy)) goto init_failure;
    for (int i = 7; i + 1 < argc; i += 2) {
        int key, value;
        if (JS_ToInt32(ctx, &key, argv[i]) || JS_ToInt32(ctx, &value, argv[i + 1])) goto fail;
        if (!set_parameter(c, key, value)) {
            if (mode < ZSTD_COMPRESS) goto init_failure;
            codec_error(ctx, "ERR_ZLIB_INITIALIZATION_FAILED", "Setting parameter failed", 0);
            goto fail;
        }
    }
    if (!attach_dictionary(c)) goto init_failure;
    c->pledged = pledged;
    if (c->zs_enc && pledged >= 0 &&
        ZSTD_isError(ZSTD_CCtx_setPledgedSrcSize(c->zs_enc, (unsigned long long)pledged)))
        goto init_failure;
    JSValue object = JS_NewObjectClass(ctx, codec_class);
    if (JS_IsException(object)) goto fail;
    JS_SetOpaque(object, c);
    return object;
init_failure:
    codec_error(ctx, "ERR_ZLIB_INITIALIZATION_FAILED", "Initialization failed", 0);
fail:
    release_codec(c);
    return JS_EXCEPTION;
}

static const char *zlib_name(int rc) {
    switch (rc) {
    case Z_NEED_DICT: return "Z_NEED_DICT";
    case Z_ERRNO: return "Z_ERRNO";
    case Z_STREAM_ERROR: return "Z_STREAM_ERROR";
    case Z_DATA_ERROR: return "Z_DATA_ERROR";
    case Z_MEM_ERROR: return "Z_MEM_ERROR";
    case Z_BUF_ERROR: return "Z_BUF_ERROR";
    case Z_VERSION_ERROR: return "Z_VERSION_ERROR";
    default: return "ERR_ZLIB_OPERATION_FAILED";
    }
}

#define ZSTD_ERRORS(ITEM) \
    ITEM(no_error) ITEM(GENERIC) ITEM(prefix_unknown) ITEM(version_unsupported) \
    ITEM(frameParameter_unsupported) ITEM(frameParameter_windowTooLarge) \
    ITEM(corruption_detected) ITEM(checksum_wrong) ITEM(literals_headerWrong) \
    ITEM(dictionary_corrupted) ITEM(dictionary_wrong) ITEM(dictionaryCreation_failed) \
    ITEM(parameter_unsupported) ITEM(parameter_combination_unsupported) \
    ITEM(parameter_outOfBound) ITEM(tableLog_tooLarge) ITEM(maxSymbolValue_tooLarge) \
    ITEM(maxSymbolValue_tooSmall) ITEM(stabilityCondition_notRespected) \
    ITEM(stage_wrong) ITEM(init_missing) ITEM(memory_allocation) ITEM(workSpace_tooSmall) \
    ITEM(dstSize_tooSmall) ITEM(srcSize_wrong) ITEM(dstBuffer_null) \
    ITEM(noForwardProgress_destFull) ITEM(noForwardProgress_inputEmpty)

static const char *zstd_name(ZSTD_ErrorCode rc) {
    switch (rc) {
#define CASE(name) case ZSTD_error_##name: return "ZSTD_error_" #name;
    ZSTD_ERRORS(CASE)
#undef CASE
    default: return "ZSTD_error_GENERIC";
    }
}

static const char *brotli_name(BrotliDecoderErrorCode rc) {
    switch (rc) {
#define CASE(prefix, name, code) case code: return "ERR_" #prefix #name;
#define SEPARATOR
    BROTLI_DECODER_ERROR_CODES_LIST(CASE, SEPARATOR)
#undef SEPARATOR
#undef CASE
    default: return "ERR_BROTLI_INVALID_DATA";
    }
}

static void zlib_step(Work *job) {
    Codec *c = job->codec;
    z_stream *z = &c->z;
    const size_t input = c->length - c->cursor;
    z->next_in = c->input + c->cursor;
    z->avail_in = (uInt)input;
    z->next_out = job->output;
    z->avail_out = (uInt)job->capacity;
    int rc = c->encode ? deflate(z, job->flush) : inflate(z, job->flush);
    if (rc == Z_NEED_DICT && c->dict) {
        int set = inflateSetDictionary(z, c->dict, (uInt)c->dict_size);
        if (set == Z_OK) rc = inflate(z, job->flush);
        else if (set != Z_DATA_ERROR) rc = set;
    }
    job->consumed = input - z->avail_in;
    job->produced = job->capacity - z->avail_out;
    if (rc == Z_STREAM_END) {
        c->ended = 1;
        // Reject trailing bytes even when the next member arrives in a
        // later write. Leave them unconsumed for the normal pump check.
        c->chain = !c->reject_trailing &&
            (c->mode == GUNZIP || (c->mode == UNZIP && c->header.done == 1));
    } else if (rc == Z_OK || rc == Z_BUF_ERROR) {
        job->more = z->avail_out == 0 || (z->avail_in && job->consumed);
    } else {
        job->code = zlib_name(rc);
        job->error = rc;
        if (rc == Z_NEED_DICT) job->message = c->dict ? "Bad dictionary" : "Missing dictionary";
        else job->message = z->msg ? z->msg : zError(rc);
    }
    z->next_in = z->next_out = Z_NULL;
}

static void brotli_step(Work *job) {
    Codec *c = job->codec;
    size_t input = c->length - c->cursor, output = job->capacity;
    const uint8_t *src = c->input + c->cursor;
    uint8_t *dst = job->output;
    if (c->br_enc) {
        BrotliEncoderOperation op = (BrotliEncoderOperation)job->flush;
        if (!BrotliEncoderCompressStream(c->br_enc, op, &input, &src, &output, &dst, NULL)) {
            job->code = "ERR_BROTLI_COMPRESSION_FAILED";
            job->message = "Compression failed";
        }
        c->ended = BrotliEncoderIsFinished(c->br_enc);
        job->more = input || BrotliEncoderHasMoreOutput(c->br_enc) ||
                    (op == BROTLI_OPERATION_FINISH && !c->ended);
    } else {
        BrotliDecoderResult rc = BrotliDecoderDecompressStream(
            c->br_dec, &input, &src, &output, &dst, NULL);
        if (rc == BROTLI_DECODER_RESULT_ERROR) {
            BrotliDecoderErrorCode code = BrotliDecoderGetErrorCode(c->br_dec);
            job->code = brotli_name(code);
            job->error = code;
            job->message = "Decompression failed";
        }
        c->ended = rc == BROTLI_DECODER_RESULT_SUCCESS;
        job->more = rc == BROTLI_DECODER_RESULT_NEEDS_MORE_OUTPUT;
    }
    job->consumed = c->length - c->cursor - input;
    job->produced = job->capacity - output;
}

static void zstd_step(Work *job) {
    Codec *c = job->codec;
    ZSTD_inBuffer input = { c->input + c->cursor, c->length - c->cursor, 0 };
    ZSTD_outBuffer output = { job->output, job->capacity, 0 };
    size_t result;
    if (c->zs_enc) {
        // Some versions infer a size on a single end call even when a
        // different size was pledged. Check once per frame including retries.
        if (job->flush == ZSTD_e_end && c->pledged >= 0 &&
            c->supplied + input.size != (uint64_t)c->pledged) {
            job->code = "ZSTD_error_srcSize_wrong";
            job->error = ZSTD_error_srcSize_wrong;
            job->message = ZSTD_getErrorString(ZSTD_error_srcSize_wrong);
            return;
        }
        result = ZSTD_compressStream2(c->zs_enc, &output, &input, (ZSTD_EndDirective)job->flush);
        c->supplied += input.pos;
        c->ended = !result && job->flush == ZSTD_e_end;
        job->more = input.pos < input.size || (job->flush != ZSTD_e_continue && result);
    } else {
        result = ZSTD_decompressStream(c->zs_dec, &output, &input);
        c->ended = result == 0;
        c->chain = c->ended;
        job->more = input.pos < input.size || output.pos == output.size;
    }
    if (ZSTD_isError(result)) {
        ZSTD_ErrorCode error = ZSTD_getErrorCode(result);
        job->code = zstd_name(error);
        job->error = error;
        job->message = ZSTD_getErrorName(result);
    }
    job->consumed = input.pos;
    job->produced = output.pos;
}

// After the first frame only complete, recognized identifiers may start the
// next frame. Keep a split identifier in native storage between writes.
static int zstd_next_frame(Codec *c, int flush) {
    size_t count = c->length - c->cursor;
    const uint8_t *p = c->input + c->cursor;
    if (count < 4) {
        if (flush == ZSTD_e_end) c->chain = 0;
        else {
            memcpy(c->prefix, p, count);
            c->prefix_size = count;
            c->cursor += count;
        }
        return 0;
    }
    uint32_t magic = p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) |
                     ((uint32_t)p[3] << 24);
    c->chain = magic == ZSTD_MAGICNUMBER ||
               (magic & ZSTD_MAGIC_SKIPPABLE_MASK) == ZSTD_MAGIC_SKIPPABLE_START;
    return c->chain;
}

static void run_work(uv_work_t *req) {
    Work *job = req->data;
    Codec *c = job->codec;
    if (c->ended) {
        if (c->cursor == c->length) return;
        if (c->mode == ZSTD_COMPRESS) {
            // A non-empty write after an explicit end starts a new frame.
            // ZSTD resets its pledge at frame boundaries. An empty flush
            // after the end of the last write must not add an empty frame.
            c->supplied = 0;
            c->pledged = -1;
        } else if (!c->chain) {
            return;
        } else if (c->mode == ZSTD_DECOMPRESS) {
            if (!zstd_next_frame(c, job->flush)) return;
        } else {
            // A sequence of gzip members can end with zero padding.
            if (c->input[c->cursor] == 0) { c->chain = 0; return; }
            if (inflateReset(&c->z) != Z_OK) {
                job->code = "Z_STREAM_ERROR";
                job->error = Z_STREAM_ERROR;
                job->message = "Unable to reset gzip decoder";
                return;
            }
            if (c->mode == UNZIP) inflateGetHeader(&c->z, &c->header);
        }
        c->ended = 0;
    }
    if (c->mode <= UNZIP) zlib_step(job);
    else if (c->mode <= BROTLI_ENCODE) brotli_step(job);
    else zstd_step(job);
    c->cursor += job->consumed;
    if (job->more && !job->consumed && !job->produced && !job->code) {
        job->code = "Z_BUF_ERROR";
        job->error = Z_BUF_ERROR;
        job->message = "Codec made no progress";
    }
}

static JSValue work_result(Work *job) {
    JSContext *ctx = job->ctx;
    Codec *c = job->codec;
    if (job->code) return codec_error(ctx, job->code, job->message, job->error);
    JSValue bytes = uint8_result(ctx, job->output, job->produced);
    if (JS_IsException(bytes)) return JS_EXCEPTION;
    JSValue result = JS_NewObjectProto(ctx, JS_NULL);
    if (JS_IsException(result)) { JS_FreeValue(ctx, bytes); return result; }
    JS_SetPropertyStr(ctx, result, "bytes", bytes);
    JS_SetPropertyStr(ctx, result, "consumed", JS_NewInt64(ctx, job->consumed));
    JS_SetPropertyStr(ctx, result, "remaining", JS_NewInt64(ctx, c->length - c->cursor));
    JS_SetPropertyStr(ctx, result, "ended", JS_NewBool(ctx, c->ended));
    JS_SetPropertyStr(ctx, result, "chain", JS_NewBool(ctx, c->chain));
    JS_SetPropertyStr(ctx, result, "more", JS_NewBool(ctx, job->more));
    return result;
}

static void release_work(Work *job) {
    Codec *c = job->codec;
    c->busy = 0;
    if (c->closing) {
        JS_SetOpaque(job->owner, NULL);
        release_codec(c);
    } else if (c->length == c->cursor && !job->more) {
        free(c->input);
        c->input = NULL;
        c->length = c->cursor = 0;
    }
    JS_FreeValue(job->ctx, job->owner);
    JS_FreeValue(job->ctx, job->callback);
    free(job->output);
    free(job);
}

static void after_work(uv_work_t *req, int rc) {
    Work *job = req->data;
    JSContext *ctx = job->ctx;
    if (job->prev) job->prev->next = job->next;
    else pending_work = job->next;
    if (job->next) job->next->prev = job->prev;
    if (!JS_IsUndefined(job->callback)) {
        JSValue args[] = { JS_NULL, JS_UNDEFINED };
        if (rc < 0) args[0] = nm_error(ctx, rc, "zlib", NULL);
        else {
            args[1] = work_result(job);
            if (JS_IsException(args[1])) {
                args[0] = JS_GetException(ctx);
                args[1] = JS_UNDEFINED;
            }
        }
        nm_enqueue(ctx, job->callback, 2, args);
        JS_FreeValue(ctx, args[0]);
        JS_FreeValue(ctx, args[1]);
    }
    release_work(job);
}

static JSValue codec_step(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    int flush, capacity;
    if (argc < 4) return JS_ThrowTypeError(ctx, "Missing codec step arguments");
    Codec *c = JS_GetOpaque2(ctx, argv[0], codec_class);
    if (!c) return JS_EXCEPTION;
    if (c->busy) return codec_error(ctx, "ERR_INVALID_STATE", "Codec is busy", 0);
    if (JS_ToInt32(ctx, &flush, argv[2]) || JS_ToInt32(ctx, &capacity, argv[3])) return JS_EXCEPTION;
    if (capacity < 1) return JS_ThrowRangeError(ctx, "Invalid output size");
    if (!JS_IsNull(argv[1])) {
        free(c->input);
        c->input = NULL;
        c->length = c->cursor = 0;
        if (copy_prefixed(ctx, argv[1], &c->input, &c->length, c->prefix, c->prefix_size))
            return JS_EXCEPTION;
        c->prefix_size = 0;
    } else if (!c->input) {
        return codec_error(ctx, "ERR_INVALID_STATE", "No pending codec input", 0);
    }
    Work *job = calloc(1, sizeof(*job));
    if (!job) return JS_ThrowOutOfMemory(ctx);
    job->output = malloc((size_t)capacity);
    if (!job->output) { free(job); return JS_ThrowOutOfMemory(ctx); }
    job->req.data = job;
    job->ctx = ctx;
    job->codec = c;
    job->owner = JS_DupValue(ctx, argv[0]);
    job->callback = JS_UNDEFINED;
    job->capacity = (size_t)capacity;
    job->flush = flush;
    c->busy = 1;
    if (argc > 4 && JS_IsFunction(ctx, argv[4])) {
        job->callback = JS_DupValue(ctx, argv[4]);
        job->next = pending_work;
        if (pending_work) pending_work->prev = job;
        pending_work = job;
        int rc = uv_queue_work(nm_loop(ctx), &job->req, run_work, after_work);
        if (rc < 0) after_work(&job->req, rc);
        return JS_UNDEFINED;
    }
    run_work(&job->req);
    JSValue result = work_result(job);
    release_work(job);
    return result;
}

static JSValue codec_close(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    if (!argc) return JS_ThrowTypeError(ctx, "Missing codec handle");
    Codec *c = JS_GetOpaque(argv[0], codec_class);
    if (c) {
        if (c->busy) c->closing = 1;
        else {
            JS_SetOpaque(argv[0], NULL);
            release_codec(c);
        }
    }
    return JS_UNDEFINED;
}

static JSValue codec_params(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    if (argc < 3) return JS_ThrowTypeError(ctx, "Missing compression parameters");
    Codec *c = JS_GetOpaque2(ctx, argv[0], codec_class);
    if (!c) return JS_EXCEPTION;
    if (c->busy) return codec_error(ctx, "ERR_INVALID_STATE", "Codec cannot change parameters", 0);
    // Decoders do not choose a compression strategy. The surrounding flush
    // and its completion callback still participate in the stream queue.
    if (!c->encode) return uint8_result(ctx, (const uint8_t *)"", 0);
    int level, strategy;
    if (JS_ToInt32(ctx, &level, argv[1]) || JS_ToInt32(ctx, &strategy, argv[2])) return JS_EXCEPTION;
    uint8_t out[4096];
    c->z.next_out = out;
    c->z.avail_out = sizeof(out);
    c->z.avail_in = 0;
    int rc = deflateParams(&c->z, level, strategy);
    c->z.next_out = Z_NULL;
    if (rc != Z_OK) return codec_error(ctx, zlib_name(rc), zError(rc), rc);
    return uint8_result(ctx, out, sizeof(out) - c->z.avail_out);
}

static JSValue codec_crc(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    uint32_t seed;
    size_t size;
    uint8_t *data;
    if (argc < 2) return JS_ThrowTypeError(ctx, "Missing CRC arguments");
    if (JS_ToUint32(ctx, &seed, argv[1]) || copy_bytes(ctx, argv[0], &data, &size)) return JS_EXCEPTION;
    uint32_t crc = (uint32_t)crc32_z(seed, data, size);
    free(data);
    return JS_NewUint32(ctx, crc);
}

static JSValue codec_constants(JSContext *ctx) {
    JSValue obj = JS_NewObjectProto(ctx, JS_NULL);
    if (JS_IsException(obj)) return obj;
#define ADD(x) JS_SetPropertyStr(ctx, obj, #x, JS_NewInt32(ctx, x))
    ADD(Z_NO_FLUSH); ADD(Z_PARTIAL_FLUSH); ADD(Z_SYNC_FLUSH); ADD(Z_FULL_FLUSH);
    ADD(Z_FINISH); ADD(Z_BLOCK); ADD(Z_OK); ADD(Z_STREAM_END); ADD(Z_NEED_DICT);
    ADD(Z_ERRNO); ADD(Z_STREAM_ERROR); ADD(Z_DATA_ERROR); ADD(Z_MEM_ERROR);
    ADD(Z_BUF_ERROR); ADD(Z_VERSION_ERROR); ADD(Z_NO_COMPRESSION);
    ADD(Z_BEST_SPEED); ADD(Z_BEST_COMPRESSION); ADD(Z_DEFAULT_COMPRESSION);
    ADD(Z_FILTERED); ADD(Z_HUFFMAN_ONLY); ADD(Z_RLE); ADD(Z_FIXED);
    ADD(Z_DEFAULT_STRATEGY); ADD(ZLIB_VERNUM);
    ADD(DEFLATE); ADD(INFLATE); ADD(GZIP); ADD(GUNZIP);
    ADD(DEFLATERAW); ADD(INFLATERAW); ADD(UNZIP);
    ADD(BROTLI_DECODE); ADD(BROTLI_ENCODE); ADD(ZSTD_COMPRESS); ADD(ZSTD_DECOMPRESS);
    ADD(BROTLI_OPERATION_PROCESS); ADD(BROTLI_OPERATION_FLUSH);
    ADD(BROTLI_OPERATION_FINISH); ADD(BROTLI_OPERATION_EMIT_METADATA);
    ADD(BROTLI_PARAM_MODE); ADD(BROTLI_MODE_GENERIC); ADD(BROTLI_MODE_TEXT);
    ADD(BROTLI_MODE_FONT); ADD(BROTLI_DEFAULT_MODE); ADD(BROTLI_PARAM_QUALITY);
    ADD(BROTLI_MIN_QUALITY); ADD(BROTLI_MAX_QUALITY); ADD(BROTLI_DEFAULT_QUALITY);
    ADD(BROTLI_PARAM_LGWIN); ADD(BROTLI_MIN_WINDOW_BITS); ADD(BROTLI_MAX_WINDOW_BITS);
    ADD(BROTLI_LARGE_MAX_WINDOW_BITS); ADD(BROTLI_DEFAULT_WINDOW);
    ADD(BROTLI_PARAM_LGBLOCK); ADD(BROTLI_MIN_INPUT_BLOCK_BITS);
    ADD(BROTLI_MAX_INPUT_BLOCK_BITS); ADD(BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING);
    ADD(BROTLI_PARAM_SIZE_HINT); ADD(BROTLI_PARAM_LARGE_WINDOW);
    ADD(BROTLI_PARAM_NPOSTFIX); ADD(BROTLI_PARAM_NDIRECT);
    ADD(BROTLI_DECODER_RESULT_ERROR); ADD(BROTLI_DECODER_RESULT_SUCCESS);
    ADD(BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT); ADD(BROTLI_DECODER_RESULT_NEEDS_MORE_OUTPUT);
    ADD(BROTLI_DECODER_PARAM_DISABLE_RING_BUFFER_REALLOCATION);
    ADD(BROTLI_DECODER_PARAM_LARGE_WINDOW);
#define ENTRY(prefix, name, value) ADD(BROTLI_DECODER##prefix##name);
#define SEPARATOR
    BROTLI_DECODER_ERROR_CODES_LIST(ENTRY, SEPARATOR)
#undef ENTRY
#undef SEPARATOR
    ADD(ZSTD_e_continue); ADD(ZSTD_e_flush); ADD(ZSTD_e_end);
    ADD(ZSTD_fast); ADD(ZSTD_dfast); ADD(ZSTD_greedy); ADD(ZSTD_lazy); ADD(ZSTD_lazy2);
    ADD(ZSTD_btlazy2); ADD(ZSTD_btopt); ADD(ZSTD_btultra); ADD(ZSTD_btultra2);
    ADD(ZSTD_c_compressionLevel); ADD(ZSTD_c_windowLog); ADD(ZSTD_c_hashLog);
    ADD(ZSTD_c_chainLog); ADD(ZSTD_c_searchLog); ADD(ZSTD_c_minMatch);
    ADD(ZSTD_c_targetLength); ADD(ZSTD_c_strategy); ADD(ZSTD_c_enableLongDistanceMatching);
    ADD(ZSTD_c_ldmHashLog); ADD(ZSTD_c_ldmMinMatch); ADD(ZSTD_c_ldmBucketSizeLog);
    ADD(ZSTD_c_ldmHashRateLog); ADD(ZSTD_c_contentSizeFlag); ADD(ZSTD_c_checksumFlag);
    ADD(ZSTD_c_dictIDFlag); ADD(ZSTD_c_nbWorkers); ADD(ZSTD_c_jobSize);
    ADD(ZSTD_c_overlapLog); ADD(ZSTD_d_windowLogMax); ADD(ZSTD_CLEVEL_DEFAULT);
#define ENTRY(name) ADD(ZSTD_error_##name);
    ZSTD_ERRORS(ENTRY)
#undef ENTRY
#undef ADD
    return obj;
}

void nm_shutdown_zlib(JSContext *ctx) {
    for (Work *job = pending_work; job; job = job->next) {
        if (job->ctx != ctx) continue;
        JS_FreeValue(ctx, job->callback);
        job->callback = JS_UNDEFINED;
        job->codec->closing = 1;
        uv_cancel((uv_req_t *)&job->req);
    }
}

int nm_install_zlib(JSContext *ctx, JSValueConst host) {
    uv_once(&codec_once, register_codec);
    static const JSClassDef klass = { .class_name = "CompressionHandle", .finalizer = finalize_codec };
    JSRuntime *rt = JS_GetRuntime(ctx);
    if (!JS_IsRegisteredClass(rt, codec_class) && JS_NewClass(rt, codec_class, &klass) < 0) return -1;
    JSValue versions = JS_NewObjectProto(ctx, JS_NULL);
    unsigned br = BrotliEncoderVersion();
    char brotli[32];
    snprintf(brotli, sizeof(brotli), "%u.%u.%u", br >> 24, (br >> 12) & 4095, br & 4095);
    JS_SetPropertyStr(ctx, versions, "zlib", JS_NewString(ctx, zlibVersion()));
    JS_SetPropertyStr(ctx, versions, "brotli", JS_NewString(ctx, brotli));
    JS_SetPropertyStr(ctx, versions, "zstd", JS_NewString(ctx, ZSTD_versionString()));
    if (JS_SetPropertyStr(ctx, host, "zlibVersions", versions) < 0 ||
        JS_SetPropertyStr(ctx, host, "zlibConstants", codec_constants(ctx)) < 0 ||
        nm_bind(ctx, host, "zlibOpen", codec_open, 8) < 0 ||
        nm_bind(ctx, host, "zlibStep", codec_step, 4) < 0 ||
        nm_bind(ctx, host, "zlibParams", codec_params, 3) < 0 ||
        nm_bind(ctx, host, "zlibClose", codec_close, 1) < 0)
        return -1;
    return nm_bind(ctx, host, "zlibCrc32", codec_crc, 2);
}
