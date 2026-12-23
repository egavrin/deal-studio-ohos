'use strict'

// Real Chromium input, the local HTTP server and the real VM. No model or phone.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const {chromium} = require('playwright-core')
const {createPlayground} = require('./server')

const program = `import * as ui from "std/ui"
import * as gfx from "std/gfx"
import * as time from "std/time"
import * as strings from "std/strings"
@jsonable class AppState { note: string; picked: number; lifts: number; trace: string; contact: number; }
function init(): AppState { return {note: "", picked: 17, lifts: 0, trace: "Idle", contact: -1}; }
function edit(state: AppState, note: string): AppState {
  state.note = note;
  if (note === "bad") { state.picked = time.atLocalTime(0, 1440); }
  return state;
}
function pick(state: AppState, v: number): AppState { state.picked = v; return state; }
function touch(state: AppState, p: gfx.Pointer): AppState {
  if (p.phase === "down" && state.note === "trap") { state.picked = time.atLocalTime(0, 1440); }
  if (p.phase === "up") { state.lifts = state.lifts + 1; }
  if (state.note === "drag") {
    if (p.phase === "down" && p.x > 70 && p.x < 80 && p.y > 20 && p.y < 28) { state.trace = "Rotated down"; }
    if (p.phase === "move" && p.x > 100 && p.y < 0) { state.trace = "Outside move"; }
    if (p.phase === "up" && p.x > 100 && p.y < 0) { state.trace = "Outside up"; }
  }
  if (state.note === "multi") {
    if (p.phase === "down") {
      if (state.contact >= 0) { state.picked = time.atLocalTime(0, 1440); }
      state.contact = p.id;
      state.trace = "Touch began";
    }
    if (p.phase === "cancel" && p.id === state.contact) {
      state.contact = -1;
      state.trace = "Touch cancelled";
    }
  }
  return state;
}
function draw(state: AppState): gfx.Shape[] {
  return [gfx.moving("swing", 0, 50, 2, [gfx.circle(50, 24, 5, "#ff3300")])];
}
function pressed(state: AppState): gfx.Shape[] { return [gfx.circle(50, 16, 8, "#33ff00")]; }
function view(state: AppState): ui.View {
  let options: string[] = ["Red", "Green"];
  if (state.picked > 17) { options = ["Short", "Long"]; }
  let angle: number = 0;
  let drawing: string = "draw";
  if (state.note === "drag") { angle = 180; }
  if (state.trace === "Rotated down" || state.trace === "Outside move") { drawing = "pressed"; }
  return ui.Column("default", [
    ui.Text("body", state.note + ":" + ui.numberToString(state.picked) + ":" + ui.numberToString(state.lifts)),
    ui.TextField("default", "Note " + ui.numberToString(strings.length(state.note)), state.note, "edit"),
    ui.Button("primary", "Save", "pick", 0, state.note !== ""),
    ui.Slider("default", "Picked " + ui.numberToString(state.picked), state.picked, 0, 36, "pick"),
    ui.Select("default", "Options", options, 0, "pick"),
    ui.Transform("default", [0, 0, angle], 0, 0, [ui.Surface("clear", 100, 32, drawing, "", "touch")]),
    ui.Layers("default", 100, 32, [ui.Surface("clear", 100, 32, "draw", "", "")]),
    ui.Text("body", state.trace)
  ]);
}`

const formProgram = `import * as ui from "std/ui"
@jsonable class AppState { note: string; result: string; ticks: number; mode: number; stage: number; amount: number; marked: boolean; }
function init(): AppState { return {note: "", result: "Unsaved", ticks: 0, mode: 0, stage: 0, amount: 5, marked: false}; }
function edit(state: AppState, note: string): AppState {
  state.note = note;
  if (note === "replace entry") { state.note = "Default entry"; state.result = "Entry replaced"; }
  return state;
}
function setAmount(state: AppState, v: number): AppState { state.amount = v; return state; }
function save(state: AppState, v: number): AppState {
  state.result = "Saved: " + state.note;
  if (state.note === "") { state.result = "Saved empty"; }
  state.note = "";
  return state;
}
function arm(state: AppState, mode: number): AppState { state.mode = mode; return state; }
function check(state: AppState, v: number): AppState { state.result = "Checked: " + state.result; return state; }
function tick(state: AppState, ms: number): AppState {
  state.ticks = state.ticks + 1;
  if (state.mode < 3) { state.stage = state.mode; state.mode = 0; }
  return state;
}
function before(state: AppState, v: number): AppState { state.result = "Old action"; return state; }
function after(state: AppState, v: number): AppState {
  state.result = "New action";
  if (state.stage === 2) { state.result = "New back"; }
  return state;
}
function markBefore(state: AppState, value: boolean): AppState {
  state.marked = value;
  state.result = "Old mark: " + state.note;
  return state;
}
function markAfter(state: AppState, value: boolean): AppState {
  state.marked = value;
  state.result = "New mark: " + state.note;
  return state;
}
function view(state: AppState): ui.View {
  let action: string = "before";
  let mark: string = "markBefore";
  let back: string = "before";
  let screen: string = "original";
  let interval: number = 100;
  if (state.mode === 4) { interval = 1000; }
  if (state.stage === 1) { action = "after"; mark = "markAfter"; }
  if (state.stage === 2) { screen = "second"; back = "after"; }
  return ui.Screen(screen, [
    ui.BackHandler(back),
    ui.Text("body", state.result),
    ui.Text("body", "Tick " + ui.numberToString(state.ticks)),
    ui.Section("content", "", "", [
      ui.TextField("default", "Entry", state.note, "edit", "", true, "Entry required"),
      ui.Button("primary", "Save", "save", 0, true)
    ]),
    ui.Section("content", "", "", [
      ui.Row("compact", [
        ui.Button("secondary", "Action", action, 0, true),
        ui.Button("secondary", "Swap action", "arm", 1, true),
        ui.Button("secondary", "Swap screen", "arm", 2, true),
        ui.Button("secondary", "Start timer", "arm", 3, true),
        ui.Button("secondary", "Check", "check", 4, true),
        ui.Button("secondary", "Slow timer", "arm", 4, true)
      ]),
      ui.Ticker("default", "clock", interval, state.mode > 0, "tick")
    ]),
    ui.Text("body", "Amount: " + ui.numberToString(state.amount)),
    ui.NumberField("default", "Amount", state.amount, 0, 10, "setAmount"),
    ui.Checkbox("default", "Mark", state.marked, mark)
  ]);
}`

const formScopesProgram = `import * as ui from "std/ui"
@jsonable class AppState {
  note: string; left: string; right: string; mixed: string; amount: number; result: string;
  units: number; express: boolean; shipping: number;
}
function init(): AppState {
  return {note: "previous entry", left: "previous left", right: "", mixed: "previous mixed", amount: 5, result: "Unsaved",
    units: 5, express: false, shipping: 0};
}
function edit(state: AppState, value: string): AppState { state.note = value; return state; }
function editLeft(state: AppState, value: string): AppState { state.left = value; return state; }
function editRight(state: AppState, value: string): AppState { state.right = value; return state; }
function editMixed(state: AppState, value: string): AppState { state.mixed = value; return state; }
function setAmount(state: AppState, value: number): AppState { state.amount = value; return state; }
function save(state: AppState, v: number): AppState { state.result = "Saved: " + state.note; return state; }
function saveLeft(state: AppState, v: number): AppState { state.result = "Saved left: " + state.left; return state; }
function saveRight(state: AppState, v: number): AppState { state.result = "Saved right: " + state.right; return state; }
function setUnits(state: AppState, v: number): AppState { state.units = v; return state; }
function setExpress(state: AppState, v: boolean): AppState { state.express = v; return state; }
function setShipping(state: AppState, v: number): AppState { state.shipping = v; return state; }
function saveMixed(state: AppState, v: number): AppState {
  state.result = "Saved mixed: " + state.mixed + " x" + ui.numberToString(state.units);
  if (state.express) { state.result = state.result + " express"; }
  if (state.shipping === 1) { state.result = state.result + " by air"; }
  return state;
}
function check(state: AppState, v: number): AppState { state.result = "Checked: " + state.result; return state; }
function view(state: AppState): ui.View {
  let shippingLabel: string = "Shipping";
  if (state.shipping === 1) { shippingLabel = "Shipping by air"; }
  return ui.Screen("form scopes", [
    ui.Text("body", state.result),
    ui.Column("default", [
      ui.Card("surface", [ui.TextField("default", "Entry", state.note, "edit")]),
      ui.Button("primary", "Save", "save", 0, true)
    ]),
    ui.Section("content", "", "", [
      ui.Row("compact", [ui.TextField("default", "Left", state.left, "editLeft"),
        ui.Button("primary", "Save left", "saveLeft", 1, true)]),
      ui.Row("compact", [ui.TextField("default", "Right", state.right, "editRight"),
        ui.Button("primary", "Save right", "saveRight", 2, true)])
    ]),
    ui.Section("content", "", "", [
      ui.TextField("default", "Mixed", state.mixed, "editMixed"),
      ui.Slider("default", "Units", state.units, 1, 10, "setUnits"),
      ui.Checkbox("default", "Express", state.express, "setExpress"),
      ui.Select("default", shippingLabel, ["Road", "Air"], state.shipping, "setShipping"),
      ui.Row("compact", [ui.NumberField("default", "Quantity", state.amount, 0, 10, "setAmount"),
        ui.Button("primary", "Save mixed", "saveMixed", 3, true)])
    ]),
    ui.Section("content", "", "", [ui.Button("secondary", "Check", "check", 4, true)])
  ]);
}`

const figuresProgram = `import * as ui from "std/ui"
@jsonable class AppState { removed: boolean; }
function init(): AppState { return {removed: false}; }
function remove(state: AppState, v: number): AppState { state.removed = true; return state; }
function undo(state: AppState, v: number): AppState { state.removed = false; return state; }
function view(state: AppState): ui.View {
  let total: number = 100 + 100 * 0.19;
  let content: ui.View[] = [
    ui.When(state.removed, ui.Snackbar("default", "Removed", "Undo", "undo")),
    ui.MetricGroup("default", 3, [
      ui.NumberStat("default", "Tip", total - 100, "$", "", 1, "", "", 2),
      ui.NumberStat("default", "Total", total, "$", "", 1, "", "", 2),
      ui.NumberStat("default", "Per person", total / 2, "$", "", 1, "", "", 2)
    ]),
    ui.Sparkline("accent", [50, 70, 80, 100], 100, "Shares", true, [], "", "", "", ["A", "B", "C", "Long last category"], 50),
    ui.Sparkline("accent", [10, 20], 20, "Units", false, [], "", "", "", [], 10),
    ui.Sparkline("accent", [100, 200], 200, "Hundreds", false, [], "", "", "", [], 100),
    ui.ProgressRing("default", "Goal", 12, 8, ""),
    ui.ProgressRing("default", "Zero maximum", 25, 0, ""),
    ui.ProgressRing("default", "Negative maximum", -2, -8, "")
  ];
  let i: number = 0;
  while (i < 25) { content.push(ui.Spacer("large")); i = i + 1; }
  content.push(ui.Button("secondary", "Remove", "remove", 0, !state.removed));
  return ui.Column("default", content);
}`

const older = '1700000000000-00000001', cancelled = '1700000000001-00000002', newer = '1700000000002-00000003'
const randomDraft = {id: '1700000000003-00000004', createdAt: new Date(1700000000003).toISOString(),
  mode: 'manual', status: 'complete', prompt: 'Unused Random request', attemptCount: 1}
const earlierPrompt = 'Earlier comparison'
const stateURL = '**/api/state*', inputURL = '**/api/player/input'
const rendered = (page, text) => page.getByText(text, {exact: true}).waitFor()
const button = (page, name) => page.getByRole('button', {name, exact: true})

