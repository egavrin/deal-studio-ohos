/**
 * The in-app local Jev decision model: PR #62's Rust/Candle runner
 * (`native/local-jev`) built as `liblocaljev.so` (CMake target `localjev`) and
 * imported here. Kept in its own file — not in VeraLocalDecision.ets — so the
 * host TS checks (which load VeraCompose -> VeraLocalDecision) never try to
 * resolve the native module.
 *
 * `predict` returns the Jev-shaped {"answers":...} reply. For an uncalibrated
 * embedded model it is empty, which the hybrid route treats as "ask the cloud",
 * so this is safe before calibrated weights exist.
 *
 * The NPU serving graphs are packaged as rawfiles, one per fixed shape
 * (bucket). The first construction copies each to filesDir and registers it
 * with its (batch, seq); the engine compiles a bucket lazily on the first
 * group that fits it and picks the smallest bucket that fits. The candle CPU
 * path serves when no bucket is registered, fits, or builds.
 */
import nativeLocalJev from 'liblocaljev.so'
import { fileIo as fs } from '@kit.CoreFileKit'
import { resourceManager } from '@kit.LocalizationKit'
import { hilog } from '@kit.PerformanceAnalysisKit'
import { LocalDecisionModel } from './VeraLocalDecision'
import { OperationCancellation } from './OperationCancellation'

const DOMAIN = 0x0000

let graphRegistered = false

/** The serving buckets, smallest first; a group takes the first that fits. */
const NPU_BUCKETS: [string, number, number, number][] = [
  ['hiai-graph-192.pb', 8, 192, 1],
  ['hiai-graph-768.pb', 8, 768, 1],
  ['hiai-graph-1024.pb', 4, 1024, 1],
]  // the 12L F32 full graph (enc+head): S=192 serves the light bodies (~180-token
   // questions), S=768 the mid ones (the multi-question rounds at 200-768 tokens),
   // and S=1024 B=4 the `does.N` tail (769-1024 tokens, 1-3 questions per group —
   // the sequences are capped at max_len=1024 by the engine's state truncation, so
   // every question is served). A group takes the first bucket that fits. The 4th
   // field: 1 = the graph carries the head

async function registerNpuGraph(context: Context): Promise<void> {
  if (graphRegistered) {
    return
  }
  graphRegistered = true
  try {
    let rm: resourceManager.ResourceManager = context.resourceManager
    let filesDir: string = context.filesDir
    for (let bucket of NPU_BUCKETS) {
      let name: string = bucket[0]
      let batch: number = bucket[1]
      let seq: number = bucket[2]
      let modelPath: string = filesDir + '/' + name
      // The .compiled cache supersedes the .pb copy (the engine restores
      // from it and deletes the .pb after building it): skip the rawfile
      // extraction when the .compiled exists. If the .compiled is ever
      // lost, this falls through to the copy and the engine rebuilds.
      let compiledPath: string = modelPath.replace(/\.pb$/, '.compiled')
      let copy = false
      try {
        let compiledStat = fs.statSync(compiledPath)
        // The .compiled cache exists: the engine restores from it without
        // the .pb (which the engine deletes after building the .compiled).
        copy = false
      } catch (_e) {
        try {
          let stat = fs.statSync(modelPath)
          copy = stat.size < 1000
        } catch (_e2) {
          copy = true
        }
      }
      if (copy) {
        let data = await rm.getRawFileContent(name)
        let f = fs.openSync(modelPath, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC)
        fs.writeSync(f.fd, data.buffer)
        fs.closeSync(f)
      }
      nativeLocalJev.npuGraph(modelPath, batch, seq, bucket[3])
      hilog.info(DOMAIN, 'VERA-JEVLOCAL', 'npu bucket registered: ' + name + ' B=' + batch + ' S=' + seq)
    }
  } catch (e) {
    hilog.warn(DOMAIN, 'VERA-JEVLOCAL', 'no npu graph, cpu path: ' + (e as Error).message)
  }
}

export class NapiLocalDecision implements LocalDecisionModel {
  available(): boolean { return true }
  answer(body: string, _cancellation?: OperationCancellation): Promise<string> {
    return nativeLocalJev.predict(body)
  }
}

export class NpuNapiLocalDecision extends NapiLocalDecision {
  constructor(context: Context) {
    super()
    registerNpuGraph(context).catch((e: Error): void => {
      hilog.warn(DOMAIN, 'VERA-JEVLOCAL', 'graph registration failed: ' + e.message)
    })
  }
}
