// libdealer.so (entry/src/main/cpp/napi_dealer.cpp) for the host checks: the same functions, with the requests dealer
// would build, its reading of the stream and its tool calls, in as much detail as DealerBridge.ets relies on. HTTP goes
// through DealerBridge's own transport, so a check stubs @kit.NetworkKit as ever.
//
// With VERA_DEALER_ADDON set to the addon tools/dealer-host/build.sh makes, the real dealer takes its place.
'use strict'

const CANCELLED = 4, INVALID_ARGUMENT = 1, INVALID_STATE = 2, TRANSPORT = 21, RESPONSE = 22

function failure(status, message) { return Object.assign(Error(message), {code: String(status)}) }

const count = tokens => typeof tokens === 'number' ? tokens : -1

function make() {
  const providers = new Map(), models = new Map(), tools = new Map()
  const exchanges = new Map(), runs = new Map(), calls = new Map(), sessions = new Map()
  let onSend = null, next = 1
  const keep = (map, value) => { map.set(next, value); return next++ }

  function found(provider, id) {
    const model = models.get(provider + '\n' + id)
    if (!model) throw failure(INVALID_ARGUMENT, 'Unknown model')
    return model
  }

  // The text events of an SSE body, as they come: data lines whole, the bytes of a chunk in any pieces.
  function* lines(state, bytes) {
    state.text += state.decoder.decode(bytes, {stream: true})
    for (let end = state.text.indexOf('\n'); end >= 0; end = state.text.indexOf('\n')) {
      const line = state.text.slice(0, end).trim()
      state.text = state.text.slice(end + 1)
      if (line.startsWith('data:')) yield line.slice(5).trim()
    }
  }

  // Sends one request for `call`; resolves with its status and body, its chunks going to onChunk as they come.
  function exchange(call, model, path, accept, body, onChunk) {
    const state = calls.get(call)
    return new Promise((resolve, reject) => {
      const header = {'content-type': 'application/json', accept, authorization: 'Bearer ' + model.key}
      const chunks = []
      let head = null, given = 0
      const id = keep(exchanges, {
        head(status) { head = status },
        chunk(bytes) { chunks.push(Buffer.from(bytes)); if (head === 200 && onChunk) onChunk(new Uint8Array(bytes)) },
        finish(why) {
          exchanges.delete(id)
          if (state.cancelled) return reject(failure(CANCELLED, 'Turn cancelled'))
          if (why) return reject(failure(TRANSPORT, why))
          if (head !== 200) return reject(failure(TRANSPORT, 'HTTP status ' + head))
          resolve(Buffer.concat(chunks).toString('utf8'))
        }
      })
      state.stop = () => reject(failure(CANCELLED, 'Turn cancelled'))
      onSend(id, call, {method: 'POST', url: model.base + path, header, body: JSON.stringify(body)})
    })
  }

  async function respond(call, model, request, onEvent) {
    const body = Object.assign({}, request.options, {model: model.id, messages: request.messages, stream: true, n: 1,
      stream_options: {include_usage: true}})
    if (request.tools && request.tools.length) body.tools = request.tools
    const stream = {text: '', decoder: new TextDecoder('utf-8')}
    const said = {text: '', reasoning: '', finish: '', usage: {}, calls: [], pending: new Map()}
    const read = data => {
      if (!data || data === '[DONE]') return
      let parsed
      try { parsed = JSON.parse(data) } catch (e) { return }
      if (parsed.usage) said.usage = parsed.usage
      const choice = (parsed.choices || [])[0]
      if (!choice) return
      const delta = choice.delta || {}
      if (delta.reasoning_content) { said.reasoning += delta.reasoning_content; onEvent('reasoning', delta.reasoning_content) }
      if (delta.content) { said.text += delta.content; onEvent('text', delta.content) }
      for (const part of delta.tool_calls || []) {
        const one = said.pending.get(part.index) || {id: '', name: '', arguments: ''}
        one.id += part.id || ''
        one.name += (part.function && part.function.name) || ''
        one.arguments += (part.function && part.function.arguments) || ''
        said.pending.set(part.index, one)
      }
      if (choice.finish_reason) said.finish = choice.finish_reason
    }
    await exchange(call, model, model.chatPath, 'text/event-stream', body, bytes => { for (const data of lines(stream, bytes)) read(data) })
    said.calls = [...said.pending.entries()].sort((a, b) => a[0] - b[0]).map(entry => entry[1])
    // As dealer holds a response to: a reason, and calls exactly when it is tool_calls.
    if (!said.finish || said.calls.some(one => { try { return Array.isArray(JSON.parse(one.arguments)) || typeof JSON.parse(one.arguments) !== 'object' || JSON.parse(one.arguments) === null } catch (e) { return true } })) {
      throw failure(RESPONSE, 'Invalid response')
    }
    return said
  }

  function response(said, complete) {
    const usage = said.usage
    return {complete, text: said.text, reasoning: said.reasoning, finishReason: said.finish, calls: said.calls,
      usage: {input: count(usage.prompt_tokens), output: count(usage.completion_tokens), cacheRead: count(usage.prompt_cache_hit_tokens)}}
  }

  // `work` as a call dealerCancel can stop.
  function waiting(call, work) {
    const state = {cancelled: false, stop: () => {}}
    calls.set(call, state)
    return work().finally(() => calls.delete(call))
  }

  function system(text) { return text ? [{role: 'system', content: text}] : [] }

  async function runTool(session, one) {
    const tool = session.tools.includes(one.name) ? tools.get(one.name) : undefined
    if (!tool) return {id: one.id, text: 'Tool error: Unknown or disabled tool "' + one.name + '"'}
    const args = JSON.parse(one.arguments), schema = tool.schema.function.parameters
    for (const key of schema.required || []) {
      if (typeof args !== 'object' || !args || typeof args[key] !== schema.properties[key].type) {
        return {id: one.id, text: 'Tool error: Invalid tool arguments: /' + key + ': expected type "' + schema.properties[key].type + '"'}
      }
    }
    session.onEvent('tool_started', one.name)
    const answer = await new Promise(resolve => tool.onExecute(keep(runs, resolve), session.id, one.name, one.arguments))
    return {id: one.id, text: answer.isError ? 'Tool error: ' + answer.text : answer.text}
  }

  async function step(call, session) {
    const request = {options: session.options, messages: system(session.system).concat(session.messages),
      tools: session.tools.map(name => tools.get(name).schema)}
    const said = await respond(call, session.model, request, session.onEvent)
    if (said.calls.length && said.finish !== 'tool_calls') throw failure(INVALID_STATE, 'Incomplete model response; tools not executed')
    const message = {role: 'assistant', content: said.text || null}
    if (said.reasoning) message.reasoning_content = said.reasoning
    if (said.calls.length) message.tool_calls = said.calls.map(one => ({id: one.id, type: 'function', function: {name: one.name, arguments: one.arguments}}))
    session.messages.push(message)
    if (!said.calls.length) { session.active = false; return response(said, true) }
    const state = calls.get(call)
    const stopped = new Promise((_, reject) => { state.stop = () => reject(failure(CANCELLED, 'Turn cancelled')) })
    const results = await Promise.race([Promise.all(said.calls.map(one => runTool(session, one))), stopped])
    for (const result of results) session.messages.push({role: 'tool', tool_call_id: result.id, content: result.text})
    return response(said, false)
  }

  const at = session => {
    if (!sessions.has(session)) throw failure(INVALID_ARGUMENT, 'Missing session')
    return sessions.get(session)
  }

  return {
    dealerInit(send) { if (!onSend) onSend = send },
    dealerHead(id, status) { exchanges.get(id).head(status) },
    dealerChunk(id, chunk) { exchanges.get(id).chunk(chunk) },
    dealerFinish(id, why) { const one = exchanges.get(id); if (one) one.finish(why) },
    dealerAddProvider(provider) {
      if (providers.has(provider.id)) throw failure(INVALID_STATE, 'Provider already registered')
      providers.set(provider.id, provider)
    },
    dealerAddModel(model) {
      const provider = providers.get(model.provider)
      models.set(model.provider + '\n' + model.id, {id: model.id, key: model.key, base: provider.baseUrl,
        chatPath: provider.chatPath, decisionPath: provider.decisionPath, decision: model.decision})
    },
    dealerAddTool(tool, onExecute) {
      tools.set(tool.name, {onExecute, schema: {type: 'function', function: {name: tool.name, description: tool.description,
        parameters: JSON.parse(tool.inputSchema)}}})
    },
    dealerToolFinish(run, isError, text) { const resolve = runs.get(run); runs.delete(run); if (resolve) resolve({isError, text}) },
    dealerCancel(call) { const state = calls.get(call); if (state) { state.cancelled = true; state.stop() } },
    dealerStream(call, provider, id, request, onEvent) {
      const model = found(provider, id)
      const messages = system(request.system).concat(request.messages.map(m => ({role: m.role, content: m.text})))
      return waiting(call, async () => response(await respond(call, model, {options: JSON.parse(request.options || '{}'), messages}, onEvent), true))
    },
    dealerDecide(call, provider, id, state, questions) {
      const model = found(provider, id)
      const asked = {}
      for (const q of questions) {
        const one = {type: q.type, instructions: q.instructions}
        if (q.type === 'score') one.criteria = q.options.map(option => option.description)
        else if (q.type === 'choice' || q.options.length) one.criteria = Object.fromEntries(q.options.map(option => [option.name, option.description]))
        asked[q.name] = one
      }
      return waiting(call, async () => {
        const text = await exchange(call, model, model.decisionPath, 'application/json', {model: id, state: JSON.parse(state), questions: asked})
        let body
        try { body = JSON.parse(text) } catch (e) { throw failure(RESPONSE, 'Invalid decision response JSON') }
        // As dealer holds the answers to the questions asked.
        if (Object.keys(body.answers || {}).sort().join() !== Object.keys(asked).sort().join()) {
          throw failure(RESPONSE, 'Decision answers do not match requested questions')
        }
        const usage = body.usage || {}
        return {model: body.model, usage: {input: count(usage.input_tokens), output: count(usage.output_tokens), cacheRead: -1},
          answers: Object.entries(body.answers || {}).map(([name, a]) => ({type: a.type || asked[name].type, name, choice: a.choice || '',
            value: a.noul !== undefined ? a.noul : (a.score || 0), confidence: a.confidence || 0,
            probabilities: Object.entries(a.probabilities || {}).map(([option, value]) => ({name: option, value}))}))}
      })
    },
    dealerSessionCreate(id, provider, model, onEvent) {
      return keep(sessions, {id, model: found(provider, model), onEvent, system: '', options: {}, tools: [...tools.keys()].sort(), messages: [], active: false})
    },
    dealerSessionFree(session) { sessions.delete(session) },
    dealerSessionSetSystem(session, text) { at(session).system = text },
    dealerSessionSetOptions(session, json) {
      const options = at(session).options
      for (const [key, value] of Object.entries(JSON.parse(json))) { if (value === null) delete options[key]; else options[key] = value }
    },
    dealerSessionSetTools(session, names) {
      if (names.some(name => !tools.has(name))) throw failure(INVALID_STATE, 'Unknown or duplicate tool')
      at(session).tools = names.slice()
    },
    dealerSessionAppend(session, text) { at(session).messages.push({role: 'user', content: text}) },
    dealerSessionAppendAssistant(session, text) {
      if (at(session).active) throw failure(INVALID_STATE, 'Turn already active')
      at(session).messages.push({role: 'assistant', content: text})
    },
    dealerSessionSubmit(session, text) {
      if (at(session).active) throw failure(INVALID_STATE, 'Turn already active')
      at(session).active = true
      at(session).messages.push({role: 'user', content: text})
    },
    dealerSessionStep(call, session) { const one = at(session); return waiting(call, () => step(call, one)) }
  }
}

module.exports = process.env.VERA_DEALER_ADDON ? require(process.env.VERA_DEALER_ADDON) : make()
