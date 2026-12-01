'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const {spawnSync} = require('node:child_process')
const ts = process.env.VERA_TYPESCRIPT_PATH ? require(process.env.VERA_TYPESCRIPT_PATH) : require('typescript')
const {loadVera, loadSource, sourceRoot} = require('./source-loader')
const root = path.resolve(__dirname, '../..')
const syntax = loadVera('VeraSyntax')
const specPath = path.join(root, 'entry/src/main/resources/rawfile/vera-syntax.json')
const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'))
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/syntax.json'), 'utf8'))
const compilerPath = path.join(sourceRoot, 'vera/VeraCompiler.ets')
const compilerSource = fs.readFileSync(compilerPath, 'utf8')
const compiled = ts.transpileModule(compilerSource + '\nexport { Lexer, KEYWORDS }\n', {
  fileName: 'VeraCompiler.ts', compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020},
  reportDiagnostics: true
})
assert.equal((compiled.diagnostics || []).filter(d => d.category === ts.DiagnosticCategory.Error).length, 0)
const compilerModule = {exports: {}}
new Function('require', 'module', 'exports', compiled.outputText)(name => {
  assert.ok(name.startsWith('.'), name)
  if (name === './VeraSdkIndex') return loadSource(path.join(__dirname, 'src/VeraSdkIndex.ts'))
  return loadSource(path.resolve(path.dirname(compilerPath), name + '.ets'))
}, compilerModule, compilerModule.exports)
const {Lexer, KEYWORDS} = compilerModule.exports
assert.deepEqual([...KEYWORDS].sort(), [...spec.keywords, ...spec.literals].sort(), 'compiler keyword drift')
assert.equal(new Set(KEYWORDS).size, KEYWORDS.length)
const primitives = [...compilerSource.matchAll(/new PrimitiveType\('([^']+)'\)/g)].map(m => m[1])
assert.deepEqual([...spec.context.sets.primitives].sort(), [...new Set(primitives)].sort(), 'compiler primitive drift')
assert.equal(syntax.SYNTAX_SPEC_SHA256, crypto.createHash('sha256').update(fs.readFileSync(specPath)).digest('hex'))

const syntaxPath = path.join(sourceRoot, 'vera/VeraSyntax.ets')
const virtualPath = syntaxPath.replace(/\.ets$/, '.ts')
const options = {strict: true, noEmit: true, target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS}
const host = ts.createCompilerHost(options)
const readFile = host.readFile.bind(host)
const fileExists = host.fileExists.bind(host)
host.readFile = file => file === virtualPath ? fs.readFileSync(syntaxPath, 'utf8') : readFile(file)
host.fileExists = file => file === virtualPath || fileExists(file)
const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([virtualPath], options, host))
assert.equal(diagnostics.length, 0, ts.formatDiagnosticsWithColorAndContext(diagnostics, {
  getCurrentDirectory: () => root, getCanonicalFileName: f => f, getNewLine: () => '\n'
}))

const plain = spans => spans.map(s => ({start: s.start, end: s.end, role: s.role}))
const baseSources = [...fixture.cases.map(c => c.source), ...fixture.contextual.map(c => c.source), ...fixture.sources,
  [...spec.keywords, ...spec.literals].join(' ')]
