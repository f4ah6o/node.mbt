/* SQLite owns prepared statements and transient column buffers. Copy result
 * data into the owning JS context before advancing or resetting a statement. */
#include "host.h"
#include <sqlite3.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void nm_qjs_keys_have_enumerability(JSRuntime *, JSClassID);
int nm_qjs_byte_span(JSValueConst, const uint8_t **, size_t *);

// SQLite uses a null pointer to distinguish SQL NULL from an empty blob.
// Node treats an empty backing store as NULL but an empty view as a blob.
static int blob_span(JSValueConst value, const void **data, size_t *size) {
    const uint8_t *bytes;
    int view = nm_qjs_byte_span(value, &bytes, size);
    if (view < 0) return -1;
    *data = *size ? (const void *)bytes : (view ? "" : NULL);
    return 0;
}

typedef struct Database Database;
typedef struct Resource Resource;
typedef struct Routine Routine;
typedef struct TableModule TableModule;
typedef struct Execution Execution;
static void mark_tables(Database *d, JS_MarkFunc *mark);
struct Routine {
    Database *owner;
    Routine *prev, *next;
    JSValue call;
};
struct Resource {
    Database *owner;
    Resource *next, *prev;
    sqlite3_stmt *stmt;
    sqlite3_session *session;
    sqlite3_backup *backup;
    sqlite3 *destination;
    int active;
};

struct Database {
    sqlite3 *db;
    JSContext *ctx;
    Resource *head;
    JSRuntime *rt;
    Routine *routines;
    TableModule *tables;
    Execution *execution;
    JSValue authorizer, observer;
    int busy, closing, in_authorizer, reclaiming;
};

static JSClassID database_class, resource_class, limits_class;
static uv_once_t register_once = UV_ONCE_INIT;

static void register_ids(void) {
    JS_NewClassID(&database_class);
    JS_NewClassID(&resource_class);
    JS_NewClassID(&limits_class);
}

// SQLite ignores xClose's return code. Defer an exception from iterator
// cleanup until the surrounding SQLite call has reported its own status.
// Nested queries have separate frames even when they use the same database.
struct Execution {
    Execution *previous;
    JSValue cleanup;
};

static void enter_execution(Database *d, Execution *call) {
    call->previous = d->execution;
    call->cleanup = JS_UNINITIALIZED;
    d->execution = call;
    ++d->busy;
}

// Deferred errors belong to the scan that produced them. Rebinding
// a statement or entering another JS callback starts a new operation.
static void discard_cleanup(Database *d) {
    Execution *call = d->execution;
    if (call && !JS_IsUninitialized(call->cleanup)) {
        JSValue value = call->cleanup;
        call->cleanup = JS_UNINITIALIZED;
        JS_FreeValueRT(d->rt, value);
    }
}

static int leave_execution(Database *d, Execution *call, int rc) {
    --d->busy;
    d->execution = call->previous;
    JSContext *ctx = d->ctx;
    if (!JS_IsUninitialized(call->cleanup)) {
        if ((rc == SQLITE_OK || rc == SQLITE_ROW || rc == SQLITE_DONE) && !JS_HasException(ctx))
            JS_Throw(ctx, call->cleanup);
        else
            JS_FreeValue(ctx, call->cleanup);
    }
    return JS_HasException(ctx);
}

static void release_resource(Resource *item, int notify) {
    if (!item || !item->owner) return;
    if (item->prev) item->prev->next = item->next;
    else item->owner->head = item->next;
    if (item->next) item->next->prev = item->prev;
    Database *d = item->owner;
    if (!notify) ++d->reclaiming;
    item->owner = NULL;
    if (item->backup) sqlite3_backup_finish(item->backup);
    if (item->destination) sqlite3_close_v2(item->destination);
    item->backup = NULL;
    item->destination = NULL;
    if (item->session) sqlite3session_delete(item->session);
    item->session = NULL;
    // Detach before finalizing. A virtual table's return() can run JS
    // and drop the last reference to this resource during the callback.
    sqlite3_stmt *stmt = item->stmt;
    item->stmt = NULL;
    if (stmt) sqlite3_finalize(stmt);
    if (!notify) --d->reclaiming;
}

static void release(Resource *item) { release_resource(item, 0); }

static void dispose(Database *d, int notify) {
    if (!d || !d->db) return;
    d->closing = 1;
    sqlite3_trace_v2(d->db, 0, NULL, NULL);
    JS_FreeValueRT(d->rt, d->observer);
    d->observer = JS_UNDEFINED;
    while (d->head) release_resource(d->head, notify);
    sqlite3_close_v2(d->db);
    d->db = NULL;
    JS_FreeValueRT(d->rt, d->authorizer);
    d->authorizer = JS_UNDEFINED;
}

static void resource_finalizer(JSRuntime *rt, JSValue value) {
    Resource *item = JS_GetOpaque(value, resource_class);
    release(item);
    free(item);
}

static void database_mark(JSRuntime *rt, JSValueConst value, JS_MarkFunc *mark) {
    Database *d = JS_GetOpaque(value, database_class);
    if (!d) return;
    JS_MarkValue(rt, d->authorizer, mark);
    JS_MarkValue(rt, d->observer, mark);
    mark_tables(d, mark);
    for (Routine *fn = d->routines; fn; fn = fn->next)
        JS_MarkValue(rt, fn->call, mark);
}

static void database_finalizer(JSRuntime *rt, JSValue value) {
    Database *d = JS_GetOpaque(value, database_class);
    dispose(d, 0);
    free(d);
}

static JSValue new_resource(JSContext *ctx, Database *d, sqlite3_stmt *stmt, sqlite3_session *session) {
    JSValue obj = JS_NewObjectClass(ctx, resource_class);
    Resource *item = JS_IsException(obj) ? NULL : calloc(1, sizeof(*item));
    if (!item) {
        if (stmt) sqlite3_finalize(stmt);
        if (session) sqlite3session_delete(session);
        if (JS_IsException(obj)) return obj;
        JS_FreeValue(ctx, obj);
        return JS_ThrowOutOfMemory(ctx);
    }
    item->stmt = stmt;
    item->session = session;
    item->owner = d;
    item->next = d->head;
    if (d->head) d->head->prev = item;
    d->head = item;
    JS_SetOpaque(obj, item);
    return obj;
}