async function save(output, id, prompt, selector, sources, promptGeneration) {
  const paths = {cloud: {status: 'interrupted'}, local: {status: 'skipped'}}
  for (const [kind, source] of Object.entries(sources)) {
    paths[kind] = {status: 'complete', served: true, note: kind === 'cloud' ? prompt : 'Local result'}
    const dir = path.join(output, id, kind)
    await fs.mkdir(dir, {recursive: true})
    await fs.writeFile(path.join(dir, 'program.vera'), source)
  }
  await fs.mkdir(path.join(output, id), {recursive: true})
  await fs.writeFile(path.join(output, id, 'comparison.json'), JSON.stringify({
    id, prompt, startedAt: new Date(Number(id.slice(0, 13))), selector, paths, promptGeneration,
  }))
}

// Delay delivery, not execution: the normal HTTP server and VM still produce the frame.
async function withHeldResponse(page, url, matches, exercise, ready = () => true) {
  const held = Promise.withResolvers(), resume = Promise.withResolvers()
  const deliveries = []
  const deliver = async route => {
    const response = await route.fetch()
    if (await ready(response)) {
      held.resolve()
      await resume.promise
    }
    await route.fulfill({response})
  }
  const handler = route => {
    if (!matches(route.request())) return route.fallback()
    const delivery = deliver(route)
    deliveries.push(delivery)
    return delivery
  }
  const waitForHold = async () => {
    let timer
    try {
      await Promise.race([held.promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`No matching response to hold: ${url}`)), 10000)
      })])
    } finally { clearTimeout(timer) }
  }
  await page.route(url, handler)
  try { await exercise(waitForHold, resume.resolve) }
  finally {
    resume.resolve()
    await Promise.all(deliveries)
    await page.unroute(url, handler)
  }
}

function recordInputs(page) {
  const inputs = []
  const record = req => {
    if (req.url().endsWith('/api/player/input')) {
      const {key, value} = req.postDataJSON()
      if (key !== undefined) inputs.push(value)
    }
  }
  page.on('request', record)
  return {inputs, stop: () => page.off('request', record)}
}

async function editNote(page, field, note, state) {
  await field.fill(note)
  await field.press('Enter')
  await rendered(page, `${note}:${state}`)
}

async function openProgram(page, name, source) {
  await page.locator('#file').setInputFiles({name, mimeType: 'text/plain', buffer: Buffer.from(source)})
  await rendered(page, `Running: ${name}`)
}

async function exercise(page) {
  const field = page.getByRole('textbox', {name: /^Note /}), slider = page.getByRole('slider')
  const picture = page.locator('.vera-surface[data-interactive] canvas')
  const select = button(page, 'Options')
  const {inputs, stop} = recordInputs(page)
  const cdp = await page.context().newCDPSession(page)
  try {
    assert.ok(await button(page, 'Save').isDisabled())
    // The label changes in a real VM frame while Chromium is composing in the same editor.
    await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 'first', async (held, release) => {
      await field.fill('first')
      await field.press('Enter')
      await held()
      await field.selectText()
      await cdp.send('Input.imeSetComposition', {text: 'に', selectionStart: 1, selectionEnd: 1})
      await page.clock.fastForward(500)
      assert.deepEqual(inputs, ['first'])
      release()
      await page.getByRole('textbox', {name: 'Note 5'}).waitFor()
      assert.equal(await field.inputValue(), 'に')
      assert.ok(await field.evaluate(el => el === document.activeElement))
      await cdp.send('Input.insertText', {text: '日本'})
    })
    await page.clock.runFor(450)
    await rendered(page, '日本:17:0')
    await page.getByRole('textbox', {name: 'Note 2'}).waitFor()
    await page.keyboard.type('!')
    await page.clock.runFor(450)
    await rendered(page, '日本!:17:0')
    assert.ok(await button(page, 'Save').isEnabled())
    assert.deepEqual(inputs.splice(0), ['first', '日本', '日本!'])

    // More slider samples and a selection are queued before the real old-list response arrives.
    await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 18, async held => {
      await slider.press('ArrowRight')
      await held()
      await slider.press('ArrowRight')
      await slider.press('ArrowRight')
      await select.click()
      await page.getByRole('option', {name: 'Green', exact: true}).click()
      await button(page, 'Save').click()
    })
    await rendered(page, '日本!:20:0')
    assert.equal(await slider.inputValue(), '20')
    assert.deepEqual(inputs.splice(0), [18, 20], 'an undelivered selection and its dependent Save must both be cancelled')
    await select.click()
    const selected = page.getByRole('option', {name: 'Short', exact: true, selected: true})
    await selected.click()
    await rendered(page, '日本!:0:0')
    assert.deepEqual(inputs.splice(0), [0], 'choosing the selected option must call the VM')

    // Replace the options after pointerdown, not after a complete click queued in flight.
    await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 36, async (held, release) => {
      await slider.press('End')
      await held()
      await select.click()
      await page.getByRole('option', {name: 'Green', exact: true}).hover()
      await page.mouse.down()
      release()
      await rendered(page, '日本!:36:0')
      await page.mouse.up()
    })
    await slider.press('Home')
    await rendered(page, '日本!:0:0')
    assert.deepEqual(inputs.splice(0), [36, 0], 'pointer release must not select from the replacement list')

    // Deliver the rejection while the correction is still inside its debounce window.
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000))
    try {
      await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 'bad', async (held, release) => {
        await field.fill('bad')
        await field.press('Enter')
        await held()
        await field.fill('good')
        release()
        await page.locator('#notice').filter({hasText: 'Program error'}).waitFor()
        assert.equal(await field.inputValue(), 'good')
        assert.deepEqual(inputs, ['bad'])
      })
      await page.clock.runFor(450)
      await rendered(page, 'good:0:0')
      assert.deepEqual(inputs.splice(0), ['bad', 'good'], 'rollback must not cancel the newer edit')
    } finally { await page.clock.resume() }

    // Hold through a failed blur, then a failed down. The next edit is a barrier for a stray up.
    for (const note of ['bad', 'trap']) {
      await picture.hover()
      await field.fill(note)
      if (note === 'trap') {
        await field.press('Enter')
        await rendered(page, 'trap:0:0')
      }
      await page.mouse.down()
      await page.locator('#notice').filter({hasText: 'Program error'}).waitFor()
      await page.mouse.up()
      await editNote(page, field, `after ${note}`, '0:0')
    }
    await picture.click()
    await rendered(page, 'after trap:0:1')
    assert.deepEqual(inputs.splice(0).filter(value => value?.phase).map(value => value.phase), ['down', 'down', 'up'])

    const layer = page.locator('.vera-layers canvas')
    const before = await layer.evaluate(el => el.toDataURL())
    await layer.click()
    await page.waitForFunction(pixels => document.querySelector('.vera-layers canvas').toDataURL() !== pixels, before)
    assert.deepEqual(inputs, [], 'decorative drawing animates without sending VM input')

    await editNote(page, field, 'drag', '0:1')
    await picture.scrollIntoViewIfNeeded()
    let box = await picture.boundingBox()
    await page.mouse.move(box.x + box.width / 4, box.y + box.height / 4)
    await page.mouse.down()
    await rendered(page, 'Rotated down')
    await page.waitForFunction(() => {
      const canvas = document.querySelector('.vera-surface[data-interactive] canvas')
      const [red, green] = canvas.getContext('2d').getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data
      return green > 200 && red < 100 // The new draw function paints green at the center.
    })
    await page.mouse.move(box.x - 20, box.y + box.height + 20)
    await rendered(page, 'Outside move')
    await page.mouse.up()
    await rendered(page, 'Outside up')
    await rendered(page, 'drag:0:2')

    await editNote(page, field, 'multi', '0:2')
    inputs.length = 0
    await picture.scrollIntoViewIfNeeded()
    box = await picture.boundingBox()
    const a = {x: box.x + box.width / 3, y: box.y + box.height / 2, id: 1}
    const b = {...a, x: box.x + box.width * 2 / 3, id: 2}
    const touch = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints})
    await cdp.send('Emulation.setTouchEmulationEnabled', {enabled: true, maxTouchPoints: 2})
    for (const loss of [null, 'request', 'response']) {
      await touch('touchStart', [a])
      await rendered(page, 'Touch began')
      let lostTurn
      const interruptCleanup = async route => {
        const {turn, value} = route.request().postDataJSON()
        if (lostTurn !== undefined || value?.phase !== 'cancel') return route.fallback()
        lostTurn = turn
        if (loss === 'response') await route.fetch({timeout: 10000})
        await route.abort()
      }
      if (loss) await page.route(inputURL, interruptCleanup)
      try {
        // Second down traps; the confirmed first down must be cancelled.
        const [trap, snapshot] = await Promise.all([
          page.waitForResponse(res => res.url().endsWith('/api/player/input') && res.request().postDataJSON().value?.phase === 'down'),
          loss ? page.waitForResponse(res => res.url().endsWith('/api/player/frame') && res.ok()) : null,
          touch('touchStart', [a, b]),
        ])
        assert.equal((await trap.json()).rolledBack, true)
        if (snapshot) assert.equal((await snapshot.json()).receipt?.turn === lostTurn, loss === 'response')
        await rendered(page, 'Touch cancelled')
      } finally {
        if (loss) await page.unroute(inputURL, interruptCleanup)
      }
      await touch('touchCancel', [])
      const phases = inputs.splice(0)
      assert.deepEqual(phases.map(value => value.phase), loss === 'request' ? ['down', 'down', 'cancel', 'cancel'] : ['down', 'down', 'cancel'])
      const [first, second, cancel, retry] = phases
      assert.notEqual(first.id, second.id)
      assert.equal(cancel.id, first.id)
      if (loss === 'request') assert.deepEqual(retry, cancel)
      await touch('touchStart', [a])
      await rendered(page, 'Touch began')
      await touch('touchCancel', [])
      await rendered(page, 'Touch cancelled')
      assert.deepEqual(inputs.splice(0).map(value => value.phase), ['down', 'cancel'])
    }
    await cdp.send('Emulation.setTouchEmulationEnabled', {enabled: false})
  } finally {
    stop()
    await cdp.detach()
  }
  await exerciseFrameRecovery(page)
}

