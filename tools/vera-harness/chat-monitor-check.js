'use strict'
const assert = require('node:assert/strict')
const {loadVera} = require('./source-loader')
const disk = new Map(), handles = new Map(), clients = []
let nextFd = 1, failIo = false, failCreate = false
function checkIo() { if (failIo) throw Error('fixture IO failure') }
const fileIo = {
  OpenMode: {CREATE: 1, WRITE_ONLY: 2, TRUNC: 4, APPEND: 8},
  mkdirSync() { checkIo() },
  openSync(path, flags) {
    checkIo()
    if (flags & 4 || !disk.has(path)) disk.set(path, Buffer.alloc(0))
    const fd = nextFd++
    handles.set(fd, path)
    return {fd}
  },
  statSync(path) {
    checkIo()
    if (typeof path === 'number') path = handles.get(path)
    if (!disk.has(path)) throw Error('missing')
    return {size: disk.get(path).length}
  },
  writeSync(fd, bytes) {
    checkIo()
    const path = handles.get(fd)
    disk.set(path, Buffer.concat([disk.get(path), Buffer.from(bytes)]))
    return bytes.byteLength
  },
  truncateSync(fd, size) { disk.set(handles.get(fd), disk.get(handles.get(fd)).subarray(0, size)) },
  closeSync(file) { handles.delete(file.fd) },
  renameSync(from, to) { checkIo(); disk.set(to, disk.get(from)); disk.delete(from) }
}
globalThis.__veraModules = {
  '@kit.CoreFileKit': {fileIo},
  '@kit.ArkTS': {util: {
    TextEncoder: class { encodeInto(text) { return new TextEncoder().encode(text) } },
    TextDecoder: {create(encoding) {
      const decoder = new TextDecoder(encoding)
      return {decodeToString: (bytes, options) => decoder.decode(bytes, options)}
    }}
  }}
}
const engine = loadVera('DeepSeekEngine')
engine.discoveryToolResult = async () => 'No matching candidate.'
engine.traceTool = () => {}
const {chatReply} = loadVera('VeraChat')
const {ReplyStats} = loadVera('VeraChatStats')
const {settings} = loadVera('SettingsStore')
const {generationMonitor} = loadVera('GenerationMonitor')
const {OperationController} = loadVera('OperationCancellation')
settings.getModel = () => 'chat-fixture-model'
settings.getBaseUrl = () => 'https://fixture.invalid'
settings.hasExaKey = () => false
let key = 'original-opaque-chat-key'
settings.getApiKey = () => key
const events = stem => (disk.get('/chat-monitor/vera/' + stem + '-live.jsonl') || Buffer.alloc(0)).toString().trim().split('\n').filter(Boolean).map(JSON.parse)
const allEvents = () => ['cloud', 'local', 'server'].flatMap(events)
const records = id => allEvents().filter(e => e.id === id)
const output = (id, channel) => records(id).filter(e => e.event === 'delta' && e.channel === channel).map(e => e.text).join('')
const wait = () => new Promise(resolve => setImmediate(resolve))
async function until(predicate) {
  const deadline = Date.now() + 1000
  while (!predicate()) { assert(Date.now() < deadline, 'transport starts promptly'); await wait() }
}
const observed = promise => promise.then(value => ({value}), error => ({error}))
const sse = (delta, finish = null, usage) => 'data: ' + JSON.stringify({choices: [{delta, finish_reason: finish}], ...(usage ? {usage} : {})}) + '\n\n'
globalThis.__veraHttp = () => {
  if (failCreate) throw Error('create failed ' + key)
  let listener, queued, resolve, reject
  const pending = new Promise((yes, no) => { resolve = yes; reject = no })
  const client = {
    logId: allEvents().filter(e => e.event === 'begin').sort((a, b) => Number(a.id.split('-').at(-1)) - Number(b.id.split('-').at(-1))).at(-1)?.id,
    destroyed: 0, detached: 0,
    on(_event, callback) { listener = queued = callback },
    off() { client.detached++; listener = null },
    destroy() { client.destroyed++ },
    requestInStream(_url, options) { client.body = JSON.parse(options.extraData); client.header = options.header; return pending },
    emit(text, late = false) {
      const bytes = typeof text === 'string' ? Buffer.from(text) : text
      ;(late ? queued : listener)(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
    },
    finish: (code = 200) => resolve(code), reject
  }
  clients.push(client)
  return client
}
function run(title, mode = 'deepseek') {
  const context = generationMonitor.startRun(title, mode, key)
  const owner = new OperationController(context)
  owner.onCancel(() => generationMonitor.endRun(context, 'cancelled'))
  return owner
}
function send(owner, onText = () => {}) {
  return observed(chatReply([{messageId: 1, role: 'user', text: 'Reply briefly'}], onText, () => {}, new ReplyStats(), () => {}, owner))
}
async function nextClient(start) { await until(() => clients[start]?.body); return clients[start] }
function beginFor(client) {
  const begin = allEvents().filter(e => e.event === 'begin').find(e => e.id === client.logId)
  assert(begin)
  return begin
}
function bind(client) { return beginFor(client) }
function terminalOnce(client, status) {
  const ends = records(client.logId).filter(e => e.event === 'end')
  assert.equal(ends.length, 1)
  assert.equal(ends[0].status, status)
  return ends[0]
}
async function contract() {
  generationMonitor.init('/chat-monitor', 'deepseek')
  const owner = run('text only', 'local'), visible = []
  let start = clients.length
  const pending = send(owner, text => visible.push(text))
  let client = await nextClient(start), begin = bind(client)
  assert.equal(begin.kind, 'chat'); assert.equal(begin.run_id, owner.generationRun.runId)
  assert.equal(begin.mode, 'local'); assert.equal(begin.source, 'cloud'); assert.equal(begin.model, 'chat-fixture-model')
  assert.equal(begin.budget, 4096)
  assert.deepEqual(JSON.parse(begin.prompt), client.body.messages)
  assert.equal(client.body.max_tokens, 4096); assert.equal(client.body.temperature, 0.7)
  const unicode = Buffer.from(sse({reasoning_content: 'think ' + key, content: 'café 😀 '}))
  const boundary = unicode.indexOf(0xc3) + 1
  client.emit(unicode.subarray(0, boundary)); client.emit(unicode.subarray(boundary))
  client.emit(sse({content: key.slice(0, 10)}))
  client.emit(sse({content: key.slice(10)}, 'stop'))
  client.emit('data: ' + JSON.stringify({choices: [], usage: {prompt_tokens: 12, completion_tokens: 5, prompt_tokens_details: {cached_tokens: 8}}}) + '\n\n')
  client.finish()
  assert.equal((await pending).value, 'café 😀 ' + key)
  assert.equal(visible.at(-1), 'café 😀 ' + key, 'monitoring does not redact caller output')
  assert.equal(visible.length, 3, 'reasoning and usage do not create visible callbacks')
  assert.equal(output(client.logId, 'content'), 'café 😀 [redacted]')
  assert.equal(output(client.logId, 'reasoning'), 'think [redacted]')
  const end = terminalOnce(client)
  assert.equal(end.finish, 'stop'); assert.equal(end.input_tokens, 12); assert.equal(end.cached_tokens, 8); assert.equal(end.output_tokens, 5)
  assert.equal(records(owner.generationRun.runId).filter(e => e.event === 'run_end').length, 0)
  generationMonitor.endRun(owner.generationRun, 'accepted')
  assert.equal(client.detached, 1); assert.equal(client.destroyed, 1)

  const toolOwner = run('tool rounds'), toolStart = clients.length
  const toolReply = send(toolOwner)
  const first = await nextClient(toolStart); bind(first)
  first.emit(sse({content: 'Checking.', tool_calls: [{index: 0, id: 'tool-1', function: {name: 'find_sdk_', arguments: '{"need":"private-argument-'}}]}))
  first.emit(sse({tool_calls: [{index: 0, function: {name: 'function', arguments: 'fragment"}'}}]}, 'tool_calls', {prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 4}))
  first.finish()
  const second = await nextClient(toolStart + 1); bind(second)
  assert.equal(beginFor(first).run_id, toolOwner.generationRun.runId)
  assert.equal(beginFor(second).run_id, toolOwner.generationRun.runId)
  assert.equal(output(first.logId, 'tool'), 'index=0 name=find_sdk_function\n')
  assert(!JSON.stringify(records(first.logId)).includes('private-argument-'))
  assert(!JSON.stringify(records(first.logId)).includes('fragment'))
  assert.equal(second.body.messages.find(m => m.role === 'assistant').tool_calls[0].function.arguments, '{"need":"private-argument-fragment"}')
  second.emit(sse({content: 'Done.'}, 'length')); second.finish()
  assert.equal((await toolReply).value, 'Checking.\n\nDone.')
  assert.equal(terminalOnce(first).finish, 'tool_calls'); assert.equal(terminalOnce(second).finish, 'length')
  generationMonitor.endRun(toolOwner.generationRun, 'accepted')
  assert.equal(clients.length - toolStart, 2)

  const roundsOwner = run('all tool rounds'), roundsStart = clients.length
  const roundsReply = send(roundsOwner)
  for (let round = 0; round < 5; round++) {
    const request = await nextClient(roundsStart + round)
    const record = bind(request)
    assert.equal(record.run_id, roundsOwner.generationRun.runId)
    assert.equal(record.kind, 'chat')
    assert.equal(request.body.messages.filter(message => message.role === 'tool').length, round)
    if (round < 4) {
      assert(request.body.tools.length > 0)
      request.emit(sse({tool_calls: [{index: 0, id: 'round-' + round, function: {name: 'find_sdk_function', arguments: '{"need":"round ' + round + '"}'}}]}, 'tool_calls'))
    } else {
      assert.equal(request.body.tools, undefined)
      request.emit(sse({content: 'Final answer.'}, 'stop'))
    }
    request.finish()
    await until(() => records(request.logId).some(event => event.event === 'end'))
    terminalOnce(request)
  }
  assert.equal((await roundsReply).value, 'Final answer.')
  assert.equal(clients.length - roundsStart, 5, 'four tool requests and one tools-off final, without extra requests')
  assert.equal(allEvents().filter(event => event.event === 'begin' && event.run_id === roundsOwner.generationRun.runId).length, 5)
  assert.equal(records(roundsOwner.generationRun.runId).filter(event => event.event === 'run_end').length, 0)
  generationMonitor.endRun(roundsOwner.generationRun, 'accepted')

  const cancelled = run('cancelled'), newer = run('overlap', 'server')
  start = clients.length
  const cancelledReply = send(cancelled), newerReply = send(newer)
  const oldClient = await nextClient(start); bind(oldClient)
  const newClient = await nextClient(start + 1); bind(newClient)
  assert.equal(beginFor(oldClient).run_id, cancelled.generationRun.runId)
  assert.equal(beginFor(newClient).run_id, newer.generationRun.runId)
  oldClient.emit(sse({content: 'before stop'}))
  cancelled.cancel()
  terminalOnce(oldClient, 'cancelled')
  const snapshot = JSON.stringify(records(oldClient.logId))
  oldClient.emit(sse({content: 'late ignored'}), true); oldClient.reject(Error('transport aborted'))
  assert.equal((await cancelledReply).error.name, 'OperationCancelledError')
  assert.equal(JSON.stringify(records(oldClient.logId)), snapshot)
  assert.equal(records(newer.generationRun.runId).filter(e => e.event === 'run_end').length, 0)
  newClient.emit(sse({content: 'new reply'}, 'stop')); newClient.finish()
  assert.equal((await newerReply).value, 'new reply')
  terminalOnce(newClient); generationMonitor.endRun(newer.generationRun, 'accepted')

  for (const failure of ['network', 'http', 'create']) {
    const failed = run(failure)
    key = 'replacement-opaque-chat-' + failure
    start = clients.length
    failCreate = failure === 'create'
    const result = send(failed)
    if (failure !== 'create') {
      client = await nextClient(start); bind(client)
      if (failure === 'network') client.reject(Error('provider echoed ' + key))
      else { client.emit('provider echoed ' + key); client.finish(500) }
    }
    const outcome = await result
    failCreate = false
    assert(outcome.error.message.includes(key), 'baseline error remains intact for callers')
    generationMonitor.endRun(failed.generationRun, 'failed', outcome.error.message)
    const request = events('cloud').findLast(e => e.event === 'begin')
    assert.equal(request.run_id, failed.generationRun.runId)
    const terminal = records(request.id).filter(e => e.event === 'end')
    assert.equal(terminal.length, 1); assert.equal(terminal[0].status, 'error')
    assert(!JSON.stringify(records(failed.generationRun.runId)).includes(key))
    assert(!JSON.stringify(records(request.id)).includes(key))
  }

  start = clients.length
  const legacy = send(undefined)
  client = await nextClient(start); begin = bind(client)
  assert.equal(begin.run_id, undefined)
  client.emit(sse({content: 'legacy'}, 'stop')); client.finish()
  assert.equal((await legacy).value, 'legacy'); terminalOnce(client)
  const beforeCancelled = new OperationController(); beforeCancelled.cancel()
  const beforeCount = clients.length, beforeEvents = allEvents().length
  assert.equal((await send(beforeCancelled)).error.name, 'OperationCancelledError')
  assert.equal(clients.length, beforeCount); assert.equal(allEvents().length, beforeEvents)

  const loggedBegins = allEvents().filter(event => event.event === 'begin')
  assert.equal(loggedBegins.length, clients.length + 1, 'one begin per transport plus the request whose creation failed')
  for (const transport of clients) {
    assert.equal(loggedBegins.filter(event => event.id === transport.logId).length, 1)
    assert.equal(records(transport.logId).filter(event => event.event === 'end').length, 1)
  }
  const failOpen = run('fail open')
  const beforeFailOpen = allEvents().length
  start = clients.length; failIo = true
  const failOpenReply = send(failOpen)
  client = await nextClient(start)
  client.emit(sse({content: 'delivered despite failed logs'}, 'stop')); client.finish()
  assert.equal((await failOpenReply).value, 'delivered despite failed logs')
  generationMonitor.endRun(failOpen.generationRun, 'accepted'); failIo = false
  assert.equal(generationMonitor.runs.size, 0); assert.equal(generationMonitor.active.size, 0); assert.equal(handles.size, 0)
  assert.equal(allEvents().length, beforeFailOpen, 'failed logging neither blocks delivery nor emits partial events')
  assert.equal(clients.length, start + 1, 'failed logging does not duplicate the request')
  assert.equal(allEvents().filter(e => e.event === 'end').length, allEvents().filter(e => e.event === 'begin').length)
  console.log('chat-monitor-check ok: real SSE, text-only output, reasoning, usage, all tool rounds correlated, argument omission, key replacement, overlap, cancellation once, legacy and fail-open')
}
contract().catch(error => { console.error(error); process.exitCode = 1 })
