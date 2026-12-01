export const SYNTAX_SPEC_SHA256: string = "1a1e4a6dd8452a34c1f095202abb1e70dac026cae9b71acdd81cd27bd5ef2de5"
export const SYNTAX_SPEC_VERSION: number = 2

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

const ROLES: string[] = ["plain", "keyword", "literal", "identifier", "string", "number", "comment", "annotation", "operator", "punctuation", "function", "type", "namespace", "method", "property"]
const KEYWORDS: string[] = ["import", "as", "from", "class", "function", "async", "let", "if", "else", "while", "for", "of", "break", "continue", "return", "try", "catch", "new"]
const LITERALS: string[] = ["true", "false", "null"]
const CLASSIFY_ROLE: string = "identifier"
const LIGHT: string[] = ["#1F2328", "#CF222E", "#0550AE", "#1F2328", "#0A3069", "#0550AE", "#6E7781", "#8250DF", "#CF222E", "#1F2328", "#8250DF", "#953800", "#0550AE", "#8250DF", "#1F2328"]
export const SYNTAX_BACKGROUND_LIGHT: string = "#FFFFFF"
const DARK: string[] = ["#E6EDF3", "#FF7B72", "#79C0FF", "#E6EDF3", "#A5D6FF", "#79C0FF", "#8B949E", "#D2A8FF", "#FF7B72", "#E6EDF3", "#D2A8FF", "#FFA657", "#79C0FF", "#D2A8FF", "#E6EDF3"]
export const SYNTAX_BACKGROUND_DARK: string = "#0D1117"
const STATES: SyntaxState[] = [
  new SyntaxState("plain", [
    new SyntaxEdge([new SyntaxGuard(0, "//", 0, false)], 2, 1),
    new SyntaxEdge([new SyntaxGuard(0, "\"", 0, false)], 1, 2),
    new SyntaxEdge([new SyntaxGuard(1, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_", 0, false)], 1, 4),
    new SyntaxEdge([new SyntaxGuard(1, "0123456789", 0, false)], 1, 5),
    new SyntaxEdge([new SyntaxGuard(0, "@", 0, false)], 1, 7),
    new SyntaxEdge([new SyntaxGuard(1, " \t\r\n", 0, false)], 1, 8),
    new SyntaxEdge([new SyntaxGuard(0, "===", 0, false)], 3, 9),
    new SyntaxEdge([new SyntaxGuard(0, "!==", 0, false)], 3, 9),
    new SyntaxEdge([new SyntaxGuard(0, "==", 0, false)], 2, 9),
    new SyntaxEdge([new SyntaxGuard(0, "!=", 0, false)], 2, 9),
    new SyntaxEdge([new SyntaxGuard(0, "&&", 0, false)], 2, 9),
    new SyntaxEdge([new SyntaxGuard(0, "||", 0, false)], 2, 9),
    new SyntaxEdge([new SyntaxGuard(0, "<=", 0, false)], 2, 9),
    new SyntaxEdge([new SyntaxGuard(0, ">=", 0, false)], 2, 9),
    new SyntaxEdge([new SyntaxGuard(1, "+-*/%=!<>&|?", 0, false)], 1, 9),
    new SyntaxEdge([new SyntaxGuard(1, "(){}[],:;.", 0, false)], 1, 10),
    new SyntaxEdge([], 1, 11),
  ]),
  new SyntaxState("comment", [
    new SyntaxEdge([new SyntaxGuard(1, "\n", 0, true)], 1, 1),
  ]),
  new SyntaxState("string", [
    new SyntaxEdge([new SyntaxGuard(0, "\\", 0, false)], 1, 3),
    new SyntaxEdge([new SyntaxGuard(0, "\"", 0, false)], 1, 12),
    new SyntaxEdge([], 1, 2),
  ]),
  new SyntaxState("string", [
    new SyntaxEdge([], 1, 2),
  ]),
  new SyntaxState("identifier", [
    new SyntaxEdge([new SyntaxGuard(1, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789", 0, false)], 1, 4),
  ]),
  new SyntaxState("number", [
    new SyntaxEdge([new SyntaxGuard(1, "0123456789", 0, false)], 1, 5),
    new SyntaxEdge([new SyntaxGuard(0, ".", 0, false), new SyntaxGuard(1, "0123456789", 1, false)], 1, 6),
  ]),
  new SyntaxState("number", [
    new SyntaxEdge([new SyntaxGuard(1, "0123456789", 0, false)], 1, 6),
  ]),
  new SyntaxState("annotation", [
    new SyntaxEdge([new SyntaxGuard(1, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789", 0, false)], 1, 7),
  ]),
  new SyntaxState("plain", [
    new SyntaxEdge([new SyntaxGuard(1, " \t\r\n", 0, false)], 1, 8),
  ]),
  new SyntaxState("operator", [
  ]),
  new SyntaxState("punctuation", [
  ]),
  new SyntaxState("plain", [
  ]),
  new SyntaxState("", [
  ]),
]
const BOLD: string[] = ["function", "type", "namespace"]
const CONTEXT_SKIP: string[] = ["comment"]
const CONTEXT_SPACE_ROLES: string[] = ["plain"]
const CONTEXT_SPACE: string = " \t\r\n"
const CONTEXT_SETS: ContextSymbols[] = [
  new ContextSymbols("primitives", ["number", "boolean", "string", "void"]),
  new ContextSymbols("namespaces", ["ui", "math", "time", "strings", "sdk", "gfx", "scene"]),
  new ContextSymbols("classes", []),
]
const COLLECTORS: ContextRule[] = [
  new ContextRule("classes", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(0, -1, ["class"], false)]),
  new ContextRule("namespaces", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(0, -1, ["as"], false), new ContextGuard(0, -2, ["*"], false), new ContextGuard(0, -3, ["import"], false)]),
  new ContextRule("namespaces", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(0, -1, ["import"], false)]),
]
const CONTEXT_RULES: ContextRule[] = [
  new ContextRule("type", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(0, -1, ["."], false), new ContextGuard(2, -2, ["namespaces"], false), new ContextGuard(0, -3, ["new"], false)]),
  new ContextRule("method", [new ContextGuard(1, 0, ["identifier", "keyword", "literal"], false), new ContextGuard(0, -1, ["."], false), new ContextGuard(0, 1, ["("], false)]),
  new ContextRule("type", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(0, -1, ["."], false), new ContextGuard(2, -2, ["namespaces"], false), new ContextGuard(0, -3, [":"], false), new ContextGuard(3, 0, ["fields", "parameters"], false)]),
  new ContextRule("type", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(0, -1, ["."], false), new ContextGuard(2, -2, ["namespaces"], false), new ContextGuard(0, -3, [":"], false), new ContextGuard(0, -4, [")"], false)]),
  new ContextRule("type", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(0, -1, ["."], false), new ContextGuard(2, -2, ["namespaces"], false), new ContextGuard(0, -3, [":"], false), new ContextGuard(0, -5, ["let"], false)]),
  new ContextRule("type", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(0, -1, ["."], false), new ContextGuard(2, -2, ["namespaces"], false), new ContextGuard(0, -3, [">"], false), new ContextGuard(0, -4, ["="], false)]),
  new ContextRule("property", [new ContextGuard(1, 0, ["identifier", "keyword", "literal"], false), new ContextGuard(0, -1, ["."], false)]),
  new ContextRule("property", [new ContextGuard(1, 0, ["identifier", "keyword", "literal"], false), new ContextGuard(0, 1, [":"], false), new ContextGuard(3, 0, ["object", "fields"], false)]),
  new ContextRule("function", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(0, -1, ["function"], false)]),
  new ContextRule("type", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(0, -1, ["class"], false)]),
  new ContextRule("type", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(0, -1, ["new"], false), new ContextGuard(0, 1, ["."], true)]),
  new ContextRule("namespace", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(2, 0, ["namespaces"], false)]),
  new ContextRule("type", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(2, 0, ["primitives"], false), new ContextGuard(0, -1, [":"], false), new ContextGuard(3, 0, ["fields", "parameters"], false)]),
  new ContextRule("type", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(2, 0, ["primitives"], false), new ContextGuard(0, -1, [":"], false), new ContextGuard(0, -3, ["let"], false)]),
  new ContextRule("type", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(2, 0, ["primitives"], false), new ContextGuard(0, -1, [":"], false), new ContextGuard(0, -2, [")"], false)]),
  new ContextRule("type", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(2, 0, ["primitives"], false), new ContextGuard(0, -1, [">"], false), new ContextGuard(0, -2, ["="], false)]),
  new ContextRule("type", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(2, 0, ["classes"], false), new ContextGuard(0, -1, ["let"], true), new ContextGuard(0, 1, [":"], true)]),
  new ContextRule("function", [new ContextGuard(1, 0, ["identifier"], false), new ContextGuard(0, 1, ["("], false)]),
]
const CONTEXT_FRAMES: ContextFrame[] = [
  new ContextFrame("{", "}", "fields", [new ContextGuard(0, -2, ["class"], false)]),
  new ContextFrame("{", "}", "object", [new ContextGuard(0, -1, ["=", "(", "[", ",", ":", "return"], false)]),
  new ContextFrame("{", "}", "object", [new ContextGuard(0, 2, [":"], false)]),
  new ContextFrame("{", "}", "block", []),
  new ContextFrame("(", ")", "parameters", [new ContextGuard(0, -2, ["function"], false)]),
  new ContextFrame("(", ")", "parameters", [new ContextGuard(0, -1, ["function", ":", "async"], false)]),
  new ContextFrame("(", ")", "parameters", [new ContextGuard(1, 1, ["identifier"], false), new ContextGuard(0, 2, [":"], false)]),
  new ContextFrame("(", ")", "group", []),
  new ContextFrame("[", "]", "array", []),
]
