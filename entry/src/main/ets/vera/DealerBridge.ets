/**
 * Every request Vera makes to the configured cloud model or to Jev goes through the dealer harness (libdealer.so,
 * github.com/arkts-dev/dealer): DeepSeekEngine (the plan, the sections, the blocks' text and holes, Generate with its
 * tools), the chat (VeraChat), Vera.Ask, Vera.Live and TypeSafe's decisions (VeraSelector). There is no other way to the
 * model; what does not pass here is JevProxy, which reads logprobs dealer does not give.
 *
 * Dealer builds each request, parses the stream and runs a step's tool calls. The network and the tools stay here: dealer
 * hands each HTTP request to send() below, which answers through @kit.NetworkKit (so USB network keeps working), and each
 * tool call to the handler of the session that asked for it. A reply cut at the token limit comes back with finish reason
 * "length", as the repairs expect.
 */

import { http } from '@kit.NetworkKit'
import { util } from '@kit.ArkTS'
import { BusinessError } from '@kit.BasicServicesKit'
import {
  dealerInit, dealerHead, dealerChunk, dealerFinish, dealerAddProvider, dealerAddModel, dealerAddTool,
  dealerToolFinish, dealerCancel, dealerStream, dealerDecide, dealerSessionCreate, dealerSessionFree,
  dealerSessionSetSystem, dealerSessionSetOptions, dealerSessionSetTools, dealerSessionAppend,
  dealerSessionAppendAssistant, dealerSessionSubmit, dealerSessionStep,
  DealerNativeRequest, DealerNativeResponse, DealerNativeQuestion, DealerNativeOption, DealerNativeDecision,
  DealerNativeMessage, DealerNativeChat, DealerNativeProvider, DealerNativeModel, DealerNativeTool
} from 'libdealer.so'
import { settings } from './SettingsStore'
import { OperationCancellation, throwIfCancelled } from './OperationCancellation'
import { TurnTiming, logStep, logTurn, traceTurn } from './VeraTiming'

const TAG: string = 'VERA-DEALER'
const EVENT_STREAM: string = 'text/event-stream'
const CONNECT_TIMEOUT: number = 15000
const READ_TIMEOUT: number = 300000
/** Dealer's DEALER_MODEL_RESPONSE: the answer came, and was not what the API allows. */
const BAD_RESPONSE: string = '22'

/** One response: its text, why it ended ("stop", "tool_calls", "length", ...) and what it cost. */
export class DealerReply {
  text: string = ''
  reasoning: string = ''
  finishReason: string = ''
  inputTokens: number = 0
  outputTokens: number = 0
  /** Prompt tokens read from the provider's cache. */
  cachedTokens: number = 0
  /** How many tools it called. */
  calls: number = 0
  /** Whether the turn ended with it; its tools have run otherwise. */
  complete: boolean = false
  /** From the request to the first text; 0 when there was none. */
  firstTextMs: number = 0
  timing: TurnTiming = new TurnTiming()
}

/** A message of a request without tools: role 'user' or 'assistant'. */
export class DealerMessage {
  role: string
  text: string
  constructor(role: string, text: string) { this.role = role; this.text = text }
}

/** How one request asks. */
export class DealerStep {
  maxTokens: number = 4096
  thinking: boolean = false
  temperature: number = 0
  /** The tools offered, by name; a session's only. */
  tools: string[] = []
  /** "none": the tools are shown but cannot be called. */
  toolChoice: string = ''
}

/** What a response says as it goes. */
export class DealerWatch {
  onText: (piece: string) => void = (_piece: string): void => {}
  onReasoning: (piece: string) => void = (_piece: string): void => {}
  onToolStarted: (name: string) => void = (_name: string): void => {}
}

/** A tool's definition, in the request's own form: {type: 'function', function: {name, description, parameters}}. */
export type DealerToolSchema = Record<string, Object>
/** Runs a tool call of a step: (tool name, its arguments) -> the result text. The calls of one step run together. */
export type DealerToolHandler = (name: string, args: Record<string, Object>) => Promise<string>

