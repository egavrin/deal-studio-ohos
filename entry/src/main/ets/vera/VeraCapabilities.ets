/**
 * What the phone's function search (find_intent_function, find_sdk_function: DeepSeekEngine.discoveryToolResult) needs,
 * made ready once a process: the indexes (VeraDiscovery.ets), the embedding model -- downloaded on the first start --
 * and the vectors of the SDK, of celia and of this phone's intents. A search waits for all of it and hears how far it
 * has got (searchReady); there is no second way to search.
 */
import { common } from '@kit.AbilityKit'
import { fileIo as fs } from '@kit.CoreFileKit'
import { request } from '@kit.BasicServicesKit'
import { loadDiscovery } from './VeraDiscovery'
import {
  loadEmbeddingModel, embedModelExists, embedModelPath, modelSupportNote, fileBytes, EMBED_MODEL_URL, EMBED_MODEL_BYTES
} from './VeraEmbeddings'
import { loadSdkEmbeddings } from './VeraSdkEmbeddingCache'
import { loadIntentEmbeddings } from './VeraIntentEmbeddingCache'
import { loadCeliaIntentEmbeddings } from './VeraCeliaIntentEmbeddingCache'
import { OperationCancellation, cancellationError, throwIfCancelled } from './OperationCancellation'

export type SearchStatusListener = (status: string) => void

/** How long a screen waits for the indexes before it goes on without them; a search then says why it cannot answer. */
const INDEX_WAIT_MS: number = 10000

let started: common.Context | null = null
let search: Promise<void> | null = null
let status: string = ''
let listeners: SearchStatusListener[] = []
let ready: boolean = false
let onReady: (() => void)[] = []

/** What the search is waiting for, for whoever waits on it; '' once it is ready. */
function say(text: string): void {
  if (text === status) { return }
  status = text
  for (let listener of listeners.slice()) {
    try { listener(text) } catch (_e) {}
  }
}

/** The model, fetched into a .part file and renamed only when whole, so a cut download is never taken for the model. */
async function downloadModel(context: common.Context): Promise<void> {
  let path = embedModelPath(context.filesDir)
  let part = path + '.part'
  try { fs.mkdirSync(context.filesDir + '/models', true) } catch (_e) {}  // there already
  try { fs.unlinkSync(part) } catch (_e) {}  // nothing left from an earlier try
  say('Downloading the search model')
  console.info('VERA-CAPABILITIES downloading the search model (one-time, ~236 MB)')
  let task = await request.downloadFile(context, { url: EMBED_MODEL_URL, filePath: part })
  await new Promise<void>((resolve, reject) => {
    task.on('progress', (received: number, total: number): void => {
      if (total > 0) { say('Downloading the search model ' + Math.floor(received * 100 / total).toString() + '%') }
    })
    task.on('complete', (): void => { resolve() })
    task.on('fail', (err: number): void => { reject(new Error('the search model did not download, code ' + err.toString())) })
  })
  let bytes = fileBytes(part)
  if (bytes !== EMBED_MODEL_BYTES) {
    try { fs.unlinkSync(part) } catch (_e) {}
    throw new Error('the search model downloaded as ' + bytes.toString() + ' bytes, not ' + EMBED_MODEL_BYTES.toString())
  }
  fs.renameSync(part, path)  // over a cut-off file an earlier version left there
}

async function prepare(context: common.Context): Promise<void> {
  let startedAt = Date.now()
  await loadDiscovery(context.filesDir, context.resourceManager)
  let unsupported = modelSupportNote()
  if (unsupported.length > 0) { throw new Error(unsupported) }  // a stub build: no download that it could not load
  if (!embedModelExists(context.filesDir)) { await downloadModel(context) }
  say('Loading the search model')
  if (!await loadEmbeddingModel(context.filesDir)) {
    throw new Error('the search model did not load')
  }
  await Promise.all([
    loadSdkEmbeddings(context.resourceManager),
    loadCeliaIntentEmbeddings(context.resourceManager),
    loadIntentEmbeddings(context.filesDir, context.resourceManager, say)
  ])
  console.info('VERA-CAPABILITIES search ready in ' + (Date.now() - startedAt).toString() + ' ms')
  say('')
}

/** The preparation, started once; started again by the next search after one that failed (a download cut off). */
function begin(): Promise<void> {
  if (search === null) {
    let running = prepare(started!)
    search = running
    running.then((): void => {
      ready = true
      let waiting = onReady
      onReady = []
      for (let resolve of waiting) { resolve() }
    }, (e: Error): void => {
      search = null
      say('')
      console.warn('VERA-CAPABILITIES the phone\'s functions cannot be searched: ' + e.message)
    })
  }
  return search!
}

/**
 * Starts getting the search ready, in the background; resolves when the indexes are read (the registry, the SDK index,
 * celia's), which generation reads before it starts. Chat and Generate both call it when they open. Never fails and
 * waits at most INDEX_WAIT_MS: a screen goes on without the indexes, and each search then says why it cannot answer
 * (the tool's result, and the Metrics tab: DeepSeekEngine.discoveryToolResult).
 */
export function ensureCapabilities(context: common.Context): Promise<void> {
  started = context
  begin()
  return new Promise<void>((resolve) => {
    let timer = setTimeout((): void => {
      console.warn('VERA-CAPABILITIES the indexes are not read after ' + INDEX_WAIT_MS.toString() + ' ms; going on without them')
      resolve()
    }, INDEX_WAIT_MS)
    loadDiscovery(context.filesDir, context.resourceManager).then((): void => {
      clearTimeout(timer)
      resolve()
    }, (e: Error): void => {
      clearTimeout(timer)
      console.warn('VERA-CAPABILITIES the indexes could not be read: ' + e.message)
      resolve()
    })
  })
}

/**
 * Resolves when the phone's functions can be searched, after the first start's download too; `onStatus` hears what it
 * is waiting for meanwhile ('' once ready). Throws why it cannot, and cancellationError() when cancelled.
 */
export async function searchReady(onStatus?: SearchStatusListener, cancellation?: OperationCancellation): Promise<void> {
  throwIfCancelled(cancellation)
  if (started === null) { throw new Error('the phone\'s function search was never started (ensureCapabilities)') }
  let ready = begin()
  let listener: SearchStatusListener = onStatus !== undefined ? onStatus : (_status: string): void => {}
  if (status.length > 0) { listener(status) }
  listeners.push(listener)
  let unregister: () => void = (): void => {}
  try {
    await new Promise<void>((resolve, reject) => {
      if (cancellation !== undefined) { unregister = cancellation.onCancel((): void => { reject(cancellationError()) }) }
      ready.then(resolve, reject)
    })
  } finally {
    unregister()
    listeners = listeners.filter((l: SearchStatusListener): boolean => l !== listener)
  }
}

/**
 * Resolves once a preparation has worked, however many failed before it; never rejects. It starts none itself: a failed
 * one is tried again by the next search.
 */
export function searchSucceeded(): Promise<void> {
  if (ready) { return Promise.resolve() }
  return new Promise<void>((resolve) => { onReady.push(resolve) })
}
