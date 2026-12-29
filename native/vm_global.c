/* A contextified global is a live view, not a copy made at the script
 * boundary. Both saved functions and continuations use the same object.
 * The sandbox retains its original identity and prototype. */
#include "host.h"

typedef struct {
    JSValue sandbox;
    JSValue inner;       /* intrinsic properties and global var declarations */
    JSValue bindings;    /* unresolved JSVarRefs, never visible to JavaScript */
} VmGlobal;

static JSClassID global_class;
static uv_once_t global_once = UV_ONCE_INIT;
void nm_qjs_vm_install_global(JSContext *, JSValue, JSValueConst,
                              JSValue (*)(JSContext *, JSValueConst, JSAtom, JSValueConst, int));
int nm_qjs_vm_should_throw(JSContext *, int);

static void new_class(void) {
    JS_NewClassID(&global_class);
}

static void finalize(JSRuntime *rt, JSValue obj) {
    VmGlobal *g = JS_GetOpaque(obj, global_class);
    if (!g) return;
    JS_FreeValueRT(rt, g->sandbox);
    JS_FreeValueRT(rt, g->inner);
    JS_FreeValueRT(rt, g->bindings);
    js_free_rt(rt, g);
}

static void mark(JSRuntime *rt, JSValueConst obj, JS_MarkFunc *visit) {
    VmGlobal *g = JS_GetOpaque(obj, global_class);
    if (!g) return;
    JS_MarkValue(rt, g->sandbox, visit);
    JS_MarkValue(rt, g->inner, visit);
    JS_MarkValue(rt, g->bindings, visit);
}

static int get_own(JSContext *ctx, JSPropertyDescriptor *desc,
                   JSValueConst obj, JSAtom key) {
    VmGlobal *g = JS_GetOpaque(obj, global_class);
    int found = JS_GetOwnProperty(ctx, desc, g->sandbox, key);
    return found ? found : JS_GetOwnProperty(ctx, desc, g->inner, key);
}

static JSValue lookup(JSContext *ctx, JSValueConst obj, JSAtom key,
                      JSValueConst receiver, int throw_ref_error) {
    VmGlobal *g = JS_GetOpaque(obj, global_class);
    /* Ordinary reads can see inherited sandbox properties. In contrast,
     * "in" and descriptor queries consider only own sandbox properties
     * before searching the inner prototype chain. */
    int found = JS_HasProperty(ctx, g->sandbox, key);
    if (found < 0) return JS_EXCEPTION;
    if (found) {
        JSValue value = JS_GetProperty(ctx, g->sandbox, key);
        if (JS_StrictEq(ctx, value, g->sandbox)) {
            JS_FreeValue(ctx, value);
            return JS_DupValue(ctx, obj);
        }
        return value;
    }
    found = JS_GetOwnProperty(ctx, NULL, g->inner, key);
    if (found < 0) return JS_EXCEPTION;
    if (found) return JS_GetPropertyInternal(ctx, g->inner, key, receiver, 0);
    JSValue proto = JS_GetPrototype(ctx, obj);
    if (JS_IsException(proto)) return JS_EXCEPTION;
    if (JS_IsNull(proto)) {
        if (!throw_ref_error) return JS_UNDEFINED;
        const char *name = JS_AtomToCString(ctx, key);
        if (!name) return JS_EXCEPTION;
        JS_ThrowReferenceError(ctx, "%s is not defined", name);
        JS_FreeCString(ctx, name);
        return JS_EXCEPTION;
    }
    JSValue value = JS_GetPropertyInternal(ctx, proto, key, receiver, throw_ref_error);
    JS_FreeValue(ctx, proto);
    return value;
}

static JSValue get(JSContext *ctx, JSValueConst obj, JSAtom key, JSValueConst receiver) {
    return lookup(ctx, obj, key, receiver, 0);
}

