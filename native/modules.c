// QuickJS is responsible for parsing, linking, live bindings and evaluation.
// The shared resolver supplies the canonical name relative to the importer.
#include "host.h"
#include "merve_c.h"
#include <stdlib.h>
#include <string.h>

int nm_qjs_prepare_require(JSContext *ctx, JSModuleDef *m);
int nm_qjs_cjs_reentry(JSContext *ctx, JSValueConst name);
void nm_qjs_commonjs(JSModuleDef *m, int suggest);
void nm_qjs_module_diagnostics(JSRuntime *rt, JSValue (*missing)(JSContext *, JSValueConst *),
                               JSValue (*hint)(JSContext *, JSValueConst *));
JSValue nm_qjs_require_facade(JSContext *ctx, JSModuleDef *m);
void nm_qjs_keep_source(JSContext *ctx, JSModuleDef *m, JSValueConst source);
JSValue nm_qjs_pending(JSContext *ctx, JSModuleDef *m);
JSValue nm_qjs_required_tla(JSContext *ctx, JSModuleDef *m);

typedef struct ModuleRecord {
    struct ModuleRecord *next;
    JSValue compiled;
    char name[];
} ModuleRecord;

typedef struct LoadingModule {
    struct LoadingModule *previous;
    const char *name;
} LoadingModule;

struct ModuleStore {
    LoadingModule *loading;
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

// The lexer borrows UTF-8 slices. Copy the names before releasing either
// the analysis or the source, and do not execute the CommonJS wrapper here.
static JSValue cjs_exports(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    size_t len;
    const char *source = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!source) return JS_EXCEPTION;
    merve_analysis scan = merve_parse_commonjs(source, len, NULL);
    if (!scan) {
        JS_FreeCString(ctx, source);
        return JS_ThrowOutOfMemory(ctx);
    }
    // A failed static scan does not preempt the script's syntax error.
    JSValue result = JS_NewArray(ctx);
    if (JS_IsException(result)) goto done;
    for (int reexport = 0; reexport < 2; reexport++) {
        JSValue list = JS_NewArray(ctx);
        if (JS_IsException(list)) goto fail;
        size_t n = reexport ? merve_get_reexports_count(scan) : merve_get_exports_count(scan);
        for (size_t i = 0; i < n; i++) {
            merve_string name = reexport ? merve_get_reexport_name(scan, i) : merve_get_export_name(scan, i);
            JSValue entry = JS_NewStringLen(ctx, name.data, name.length);
            if (JS_IsException(entry) ||
                JS_DefinePropertyValueUint32(ctx, list, i, entry, JS_PROP_C_W_E) < 0) {
                JS_FreeValue(ctx, list);
                goto fail;
            }
        }
        if (JS_DefinePropertyValueUint32(ctx, result, reexport, list, JS_PROP_C_W_E) < 0)
            goto fail;
    }
    goto done;
 fail:
    JS_FreeValue(ctx, result);
    result = JS_EXCEPTION;
 done:
    merve_free(scan);
    JS_FreeCString(ctx, source);
    return result;
}

int nm_qjs_synthetic_binding(JSContext *ctx, JSModuleDef *m, JSAtom name,
                             JSValueConst table, int declare);

static int exports(JSContext *ctx, JSModuleDef *m, JSValueConst payload, int declare) {
    // Plain tables are ready to use. A CJS payload contains its statically
    // declared table and a private initializer, called only at evaluation.
    int deferred = JS_IsArray(ctx, payload);
    if (deferred < 0) return -1;
    JSValue table = deferred ? JS_GetPropertyUint32(ctx, payload, 0) : JS_DupValue(ctx, payload);
    if (JS_IsException(table)) return -1;
    int rc = -1;
    if (deferred && !declare) {
        JSValue init = JS_GetPropertyUint32(ctx, payload, 1);
        if (JS_IsException(init)) goto done;
        JSValue result = JS_Call(ctx, init, JS_UNDEFINED, 1, &table);
        JS_FreeValue(ctx, init);
        if (JS_IsException(result)) goto done;
        JS_FreeValue(ctx, result);
    }
    JSPropertyEnum *props = NULL;
    uint32_t count;
    if (JS_GetOwnPropertyNames(ctx, &props, &count, table, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) < 0)
        goto done;
    rc = 0;
    for (uint32_t i = 0; i < count; i++) {
        rc = nm_qjs_synthetic_binding(ctx, m, props[i].atom, table, declare);
        if (rc < 0) break;
    }
    JS_FreePropertyEnum(ctx, props, count);
 done:
    JS_FreeValue(ctx, table);
    return rc;
}

