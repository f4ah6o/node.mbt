// QuickJS is responsible for parsing, linking, live bindings and evaluation.
// The shared resolver supplies the canonical name relative to the importer.
#include "host.h"
#include <stdlib.h>
#include <string.h>

int nm_qjs_async_graph(JSModuleDef *m);
void nm_qjs_keep_source(JSContext *ctx, JSModuleDef *m, JSValueConst source);
JSValue nm_qjs_pending(JSContext *ctx, JSModuleDef *m);

typedef struct ModuleRecord {
    struct ModuleRecord *next;
    JSValue compiled;
    char name[];
} ModuleRecord;

struct ModuleStore {
    ModuleRecord *head;
    JSContext *main;
};

void nm_free_modules(JSContext *ctx, ModuleStore *store) {
    if (!store) return;
    while (store->head) {
        ModuleRecord *record = store->head;
        store->head = record->next;
        JS_FreeValue(ctx, record->compiled);
        free(record);
    }
    free(store);
}

extern JSValueConst nm_qjs_import_attributes(JSContext *ctx);

static char *normalize(JSContext *ctx, const char *base, const char *id, void *opaque) {
    if (ctx != ((ModuleStore *)opaque)->main) {
        JSValue error = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, error, "code", JS_NewString(ctx, "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING"));
        JS_DefinePropertyValueStr(ctx, error, "message",
            JS_NewString(ctx, "A dynamic import callback was not specified."),
            JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
        JS_Throw(ctx, error);
        return NULL;
    }
    JSValue args[] = { JS_NewString(ctx, id), JS_NewString(ctx, base ? base : ""),
                       nm_qjs_import_attributes(ctx) };
    JSValue result = nm_call(ctx, "esmResolve", 3, args);
    JS_FreeValue(ctx, args[0]);
    JS_FreeValue(ctx, args[1]);
    if (JS_IsException(result)) return NULL;
    size_t size;
    const char *name = JS_ToCStringLen(ctx, &size, result);
    char *canonical = NULL;
    if (name && size == strlen(name)) canonical = js_strdup(ctx, name);
    else if (name) JS_ThrowTypeError(ctx, "Invalid module name");
    JS_FreeCString(ctx, name);
    JS_FreeValue(ctx, result);
    return canonical;
}

static int exports(JSContext *ctx, JSModuleDef *m, JSValueConst obj, int declare) {
    JSPropertyEnum *props = NULL;
    uint32_t count;
    if (JS_GetOwnPropertyNames(ctx, &props, &count, obj, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) < 0)
        return -1;
    int rc = 0;
    for (uint32_t i = 0; i < count; i++) {
        const char *name = JS_AtomToCString(ctx, props[i].atom);
        if (!name) { rc = -1; break; }
        if (declare) rc = JS_AddModuleExport(ctx, m, name);
        else {
            JSValue val = JS_GetProperty(ctx, obj, props[i].atom);
            rc = JS_IsException(val) ? -1 : JS_SetModuleExport(ctx, m, name, val);
        }
        JS_FreeCString(ctx, name);
        if (rc < 0) break;
    }
    JS_FreePropertyEnum(ctx, props, count);
    return rc;
}

static int synthetic_init(JSContext *ctx, JSModuleDef *m) {
    JSValue obj = JS_GetModulePrivateValue(ctx, m);
    int rc = exports(ctx, m, obj, 0);
    JS_FreeValue(ctx, obj);
    JS_SetModulePrivateValue(ctx, m, JS_UNDEFINED);
    return rc;
}

JSValue nm_trace_dynamic_import(JSContext *ctx, JSValueConst promise,
                                JSValueConst specifier, JSValueConst base) {
    // Imports from a vm realm use their own policy. Never pass their
    // objects across contexts or deliver events in the main realm.
    ModuleStore *store = JS_GetContextOpaque(ctx) ? nm_modules(ctx) : NULL;
    if (!store || ctx != store->main) return JS_DupValue(ctx, promise);
    JSValue args[] = { promise, specifier, base };
    return nm_call(ctx, "traceDynamicImport", 3, args);
}

int nm_cached_import(JSContext *ctx, const char *name, JSValueConst attributes) {
    JSValue args[] = { JS_NewString(ctx, name), attributes };
    if (JS_IsException(args[0])) return -1;
    JSValue checked = nm_call(ctx, "validateCachedImport", 2, args);
    JS_FreeValue(ctx, args[0]);
    if (JS_IsException(checked)) return -1;
    JS_FreeValue(ctx, checked);
    return 0;
}

