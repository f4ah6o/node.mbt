/* Functional regression probe for repeated module linking in QuickJS.
 * Run each case in a separate process. These minimal callbacks are only
 * for this standalone fixture, never for linking into the production host.
 * Mode 0: missing export last; 1: missing first; 2: valid module.
 */
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include "quickjs.h"
uint64_t nm_gc_now(void){return 0;}
void nm_gc_complete(void *opaque,uint64_t t){(void)opaque;(void)t;}
/* This probe intentionally resolves only ordinary JS imports. */
int nm_import_type(JSContext *ctx, const char *name, JSValueConst attributes, JSAtom *out) {
    (void)ctx;
    (void)name;
    if (!JS_IsUndefined(attributes)) abort();
    *out = JS_ATOM_NULL;
    return 0;
}
int nm_cached_import(JSContext *a,const char *b,JSValueConst c){(void)a;(void)b;(void)c;return 0;}
JSValue nm_trace_dynamic_import(JSContext *a,JSValueConst b,JSValueConst c,JSValueConst d){abort();}

static int init(JSContext *ctx,JSModuleDef *m) {
    return JS_SetModuleExport(ctx,m,"c",JS_NewObject(ctx));
}
static JSValue compile(JSContext *ctx,const char *file,const char *src){
    return JS_Eval(ctx,src,strlen(src),file,JS_EVAL_TYPE_MODULE|JS_EVAL_FLAG_COMPILE_ONLY);
}
int main(int argc,char **argv){
    int n=argc>1?atoi(argv[1]):1;
    int mode=argc>2?atoi(argv[2]):0;
    if(n<1||mode<0||mode>2)return 7;
    JSRuntime *rt=JS_NewRuntime();
    JSContext *ctx=JS_NewContext(rt);
    JSModuleDef *m=JS_NewCModule(ctx,"providerC",init);
    if(!m||JS_AddModuleExport(ctx,m,"c")<0)return 2;
    JSValue a=compile(ctx,"providerA","export const a={};");
    JSValue b=compile(ctx,"providerB","export const b={};");
    const char *late="import {a} from 'providerA';import {b} from 'providerB';import {c} from 'providerC';import {missing} from 'providerA';";
    const char *early="import {missing} from 'providerA';import {a} from 'providerA';import {b} from 'providerB';import {c} from 'providerC';";
    const char *ok="import {a} from 'providerA';import {b} from 'providerB';import {c} from 'providerC';";
    JSValue warm=JS_EvalFunction(ctx,compile(ctx,"warm",ok));
    if(JS_IsException(warm)||JS_PromiseState(ctx,warm)!=JS_PROMISE_FULFILLED)return 6;
    JS_FreeValue(ctx,warm);
    JSValue bad=compile(ctx,"importer",mode==1?early:mode==2?ok:late);
    if (JS_IsException(a)||JS_IsException(b)||JS_IsException(bad))return 3;
    for(int i=0;i<n;i++){
        JSValue r=JS_EvalFunction(ctx,JS_DupValue(ctx,bad));
        if(JS_IsException(r)){
            JSValue e=JS_GetException(ctx);
            const char *s=JS_ToCString(ctx,e);
            fprintf(stderr,"trial=%d %s\n",i+1,s?s:"(missing error)");
            if(mode==2||!s||!strstr(s,"missing"))return 4;
            JS_FreeCString(ctx,s);
            JS_FreeValue(ctx,e);
        } else if(mode!=2)return 5;
        JS_FreeValue(ctx,r);
    }
    JS_FreeValue(ctx,bad);
    JS_FreeValue(ctx,a);
    JS_FreeValue(ctx,b);
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    return 0;
}
