/* Read-only SQLite virtual tables. Included by sqlite.c after the shared
 * value converters. SQLite owns module, table and cursor lifetimes. All
 * retained JS values must also be reachable from the database's GC marker. */
typedef struct TableCursor TableCursor;
struct TableModule {
    Database *owner;
    TableModule *prev, *next;
    TableCursor *cursors;
    JSValue scan;
    char *schema;
    int direct, count, hidden;
    // Visible position or -(parameter position + 1), in schema order.
    int columns[];
};

typedef struct {
    sqlite3_vtab base;
    TableModule *module;
} TableInstance;

struct TableCursor {
    sqlite3_vtab_cursor base;
    TableCursor *prev, *next;
    TableModule *module;
    JSValue iterator;
    sqlite3_int64 rowid;
    sqlite3_value *parameters[];
};

static void mark_tables(Database *d, JS_MarkFunc *mark) {
    for (TableModule *m = d->tables; m; m = m->next) {
        JS_MarkValue(d->rt, m->scan, mark);
        for (TableCursor *c = m->cursors; c; c = c->next)
            JS_MarkValue(d->rt, c->iterator, mark);
    }
}

static int table_connect(sqlite3 *db, void *data, int argc, const char *const *argv,
                         sqlite3_vtab **out, char **error) {
    TableModule *m = data;
    int rc = sqlite3_declare_vtab(db, m->schema);
    if (rc == SQLITE_OK && m->direct) rc = sqlite3_vtab_config(db, SQLITE_VTAB_DIRECTONLY);
    if (rc != SQLITE_OK) {
        *error = sqlite3_mprintf("%s", sqlite3_errmsg(db));
        return rc;
    }
    TableInstance *table = calloc(1, sizeof(*table));
    if (!table) return SQLITE_NOMEM;
    table->module = m;
    *out = &table->base;
    return SQLITE_OK;
}

static int table_disconnect(sqlite3_vtab *table) {
    free(table);
    return SQLITE_OK;
}

static int table_index(sqlite3_vtab *table, sqlite3_index_info *info) {
    TableModule *m = ((TableInstance *)table)->module;
    int args = 0;
    // Use a byte per hidden column. The plan can have holes and can exceed
    // the bit width of idxNum. Bind in declaration order, not WHERE order.
    char *plan = NULL;
    for (int col = 0; col < m->count; ++col) {
        int pos = m->columns[col];
        if (pos >= 0) continue;
        int found = 0;
        for (int i = 0; i < info->nConstraint; ++i) {
            const struct sqlite3_index_constraint *term = &info->aConstraint[i];
            if (term->iColumn != col || term->op != SQLITE_INDEX_CONSTRAINT_EQ) continue;
            if (!term->usable) {
                found = -1;
                continue;
            }
            if (!plan) {
                plan = sqlite3_malloc64((sqlite3_uint64)m->hidden + 1);
                if (!plan) return SQLITE_NOMEM;
                memset(plan, '0', m->hidden);
                plan[m->hidden] = 0;
            }
            plan[-1 - pos] = '1';
            info->aConstraintUsage[i].argvIndex = ++args;
            info->aConstraintUsage[i].omit = 1;
            found = 1;
            break;
        }
        // The parameter is constrained by another table but unavailable
        // with this join order. Ask SQLite for another plan.
        if (found < 0) {
            sqlite3_free(plan);
            return SQLITE_CONSTRAINT;
        }
    }
    info->idxStr = plan;
    info->needToFreeIdxStr = plan != NULL;
    info->idxNum = args;
    info->estimatedRows = args == 0 ? 1000 : args == 1 ? 100 : args == 2 ? 10 : 1;
    info->estimatedCost = (double)info->estimatedRows;
    return SQLITE_OK;
}

static int table_open(sqlite3_vtab *table, sqlite3_vtab_cursor **out) {
    TableModule *m = ((TableInstance *)table)->module;
    TableCursor *c = calloc(1, sizeof(*c) + sizeof(*c->parameters) * (size_t)m->hidden);
    if (!c) return SQLITE_NOMEM;
    c->module = m;
    c->iterator = JS_UNDEFINED;
    c->next = m->cursors;
    if (c->next) c->next->prev = c;
    m->cursors = c;
    *out = &c->base;
    return SQLITE_OK;
}

static int table_can_call(Database *d) {
    return d->execution && !d->reclaiming && !JS_HasException(d->ctx);
}

