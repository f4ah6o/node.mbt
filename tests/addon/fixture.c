// A standalone add-on compiled once, then loaded unmodified by both CLIs.
// The data pointer owned by each callback is never shared between JS engines.
// This fixture uses node_api_create_buffer_from_arraybuffer (Node-API 10).
#define NAPI_VERSION 10
#include <node_api.h>
#include <assert.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CHECK(call) do { \
    if ((call) != napi_ok) { \
        bool pending = false; \
        napi_is_exception_pending(env, &pending); \
        if (!pending) napi_throw_error(env, "ERR_FIXTURE", #call); \
        return NULL; \
    } \
} while (0)

#define ARGS(n) \
    size_t argc = (n); napi_value argv[n]; \
    CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL)); \
    if (argc < (n)) { napi_throw_type_error(env, "ERR_COUNT", "Missing argument"); return NULL; }

static napi_value add(napi_env env, napi_callback_info info) {
    ARGS(2);
    double x, y;
    napi_value value;
    CHECK(napi_get_value_double(env, argv[0], &x));
    CHECK(napi_get_value_double(env, argv[1], &y));
    CHECK(napi_create_double(env, x + y, &value));
    return value;
}

static napi_value invoke(napi_env env, napi_callback_info info) {
    ARGS(3);
    napi_escapable_handle_scope scope;
    napi_value answer, result;
    CHECK(napi_open_escapable_handle_scope(env, &scope));
    napi_status status = napi_call_function(env, argv[0], argv[1], 1, argv + 2, &answer);
    if (status == napi_pending_exception) {
        CHECK(napi_get_and_clear_last_exception(env, &answer));
    } else if (status != napi_ok) {
        napi_close_escapable_handle_scope(env, scope);
        napi_throw_type_error(env, "ERR_FUNCTION", "Expected function");
        return NULL;
    }
    CHECK(napi_escape_handle(env, scope, answer, &result));
    CHECK(napi_close_escapable_handle_scope(env, scope));
    return result;
}

static napi_value mutate(napi_env env, napi_callback_info info) {
    ARGS(1);
    size_t length, offset, bytes;
    uint8_t *ptr;
    void *raw;
    napi_typedarray_type type;
    napi_value array, buffer, view;
    CHECK(napi_get_typedarray_info(env, argv[0], &type, &length, (void **)&ptr, &array, &offset));
    if (type != napi_uint8_array || !length) {
        napi_throw_range_error(env, "ERR_BYTES", "Expected nonempty byte view");
        return NULL;
    }
    CHECK(node_api_create_buffer_from_arraybuffer(env, array, offset, length, &buffer));
    CHECK(napi_get_buffer_info(env, buffer, &raw, &bytes));
    assert(raw == ptr && bytes == length);
    CHECK(napi_create_dataview(env, length, array, offset, &view));
    size_t start;
    CHECK(napi_get_dataview_info(env, view, &bytes, &raw, NULL, &start));
    assert(raw == ptr && bytes == length && start == offset);
    ptr[0] ^= 0xff;
    ptr[length - 1] ^= 0x55;
    return buffer;
}

// Allocate sparse storage and expose only its last four bytes to JS.
static napi_value largeView(napi_env env, napi_callback_info info) {
    ARGS(1);
    int64_t requested;
    CHECK(napi_get_value_int64(env, argv[0], &requested));
    if (requested < 4 || (uint64_t)requested > SIZE_MAX) {
        napi_throw_range_error(env, "ERR_BYTES", "Invalid length");
        return NULL;
    }
    size_t size = (size_t)requested;
    void *base, *ptr;
    napi_value array, data, view;
    CHECK(napi_create_arraybuffer(env, size, &base, &array));
    CHECK(napi_create_dataview(env, size - 1, array, 1, &data));
    size_t length, offset;
    CHECK(napi_get_dataview_info(env, data, &length, &ptr, NULL, &offset));
    if (length != size - 1 || offset != 1 || ptr != (uint8_t *)base + 1) {
        napi_throw_error(env, "ERR_VIEW", "Incorrect DataView extent");
        return NULL;
    }
    CHECK(napi_create_typedarray(env, napi_uint8_array, 4, array, size - 4, &view));
    return view;
}

static void record(char event) {
    FILE *log = fopen("finalizers.log", "ab");
    assert(log);
    assert(fputc(event, log) != EOF);
    assert(fclose(log) == 0);
}

