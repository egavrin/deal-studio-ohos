'use strict'
const assert = require('node:assert/strict')
const {loadVera} = require('./source-loader')
const disk = new Map(), handles = new Map(), faults = new Map(), operations = []
let nextFd = 1
function fault(path, operation) {
  if (faults.get(path)?.[operation]) throw Error('fixture ' + operation + ' failure')
}
const fileIo = {
  OpenMode: {CREATE: 1, WRITE_ONLY: 2, TRUNC: 4, APPEND: 8},
  mkdirSync(path) { fault(path, 'mkdir') },
  statSync(path) {
    if (typeof path === 'number') {
      const handle = handles.get(path)
      fault(handle.path, 'statFd')
      return {size: disk.get(handle.path).length}
    }
    fault(path, 'stat')
    if (!disk.has(path)) throw Error('missing')
    return {size: disk.get(path).length}
  },
  openSync(path, flags) {
    operations.push(['open', path])
    fault(path, 'open')
    if (flags & 4 || !disk.has(path)) disk.set(path, Buffer.alloc(0))
    const fd = nextFd++
    handles.set(fd, {path})
    return {fd}
  },
  writeSync(fd, bytes) {
    const {path} = handles.get(fd)
    operations.push(['write', path])
    fault(path, 'write')
    const failure = faults.get(path)
    const written = Math.min(bytes.byteLength, failure?.budget ?? Infinity, failure?.limit ?? Infinity)
    disk.set(path, Buffer.concat([disk.get(path), Buffer.from(bytes).subarray(0, written)]))
    if (failure?.budget !== undefined) failure.budget -= written
    return written
  },
  truncateSync(fd, size) {
    const {path} = handles.get(fd)
    operations.push(['truncate', path, size])
    fault(path, 'truncate')
    disk.set(path, disk.get(path).subarray(0, size))
  },
  closeSync(file) {
    const {path} = handles.get(file.fd)
    handles.delete(file.fd)
    fault(path, 'close')
  },
  renameSync(from, to) {
    operations.push(['rename', from, to])
    fault(from, 'rename')
    if (!disk.has(from)) throw Error('missing')
    disk.set(to, disk.get(from)); disk.delete(from)
  }
}
globalThis.__veraModules = {
  '@kit.CoreFileKit': {fileIo},
  '@kit.ArkTS': {util: {TextEncoder: class { encodeInto(text) { return new TextEncoder().encode(text) } }}}
}
const {GenerationMonitor, GenerationEnd} = loadVera('GenerationMonitor')
const success = () => Object.assign(new GenerationEnd(), {finish: 'stop'})
const begin = monitor => monitor.begin('cloud', 'plan', 'model', 'turn', 'fixture café 😀')
const records = path => disk.get(path).toString().trim().split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
function fixture(name) {
  const dir = '/recovery-' + name
  const monitor = new GenerationMonitor()
  monitor.init(dir, 'deepseek')
  return {monitor, dir, path: dir + '/vera/cloud-live.jsonl'}
}
function complete(path, log) {
  log.delta('content', 'recovered café 😀')
  log.end(success())
  const events = records(path).filter(event => event.id === log.id)
  assert.deepEqual(events.map(event => event.event), ['begin', 'delta', 'end'])
  assert.deepEqual(events.map(event => event.seq), [0, 1, 2])
  assert.equal(events[1].text, 'recovered café 😀')
}
function noAppend(path, action) {
  const bytes = disk.get(path)
  const count = operations.filter(op => op[0] === 'open' && op[1] === path).length
  action()
  assert.deepEqual(disk.get(path), bytes, 'failed active path must not change')
  assert.equal(operations.filter(op => op[0] === 'open' && op[1] === path).length, count,
    'failed active path must not attempt another append')
}

for (const operation of ['open', 'statFd', 'write']) {
  const {monitor, dir, path} = fixture(operation)
  const first = begin(monitor)
  const before = disk.get(path)
  faults.set(path, {[operation]: true})
  assert.doesNotThrow(() => { first.delta('content', 'x'.repeat(4096)); first.flush() })
  faults.delete(path)
  assert.deepEqual(disk.get(path), before)
  noAppend(path, () => {
    monitor.init(dir, 'deepseek')
    first.delta('content', 'ignored'); first.flush()
    const overlap = begin(monitor)
    overlap.cancel(); first.end(success()); first.cancel()
  })
  const recovered = begin(monitor)
  complete(path, recovered)
  assert(!disk.has(path + '.1'), 'failure before append does not require rotation')
  assert.notEqual(first.id, recovered.id)
  assert.equal(monitor.active.size, 0)
}

{
  const {monitor, path} = fixture('failed-begin')
  faults.set(path, {open: true})
  const failed = begin(monitor)
  faults.delete(path)
  noAppend(path, () => {
    failed.delta('content', 'x'.repeat(4096)); failed.flush()
    begin(monitor).cancel(); failed.cancel()
  })
  assert(!disk.has(path), 'failed begin cannot be followed by orphan delta or end records')
  complete(path, begin(monitor))
  assert.equal(monitor.active.size, 0)
}

{
  const {monitor, path} = fixture('close')
  faults.set(path, {close: true})
  assert.doesNotThrow(() => complete(path, begin(monitor)))
  faults.delete(path)
  assert.equal(monitor.active.size, 0)
}