static JSValue sqlite_error(JSContext *ctx, sqlite3 *db, int code, const char *text) {
    JSValue error = JS_NewError(ctx);
    if (JS_IsException(error)) return JS_EXCEPTION;
    const char *message = text ? text : (db ? sqlite3_errmsg(db) : sqlite3_errstr(code));
    JS_DefinePropertyValueStr(ctx, error, "message", JS_NewString(ctx, message),
                              JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
    JS_SetPropertyStr(ctx, error, "code", JS_NewString(ctx, "ERR_SQLITE_ERROR"));
    JS_SetPropertyStr(ctx, error, "errcode", JS_NewInt32(ctx, code));
    return error;
}

static JSValue failure(JSContext *ctx, sqlite3 *db, int code, const char *text) {
    JSValue error = sqlite_error(ctx, db, code, text);
    if (JS_IsException(error)) return JS_EXCEPTION;
    JS_SetPropertyStr(ctx, error, "errstr", JS_NewString(ctx, sqlite3_errstr(code)));
    return JS_Throw(ctx, error);
}

static JSValue handle_error(JSContext *ctx, const char *message) {
    JSValue err = JS_NewError(ctx);
    if (JS_IsException(err)) return JS_EXCEPTION;
    JS_DefinePropertyValueStr(ctx, err, "message", JS_NewString(ctx, message),
                              JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
    JS_SetPropertyStr(ctx, err, "code", JS_NewString(ctx, "ERR_INVALID_STATE"));
    return JS_Throw(ctx, err);
}

static JSValue text_or_null(JSContext *ctx, const char *s) {
    return s ? JS_NewString(ctx, s) : JS_NULL;
}

static JSValue bytes_copy(JSContext *ctx, const void *data, size_t length) {
    return JS_NewArrayBufferCopy(ctx, data ? data : (const void *)"", length);
}

#define HOST(name) static JSValue name(JSContext *ctx, JSValueConst self, int argc, JSValueConst *args)
#define CHECK(n) do { if (argc < (n)) return JS_ThrowTypeError(ctx, "Invalid SQLite host call"); } while (0)
#define GET_CONNECTION(n) \
    CHECK(n); \
    Database *d = JS_GetOpaque2(ctx, args[0], database_class); \
    if (!d) return JS_EXCEPTION; \
    if (!d->db || d->closing) return handle_error(ctx, "database is not open")
#define GET_DB(n) \
    GET_CONNECTION(n); \
    if (d->in_authorizer) return handle_error(ctx, "database cannot be accessed from an authorizer callback")
#define GET_PREPARED(n) \
    CHECK(n); \
    Resource *r = JS_GetOpaque2(ctx, args[0], resource_class); \
    if (!r) return JS_EXCEPTION; \
    if (!r->stmt) return handle_error(ctx, "statement has been finalized")
#define GET_STMT(n) \
    GET_PREPARED(n); \
    if (r->owner->in_authorizer) return handle_error(ctx, "database cannot be accessed from an authorizer callback")

HOST(open_db) {
    CHECK(5);
    int32_t timeout;
    if (JS_ToInt32(ctx, &timeout, args[2])) return JS_EXCEPTION;
    const char *path = JS_ToCString(ctx, args[0]);
    if (!path) return JS_EXCEPTION;
    sqlite3 *db = NULL;
    int flags = JS_ToBool(ctx, args[1]) ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE;
    int rc = sqlite3_open_v2(path, &db, flags | SQLITE_OPEN_EXRESCODE, NULL);
    JS_FreeCString(ctx, path);
    if (!rc) rc = sqlite3_extended_result_codes(db, 1);
    if (!rc) rc = sqlite3_busy_timeout(db, timeout);
    if (!rc) rc = sqlite3_db_config(db, SQLITE_DBCONFIG_ENABLE_FKEY, JS_ToBool(ctx, args[3]), NULL);
    if (!rc) rc = sqlite3_db_config(db, SQLITE_DBCONFIG_DQS_DDL, JS_ToBool(ctx, args[4]), NULL);
    if (!rc) rc = sqlite3_db_config(db, SQLITE_DBCONFIG_DQS_DML, JS_ToBool(ctx, args[4]), NULL);
    if (!rc) rc = sqlite3_db_config(db, SQLITE_DBCONFIG_DEFENSIVE, 1, NULL);
    if (rc) {
        JSValue err = failure(ctx, db, rc, NULL);
        sqlite3_close_v2(db);
        return err;
    }
    Database *d = calloc(1, sizeof(*d));
    if (!d) {
        sqlite3_close_v2(db);
        return JS_ThrowOutOfMemory(ctx);
    }
    d->db = db;
    d->ctx = ctx;
    d->rt = JS_GetRuntime(ctx);
    d->observer = JS_UNDEFINED;
    d->authorizer = JS_UNDEFINED;
    JSValue result = JS_NewObjectClass(ctx, database_class);
    if (JS_IsException(result)) {
        dispose(d, 0);
        free(d);
        return result;
    }
    JS_SetOpaque(result, d);
    return result;
}

HOST(close_db) {
    GET_CONNECTION(1);
    if (d->busy) return handle_error(ctx, "database cannot be closed while in a callback");
    Execution call;
    enter_execution(d, &call);
    dispose(d, 1);
    return leave_execution(d, &call, SQLITE_OK) ? JS_EXCEPTION : JS_UNDEFINED;
}

HOST(defensive) {
    GET_DB(1);
    int rc = sqlite3_db_config(d->db, SQLITE_DBCONFIG_DEFENSIVE, 1, NULL);
    return rc ? failure(ctx, d->db, rc, NULL) : JS_UNDEFINED;
}

HOST(location) {
    GET_CONNECTION(2);
    const char *name = JS_ToCString(ctx, args[1]);
    if (!name) return JS_EXCEPTION;
    const char *file = sqlite3_db_filename(d->db, name);
    JS_FreeCString(ctx, name);
    return file && file[0] ? JS_NewString(ctx, file) : JS_NULL;
}

HOST(transaction) {
    GET_CONNECTION(1);
    return JS_NewBool(ctx, !sqlite3_get_autocommit(d->db));
}

HOST(db_limit) {
    GET_CONNECTION(3);
    int32_t id, value;
    if (JS_ToInt32(ctx, &id, args[1]) || JS_ToInt32(ctx, &value, args[2])) return JS_EXCEPTION;
    if (value >= 0 && d->in_authorizer)
        return handle_error(ctx, "database cannot be accessed from an authorizer callback");
    return JS_NewInt32(ctx, sqlite3_limit(d->db, id, value));
}

// The limits view exposes writable data descriptors backed by sqlite3_limit.
// Keep the live getters and validators private, so assigning through an
// inheriting object creates an own property on that receiver.
static void limits_finalizer(JSRuntime *rt, JSValue value) {
    JSValue *accessors = JS_GetOpaque(value, limits_class);
    if (!accessors) return;
    JS_FreeValueRT(rt, *accessors);
    js_free_rt(rt, accessors);
}

static void limits_mark(JSRuntime *rt, JSValueConst obj, JS_MarkFunc *mark) {
    JSValue *accessors = JS_GetOpaque(obj, limits_class);
    if (accessors) JS_MarkValue(rt, *accessors, mark);
}

static int limit_property(JSContext *ctx, JSPropertyDescriptor *desc,
                          JSValueConst obj, JSAtom key) {
    JSValue *accessors = JS_GetOpaque(obj, limits_class);
    int found = JS_GetOwnProperty(ctx, NULL, *accessors, key);
    if (found <= 0 || !desc) return found;
    JSValue value = JS_GetProperty(ctx, *accessors, key);
    if (JS_IsException(value)) return -1;
    desc->value = value;
    desc->flags = JS_PROP_WRITABLE | JS_PROP_ENUMERABLE;
    desc->getter = desc->setter = JS_UNDEFINED;
    return 1;
}

static int limit_names(JSContext *ctx, JSPropertyEnum **keys, uint32_t *count, JSValueConst obj) {
    JSValue *accessors = JS_GetOpaque(obj, limits_class);
    return JS_GetOwnPropertyNames(ctx, keys, count, *accessors, JS_GPN_STRING_MASK | JS_GPN_SET_ENUM);
}

static int define_limit(JSContext *ctx, JSValueConst obj, JSAtom key, JSValueConst value,
                        JSValueConst getter, JSValueConst setter, int flags) {
    JSValue *accessors = JS_GetOpaque(obj, limits_class);
    int found = JS_GetOwnProperty(ctx, NULL, *accessors, key);
    if (found < 0) return -1;
    if (!found) return JS_DefineProperty(ctx, obj, key, value, getter, setter, flags | JS_PROP_NO_EXOTIC);
    if ((flags & (JS_PROP_HAS_GET | JS_PROP_HAS_SET)) ||
        ((flags & JS_PROP_HAS_CONFIGURABLE) && (flags & JS_PROP_CONFIGURABLE)) ||
        ((flags & JS_PROP_HAS_ENUMERABLE) && !(flags & JS_PROP_ENUMERABLE))) {
        if (!(flags & JS_PROP_THROW)) return 0;
        const char *name = JS_AtomToCString(ctx, key);
        if (!name) return -1;
        JS_ThrowTypeError(ctx, "Cannot redefine property: %s", name);
        JS_FreeCString(ctx, name);
        return -1;
    }
    if (!(flags & JS_PROP_HAS_VALUE)) return 1;
    return JS_SetProperty(ctx, *accessors, key, JS_DupValue(ctx, value));
}

static int limits_prevent_extensions(JSContext *ctx, JSValueConst obj) {
    return 0;
}

HOST(limits_object) {
    CHECK(2);
    JSValue obj = JS_NewObjectProtoClass(ctx, args[0], limits_class);
    if (JS_IsException(obj)) return JS_EXCEPTION;
    JSValue *accessors = js_malloc(ctx, sizeof(*accessors));
    if (!accessors) {
        JS_FreeValue(ctx, obj);
        return JS_EXCEPTION;
    }
    *accessors = JS_DupValue(ctx, args[1]);
    JS_SetOpaque(obj, accessors);
    return obj;
}

// A PROFILE notification arrives once per completed statement, including
// those within a multi-statement exec(). Suppress notifications during GC.
static int observe_query(unsigned event, void *data, void *stmt, void *elapsed) {
    Database *d = data;
    JSContext *ctx = d->ctx;
    if (event != SQLITE_TRACE_PROFILE || !d->busy || d->closing || d->reclaiming ||
        JS_IsUndefined(d->observer) || JS_HasException(ctx)) return 0;
    char *expanded = sqlite3_expanded_sql(stmt);
    JSValue args[] = { text_or_null(ctx, expanded ? expanded : sqlite3_sql(stmt)),
                       JS_NewFloat64(ctx, (double)*(sqlite3_int64 *)elapsed) };
    sqlite3_free(expanded);
    if (!JS_HasException(ctx)) {
        JSValue callback = JS_DupValue(ctx, d->observer);
        JSValue result = JS_Call(ctx, callback, JS_UNDEFINED, 2, args);
        JS_FreeValue(ctx, callback);
        JS_FreeValue(ctx, result);
    }
    JS_FreeValue(ctx, args[0]);
    JS_FreeValue(ctx, args[1]);
    return 0;
}

HOST(trace_db) {
    GET_DB(2);
    if (d->busy) return JS_UNDEFINED;
    const int active = JS_IsFunction(ctx, args[1]);
    int rc = sqlite3_trace_v2(d->db, active ? SQLITE_TRACE_PROFILE : 0,
                              active ? observe_query : NULL, d);
    if (rc) return failure(ctx, d->db, rc, NULL);
    JS_FreeValue(ctx, d->observer);
    d->observer = JS_DupValue(ctx, args[1]);
    return JS_UNDEFINED;
}

HOST(exec_sql) {
    GET_DB(2);
    const char *text = JS_ToCString(ctx, args[1]);
    if (!text) return JS_EXCEPTION;
    char *err = NULL;
    Execution call;
    enter_execution(d, &call);
    int rc = sqlite3_exec(d->db, text, NULL, NULL, &err);
    JS_FreeCString(ctx, text);
    JSValue result = leave_execution(d, &call, rc) ? JS_EXCEPTION :
        rc ? failure(ctx, d->db, rc, err) : JS_UNDEFINED;
    sqlite3_free(err);
    return result;
}

HOST(prepare_sql) {
    GET_DB(3);
    size_t size;
    const char *text = JS_ToCStringLen(ctx, &size, args[1]);
    if (!text) return JS_EXCEPTION;
    sqlite3_stmt *stmt = NULL;
    unsigned flags = JS_ToBool(ctx, args[2]) ? SQLITE_PREPARE_PERSISTENT : 0;
    ++d->busy;
    int rc = size > INT_MAX ? SQLITE_TOOBIG :
        sqlite3_prepare_v3(d->db, text, (int)size, flags, &stmt, NULL);
    --d->busy;
    JS_FreeCString(ctx, text);
    if (JS_HasException(ctx)) {
        sqlite3_finalize(stmt);
        return JS_EXCEPTION;
    }
    if (rc) return failure(ctx, d->db, rc, NULL);
    return stmt ? new_resource(ctx, d, stmt, NULL) : JS_NULL;
}

HOST(finalize_stmt) {
    GET_PREPARED(1);
    if (r->active) return handle_error(ctx, "statement is already being executed");
    if (r->owner->in_authorizer && sqlite3_stmt_busy(r->stmt))
        return handle_error(ctx, "database cannot be accessed from an authorizer callback");
    Database *d = r->owner;
    Execution call;
    enter_execution(d, &call);
    release_resource(r, 1);
    return leave_execution(d, &call, SQLITE_OK) ? JS_EXCEPTION : JS_UNDEFINED;
}

HOST(stmt_finalized) {
    CHECK(1);
    Resource *r = JS_GetOpaque2(ctx, args[0], resource_class);
    return r ? JS_NewBool(ctx, !r->stmt) : JS_EXCEPTION;
}

HOST(stmt_sql) {
    GET_PREPARED(2);
    if (!JS_ToBool(ctx, args[1])) return text_or_null(ctx, sqlite3_sql(r->stmt));
    char *text = sqlite3_expanded_sql(r->stmt);
    if (!text) return JS_ThrowOutOfMemory(ctx);
    JSValue result = JS_NewString(ctx, text);
    sqlite3_free(text);
    return result;
}

HOST(stmt_names) {
    GET_PREPARED(1);
    JSValue result = JS_NewArray(ctx);
    int total = sqlite3_bind_parameter_count(r->stmt);
    for (int i = 1; i <= total; ++i) {
        const char *name = sqlite3_bind_parameter_name(r->stmt, i);
        if (JS_SetPropertyUint32(ctx, result, i - 1, text_or_null(ctx, name)) < 0) {
            JS_FreeValue(ctx, result);
            return JS_EXCEPTION;
        }
    }
    return result;
}

HOST(stmt_columns) {
    GET_PREPARED(1);
    JSValue result = JS_NewArray(ctx);
    sqlite3_stmt *s = r->stmt;
    int count = sqlite3_column_count(s);
    for (int i = 0; i < count; ++i) {
        JSValue item = JS_NewObjectProto(ctx, JS_NULL);
        if (JS_IsException(item) ||
            JS_SetPropertyStr(ctx, item, "column", text_or_null(ctx, sqlite3_column_origin_name(s,i))) < 0 ||
            JS_SetPropertyStr(ctx, item, "database", text_or_null(ctx, sqlite3_column_database_name(s,i))) < 0 ||
            JS_SetPropertyStr(ctx, item, "name", text_or_null(ctx, sqlite3_column_name(s,i))) < 0 ||
            JS_SetPropertyStr(ctx, item, "table", text_or_null(ctx, sqlite3_column_table_name(s,i))) < 0 ||
            JS_SetPropertyStr(ctx, item, "type", text_or_null(ctx, sqlite3_column_decltype(s,i))) < 0) {
            JS_FreeValue(ctx, item);
            JS_FreeValue(ctx, result);
            return JS_EXCEPTION;
        }
        if (JS_SetPropertyUint32(ctx, result, i, item) < 0) {
            JS_FreeValue(ctx, result);
            return JS_EXCEPTION;
        }
    }
    return result;
}

HOST(stmt_stat) {
    GET_PREPARED(3);
    int32_t code;
    if (JS_ToInt32(ctx, &code, args[1])) return JS_EXCEPTION;
    if ((code < SQLITE_STMTSTATUS_FULLSCAN_STEP || code > SQLITE_STMTSTATUS_FILTER_HIT) &&
        code != SQLITE_STMTSTATUS_MEMUSED) return JS_ThrowRangeError(ctx, "Invalid SQLite counter");
    return JS_NewInt32(ctx, sqlite3_stmt_status(r->stmt, code, JS_ToBool(ctx, args[2])));
}

HOST(stmt_reset) {
    GET_STMT(2);
    Database *d = r->owner;
    Execution call;
    enter_execution(d, &call);
    ++r->active;
    int prev = sqlite3_reset(r->stmt);
    if (JS_ToBool(ctx, args[1])) discard_cleanup(d);
    --r->active;
    if (leave_execution(d, &call, prev)) return JS_EXCEPTION;
    if (prev && !JS_ToBool(ctx, args[1])) return failure(ctx, d->db, prev, NULL);
    if (JS_ToBool(ctx, args[1])) {
        int rc = sqlite3_clear_bindings(r->stmt);
        if (rc) return failure(ctx, r->owner->db, rc, NULL);
    }
    return JS_UNDEFINED;
}

HOST(stmt_bind) {
    GET_STMT(3);
    int32_t index;
    if (JS_ToInt32(ctx, &index, args[1])) return JS_EXCEPTION;
    JSValueConst value = args[2];
    int rc;
    if (JS_IsNull(value) || JS_IsUndefined(value)) rc = sqlite3_bind_null(r->stmt, index);
    else if (JS_IsBool(value)) rc = sqlite3_bind_int(r->stmt, index, JS_ToBool(ctx, value));
    else if (JS_IsNumber(value)) {
        double number;
        if (JS_ToFloat64(ctx, &number, value)) return JS_EXCEPTION;
        rc = sqlite3_bind_double(r->stmt, index, number);
    } else if (JS_IsBigInt(ctx, value)) {
        int64_t integer;
        if (JS_ToBigInt64(ctx, &integer, value)) return JS_EXCEPTION;
        rc = sqlite3_bind_int64(r->stmt, index, integer);
    } else if (JS_IsString(value)) {
        size_t length;
        const char *text = JS_ToCStringLen(ctx, &length, value);
        if (!text) return JS_EXCEPTION;
        rc = sqlite3_bind_text64(r->stmt, index, text, length, SQLITE_TRANSIENT, SQLITE_UTF8);
        JS_FreeCString(ctx, text);
    } else {
        size_t length;
        const void *bytes;
        if (blob_span(value, &bytes, &length)) return JS_ThrowTypeError(ctx, "invalid blob");
        rc = sqlite3_bind_blob64(r->stmt, index, bytes, length, SQLITE_TRANSIENT);
    }
    return rc ? failure(ctx, r->owner->db, rc, NULL) : JS_UNDEFINED;
}

static JSValue column_value(JSContext *ctx, sqlite3_stmt *s, int i) {
    switch (sqlite3_column_type(s, i)) {
    case SQLITE_INTEGER: return JS_NewBigInt64(ctx, sqlite3_column_int64(s, i));
    case SQLITE_FLOAT: return JS_NewFloat64(ctx, sqlite3_column_double(s, i));
    case SQLITE_TEXT: {
        const unsigned char *text = sqlite3_column_text(s, i);
        if (!text) return JS_ThrowOutOfMemory(ctx);
        return nm_utf8_string(ctx, text, sqlite3_column_bytes(s, i));
    }
    case SQLITE_BLOB: {
        const void *data = sqlite3_column_blob(s, i);
        return bytes_copy(ctx, data, sqlite3_column_bytes(s, i));
    }
    default: return JS_NULL;
    }
}

HOST(stmt_step) {
    GET_STMT(1);
    Database *d = r->owner;
    Execution call;
    enter_execution(d, &call);
    ++r->active;
    int rc = sqlite3_step(r->stmt);
    --r->active;
    if (leave_execution(d, &call, rc)) return JS_EXCEPTION;
    if (rc == SQLITE_DONE) return JS_NULL;
    if (rc != SQLITE_ROW) return failure(ctx, d->db, rc, NULL);
    JSValue row = JS_NewArray(ctx);
    if (JS_IsException(row)) return row;
    int count = sqlite3_column_count(r->stmt);
    for (int i = 0; i < count; ++i) {
        JSValue value = column_value(ctx, r->stmt, i);
        if (JS_IsException(value) || JS_SetPropertyUint32(ctx, row, i, value) < 0) {
            JS_FreeValue(ctx, row);
            return JS_EXCEPTION;
        }
    }
    return row;
}

HOST(stmt_run) {
    GET_STMT(1);
    Database *d = r->owner;
    Execution call;
    enter_execution(d, &call);
    ++r->active;
    int rc = sqlite3_step(r->stmt);
    // Reset finishes RETURNING and updates changes64. Do not drain the
    // result set: run() must not evaluate extra rows of a SELECT.
    if (rc == SQLITE_ROW || rc == SQLITE_DONE) rc = sqlite3_reset(r->stmt);
    --r->active;
    if (leave_execution(d, &call, rc)) return JS_EXCEPTION;
    if (rc != SQLITE_OK) return failure(ctx, d->db, rc, NULL);
    JSValue result = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, result, "changes", JS_NewBigInt64(ctx, sqlite3_changes64(d->db)));
    JS_SetPropertyStr(ctx, result, "lastInsertRowid", JS_NewBigInt64(ctx, sqlite3_last_insert_rowid(d->db)));
    return result;
}

HOST(serialize_db) {
    GET_DB(2);
    const char *name = JS_ToCString(ctx, args[1]);
    if (!name) return JS_EXCEPTION;
    sqlite3_int64 size = 0;
    ++d->busy;
    unsigned char *data = sqlite3_serialize(d->db, name, &size, 0);
    --d->busy;
    JS_FreeCString(ctx, name);
    if (!data && size) return failure(ctx, d->db, sqlite3_errcode(d->db), NULL);
    JSValue bytes = bytes_copy(ctx, data, (size_t)size);
    sqlite3_free(data);
    return bytes;
}

HOST(in_callback) {
    GET_CONNECTION(1);
    return JS_NewBool(ctx, d->busy != 0);
}

HOST(deserialize_db) {
    GET_CONNECTION(4);
    if (d->busy) return handle_error(ctx, "database cannot be deserialized while in a callback");
    int64_t requested;
    if (JS_ToInt64(ctx, &requested, args[3])) return JS_EXCEPTION;
    const char *name = JS_ToCString(ctx, args[1]);
    if (!name) return JS_EXCEPTION;
    size_t available;
    const uint8_t *bytes;
    // Read the actual view after all option getters. A larger buffer is
    // allowed, but only the original prefix belongs to the supplied image.
    if (nm_qjs_byte_span(args[2], &bytes, &available) != 1 ||
            requested <= 0 || (uint64_t)requested > available) {
        JS_FreeCString(ctx, name);
        return handle_error(ctx, "The \"buffer\" argument was resized while reading \"options\"");
    }
    size_t length = (size_t)requested;
    unsigned char *copy = sqlite3_malloc64(length);
    if (!copy) {
        JS_FreeCString(ctx, name);
        return JS_ThrowOutOfMemory(ctx);
    }
    memcpy(copy, bytes, length);
    Execution call;
    enter_execution(d, &call);
    while (d->head) release_resource(d->head, 1);
    int rc = sqlite3_deserialize(d->db, name, copy, length, length,
        SQLITE_DESERIALIZE_RESIZEABLE | SQLITE_DESERIALIZE_FREEONCLOSE);
    JS_FreeCString(ctx, name);
    if (leave_execution(d, &call, rc)) return JS_EXCEPTION;
    return rc ? failure(ctx, d->db, rc, NULL) : JS_UNDEFINED;
}

HOST(new_session) {
    GET_DB(3);
    const char *name = JS_ToCString(ctx, args[1]);
    if (!name) return JS_EXCEPTION;
    const char *table = JS_IsNull(args[2]) ? NULL : JS_ToCString(ctx, args[2]);
    if (!table && JS_HasException(ctx)) {
        JS_FreeCString(ctx, name);
        return JS_EXCEPTION;
    }
    sqlite3_session *session = NULL;
    int rc = sqlite3session_create(d->db, name, &session);
    if (!rc) rc = sqlite3session_attach(session, table);
    JS_FreeCString(ctx, name);
    JS_FreeCString(ctx, table);
    if (rc) {
        if (session) sqlite3session_delete(session);
        return failure(ctx, d->db, rc, NULL);
    }
    return new_resource(ctx, d, NULL, session);
}

#define GET_SESSION(n) \
    CHECK(n); \
    Resource *r = JS_GetOpaque2(ctx, args[0], resource_class); \
    if (!r) return JS_EXCEPTION

HOST(close_session) {
    GET_SESSION(1);
    if (argc > 1 && JS_ToBool(ctx, args[1])) {
        // A finalization job may run inside a nested microtask checkpoint.
        // SQLite must finish walking its pre-update list before we unlink.
        if (r->session && r->owner->busy) return JS_FALSE;
        release(r);
        return JS_TRUE;
    }
    if (!r->session) return handle_error(ctx, "session is not open");
    Database *d = r->owner;
    if (r->active) return handle_error(ctx, "session is currently in use");
    if (d->busy) return handle_error(ctx, "session cannot be closed while in a callback");
    release(r);
    return JS_UNDEFINED;
}

HOST(session_bytes) {
    GET_SESSION(2);
    if (!r->session) return handle_error(ctx, "session is not open");
    Database *d = r->owner;
    if (d->in_authorizer) return handle_error(ctx, "database cannot be accessed from an authorizer callback");
    if (r->active) return handle_error(ctx, "session is currently in use");
    int length = 0;
    void *data = NULL;
    ++d->busy;
    ++r->active;
    int rc = JS_ToBool(ctx, args[1]) ? sqlite3session_patchset(r->session, &length, &data) :
        sqlite3session_changeset(r->session, &length, &data);
    --r->active;
    --d->busy;
    JSValue result = JS_HasException(ctx) ? JS_EXCEPTION : rc ? failure(ctx, d->db, rc, NULL) :
        bytes_copy(ctx, data, length);
    sqlite3_free(data);
    return result;
}

typedef struct {
    JSContext *ctx;
    JSValueConst filter, conflict;
} Apply;

static int filter_table(void *data, const char *name) {
    Apply *a = data;
    JSContext *ctx = a->ctx;
    if (JS_HasException(ctx)) return 0;
    JSValue table = JS_NewString(ctx, name);
    if (JS_IsException(table)) return 0;
    JSValue selected = JS_Call(ctx, a->filter, JS_UNDEFINED, 1, &table);
    JS_FreeValue(ctx, table);
    int result = JS_IsException(selected) ? 0 : JS_ToBool(ctx, selected);
    JS_FreeValue(ctx, selected);
    return result;
}

static int handle_conflict(void *data, int reason, sqlite3_changeset_iter *iter) {
    Apply *a = data;
    JSContext *ctx = a->ctx;
    if (JS_HasException(ctx) || JS_IsUndefined(a->conflict)) return SQLITE_CHANGESET_ABORT;
    JSValue arg = JS_NewInt32(ctx, reason);
    JSValue decision = JS_Call(ctx, a->conflict, JS_UNDEFINED, 1, &arg);
    int result = SQLITE_CHANGESET_ABORT;
    if (!JS_IsException(decision)) {
        double code;
        if (JS_IsNumber(decision) && JS_ToFloat64(ctx, &code, decision) == 0 &&
            (code == SQLITE_CHANGESET_OMIT || code == SQLITE_CHANGESET_REPLACE ||
             code == SQLITE_CHANGESET_ABORT)) {
            result = (int)code;
        } else {
            // Abort and roll back without coercing an arbitrary JS value.
            JSValue error = sqlite_error(ctx, NULL, SQLITE_MISUSE, NULL);
            if (!JS_IsException(error)) JS_Throw(ctx, error);
        }
    }
    JS_FreeValue(ctx, decision);
    return result;
}

HOST(apply_changes) {
    GET_DB(4);
    size_t length;
    uint8_t *data = JS_GetArrayBuffer(ctx, &length, args[1]);
    if (!data && JS_HasException(ctx)) return JS_EXCEPTION;
    if (length > INT_MAX) return failure(ctx, NULL, SQLITE_TOOBIG, NULL);
    Apply a = { ctx, args[2], args[3] };
    ++d->busy;
    int rc = sqlite3changeset_apply(d->db, (int)length, data,
        JS_IsUndefined(a.filter) ? NULL : filter_table, handle_conflict, &a);
    --d->busy;
    if (JS_HasException(ctx)) return JS_EXCEPTION;
    if (rc == SQLITE_ABORT) return JS_FALSE;
    return rc ? failure(ctx, NULL, rc, NULL) : JS_TRUE;
}

static int authorize(void *data, int op, const char *a, const char *b,
                     const char *schema, const char *trigger) {
    Database *d = data;
    JSContext *ctx = d->ctx;
    if (d->closing || d->reclaiming || JS_HasException(ctx)) return SQLITE_DENY;
    JSValue argv[] = { JS_NewInt32(ctx, op), text_or_null(ctx, a), text_or_null(ctx, b),
        text_or_null(ctx, schema), text_or_null(ctx, trigger) };
    ++d->in_authorizer;
    JSValue value = JS_HasException(ctx) ? JS_EXCEPTION :
        JS_Call(ctx, d->authorizer, JS_UNDEFINED, 5, argv);
    --d->in_authorizer;
    for (int i = 0; i < 5; ++i) JS_FreeValue(ctx, argv[i]);
    int32_t result;
    if (JS_IsException(value) || !JS_IsNumber(value) || JS_ToInt32(ctx, &result, value) < 0)
        result = SQLITE_DENY;
    JS_FreeValue(ctx, value);
    return result;
}

HOST(set_authorizer) {
    GET_DB(2);
    if (d->busy) return handle_error(ctx, "database is busy");
    int rc = sqlite3_set_authorizer(d->db, JS_IsNull(args[1]) ? NULL : authorize, d);
    if (rc) return failure(ctx, d->db, rc, NULL);
    JS_FreeValue(ctx, d->authorizer);
    d->authorizer = JS_DupValue(ctx, args[1]);
    return JS_UNDEFINED;
}

static JSValue sql_value(JSContext *ctx, sqlite3_value *value) {
    switch (sqlite3_value_type(value)) {
    case SQLITE_INTEGER: return JS_NewBigInt64(ctx, sqlite3_value_int64(value));
    case SQLITE_FLOAT: return JS_NewFloat64(ctx, sqlite3_value_double(value));
    case SQLITE_TEXT: {
        const unsigned char *text = sqlite3_value_text(value);
        if (!text) return JS_ThrowOutOfMemory(ctx);
        return nm_utf8_string(ctx, text, sqlite3_value_bytes(value));
    }
    case SQLITE_BLOB: {
        const void *data = sqlite3_value_blob(value);
        return bytes_copy(ctx, data, sqlite3_value_bytes(value));
    }
    default: return JS_NULL;
    }
}

static void sql_result(JSContext *ctx, sqlite3_context *out, JSValueConst value) {
    if (JS_IsException(value)) {
        sqlite3_result_error(out, "user-defined function raised exception", -1);
    } else if (JS_IsNull(value) || JS_IsUndefined(value)) sqlite3_result_null(out);
    else if (JS_IsNumber(value)) {
        double number;
        if (JS_ToFloat64(ctx, &number, value) == 0) sqlite3_result_double(out, number);
        else sqlite3_result_error(out, "invalid number", -1);
    } else if (JS_IsBigInt(ctx, value)) {
        int64_t integer;
        if (JS_ToBigInt64(ctx, &integer, value)) {
            sqlite3_result_error(out, "invalid integer", -1);
            return;
        }
        JSValue exact = JS_NewBigInt64(ctx, integer);
        if (JS_IsException(exact)) sqlite3_result_error_nomem(out);
        else if (JS_StrictEq(ctx, value, exact)) sqlite3_result_int64(out, integer);
        else sqlite3_result_error(out, "BigInt value is too large for SQLite", -1);
        JS_FreeValue(ctx, exact);
    } else if (JS_IsString(value)) {
        size_t length;
        const char *text = JS_ToCStringLen(ctx, &length, value);
        if (!text) sqlite3_result_error_nomem(out);
        else sqlite3_result_text64(out, text, length, SQLITE_TRANSIENT, SQLITE_UTF8);
        JS_FreeCString(ctx, text);
    } else {
        size_t length;
        const void *bytes;
        if (!blob_span(value, &bytes, &length))
            sqlite3_result_blob64(out, bytes, length, SQLITE_TRANSIENT);
        else if (JS_IsObject(value) && (int)JS_PromiseState(ctx, value) >= 0)
            sqlite3_result_error(out, "Asynchronous user-defined functions are not supported", -1);
        else
            sqlite3_result_error(out, "Returned JavaScript value cannot be converted to a SQLite value", -1);
    }
}

#include "sqlite_vtab.h"

typedef struct {
    int initialized, window;
    JSValue state;
} Aggregate;

static JSValue invoke(Routine *fn, int mode, Aggregate *acc, int n, sqlite3_value **values) {
    Database *d = fn->owner;
    JSContext *ctx = d->ctx;
    if (d->reclaiming || d->closing || JS_HasException(ctx)) return JS_EXCEPTION;
    JSValue argv[] = { JS_NewInt32(ctx, mode), acc && acc->initialized ? acc->state : JS_UNDEFINED,
        JS_NewArray(ctx) };
    if (JS_IsException(argv[2])) return JS_EXCEPTION;
    for (int i = 0; i < n; ++i) {
        JSValue value = sql_value(ctx, values[i]);
        if (JS_IsException(value) || JS_SetPropertyUint32(ctx, argv[2], i, value) < 0) {
            JS_FreeValue(ctx, argv[2]);
            return JS_EXCEPTION;
        }
    }
    discard_cleanup(d);
    JSValue result = JS_Call(ctx, fn->call, JS_UNDEFINED, 3, argv);
    JS_FreeValue(ctx, argv[2]);
    return result;
}

static void scalar(sqlite3_context *out, int n, sqlite3_value **values) {
    Routine *fn = sqlite3_user_data(out);
    JSValue value = invoke(fn, 0, NULL, n, values);
    sql_result(fn->owner->ctx, out, value);
    JS_FreeValueRT(fn->owner->rt, value);
}

static void update_acc(sqlite3_context *out, int n, sqlite3_value **values, int inverse) {
    Routine *fn = sqlite3_user_data(out);
    Aggregate *acc = sqlite3_aggregate_context(out, sizeof(*acc));
    if (!acc) {
        sqlite3_result_error_nomem(out);
        return;
    }
    JSValue state = invoke(fn, inverse ? 2 : 1, acc, n, values);
    if (JS_IsException(state)) {
        sqlite3_result_error(out, "aggregate step failed", -1);
        return;
    }
    if (acc->initialized) JS_FreeValueRT(fn->owner->rt, acc->state);
    acc->state = state;
    acc->initialized = 1;
}

static void step_acc(sqlite3_context *out, int n, sqlite3_value **values) {
    update_acc(out, n, values, 0);
}

static void inverse_acc(sqlite3_context *out, int n, sqlite3_value **values) {
    update_acc(out, n, values, 1);
}

static void value_acc(sqlite3_context *out) {
    Routine *fn = sqlite3_user_data(out);
    Aggregate *acc = sqlite3_aggregate_context(out, 0);
    if (acc) acc->window = 1;
    JSValue value = invoke(fn, 3, acc, 0, NULL);
    sql_result(fn->owner->ctx, out, value);
    JS_FreeValueRT(fn->owner->rt, value);
}

static void final_acc(sqlite3_context *out) {
    Routine *fn = sqlite3_user_data(out);
    Aggregate *acc = sqlite3_aggregate_context(out, 0);
    // Window results were already emitted by xValue for each row.
    if ((!acc || !acc->window) && !fn->owner->reclaiming && !fn->owner->closing) value_acc(out);
    if (acc && acc->initialized) JS_FreeValueRT(fn->owner->rt, acc->state);
}

static void destroy_routine(void *data) {
    Routine *fn = data;
    if (fn->prev) fn->prev->next = fn->next;
    else fn->owner->routines = fn->next;
    if (fn->next) fn->next->prev = fn->prev;
    JS_FreeValueRT(fn->owner->rt, fn->call);
    free(fn);
}

HOST(create_function) {
    GET_DB(7);
    if (d->busy) return handle_error(ctx, "database is busy");
    int32_t arity, kind;
    if (JS_ToInt32(ctx, &arity, args[2]) || JS_ToInt32(ctx, &kind, args[3])) return JS_EXCEPTION;
    const char *name = JS_ToCString(ctx, args[1]);
    if (!name) return JS_EXCEPTION;
    Routine *fn = calloc(1, sizeof(*fn));
    if (!fn) {
        JS_FreeCString(ctx, name);
        return JS_ThrowOutOfMemory(ctx);
    }
    fn->owner = d;
    fn->call = JS_DupValue(ctx, args[6]);
    fn->next = d->routines;
    if (fn->next) fn->next->prev = fn;
    d->routines = fn;
    int flags = SQLITE_UTF8;
    if (JS_ToBool(ctx, args[4])) flags |= SQLITE_DETERMINISTIC;
    if (JS_ToBool(ctx, args[5])) flags |= SQLITE_DIRECTONLY;
    int rc;
    // Both v2 entry points run the destructor on registration failure.
    if (kind == 2)
        rc = sqlite3_create_window_function(d->db, name, arity, flags, fn, step_acc,
                                            final_acc, value_acc, inverse_acc, destroy_routine);
    else
        rc = sqlite3_create_function_v2(d->db, name, arity, flags, fn, kind ? NULL : scalar,
                                        kind ? step_acc : NULL, kind ? final_acc : NULL, destroy_routine);
    JS_FreeCString(ctx, name);
    return rc ? failure(ctx, d->db, rc, NULL) : JS_UNDEFINED;
}

HOST(start_backup) {
    GET_DB(4);
    const char *path = JS_ToCString(ctx, args[1]);
    const char *src = path ? JS_ToCString(ctx, args[2]) : NULL;
    const char *dest = src ? JS_ToCString(ctx, args[3]) : NULL;
    JSValue value = JS_EXCEPTION;
    if (dest) {
        sqlite3 *target = NULL;
        int rc = sqlite3_open_v2(path, &target, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE |
                                SQLITE_OPEN_EXRESCODE, NULL);
        if (rc == SQLITE_OK) rc = sqlite3_db_config(target, SQLITE_DBCONFIG_DEFENSIVE, 1, NULL);
        sqlite3_backup *backup = rc ? NULL : sqlite3_backup_init(target, dest, d->db, src);
        if (backup) {
            value = new_resource(ctx, d, NULL, NULL);
            if (JS_IsException(value)) sqlite3_backup_finish(backup);
            else {
                Resource *r = JS_GetOpaque(value, resource_class);
                r->backup = backup;
                r->destination = target;
                target = NULL;
            }
        } else value = failure(ctx, target, rc ? rc : sqlite3_errcode(target), NULL);
        if (target) sqlite3_close_v2(target);
    }
    JS_FreeCString(ctx, path);
    JS_FreeCString(ctx, src);
    JS_FreeCString(ctx, dest);
    return value;
}

HOST(step_backup) {
    CHECK(2);
    Resource *r = JS_GetOpaque2(ctx, args[0], resource_class);
    if (!r) return JS_EXCEPTION;
    if (JS_IsNull(args[1])) {
        release(r);
        return JS_UNDEFINED;
    }
    if (!r->backup) return handle_error(ctx, "database is not open");
    int32_t pages;
    if (JS_ToInt32(ctx, &pages, args[1]) < 0) return JS_EXCEPTION;
    int rc = sqlite3_backup_step(r->backup, pages);
    if ((rc & 0xff) == SQLITE_BUSY || (rc & 0xff) == SQLITE_LOCKED) return JS_NULL;
    if (rc != SQLITE_OK && rc != SQLITE_DONE) return failure(ctx, NULL, rc, NULL);
    JSValue result = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, result, "totalPages", JS_NewInt32(ctx, sqlite3_backup_pagecount(r->backup)));
    JS_SetPropertyStr(ctx, result, "remainingPages", JS_NewInt32(ctx, sqlite3_backup_remaining(r->backup)));
    return result;
}

