/* Build-time QuickJS bytecode compiler for embedded node.mbt assets.
 * Linked against the exact same build/qjs-*.o objects and flags as the runtime
 * so atom IDs, opcodes, and struct layouts match 1-to-1.
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "quickjs.h"

/* Host callback stubs referenced by patched build/quickjs.c; never invoked
 * during compile-only bytecode serialization. */
uint64_t nm_gc_now(void) { return 0; }
void nm_gc_complete(void *opaque, uint64_t start) {
  (void)opaque;
  (void)start;
}
JSValue nm_trace_dynamic_import(JSContext *ctx, JSValueConst promise,
                                JSValueConst specifier, JSValueConst basename) {
  (void)specifier;
  (void)basename;
  return JS_DupValue(ctx, promise);
}
int nm_import_type(JSContext *ctx, const char *name, JSValueConst attributes, JSAtom *out) {
  (void)ctx;
  (void)name;
  (void)attributes;
  *out = JS_ATOM_NULL;
  return 0;
}
int nm_cached_import(JSContext *ctx, const char *name, JSValueConst attributes) {
  (void)ctx;
  (void)name;
  (void)attributes;
  return 0;
}

static void dump_exception(JSContext *ctx) {
  JSValue exc = JS_GetException(ctx);
  const char *msg = JS_ToCString(ctx, exc);
  fprintf(stderr, "qjs_compile: %s\n", msg ? msg : "<exception>");
  if (msg) JS_FreeCString(ctx, msg);
  if (JS_IsObject(exc)) {
    JSValue stack = JS_GetPropertyStr(ctx, exc, "stack");
    const char *st = JS_ToCString(ctx, stack);
    if (st) {
      fprintf(stderr, "%s\n", st);
      JS_FreeCString(ctx, st);
    }
    JS_FreeValue(ctx, stack);
  }
  JS_FreeValue(ctx, exc);
}

int main(int argc, char **argv) {
  if (argc != 4) {
    fprintf(stderr, "usage: %s <input.js> <logical-filename> <output.bc>\n", argv[0]);
    return 2;
  }
  const char *in_path = argv[1];
  const char *logical_name = argv[2];
  const char *out_path = argv[3];

  FILE *in = fopen(in_path, "rb");
  if (!in) {
    perror(in_path);
    return 1;
  }
  if (fseek(in, 0, SEEK_END) != 0) {
    perror(in_path);
    fclose(in);
    return 1;
  }
  long fsize = ftell(in);
  if (fsize < 0) {
    perror(in_path);
    fclose(in);
    return 1;
  }
  rewind(in);
  char *src = malloc((size_t)fsize + 1);
  if (!src) {
    fprintf(stderr, "qjs_compile: out of memory\n");
    fclose(in);
    return 1;
  }
  size_t nread = fread(src, 1, (size_t)fsize, in);
  fclose(in);
  if (nread != (size_t)fsize) {
    fprintf(stderr, "qjs_compile: short read on %s\n", in_path);
    free(src);
    return 1;
  }
  src[fsize] = '\0';

  JSRuntime *rt = JS_NewRuntime();
  if (!rt) {
    fprintf(stderr, "qjs_compile: JS_NewRuntime failed\n");
    free(src);
    return 1;
  }
  JS_SetMaxStackSize(rt, 8 * 1024 * 1024);
  /* Strip raw source text from serialized functions while preserving filename
   * and pc2line debug tables for accurate stack traces. */
  JS_SetStripInfo(rt, JS_STRIP_SOURCE);
  JSContext *ctx = JS_NewContext(rt);
  if (!ctx) {
    fprintf(stderr, "qjs_compile: JS_NewContext failed\n");
    JS_FreeRuntime(rt);
    free(src);
    return 1;
  }

  JSValue obj = JS_Eval(ctx, src, (size_t)fsize, logical_name,
                        JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY);
  free(src);
  if (JS_IsException(obj)) {
    dump_exception(ctx);
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    return 1;
  }

  size_t bc_len = 0;
  uint8_t *bc = JS_WriteObject(ctx, &bc_len, obj, JS_WRITE_OBJ_BYTECODE);
  JS_FreeValue(ctx, obj);
  if (!bc) {
    dump_exception(ctx);
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    return 1;
  }

  FILE *out = fopen(out_path, "wb");
  if (!out) {
    perror(out_path);
    js_free(ctx, bc);
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    return 1;
  }
  size_t nwritten = fwrite(bc, 1, bc_len, out);
  int close_rc = fclose(out);
  js_free(ctx, bc);
  JS_FreeContext(ctx);
  JS_FreeRuntime(rt);
  if (nwritten != bc_len || close_rc != 0) {
    fprintf(stderr, "qjs_compile: write failed for %s\n", out_path);
    return 1;
  }
  return 0;
}
