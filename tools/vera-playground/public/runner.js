import { decodeGfxOps, gfxFit, gfxToSurface, paintGfx } from '/api/player/GfxPaint.js';
import { motionDuration, motionPose, TRANSFORM_DISTANCE } from '/api/player/VeraMotion.js';

const byId = id => document.getElementById(id);
const program = byId('program');
const notifications = byId('notifications');
const viewport = byId('viewport');
const placeholder = byId('placeholder');
const statusLine = byId('status');
const notice = byId('notice');
const back = byId('back');
const reset = byId('reset');
const stop = byId('stop');
const filePicker = byId('file');
const FRAME_MS = 1000 / 30;
const MIN_PULSE_MS = 16;
const KEEPALIVE_MS = 60_000;
const REQUEST_MS = 10_000;
const DAY_MS = 86400000;
const SLIDER = Symbol('slider');
const RANGE_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
const root = [null];
const liveRoots = [];
const editors = new WeakMap();
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let active = null;
let lastLaunch = null;
let revision = 0;
let loading = false;
let painting = false;
let nextId = 0;
let lifecycle = Promise.resolve();
const POINTER_PRESSES = new Map();

function element(tag, classes) {
  const el = document.createElement(tag);
  if (classes) el.className = classes;
  if (tag === 'button') el.type = 'button';
  return el;
}

function part(parent, tag, classes) {
  const el = element(tag, classes);
  parent.append(el);
  return el;
}

function svgElement(tag, attributes = {}) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) el.setAttribute(key, value);
  return el;
}

function attribute(el, key, value) {
  if (value == null) {
    if (el.hasAttribute(key)) el.removeAttribute(key);
  } else if (el.getAttribute(key) !== String(value)) {
    el.setAttribute(key, value);
  }
}

function text(el, str) {
  if (el.textContent !== str) el.textContent = str;
}

function optional(el, str) {
  text(el, str);
  el.hidden = !str;
}

const clamp = (n, min, max) => Math.min(Math.max(n, min), max);
const finite = (n, fallback = 0) => Number.isFinite(n) ? n : fallback;
const two = n => String(n).padStart(2, '0');
const sameArray = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

function say(message, error = false) {
  text(statusLine, message);
  statusLine.classList.toggle('error', error);
}

