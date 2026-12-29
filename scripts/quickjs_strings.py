"""External strings and UTF-16 code unit access in the pinned QuickJS."""

import re


def adapt_strings(source):
    def replace(before, after):
        nonlocal source
        if source.count(before) != 1:
            raise SystemExit("Recheck QuickJS external strings: " + before[:60])
        source = source.replace(before, after)

    # The engine's maximum string length is 2**30-1. Use the spare bit so
    # inline strings keep their layout and cost. Initialize every allocation
    # path, including the two non-zeroed atom allocations.
    if '#define JS_STRING_LEN_MAX ((1 << 30) - 1)' not in source:
        raise SystemExit('Recheck JSString length')
    replace('struct JSString {\n    uint32_t len : 31;',
            'struct JSString {\n    uint32_t len : 30;\n    uint8_t is_external : 1;')
    replace('    str->len = max_len;\n    str->atom_type = 0;',
            '    str->len = max_len;\n    str->is_external = 0;\n    str->atom_type = 0;')
    replace('            p->is_wide_char = str->is_wide_char;\n            p->len = str->len;',
            '            p->is_external = 0;\n            p->is_wide_char = str->is_wide_char;\n            p->len = str->len;')
    replace('        p->is_wide_char = 1;    /* Hack to represent NULL as a JSString */',
            '        p->is_external = 0;\n        p->is_wide_char = 1;    /* Hack to represent NULL as a JSString */')

    # External backing is immutable and need not have a trailing NUL. Atoms,
    # C strings and builders must always own their storage.
    replace('        if (str->atom_type == 0) {\n            p = str;',
            '        if (str->atom_type == 0 && !str->is_external) {\n            p = str;')
    replace('''            memcpy(p->u.str8, str->u.str8, (str->len << str->is_wide_char) +
                   1 - str->is_wide_char);''',
            '''            memcpy(p->u.str8, str->u.str8, str->len << str->is_wide_char);
            if (!str->is_wide_char) p->u.str8[str->len] = 0;''')
    replace('        if (count == 0) {\n            if (plen)\n                *plen = len;',
            '        if (count == 0 && !str->is_external) {\n            if (plen)\n                *plen = len;')
    replace('        if (js_rc(p1)->ref_count != 1)\n            return FALSE;',
            '        if (p1->is_external || js_rc(p1)->ref_count != 1)\n            return FALSE;')

    # Both the direct string decrement and JS_FreeValueRT can drop the last
    # reference. The callback only enqueues work on the owning environment.
    for name, indent in [('str', '            '), ('p', '                ')]:
        before = f'list_del(&{name}->link);\n#endif\n{indent}js_free_rt(rt, {name});'
        replace(before, before.replace('js_free_rt', 'nm_release_string'))

    # Route the pinned engine's string data accesses through a single pair of
    # accessors, including UTF-16, regexp offsets, bytecode and rope leaves.
    # The handful of writes are to builders or new inline allocations only.
    access = re.compile(r'(\b\w+(?:->\w+)*)->u\.str(8|16)\b')
    source, count = access.subn(r'nm_chars\2(\1)', source)
    if count != 107 or '->u.str8' in source or '->u.str16' in source:
        raise SystemExit(f'Recheck QuickJS string data accesses ({count})')

    anchor = 'typedef struct JSStringRope {'
    replace(anchor, r'''
typedef struct {
    JSString string;
    void *data;
    void (*release)(void *);
    void *opaque;
} NMExternalString;

static inline uint8_t *nm_chars8(const JSString *s)
{
#if NM_FEAT_ADDON
    if (unlikely(s->is_external))
        return ((const NMExternalString *)s)->data;
#endif
    return (uint8_t *)s->u.str8;
}

static inline uint16_t *nm_chars16(const JSString *s)
{
    return (uint16_t *)nm_chars8(s);
}
''' + anchor)
    anchor = '/* same as JS_FreeValueRT() but faster */\nstatic inline void js_free_string'
    replace(anchor, r'''
#if NM_FEAT_ADDON
JSValue nm_new_external_string(JSContext *ctx, void *data, size_t length, int wide,
                               void (*release)(void *), void *opaque, void **token)
{
    static uint16_t empty;
    if (length > JS_STRING_LEN_MAX)
        return JS_ThrowRangeError(ctx, "string too long");
    NMExternalString *ext = js_mallocz(ctx, sizeof(*ext));
    if (!ext) return JS_EXCEPTION;
    JSString *s = &ext->string;
    js_rc(s)->ref_count = 1;
    s->is_external = 1;
    s->is_wide_char = wide;
    s->len = length;
    ext->data = data ? data : &empty;
    ext->release = release;
    ext->opaque = opaque;
#ifdef DUMP_LEAKS
    list_add_tail(&s->link, &ctx->rt->string_list);
#endif
    *token = ext;
    return JS_MKPTR(JS_TAG_STRING, s);
}

/* At environment teardown script execution is already disabled. Invalidate
   surviving views before the add-on frees their payload. The engine may
   still release references from globals while disposing of the context. */
void nm_invalidate_external_string(void *token)
{
    NMExternalString *ext = token;
    JSString *s = &ext->string;
    static uint16_t empty;
    s->len = 0;
    ext->data = &empty;
    ext->release = NULL;
    ext->opaque = NULL;
}
#endif

static inline void nm_release_string(JSRuntime *rt, JSString *s)
{
#if NM_FEAT_ADDON
    if (unlikely(s->is_external)) {
        NMExternalString *ext = (NMExternalString *)s;
        if (ext->release) ext->release(ext->opaque);
    }
#endif
    js_free_rt(rt, s);
}

''' + anchor)
    return source + r'''
/* Buffer's UTF-16LE codec copies code units, including unpaired surrogates.
   Never cast a byte view to uint16_t: offsets may be odd, and the wire
   format is little-endian independently of host byte order. */
JSValue nm_qjs_utf16le_read(JSContext *ctx, const uint8_t *src, size_t bytes)
{
    size_t length = bytes / 2;
    if (length > JS_STRING_LEN_MAX)
        return JS_ThrowRangeError(ctx, "UTF-16 string is too long");
    int wide = 0;
    for (size_t i = 0; i < length; i++) {
        if (src[i * 2 + 1]) {
            wide = 1;
            break;
        }
    }
    JSString *s = js_alloc_string(ctx, (int)length, wide);
    if (!s) return JS_EXCEPTION;
    if (wide) {
        uint16_t *dest = nm_chars16(s);
        for (size_t i = 0; i < length; i++)
            dest[i] = src[2 * i] | ((uint16_t)src[2 * i + 1] << 8);
    } else {
        uint8_t *dest = nm_chars8(s);
        for (size_t i = 0; i < length; i++)
            dest[i] = src[2 * i];
        dest[length] = 0;
    }
    return JS_MKPTR(JS_TAG_STRING, s);
}

JSValue nm_qjs_utf16le_write(JSContext *ctx, uint8_t *dest, size_t bytes,
                             JSValueConst text)
{
    if (!JS_IsString(text))
        return JS_ThrowTypeError(ctx, "Expected a UTF-16 string");
    const JSString *s = JS_VALUE_GET_STRING(text);
    size_t n = bytes / 2;
    if (n > s->len) n = s->len;
    if (s->is_wide_char) {
        const uint16_t *src = nm_chars16(s);
        for (size_t i = 0; i < n; i++) {
            dest[2 * i] = (uint8_t)src[i];
            dest[2 * i + 1] = src[i] >> 8;
        }
    } else {
        const uint8_t *src = nm_chars8(s);
        for (size_t i = 0; i < n; i++) {
            dest[2 * i] = src[i];
            dest[2 * i + 1] = 0;
        }
    }
    return JS_NewInt64(ctx, n * 2);
}
'''