async function exerciseFrameRecovery(parent) {
  const page = await parent.context().newPage()
  const frameURL = '**/api/player/frame'
  const {inputs, stop} = recordInputs(page)
  async function withLostInputResponse(matches, trigger, exercise) {
    const lost = Promise.withResolvers(), drop = Promise.withResolvers()
    let delivery
    const handler = route => {
      if (delivery || !matches(route.request().postDataJSON().value)) return route.fallback()
      delivery = (async () => {
        try { lost.resolve(await route.fetch({timeout: 10000})) }
        catch (error) { lost.reject(error) }
        await drop.promise
        await route.abort()
      })()
      return delivery
    }
    await page.route(inputURL, handler)
    try {
      let timer, response
      try {
        [response] = await Promise.all([
          Promise.race([lost.promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('No matching input response to drop')), 10000)
          })]),
          trigger(),
        ])
      } finally { clearTimeout(timer) }
      await exercise(response, drop.resolve)
    } finally {
      drop.resolve()
      await page.unroute(inputURL, handler)
      await delivery
    }
  }
  try {
    await page.goto(new URL('/runner', parent.url()).href)
    await openProgram(page, 'recovery.vera', `import * as ui from "std/ui"
@jsonable class AppState { count: number; ticks: number; }
function init(): AppState { return {count: 0, ticks: 0}; }
function add(state: AppState, value: number): AppState { state.count = state.count + value; return state; }
function tick(state: AppState, elapsed: number): AppState { state.ticks = state.ticks + 1; return state; }
function view(state: AppState): ui.View {
  if (state.count === 0) {
    return ui.Screen("before", [
      ui.Button("primary", "Navigate", "add", 1, true),
      ui.Button("secondary", "Old action", "add", 100, true)
    ]);
  }
  return ui.Screen("after", [
    ui.Text("body", "Count " + ui.numberToString(state.count)),
    ui.Text("body", "Recovery tick " + ui.numberToString(state.ticks)),
    ui.Button("primary", "Add", "add", 10, true),
    ui.Ticker("default", "once", 50, state.ticks === 0, "tick")
  ]);
}`)
    await page.route(frameURL, route => route.abort(), {times: 1})
    await withLostInputResponse(value => value === 1, () => button(page, 'Navigate').click(), async (committed, drop) => {
      assert.equal(committed.status(), 200)
      assert.equal((await committed.json()).tree.screenId, 'after')
      await button(page, 'Old action').click()
      const snapshot = page.waitForResponse(res => res.url().endsWith('/api/player/frame') && res.ok())
      drop()
      const restored = await (await snapshot).json()
      assert.equal(restored.tree.screenId, 'after')
      assert.ok(restored.tree.children.some(node => node.text === 'Recovery tick 0'), 'reading an overdue frame must not run a tick')
    })
    await rendered(page, 'Count 1')
    await rendered(page, 'Recovery tick 1')
    await button(page, 'Add').click()
    await rendered(page, 'Count 11')
    assert.deepEqual(inputs.splice(0), [1, 10], 'do not replay the lost action or send the queued action from the old screen')

    // Also lose a write before it reaches the server, then deliver that exact
    // request late. It must not execute even though its control is still live.
    let abandoned
    await page.route(inputURL, route => {
      abandoned = route.request()
      return route.abort()
    }, {times: 1})
    await Promise.all([
      page.waitForResponse(res => res.url().endsWith('/api/player/frame') && res.ok()),
      button(page, 'Add').click(),
    ])
    await rendered(page, 'Running: recovery.vera')
    const late = await page.request.post(abandoned.url(), {
      headers: {'X-Playground-Token': abandoned.headers()['x-playground-token']},
      data: abandoned.postDataJSON(),
    })
    assert.equal(late.status(), 409)
    await button(page, 'Add').click()
    await rendered(page, 'Count 21')
    assert.deepEqual(inputs, [10, 10])
    await exerciseLostEditResponse(page, inputs, withLostInputResponse)
    await exerciseLostDraft(page, inputs, withLostInputResponse, frameURL)
  } finally {
    stop()
    await page.close()
  }
}

async function exerciseLostEditResponse(page, inputs, withLostInputResponse) {
  const field = page.getByRole('textbox', {name: /^Note /})
  const slider = page.getByRole('slider')
  const save = button(page, 'Save')
  const unconfirmed = 'The correction was not confirmed. Change it or press Escape to restore the accepted value.'
  const source = program
    .replace('  if (note === "bad")', '  if (note === "replace entry") { state.note = "Default entry"; }\n$&')
    .replace('function pick(', 'function editNext(state: AppState, note: string): AppState { return edit(state, note); }\n$&')
    .replace('  return ui.Column("default", [', `  let screen: string = "original";
  let editAction: string = "edit";
  if (state.note === "switch screen") { screen = "next"; }
  if (state.note === "rebind editor") { editAction = "editNext"; }
  return ui.Screen(screen, [`)
    .replace('state.note, "edit")', 'state.note, editAction)')
  for (const [scenario, sent, continuation, accepted, draft] of [
    ['rollback', 'bad', null, 'accepted', 'bad'],
    ['rollback-correction', 'bad', 'corrected', 'accepted', 'corrected'],
    ['accepted-correction', 'first', 'first continued', 'first', 'first continued'],
    ['replacement', 'replace entry', 'stale continuation', 'Default entry', null],
    ['screen-change', 'switch screen', 'stale continuation', 'switch screen', null],
    ['binding-change', 'rebind editor', 'stale continuation', 'rebind editor', null],
  ]) {
    inputs.length = 0
    const name = `lost-${scenario}.vera`
    const rolledBack = sent === 'bad'
    const writes = ['accepted', sent]
    await openProgram(page, name, draft ? program : source)
    await editNote(page, field, 'accepted', '17:0')
    await withLostInputResponse(value => value === sent, async () => {
      await field.fill(sent)
      await field.press('Enter')
    }, async (response, drop) => {
      assert.equal(response.status(), 200)
      const committed = await response.json()
      assert.equal(Boolean(committed.rolledBack), rolledBack)
      if (rolledBack) assert.match(committed.notice, /^Program error:/)
      if (continuation) {
        await field.fill(continuation)
        await field.press('Enter') // Queue the newer revision before dropping the first response.
      }
      await slider.press('ArrowRight') // This write and the following Save are still queued.
      await save.click()
      assert.deepEqual(inputs, writes)
      const snapshot = page.waitForResponse(res => res.url().endsWith('/api/player/frame') && res.ok())
      drop()
      const {receipt} = await (await snapshot).json()
      assert.ok(receipt)
      assert.equal(Boolean(receipt.rolledBack), rolledBack)
      if (draft) {
        const message = continuation ? unconfirmed : committed.notice
        await page.locator('#notice').filter({hasText: message}).waitFor()
        if (continuation) await page.locator('#status.error').filter({hasText: unconfirmed}).waitFor()
        const issue = await field.getAttribute('aria-describedby')
        assert.equal(await page.locator(`#${issue}`).textContent(), message)
      } else {
        await rendered(page, `${accepted}:17:0`)
        await rendered(page, `Running: ${name}`)
      }
      assert.equal(await field.inputValue(), draft ?? accepted, scenario)
      assert.equal(await field.getAttribute('aria-invalid'), draft ? 'true' : null, scenario)
    })
    if (draft) await save.click()
    await slider.press('End') // A successful write drains any action that escaped recovery.
    await rendered(page, `${accepted}:36:0`)
    assert.deepEqual(inputs, [...writes, 36], 'do not replay edits, flush queued writes, or save an unconfirmed draft')
    if (draft && !continuation) {
      await editNote(page, field, 'corrected', '36:0')
      await save.click()
      await rendered(page, 'corrected:0:0')
      assert.deepEqual(inputs, [...writes, 36, 'corrected', 0])
    } else {
      if (draft) {
        assert.equal(await field.inputValue(), draft)
        await field.press('Escape')
        assert.equal(await field.inputValue(), accepted)
        assert.equal(await field.getAttribute('aria-invalid'), null)
      }
      await save.click()
      await rendered(page, `${accepted}:0:0`)
      assert.deepEqual(inputs, [...writes, 36, 0], 'Save uses the accepted value')
    }
  }
}

async function exerciseLostDraft(page, inputs, withLostInputResponse, frameURL) {
  const field = page.getByRole('textbox', {name: /^Note /})
  const save = button(page, 'Save')
  const undo = page.locator('#notifications button').filter({hasText: /^Undo$/})
  const oversized = 'x'.repeat(4097)
  const message = 'The edit was not confirmed'
  const issue = page.locator('.vera-draft-issue').filter({hasText: message})
  const source = program
    .replace('function view(', 'function undo(state: AppState, v: number): AppState { state.picked = 1; return state; }\n$&')
    .replace('    ui.Slider(', '    ui.When(state.picked === 17, ui.Snackbar("default", "Pick changed", "Undo", "undo")),\n$&')
  for (const scenario of ['resume', 'newer', 'reset']) {
    inputs.length = 0
    const name = `lost-draft-${scenario}.vera`
    await openProgram(page, name, source)
    await editNote(page, field, 'accepted', '17:0')
    await withHeldResponse(page, frameURL, () => true, async (held, release) => {
      await withLostInputResponse(value => value === oversized, async () => {
        await field.fill(oversized)
        await field.press('Enter')
      }, async (response, drop) => {
        assert.equal(response.status(), 409)
        assert.match((await response.json()).error, /4096 characters/)
        if (scenario === 'newer') {
          await field.fill('newer draft')
          await field.press('Enter') // Queued but not sent while the 409 is held.
        }
        await save.click() // Also queued, and must not escape recovery.
        assert.deepEqual(inputs, ['accepted', oversized])
        drop()
        await held()
        assert.equal(await undo.evaluate(el => {
          el.focus()
          return document.activeElement === el
        }), false, 'Undo must not take focus while the recovery frame is held')
        if (scenario === 'reset') {
          await page.click('#reset')
          await rendered(page, `Running: ${name}`)
        }
        const snapshot = page.waitForResponse(res => res.url().endsWith('/api/player/frame') && res.ok())
        release()
        assert.equal((await (await snapshot).json()).receipt, undefined)
      })
    })
    if (scenario !== 'reset') {
      await page.locator('#status.error').filter({hasText: message}).waitFor()
      await issue.waitFor()
      assert.equal(await field.inputValue(), scenario === 'newer' ? 'newer draft' : oversized)
      assert.equal(await field.getAttribute('aria-invalid'), 'true')
      await save.click()
    }
    await undo.click() // Must work after either reconnecting or replacing the program.
    await rendered(page, scenario === 'reset' ? ':1:0' : 'accepted:1:0')
    assert.deepEqual(inputs, ['accepted', oversized, 0], 'do not resend edits or save an unconfirmed draft')
    if (scenario !== 'reset') {
      await field.press('Escape')
      assert.equal(await field.inputValue(), 'accepted')
      assert.equal(await issue.isVisible(), false)
      await save.click()
      await rendered(page, 'accepted:0:0')
      assert.deepEqual(inputs, ['accepted', oversized, 0, 0], 'Save uses the accepted value after Escape')
    }
  }
}

async function exerciseFramesDuringEdit(page) {
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000))
  const {inputs, stop} = recordInputs(page)
  try {
    try {
      await openProgram(page, 'animated-edit.vera', `import * as ui from "std/ui"
import * as gfx from "std/gfx"
@jsonable class AppState { note: string; tick: string; frames: number; }
function init(): AppState { return {note: "", tick: "Tick pending", frames: 0}; }
function edit(state: AppState, note: string): AppState { state.note = note; return state; }
function onFrame(state: AppState, ms: number): AppState { state.frames = state.frames + 1; return state; }
function onTick(state: AppState, ms: number): AppState { state.tick = "Tick: " + state.note; return state; }
function draw(state: AppState): gfx.Shape[] { return [gfx.rect(state.frames % 10, 0, 10, 20, "#121c30")]; }
function view(state: AppState): ui.View {
  let pending: boolean = state.tick === "Tick pending";
  let children: ui.View[] = [ui.TextField("default", "Animated entry", state.note, "edit"),
    ui.Text("body", state.tick), ui.Text("body", "Frame " + ui.numberToString(state.frames)),
    ui.Ticker("default", "clock", 16, pending, "onTick")];
  if (pending) { children.push(ui.Surface("default", 20, 20, "draw", "onFrame", "")); }
  return ui.Screen("animated-edit", children);
}`)
      const field = page.getByRole('textbox', {name: 'Animated entry'})
      await field.fill('draft')
      await page.locator('#program canvas').waitFor()
      const advanceFrame = async frame => {
        const [response] = await Promise.all([
          page.waitForResponse(res => res.url().endsWith('/api/player/input') &&
            res.request().postDataJSON().key === undefined, {timeout: 3000}),
          page.clock.runFor(40),
        ])
        assert.ok(response.ok())
        await rendered(page, `Frame ${frame}`)
        return response.json()
      }
      await advanceFrame(1)
      // The VM clock is real: give it the minimum frame interval while the browser debounce stays paused.
      await new Promise(resolve => setTimeout(resolve, 25))
      const overdue = await advanceFrame(2)
      assert.equal(overdue.tickerInMs, 0, 'The paused ticker is already due in the VM')
      assert.ok(await page.getByText('Tick pending', {exact: true}).isVisible())
      assert.equal(await field.inputValue(), 'draft')
      assert.deepEqual(inputs, [], 'Frames must paint before the pending edit reaches the VM')
    } finally { await page.clock.resume() }
    await rendered(page, 'Tick: draft')
    assert.deepEqual(inputs, ['draft'], 'The overdue tick must observe the debounced edit')
  } finally { stop() }
}