{
  const {monitor, path} = fixture('rollback')
  const first = begin(monitor), overlap = begin(monitor)
  const before = disk.get(path)
  faults.set(path, {budget: 13})
  first.delta('content', 'é😀'.repeat(1000))
  faults.delete(path)
  assert.deepEqual(disk.get(path), before, 'partial append rolls back to original byte size')
  assert(operations.some(op => op[0] === 'truncate' && op[1] === path && op[2] === before.length))
  noAppend(path, () => {
    first.end(success())
    const blocked = begin(monitor)
    blocked.cancel()
    overlap.delta('content', 'ignored'); overlap.flush(); overlap.cancel()
  })
  const recovered = begin(monitor)
  complete(path, recovered)
  assert(!disk.has(path + '.1'), 'successful rollback retains previous complete records')
  assert.deepEqual(records(path).slice(0, 2).map(event => event.id), [first.id, overlap.id])
}

{
  const {monitor, dir, path} = fixture('partial')
  const first = begin(monitor), overlap = begin(monitor)
  const before = disk.get(path)
  faults.set(path, {budget: 13, truncate: true})
  first.delta('content', 'x'.repeat(4096))
  faults.delete(path)
  const partial = disk.get(path)
  assert.equal(partial.length, before.length + 13)
  assert.throws(() => records(path), SyntaxError)
  noAppend(path, () => {
    monitor.init(dir, 'deepseek')
    first.delta('content', 'ignored'); first.flush(); first.end(success())
    const blocked = begin(monitor)
    overlap.cancel(); blocked.delta('content', 'ignored'); blocked.cancel()
  })
  assert(!disk.has(path + '.1'), 'never rotate while requests still own a broken path')
  faults.set(path, {rename: true})
  let rotationFailed
  noAppend(path, () => { rotationFailed = begin(monitor) })
  faults.delete(path)
  noAppend(path, () => {
    const overlapFailure = begin(monitor)
    rotationFailed.cancel(); overlapFailure.cancel()
  })
  assert(!disk.has(path + '.1'), 'failed recovery waits for all requests to end')
  const recovered = begin(monitor)
  assert.deepEqual(disk.get(path + '.1'), partial, 'next idle begin archives the broken bytes')
  complete(path, recovered)
  assert(records(path).every(event => event.id === recovered.id), 'fresh stream contains no partial or old request bytes')
  const finished = disk.get(path)
  first.delta('content', 'late'); first.cancel(); overlap.end(success()); rotationFailed.cancel()
  assert.deepEqual(disk.get(path), finished, 'old request handles cannot write into the recovered stream')
  assert.equal(monitor.active.size, 0)
}

{
  const {monitor, dir, path} = fixture('paths')
  const first = begin(monitor)
  faults.set(path, {budget: 13, truncate: true})
  first.delta('content', 'x'.repeat(4096))
  faults.delete(path)
  const partial = disk.get(path)
  monitor.init(dir, 'local')
  const localPath = dir + '/vera/local-live.jsonl', local = begin(monitor)
  monitor.init(dir, 'deepseek')
  noAppend(path, () => { begin(monitor).cancel(); first.cancel() })
  const recovered = begin(monitor)
  complete(path, recovered)
  complete(localPath, local)
  assert.deepEqual(disk.get(path + '.1'), partial)
  assert.notEqual(local.id, recovered.id)
  assert.equal(monitor.active.size, 0)
}

{
  const {monitor, dir, path} = fixture('reinit')
  const first = begin(monitor)
  const filler = Buffer.from(' '.repeat(4 * 1024 * 1024) + '\n')
  disk.set(path, Buffer.concat([disk.get(path), filler]))
  monitor.init(dir, 'deepseek')
  const overlap = begin(monitor)
  complete(path, first); complete(path, overlap)
  assert(!disk.has(path + '.1'), 'reinitialization preserves active ownership and log IDs')
  const recovered = begin(monitor)
  assert(disk.has(path + '.1'), 'size rotation resumes when idle')
  complete(path, recovered)
  monitor.init('/recovery-other-root', 'deepseek')
  const elsewhere = begin(monitor)
  monitor.init(dir, 'deepseek')
  const back = begin(monitor)
  complete('/recovery-other-root/vera/cloud-live.jsonl', elsewhere)
  complete(path, back)
  assert.equal(monitor.active.size, 0)
}

{
  const {monitor, dir} = fixture('atomic')
  const descriptor = dir + '/vera/generation-mode.json', before = disk.get(descriptor)
  faults.set(descriptor + '.tmp', {budget: 7})
  monitor.setMode('local')
  faults.delete(descriptor + '.tmp')
  assert.deepEqual(disk.get(descriptor), before, 'failed temp write must not publish a partial descriptor')
  monitor.setMode('server')
  assert.equal(JSON.parse(disk.get(descriptor).toString()).mode, 'server')
  const prompt = dir + '/vera/server-prompt.txt'
  begin(monitor).cancel()
  const savedPrompt = disk.get(prompt)
  faults.set(prompt + '.tmp', {budget: 2, truncate: true})
  begin(monitor).cancel()
  faults.delete(prompt + '.tmp')
  assert.deepEqual(disk.get(prompt), savedPrompt, 'failed temp write must not publish a partial prompt')
}

assert.equal(handles.size, 0)
console.log('generation-monitor-recovery-check: passed')