static void release_string(napi_env env, void *data, void *hint) {
    assert(data == hint);
    free(data);
    record('S');
}

// Supply a caller-owned allocation. With an explicit length its last byte
// belongs to the payload, so consumers must not assume a NUL terminator.
static napi_value externalString(napi_env env, napi_callback_info info) {
    ARGS(3);
    bool wide, automatic;
    CHECK(napi_get_value_bool(env, argv[1], &wide));
    CHECK(napi_get_value_bool(env, argv[2], &automatic));
    size_t length;
    if (wide) {
        CHECK(napi_get_value_string_utf16(env, argv[0], NULL, 0, &length));
    } else {
        CHECK(napi_get_value_string_latin1(env, argv[0], NULL, 0, &length));
    }
    assert(length < 4096);
    size_t width = wide ? sizeof(char16_t) : 1;
    void *input = malloc((length + 1) * width);
    assert(input);
    if (wide) {
        CHECK(napi_get_value_string_utf16(env, argv[0], input, length + 1, NULL));
    } else {
        CHECK(napi_get_value_string_latin1(env, argv[0], input, length + 1, NULL));
    }
    if (length && !automatic) {
        void *bytes = malloc(length * width);
        assert(bytes);
        memcpy(bytes, input, length * width);
        free(input);
        input = bytes;
    }
    napi_value value, flag, result;
    bool copied = true;
    size_t n = automatic ? NAPI_AUTO_LENGTH : length;
    napi_status status = wide
        ? node_api_create_external_string_utf16(env, input, n, release_string, input, &value, &copied)
        : node_api_create_external_string_latin1(env, input, n, release_string, input, &value, &copied);
    if (status != napi_ok) free(input);
    CHECK(status);
    CHECK(napi_get_boolean(env, copied, &flag));
    CHECK(napi_create_array_with_length(env, 2, &result));
    CHECK(napi_set_element(env, result, 0, value));
    CHECK(napi_set_element(env, result, 1, flag));
    return result;
}

static void release_bytes(napi_env env, void *data, void *hint) {
    assert(data == hint);
    free(data);
    record('B');
}

static void release_external(napi_env env, void *data, void *hint) {
    assert(data == hint);
    free(data);
    record('E');
}

static void release_wrap(napi_env env, void *data, void *hint) {
    assert(data == hint);
    free(data);
    record('W');
}

static void cleanup(void *data) { record(*(const char *)data); }

static void cleanup_async(napi_async_cleanup_hook_handle handle, void *data) {
    record('A');
    assert(napi_remove_async_cleanup_hook(handle) == napi_ok);
}

static napi_value observe(napi_env env, napi_callback_info info) {
    napi_value result, bytes, token;
    const napi_type_tag tag = {UINT64_C(0x123456781234), UINT64_C(0x8765443321)};
    bool matches;
    char *data = malloc(5);
    int *external = malloc(sizeof(*external)), *wrapped = malloc(sizeof(*wrapped));
    assert(data && external && wrapped);
    memcpy(data, "test!", 5);
    CHECK(napi_create_object(env, &result));
    CHECK(napi_create_external_buffer(env, 5, data, release_bytes, data, &bytes));
    CHECK(napi_create_external(env, external, release_external, external, &token));
    CHECK(napi_wrap(env, result, wrapped, release_wrap, wrapped, NULL));
    CHECK(napi_type_tag_object(env, result, &tag));
    CHECK(napi_check_object_type_tag(env, result, &tag, &matches));
    assert(matches);
    void *pointer = NULL;
    CHECK(napi_unwrap(env, result, &pointer));
    assert(pointer == wrapped);
    CHECK(napi_get_value_external(env, token, &pointer));
    assert(pointer == external);
    CHECK(napi_set_named_property(env, result, "bytes", bytes));
    CHECK(napi_set_named_property(env, result, "token", token));
    CHECK(napi_add_env_cleanup_hook(env, cleanup, (void *)"1"));
    CHECK(napi_add_env_cleanup_hook(env, cleanup, (void *)"2"));
    CHECK(napi_add_async_cleanup_hook(env, cleanup_async, NULL, NULL));
    return result;
}

typedef struct {
    napi_async_work work;
    napi_deferred deferred;
    int32_t value;
} Job;