async function exerciseForm(page) {
  const field = page.getByRole('textbox', {name: 'Entry'})
  const issue = page.getByText('Entry required', {exact: true})
  const save = button(page, 'Save')
  const check = button(page, 'Check')
  const {inputs, stop} = recordInputs(page)
  try {
    await openProgram(page, 'form.vera', formProgram)
    assert.equal(await issue.isVisible(), false)
    await save.click()
    await rendered(page, 'Saved empty')
    await issue.waitFor()
    assert.equal(await field.getAttribute('aria-invalid'), 'true')
    await field.fill('entry')
    await field.press('Enter')
    await issue.waitFor({state: 'hidden'})
    await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 0, async held => {
      await save.click()
      await held()
      await field.press('End')
      await page.keyboard.type('+')
      assert.equal(await field.inputValue(), 'entry+')
      await page.clock.fastForward(401)
    })
    await rendered(page, 'Saved: entry')
    assert.equal(await field.inputValue(), '')
    assert.equal(await issue.isVisible(), false, 'programmatic clear must reset validation')
    assert.equal(await field.getAttribute('aria-invalid'), null)
    await field.fill('fresh')
    await field.press('Enter')
    await save.click()
    await rendered(page, 'Saved: fresh')
    assert.deepEqual(inputs.splice(0), [0, 'entry', 0, 'fresh', 0])

    for (const holdPress of [false, true]) {
      await field.fill('first')
      await field.press('Enter')
      await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 0, async (held, release) => {
        await save.click()
        await held()
        if (holdPress) await save.hover()
        await field.fill('second')
        if (!holdPress) {
          await save.click() // Queue a second Save behind the new edit while the first frame is held.
        } else {
          await page.mouse.down()
          try {
            release()
            await rendered(page, 'Saved: first')
            assert.equal(await field.inputValue(), '')
          } finally { await page.mouse.up() }
        }
      })
      await check.click()
      await page.getByText(/^Checked: /).waitFor()
      assert.deepEqual(inputs.splice(0), ['first', 0, 4], `clearing Entry must cancel the new edit and its ${holdPress ? 'held' : 'queued'} Save`)
      assert.ok(await page.getByText('Checked: Saved: first', {exact: true}).isVisible())
      assert.equal(await field.inputValue(), '')
    }

    await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 'prefix', async held => {
      await field.fill('prefix')
      await field.press('Enter')
      await held()
      await field.fill('prefix continued')
      await save.click()
      assert.deepEqual(inputs, ['prefix'])
    })
    await rendered(page, 'Saved: prefix continued')
    assert.deepEqual(inputs.splice(0), ['prefix', 'prefix continued', 0], 'an exact ACK must preserve the newer edit and Save')

    for (const holdPress of [false, true]) {
      await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 'replace entry', async (held, release) => {
        await field.fill('replace entry')
        await field.press('Enter')
        await held()
        if (holdPress) await save.hover()
        await field.fill('stale continuation')
        if (!holdPress) await save.click()
        else {
          await page.mouse.down()
          try {
            release()
            await rendered(page, 'Entry replaced')
            assert.equal(await field.inputValue(), 'Default entry')
          } finally { await page.mouse.up() }
        }
      })
      await check.click()
      await rendered(page, 'Checked: Entry replaced')
      assert.deepEqual(inputs.splice(0), ['replace entry', 4], `replacement must cancel the newer edit and its ${holdPress ? 'held' : 'queued'} Save`)
      assert.equal(await field.inputValue(), 'Default entry')
      await save.click()
      await rendered(page, 'Saved: Default entry')
      assert.deepEqual(inputs.splice(0), [0])
    }

    // Activating the control blurs the editor and confirms the real Chromium composition.
    const confirmComposition = async (target, result, value) => {
      const cdp = await page.context().newCDPSession(page)
      const confirmed = await field.evaluateHandle(el => {
        const events = []
        // Chromium starts a trusted composition, but its automatic end on blur is untrusted.
        el.addEventListener('compositionstart', event => events.push(event.isTrusted), {once: true})
        el.addEventListener('compositionend', event => events.push(event.data), {once: true})
        return events
      })
      await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000))
      try {
        await field.focus()
        await cdp.send('Input.imeSetComposition', {text: '日本', selectionStart: 2, selectionEnd: 2})
        assert.equal(await field.inputValue(), '日本')
        assert.deepEqual(inputs, [])
        await target.click({force: true}) // Do not wait for animation frames on the paused clock.
        await page.clock.runFor(50)
        assert.deepEqual(await confirmed.jsonValue(), [true, '日本'])
        await rendered(page, result)
        assert.deepEqual(inputs.splice(0), ['日本', value], 'the composition must reach the VM before the action')
      } finally {
        await page.clock.resume()
        await confirmed.dispose()
        await cdp.detach()
      }
    }
    await confirmComposition(save, 'Saved: 日本', 0)

    // Freeze the first frame that changes the binding, press the old control, then paint it before up.
    for (const space of [false, true]) {
      if (space) await openProgram(page, 'form-keyboard.vera', formProgram)
      for (const [arm, target, tick, result, value] of [
        ['Swap action', button(page, 'Action'), 'Tick 1', 'New action', 1],
        ['Swap screen', page.locator('#back'), 'Tick 2', 'New back', 2],
      ]) {
        await withHeldResponse(page, inputURL, req => req.postDataJSON().key === undefined, async (held, release) => {
          await button(page, arm).click()
          await held()
          if (space) {
            await target.focus()
            await page.keyboard.down('Space')
          } else {
            await target.hover()
            await page.mouse.down()
          }
          release()
          await rendered(page, tick)
          if (space) await page.keyboard.up('Space')
          else await page.mouse.up()
        }, async response => (await response.json()).animated === false)
        // A fresh activation works; Check drains both activations if a stale one slipped through.
        if (space) await target.press('Space')
        else await target.click()
        await button(page, 'Check').click()
        await rendered(page, `Checked: ${result}`)
        assert.deepEqual(inputs.splice(0), [value, 0, 4], 'release must not activate a new binding')
      }
    }

    await button(page, 'Start timer').click()
    const tick = page.locator('#program').getByText(/^Tick \d+$/)
    const nextTick = async () => {
      // Observe a later painted VM frame, not just another heartbeat request.
      const previous = await tick.textContent()
      await tick.filter({hasNotText: new RegExp(`^${previous}$`)}).waitFor()
    }
    await page.locator('#program').getByText(/^Tick (?:[3-9]|\d{2,})$/).waitFor()
    for (const [length, status, message] of [
      [4097, 409, '4096 characters'],
      [50000, 413, 'Player request is too large'],
    ]) {
      const [rejected] = await Promise.all([
        page.waitForResponse(res => res.url().endsWith('/api/player/input') && res.request().postDataJSON().value?.length === length),
        field.fill('x'.repeat(length)).then(() => field.press('Enter')),
      ])
      assert.equal(rejected.status(), status)
      await page.locator('#status.error').filter({hasText: message}).waitFor()
      await nextTick()
    }

    const amount = page.getByRole('textbox', {name: 'Amount'})
    for (const [draft, before, committed, slow] of [['99', 5, 10, false], ['-9', 10, 0, true]]) {
      if (slow) {
        await button(page, 'Slow timer').click()
        await nextTick()
      }
      inputs.length = 0
      await amount.fill(draft)
      await nextTick() // The first frame could already be in flight when the draft started.
      await nextTick()
      assert.ok(await amount.evaluate(el => el === document.activeElement))
      assert.equal(await amount.inputValue(), draft)
      assert.ok(await page.getByText(`Amount: ${before}`, {exact: true}).isVisible())
      assert.deepEqual(inputs, [], 'ticks must not commit an unfinished number')
      await amount.press('Enter')
      await rendered(page, `Amount: ${committed}`)
      assert.deepEqual(inputs, [committed])
    }

    await exerciseFramesDuringEdit(page)

    const oversized = 'x'.repeat(4097)
    const rejection = page.locator('#status.error').filter({hasText: '4096 characters'})
    const draftRejection = editor => page.locator('.vera-field').filter({has: editor})
      .locator('.vera-draft-issue').filter({hasText: '4096 characters'})
    const withRejectedText = (exercise, settled = rejection, editor = field) => withHeldResponse(page, inputURL,
      req => req.postDataJSON().value === oversized, async (held, release) => {
        await editor.fill(oversized)
        await exercise(held, async () => {
          release()
          await settled.waitFor()
        })
      }, response => response.status() === 409)

    inputs.length = 0
    await openProgram(page, 'form-amount-rollback.vera', formProgram)
    const entryRejection = draftRejection(field)
    const committedAmount = page.getByText('Amount: 8', {exact: true})
    const increaseAmount = button(page, 'Increase Amount')
    await field.fill('old')
    await field.press('Enter')
    await withRejectedText(async (held, rejected) => {
      await field.press('Enter')
      await held()
      await amount.fill('8')
      await amount.press('Enter')
      assert.deepEqual(inputs, ['old', oversized], 'Amount must be queued behind Entry')
      await rejected()
    }, entryRejection)
    assert.equal(await amount.inputValue(), '8')
    await amount.press('Enter') // Retry without retyping the independent edit.
    await committedAmount.waitFor()
    assert.ok(await entryRejection.isVisible(), 'the successful Amount edit must not clear the Entry error')
    assert.equal(await field.getAttribute('aria-invalid'), 'true')
    await save.click()
    await increaseAmount.click() // A painted step drains any Save that slipped through.
    await rendered(page, 'Amount: 9')
    assert.ok(await page.getByText('Unsaved', {exact: true}).isVisible())
    assert.equal(await field.inputValue(), oversized)
    assert.ok(await entryRejection.isVisible(), 'the Entry error must persist until correction')
    assert.deepEqual(inputs.splice(0), ['old', oversized, 8, 9], 'Save must not submit the stale Entry; the stepper must use the committed Amount')
    await field.fill('corrected')
    await field.press('Enter')
    await save.click()
    await rendered(page, 'Saved: corrected')
    assert.equal(await entryRejection.isVisible(), false)
    assert.deepEqual(inputs.splice(0), ['corrected', 0])

    const trapOnEight = 'import * as time from "std/time"\n' + formProgram.replace('state.amount = v;',
      'state.amount = v; if (v === 8) { state.amount = time.atLocalTime(0, 1440); }')
    await openProgram(page, 'form-number-rollback.vera', trapOnEight)
    await rendered(page, 'Amount: 5')
    await amount.fill('8')
    await amount.press('Enter')
    await page.locator('#notice').filter({hasText: 'Program error'}).waitFor()
    assert.ok(await page.getByText('Amount: 5', {exact: true}).isVisible())
    assert.equal(await amount.inputValue(), '8')
    await increaseAmount.click()
    await rendered(page, 'Amount: 9')
    assert.equal(await amount.inputValue(), '9')
    assert.deepEqual(inputs.splice(0), [8, 9], 'the stepper must step from the displayed rejected draft')

    await openProgram(page, 'form-corrected-in-flight.vera', formProgram)
    await withRejectedText(async held => {
      await field.press('Enter')
      await held()
      await field.fill('corrected before rollback')
      await save.click()
      assert.deepEqual(inputs, [oversized], 'the correction and Save must wait behind the held 409')
    })
    await rendered(page, 'Saved: corrected before rollback')
    assert.deepEqual(inputs.splice(0), [oversized, 'corrected before rollback', 0])

    for (const activation of ['queued', 'pointer', 'space']) {
      await openProgram(page, `form-${activation}-rollback.vera`, formProgram)
      await field.fill('previous entry')
      await field.press('Enter')
      const latestRejected = activation === 'queued' ? 'y'.repeat(4097) : oversized
      await withRejectedText(async (held, rejected) => {
        if (activation === 'space') {
          await field.press('Tab') // Blur submits Entry before Save's Space activation starts.
          await held()
          assert.ok(await save.evaluate(el => el === document.activeElement))
          await page.keyboard.down('Space')
          try { await rejected() } finally { await page.keyboard.up('Space') }
        } else if (activation === 'pointer') {
          await save.hover()
          await page.mouse.down() // Capture the dirty revision before blur sends it.
          try {
            await held()
            await rejected()
            assert.equal(await field.inputValue(), latestRejected)
            // Dismissing the error must not revive a press that depended on the failed edit.
            await field.press('Escape')
            assert.equal(await entryRejection.isVisible(), false)
          } finally { await page.mouse.up() }
        } else {
          await field.press('Enter')
          await held()
          await field.fill(latestRejected)
          await save.click()
          assert.deepEqual(inputs, ['previous entry', oversized])
        }
      }, entryRejection)
      if (activation !== 'pointer') {
        await entryRejection.waitFor()
        assert.equal(await field.inputValue(), latestRejected)
        await field.press('Escape')
      }
      assert.equal(await field.inputValue(), 'previous entry')
      assert.equal(await entryRejection.isVisible(), false)
      await check.click() // Drain any Save that slipped through.
      await rendered(page, 'Checked: Unsaved')
      const edits = activation === 'queued' ? ['previous entry', oversized, latestRejected] : ['previous entry', oversized]
      assert.deepEqual(inputs.splice(0), [...edits, 4], `rollback of the current revision must cancel ${activation} Save`)
    }
    await field.fill('after rollback')
    await field.press('Enter')
    await save.press('Space')
    await rendered(page, 'Saved: after rollback')
    assert.deepEqual(inputs.splice(0), ['after rollback', 0])

    await openProgram(page, 'form-checkbox.vera', formProgram)
    const mark = page.getByRole('checkbox', {name: 'Mark'})
    await withHeldResponse(page, inputURL, req => req.postDataJSON().key === undefined, async (held, release) => {
      await button(page, 'Swap action').click()
      await held()
      await mark.hover()
      await page.mouse.down()
      try {
        release()
        await rendered(page, 'Tick 1')
      } finally { await page.mouse.up() }
    }, async response => (await response.json()).animated === false)
    await check.click()
    await rendered(page, 'Checked: Unsaved')
    assert.deepEqual(inputs.splice(0), [1, 4], 'release must not toggle the new checkbox binding')
    assert.equal(await mark.isChecked(), false)
    await confirmComposition(mark, 'New mark: 日本', true)
    assert.equal(await mark.isChecked(), true)

    const imeControls = formProgram.replace('function view(state:', `function slideMark(state: AppState, value: number): AppState {
  state.amount = value;
  state.result = "Slide mark: [" + state.note + "]";
  return state;
}
function independent(state: AppState, value: boolean): AppState {
  state.result = "Independent after " + state.result;
  return state;
}
function view(state:`).replace('ui.Checkbox("default", "Mark", state.marked, mark)', `ui.Checkbox("default", "Mark", state.marked, mark),
    ui.Toggle("default", "Switch mark", state.marked, mark),
    ui.Slider("default", "Slide mark", state.amount, 0, 10, "slideMark"),
    ui.Section("content", "", "", [ui.Checkbox("default", "Independent", false, "independent")])`)
    const independent = page.getByRole('checkbox', {name: 'Independent'})
    const switchMark = page.getByRole('switch', {name: 'Switch mark'})
    const slideMark = page.getByRole('slider', {name: 'Slide mark'})
    const cdp = await page.context().newCDPSession(page)
    try {
      await openProgram(page, 'form-save-stale-ime.vera', formProgram)
      await field.fill('first')
      await field.press('Enter')
      await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 0, async (held, release) => {
        await save.click()
        await held()
        await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000))
        try {
          await field.selectText()
          await cdp.send('Input.imeSetComposition', {text: '次', selectionStart: 1, selectionEnd: 1})
          release()
          await rendered(page, 'Saved: first')
          assert.equal(await field.inputValue(), '次', 'the cancelled composition must still be visible at click time')
          await save.click({force: true})
        } finally { await page.clock.resume() }
      })
      await check.click() // Drain any Save that slipped through after compositionend.
      await page.getByText(/^Checked: /).waitFor()
      assert.deepEqual(inputs.splice(0), ['first', 0, 4], 'Save must not submit an empty value for the cancelled composition')
      assert.ok(await page.getByText('Checked: Saved: first', {exact: true}).isVisible())
      assert.equal(await field.inputValue(), '')

      for (const phase of ['deferred', 'stale-ime', 'ordinary']) {
        const composing = phase !== 'ordinary'
        await openProgram(page, `form-immediate-${phase}.vera`, imeControls)
        await field.fill('first')
        await field.press('Enter')
        await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 0, async (held, release) => {
          await save.click()
          await held()
          await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000))
          try {
            if (composing) {
              await field.selectText()
              await cdp.send('Input.imeSetComposition', {text: '次', selectionStart: 1, selectionEnd: 1})
              assert.equal(await field.inputValue(), '次')
            } else await field.fill('second')
            if (phase === 'stale-ime') {
              release()
              await rendered(page, 'Saved: first')
            }
            await mark.click({force: true})
            await switchMark.click({force: true})
            await slideMark.press('ArrowRight')
            await independent.click({force: true})
            assert.deepEqual(inputs, ['first', 0])
            if (phase === 'deferred') {
              // Paint the clear before the browser's composition-end task can replay the controls.
              release()
              await rendered(page, 'Saved: first')
            }
          } finally { await page.clock.resume() }
        })
        const result = page.getByText(/^Independent after /)
        await result.waitFor()
        assert.equal(await result.textContent(), composing ? 'Independent after Saved: first' : 'Independent after Slide mark: []')
        assert.ok(await page.getByText(composing ? 'Amount: 5' : 'Amount: 6', {exact: true}).isVisible())
        assert.equal(await mark.isChecked(), !composing)
        assert.equal(await switchMark.isChecked(), !composing)
        assert.equal(await issue.isVisible(), false)
        assert.deepEqual(inputs.splice(0), composing ? ['first', 0, true] : ['first', 0, true, true, 6, true])
      }
    } finally { await cdp.detach() }

    await openProgram(page, 'form-scopes.vera', formScopesProgram)
    const rejectText = editor => withRejectedText(async (held, rejected) => {
      await editor.press('Enter')
      await held()
      await rejected()
    }, draftRejection(editor), editor)
    await rejectText(field)
    await save.click()
    await check.click() // Drain any Save that missed the rejected field inside the card.
    await page.getByText(/^Checked: /).waitFor()
    assert.deepEqual(inputs.splice(0), [oversized, 4], 'Save outside the card must respect the nested rejection')
    assert.ok(await page.getByText('Checked: Unsaved', {exact: true}).isVisible())
    await field.fill('nested')
    await save.click()
    await rendered(page, 'Saved: nested')
    assert.deepEqual(inputs.splice(0), ['nested', 0])

    const mixed = page.getByRole('textbox', {name: 'Mixed', exact: true})
    const saveMixed = button(page, 'Save mixed')
    await rejectText(mixed)
    await saveMixed.click()
    await check.click() // The nested NumberField must not hide the surrounding text form.
    await page.getByText(/^Checked: /).waitFor()
    assert.ok(await page.getByText('Checked: Saved: nested', {exact: true}).isVisible())
    assert.deepEqual(inputs.splice(0), [oversized, 4])
    await mixed.fill('corrected mixed')
    await saveMixed.click()
    await rendered(page, 'Saved mixed: corrected mixed x5')
    assert.deepEqual(inputs.splice(0), ['corrected mixed', 3])

    const left = page.getByRole('textbox', {name: 'Left', exact: true})
    const right = page.getByRole('textbox', {name: 'Right', exact: true})
    await rejectText(left)
    await button(page, 'Save left').click()
    await right.fill('independent')
    await button(page, 'Save right').click()
    await rendered(page, 'Saved right: independent')
    assert.deepEqual(inputs.splice(0), [oversized, 'independent', 2], 'only the rejected row must be blocked')
    assert.ok(await draftRejection(left).isVisible())

    await openProgram(page, 'form-scopes-queued.vera', formScopesProgram)
    const leftRejection = draftRejection(left)
    await withRejectedText(async (held, rejected) => {
      await left.press('Enter')
      await held()
      await right.fill('queued right')
      await button(page, 'Save right').click()
      assert.deepEqual(inputs, [oversized], 'Save right must be queued while Left is awaiting rollback')
      await rejected()
    }, leftRejection, left)
    await rendered(page, 'Saved right: queued right')
    assert.ok(await leftRejection.isVisible())
    assert.deepEqual(inputs.splice(0), [oversized, 'queued right', 2])

    await left.press('Escape')
    await withRejectedText(async (held, rejected) => {
      await left.press('Enter')
      await held()
      await page.getByRole('slider', {name: 'Units'}).press('ArrowRight')
      await page.getByRole('checkbox', {name: 'Express'}).check()
      await page.locator('.vera-select-trigger').click()
      await page.getByRole('option', {name: 'Air'}).click()
      await saveMixed.click()
      await rejected()
    }, leftRejection, left)
    // Unlike a replacement before delivery, the accepted choice relabelling itself must allow Save.
    await rendered(page, 'Saved mixed: previous mixed x6 express by air')
    await page.getByRole('button', {name: 'Shipping by air'}).waitFor()
    assert.deepEqual(inputs.splice(0), [oversized, 6, true, 1, 3])

    await openProgram(page, 'form-select-rebind.vera', formScopesProgram)
    const shipping = button(page, 'Shipping')
    await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 1, async held => {
      await shipping.click()
      await page.getByRole('option', {name: 'Air'}).click()
      await held()
      await saveMixed.click()
      await shipping.click()
      await page.getByRole('option', {name: 'Road'}).click()
      await saveMixed.click()
      assert.deepEqual(inputs, [1])
    })
    await button(page, 'Shipping by air').waitFor()
    await check.click()
    await page.getByText(/^Checked: /).waitFor()
    assert.deepEqual(inputs.splice(0), [1, 3, 4], 'only the Save depending on Air may survive the select rebinding')
    assert.ok(await page.getByText('Checked: Saved mixed: previous mixed x5 by air', {exact: true}).isVisible())

    const unitsSlider = 'ui.Slider("default", "Units", state.units, 1, 10, "setUnits")'
    await openProgram(page, 'form-sliders.vera', formScopesProgram.replace(unitsSlider,
      `${unitsSlider},\n      ${unitsSlider.replace('"Units"', '"Other units"')}`))
    const units = page.getByRole('slider', {name: 'Units', exact: true})
    const otherUnits = page.getByRole('slider', {name: 'Other units'})
    await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 4, async held => {
      await check.click()
      await held()
      await units.press('ArrowRight')
      await units.press('ArrowRight') // Adjacent A samples coalesce to 7.
      await otherUnits.press('End') // B writes 10 to the same VM field.
      await units.press('Home') // The later A sample must still write 1 last.
      assert.deepEqual(inputs, [4])
    })
    await saveMixed.click()
    const result = page.getByText(/^Saved mixed:/)
    await result.waitFor()
    assert.equal(await result.textContent(), 'Saved mixed: previous mixed x1')
    assert.deepEqual(inputs.splice(0), [4, 7, 10, 1, 3])
  } finally { stop() }
}