int nm_install_sqlite(JSContext *ctx, JSValueConst host) {
    uv_once(&register_once, register_ids);
    JSRuntime *rt = JS_GetRuntime(ctx);
    const JSClassDef db = { .class_name = "SQLiteDatabase", .finalizer = database_finalizer,
                            .gc_mark = database_mark };
    const JSClassDef item = { .class_name = "SQLiteResource", .finalizer = resource_finalizer };
    static JSClassExoticMethods properties = {
        .get_own_property = limit_property, .get_own_property_names = limit_names,
        .define_own_property = define_limit, .prevent_extensions = limits_prevent_extensions
    };
    const JSClassDef limits = { .class_name = "Object", .exotic = &properties,
                                .finalizer = limits_finalizer, .gc_mark = limits_mark };
    if ((!JS_IsRegisteredClass(rt, limits_class) && JS_NewClass(rt, limits_class, &limits) < 0) ||
        (!JS_IsRegisteredClass(rt, database_class) && JS_NewClass(rt, database_class, &db) < 0) ||
        (!JS_IsRegisteredClass(rt, resource_class) && JS_NewClass(rt, resource_class, &item) < 0))
        return -1;
    nm_qjs_keys_have_enumerability(rt, limits_class);
    JSValue api = JS_NewObject(ctx);
    if (JS_IsException(api)) return -1;
    const struct { const char *name; JSCFunction *fn; int arity; } methods[] = {
        {"open", open_db, 5}, {"close", close_db, 1}, {"location", location, 2},
        {"transaction", transaction, 1}, {"limit", db_limit, 3},
        {"limitsObject", limits_object, 2}, {"defensive", defensive, 1},
        {"trace", trace_db, 2}, {"exec", exec_sql, 2}, {"prepare", prepare_sql, 3}, {"finalize", finalize_stmt, 1},
        {"createModule", create_module, 6}, {"finalized", stmt_finalized, 1},
        {"sql", stmt_sql, 2}, {"names", stmt_names, 1}, {"columns", stmt_columns, 1},
        {"stat", stmt_stat, 3}, {"reset", stmt_reset, 2}, {"bind", stmt_bind, 3},
        {"step", stmt_step, 1}, {"run", stmt_run, 1}, {"serialize", serialize_db, 2},
        {"inCallback", in_callback, 1}, {"deserialize", deserialize_db, 4},
        {"session", new_session, 3},
        {"sessionClose", close_session, 1}, {"changes", session_bytes, 2},
        {"apply", apply_changes, 4}, {"authorizer", set_authorizer, 2},
        {"function", create_function, 7}, {"backup", start_backup, 4}, {"backupStep", step_backup, 2}
    };
    for (size_t i = 0; i < sizeof(methods) / sizeof(*methods); ++i) {
        if (nm_bind(ctx, api, methods[i].name, methods[i].fn, methods[i].arity) < 0) {
            JS_FreeValue(ctx, api);
            return -1;
        }
    }
    JSValue constants = JS_NewObject(ctx);
#define C(name) { #name, name }
    const struct { const char *name; int value; } values[] = {
        C(SQLITE_CHANGESET_OMIT), C(SQLITE_CHANGESET_REPLACE), C(SQLITE_CHANGESET_ABORT),
        C(SQLITE_CHANGESET_DATA), C(SQLITE_CHANGESET_NOTFOUND), C(SQLITE_CHANGESET_CONFLICT),
        C(SQLITE_CHANGESET_CONSTRAINT), C(SQLITE_CHANGESET_FOREIGN_KEY),
        C(SQLITE_OK), C(SQLITE_DENY), C(SQLITE_IGNORE), C(SQLITE_CREATE_INDEX),
        C(SQLITE_CREATE_TABLE), C(SQLITE_CREATE_TEMP_INDEX), C(SQLITE_CREATE_TEMP_TABLE),
        C(SQLITE_CREATE_TEMP_TRIGGER), C(SQLITE_CREATE_TEMP_VIEW), C(SQLITE_CREATE_TRIGGER),
        C(SQLITE_CREATE_VIEW), C(SQLITE_DELETE), C(SQLITE_DROP_INDEX), C(SQLITE_DROP_TABLE),
        C(SQLITE_DROP_TEMP_INDEX), C(SQLITE_DROP_TEMP_TABLE), C(SQLITE_DROP_TEMP_TRIGGER),
        C(SQLITE_DROP_TEMP_VIEW), C(SQLITE_DROP_TRIGGER), C(SQLITE_DROP_VIEW), C(SQLITE_INSERT),
        C(SQLITE_PRAGMA), C(SQLITE_READ), C(SQLITE_SELECT), C(SQLITE_TRANSACTION), C(SQLITE_UPDATE),
        C(SQLITE_ATTACH), C(SQLITE_DETACH), C(SQLITE_ALTER_TABLE), C(SQLITE_REINDEX), C(SQLITE_ANALYZE),
        C(SQLITE_CREATE_VTABLE), C(SQLITE_DROP_VTABLE), C(SQLITE_FUNCTION), C(SQLITE_SAVEPOINT),
        C(SQLITE_COPY), C(SQLITE_RECURSIVE)
    };
#undef C
    for (size_t i = 0; i < sizeof(values) / sizeof(*values); ++i)
        JS_DefinePropertyValueStr(ctx, constants, values[i].name,
                                  JS_NewInt32(ctx, values[i].value), JS_PROP_ENUMERABLE);
    JS_SetPropertyStr(ctx, api, "constants", constants);
    JS_SetPropertyStr(ctx, api, "version", JS_NewString(ctx, sqlite3_libversion()));
    return JS_SetPropertyStr(ctx, host, "sqlite", api) < 0 ? -1 : 0;
}
