/** Development-only OHOS adapter. Runs pipelines locally; relays dependencies, journals and optional inference. */
import { http } from '@kit.NetworkKit'
import { resourceManager } from '@kit.LocalizationKit'
import { hilog } from '@kit.PerformanceAnalysisKit'
import { loadRawfileText } from '../LlamaEngine'
import { BENCHMARK_CHECKPOINT_SCHEMA } from './BenchmarkProtocol'
import { CodewriterBenchmarkEnvironment } from './BenchmarkEnvironment'
import { InferenceServer, InferencePrompt, InferenceOptions, InferenceSuffix, InferenceExecutionError, InferenceUnsupportedError } from '../codewriter/inference/InferenceServer'
import { LlamaChatInferenceServer } from '../codewriter/inference/implementations/LlamaChatInferenceServer'
import { LOCAL_MODEL } from '../LocalModelConfig'
import { localModelPresent } from '../LocalModel'
import { setRequestIndexText } from '../LocalSignatures'
import { writerPipelines } from './BenchmarkWriters'
import { BenchmarkPipelineRunner, runBenchmarkCheckpoint } from './BenchmarkRunner'
import { describeCatalogForPrompt } from '../VeraUiCatalog'
import { PlanningCheckpoint } from './PlanningCheckpoint'
import { OperationCancellation, OperationController, throwIfCancelled, cancellationError } from '../OperationCancellation'