static int synthetic_init(JSContext *ctx, JSModuleDef *m) {
    JSValue payload = JS_GetModulePrivateValue(ctx, m);
    int rc = exports(ctx, m, payload, 0);
    JS_FreeValue(ctx, payload);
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

// The host owns import-attribute semantics. Return an owned atom for the
// additional key, or JS_ATOM_NULL for the ordinary JavaScript module map.
int nm_import_type(JSContext *ctx, const char *name, JSValueConst attributes, JSAtom *out) {
    JSValue args[] = { JS_NewString(ctx, name), attributes };
    if (JS_IsException(args[0])) return -1;
    JSValue type = nm_call(ctx, "esmImportType", 2, args);
    JS_FreeValue(ctx, args[0]);
    if (JS_IsException(type)) return -1;
    if (JS_IsUndefined(type)) {
        *out = JS_ATOM_NULL;
        return 0;
    }
    *out = JS_ValueToAtom(ctx, type);
    JS_FreeValue(ctx, type);
    return *out == JS_ATOM_NULL ? -1 : 0;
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

static JSModuleDef *load_module(JSContext *ctx, const char *name, void *opaque, JSValueConst attributes) {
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
        if (JS_IsArray(ctx, payload) > 0) {
            // Type-stripped CJS shares the translation and cycle machinery
            // but retains the ordinary missing-export diagnostic.
            JSValue suggest = JS_GetPropertyUint32(ctx, payload, 2);
            if (JS_IsException(suggest)) {
                JS_FreeValue(ctx, payload);
                return NULL;
            }
            nm_qjs_commonjs(m, JS_ToBool(ctx, suggest));
            JS_FreeValue(ctx, suggest);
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

static JSModuleDef *load(JSContext *ctx, const char *name, void *opaque, JSValueConst attributes) {
    ModuleStore *store = opaque;
    LoadingModule frame = { store->loading, name };
    store->loading = &frame;
    JSModuleDef *m = load_module(ctx, name, store, attributes);
    store->loading = frame.previous;
    return m;
}

void nm_qjs_async_import(JSRuntime *rt, int (*hook)(JSContext *, JSValueConst *));
int nm_qjs_has_module(JSContext *ctx, JSValueConst name, int evaluating, JSValueConst type);

static JSValue esm_package_hint(JSContext *ctx, JSValueConst *args) {
    ModuleStore *store = JS_GetContextOpaque(ctx) ? nm_modules(ctx) : NULL;
    if (!store || ctx != store->main) return JS_UNDEFINED;
    return nm_call(ctx, "esmPackageHint", 1, args);
}

static JSValue missing_cjs_export(JSContext *ctx, JSValueConst *args) {
    ModuleStore *store = JS_GetContextOpaque(ctx) ? nm_modules(ctx) : NULL;
    if (!store || ctx != store->main) return JS_UNDEFINED;
    return nm_call(ctx, "missingCJSExport", 5, args);
}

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
    int loaded = nm_qjs_has_module(ctx, argv[0], argc > 1 && JS_ToBool(ctx, argv[1]),
                                   argc > 2 ? argv[2] : JS_UNDEFINED);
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

static JSValue module_locations(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_NewArray(ctx);
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    ModuleRecord *rec = find_record(nm_modules(ctx), name);
    JS_FreeCString(ctx, name);
    if (!rec) return JS_NewArray(ctx);
    JSModuleDef *m = JS_VALUE_GET_PTR(rec->compiled);
    return argc > 1 && JS_ToBool(ctx, argv[1]) ? nm_qjs_required_tla(ctx, m) : nm_qjs_pending(ctx, m);
}

static JSValue require_facade(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    ModuleRecord *rec = find_record(nm_modules(ctx), name);
    JS_FreeCString(ctx, name);
    if (!rec) return JS_ThrowTypeError(ctx, "Expected an ECMAScript module");
    return nm_qjs_require_facade(ctx, JS_VALUE_GET_PTR(rec->compiled));
}

// A successful namespace is always an object. Return undefined for an
// asynchronous graph and null for a cycle across the CJS/ESM boundary.
static JSValue require_esm(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    ModuleStore *store = nm_modules(ctx);
    for (LoadingModule *frame = store->loading; frame; frame = frame->previous) {
        if (!strcmp(frame->name, name)) {
            JS_FreeCString(ctx, name);
            return JS_NULL;
        }
    }
    ModuleRecord *rec = find_record(store, name);
    if (!rec) {
        int reentry = nm_qjs_cjs_reentry(ctx, argv[0]);
        if (reentry) {
            JS_FreeCString(ctx, name);
            return reentry < 0 ? JS_EXCEPTION : JS_NULL;
        }
    }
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
    int state = nm_qjs_prepare_require(ctx, m);
    if (state < 0) return JS_EXCEPTION;
    if (state == 2) return JS_NULL;
    if (state == 1) return JS_UNDEFINED;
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
    default:
        result = JS_UNDEFINED;
        break;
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
        nm_bind(ctx, host, "cjsExports", cjs_exports, 1) ||
        nm_bind(ctx, host, "retireLayer", retire_layer, 1) ||
        nm_bind(ctx, host, "moduleLocations", module_locations, 1) ||
        nm_bind(ctx, host, "requireESM", require_esm, 1) ||
        nm_bind(ctx, host, "requireFacade", require_facade, 1) ||
        nm_bind(ctx, host, "checkModule", check_module, 2)) return NULL;
    ModuleStore *store = calloc(1, sizeof(*store));
    if (!store) { JS_ThrowOutOfMemory(ctx); return NULL; }
    store->main = ctx;
    nm_qjs_module_diagnostics(JS_GetRuntime(ctx), missing_cjs_export, esm_package_hint);
    JS_SetModuleLoaderFunc2(JS_GetRuntime(ctx), normalize, load, NULL, store);
    return store;
}