/** A call dealer refused or could not make. */
export class DealerError extends Error {
  /** Dealer's status (dealer.h), as text. */
  status: string = ''
  /** The HTTP status the service refused with, and its body; 0 when it was not an HTTP answer. */
  httpCode: number = 0
  httpBody: string = ''
}

/** A call that waits for a service, while it does. */
class Call {
  timing: TurnTiming
  /** What the service refused it with; 0 when it did not. */
  httpCode: number = 0
  httpBody: string = ''
  cancelled: boolean = false
  /** Ends its HTTP request. */
  hangUp: (why: string) => void = (_why: string): void => {}
  constructor(timing: TurnTiming) { this.timing = timing }
}

class Endpoint {
  provider: string = ''
  model: string = ''
}

/** Times one response and gathers what its trace needs. */
class Watched {
  timing: TurnTiming = new TurnTiming()
  firstTextMs: number = 0
  toolsAt: number = 0
  private watch: DealerWatch

  constructor(watch: DealerWatch) {
    this.watch = watch
    this.timing.sentAt = Date.now()
  }

  saw(kind: string, text: string): void {
    if (kind === 'text') {
      if (this.firstTextMs === 0) { this.firstTextMs = Date.now() - this.timing.sentAt }
      this.timing.saw('content')
      this.watch.onText(text)
    } else if (kind === 'reasoning') {
      this.timing.saw('reasoning')
      this.watch.onReasoning(text)
    } else if (kind === 'tool_started') {
      // The response ends at its first tool call.
      if (this.toolsAt === 0) {
        this.timing.saw('tool')
        this.timing.endAt = Date.now()
        this.toolsAt = this.timing.endAt
      }
      this.watch.onToolStarted(text)
    }
  }

  reply(response: DealerNativeResponse): DealerReply {
    let timing = this.timing
    if (timing.endAt === 0) { timing.endAt = Date.now() }
    timing.finishReason = response.finishReason
    timing.toolCalls = response.calls.length
    timing.inputTokens = Math.max(0, response.usage.input)
    timing.outputTokens = Math.max(0, response.usage.output)
    timing.cachedTokens = Math.max(0, response.usage.cacheRead)
    let reply = new DealerReply()
    reply.text = response.text
    reply.reasoning = response.reasoning
    reply.finishReason = response.finishReason
    reply.inputTokens = timing.inputTokens
    reply.outputTokens = timing.outputTokens
    reply.cachedTokens = timing.cachedTokens
    reply.calls = response.calls.length
    reply.complete = response.complete
    reply.firstTextMs = this.firstTextMs
    reply.timing = timing
    return reply
  }
}

/** One turn with tools, step by step; the caller says before each step how it asks and may add to what the model sees. */
export class DealerSession {
  private bridge: Bridge
  private purpose: string
  private id: string
  private handle: number = 0
  private watch: DealerWatch
  private watched: Watched
  private round: number = 0

  constructor(bridge: Bridge, purpose: string, id: string, watch: DealerWatch) {
    this.bridge = bridge
    this.purpose = purpose
    this.id = id
    this.watch = watch
    this.watched = new Watched(watch)
    let at = bridge.chatModel()
    this.handle = dealerSessionCreate(id, at.provider, at.model, (kind: string, text: string): void => {
      this.watched.saw(kind, text)
    })
  }

  system(text: string): void { dealerSessionSetSystem(this.handle, text) }

  /** A message the model sees as the person's; it starts no turn. */
  user(text: string): void { dealerSessionAppend(this.handle, text) }

  assistant(text: string): void { dealerSessionAppendAssistant(this.handle, text) }

  /** The message the turn answers. */
  submit(text: string): void { dealerSessionSubmit(this.handle, text) }