for (const entry of fixture.cases) {
  assert.deepEqual(syntax.scanVera(entry.source).map(s => [entry.source.slice(s.start, s.end), s.role]), entry.tokens)
}
for (const entry of fixture.contextual) {
  const lexical = syntax.scanVera(entry.source)
  const highlighted = syntax.highlightVera(entry.source)
  assert.deepEqual(highlighted.filter((s, i) => fixture.context_roles.includes(lexical[i].role))
    .map(s => [entry.source.slice(s.start, s.end), s.role]), entry.tokens, entry.source)
}
const inputs = []
for (const source of baseSources) {
  for (let end = 0; end <= source.length; end++) {
    if (end > 0 && end < source.length && /[\uD800-\uDBFF]/.test(source[end - 1]) && /[\uDC00-\uDFFF]/.test(source[end])) continue
    inputs.push(source.slice(0, end))
  }
}
function collect(dir) {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) collect(file)
    else if (file.endsWith('.vera')) inputs.push(fs.readFileSync(file, 'utf8'))
  }
}
collect(path.join(root, 'docs/examples'))
collect(path.join(__dirname, 'examples'))
let seed = 3418
const alphabet = Array.from('ab_Z019 .@/"\\\'\r\n\t=<>!&|?+-{}😀汉é\u00a0')
function random(n) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  return seed % n
}
for (let i = 0; i < 500; i++) {
  let source = ''
  const length = random(100)
  for (let j = 0; j < length; j++) source += alphabet[random(alphabet.length)]
  inputs.push(source)
}
inputs.push('\uD800', '\uDC00', '"\uD800"', '//\uDC00\n')

function compilerRole(token) {
  if (token.kind === 'name') return 'identifier'
  if (token.kind === 'boolean' || token.kind === 'null') return 'literal'
  if (token.kind === 'integer' || token.kind === 'number') return 'number'
  if (token.kind === 'string' || token.kind === 'annotation') return token.kind
  if (spec.keywords.includes(token.kind)) return 'keyword'
  if (spec.sets.punctuation.includes(token.kind)) return 'punctuation'
  if (/^[+\-*/%=!<>&|?]+$/.test(token.kind)) return 'operator'
  return 'plain'
}
function lexicalSpans(source) {
  const result = []
  for (const token of new Lexer(source, 'syntax-check').scan()) {
    if (token.kind === 'eof') continue
    const start = token.span.start.offset
    const end = token.span.end.offset
    const previous = result[result.length - 1]
    if (previous && previous.end === start && previous.role === 'plain' && compilerRole(token) === 'plain' &&
        previous.end - previous.start === 1 && end - start === 1 &&
        /[\uD800-\uDBFF]/.test(source[previous.start]) && /[\uDC00-\uDFFF]/.test(source[start])) {
      previous.end = end
    } else result.push({start, end, role: compilerRole(token)})
  }
  return result
}

for (const source of inputs) {
  const spans = syntax.scanVera(source)
  let pos = 0
  for (const span of spans) {
    assert.equal(span.start, pos)
    assert.ok(span.end > span.start && span.end <= source.length)
    assert.ok(Object.hasOwn(spec.palettes.light, span.role))
    pos = span.end
  }
  assert.equal(pos, source.length)
  assert.equal(spans.map(s => source.slice(s.start, s.end)).join(''), source)
  const highlighted = syntax.highlightVera(source)
  assert.deepEqual(highlighted.map(s => [s.start, s.end]), spans.map(s => [s.start, s.end]))
  for (let i = 0; i < spans.length; i++) {
    assert.ok(Object.hasOwn(spec.palettes.light, highlighted[i].role))
    if (!['identifier', 'keyword', 'literal'].includes(spans[i].role)) assert.deepEqual(highlighted[i], spans[i])
  }
  const lexical = spans.filter(s => s.role !== 'comment' && !(s.role === 'plain' && /^[ \t\r\n]+$/.test(source.slice(s.start, s.end))))
  assert.deepEqual(plain(lexical), lexicalSpans(source), JSON.stringify(source))
}

