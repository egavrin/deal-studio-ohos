'use strict'

const {parentPort} = require('node:worker_threads')
const {performance} = require('node:perf_hooks')
const {loadVera} = require('../vera-harness/source-loader')
const {compileVeraSource} = loadVera('VeraCompiler')
const {VirtualMachine, deserializeVbc2, NULL_VALUE, VeraNumberValue, VeraStringValue, VeraBooleanValue,
  VeraObjectValue, VeraArrayValue, RuntimeTrap} = loadVera('VeraInterpreter')
const {UiHostEnvironment, decodeVeraUi, formatVeraNumber, formatVeraClock, unitAfter} = loadVera('VeraUi')
const {decodeGfx, encodeGfxOps, pointerValue} = loadVera('VeraGfx')
const {resolveTheme} = loadVera('VeraTheme')

const notificationTaps = new Set(['banner', 'emptystate', 'snackbar'])
const rowKinds = new Set(['listitem', 'numberlistitem', 'timelineitem'])
const groupKinds = new Set(['listgroup', 'timeline'])
const taps = new Set(['button', 'cell', 'iconbutton', ...rowKinds, 'path', ...notificationTaps, 'backhandler'])
const fields = new Set(['field', 'numberfield', 'timefield', 'datefield', 'slider', 'toggle', 'checkbox', 'select', 'tabs'])
const zeroTaps = new Set([...notificationTaps, 'backhandler'])
const phases = new Set(['down', 'move', 'up', 'cancel'])
const numericLabels = new Set(['numbertext', 'numberstat', 'numberlistitem'])
const minimumInterval = 16, slowInterval = 500
const validNumber = value => typeof value === 'number' && Number.isFinite(value)
const say = 'Phone functions are not available in the browser player.'
const phoneCall = error => error.trapCode === 'R0026' && String(error.message).startsWith('sdk.call')

let vm
let state = NULL_VALUE
let live = {timers: new Map(), generation: 0}
let lastFrame = null, frame

class InputError extends Error {}

function transaction(effect) {
  const turn = vm.beginTurn({}, state)
  try {
    const result = effect()
    turn.accept()
    return result
  } catch (error) {
    turn.rollback()
    throw error
  }
}

// Compare the previous node in the same slot, not a copy of its labels in the wire key.
function sameBinding(node, before, pulse) {
  const {kind} = node
  if (kind === 'surface') return node.value === before.value
  if (rowKinds.has(kind)) return sameRow(node, before, pulse)
  if (node.action !== before.action) return false
  if (taps.has(kind)) {
    if (notificationTaps.has(kind) && node.value !== before.value) return false
    return node.text === before.text && node.label === before.label && Object.is(node.eventValue, before.eventValue)
  }
  if (kind === 'field') {
    return (node.style === 'multiline') === (before.style === 'multiline') && node.keyboardType === before.keyboardType &&
      node.required === before.required && Object.is(node.minLength, before.minLength) &&
      Object.is(node.maxLength, before.maxLength) && node.pattern === before.pattern && node.email === before.email
  }
  if (kind === 'toggle' || kind === 'checkbox') return true
  if (kind === 'slider' || kind === 'numberfield') {
    if (!Object.is(node.minimum, before.minimum) || !Object.is(node.maximum, before.maximum)) return false
    if (kind === 'slider') return true
    // Changing the value or caption must not replace the editor.
    return Object.is(node.step, before.step)
  }
  if (kind === 'timefield' || kind === 'datefield') return true
  if (node.label !== before.label) return false
  return (kind !== 'select' && kind !== 'tabs') || (node.options.length === before.options.length &&
    node.options.every((option, i) => option === before.options[i]))
}

// A row can own actions without having a tap key of its own.
function sameRow(row, before, pulse) {
  if (!row || !before) return row === before
  if (row.kind !== before.kind || row.action !== before.action || row.enabled !== before.enabled ||
      row.style !== before.style || row.icon !== before.icon || row.text !== before.text ||
      row.label !== before.label || !Object.is(row.eventValue, before.eventValue)) return false
  if (row.kind !== 'numberlistitem') return row.value === before.value
  // During a pulse only the number being formatted may change without replacing the binding.
  return pulse ? row.prefix === before.prefix && row.suffix === before.suffix &&
    Object.is(row.decimals, before.decimals) && Object.is(row.minimumDigits, before.minimumDigits)
    : row.display === before.display
}

function rowCount(children) {
  let count = 0
  for (const child of children) if (rowKinds.has(child.kind)) count++
  return count
}

