// lookupText (agent/AgentHost.ets): the phone functions a writer is shown for a need. The SDK's results come first, then the
// intents', within LOOKUP_CHARS, each cut after the last record that fits whole, so every answer shown is valid JSON. The
// SDK's answer leaves room for the first LOOKUP_MIN_INTENTS intents (at most half the window), so it never hides them all.
'use strict'
const assert = require('node:assert/strict')
const {loadVera} = require('./source-loader')
const {lookupText, LOOKUP_CHARS, LOOKUP_MIN_INTENTS} = loadVera('agent/AgentHost')

const answer = (n, size, key) => JSON.stringify({results: Array.from({length: n}, (_, i) => ({[key]: key + i, d: 'x'.repeat(size)}))})
const parts = text => Object.fromEntries(text.split(/\n(?=find_intent_function:\n)/).map(p => {
  const at = p.indexOf(':\n'); return [p.slice(0, at), JSON.parse(p.slice(at + 2)).results]
}))

// Both fit: both shown whole, SDK first.
let t = lookupText(answer(3, 50, 'target'), answer(2, 50, 'call'))
assert.ok(t.startsWith('find_sdk_function:\n'))
assert.deepEqual(Object.keys(parts(t)), ['find_sdk_function', 'find_intent_function'])
assert.equal(parts(t).find_intent_function.length, 2)

// The cut falls in the intents: the SDK whole, the intents up to the last whole record, never past the limit.
t = lookupText(answer(16, 300, 'target'), answer(16, 300, 'call'))
assert.ok(t.length <= LOOKUP_CHARS)
assert.equal(parts(t).find_sdk_function.length, 16)
const intents = parts(t).find_intent_function.length
assert.ok(intents >= LOOKUP_MIN_INTENTS && intents < 16)
assert.ok(t.length + 330 > LOOKUP_CHARS, 'one more record would not have fit')

// An SDK answer longer than the window: cut so that the first intents still fit, and all of a short intent answer.
t = lookupText(answer(16, 700, 'target'), answer(4, 50, 'call'))
assert.ok(t.length <= LOOKUP_CHARS)
assert.ok(parts(t).find_sdk_function.length < 16)
assert.equal(parts(t).find_intent_function.length, 4)
t = lookupText(answer(16, 700, 'target'), answer(16, 500, 'call'))
assert.ok(t.length <= LOOKUP_CHARS)
assert.ok(parts(t).find_sdk_function.length > 0)
assert.ok(parts(t).find_intent_function.length >= LOOKUP_MIN_INTENTS)

// The room kept for intents is at most half the window: very long intents do not push the SDK out.
t = lookupText(answer(16, 700, 'target'), answer(4, 3000, 'call'))
assert.ok(t.length <= LOOKUP_CHARS)
assert.ok(parts(t).find_sdk_function.length >= Math.floor(LOOKUP_CHARS / 2 / 720) - 1)
assert.equal(parts(t).find_intent_function.length, 1)

// A short SDK answer leaves the rest of the window to the intents.
t = lookupText(answer(1, 50, 'target'), answer(16, 300, 'call'))
assert.ok(parts(t).find_intent_function.length >= 16 - 1)

// An answer with nothing shown is left out rather than shown as found nothing.
assert.equal(lookupText('{"results":[]}', answer(1, 10, 'call')), 'find_intent_function:\n' + answer(1, 10, 'call'))
assert.equal(lookupText(answer(1, LOOKUP_CHARS, 'target'), answer(1, 10, 'call')), 'find_intent_function:\n' + answer(1, 10, 'call'))
assert.equal(lookupText('{"results":[]}', '{"results":[]}'), '')

// '' (a lookup cache's miss) or text that is not records does not throw: '' is left out, an error is shown as it is.
assert.equal(lookupText(answer(1, 10, 'target'), ''), 'find_sdk_function:\n' + answer(1, 10, 'target'))
assert.equal(lookupText('', ''), '')
assert.equal(lookupText('not json', ''), 'find_sdk_function:\nnot json')
const failed = JSON.stringify({error: 'The phone\'s functions cannot be searched right now (the search model did not load).'})
assert.equal(lookupText(failed, failed), 'find_sdk_function:\n' + failed + '\nfind_intent_function:\n' + failed)

console.log('lookup-text-check: ok')
