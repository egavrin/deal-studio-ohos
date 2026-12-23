'use strict'

function writerIdentity(env) {
  switch (env.VERA_WRITER || 'deepseek') {
    case 'deepseek': return {provider: 'DeepSeek', model: 'deepseek-flash'}
    case 'cortex': return {provider: 'DevAgent', model: env.VERA_DEVAGENT_MODEL || 'cortex-light'}
    default: throw Error('VERA_WRITER must be deepseek or cortex')
  }
}

function cortexEndpoint(env) {
  try {
    const base = new URL(env.DEVAGENT_BASE_URL)
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash ||
        !base.pathname.replace(/\/+$/, '').endsWith('/v1')) return null
    return base.origin + base.pathname.replace(/\/+$/, '') + '/chat/completions'
  } catch (_) { return null }
}

function writerConfigurationError(env) {
  const {provider, model} = writerIdentity(env)
  if (provider === 'DeepSeek') return env.ARKESTR_API_KEY ? '' : 'Missing DEEPSEEK_API_KEY or ARKESTR_API_KEY'
  if (model !== 'cortex' && model !== 'cortex-light') return 'VERA_DEVAGENT_MODEL must be cortex or cortex-light'
  if (!env.DEVAGENT_API_KEY?.trim()) return 'Missing DEVAGENT_API_KEY'
  if (!cortexEndpoint(env)) return 'DEVAGENT_BASE_URL must be an HTTPS API base ending in /v1'
  return ''
}

async function askCortex(env, {system, user, messages = [{role: 'system', content: system}, {role: 'user', content: user}],
  maxTokens, json, think = false, signal, retryCodeOnLength = false, onAttempt}) {
  const problem = writerConfigurationError(env)
  if (problem) throw Error(problem)
  const {provider, model} = writerIdentity(env)
  const deadline = AbortSignal.timeout(120000)
  const body = JSON.stringify({model, stream: false,
    // Chat Completions counts hidden reasoning against the same budget as visible output.
    max_completion_tokens: Math.min(49152, maxTokens + (think ? 8192 : 4096)), reasoning_effort: think ? 'medium' : 'low',
    messages: messages.map(message => message.role !== 'system' ? message : {...message, role: 'developer',
      content: json ? message.content + '\nReturn only a JSON object.' : message.content})})
  let response
  let reply
  onAttempt?.()
  try {
    response = await fetch(cortexEndpoint(env), {method: 'POST', redirect: 'error', body,
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + env.DEVAGENT_API_KEY.trim()},
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline})
    if (response.ok) reply = await response.json()
  } catch (_) {
    signal?.throwIfAborted()
    throw Error('DevAgent transport or response failure')
  }
  if (!response.ok) throw Error('DevAgent HTTP ' + response.status)
  const choice = reply?.choices?.[0]
  const finish = choice?.finish_reason
  const completion = {provider, model, finish, usage: reply?.usage}
  if (finish === 'length' && retryCodeOnLength && !json) {
    // Let the code caller retry, but never hand it partial source, edits or a <cannot> tag.
    return {content: null, body, ...completion}
  }
  const content = choice?.message?.content
  if (finish === 'stop' && typeof content === 'string' && content.trim()) {
    return {content, body, ...completion}
  }
  const error = Error(finish === 'length' ? 'DevAgent reply exceeded the completion token limit' : 'DevAgent returned no complete text')
  if (reply != null) error.completion = completion
  throw error
}

module.exports = {askCortex, writerConfigurationError, writerIdentity}
