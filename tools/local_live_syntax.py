from __future__ import annotations

import re

from rich.text import Span, Text

from local_live import MAX_FIELD_CHARS
from vera_syntax import highlight_vera, scan_vera, syntax_bold, syntax_color

_FENCE = re.compile(r" {0,3}(`{3,})([^`\n]*)\n?\Z")
_MARK = re.compile(r'//|["\\]')
_WRAPPER = re.compile(r"</?(think|tool_call)>")
_ENVELOPE = re.compile(r'</?cannot(?:\s+need="[^"\n]*")?>')
_PROGRAM_KINDS = frozenset(("program", "program rewrite", "program edit", "assembled source"))
_RAW = re.compile(
    r'(?:import\s+\*\s+as\s+[A-Za-z_]\w*\s+from\s+"'
    r'|class\s+[A-Za-z_]\w*\s*(?:\{|\Z)'
    r'|(?:async\s+)?function\s+[A-Za-z_]\w*\s*\('
    r'|@jsonable\b)'
)
_LET = re.compile(r"let\s+[A-Za-z_]\w*\s*(?::|=)")
_TAGS = frozenset(("classes", "fields", "functions", "view"))
_OPEN_TAGS = frozenset(f"<{tag}>" for tag in _TAGS)
_TAG_LINES = _OPEN_TAGS | frozenset(f"</{tag}>" for tag in _TAGS)
_CONTEXT_ROLES = frozenset(("function", "type", "namespace", "method", "property"))


def _quoted(line: str, quoted: bool) -> bool:
    skip = -1
    for match in _MARK.finditer(line):
        if match.start() < skip:
            continue
        token = match.group()
        if token == '"':
            quoted = not quoted
        elif token == "\\" and quoted:
            skip = match.end() + 1
        elif token == "//" and not quoted:
            break
    return quoted


def _code_regions(clean: str, kind: str) -> list[tuple[int, int, bool]]:
    source = clean[:MAX_FIELD_CHARS]
    regions: list[tuple[int, int, bool]] = []
    mode = ""
    tag = ""
    ticks = 0
    colored = False
    quoted = False
    start = 0
    offset = 0
    raw_allowed = True
    candidate = 0
    wrappers: list[str] = []

    def finish(end: int) -> None:
        if colored and end > start:
            regions.append((start, end, mode == "section"))

    for line_match in re.finditer(r"[^\n]*\n|[^\n]+\Z", source):
        line = whole = line_match.group()
        at = offset
        offset += len(whole)
        if wrappers:
            for match in _WRAPPER.finditer(line):
                if match.group().startswith("</"):
                    if match[1] == wrappers[-1]:
                        wrappers.pop()
                        if not wrappers:
                            at += match.end()
                            line = line[match.end():]
                            raw_allowed = True
                            candidate = at
                            break
                else:
                    wrappers.append(match[1])
            else:
                continue
        if mode == "opaque":
            fence = _FENCE.fullmatch(line)
            if fence and not fence[2].strip() and len(fence[1]) >= ticks:
                mode = ""
            continue
        while line and not quoted:
            opening = _WRAPPER.match(line.lstrip())
            if opening is None or opening.group().startswith("</"):
                break
            finish(at)
            mode = ""
            colored = False
            for match in _WRAPPER.finditer(line):
                if match.group().startswith("</"):
                    if wrappers and wrappers[-1] == match[1]:
                        wrappers.pop()
                else:
                    wrappers.append(match[1])
                if not wrappers:
                    at += match.end()
                    line = line[match.end():]
                    raw_allowed = True
                    candidate = at
                    break
            else:
                line = ""
        if not line:
            continue
        stripped = line.strip()
        exact = line.removesuffix("\n")
        fence = _FENCE.fullmatch(line) if at == offset - len(whole) else None
        if not quoted:
            if (exact in _TAG_LINES or _ENVELOPE.match(stripped)) and mode in ("raw", "section", "patch", "fence"):
                if mode == "section" and exact == f"</{tag}>":
                    finish(at)
                    mode = ""
                    colored = False
                    continue
                if mode == "patch" and exact in _TAG_LINES:
                    finish(at)
                    start = offset
                    continue
                finish(at)
                start = offset
                if mode == "raw":
                    mode = ""
                    colored = False
                    raw_allowed = False
                continue
            if mode == "fence" and fence and not fence[2].strip() and len(fence[1]) >= ticks:
                finish(at)
                mode = ""
                colored = False
                continue
            if mode == "patch" and stripped in ("=======", ">>>>>>> REPLACE"):
                finish(at)
                start = offset
                if stripped == ">>>>>>> REPLACE":
                    mode = ""
                    colored = False
                continue
        if mode:
            quoted = _quoted(line, quoted)
            continue
        if fence:
            ticks = len(fence[1])
            label = fence[2].strip()
            colored = label == "vera" or (kind == "widget" and not label)
            mode = "fence" if colored else "opaque"
            start = offset
            quoted = False
            raw_allowed = False
            continue
        if (kind == "section" or kind in _PROGRAM_KINDS) and stripped == "<<<<<<< SEARCH":
            mode = "patch"
            colored = True
            start = offset
            quoted = False
            raw_allowed = False
            continue
        if kind == "section" and exact in _OPEN_TAGS:
            tag = exact[1:-1]
            mode = "section"
            colored = True
            start = offset
            quoted = False
            raw_allowed = False
            continue
        if raw_allowed and (kind in _PROGRAM_KINDS or kind in ("section", "widget")):
            if not stripped or stripped.startswith("//"):
                continue
            if _RAW.match(stripped) or (kind == "section" and _LET.match(stripped)):
                mode = "raw"
                colored = True
                start = candidate
                quoted = _quoted(line, False)
        raw_allowed = False
    finish(len(source))
    return regions