  /** One response and the tools it calls, which go to `tools`. */
  async step(step: DealerStep, tools: DealerToolHandler, cancellation?: OperationCancellation): Promise<DealerReply> {
    dealerSessionSetTools(this.handle, step.tools)
    dealerSessionSetOptions(this.handle, JSON.stringify(requestOptions(step, true)))
    this.round++
    let watched = new Watched(this.watch)
    this.watched = watched
    this.bridge.handlers.set(this.id, tools)
    try {
      let send = (): Promise<DealerNativeResponse> => this.bridge.call<DealerNativeResponse>(
        (call: number): Promise<DealerNativeResponse> => dealerSessionStep(call, this.handle), watched.timing, cancellation, 0)
      let response: DealerNativeResponse
      try {
        response = await send()
      } catch (e) {
        // Say a tool call whose arguments are not JSON: dealer keeps nothing of such an answer. Asked once more.
        if ((e as DealerError).status !== BAD_RESPONSE || watched.firstTextMs > 0) { throw e as Error }
        response = await send()
      }
      let reply = watched.reply(response)
      let calls: Object[] = []
      for (let call of response.calls) {
        let traced: Record<string, Object> = {}
        traced['name'] = call.name
        traced['arguments'] = call.arguments
        calls.push(traced)
      }
      logTurn(this.purpose, this.round, watched.timing)
      traceTurn(this.purpose, this.round, watched.timing, reply.reasoning, reply.text, calls,
        step.tools.length > 0 && step.toolChoice !== 'none')
      if (watched.toolsAt > 0) {
        logStep('tools', watched.toolsAt, 'src=' + this.purpose + ' round=' + this.round.toString() + ' calls=' +
          response.calls.map((call): string => call.name).join(','))
      }
      return reply
    } finally {
      this.bridge.handlers.delete(this.id)
    }
  }

  close(): void { dealerSessionFree(this.handle) }
}

class Bridge {
  private opened: boolean = false
  private numbers: number = 0
  private calls: Map<number, Call> = new Map<number, Call>()
  /** Provider ids by base URL and key, and the models registered with each. */
  private providers: Map<string, string> = new Map<string, string>()
  private models: Set<string> = new Set<string>()
  private schemas: DealerToolSchema[] = []
  private registeredTools: Set<string> = new Set<string>()
  /** The tool handler of each session with a step going, by the session's id. */
  handlers: Map<string, DealerToolHandler> = new Map<string, DealerToolHandler>()

  /** The tools any session may offer; give them before the first session. */
  defineTools(schemas: DealerToolSchema[]): void {
    for (let schema of schemas) {
      if (!this.schemas.some((s: DealerToolSchema): boolean => toolName(s) === toolName(schema))) { this.schemas.push(schema) }
    }
  }

  /** Opens dealer and registers the tools, once. */
  private open(): void {
    if (!this.opened) {
      dealerInit((exchange: number, call: number, request: DealerNativeRequest): void => this.send(exchange, call, request))
      this.opened = true
    }
    for (let schema of this.schemas) {
      let name = toolName(schema)
      if (this.registeredTools.has(name)) { continue }
      let fn = schema['function'] as Record<string, Object>
      let tool: DealerNativeTool = {
        name: name, description: fn['description'] as string, inputSchema: JSON.stringify(fn['parameters'])
      }
      dealerAddTool(tool, (run: number, session: string, called: string, args: string): void =>
        this.execute(run, session, called, args))
      this.registeredTools.add(name)
    }
  }

  /**
   * The provider and model at this address and key. Dealer keeps both for good under their ids, so a changed address or
   * key is another provider.
   */
  private endpoint(kind: string, base: string, key: string, model: string, decision: boolean): Endpoint {
    this.open()
    let at = new Endpoint()
    at.model = model
    let place = base + '\n' + key
    let known = this.providers.get(place)
    if (known === undefined) {
      known = kind + '-' + (this.providers.size + 1).toString()
      let provider: DealerNativeProvider = {
        id: known, baseUrl: base.endsWith('/') ? base : base + '/',
        chatPath: decision ? '' : 'chat/completions', decisionPath: decision ? 'systemone' : ''
      }
      dealerAddProvider(provider)
      this.providers.set(place, known)
    }
    at.provider = known
    if (!this.models.has(known + '\n' + model)) {
      let added: DealerNativeModel = { provider: known, id: model, key: key, decision: decision }
      dealerAddModel(added)
      this.models.add(known + '\n' + model)
      console.info(TAG + ' model ' + model + ' at ' + known)
    }
    return at
  }