async function exerciseFigures(page) {
  await page.setViewportSize({width: 390, height: 900})
  await openProgram(page, 'figures.vera', figuresProgram.replace('  let i: number = 0;', `  content.push(ui.Progress("default", "Bar zero maximum", 25, 0));
  content.push(ui.Progress("default", "Bar negative maximum", 25, -8));
  let i: number = 0;`))
  const total = page.getByText('$119.00', {exact: true})
  await total.waitFor()
  const money = await total.evaluate(el => {
    const range = document.createRange()
    range.selectNodeContents(el)
    return {lines: range.getClientRects().length, width: range.getBoundingClientRect().width, cell: el.getBoundingClientRect().width}
  })
  assert.equal(money.lines, 1, '$119.00 must not wrap on a narrow phone')
  assert.ok(money.width <= money.cell + 1, '$119.00 must fit its metric cell')

  const chart = name => page.locator('figure').filter({has: page.getByRole('img', {name, exact: true})})
  const bars = chart('Shares')
  assert.deepEqual(await bars.locator('.vera-chart-value').allTextContents(), ['50', '70', '80', '100'])
  const geometry = await bars.evaluate(figure => {
    const svg = figure.querySelector('svg'), plot = svg.getBoundingClientRect()
    const {width, height} = svg.viewBox.baseVal
    const series = svg.querySelector('path:not(.vera-chart-grid)')
    const slots = [...figure.querySelectorAll('.vera-chart-axis > span')]
    return slots.map((slot, i) => {
      const x = (i + 0.5) / slots.length
      const range = document.createRange()
      range.selectNodeContents(slot)
      const label = range.getBoundingClientRect()
      let filled = 0
      for (let y = .5; y < height; y++) if (series.isPointInFill(new DOMPoint(x * width, y))) filled++
      return {offset: (label.left + label.right) / 2 - (plot.left + x * plot.width), filled}
    })
  })
  assert.equal(geometry.length, 4)
  for (const {offset} of geometry) assert.ok(Math.abs(offset) < 3, 'category must be centered at its bar group')
  const ratio = geometry[0].filled / geometry[3].filled
  assert.ok(ratio > .45 && ratio < .55, '50 must draw half as tall as 100, even when minimum is 50')
  for (const [name, floor, ceiling] of [['Units', '10', '20'], ['Hundreds', '100', '200']]) {
    const scale = chart(name).locator('.vera-chart-ticks > span')
    assert.equal(await scale.first().textContent(), ceiling)
    assert.equal(await scale.last().textContent(), floor)
    assert.ok(await scale.first().isVisible())
  }

  for (const [name, caption, fill, max, value] of [
    ['Goal', '150%', '1', '8', '8'], ['Zero maximum', '25%', '0.25', '100', '25'],
    ['Negative maximum', '-2%', '0', '100', '0'],
  ]) {
    const ring = page.getByRole('progressbar', {name, exact: true})
    const actual = await ring.evaluate(el => [el.textContent, el.style.getPropertyValue('--fraction'),
      el.getAttribute('aria-valuemax'), el.getAttribute('aria-valuenow'), el.getAttribute('aria-valuetext')])
    assert.deepEqual(actual, [caption, fill, max, value, caption], `${name} must show actual progress and bound the fill`)
  }
  for (const name of ['Bar zero maximum', 'Bar negative maximum']) {
    const bar = page.getByRole('progressbar', {name, exact: true})
    const actual = await bar.evaluate(el => [el.max, el.value, el.position])
    assert.deepEqual(actual, [100, 25, .25], `${name} must show 25 out of 100`)
  }

  await button(page, 'Remove').click()
  const snackbar = page.locator('.vera-snackbar').filter({hasText: 'Removed'})
  await snackbar.getByRole('status').waitFor()
  const undo = snackbar.getByRole('button', {name: 'Undo', exact: true})
  // Playwright's click would scroll an offscreen Undo into view, hiding this regression.
  const box = await undo.boundingBox()
  assert.ok(box, 'Undo must be laid out')
  const point = {x: box.x + box.width / 2, y: box.y + box.height / 2}
  assert.ok(await undo.evaluate((el, {x, y}) => document.querySelector('#viewport').scrollTop > 0 &&
    el.contains(document.elementFromPoint(x, y)), point), 'Undo must be clickable without scrolling back up')
  await page.mouse.click(point.x, point.y)
  await snackbar.waitFor({state: 'hidden'})
  assert.ok(await button(page, 'Remove').isEnabled())
  await exerciseBoardAndSurfaces(page)
}

