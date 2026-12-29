// ICU owns locale data, calendars, rounding and text boundaries. Host calls
// exchange Unicode strings and UTF-16 field positions, never JS handles
// retained by ICU. Each formatter belongs to the calling JS thread.
extern "C" {
#include "host.h"
void nm_qjs_date_hooks(JSContext *, int (*)(int64_t, int),
                        JSValue (*)(JSContext *, int64_t, const char *, size_t));
}
#include <unicode/brkiter.h>
#include <unicode/coll.h>
#include <unicode/datefmt.h>
#include <unicode/dtptngen.h>
#include <unicode/fieldpos.h>
#include <unicode/fpositer.h>
#include <unicode/listformatter.h>
#include <unicode/locid.h>
#include <unicode/numberformatter.h>
#include <unicode/numsys.h>
#include <unicode/plurrule.h>
#include <unicode/reldatefmt.h>
#include <unicode/smpdtfmt.h>
#include <unicode/timezone.h>
#include <unicode/basictz.h>
#include <unicode/tztrans.h>
#include <unicode/uchar.h>
#include <unicode/ucurr.h>
#include <unicode/uloc.h>
#include <unicode/uversion.h>
#include <atomic>
#include <cmath>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

namespace {
using namespace icu;
struct JsPending {};

void check(UErrorCode status) {
    if (U_FAILURE(status)) throw status;
}

struct Call {
    JSContext *ctx;
    int argc;
    JSValueConst *argv;