async function json(url, options) {
  const response = await fetch(url, { mode: 'same-origin', redirect: 'error', cache: 'no-store', ...options });
  if (response.status === 204) return null;
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    const error = new Error(result?.error || `Player request failed (HTTP ${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

function post(route, body, sessionToken, keepalive = false) {
  return json(`/api/player/${route}`, {
    method: 'POST', keepalive,
    signal: keepalive || route === 'start' ? undefined : AbortSignal.timeout(REQUEST_MS),
    headers: { 'Content-Type': 'application/json', 'X-Playground-Token': sessionToken },
    body: JSON.stringify(body),
  });
}

function playbackControls() {
  stop.disabled = !active && !loading;
  reset.disabled = loading || !lastLaunch;
}

function retire() {
  const previous = active;
  active = null;
  POINTER_PRESSES.clear();
  if (previous) {
    clearTimeout(previous.wake);
    clearInterval(previous.clock);
    clearInterval(previous.heartbeat);
    previous.queue.length = previous.deferred.length = 0;
  }
  for (const record of liveRoots) dispose(record);
  liveRoots.length = 0;
  root[0] = null;
  program.replaceChildren();
  program.inert = notifications.inert = false;
  viewport.scrollTop = 0;
  viewport.removeAttribute('style');
  back.hidden = true;
  back.disabled = false;
  optional(notice, '');
  placeholder.hidden = false;
  text(placeholder, 'Choose an example or a .vera file to start.');
  return previous;
}

function endSession(context, error) {
  if (context !== active || (error.status !== 403 && error.status !== 410)) return false;
  retire();
  playbackControls();
  say('Program session ended. Select Reset to start again.', true);
  return true;
}

function heartbeat(context) {
  const now = performance.now();
  if (context !== active || context.inFlight || context.recovery || now - context.lastRequest < KEEPALIVE_MS) return;
  context.lastRequest = now;
  post('keepalive', { session: context.id }, context.token).then(() => {
    if (context === active && !context.recovery && statusLine.textContent === context.heartbeatError) {
      say(`Running: ${context.name}`);
    }
    context.heartbeatError = null;
  }, error => {
    if (context === active && !endSession(context, error) && !context.inFlight && !context.recovery) {
      say(context.heartbeatError = error.message, true);
    }
  });
}

// Serialize replacements: even a start that finishes after Stop must close its new session.
function changeProgram(load, name) {
  function close({ id, token }) {
    return post('close', { session: id }, token, true).catch(error => {
      // A changed server token or an ended session leaves nothing to close.
      if (error.status !== 403 && error.status !== 410) throw error;
    });
  }
  const turn = ++revision;
  const previous = retire();
  // The server can close a session while input is pending. Send before pagehide can intervene.
  const closing = previous ? close(previous) : null;
  if (closing) void closing.catch(() => {}); // The serialized turn handles the rejection below.
  loading = Boolean(load);
  playbackControls();
  say(load ? `Starting ${name}…` : 'Stopping…');
  if (load) text(placeholder, 'Starting program…');
  lifecycle = lifecycle.then(async pendingClose => {
    let closingSession = previous ?? pendingClose;
    try {
      if (closingSession) {
        await (closing ?? close(closingSession));
        closingSession = null;
      }
      if (turn !== revision) return;
      if (!load) { say('Stopped'); return; }
      const request = await load();
      if (turn !== revision) return;
      lastLaunch = { request, name };
      const { token } = await json('/api/player');
      if (turn !== revision) return;
      const result = await post('start', request, token);
      if (turn !== revision) {
        closingSession = { id: result.session, token };
        await close(closingSession);
        return;
      }
      const context = {
        id: result.session, token, name, queue: [], timers: [], gestures: new Set(),
        edits: new Set(), deferred: [], contacts: new Map(), screenChanges: 0, inputGeneration: 0, unscopedFailure: 0,
        wake: 0, clock: 0, inFlight: null, turn: 0, recovery: null, lastPulse: performance.now(), nextStream: 0,
      };
      active = context;
      // An open editor is not idle just because its program has no frame loop.
      context.lastRequest = performance.now();
      context.heartbeat = setInterval(() => heartbeat(context), KEEPALIVE_MS);
      applyFrame(context, result);
      say(`Running: ${name}`);
      pump(context);
    } catch (error) {
      if (turn === revision) {
        say(error.message, true);
        if (load && !active) text(placeholder, 'The program did not start.');
      }
      // A later turn must finish this close before it can start a replacement.
      return closingSession;
    } finally {
      if (turn === revision) {
        loading = false;
        playbackControls();
      }
    }
  });
}

function handler(node) {
  return node.kind === 'surface' ? node.value : node.action;
}

function actionable(record) {
  return record.live && record.context === active && record.node.enabled !== false &&
    Boolean(record.node.webKey && handler(record.node));
}

function captureInput(record, value) {
  const input = { record, key: record.node.webKey, action: handler(record.node), value };
  if (record.node.kind === 'backhandler') input.screen = record.context.screen;
  return input;
}

function currentBinding({ record, key, action, screen }) {
  return actionable(record) && record.node.webKey === key && handler(record.node) === action &&
    (record.node.kind !== 'backhandler' || (record.context.back === record && record.context.screen === screen));
}

function finishInput(input) {
  const pending = input?.pending;
  if (!pending || pending.stale) return;
  const { previous, next } = pending;
  if (next) next.previous = previous;
  else if (input.record.pending === pending) input.record.pending = previous;
  if (previous) previous.next = next;
  pending.previous = pending.next = null;
}

function invalidateInput(input) {
  finishInput(input);
  if (input?.pending) input.pending.stale = true;
}

function clearPending(record) {
  // A new binding invalidates unsettled edits, not edits already accepted.
  while (record.pending) {
    const pending = record.pending;
    record.pending = pending.previous;
    pending.stale = true;
    pending.previous = pending.next = null;
  }
  if (record.draft) record.draft.generation++;
}

function queueInput(queue, input, stream, optimistic = false) {
  const tail = queue[queue.length - 1];
  // Another stream or a discrete event is an ordering boundary.
  const coalesce = stream !== undefined && tail?.record === input.record && tail.stream === stream;
  if (optimistic) {
    const previous = input.record.pending;
    const pending = coalesce && previous && tail.pending === previous ? previous : { previous, next: null };
    if (pending !== previous) {
      if (previous) previous.next = pending;
      input.record.pending = pending;
    }
    pending.value = input.value;
    pending.revision = input.draftRevision;
    input.pending = pending;
  }
  input.stream = stream;
  if (coalesce) {
    if (tail.pending !== input.pending) {
      finishInput(tail);
      // A sample moved from the IME queue may already have its own dependency token.
      if (tail.pending && !tail.pending.stale) tail.pending.supersededBy = input.pending;
    }
    queue[queue.length - 1] = input;
  } else queue.push(input);
}

function hasComposition(context) {
  for (const draft of context.edits) if (draft.composing) return true;
  return false;
}

function interact(record, value, stream, optimistic, draftRevision, dependencies) {
  if (!actionable(record)) return;
  const input = captureInput(record, value);
  input.draftRevision = draftRevision;
  input.dependencies = dependencies;
  submitInput(input, stream, optimistic);
}

function submitInput(input, stream, optimistic) {
  const context = input.record.context;
  if (hasComposition(context)) {
    // Keep the captured action behind the text commit, even if blur has already ended IME in the DOM.
    touchFormOf(input, false);
    queueInput(context.deferred, input, stream, optimistic);
    return;
  }
  // Blur/change usually commits first. This also covers controls activated without moving focus.
  editors.get(document.activeElement)?.commit();
  if (touchFormOf(input)) queueInput(context.queue, input, stream, optimistic);
  pump(context);
}

function pulseDeadline(context, deferTickers) {
  if (!context.animated || document.hidden) return Infinity;
  const nextFrame = context.hasSurfaceFrame ? context.lastPulse + FRAME_MS : Infinity;
  // Bound retries even when the worker reports an overdue timer.
  const earliest = context.lastPulse + MIN_PULSE_MS;
  const nextTicker = deferTickers ? context.slowTickerAt : context.tickerAt;
  return Math.min(Math.max(earliest, nextTicker), nextFrame);
}

function boundInput(input) {
  if (input.pending?.stale || !currentBinding(input)) return false;
  if (input.dependencies) for (const dependency of input.dependencies.values()) {
    const { revision } = dependency;
    let { pending } = dependency;
    while (pending?.supersededBy) pending = pending.supersededBy;
    if (pending?.stale || (revision?.fallback ?? revision)?.failed) return false;
    if (dependency.record && (dependency.generation !== dependency.record.draft.generation ||
        !currentBinding(dependency))) return false;
  }
  return true;
}

function dropInput(input) {
  invalidateInput(input);
  if (input.record.live) input.record.syncControl?.();
}

function validInput(context, input) {
  if (!boundInput(input)) return false;
  const phase = input.value?.phase;
  return !phase || phase === 'down' || input.cleanup || context.contacts.get(input.record)?.has(input.value.id);
}

function pump(context) {
  if (context !== active || painting || context.replaying) return;
  if (context.recovery) {
    if (!context.inFlight) {
      clearTimeout(context.wake);
      const delay = context.recovery.retryAt - performance.now();
      if (delay > 0) context.wake = setTimeout(() => pump(context), delay);
      else recoverFrame(context);
    }
    return;
  }
  const queue = context.queue;
  const composing = hasComposition(context);
  if (!composing && context.deferred.length) {
    context.replaying = true;
    try {
      let committed = false;
      for (const input of context.deferred) {
        if (!boundInput(input)) {
          dropInput(input);
          continue;
        }
        // Put the completed edit before dependent actions, even during an in-flight turn.
        if (!committed) for (const draft of context.edits) draft.commit();
        committed = true;
        if (input.activate) input.activate(input.record, input.value);
        else if (touchFormOf(input)) queueInput(queue, input, input.stream);
        else dropInput(input);
      }
    } finally {
      context.deferred.length = 0;
      context.replaying = false;
    }
  }
  if (context.inFlight) return;
  clearTimeout(context.wake);
  for (;;) {
    while (queue.length && !validInput(context, queue[0])) dropInput(queue.shift());
    const candidate = queue[0];
    if (composing && !candidate?.cleanup) return;
    const now = performance.now();
    const stream = candidate?.stream !== undefined;
    const inputAt = candidate ? (stream ? context.nextStream : now) : Infinity;
    let deferTickers = false;
    if (!composing && Number.isFinite(context.tickerAt)) {
      for (const draft of context.edits) {
        if (!draft.debounced) continue;
        deferTickers = true;
        break;
      }
    }
    const pulseAt = composing ? Infinity : pulseDeadline(context, deferTickers);
    const discrete = candidate && (!stream || queue.some(item => item.stream === undefined));
    // An animated surface still gets frames during a continuous drag, without delaying a click or release.
    if (pulseAt <= now && !discrete && (inputAt > now || context.lastWasStream)) {
      if (deferTickers && context.slowTickerAt <= now) {
        for (const draft of context.edits) if (draft.debounced) draft.commit();
        continue;
      }
      context.lastPulse = now;
      context.lastWasStream = false;
      // A frame request can reach the VM after a ticker's deadline. Skip ticks
      // until the debounce ends, or commit the edit first for a slow ticker.
      sendInput(context, null, deferTickers);
    } else if (inputAt <= now) {
      context.lastWasStream = stream;
      if (stream) context.nextStream = now + FRAME_MS;
      sendInput(context, queue.shift());
    } else {
      const next = Math.min(inputAt, discrete ? Infinity : pulseAt);
      if (Number.isFinite(next)) context.wake = setTimeout(() => pump(context), Math.max(1, next - now));
    }
    return;
  }
}

function confirmGesture(context, input) {
  const phase = input?.value?.phase;
  if (!phase || input.cleanup) return;
  const { record, value: { id } } = input;
  let contacts = context.contacts.get(record);
  if (phase === 'down' && !contacts) context.contacts.set(record, contacts = new Map());
  if (phase === 'down' || phase === 'move') contacts?.set(id, input);
  else if (contacts?.delete(id) && !contacts.size) context.contacts.delete(record);
}

function survivesFailure(input) {
  const { generation, scoped, record: { context, draft } } = input;
  // Sliders, switches and selections already carry absolute values. A rejected
  // editor must not drop those changes while keeping the button that uses them.
  if (input.pending && !draft) return context.unscopedFailure < context.inputGeneration;
  return generation === context.inputGeneration || (scoped && generation >= context.unscopedFailure);
}

function discardInputs(context, rejected, message) {
  const generation = ++context.inputGeneration;
  const rejectedRevision = rejected?.draftRevision;
  if (rejectedRevision && boundInput(rejected)) {
    rejectedRevision.failed = true;
    rejected.record.draft.retain(rejectedRevision, rejected.value, message);
  } else context.unscopedFailure = generation;
  if (rejected?.pending) rejected.pending.stale = true;
  let survivors;
  for (const queued of context.queue) {
    // Keep absolute edits and actions that do not depend on the rejected revision.
    const newerEdit = queued.draftRevision && queued.draftRevision !== rejectedRevision;
    if ((newerEdit || survivesFailure(queued)) && boundInput(queued)) (survivors ??= []).push(queued);
    else invalidateInput(queued);
  }
  let deferred = 0;
  for (const input of context.deferred) {
    if (survivesFailure(input) && boundInput(input)) context.deferred[deferred++] = input;
    else dropInput(input);
  }
  context.deferred.length = deferred;
  // Optimistic values now reflect only surviving edits, not dropped actions.
  for (const { record } of context.queue) if (record.live) record.syncControl?.();
  context.queue.length = 0;
  rejected?.record.syncControl?.();
  for (const cancel of context.gestures) cancel();
  context.gestures.clear();
  // Capturing in the DOM is not an ACK. Only contacts already accepted by the
  // VM need a terminal, including those whose physical up was waiting in line.
  for (const contacts of context.contacts.values()) {
    for (const input of contacts.values()) {
      context.queue.push({ ...input, value: { ...input.value, phase: 'cancel' }, stream: undefined, cleanup: true });
    }
  }
  context.contacts.clear();
  if (survivors) for (const input of survivors) context.queue.push(input);
}

document.addEventListener('pointerdown', event => POINTER_PRESSES.delete(event.pointerId), true);
document.addEventListener('pointercancel', event => POINTER_PRESSES.delete(event.pointerId), true);
document.addEventListener('pointerup', event => {
  const id = event.pointerId;
  const press = POINTER_PRESSES.get(id);
  if (press) {
    press.released = true;
    setTimeout(() => { if (POINTER_PRESSES.get(id) === press) POINTER_PRESSES.delete(id); }, 0);
  }
}, true);

// A blur can submit a draft and finish its failed turn before the press is released.
function capturePress(control, record, value) {
  const press = captureInput(record, value);
  press.control = control;
  press.generation = record.context.inputGeneration;
  touchFormOf(press, false);
  return press;
}

function currentPress(press) {
  return press && survivesFailure(press) && boundInput(press);
}

function bindPress(control, current, payload, activate, target = control) {
  let enterPress, spacePress, keyClick, labelClick;
  const svg = control instanceof SVGElement;
  function capture() {
    const record = current();
    return record && actionable(record) ? capturePress(control, record, payload?.(record)) : null;
  }
  function complete(press, forwardLabel = false) {
    const record = current();
    if (!record || !actionable(record)) return false;
    const value = payload?.(record);
    if (press !== undefined &&
        (!currentPress(press) || press.control !== control || press.record !== record || press.value !== value)) return false;
    if (forwardLabel) {
      // The label's native default action forwards a second click, not necessarily with the same pointer ID.
      const forwarded = labelClick = press ?? capturePress(control, record, value);
      setTimeout(() => { if (labelClick === forwarded) labelClick = undefined; }, 0);
    } else activate?.(record, value, press);
    return true;
  }
  function expectKeyClick(press) {
    keyClick = press;
    setTimeout(() => { if (keyClick === press) keyClick = undefined; }, 0);
  }
  target.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    labelClick = undefined;
    const press = capture();
    if (press) POINTER_PRESSES.set(event.pointerId, press);
  });
  control.addEventListener('keydown', event => {
    keyClick = labelClick = undefined;
    if (event.key === ' ') {
      if (!event.repeat) spacePress = capture();
      if (svg) event.preventDefault();
    } else if (event.key === 'Enter') {
      if (!event.repeat) enterPress = capture();
      else {
        const record = current();
        if (!currentPress(enterPress) || enterPress.record !== record || enterPress.value !== payload?.(record)) {
          enterPress = null;
          event.preventDefault();
          return;
        }
      }
      if (svg) {
        event.preventDefault();
        complete(enterPress);
      } else expectKeyClick(enterPress);
    }
  });
  control.addEventListener('keyup', event => {
    if (event.key === 'Enter') enterPress = undefined;
    if (event.key !== ' ') return;
    const press = spacePress;
    spacePress = undefined;
    if (press === undefined) return;
    if (svg) complete(press);
    else expectKeyClick(press);
  });
  control.addEventListener('blur', () => {
    enterPress = undefined;
    if (spacePress !== undefined) spacePress = null;
  });
  target.addEventListener('click', event => {
    const forwardLabel = target !== control && event.target !== control;
    let press;
    if (target !== control && event.target === control && labelClick) {
      press = labelClick;
      labelClick = undefined;
    } else if (event.pointerType || (event.detail && event.pointerId !== -1)) {
      // Older browsers dispatch MouseEvent for click, without a pointer ID.
      let id = event.pointerId;
      if (id === undefined) {
        for (const [pointerId, captured] of POINTER_PRESSES) {
          if (captured.control === control && captured.released) { id = pointerId; break; }
        }
      }
      press = POINTER_PRESSES.get(id) ?? null;
      POINTER_PRESSES.delete(id);
    } else if (!forwardLabel) {
      // Assistive-technology clicks need not have a prior key press.
      press = keyClick;
      keyClick = undefined;
    }
    if (!complete(press, forwardLabel)) event.preventDefault();
  });
}

function bindButton(button, current, payload, activate = interact) {
  bindPress(button, current, payload, (record, value, press) => {
    const context = record.context;
    if (activate === interact && isFormAction(record)) {
      const input = captureInput(record, value);
      input.dependencies = press?.dependencies;
      submitInput(input);
    } else if (hasComposition(context)) {
      const input = press ?? captureInput(record, value);
      input.activate = activate;
      context.deferred.push(input);
    } else activate(record, value);
  });
}

function sendInput(context, input, frameOnly) {
  const turn = ++context.turn;
  const body = { session: context.id, turn };
  if (input) Object.assign(body, { key: input.key, value: input.value });
  else if (frameOnly) body.frameOnly = true;
  playerRequest(context, 'input', body, result => {
    finishInput(input);
    if (!input?.cleanup) {
      if (result.rolledBack) discardInputs(context, input, result.notice);
      else confirmGesture(context, input);
    }
    applyFrame(context, result, input);
    if (input && !input.cleanup && !result.rolledBack) say(`Running: ${context.name}`);
  }, error => {
    finishInput(input);
    if (endSession(context, error)) return;
    if (error.status === 400 || error.status === 409 || error.status === 413 || error.status === 415) {
      if (!input?.cleanup) {
        discardInputs(context, input, error.message);
        say(error.message, true);
      }
      return;
    }
    // A transport failure does not tell us whether the VM ran this turn.
    context.recovery = { input, turn, retryAt: 0, delay: 250 };
    program.inert = notifications.inert = back.disabled = true;
    POINTER_PRESSES.clear();
    for (const cancel of context.gestures) cancel();
    context.gestures.clear();
    say('Connection to the program was interrupted. Reconnecting…', true);
  });
}

function playerRequest(context, route, body, accept, fail) {
  context.lastRequest = performance.now();
  context.inFlight = post(route, body, context.token).then(result => {
    if (context === active) accept(result);
  }, error => {
    if (context === active) fail(error);
  }).finally(() => {
    context.inFlight = null;
    pump(context);
  });
}

function recoverFrame(context) {
  const recovery = context.recovery;
  const { input, turn } = recovery;
  playerRequest(context, 'frame', { session: context.id, turn }, result => {
    const receipt = result.receipt?.turn === turn ? result.receipt : null;
    const rejected = receipt ? receipt.rolledBack && !input?.cleanup : Boolean(input?.draftRevision);
    const correctionMessage = 'The correction was not confirmed. Change it or press Escape to restore the accepted value.';
    const finishContinuation = receipt && !receipt.rolledBack && input?.draftRevision
      ? input.record.draft.holdContinuation(input, correctionMessage) : null;
    // Drop stale writes without syncing controls before a draft can be retained.
    // Preserve pending pointer cancellations for the restored view.
    let cleanups, rejectedInput = input;
    for (const queued of context.queue) {
      if (queued.cleanup) (cleanups ??= []).push(queued);
      else {
        // A later submission of this editor is still a draft, not a write to replay.
        if (rejected && input?.draftRevision && queued.record === input.record && queued.draftRevision) rejectedInput = queued;
        finishInput(queued);
      }
    }
    context.queue.length = 0;
    for (const queued of context.deferred) finishInput(queued);
    context.deferred.length = 0;
    // A rollback confirms only the sent revision, not the queued correction.
    let unconfirmed = rejected && (!receipt || rejectedInput !== input);
    let message = unconfirmed
      ? (receipt ? correctionMessage : 'The edit was not confirmed. Change it or press Escape to restore the accepted value.')
      : receipt?.notice;
    if (receipt) {
      result.rolledBack = receipt.rolledBack;
      result.notice = message;
      if (!receipt.rolledBack) confirmGesture(context, input);
    }
    if (rejected) discardInputs(context, rejectedInput, message);
    applyFrame(context, result, receipt ? input : null);
    if (finishContinuation?.()) {
      unconfirmed = true;
      message = correctionMessage;
      optional(notice, message);
    }
    // Retire confirmed contacts instead of replaying the interrupted gesture.
    if (!rejected) discardInputs(context, null);
    // The frame fenced off the old turn. Only an unacknowledged cleanup can
    // be sent as a fresh turn, and only if its binding survived the redraw.
    if (!receipt && input?.cleanup && boundInput(input)) context.queue.push(input);
    if (cleanups) for (const cleanup of cleanups) context.queue.push(cleanup);
    context.recovery = null;
    program.inert = notifications.inert = back.disabled = false;
    say(unconfirmed ? message : `Running: ${context.name}`, unconfirmed);
  }, error => {
    if (endSession(context, error)) return;
    recovery.retryAt = performance.now() + recovery.delay;
    recovery.delay = Math.min(REQUEST_MS, recovery.delay * 2);
  });
}

// The worker resolves the same light VeraTheme used by the lab's SVG renderer.
const colors = Object.entries({
  '--app-background': 'background', '--paper': 'surface', '--raised': 'surfaceRaised',
  '--ink': 'ink', '--ink-soft': 'inkSoft', '--muted': 'inkMuted', '--line': 'line',
  '--v-accent': 'primary', '--v-on-accent': 'onPrimary', '--v-accent-ink': 'primaryInk', '--v-accent-fill': 'primaryFill',
  '--v-secondary': 'secondaryFill', '--v-on-secondary': 'secondaryInk',
  '--v-field': 'fieldFill', '--v-field-line': 'fieldLine',
  '--v-success-ink': 'successInk', '--v-success-fill': 'successFill',
  '--v-warning-ink': 'warningInk', '--v-warning-fill': 'warningFill',
  '--danger': 'danger', '--v-danger-ink': 'dangerInk', '--v-danger-fill': 'dangerFill',
  '--v-path': 'pathDefault', '--v-path-muted': 'pathMuted',
});
const lengths = Object.entries({
  '--v-gap': 'gapBase', '--v-pad': 'padCard', '--v-inset': 'padBase', '--v-radius': 'radiusCard',
  '--v-control-radius': 'radiusControl', '--v-control-height': 'controlHeight',
  '--v-display': 'sizeDisplay', '--v-title': 'sizeTitle', '--v-heading': 'sizeHeading',
  '--v-body': 'sizeBody', '--v-caption': 'sizeCaption', '--v-metric': 'sizeMetric', '--v-eyebrow': 'sizeEyebrow',
});

function applyTheme(context, theme) {
  const previous = context.theme;
  for (const [css, field] of colors) {
    if (previous?.[field] !== theme[field]) viewport.style.setProperty(css, theme[field]);
  }
  for (const [css, field] of lengths) {
    if (previous?.[field] !== theme[field]) viewport.style.setProperty(css, `${theme[field]}px`);
  }
  if (previous?.headingFontFamily !== theme.headingFontFamily) {
    viewport.style.setProperty('--v-heading-font', theme.headingFontFamily ? 'Noto Serif, serif' : 'inherit');
  }
  if (previous?.metricFontFamily !== theme.metricFontFamily) {
    viewport.style.setProperty('--v-metric-font', theme.metricFontFamily === 'Noto Serif' ? 'Noto Serif, serif' :
      theme.metricFontFamily || 'inherit');
  }
  context.theme = theme;
}

function applyFrame(context, { tree, theme, animated, notice: message, tickerInMs, slowTickerInMs, rolledBack }, input) {
  const receivedAt = performance.now();
  applyTheme(context, theme);
  const previousScreen = context.screen;
  context.back = null;
  context.screen = null;
  context.hasSurfaceFrame = false;
  context.timers.length = 0;
  context.acceptedInput = rolledBack ? null : input;
  root[0] = tree;
  painting = true;
  try { patchChildren(program, liveRoots, root, context); }
  finally {
    painting = false;
    context.acceptedInput = null;
  }
  if (context.screen !== previousScreen) viewport.scrollTop = 0;
  back.hidden = !context.back;
  placeholder.hidden = Boolean(tree);
  if (!tree) text(placeholder, 'This program has no visible view.');
  if (!input?.cleanup && (message || input)) optional(notice, message || '');
  context.animated = animated;
  context.tickerAt = tickerInMs === null ? Infinity : receivedAt + tickerInMs;
  context.slowTickerAt = slowTickerInMs === null ? Infinity : receivedAt + slowTickerInMs;
  if (context.timers.length && !context.clock) {
    context.clock = setInterval(() => {
      const now = Date.now();
      for (const record of context.timers) paintTimer(record, now);
    }, 250);
  } else if (!context.timers.length && context.clock) {
    clearInterval(context.clock);
    context.clock = 0;
  }
}

// Keep controls in their slots across redraws. A new Screen ID replaces the
// whole subtree; a different editor binding replaces just that control.
function identity(node, index) {
  const type = node.kind === 'field' && node.style === 'multiline' ? 'textarea' : node.kind;
  if (node.kind === 'field' || node.kind === 'numberfield' || node.kind === 'timefield' || node.kind === 'datefield') {
    // The worker key identifies the editor binding, independently of its displayed label.
    return `${type}:${index}:${node.webKey}`;
  }
  return type === 'screen' ? `screen:${index}:${node.screenId}` : `${type}:${index}`;
}

function patchChildren(host, records, nodes, context, parent = null, from = 0, to = nodes.length) {
  let slot = 0;
  for (let i = from; i < to; i++) {
    const node = nodes[i];
    if (!node) continue; // The server can leave null placeholders for inactive tab panes.
    const key = identity(node, i);
    const record = records[slot];
    if (record?.key === key) paint(record, node, context);
    else {
      const replacement = createRecord(node, key, context, parent);
      paint(replacement, node, context);
      if (record) {
        dispose(record);
        record.el.replaceWith(replacement.el);
      } else host.append(replacement.el);
      records[slot] = replacement;
    }
    slot++;
  }
  for (let i = slot; i < records.length; i++) {
    dispose(records[i]);
    records[i].el.remove();
  }
  records.length = slot;
}

function dispose(record) {
  record.live = false;
  clearPending(record);
  if (record.node.kind === 'screen') record.context.screenChanges++;
  record.context.contacts.delete(record);
  record.release?.();
  record.animation?.cancel();
  if (record.children) for (const child of record.children) dispose(child);
}

function paint(record, node, context) {
  const previous = record.node;
  record.node = node;
  if (previous && (previous.webKey !== node.webKey || handler(previous) !== handler(node) ||
      (previous.enabled !== false && node.enabled === false))) {
    clearPending(record);
    context.contacts.delete(record);
  }
  record.draft?.reconcile(context.acceptedInput);
  if (!previous || previous.style !== node.style) record.el.dataset.style = node.style;
  record.update?.(node, previous);
  if (node.kind === 'screen') {
    if (!previous) context.screenChanges++;
    context.screen = record;
  }
  if (node.kind === 'backhandler' && actionable(record)) context.back = record;
  if (node.kind === 'surface' && node.action) context.hasSurfaceFrame = true;
  if (node.kind === 'timer') {
    context.timers.push(record);
    paintTimer(record, Date.now());
  }
  if (record.host) {
    const screenChanges = context.screenChanges;
    if (node.kind === 'tabs') {
      const index = tabIndex(node);
      patchChildren(record.host, record.children, node.children, context, record, index, Math.min(index + 1, node.children.length));
      if (!previous || tabIndex(previous) !== index || context.screenChanges !== screenChanges) record.host.scrollTop = 0;
    } else {
      patchChildren(record.host, record.children, node.children, context, record);
      if (node.kind === 'scroll' && context.screenChanges !== screenChanges) record.host.scrollTop = 0;
    }
  }
}

function valueOf(record, value) {
  return record.pending ? record.pending.value : value;
}

const FORM_BOUNDS = new Set(['section', 'card', 'sheet', 'dialog']);

function isFormAction({ node: { kind } }) {
  return kind === 'button' || kind === 'cell' || kind === 'iconbutton';
}

function collectFields(record, fields, haveDraft, skip) {
  if (record.syncControl && (!haveDraft || !record.draft || record.node.kind === 'field')) fields.push(record);
  if (record.children) for (const child of record.children) {
    if (child !== skip) collectFields(child, fields, haveDraft);
  }
}

function formFieldsOf(button) {
  const fields = [];
  let haveDraft = false;
  for (let child = button, parent = child.parent; parent; child = parent, parent = parent.parent) {
    // Immediate controls are dependencies, not boundaries for the enclosing editors.
    const count = fields.length;
    collectFields(parent, fields, haveDraft, child);
    if (FORM_BOUNDS.has(parent.node.kind)) break;
    for (let i = count; i < fields.length; i++) {
      if (fields[i].node.kind === 'field') return fields;
      if (fields[i].draft) haveDraft = true;
    }
  }
  return fields;
}

function captureCompositionOf(input) {
  const { record } = input;
  const { kind } = record.node;
  if (kind !== 'checkbox' && kind !== 'toggle' && kind !== 'slider') return;
  if (!hasComposition(record.context)) return;
  // Absolute controls depend only on an ongoing composition in their form.
  const previous = input.dependencies;
  for (const field of formFieldsOf(record)) {
    const draft = field.draft;
    if (!draft?.composing || previous?.has(field)) continue;
    const dependency = captureInput(field);
    dependency.generation = draft.compositionGeneration;
    dependency.revision = draft.dependencyRevision;
    if (input.dependencies === previous) input.dependencies = new Map(previous);
    input.dependencies.set(field, dependency);
  }
}

function touchFormOf(input, touch = true) {
  const button = input.record;
  if (!isFormAction(button)) {
    if (!touch) captureCompositionOf(input);
    return true;
  }
  const { context } = button;
  const fields = formFieldsOf(button);
  input.scoped = fields.length > 0;
  input.generation ??= context.inputGeneration;
  const previous = input.dependencies;
  let ready = true;
  for (const field of fields) {
    if (touch) {
      // Local validation is advisory; only a rejected revision prevents form actions.
      field.touch?.();
      if (field.draft?.rejection) ready = false;
    }
    const draft = field.draft;
    const revision = draft?.dependencyRevision;
    const captured = input.dependencies?.get(field);
    if ((field.pending || revision || draft?.composing) && (!captured || (revision && revision !== captured.revision))) {
      // An immediate control can legitimately relabel itself on ACK. A draft also
      // carries its binding and the particular edit the action will use.
      const dependency = draft ? captureInput(field) : { pending: field.pending };
      if (draft) {
        // A redraw can clear the edit while Chromium still displays its composition.
        dependency.generation = draft.composing ? draft.compositionGeneration : draft.generation;
        dependency.revision = revision;
        if (field.pending && field.pending.revision === revision) dependency.pending = field.pending;
      }
      // An activation can update dependencies without changing the held key's snapshot.
      if (input.dependencies === previous) input.dependencies = new Map(previous);
      input.dependencies.set(field, dependency);
    }
  }
  return ready;
}

function setInput(input, value) {
  const str = String(value);
  if (input.value !== str) input.value = str;
}

function labelFor(parent, input, fallback) {
  const label = part(parent, 'label', 'vera-field-label vera-optional');
  input.id = `vera-control-${++nextId}`;
  label.htmlFor = input.id;
  return str => {
    optional(label, str);
    attribute(input, 'aria-label', str ? null : fallback);
  };
}

function draftEditor(record, input, read, model, debounced = false) {
  const context = record.context;
  const issue = part(record.el, 'p', 'vera-draft-issue');
  issue.id = `${input.id}-issue`;
  issue.hidden = true;
  const shortcuts = input.getAttribute('aria-keyshortcuts');
  let timer, compositionEnd, base, rejection, editRevision;
  let validationIssue = '';
  let dirty = false, staleComposition = false, commitAfterComposition = false;
  function syncIssue() {
    const message = rejection?.message ?? validationIssue;
    optional(issue, message);
    attribute(input, 'aria-invalid', message ? 'true' : null);
    attribute(input, 'aria-describedby', message ? issue.id : null);
  }
  function setRejection(next) {
    rejection = next;
    syncIssue();
    attribute(input, 'aria-keyshortcuts', next ? (shortcuts ? `${shortcuts} Escape` : 'Escape') : shortcuts);
    attribute(input, 'title', next ? 'Press Escape to restore the accepted value.' : null);
  }
  const draft = {
    debounced,
    composing: false,
    generation: 0,
    get rejection() { return rejection; },
    get keepValue() { return dirty || !!rejection || draft.composing; },
    get dependencyRevision() {
      return dirty && actionable(record) ? editRevision : record.pending?.revision ?? rejection?.revision;
    },
    setValidationIssue(message) {
      validationIssue = message;
      syncIssue();
    },
    commit() {
      if (painting || !dirty || !record.live) return;
      if (draft.composing) { commitAfterComposition = true; return; }
      clearTimeout(timer);
      dirty = false;
      context.edits.delete(draft);
      const value = read(input, record.node);
      if (value !== undefined && value !== valueOf(record, base) && actionable(record)) {
        const edit = captureInput(record, value);
        edit.draftRevision = editRevision;
        queueInput(context.queue, edit, undefined, true);
      } else {
        // A press captured before blur may still depend on the pending value.
        editRevision.fallback = record.pending?.revision;
        editRevision = editRevision.fallback;
      }
      record.syncControl();
    },
    step(value) {
      if (rejection) setRejection(undefined);
      editRevision = {};
      interact(record, value, undefined, true, editRevision);
    },
    retain(revision, value, message) {
      // Leave this revision visible without retrying it or cancelling a later edit.
      if (revision !== editRevision) return;
      clearTimeout(timer);
      dirty = false;
      setRejection({ message, value, revision });
      context.edits.delete(draft);
    },
    holdContinuation(ack, message) {
      if (draft.composing || !editRevision || editRevision === ack.draftRevision ||
          (!dirty && record.pending?.revision !== editRevision)) return;
      // Hold the DOM value through the redraw, but keep it only if the frame
      // echoes the sent edit on the same screen and binding.
      const screen = context.screen;
      draft.retain(editRevision, read(input, record.node), message);
      return () => {
        if (!record.live || !rejection) return false;
        if (context.screen === screen && currentBinding(ack) && base === ack.value && rejection.value !== base) return true;
        setRejection(undefined);
        record.syncControl();
        return false;
      };
    },
    reconcile(ack) {
      const value = model(record.node);
      const ownEdit = ack?.record === record && value === ack.value;
      if (base !== undefined && value !== base && !ownEdit) {
        // A programmatic replacement invalidates debounced and already queued edits alike.
        clearPending(record);
        clearTimeout(timer);
        editRevision = undefined;
        dirty = commitAfterComposition = false;
        if (rejection) setRejection(undefined);
        staleComposition = draft.composing;
        if (!draft.composing) context.edits.delete(draft);
        if (value === '') record.resetValidation?.();
      }
      base = value;
    },
  };
  editors.set(input, draft);
  record.draft = draft;
  record.release = () => {
    clearTimeout(timer);
    clearTimeout(compositionEnd);
    context.edits.delete(draft);
  };
  function flush() {
    draft.commit();
    pump(context);
  }
  function changed(event) {
    if (!record.live) return;
    if (staleComposition && (draft.composing || event.isComposing || event.inputType === 'insertCompositionText' ||
        event.inputType === 'insertFromComposition')) {
      if (!draft.composing) record.syncControl();
      return;
    }
    staleComposition = false;
    clearTimeout(timer);
    const correcting = rejection && !draft.composing && !event.isComposing;
    if (correcting) {
      const value = read(input, record.node);
      if (value === undefined || value === rejection.value) {
        dirty = commitAfterComposition = false;
        context.edits.delete(draft);
        record.syncControl();
        pump(context);
        return;
      }
      setRejection(undefined);
    }
    if (!dirty) editRevision = {};
    dirty = true;
    context.edits.add(draft);
    if (correcting) record.syncControl();
    if (!draft.composing && !event.isComposing) {
      record.validate?.(input.value);
      // Match VeraPreview.changeField. A number stepper or picker still commits on change.
      if (commitAfterComposition) {
        commitAfterComposition = false;
        draft.commit();
      } else if (debounced) timer = setTimeout(flush, 400);
    }
    pump(context);
  }
  input.addEventListener('compositionstart', () => {
    clearTimeout(timer);
    clearTimeout(compositionEnd);
    staleComposition = false;
    if (!dirty) editRevision = {};
    // The IME may keep displaying this draft until compositionend even after the model changes.
    draft.compositionGeneration = draft.generation;
    draft.composing = dirty = true;
    context.edits.add(draft);
    pump(context);
  });
  input.addEventListener('compositionend', event => {
    // Let the browser's final input event settle before a deferred gesture can commit this draft.
    compositionEnd = setTimeout(() => {
      if (!record.live) return;
      draft.composing = false;
      if (staleComposition) {
        context.edits.delete(draft);
        record.syncControl();
        pump(context);
      } else changed(event);
    }, 0);
  });
  input.addEventListener('input', changed);
  input.addEventListener('change', flush);
  input.addEventListener('blur', () => {
    if (painting || !record.live) return;
    flush();
    if (!draft.composing) record.validate?.(input.value);
  });
  input.addEventListener('keydown', event => {
    if (event.isComposing || draft.composing) return;
    if (event.key === 'Escape' && rejection) {
      event.preventDefault();
      setRejection(undefined);
      record.syncControl();
    } else if (event.key === 'Enter' && (input.tagName !== 'TEXTAREA' || event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      flush();
      record.validate?.(input.value);
    }
  });
  return draft;
}

function textField(record, initial) {
  const inline = initial.style !== 'multiline';
  const input = element(inline ? 'input' : 'textarea');
  if (inline) input.type = 'text';
  else {
    input.rows = 3;
    input.setAttribute('aria-keyshortcuts', 'Control+Enter Meta+Enter');
  }
  const label = labelFor(record.el, input, 'Text');
  record.el.append(input);
  record.el.classList.add('vera-control');
  const draft = draftEditor(record, input, el => el.value, node => node.value, true);
  let touched = false;
  let pattern;
  let badPattern = false;
  let validatedValue;
  function showIssue(value) {
    if (!touched || value === validatedValue) return;
    validatedValue = value;
    const node = record.node;
    const message = !value ? (node.required ? node.requiredMessage || 'Required' : '')
      : value.length < node.minLength ? node.minLengthMessage || `Enter at least ${node.minLength} characters`
      : node.maxLength >= 0 && value.length > node.maxLength ? node.maxLengthMessage || `Enter at most ${node.maxLength} characters`
      : node.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? node.emailMessage || 'Enter a valid email address'
      : badPattern ? 'Invalid validation pattern'
      : pattern && !pattern.test(value) ? node.patternMessage || 'Invalid format' : '';
    draft.setValidationIssue(message);
  }
  record.validate = value => { touched = true; showIssue(value); };
  record.touch = () => record.validate(input.value);
  record.resetValidation = () => {
    touched = false;
    validatedValue = undefined;
    draft.setValidationIssue('');
  };
  record.syncControl = () => {
    if (!draft.keepValue) setInput(input, valueOf(record, record.node.value));
    if (touched && !draft.composing) showIssue(input.value);
  };
  return (node, previous) => {
    label(node.label);
    const mode = node.keyboardType === 'number' ? 'decimal' : node.keyboardType === 'phone' ? 'tel' : node.keyboardType;
    attribute(input, 'inputmode', mode || null);
    attribute(input, 'aria-required', node.required ? 'true' : null);
    input.disabled = !actionable(record);
    if (!previous || previous.pattern !== node.pattern) {
      badPattern = false;
      try { pattern = node.pattern ? new RegExp(node.pattern) : null; }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; pattern = null; badPattern = true; }
    }
    if (previous && (
      previous.required !== node.required || previous.requiredMessage !== node.requiredMessage ||
      previous.minLength !== node.minLength || previous.minLengthMessage !== node.minLengthMessage ||
      previous.maxLength !== node.maxLength || previous.maxLengthMessage !== node.maxLengthMessage ||
      previous.email !== node.email || previous.emailMessage !== node.emailMessage ||
      previous.pattern !== node.pattern || previous.patternMessage !== node.patternMessage
    )) validatedValue = undefined;
    record.syncControl();
  };
}

function numberField(record) {
  const input = element('input');
  input.type = 'text';
  input.inputMode = 'numeric';
  const label = labelFor(record.el, input, 'Number');
  const row = part(record.el, 'div', 'vera-stepper');
  const minus = part(row, 'button');
  text(minus, '−');
  row.append(input);
  const plus = part(row, 'button');
  text(plus, '+');
  record.el.classList.add('vera-control');
  const readNumber = (el, node) => {
    const typed = Number.parseFloat(el.value);
    return Number.isFinite(typed) ? clamp(Math.round(typed), node.minimum, node.maximum) : undefined;
  };
  const draft = draftEditor(record, input, readNumber, node => node.numberValue);
  const current = () => draft.rejection ? readNumber(input, record.node) ?? draft.rejection.value
    : valueOf(record, record.node.numberValue);
  function step(direction) {
    draft.commit();
    const { step, minimum, maximum } = record.node;
    const before = current();
    const value = clamp(before + direction * Math.max(1, Math.round(step)), minimum, maximum);
    if (value !== before) draft.step(value);
    else pump(record.context);
    record.syncControl();
  }
  bindButton(minus, () => record, () => -1, (_, direction) => step(direction));
  bindButton(plus, () => record, () => 1, (_, direction) => step(direction));
  record.syncControl = () => {
    const value = current();
    if (!draft.keepValue) setInput(input, value);
    minus.disabled = input.disabled || value <= record.node.minimum;
    plus.disabled = input.disabled || value >= record.node.maximum;
  };
  return node => {
    label(node.label);
    attribute(minus, 'aria-label', node.label ? `Decrease ${node.label}` : 'Decrease');
    attribute(plus, 'aria-label', node.label ? `Increase ${node.label}` : 'Increase');
    input.disabled = !actionable(record);
    record.syncControl();
  };
}

function clockText(minutes) {
  const m = Math.floor(Math.max(0, finite(minutes))) % 1440;
  return `${two(Math.floor(m / 60))}:${two(m % 60)}`;
}

function dateInputValue(day) {
  const date = new Date(Math.floor(day) * DAY_MS);
  return date.getUTCFullYear() > 0 ? date.toISOString().split('T', 1)[0].replace(/^\+0*/, '') : '';
}

function timeOrDateField(record, initial) {
  const date = initial.kind === 'datefield';
  const input = element('input');
  input.type = date ? 'date' : 'time';
  const label = labelFor(record.el, input, date ? 'Date' : 'Time');
  record.el.append(input);
  record.el.classList.add('vera-control');
  const draft = draftEditor(record, input, el => {
    const n = el.valueAsNumber;
    return Number.isFinite(n) ? n / (date ? DAY_MS : 60000) : undefined;
  }, node => node.numberValue);
  record.syncControl = () => {
    if (!draft.keepValue) {
      const value = valueOf(record, record.node.numberValue);
      setInput(input, date ? dateInputValue(value) : clockText(value));
    }
  };
  return node => { label(node.label); input.disabled = !actionable(record); record.syncControl(); };
}

function checkField(record, initial) {
  const label = part(record.el, 'label', 'vera-check');
  const title = part(label, 'span', 'vera-optional');
  const input = part(label, 'input');
  input.type = 'checkbox';
  if (initial.kind === 'toggle') input.setAttribute('role', 'switch');
  record.el.classList.add('vera-control');
  let dependencies;
  // Blur may finish composition before the native click commits the change.
  bindPress(input, () => record, undefined, (_, value, press) => { dependencies = press?.dependencies; }, label);
  input.addEventListener('change', () => {
    const captured = dependencies;
    dependencies = undefined;
    interact(record, input.checked, undefined, true, undefined, captured);
  });
  record.syncControl = () => { input.checked = valueOf(record, record.node.checked); };
  return node => {
    optional(title, node.label);
    attribute(input, 'aria-label', node.label ? null : (initial.kind === 'toggle' ? 'Switch' : 'Checkbox'));
    input.disabled = !actionable(record);
    record.syncControl();
  };
}

function sliderField(record) {
  const row = part(record.el, 'div', 'vera-slider-label');
  const input = element('input');
  input.type = 'range';
  const label = labelFor(row, input, 'Slider');
  const output = part(row, 'output');
  output.htmlFor.add(input.id);
  record.el.append(input);
  record.el.classList.add('vera-control');
  let drag, dragId, lastKey;
  const keys = new Map();
  input.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || !actionable(record)) return;
    dragId = event.pointerId;
    drag = capturePress(input, record);
    POINTER_PRESSES.set(dragId, drag);
  });
  input.addEventListener('keydown', event => {
    const key = event.key;
    if (!RANGE_KEYS.has(key)) return;
    lastKey = key;
    if (drag?.released) drag = undefined;
    if (!event.repeat) keys.set(key, actionable(record) ? capturePress(input, record) : null);
    if (!currentPress(keys.get(key))) event.preventDefault();
  });
  input.addEventListener('keyup', event => keys.delete(event.key));
  input.addEventListener('blur', () => keys.clear());
  input.addEventListener('input', () => {
    // Native range inputs emit more samples while the original pointer is held.
    const activeDrag = drag && POINTER_PRESSES.get(dragId) === drag ? drag : undefined;
    if (activeDrag && !currentPress(activeDrag)) {
      record.syncControl();
      return;
    }
    const value = input.valueAsNumber;
    text(output, String(value));
    const press = activeDrag ?? keys.get(lastKey);
    interact(record, value, SLIDER, true, undefined, press?.dependencies);
  });
  record.syncControl = () => {
    setInput(input, valueOf(record, record.node.eventValue));
    text(output, input.value);
  };
  return node => {
    label(node.label);
    attribute(input, 'min', node.minimum);
    attribute(input, 'max', node.maximum);
    input.disabled = !actionable(record);
    record.syncControl();
  };
}

function selectField(record) {
  // Native select does not report activation of an already selected option.
  record.el.classList.add('vera-control');
  const label = part(record.el, 'label', 'vera-field-label vera-optional');
  const trigger = part(record.el, 'button', 'vera-select-trigger');
  const value = part(trigger, 'span');
  const list = part(record.el, 'div', 'vera-select-options');
  const id = `vera-control-${++nextId}`;
  trigger.id = label.htmlFor = id;
  label.id = `${id}-label`;
  value.id = `${id}-value`;
  list.id = `${id}-options`;
  list.hidden = true;
  list.setAttribute('role', 'listbox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-controls', list.id);
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-describedby', value.id);

  const selected = () => valueOf(record, Math.floor(record.node.eventValue));
  const close = (restoreFocus = false) => {
    if (list.hidden) return;
    list.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) trigger.focus();
  };
  const open = (fallback = 0) => {
    if (trigger.disabled) return;
    list.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    (list.children[selected()] || list.children[fallback]).focus();
  };
  bindPress(trigger, () => record, undefined, () => { if (list.hidden) open(); else close(true); });
  // Keep the popup open until click even where a button press blurs without moving focus.
  record.el.addEventListener('mousedown', event => {
    if (!list.hidden && event.button === 0 && (trigger.contains(event.target) || event.target.parentElement === list)) {
      event.preventDefault();
    }
  });
  record.el.addEventListener('focusout', event => {
    if (!record.el.contains(event.relatedTarget)) close();
  });
  record.el.addEventListener('keydown', event => {
    const { key } = event;
    if (event.repeat && (key === 'Enter' || key === ' ')) {
      event.preventDefault();
    } else if (key === 'Escape' && !list.hidden) {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.target === trigger && (key === 'ArrowDown' || key === 'ArrowUp')) {
      event.preventDefault();
      open(key === 'ArrowUp' ? list.children.length - 1 : 0);
    } else if (event.target.parentElement === list) {
      if (key === 'Tab') close(true);
      else if (['Home', 'End', 'ArrowUp', 'ArrowDown'].includes(key)) {
        event.preventDefault();
        const next = key === 'Home' ? list.firstElementChild : key === 'End' ? list.lastElementChild :
          key === 'ArrowUp' ? event.target.previousElementSibling : event.target.nextElementSibling;
        next?.focus();
      }
    }
  });
  record.syncControl = () => {
    const index = selected();
    text(value, list.children[index]?.textContent ?? 'Select an option');
    for (let i = 0; i < list.children.length; i++) attribute(list.children[i], 'aria-selected', String(i === index));
  };
  return (node, previous) => {
    optional(label, node.label);
    for (const control of [trigger, list]) {
      attribute(control, 'aria-labelledby', node.label ? label.id : null);
      attribute(control, 'aria-label', node.label ? null : 'Select an option');
    }
    if (!previous || !sameArray(previous.options, node.options)) {
      while (list.children.length > node.options.length) {
        const option = list.lastElementChild;
        if (document.activeElement === option) close(true);
        option.remove();
      }
      node.options.forEach((name, i) => {
        let option = list.children[i];
        if (!option) {
          option = part(list, 'button');
          option.setAttribute('role', 'option');
          option.tabIndex = -1;
          bindButton(option, () => list.hidden ? null : record, () => i, (current, index) => {
            close(true);
            interact(current, index, undefined, true);
            current.syncControl();
          });
        }
        text(option, name);
      });
    }
    trigger.disabled = !actionable(record) || !node.options.length;
    if (trigger.disabled) close();
    record.syncControl();
  };
}

function tabIndex(node) {
  return clamp(Math.floor(node.eventValue), 0, Math.max(0, node.children.length - 1));
}

function tabs(record) {
  const bar = part(record.el, 'div', 'vera-tabbar');
  bar.setAttribute('role', 'tablist');
  const pane = part(record.el, 'div', 'vera-tabpane');
  pane.setAttribute('role', 'tabpanel');
  const id = `vera-tabs-${++nextId}`;
  record.host = pane;
  return node => {
    while (bar.children.length > node.options.length) bar.lastElementChild.remove();
    const selected = tabIndex(node);
    pane.id = `${id}-pane-${selected}`;
    attribute(pane, 'aria-labelledby', `${id}-tab-${selected}`);
    for (let i = 0; i < node.options.length; i++) {
      let button = bar.children[i];
      if (!button) {
        button = part(bar, 'button');
        button.id = `${id}-tab-${i}`;
        button.setAttribute('role', 'tab');
        button.setAttribute('aria-controls', `${id}-pane-${i}`);
        bindButton(button, () => record, () => i);
        button.addEventListener('keydown', event => {
          const count = bar.children.length;
          let index;
          if (event.key === 'ArrowRight') index = (i + 1) % count;
          else if (event.key === 'ArrowLeft') index = (i - 1 + count) % count;
          else if (event.key === 'Home') index = 0;
          else if (event.key === 'End') index = count - 1;
          else return;
          event.preventDefault();
          bar.children[index].focus();
          interact(record, index);
        });
      }
      text(button, node.options[i]);
      attribute(button, 'aria-selected', i === selected ? 'true' : 'false');
      button.tabIndex = i === selected ? 0 : -1;
      button.disabled = !actionable(record);
    }
  };
}

// VeraIcons.ets: the native icon names and the paths in their 0..100 view box.
const icons = {
  check: 'M15 52.33 L38.33 75.67 L85 24.33', close: 'M15 15 L85 85 M85 15 L15 85',
  plus: 'M50 15 L50 85 M15 50 L85 50', minus: 'M15 50 L85 50', 'chevron-right': 'M32.5 15 L67.5 50 L32.5 85',
  navigate: 'M84 15 L16 43 L46 55 L58 85 Z',
  pin: 'M50 85 C50 85 76 59 76 41 A26 26 0 0 0 24 41 C24 59 50 85 50 85 Z M62 41 A12 12 0 0 1 38 41 A12 12 0 0 1 62 41',
  calendar: 'M17.33 26.67 H82.67 V85 H17.33 Z M17.33 45.33 H82.67 M33.67 15 V33.67 M66.33 15 V33.67',
  clock: 'M15 50 A35 35 0 1 1 85 50 A35 35 0 1 1 15 50 M50 25.94 V52.19 L67.5 63.12',
  star: 'M50 15.97 L60.69 38.33 L85 42.22 L67.5 59.72 L71.39 84.03 L50 72.36 L28.61 84.03 L32.5 59.72 L15 42.22 L39.31 38.33 Z',
  user: 'M50 47 A16 16 0 1 1 50 15 A16 16 0 1 1 50 47 M20 85 C20 67 34 57 50 57 C66 57 80 67 80 85',
  warning: 'M50 18.89 L85 81.11 H15 Z M50 44.17 V61.67 M50 71.39 V73.33',
  info: 'M15 50 A35 35 0 1 1 85 50 A35 35 0 1 1 15 50 M50 45.62 V69.69 M50 30.31 V32.5',
  trash: 'M17.33 26.67 H82.67 M38.33 26.67 V15 H61.67 V26.67 M26.67 26.67 V85 H73.33 V26.67 M41.83 43 V68.67 M58.17 43 V68.67',
  list: 'M33.06 25.16 H85 M33.06 50 H85 M33.06 74.84 H85 M15 25.16 H17.26 M15 50 H17.26 M15 74.84 H17.26',
  chart: 'M15 81.5 V48.83 M38.33 81.5 V18.5 M61.67 81.5 V58.17 M85 81.5 V32.5',
};

function iconSlot(parent, decorative = true) {
  const svg = svgElement('svg', { viewBox: '0 0 100 100', class: 'vera-icon-shape' });
  if (decorative) svg.setAttribute('aria-hidden', 'true');
  else svg.setAttribute('role', 'img');
  const path = svgElement('path', { fill: 'none', stroke: 'currentColor', 'stroke-width': 8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  svg.append(path);
  parent.append(svg);
  return name => {
    const commands = Object.hasOwn(icons, name) ? icons[name] : null;
    attribute(path, 'd', commands);
    svg.classList.toggle('vera-no-icon', !commands);
    if (!decorative) attribute(svg, 'aria-label', commands ? name : null);
    return Boolean(commands);
  };
}

function actionButton(record, initial) {
  bindButton(record.el, () => record, current => current.node.eventValue);
  const updateIcon = initial.kind === 'iconbutton' ? iconSlot(record.el) : null;
  return node => {
    if (updateIcon) {
      updateIcon(node.icon);
      attribute(record.el, 'aria-label', node.label || node.icon || 'Action');
      attribute(record.el, 'title', node.label || null);
    } else text(record.el, node.text);
    record.el.disabled = !actionable(record);
  };
}

function numberText(node) {
  if (typeof node.display === 'string') return node.display;
  // Older frames lack display. JSON null represents a non-finite result, not zero.
  const n = node.numberValue ?? NaN;
  const abs = Math.abs(n);
  let suffix = node.suffix;
  if (abs === 1) suffix = suffix.replace(/^(\s*)([a-z]{3,})$/i, (_, space, unit) => space + unit.replace(/(ss|sh|ch|x|z)es$|([^su])s$/i, '$1$2'));
  suffix = suffix.replace(/^ /, '\u00a0');
  if (!Number.isFinite(n)) return node.prefix + String(n) + suffix;
  const number = node.decimals >= 0 ? abs.toFixed(clamp(Math.floor(node.decimals), 0, 10))
    : Number.isInteger(abs) ? String(abs) : String(Number(abs.toFixed(9)));
  const dot = number.indexOf('.');
  const whole = (dot < 0 ? number : number.slice(0, dot)).padStart(clamp(Math.ceil(node.minimumDigits), 0, 256), '0');
  const fraction = dot < 0 ? '' : number.slice(dot);
  return node.prefix + (n < 0 && Number(number) !== 0 ? '-' : '') + whole + fraction + suffix;
}

function textNode(record) {
  record.el.classList.add('vera-text');
  return node => {
    if (node.kind === 'timer') return;
    const value = node.kind === 'numbertext' ? numberText(node)
      : node.kind === 'clocktext' ? (node.display ?? node.prefix + clockText(node.numberValue) + node.suffix)
      : node.text.replace(/(\d) (?=[°%])/g, '$1\u00a0');
    text(record.el, value);
  };
}

function paintTimer(record, now) {
  const { checked, numberValue } = record.node;
  const seconds = Math.max(0, Math.floor((checked ? numberValue - now : now - numberValue) / 1000));
  const hours = Math.floor(seconds / 3600);
  text(record.el, `${hours ? two(hours) + ':' : ''}${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`);
}

function titleBlock(parent, titleClass = '') {
  const title = part(parent, 'h3', `vera-optional ${titleClass}`);
  const sub = part(parent, 'p', 'vera-support vera-optional');
  return (body, detail) => { optional(title, body); optional(sub, detail); };
}

function heroOrHeader(record, initial) {
  if (initial.kind === 'hero') record.el.classList.add('vera-stack');
  const box = part(record.el, 'div', 'vera-titleblock');
  const eyebrow = part(box, 'p', 'vera-eyebrow vera-optional');
  const title = part(box, 'h2', 'vera-optional');
  const supporting = part(box, 'p', 'vera-support vera-optional');
  let icon;
  if (initial.kind === 'hero') record.host = part(record.el, 'div', 'vera-stack');
  else {
    icon = iconSlot(record.el);
    record.el.prepend(record.el.lastElementChild);
  }
  return node => {
    optional(eyebrow, node.label);
    optional(title, node.text);
    optional(supporting, node.value);
    if (icon) record.el.classList.toggle('vera-with-icon', icon(node.icon));
  };
}

function section(record) {
  const box = part(record.el, 'div', 'vera-titleblock');
  const updateTitle = titleBlock(box);
  record.host = part(record.el, 'div', 'vera-stack');
  return node => {
    updateTitle(node.text, node.label);
    box.hidden = !node.text && !node.label;
  };
}

function sectionHeader(record) {
  const title = titleBlock(part(record.el, 'div', 'vera-titleblock'));
  const count = part(record.el, 'span', 'vera-support vera-optional');
  return node => { title(node.text, node.label); optional(count, node.value); };
}

function titledGroup(record) {
  const title = part(record.el, 'h3', 'vera-optional');
  record.host = part(record.el, 'div', 'vera-children');
  return node => optional(title, node.text);
}

function callout(record, initial) {
  const snackbar = initial.kind === 'snackbar';
  const host = snackbar ? part(byId('notifications'), 'aside', 'vera-node vera-snackbar') : record.el;
  if (snackbar) {
    // Keep the reconciler's slot in the tree; show the callout outside nested scrollers.
    record.el.hidden = true;
    record.el.classList.remove('vera-snackbar');
    record.release = () => host.remove();
  }
  const icon = snackbar ? null : iconSlot(host);
  const title = snackbar ? null : titleBlock(part(host, 'div', 'vera-titleblock'));
  const message = snackbar ? part(host, 'p', 'vera-optional') : null;
  message?.setAttribute('role', 'status');
  const button = part(host, 'button', 'vera-callout-action');
  bindButton(button, () => button.hidden ? null : record, () => 0);
  return (node, previous) => {
    if (snackbar) {
      if (previous?.style !== node.style) host.dataset.style = node.style;
      optional(message, node.text);
    } else {
      title(node.text, node.label);
      icon(initial.kind === 'banner' && ['warning', 'danger'].includes(node.style) ? 'warning' : node.icon);
    }
    text(button, node.value);
    button.hidden = !node.value || !node.action;
    button.disabled = !actionable(record);
  };
}

function infoRow(record, initial) {
  const body = part(record.el, 'span', 'vera-row-body');
  let button = null;
  const icon = iconSlot(body);
  const dot = initial.kind === 'timelineitem' ? part(body, 'span', 'vera-timeline-dot') : null;
  const titles = part(body, 'span', 'vera-titleblock');
  const title = part(titles, 'strong', 'vera-optional');
  const detail = part(titles, 'span', 'vera-support vera-optional');
  const trailing = part(body, 'span', 'vera-trailing vera-optional');
  return node => {
    if (node.action && !button) {
      button = element('button', 'vera-row-action');
      bindButton(button, () => record, current => current.node.eventValue);
      record.el.append(button);
      button.append(body);
    } else if (!node.action && button?.parentNode === record.el) {
      record.el.append(body);
      button.remove();
      button = null;
    }
    if (button) button.disabled = !actionable(record);
    optional(title, node.text);
    optional(detail, node.label);
    optional(trailing, node.kind === 'numberlistitem' ? numberText(node) : node.value);
    const hasIcon = icon(node.icon);
    if (dot) dot.hidden = hasIcon;
  };
}

function statistic(record, initial) {
  const fact = initial.kind === 'kvitem';
  const icon = fact ? null : iconSlot(record.el);
  const caption = part(record.el, 'p', 'vera-caption vera-optional');
  const value = part(record.el, 'p', fact ? 'vera-stat-value vera-optional' : 'vera-stat-value vera-figure vera-optional');
  const detail = part(record.el, 'p', 'vera-support vera-optional');
  return node => {
    if (icon) icon(node.icon);
    optional(caption, node.label);
    optional(value, node.kind === 'numberstat' ? numberText(node) : node.text);
    optional(detail, node.value);
    if (node.kind === 'tile') record.el.style.setProperty('--span', String(node.columns >= 2 ? 2 : 1));
  };
}

function badge(record) {
  const icon = iconSlot(record.el);
  const label = part(record.el, 'span', 'vera-optional');
  return node => { icon(node.icon); optional(label, node.text); };
}

function tableCells(row, list, tag) {
  while (row.children.length > list.length) row.lastElementChild.remove();
  for (let i = 0; i < list.length; i++) {
    const cell = row.children[i] || part(row, tag);
    if (tag === 'th') attribute(cell, 'scope', 'col');
    text(cell, list[i]);
  }
}

function table(record) {
  const table = part(record.el, 'table');
  const head = part(table, 'thead');
  const row = part(head, 'tr');
  record.host = part(table, 'tbody');
  return (node, previous) => {
    if (!previous || !sameArray(node.options, previous.options)) tableCells(row, node.options, 'th');
    head.hidden = !node.options.length;
  };
}

function progress(record, initial) {
  const ring = initial.kind === 'progressring';
  record.el.classList.add('vera-control');
  const label = element('span', 'vera-field-label vera-optional');
  const track = element(ring ? 'div' : 'progress', ring ? 'vera-ring' : '');
  const figure = ring ? part(track, 'span') : null;
  if (ring) {
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-valuemin', '0');
    record.el.append(track, label);
  } else record.el.append(label, track);
  return node => {
    const max = node.maximum > 0 ? node.maximum : 100;
    const value = clamp(node.eventValue, 0, max);
    optional(label, node.label);
    attribute(track, 'aria-label', node.label || 'Progress');
    if (ring) {
      const caption = node.text || `${Math.round(100 * node.eventValue / max)}%`;
      track.style.setProperty('--fraction', String(value / max));
      attribute(track, 'aria-valuemax', max);
      attribute(track, 'aria-valuenow', value);
      attribute(track, 'aria-valuetext', caption);
      text(figure, caption);
    } else {
      attribute(track, 'max', max);
      attribute(track, 'value', value);
    }
  };
}

function columns(record, initial) {
  if (initial.kind === 'adaptivecolumns') return node => {
    record.el.style.setProperty('--column-min', `${node.minimum > 0 ? Math.max(160, node.minimum) : 240}px`);
  };
  // Grid's explicit tracks can scroll, but must not exceed the player's view node budget.
  const grid = initial.kind === 'grid';
  const max = grid ? 550 : 32;
  const tracks = grid ? (record.host = part(record.el, 'div', 'vera-grid-tracks')) : record.el;
  return node => {
    const count = clamp(Math.floor(finite(node.columns, 1)), 1, max);
    tracks.style.setProperty('--columns', String(count));
  };
}

function imageNode(record) {
  const image = part(record.el, 'img');
  const note = part(record.el, 'p', 'vera-image-note');
  image.addEventListener('error', () => { image.hidden = true; note.hidden = false; });
  return (node, previous) => {
    const sourceChanged = !previous || previous.source !== node.source;
    if (!sourceChanged && previous.alt === node.alt) return;
    image.alt = node.alt;
    // A program cannot perform requests by supplying an image URL (even to another local API).
    const embedded = /^data:image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|svg\+xml)(?:;[^,]*)?,/i.test(node.source);
    text(note, (node.alt ? `${node.alt} — ` : '') + (embedded ? 'This image could not be displayed.' : 'External images are not loaded by the player.'));
    if (sourceChanged) {
      note.hidden = embedded;
      image.hidden = !embedded;
      attribute(image, 'src', embedded ? node.source : null);
    }
  };
}

function surfaceOps(node) {
  const ops = decodeGfxOps(node.drawing);
  if (!node.drawingNonFinite) return ops;
  // Restore exceptional numbers on the same preorder traversal used by drawView.
  const numbers = JSON.parse(node.drawingNonFinite);
  let index = 0, next = 0;
  function restore(list) {
    for (const op of list) {
      while (numbers[next]?.[0] === index) {
        const [, key, value] = numbers[next++];
        if (typeof key === 'number') op.points[key] = Number(value);
        else op[key] = Number(value);
      }
      index++;
      restore(op.children);
    }
  }
  restore(ops);
  return ops;
}

function surface(record) {
  const picture = part(record.el, 'canvas');
  picture.setAttribute('role', 'img');
  picture.setAttribute('aria-label', 'Drawing surface');
  const ctx = picture.getContext('2d');
  // ArkUI canvas uses vp in font declarations. Browser canvas uses CSS pixels.
  const font = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, 'font');
  Object.defineProperty(ctx, 'font', { set(value) { font.set.call(this, value.replace('vp ', 'px ')); } });
  let ops = [], drifting = false, animation = 0;
  let fillsWindow = false, needsLayout = false, width = 0, height = 0;
  const parts = [];
  const poses = [];
  function layoutTop(el) {
    // Layout offsets ignore scrolling and Transform, neither of which changes the allotted height.
    let top = 0;
    for (; el; el = el.offsetParent) top += el.offsetTop + (el.offsetParent?.clientTop ?? 0);
    return top;
  }
  function resize() {
    if (fillsWindow) {
      const top = layoutTop(record.el);
      // Leave room for the rest of the program below the surface, including its bottom inset.
      const below = Math.max(0, layoutTop(program) + program.offsetHeight - top - record.el.offsetHeight);
      const blockSize = `${Math.max(160, layoutTop(viewport) + viewport.clientHeight - top - below)}px`;
      if (picture.style.getPropertyValue('--surface-height') !== blockSize) picture.style.setProperty('--surface-height', blockSize);
    }
    const box = getComputedStyle(picture);
    width = parseFloat(box.width);
    height = parseFloat(box.height);
    if (!(width > 0 && height > 0)) return;
    const density = Math.min(devicePixelRatio, 960 / Math.max(width, height));
    const pixelsWide = Math.max(1, Math.round(width * density));
    const pixelsHigh = Math.max(1, Math.round(height * density));
    if (picture.width !== pixelsWide) picture.width = pixelsWide;
    if (picture.height !== pixelsHigh) picture.height = pixelsHigh;
    ctx.setTransform(pixelsWide / width, 0, 0, pixelsHigh / height, 0, 0);
  }
  function repaint(layout = false) {
    needsLayout ||= layout;
    if (!animation) animation = requestAnimationFrame(draw);
  }
  const observer = new ResizeObserver(() => repaint(true));
  observer.observe(picture);
  function draw(now) {
    animation = 0;
    if (needsLayout) {
      needsLayout = false;
      resize();
    }
    if (!(width > 0 && height > 0)) return;
    const node = record.node;
    const animate = !reducedMotion.matches;
    let playing = drifting && animate;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const progress = animate && part.duration ? (now - part.start) / part.duration : 1;
      if (progress < 1) playing = true;
      poses[i] = motionPose(part.preset, progress);
    }
    // Like VeraPreview, fill and cover stretch the box, not the fitted drawing inside it.
    paintGfx(ctx, ops, record.context.theme, width, height, node.minimum, node.maximum,
      1, node.style === 'clear', false, poses, animate ? now : -1);
    if (playing) repaint();
  }
  const pointers = new Map();
  const release = id => { if (picture.hasPointerCapture(id)) picture.releasePointerCapture(id); };
  function cancelPointers() {
    record.context.gestures.delete(cancelPointers);
    for (const id of pointers.keys()) {
      pointers.delete(id);
      release(id);
    }
  }
  record.release = () => {
    observer.disconnect();
    cancelAnimationFrame(animation);
    cancelPointers();
  };
  function point(event) {
    const box = getComputedStyle(picture);
    const w = parseFloat(box.width), h = parseFloat(box.height);
    if (!(w > 0 && h > 0)) return;
    const { minimum, maximum } = record.node;
    // Capture keeps the canvas as target outside its bounds, with offsets in its local axes.
    const [x, y] = gfxToSurface(gfxFit(w, h, minimum, maximum), event.offsetX, event.offsetY);
    return { x, y };
  }
  picture.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    // Touch plays a decorative picture too, without capturing the pointer or calling the VM.
    if (parts.length) {
      const now = performance.now();
      for (const part of parts) part.start = now;
      repaint();
    }
    if (!actionable(record)) return;
    const xy = point(event);
    if (!xy) return;
    const id = event.pointerId;
    picture.setPointerCapture(id);
    pointers.set(id, xy);
    record.context.gestures.add(cancelPointers);
    interact(record, { phase: 'down', id, ...xy });
  });
  picture.addEventListener('pointermove', event => {
    const id = event.pointerId;
    if (!pointers.has(id)) return;
    const xy = point(event);
    if (!xy) return;
    pointers.set(id, xy);
    interact(record, { phase: 'move', id, ...xy }, id);
  });
  function end(event, phase) {
    const id = event.pointerId;
    const last = pointers.get(id);
    if (!last) return;
    pointers.delete(id);
    if (!pointers.size) record.context.gestures.delete(cancelPointers);
    const xy = phase === 'up' ? point(event) || last : last;
    interact(record, { phase, id, ...xy });
    release(id);
  }
  picture.addEventListener('pointerup', event => end(event, 'up'));
  picture.addEventListener('pointercancel', event => end(event, 'cancel'));
  picture.addEventListener('lostpointercapture', event => end(event, 'cancel'));
  return (node, previous) => {
    const rebound = previous && previous.webKey !== node.webKey;
    if (rebound) {
      cancelPointers();
      parts.length = poses.length = 0;
    }
    const resized = !previous || previous.minimum !== node.minimum || previous.maximum !== node.maximum;
    if (resized) picture.style.aspectRatio = `${node.minimum} / ${node.maximum}`;
    const fill = node.style === 'fill' || node.style === 'cover';
    const changedFit = fill !== fillsWindow;
    if (changedFit) {
      fillsWindow = fill;
      if (fill) {
        observer.observe(viewport);
        observer.observe(program);
      } else {
        observer.unobserve(viewport);
        observer.unobserve(program);
        picture.style.removeProperty('--surface-height');
      }
    }
    const now = performance.now();
    if (!previous || previous.drawing !== node.drawing || previous.drawingNonFinite !== node.drawingNonFinite || rebound) {
      ops = surfaceOps(node);
      drifting = false;
      let i = 0;
      for (const op of ops) {
        if (op.kind === 'drift') drifting = true;
        if (op.kind !== 'moving') continue;
        const old = parts[i];
        // A NaN trigger is stable across redraws; a touch can still play the part.
        if (!old || old.preset !== op.fx || !Object.is(old.trigger, op.sweep)) {
          parts[i] = { preset: op.fx, trigger: op.sweep, duration: motionDuration(op.fx), start: old ? now : -Infinity };
        }
        i++;
      }
      parts.length = poses.length = i;
      record.el.toggleAttribute('data-moving', i > 0);
    }
    repaint(fill || changedFit || resized);
    record.el.toggleAttribute('data-interactive', actionable(record));
  };
}

function vectorPath(record) {
  const image = svgElement('svg', { viewBox: '0 0 100 100', class: 'vera-vector' });
  const path = svgElement('path');
  image.append(path);
  record.el.append(image);
  bindButton(path, () => record, current => current.node.eventValue);
  return node => {
    attribute(path, 'd', node.commands);
    const enabled = actionable(record);
    attribute(path, 'role', enabled ? 'button' : null);
    attribute(path, 'aria-label', enabled ? 'Drawing action' : null);
    attribute(path, 'tabindex', enabled ? '0' : null);
    image.toggleAttribute('data-spins', node.spinPeriodMs > 0);
    if (node.spinPeriodMs > 0) image.style.setProperty('--spin-time', `${node.spinPeriodMs}ms`);
  };
}

function layers(record) {
  return node => {
    record.el.style.inlineSize = node.minimum > 0 ? `${node.minimum}px` : '';
    record.el.style.aspectRatio = node.minimum > 0 && node.maximum > 0 ? `${node.minimum} / ${node.maximum}` : '';
  };
}

function transform(record) {
  return (node, previous) => {
    if (!previous || previous.numberValue !== node.numberValue) record.el.style.transitionDuration = `${Math.max(0, node.numberValue)}ms`;
    if (!previous || !sameArray(node.series, previous.series)) {
      const { series: p } = node;
      record.el.style.transform = `perspective(${TRANSFORM_DISTANCE}px) translate3d(${finite(p[3])}px, ${finite(p[4])}px, ${finite(p[5])}px) rotateZ(${finite(p[2])}deg) rotateY(${finite(p[1])}deg) rotateX(${finite(p[0])}deg) scale(${finite(p[6], 1)})`;
      record.el.style.opacity = String(clamp(finite(p[7], 1), 0, 1));
    }
    if (!previous || previous.minimum !== node.minimum) {
      record.el.style.inlineSize = node.minimum > 0 ? `${node.minimum}px` : '';
      record.el.style.aspectRatio = node.minimum > 0 ? '1' : '';
    }
  };
}

// Individual motion presets animate the existing subtree only when the program bumps its trigger.
const motionPresets = {
  pop: [350, 'none', 'scale(1.3)', 'none'], pulse: [490, 'none', 'scale(1.2)', 'none', 'scale(1.12)', 'none'],
  jelly: [550, 'none', 'scale(1.28,.78)', 'scale(.84,1.18)', 'scale(1.1,.92)', 'none'],
  press: [350, 'none', 'scale(.86)', 'scale(1.06)', 'none'],
  flash: [360, { opacity: 1 }, { opacity: .2 }, { opacity: 1 }, { opacity: .35 }, { opacity: 1 }],
  breathe: [1000, 'none', 'scale(1.07)', 'none'],
  shake: [340, 'none', 'translateX(12px)', 'translateX(-10px)', 'translateX(7px)', 'translateX(-4px)', 'none'],
  nod: [360, 'none', 'translateY(7px)', 'translateY(-5px)', 'translateY(4px)', 'none'],
  wobble: [370, 'none', 'rotate(12deg)', 'rotate(-9deg)', 'rotate(6deg)', 'rotate(-3deg)', 'none'],
  swing: [1020, 'none', 'rotate(-32deg)', 'rotate(26deg)', 'rotate(-15deg)', 'rotate(8deg)', 'none'],
  recoil: [390, 'none', 'translateY(5px) scale(.94) rotate(-3deg)', 'scale(1.12) rotate(2deg)', 'none'],
  bounce: [710, 'translateY(-44px)', 'none', 'translateY(-14px)', 'none', 'translateY(-4px)', 'none'],
  hop: [560, 'none', 'translateY(-28px)', 'none', 'scale(1.12,.9)', 'none'],
  jump: [760, 'none', 'scale(1.14,.86)', 'translateY(-46px)', 'none', 'scale(1.18,.8)', 'none'],
  fall: [500, { transform: 'translateY(-70px)', opacity: 0 }, { transform: 'none', opacity: 1 }, 'scale(1.14,.86)', 'none'],
  spin: [1100, 'rotate(0deg)', 'rotate(720deg)'], turn: [500, 'rotate(0deg)', 'rotate(360deg)'],
  tumble: [840, 'rotate(0deg)', 'translateY(-26px) rotate(360deg)', 'rotate(720deg)'],
  flip: [320, 'scaleX(.02)', 'scaleX(1)'], fade: [400, { opacity: 0 }, { opacity: 1 }],
  rise: [420, { transform: 'translateY(28px) scale(.96)', opacity: 0 }, { transform: 'none', opacity: 1 }],
  zoom: [420, { transform: 'scale(.2)', opacity: 0 }, { transform: 'scale(1.14)', opacity: 1 }, 'none'],
  slide: [380, 'translateX(64px)', 'none'], float: [1200, 'none', 'translateY(-9px)', 'translateY(3px)', 'none'],
  drift: [1350, 'none', 'translateX(10px)', 'translateX(-8px)', 'none'],
  launch: [870, 'none', { transform: 'translateY(-120px)', opacity: 0 }, { transform: 'translateY(80px)', opacity: 0 }, { transform: 'none', opacity: 1 }],
  roll: [800, 'none', 'translateX(46px) rotate(260deg)', 'none'],
};

function motion(record) {
  return (node, previous) => {
    if (!previous || previous.numberValue === node.numberValue) return;
    record.animation?.cancel();
    if (reducedMotion.matches || !Object.hasOwn(motionPresets, node.style)) return;
    const [duration, ...frames] = motionPresets[node.style];
    record.el.style.transformOrigin = node.style === 'swing' ? 'center top' : node.style === 'wobble' ? 'center bottom' : '';
    record.animation = record.el.animate(frames.map(frame => typeof frame === 'string' ? { transform: frame } : frame), { duration, easing: 'ease-in-out' });
  };
}

function chartPath(values, length, y, center, barWidth) {
  const cell = 320 / Math.max(1, length);
  const digits = n => n.toFixed(2);
  if (!barWidth) {
    if (values.length === 1) return `M${digits(cell * center)} ${digits(y(values[0]))}h.01`;
    return values.map((value, i) => `${i ? 'L' : 'M'}${digits(cell * (i + center))} ${digits(y(value))}`).join('');
  }
  const width = digits(cell * barWidth);
  const base = digits(y(0));
  return values.map((value, i) => {
    const x = digits(cell * (i + center - barWidth / 2));
    return `M${x} ${base}V${digits(y(value))}h${width}V${base}Z`;
  }).join('');
}

function sparkline(record) {
  const label = part(record.el, 'figcaption', 'vera-field-label vera-optional');
  const ticks = part(record.el, 'div', 'vera-chart-ticks');
  const plot = part(record.el, 'div', 'vera-chart-plot');
  const chart = svgElement('svg', { class: 'vera-chart', viewBox: '0 0 320 120', preserveAspectRatio: 'none', role: 'img' });
  const grid = svgElement('path', { class: 'vera-chart-grid', d: 'M0 12H320 M0 44H320 M0 76H320 M0 108H320' });
  const first = svgElement('path');
  const second = svgElement('path', { class: 'vera-node' });
  chart.append(grid, first, second);
  plot.append(chart);
  const values = part(plot, 'div', 'vera-chart-values');
  const axis = part(record.el, 'div', 'vera-chart-axis');
  const legend = part(record.el, 'div', 'vera-chart-keys');
  const key1 = part(legend, 'span', 'vera-chart-key');
  const key2 = part(legend, 'span', 'vera-node vera-chart-key');
  return (node, previous) => {
    optional(label, node.label);
    attribute(chart, 'aria-label', node.label || 'Trend chart');
    const length = Math.max(node.series.length, node.series2.length);
    const bars = node.bars;
    const modeChanged = !previous || bars !== previous.bars;
    if (modeChanged || length !== Math.max(previous.series.length, previous.series2.length) ||
      !sameArray(node.categories, previous.categories)) {
      const slots = node.categories.length ? length : 0;
      const step = bars ? 1 : Math.max(1, Math.ceil((slots - 1) / 5));
      while (axis.children.length > slots) axis.lastElementChild.remove();
      for (let i = 0; i < slots; i++) {
        text(axis.children[i] || part(axis, 'span'), i % step === 0 ? (node.categories[i] ?? '') : '');
      }
      axis.hidden = !slots;
    }
    legend.hidden = !node.series2.length;
    text(key1, node.seriesLabel || 'Series 1');
    text(key2, node.series2Label || 'Series 2');
    attribute(key2, 'data-style', node.series2Style || 'muted');
    attribute(second, 'data-style', node.series2Style || 'muted');
    if (modeChanged) {
      chart.toggleAttribute('data-bars', bars);
      ticks.hidden = bars;
      values.hidden = !bars;
    }
    const scaleChanged = modeChanged || node.maximum !== previous.maximum || (!bars && node.minimum !== previous.minimum);
    if (!scaleChanged && sameArray(node.series, previous.series) && sameArray(node.series2, previous.series2)) return;

    const min = bars ? 0 : finite(node.minimum);
    const maximum = finite(node.maximum);
    const max = maximum > min ? maximum : min + 1;
    // Halve the inputs only when subtracting the endpoints would overflow.
    const scale = Number.isFinite(max - min) ? 1 : 2;
    const floor = min / scale;
    const range = max / scale - floor;
    // Lines leave 10% at each end for the grid labels; bars leave 20% above their values.
    const bottom = bars ? 120 : 108;
    const y = value => bottom - 96 * clamp((finite(value) / scale - floor) / (range || 1), 0, 1);
    const grouped = bars && node.series2.length > 0;
    const firstCenter = grouped ? .32 : .5;
    const secondCenter = grouped ? .68 : .5;
    const barWidth = bars ? (grouped ? .32 : .65) : 0;
    attribute(first, 'd', chartPath(node.series, length, y, firstCenter, barWidth));
    attribute(second, 'd', chartPath(node.series2, length, y, secondCenter, barWidth));

    if (!bars && scaleChanged) {
      const step = Math.max(Number.MIN_VALUE, range / 3 * scale);
      // Round one decimal place finer than the tick step, regardless of magnitude.
      const place = Math.floor(Math.log10(step)) - 1;
      const zero = 10 ** place / 2;
      for (let i = 0; i < 4; i++) {
        const tick = i === 0 ? max : i === 3 ? min : (floor + range * ((3 - i) / 3)) * scale;
        const magnitude = Math.abs(tick);
        const digits = clamp(1 + Math.floor(Math.log10(magnitude)) - place, 1, 17);
        const rounded = i !== 0 && i !== 3 && magnitude <= zero ? 0 : finite(Number(tick.toPrecision(digits)), tick);
        text(ticks.children[i] || part(ticks, 'span'), Math.abs(rounded) >= 1e12 ? rounded.toExponential() : String(rounded));
      }
    }
    if (bars) {
      const count = node.series.length + node.series2.length;
      while (values.children.length > count) values.lastElementChild.remove();
      const width = `${(grouped ? 36 : 100) / length}%`;
      const barValues = (series, center, start) => series.forEach((value, i) => {
        const el = values.children[start + i] || part(values, 'span', 'vera-chart-value');
        const raw = String(value ?? NaN);
        text(el, raw);
        attribute(el, 'title', raw);
        el.style.left = `${100 * (i + center) / length}%`;
        el.style.top = `${100 * y(value) / 120}%`;
        el.style.inlineSize = width;
      });
      barValues(node.series, firstCenter, 0);
      barValues(node.series2, secondCenter, node.series.length);
    }
  };
}

const STACKS = new Set(['apptheme', 'screen', 'column', 'scroll', 'card', 'section', 'listgroup', 'timeline', 'motion']);
const GROUPS = new Set([...STACKS, 'row', 'actionbar', 'grid', 'canvas', 'adaptivecolumns', 'metricgroup', 'tilegrid', 'kvgroup', 'layers', 'transform']);
const TAGS = {
  button: 'button', cell: 'button', iconbutton: 'button', divider: 'hr', tablerow: 'tr', sparkline: 'figure',
  header: 'header', section: 'section', banner: 'aside', snackbar: 'aside', text: 'p', numbertext: 'p', clocktext: 'p', timer: 'p',
};
const BUILD = {
  hero: heroOrHeader, header: heroOrHeader, section, sectionheader: sectionHeader,
  listgroup: titledGroup, timeline: titledGroup, banner: callout, emptystate: callout, snackbar: callout,
  listitem: infoRow, numberlistitem: infoRow, timelineitem: infoRow,
  stat: statistic, numberstat: statistic, tile: statistic, kvitem: statistic,
  text: textNode, numbertext: textNode, clocktext: textNode, timer: textNode,
  field: textField, numberfield: numberField, timefield: timeOrDateField, datefield: timeOrDateField,
  checkbox: checkField, toggle: checkField, slider: sliderField, select: selectField, tabs,
  button: actionButton, cell: actionButton, iconbutton: actionButton, badge, icon: record => {
    const icon = iconSlot(record.el, false);
    return node => icon(node.icon);
  },
  table, tablerow: record => (node, previous) => {
    if (!previous || !sameArray(node.options, previous.options)) tableCells(record.el, node.options, 'td');
  },
  progress, progressring: progress, grid: columns, adaptivecolumns: columns, metricgroup: columns, kvgroup: columns,
  surface, image: imageNode, path: vectorPath, layers, transform, motion, sparkline,
  spacer: record => node => {
    // Grid auto-placement needs a slot even when When produced no content.
    record.el.hidden = node.style === 'none' && record.parent?.node.kind !== 'grid';
  },
  skeleton: record => node => {
    record.el.setAttribute('aria-hidden', 'true');
    record.el.style.inlineSize = `${node.minimum > 0 ? node.minimum : 120}px`;
    record.el.style.blockSize = `${node.maximum > 0 ? node.maximum : 16}px`;
    record.el.toggleAttribute('data-rounded', node.checked);
  },
  spinner: record => {
    part(record.el, 'span', 'vera-spinner-mark').setAttribute('aria-hidden', 'true');
    const label = part(record.el, 'span', 'vera-support vera-optional');
    record.el.setAttribute('role', 'status');
    return node => { optional(label, node.label); attribute(record.el, 'aria-label', node.label ? null : 'Loading'); };
  },
};

const STATIC = new Set(['divider', 'ticker', 'backhandler']);

function createRecord(node, key, context, parent) {
  const kind = node.kind;
  const supported = Object.hasOwn(BUILD, kind) || GROUPS.has(kind) || STATIC.has(kind);
  const el = element(Object.hasOwn(TAGS, kind) ? TAGS[kind] : 'div', `vera-node vera-${supported ? kind : 'unsupported'}`);
  const record = { key, el, context, parent, live: true, node: null, pending: null };
  if (STACKS.has(kind)) el.classList.add('vera-stack');
  if (GROUPS.has(kind)) record.host = el;
  if (kind === 'ticker' || kind === 'backhandler') el.hidden = true;
  if (!supported || kind === 'camera' || kind === 'world') {
    el.classList.add('vera-unsupported');
    const component = kind === 'camera' ? 'Camera' : kind === 'world' ? 'World (3D)' : `Component ${kind}`;
    text(el, `${component} is not supported in the browser player.`);
  }
  if (Object.hasOwn(BUILD, kind)) record.update = BUILD[kind](record, node);
  if (record.host) record.children = [];
  return record;
}

byId('examples').addEventListener('click', event => {
  const button = event.target.closest('button[data-example]');
  if (button) changeProgram(() => ({ example: button.dataset.example }), button.textContent);
});
filePicker.addEventListener('change', () => {
  const file = filePicker.files[0];
  filePicker.value = '';
  if (!file) return;
  if (!file.name.toLowerCase().endsWith('.vera')) { say('Choose a .vera file.', true); return; }
  if (file.size > 256 * 1024) { say('Program source exceeds 256 KiB', true); return; }
  changeProgram(async () => ({ source: await file.text() }), file.name);
});
reset.addEventListener('click', () => {
  if (!lastLaunch) return;
  const { request, name } = lastLaunch;
  changeProgram(() => request, name);
});
stop.addEventListener('click', () => changeProgram(null));
bindButton(back, () => active?.back, () => 0);
document.addEventListener('visibilitychange', () => { if (active) pump(active); });
window.addEventListener('online', () => {
  if (!active?.recovery) return;
  active.recovery.retryAt = 0;
  pump(active);
});
window.addEventListener('pagehide', () => {
  const wasLoading = loading;
  revision++;
  loading = false;
  const previous = retire();
  if (previous) void post('close', { session: previous.id }, previous.token, true).catch(() => {});
  if (previous || wasLoading) say('Stopped');
  playbackControls();
});

const query = new URLSearchParams(location.search);
const returnRun = query.get('returnRun');
if (returnRun) document.querySelector('.runner-back-link').href = '/?' + new URLSearchParams({ run: returnRun });
if (query.has('run') || query.has('path')) {
  const run = query.get('run');
  const path = query.get('path');
  if (run && (path === 'cloud' || path === 'local')) {
    document.querySelector('.runner-back-link').href = '/?' + new URLSearchParams({ run });
    changeProgram(() => ({ run, path }), `${path === 'cloud' ? 'Cloud' : 'Local'} result`);
  } else say('A saved program needs a run ID and a cloud or local path.', true);
}