async function exerciseBoardAndSurfaces(page) {
  const viewport = page.viewportSize()
  await page.setViewportSize({width: 360, height: 900})
  await openProgram(page, 'board-and-surfaces.vera', `import * as ui from "std/ui"
import * as gfx from "std/gfx"
import * as math from "std/math"
@jsonable class AppState { picked: number; corners: number; }
function init(): AppState { return {picked: 0, corners: 0}; }
function pick(state: AppState, v: number): AppState { state.picked = v; return state; }
function touch(state: AppState, p: gfx.Pointer): AppState {
  if (p.phase === "up" && p.x >= 0 && p.x < 6 && p.y >= 0 && p.y < 6) { state.corners = state.corners + 1; }
  return state;
}
function draw(state: AppState): gfx.Shape[] {
  let bad: number = math.sqrt(-1);
  let inf: number = math.pow(10, 400);
  let trigger: number = bad;
  if (state.picked === 700) { trigger = inf; }
  return [
    gfx.rect(0, 0, 6, 6, "#ff3300"),
    gfx.circle(bad, 20, 6, "ink"), gfx.roundRect(25, 1, 6, 6, bad, "ink"),
    gfx.line(72, 10, inf, 10, 4, "ink"),
    gfx.polygon([60, 25, 75, bad, 90, 25, 75, 38], "#00ff00"),
    gfx.group(15, 44, bad, 1, 1, [gfx.rect(0, 0, 6, 6, "ink")]),
    gfx.shadow(1, 1, bad, "ink", [gfx.rect(30, 44, 6, 6, "ink")]),
    gfx.repeat(2, 1, inf, 0, [gfx.rect(45, 44, 6, 6, "ink")]),
    gfx.moving("fade", bad, 25, 70, [gfx.rect(20, 65, 10, 10, "#ff0000")]),
    gfx.moving("fade", trigger, bad, 70, [gfx.rect(40, 65, 10, 10, "#ff0000")]),
    gfx.moving("fade", trigger, 65, 70, [gfx.rect(60, 65, 10, 10, "#ff0000")]),
    gfx.drift("right", "fast", [gfx.rect(0, 88, 10, 8, "#0000ff"), gfx.circle(bad, 82, 2, "ink")])
  ];
}
function view(state: AppState): ui.View {
  let calendar: ui.View[] = [
    ui.Text("body", "Mo"), ui.Text("body", "Tu"), ui.Text("body", "We"), ui.Text("body", "Th"),
    ui.Text("body", "Fr"), ui.Text("body", "Sa"), ui.Text("body", "Su"),
    ui.When(false, ui.Cell("default", "Unused", "pick", 0, true)), ui.Spacer("none")
  ];
  let board: ui.View[] = [];
  let medium: ui.View[] = [];
  let wide: ui.View[] = [];
  let i: number = 0;
  while (i < 40) {
    let label: string = ui.numberToString(i);
    if (i >= 1 && i <= 7) { calendar.push(ui.Cell("default", label, "pick", i, true)); }
    if (i >= 1 && i <= 10) { board.push(ui.Cell("default", label, "pick", i, true)); }
    if (i < 19) { medium.push(ui.Cell("default", label, "pick", i, true)); }
    wide.push(ui.Cell("default", label, "pick", i, true));
    i = i + 1;
  }
  if (state.picked === 39) { wide.push(ui.Cell("default", "N", "pick", 40, true)); }
  return ui.AppTheme("playful", "", [
    ui.Text("body", "Board and surfaces"), ui.Spacer("none"),
    ui.Text("body", "Picked " + ui.numberToString(state.picked)),
    ui.Grid("default", 7, calendar), ui.Row("default", board),
    ui.Row("default", [
      ui.Button("secondary", "First ordinary button", "pick", 1, true),
      ui.Button("secondary", "Second ordinary button", "pick", 2, true),
      ui.Button("secondary", "Third ordinary button", "pick", 3, true)
    ]),
    ui.Grid("default", 19, medium), ui.Grid("default", 40, wide),
    ui.Text("body", "Corner taps " + ui.numberToString(state.corners)),
    ui.Layers("default", 100, 100, [ui.Surface("clear", 100, 100, "draw", "", "touch")]),
    ui.Surface("clear", 100, 100, "draw", "", "touch"),
    ui.Column("default", [ui.Transform("default", [0, 0, 0, 0, 0, 700], 0, 40, [
      ui.Button("secondary", "Z", "pick", 700, true)
    ])]),
    ui.Grid("default", 1000000, [ui.Cell("default", "Small", "pick", 1, true)])
  ]);
}`)
  const grids = page.locator('.vera-grid')
  const calendar = await grids.first().evaluate(grid => {
    const rects = selector => [...grid.querySelectorAll(selector)].map(el => el.getBoundingClientRect())
    const weekdays = rects('.vera-text'), days = rects('.vera-cell')
    return {columns: days.map(day => weekdays.findIndex(header => Math.abs(header.left - day.left) < 1)),
      tops: days.map(day => day.top),
      extraSpace: grid.getBoundingClientRect().bottom - days.at(-1).bottom,
      fits: grid.scrollWidth === grid.clientWidth}
  })
  assert.deepEqual(calendar.columns, [2, 3, 4, 5, 6, 0, 1], 'both empty slots must keep their calendar positions')
  assert.ok(calendar.tops.slice(0, 5).every(top => top === calendar.tops[0]) &&
    calendar.tops[5] > calendar.tops[0] && calendar.tops[6] === calendar.tops[5], 'the sixth day starts the next week')
  assert.ok(calendar.fits && Math.abs(calendar.extraSpace) < 1, 'a fitting calendar must not reserve scrollbar space')

  const rows = page.locator('.vera-row')
  const board = await rows.first().evaluate(row => {
    const bounds = row.getBoundingClientRect()
    return [...row.querySelectorAll('button')].map(cell => {
      const {top, left, right, width} = cell.getBoundingClientRect()
      return {top, fits: width > 0 && left >= bounds.left - 1 && right <= bounds.right + 1}
    })
  })
  assert.equal(board.length, 10)
  assert.ok(board.every(cell => cell.fits && Math.abs(cell.top - board[0].top) < 1), 'all ten cells must fit on one row')
  const ordinaryTops = await rows.last().locator('button').evaluateAll(buttons => buttons.map(el => el.getBoundingClientRect().top))
  assert.ok(ordinaryTops[2] > ordinaryTops[0], 'ordinary buttons must still wrap on a narrow phone')
  const emptyGap = await page.getByText('Picked 0', {exact: true}).evaluate(el => {
    const heading = el.parentElement.firstElementChild
    return el.getBoundingClientRect().top - heading.getBoundingClientRect().bottom - parseFloat(getComputedStyle(el.parentElement).rowGap)
  })
  assert.ok(Math.abs(emptyGap) < 1, 'a none spacer outside Grid must not add another gap')

  for (const [index, count] of [[1, 19], [2, 40]]) {
    const grid = grids.nth(index)
    const labels = await grid.locator('button').evaluateAll(cells => cells.slice(10).map(cell => {
      const range = document.createRange()
      range.selectNodeContents(cell)
      const label = range.getBoundingClientRect(), box = cell.getBoundingClientRect()
      return range.getClientRects().length === 1 && label.left >= box.left + cell.clientLeft &&
        label.right <= box.right - cell.clientLeft && label.top >= box.top && label.bottom <= box.bottom
    }))
    assert.ok(labels.length === count - 10 && labels.every(Boolean), `${count} columns: all two-digit labels must fit`)
    await grid.scrollIntoViewIfNeeded()
    const lastCell = grid.getByRole('button', {name: String(count - 1), exact: true})
    await lastCell.focus()
    const {x, y, hit, scrolled, clearance} = await lastCell.evaluate(el => {
      const box = el.getBoundingClientRect(), grid = el.closest('.vera-grid')
      const x = box.x + box.width / 2, y = box.bottom - 2
      return {x, y, hit: [y, box.y + box.height / 2].every(at => el.contains(document.elementFromPoint(x, at))),
        scrolled: grid.scrollLeft > 0, clearance: grid.getBoundingClientRect().top + grid.clientHeight - box.bottom}
    })
    assert.ok(scrolled && hit, `${count} columns: focus must scroll the last cell into view and leave it clickable`)
    assert.ok(clearance >= 16, `${count} columns: an overlay scrollbar must have room below the cells`)
    await page.mouse.click(x, y)
    await rendered(page, `Picked ${count - 1}`)
  }
  const wide = grids.nth(2)
  const [first, last, next] = await wide.locator('button').evaluateAll(cells => [0, 39, 40].map(i => {
    const {left, top} = cells[i].getBoundingClientRect()
    return {left, top}
  }))
  assert.ok(last.top === first.top && last.left > first.left && next.top > first.top && next.left === first.left,
    'the 40th cell must be in the first row and the 41st must start the next row')
  assert.ok(await grids.last().locator('.vera-grid-tracks').evaluate(grid => getComputedStyle(grid).gridTemplateColumns.split(' ').length <= 550),
    'an oversized Grid must not create more tracks than the player can populate')

  await page.setViewportSize(viewport)
  // Read actual bitmap pixels in the fixture's square 100-by-100 surface coordinates.
  const pixels = (surface, points) => surface.evaluate((canvas, points) => {
    const ctx = canvas.getContext('2d')
    return points.map(([x, y]) => [...ctx.getImageData(Math.floor(x * canvas.width / 100),
      Math.floor(y * canvas.height / 100), 1, 1).data])
  }, points)
  const surfaces = page.getByRole('img', {name: 'Drawing surface', exact: true})
  try {
    await page.emulateMedia({reducedMotion: 'reduce'})
    for (const [index, placement] of ['layered', 'standalone'].entries()) {
      const surface = surfaces.nth(index)
      await surface.scrollIntoViewIfNeeded()
      const box = await surface.boundingBox()
      const point = {x: box.x + 2, y: box.y + 2}
      assert.ok(await surface.evaluate((el, {x, y}) => document.elementFromPoint(x, y) === el, point),
        `the ${placement} surface must receive hits in its drawn corner`)
      await page.mouse.click(point.x, point.y)
      await rendered(page, `Corner taps ${index + 1}`)
      await page.clock.runFor(32)
      const colors = await pixels(surface, [[3, 3], [75, 30], [5, 92], [2, 20], [28, 4], [66, 10], [75, 15],
        [18, 47], [33, 47], [48, 47], [1, 82]])
      assert.deepEqual(colors.slice(0, 3), [[255, 51, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255]],
        `the ${placement} surface must keep the corner, valid polygon vertices, and drift tile`)
      assert.ok(colors.slice(3).every(([, , , alpha]) => alpha === 0),
        `the ${placement} surface must not draw stray pixels from non-finite coordinates, sizes, or parameters`)
    }
  } finally { await page.emulateMedia({reducedMotion: 'no-preference'}) }

  const projected = button(page, 'Z')
  const projection = await projected.evaluate(el => {
    el.closest('.vera-transform').parentElement.scrollIntoView({block: 'center'})
    const {x, y, width, height} = el.getBoundingClientRect()
    const point = {x: x + width / 2, y: y + height / 2}
    return {point, scale: width / el.offsetWidth, hit: el.contains(document.elementFromPoint(point.x, point.y))}
  })
  assert.ok(projection.hit && Math.abs(projection.scale - 4.5) < .02,
    'at Z=700 a flat button must still be on screen and project at 900 / (900 - 700) scale')

  const surface = surfaces.first()
  const driftRow = () => surface.evaluate(canvas => [...canvas.getContext('2d')
    .getImageData(0, Math.floor(canvas.height * .92), canvas.width, 1).data])
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000))
  try {
    await page.mouse.click(projection.point.x, projection.point.y)
    await rendered(page, 'Picked 700')
    await page.clock.runFor(100)
    const [[, , , stable], [, , , atRest], [, , , fading]] = await pixels(surface, [[25, 70], [45, 70], [65, 70]])
    assert.ok(fading > 0 && fading < 255, 'changing the trigger from NaN to infinity must play the finite-pivot part')
    assert.equal(stable, 255, 'an unchanged NaN trigger must not restart its part')
    assert.equal(atRest, 255, 'a moving part with a non-finite pivot must draw at rest')
    const row = await driftRow()
    await page.clock.runFor(220)
    const later = await driftRow()
    assert.ok(row.includes(255) && later.includes(255), 'the moving drift tile must stay visible')
    assert.notDeepEqual(later, row, 'the drift tile must still move with the clock')
  } finally { await page.clock.resume() }
}