// A heading can be a live summary. Match row slots here; sameRow checks each binding's content.
function sameRowSlots(children, previous) {
  let hasRows = false
  for (let i = 0; i < Math.max(children.length, previous.length); i++) {
    const row = children[i], before = previous[i]
    if (!rowKinds.has(row?.kind) && !rowKinds.has(before?.kind)) continue
    if (row?.kind !== before?.kind || row.text !== before.text || row.action !== before.action ||
        !Object.is(row.eventValue, before.eventValue)) return false
    hasRows = true
  }
  return hasRows
}

// A changed slot may shift indistinguishable peers, including wrappers around groups.
function peerChanges(children, previous, wrappedMoves) {
  let summary = -1, multiple = false, groupsShifted = false, shiftedKinds, wrappers
  for (let i = 0; i < Math.max(children.length, previous.length); i++) {
    const child = children[i], before = previous[i]
    const kind = child?.kind, oldKind = before?.kind
    if (kind !== oldKind) {
      // Even an empty wrapper in the changed slot can have occupied a peer's old slot.
      shiftedKinds ??= new Set()
      if (kind !== undefined) shiftedKinds.add(kind)
      if (oldKind !== undefined) shiftedKinds.add(oldKind)
      groupsShifted ||= groupKinds.has(kind) || groupKinds.has(oldKind)
    } else if (groupKinds.has(kind)) {
      if (child.text !== before.text) {
        multiple ||= summary !== -1
        summary = i
      }
    } else if (children.length > 1 && previous.length > 1 && kind !== 'tabs' && kind !== 'screen' &&
        child.children.length && before.children.length) {
      const slots = (wrappers ??= new Map()).get(kind)
      if (slots) slots.push(i)
      else wrappers.set(kind, [i])
    }
  }
  if (wrappers) for (const slots of wrappers.values()) if (slots.length > 1) wrappedMoves(children, previous, slots)
  if (groupsShifted || multiple) summary = -1
  if (summary !== -1) {
    const {kind, text} = children[summary], oldText = previous[summary].text
    for (let i = 0; i < children.length; i++) {
      const peer = children[i]
      if (i !== summary && peer.kind === kind && (peer.text === text || peer.text === oldText)) {
        summary = -1
        break
      }
    }
  }
  if (shiftedKinds || groupsShifted || summary !== -1) return {shiftedKinds, groupsShifted, summary}
}

// Coalesce missed ticks without moving the phase. Elapsed is tracked independently.
function nextDeadline(timer, now) {
  const period = Math.max(minimumInterval, timer.interval)
  return timer.deadline + (Math.floor((now - timer.deadline) / period) + 1) * period
}

function reconcileTicker(before, action, interval, now, fired) {
  if (before?.interval !== interval) {
    return {run: Symbol(), action, interval, lastFire: now, deadline: now + Math.max(minimumInterval, interval)}
  }
  if (!fired) return action === before.action ? before : {...before, action}
  return {...before, action, lastFire: now, deadline: nextDeadline(before, now)}
}

function checkViewBudget(view) {
  let nodes = 0
  function visit(value, depth) {
    if (!(value instanceof VeraObjectValue)) return
    if (depth > 8) throw new RuntimeTrap('R0021', 'view tree too deep (max 8)')
    if (++nodes > 550) throw Error('Browser view exceeds 550 nodes')
    const children = value.fields.get('children')
    if (children instanceof VeraArrayValue) {
      // The decoder expands each occurrence, even when children share an object.
      for (const child of children.elements) visit(child, depth + 1)
    }
  }
  visit(view, 0)
}