  /** The configured cloud model. */
  chatModel(): Endpoint {
    return this.endpoint(settings.isDeepSeek() ? 'deepseek' : 'cloud', settings.getBaseUrl(), settings.getApiKey(),
      settings.getModel(), false)
  }

  /** A turn with tools, for the configured cloud model. */
  session(purpose: string, watch: DealerWatch): DealerSession {
    return new DealerSession(this, purpose, 'vera-' + purpose + '-' + (++this.numbers).toString(), watch)
  }

  /**
   * One request without tools to the configured cloud model. Stopped by `cancellation`, and after `timeoutMs` (0: no
   * limit), when it throws.
   */
  async ask(purpose: string, system: string, messages: DealerMessage[], step: DealerStep, watch: DealerWatch,
      cancellation?: OperationCancellation, timeoutMs: number = 0): Promise<DealerReply> {
    let at = this.chatModel()
    let request: DealerNativeChat = {
      system: system,
      messages: messages.map((m: DealerMessage): DealerNativeMessage => {
        let given: DealerNativeMessage = { role: m.role, text: m.text }
        return given
      }),
      options: JSON.stringify(requestOptions(step, false))
    }
    let watched = new Watched(watch)
    let response = await this.call<DealerNativeResponse>((call: number): Promise<DealerNativeResponse> =>
      dealerStream(call, at.provider, at.model, request, (kind: string, text: string): void => watched.saw(kind, text)),
      watched.timing, cancellation, timeoutMs)
    let reply = watched.reply(response)
    logTurn(purpose, 1, watched.timing)
    traceTurn(purpose, 1, watched.timing, reply.reasoning, reply.text, [], false)
    return reply
  }

  /**
   * TypeSafe's systemone service at `base`: the request body in, the answer body out, in the service's own form. Stopped
   * by `cancellation`, and after `timeoutMs`, when it throws.
   */
  async decide(base: string, key: string, body: string, cancellation?: OperationCancellation,
      timeoutMs: number = 0): Promise<string> {
    let request = JSON.parse(body) as Record<string, Object>
    let at = this.endpoint('decision', base, key, request['model'] as string, true)
    let questions = questionsOf(request['questions'] as Record<string, Object>)
    let timing = new TurnTiming()
    let decision = await this.call<DealerNativeDecision>((call: number): Promise<DealerNativeDecision> =>
      dealerDecide(call, at.provider, at.model, JSON.stringify(request['state']), questions), timing, cancellation, timeoutMs)
    return answerBody(decision)
  }

  /** Makes a call that waits for a service: its number is dealer's for it, its failure a DealerError. */
  async call<T>(start: (call: number) => Promise<T>, timing: TurnTiming, cancellation: OperationCancellation | undefined,
      timeoutMs: number): Promise<T> {
    throwIfCancelled(cancellation)
    let number = ++this.numbers
    let call = new Call(timing)
    this.calls.set(number, call)
    // The request stops at once, without waiting for its next piece or its own read timeout.
    let cancel = (): void => {
      call.cancelled = true
      dealerCancel(number)
      call.hangUp('cancelled')
    }
    let timedOut = false
    let timer = timeoutMs > 0 ? setTimeout((): void => {
      timedOut = true
      cancel()
    }, timeoutMs) : -1
    let stop = cancellation !== undefined ? cancellation.onCancel(cancel) : (): void => {}
    try {
      return await start(number)
    } catch (e) {
      throwIfCancelled(cancellation)
      let failure = new DealerError(timedOut ? 'no answer within ' + timeoutMs.toString() + ' ms' : (e as Error).message)
      failure.status = String((e as BusinessError).code)
      failure.httpCode = call.httpCode
      failure.httpBody = call.httpBody
      console.warn(TAG + ' call failed: ' + failure.message + ' ' + call.httpBody.substring(0, 300))
      throw failure
    } finally {
      if (timer !== -1) { clearTimeout(timer) }
      stop()
      this.calls.delete(number)
      // What dealer no longer reads, say the rest of a stream it could not.
      call.hangUp('no longer wanted')
    }
  }