async function exerciseHistory(page, base) {
  await exerciseHistoryPrompt(page, base)
  const lab = page.locator('#decisions'), cloud = page.locator('#cloud-runner'), local = page.locator('#local-runner')
  await page.goto(base + '?run=missing')
  await lab.getByText('Newest program').waitFor()
  assert.equal(await page.inputValue('#history'), newer)
  assert.equal(await local.isVisible(), false)
  await page.selectOption('#history', older)
  await lab.getByText(earlierPrompt).waitFor()
  assert.ok(await cloud.isVisible() && await local.isVisible())
  await page.fill('#prompt', 'Edited locally')
  await withHeldResponse(page, stateURL, req => new URL(req.url()).searchParams.get('selected') === cancelled, async held => {
    await page.selectOption('#history', cancelled)
    await held()
    assert.equal(new URL(page.url()).searchParams.get('run'), cancelled)
    assert.equal(await cloud.isVisible(), false, 'do not offer playback from the previous history row')
    assert.equal(await local.isVisible(), false)
  })
  await page.locator('#notes').getByText(/Request generation: cancelled/).waitFor()
  await page.selectOption('#history', older)
  await lab.getByText(earlierPrompt).waitFor()
  assert.equal(await page.inputValue('#prompt'), earlierPrompt, 'returning through a promptless row restores the saved request')

  await page.click('#player')
  await page.waitForURL(url => url.pathname === '/runner')
  const back = page.getByRole('link', {name: 'Back to the lab'})
  await rendered(page, 'Ready')
  assert.ok(await page.locator('#reset').isDisabled(), 'opening the general player link must not start a saved program')
  await exerciseUploadLimit(page)
  await back.click()
  await lab.getByText(earlierPrompt).waitFor()
  assert.equal(new URL(page.url()).searchParams.get('run'), older)
  assert.equal(await page.inputValue('#history'), older)
  assert.equal(await page.inputValue('#prompt'), earlierPrompt)
}

async function exerciseHistoryPrompt(page, base) {
  const response = await page.request.get(base + 'api/state')
  assert.ok(response.ok())
  let snapshot = {...await response.json(), promptGeneration: null}
  let otherSnapshot = snapshot
  let runTime = Number(newer.slice(0, 13)) + 1
  const withRun = (prompt, notice, busy = false) => {
    const startedAt = runTime++
    const row = {...snapshot.history[0], id: `${startedAt}-00000001`, startedAt: new Date(startedAt).toISOString(), prompt,
      promptGeneration: null, paths: {cloud: {status: busy ? 'running' : 'complete', note: prompt}, local: {status: 'skipped'}}}
    return {...snapshot, busy, notice, history: [row, ...snapshot.history]}
  }
  const readState = route => route.fulfill({json: snapshot})
  const prompt = page.locator('#prompt')
  const poll = async () => {
    await page.clock.fastForward(1000)
    await rendered(page, snapshot.notice)
  }
  await page.route(stateURL, readState)
  try {
    await page.goto(base)
    await page.locator('#decisions').getByText('Newest program').waitFor()
    const other = await page.context().newPage()
    const remotePrompt = 'Request from another tab'
    try {
      await other.route(stateURL, route => route.fulfill({json: otherSnapshot}))
      // Submit from a second tab without letting the request reach the generator.
      await other.route('**/api/run', async route => {
        otherSnapshot = withRun(route.request().postDataJSON().prompt, 'Second tab is generating', true)
        await route.fulfill({status: 202, json: {ok: true}})
      })
      await other.goto(base)
      await other.fill('#prompt', remotePrompt)
      await other.click('#run')
      await rendered(other, 'Second tab is generating')
    } finally { await other.close() }

    await page.bringToFront()
    await prompt.focus()
    assert.ok(await prompt.evaluate(el => el === document.activeElement))
    // Deliver the busy poll only after Request has gained focus, before it gets disabled.
    snapshot = otherSnapshot
    await poll()
    assert.equal(await prompt.inputValue(), 'Newest program')
    assert.ok(await prompt.isDisabled())
    await prompt.blur()
    const [running, ...history] = snapshot.history
    const finished = {...running, paths: {...running.paths, cloud: {...running.paths.cloud, status: 'complete'}}}
    snapshot = {...snapshot, busy: false, notice: 'Second tab finished', history: [finished, ...history]}
    await poll()
    assert.equal(await prompt.inputValue(), remotePrompt)

    await prompt.fill('Unsaved edit')
    await prompt.blur()
    snapshot = withRun('New request while editing', 'New results while editing')
    await poll()
    assert.equal(await prompt.inputValue(), 'Unsaved edit')

    snapshot = {...snapshot, notice: 'Random draft ready',
      promptGeneration: {...randomDraft, createdAt: new Date(runTime).toISOString()}}
    await page.reload()
    await rendered(page, snapshot.notice)
    assert.equal(await prompt.inputValue(), randomDraft.prompt)
    snapshot = withRun('New request while drafting', 'New results while drafting')
    await poll()
    assert.equal(await prompt.inputValue(), randomDraft.prompt)

    // The state API only includes full details for the selected run.
    const autoHistory = await Promise.all([cancelled, older].map(async id => {
      const response = await page.request.get(base + 'api/state?selected=' + id)
      assert.ok(response.ok())
      const row = (await response.json()).history.find(row => row.id === id)
      assert.ok(row, `Missing history fixture: ${id}`)
      return row
    }))
    // Selecting the latest, promptless Auto run follows history without restoring any text.
    snapshot = {...snapshot, promptGeneration: null, history: autoHistory}
    await page.goto(base + '?run=' + older)
    await page.locator('#decisions').getByText(earlierPrompt).waitFor()
    await page.selectOption('#history', cancelled)
    await page.locator('#notes').getByText(/Request generation: cancelled/).waitFor()
    assert.equal(new URL(page.url()).searchParams.has('run'), false)
    assert.equal(await prompt.inputValue(), '')

    const randomURL = '**/api/random'
    const acceptRandom = async route => {
      snapshot = {...snapshot, notice: 'Random draft ready after Auto',
        promptGeneration: {...randomDraft, createdAt: new Date(runTime++).toISOString()}}
      await route.fulfill({status: 202, json: {ok: true}})
    }
    await page.route(randomURL, acceptRandom)
    try {
      await page.click('#random')
      await rendered(page, 'Random draft ready after Auto')
      assert.equal(await prompt.inputValue(), randomDraft.prompt)

      snapshot = withRun(remotePrompt, 'Another tab finished after Random')
      await poll()
      assert.equal(await page.inputValue('#history'), snapshot.history[0].id)
      assert.equal(await prompt.inputValue(), randomDraft.prompt, 'following a new run must not replace the accepted Random draft')

      snapshot = {...snapshot, history: [], promptGeneration: null, notice: 'Empty lab'}
      await page.reload()
      await rendered(page, snapshot.notice)
      await page.click('#random')
      await rendered(page, 'Random draft ready after Auto')
      const provenance = page.getByRole('link', {name: /Draft request and novelty provenance/})
      await provenance.focus()
      const link = await provenance.elementHandle()
      // Change status only to signal that the heartbeat with identical Notes data was rendered.
      snapshot = {...snapshot, notice: 'Empty lab heartbeat received'}
      await poll()
      assert.ok(await link.evaluate(el => el === document.activeElement), 'an unchanged draft provenance link must keep focus')
    } finally { await page.unroute(randomURL, acceptRandom) }
  } finally { await page.unroute(stateURL, readState) }
}

