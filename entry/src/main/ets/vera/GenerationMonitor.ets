import { fileIo as fs } from '@kit.CoreFileKit'
import { util } from '@kit.ArkTS'
import { GenerationRunContext, OperationCancellation } from './OperationCancellation'

const ROTATE_BYTES: number = 4 * 1024 * 1024
const FLUSH_BYTES: number = 4096
const PROMPT_CHARS: number = 262144
const TRUNCATED: string = '\n[truncated]'
const SESSION: string = Date.now().toString() + '-' + Math.floor(Math.random() * 0x100000000).toString(16)
let sequence: number = 0

export function redactGenerationText(text: string, credential: string = ''): string {
  if (credential.length > 0) {
    let escaped = JSON.stringify(credential)
    text = text.split(escaped.substring(1, escaped.length - 1)).join('[redacted]')
    text = text.split(credential).join('[redacted]')
  }
  return text.replace(/\b(?:Bearer|Basic)\s+[^\s"'\\]+/gi, '[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/(authorization["']?\s*[:=]\s*["']?)[^\r\n"']+/gi, '$1[redacted]')
}

function prefix(text: string, limit: number): string {
  let end = Math.min(text.length, limit)
  if (end > 0 && end < text.length && text.charCodeAt(end - 1) >= 0xd800 &&
      text.charCodeAt(end - 1) <= 0xdbff) { end-- }
  return text.substring(0, end)
}

function bounded(text: string, limit: number): string {
  return text.length <= limit ? text : prefix(text, limit - TRUNCATED.length) + TRUNCATED
}

export function redactGenerationError(text: string, credential: string = ''): string {
  try { return bounded(redactGenerationText(text, credential), 2048) }
  catch (_e) { return 'Request failed' }
}

function utf8Size(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i)
    if (code < 0x80) { bytes++ }
    else if (code < 0x800) { bytes += 2 }
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length &&
        text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++ }
    else { bytes += 3 }
  }
  return bytes
}

function write(path: string, text: string, append: boolean): string {
  let file: fs.File | null = null
  let initialSize = -1
  let attemptedWrite = false
  try {
    let bytes = text.length > 0 ? new util.TextEncoder().encodeInto(text) : new Uint8Array(0)
    file = fs.openSync(path, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY |
      (append ? fs.OpenMode.APPEND : fs.OpenMode.TRUNC))
    initialSize = append ? fs.statSync(file.fd).size : 0
    let offset = 0
    while (offset < bytes.byteLength) {
      attemptedWrite = true
      let written = fs.writeSync(file.fd, bytes.buffer.slice(bytes.byteOffset + offset, bytes.byteOffset + bytes.byteLength))
      if (!Number.isInteger(written) || written <= 0 || written > bytes.byteLength - offset) {
        throw new Error('Incomplete generation log write')
      }
      offset += written
    }
    return 'ok'
  } catch (_e) {
    if (file !== null && initialSize >= 0 && attemptedWrite) {
      try { fs.truncateSync(file.fd, initialSize) } catch (_e) { return 'partial' }
    }
    return 'failed'
  } finally {
    if (file !== null) { try { fs.closeSync(file) } catch (_e) {} }
  }
}

function atomicText(path: string, text: string): void {
  try {
    if (write(path + '.tmp', text, false) === 'ok') { fs.renameSync(path + '.tmp', path) }
  } catch (_e) {}
}

export class GenerationEnd {
  finish: string = ''
  status?: string
  error?: string
  input_tokens?: number
  cached_tokens?: number
  output_tokens?: number
}

class GenerationRedactor {
  private secrets: string[] = []
  private exactPending: string = ''
  private pending: string = ''
  private mode: string = 'plain'
  private word: boolean = false
  private disabled: boolean = false
  private surrogate: string = ''

