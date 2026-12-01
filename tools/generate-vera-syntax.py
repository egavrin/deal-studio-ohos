from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
from typing import TypedDict, cast


class Edge(TypedDict):
    when: list[dict[str, object]]
    take: int
    next: str


class State(TypedDict):
    name: str
    role: str
    edges: list[Edge]


class ContextRule(TypedDict):
    role: str
    when: list[dict[str, object]]


class Collector(TypedDict):
    set: str
    when: list[dict[str, object]]


class Frame(TypedDict):
    open: str
    close: str
    name: str
    when: list[dict[str, object]]


class Context(TypedDict):
    skip_roles: list[str]
    space_roles: list[str]
    space_set: str
    sets: dict[str, list[str]]
    collectors: list[Collector]
    frames: list[Frame]
    rules: list[ContextRule]


class ColorMapping(TypedDict):
    scope: str
    light: str
    dark: str


class ThemeSource(TypedDict):
    repository: str
    commit: str
    version: str
    theme_path: str
    colors_path: str
    primitives_package: str
    primitives_version: str
    primitives_path: str
    themes: dict[str, str]
    foreground: str
    background: str
    roles: dict[str, ColorMapping]
    ui: dict[str, ColorMapping]


class Spec(TypedDict):
    version: int
    bold: list[str]
    context: Context
    classify_role: str
    keywords: list[str]
    literals: list[str]
    sets: dict[str, str]
    background: dict[str, str]
    theme_source: ThemeSource
    ui: dict[str, dict[str, str]]
    palettes: dict[str, dict[str, str]]
    states: list[State]


ROOT = Path(__file__).resolve().parents[1]
SPEC_PATH = ROOT / "entry/src/main/resources/rawfile/vera-syntax.json"

PYTHON_RUNTIME = '''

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
'''

