from __future__ import annotations

import hashlib
import json
import random
import re
import runpy
import subprocess
import sys
import unittest
from collections.abc import Callable
from dataclasses import asdict
from pathlib import Path
from typing import TypedDict, cast

from vera_syntax import (
    SYNTAX_DARK,
    SYNTAX_LIGHT,
    SYNTAX_SPEC_SHA256,
    UI_DARK,
    UI_LIGHT,
    SyntaxSpan,
    highlight_vera,
    scan_vera,
    syntax_background,
    syntax_bold,
    syntax_color,
    ui_color,
)

ROOT = Path(__file__).resolve().parents[1]
SPEC_PATH = ROOT / "entry/src/main/resources/rawfile/vera-syntax.json"
FIXTURE_PATH = ROOT / "tools/vera-harness/fixtures/syntax.json"


class Case(TypedDict):
    source: str
    tokens: list[list[str]]


class Fixture(TypedDict):
    cases: list[Case]
    contextual: list[Case]
    context_roles: list[str]
    sources: list[str]


FIXTURE = cast(Fixture, json.loads(FIXTURE_PATH.read_text(encoding="utf-8")))


def corpus() -> list[str]:
    sources = [case["source"] for case in FIXTURE["cases"] + FIXTURE["contextual"]] + FIXTURE["sources"]
    spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
    sources.append(" ".join(spec["keywords"] + spec["literals"]))
    return sources