  private execute(run: number, session: string, name: string, args: string): void {
    let handler = this.handlers.get(session)
    if (handler === undefined) {
      dealerToolFinish(run, true, 'This tool is not available here.')
      return
    }
    let running: Promise<string>
    try {
      running = handler(name, JSON.parse(args) as Record<string, Object>)
    } catch (e) {
      // Thrown before the handler had a promise to give: unanswered, the call would hold its step for good.
      dealerToolFinish(run, true, name + ' failed: ' + (e as Error).message)
      return
    }
    running.then((text: string): void => dealerToolFinish(run, false, text),
      (e: Error): void => dealerToolFinish(run, true, name + ' failed: ' + e.message))
  }

  /**
   * Does dealer's HTTP request. An event stream is passed on as it arrives; anything else (an error body, a JSON answer)
   * is kept until the status is known, because dealer reads the status before the body and requestInStream gives it only
   * at the end.
   */
  private send(exchange: number, number: number, request: DealerNativeRequest): void {
    let call = this.calls.get(number)
    if (call === undefined || call.cancelled) {
      dealerFinish(exchange, 'cancelled')
      return
    }
    let asked: Call = call
    asked.timing.bodyChars = request.body.length
    let client = http.createHttp()
    let contentType = ''
    let streamed = false
    let ended = false
    let kept: ArrayBuffer[] = []
    let decoder = util.TextDecoder.create('utf-8')
    let close = (failure: string): void => {
      if (ended) { return }
      ended = true
      dealerFinish(exchange, failure)
      try { client.off('dataReceive') } catch (_e) {}
      try { client.off('headersReceive') } catch (_e) {}
      try { client.destroy() } catch (_e) {}
    }
    asked.hangUp = close
    client.on('headersReceive', (headers: Object): void => { contentType = contentTypeOf(headers) })
    client.on('dataReceive', (chunk: ArrayBuffer): void => {
      if (ended) { return }
      // An event stream may open with a comment line (": keep-alive") before its first "data:".
      let opening = decoder.decodeToString(new Uint8Array(chunk.slice(0, 5)), { stream: false })
      if (!streamed && kept.length === 0 && (contentType.indexOf(EVENT_STREAM) >= 0 ||
        opening === 'data:' || opening.startsWith(':'))) {
        streamed = true
        dealerHead(exchange, 200, EVENT_STREAM)
      }
      if (streamed) {
        dealerChunk(exchange, chunk)
      } else {
        kept.push(chunk)
      }
    })
    let options: http.HttpRequestOptions = {
      method: http.RequestMethod.POST,
      header: request.header,
      extraData: request.body,
      connectTimeout: CONNECT_TIMEOUT,
      readTimeout: READ_TIMEOUT
    }
    client.requestInStream(request.url, options).then((code: number): void => {
      if (ended) { return }
      if (code !== 200) {
        asked.httpCode = code
        let text = util.TextDecoder.create('utf-8')
        kept.forEach((chunk: ArrayBuffer): void => {
          asked.httpBody += text.decodeToString(new Uint8Array(chunk), { stream: true })
        })
      }
      if (streamed) {
        close(code === 200 ? '' : 'HTTP ' + code.toString() + ' after the stream began')
        return
      }
      dealerHead(exchange, code, contentType.length > 0 ? contentType : 'application/json')
      kept.forEach((chunk: ArrayBuffer): void => { dealerChunk(exchange, chunk) })
      close('')
    }).catch((e: Error): void => close('request failed: ' + e.message))
  }
}