class DeviceJob {
  prepared: PlanningCheckpoint = new PlanningCheckpoint()
  sourceIdentity: string = ''
  pipelines: string = 'default'
  caseDeadlineMs: number = 600000
  nativeInference: boolean = false
  model: string = ''
}
let running = false
async function relay(base: string, route: string, body: Object, owner?: OperationCancellation): Promise<string> {
  throwIfCancelled(owner)
  let request = http.createHttp()
  let off = owner !== undefined ? owner.onCancel((): void => { request.destroy() }) : (): void => {}
  try {
    let answer = await request.request(base + route, { method: http.RequestMethod.POST,
      header: { 'Content-Type': 'application/json' }, extraData: JSON.stringify(body),
      expectDataType: http.HttpDataType.STRING, connectTimeout: 10000, readTimeout: 600000 })
    if (answer.responseCode !== 200) {
      let failure = JSON.parse(answer.result as string) as Record<string, Object>
      let message = (failure['error'] || 'Codewriter relay failed') as string
      if (failure['name'] === 'InferenceUnsupportedError') { throw new InferenceUnsupportedError(message) }
      if (failure['name'] === 'InferenceExecutionError') { throw new InferenceExecutionError(message) }
      if (failure['name'] === 'OperationCancelledError') { throw cancellationError() }
      throw new Error(message)
    }
    throwIfCancelled(owner)
    return answer.result as string
  } catch (e) {
    throwIfCancelled(owner)
    throw e
  } finally { off(); request.destroy() }
}
class RelayInferenceServer implements InferenceServer {
  private base: string
  private invocation: number
  calls: number = 0
  constructor(base: string, invocation: number) { this.base = base; this.invocation = invocation }
  async complete(prefix: InferencePrompt, options: InferenceOptions, _owner?: OperationCancellation): Promise<InferenceSuffix> {
    throwIfCancelled(_owner)
    let at = this.calls++
    // These are current inference data contracts, not rendered-prompt or operation-response DTOs.
    let wire = JSON.parse(await relay(this.base, '/inference', { invocation: this.invocation, index: at, prefix: prefix, options: options }, _owner)) as InferenceSuffix
    throwIfCancelled(_owner)
    let suffix = new InferenceSuffix()
    suffix.text = wire.text
    suffix.finishReason = wire.finishReason
    suffix.reasoning = wire.reasoning
    suffix.toolCalls = wire.toolCalls
    suffix.inputTokens = wire.inputTokens
    suffix.outputTokens = wire.outputTokens
    suffix.cacheHitTokens = wire.cacheHitTokens
    suffix.prefillMs = wire.prefillMs
    suffix.thinkMs = wire.thinkMs
    return suffix
  }
}
export async function runCodewriterBenchmarksDevice(base: string, mgr: resourceManager.ResourceManager): Promise<void> {
  if (!/^http:\/\/127\.0\.0\.1:[0-9]+\/[a-f0-9]{48}$/.test(base)) { throw new Error('Expected capability-protected loopback benchmark relay') }
  if (running) { throw new Error('Codewriter benchmark already running') }
  running = true
  let controller = new OperationController()
  let deadline = -1
  try {
    let job = JSON.parse(await relay(base, '/job', {})) as DeviceJob
    if (job.prepared.schema !== BENCHMARK_CHECKPOINT_SCHEMA) { throw new Error('Unsupported request checkpoint') }
    let identity = (await loadRawfileText(mgr, 'codewriter-benchmarks-identity.txt')).trim()
    if (identity.length === 0 || identity !== job.sourceIdentity) { throw new Error('Device workflow identity differs; build the suite implementation first') }
    if (job.nativeInference && (job.model !== LOCAL_MODEL.name || !localModelPresent())) { throw new Error('Selected local release is not installed') }
    if (job.pipelines === 'trained-model' && LOCAL_MODEL.requestsV2) { setRequestIndexText(await loadRawfileText(mgr, 'local-requests.json')) }
    let pipelines = writerPipelines(job.pipelines)
    let environment = new CodewriterBenchmarkEnvironment()
    environment.language = (await loadRawfileText(mgr, 'vera-skill.txt')).replace('{{UI_CATALOG}}', describeCatalogForPrompt()).replace('{{UI_TOOL_NOTE}}\n', '')
    environment.surfaceGuide = await loadRawfileText(mgr, 'vera-surface-skill.txt')
    environment.worldGuide = await loadRawfileText(mgr, 'vera-world-skill.txt')
    deadline = setTimeout((): void => controller.cancel(), job.caseDeadlineMs > 0 ? job.caseDeadlineMs : 600000)
    environment.dependency = async (role: string, input: Record<string, Object>): Promise<string | number | null> => {
      let answer = JSON.parse(await relay(base, '/dependency', { role: role, input: input }, controller)) as Record<string, Object>
      return answer['value'] as string | number | null
    }
    let runner = new BenchmarkPipelineRunner(pipelines, (at: number): InferenceServer => job.nativeInference ? new LlamaChatInferenceServer() : new RelayInferenceServer(base, at),
      async (event: Record<string, Object>): Promise<void> => {
        let kind = event['event'] as string
        if (kind === 'code-request') {
          await relay(base, '/request', { invocation: event['seq'], requestKind: event['requestKind'], request: event['request'] }, controller)
        } else if (kind === 'code-response') {
          await relay(base, '/response', { invocation: event['seq'], response: event['response'], inferenceCalls: event['inferenceCalls'] }, controller)
        } else if (job.nativeInference && kind.startsWith('inference-')) {
          await relay(base, '/native-event', event, controller)
        } else if (kind === 'code-error') {
          await relay(base, '/request-error', { invocation: event['seq'], error: event['error'] })
        }
      }, (): number => Date.now(), controller)
    let result = await runBenchmarkCheckpoint(job.prepared, environment, runner, controller, (): number => Date.now())
    await relay(base, '/result', Object.assign(result, { id: job.prepared.id }))
  } catch (e) {
    try { await relay(base, '/error', { error: (e as Error).message }) } catch (_ignored) {}
    hilog.error(0, 'VERA', 'Codewriter benchmarks failed: ' + (e as Error).message)
  } finally { if (deadline >= 0) { clearTimeout(deadline) }; running = false }
  try { await relay(base, '/done', {}) } catch (_ignored) {}
}