static JSModuleDef *load(JSContext *ctx, const char *name, void *opaque, JSValueConst attributes) {
    ModuleStore *store = opaque;
    JSValue args[] = { JS_NewString(ctx, name), attributes };
    JSValue payload = nm_call(ctx, "esmPayload", 2, args);
    JS_FreeValue(ctx, args[0]);
    if (JS_IsException(payload)) return NULL;
    // An export table keeps CJS identity (functions, cycles and typed views)
    // intact and avoids manufacturing JavaScript source from property names.
    if (!JS_IsString(payload)) {
        JSModuleDef *m = JS_NewCModule(ctx, name, synthetic_init);
        if (!m || exports(ctx, m, payload, 1) < 0) {
            JS_FreeValue(ctx, payload);
            return NULL;
        }
        JS_SetModulePrivateValue(ctx, m, payload);
        return m;
    }
    size_t size;
    const char *source = JS_ToCStringLen(ctx, &size, payload);
    JSValue compiled = source ? JS_Eval(ctx, source, size, name,
        JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY) : JS_EXCEPTION;
    if (!JS_IsException(compiled))
        nm_qjs_keep_source(ctx, JS_VALUE_GET_PTR(compiled), payload);
    JS_FreeCString(ctx, source);
    JS_FreeValue(ctx, payload);
    if (JS_IsException(compiled)) return NULL;
    JSModuleDef *m = JS_VALUE_GET_PTR(compiled);
    JSValue meta[] = { JS_GetImportMeta(ctx, m), JS_NewString(ctx, name) };
    JSValue result = JS_IsException(meta[0]) ? JS_EXCEPTION : nm_call(ctx, "importMeta", 2, meta);
    JS_FreeValue(ctx, meta[0]);
    JS_FreeValue(ctx, meta[1]);
    if (JS_IsException(result)) {
        JS_FreeValue(ctx, compiled);
        return NULL;
    }
    JS_FreeValue(ctx, result);
    ModuleRecord *record = malloc(sizeof(*record) + strlen(name) + 1);
    if (!record) {
        JS_FreeValue(ctx, compiled);
        JS_ThrowOutOfMemory(ctx);
        return NULL;
    }
    strcpy(record->name, name);
    record->compiled = compiled;
    record->next = store->head;
    store->head = record;
    return m;
}

void nm_qjs_async_import(JSRuntime *rt, int (*hook)(JSContext *, JSValueConst *));
int nm_qjs_has_module(JSContext *ctx, JSValueConst name);

static int dispatch_async_import(JSContext *ctx, JSValueConst *argv) {
    ModuleStore *store = JS_GetContextOpaque(ctx) ? nm_modules(ctx) : NULL;
    if (!store || ctx != store->main) return 0;
    JSValue result = nm_call(ctx, "dispatchAsyncImport", 5, argv);
    if (JS_IsException(result)) return -1;
    int handled = JS_ToBool(ctx, result);
    JS_FreeValue(ctx, result);
    return handled;
}

static JSValue enable_async_import(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    nm_qjs_async_import(JS_GetRuntime(ctx), dispatch_async_import);
    return JS_UNDEFINED;
}

static JSValue has_module(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    int loaded = nm_qjs_has_module(ctx, argv[0]);
    return loaded < 0 ? JS_EXCEPTION : JS_NewBool(ctx, loaded);
}

int nm_qjs_sync_exports(JSContext *ctx, JSValueConst name, JSValueConst obj, JSModuleInitFunc *init);

static JSValue sync_exports(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2 || !JS_IsString(argv[0]) || !JS_IsObject(argv[1]))
        return JS_ThrowTypeError(ctx, "Expected a built-in module and its exports");
    if (nm_qjs_sync_exports(ctx, argv[0], argv[1], synthetic_init) < 0)
        return JS_EXCEPTION;
    return JS_UNDEFINED;
}

static JSValue import_entry(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    JSValue result = JS_LoadModule(ctx, name, name);
    JS_FreeCString(ctx, name);
    return result;
}

int nm_qjs_retired(JSModuleDef *m);
int nm_qjs_retire_layer(JSContext *ctx, const char *prefix);

static JSValue retire_layer(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1 || !JS_IsString(argv[0]))
        return JS_ThrowTypeError(ctx, "Expected a mount URL");
    const char *prefix = JS_ToCString(ctx, argv[0]);
    if (!prefix) return JS_EXCEPTION;
    int result = nm_qjs_retire_layer(ctx, prefix);
    JS_FreeCString(ctx, prefix);
    return result < 0 ? JS_EXCEPTION : JS_UNDEFINED;
}

