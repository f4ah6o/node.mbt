"""Route local Date operations to the optional ICU host for this runtime."""


def adapt_dates(source: str) -> str:
    def replace(before: str, after: str) -> None:
        nonlocal source
        if source.count(before) != 1:
            raise SystemExit("QuickJS date handling changed; recheck " + before)
        source = source.replace(before, after)

    field = "struct JSRuntime {\n    JSMallocContext malloc_ctx;"
    replace(field, field + """
    int (*nm_zone_offset)(int64_t, int);
    JSValue (*nm_zone_label)(JSContext *, int64_t, const char *, size_t);""")
    marker = "#if 0\nstatic JSValue js___date_getTimezoneOffset"
    replace(marker, """
/* Positive offsets are east of UTC. Keep milliseconds until the public
   minute-valued offset is requested. The engine tools and non-ICU builds
   use the original platform conversion. */
void nm_qjs_date_hooks(JSContext *ctx, int (*offset)(int64_t, int),
                       JSValue (*label)(JSContext *, int64_t, const char *, size_t))
{
    ctx->rt->nm_zone_offset = offset;
    ctx->rt->nm_zone_label = label;
}

static int nm_local_offset(JSContext *ctx, int64_t timestamp, int local)
{
    if (ctx->rt->nm_zone_offset)
        return ctx->rt->nm_zone_offset(timestamp, local);
    return -getTimezoneOffset(timestamp) * 60000;
}

""" + marker)
    replace("""            tz = -getTimezoneOffset(d);
            d += tz * 60000;""", """            int offset = nm_local_offset(ctx, d, FALSE);
            tz = offset / 60000;
            d += offset;""")
    # Pass the context along the local constructor, setters and parser
    # paths. Resolving a wall clock at an offset transition is distinct
    # from looking up the offset of an already-known instant.
    for name in ("set_date_fields", "set_date_fields_checked"):
        replace("static double " + name + "(double fields",
                "static double " + name + "(JSContext *ctx, double fields")
    for prefix in ("return ", "d = "):
        replace(prefix + "set_date_fields(fields, is_local);",
                prefix + "set_date_fields(ctx, fields, is_local);")
    for local in ("0", "1"):
        replace("set_date_fields_checked(fields, " + local + ")",
                "set_date_fields_checked(ctx, fields, " + local + ")")
    replace("set_date_fields(fields1, is_local)", "set_date_fields(ctx, fields1, is_local)")
    replace("tv += getTimezoneOffset(ti) * 60000;", "tv -= nm_local_offset(ctx, ti, TRUE);")
    replace("getTimezoneOffset((int64_t)trunc(v))",
            "-nm_local_offset(ctx, (int64_t)trunc(v), FALSE) / 60000")
    # Only the *label* uses an equivalent modern year outside the
    # signed 32-bit epoch. The actual offset and fields remain historical.
    marker = "/* fmt:\n   0: toUTCString:"
    replace(marker, """static int64_t nm_label_instant(int64_t ms)
{
    if (ms >= 0 && ms <= (int64_t)INT32_MAX * 1000)
        return ms;
    int64_t within = math_mod(ms, 86400000);
    int64_t day = (ms - within) / 86400000;
    int64_t year = year_from_days(&day);
    int weekday = math_mod(days_from_year(year) + 4, 7);
    /* 28-year cycle beginning in 2008. For Sunday Jan 1, the leap
       and ordinary representatives are 2012 and 2023 respectively. */
    int cycle = days_in_year(year) == 366 ? 4 : 15;
    int equivalent = 2008 + (cycle + 12 * weekday) % 28;
    return (days_from_year(equivalent) + day) * 86400000 + within;
}

""" + marker)
    replace("            /* XXX: tack the time zone code? */", """
            if (ctx->rt->nm_zone_label) {
                double instant;
                if (JS_ThisTimeValue(ctx, &instant, this_val))
                    return JS_EXCEPTION;
                return ctx->rt->nm_zone_label(ctx, nm_label_instant((int64_t)instant), buf, pos);
            }""")
    return source
