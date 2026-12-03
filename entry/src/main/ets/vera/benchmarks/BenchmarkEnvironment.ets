/** Platform dependencies and journal for benchmark workflow execution. */
import { CodeRequestHandler } from '../codewriter/routing/CodeRequestRouter'

/** Stable journal encoding only. Checkpoints store frozen planning responses or resolved decisions. */
export function journalValue(value: Object | null | undefined): Object {
  if (value === undefined) { return { '$undefined': true } }
  if (value === null) { return null as Object }
  if (value instanceof Map) {
    let rows: Object[] = []
    ;(value as Map<string, Object>).forEach((v: Object, k: string): void => { rows.push([journalValue(k), journalValue(v)]) })
    return { '$map': rows }
  }
  if (Array.isArray(value)) { return value.map((v: Object): Object => journalValue(v)) }
  if (typeof value !== 'object') { return value }
  let out: Record<string, Object> = {}
  for (let k of Object.keys(value).sort()) { out[k] = journalValue((value as Record<string, Object>)[k]) }
  return out
}
export type BenchmarkDependency = (role: string, input: Record<string, Object>) => Promise<string | number | null>
export class CodewriterBenchmarkEnvironment {
  language: string = ''
  surfaceGuide: string = ''
  worldGuide: string = ''
  dependency: BenchmarkDependency = async (_role: string, _input: Record<string, Object>): Promise<string | number | null> => { throw new Error('No benchmark dependency adapter') }
  handleCodeRequest: CodeRequestHandler | null = null
  cancelled: () => boolean = (): boolean => false
  observe: (event: string, value: Object) => void = (_event: string, _value: Object): void => {}
}