static ModuleRecord *find_record(ModuleStore *store, const char *name) {
    for (ModuleRecord *rec = store->head; rec; rec = rec->next) {
        if (!strcmp(rec->name, name) && !nm_qjs_retired(JS_VALUE_GET_PTR(rec->compiled)))
            return rec;
    }
    return NULL;
}

static JSValue pending_modules(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_NewArray(ctx);
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    ModuleRecord *rec = find_record(nm_modules(ctx), name);
    JS_FreeCString(ctx, name);
    return rec ? nm_qjs_pending(ctx, JS_VALUE_GET_PTR(rec->compiled)) : JS_NewArray(ctx);
}

static JSValue require_esm(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    ModuleStore *store = nm_modules(ctx);
    ModuleRecord *rec = find_record(store, name);
    if (!rec && load(ctx, name, store, JS_UNDEFINED)) {
        rec = store->head;
        if (!rec || strcmp(rec->name, name)) {
            JS_FreeCString(ctx, name);
            return JS_ThrowTypeError(ctx, "Expected an ECMAScript module");
        }
    }
    JS_FreeCString(ctx, name);
    if (!rec) return JS_EXCEPTION;
    JSModuleDef *m = JS_VALUE_GET_PTR(rec->compiled);
    if (nm_qjs_async_graph(m)) {
        if (argc > 1 && JS_ToBool(ctx, argv[1])) return JS_UNDEFINED;
        JSValue err = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, err, "code", JS_NewString(ctx, "ERR_REQUIRE_ASYNC_MODULE"));
        JS_SetPropertyStr(ctx, err, "message", JS_NewString(ctx, "Use import() for a module with top-level await"));
        return JS_Throw(ctx, err);
    }
    JSValue promise = JS_EvalFunction(ctx, JS_DupValue(ctx, rec->compiled));
    if (JS_IsException(promise)) return JS_EXCEPTION;
    JSValue result;
    switch (JS_PromiseState(ctx, promise)) {
    case JS_PROMISE_FULFILLED:
        result = JS_GetModuleNamespace(ctx, m);
        break;
    case JS_PROMISE_REJECTED:
        nm_mark_handled(ctx, promise);
        result = JS_Throw(ctx, JS_PromiseResult(ctx, promise));
        break;
    default: {
        JSValue err = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, err, "code", JS_NewString(ctx, "ERR_REQUIRE_ASYNC_MODULE"));
        JS_SetPropertyStr(ctx, err, "message", JS_NewString(ctx, "Use import() for a module with top-level await"));
        result = JS_Throw(ctx, err);
        break;
    }
    }
    JS_FreeValue(ctx, promise);
    return result;
}

static JSValue check_module(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    size_t size;
    const char *source = JS_ToCStringLen(ctx, &size, argv[0]);
    if (!source) return JS_EXCEPTION;
    const char *name = JS_ToCString(ctx, argv[1]);
    JSValue value = name ? JS_Eval(ctx, source, size, name,
        JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY) : JS_EXCEPTION;
    JS_FreeCString(ctx, name);
    JS_FreeCString(ctx, source);
    if (JS_IsException(value)) return value;
    JS_FreeValue(ctx, value);
    return JS_UNDEFINED;
}

ModuleStore *nm_install_modules(JSContext *ctx, JSValueConst host) {
    if (nm_bind(ctx, host, "importEntry", import_entry, 1) ||
        nm_bind(ctx, host, "enableAsyncImport", enable_async_import, 0) ||
        nm_bind(ctx, host, "hasModule", has_module, 1) ||
        nm_bind(ctx, host, "syncExports", sync_exports, 2) ||
        nm_bind(ctx, host, "retireLayer", retire_layer, 1) ||
        nm_bind(ctx, host, "pendingModules", pending_modules, 1) ||
        nm_bind(ctx, host, "requireESM", require_esm, 1) ||
        nm_bind(ctx, host, "checkModule", check_module, 2)) return NULL;
    ModuleStore *store = calloc(1, sizeof(*store));
    if (!store) { JS_ThrowOutOfMemory(ctx); return NULL; }
    store->main = ctx;
    JS_SetModuleLoaderFunc2(JS_GetRuntime(ctx), normalize, load, NULL, store);
    return store;
}