  constructor(credential: string) {
    if (credential.length === 0) { return }
    this.secrets.push(credential)
    try {
      let escaped = JSON.stringify(credential)
      escaped = escaped.substring(1, escaped.length - 1)
      if (escaped !== credential) { this.secrets.push(escaped) }
    } catch (_e) { this.disabled = true }
  }

  push(text: string, final: boolean = false): string {
    if (this.disabled) { return '' }
    text = this.surrogate + text
    this.surrogate = ''
    if (!final && text.length > 0) {
      let last = text.charCodeAt(text.length - 1)
      if (last >= 0xd800 && last <= 0xdbff) {
        this.surrogate = text.charAt(text.length - 1)
        text = text.substring(0, text.length - 1)
      }
    }
    let exact = ''
    if (this.secrets.length === 0) { exact = text }
    else {
      for (let i = 0; i < text.length; i++) {
        this.exactPending += text.charAt(i)
        while (this.exactPending.length > 0) {
          if (this.secrets.indexOf(this.exactPending) >= 0) {
            exact += '[redacted]'
            this.exactPending = ''
            break
          }
          if (this.secrets.some((secret: string): boolean => secret.startsWith(this.exactPending))) { break }
          exact += this.exactPending.charAt(0)
          this.exactPending = this.exactPending.substring(1)
        }
      }
      if (final && this.exactPending.length > 0) {
        exact += '[redacted]'
        this.exactPending = ''
      }
    }
    let safe = ''
    let i = 0
    while (i < exact.length) {
      let ch = exact.charAt(i)
      if (this.mode === 'sk' || this.mode === 'token' || this.mode === 'auth') {
        let hidden = this.mode === 'sk' ? /[A-Za-z0-9_-]/.test(ch) :
          this.mode === 'token' ? !/[\s"'\\]/.test(ch) : !/[\r\n"']/.test(ch)
        if (!hidden) { this.mode = 'plain'; continue }
      } else if (this.mode === 'token-gap') {
        if (!/\s/.test(ch)) {
          this.mode = 'token'
          continue
        }
      } else if (this.mode === 'auth-gap') {
        if (!/\s/.test(ch)) {
          this.mode = 'auth'
          if (ch !== '"' && ch !== "'") { continue }
        }
      } else if (this.mode === 'bearer') {
        if (/\s/.test(ch)) {
          this.pending += ch
          if (this.pending.length > 128) {
            safe += '[redacted]'; this.pending = ''; this.mode = 'token-gap'
          }
        } else if (/\s$/.test(this.pending) && !/["'\\=]/.test(ch)) {
          safe += '[redacted]'; this.pending = ''; this.mode = 'token'
        } else {
          safe += this.pending; this.pending = ''; this.mode = 'plain'
          continue
        }
      } else if (this.mode === 'auth-quote' || this.mode === 'auth-colon') {
        if (this.mode === 'auth-quote' && (ch === '"' || ch === "'")) {
          this.pending += ch; this.mode = 'auth-colon'
        } else if (/\s/.test(ch)) {
          this.pending += ch; this.mode = 'auth-colon'
          if (this.pending.length > 128) {
            safe += '[redacted]'; this.pending = ''; this.mode = 'auth'
          }
        } else if (ch === ':' || ch === '=') {
          safe += '[redacted]'; this.pending = ''; this.mode = 'auth-gap'
        } else {
          safe += this.pending; this.pending = ''; this.mode = 'plain'
          continue
        }
      } else {
        if (this.pending.length > 0 || (!this.word && /[aAbBsS]/.test(ch))) {
          this.pending += ch
          let lower = this.pending.toLowerCase()
          if (this.pending === 'sk-') {
            safe += '[redacted]'; this.pending = ''; this.mode = 'sk'
          } else if (lower === 'bearer' || lower === 'basic') {
            this.mode = 'bearer'
          } else if (lower === 'authorization') {
            this.mode = 'auth-quote'
          } else if (!'bearer'.startsWith(lower) && !'basic'.startsWith(lower) &&
              !'authorization'.startsWith(lower) && !'sk-'.startsWith(this.pending)) {
            safe += this.pending; this.pending = ''
          }
        } else { safe += ch }
      }
      this.word = /[A-Za-z0-9_]/.test(ch)
      i++
    }
    if (final) {
      safe += this.pending
      this.pending = ''
      this.secrets = []
    }
    return safe
  }
}

export class GenerationRequestLog {
  readonly id: string
  private path: string
  private owner: GenerationMonitor
  private credential: string
  private redactors: Map<string, GenerationRedactor> = new Map<string, GenerationRedactor>()
  private startedAt: number = Date.now()
  private ended: boolean = false
  private seq: number = 0
  private queued: string = ''
  private queuedBytes: number = 0
  private timer: number = -1

  constructor(owner: GenerationMonitor, path: string, id: string, credential: string = '') {
    this.owner = owner
    this.path = path
    this.id = id
    this.credential = credential
  }

  delta(channel: string, text: string): void {
    try {
      if (this.ended || text.length === 0 ||
          (channel !== 'content' && channel !== 'reasoning' && channel !== 'tool')) { return }
      let redactor = this.redactors.get(channel)
      if (redactor === undefined) {
        redactor = new GenerationRedactor(this.credential)
        this.redactors.set(channel, redactor)
      }
      this.enqueue(channel, redactor.push(text))
    } catch (_e) {}
  }

  private enqueue(channel: string, safe: string): void {
    try {
      while (safe.length > 0) {
        let chunk = prefix(safe, PROMPT_CHARS)
        safe = safe.substring(chunk.length)
        let event: Record<string, Object> = {}
        event['event'] = 'delta'
        event['id'] = this.id
        event['seq'] = this.seq + 1
        event['channel'] = channel
        event['text'] = chunk
        let line = JSON.stringify(event) + '\n'
        this.seq++
        this.queued += line
        this.queuedBytes += utf8Size(line)
        if (this.queuedBytes >= FLUSH_BYTES) { this.flush() }
        else if (this.timer === -1) {
          this.timer = setTimeout((): void => { this.timer = -1; this.flush() }, 100)
        }
      }
    } catch (_e) {}
  }

  flush(): void {
    try {
      if (this.timer !== -1) { clearTimeout(this.timer); this.timer = -1 }
      let text = this.queued
      this.queued = ''
      this.queuedBytes = 0
      if (text.length > 0) { this.owner.append(this.path, text) }
    } catch (_e) {}
  }

  end(result: GenerationEnd): void {
    if (this.ended) { return }
    this.ended = true
    try {
      this.redactors.forEach((redactor: GenerationRedactor, channel: string): void => {
        this.enqueue(channel, redactor.push('', true))
      })
      this.flush()
      let event: Record<string, Object> = {}
      event['event'] = 'end'
      event['id'] = this.id
      event['seq'] = ++this.seq
      event['finish'] = bounded(redactGenerationText(result.finish || 'unknown', this.credential), 128)
      if (result.status === 'error' || result.status === 'cancelled') { event['status'] = result.status }
      if (result.error !== undefined) { event['error'] = redactGenerationError(result.error, this.credential) }
      if (result.input_tokens !== undefined && Number.isFinite(result.input_tokens) && result.input_tokens >= 0) {
        event['input_tokens'] = result.input_tokens
      }
      if (result.cached_tokens !== undefined && Number.isFinite(result.cached_tokens) && result.cached_tokens >= 0) {
        event['cached_tokens'] = result.cached_tokens
      }
      if (result.output_tokens !== undefined && Number.isFinite(result.output_tokens) && result.output_tokens >= 0) {
        event['output_tokens'] = result.output_tokens
      }
      event['elapsed_ms'] = Math.max(0, Date.now() - this.startedAt)
      this.owner.append(this.path, JSON.stringify(event) + '\n')
    } catch (_e) {
    } finally {
      this.credential = ''
      this.redactors.clear()
      this.owner.release(this.path)
    }
  }

  fail(message: string): void {
    let result = new GenerationEnd()
    result.finish = 'error'
    result.status = 'error'
    result.error = message
    this.end(result)
  }

  cancel(): void {
    let result = new GenerationEnd()
    result.finish = 'cancelled'
    result.status = 'cancelled'
    this.end(result)
  }
}

export type GenerationRunOutcome = 'accepted' | 'failed' | 'cancelled'

class GenerationRunState {
  context: GenerationRunContext
  path: string
  credentials: Set<string> = new Set<string>()
  private credentialOverflow: boolean = false
  startedAt: number = Date.now()

  constructor(context: GenerationRunContext, path: string, credential: string) {
    this.context = context
    this.path = path
    this.registerCredential(credential)
  }

  registerCredential(credential: string): void {
    if (credential.length === 0 || this.credentials.has(credential)) { return }
    if (this.credentials.size >= 64) { this.credentialOverflow = true; return }
    this.credentials.add(credential)
  }

  redactError(error: string): string {
    if (this.credentialOverflow) { return 'Request failed' }
    try {
      this.credentials.forEach((credential: string): void => { error = redactGenerationText(error, credential) })
      return redactGenerationError(error)
    } catch (_e) { return 'Request failed' }
  }
}

export class GenerationMonitor {
  private root: string = ''
  private mode: string = 'deepseek'
  private active: Map<string, number> = new Map<string, number>()
  private blocked: Set<string> = new Set<string>()
  private partial: Set<string> = new Set<string>()
  private runs: Map<string, GenerationRunState> = new Map<string, GenerationRunState>()

  startRun(title: string, mode: string, credential: string = ''): GenerationRunContext {
    if (mode !== 'deepseek' && mode !== 'local' && mode !== 'server') { mode = this.mode }
    let safeTitle = ''
    try { safeTitle = bounded(redactGenerationText(title, credential), 2048) } catch (_e) {}
    let context: GenerationRunContext = { runId: SESSION + '-' + (++sequence).toString(), title: safeTitle, mode: mode }
    let source = mode === 'deepseek' ? 'cloud' : mode
    let path = this.root.length > 0 ? this.root + '/' + source + '-live.jsonl' : ''
    let state = new GenerationRunState(context, path, credential)
    this.runs.set(context.runId, state)
    try {
      this.retain(path)
      let event: Record<string, Object> = {}
      event['event'] = 'run_begin'
      event['id'] = context.runId
      event['title'] = context.title
      event['mode'] = context.mode
      event['source'] = source
      event['time'] = new Date().toISOString()
      this.append(path, JSON.stringify(event) + '\n')
    } catch (_e) {}
    return context
  }

  endRun(context: GenerationRunContext | undefined, outcome: GenerationRunOutcome, error?: string): void {
    if (context === undefined) { return }
    let state = this.runs.get(context.runId)
    if (state === undefined || state.context !== context) { return }
    this.runs.delete(context.runId)
    try {
      let event: Record<string, Object> = {}
      event['event'] = 'run_end'
      event['id'] = context.runId
      event['outcome'] = outcome
      if (error !== undefined) { event['error'] = state.redactError(error) }
      event['elapsed_ms'] = Math.max(0, Date.now() - state.startedAt)
      event['time'] = new Date().toISOString()
      this.append(state.path, JSON.stringify(event) + '\n')
    } catch (_e) {
    } finally {
      state.credentials.clear()
      this.release(state.path)
    }
  }

  private retain(path: string): void {
    if (path.length === 0) { return }
    if ((this.active.get(path) || 0) === 0) {
      if (this.partial.has(path)) {
        try {
          fs.renameSync(path, path + '.1')
          this.partial.delete(path)
          this.blocked.delete(path)
        } catch (_e) {}
      } else {
        this.blocked.delete(path)
        try {
          if (fs.statSync(path).size >= ROTATE_BYTES) { fs.renameSync(path, path + '.1') }
        } catch (_e) {}
      }
    }
    this.active.set(path, (this.active.get(path) || 0) + 1)
  }

  init(filesDir: string, mode: string): void {
    try {
      this.root = filesDir.length > 0 ? filesDir + '/vera' : ''
      if (this.root.length > 0) { try { fs.mkdirSync(this.root, true) } catch (_e) {} }
      this.setMode(mode)
    } catch (_e) {}
  }

  setMode(mode: string): void {
    try {
      if (mode !== 'deepseek' && mode !== 'local' && mode !== 'server') { return }
      this.mode = mode
      if (this.root.length === 0) { return }
      let descriptor: Record<string, Object> = {}
      descriptor['version'] = 1
      descriptor['mode'] = mode
      atomicText(this.root + '/generation-mode.json', JSON.stringify(descriptor))
    } catch (_e) {}
  }

  publishSource(source: string, mode: string, credential: string = '', cancellation?: OperationCancellation): void {
    try {
      if (source.length === 0 || (mode !== 'deepseek' && mode !== 'local' && mode !== 'server')) { return }
      let log = this.begin(mode === 'deepseek' ? 'cloud' : mode, 'assembled source', '', '', '', undefined, credential, mode, cancellation)
      log.delta('content', source)
      let result = new GenerationEnd()
      result.finish = 'stop'
      log.end(result)
    } catch (_e) {}
  }

  begin(source: string, kind: string, model: string, turn: string, prompt: string,
      budget?: number, credential: string = '', mode: string = this.mode,
      cancellation?: OperationCancellation): GenerationRequestLog {
    let context = cancellation?.generationRun
    if (context !== undefined) {
      mode = context.mode
      let state = this.runs.get(context.runId)
      if (state !== undefined && state.context === context) { state.registerCredential(credential) }
    }
    if (mode !== 'deepseek' && mode !== 'local' && mode !== 'server') { mode = this.mode }
    let stem = mode === 'deepseek' ? 'cloud' : mode
    let path = this.root.length > 0 ? this.root + '/' + stem + '-live.jsonl' : ''
    let id = SESSION + '-' + (++sequence).toString()
    let log = new GenerationRequestLog(this, path, id, credential)
    try {
      this.retain(path)
      let safePrompt = redactGenerationText(prompt, credential)
      if (path.length > 0 && kind !== 'assembled source') { atomicText(this.root + '/' + stem + '-prompt.txt', safePrompt) }
      let event: Record<string, Object> = {}
      event['event'] = 'begin'
      event['id'] = id
      event['mode'] = mode
      if (context !== undefined) { event['run_id'] = context.runId }
      event['seq'] = 0
      event['source'] = bounded(redactGenerationText(source, credential), 1024)
      event['kind'] = bounded(redactGenerationText(kind, credential), 1024)
      event['model'] = bounded(redactGenerationText(model, credential), 1024)
      event['turn'] = bounded(redactGenerationText(turn, credential), 1024)
      event['time'] = new Date().toISOString()
      event['prompt'] = bounded(safePrompt, PROMPT_CHARS)
      if (budget !== undefined && Number.isFinite(budget) && budget >= 0) { event['budget'] = budget }
      this.append(path, JSON.stringify(event) + '\n')
    } catch (_e) {}
    return log
  }

  append(path: string, text: string): void {
    if (path.length === 0 || this.blocked.has(path)) { return }
    let result = write(path, text, true)
    if (result !== 'ok') { this.blocked.add(path) }
    if (result === 'partial') { this.partial.add(path) }
  }

  release(path: string): void {
    let count = this.active.get(path) || 0
    if (count <= 1) { this.active.delete(path) }
    else { this.active.set(path, count - 1) }
  }
}

export const generationMonitor: GenerationMonitor = new GenerationMonitor()
