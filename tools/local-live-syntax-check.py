from __future__ import annotations

import time
import unittest
from unittest.mock import patch

from rich.text import Span, Text

from local_live import MAX_FIELD_CHARS, sanitize
from local_live_syntax import cached_reply_text, code_regions, reply_text
from vera_syntax import highlight_vera, scan_vera, syntax_bold, syntax_color


class SyntaxTests(unittest.TestCase):
    def colored(self, source: str, kind: str) -> list[str]:
        text = reply_text(source, kind)
        self.assertEqual(text.plain, source)
        return [source[span.start:span.end] for span in text.spans]

    def style_at(self, text: Text, at: int) -> str:
        return next(str(span.style) for span in text.spans if span.start <= at < span.end)

    def lexical_spans(self, source: str, kind: str, dark: bool = True) -> list[Span]:
        spans: list[Span] = []
        for start, end in code_regions(source, kind):
            for span in scan_vera(source[start:end]):
                if span.role not in ("plain", "identifier"):
                    style = ("bold " if syntax_bold(span.role) else "") + syntax_color(span.role, dark=dark)
                    spans.append(Span(start + span.start, start + span.end, style))
        return spans

    def assert_role(self, text: Text, word: str, role: str, dark: bool = True) -> None:
        style = ("bold " if syntax_bold(role) else "") + syntax_color(role, dark=dark)
        self.assertEqual(self.style_at(text, text.plain.index(word)), style)

    def test_raw_program_rewrite_and_edit_fallback(self) -> None:
        for source in (
            'import * as ui from "std/ui"\nfunction view() { return ui.Text("Hi"); }',
            '@jsonable\nclass State { count: number; }',
            'class State { count: number; }',
            'function view() { return true; }',
            'async function load() { return 42; }',
            '// heading\n\nfunction view() { return null; }',
        ):
            for kind in ("program rewrite", "program edit", "program", "assembled source"):
                with self.subTest(source=source, kind=kind):
                    self.assertTrue(self.colored(source, kind))
        self.assertTrue(self.colored('let rows = [];', "section"))
        self.assertFalse(self.colored('let us make a screen', "section"))

    def test_assembled_source_matches_program_in_both_themes_and_stream_cache(self) -> None:
        raw = ('\x1b[31mimport * as ui from "std/ui"\x1b[0m\n'
               '@jsonable\nclass State { count: number; }\n'
               'function view(state: State): string {\n\treturn ui.Text("世界 é 𐐀");\n}\n')
        source = sanitize(raw).expandtabs(4)
        for dark in (False, True):
            with self.subTest(dark=dark):
                text = reply_text(source, "assembled source", dark)
                self.assertEqual(text.plain, source)
                self.assertEqual(text.spans, reply_text(source, "program", dark).spans)
                self.assertEqual(code_regions(source, "assembled source"), [(0, len(source))])
                self.assert_role(text, "ui", "namespace", dark)
                self.assert_role(text, "State", "type", dark)
                self.assert_role(text, "view", "function", dark)
                self.assert_role(text, "世界", "string", dark)
                cached = cached_reply_text(text, source + 'function next() { return true; }')
                self.assertEqual(cached.plain, source + 'function next() { return true; }')
                self.assertTrue(cached.spans)
                self.assertTrue(all(span in self.lexical_spans(cached.plain, "program", dark) for span in cached.spans))
        for kind in ("Assembled source", "assembled-source", "final source"):
            self.assertFalse(reply_text(source, kind).spans)
        self.assertFalse(reply_text('{"code":"function view() {}"}', "assembled source").spans)

    def test_partial_string_stream(self) -> None:
        source = 'function view() { return ui.Text("世界\\\"\n<view>\n```vera\nhello'
        for end in range(source.index('"') + 1, len(source) + 1):
            partial = source[:end]
            text = reply_text(partial, "program rewrite")
            self.assertEqual(text.plain, partial)
            self.assertEqual(self.style_at(text, len(partial) - 1), syntax_color("string", dark=True))
        complete = source + '"); }'
        self.assertEqual(code_regions(complete, "program rewrite"), [(0, len(complete))])
        self.assertEqual(self.style_at(reply_text(complete, "program rewrite"), len(complete) - 1), syntax_color("punctuation", dark=True))

    def test_tagged_section(self) -> None:
        source = (
            '<classes>\n@jsonable\nclass C_Row { n: number; }\n</classes>\n'
            '<fields>\nc_count: number = 0;\n</fields>\n'
            '<functions>\nfunction c_add() { return true; }\n</functions>\n'
            '<view>\nlet rows = [];\nsections.push(ui.Section("Rows", rows));\n</view>\n'
            '<cannot need="camera">Not available.</cannot>'
        )
        ranges = code_regions(source, "section")
        self.assertEqual(len(ranges), 4)
        for start, end in ranges:
            self.assertNotIn("<", source[start:end])
        colored = "".join(self.colored(source, "section"))
        self.assertIn("@jsonable", colored)
        self.assertIn("0", colored)
        self.assertNotIn("cannot", colored)
        for source in (' <view>\nlet rows = [];\n</view>', '<view>let rows = [];</view>'):
            self.assertFalse(self.colored(source, "section"))

    def test_tags_inside_multiline_strings(self) -> None:
        source = '<view>\nlet message = "hello\n</view>\n<functions>\n```\nworld";\n</view>\nplain'
        regions = code_regions(source, "section")
        self.assertEqual(len(regions), 1)
        self.assertIn('</view>\n<functions>', source[slice(*regions[0])])
        self.assertNotIn("plain", source[slice(*regions[0])])
        source = '<view>\nlet message = "first\u2028</view>\u2028last";\n</view>'
        self.assertEqual(len(code_regions(source, "section")), 1)
        self.assertIn('"first\u2028</view>\u2028last"', self.colored(source, "section"))
        source = '```vera\nfunction view() { return "hello\n```\nworld"; }\n```\nplain'
        self.assertIn('"hello\n```\nworld"', self.colored(source, "chat"))

    def test_search_replace_and_partial_patch(self) -> None:
        source = (
            'Repair:\n<<<<<<< SEARCH\n<view>\nlet n = 1;\n</view>\n=======\n'
            '<view>\nlet n = 2;\n</view>\n>>>>>>> REPLACE\n'
            '<<<<<<< SEARCH\nreturn false;\n=======\nreturn true;\n>>>>>>> REPLACE\nDone'
        )
        for kind in ("program edit", "program rewrite", "program", "section"):
            colored = self.colored(source, kind)
            self.assertIn("1", colored)
            self.assertIn("2", colored)
            self.assertIn("true", colored)
            self.assertNotIn("<", colored)
            self.assertNotIn("=======", colored)
            self.assertFalse(any("REPLACE" in token or "SEARCH" in token for token in colored))
            self.assertIn('"unterminated', self.colored('<<<<<<< SEARCH\nlet text = "unterminated', kind))
        self.assertFalse(self.colored(source, "chat"))

    def test_patch_markers_inside_strings(self) -> None:
        source = '<<<<<<< SEARCH\nlet text = "start\n=======\n>>>>>>> REPLACE\nend";\n=======\nreturn 1;\n>>>>>>> REPLACE'
        colored = self.colored(source, "program rewrite")
        self.assertIn('"start\n=======\n>>>>>>> REPLACE\nend"', colored)
        self.assertIn("1", colored)

    def test_comparison_lines_are_not_xml(self) -> None:
        body = 'function view() {\n  return count\n    < limit && true;\n}\nfunction next() {\nreturn count\n<limit && total>0;\nreturn false;\n}\n'
        for kind, source in (
            ("program rewrite", body),
            ("program edit", '<<<<<<< SEARCH\n' + body + '=======\n' + body + '>>>>>>> REPLACE'),
            ("section", '<functions>\n' + body + '</functions>'),
            ("chat", '```vera\n' + body + '```'),
        ):
            with self.subTest(kind=kind):
                colored = self.colored(source, kind)
                self.assertIn("<", colored)
                self.assertIn("true", colored)
                self.assertIn(">", colored)
                self.assertIn("false", colored)
                self.assertIn("0", colored)
        source = body + '<cannot>Unavailable.</cannot>'
        self.assertNotIn("Unavailable", "".join(self.colored(source, "program rewrite")))

    def test_plain_contracts_and_prose(self) -> None:
        sources = (
            'function words are not a declaration',
            'class names should be simple',
            'import data from the phone',
            'Here is a program:\nfunction view() { return 1; }',
            '{"code": "function view() { return 1; }", "ok": true}',
            '{\n  "code": "import * as ui from \\"std/ui\\"\\nfunction view() {}"\n}',
            'Plan:\n<view>\nlet count = 2;\n</view>',
            '`function view() {}` and ```vera inline```',
            '```json\n{"code": "function view() {}"}\n```',
            '```text\n```vera\nfunction view() { return 1; }\n```\n```',
        )
        for kind in ("chat", "plan", "catalogue holes", "UI needs", "program rewrite", "program edit", "widget"):
            for source in sources:
                with self.subTest(kind=kind, source=source):
                    self.assertFalse(self.colored(source, kind))
        for kind in ("chat", "plan", "catalogue holes", "UI needs"):
            self.assertFalse(self.colored('function view() { return 1; }', kind))

    def test_explicit_vera_fences_and_widget_labels(self) -> None:
        for kind in ("chat", "plan", "catalogue holes", "UI needs", "section", "program rewrite", "program edit", "widget"):
            source = 'Explanation\n```vera\nfunction view() { return 1; }\n```\nMore prose'
            colored = self.colored(source, kind)
            self.assertIn("function", colored)
            self.assertNotIn("```", colored)
        for label in ("", "vera", "json", "text", "python", "typescript", "code"):
            for body in ('function widget() { return 1; }', '{"code":"function widget() {}"}'):
                source = f'```{label}\n{body}\n```'
                with self.subTest(label=label, body=body):
                    if label in ("", "vera"):
                        self.assertTrue(self.colored(source, "widget"))
                    else:
                        self.assertFalse(self.colored(source, "widget"))
                    if label != "vera":
                        self.assertFalse(self.colored(source, "program rewrite"))
        self.assertIn("function", self.colored('function widget() { return 1; }', "widget"))
        self.assertFalse(self.colored('prefix ```vera\nfunction view() {}\n```', "chat"))
        self.assertTrue(self.colored('```vera\nfunction view() { return "partial', "chat"))

    def test_wrappers_remain_plain(self) -> None:
        reasoning = '<think>\n```vera\nfunction guess() { return 1; }\n```\n<view>\nreturn false;\n</view>\n'
        for kind in ("program rewrite", "section", "widget", "chat", "plan"):
            self.assertFalse(self.colored(reasoning, kind))
            self.assertFalse(self.colored('<tool_call>{"code":"function x() {}"}</tool_call>', kind))
            self.assertFalse(self.colored('<think>function guess() {}<tool_call>```vera\nreturn 1;\n```</tool_call></think>', kind))
        source = reasoning + '</think>\nfunction view() { return 2; }'
        colored = self.colored(source, "program rewrite")
        self.assertEqual(colored.count("function"), 1)
        self.assertIn("2", colored)
        self.assertNotIn("1", colored)
        for source in (
            '<think>reason</think>function view() { return 2; }',
            '<think>reason</think><tool_call>{"code":"return 1;"}</tool_call>function view() { return 2; }',
        ):
            colored = self.colored(source, "program rewrite")
            self.assertIn("function", colored)
            self.assertNotIn("1", colored)
        self.assertFalse(self.colored('<think>reason</think><think>function guess() {}', "program rewrite"))
        source = '<tool_call>\n{"code":"<view> return 1; </view>"}\n</tool_call>\n```vera\nreturn 3;\n```'
        self.assertEqual(self.colored(source, "chat"), ["return", "3", ";"])

    def test_unicode_tabs_escapes_and_search_overlay(self) -> None:
        raw = '\x1b[31mfunction view() {\n\treturn "世界 𐐀 é\\t";\x1b[0m\n}\x1b]0;title\x07'
        clean = sanitize(raw).expandtabs(4)
        text = reply_text(clean, "program rewrite")
        self.assertEqual(text.plain, clean)
        self.assertIn('    return "世界 𐐀 é\\t";', text.plain)
        self.assertEqual(self.style_at(text, clean.index("世界")), syntax_color("string", dark=True))
        text.highlight_words(["return"], style="bold black on #e5be73")
        overlay = text.spans[-1]
        self.assertEqual(clean[overlay.start:overlay.end], "return")
        self.assertEqual(str(overlay.style), "bold black on #e5be73")
        self.assertEqual(text.plain, clean)
        self.assertFalse(reply_text(clean, "chat").spans)

    def test_contextual_roles_are_visible_in_reply(self) -> None:
        source = ('import * as ui from "std/ui"\n'
                  '@jsonable class State { count: number; }\n'
                  'function view(state: State): string {\n'
                  'let label = ui.Text("Count");\n'
                  'state.count = 2;\n'
                  'return label;\n}\n')
        text = reply_text(source, "program rewrite")
        expected = (("ui", "namespace"), ("State", "type"), ("number", "type"),
                    ("view", "function"), ("Text", "method"), ("count =", "property"))
        for word, role in expected:
            with self.subTest(word=word):
                style = self.style_at(text, source.index(word))
                self.assertIn(syntax_color(role, dark=True), style)
                if role in ("namespace", "type", "function"):
                    self.assertIn("bold", style)
        self.assertEqual(text.plain, source)
        self.assertFalse(any(source[s.start:s.end] == "label" for s in text.spans))

    def test_reply_context_matches_shared_highlighter(self) -> None:
        source = (
            'import * as kit from "std/ui"\n@jsonable\nclass Row { value: number; }\n'
            '// comment 世界\nfunction render(row: Row): string {\n'
            'let item = new Row();\nkit.return();\nitem.true = false;\n'
            'item.value = 42 + 2;\nreturn kit.Text("hello");\n}\n'
        )
        roles = highlight_vera(source)
        self.assertEqual({span.role for span in roles},
                         {"plain", "identifier", "keyword", "literal", "string", "number",
                          "comment", "annotation", "operator", "punctuation", "function",
                          "type", "namespace", "method", "property"})
        for kind, prefix, suffix in (("program rewrite", "", ""),
                                     ("section", "<functions>\n", "</functions>\n"),
                                     ("chat", "Explanation\n```vera\n", "```\nMore prose"),
                                     ("widget", "```\n", "```"),
                                     ("program edit", "<<<<<<< SEARCH\n", "=======\n>>>>>>> REPLACE")):
            reply = prefix + source + suffix
            baseline = reply_text(reply, kind)
            for dark in (False, True):
                with self.subTest(kind=kind, dark=dark):
                    text = reply_text(reply, kind, dark)
                    expected = [Span(len(prefix) + span.start, len(prefix) + span.end,
                                     ("bold " if syntax_bold(span.role) else "") + syntax_color(span.role, dark=dark))
                                for span in roles if span.role not in ("plain", "identifier")]
                    self.assertEqual(text.spans, expected)
                    self.assertEqual(text.plain, reply)
                    self.assertEqual([(span.start, span.end) for span in text.spans],
                                     [(span.start, span.end) for span in baseline.spans])
                    if dark:
                        self.assertEqual(text.spans, baseline.spans)
                    else:
                        self.assertNotEqual(text.spans, baseline.spans)
                    self.assertFalse(reply_text('Plain prose and `inline code`', kind, dark).spans)

    def test_tagged_sections_share_symbols_in_both_directions(self) -> None:
        declarations = 'import * as kit from "std/ui"\nclass Row { value: number; }\n'
        uses = 'function render(row: Row): Row { return kit.Text(row.value); }\n'
        for parts in ((('classes', declarations), ('functions', uses)),
                      (('functions', uses), ('classes', declarations))):
            source = ''.join(f'<{tag}>\n{body}</{tag}>\n' for tag, body in parts)
            source += '<view>\nlet row: Row = new Row();\nkit.Text(row.value);\n</view>\n'
            text = reply_text(source, "section")
            for word, role in (("Row):", "type"), ("Row =", "type"), ("Row();", "type"),
                               ("kit.Text", "namespace"), ("Text", "method"),
                               ("value);", "property")):
                self.assert_role(text, word, role)
            for span in text.spans:
                self.assertTrue(any(start <= span.start < span.end <= end
                                    for start, end in code_regions(source, "section")))
            self.assertEqual(text.plain, source)

    def test_only_tagged_code_contributes_shared_symbols(self) -> None:
        source = (
            '<think>\n<classes>\nclass Hidden {}\nimport * as secret from "x"\n</classes>\n</think>\n'
            'class Prose {}\nimport * as prose from "x"\n'
            '```vera\nclass Fenced {}\nimport * as fenced from "x"\n```\n'
            '<<<<<<< SEARCH\nclass Patched {}\nimport * as patched from "x"\n=======\nreturn 0;\n>>>>>>> REPLACE\n'
            '<cannot>class Unavailable {}\nimport * as missing from "x"\n</cannot>\n'
            '<functions>\nfunction render() {\n'
            'return Hidden + Prose + Fenced + Patched + Unavailable + secret + prose + fenced + patched + missing;\n'
            '}\n</functions>\n'
            '<classes>\nclass Local {}\nimport * as local from "x"\n</classes>\n'
            '```vera\nreturn Local + local;\n```\n'
        )
        text = reply_text(source, "section")
        for line in ('return Hidden', 'return Local'):
            start = source.index(line) + len('return ')
            end = source.index(';', start)
            self.assertFalse(any(start <= span.start < end and
                                 source[span.start:span.end] not in ('+',)
                                 for span in text.spans))
        self.assertFalse(any('think' in source[span.start:span.end] or
                             'Unavailable' == source[span.start:span.end]
                             for span in text.spans))

    def test_tagged_boundaries_do_not_form_calls_or_declarations(self) -> None:
        source = (
            '<classes>\nclass\n</classes>\n'
            '<functions>\nGhost;\nimport * as\n</functions>\n'
            '<fields>\nphantom;\n</fields>\n'
            '<view>\nreturn Ghost + phantom;\nobject.member\n</view>\n'
            '<functions>\n();\n</functions>\n'
        )
        text = reply_text(source, "section")
        self.assert_role(text, 'member', 'property')
        self.assertFalse(any(source[span.start:span.end] in ('Ghost', 'phantom') for span in text.spans))

    def test_tagged_strings_and_comments_do_not_declare_symbols(self) -> None:
        source = (
            '<classes>\n// class Fake {} import * as ghost from "x"\n'
            'let text = "class Imaginary {}\\\"\nimport * as hidden from x";\n'
            'class Real {}\n</classes>\n'
            '<functions>\nfunction render() { return Fake + ghost + Imaginary + hidden + Real; }\n</functions>\n'
        )
        text = reply_text(source, "section")
        self.assert_role(text, 'Real;', 'type')
        start = source.index('return ')
        end = source.index('Real;', start)
        self.assertFalse(any(start + len('return ') <= span.start < end and
                             source[span.start:span.end] != '+' for span in text.spans))
        self.assert_role(text, '"class Imaginary', 'string')
        self.assert_role(text, '// class', 'comment')

    def test_tagged_lexical_boundaries_and_partial_sections(self) -> None:
        source = (
            '<classes>\nclass Row {} // " class Fake {}\n</classes>\n'
            '<functions>\nfunction render() { return Row; }\n</functions>\n'
            '<view>\nlet label = "partial\\'
        )
        text = reply_text(source, "section")
        self.assert_role(text, 'Row;', 'type')
        self.assert_role(text, 'function render', 'keyword')
        self.assert_role(text, '// "', 'comment')
        self.assert_role(text, '"partial', 'string')
        self.assertFalse(any(source[span.start:span.end].startswith('<') for span in text.spans))
        complete = source + '\\";\n</view>\n'
        self.assertEqual(reply_text(complete, "section").plain, complete)

    def test_bounded_input_preserves_visible_tail(self) -> None:
        source = 'function view() { return "' + 'x' * (MAX_FIELD_CHARS + 100) + '"; }'
        text = reply_text(source, "program rewrite")
        self.assertEqual(text.plain, source)
        self.assertTrue(all(span.end <= MAX_FIELD_CHARS for span in text.spans))
        self.assertEqual(code_regions(source, "program rewrite"), [(0, MAX_FIELD_CHARS)])

    def test_tagged_symbols_respect_input_limit(self) -> None:
        prefix = '<view>\nreturn Remote;\n</view>\n'
        source = prefix + ' ' * (MAX_FIELD_CHARS - len(prefix))
        source += '\n<classes>\nclass Remote {}\n</classes>\n'
        text = reply_text(source, 'section')
        self.assertEqual(text.plain, source)
        self.assertFalse(any(source[span.start:span.end] == 'Remote' for span in text.spans))
        self.assertTrue(all(span.end <= MAX_FIELD_CHARS for span in text.spans))

    def test_cached_prefix_discards_unstable_tokens_and_lines(self) -> None:
        head = 'function view() { return 1; }\n'
        for tail, append in (
            ('return', 'Value;'),
            ('return 12', '.5;'),
            ('return "partial', ' more";'),
            ('return /', '/ comment'),
            ('return true', 'Value;'),
            ('return ===', '= false;'),
            ('return // comment', ' more'),
            ('return "multiline\n', '</view>\nend";'),
        ):
            with self.subTest(tail=tail):
                snapshot = reply_text(head + tail, "program rewrite")
                latest = head + tail + append
                text = cached_reply_text(snapshot, latest)
                self.assertEqual(text.plain, latest)
                self.assertTrue(text.spans)
                boundary = snapshot.plain.rfind("\n") + 1
                self.assertTrue(all(span.end <= boundary and span.end < len(snapshot.plain) for span in text.spans))
                lexical = self.lexical_spans(latest, "program rewrite")
                self.assertTrue(all(span in lexical for span in text.spans))
                self.assertEqual(cached_reply_text(snapshot, snapshot.plain).spans, snapshot.spans)
                self.assertFalse(cached_reply_text(snapshot, 'replaced').spans)

    def test_cached_prefix_uses_only_lexical_styles_without_rescanning(self) -> None:
        head = 'function view() { return 1 + 2; }\n// retained comment\n@jsonable\n'
        for tail, append, word, role in (
            ('run\n', '();', 'run', 'function'),
            ('object.value\n', '();', 'value', 'method'),
            ('return kit;\n', 'import * as kit from "std/ui"\n', 'kit', 'namespace'),
            ('return Row;\n', 'class Row {}\n', 'Row', 'type'),
            ('object.return\n', '();', 'return\n', 'method'),
            ('object.true\n', '();', 'true\n', 'method'),
        ):
            for dark in (False, True):
                with self.subTest(tail=tail, dark=dark):
                    source = head + tail
                    snapshot = reply_text(source, "program rewrite", dark)
                    latest = source + append
                    lexical = self.lexical_spans(latest, "program rewrite", dark)
                    expected = [span for span in lexical if span.end <= source.rfind('\n') + 1
                                and span.end < len(source)]
                    with patch('local_live_syntax.scan_vera', side_effect=AssertionError('cache rescanned')), \
                         patch('local_live_syntax.highlight_vera', side_effect=AssertionError('cache rehighlighted')):
                        copied = cached_reply_text(snapshot.copy(), source)
                        text = cached_reply_text(copied, latest)
                        again = cached_reply_text(text.copy(), latest + '\n')
                    self.assertEqual(copied.spans, snapshot.spans)
                    self.assertEqual(text.spans, expected)
                    self.assertEqual(again.spans, expected)
                    self.assertEqual(text.plain, latest)
                    self.assertEqual(snapshot.plain, source)
                    self.assert_role(reply_text(latest, "program rewrite", dark), word, role, dark)
                    self.assertIn(Span(source.index('//'), source.index('\n', source.index('//')),
                                       syntax_color('comment', dark=dark)), text.spans)
                    self.assertFalse(any(source[span.start:span.end] == 'value' for span in text.spans))

    def test_cache_metadata_copies_and_unknown_text_falls_back_to_plain(self) -> None:
        source = 'function view() { return 1; }\n// comment\n'
        snapshot = reply_text(source, "program rewrite")
        original = snapshot.spans.copy()
        copied = cached_reply_text(snapshot, source)
        copied.highlight_words(['function'], style='bold black on #e5be73')
        self.assertEqual(snapshot.spans, original)
        expected = [span for span in self.lexical_spans(source + 'return 2;', 'program rewrite')
                    if span.end < len(source)]
        self.assertEqual(cached_reply_text(copied, source + 'return 2;').spans, expected)
        unknown = Text(source, spans=original)
        self.assertEqual(cached_reply_text(unknown, source).spans, original)
        self.assertFalse(cached_reply_text(unknown, source + 'return 2;').spans)
        for latest in ('replaced', source[:-1], ''):
            self.assertFalse(cached_reply_text(snapshot, latest).spans)

    def test_benchmark_bounded_relex(self) -> None:
        line = 'function view(state: AppState) { return ui.Text("Hello 世界"); }\n'
        for size in (100000, MAX_FIELD_CHARS):
            source = (line * (size // len(line) + 1))[:size]
            start = time.perf_counter()
            text = reply_text(source, "program rewrite")
            elapsed = time.perf_counter() - start
            self.assertEqual(text.plain, source)
            self.assertTrue(text.spans)
            self.assertLess(elapsed, 5)
            print(f"syntax relex: {size:,} characters, {len(text.spans):,} styles, {elapsed:.3f} s")


if __name__ == "__main__":
    unittest.main()
