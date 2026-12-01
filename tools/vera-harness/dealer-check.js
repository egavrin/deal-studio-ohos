// DealerBridge.ets over libdealer.so: what it sends, what it makes of the answers, and that a call stops when asked to.
// Against fake-dealer.js, or the real dealer with VERA_DEALER_ADDON (tools/dealer-host/build.sh).
'use strict'
const assert = require('node:assert/strict')
const {loadVera} = require('./source-loader')
const {settings} = loadVera('SettingsStore')
const {dealer, DealerMessage, DealerStep, DealerWatch, DealerError} = loadVera('DealerBridge')
const {OperationController} = loadVera('OperationCancellation')

let key = 'key-1', base = 'https://api.deepseek.com', deepSeek = true
settings.getApiKey = () => key
settings.getBaseUrl = () => base
settings.getModel = () => 'deepseek-chat'
settings.isDeepSeek = () => deepSeek
settings.getReasoningEffort = () => 'medium'

const requests = [], answers = []
let destroyed = 0
globalThis.__veraHttp = () => {
  const on = {}
  return {
    on(event, handler) { on[event] = handler },
    off(event) { delete on[event] },
    destroy() { destroyed++ },
    async requestInStream(url, options) {
      requests.push({url, header: options.header, body: JSON.parse(options.extraData)})
      const answer = answers.shift()
      if (answer.wait) await new Promise(() => {})
      if (answer.fail) throw Error(answer.fail)
      const bytes = Buffer.from(answer.text)
      if (answer.type) on.headersReceive({'Content-Type': answer.type})
      for (let i = 0; i < bytes.length; i += 23) {
        const piece = bytes.subarray(i, i + 23)
        if (on.dataReceive) on.dataReceive(piece.buffer.slice(piece.byteOffset, piece.byteOffset + piece.length))
        await new Promise(resolve => setImmediate(resolve))
      }
      return answer.code || 200
    }
  }
}

