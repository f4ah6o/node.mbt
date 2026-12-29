"""Attach Node-style offsets to JSON diagnostics at the point of failure."""


def adapt_json(adapt):
    signature = "static int json_parse_string(JSParseState *s, const uint8_t **pp, int sep)\n{"
    # JSON input is UTF-8 here, but positions in the JS string count UTF-16
    # code units. Only CR and LF start new lines in JSON (CRLF counts once).
    adapt(signature, r"""static int nm_json_error(JSParseState *s, const uint8_t *at, const char *message)
{
    const uint8_t *p;
    size_t offset = 0, start = 0, line = 1;
    for (p = s->buf_start; p < at; p++) {
        if ((*p & 0xc0) == 0x80)
            continue;
        offset += *p >= 0xf0 ? 2 : 1;
        if (*p == '\r' || *p == '\n') {
            if (*p != '\n' || p == s->buf_start || p[-1] != '\r')
                line++;
            start = offset;
        }
    }
    return js_parse_error_pos(s, at, "%s at position %zu (line %zu column %zu)",
                              message, offset, line, offset - start + 1);
}

""" + signature)
    for message in ("Bad Unicode escape", "Bad escaped character",
                    "Bad control character in string literal"):
        adapt(f'js_parse_error_pos(s, p - 1, "{message}");',
              f'nm_json_error(s, p - 1, "{message} in JSON");')
    # A trailing backslash is an incomplete escape, not a missing quote.
    adapt(''' end_of_input:
    js_parse_error(s, "Unexpected end of JSON input");
 fail:
    string_buffer_free(b);''',
          ''' end_of_input:
    if (p > s->buf_end)
        js_parse_error(s, "Unexpected end of JSON input");
    else
        nm_json_error(s, p, "Unterminated string in JSON");
 fail:
    string_buffer_free(b);''')