const python = spawnSync(process.env.PYTHON || 'python3', [path.join(root, 'tools/vera-syntax-check.py'), '--json'], {
  input: JSON.stringify(inputs), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024
})
assert.equal(python.status, 0, python.stderr)
const reference = JSON.parse(python.stdout)
for (const mutation of reference.mutations) {
  const compiled = ts.transpileModule(mutation.ark, {
    fileName: 'VeraSyntax.ts', compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020},
    reportDiagnostics: true
  })
  assert.equal((compiled.diagnostics || []).filter(d => d.category === ts.DiagnosticCategory.Error).length, 0)
  const mod = {exports: {}}
  new Function('module', 'exports', compiled.outputText)(mod, mod.exports)
  assert.deepEqual(plain(mod.exports.highlightVera(mutation.source)), mutation.contextual, 'spec mutation')
  for (const [role, bold] of Object.entries(mutation.bold)) assert.equal(mod.exports.syntaxBold(role), bold)
}
for (let i = 0; i < inputs.length; i++) {
  const source = inputs[i]
  const offsets = [0]
  for (const scalar of source) offsets.push(offsets[offsets.length - 1] + scalar.length)
  const expected = reference.spans[i].map(s => ({start: offsets[s.start], end: offsets[s.end], role: s.role}))
  assert.deepEqual(plain(syntax.scanVera(source)), expected, 'Python/ArkTS: ' + JSON.stringify(source))
  const contextual = reference.contextual[i].map(s => ({start: offsets[s.start], end: offsets[s.end], role: s.role}))
  assert.deepEqual(plain(syntax.highlightVera(source)), contextual, 'Context Python/ArkTS: ' + JSON.stringify(source))
}
assert.equal(reference.digest, syntax.SYNTAX_SPEC_SHA256)
for (const [role, bold] of Object.entries(reference.bold)) {
  assert.equal(syntax.syntaxBold(role), bold)
  assert.equal(bold, spec.bold.includes(role))
}
for (const dark of [false, true]) {
  const palette = dark ? reference.dark : reference.light
  assert.deepEqual(palette, dark ? spec.palettes.dark : spec.palettes.light)
  for (const [role, color] of Object.entries(palette)) assert.equal(syntax.syntaxColor(role, dark), color)
  assert.equal(syntax.syntaxColor('unknown', dark), palette.plain)
  assert.equal(syntax.syntaxBackground(dark), spec.background[dark ? 'dark' : 'light'])
}
assert.equal(syntax.syntaxColor('plain'), spec.palettes.light.plain)
function luminance(color) {
  const linear = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16) / 255)
    .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return linear.reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0)
}
assert.equal(spec.theme_source.commit, 'cd78e5e4e7bcf132a6f428ae0f32264bb1b729cf')
assert.equal(spec.theme_source.version, '6.3.5')
assert.deepEqual(spec.theme_source.themes, {light: 'GitHub Light Default', dark: 'GitHub Dark Default'})
assert.deepEqual(Object.keys(spec.theme_source.roles), Object.keys(spec.palettes.light))
const expected = {
  plain: ['#1F2328', '#E6EDF3'], keyword: ['#CF222E', '#FF7B72'], literal: ['#0550AE', '#79C0FF'],
  identifier: ['#1F2328', '#E6EDF3'], string: ['#0A3069', '#A5D6FF'], number: ['#0550AE', '#79C0FF'],
  comment: ['#6E7781', '#8B949E'], annotation: ['#8250DF', '#D2A8FF'], operator: ['#CF222E', '#FF7B72'],
  punctuation: ['#1F2328', '#E6EDF3'], function: ['#8250DF', '#D2A8FF'], type: ['#953800', '#FFA657'],
  namespace: ['#0550AE', '#79C0FF'], method: ['#8250DF', '#D2A8FF'], property: ['#1F2328', '#E6EDF3']
}
for (const dark of [false, true]) {
  const background = dark ? '#0D1117' : '#FFFFFF'
  assert.equal(syntax.syntaxBackground(dark), background)
  for (const [role, colors] of Object.entries(expected)) {
    const color = syntax.syntaxColor(role, dark)
    assert.equal(color, colors[dark ? 1 : 0], role)
    const values = [luminance(color), luminance(background)].sort((a, b) => a - b)
    assert.ok((values[1] + 0.05) / (values[0] + 0.05) >= 4.5, role + ' contrast on ' + background)
  }
}
console.log('syntax-check: ' + inputs.length + ' inputs; strict TypeScript, compiler lexical parity, Python/ArkTS and palettes passed')