ARKTS_RUNTIME = '''
export class SyntaxSpan {
  start: number
  end: number
  role: string
  constructor(start: number, end: number, role: string) {
    this.start = start; this.end = end; this.role = role
  }
}

class SyntaxGuard {
  kind: number
  value: string
  offset: number
  negate: boolean
  constructor(kind: number, value: string, offset: number, negate: boolean) {
    this.kind = kind; this.value = value; this.offset = offset; this.negate = negate
  }
}

class SyntaxEdge {
  guards: SyntaxGuard[]
  take: number
  target: number
  constructor(guards: SyntaxGuard[], take: number, target: number) {
    this.guards = guards; this.take = take; this.target = target
  }
}

class SyntaxState {
  role: string
  edges: SyntaxEdge[]
  constructor(role: string, edges: SyntaxEdge[]) {
    this.role = role; this.edges = edges
  }
}

function matches(source: string, pos: number, guards: SyntaxGuard[]): boolean {
  for (let guard of guards) {
    let at = pos + guard.offset
    if (at >= source.length) return false
    let matched = guard.kind === 0 ? source.substring(at, at + guard.value.length) === guard.value :
      guard.value.indexOf(source[at]) >= 0
    if (matched === guard.negate) return false
  }
  return true
}

function scalarWidth(source: string, pos: number): number {
  let first = source.charCodeAt(pos)
  if (first >= 0xD800 && first <= 0xDBFF && pos + 1 < source.length) {
    let second = source.charCodeAt(pos + 1)
    if (second >= 0xDC00 && second <= 0xDFFF) return 2
  }
  return 1
}

export function scanVera(source: string): SyntaxSpan[] {
  let spans: SyntaxSpan[] = []
  let pos = 0
  while (pos < source.length) {
    let start = pos
    let state = 0
    let role = 'plain'
    while (pos < source.length) {
      let selected = false
      for (let edge of STATES[state].edges) {
        if (matches(source, pos, edge.guards)) {
          for (let i = 0; i < edge.take; i++) pos += scalarWidth(source, pos)
          state = edge.target
          if (STATES[state].role.length > 0) role = STATES[state].role
          selected = true
          break
        }
      }
      if (!selected) break
    }
    let text = source.substring(start, pos)
    if (role === CLASSIFY_ROLE) {
      if (KEYWORDS.indexOf(text) >= 0) role = 'keyword'
      else if (LITERALS.indexOf(text) >= 0) role = 'literal'
    }
    spans.push(new SyntaxSpan(start, pos, role))
  }
  return spans
}

class ContextGuard {
  kind: number
  offset: number
  values: string[]
  negate: boolean
  constructor(kind: number, offset: number, values: string[], negate: boolean) {
    this.kind = kind; this.offset = offset; this.values = values; this.negate = negate
  }
}

class ContextRule {
  name: string
  guards: ContextGuard[]
  constructor(name: string, guards: ContextGuard[]) {
    this.name = name; this.guards = guards
  }
}

class ContextSymbols {
  name: string
  values: string[]
  constructor(name: string, values: string[]) {
    this.name = name; this.values = values
  }
}

class ContextFrame {
  opening: string
  closing: string
  name: string
  guards: ContextGuard[]
  constructor(opening: string, closing: string, name: string, guards: ContextGuard[]) {
    this.opening = opening; this.closing = closing; this.name = name; this.guards = guards
  }
}

function contextMatches(texts: string[], roles: string[], pos: number, frame: string,
  symbols: Map<string, Set<string>>, guards: ContextGuard[]): boolean {
  for (let guard of guards) {
    let at = pos + guard.offset
    let matched = false
    if (at >= 0 && at < texts.length) {
      if (guard.kind === 0) matched = guard.values.indexOf(texts[at]) >= 0
      else if (guard.kind === 1) matched = guard.values.indexOf(roles[at]) >= 0
      else if (guard.kind === 2) {
        let values = symbols.get(guard.values[0])
        matched = values !== undefined && values.has(texts[at])
      } else matched = guard.values.indexOf(frame) >= 0
    }
    if (matched === guard.negate) return false
  }
  return true
}

export function highlightVera(source: string): SyntaxSpan[] {
  let spans = scanVera(source)
  let indices: number[] = []
  let texts: string[] = []
  let roles: string[] = []
  for (let index = 0; index < spans.length; index++) {
    let span = spans[index]
    let text = source.substring(span.start, span.end)
    if (CONTEXT_SKIP.indexOf(span.role) >= 0) continue
    if (CONTEXT_SPACE_ROLES.indexOf(span.role) >= 0) {
      let space = true
      for (let c = 0; c < text.length; c++) {
        if (CONTEXT_SPACE.indexOf(text[c]) < 0) { space = false; break }
      }
      if (space) continue
    }
    indices.push(index); texts.push(text); roles.push(span.role)
  }
  let symbols = new Map<string, Set<string>>()
  for (let entry of CONTEXT_SETS) symbols.set(entry.name, new Set<string>(entry.values))
  for (let collector of COLLECTORS) {
    let values = symbols.get(collector.name)
    if (values === undefined) { values = new Set<string>(); symbols.set(collector.name, values) }
    for (let pos = 0; pos < texts.length; pos++) {
      if (contextMatches(texts, roles, pos, '', symbols, collector.guards)) values.add(texts[pos])
    }
  }
  let stack: ContextFrame[] = []
  for (let pos = 0; pos < indices.length; pos++) {
    let frame = stack.length > 0 ? stack[stack.length - 1].name : ''
    for (let rule of CONTEXT_RULES) {
      if (contextMatches(texts, roles, pos, frame, symbols, rule.guards)) {
        let span = spans[indices[pos]]
        spans[indices[pos]] = new SyntaxSpan(span.start, span.end, rule.name)
        break
      }
    }
    if (stack.length > 0 && texts[pos] === stack[stack.length - 1].closing) stack.pop()
    else {
      for (let entry of CONTEXT_FRAMES) {
        if (texts[pos] === entry.opening && contextMatches(texts, roles, pos, frame, symbols, entry.guards)) {
          stack.push(entry)
          break
        }
      }
    }
  }
  return spans
}

export function syntaxBold(role: string): boolean {
  return BOLD.indexOf(role) >= 0
}

export function syntaxColor(role: string, dark: boolean = false): string {
  let index = ROLES.indexOf(role)
  if (index < 0) index = ROLES.indexOf('plain')
  return dark ? DARK[index] : LIGHT[index]
}

export function syntaxBackground(dark: boolean = false): string {
  return dark ? SYNTAX_BACKGROUND_DARK : SYNTAX_BACKGROUND_LIGHT
}
'''


def quoted(value: object) -> str:
    return json.dumps(value, ensure_ascii=True)