static void execute(napi_env env, void *data) {
    Job *job = data;
    job->value *= 3;
}

static void complete(napi_env env, napi_status status, void *data) {
    Job *job = data;
    napi_value value;
    assert(status == napi_ok && napi_create_int32(env, job->value, &value) == napi_ok);
    assert((job->value < 0 ? napi_reject_deferred : napi_resolve_deferred)
           (env, job->deferred, value) == napi_ok);
    assert(napi_delete_async_work(env, job->work) == napi_ok);
    free(job);
}

static napi_value work(napi_env env, napi_callback_info info) {
    ARGS(1);
    int32_t input;
    napi_value name, promise;
    CHECK(napi_get_value_int32(env, argv[0], &input));
    CHECK(napi_create_string_utf8(env, "NativeJob", NAPI_AUTO_LENGTH, &name));
    Job *job = calloc(1, sizeof(*job));
    assert(job);
    job->value = input;
    CHECK(napi_create_promise(env, &job->deferred, &promise));
    CHECK(napi_create_async_work(env, NULL, name, execute, complete, job, &job->work));
    CHECK(napi_queue_async_work(env, job->work));
    return promise;
}

typedef struct {
    pthread_t thread;
    napi_threadsafe_function fn;
} Producer;

static void *produce(void *data) {
    Producer *producer = data;
    void *context;
    assert(napi_get_threadsafe_function_context(producer->fn, &context) == napi_ok);
    assert(producer == context);
    for (intptr_t i = 1; i <= 128; ++i)
        assert(napi_call_threadsafe_function(producer->fn, (void *)i, napi_tsfn_blocking) == napi_ok);
    assert(napi_release_threadsafe_function(producer->fn, napi_tsfn_release) == napi_ok);
    return NULL;
}

static void on_item(napi_env env, napi_value callback, void *context, void *data) {
    if (!env) return;
    napi_value item, receiver;
    assert(napi_get_undefined(env, &receiver) == napi_ok);
    assert(napi_create_int32(env, (int32_t)(intptr_t)data, &item) == napi_ok);
    assert(napi_call_function(env, receiver, callback, 1, &item, NULL) == napi_ok);
}

static void producer_done(napi_env env, void *data, void *context) {
    Producer *producer = data;
    assert(producer == context);
    assert(pthread_join(producer->thread, NULL) == 0);
    free(producer);
    record('T');
}

static napi_value stream(napi_env env, napi_callback_info info) {
    ARGS(1);
    napi_value name;
    Producer *producer = calloc(1, sizeof(*producer));
    assert(producer);
    CHECK(napi_create_string_utf8(env, "NativeProducer", NAPI_AUTO_LENGTH, &name));
    CHECK(napi_create_threadsafe_function(env, argv[0], NULL, name, 4, 1, producer,
                                          producer_done, producer, on_item, &producer->fn));
    CHECK(napi_acquire_threadsafe_function(producer->fn));
    assert(pthread_create(&producer->thread, NULL, produce, producer) == 0);
    CHECK(napi_release_threadsafe_function(producer->fn, napi_tsfn_release));
    return NULL;
}

#define METHOD(key) {#key, NULL, key, NULL, NULL, NULL, napi_default_method, NULL}
NAPI_MODULE_INIT() {
    const char *filename;
    uint32_t version;
    const napi_node_version *runtime;
    napi_value name, number, release;
    CHECK(node_api_get_module_file_name(env, &filename));
    CHECK(napi_get_version(env, &version));
    CHECK(napi_get_node_version(env, &runtime));
    CHECK(napi_create_string_utf8(env, filename, NAPI_AUTO_LENGTH, &name));
    CHECK(napi_create_uint32(env, version, &number));
    CHECK(napi_create_string_utf8(env, runtime->release, NAPI_AUTO_LENGTH, &release));
    CHECK(napi_set_named_property(env, exports, "file", name));
    CHECK(napi_set_named_property(env, exports, "version", number));
    CHECK(napi_set_named_property(env, exports, "release", release));
    const napi_property_descriptor props[] = {
        METHOD(add), METHOD(invoke), METHOD(mutate), METHOD(largeView),
        METHOD(externalString), METHOD(observe), METHOD(work), METHOD(stream),
    };
    CHECK(napi_define_properties(env, exports, sizeof(props)/sizeof(*props), props));
    return exports;
}
