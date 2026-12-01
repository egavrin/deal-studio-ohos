// The dealer agent harness behind NAPI (napi_dealer.cpp); DealerBridge.ets is its one user.
// A function that fails throws an Error whose `code` is dealer's status (dealer.h) as text; a
// promise rejects with the same.

export interface DealerNativeRequest {
  method: string
  url: string
  header: Record<string, string>
  body: string
}

/** Token counts; -1 where the service gave none. */
export interface DealerNativeUsage {
  input: number
  output: number
  cacheRead: number
}

export interface DealerNativeCall {
  id: string
  name: string
  arguments: string
}

export interface DealerNativeResponse {
  /** Whether the turn has ended with it. */
  complete: boolean
  text: string
  reasoning: string
  finishReason: string
  usage: DealerNativeUsage
  calls: DealerNativeCall[]
}

export interface DealerNativeProvider {
  id: string
  baseUrl: string
  /** Relative to baseUrl; '' for an API the provider has not. */
  chatPath: string
  decisionPath: string
}

export interface DealerNativeModel {
  provider: string
  id: string
  key: string
  /** A model that decides (Jev); otherwise one that chats. */
  decision: boolean
}

export interface DealerNativeTool {
  name: string
  description: string
  inputSchema: string
}

export interface DealerNativeMessage {
  role: string
  text: string
}

export interface DealerNativeChat {
  system: string
  messages: DealerNativeMessage[]
  /** A JSON object, sent in the request's body as it is. */
  options: string
}

export interface DealerNativeOption {
  name: string
  description: string | null
}

export interface DealerNativeQuestion {
  type: string
  name: string
  instructions: string
  options: DealerNativeOption[]
}

export interface DealerNativeProbability {
  name: string
  value: number
}

export interface DealerNativeAnswer {
  type: string
  name: string
  choice: string
  value: number
  confidence: number
  probabilities: DealerNativeProbability[]
}

export interface DealerNativeDecision {
  model: string
  usage: DealerNativeUsage
  answers: DealerNativeAnswer[]
}

/** `onSend(exchange, call, request)` is asked to do each HTTP request, `call` being the one it serves. */
export const dealerInit: (onSend: (exchange: number, call: number, request: DealerNativeRequest) => void) => void
/** The answer to `exchange`: its head once, chunks, then finish exactly once, with why it failed ('' when whole). */
export const dealerHead: (exchange: number, status: number, contentType: string) => void
export const dealerChunk: (exchange: number, chunk: ArrayBuffer) => void
export const dealerFinish: (exchange: number, failure: string) => void

export const dealerAddProvider: (provider: DealerNativeProvider) => void
export const dealerAddModel: (model: DealerNativeModel) => void
/** `onExecute(run, session id, tool, arguments)` is asked each call, answered by dealerToolFinish once. */
export const dealerAddTool: (tool: DealerNativeTool,
  onExecute: (run: number, session: string, name: string, args: string) => void) => void
export const dealerToolFinish: (run: number, isError: boolean, text: string) => void

/** Stops call `call`; its promise rejects. */
export const dealerCancel: (call: number) => void
/** One request without tools or a session; onEvent(kind, text) with kind 'text' or 'reasoning'. */
export const dealerStream: (call: number, provider: string, model: string, request: DealerNativeChat,
  onEvent: (kind: string, text: string) => void) => Promise<DealerNativeResponse>
export const dealerDecide: (call: number, provider: string, model: string, state: string,
  questions: DealerNativeQuestion[]) => Promise<DealerNativeDecision>

/** A session in memory, gone with dealerSessionFree; onEvent also gives 'tool_started' with the tool's name. */
export const dealerSessionCreate: (id: string, provider: string, model: string,
  onEvent: (kind: string, text: string) => void) => number
export const dealerSessionFree: (session: number) => void
export const dealerSessionSetSystem: (session: number, text: string) => void
/** Changes the given request options; a null removes one. */
export const dealerSessionSetOptions: (session: number, options: string) => void
export const dealerSessionSetTools: (session: number, names: string[]) => void
/** Adds a message the model sees as the person's, without starting a turn. */
export const dealerSessionAppend: (session: number, text: string) => void
export const dealerSessionAppendAssistant: (session: number, text: string) => void
/** Starts a turn. */
export const dealerSessionSubmit: (session: number, text: string) => void
/** One model response and the tools it calls. */
export const dealerSessionStep: (call: number, session: number) => Promise<DealerNativeResponse>