def machine(spec: Spec) -> list[tuple[str, list[tuple[list[tuple[int, str, int, bool]], int, int]]]]:
    names = [state["name"] for state in spec["states"]]
    if names[0] != "start" or len(names) != len(set(names)):
        raise ValueError("The FSM needs unique states beginning with start")
    rows: list[tuple[str, list[tuple[list[tuple[int, str, int, bool]], int, int]]]] = []
    for state in spec["states"]:
        edges: list[tuple[list[tuple[int, str, int, bool]], int, int]] = []
        for edge in state["edges"]:
            if edge["take"] < 1:
                raise ValueError("Every transition must consume source")
            guards: list[tuple[int, str, int, bool]] = []
            for guard in edge["when"]:
                kinds = set(guard) & {"text", "set", "chars"}
                if len(kinds) != 1 or set(guard) - {"text", "set", "chars", "offset", "not"}:
                    raise ValueError("Invalid transition predicate")
                key = next(iter(kinds))
                value = str(guard[key])
                if key == "set":
                    value = spec["sets"][value]
                offset = cast(int, guard.get("offset", 0))
                if offset < 0 or not value or not value.isascii():
                    raise ValueError("Predicates must use nonempty ASCII and forward offsets")
                guards.append((0 if key == "text" else 1, value, offset, bool(guard.get("not", False))))
            edges.append((guards, edge["take"], names.index(edge["next"])))
        if state["role"] and state["role"] not in spec["palettes"]["light"]:
            raise ValueError("Every role needs a palette entry")
        rows.append((state["role"], edges))
    if not rows[0][1] or rows[0][1][-1][0]:
        raise ValueError("The start state needs an unconditional fallback")
    for mode in ("light", "dark"):
        if "plain" not in spec["palettes"][mode]:
            raise ValueError("Every palette needs plain foreground")
    if spec["palettes"]["light"].keys() != spec["palettes"]["dark"].keys():
        raise ValueError("Palette roles must match")
    return rows


ContextGuards = tuple[tuple[int, int, tuple[str, ...], bool], ...]


def context_guards(guards: list[dict[str, object]], sets: set[str]) -> ContextGuards:
    result: list[tuple[int, int, tuple[str, ...], bool]] = []
    for guard in guards:
        kinds = set(guard) & {"text", "role", "set", "frame"}
        if len(kinds) != 1 or set(guard) - {"text", "role", "set", "frame", "offset", "not"}:
            raise ValueError("Invalid context predicate")
        key = next(iter(kinds))
        offset = guard.get("offset", 0)
        if not isinstance(offset, int) or abs(offset) > 16:
            raise ValueError("Context offsets must be bounded integers")
        value = guard[key]
        values: tuple[str, ...]
        if key == "set":
            if not isinstance(value, str) or value not in sets:
                raise ValueError("Unknown context symbol set")
            values = (value,)
        else:
            if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
                raise ValueError("Context alternatives must be strings")
            values = tuple(cast(list[str], value))
        result.append((("text", "role", "set", "frame").index(key), offset, values, bool(guard.get("not", False))))
    return tuple(result)


def ark_guards(guards: ContextGuards) -> str:
    return "[" + ", ".join(
        f"new ContextGuard({kind}, {offset}, {quoted(list(values))}, {str(negate).lower()})"
        for kind, offset, values, negate in guards) + "]"