const usage = {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_cache_hit_tokens: 4, prompt_cache_miss_tokens: 6}
const sse = events => ({text: events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n', type: 'text/event-stream'})
const says = (text, reason = 'stop') => sse([
  {choices: [{index: 0, delta: {reasoning_content: 'hm'}, finish_reason: null}]},
  {choices: [{index: 0, delta: {content: text.slice(0, 2)}, finish_reason: null}]},
  {choices: [{index: 0, delta: {content: text.slice(2)}, finish_reason: null}]},
  {choices: [{index: 0, delta: {}, finish_reason: reason}], usage}])
const asksFor = calls => sse([
  {choices: [{index: 0, delta: {tool_calls: calls.map(([name, args], index) =>
    ({index, id: 'c' + index, type: 'function', function: {name, arguments: JSON.stringify(args)}}))}, finish_reason: null}]},
  {choices: [{index: 0, delta: {}, finish_reason: 'tool_calls'}], usage}])

const schema = name => ({type: 'function', function: {name, description: 'Looks up ' + name,
  parameters: {type: 'object', properties: {need: {type: 'string'}}, required: ['need']}}})
dealer.defineTools([schema('find_one'), schema('find_two')])

async function rejects(promise) {
  try { await promise } catch (e) { return e }
  assert.fail('expected a rejection')
}

async function asks() {
  answers.push(says('Hello'))
  const watch = new DealerWatch(), seen = []
  watch.onText = piece => seen.push(piece)
  watch.onReasoning = piece => seen.push('(' + piece + ')')
  const step = Object.assign(new DealerStep(), {maxTokens: 50, thinking: true, temperature: 0.5})
  const reply = await dealer.ask('check', 'Be brief.', [new DealerMessage('user', 'a'), new DealerMessage('assistant', 'b'),
    new DealerMessage('user', 'c')], step, watch)
  assert.deepEqual([reply.text, reply.reasoning, reply.finishReason, reply.complete], ['Hello', 'hm', 'stop', true])
  assert.deepEqual([reply.inputTokens, reply.outputTokens, reply.cachedTokens], [10, 5, 4])
  assert.deepEqual(seen, ['(hm)', 'He', 'llo'])
  assert.ok(reply.timing.bodyChars > 0 && reply.timing.endAt >= reply.timing.firstContentAt)
  const sent = requests.pop()
  assert.equal(sent.url, 'https://api.deepseek.com/chat/completions')
  assert.equal(sent.header.authorization, 'Bearer key-1')
  const {messages, model, stream, thinking, reasoning_effort, temperature, max_tokens, tool_choice, tools} = sent.body
  assert.deepEqual(messages, [{role: 'system', content: 'Be brief.'}, {role: 'user', content: 'a'},
    {role: 'assistant', content: 'b'}, {role: 'user', content: 'c'}])
  assert.deepEqual({model, stream, thinking, reasoning_effort, temperature, max_tokens, tool_choice, tools},
    {model: 'deepseek-chat', stream: true, thinking: {type: 'enabled'}, reasoning_effort: 'high', temperature: 0.5,
      max_tokens: 50, tool_choice: undefined, tools: undefined})
  assert.equal(destroyed, 1)
}

async function cut() {
  answers.push(says('function vi', 'length'))
  const reply = await dealer.ask('check', '', [new DealerMessage('user', 'a')], new DealerStep(), new DealerWatch())
  assert.deepEqual([reply.text, reply.finishReason], ['function vi', 'length'])
  requests.pop()
}

async function turnsWithTools() {
  answers.push(asksFor([['find_one', {need: 'x'}], ['find_two', {need: 'y'}], ['find_three', {}]]), says('done'))
  const started = []
  const watch = new DealerWatch()
  watch.onToolStarted = name => started.push(name)
  const session = dealer.session('check', watch)
  let running = 0, together = 0
  const tool = async (name, args) => {
    running++
    await new Promise(resolve => setTimeout(resolve, 20))
    together = Math.max(together, running)
    running--
    return name + ' found ' + args.need
  }
  session.system('System.')
  session.user('earlier')
  session.assistant('answer')
  session.submit('now')
  session.user('evidence')
  const offered = Object.assign(new DealerStep(), {tools: ['find_one', 'find_two'], maxTokens: 9})
  const first = await session.step(offered, tool)
  assert.deepEqual([first.complete, first.calls, first.finishReason], [false, 3, 'tool_calls'])
  assert.equal(together, 2, 'the calls of one step run together')
  assert.deepEqual(started, ['find_one', 'find_two'])
  const sent = requests.pop().body
  assert.deepEqual(sent.messages, [{role: 'system', content: 'System.'}, {role: 'user', content: 'earlier'},
    {role: 'assistant', content: 'answer'}, {role: 'user', content: 'now'}, {role: 'user', content: 'evidence'}])
  assert.deepEqual(sent.tools, [schema('find_one'), schema('find_two')])
  assert.equal(sent.max_tokens, 9)
  session.user('no more lookups')
  const last = await session.step(Object.assign(new DealerStep(), {tools: ['find_two'], toolChoice: 'none'}), tool)
  assert.deepEqual([last.complete, last.text], [true, 'done'])
  const again = requests.pop().body
  assert.equal(again.tool_choice, 'none')
  assert.deepEqual(again.tools, [schema('find_two')])
  const results = again.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id + ' ' + m.content).sort()
  assert.equal(results.length, 3)
  assert.deepEqual(results.slice(0, 2), ['c0 find_one found x', 'c1 find_two found y'])
  assert.match(results[2], /^c2 Tool error: /)
  assert.deepEqual(again.messages[again.messages.length - 1], {role: 'user', content: 'no more lookups'})
  session.close()
}

async function brokenArguments() {
  const broken = sse([{choices: [{index: 0, delta: {tool_calls: [{index: 0, id: 'c', type: 'function',
    function: {name: 'find_one', arguments: '{bad'}}]}, finish_reason: null}]},
  {choices: [{index: 0, delta: {}, finish_reason: 'tool_calls'}], usage}])
  const session = dealer.session('check', new DealerWatch())
  const step = Object.assign(new DealerStep(), {tools: ['find_one', 'find_two']})
  session.submit('go')
  answers.push(broken, asksFor([['find_one', {}], ['find_two', {need: 'y'}]]))
  const asked = []
  const turn = await session.step(step, async (name, args) => { asked.push(name + args.need); return 'found' })
  assert.deepEqual([turn.complete, asked], [false, ['find_twoy']], 'a call whose arguments the schema refuses does not run')
  assert.equal(requests.length, 2)
  answers.push(broken, broken)
  assert.equal((await rejects(session.step(step, async () => ''))).status, '22', 'asked once more, not forever')
  session.close()
  requests.length = 0
}

async function failures() {
  answers.push({text: '{"error": {"message": "bad key"}}', type: 'application/json', code: 401})
  const refused = await rejects(dealer.ask('check', '', [new DealerMessage('user', 'a')], new DealerStep(), new DealerWatch()))
  assert.ok(refused instanceof DealerError)
  assert.deepEqual([refused.httpCode, JSON.parse(refused.httpBody).error.message], [401, 'bad key'])
  answers.push({fail: 'offline'})
  const offline = await rejects(dealer.ask('check', '', [new DealerMessage('user', 'a')], new DealerStep(), new DealerWatch()))
  assert.match(offline.message, /offline/)
  assert.equal(offline.httpCode, 0)
  const before = destroyed
  answers.push({wait: true})
  const slow = await rejects(dealer.ask('check', '', [new DealerMessage('user', 'a')], new DealerStep(), new DealerWatch(), undefined, 30))
  assert.match(slow.message, /no answer within 30 ms/)
  answers.push({wait: true})
  const owner = new OperationController()
  const stopped = rejects(dealer.ask('check', '', [new DealerMessage('user', 'a')], new DealerStep(), new DealerWatch(), owner))
  setTimeout(() => owner.cancel(), 30)
  assert.equal((await stopped).name, 'OperationCancelledError')
  // A tool that never answers does not hold a stopped step.
  answers.push(asksFor([['find_one', {need: 'x'}]]))
  const held = new OperationController()
  const session = dealer.session('check', new DealerWatch())
  session.submit('go')
  const step = rejects(session.step(Object.assign(new DealerStep(), {tools: ['find_one']}), () => new Promise(() => {}), held))
  setTimeout(() => held.cancel(), 100)
  assert.equal((await step).name, 'OperationCancelledError')
  session.close()
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.ok(destroyed >= before + 2, 'an abandoned request is destroyed')
  requests.length = 0
}

async function otherEndpoints() {
  key = 'key-2'
  answers.push(says('a'))
  await dealer.ask('check', '', [new DealerMessage('user', 'a')], new DealerStep(), new DealerWatch())
  assert.equal(requests.pop().header.authorization, 'Bearer key-2')
  base = 'https://other.example/v1/'
  deepSeek = false
  answers.push(says('a'))
  await dealer.ask('check', '', [new DealerMessage('user', 'a')], new DealerStep(), new DealerWatch())
  const sent = requests.pop()
  assert.equal(sent.url, 'https://other.example/v1/chat/completions')
  assert.deepEqual([sent.body.enable_thinking, sent.body.thinking, sent.body.reasoning_effort], [false, undefined, undefined])
}

async function decisions() {
  const body = {model: 'jev-latest', state: 'Request: tips', questions: {
    part: {type: 'choice', instructions: 'Which?', criteria: {a: 'A', b: 'B'}},
    live: {type: 'noul', instructions: 'Live?'},
    size: {type: 'score', instructions: 'How big?', criteria: ['small', 'large']}}}
  answers.push({type: 'application/json', text: JSON.stringify({model: 'jev-1', answers: {
    part: {type: 'choice', choice: 'b', confidence: 0.75, probabilities: {a: 0.25, b: 0.75}},
    live: {type: 'noul', noul: 0.5},
    size: {type: 'score', score: 1, confidence: 0.5, legend: {0: 'small', 1: 'large'}, probabilities: {0: 0.5, 1: 0.5}}},
  usage: {input_tokens: 7, output_tokens: 3}})})
  const answer = JSON.parse(await dealer.decide('https://jev.example/v1/', 'jev-key', JSON.stringify(body)))
  assert.deepEqual(answer, {model: 'jev-1', answers: {
    part: {type: 'choice', choice: 'b', confidence: 0.75, probabilities: {a: 0.25, b: 0.75}},
    live: {type: 'noul', noul: 0.5},
    size: {type: 'score', score: 1, confidence: 0.5, probabilities: {0: 0.5, 1: 0.5}}},
  usage: {input_tokens: 7, output_tokens: 3}})
  const sent = requests.pop()
  assert.equal(sent.url, 'https://jev.example/v1/systemone')
  assert.equal(sent.header.authorization, 'Bearer jev-key')
  assert.deepEqual(sent.body, body)
  answers.push({text: '{"title": "Typesafe is not available in your region"}', type: 'application/json', code: 451})
  const refused = await rejects(dealer.decide('https://jev.example/v1/', 'jev-key', JSON.stringify(body)))
  assert.equal(refused.httpCode, 451)
}

async function main() {
  for (const check of [asks, cut, turnsWithTools, brokenArguments, failures, otherEndpoints, decisions]) {
    await check()
    console.log('ok ' + check.name)
  }
  assert.equal(answers.length, 0)
  process.exit(0)
}

main().catch(e => { console.error(e); process.exit(1) })