async function exerciseUploadLimit(page) {
  const prefix = program + '\n// '
  const padding = 256 * 1024 - Buffer.byteLength(prefix)
  const boundary = prefix + 'é'.repeat(Math.floor(padding / 2)) + ' '.repeat(padding % 2)
  await openProgram(page, 'boundary.vera', boundary)
  await rendered(page, ':17:0')

  await page.click('[data-example=counter]')
  await rendered(page, '7')
  await button(page, 'Add').click()
  await rendered(page, '8')
  await page.locator('#file').setInputFiles({name: 'oversized.vera', mimeType: 'text/plain', buffer: Buffer.from(boundary + ' ')})
  await page.locator('#status.error').filter({hasText: /^Program source exceeds 256 KiB$/}).waitFor()
  await rendered(page, '8')
  await button(page, 'Add').click()
  await rendered(page, '9')
  await page.click('#reset')
  await rendered(page, 'Running: Counter')
  await rendered(page, '7')
}

async function overrideLabState(page, patch) {
  const handler = async route => {
    const response = await route.fetch()
    await route.fulfill({response, json: {...await response.json(), ...patch}})
  }
  await page.route(stateURL, handler)
  return () => page.unrouteAll({behavior: 'wait'})
}

async function exerciseAuto(page) {
  const restore = await overrideLabState(page, {auto: true, busy: true, canStop: true})
  try {
    await page.clock.fastForward(1000)
    await rendered(page, 'Auto mode on')
    const labURL = page.url()
    for (const [link, result] of [['#cloud-runner', ':17:0'], ['#local-runner', ':11:0'], ['#player', '7']]) {
      const [player] = await Promise.all([page.context().waitForEvent('page'), page.locator(link).click()])
      try {
        if (result === '7') await player.click('[data-example=counter]')
        await rendered(player, result)
        assert.equal(page.url(), labURL)
        const heartbeat = page.waitForResponse(res => res.url().includes('/api/state?selected=' + older))
        await page.clock.fastForward(1000)
        assert.ok((await heartbeat).ok())
      } finally { await player.close() }
    }
  } finally {
    await restore()
    await page.clock.fastForward(1000)
  }
  await rendered(page, 'Auto mode off')
}

async function exerciseAutoPrompt(page, base) {
  const autoRow = (offset, prompt, status) => {
    const ms = Number(randomDraft.id.slice(0, 13)) + offset
    return {id: `${ms}-00000001`, startedAt: new Date(ms).toISOString(), selector: 'cortex', prompt,
      finishedAt: status === 'generating' ? undefined : new Date(ms + 1).toISOString(),
      promptGeneration: {id: `${ms}-00000002`, mode: 'auto', status, attemptCount: 1},
      paths: {cloud: {status: {complete: 'complete', generating: 'pending', cancelled: 'interrupted'}[status]}, local: {status: 'skipped'}}}
  }
  const foreign = autoRow(1, 'Auto request accepted in another tab', 'complete')
  const waiting = autoRow(2, '', 'generating'), stopped = autoRow(2, '', 'cancelled')
  const accepted = autoRow(3, 'Our fast accepted Auto request', 'complete'), next = autoRow(4, '', 'generating')
  const response = await page.request.get(base + 'api/state')
  assert.ok(response.ok())
  const {history} = await response.json()
  const patch = {history, promptGeneration: randomDraft, notice: 'Draft before Auto'}
  const restore = await overrideLabState(page, patch)
  try {
    await page.route('**/api/run', route => {
      const first = patch.history === history
      // The tab did not poll between the foreign Auto finishing and its own POST.
      Object.assign(patch, {auto: true, busy: true, canStop: true,
        history: first ? [waiting, foreign, ...history] : [next, accepted, ...patch.history],
        promptGeneration: first ? waiting.promptGeneration : next.promptGeneration,
        notice: first ? 'Own Auto is waiting for a request' : 'Own Auto advanced to the next request'})
      return route.fulfill({status: 202, json: {ok: true, autoRunId: first ? waiting.id : accepted.id}})
    })
    await page.route('**/api/stop', route => {
      Object.assign(patch, {auto: false, busy: false, canStop: false, history: [stopped, foreign, ...history],
        promptGeneration: stopped.promptGeneration, notice: 'Own Auto stopped before accepting a request'})
      return route.fulfill({json: {ok: true}})
    })
    await page.goto(base)
    await rendered(page, patch.notice)
    assert.equal(await page.inputValue('#prompt'), randomDraft.prompt)

    await page.click('#auto')
    await rendered(page, 'Own Auto is waiting for a request')
    await page.locator('#stop:enabled').waitFor()
    assert.equal(await page.inputValue('#prompt'), randomDraft.prompt, 'unseen foreign Auto must not take over the draft')
    await page.click('#stop')
    await rendered(page, 'Own Auto stopped before accepting a request')
    assert.equal(await page.inputValue('#prompt'), randomDraft.prompt, 'stopping promptless Auto must preserve the draft')
    assert.equal(await page.getAttribute('#player', 'target'), '_blank', 'the preserved draft must still keep the lab open')

    await page.click('#auto')
    await rendered(page, 'Own Auto advanced to the next request')
    await page.locator('#stop:enabled').waitFor()
    assert.equal(await page.inputValue('#prompt'), accepted.prompt, 'follow the accepted first run even if a newer one is empty')
  } finally { await restore() }
}

async function main() {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'vera-browser-'))
  const selector = process.env.VERA_SELECTOR
  let app, browser, port = 0
  async function start(mode) {
    if (app) await new Promise(resolve => app.server.close(resolve))
    process.env.VERA_SELECTOR = mode
    app = createPlayground({output, runPath: () => assert.fail('Playback must not generate a program')})
    await new Promise(resolve => app.server.listen(port, '127.0.0.1', resolve))
    port = app.server.address().port
  }
  try {
    await save(output, older, earlierPrompt, 'cloud', {cloud: program, local: program.replace('picked: 17', 'picked: 11')})
    await save(output, cancelled, '', 'cortex', {}, {id: cancelled, mode: 'auto', status: 'cancelled', attemptCount: 1})
    await save(output, newer, 'Newest program', 'cortex', {cloud: program})
    const prompts = path.join(output, 'prompt-generations')
    await fs.mkdir(prompts)
    await fs.writeFile(path.join(prompts, randomDraft.id + '.json'), JSON.stringify({...randomDraft, attempts: []}))
    await start('')
    browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH})
    const context = await browser.newContext({viewport: {width: 1100, height: 1100}, reducedMotion: 'no-preference'})
    context.setDefaultTimeout(10000)
    const errors = [], generationRequests = []
    context.on('page', page => page.on('pageerror', error => errors.push(error.message)))
    // Fail closed even if an accidental submit would reach a configured model before runPath.
    await context.route(/\/api\/(?:run|random)(?:\?|$)/, route => {
      generationRequests.push(route.request().url())
      return route.abort()
    })
    const page = await context.newPage()
    await page.clock.install()
    const base = `http://127.0.0.1:${port}/`
    await exerciseHistory(page, base)
    await exerciseAuto(page)
    await exerciseAutoPrompt(page, base)

    // Start from a lab with an unused Random draft, without contacting a writer.
    const draftState = {promptGeneration: randomDraft}
    const restore = await overrideLabState(page, draftState)
    await page.goto(base)
    await page.locator('#decisions').getByText('Newest program').waitFor()
    assert.equal(await page.inputValue('#prompt'), randomDraft.prompt)
    // After stopping a second Random, only the open editor still holds the first draft.
    draftState.promptGeneration = {mode: 'manual', status: 'cancelled', id: cancelled, attemptCount: 1}
    draftState.notice = 'Second Random stopped'
    await page.clock.fastForward(1000)
    await page.locator('#status').filter({hasText: draftState.notice}).waitFor()
    const [player] = await Promise.all([page.context().waitForEvent('page'), page.click('#cloud-runner')])
    try {
      await rendered(player, ':17:0')
      assert.equal(page.url(), base)
      assert.equal(await page.inputValue('#prompt'), randomDraft.prompt)
    } finally { await player.close() }
    draftState.promptGeneration = randomDraft
    delete draftState.notice
    await page.selectOption('#history', older)
    await page.locator('#decisions').getByText(earlierPrompt).waitFor()
    await page.click('#cloud-runner')
    await rendered(page, ':17:0')
    await rendered(page, 'Running: Cloud result')
    await exercise(page)
    await start('cortex')
    await page.click('#reset')
    await rendered(page, ':17:0')
    await page.click('.vera-surface[data-interactive] canvas')
    await rendered(page, ':17:1')

    // On return the explicitly pinned run wins, but the unused draft is still offered.
    await page.click('.runner-back-link')
    await page.locator('#decisions').getByText(earlierPrompt).waitFor()
    const draftLink = page.getByRole('link', {name: /Draft request and novelty provenance/})
    await draftLink.waitFor()
    assert.equal(await draftLink.getAttribute('href'), `/prompts/${randomDraft.id}.json`)
    const provenance = await page.request.get(new URL(await draftLink.getAttribute('href'), base).href)
    assert.equal((await provenance.json()).prompt, randomDraft.prompt)
    assert.equal(await page.inputValue('#history'), older)
    assert.equal(await page.inputValue('#prompt'), earlierPrompt)
    assert.equal(await page.textContent('#run-label'), 'Generate program')
    await restore()

    await page.click('#local-runner')
    await rendered(page, ':11:0')
    await rendered(page, 'Running: Local result')
    await start('cortex')
    await page.click('.vera-surface[data-interactive] canvas')
    await page.locator('#status.error').filter({hasText: 'session ended'}).waitFor()
    await page.click('[data-example=counter]')
    await button(page, 'Add').click()
    await rendered(page, '8')
    await exerciseForm(page)
    await exerciseFigures(page)

    await page.click('.runner-back-link')
    await page.locator('#decisions').getByText(earlierPrompt).waitFor()
    assert.equal(await page.inputValue('#history'), older)
    await page.selectOption('#history', newer)
    await page.locator('#decisions').getByText('Newest program').waitFor()
    assert.equal(new URL(page.url()).searchParams.has('run'), false)
    assert.deepEqual(generationRequests, [])
    assert.deepEqual(errors, [])
    console.log('Browser: saved Cloud/Local VM, history, Auto, text and control races, timer, gestures, Snackbar and figures passed')
  } finally {
    if (selector === undefined) delete process.env.VERA_SELECTOR
    else process.env.VERA_SELECTOR = selector
    await browser?.close()
    if (app) await new Promise(resolve => app.server.close(resolve))
    await fs.rm(output, {recursive: true, force: true})
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