    JSValueConst arg(int i) const {
        return i < argc ? argv[i] : JS_UNDEFINED;
    }
    std::string text(int i) const {
        size_t n;
        const char *s = JS_ToCStringLen(ctx, &n, arg(i));
        if (!s) throw JsPending{};
        try {
            std::string copy(s, n);
            JS_FreeCString(ctx, s);
            return copy;
        } catch (...) {
            JS_FreeCString(ctx, s);
            throw;
        }
    }
    UnicodeString unicode(int i) const {
        return UnicodeString::fromUTF8(text(i));
    }
    int32_t integer(int i) const {
        int32_t x;
        if (JS_ToInt32(ctx, &x, arg(i)) < 0) throw JsPending{};
        return x;
    }
    double decimal(int i) const {
        double x;
        if (JS_ToFloat64(ctx, &x, arg(i)) < 0) throw JsPending{};
        return x;
    }
    Locale locale() const {
        UErrorCode status = U_ZERO_ERROR;
        const auto tag = text(1);
        Locale loc = Locale::forLanguageTag(tag, status);
        check(status);
        loc.canonicalize(status);
        check(status);
        return loc;
    }
    JSValue string(const UnicodeString &value) const {
        if (value.isBogus()) return JS_ThrowOutOfMemory(ctx);
        std::string out;
        value.toUTF8String(out);
        return JS_NewStringLen(ctx, out.data(), out.size());
    }
    JSValue string(const char *value) const { return JS_NewString(ctx, value); }
    JSValue string(const std::string &value) const {
        return JS_NewStringLen(ctx, value.data(), value.size());
    }
};

// Own intermediate JS values even if ICU or an allocation throws.
class Record {
    JSContext *ctx;
    JSValue value;
public:
    explicit Record(JSContext *c, bool array = false) : ctx(c), value(array ? JS_NewArray(c) : JS_NewObject(c)) {
        if (JS_IsException(value)) throw JsPending{};
    }
    Record(const Record &) = delete;
    Record &operator=(const Record &) = delete;
    ~Record() { JS_FreeValue(ctx, value); }
    JSValue take() { JSValue result = value; value = JS_UNDEFINED; return result; }
    void set(const char *name, JSValue v) {
        if (JS_IsException(v) || JS_DefinePropertyValueStr(ctx, value, name, v, JS_PROP_C_W_E) < 0)
            throw JsPending{};
    }
    void put(uint32_t index, JSValue v) {
        if (JS_IsException(v) || JS_DefinePropertyValueUint32(ctx, value, index, v, JS_PROP_C_W_E) < 0)
            throw JsPending{};
    }
};

JSValue locale_info(Call call, Locale loc) {
    UErrorCode status = U_ZERO_ERROR;
    const int mode = call.integer(2);
    if (mode == 1) loc.addLikelySubtags(status);
    if (mode == 2) loc.minimizeSubtags(status);
    auto tag = loc.toLanguageTag<std::string>(status);
    auto base = Locale::createCanonical(loc.getBaseName()).toLanguageTag<std::string>(status);
    check(status);
    Record result(call.ctx);
    result.set("tag", call.string(tag));
    result.set("baseName", call.string(base));
    result.set("language", call.string(loc.getLanguage()));
    result.set("region", call.string(loc.getCountry()));
    result.set("script", call.string(loc.getScript()));
    int32_t count;
    auto available = Locale::getAvailableLocales(count);
    bool found = false;
    for (int i = 0; i < count; i++) {
        if (*loc.getLanguage() && !std::strcmp(loc.getLanguage(), available[i].getLanguage())) {
            found = true;
            break;
        }
    }
    result.set("supported", JS_NewBool(call.ctx, found));
    result.set("rtl", JS_NewBool(call.ctx, loc.isRightToLeft()));
    return result.take();
}

struct Fields {
    JSContext *ctx;
    Record spans;
    uint32_t count = 0;
    explicit Fields(JSContext *c) : ctx(c), spans(c, true) {}
    void add(int32_t first, int32_t last, int32_t field) {
        if (first >= last) return;
        Record range(ctx, true);
        range.put(0, JS_NewInt32(ctx, first));
        range.put(1, JS_NewInt32(ctx, last));
        range.put(2, JS_NewInt32(ctx, field));
        spans.put(count++, range.take());
    }
    JSValue result(Call call, const UnicodeString &out) {
        Record record(ctx);
        record.set("text", call.string(out));
        record.set("spans", spans.take());
        return record.take();
    }
    JSValue format(Call call, const FormattedValue &value, int32_t category, UErrorCode &status) {
        auto text = value.toString(status);
        ConstrainedFieldPosition pos;
        pos.constrainCategory(category);
        while (value.nextPosition(pos, status)) add(pos.getStart(), pos.getLimit(), pos.getField());
        check(status);
        return result(call, text);
    }
};

JSValue number_format(Call call, const Locale &loc, bool plural) {
    UErrorCode status = U_ZERO_ERROR;
    auto formatter = number::NumberFormatter::forSkeleton(call.unicode(2), status).locale(loc);
    check(status);
    auto value = JS_IsString(call.arg(3))
        ? formatter.formatDecimal(call.text(3), status)
        : formatter.formatDouble(call.decimal(3), status);
    check(status);
    if (plural) {
        std::unique_ptr<PluralRules> rules(PluralRules::forLocale(loc,
            call.integer(4) ? UPLURAL_TYPE_ORDINAL : UPLURAL_TYPE_CARDINAL, status));
        check(status);
        if (!rules) throw U_MEMORY_ALLOCATION_ERROR;
        if (call.integer(5)) {
            std::unique_ptr<StringEnumeration> categories(rules->getKeywords(status));
            check(status);
            Record list(call.ctx, true);
            uint32_t i = 0;
            while (auto s = categories->snext(status)) list.put(i++, call.string(*s));
            check(status);
            return list.take();
        }
        auto category = rules->select(value, status);
        check(status);
        return call.string(category);
    }
    return Fields(call.ctx).format(call, value, UFIELD_CATEGORY_NUMBER, status);
}

JSValue date_pattern(Call call, const Locale &loc) {
    UErrorCode status = U_ZERO_ERROR;
    std::unique_ptr<DateTimePatternGenerator> patterns(DateTimePatternGenerator::createInstance(loc, status));
    check(status);
    if (!patterns) throw U_MEMORY_ALLOCATION_ERROR;
    auto date = static_cast<DateFormat::EStyle>(call.integer(3));
    auto time = static_cast<DateFormat::EStyle>(call.integer(4));
    UnicodeString pattern;
    if (date != DateFormat::kNone || time != DateFormat::kNone) {
        std::unique_ptr<DateFormat> format(DateFormat::createDateTimeInstance(date, time, loc));
        auto simple = dynamic_cast<SimpleDateFormat *>(format.get());
        if (!simple) throw U_UNSUPPORTED_ERROR;
        simple->toPattern(pattern);
        if (JS_ToBool(call.ctx, call.arg(5)) > 0) {
            // Date/time styles first select a skeleton. Temporal then
            // formats the components available on that particular type.
            auto skeleton = patterns->getSkeleton(pattern, status);
            if (JS_ToBool(call.ctx, call.arg(6)) > 0) {
                for (const char ch : std::string("zZvVOXx"))
                    skeleton.findAndReplace(UnicodeString(ch), UnicodeString());
            }
            pattern = patterns->getBestPattern(skeleton, status);
        }
    } else {
        // Temporal values adapt the requested fields to their type and use
        // the locale-preferred hour width when matching the new skeleton.
        const auto match = JS_ToBool(call.ctx, call.arg(5)) > 0
            ? UDATPG_MATCH_NO_OPTIONS : UDATPG_MATCH_HOUR_FIELD_LENGTH;
        pattern = patterns->getBestPattern(call.unicode(2), match, status);
    }
    auto cycle = patterns->getDefaultHourCycle(status);
    std::unique_ptr<Calendar> calendar(Calendar::createInstance(loc, status));
    check(status);
    if (!calendar) throw U_MEMORY_ALLOCATION_ERROR;
    Record result(call.ctx);
    result.set("pattern", call.string(pattern));
    result.set("hourCycle", JS_NewInt32(call.ctx, cycle));
    result.set("calendar", call.string(calendar->getType()));
    return result.take();
}

JSValue date_format(Call call, const Locale &loc) {
    UErrorCode status = U_ZERO_ERROR;
    SimpleDateFormat formatter(call.unicode(2), loc, status);
    check(status);
    formatter.adoptTimeZone(TimeZone::createTimeZone(call.unicode(3)));
    FieldPositionIterator it;
    UnicodeString formatted;
    formatter.format(call.decimal(4), formatted, &it, status);
    check(status);
    Fields fields(call.ctx);
    FieldPosition pos;
    while (it.next(pos)) fields.add(pos.getBeginIndex(), pos.getEndIndex(), pos.getField());
    return fields.result(call, formatted);
}

JSValue collate(Call call, const Locale &loc) {
    UErrorCode status = U_ZERO_ERROR;
    std::unique_ptr<Collator> c(Collator::createInstance(loc, status));
    check(status);
    if (!c) throw U_MEMORY_ALLOCATION_ERROR;
    const int strength = call.integer(4);
    c->setStrength(strength < 2 ? Collator::PRIMARY : strength == 2 ? Collator::SECONDARY : Collator::TERTIARY);
    c->setAttribute(UCOL_CASE_LEVEL, strength == 1 ? UCOL_ON : UCOL_OFF, status);
    c->setAttribute(UCOL_NUMERIC_COLLATION, call.integer(5) ? UCOL_ON : UCOL_OFF, status);
    c->setAttribute(UCOL_ALTERNATE_HANDLING, call.integer(6) ? UCOL_SHIFTED : UCOL_NON_IGNORABLE, status);
    c->setAttribute(UCOL_NORMALIZATION_MODE, UCOL_ON, status);
    auto first = call.integer(7);
    if (first) c->setAttribute(UCOL_CASE_FIRST, first == 1 ? UCOL_UPPER_FIRST : UCOL_LOWER_FIRST, status);
    const auto order = c->compare(call.unicode(2), call.unicode(3), status);
    check(status);
    return JS_NewInt32(call.ctx, order);
}

JSValue segments(Call call, const Locale &loc) {
    UErrorCode status = U_ZERO_ERROR;
    auto text = call.unicode(2);
    const int mode = call.integer(3);
    std::unique_ptr<BreakIterator> it(
        mode == 2 ? BreakIterator::createSentenceInstance(loc, status) :
        mode == 1 ? BreakIterator::createWordInstance(loc, status) :
                    BreakIterator::createCharacterInstance(loc, status));
    check(status);
    if (!it) throw U_MEMORY_ALLOCATION_ERROR;
    it->setText(text);
    Record out(call.ctx, true);
    uint32_t i = 0;
    it->first();
    for (auto end = it->next(); end != BreakIterator::DONE; end = it->next()) {
        out.put(i++, JS_NewInt32(call.ctx, end));
        out.put(i++, JS_NewBool(call.ctx, it->getRuleStatus() >= UBRK_WORD_NUMBER));
    }
    return out.take();
}

JSValue format_list(Call call, const Locale &loc) {
    UErrorCode status = U_ZERO_ERROR;
    std::unique_ptr<ListFormatter> formatter(ListFormatter::createInstance(
        loc, static_cast<UListFormatterType>(call.integer(2)),
        static_cast<UListFormatterWidth>(call.integer(3)), status));
    check(status);
    if (!formatter) throw U_MEMORY_ALLOCATION_ERROR;
    std::vector<UnicodeString> contents;
    for (int i = 4; i < call.argc; i++) contents.push_back(call.unicode(i));
    auto list = formatter->formatStringsToValue(contents.data(), static_cast<int32_t>(contents.size()), status);
    check(status);
    return Fields(call.ctx).format(call, list, UFIELD_CATEGORY_LIST, status);
}

JSValue relative(Call call, const Locale &loc) {
    UErrorCode status = U_ZERO_ERROR;
    RelativeDateTimeFormatter formatter(loc, nullptr, static_cast<UDateRelativeDateTimeFormatterStyle>(call.integer(2)),
                                        UDISPCTX_CAPITALIZATION_NONE, status);
    check(status);
    const auto unit = static_cast<URelativeDateTimeUnit>(call.integer(3));
    auto value = call.integer(4)
        ? formatter.formatToValue(call.decimal(5), unit, status)
        : formatter.formatNumericToValue(call.decimal(5), unit, status);
    check(status);
    return Fields(call.ctx).format(call, value, UFIELD_CATEGORY_NUMBER, status);
}

// A process-wide timezone is shared by the worker isolates. Publish immutable
// snapshots so a worker can finish using the previous zone during a change.
// Avoid mutating libc's environ or changing an embedder's ICU default.
struct LocalZone {
    std::unique_ptr<TimeZone> rules;
    bool invalid;
    LocalZone(TimeZone *zone, bool named) : rules(zone),
        invalid(zone && named && *zone == TimeZone::getUnknown()) {}
};

std::shared_ptr<const LocalZone> local_zone;
std::shared_ptr<const LocalZone> initial_zone() {
    static const auto initial = std::make_shared<const LocalZone>(TimeZone::createDefault(), false);
    return initial;
}
std::shared_ptr<const LocalZone> current_zone() {
    auto zone = std::atomic_load(&local_zone);
    return zone ? zone : initial_zone();
}

JSValue set_timezone(Call call) {
    std::shared_ptr<const LocalZone> zone;
    if (!JS_IsUndefined(call.arg(1))) {
        const auto id = call.unicode(1);
        zone = std::make_shared<const LocalZone>(TimeZone::createTimeZone(id),
            !id.isEmpty() && id != "Etc/Unknown");
        if (!zone->rules) throw U_MEMORY_ALLOCATION_ERROR;
    }
    std::atomic_store(&local_zone, zone);
    return JS_UNDEFINED;
}

int date_offset(int64_t ms, int local) noexcept {
    if (ms < -8640000086400000LL || ms > 8640000086400000LL) return 0;
    try {
        auto zone = current_zone();
        if (!zone->rules) return 0;
        UErrorCode status = U_ZERO_ERROR;
        int32_t base = 0, daylight = 0;
        const auto *rules = dynamic_cast<const BasicTimeZone *>(zone->rules.get());
        if (local && rules) {
            // Choose the pre-transition offset for both skipped and repeated
            // wall times. This advances through a gap and selects the first
            // occurrence of an overlap.
            rules->getOffsetFromLocal(ms, UCAL_TZ_LOCAL_FORMER, UCAL_TZ_LOCAL_FORMER,
                                      base, daylight, status);
        } else {
            zone->rules->getOffset(ms, local != 0, base, daylight, status);
        }
        return U_FAILURE(status) ? 0 : base + daylight;
    } catch (...) {
        return 0;
    }
}

JSValue date_label(JSContext *ctx, int64_t ms, const char *text, size_t length) noexcept {
    try {
        auto zone = current_zone();
        if (zone->rules) {
            UErrorCode status = U_ZERO_ERROR;
            int32_t base = 0, daylight = 0;
            zone->rules->getOffset(ms, false, base, daylight, status);
            if (U_SUCCESS(status)) {
                UnicodeString label;
                if (*zone->rules == TimeZone::getUnknown())
                    label = "GMT+00:00";
                else
                    zone->rules->getDisplayName(daylight != 0, TimeZone::LONG, Locale::getEnglish(), label);
                if (!label.isEmpty()) {
                    std::string out(text, length);
                    out += " (";
                    label.toUTF8String(out);
                    out += ')';
                    return JS_NewStringLen(ctx, out.data(), out.size());
                }
            }
        }
        return JS_NewStringLen(ctx, text, length);
    } catch (...) {
        return JS_ThrowOutOfMemory(ctx);
    }
}

JSValue timezone(Call call) {
    UErrorCode status = U_ZERO_ERROR;
    UnicodeString input;
    if (JS_IsUndefined(call.arg(2))) {
        const auto zone = current_zone();
        if (!zone->rules) throw U_MEMORY_ALLOCATION_ERROR;
        if (zone->invalid) return JS_UNDEFINED;
        zone->rules->getID(input);
        if (input == "Etc/Unknown") return call.string("Etc/Unknown");
    } else {
        input = call.unicode(2);
    }
    auto lower = UnicodeString(input).toLower(Locale::getRoot());
    if (lower == "utc" || lower == "gmt" || lower == "etc/gmt" || lower == "etc/utc")
        return call.string("UTC");
    UnicodeString canonical;
    UBool system = false;
    TimeZone::getCanonicalID(input, canonical, system, status);
    if (U_FAILURE(status) || !system) {
        status = U_ZERO_ERROR;
        std::unique_ptr<StringEnumeration> zones(TimeZone::createEnumeration(status));
        check(status);
        if (!zones) throw U_MEMORY_ALLOCATION_ERROR;
        while (auto current = zones->snext(status)) {
            if (UnicodeString(*current).toLower(Locale::getRoot()) == lower) {
                TimeZone::getCanonicalID(*current, canonical, system, status);
                break;
            }
        }
    }
    check(status);
    if (!system) throw U_ILLEGAL_ARGUMENT_ERROR;
    if (canonical == "Etc/UTC" || canonical == "Etc/GMT") return call.string("UTC");
    return call.string(canonical);
}

// Keep the requested IANA alias in the public Temporal identifier. ICU's
// canonical alias remains useful for Intl and zone-equivalence comparisons.
JSValue temporal_zone(Call call) {
    auto ctx = call.ctx;
    UErrorCode status = U_ZERO_ERROR;
    const auto operation = call.text(1);
    UnicodeString id = call.unicode(2);
    if (operation == "id") {
        if (id.isEmpty() || id == "Etc/Unknown") throw U_ILLEGAL_ARGUMENT_ERROR;
        UnicodeString canonical;
        UBool system = false;
        TimeZone::getCanonicalID(id, canonical, system, status);
        if (U_SUCCESS(status) && system) return call.string(id);
        status = U_ZERO_ERROR;
        auto lower = UnicodeString(id).toLower(Locale::getRoot());
        std::unique_ptr<StringEnumeration> names(TimeZone::createEnumeration(status));
        check(status);
        if (!names) throw U_MEMORY_ALLOCATION_ERROR;
        while (auto entry = names->snext(status)) {
            if (UnicodeString(*entry).toLower(Locale::getRoot()) == lower)
                return call.string(*entry);
        }
        check(status);
        throw U_ILLEGAL_ARGUMENT_ERROR;
    }
    const double time = call.decimal(3);
    if (!std::isfinite(time)) throw U_ILLEGAL_ARGUMENT_ERROR;
    std::unique_ptr<TimeZone> zone(TimeZone::createTimeZone(id));
    if (!zone) throw U_MEMORY_ALLOCATION_ERROR;
    if (*zone == TimeZone::getUnknown()) throw U_ILLEGAL_ARGUMENT_ERROR;
    int32_t base = 0, daylight = 0;
    if (operation == "offset") {
        zone->getOffset(time, false, base, daylight, status);
    } else {
        auto* rules = dynamic_cast<BasicTimeZone*>(zone.get());
        if (!rules) throw U_UNSUPPORTED_ERROR;
        if (operation == "next" || operation == "previous") {
            TimeZoneTransition change;
            const bool inclusive = JS_ToBool(ctx, call.arg(4)) > 0;
            const bool found = operation == "next"
                ? rules->getNextTransition(time, inclusive, change)
                : rules->getPreviousTransition(time, inclusive, change);
            return found ? JS_NewFloat64(ctx, change.getTime()) : JS_NULL;
        }
        if (operation != "former" && operation != "latter") throw U_ILLEGAL_ARGUMENT_ERROR;
        const auto side = operation == "former" ? UCAL_TZ_LOCAL_FORMER : UCAL_TZ_LOCAL_LATTER;
        rules->getOffsetFromLocal(time, side, side, base, daylight, status);
    }
    check(status);
    return JS_NewInt32(ctx, base + daylight);
}

JSValue dispatch(Call call) {
    auto ctx = call.ctx;
    const std::string op = call.text(0);
    if (op == "columnWidth") {
        const UChar32 c = call.integer(1);
        const int width = u_getIntPropertyValue(c, UCHAR_EAST_ASIAN_WIDTH);
        if (width == U_EA_WIDE || width == U_EA_FULLWIDTH ||
            u_hasBinaryProperty(c, UCHAR_EMOJI_PRESENTATION)) {
            return JS_NewInt32(ctx, 2);
        }
        const int invisible = U_GC_CC_MASK | U_GC_CF_MASK | U_GC_MN_MASK | U_GC_ME_MASK;
        const bool hidden = (U_GET_GC_MASK(c) & invisible) ||
                            u_hasBinaryProperty(c, UCHAR_EMOJI_MODIFIER);
        return JS_NewInt32(ctx, hidden && c != 0xad ? 0 : 1);
    }
    if (op == "zone") return timezone(call);
    if (op == "setZone") return set_timezone(call);
    if (op == "temporal") return temporal_zone(call);
    if (op == "default") {
        UErrorCode status = U_ZERO_ERROR;
        auto name = Locale::getDefault().toLanguageTag<std::string>(status);
        check(status);
        return call.string(name);
    }
    Locale loc = call.locale();
    if (op == "locale") return locale_info(call, loc);
    if (op == "number") return number_format(call, loc, false);
    if (op == "plural") return number_format(call, loc, true);
    if (op == "datePattern") return date_pattern(call, loc);
    if (op == "date") return date_format(call, loc);
    if (op == "compare") return collate(call, loc);
    if (op == "segments") return segments(call, loc);
    if (op == "list") return format_list(call, loc);
    if (op == "relative") return relative(call, loc);
    if (op == "upper") return call.string(call.unicode(2).toUpper(loc));
    if (op == "lower") return call.string(call.unicode(2).toLower(loc));
    UErrorCode status = U_ZERO_ERROR;
    if (op == "currencyDigits") {
        auto currency = call.unicode(2);
        int digits = ucurr_getDefaultFractionDigits(currency.getTerminatedBuffer(), &status);
        check(status);
        return JS_NewInt32(ctx, digits);
    }
    if (op == "digits") {
        std::unique_ptr<NumberingSystem> system(NumberingSystem::createInstance(loc, status));
        check(status);
        if (!system) throw U_MEMORY_ALLOCATION_ERROR;
        return call.string(system->getName());
    }
    throw U_UNSUPPORTED_ERROR;
}

JSValue intl(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    try {
        return dispatch({ctx, argc, argv});
    } catch (const JsPending &) {
        return JS_EXCEPTION;
    } catch (UErrorCode e) {
        if (e == U_MEMORY_ALLOCATION_ERROR) return JS_ThrowOutOfMemory(ctx);
        return JS_ThrowRangeError(ctx, "Invalid Intl argument (%s)", u_errorName(e));
    } catch (const std::bad_alloc &) {
        return JS_ThrowOutOfMemory(ctx);
    } catch (...) {
        return JS_ThrowInternalError(ctx, "ICU operation failed");
    }
}
} // namespace

extern "C" int nm_install_intl(JSContext *ctx, JSValueConst host) {
    nm_qjs_date_hooks(ctx, date_offset, date_label);
    UVersionInfo version;
    char value[U_MAX_VERSION_STRING_LENGTH];
    u_getVersion(version);
    u_versionToString(version, value);
    if (JS_SetPropertyStr(ctx, host, "icuVersion", JS_NewString(ctx, value)) < 0) return -1;
    return nm_bind(ctx, host, "intl", intl, 1);
}
