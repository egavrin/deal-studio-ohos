/**
 * A request's messages as the model on the phone is sent them: the language cut out of the system prompt (LocalPrompt.ets),
 * and, for a release trained on data/v2's requests (LocalModelRelease.requestsV2), the signatures it may need
 * (LocalSignatures.ets) and the parameters the phone functions found require (LocalCallHints.ets). LocalModel.ets and
 * tools/vera-harness/agent-run.js --local both ask through it, so the host asks what the phone asks. Pure.
 */

import { localMessages } from './LocalPrompt'
import { withSignatures } from './LocalSignatures'
import { withCallHints } from './LocalCallHints'

export function localRequest(messages: Record<string, Object>[], requestsV2: boolean, knownLanguages?: string[]): Record<string, Object>[] {
  let cut = localMessages(messages, knownLanguages)
  return requestsV2 ? withCallHints(withSignatures(cut)) : cut
}
