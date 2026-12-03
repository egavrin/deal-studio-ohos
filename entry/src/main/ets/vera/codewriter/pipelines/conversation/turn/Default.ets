import { toolSchemas } from '../../../tools/AppToolDeclarations'
import { ConversationTurnPipeline, ConversationTurnRequest, ConversationTurnResponse, ConversationToolCall } from '../../../routing/CodeRequestRouter'
import { InferenceServer, InferenceOptions, InferencePrompt } from '../../../inference/InferenceServer'
import { OperationCancellation, throwIfCancelled } from '../../../../OperationCancellation'

/** Existing prompt implementation of ConversationTurnPipeline. Other implementations may use different stages. */
export class PromptConversationTurnPipeline implements ConversationTurnPipeline {
  async handle(request: ConversationTurnRequest, inference: InferenceServer,
      cancellation?: OperationCancellation): Promise<ConversationTurnResponse> {
    throwIfCancelled(cancellation)
    if (request.conversation === null) { throw new Error('Conversation writing requires conversation input') }
    let prefix = new InferencePrompt()
    let options = new InferenceOptions(request.maxOutputTokens, request.thinking)
    let input = request.conversation
    prefix.messages = JSON.parse(JSON.stringify(input.messages)) as Record<string, Object>[]
    options.temperature = input.temperature
    options.tools = input.tools === 'off' ? [] : toolSchemas(input.uiTool, input.searchTool)
    options.toolChoice = input.tools === 'none' ? 'none' : 'auto'
    options.observation.index = input.round
    options.observation.label = 'gen'
    let suffix = await inference.complete(prefix, options, cancellation)
    throwIfCancelled(cancellation)
    let result = new ConversationTurnResponse()
    result.text = suffix.text
    result.finishReason = suffix.finishReason
    result.metadata.inputTokens = suffix.inputTokens
    result.metadata.outputTokens = suffix.outputTokens
    result.metadata.cacheHitTokens = suffix.cacheHitTokens
    result.metadata.prefillMs = suffix.prefillMs
    result.metadata.thinkMs = suffix.thinkMs
    result.metadata.template = 'production-conversation-v1'
    result.metadata.outputContract = 'code-or-tool-calls-v1'
    result.reasoning = suffix.reasoning
    result.toolCalls = suffix.toolCalls.map((call): ConversationToolCall => {
      let out = new ConversationToolCall()
      out.id = call.id
      out.name = call.name
      out.arguments = call.arguments
      return out
    })
    return result
  }
}