static JSValue cursor_call(TableCursor *c, const char *method, int argc, JSValueConst *args) {
    JSContext *ctx = c->module->owner->ctx;
    JSValue fn = JS_GetPropertyStr(ctx, c->iterator, method);
    if (JS_IsException(fn)) return JS_EXCEPTION;
    JSValue result = JS_Call(ctx, fn, c->iterator, argc, args);
    JS_FreeValue(ctx, fn);
    return result;
}

static void discard_iterator(TableCursor *c) {
    JSValue iterator = c->iterator;
    c->iterator = JS_UNDEFINED;
    JS_FreeValueRT(c->module->owner->rt, iterator);
}

static int finish_scan(TableCursor *c) {
    TableModule *m = c->module;
    Database *d = m->owner;
    int rc = SQLITE_OK;
    if (!JS_IsUndefined(c->iterator)) {
        if (table_can_call(d) && JS_IsUninitialized(d->execution->cleanup)) {
            JSValue result = cursor_call(c, "close", 0, NULL);
            if (JS_IsException(result)) rc = SQLITE_ERROR;
            JS_FreeValueRT(d->rt, result);
        }
        discard_iterator(c);
    }
    for (int i = 0; i < m->hidden; ++i) {
        sqlite3_value_free(c->parameters[i]);
        c->parameters[i] = NULL;
    }
    return rc;
}

static int table_close(sqlite3_vtab_cursor *cursor) {
    TableCursor *c = (TableCursor *)cursor;
    TableModule *m = c->module;
    if (finish_scan(c) != SQLITE_OK) {
        Database *d = m->owner;
        d->execution->cleanup = JS_GetException(d->ctx);
    }
    if (c->prev) c->prev->next = c->next;
    else m->cursors = c->next;
    if (c->next) c->next->prev = c->prev;
    free(c);
    return SQLITE_OK;
}

// The private JS adapter returns a message only on a protocol violation.
static int table_protocol_error(TableCursor *c, JSValue result) {
    JSContext *ctx = c->module->owner->ctx;
    sqlite3_vtab *table = c->base.pVtab;
    const char *message = JS_ToCString(ctx, result);
    JS_FreeValue(ctx, result);
    if (!message) return SQLITE_NOMEM;
    sqlite3_free(table->zErrMsg);
    table->zErrMsg = sqlite3_mprintf("%s", message);
    JS_FreeCString(ctx, message);
    return table->zErrMsg ? SQLITE_ERROR : SQLITE_NOMEM;
}

static int table_next(sqlite3_vtab_cursor *cursor) {
    TableCursor *c = (TableCursor *)cursor;
    Database *d = c->module->owner;
    if (!table_can_call(d)) return SQLITE_ERROR;
    JSValue result = cursor_call(c, "next", 0, NULL);
    if (JS_IsException(result) || JS_IsString(result)) {
        discard_iterator(c);
        return JS_IsException(result) ? SQLITE_ERROR : table_protocol_error(c, result);
    }
    if (JS_ToBool(d->ctx, result)) ++c->rowid;
    else discard_iterator(c);
    JS_FreeValue(d->ctx, result);
    return SQLITE_OK;
}

static int table_filter(sqlite3_vtab_cursor *cursor, int count, const char *plan,
                        int argc, sqlite3_value **argv) {
    TableCursor *c = (TableCursor *)cursor;
    TableModule *m = c->module;
    Database *d = m->owner;
    JSContext *ctx = d->ctx;
    if (!table_can_call(d) || finish_scan(c) != SQLITE_OK) return SQLITE_ERROR;
    if (argc != count || (plan && strlen(plan) != (size_t)m->hidden)) return SQLITE_ERROR;
    c->rowid = 0;
    JSValue args = JS_NewArray(ctx);
    if (JS_IsException(args)) return SQLITE_ERROR;
    int used = 0;
    for (int i = 0; i < m->hidden; ++i) {
        JSValue value = JS_NULL;
        if (plan && plan[i] == '1') {
            if (used == argc) {
                JS_FreeValue(ctx, args);
                return SQLITE_ERROR;
            }
            sqlite3_value *src = argv[used++];
            // SQLite can ask for a consumed constraint again in xColumn.
            c->parameters[i] = sqlite3_value_dup(src);
            if (!c->parameters[i]) {
                JS_FreeValue(ctx, args);
                return SQLITE_NOMEM;
            }
            value = sql_value(ctx, src);
        }
        if (JS_IsException(value) || JS_DefinePropertyValueUint32(ctx, args, i, value, JS_PROP_C_W_E) < 0) {
            JS_FreeValue(ctx, args);
            return SQLITE_ERROR;
        }
    }
    discard_cleanup(d);
    JSValue iterator = JS_Call(ctx, m->scan, JS_UNDEFINED, 1, &args);
    JS_FreeValue(ctx, args);
    if (JS_IsException(iterator)) return SQLITE_ERROR;
    if (JS_IsString(iterator)) return table_protocol_error(c, iterator);
    c->iterator = iterator;
    return table_next(cursor);
}