def code_regions(clean: str, kind: str) -> list[tuple[int, int]]:
    return [(start, end) for start, end, _ in _code_regions(clean, kind)]


class ReplyText(Text):
    def __init__(self, plain: str) -> None:
        super().__init__(plain, overflow="fold", no_wrap=False)
        self.lexical_spans: list[Span] = []

    def copy(self) -> ReplyText:
        text = ReplyText(self.plain)
        text.style = self.style
        text.justify = self.justify
        text.overflow = self.overflow
        text.no_wrap = self.no_wrap
        text.end = self.end
        text.tab_size = self.tab_size
        text.spans = self.spans
        text.lexical_spans = self.lexical_spans.copy()
        return text


def cached_reply_text(snapshot: Text, latest: str) -> Text:
    if latest == snapshot.plain:
        return snapshot.copy()
    text = ReplyText(latest)
    if isinstance(snapshot, ReplyText) and latest.startswith(snapshot.plain):
        boundary = snapshot.plain.rfind("\n") + 1
        text.lexical_spans = [span for span in snapshot.lexical_spans
                              if span.end <= boundary and span.end < len(snapshot.plain)]
        text.spans = text.lexical_spans
    return text


def _context_roles(source: str, regions: list[tuple[int, int]]) -> dict[tuple[int, int], str]:
    pieces: list[str] = []
    offsets: list[tuple[int, int, int]] = []
    offset = 0
    for start, end in regions:
        body = source[start:end]
        quoted = False
        for line in body.split("\n"):
            quoted = _quoted(line, quoted)
        separator = '\n";\n' if quoted else '\n;\n'
        pieces.extend((body, separator))
        offsets.append((offset, offset + len(body), start))
        offset += len(body) + len(separator)
    roles: dict[tuple[int, int], str] = {}
    index = 0
    for span in highlight_vera("".join(pieces)):
        while index < len(offsets) and span.start >= offsets[index][1]:
            index += 1
        if index == len(offsets):
            break
        start, end, original = offsets[index]
        if start <= span.start and span.end <= end and span.role in _CONTEXT_ROLES:
            roles[(original + span.start - start, original + span.end - start)] = span.role
    return roles


def _style(role: str, dark: bool) -> str:
    return ("bold " if syntax_bold(role) else "") + syntax_color(role, dark=dark)


def reply_text(sanitized_expanded: str, kind: str, dark: bool = True) -> Text:
    text = ReplyText(sanitized_expanded)
    regions = _code_regions(sanitized_expanded, kind)
    tagged = [(start, end) for start, end, shared in regions if shared]
    contextual = _context_roles(sanitized_expanded, tagged) if tagged else {}
    for start, end, shared in regions:
        if not shared:
            contextual.update({(start + span.start, start + span.end): span.role
                               for span in highlight_vera(sanitized_expanded[start:end])
                               if span.role in _CONTEXT_ROLES})
        for span in scan_vera(sanitized_expanded[start:end]):
            begin, finish = start + span.start, start + span.end
            if span.role not in ("plain", "identifier"):
                text.lexical_spans.append(Span(begin, finish, _style(span.role, dark)))
            role = contextual.get((begin, finish), span.role) if span.role in ("identifier", "keyword", "literal") else span.role
            if role not in ("plain", "identifier"):
                text.stylize(_style(role, dark), begin, finish)
    return text