function buildView(next, now, previous = live, {pulse = false, firedKey} = {}) {
  const view = vm.executePure('view', [next])
  checkViewBudget(view)
  const tree = decodeVeraUi(view)[0]
  if (!tree) throw Error('view() did not return an interface')
  const app = tree.kind === 'apptheme' ? tree : null
  const theme = resolveTheme(app?.style || 'clean', app?.value || '', false)
  let surfaces = 0, hasFrames = false, generation = previous.generation
  const active = new Map(), timers = new Map()
  let back, previousBack, branchHeadings, movedBranches
  // Collect Section and group heading changes in the same pass, stopping at groups.
  // Enclosing peer sets reuse the cached changes without walking the branches again.
  function changedHeadings(node, before) {
    const {kind} = node
    const grouped = groupKinds.has(kind), titled = grouped || kind === 'section'
    if (kind !== before?.kind || kind === 'tabs' || kind === 'screen' || (!titled && !node.children.length)) return null
    const cached = (branchHeadings ??= new WeakMap()).get(node)
    if (cached !== undefined) return cached
    let changes = null
    if (titled && node.text !== before.text) {
      changes = [{title: kind + ':' + node.text, oldTitle: kind + ':' + before.text}]
    }
    if (!grouped) {
      node.children.forEach((child, i) => {
        const found = changedHeadings(child, before.children[i])
        if (found) (changes ??= []).push(...found)
      })
    }
    branchHeadings.set(node, changes)
    return changes
  }
  function wrappedMoves(children, previous, slots) {
    let branches
    for (const i of slots) {
      const changes = changedHeadings(children[i], previous[i])
      if (changes) (branches ??= []).push([i, changes])
    }
    if (!branches || branches.length < 2) return
    const titles = new Map(), oldTitles = new Map()
    function note(headings, title, i) {
      const slot = headings.get(title)
      headings.set(title, slot === undefined || slot === i ? i : -1)
    }
    for (const [i, changes] of branches) for (const {title, oldTitle} of changes) {
      note(titles, title, i)
      note(oldTitles, oldTitle, i)
    }
    // A crossing identifies the whole peer branch, even if the heading is nested.
    for (const [i, changes] of branches) {
      for (const {title, oldTitle} of changes) {
        const from = oldTitles.get(title), to = titles.get(oldTitle)
        if ((from !== undefined && from !== i) || (to !== undefined && to !== i)) {
          (movedBranches ??= new WeakSet()).add(children[i])
          break
        }
      }
    }
  }
  function bind(node, before, unchanged) {
    node.webKey = before?.webKey && (unchanged ?? sameBinding(node, before, pulse))
      ? before.webKey : (++generation).toString(36)
    active.set(node.webKey, node)
  }
  function walk(node, before, screen = '', visible = true, groupUncertain = false) {
    const {action, kind, eventValue, minimum, maximum} = node
    if (kind === 'screen') screen = node.screenId
    if (kind === 'ticker' && action && node.checked && validNumber(minimum) && minimum > 0 && node.tickerId) {
      const key = screen ? JSON.stringify([screen, node.tickerId]) : node.tickerId
      timers.set(key, reconcileTicker(previous.timers.get(key), action, minimum, now, key === firedKey))
    }
    // Hidden panes still own tickers, but not input bindings, back handlers or surfaces.
    if (!visible) {
      for (const child of node.children) walk(child, undefined, screen, false)
      return
    }
    if (before?.kind !== kind || (kind === 'screen' && before.screenId !== screen)) before = undefined
    const sameTabs = kind === 'tabs' ? !!before && sameBinding(node, before, pulse) : undefined
    if (kind === 'surface') {
      if (++surfaces > 8) throw Error('Browser view exceeds 8 drawing surfaces')
      if (!validNumber(minimum) || !validNumber(maximum) || minimum <= 0 || maximum <= 0) {
        throw Error('Drawing surface must have positive dimensions')
      }
      hasFrames ||= action.length > 0
    }
    if (numericLabels.has(kind) || kind === 'clocktext') {
      // Format before JSON turns non-finite numbers into null. Keep the browser's padding bound.
      const number = kind === 'clocktext' ? formatVeraClock(node.numberValue)
        : formatVeraNumber(node.numberValue, node.decimals, Math.min(256, node.minimumDigits))
      node.display = node.prefix + number + unitAfter(node.numberValue, node.suffix)
    }
    if (kind === 'surface' || (action && node.enabled && (taps.has(kind) || fields.has(kind)))) {
      if (kind === 'backhandler') {
        back = node
        previousBack = before
      } else bind(node, before, sameTabs)
    }
    if (kind === 'tabs') {
      const selected = Math.max(0, Math.min(Math.floor(eventValue), node.children.length - 1))
      node.children.forEach((child, i) => {
        const shown = i === selected
        // The old tree only has its selected pane. Reuse it only under the same tab binding.
        walk(child, shown && sameTabs ? before.children[i] : undefined, screen, shown, groupUncertain)
        if (!shown) node.children[i] = null
      })
    } else {
      const grouped = groupKinds.has(kind)
      const groupChanged = grouped && before && (groupUncertain ||
        (node.text !== before.text && !sameRowSlots(node.children, before.children)))
      const rowsChanged = grouped && before && (groupChanged || rowCount(node.children) !== rowCount(before.children))
      const peers = before && !groupUncertain && !groupChanged && peerChanges(node.children, before.children, wrappedMoves)
      let row, previousRow
      node.children.forEach((child, i) => {
        let previousChild = before?.children[i]
        if (grouped) {
          const isRow = rowKinds.has(child.kind)
          // A notice can sit between a row and its actions.
          if (isRow) row = child
          if (rowKinds.has(previousChild?.kind)) previousRow = previousChild
          // A new row in the same slot can even display the same rounded amount.
          const rebind = isRow ? rowsChanged : child.kind === 'actionbar' &&
            (groupChanged || ((row || previousRow) && (rowsChanged || !sameRow(row, previousRow, pulse))))
          if (rebind) previousChild = undefined
        }
        if (movedBranches?.has(child)) previousChild = undefined
        // A wrapper can be ambiguous for grouped actions without replacing its editors.
        const groupShifted = groupKinds.has(child.kind) && (peers?.groupsShifted ||
          (child.text !== previousChild?.text && peers?.summary !== i))
        const uncertain = groupUncertain || groupChanged || groupShifted || peers?.shiftedKinds?.has(child.kind)
        walk(child, previousChild, screen, true, uncertain)
      })
    }
  }
  walk(tree, previous.tree)
  // Only the last handler gets a key. A covered handler cannot reuse its old one on return.
  if (back) bind(back, previousBack)
  return {tree, theme, active, timers, generation, hasFrames}
}