static int table_eof(sqlite3_vtab_cursor *cursor) {
    return JS_IsUndefined(((TableCursor *)cursor)->iterator);
}

static int table_column(sqlite3_vtab_cursor *cursor, sqlite3_context *out, int col) {
    TableCursor *c = (TableCursor *)cursor;
    TableModule *m = c->module;
    if (col < 0 || col >= m->count) {
        sqlite3_result_null(out);
        return SQLITE_OK;
    }
    int pos = m->columns[col];
    if (pos < 0) {
        sqlite3_value *arg = c->parameters[-1 - pos];
        if (arg) sqlite3_result_value(out, arg);
        else sqlite3_result_null(out);
        return SQLITE_OK;
    }
    if (!table_can_call(m->owner)) return SQLITE_ERROR;
    JSContext *ctx = m->owner->ctx;
    JSValue index = JS_NewInt32(ctx, pos);
    JSValue value = cursor_call(c, "column", 1, &index);
    sql_result(ctx, out, value);
    JS_FreeValue(ctx, value);
    return JS_HasException(ctx) ? SQLITE_ERROR : SQLITE_OK;
}

static int table_rowid(sqlite3_vtab_cursor *cursor, sqlite3_int64 *id) {
    *id = ((TableCursor *)cursor)->rowid;
    return SQLITE_OK;
}

static void destroy_module(void *data) {
    TableModule *m = data;
    if (m->prev) m->prev->next = m->next;
    else m->owner->tables = m->next;
    if (m->next) m->next->prev = m->prev;
    JS_FreeValueRT(m->owner->rt, m->scan);
    sqlite3_free(m->schema);
    free(m);
}

HOST(create_module) {
    GET_DB(6);
    static const sqlite3_module methods = {
        .iVersion = 1, .xCreate = table_connect, .xConnect = table_connect,
        .xBestIndex = table_index, .xDisconnect = table_disconnect, .xDestroy = table_disconnect,
        .xOpen = table_open, .xClose = table_close, .xFilter = table_filter,
        .xNext = table_next, .xEof = table_eof, .xColumn = table_column, .xRowid = table_rowid
    };
    size_t count;
    const char *name = JS_ToCString(ctx, args[1]);
    const char *schema = name ? JS_ToCString(ctx, args[2]) : NULL;
    const char *hidden = schema ? JS_ToCStringLen(ctx, &count, args[3]) : NULL;
    JSValue result = JS_EXCEPTION;
    if (hidden && (count > INT_MAX || count > (SIZE_MAX - sizeof(TableModule)) / sizeof(int))) {
        result = JS_ThrowRangeError(ctx, "Too many virtual table columns");
    } else if (hidden) {
        TableModule *m = calloc(1, sizeof(*m) + count * sizeof(int));
        if (!m || !(m->schema = sqlite3_mprintf("%s", schema))) {
            free(m);
            result = JS_ThrowOutOfMemory(ctx);
        } else {
            m->owner = d;
            m->count = (int)count;
            m->direct = JS_ToBool(ctx, args[4]);
            m->scan = JS_DupValue(ctx, args[5]);
            int visible = 0;
            for (int i = 0; i < m->count; ++i)
                m->columns[i] = hidden[i] == '1' ? -(++m->hidden) : visible++;
            m->next = d->tables;
            if (m->next) m->next->prev = m;
            d->tables = m;
            // SQLite takes ownership and invokes xDestroy even on failure.
            int rc = sqlite3_create_module_v2(d->db, name, &methods, m, destroy_module);
            result = rc ? failure(ctx, d->db, rc, NULL) : JS_UNDEFINED;
        }
    }
    JS_FreeCString(ctx, hidden);
    JS_FreeCString(ctx, schema);
    JS_FreeCString(ctx, name);
    return result;
}
