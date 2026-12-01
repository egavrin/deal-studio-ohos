'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '../../entry/src/main/ets')
const read = file => fs.readFileSync(path.join(root, file), 'utf8')
const view = read('components/VeraSourceView.ets')
const generate = read('pages/GeneratePage.ets')
const project = read('pages/ProjectPage.ets')
const chat = read('pages/ChatPage.ets')
const compact = source => source.replace(/\s+/g, ' ').trim()
function includes(source, expected, message) {
  assert.ok(compact(source).includes(compact(expected)), message)
}
function section(source, start, end) {
  const first = source.indexOf(start)
  assert.ok(first >= 0, start)
  const last = source.indexOf(end, first + start.length)
  assert.ok(last > first, end)
  return source.slice(first, last)
}

assert.match(view, /import\s*\{\s*highlightVera,\s*SyntaxSpan,\s*syntaxBackground,\s*syntaxBold,\s*syntaxColor\s*\}\s*from '\.\.\/vera\/VeraSyntax'/)
assert.doesNotMatch(view, /AppStyle|app\./, 'source foreground and background are independent of the shell')
assert.match(view, /@Component\s+export struct VeraSourceView\s*\{/)
assert.match(view, /@Prop\s+@Watch\('refresh'\)\s+source: string = ''/)
assert.match(view, /@Prop\s+textSize: number = 12/)
assert.match(view, /@Prop\s+wrap: boolean = false/)
assert.match(view, /@Prop\s+selectable: boolean = false/)
assert.match(view, /@Prop\s+dark: boolean = false/)
assert.match(view, /@State\s+spans: SyntaxSpan\[\] = \[\]/)
assert.match(view, /aboutToAppear\(\): void\s*\{\s*this\.refresh\(\)\s*\}/)
assert.match(view, /refresh\(\): void\s*\{\s*this\.spans = highlightVera\(this\.source\)\s*\}/)
assert.equal((view.match(/highlightVera\(/g) || []).length, 1, 'scan only in refresh')
const build = view.slice(view.indexOf('  build() {'))
assert.doesNotMatch(build, /highlightVera\(/, 'build reuses cached spans')
assert.equal((build.match(/\bText\(/g) || []).length, 1, 'one Text owns all inline spans')
assert.equal((build.match(/\bSpan\(/g) || []).length, 1)
includes(build, `Text() {
  ForEach(this.spans, (span: SyntaxSpan) => {
    Span(this.source.substring(span.start, span.end))
      .fontColor(syntaxColor(span.role, this.dark))
      .fontWeight(syntaxBold(span.role) ? FontWeight.Medium : FontWeight.Normal)
  }`, 'every UTF16 slice, including whitespace, is rendered verbatim')
assert.match(build, /\(span: SyntaxSpan\) => span\.start\.toString\(\).*span\.end\.toString\(\).*span\.role.*this\.source\.substring\(span\.start, span\.end\)/,
  'keys distinguish repeated tokens and edits at the same offsets')
includes(build, `.fontSize(this.textSize)
  .fontFamily('monospace')
  .fontColor(syntaxColor('plain', this.dark))
  .backgroundColor(syntaxBackground(this.dark))
  .width(this.wrap ? '100%' : undefined)
  .copyOption(this.selectable ? CopyOptions.LocalDevice : CopyOptions.None)`, 'Text itself receives sizing, palette, width and selection')
assert.equal((view.match(/\.backgroundColor\(syntaxBackground\(this.dark\)\)/g) || []).length, 1,
  'source view owns the official background for either palette')
assert.doesNotMatch(view, /\.(?:trim|split|replace|filter|padding|maxLines|textOverflow)\(/,
  'no source changes, truncation or page-owned padding')
assert.doesNotMatch(view, /(?:colorMode|setColorMode|systemTheme|@StorageLink)/, 'no automatic system theme changes')

for (const [name, page, source] of [
  ['Generate', generate, 'this.compiledSource'],
  ['Project', project, 'this.viewedSource'],
  ['Chat', chat, 'this.msg.source']
]) {
  includes(page, "import { VeraSourceView } from '../components/VeraSourceView'", name + ' imports reusable view')
  includes(page, "import { syntaxBackground } from '../vera/VeraSyntax'", name + ' imports shared source background')
  assert.equal((page.match(/\.backgroundColor\(syntaxBackground\(\)\)/g) || []).length, 1,
    name + ' applies the official background only to its source scroll region')
  assert.equal((page.match(/\bVeraSourceView\(\{/g) || []).length, 1, name + ' replaces only one source renderer')
  assert.ok(!page.includes('Text(' + source + ')'), name + ' has no remaining plain source Text')
}

const details = section(generate, '  detailsPanel() {', '  modelCard() {')
includes(details, `copyText(this.getUIContext(), this.compiledSource)`, 'Generate copy keeps original source')
includes(details, `Scroll() {
  Column() {
    VeraSourceView({ source: this.compiledSource })
  }
  .alignItems(HorizontalAlign.Start)
  .padding(10)
}
.scrollable(ScrollDirection.Horizontal)
.scrollBar(BarState.Off)
.align(Alignment.TopStart)
.width('100%')
.backgroundColor(syntaxBackground())
.borderRadius(10)`, 'Generate preserves intrinsic horizontal width, wrapper padding and source-only background')

const dialog = section(project, '  sourceDialog() {', '  renameDialog() {')
includes(dialog, `copyText(this.getUIContext(), this.viewedSource)`, 'Project copy keeps original source')
includes(dialog, `Scroll() {
  VeraSourceView({ source: this.viewedSource })
}
.scrollable(ScrollDirection.Horizontal)
.scrollBar(BarState.Off)
.align(Alignment.TopStart)
.width('100%')
.backgroundColor(syntaxBackground())`, 'Project preserves intrinsic horizontal width without source padding')
includes(dialog, `.padding(18)
.backgroundColor(app.surface)
.borderRadius(14)`, 'Project dialog decoration is unchanged')

const bubble = section(chat, 'struct MessageBubble {', 'class ChatPageParams')
includes(bubble, `if (this.showStats && this.msg.role === 'assistant' && this.msg.source.length > 0)`, 'Chat source visibility is unchanged')
includes(bubble, `if (this.showCode) {
  Scroll() {
    VeraSourceView({ source: this.msg.source, textSize: 11, wrap: true, selectable: true })
  }
  .width('100%')
  .constraintSize({ maxHeight: 420 })
  .scrollBar(BarState.Auto)
  .backgroundColor(syntaxBackground())`, 'Chat retains wrapped full-width selectable 11pt code without source padding')
includes(bubble, `.padding(10)
.backgroundColor(app.surface)
.borderRadius(10)`, 'Chat bubble decoration is unchanged')
for (const page of [details, dialog, bubble]) {
  assert.doesNotMatch(page, /VeraSourceView\(\{[^}]*dark:/, 'shell uses the default light palette')
}

console.log('syntax-view-check: lifecycle, cached spans, inline source fidelity and three page integrations passed (source assertions only)')