// Draw and serialize only the final view, still inside the turn so a failed draw rolls back state.
function drawView(next, update) {
  let bytes = 0, index, numbers
  const fields = ['x', 'y', 'w', 'h', 'r', 'start', 'sweep', 'lineWidth', 'size']
  function charge(drawing) {
    bytes += Buffer.byteLength(drawing)
    if (bytes > 1_000_000) throw Error('Browser drawing exceeds 1 MB')
  }
  function collect(list) {
    for (const op of list) {
      for (const key of fields) {
        const value = op[key]
        if (!Number.isFinite(value)) (numbers ??= []).push([index, key, String(value)])
      }
      for (let i = 0; i < op.points.length; i++) {
        const value = op.points[i]
        if (!Number.isFinite(value)) (numbers ??= []).push([index, i, String(value)])
      }
      index++
      collect(op.children)
    }
  }
  for (const node of update.active.values()) {
    if (node.kind !== 'surface') continue
    const ops = decodeGfx(vm.executePure(node.label, [next]))
    node.drawing = encodeGfxOps(ops)
    charge(node.drawing)
    // The compact card codec loses non-finite numbers. Send only the exceptions so the browser painter
    // sees the original input, including moving triggers and pivots and individual polygon coordinates.
    index = 0
    numbers = undefined
    collect(ops)
    if (numbers) {
      node.drawingNonFinite = JSON.stringify(numbers)
      charge(node.drawingNonFinite)
    }
  }
  if (Buffer.byteLength(JSON.stringify(update.tree)) > 1_500_000) throw Error('Browser view exceeds 1.5 MB')
  return {next, update}
}

function publish(next, update, frameAt = null) {
  state = next
  live = update
  lastFrame = update.hasFrames ? frameAt : null
  frame = {tree: update.tree, theme: update.theme, animated: update.hasFrames || update.timers.size > 0, notice: ''}
  return frame
}

function withTickerHints(result) {
  const now = performance.now()
  let earliest = Infinity, earliestSlow = Infinity
  for (const {interval, deadline} of live.timers.values()) {
    earliest = Math.min(earliest, deadline)
    if (interval >= slowInterval) earliestSlow = Math.min(earliestSlow, deadline)
  }
  const remaining = deadline => deadline === Infinity ? null : Math.max(0, Math.ceil(deadline - now))
  return {...result, tickerInMs: remaining(earliest), slowTickerInMs: remaining(earliestSlow)}
}

function start(source) {
  const compiled = compileVeraSource(source)
  const host = new UiHostEnvironment()
  vm = new VirtualMachine(deserializeVbc2(compiled.vbc2), host, 1_000_000,
    {now: () => performance.now(), deadlineMs: 180}, {})
  const {next, update} = transaction(() => {
    const next = vm.execute('init')
    return drawView(next, buildView(next, performance.now()))
  })
  return publish(next, update)
}

