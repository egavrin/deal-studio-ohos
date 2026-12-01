'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require(process.env.VERA_TYPESCRIPT_PATH || 'typescript')
const {loadVera, sourceRoot} = require('./source-loader')
const disk = new Map(), handles = new Map(), operations = []
let nextFd = 1, failIo = false, failRename = false, writeLimit = Infinity, writeBudget = Infinity, failTruncate = false
function check() { if (failIo) throw Error('fixture IO failure') }
const fileIo = {
  OpenMode: {CREATE: 1, WRITE_ONLY: 2, TRUNC: 4, APPEND: 8},
  mkdirSync() { check() },
  statSync(p) {
    check()
    if (typeof p === 'number') return {size: handles.get(p).bytes.length}
    if (!disk.has(p)) throw Error('missing')
    return {size: Buffer.byteLength(disk.get(p))}
  },
  readTextSync(p) { check(); if (!disk.has(p)) throw Error('missing'); return disk.get(p) },
  openSync(p, flags) {
    check(); const fd = nextFd++
    if (flags & 4 || !disk.has(p)) disk.set(p, '')
    handles.set(fd, {path: p, bytes: Buffer.from(disk.get(p))})
    return {fd}
  },
  writeSync(fd, text) {
    check()
    const handle = handles.get(fd), bytes = Buffer.from(text)
    const written = Math.min(bytes.length, writeLimit, writeBudget)
    handle.bytes = Buffer.concat([handle.bytes, bytes.subarray(0, written)])
    disk.set(handle.path, handle.bytes.toString())
    writeBudget -= written
    operations.push(['write', handle.path])
    return written
  },
  truncateSync(fd, size) {
    check(); if (failTruncate) throw Error('truncate unavailable')
    const handle = handles.get(fd)
    handle.bytes = handle.bytes.subarray(0, size)
    disk.set(handle.path, handle.bytes.toString())
  },
  closeSync(file) { handles.delete(file.fd) },
  renameSync(from, to) {
    check(); if (failRename) throw Error('rename unavailable')
    assert(disk.has(from)); disk.set(to, disk.get(from)); disk.delete(from); operations.push(['rename', from, to])
  }
}
let nativeGenerate = () => { throw Error('unconfigured native fixture') }
globalThis.__veraModules = {
  '@kit.CoreFileKit': {fileIo},
  '@kit.ArkTS': {util: {
    TextEncoder: class { encodeInto(text) { return new TextEncoder().encode(text) } },
    TextDecoder: {create(encoding) {
      const decoder = new TextDecoder(encoding)
      return {decodeToString(bytes, options) {
        return decoder.decode(bytes, options)
      }}
    }}
  }},
  'libllama.so': {default: {llamaInit: () => true, llamaGenerate: (...args) => nativeGenerate(...args), llamaStop() {}, llamaFree() {}}}
}
const {GenerationMonitor, GenerationEnd, generationMonitor, redactGenerationError} = loadVera('GenerationMonitor')
const {SettingsStore, settings} = loadVera('SettingsStore')
const {DeepSeekEngine} = loadVera('DeepSeekEngine')
const {LlamaEngine, LlamaConfig, GenerateRequest} = loadVera('LlamaEngine')
const {OperationController} = loadVera('OperationCancellation')
const root = '/fixture/vera'
const logPath = stem => root + '/' + stem + '-live.jsonl'
const events = stem => (disk.get(logPath(stem)) || '').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
const forId = (stem, id) => events(stem).filter(e => e.id === id)
const success = () => Object.assign(new GenerationEnd(), {finish: 'stop'})
function assertSequence(records) {
  assert.equal(records[0].event, 'begin')
  assert.equal(records.at(-1).event, 'end')
  assert.deepEqual(records.map(e => e.seq), records.map((_, index) => index))
}
function failStringify(predicate, operation) {
  const stringify = JSON.stringify
  try {
    JSON.stringify = function(value, ...args) {
      if (predicate(value)) throw Error('fixture serialization failure')
      return stringify(value, ...args)
    }
    return operation()
  } finally { JSON.stringify = stringify }
}
const wait = () => new Promise(resolve => setImmediate(resolve))
async function until(predicate) {
  const deadline = Date.now() + 1000
  while (!predicate()) { assert(Date.now() < deadline, 'request starts promptly'); await wait() }
}
function observed(promise) { return promise.then(value => ({value}), error => ({error})) }
function sse(delta, finish = null, usage) {
  return 'data: ' + JSON.stringify({choices: [{delta, finish_reason: finish}], ...(usage ? {usage} : {})}) + '\n\n'
}
const clients = []
globalThis.__veraHttp = () => {
  let emit, queued, resolve, reject
  const pending = new Promise((yes, no) => { resolve = yes; reject = no })
  const client = {
    destroyed: 0, detached: 0,
    on(_event, callback) { emit = queued = callback },
    off() { client.detached++; emit = null }, destroy() { client.destroyed++ },
    requestInStream(_url, options) { client.body = JSON.parse(options.extraData); return pending },
    emit(text, late = false) {
      const bytes = typeof text === 'string' ? Buffer.from(text) : text
      ;(late ? queued : emit)(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
    },
    finish: (code = 200) => resolve(code), reject
  }
  clients.push(client)
  return client
}

async function monitorContract() {
  const monitor = new GenerationMonitor()
  monitor.init('/fixture', 'deepseek')
  assert.deepEqual(JSON.parse(disk.get(root + '/generation-mode.json')), {version: 1, mode: 'deepseek'})
  assert(operations.some(op => op[0] === 'rename' && op[2] === root + '/generation-mode.json'))
  const realNow = Date.now
  try {
    Date.now = () => 1000
    const timed = monitor.begin('cloud', 'plan', 'model', '1', 'timed')
    Date.now = () => 1025
    timed.end(success())
    assert.equal(forId('cloud', timed.id).at(-1).elapsed_ms, 25)
  } finally { Date.now = realNow }
  const a = monitor.begin('cloud', 'plan', 'model', '1', 'system\nuser café', 12)
  assert.equal(disk.get(root + '/cloud-prompt.txt'), 'system\nuser café')
  assert.equal(events('cloud').at(-1).budget, 12)
  a.delta('reasoning', 'think')
  assert.equal(forId('cloud', a.id).length, 1)
  await new Promise(resolve => setTimeout(resolve, 130))
  assert.equal(forId('cloud', a.id).at(-1).channel, 'reasoning')
  a.delta('tool', 'x'.repeat(4096))
  assert.equal(forId('cloud', a.id).at(-1).channel, 'tool')
  a.delta('content', 'é'.repeat(2048))
  assert.equal(forId('cloud', a.id).at(-1).text, 'é'.repeat(2048), 'flush limit counts UTF-8 bytes')
  monitor.setMode('local')
  const b = monitor.begin('cloud', 'plan', 'model', '2', 'local planning')
  a.delta('content', 'old path'); b.delta('content', 'new path')
  b.end(success()); a.end(success()); a.fail('ignored'); a.delta('content', 'ignored')
  assert.equal(forId('cloud', a.id).filter(e => e.event === 'end').length, 1)
  assert.equal(forId('local', b.id)[0].source, 'cloud')
  assert.equal(forId('local', b.id).at(-1).input_tokens, undefined)
  assert.equal(forId('cloud', a.id).at(-2).text, 'old path')
  assert.notEqual(a.id, b.id)
  assert.match(a.id, /^\d+-[a-f\d]+-\d+$/)
  assert(Number.isFinite(Date.parse(forId('cloud', a.id)[0].time)))
  monitor.setMode('server')
  const c = monitor.begin('server', 'program rewrite', '', '3', 'server ask')
  c.cancel(); c.end(success())
  assert.equal(forId('server', c.id).at(-1).status, 'cancelled')
  assert.equal(disk.get(root + '/server-prompt.txt'), 'server ask')
  monitor.setMode('invalid')
  assert.equal(JSON.parse(disk.get(root + '/generation-mode.json')).mode, 'server')
  const secret = monitor.begin('server', 'request', '', '4', 'Authorization: Bearer fixture-auth\nsk-fixture_secret')
  secret.delta('content', 'Bearer fixture-auth sk-fixture_secret')
  secret.fail('Authorization: Bearer fixture-auth sk-fixture_secret')
  assert(!JSON.stringify(forId('server', secret.id)).includes('fixture-auth'))
  assert(!JSON.stringify(forId('server', secret.id)).includes('sk-fixture_secret'))
  assertSequence(forId('cloud', a.id))
  assertSequence(forId('local', b.id))
  assertSequence(forId('server', c.id))
  assertSequence(forId('server', secret.id))
  const hugePrompt = '\u0000'.repeat(300000) + '😀'
  const huge = monitor.begin('server', 'request', 'model', '8', hugePrompt)
  huge.delta('invalid', 'ignored'); huge.delta('content', '')
  huge.delta('content', '😀'.repeat(140000))
  huge.end(Object.assign(success(), {input_tokens: NaN, cached_tokens: Infinity, output_tokens: -1}))
  const hugeEvents = forId('server', huge.id)
  assertSequence(hugeEvents)
  assert.equal(hugeEvents[0].prompt.length, 262144)
  assert(hugeEvents[0].prompt.endsWith('\n[truncated]'))
  assert.equal(disk.get(root + '/server-prompt.txt'), hugePrompt, 'separate last prompt remains complete')
  assert(hugeEvents.every(e => Buffer.byteLength(JSON.stringify(e)) < 2 * 1024 * 1024))
  assert.equal(hugeEvents.filter(e => e.event === 'delta').map(e => e.text).join(''), '😀'.repeat(140000))
  assert.equal(hugeEvents.at(-1).input_tokens, undefined)
  assert.equal(hugeEvents.at(-1).cached_tokens, undefined)
  assert.equal(hugeEvents.at(-1).output_tokens, undefined)
  const opaque = 'opaque"key\\with\ncontrols'
  const exact = monitor.begin('server', 'request', 'model', '9', JSON.stringify([opaque]), undefined, opaque)
  exact.delta('content', opaque)
  exact.fail(opaque + 'x'.repeat(100000))
  assertSequence(forId('server', exact.id))
  assert(!JSON.stringify(forId('server', exact.id)).includes('opaque'))
  assert(!disk.get(root + '/server-prompt.txt').includes('opaque'))
  assert(forId('server', exact.id).at(-1).error.length <= 2048)
  disk.set(logPath('server'), ' '.repeat(4 * 1024 * 1024))
  const rotated = monitor.begin('server', 'request', '', '5', 'next')
  assert.equal(Buffer.byteLength(disk.get(logPath('server') + '.1')), 4 * 1024 * 1024)
  disk.set(logPath('server'), disk.get(logPath('server')) + ' '.repeat(4 * 1024 * 1024))
  const overlap = monitor.begin('server', 'request', '', '6', 'overlap')
  assert.equal(disk.get(logPath('server') + '.1').trim(), '', 'no rotation during active requests')
  rotated.end(success()); overlap.end(success())
  const again = monitor.begin('server', 'request', '', '7', 'again')
  assert(disk.get(logPath('server') + '.1').includes(rotated.id))
  again.end(success())
  const marker = disk.get(root + '/generation-mode.json')
  failRename = true
  monitor.setMode('local')
  assert.equal(disk.get(root + '/generation-mode.json'), marker, 'failed rename leaves old complete descriptor')
  failRename = false
  failIo = true
  assert.doesNotThrow(() => {
    monitor.init('/unwritable', 'deepseek')
    const failed = monitor.begin('cloud', 'plan', 'model', '1', 'prompt')
    failed.delta('content', 'x'.repeat(4096)); failed.fail('failure'); failed.cancel()
  })
  failIo = false
  assert.equal(handles.size, 0)
  const short = new GenerationMonitor()
  short.init('/short', 'deepseek')
  writeLimit = 1
  const shortLog = short.begin('cloud', 'plan', 'model', '1', 'café 😀')
  shortLog.delta('content', 'é😀'); shortLog.end(success())
  writeLimit = Infinity
  const shortPath = '/short/vera/cloud-live.jsonl'
  const shortEvents = disk.get(shortPath).trim().split('\n').map(line => JSON.parse(line))
  assertSequence(shortEvents)
  assert.equal(shortEvents[1].text, 'é😀', 'short writes preserve split UTF-8 bytes')
  const preserved = disk.get('/short/vera/generation-mode.json')
  writeBudget = 7
  short.setMode('local')
  writeBudget = Infinity
  assert.equal(disk.get('/short/vera/generation-mode.json'), preserved)
  short.setMode('deepseek')
  const interrupted = short.begin('cloud', 'plan', 'model', '2', 'partial')
  const beforePartial = disk.get(shortPath)
  writeBudget = 13
  interrupted.delta('content', 'x'.repeat(4096))
  writeBudget = Infinity
  interrupted.end(success())
  assert.equal(disk.get(shortPath), beforePartial, 'partial append is rolled back and failed request disabled')
  const retry = short.begin('cloud', 'plan', 'model', '3', 'recovered')
  retry.cancel()
  assert.equal(JSON.parse(disk.get(shortPath).trim().split('\n').at(-1)).id, retry.id,
    'next idle request resumes logging after a transient failure')
  const corrupt = new GenerationMonitor(); corrupt.init('/corrupt', 'deepseek')
  const corruptLog = corrupt.begin('cloud', 'plan', 'model', '1', 'partial')
  failTruncate = true; writeBudget = 13
  corruptLog.delta('content', 'x'.repeat(4096))
  const partial = disk.get('/corrupt/vera/cloud-live.jsonl')
  failTruncate = false; writeBudget = Infinity
  corruptLog.cancel()
  const afterCorruption = corrupt.begin('cloud', 'plan', 'model', '2', 'recovered')
  afterCorruption.cancel()
  assert.equal(disk.get('/corrupt/vera/cloud-live.jsonl.1'), partial, 'archive an unrepairable partial tail before recovery')
  const freshEvents = disk.get('/corrupt/vera/cloud-live.jsonl').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(freshEvents.map(event => event.id), [afterCorruption.id, afterCorruption.id])
  const serial = new GenerationMonitor(); serial.init('/serialize', 'deepseek')
  assert.doesNotThrow(() => failStringify(() => true, () => {
    serial.init('/serialize', 'local'); serial.setMode('deepseek')
    const log = serial.begin('cloud', 'plan', 'model', '1', 'prompt')
    log.delta('content', 'delta'); log.end(success()); log.cancel()
  }))
  assert.equal(serial.active.size, 0, 'serialization failure still releases request ownership')
  const badEnd = serial.begin('cloud', 'plan', 'model', '3', 'end failure')
  failStringify(value => value?.event === 'end', () => badEnd.end(success()))
  assert.equal(serial.active.size, 0, 'failed end serialization releases ownership')
  const afterEndFailure = disk.get('/serialize/vera/cloud-live.jsonl')
  badEnd.cancel(); badEnd.delta('content', 'ignored')
  assert.equal(disk.get('/serialize/vera/cloud-live.jsonl'), afterEndFailure, 'failed end stays terminal')
  const recovered = serial.begin('cloud', 'plan', 'model', '2', 'recovered')
  failStringify(e => e?.event === 'delta', () => recovered.delta('content', 'lost'))
  recovered.delta('content', 'kept'); recovered.end(success())
  const recoveredEvents = disk.get('/serialize/vera/cloud-live.jsonl').trim().split('\n').map(line => JSON.parse(line)).filter(e => e.id === recovered.id)
  assertSequence(recoveredEvents)
  assert.equal(recoveredEvents[1].text, 'kept')
  assert.equal(handles.size, 0)
}

function assembledSourceContract() {
  const monitor = new GenerationMonitor()
  const dir = '/assembled/vera'
  monitor.init('/assembled', 'server')
  const records = stem => (disk.get(dir + '/' + stem + '-live.jsonl') || '').trim().split('\n').filter(Boolean).map(JSON.parse)
  const key = 'opaque"assembled\\key\ncredential'
  for (const [mode, stem] of [['deepseek', 'cloud'], ['local', 'local'], ['server', 'server']]) {
    monitor.setMode(mode === 'server' ? 'local' : 'server')
    const marker = disk.get(dir + '/generation-mode.json')
    const prompt = 'last model prompt ' + stem + ' ' + key
    monitor.begin(stem, 'plan', 'model', '1', prompt, undefined, key, mode).end(success())
    const promptPath = dir + '/' + stem + '-prompt.txt'
    const savedPrompt = disk.get(promptPath)
    assert.equal(savedPrompt, 'last model prompt ' + stem + ' [redacted]')
    const promptWrites = () => operations.filter(op => op[0] === 'write' && op[1] === promptPath + '.tmp').length
    const beforePromptWrites = promptWrites()
    const count = records(stem).length
    const source = 'fn view() { return "café 😀" }\n' + 'let value = 1\n'.repeat(24000)
    assert(source.length > 200000)
    assert.equal(monitor.publishSource(source, mode, key), undefined)
    const emitted = records(stem).slice(count)
    assertSequence(emitted)
    assert.equal(emitted.filter(e => e.event === 'begin').length, 1)
    assert.equal(emitted.filter(e => e.event === 'end').length, 1)
    assert.equal(emitted[0].kind, 'assembled source')
    assert.equal(emitted[0].source, stem)
    assert.equal(emitted[0].model, '')
    assert.equal(emitted[0].turn, '')
    assert.equal(emitted[0].prompt, '')
    assert.equal(emitted[0].budget, undefined)
    assert.equal(emitted.filter(e => e.event === 'delta').map(e => e.text).join(''), source)
    assert(emitted.filter(e => e.event === 'delta').every(e => e.channel === 'content' && e.text.length <= 262144))
    assert.equal(emitted.at(-1).finish, 'stop')
    assert.equal(emitted.at(-1).status, undefined)
    assert.equal(disk.get(dir + '/generation-mode.json'), marker)
    assert.equal(monitor.active.size, 0)
    const redactedStart = records(stem).length
    monitor.publishSource('before ' + key + '\n' + JSON.stringify(key) + '\nsk-fixture_secret\nBearer fixture-token\nafter', mode, key)
    const redacted = records(stem).slice(redactedStart)
    assertSequence(redacted)
    assert.equal(redacted.filter(e => e.channel === 'content').map(e => e.text).join(''),
      'before [redacted]\n"[redacted]"\n[redacted]\n[redacted]\nafter')
    assert(!JSON.stringify(redacted).includes('credential'))
    assert.equal(disk.get(promptPath), savedPrompt, 'assembled source preserves the last model prompt')
    assert.equal(promptWrites(), beforePromptWrites, 'assembled source never rewrites the prompt file')
  }
  const writes = operations.length
  for (const invalid of ['', 'cloud', '../escape']) monitor.publishSource('ignored', invalid)
  for (const mode of ['deepseek', 'local', 'server']) monitor.publishSource('', mode, key)
  assert.equal(operations.length, writes, 'invalid modes and empty sources never write')
  monitor.setMode('server')
  const log = monitor.begin('cloud', 'explicit route', '', '', '', undefined, '', 'deepseek')
  monitor.setMode('local')
  log.delta('content', 'bound to cloud'); log.end(success())
  assertSequence(records('cloud').filter(e => e.id === log.id))
  assert(!records('local').some(e => e.id === log.id))
  assert.equal(JSON.parse(disk.get(dir + '/generation-mode.json')).mode, 'local')
  const current = monitor.begin('local', 'default route', '', '', '')
  current.end(success())
  assertSequence(records('local').filter(e => e.id === current.id))
  for (const [mode, stem] of [['deepseek', 'cloud'], ['local', 'local'], ['server', 'server']]) {
    monitor.setMode(mode)
    const marker = disk.get(dir + '/generation-mode.json')
    for (const override of ['', 'cloud', '../escape', '/absolute', 'local/../../escape']) {
      const before = operations.length
      const fallback = monitor.begin('cloud', 'fallback route', '', '', 'fallback prompt', undefined, '', override)
      fallback.delta('content', 'safe route'); fallback.end(success())
      assertSequence(records(stem).filter(e => e.id === fallback.id))
      assert(operations.slice(before).every(op => op.slice(1).every(p => p.startsWith(dir + '/' + stem + '-'))),
        'invalid overrides only access the current known mode path')
      assert.equal(disk.get(dir + '/generation-mode.json'), marker)
    }
  }
  failIo = true
  try { assert.doesNotThrow(() => monitor.publishSource('still adopted', 'deepseek', key)) }
  finally { failIo = false }
  assert.doesNotThrow(() => failStringify(() => true, () => monitor.publishSource('still adopted', 'deepseek', key)))
  assert.equal(monitor.active.size, 0)
  for (const event of ['begin', 'delta', 'end']) {
    const savedPrompt = disk.get(dir + '/cloud-prompt.txt')
    assert.doesNotThrow(() => failStringify(value => value?.event === event,
      () => monitor.publishSource('still adopted', 'deepseek', key)))
    assert.equal(monitor.active.size, 0, event + ' serialization failure releases request ownership')
    assert.equal(disk.get(dir + '/cloud-prompt.txt'), savedPrompt)
    const before = records('cloud').length
    monitor.publishSource('recovered source', 'deepseek', key)
    const recovered = records('cloud').slice(before)
    assertSequence(recovered)
    assert.equal(recovered.filter(e => e.channel === 'content').map(e => e.text).join(''), 'recovered source')
  }
  assert.doesNotThrow(() => new GenerationMonitor().publishSource('uninitialized', 'local'))
}

function extractedPage(file, start, end, bindings) {
  const source = fs.readFileSync(path.join(sourceRoot, 'pages', file), 'utf8')
  const from = source.indexOf(start), to = source.indexOf(end, from + start.length)
  assert(from >= 0 && to > from)
  const compiled = ts.transpileModule('class Page {\n' + source.slice(from, to) + '\n}', {
    compilerOptions: {target: ts.ScriptTarget.ES2020}, reportDiagnostics: true
  })
  assert.equal(compiled.diagnostics.length, 0)
  return new Function(...Object.keys(bindings), compiled.outputText + '; return Page')(...Object.values(bindings))
}

function runLifecycleContract() {
  const monitor = new GenerationMonitor()
  monitor.init('/runs', 'deepseek')
  const records = stem => (disk.get('/runs/vera/' + stem + '-live.jsonl') || '').trim().split('\n').filter(Boolean).map(JSON.parse)
  const key = 'opaque"run\\key\ncredential'
  const realNow = Date.now
  try {
    Date.now = () => 1000
    const timed = monitor.startRun('timed', 'server')
    Date.now = () => 1042
    monitor.endRun(timed, 'accepted')
    assert.equal(records('server').at(-1).elapsed_ms, 42)
  } finally { Date.now = realNow }
  const a = monitor.startRun('first ' + key, 'local', key)
  const b = monitor.startRun('second', 'deepseek')
  const owner = new OperationController(a)
  const {PredicateCancellation} = loadVera('OperationCancellation')
  const forwarded = new PredicateCancellation(() => false, owner)
  assert.equal(forwarded.generationRun, a)
  assert.equal(new OperationController().generationRun, undefined)
  assert.deepEqual(records('local')[0], {event: 'run_begin', id: a.runId, title: 'first [redacted]', mode: 'local', source: 'local', time: records('local')[0].time})
  assert(Number.isFinite(Date.parse(records('local')[0].time)))
  monitor.setMode('server')
  const request = monitor.begin('cloud', 'plan', 'model', '1', 'prompt', undefined, key, 'server', forwarded)
  assert.equal(records('local').at(-1).run_id, a.runId)
  assert.equal(records('local').at(-1).mode, 'local')
  request.end(success())
  assert(!records('local').some(e => e.event === 'run_end'), 'model success is not run acceptance')
  assert.equal(monitor.active.get('/runs/vera/local-live.jsonl'), 1)
  monitor.endRun(a, 'failed', 'compile failed ' + key)
  monitor.endRun(a, 'accepted')
  assert.deepEqual(records('local').at(-1), {event: 'run_end', id: a.runId, outcome: 'failed', error: 'compile failed [redacted]', elapsed_ms: records('local').at(-1).elapsed_ms, time: records('local').at(-1).time})
  assert(records('local').at(-1).elapsed_ms >= 0)
  assert.equal(records('cloud').filter(e => e.event === 'run_end').length, 0, 'ending one overlap never ends the other')
  monitor.publishSource('accepted source', 'server', '', new OperationController(b))
  assert.equal(records('cloud').find(e => e.kind === 'assembled source').run_id, b.runId)
  monitor.endRun(b, 'accepted')
  assert.deepEqual(Object.keys(records('cloud').at(-1)).sort(), ['elapsed_ms', 'event', 'id', 'outcome', 'time'])
  const legacy = monitor.begin('server', 'legacy', '', '', '')
  legacy.cancel()
  assert.equal(records('server').find(e => e.id === legacy.id).run_id, undefined)
  assert(!JSON.stringify(records('local')).includes('credential'))
  assert(!JSON.stringify(a).includes('credential'))
  assert.equal(monitor.runs.size, 0)
  for (let i = 0; i < 300; i++) monitor.endRun(monitor.startRun('bounded', 'server'), 'cancelled')
  assert.equal(monitor.runs.size, 0, 'finished state is discarded, not retained indefinitely')
  assert.equal(monitor.active.size, 0)
  const retained = monitor.startRun('retain across idle requests', 'local')
  const retainedPath = '/runs/vera/local-live.jsonl'
  disk.set(retainedPath, disk.get(retainedPath) + ' '.repeat(4 * 1024 * 1024))
  const before = operations.length
  const first = monitor.begin('cloud', 'first', '', '', '', undefined, '', undefined, new OperationController(retained))
  first.end(success())
  const second = monitor.begin('cloud', 'retry', '', '', '', undefined, '', undefined, new OperationController(retained))
  second.end(success())
  assert(!operations.slice(before).some(op => op[0] === 'rename' && op[1] === retainedPath), 'open run prevents rotation between requests')
  monitor.endRun(retained, 'cancelled')
  const next = monitor.startRun('next', 'local')
  assert(disk.get(retainedPath + '.1').includes(retained.runId))
  monitor.endRun(next, 'accepted')
  failIo = true
  try {
    assert.doesNotThrow(() => monitor.endRun(monitor.startRun('safe ' + key, 'server', key), 'failed', key))
  } finally { failIo = false }
  for (const event of ['run_begin', 'run_end']) {
    failStringify(value => value?.event === event, () => {
      const context = monitor.startRun('safe ' + key, 'server', key)
      monitor.endRun(context, 'failed', key)
    })
    assert.equal(monitor.runs.size, 0)
    assert.equal(monitor.active.size, 0)
  }
  const multiple = monitor.startRun('credential history', 'server', key)
  const credentials = ['replacement-opaque-one', 'replacement-opaque-two']
  for (const credential of credentials) {
    monitor.begin('cloud', 'plan', '', '', '', undefined, credential, undefined, new OperationController(multiple)).end(success())
  }
  const state = monitor.runs.get(multiple.runId)
  assert.equal(state.credentials.size, 3)
  monitor.endRun(multiple, 'failed', [key, ...credentials].join(' '))
  assert.equal(records('server').at(-1).error, '[redacted] [redacted] [redacted]')
  assert.equal(state.credentials.size, 0, 'terminal releases transient credential history')
  const overflow = monitor.startRun('credential overflow', 'server', key)
  for (let i = 0; i < 80; i++) {
    monitor.begin('cloud', 'plan', '', '', '', undefined, 'overflow-opaque-' + i, undefined, new OperationController(overflow)).end(success())
  }
  assert.equal(monitor.runs.get(overflow.runId).credentials.size, 64)
  monitor.endRun(overflow, 'failed', key + ' overflow-opaque-0 overflow-opaque-79')
  assert.equal(records('server').at(-1).error, 'Request failed', 'overflow suppresses the complete error instead of evicting secrets')
  const redacted = failStringify(value => value === key, () => monitor.startRun(key, 'server', key))
  assert.equal(redacted.title, '')
  monitor.endRun(redacted, 'failed', key)
  assert.equal(monitor.runs.size, 0)
}

async function pageLifecycleContract() {
  generationMonitor.init('/page-runs', 'deepseek')
  const records = () => [...disk].filter(([p]) => p.startsWith('/page-runs/vera/') && p.endsWith('-live.jsonl'))
    .flatMap(([, text]) => text.trim().split('\n').filter(Boolean).map(JSON.parse))
  const ends = context => records().filter(e => e.id === context.runId && e.event === 'run_end')
  const Begin = extractedPage('GeneratePage.ets', '  private acceptedOperation?', '\n  private modelRequestHistory', {generationMonitor, settings, OperationController})
  const Adopt = extractedPage('GeneratePage.ets', '  private acceptRequest(', '\n  /**', {generationMonitor, settings})
  const page = Object.assign(new Begin(), {activeOperation: new OperationController(), mode: 'local', runId: 1,
    settleQuestion() {}, finishMetrics() {}, originLabel: () => '', copyMetrics: x => x, metricTotals: {}, compiledSource: 'compiled',
    pendingHistory: '', pendingRequest: '', genStartTime: Date.now()})
  page.acceptRequest = Adopt.prototype.acceptRequest
  const old = page.beginOperation('old')
  const current = page.beginOperation('new')
  assert.equal(ends(old.generationRun)[0].outcome, 'cancelled')
  page.failOperation(old, 'stale failure')
  page.acceptRequest(old)
  assert.equal(ends(current.generationRun).length, 0, 'stale work cannot finish the replacement')
  page.mode = 'server'
  page.acceptRequest(current)
  assert.equal(ends(current.generationRun)[0].outcome, 'accepted')
  assert.equal(page.acceptedOperation, current)
  assert.equal(records().find(e => e.kind === 'assembled source').run_id, current.generationRun.runId)
  const failed = page.beginOperation('compile failure')
  page.failOperation(failed, 'compile failed')
  assert.equal(ends(failed.generationRun)[0].outcome, 'failed')
  assert.equal(page.generating, false)
  const Attempt = extractedPage('GeneratePage.ets', '  private async runAttempt(', '\n  /** The trace', {
    generationMonitor, GenerateRequest, AttemptMetrics: class {}, MAX_RETRIES: 3, MODE_DEEPSEEK: 'deepseek',
    appRefinementNote: () => '', repairPrompt: () => '', applyRepair: () => ({source: 'repaired', error: ''}),
    compileVeraSource: () => { throw Error('compile validation failed') }, CompileError: class extends Error {},
    logStep() {}, traceCompile() {}, layerOf: () => 'compile', codeOf: () => 'E1000'
  })
  for (const scenario of ['empty', 'request failure', 'compile retries']) {
    page.mode = 'deepseek'
    const operation = page.beginOperation(scenario)
    Object.assign(page, {attempt: 1, attempts: [], runId: page.runId + 1, cancelRequested: false, systemPrompt: '', uiSelected: [],
      makeWidget: false, previousSource: '', compiledSource: 'previous', failedSource: '', genStartTime: Date.now(),
      beginMetricAttempt() {}, metricWork: (_run, work) => work(), recordMetricResult() {}, addToProgram() {},
      traceEnd() {}, markMetricsPartial() {}, callCount: 0,
      async callModel() {
        this.callCount++
        assert.equal(ends(operation.generationRun).length, 0, 'retries keep the run open')
        if (scenario === 'request failure') throw Error('request failed')
        return {text: scenario === 'empty' ? '' : 'generated program', inputTokens: 1, outputTokens: 1, finishReason: 'stop'}
      }})
    page.runAttempt = Attempt.prototype.runAttempt
    await page.runAttempt('ask', '', operation)
    assert.equal(ends(operation.generationRun).length, 1)
    assert.equal(ends(operation.generationRun)[0].outcome, 'failed')
    assert.equal(page.callCount, scenario === 'compile retries' ? 3 : 1)
    assert.equal(page.compiledSource, 'previous')
  }
  const Structural = extractedPage('GeneratePage.ets', '  private async tryStructuralEdit(', '\n  private refineWithModel(', {
    generationMonitor, compositionFromJson: () => ({}), editComposition: async () => ({applied: false, composition: null, note: 'fallback'})
  })
  Object.assign(page, {mode: 'deepseek', prepareRequest() {}, resetRunMetrics() {}, genStartTime: Date.now(),
    refineWithModel(ask, operation) {
      assert.equal(ask, 'fallback ask')
      assert.equal(operation, this.activeOperation)
      assert.equal(ends(operation.generationRun).length, 0, 'structural fallback keeps the same run open')
      this.fallbackOperation = operation
    }})
  await Structural.prototype.tryStructuralEdit.call(page, 'fallback ask')
  assert(page.fallbackOperation)
  page.failOperation(page.fallbackOperation, 'fallback exhausted')
  const source = fs.readFileSync(path.join(sourceRoot, 'pages/ChatPage.ets'), 'utf8')
  const contextSource = source.slice(source.indexOf('class ChatRunContext'), source.indexOf('\n@Component\nexport struct ChatPage'))
  const compiled = ts.transpileModule(contextSource, {compilerOptions: {target: ts.ScriptTarget.ES2020}, reportDiagnostics: true})
  assert.equal(compiled.diagnostics.length, 0)
  const ChatRunContext = new Function(compiled.outputText + '; return ChatRunContext')()
  const Chat = extractedPage('ChatPage.ets', '  private createRun(', '\n  private stopChat()', {generationMonitor, settings, ChatRunContext})
  const chat = Object.assign(new Chat(), {nextRunId: 1, lifecycleGeneration: 1, activeRuns: [], disposed: false})
  const a = chat.createRun('chat old'), b = chat.createRun('chat overlap')
  a.pendingBuilds = 1
  a.replyFinished = true
  chat.releaseRunIfIdle(a)
  assert.equal(ends(a.generationRun).length, 0, 'reply completion waits for queued builds')
  a.failed = true; a.error = 'validation failed'; a.pendingBuilds = 0
  chat.releaseRunIfIdle(a); chat.releaseRunIfIdle(a)
  assert.equal(ends(a.generationRun).length, 1)
  assert.equal(ends(a.generationRun)[0].outcome, 'failed')
  assert.equal(ends(b.generationRun).length, 0)
  b.replyFinished = true; chat.releaseRunIfIdle(b)
  assert.equal(ends(b.generationRun)[0].outcome, 'accepted')
  const c = chat.createRun('cancel queued')
  c.pendingBuilds = 1
  chat.cancelActiveRuns()
  assert.equal(ends(c.generationRun)[0].outcome, 'cancelled')
  c.pendingBuilds = 0; c.replyFinished = true; chat.releaseRunIfIdle(c)
  assert.equal(ends(c.generationRun).length, 1)
  assert.equal(generationMonitor.runs.size, 0)
}

async function sourceIntegrationContract() {
  const generated = fs.readFileSync(path.join(sourceRoot, 'pages/GeneratePage.ets'), 'utf8')
  const chat = fs.readFileSync(path.join(sourceRoot, 'pages/ChatPage.ets'), 'utf8')
  assert.equal((generated.match(/generationMonitor\.publishSource\(/g) || []).length, 2)
  assert.equal((chat.match(/generationMonitor\.publishSource\(/g) || []).length, 1)
  assert.match(chat, /import \{ generationMonitor \} from '\.\.\/vera\/GenerationMonitor'/)
  generationMonitor.init('/adopted', 'server')
  settings.setApiKey('adoption-fixture-credential')
  const published = stem => (disk.get('/adopted/vera/' + stem + '-live.jsonl') || '').trim().split('\n').filter(Boolean).map(JSON.parse)
    .filter(e => e.event === 'begin' && e.kind === 'assembled source')
  const payload = (stem, id) => disk.get('/adopted/vera/' + stem + '-live.jsonl').trim().split('\n').map(JSON.parse)
    .filter(e => e.id === id && e.channel === 'content').map(e => e.text).join('')
  const Adopt = extractedPage('GeneratePage.ets', '  private acceptRequest(', '\n  /**', {generationMonitor, settings})
  for (const [mode, stem] of [['deepseek', 'cloud'], ['local', 'local'], ['server', 'server']]) {
    const operation = new OperationController(generationMonitor.startRun('ask', mode, settings.getApiKey()))
    const page = Object.assign(new Adopt(), {activeOperation: operation, pendingHistory: 'history', pendingRequest: 'ask', pendingBase: {}, compositionJson: 'composition',
      genStartTime: Date.now(), runId: 42, metricTotals: {}, compiledSource: 'assembled ' + mode + ' adoption-fixture-credential', mode,
      originLabel: () => 'origin', finishMetrics(run) { assert.equal(run, 42); this.finished = true },
      copyMetrics(metrics) { assert(this.finished); return metrics }})
    const count = published(stem).length
    page.acceptRequest(operation)
    assert.equal(published(stem).length, count + 1)
    assert.equal(payload(stem, published(stem).at(-1).id), 'assembled ' + mode + ' [redacted]')
    assert.equal(page.compiledSource, 'assembled ' + mode + ' adoption-fixture-credential')
    assert.equal(page.acceptedRequest, 'ask')
    assert.equal(page.requestHistory, 'history')
    assert.equal(page.acceptedBase, page.pendingBase)
    assert.equal(page.acceptedMetrics, page.metricTotals)
    assert.equal(page.acceptedComposition, 'composition')
    assert.equal(page.acceptedOrigin, 'origin')
    failIo = true
    try { assert.doesNotThrow(() => page.acceptRequest(operation)) }
    finally { failIo = false }
    assert.equal(page.compiledSource, 'assembled ' + mode + ' adoption-fixture-credential')
  }
  let compiledError = false, smokeError = '', cards = 1, baseSource = 'base widget', next = 'carried final program'
  const Keep = extractedPage('GeneratePage.ets', '  private keepWidget()', '\n  private isSaved()', {
    generationMonitor, settings, OperationController, store: {getVersion: () => ({source: baseSource})},
    hasWidgetFunction: text => text.includes('widget'), carryWidget: () => next,
    compileVeraSource() { if (compiledError) throw Error('fixture compilation'); return {vbc2: 'carried bytecode'} },
    smokeRun: () => smokeError
  })
  const keep = () => Object.assign(new Keep(), {baseVersionId: 'base', projectId: 'project', compiledSource: 'adopted program',
    generatedSource: 'adopted program', compiledVbc2: 'adopted bytecode', mode: 'local', readWidgetCards: () => cards})
  const count = published('local').length, kept = keep()
  assert.equal(kept.keepWidget(), false)
  assert.equal(published('local').length, count + 1)
  assert.equal(payload('local', published('local').at(-1).id), next)
  assert.equal(kept.compiledSource, next)
  assert.equal(kept.generatedSource, next)
  assert.equal(kept.compiledVbc2, 'carried bytecode')
  const acceptedContext = generationMonitor.startRun('accepted before carry', 'local')
  generationMonitor.endRun(acceptedContext, 'accepted')
  const carried = keep()
  carried.acceptedOperation = new OperationController(acceptedContext)
  carried.mode = 'server'
  const livePath = '/adopted/vera/local-live.jsonl'
  disk.set(livePath, disk.get(livePath) + ' '.repeat(4 * 1024 * 1024))
  carried.keepWidget()
  const preserved = disk.get(livePath).trim().split('\n').map(JSON.parse)
  assert(disk.get(livePath + '.1').includes(acceptedContext.runId), 'original run has rotated out')
  assert.deepEqual(preserved.map(e => e.event), ['run_begin', 'begin', 'delta', 'end', 'run_end'])
  assert.equal(preserved[0].title, 'Preserve widget')
  assert.equal(preserved[0].mode, 'local')
  assert.equal(preserved[1].run_id, preserved[0].id)
  assert.notEqual(preserved[0].id, acceptedContext.runId)
  assert.equal(preserved.at(-1).id, preserved[0].id)
  assert.equal(preserved.at(-1).outcome, 'accepted')
  assert.equal(carried.acceptedOperation.generationRun, acceptedContext, 'preservation never mutates the accepted run')
  assert(!preserved.some(e => e.run_id === acceptedContext.runId), 'no orphan link into an archived run')
  const keptWithoutIo = keep()
  failIo = true
  try { assert.equal(keptWithoutIo.keepWidget(), false) }
  finally { failIo = false }
  assert.equal(keptWithoutIo.compiledSource, next)
  assert.equal(keptWithoutIo.compiledVbc2, 'carried bytecode')
  for (const skipped of ['no cards', 'no widget', 'compile failure', 'smoke failure']) {
    cards = skipped === 'no cards' ? 0 : 1
    baseSource = skipped === 'no widget' ? 'base' : 'base widget'
    compiledError = skipped === 'compile failure'
    smokeError = skipped === 'smoke failure' ? 'invalid' : ''
    const before = published('local').length, page = keep()
    page.keepWidget()
    assert.equal(published('local').length, before)
    assert.equal(page.compiledSource, 'adopted program')
  }
  let routeResult, fallbackResult, buildRoute, buildFallback, chatMode, modeReads
  const chatSettings = {getMode() { modeReads++; return chatMode }, getApiKey: () => settings.getApiKey()}
  const Chat = extractedPage('ChatPage.ets', '  private queueBuild(', '\n  build()', {
    generationMonitor, settings: chatSettings, RouteRequest: class {}, MiniApp: class {},
    APP_FAILED: 'failed', APP_BUILDING: 'building', APP_READY: 'ready', OUTCOME_AGENT: 'agent', OUTCOME_NOT_BUILT: 'not-built',
    logMark() {}, logStep() {}, chatAgentRequest: () => ({}), appAgentHost: () => ({}),
    buildScreen: async () => buildRoute ? buildRoute() : routeResult,
    recordChatAgent(agent, _context, composed) { Object.assign(composed, agent) },
    buildMiniApp: async () => buildFallback ? buildFallback() : fallbackResult
  })
  const chatScenarios = ['agent', 'fallback', 'agent without IO', 'fallback without IO', 'not built', 'failed', 'throw', 'stale route', 'stale fallback', 'invalidated', 'queued stale']
  const chatCases = [['deepseek', 'cloud'], ['local', 'local'], ['server', 'server']].flatMap(([mode, stem]) =>
    [false, true].flatMap(changeMode => chatScenarios.map(scenario => ({mode, stem, changeMode, scenario}))))
  for (const {mode, stem, changeMode, scenario} of chatCases) {
    buildRoute = null; buildFallback = null
    chatMode = mode; modeReads = 0
    generationMonitor.setMode(mode)
    let marker = disk.get('/adopted/vera/generation-mode.json')
    const run = {pendingBuilds: 0, active: true, generationRun: generationMonitor.startRun('ask', mode)}, msg = {appState: 'building', source: ''}
    const page = Object.assign(new Chat(), {buildQueue: Promise.resolve(), skillPrompt: '', isRunActive: r => r.active,
      loadResources: async () => {
        if (changeMode) {
          chatMode = mode === 'server' ? 'local' : 'server'
          generationMonitor.setMode(chatMode)
          marker = disk.get('/adopted/vera/generation-mode.json')
        }
      }, scrollDown() {}, persist() { this.persisted = true }, releaseRunIfIdle() { this.released = true }})
    routeResult = scenario.startsWith('agent') ? {kind: 'agent', agent: {source: 'agent assembled program', vbc2: 'agent bytecode', stats: []}} :
      {kind: scenario === 'not built' ? 'not-built' : 'fallback', agent: null, reason: 'fixture'}
    fallbackResult = {source: 'fallback assembled program', vbc2: 'fallback bytecode', error: scenario === 'failed' ? 'fixture failed' : '', stats: []}
    if (scenario === 'throw') buildRoute = () => { throw Error('fixture route failed') }
    if (scenario === 'stale route') buildRoute = () => { run.active = false; return routeResult }
    if (scenario === 'stale fallback') buildFallback = () => { run.active = false; return fallbackResult }
    if (scenario === 'invalidated') buildFallback = () => { msg.appState = 'failed'; return fallbackResult }
    if (scenario === 'queued stale') run.active = false
    const before = Object.fromEntries(['cloud', 'local', 'server'].map(route => [route, published(route).length]))
    const withoutIo = scenario.endsWith('without IO')
    failIo = withoutIo
    try {
      page.queueBuild(msg, {source: '', originalRequest: 'ask', parentMessageId: 0}, run)
      await page.buildQueue
    } finally { failIo = false }
    const success = scenario.startsWith('agent') || scenario.startsWith('fallback')
    for (const route of ['cloud', 'local', 'server']) {
      assert.equal(published(route).length, before[route] + (route === stem && success && !withoutIo ? 1 : 0),
        `${mode} ${changeMode} ${scenario}: ${route}`)
    }
    assert.equal(modeReads, 0, 'queued builds inherit their turn mode instead of reading mutable settings')
    generationMonitor.endRun(run.generationRun, 'accepted')
    assert.equal(disk.get('/adopted/vera/generation-mode.json'), marker, 'publication never changes the global mode marker')
    if (success) {
      if (!withoutIo) assert.equal(payload(stem, published(stem).at(-1).id), msg.source)
      assert.equal(msg.appState, 'ready')
      assert.equal(msg.vbc2, (scenario.startsWith('agent') ? 'agent' : 'fallback') + ' bytecode')
      assert.equal(page.persisted, true)
    }
    assert.equal(run.pendingBuilds, 0)
    assert.equal(page.released, true)
  }
}

async function streamRedactionContract() {
  const monitor = new GenerationMonitor()
  monitor.init('/stream', 'deepseek')
  const streamPath = '/stream/vera/cloud-live.jsonl'
  const records = log => (disk.get(streamPath) || '').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(e => e.id === log.id)
  const output = (log, channel = 'content') => records(log).filter(e => e.event === 'delta' && e.channel === channel).map(e => e.text).join('')
  const begin = key => monitor.begin('cloud', 'plan', 'model', '1', '', undefined, key)
  const terminal = (log, method) => method === 'end' ? log.end(success()) : method === 'fail' ? log.fail('fixture failure') : log.cancel()
  const key = 'opaque-fixture-credential_42'
  const cases = [
    [key, key, '[redacted]'],
    ['opaque"key\\with\ncontrols', 'opaque"key\\with\ncontrols', '[redacted]'],
    ['opaque"key\\with\ncontrols', JSON.stringify('opaque"key\\with\ncontrols').slice(1, -1), '[redacted]'],
    ['', 'sk-fixture_secret-42', '[redacted]'],
    ['', 'Bearer fixture-secret', '[redacted]'],
    ['', 'bAsIc fixture-secret', '[redacted]'],
    ['', 'Authorization: fixture-secret', '[redacted]'],
    ['', 'AUTHORIZATION = Bearer fixture-secret', '[redacted]'],
    ['', '"authorization": "Bearer fixture-secret"', '"[redacted]"'],
    ['', "authorization='fixture-secret'", "[redacted]'"]
  ]
  for (const [credential, text, expected] of cases) {
    for (let boundary = 1; boundary < text.length; boundary++) {
      for (const method of ['end', 'fail', 'cancel']) {
        const log = begin(credential)
        log.delta('content', text.slice(0, boundary)); log.flush()
        assert(!output(log).includes('fixture-secret'))
        log.delta('content', text.slice(boundary)); log.flush()
        terminal(log, method)
        const safe = output(log)
        assert.equal(safe, expected, `${text} split ${boundary}`)
        assert(!safe.includes(credential || 'fixture-secret'), `${text} split ${boundary}: ${safe}`)
        assert(!safe.includes('fixture_secret'))
        assertSequence(records(log))
      }
    }
  }
  const normal = 'record State { value: Int }\nfn view() { let basic = "basket"; let author = "authoritative"; let snake = "skate"; let x = "café 😀"; return ui.Text(x) }\n'
  for (let boundary = 1; boundary < normal.length; boundary++) {
    const log = begin(key)
    log.delta('content', normal.slice(0, boundary)); log.flush()
    log.delta('content', normal.slice(boundary)); log.end(success())
    assert.equal(output(log), normal, `source fidelity at split ${boundary}`)
    assertSequence(records(log))
  }
  const characterwise = begin(key)
  for (const ch of normal) { characterwise.delta('content', ch); characterwise.flush() }
  characterwise.end(success())
  assert.equal(output(characterwise), normal)
  for (const text of ['Bearer fixture-secret', 'Authorization: fixture-secret', 'sk-fixture_secret-42']) {
    const log = begin(key)
    for (const ch of text) { log.delta('content', ch); log.flush() }
    log.end(success())
    assert.equal(output(log), '[redacted]', 'one-character chunks preserve generic redaction state')
  }
  for (const method of ['end', 'fail', 'cancel']) {
    const log = begin(key)
    log.delta('content', 'Authorization: fixture-secret')
    terminal(log, method)
    const complete = disk.get(streamPath)
    await new Promise(resolve => setTimeout(resolve, 130))
    assert.equal(disk.get(streamPath), complete, 'terminal redaction cancels pending timer')
  }
  const channels = begin(key)
  channels.delta('content', key.slice(0, 10))
  channels.delta('reasoning', 'unrelated reasoning')
  channels.delta('tool', 'sk-')
  channels.flush()
  assert.equal(output(channels, 'content'), '')
  channels.delta('content', key.slice(10))
  channels.delta('tool', 'tool-secret ')
  channels.delta('reasoning', ' more')
  channels.cancel()
  assert.equal(output(channels), '[redacted]')
  assert.equal(output(channels, 'reasoning'), 'unrelated reasoning more')
  assert.equal(output(channels, 'tool'), '[redacted] ')
  const other = begin(key)
  other.delta('content', 'Bearer ')
  const independent = begin(key)
  independent.delta('content', 'ordinary code'); independent.end(success())
  other.delta('content', 'hidden'); other.cancel()
  assert.equal(output(independent), 'ordinary code')
  assert.equal(output(other), '[redacted]')
  for (const text of [key, 'sk-fixture-secret', 'Bearer fixture-secret', 'Authorization: fixture-secret']) {
    const log = begin(key)
    for (const ch of text) {
      log.delta('content', ch)
      await new Promise(resolve => setTimeout(resolve, 110))
      assert(!output(log).includes('fixture-secret'))
      assert(!output(log).includes(key))
    }
    log.cancel()
    assert.equal(output(log), '[redacted]')
    assertSequence(records(log))
  }
  const timed = begin(key)
  timed.delta('content', 'ordinary identifier')
  await new Promise(resolve => setTimeout(resolve, 130))
  assert.equal(output(timed), 'ordinary identifier', 'normal words do not wait for delimiters')
  timed.cancel()
  for (let boundary = 1; boundary < key.length; boundary++) {
    const log = begin(key)
    log.delta('content', key.slice(0, boundary)); log.flush(); log.cancel()
    assert.equal(output(log), '[redacted]', 'cancellation masks incomplete known credentials')
  }
  for (const marker of ['sk-', 'Bearer ', 'Authorization:', 'Bearer' + ' '.repeat(200), 'Authorization' + ' '.repeat(200)]) {
    const log = begin(key)
    log.delta('content', marker)
    for (let i = 0; i < 100; i++) {
      log.delta('content', 'x'.repeat(4096)); log.flush()
      const state = log.redactors.get('content')
      assert(state.pending.length <= 128)
      assert(state.exactPending.length < key.length)
    }
    log.delta('content', '\nordinary output'); log.cancel()
    assert.equal(output(log), '[redacted]\nordinary output')
    assert.equal(log.redactors.size, 0, 'terminal clears credential state')
  }
}

async function engineContract() {
  disk.clear()
  const store = new SettingsStore()
  store.init('/fixture')
  assert.equal(JSON.parse(disk.get(root + '/generation-mode.json')).mode, 'deepseek')
  store.setMode('server')
  const restart = new SettingsStore(); restart.init('/fixture')
  assert.equal(JSON.parse(disk.get(root + '/generation-mode.json')).mode, 'server')
  settings.init('/fixture'); settings.setMode('local'); settings.setApiKey('fixture-opaque-credential')
  const engine = new DeepSeekEngine(), owner = new OperationController()
  const a = observed(engine.extractSketch('system', 'plan fixture-opaque-credential', () => {}, false, owner))
  await until(() => clients[0]?.body)
  const aId = events('local').at(-1).id
  settings.setMode('deepseek')
  const b = observed(engine.extractTemplateContent('system', 'section', 100, 'A section of its own'))
  await until(() => clients[1]?.body)
  const bId = events('cloud').at(-1).id
  const unicode = Buffer.from(sse({content: 'café'})), split = unicode.indexOf(0xc3) + 1
  clients[0].emit(unicode.subarray(0, split))
  clients[1].emit(sse({reasoning_content: 'reason', tool_calls: [{index: 0, function: {name: 'lookup', arguments: '{}'}}]}))
  clients[1].emit(sse({content: 'section'}, 'stop', {prompt_tokens: 8, completion_tokens: 3, prompt_tokens_details: {cached_tokens: 4}}))
  clients[1].finish(); assert.equal((await b).value, 'section')
  clients[0].emit(unicode.subarray(split))
  owner.cancel()
  assert.equal(forId('local', aId).at(-1).status, 'cancelled', 'cancel ends before transport settles')
  assert.equal((await a).error.name, 'OperationCancelledError')
  clients[0].emit(sse({content: 'late'}), true); clients[0].finish(); await wait()
  assert.deepEqual(forId('local', aId).map(e => e.event), ['begin', 'delta', 'end'])
  assert.equal(forId('local', aId)[1].text, 'café')
  assert.equal(forId('local', aId)[0].kind, 'plan')
  assert.deepEqual(forId('cloud', bId).filter(e => e.event === 'delta').map(e => e.channel), ['reasoning', 'content', 'tool'])
  assert.equal(engine.getSideCalls()[0].cachedTokens, 0, 'monitor fallback does not change existing cached metrics')
  assert.equal(forId('cloud', bId)[0].kind, 'section')
  assert.equal(forId('cloud', bId).at(-1).cached_tokens, 4)
  assert.equal(forId('cloud', bId).at(-1).input_tokens, 8)
  assert.equal(forId('cloud', bId).at(-1).output_tokens, 3)
  assert.equal(forId('cloud', bId).at(-1).finish, 'stop')
  assertSequence(forId('local', aId)); assertSequence(forId('cloud', bId))
  assert.equal(clients[1].destroyed, 1); assert.equal(clients[1].detached, 1)
  for (const failure of ['network', 'http', 'create']) {
    const index = clients.length
    const factory = globalThis.__veraHttp
    if (failure === 'create') globalThis.__veraHttp = () => { throw Error('Authorization: Bearer fixture-opaque-credential') }
    const result = observed(engine.extractSketch('system', failure))
    if (failure !== 'create') {
      await until(() => clients[index]?.body)
      if (failure === 'network') clients[index].reject(Error('Authorization: Bearer fixture-opaque-credential'))
      else { clients[index].emit('Authorization: Bearer fixture-opaque-credential'); clients[index].finish(401) }
    }
    assert.equal((await result).value, null)
    globalThis.__veraHttp = factory
    const last = events('cloud').at(-1)
    assert.equal(last.status, 'error'); assert.equal(last.input_tokens, undefined)
    assert.equal(forId('cloud', last.id).filter(e => e.event === 'end').length, 1)
  }
  const request = Object.assign(new GenerateRequest(), {userPrompt: 'edit', repairByEdit: true, toolsOff: true})
  const index = clients.length, program = observed(engine.generate(request, () => {}))
  await until(() => clients[index]?.body)
  clients[index].emit(sse({content: 'edits'}, 'stop')); clients[index].finish(); await program
  assert.equal(events('cloud').findLast(e => e.event === 'begin').kind, 'program edit')
  assert.equal(events('cloud').at(-1).output_tokens, undefined)
  const tailIndex = clients.length
  const tail = observed(engine.extractSketch('system', 'tail'))
  await until(() => clients[tailIndex]?.body)
  const tailId = events('cloud').at(-1).id
  clients[tailIndex].emit(sse({content: 'tail café'}, 'length', {
    prompt_tokens: 0, completion_tokens: 0, prompt_cache_hit_tokens: 0
  }).trimEnd())
  clients[tailIndex].finish()
  assert.equal((await tail).value, '', 'logging preserves baseline incomplete EOF line handling')
  assertSequence(forId('cloud', tailId))
  assert.equal(forId('cloud', tailId).at(-1).finish, 'unknown')
  assert.equal(forId('cloud', tailId).at(-1).input_tokens, undefined)
  assert.equal(forId('cloud', tailId).at(-1).cached_tokens, undefined)
  assert.equal(forId('cloud', tailId).at(-1).output_tokens, undefined)
  const errorIndex = clients.length
  const failedProgram = observed(engine.generate(new GenerateRequest(), () => {}))
  await until(() => clients[errorIndex]?.body)
  const httpDetail = 'fixture-opaque-credential ' + 'x'.repeat(100000)
  clients[errorIndex].emit(JSON.stringify({error: {message: httpDetail}}))
  clients[errorIndex].finish(500)
  const errorResult = await failedProgram
  assert.equal(errorResult.error.message, 'Provider server error (500) -- ' + httpDetail, 'caller keeps the complete baseline HTTP error')
  assert.equal(events('cloud').at(-1).error, redactGenerationError(errorResult.error.message, settings.getApiKey()))
  assert(!events('cloud').at(-1).error.includes('fixture-opaque-credential'))
  const secretIndex = clients.length
  const secretRun = observed(engine.extractSketch('system', 'stream secret fixture'))
  await until(() => clients[secretIndex]?.body)
  const secretId = events('cloud').at(-1).id
  clients[secretIndex].emit(sse({content: 'fixture-opaque-'}))
  await new Promise(resolve => setTimeout(resolve, 130))
  clients[secretIndex].emit(sse({reasoning_content: 'independent reasoning'}))
  clients[secretIndex].emit(sse({content: 'credential'}, 'stop'))
  clients[secretIndex].finish()
  assert.equal((await secretRun).value, 'fixture-opaque-credential', 'redaction must not alter delivered model text')
  assert.equal(forId('cloud', secretId).filter(e => e.channel === 'content').map(e => e.text).join(''), '[redacted]')
  assertSequence(forId('cloud', secretId))
  const serializeIndex = clients.length
  const stringify = JSON.stringify
  let serialize
  try {
    JSON.stringify = function(value, ...args) {
      if (Array.isArray(value) && value[0]?.role) throw Error('logging prompt failed')
      return stringify(value, ...args)
    }
    serialize = observed(engine.extractSketch('system', 'still generated'))
    await until(() => clients[serializeIndex]?.body)
  } finally { JSON.stringify = stringify }
  clients[serializeIndex].emit(sse({content: 'generated'}, 'stop')); clients[serializeIndex].finish()
  assert.equal((await serialize).value, 'generated', 'logging prompt serialization cannot prevent transport')
  const toolIndex = clients.length
  const toolWorker = new DeepSeekEngine()
  const tool = observed(toolWorker.streamOnce([{role: 'user', content: 'tools'}], 0, 100, () => {}, 'off', 'template', 1))
  await until(() => clients[toolIndex]?.body)
  const toolId = events('cloud').at(-1).id
  const fragments = ['opaque-first-', 'credential-middle-', 'fragment-last']
  clients[toolIndex].emit(sse({tool_calls: [
    {index: 0, id: 'call0', function: {name: 'look', arguments: '{"token":"' + fragments[0]}},
    {index: 1, function: {name: 'fixture-opaque-', arguments: '{"ignored":true}'}}
  ]}))
  await new Promise(resolve => setTimeout(resolve, 130))
  clients[toolIndex].emit(sse({tool_calls: [
    {index: 0, function: {name: 'up', arguments: fragments[1]}},
    {index: 1, function: {name: 'credential'}}
  ]}))
  clients[toolIndex].emit(sse({content: 'okay', tool_calls: [
    {index: 0, function: {arguments: fragments[2] + '"}'}}
  ]}, 'stop'))
  clients[toolIndex].finish()
  const toolResult = (await tool).value
  assert.equal(toolResult.content, 'okay')
  assert.equal(toolResult.toolCalls[0].arguments, '{"token":"' + fragments.join('') + '"}', 'logging does not change accumulated arguments')
  assert.equal(toolResult.toolCalls[0].name, 'up', 'logging does not change baseline name accumulation')
  const toolLogs = JSON.stringify(forId('cloud', toolId))
  for (const fragment of fragments) assert(!toolLogs.includes(fragment), 'tool argument fragments never enter monitor logs')
  assert(!toolLogs.includes('fixture-opaque-'))
  assert(!toolLogs.includes('arguments'))
  assert.equal(forId('cloud', toolId).filter(e => e.channel === 'tool').map(e => e.text).join(''),
    'index=0 name=lookup\nindex=1 name=[redacted]\n')
  assertSequence(forId('cloud', toolId))
  const deltaIndex = clients.length
  const lostDelta = observed(engine.extractSketch('system', 'delta logging failed'))
  await until(() => clients[deltaIndex]?.body)
  const deltaEvent = sse({content: 'still delivered'}, 'stop')
  failStringify(value => value?.event === 'delta', () => clients[deltaIndex].emit(deltaEvent))
  clients[deltaIndex].finish(); assert.equal((await lostDelta).value, 'still delivered')
  assert(![...disk].filter(([p]) => /live\.jsonl|prompt\.txt/.test(p)).some(([, text]) => text.includes('fixture-opaque-credential')))
  settings.setMode('local')
  const local = new LlamaEngine(), config = Object.assign(new LlamaConfig(), {modelPath: '/models/fixture.gguf'})
  assert(local.init(config))
  nativeGenerate = (_params, token) => { token('local café'); return {text: 'local café', inputTokens: 5, outputTokens: 2} }
  assert.equal(local.generate(Object.assign(new GenerateRequest(), {userPrompt: 'fixture-opaque-credential'}), () => {}).text, 'local café')
  assert.equal(events('local').at(-1).output_tokens, 2)
  assert.equal(events('local').at(-1).finish, 'unknown', 'native API supplies no finish reason')
  assertSequence(forId('local', events('local').at(-1).id))
  nativeGenerate = () => ({text: 'limited', inputTokens: 1, outputTokens: 1, finishReason: 'length'})
  assert.equal(local.generate(new GenerateRequest(), () => {}).finishReason, '', 'native finish metadata does not change the caller result')
  assert.equal(events('local').at(-1).finish, 'length', 'preserve a genuine future native finish reason')
  nativeGenerate = () => ({text: 'empty reason', inputTokens: 1, outputTokens: 1, finishReason: ''})
  assert.equal(local.generate(new GenerateRequest(), () => {}).finishReason, '')
  assert.equal(events('local').at(-1).finish, 'unknown')
  nativeGenerate = (_params, token) => { token('before stop'); local.stop(); token('late'); return {text: '', inputTokens: 1, outputTokens: 0} }
  local.generate(new GenerateRequest(), () => {})
  const localEnd = events('local').at(-1)
  assert.equal(localEnd.status, 'cancelled')
  assert(!forId('local', localEnd.id).some(e => e.text === 'late'))
  nativeGenerate = () => { throw Error('Bearer fixture-secret') }
  local.generate(new GenerateRequest(), () => {})
  assert.equal(events('local').at(-1).status, 'error')
  assertSequence(forId('local', events('local').at(-1).id))
  assert(![...disk].filter(([p]) => /live\.jsonl|prompt\.txt/.test(p)).some(([, text]) => text.includes('fixture-opaque-credential')))
  const context = generationMonitor.startRun('owned cloud', 'local', settings.getApiKey())
  const correlated = new OperationController(context)
  const indexOwned = clients.length
  settings.setMode('server')
  const owned = observed(engine.extractSketch('system', 'owned', () => {}, false, correlated))
  await until(() => clients[indexOwned]?.body)
  const ownedBegin = events('local').findLast(e => e.event === 'begin')
  assert.equal(ownedBegin.run_id, context.runId, 'cloud worker inherits the run context')
  assert.equal(ownedBegin.source, 'cloud', 'transport source and run route are independent')
  clients[indexOwned].emit(sse({content: 'success'}, 'stop')); clients[indexOwned].finish()
  assert.equal((await owned).value, 'success')
  assert.equal(correlated.isCancelled(), false, 'worker cleanup does not cancel the owner')
  assert(!events('local').some(e => e.id === context.runId && e.event === 'run_end'), 'worker cleanup does not end the run')
  generationMonitor.endRun(context, 'failed', 'compile validation failed')
  assert.equal(events('local').at(-1).outcome, 'failed')
  const localContext = generationMonitor.startRun('owned native', 'deepseek')
  nativeGenerate = () => ({text: 'owned native', inputTokens: 1, outputTokens: 1})
  local.generate(new GenerateRequest(), () => {}, new OperationController(localContext))
  assert.equal(events('cloud').findLast(e => e.event === 'begin').run_id, localContext.runId)
  assert.equal(events('cloud').findLast(e => e.event === 'begin').source, 'local')
  generationMonitor.endRun(localContext, 'accepted')
  const cancelledContext = generationMonitor.startRun('cancel owned', 'deepseek')
  const cancelledOwner = new OperationController(cancelledContext)
  cancelledOwner.onCancel(() => generationMonitor.endRun(cancelledContext, 'cancelled'))
  const cancelledIndex = clients.length
  const stopped = observed(engine.extractSketch('system', 'cancel', () => {}, false, cancelledOwner))
  await until(() => clients[cancelledIndex]?.body)
  cancelledOwner.cancel()
  assert.equal((await stopped).error.name, 'OperationCancelledError')
  clients[cancelledIndex].finish(); await wait()
  assert.equal(events('cloud').filter(e => e.id === cancelledContext.runId && e.event === 'run_end').length, 1)
  assert.equal(generationMonitor.runs.size, 0)
  const original = 'original-opaque-engine-token'
  const replacement = 'replacement"opaque\\engine\ntoken'
  settings.setApiKey(original)
  const replacedContext = generationMonitor.startRun('replacement credential failure', 'deepseek', original)
  settings.setApiKey(replacement)
  const replacedIndex = clients.length
  const replaced = observed(engine.generate(new GenerateRequest(), () => {}, undefined, new OperationController(replacedContext)))
  await until(() => clients[replacedIndex]?.body)
  clients[replacedIndex].emit(JSON.stringify({error: {message: 'provider echoed ' + replacement}}))
  clients[replacedIndex].finish(500)
  const replacedResult = await replaced
  assert(replacedResult.error.message.includes(replacement), 'caller receives the original engine error')
  generationMonitor.endRun(replacedContext, 'failed', replacedResult.error.message)
  const replacedEnd = events('cloud').find(e => e.id === replacedContext.runId && e.event === 'run_end')
  assert.equal(replacedEnd.error, 'Provider server error (500) -- provider echoed [redacted]')
  assert(!JSON.stringify(replacedEnd).includes('opaque'))
  assert.equal(generationMonitor.runs.size, 0)
}

async function serverContract() {
  const source = fs.readFileSync(path.join(sourceRoot, 'pages/GeneratePage.ets'), 'utf8')
  const start = source.indexOf('  private async doServerGenerate(')
  const end = source.indexOf('\n  /**', start)
  const compiled = ts.transpileModule('class Page { ' + source.slice(start, end) + '\n}', {
    compilerOptions: {target: ts.ScriptTarget.ES2020}, reportDiagnostics: true
  })
  assert.equal(compiled.diagnostics.length, 0)
  let response, rejectResponse
  const transport = {destroy() {}, request() { return new Promise((yes, no) => { response = yes; rejectResponse = no }) }}
  class Data {}
  const Page = new Function('generationMonitor', 'GenerationEnd', 'redactGenerationError', 'settings', 'http', 'serverUrl', 'AttemptMetrics', 'RunTotals', 'SourceDelta',
    'appRefinementNote', 'decodeServerResponse', 'TAB_PREVIEW', 'Curve', 'sourceScreenIds', compiled.outputText + '; return Page')(
    generationMonitor, GenerationEnd, redactGenerationError, settings, {createHttp: () => transport, RequestMethod: {POST: 'POST'}}, () => 'fixture', Data, Data, Data,
    () => '', body => JSON.parse(body), 'preview', {EaseInOut: 0}, () => [])
  function page() {
    const operation = new OperationController()
    return Object.assign(new Page(), {prompt: 'server ask', runId: 0, previousSource: '', pendingHistory: 'server ask', makeWidget: false,
      prepareRequest() {}, beginOperation: () => operation, resetRunMetrics() {}, startRun() {}, beginMetricAttempt() {},
      countModelCall() {}, finishMetrics() {}, acceptRequest() {}, operation,
      getUIContext: () => ({animateTo: (_options, fn) => fn()})})
  }
  settings.setMode('server')
  const cancelled = page(), pending = cancelled.doServerGenerate()
  cancelled.operation.cancel()
  assert.equal(events('server').at(-1).status, 'cancelled')
  rejectResponse(Error('Bearer fixture-secret')); await pending
  const invalid = page(), invalidRun = invalid.doServerGenerate()
  response({responseCode: 200, result: JSON.stringify({source: 'partial', bytecode: ''})}); await invalidRun
  assert.equal(events('server').at(-1).status, 'error')
  const key = 'server-opaque-fixture-credential'
  settings.setApiKey(key)
  const valid = page()
  valid.pendingHistory = 'server ask ' + key
  const validRun = valid.doServerGenerate()
  const sourceText = 'program source ' + key
  response({responseCode: 200, result: JSON.stringify({source: sourceText, bytecode: 'bytecode'})}); await validRun
  assert.equal(events('server').at(-1).finish, 'stop')
  assert.equal(events('server').at(-2).text, 'program source [redacted]')
  assert.equal(valid.generatedSource, sourceText, 'server source delivered unchanged')
  assert.equal(valid.compiledSource, sourceText)
  assert(!disk.get(root + '/server-prompt.txt').includes(key))
  assert(!JSON.stringify(forId('server', events('server').at(-1).id)).includes(key))
  const failed = page(), failedRun = failed.doServerGenerate()
  response({responseCode: 500, result: JSON.stringify({diagnostics: [{message: 'bad ' + key, generatedSource: 'failed source ' + key}]})}); await failedRun
  assert.equal(events('server').at(-1).status, 'error')
  assert.equal(events('server').at(-1).error, 'Server HTTP 500: bad [redacted]')
  assert.equal(events('server').at(-2).text, 'failed source [redacted]')
  assert.equal(failed.compileErrors, 'bad ' + key, 'existing server diagnostic output remains unchanged')
  const rejected = page(), rejectedRun = rejected.doServerGenerate()
  rejectResponse(Error('network cause ' + key)); await rejectedRun
  assert.equal(events('server').at(-1).error, 'network cause [redacted]')
  assert.equal(rejected.compileErrors, 'Request failed: network cause ' + key)
  assert(!JSON.stringify(events('server')).includes(key))
  const context = generationMonitor.startRun('owned server', 'server', key)
  const correlated = page()
  correlated.operation.generationRun = context
  correlated.acceptRequest = operation => generationMonitor.endRun(operation.generationRun, 'accepted')
  settings.setMode('local')
  const correlatedResult = correlated.doServerGenerate()
  const begin = events('server').findLast(e => e.event === 'begin')
  assert.equal(begin.run_id, context.runId, 'server begin inherits the explicit owner')
  response({responseCode: 200, result: JSON.stringify({source: 'server source', bytecode: 'bytecode'})})
  await correlatedResult
  assert.equal(events('server').find(e => e.event === 'run_end' && e.id === context.runId).outcome, 'accepted')
  assert.equal(generationMonitor.runs.size, 0)
  assert(!fs.readFileSync(path.join(sourceRoot, 'vera/GenerationMonitor.ets'), 'utf8').includes('LocalModel'))
}

;(async () => {
  await monitorContract(); assembledSourceContract(); runLifecycleContract(); await pageLifecycleContract(); await sourceIntegrationContract(); await streamRedactionContract(); await engineContract(); await serverContract()
  assert.equal(handles.size, 0)
  console.log('generation-monitor-check ok: explicit run lifecycle/correlation, exact events, retry/fallback ownership, stale isolation, bounded state, mode binding, retained rotation, fail-open redaction, UTF-8, source fidelity, overlapping HTTP, cancellation, native and server lifecycle')
})().catch(error => { console.error(error); process.exitCode = 1 })