static int own_flags(JSContext *ctx, JSValueConst object, JSAtom key, int *out) {
    JSPropertyDescriptor desc;
    int found = JS_GetOwnProperty(ctx, &desc, object, key);
    *out = 0;
    if (found > 0) {
        *out = desc.flags;
        JS_FreeValue(ctx, desc.value);
        JS_FreeValue(ctx, desc.getter);
        JS_FreeValue(ctx, desc.setter);
    }
    return found;
}

static int rejected(JSContext *ctx, JSAtom key, int flags) {
    if (!nm_qjs_vm_should_throw(ctx, flags)) return 0;
    const char *name = JS_AtomToCString(ctx, key);
    if (name) {
        JS_ThrowTypeError(ctx, "Cannot redefine property: %s", name);
        JS_FreeCString(ctx, name);
    }
    return -1;
}

static int set(JSContext *ctx, JSValueConst obj, JSAtom key,
               JSValueConst value, JSValueConst receiver, int flags) {
    VmGlobal *g = JS_GetOpaque(obj, global_class);
    int i, s;
    int inner = own_flags(ctx, g->inner, key, &i);
    if (inner < 0) return -1;
    int outer = own_flags(ctx, g->sandbox, key, &s);
    if (outer < 0) return -1;
    if ((inner && !(i & (JS_PROP_GETSET | JS_PROP_WRITABLE))) ||
        (outer && !(s & (JS_PROP_GETSET | JS_PROP_WRITABLE))))
        return rejected(ctx, key, flags);
    if (!JS_StrictEq(ctx, obj, receiver))
        return JS_SetPropertyInternal(ctx, outer ? g->sandbox : g->inner, key,
                                      JS_DupValue(ctx, value), receiver, flags);
    /* New symbol keys belong to the inner global. New string keys can
     * live entirely on the sandbox. Existing inner bindings are updated
     * too, unless the sandbox handled an accessor. */
    if (!inner && !outer) {
        JSValue atom = JS_AtomToValue(ctx, key);
        if (JS_IsException(atom)) return -1;
        int symbol = JS_IsSymbol(atom);
        JS_FreeValue(ctx, atom);
        if (symbol) return JS_SetPropertyInternal(ctx, g->inner, key,
                                                  JS_DupValue(ctx, value), g->inner, flags);
    }
    int rc = JS_SetPropertyInternal(ctx, g->sandbox, key,
                                    JS_DupValue(ctx, value), g->sandbox, 0);
    if (rc < 0 || (outer && (s & JS_PROP_GETSET))) return rc;
    if (rc && !inner) {
        int stored = JS_GetOwnProperty(ctx, NULL, g->sandbox, key);
        if (stored) return stored;
    }
    return JS_SetPropertyInternal(ctx, g->inner, key,
                                  JS_DupValue(ctx, value), g->inner, flags);
}

static int define(JSContext *ctx, JSValueConst obj, JSAtom key, JSValueConst value,
                  JSValueConst getter, JSValueConst setter, int flags) {
    VmGlobal *g = JS_GetOpaque(obj, global_class);
    int attributes;
    int inner = own_flags(ctx, g->inner, key, &attributes);
    if (inner < 0) return -1;
    JSValueConst target = inner && !(attributes & (JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE))
        ? g->inner : g->sandbox;
    if (JS_StrictEq(ctx, target, g->inner) && (flags & JS_PROP_HAS_VALUE)) {
        JSValue old = JS_GetProperty(ctx, target, key);
        if (JS_IsException(old)) return -1;
        int unchanged = JS_SameValue(ctx, value, old);
        JS_FreeValue(ctx, old);
        if (!unchanged) return rejected(ctx, key, flags);
    }
    int rc = JS_DefineProperty(ctx, target, key, value, getter, setter,
                               flags & ~(JS_PROP_THROW | JS_PROP_THROW_STRICT));
    return rc == 0 ? rejected(ctx, key, flags) : rc;
}

static int remove_key(JSContext *ctx, JSValueConst obj, JSAtom key) {
    VmGlobal *g = JS_GetOpaque(obj, global_class);
    int rc = JS_DeleteProperty(ctx, g->sandbox, key, 0);
    return rc > 0 ? JS_DeleteProperty(ctx, g->inner, key, 0) : rc;
}

