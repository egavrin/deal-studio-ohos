from __future__ import annotations

from dataclasses import dataclass

SYNTAX_SPEC_SHA256 = '1a1e4a6dd8452a34c1f095202abb1e70dac026cae9b71acdd81cd27bd5ef2de5'
SYNTAX_SPEC_VERSION = 2
SYNTAX_LIGHT: dict[str, str] = {'plain': '#1F2328', 'keyword': '#CF222E', 'literal': '#0550AE', 'identifier': '#1F2328', 'string': '#0A3069', 'number': '#0550AE', 'comment': '#6E7781', 'annotation': '#8250DF', 'operator': '#CF222E', 'punctuation': '#1F2328', 'function': '#8250DF', 'type': '#953800', 'namespace': '#0550AE', 'method': '#8250DF', 'property': '#1F2328'}
SYNTAX_BACKGROUND_LIGHT = '#FFFFFF'
UI_LIGHT: dict[str, str] = {'surface': '#FFFFFF', 'border': '#D0D7DE', 'accent': '#0969DA', 'focus': '#0969DA', 'muted': '#656D76', 'warning': '#9A6700', 'error': '#CF222E', 'success': '#1A7F37', 'selection': '#AFB8C133', 'search_background': '#FFF8C5', 'search_foreground': '#1F2328'}
SYNTAX_DARK: dict[str, str] = {'plain': '#E6EDF3', 'keyword': '#FF7B72', 'literal': '#79C0FF', 'identifier': '#E6EDF3', 'string': '#A5D6FF', 'number': '#79C0FF', 'comment': '#8B949E', 'annotation': '#D2A8FF', 'operator': '#FF7B72', 'punctuation': '#E6EDF3', 'function': '#D2A8FF', 'type': '#FFA657', 'namespace': '#79C0FF', 'method': '#D2A8FF', 'property': '#E6EDF3'}
SYNTAX_BACKGROUND_DARK = '#0D1117'
UI_DARK: dict[str, str] = {'surface': '#161B22', 'border': '#30363D', 'accent': '#2F81F7', 'focus': '#1F6FEB', 'muted': '#7D8590', 'warning': '#D29922', 'error': '#F85149', 'success': '#3FB950', 'selection': '#6E768166', 'search_background': '#BB800926', 'search_foreground': '#E6EDF3'}
_CLASSIFY_ROLE = 'identifier'
_KEYWORDS = frozenset(['import', 'as', 'from', 'class', 'function', 'async', 'let', 'if', 'else', 'while', 'for', 'of', 'break', 'continue', 'return', 'try', 'catch', 'new'])
_LITERALS = frozenset(['true', 'false', 'null'])
_STATES: tuple[tuple[str, tuple[tuple[tuple[tuple[int, str, int, bool], ...], int, int], ...]], ...] = (
    ('plain', ((((0, '//', 0, False),), 2, 1), (((0, '"', 0, False),), 1, 2), (((1, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_', 0, False),), 1, 4), (((1, '0123456789', 0, False),), 1, 5), (((0, '@', 0, False),), 1, 7), (((1, ' \t\r\n', 0, False),), 1, 8), (((0, '===', 0, False),), 3, 9), (((0, '!==', 0, False),), 3, 9), (((0, '==', 0, False),), 2, 9), (((0, '!=', 0, False),), 2, 9), (((0, '&&', 0, False),), 2, 9), (((0, '||', 0, False),), 2, 9), (((0, '<=', 0, False),), 2, 9), (((0, '>=', 0, False),), 2, 9), (((1, '+-*/%=!<>&|?', 0, False),), 1, 9), (((1, '(){}[],:;.', 0, False),), 1, 10), ((), 1, 11))),
    ('comment', ((((1, '\n', 0, True),), 1, 1),)),
    ('string', ((((0, '\\', 0, False),), 1, 3), (((0, '"', 0, False),), 1, 12), ((), 1, 2))),
    ('string', (((), 1, 2),)),
    ('identifier', ((((1, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789', 0, False),), 1, 4),)),
    ('number', ((((1, '0123456789', 0, False),), 1, 5), (((0, '.', 0, False), (1, '0123456789', 1, False)), 1, 6))),
    ('number', ((((1, '0123456789', 0, False),), 1, 6),)),
    ('annotation', ((((1, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789', 0, False),), 1, 7),)),
    ('plain', ((((1, ' \t\r\n', 0, False),), 1, 8),)),
    ('operator', ()),
    ('punctuation', ()),
    ('plain', ()),
    ('', ()),
)
_BOLD = frozenset(['function', 'type', 'namespace'])
_CONTEXT_SKIP = ['comment']
_CONTEXT_SPACE_ROLES = ['plain']
_CONTEXT_SPACE = ' \t\r\n'
_CONTEXT_SETS: dict[str, list[str]] = {'primitives': ['number', 'boolean', 'string', 'void'], 'namespaces': ['ui', 'math', 'time', 'strings', 'sdk', 'gfx', 'scene'], 'classes': []}
_COLLECTORS: list[tuple[str, tuple[tuple[int, int, tuple[str, ...], bool], ...]]] = [('classes', ((1, 0, ('identifier',), False), (0, -1, ('class',), False))), ('namespaces', ((1, 0, ('identifier',), False), (0, -1, ('as',), False), (0, -2, ('*',), False), (0, -3, ('import',), False))), ('namespaces', ((1, 0, ('identifier',), False), (0, -1, ('import',), False)))]
_CONTEXT_RULES: list[tuple[str, tuple[tuple[int, int, tuple[str, ...], bool], ...]]] = [('type', ((1, 0, ('identifier',), False), (0, -1, ('.',), False), (2, -2, ('namespaces',), False), (0, -3, ('new',), False))), ('method', ((1, 0, ('identifier', 'keyword', 'literal'), False), (0, -1, ('.',), False), (0, 1, ('(',), False))), ('type', ((1, 0, ('identifier',), False), (0, -1, ('.',), False), (2, -2, ('namespaces',), False), (0, -3, (':',), False), (3, 0, ('fields', 'parameters'), False))), ('type', ((1, 0, ('identifier',), False), (0, -1, ('.',), False), (2, -2, ('namespaces',), False), (0, -3, (':',), False), (0, -4, (')',), False))), ('type', ((1, 0, ('identifier',), False), (0, -1, ('.',), False), (2, -2, ('namespaces',), False), (0, -3, (':',), False), (0, -5, ('let',), False))), ('type', ((1, 0, ('identifier',), False), (0, -1, ('.',), False), (2, -2, ('namespaces',), False), (0, -3, ('>',), False), (0, -4, ('=',), False))), ('property', ((1, 0, ('identifier', 'keyword', 'literal'), False), (0, -1, ('.',), False))), ('property', ((1, 0, ('identifier', 'keyword', 'literal'), False), (0, 1, (':',), False), (3, 0, ('object', 'fields'), False))), ('function', ((1, 0, ('identifier',), False), (0, -1, ('function',), False))), ('type', ((1, 0, ('identifier',), False), (0, -1, ('class',), False))), ('type', ((1, 0, ('identifier',), False), (0, -1, ('new',), False), (0, 1, ('.',), True))), ('namespace', ((1, 0, ('identifier',), False), (2, 0, ('namespaces',), False))), ('type', ((1, 0, ('identifier',), False), (2, 0, ('primitives',), False), (0, -1, (':',), False), (3, 0, ('fields', 'parameters'), False))), ('type', ((1, 0, ('identifier',), False), (2, 0, ('primitives',), False), (0, -1, (':',), False), (0, -3, ('let',), False))), ('type', ((1, 0, ('identifier',), False), (2, 0, ('primitives',), False), (0, -1, (':',), False), (0, -2, (')',), False))), ('type', ((1, 0, ('identifier',), False), (2, 0, ('primitives',), False), (0, -1, ('>',), False), (0, -2, ('=',), False))), ('type', ((1, 0, ('identifier',), False), (2, 0, ('classes',), False), (0, -1, ('let',), True), (0, 1, (':',), True))), ('function', ((1, 0, ('identifier',), False), (0, 1, ('(',), False)))]
_CONTEXT_FRAMES: list[tuple[str, str, str, tuple[tuple[int, int, tuple[str, ...], bool], ...]]] = [('{', '}', 'fields', ((0, -2, ('class',), False),)), ('{', '}', 'object', ((0, -1, ('=', '(', '[', ',', ':', 'return'), False),)), ('{', '}', 'object', ((0, 2, (':',), False),)), ('{', '}', 'block', ()), ('(', ')', 'parameters', ((0, -2, ('function',), False),)), ('(', ')', 'parameters', ((0, -1, ('function', ':', 'async'), False),)), ('(', ')', 'parameters', ((1, 1, ('identifier',), False), (0, 2, (':',), False))), ('(', ')', 'group', ()), ('[', ']', 'array', ())]


@dataclass(frozen=True)
class SyntaxSpan:
    start: int
    end: int
    role: str


def _matches(source: str, pos: int, guards: tuple[tuple[int, str, int, bool], ...]) -> bool:
    for kind, value, offset, negate in guards:
        at = pos + offset
        if at >= len(source):
            return False
        matched = source.startswith(value, at) if kind == 0 else source[at] in value
        if matched == negate:
            return False
    return True


def scan_vera(source: str) -> list[SyntaxSpan]:
    spans: list[SyntaxSpan] = []
    pos = 0
    while pos < len(source):
        start = pos
        state = 0
        role = "plain"
        while pos < len(source):
            selected = False
            for guards, take, target in _STATES[state][1]:
                if _matches(source, pos, guards):
                    pos += take
                    state = target
                    if _STATES[state][0]:
                        role = _STATES[state][0]
                    selected = True
                    break
            if not selected:
                break
        text = source[start:pos]
        if role == _CLASSIFY_ROLE:
            if text in _KEYWORDS:
                role = "keyword"
            elif text in _LITERALS:
                role = "literal"
        spans.append(SyntaxSpan(start, pos, role))
    return spans


def _context_matches(texts: list[str], roles: list[str], pos: int, frame: str,
                     symbols: dict[str, set[str]], guards: tuple[tuple[int, int, tuple[str, ...], bool], ...]) -> bool:
    for kind, offset, values, negate in guards:
        at = pos + offset
        matched = False
        if 0 <= at < len(texts):
            if kind == 0:
                matched = texts[at] in values
            elif kind == 1:
                matched = roles[at] in values
            elif kind == 2:
                matched = texts[at] in symbols[values[0]]
            else:
                matched = frame in values
        if matched == negate:
            return False
    return True


def highlight_vera(source: str) -> list[SyntaxSpan]:
    spans = scan_vera(source)
    indices: list[int] = []
    texts: list[str] = []
    roles: list[str] = []
    for index, span in enumerate(spans):
        text = source[span.start:span.end]
        if span.role in _CONTEXT_SKIP or (span.role in _CONTEXT_SPACE_ROLES and
                                                       all(c in _CONTEXT_SPACE for c in text)):
            continue
        indices.append(index)
        texts.append(text)
        roles.append(span.role)
    symbols = {name: set(values) for name, values in _CONTEXT_SETS.items()}
    for name, guards in _COLLECTORS:
        for pos, text in enumerate(texts):
            if _context_matches(texts, roles, pos, "", symbols, guards):
                symbols[name].add(text)
    stack: list[tuple[str, str]] = []
    for pos, index in enumerate(indices):
        frame = stack[-1][1] if stack else ""
        for role, guards in _CONTEXT_RULES:
            if _context_matches(texts, roles, pos, frame, symbols, guards):
                span = spans[index]
                spans[index] = SyntaxSpan(span.start, span.end, role)
                break
        if stack and texts[pos] == stack[-1][0]:
            stack.pop()
        else:
            for opening, closing, name, guards in _CONTEXT_FRAMES:
                if texts[pos] == opening and _context_matches(texts, roles, pos, frame, symbols, guards):
                    stack.append((closing, name))
                    break
    return spans


def syntax_bold(role: str) -> bool:
    return role in _BOLD


def syntax_color(role: str, dark: bool = False) -> str:
    palette = SYNTAX_DARK if dark else SYNTAX_LIGHT
    return palette.get(role, palette["plain"])


def syntax_background(dark: bool = False) -> str:
    return SYNTAX_BACKGROUND_DARK if dark else SYNTAX_BACKGROUND_LIGHT


def ui_color(name: str, dark: bool = False) -> str:
    palette = UI_DARK if dark else UI_LIGHT
    return palette[name]