function argument(node, value) {
  const {kind} = node
  if (kind === 'surface') {
    if (!node.value || !value || !phases.has(value.phase) || !Number.isSafeInteger(value.id) || value.id < 0 ||
        !validNumber(value.x) || !validNumber(value.y)) {
      throw new InputError('Invalid pointer event')
    }
    // Coordinates are already in Surface units at the time the event was captured.
    return pointerValue(value.phase, value.id, value.x, value.y)
  }
  if (taps.has(kind)) {
    const expected = zeroTaps.has(kind) ? 0 : node.eventValue
    // JSON sends non-finite numbers as null; the VM still receives the original number.
    const wireValue = Number.isFinite(expected) ? expected : null
    if (value !== wireValue) throw new InputError('This control changed; try again')
    return new VeraNumberValue(expected)
  }
  if (kind === 'field') {
    if (typeof value !== 'string' || value.length > 4096) throw new InputError('Text input exceeds 4096 characters')
    return new VeraStringValue(value)
  }
  if (kind === 'toggle' || kind === 'checkbox') {
    if (typeof value !== 'boolean') throw new InputError('Expected an on/off value')
    return new VeraBooleanValue(value)
  }
  if (!validNumber(value)) throw new InputError('Expected a number')
  if ((kind === 'slider' || kind === 'numberfield') && (value < node.minimum || value > node.maximum)) {
    throw new InputError('Value is outside the control range')
  }
  if ((kind === 'tabs' || kind === 'select') && (!Number.isInteger(value) || value < 0 || value >= node.options.length)) {
    throw new InputError('Option is outside the control range')
  }
  if (kind === 'timefield' && (!Number.isInteger(value) || value < 0 || value > 1439)) throw new InputError('Invalid time')
  if (kind === 'datefield' && (!Number.isInteger(value) || Math.abs(value) > 2_932_896)) throw new InputError('Invalid date')
  return new VeraNumberValue(value)
}

function input(event) {
  const now = performance.now(), calls = [], due = []
  const pulse = event.key === undefined
  let frameAt = lastFrame
  if (pulse) {
    if (!frame.animated) return frame
    // Keep deadlines and the frame rate check fractional; round only the
    // timestamps used for elapsed so successive deltas do not accumulate error.
    if (live.hasFrames && (lastFrame === null || now - lastFrame >= minimumInterval)) {
      const elapsed = lastFrame === null ? minimumInterval : Math.min(100, Math.round(now) - Math.round(lastFrame))
      for (const node of live.active.values()) {
        if (node.kind === 'surface' && node.action) calls.push([node.action, new VeraNumberValue(elapsed)])
      }
      frameAt = now
    }
    if (!event.frameOnly) {
      for (const [key, timer] of live.timers) if (now >= timer.deadline) due.push(key)
    }
    if (!calls.length && !due.length) return frame
  } else {
    const target = live.active.get(event.key)
    if (!target) throw new InputError('This control is no longer active')
    calls.push([target.kind === 'surface' ? target.value : target.action, argument(target, event.value)])
  }
  try {
    const {next, update} = transaction(() => {
      let next = state
      for (const [action, payload] of calls) next = vm.execute(action, [next, payload])
      let view = calls.length ? buildView(next, now, live, {pulse}) : live
      if (!view.hasFrames) frameAt = null
      for (const key of due) {
        const timer = view.timers.get(key)
        // A rebind keeps the run and its due tick; a restart or removal does not.
        if (timer?.run !== live.timers.get(key).run) continue
        next = vm.execute(timer.action, [next, new VeraNumberValue(Math.round(now) - Math.round(timer.lastFire))])
        view = buildView(next, now, view, {pulse, firedKey: key})
        if (!view.hasFrames) frameAt = null
      }
      return drawView(next, view)
    })
    return publish(next, update, frameAt)
  } catch (error) {
    if (pulse) {
      // Rollback kept the committed timers. Discard this failed batch without
      // treating it as delivered or adopting any tentative timer changes.
      const stoppedAt = performance.now()
      for (const key of due) {
        const timer = live.timers.get(key)
        live.timers.set(key, {...timer, deadline: nextDeadline(timer, stoppedAt)})
      }
      lastFrame = null
      frame = {...frame, animated: false}
    }
    return {...frame, rolledBack: true, notice: phoneCall(error) ? say : `Program error: ${String(error.message).slice(0, 500)}`}
  }
}

let receipt
parentPort.on('message', ({id, source, event, turn, snapshot}) => {
  try {
    let result
    if (snapshot) result = {...frame, receipt}
    else if (event) {
      receipt = undefined
      result = input(event)
      if (turn !== undefined) receipt = {turn, rolledBack: result.rolledBack, notice: result.notice}
    } else result = start(source)
    parentPort.postMessage({id, result: withTickerHints(result)})
  }
  catch (error) {
    const text = error.diagnostics ? error.diagnostics.slice(0, 5).map(d => `${d.span?.start?.line ?? '?'}:${d.span?.start?.column ?? '?'} ${d.code} ${d.message}`).join('\n') : error.message
    parentPort.postMessage({id, status: error instanceof InputError ? 409 : 422,
      error: phoneCall(error) ? say : String(text).slice(0, 2000)})
  }
})