def luminance(color: str) -> float:
    channels = [int(color[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    linear = [c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in channels]
    return sum(c * weight for c, weight in zip(linear, (0.2126, 0.7152, 0.0722)))


def contrast(first: str, second: str) -> float:
    values = sorted((luminance(first), luminance(second)))
    return (values[1] + 0.05) / (values[0] + 0.05)


class SyntaxTests(unittest.TestCase):
    def check_coverage(self, source: str) -> None:
        pos = 0
        spans = scan_vera(source)
        for span in spans:
            self.assertEqual(span.start, pos)
            self.assertGreater(span.end, span.start)
            self.assertLessEqual(span.end, len(source))
            self.assertIn(span.role, SYNTAX_LIGHT)
            pos = span.end
        self.assertEqual(pos, len(source))
        self.assertEqual("".join(source[s.start:s.end] for s in spans), source)
        highlighted = highlight_vera(source)
        self.assertEqual([(s.start, s.end) for s in highlighted], [(s.start, s.end) for s in spans])
        for lexical, contextual in zip(spans, highlighted):
            self.assertIn(contextual.role, SYNTAX_LIGHT)
            if lexical.role not in ("identifier", "keyword", "literal"):
                self.assertEqual(lexical, contextual)

    def test_exact_tokens(self) -> None:
        for case in FIXTURE["cases"]:
            source = case["source"]
            with self.subTest(source=source):
                self.assertEqual([[source[s.start:s.end], s.role] for s in scan_vera(source)], case["tokens"])
        self.assertEqual(scan_vera(""), [])
        self.assertEqual(scan_vera("abc"), [SyntaxSpan(0, 3, "identifier")])

    def test_contextual_tokens(self) -> None:
        for case in FIXTURE["contextual"]:
            source = case["source"]
            lexical = scan_vera(source)
            highlighted = highlight_vera(source)
            with self.subTest(source=source):
                self.assertEqual([[source[s.start:s.end], s.role] for original, s in zip(lexical, highlighted)
                                  if original.role in FIXTURE["context_roles"]], case["tokens"])
        self.assertEqual(highlight_vera(""), [])

    def test_implicit_namespaces_match_compiler(self) -> None:
        spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
        compiler = (ROOT / "entry/src/main/ets/vera/VeraCompiler.ets").read_text(encoding="utf-8")
        prelude = re.search(r"const PRELUDE_NAMES: string\[\] = \[([^\]]+)\]", compiler)
        self.assertIsNotNone(prelude)
        assert prelude is not None
        self.assertEqual(spec["context"]["sets"]["namespaces"], re.findall(r"'([^']+)'", prelude[1]))

    def test_bold(self) -> None:
        spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
        for role in list(SYNTAX_LIGHT) + ["unknown", ""]:
            self.assertEqual(syntax_bold(role), role in spec["bold"])

    def test_every_prefix(self) -> None:
        for source in corpus():
            for end in range(len(source) + 1):
                self.check_coverage(source[:end])

    def test_random_incomplete_sources(self) -> None:
        rng = random.Random(3418)
        alphabet = "ab_Z019 .@/\"\\'\r\n\t=<>!&|?+-{}😀汉é\u00a0"
        for _ in range(500):
            self.check_coverage("".join(rng.choices(alphabet, k=rng.randrange(100))))

    def test_palette(self) -> None:
        self.assertEqual(SYNTAX_LIGHT.keys(), SYNTAX_DARK.keys())
        self.assertEqual(SYNTAX_LIGHT["plain"], "#1F2328")
        self.assertEqual(SYNTAX_DARK["plain"], "#E6EDF3")
        for dark in (False, True):
            palette = SYNTAX_DARK if dark else SYNTAX_LIGHT
            background = "#0D1117" if dark else "#FFFFFF"
            self.assertEqual(syntax_background(dark), background)
            self.assertEqual(syntax_color("unknown", dark), palette["plain"])
            for role, color in palette.items():
                self.assertEqual(syntax_color(role, dark), color)
                self.assertGreaterEqual(contrast(color, background), 4.5, (role, color, background))
            for role in ("identifier", "punctuation", "property"):
                self.assertEqual(palette[role], palette["plain"])
            self.assertEqual(palette["method"], palette["function"])

    def test_upstream_theme_mapping(self) -> None:
        spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
        source = spec["theme_source"]
        self.assertEqual(source["repository"], "https://github.com/primer/github-vscode-theme")
        self.assertEqual(source["commit"], "cd78e5e4e7bcf132a6f428ae0f32264bb1b729cf")
        self.assertEqual(source["version"], "6.3.5")
        self.assertEqual(source["theme_path"], "src/theme.js")
        self.assertEqual(source["colors_path"], "src/colors.js")
        self.assertEqual(source["primitives_package"], "@primer/primitives")
        self.assertEqual(source["primitives_version"], "7.10.0")
        self.assertEqual(source["primitives_path"], "dist/json/colors/{light,dark}.json")
        self.assertEqual(source["themes"], {"light": "GitHub Light Default", "dark": "GitHub Dark Default"})
        self.assertEqual(source["foreground"], "fg.default")
        self.assertEqual(source["background"], "canvas.default")
        scopes = {
            "plain": "", "keyword": "keyword", "literal": "constant.language",
            "identifier": "variable.other", "string": "string", "number": "constant.numeric",
            "comment": "comment", "annotation": "entity.name.function.decorator",
            "operator": "keyword.operator", "punctuation": "punctuation", "function": "entity.name.function",
            "type": "entity.name.type", "namespace": "meta.module-reference",
            "method": "entity.name.function.member", "property": "variable.other.property",
        }
        tokens = {
            "": ("fg.default", "fg.default", "#1F2328", "#E6EDF3"),
            "variable.other": ("fg.default", "fg.default", "#1F2328", "#E6EDF3"),
            "punctuation": ("fg.default", "fg.default", "#1F2328", "#E6EDF3"),
            "keyword": ("scale.red[5]", "scale.red[3]", "#CF222E", "#FF7B72"),
            "constant": ("scale.blue[6]", "scale.blue[2]", "#0550AE", "#79C0FF"),
            "meta.module-reference": ("scale.blue[6]", "scale.blue[2]", "#0550AE", "#79C0FF"),
            "entity.name": ("scale.orange[6]", "scale.orange[2]", "#953800", "#FFA657"),
            "entity.name.function": ("scale.purple[5]", "scale.purple[2]", "#8250DF", "#D2A8FF"),
            "string": ("scale.blue[8]", "scale.blue[1]", "#0A3069", "#A5D6FF"),
            "comment": ("scale.gray[5]", "scale.gray[3]", "#6E7781", "#8B949E"),
        }
        self.assertEqual(source["roles"].keys(), scopes.keys())
        self.assertEqual(SYNTAX_LIGHT.keys(), scopes.keys())
        for role, scope in scopes.items():
            self.assertEqual(source["roles"][role]["scope"], scope)
            matching = max((token for token in tokens if scope == token or scope.startswith(token + ".")), key=len)
            light, dark, light_color, dark_color = tokens[matching]
            self.assertEqual(source["roles"][role]["light"], light)
            self.assertEqual(source["roles"][role]["dark"], dark)
            self.assertEqual(SYNTAX_LIGHT[role], light_color)
            self.assertEqual(SYNTAX_DARK[role], dark_color)

    def test_upstream_license_notices(self) -> None:
        spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
        expected = [
            ("https://raw.githubusercontent.com/primer/github-vscode-theme/"
             "cd78e5e4e7bcf132a6f428ae0f32264bb1b729cf/LICENSE",
             "e2c871bb6effe9f6ec8d94d6596db33c4bfe4dd94969a6a9a2fb0473ebe6442e"),
            ("https://unpkg.com/@primer/primitives@7.10.0/LICENSE",
             "e63582a78dddebe610b6cb59f0e7f5f761c1bb6a1c9551443beddc64fe525c3a"),
        ]
        notices = spec["theme_source"]["license_notices"]
        self.assertEqual(len(notices), len(expected))
        for notice, (source, digest) in zip(notices, expected):
            with self.subTest(source=source):
                self.assertEqual(notice["source"], source)
                self.assertEqual(notice["license"], "MIT")
                self.assertEqual(hashlib.sha256(notice["text"].encode("utf-8")).hexdigest(), digest)

    def test_ui_palette(self) -> None:
        spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
        expected = {
            "surface": ("#FFFFFF", "#161B22", "editorWidget.background", "canvas.overlay"),
            "border": ("#D0D7DE", "#30363D", "sideBar.border", "border.default"),
            "accent": ("#0969DA", "#2F81F7", "textLink.foreground", "accent.fg"),
            "focus": ("#0969DA", "#1F6FEB", "focusBorder", "accent.emphasis"),
            "muted": ("#656D76", "#7D8590", "descriptionForeground", "fg.muted"),
            "warning": ("#9A6700", "#D29922", "notificationsWarningIcon.foreground", "attention.fg"),
            "error": ("#CF222E", "#F85149", "errorForeground", "danger.fg"),
            "success": ("#1A7F37", "#3FB950", "gitDecoration.addedResourceForeground", "success.fg"),
            "selection": ("#AFB8C133", "#6E768166",
                          "list.activeSelectionBackground / list.inactiveSelectionBackground", "neutral.muted"),
            "search_background": ("#FFF8C5", "#BB800926", "Primer attention.subtle", "attention.subtle"),
            "search_foreground": ("#1F2328", "#E6EDF3", "editor.foreground", "fg.default"),
        }
        self.assertEqual(UI_LIGHT.keys(), expected.keys())
        self.assertEqual(UI_DARK.keys(), expected.keys())
        self.assertEqual(spec["theme_source"]["ui"].keys(), expected.keys())
        for dark, palette in ((False, UI_LIGHT), (True, UI_DARK)):
            mode = "dark" if dark else "light"
            self.assertEqual(palette, spec["ui"][mode])
            for name, (light, night, scope, token) in expected.items():
                self.assertEqual(ui_color(name, dark), night if dark else light)
                self.assertEqual(palette[name], night if dark else light)
                self.assertEqual(spec["theme_source"]["ui"][name]["scope"], scope)
                self.assertEqual(spec["theme_source"]["ui"][name][mode], token)
            with self.assertRaises(KeyError):
                ui_color("unknown", dark)
        self.assertEqual(ui_color("accent"), UI_LIGHT["accent"])

    def test_spec_controls_ui(self) -> None:
        module = runpy.run_path(str(ROOT / "tools/generate-vera-syntax.py"))
        render = cast(Callable[[object, str], dict[Path, str]], module["render"])
        spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
        spec["ui"]["light"]["accent"] = "#123456"
        spec["ui"]["dark"]["selection"] = "#ABCDEF80"
        namespace: dict[str, object] = {"__name__": __name__}
        exec(render(spec, "ui-test")[ROOT / "tools/vera_syntax.py"], namespace)
        color = cast(Callable[[str, bool], str], namespace["ui_color"])
        self.assertEqual(color("accent", False), "#123456")
        self.assertEqual(color("selection", True), "#ABCDEF80")
        del spec["ui"]["dark"]["accent"]
        with self.assertRaises(ValueError):
            render(spec, "invalid-ui")
        spec["ui"]["dark"]["accent"] = "#123456"
        del spec["theme_source"]["ui"]["accent"]
        with self.assertRaises(ValueError):
            render(spec, "invalid-ui-metadata")

    def test_digest_and_nonwriting_check(self) -> None:
        self.assertEqual(SYNTAX_SPEC_SHA256, hashlib.sha256(SPEC_PATH.read_bytes()).hexdigest())
        paths = [ROOT / "tools/vera_syntax.py", ROOT / "entry/src/main/ets/vera/VeraSyntax.ets"]
        before = [(p.read_bytes(), p.stat().st_mtime_ns) for p in paths]
        subprocess.run([sys.executable, str(ROOT / "tools/generate-vera-syntax.py"), "--check"], check=True)
        self.assertEqual(before, [(p.read_bytes(), p.stat().st_mtime_ns) for p in paths])

    def test_spec_controls_context(self) -> None:
        self.assertEqual(len(context_mutations()), 5)

    def test_spec_controls_machine(self) -> None:
        module = runpy.run_path(str(ROOT / "tools/generate-vera-syntax.py"))
        render = cast(Callable[[object, str], dict[Path, str]], module["render"])
        spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
        spec["keywords"].append("widget")
        spec["states"][0]["edges"][1]["next"] = "plain"
        spec["palettes"]["light"]["keyword"] = "#123456"
        outputs = render(spec, "test")
        namespace: dict[str, object] = {"__name__": __name__}
        exec(outputs[ROOT / "tools/vera_syntax.py"], namespace)
        scan = cast(Callable[[str], list[SyntaxSpan]], namespace["scan_vera"])
        self.assertEqual([(s.start, s.end, s.role) for s in scan('widget "x"')],
                         [(0, 6, "keyword"), (6, 7, "plain"), (7, 8, "plain"),
                          (8, 9, "identifier"), (9, 10, "plain")])
        self.assertIn('new SyntaxState("plain"', outputs[ROOT / "entry/src/main/ets/vera/VeraSyntax.ets"])
        self.assertIn("#123456", outputs[ROOT / "entry/src/main/ets/vera/VeraSyntax.ets"])


class Mutation(TypedDict):
    ark: str
    source: str
    contextual: list[dict[str, object]]
    bold: dict[str, bool]


def context_mutations() -> list[Mutation]:
    module = runpy.run_path(str(ROOT / "tools/generate-vera-syntax.py"))
    render = cast(Callable[[object, str], dict[Path, str]], module["render"])
    result: list[Mutation] = []
    sources = ["class Box {} Box; record Bag {} Bag;",
               "import * as canvas from \"std/ui\"; canvas.Text();",
               "let n: scalar; let n: number;",
               "let o = {key: name};",
               "object.from();"]
    expected = [[("Box", "identifier"), ("Bag", "type")],
                [("canvas", "function")], [("scalar", "type"), ("number", "identifier")],
                [("key", "identifier")], [("from", "function")]]
    for index, source in enumerate(sources):
        spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
        context = spec["context"]
        if index == 0:
            context["collectors"][0]["when"][1]["text"] = ["record"]
            context["rules"] = [r for r in context["rules"] if r["when"][-1] != {"offset": -1, "text": ["class"]}]
        elif index == 1:
            for collector in context["collectors"][1:]:
                collector["when"][1]["text"] = ["alias"]
            context["sets"]["namespaces"] = ["canvas"]
            for rule in context["rules"]:
                if rule["role"] == "namespace":
                    rule["role"] = "function"
            spec["bold"] = ["property"]
        elif index == 2:
            context["sets"]["primitives"] = ["scalar"]
        elif index == 3:
            for frame in context["frames"]:
                if frame["name"] == "object":
                    frame["name"] = "block"
        else:
            context["rules"].insert(0, {"role": "function", "when": [
                {"role": ["keyword"]}, {"offset": -1, "text": ["."]}, {"offset": 1, "text": ["("]}]})
        outputs = render(spec, "mutation")
        namespace: dict[str, object] = {"__name__": __name__}
        exec(outputs[ROOT / "tools/vera_syntax.py"], namespace)
        highlight = cast(Callable[[str], list[SyntaxSpan]], namespace["highlight_vera"])
        bold = cast(Callable[[str], bool], namespace["syntax_bold"])
        spans = highlight(source)
        tokens = [(source[s.start:s.end], s.role) for s in spans]
        for token in expected[index]:
            if token not in tokens:
                raise AssertionError((index, token, tokens))
        result.append({"ark": outputs[ROOT / "entry/src/main/ets/vera/VeraSyntax.ets"],
                       "source": source, "contextual": [asdict(s) for s in spans],
                       "bold": {role: bold(role) for role in list(SYNTAX_LIGHT) + ["unknown"]}})
    return result


def main() -> None:
    if sys.argv[1:] == ["--json"]:
        sources = cast(list[str], json.load(sys.stdin))
        json.dump({"spans": [[asdict(span) for span in scan_vera(source)] for source in sources],
                   "contextual": [[asdict(span) for span in highlight_vera(source)] for source in sources],
                   "mutations": context_mutations(),
                   "bold": {role: syntax_bold(role) for role in list(SYNTAX_LIGHT) + ["unknown"]},
                   "light": SYNTAX_LIGHT, "dark": SYNTAX_DARK, "digest": SYNTAX_SPEC_SHA256},
                  sys.stdout, ensure_ascii=True)
    else:
        unittest.main()


if __name__ == "__main__":
    main()