def render(spec: Spec, digest: str) -> dict[Path, str]:
    rows = machine(spec)
    context = spec["context"]
    sets = dict(context["sets"])
    for collector in context["collectors"]:
        sets.setdefault(collector["set"], [])
    collectors = [(c["set"], context_guards(c["when"], set(sets))) for c in context["collectors"]]
    rules = [(r["role"], context_guards(r["when"], set(sets))) for r in context["rules"]]
    frames = [(f["open"], f["close"], f["name"], context_guards(f["when"], set(sets))) for f in context["frames"]]
    if any(role not in spec["palettes"]["light"] for role, _ in rules) or any(
            role not in spec["palettes"]["light"] for role in spec["bold"]):
        raise ValueError("Context and bold roles need palette entries")
    if not spec["ui"]["light"] or spec["ui"]["light"].keys() != spec["ui"]["dark"].keys():
        raise ValueError("UI palette keys must match and be nonempty")
    if spec["ui"]["light"].keys() != spec["theme_source"]["ui"].keys():
        raise ValueError("Every UI color needs source metadata")
    roles = list(spec["palettes"]["light"])
    py = "from __future__ import annotations\n\nfrom dataclasses import dataclass\n\n"
    py += f"SYNTAX_SPEC_SHA256 = {digest!r}\nSYNTAX_SPEC_VERSION = {spec['version']}\n"
    for mode in ("light", "dark"):
        py += f"SYNTAX_{mode.upper()}: dict[str, str] = {spec['palettes'][mode]!r}\n"
        py += f"SYNTAX_BACKGROUND_{mode.upper()} = {spec['background'][mode]!r}\n"
        py += f"UI_{mode.upper()}: dict[str, str] = {spec['ui'][mode]!r}\n"
    py += f"_CLASSIFY_ROLE = {spec['classify_role']!r}\n"
    py += f"_KEYWORDS = frozenset({spec['keywords']!r})\n_LITERALS = frozenset({spec['literals']!r})\n"
    py += "_STATES: tuple[tuple[str, tuple[tuple[tuple[tuple[int, str, int, bool], ...], int, int], ...]], ...] = (\n"
    for role, edges in rows:
        entries = tuple((tuple(guards), take, target) for guards, take, target in edges)
        py += f"    ({role!r}, {entries!r}),\n"
    py += ")\n"
    py += f"_BOLD = frozenset({spec['bold']!r})\n"
    py += f"_CONTEXT_SKIP = {context['skip_roles']!r}\n"
    py += f"_CONTEXT_SPACE_ROLES = {context['space_roles']!r}\n"
    py += f"_CONTEXT_SPACE = {spec['sets'][context['space_set']]!r}\n"
    py += f"_CONTEXT_SETS: dict[str, list[str]] = {sets!r}\n"
    guard_type = "tuple[tuple[int, int, tuple[str, ...], bool], ...]"
    py += f"_COLLECTORS: list[tuple[str, {guard_type}]] = {collectors!r}\n"
    py += f"_CONTEXT_RULES: list[tuple[str, {guard_type}]] = {rules!r}\n"
    py += f"_CONTEXT_FRAMES: list[tuple[str, str, str, {guard_type}]] = {frames!r}\n"
    py += PYTHON_RUNTIME
    ark = f"export const SYNTAX_SPEC_SHA256: string = {quoted(digest)}\n"
    ark += f"export const SYNTAX_SPEC_VERSION: number = {spec['version']}\n"
    ark += ARKTS_RUNTIME + "\n"
    for name, values in (("ROLES", roles), ("KEYWORDS", spec["keywords"]), ("LITERALS", spec["literals"])):
        ark += f"const {name}: string[] = {quoted(values)}\n"
    ark += f"const CLASSIFY_ROLE: string = {quoted(spec['classify_role'])}\n"
    for mode in ("light", "dark"):
        ark += f"const {mode.upper()}: string[] = {quoted([spec['palettes'][mode][role] for role in roles])}\n"
        ark += f"export const SYNTAX_BACKGROUND_{mode.upper()}: string = {quoted(spec['background'][mode])}\n"
    ark += "const STATES: SyntaxState[] = [\n"
    for role, edges in rows:
        ark += f"  new SyntaxState({quoted(role)}, [\n"
        for guards, take, target in edges:
            predicates = ", ".join(f"new SyntaxGuard({kind}, {quoted(value)}, {offset}, {str(negate).lower()})"
                                   for kind, value, offset, negate in guards)
            ark += f"    new SyntaxEdge([{predicates}], {take}, {target}),\n"
        ark += "  ]),\n"
    ark += "]\n"
    ark += f"const BOLD: string[] = {quoted(spec['bold'])}\n"
    ark += f"const CONTEXT_SKIP: string[] = {quoted(context['skip_roles'])}\n"
    ark += f"const CONTEXT_SPACE_ROLES: string[] = {quoted(context['space_roles'])}\n"
    ark += f"const CONTEXT_SPACE: string = {quoted(spec['sets'][context['space_set']])}\n"
    ark += "const CONTEXT_SETS: ContextSymbols[] = [\n"
    for name, values in sets.items():
        ark += f"  new ContextSymbols({quoted(name)}, {quoted(values)}),\n"
    ark += "]\n"
    for name, context_entries in (("COLLECTORS", collectors), ("CONTEXT_RULES", rules)):
        ark += f"const {name}: ContextRule[] = [\n"
        for role, context_predicates in context_entries:
            ark += f"  new ContextRule({quoted(role)}, {ark_guards(context_predicates)}),\n"
        ark += "]\n"
    ark += "const CONTEXT_FRAMES: ContextFrame[] = [\n"
    for opening, closing, name, context_predicates in frames:
        ark += (f"  new ContextFrame({quoted(opening)}, {quoted(closing)}, {quoted(name)}, "
                f"{ark_guards(context_predicates)}),\n")
    ark += "]\n"
    return {ROOT / "tools/vera_syntax.py": py, ROOT / "entry/src/main/ets/vera/VeraSyntax.ets": ark}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    raw = SPEC_PATH.read_bytes()
    spec = cast(Spec, json.loads(raw))
    outputs = render(spec, hashlib.sha256(raw).hexdigest())
    stale = []
    for path, content in outputs.items():
        if args.check:
            if not path.exists() or path.read_text(encoding="utf-8") != content:
                stale.append(str(path.relative_to(ROOT)))
        else:
            path.write_text(content, encoding="utf-8")
    if stale:
        parser.exit(1, "Stale syntax outputs: " + ", ".join(stale) + "\n")
    print("vera-syntax: generated modules are current" if args.check else "vera-syntax: generated both modules")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