/**
 * The request's fields beside its messages and tools. `thinking` is DeepSeek's own field; another endpoint gets
 * enable_thinking (the dashscope/glm switch, which the rest ignore), because glm-5.2 reasons by default and, with the
 * large limits a generation uses, streams reasoning for minutes. Dealer keeps a session's options between its steps, so
 * there a field this step has not is null, which removes it.
 */
function requestOptions(step: DealerStep, session: boolean): Record<string, Object | null> {
  let options: Record<string, Object | null> = {}
  if (settings.isDeepSeek()) {
    let mode: Record<string, Object> = {}
    mode['type'] = step.thinking ? 'enabled' : 'disabled'
    options['thinking'] = mode
  } else if (!step.thinking) {
    options['enable_thinking'] = false
  }
  if (step.thinking) {
    options['reasoning_effort'] = reasoningEffort()
  } else if (session) {
    options['reasoning_effort'] = null
  }
  options['temperature'] = step.temperature
  options['max_tokens'] = step.maxTokens
  if (step.toolChoice.length > 0) {
    options['tool_choice'] = step.toolChoice
  } else if (session) {
    options['tool_choice'] = null
  }
  return options
}

/** DeepSeek's efforts, which dealer holds requests to; it treats the ones between as 'high'. */
function reasoningEffort(): string {
  let effort = settings.getReasoningEffort()
  return ['none', 'low', 'high', 'max'].indexOf(effort) >= 0 ? effort : 'high'
}

function toolName(schema: DealerToolSchema): string {
  return (schema['function'] as Record<string, Object>)['name'] as string
}

function contentTypeOf(headers: Object): string {
  let all = headers as Record<string, Object>
  let found = ''
  Object.keys(all).forEach((name: string): void => {
    if (name.toLowerCase() === 'content-type') { found = String(all[name]) }
  })
  return found
}

/** A request body's questions: {name: {type, instructions, criteria}}, the criteria of a score being a list of levels. */
function questionsOf(asked: Record<string, Object>): DealerNativeQuestion[] {
  return Object.keys(asked).map((name: string): DealerNativeQuestion => {
    let question = asked[name] as Record<string, Object>
    let criteria = question['criteria']
    let options: DealerNativeOption[] = []
    if (Array.isArray(criteria)) {
      for (let level of criteria as Object[]) {
        let option: DealerNativeOption = { name: '', description: String(level) }
        options.push(option)
      }
    } else if (criteria !== undefined && criteria !== null) {
      let described = criteria as Record<string, string | null>
      for (let key of Object.keys(described)) {
        let option: DealerNativeOption = { name: key, description: described[key] }
        options.push(option)
      }
    }
    let given: DealerNativeQuestion = {
      type: question['type'] as string, name: name, instructions: question['instructions'] as string, options: options
    }
    return given
  })
}

/** The service's own answer body. */
function answerBody(decision: DealerNativeDecision): string {
  let answers: Record<string, Object> = {}
  for (let given of decision.answers) {
    let answer: Record<string, Object> = {}
    answer['type'] = given.type
    if (given.type === 'noul') {
      answer['noul'] = given.value
    } else {
      if (given.type === 'choice') { answer['choice'] = given.choice } else { answer['score'] = given.value }
      answer['confidence'] = given.confidence
      let probabilities: Record<string, Object> = {}
      for (let one of given.probabilities) { probabilities[one.name] = one.value }
      answer['probabilities'] = probabilities
    }
    answers[given.name] = answer
  }
  let usage: Record<string, Object> = {}
  if (decision.usage.input >= 0) { usage['input_tokens'] = decision.usage.input }
  if (decision.usage.output >= 0) { usage['output_tokens'] = decision.usage.output }
  let body: Record<string, Object> = {}
  body['model'] = decision.model
  body['answers'] = answers
  body['usage'] = usage
  return JSON.stringify(body)
}

export const dealer: Bridge = new Bridge()