static int append_keys(JSContext *ctx, JSValueConst keys, JSValueConst object) {
    JSPropertyEnum *names;
    uint32_t count;
    if (JS_GetOwnPropertyNames(ctx, &names, &count, object,
                               JS_GPN_STRING_MASK | JS_GPN_SYMBOL_MASK) < 0) return -1;
    int rc = 0;
    for (uint32_t n = 0; n < count; n++) {
        if (JS_DefinePropertyValue(ctx, keys, names[n].atom, JS_UNDEFINED, JS_PROP_C_W_E) < 0) {
            rc = -1;
            break;
        }
    }
    JS_FreePropertyEnum(ctx, names, count);
    return rc;
}

static int own_names(JSContext *ctx, JSPropertyEnum **out, uint32_t *length, JSValueConst obj) {
    VmGlobal *g = JS_GetOpaque(obj, global_class);
    /* Use ordinary own-key ordering to merge integer indices, names and
     * symbols, suppressing duplicates without invoking accessor values. */
    JSValue keys = JS_NewObjectProto(ctx, JS_NULL);
    if (JS_IsException(keys)) return -1;
    int rc = append_keys(ctx, keys, g->inner);
    if (rc == 0) rc = append_keys(ctx, keys, g->sandbox);
    if (rc == 0) rc = JS_GetOwnPropertyNames(ctx, out, length, keys,
                                             JS_GPN_STRING_MASK | JS_GPN_SYMBOL_MASK);
    JS_FreeValue(ctx, keys);
    return rc;
}

static int prevent_extensions(JSContext *ctx, JSValueConst obj) {
    return 0;
}

int nm_vm_register_global(JSRuntime *rt) {
    uv_once(&global_once, new_class);
    static JSClassExoticMethods methods = {
        .get_own_property = get_own, .get_own_property_names = own_names,
        .get_property = get, .set_property = set,
        .define_own_property = define, .delete_property = remove_key,
        .prevent_extensions = prevent_extensions
    };
    const JSClassDef def = {
        .class_name = "Object", .gc_mark = mark, .finalizer = finalize,
        .exotic = &methods
    };
    return JS_NewClass(rt, global_class, &def);
}

static JSValue create_instance(JSContext *ctx, JSValueConst self, int argc,
                               JSValueConst *args, int magic, JSValue *data) {
    return JS_NewObjectProto(ctx, data[0]);
}

int nm_vm_contextify(JSContext *ctx, JSValueConst sandbox) {
    JSValue proto = JS_NewObject(ctx);
    if (JS_IsException(proto)) return -1;
    JSValue ctor = JS_NewCFunctionData(ctx, create_instance, 0, 0, 1, &proto);
    if (JS_IsException(ctor) || !JS_SetConstructorBit(ctx, ctor, 1) ||
        JS_SetConstructor(ctx, ctor, proto) < 0) {
        JS_FreeValue(ctx, ctor);
        JS_FreeValue(ctx, proto);
        return -1;
    }
    JS_FreeValue(ctx, ctor);
    JSValue obj = JS_NewObjectProtoClass(ctx, proto, global_class);
    JS_FreeValue(ctx, proto);
    if (JS_IsException(obj)) return -1;
    VmGlobal *g = js_mallocz(ctx, sizeof(*g));
    if (!g) {
        JS_FreeValue(ctx, obj);
        return -1;
    }
    JS_SetOpaque(obj, g);
    g->sandbox = JS_DupValue(ctx, sandbox);
    g->inner = JS_GetGlobalObject(ctx);
    g->bindings = JS_NewObjectProto(ctx, JS_NULL);
    if (JS_IsException(g->bindings) ||
        JS_SetPropertyStr(ctx, g->inner, "globalThis", JS_DupValue(ctx, obj)) < 0) {
        JS_FreeValue(ctx, obj);
        return -1;
    }
    nm_qjs_vm_install_global(ctx, obj, g->bindings, lookup);
    return 0;
}
