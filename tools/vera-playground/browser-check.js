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
import * as time from "std/time"
@jsonable class AppState {
  note: string; left: string; right: string; mixed: string; amount: number; result: string;
  units: number; express: boolean; shipping: number;
  day: number; minute: number; limit: number; count: number;
}
function init(): AppState {
  return {note: "previous entry", left: "previous left", right: "", mixed: "previous mixed", amount: 5, result: "Unsaved",
    units: 5, express: false, shipping: 0, day: 19782, minute: 540, limit: 5, count: 2};
}
function edit(state: AppState, value: string): AppState { state.note = value; return state; }
function editLeft(state: AppState, value: string): AppState { state.left = value; return state; }
function editRight(state: AppState, value: string): AppState { state.right = value; return state; }
function editMixed(state: AppState, value: string): AppState { state.mixed = value; return state; }
function setAmount(state: AppState, value: number): AppState { state.amount = value; return state; }
function save(state: AppState, v: number): AppState { state.result = "Saved: " + state.note; return state; }
function saveSide(state: AppState, v: number): AppState {
  if (v === 1) { state.result = "Saved left: " + state.left; }
  else { state.result = "Saved right: " + state.right; }
  return state;
}
function setUnits(state: AppState, v: number): AppState { state.units = v; return state; }
function setExpress(state: AppState, v: boolean): AppState { state.express = v; return state; }
function setShipping(state: AppState, v: number): AppState { state.shipping = v; return state; }
function saveMixed(state: AppState, v: number): AppState {
  state.result = "Saved mixed: " + state.mixed + " x" + ui.numberToString(state.units);
  if (state.express) { state.result = state.result + " express"; }
  if (state.shipping === 1) { state.result = state.result + " by air"; }
  return state;
}
function setDay(state: AppState, v: number): AppState {
  state.day = v;
  if (v === 19783) { state.day = time.atLocalTime(0, 1440); }
  return state;
}
function setMinute(state: AppState, v: number): AppState { state.minute = v; return state; }
function setLimit(state: AppState, v: number): AppState {
  state.limit = v;
  if (v === 8) { state.limit = time.atLocalTime(0, 1440); }
  return state;
}
function setCount(state: AppState, v: number): AppState { state.count = v; return state; }
function saveWindow(state: AppState, v: number): AppState {
  state.result = "Saved window: " + ui.dateToString(state.day) + " at " + ui.numberToString(state.minute);
  return state;
}
function saveCounts(state: AppState, v: number): AppState {
  state.result = "Saved counts: " + ui.numberToString(state.limit) + " / " + ui.numberToString(state.count);
  return state;
}
function check(state: AppState, v: number): AppState { state.result = "Checked: " + state.result; return state; }
function view(state: AppState): ui.View {
  let shippingLabel: string = "Shipping";
  if (state.shipping === 1) { shippingLabel = "Shipping by air"; }
  return ui.Screen("form scopes", [
    ui.Text("body", state.result),
    ui.Column("default", [
      ui.Card("surface", [ui.TextField("default", "Entry", state.note, "edit"),
        ui.Button("secondary", "Save entry", "save", 0, true)]),
      ui.Button("primary", "Save", "save", 0, true)
    ]),
    ui.Section("content", "", "", [
      ui.Row("compact", [ui.TextField("default", "Left", state.left, "editLeft"),
        ui.Button("primary", "Save left", "saveSide", 1, true)]),
      ui.Row("compact", [ui.TextField("default", "Right", state.right, "editRight"),
        ui.Button("primary", "Save right", "saveSide", 2, true)])
    ]),
    ui.Section("content", "", "", [
      ui.TextField("default", "Mixed", state.mixed, "editMixed"),
      ui.Slider("default", "Units", state.units, 1, 10, "setUnits"),
      ui.Checkbox("default", "Express", state.express, "setExpress"),
      ui.Select("default", shippingLabel, ["Road", "Air"], state.shipping, "setShipping"),
      ui.Row("compact", [ui.NumberField("default", "Quantity", state.amount, 0, 10, "setAmount"),
        ui.Button("primary", "Save mixed", "saveMixed", 3, true),
        ui.Button("secondary", "Save summary", "saveMixed", 3, true)])
    ]),
    ui.Section("content", "", "", [
      ui.DateField("default", "Window date", state.day, "setDay"),
      ui.Row("compact", [ui.TimeField("default", "Window time", state.minute, "setMinute"),
        ui.Button("primary", "Save window", "saveWindow", 5, true)])
    ]),
    ui.Section("content", "", "", [
      ui.NumberField("default", "Limit", state.limit, 0, 10, "setLimit"),
      ui.Row("compact", [ui.NumberField("default", "Count", state.count, 0, 10, "setCount"),
        ui.Button("primary", "Save counts", "saveCounts", 6, true)])
    ]),
    ui.Section("content", "", "", [ui.Button("secondary", "Check", "check", 4, true)])
  ]);
}`

const figuresProgram = (pushNotifications = false) => `import * as ui from "std/ui"
@jsonable class AppState { removed: boolean; dismissed: boolean; percent: number; }
function init(): AppState { return {removed: false, dismissed: false, percent: 12.5}; }
function remove(state: AppState, v: number): AppState { state.removed = true; return state; }
function undo(state: AppState, v: number): AppState { state.removed = false; return state; }
function dismiss(state: AppState, v: number): AppState { state.dismissed = true; return state; }
function setPercent(state: AppState, v: number): AppState { state.percent = v; return state; }
function view(state: AppState): ui.View {
  let total: number = 100 + 100 * 0.19;
  let content: ui.View[] = [
    ui.Slider("default", "Percentage " + ui.numberToString(state.percent), state.percent, 0, 100, "setPercent"),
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
  ];${pushNotifications ? `
  if (state.removed) { content.push(ui.Snackbar("default", "Removed", "Undo", "undo")); }
  if (!state.dismissed) { content.push(ui.Snackbar("default", "Reminder", "Dismiss", "dismiss")); }` : `
  content.push(ui.When(state.removed, ui.Snackbar("default", "Removed", "Undo", "undo")));
  content.push(ui.When(!state.dismissed, ui.Snackbar("default", "Reminder", "Dismiss", "dismiss")));`}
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
    const touchPoint = (id, x, y = 0.5) => ({id, x: box.x + box.width * x, y: box.y + box.height * y})
    const a = touchPoint(1, 1 / 3), b = touchPoint(2, 2 / 3)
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

    await editNote(page, field, 'sweep', '0:2')
    inputs.length = 0
    await picture.scrollIntoViewIfNeeded()
    box = await picture.boundingBox()
    const startA = touchPoint(1, 1 / 3), startB = touchPoint(2, 2 / 3)
    const earlyA = touchPoint(1, 1 / 4)
    const lastA = touchPoint(1, 1 / 5, 1 / 4), lastB = touchPoint(2, 4 / 5, 3 / 4)
    const assertPoint = (value, id, point) => {
      assert.equal(value?.id, id)
      assert.ok(Math.abs(value.x - (point.x - box.x) * 100 / box.width) < 1 &&
        Math.abs(value.y - (point.y - box.y) * 32 / box.height) < 1,
      `wrong ${value.phase} coordinates for contact ${id}: (${value.x}, ${value.y})`)
    }
    const observed = await picture.evaluateHandle(canvas => {
      const moves = []
      const track = event => moves.push(event.pointerId)
      canvas.addEventListener('pointermove', track)
      return {moves, stop: () => canvas.removeEventListener('pointermove', track)}
    })
    try {
      await withHeldResponse(page, inputURL, req => req.postDataJSON().value?.phase === 'down', async (held, release) => {
        await touch('touchStart', [startA])
        await held()
        await touch('touchMove', [earlyA])
        await touch('touchStart', [earlyA, startB])
        let first, second = startB
        for (let i = 1; i <= 8; i++) {
          first = touchPoint(1, 1 / 3, 0.5 + i / 40)
          await touch('touchMove', [first, second])
          second = touchPoint(2, 2 / 3, 0.5 - i / 40)
          await touch('touchMove', [first, second])
        }
        await touch('touchMove', [first, lastB])
        await touch('touchMove', [lastA, lastB])
        await touch('touchEnd', [])
        assert.deepEqual(inputs.map(value => value.phase), ['down'])
        release()
        await rendered(page, 'sweep:0:4') // Both releases ran in the VM.
      })
      const domMoves = await observed.evaluate(({moves}) => moves)
      assert.ok(domMoves.filter((id, i) => i > 0 && id !== domMoves[i - 1]).length >= 8,
        'Chromium must deliver an interleaved burst while the response is held')
      assert.deepEqual(inputs.map(value => value.phase), ['down', 'move', 'down', 'move', 'move', 'up', 'up'],
        'keep only one move per contact within each run, without crossing the second down')
      const [downA, early, downB, ...tail] = inputs
      assert.notEqual(downA.id, downB.id)
      const moves = tail.slice(0, 2), ups = tail.slice(2)
      assert.deepEqual(moves.map(value => value.id), [downA.id, downB.id].sort(
        (a, b) => domMoves.lastIndexOf(a) - domMoves.lastIndexOf(b)))
      assertPoint(early, downA.id, earlyA)
      for (const [id, point] of [[downA.id, lastA], [downB.id, lastB]]) {
        assertPoint(moves.find(value => value.id === id), id, point)
        assertPoint(ups.find(value => value.id === id), id, point)
      }
    } finally {
      await observed.evaluate(({stop}) => stop())
      await observed.dispose()
    }

    inputs.length = 0
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000))
    const points = [startA, startB]
    const moveBoth = async i => {
      // In each slot A moves first, then B, so arrival order alone always favors A.
      points[0] = touchPoint(1, 1 / 3, 0.5 + i / 30)
      await touch('touchMove', points)
      points[1] = touchPoint(2, 2 / 3, 0.5 - i / 30)
      await touch('touchMove', points)
    }
    const nextMove = () => page.waitForRequest(req => req.url().endsWith('/api/player/input') &&
      req.postDataJSON().value?.phase === 'move')
    let ids, pending, beforeAction
    try {
      await withHeldResponse(page, inputURL, req => req.postDataJSON().value?.phase === 'down', async (held, release) => {
        await touch('touchStart', [startA])
        await held()
        await touch('touchStart', points)
        await moveBoth(1)
        const sent = nextMove()
        release()
        await sent
      })
      assert.deepEqual(inputs.map(value => value.phase), ['down', 'down', 'move'])
      ids = inputs.slice(0, 2).map(value => value.id)
      assert.notEqual(ids[0], ids[1])
      assertPoint(inputs[2], ids[0], points[0])
      for (let i = 2; i <= 4; i++) {
        await moveBoth(i)
        const sent = nextMove()
        await page.clock.runFor(34)
        const {value} = (await sent).postDataJSON()
        const contact = value.id === ids[0] ? 0 : 1
        assertPoint(value, ids[contact], points[contact])
      }
      assert.deepEqual(inputs.slice(2).map(value => value.id).sort(), [...ids, ...ids].sort(),
        'both contacts must receive intermediate moves while the A-then-B stream is still active')

      // A discrete action separates the last pending sample from newer samples of the same contact.
      pending = inputs.at(-1).id === ids[0] ? 1 : 0
      beforeAction = points[pending]
      await button(page, 'Save').press('Enter')
      await moveBoth(5)
      await touch('touchEnd', [])
    } finally { await page.clock.resume() }
    await rendered(page, 'sweep:0:6')
    const tail = inputs.slice(6)
    assert.deepEqual(tail.map(value => value?.phase ?? value), ['move', 0, 'move', 'move', 'up', 'up'])
    assertPoint(tail[0], ids[pending], beforeAction)
    for (const [i, id] of ids.entries()) assertPoint(tail[2 + i], id, points[i])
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

    let frameReads = 0
    const observeFrame = request => { if (request.url().endsWith('/api/player/frame')) frameReads++ }
    page.on('request', observeFrame)
    const {Worker} = require('node:worker_threads')
    const send = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (data) {
      if (data.event?.value === 10) void this.terminate()
      else return send.call(this, data)
    }
    try {
      await button(page, 'Add').click()
      await rendered(page, 'Program worker stopped; check Node.js and TypeScript. Select Reset to start again.')
    } finally { Worker.prototype.postMessage = send }
    await page.locator('#reset').click()
    await button(page, 'Navigate').waitFor()
    page.off('request', observeFrame)
    assert.equal(frameReads, 0, 'A stopped worker must not be asked for a recovery frame')

    await exerciseLostEditResponse(page, inputs, withLostInputResponse)
    await exerciseSliderGestures(page, inputs, withLostInputResponse)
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

  const draftMessage = 'The edit was not confirmed. Change it or press Escape to restore the accepted value.'
  const screenChange = source.replace('state.note === "switch screen"', 'state.picked === 18')
  const shellScreenChange = screenChange
    .replace('return ui.Screen(screen, [', 'return ui.Column("default", [')
    .replace('ui.Text("body", state.trace)', 'ui.Screen(screen, [ui.Text("body", "Active screen: " + screen)])')
  for (const [scenario, fixture, accepted, keepDraft] of [
    ['enter', program, 'accepted', true],
    ['blur', program, 'accepted', true],
    ['replacement', program.replace('state.picked = v; return state;',
      'state.picked = v; if (v === 18) { state.note = "Default entry"; } return state;'), 'Default entry', false],
    ['screen-change', screenChange, 'accepted', false],
    ['shell-screen-change', shellScreenChange, 'accepted', true],
    ['binding-change', source.replace('state.note === "rebind editor"', 'state.picked === 18'), 'accepted', false],
  ]) {
    inputs.length = 0
    const name = `lost-slider-${scenario}.vera`
    await openProgram(page, name, fixture)
    await editNote(page, field, 'accepted', '17:0')
    if (scenario === 'shell-screen-change') await rendered(page, 'Active screen: original')
    await withLostInputResponse(value => value === 18, () => slider.press('ArrowRight'), async (response, drop) => {
      assert.equal(response.status(), 200)
      await field.fill('older draft')
      await field.press('Enter')
      await field.fill('queued draft')
      if (scenario !== 'blur') await field.press('Enter')
      await save.click() // Blur commits the latest draft in the blur case; Save also queues behind it.
      assert.deepEqual(inputs, ['accepted', 18])
      drop()
      await rendered(page, `${accepted}:18:0`)
      if (scenario === 'shell-screen-change') await rendered(page, 'Active screen: next')
      if (keepDraft) {
        await page.locator('#status.error').filter({hasText: draftMessage}).waitFor()
        const issue = await field.getAttribute('aria-describedby')
        assert.equal(await page.locator(`#${issue}`).textContent(), draftMessage)
      } else await rendered(page, `Running: ${name}`)
      assert.equal(await field.inputValue(), keepDraft ? 'queued draft' : accepted, scenario)
      assert.equal(await field.getAttribute('aria-invalid'), keepDraft ? 'true' : null, scenario)
    })
    if (keepDraft) await save.click()
    await slider.press('End') // Drain any edits or actions that slipped through recovery.
    await rendered(page, `${accepted}:36:0`)
    assert.deepEqual(inputs, ['accepted', 18, 36], 'neither the queued edits nor Save may be sent')
    if (scenario === 'enter') {
      await editNote(page, field, 'corrected after reconnect', '36:0')
      assert.deepEqual(inputs, ['accepted', 18, 36, 'corrected after reconnect'])
    } else if (keepDraft) {
      assert.equal(await field.inputValue(), 'queued draft')
      await field.press('Escape')
      assert.equal(await field.inputValue(), accepted)
      assert.equal(await field.getAttribute('aria-invalid'), null)
      await save.click()
      await rendered(page, 'accepted:0:0')
      assert.deepEqual(inputs, ['accepted', 18, 36, 0], 'Escape restores the accepted value without submitting')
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

async function exerciseSliderGestures(page, inputs, withLostInputResponse) {
  const units = page.getByRole('slider', {name: 'Units', exact: true})
  const left = page.getByRole('textbox', {name: 'Left', exact: true})
  const check = button(page, 'Check')
  const source = formScopesProgram
    .replace('    ui.Text("body", state.result),', '$&\n    ui.Text("body", "Committed units: " + ui.numberToString(state.units)),')
    .replace('function view(state: AppState): ui.View {', `$&
  let maxUnits: number = 10;
  if (state.result === "Checked: Unsaved") { maxUnits = 11; }`)
    .replace('state.units, 1, 10, "setUnits"', 'state.units, 1, maxUnits, "setUnits"')
  const committed = value => rendered(page, `Committed units: ${value}`)
  const limit = page.getByRole('textbox', {name: 'Limit', exact: true})
  const oversized = 'x'.repeat(4097)
  const rejectLimit = async () => {
    await limit.fill('8')
    await limit.press('Enter')
  }
  const recovered = () => page.locator('#notice').filter({hasText: 'Program error'}).waitFor()
  async function moveThumb(toEnd) {
    const {x, y, width, height} = await units.boundingBox()
    await page.mouse.move(x + (toEnd ? width - 1 : 1), y + height / 2)
  }

  inputs.length = 0
  for (const gesture of ['repeat', 'drag']) {
    const drag = gesture === 'drag'
    const samples = drag ? [1, 10, 1] : [6, 7, 8]
    const step = async (expected, index = 0) => {
      if (drag) await moveThumb(index === 0)
      else await page.keyboard.down('ArrowRight') // Repeats without a keyup.
      assert.equal(await units.inputValue(), String(expected))
    }
    const hold = async exercise => {
      await units.scrollIntoViewIfNeeded()
      if (drag) {
        await moveThumb(false)
        await page.mouse.down()
      } else {
        await units.focus()
        await page.keyboard.down('ArrowRight')
      }
      try {
        assert.equal(await units.inputValue(), String(samples[0]))
        await exercise()
      } finally {
        if (drag) await page.mouse.up()
        else await page.keyboard.up('ArrowRight')
      }
    }
    await openProgram(page, `slider-${gesture}-rejected-field.vera`, source)
    await withHeldResponse(page, inputURL, req => req.postDataJSON().value === oversized, async (held, release) => {
      await left.fill(oversized)
      await left.press('Enter')
      await held()
      await hold(async () => {
        assert.deepEqual(inputs, [oversized])
        release()
        await committed(samples[0])
        for (const [index, value] of samples.slice(1).entries()) {
          await step(value, index)
          await committed(value)
        }
      })
    }, response => response.status() === 409)
    assert.deepEqual(inputs.splice(0), [oversized, ...samples], `a rejection in Left must not interrupt a ${gesture} on Units`)

    await openProgram(page, `slider-${gesture}-rebind.vera`, source)
    await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 4, async (held, release) => {
      await check.click()
      await held()
      await hold(async () => {
        assert.deepEqual(inputs, [4])
        release()
        await rendered(page, 'Checked: Unsaved')
        assert.equal(await units.getAttribute('max'), '11')
        await step(5)
      })
    })
    await units.press('End')
    await committed(11)
    assert.deepEqual(inputs.splice(0), [4, 11], `neither the queued sample nor a ${gesture} may cross a rebind`)

    await openProgram(page, `slider-${gesture}-recovery.vera`, source)
    await withLostInputResponse(value => value === 8, rejectLimit, async (response, drop) => {
      assert.equal((await response.json()).rolledBack, true)
      await hold(async () => {
        assert.deepEqual(inputs, [8])
        drop()
        await recovered()
        if (!drag) await units.focus()
        await step(5)
      })
    })
    await units.press('End')
    await committed(10)
    assert.deepEqual(inputs.splice(0), [8, 10], `recovery must retire the held ${gesture} and its queued sample`)
  }

  await openProgram(page, 'checkbox-press-recovery.vera', source)
  const express = page.getByRole('checkbox', {name: 'Express'})
  await withLostInputResponse(value => value === 8, rejectLimit, async (response, drop) => {
    assert.equal((await response.json()).rolledBack, true)
    await express.hover()
    await page.mouse.down()
    try {
      drop()
      await recovered()
      await express.hover()
    } finally { await page.mouse.up() }
  })
  assert.equal(await express.isChecked(), false)
  await express.check()
  await button(page, 'Save mixed').click()
  await rendered(page, 'Saved mixed: previous mixed x5 express')
  assert.deepEqual(inputs.splice(0), [8, true, 3], 'only a fresh checkbox press may toggle after recovery')
}

async function exercisePatternValidation(page) {
  const name = 'pattern-validation.vera'
  const source = formProgram
    .replace('ui.Text("body", state.result),', '$& ui.Text("body", "Stored: " + state.note),')
    .replace('ui.TextField("default", "Entry", state.note, "edit", "", true, "Entry required"),', `
      ui.TextField("default", "Entry", state.note, "edit", "", true, "Entry required",
        0, "", -1, "", "^([a-zA-Z]+ ?)+$", "Use letters"),
      ui.TextField("default", "Pattern syntax", "", "edit", "", false, "", 0, "", -1, "", "["),
      ui.TextField("default", "Email", "", "edit", "", false, "", 0, "", -1, "", "", "", true),`)
  const field = page.getByRole('textbox', {name: 'Entry', exact: true})
  const syntax = page.getByRole('textbox', {name: 'Pattern syntax'})
  const email = page.getByRole('textbox', {name: 'Email'})
  const timeout = page.getByText('Pattern check timed out', {exact: true})
  const slow = 'a'.repeat(96) + '-'
  const commit = async value => {
    await field.fill(value)
    await field.press('Enter')
    await rendered(page, `Stored: ${value}`)
  }

  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000))
  try {
    await openProgram(page, name, source)
    const domain = `a@${'.'.repeat(50_000)}`
    await email.fill(domain + '@')
    await rendered(page, 'Enter a valid email address')
    await email.fill(domain + 'b')
    assert.equal(await email.getAttribute('aria-invalid'), null)
    await email.fill('')

    await commit('bad-')
    await rendered(page, 'Use letters')
    await commit(slow) // Advisory validation must not delay the VM commit.
    assert.equal(await timeout.isVisible(), false)
    await page.clock.runFor(250)
    await timeout.waitFor()

    await commit(slow + '-')
    await field.fill('')
    await rendered(page, 'Entry required')
    await page.clock.runFor(250)
    assert.equal(await timeout.isVisible(), false, 'a superseded check must not replace the required message')
    await rendered(page, 'Entry required')

    await commit('Alice')
    await syntax.fill('x') // Its result follows the valid check on the worker.
    await rendered(page, 'Invalid validation pattern')
    assert.equal(await field.getAttribute('aria-invalid'), null)
    await syntax.fill('')

    await commit(slow)
    await button(page, 'Save').press('Enter')
    await rendered(page, `Saved: ${slow}`)
    await page.clock.runFor(250)
    assert.equal(await field.inputValue(), '')
    assert.equal(await field.getAttribute('aria-invalid'), null, 'a programmatic clear must discard pending validation')

    for (const control of ['Reset', 'Stop']) {
      await field.fill(slow)
      await button(page, control).press('Enter')
      if (control === 'Stop') {
        await rendered(page, 'Stopped')
        await field.waitFor({state: 'detached'})
        await button(page, 'Reset').press('Enter')
      }
      await rendered(page, `Running: ${name}`)
      assert.equal(await field.inputValue(), '')
      await commit('fresh-')
      await rendered(page, 'Use letters') // No clock advance: the retired job cannot hold up the new one.
    }
  } finally { await page.clock.resume() }
}

async function exerciseFramesDuringEdit(page, inputs) {
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000))
  inputs.length = 0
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
  await exercisePatternValidation(page)
}

async function exerciseNumberComposition(page, inputs) {
  const amount = page.getByRole('textbox', {name: 'Amount', exact: true})
  const increase = button(page, 'Increase Amount')
  const cdp = await page.context().newCDPSession(page)
  const compose = async () => {
    await amount.selectText()
    await cdp.send('Input.imeSetComposition', {text: '8', selectionStart: 1, selectionEnd: 1})
    assert.equal(await amount.inputValue(), '8')
  }
  inputs.length = 0
  try {
    const resetAmount = formProgram.replace('state.result = "Checked: " + state.result;', 'state.amount = 2; $&')
    for (const composing of [false, true]) {
      await openProgram(page, `number-step-${composing ? 'ime' : 'draft'}.vera`, resetAmount)
      await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 4, async (held, release) => {
        await button(page, 'Check').click()
        await held()
        if (composing) {
          await compose()
          release()
          await rendered(page, 'Amount: 2')
          assert.equal(await amount.inputValue(), '8', 'the reset composition is still visible at pointerdown')
          await increase.click()
        } else {
          await amount.fill('8')
          await increase.hover()
          await page.mouse.down()
          try {
            release()
            await rendered(page, 'Amount: 2')
          } finally { await page.mouse.up() }
        }
      })
      await button(page, 'Save').click() // Drain any step that slipped through on the reset base.
      await rendered(page, 'Saved empty')
      assert.deepEqual(inputs.splice(0), [4, 0], 'do not turn a step on a replaced draft into 2 + 1')
      assert.equal(await amount.inputValue(), '2')
    }

    for (const composing of [true, false]) {
      if (composing) {
        await compose()
        await increase.click()
      } else {
        await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 8, async (held, release) => {
          await amount.fill('8')
          await increase.hover()
          await page.mouse.down()
          try {
            await held() // Blur commits 8 before the held step completes.
            release()
            await rendered(page, 'Amount: 8')
          } finally { await page.mouse.up() }
        })
      }
      await rendered(page, 'Amount: 9')
      assert.equal(await amount.inputValue(), '9')
      assert.deepEqual(inputs.splice(0), [8, 9], 'step from a live composition or a confirmed ordinary edit')
    }
  } finally { await cdp.detach() }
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

    await exerciseFramesDuringEdit(page, inputs)
    await exerciseNumberComposition(page, inputs)

    const oversized = 'x'.repeat(4097)
    const draftRejection = editor => page.locator('.vera-field').filter({has: editor})
      .locator('.vera-draft-issue').filter({hasText: '4096 characters'})
    const withRejectedText = (exercise, editor = field) => withHeldResponse(page, inputURL,
      req => req.postDataJSON().value === oversized, async (held, release) => {
        await editor.fill(oversized)
        await exercise(held, async () => {
          release()
          await draftRejection(editor).waitFor()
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
    })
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
      })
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

    const rejectText = editor => withRejectedText(async (held, rejected) => {
      await editor.press('Enter')
      await held()
      await rejected()
    }, editor)

    const {loadVera} = require('../vera-harness/source-loader')
    const {composeProgram} = loadVera('VeraSectionCompose')
    const {blockDefaults} = loadVera('VeraTemplateContent')
    const logValues = blockDefaults('record_log')
    logValues.set('__LABELS_IDX__', '"Journal"')
    await openProgram(page, 'record-log.vera', composeProgram(['record_log'], new Map(), [logValues]))
    const note = page.getByRole('textbox', {name: 'Note', exact: true})
    const add = button(page, 'Add')
    const logAmount = page.getByRole('textbox', {name: 'Amount', exact: true})
    for (const entry of ['First record', 'Last record']) {
      await logAmount.fill('2')
      await note.fill(entry)
      await add.click()
      await rendered(page, entry)
    }
    inputs.length = 0
    await logAmount.fill('3')
    await logAmount.press('Enter')
    await rejectText(note)
    await add.click()
    await button(page, 'Remove last').click()
    await page.getByText('Last record', {exact: true}).waitFor({state: 'hidden'})
    assert.ok(await page.getByText('First record', {exact: true}).isVisible())
    assert.equal(await note.inputValue(), oversized)
    assert.ok(await draftRejection(note).isVisible(), 'Remove last must not discard the rejected note')
    assert.deepEqual(inputs.splice(0), ['3', oversized, 0], 'only Remove last may run with the rejected note')

    await add.click() // Removing a record must not unblock Add.
    await button(page, 'Start over').click()
    await rendered(page, 'Nothing yet')
    assert.equal(await note.inputValue(), '')
    assert.equal(await logAmount.inputValue(), '')
    assert.equal(await draftRejection(note).isVisible(), false)
    assert.deepEqual(inputs.splice(0), [0], 'Start over must clear the records and the rejected draft')

    await openProgram(page, 'form-scopes.vera', formScopesProgram)
    await rejectText(field)
    await button(page, 'Save entry').click()
    await save.click()
    await check.click() // Drain either Save that missed the rejected field inside the card.
    await page.getByText(/^Checked: /).waitFor()
    assert.deepEqual(inputs.splice(0), [oversized, 4], 'both copies of Save must respect the nested rejection')
    assert.ok(await page.getByText('Checked: Unsaved', {exact: true}).isVisible())
    await field.fill('nested')
    await save.click()
    await rendered(page, 'Saved: nested')
    assert.deepEqual(inputs.splice(0), ['nested', 0])

    const mixed = page.getByRole('textbox', {name: 'Mixed', exact: true})
    const saveMixed = button(page, 'Save mixed')
    await rejectText(mixed)
    await saveMixed.click()
    await button(page, 'Save summary').click()
    await check.click() // Neither Save may miss the rejected text outside its row.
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
    }, left)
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
    }, left)
    // Unlike a replacement before delivery, the accepted choice relabelling itself must allow Save.
    await rendered(page, 'Saved mixed: previous mixed x6 express by air')
    await page.getByRole('button', {name: 'Shipping by air'}).waitFor()
    assert.deepEqual(inputs.splice(0), [oversized, 6, true, 1, 3])

    const express = page.getByRole('checkbox', {name: 'Express'})
    const shipping = button(page, 'Shipping')
    for (const useSelect of [false, true]) {
      await openProgram(page, `form-${useSelect ? 'select' : 'checkbox'}-rejected-field.vera`, formScopesProgram)
      await withRejectedText(async (held, rejected) => {
        await left.press('Enter')
        await held()
        if (useSelect) {
          await shipping.click()
          await page.getByRole('option', {name: 'Air'}).focus()
          await page.keyboard.down('Space')
          try { await rejected() } finally { await page.keyboard.up('Space') }
        } else {
          await express.hover()
          await page.mouse.down()
          try {
            assert.deepEqual(inputs, [oversized])
            await rejected()
            await express.hover()
          } finally { await page.mouse.up() }
        }
      }, left)
      await saveMixed.click()
      await rendered(page, `Saved mixed: previous mixed x5 ${useSelect ? 'by air' : 'express'}`)
      assert.deepEqual(inputs.splice(0), [oversized, useSelect ? 1 : true, 3],
        'a rejection in Left must not cancel the held choice')
    }

    const checkboxRebind = formScopesProgram.replace('"Express", state.express, "setExpress"',
      '"Express", state.express, expressAction')
      .replace('let shippingLabel:', `let expressAction: string = "setExpress";
  if (state.express) { expressAction = "setExpressAfter"; }
  let shippingLabel:`)
      .replace('function setShipping(', `function setExpressAfter(state: AppState, v: boolean): AppState { return setExpress(state, v); }
function setShipping(`)
    const mixedResult = 'Saved mixed: previous mixed x5'
    for (const rebind of [false, true]) {
      await openProgram(page, `form-checkbox-${rebind ? 'rebind' : 'stable'}.vera`, rebind ? checkboxRebind : formScopesProgram)
      await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 4, async held => {
        await check.click()
        await held()
        await express.check()
        await saveMixed.hover()
        await page.mouse.down()
        try {
          await express.press('Space')
          assert.equal(await express.isChecked(), false)
        } finally { await page.mouse.up() }
        assert.deepEqual(inputs, [4], 'both edits and the released Save must wait behind Check')
      })
      await check.click()
      await rendered(page, rebind ? 'Checked: Checked: Unsaved' : `Checked: ${mixedResult}`)
      assert.deepEqual(inputs.splice(0), rebind ? [4, true, 4] : [4, true, false, 3, 4],
        'Save must use the off edit visible on release, or be dropped if the binding invalidates it')
      assert.equal(await express.isChecked(), rebind)
    }

    const checkboxWithReceipt = checkboxRebind.replace('return setExpress(state, v);',
      'state.result = "Express edit confirmed"; return setExpress(state, v);')
    for (const replacement of ['pending', 'confirmed', 'discarded']) {
      await openProgram(page, `form-checkbox-refresh-${replacement}.vera`, checkboxWithReceipt)
      await withHeldResponse(page, inputURL, req => req.postDataJSON().value === false, async (offHeld, releaseOff) => {
        await withHeldResponse(page, inputURL, req => req.postDataJSON().value === true, async (onHeld, releaseOn) => {
          await express.check()
          await onHeld()
          if (replacement !== 'discarded') await express.uncheck()
          await saveMixed.hover()
          await page.mouse.down()
          try {
            // In the discard case Save starts on the on edit, which will succeed.
            if (replacement === 'discarded') await express.press('Space')
            releaseOn()
            await page.getByRole('checkbox', {name: 'Express', checked: true}).waitFor()
            if (replacement !== 'discarded') {
              await express.press('Space') // Replace the invalidated sample on the new binding.
              await offHeld()
              if (replacement === 'confirmed') {
                releaseOff()
                await rendered(page, 'Express edit confirmed')
              }
              assert.equal(await express.isChecked(), false)
            }
            assert.deepEqual(inputs, replacement === 'discarded' ? [true] : [true, false], 'Save is still held')
          } finally { await page.mouse.up() }
        })
      })
      await check.click() // Drain any Save that was released.
      await rendered(page, replacement === 'discarded' ? 'Checked: Unsaved' : `Checked: ${mixedResult}`)
      assert.deepEqual(inputs.splice(0), replacement === 'discarded' ? [true, 4] : [true, false, 3, 4],
        `the held Save must use a ${replacement} replacement only if it was not dropped`)
      assert.equal(await express.isChecked(), replacement === 'discarded')
    }

    await openProgram(page, 'form-select-rebind.vera', formScopesProgram)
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

    const limitField = 'ui.NumberField("default", "Limit", state.limit, 0, 10, "setLimit")'
    const countField = 'ui.NumberField("default", "Count", state.count, 0, 10, "setCount")'
    const countsInColumns = formScopesProgram.replace(limitField, `ui.Column("default", [${limitField}])`)
      .replace(`ui.Row("compact", [${countField},`, `ui.Column("default", [${countField},
        ui.TextField("default", "Count note", state.note, "edit"),`)
    const counts = {
      labels: ['Limit', 'Count', 'Save counts'], rejected: ['8', 8], edit: ['7', 7],
      accepted: '5', saved: 'Saved counts: 5 / 7', writes: [6],
    }
    for (const {name, source = formScopesProgram, labels: [outerLabel, innerLabel, saveLabel],
      rejected: [draft, rejectedValue], edit: [edited, committedValue], correction, accepted, saved, writes} of [
      {name: 'window', labels: ['Window date', 'Window time', 'Save window'],
        rejected: ['2024-03-01', 19783], edit: ['09:45', 585], correction: '2024-03-02', accepted: '2024-03-02',
        saved: 'Saved window: 2 Mar 2024 at 585', writes: [19784, 5]},
      {...counts, name: 'counts'},
      {...counts, name: 'counts-in-columns', source: countsInColumns},
    ]) {
      await openProgram(page, `form-${name}-rollback.vera`, source)
      const outer = page.getByLabel(outerLabel, {exact: true})
      const inner = page.getByLabel(innerLabel, {exact: true})
      const target = button(page, saveLabel)
      const error = page.locator('.vera-control').filter({has: outer})
        .locator('.vera-draft-issue').filter({hasText: 'Program error'})
      await withHeldResponse(page, inputURL, req => req.postDataJSON().value === rejectedValue, async held => {
        await outer.fill(draft)
        await outer.press('Enter')
        await held()
        await inner.fill(edited)
        await target.click()
        assert.deepEqual(inputs, [rejectedValue], 'the inner edit and Save must wait for the outer edit')
      }, async response => (await response.json()).rolledBack)
      await error.waitFor()
      assert.equal(await outer.inputValue(), draft)
      await target.click() // A fresh Save must also respect the rejected draft.
      await check.click() // A painted Check drains any Save that slipped through.
      const checked = page.getByText(/^Checked: /)
      await checked.waitFor()
      assert.equal(await checked.textContent(), 'Checked: Unsaved')
      assert.deepEqual(inputs.splice(0), [rejectedValue, committedValue, 4], 'only Save depends on the rejected outer edit')

      if (correction) await outer.fill(correction)
      else await outer.press('Escape')
      await target.click()
      await rendered(page, saved)
      assert.equal(await outer.inputValue(), accepted)
      assert.equal(await error.isVisible(), false)
      assert.deepEqual(inputs.splice(0), writes)
    }
  } finally { stop() }
}

async function exerciseFigures(page) {
  await page.setViewportSize({width: 390, height: 900})
  const figures = figuresProgram().replace('"Units", false, [], "", "", "", [], 10',
    '"Units", false, [15], "muted", "Observed", "Target", ["Mon", "Tue"], 10')
  await openProgram(page, 'figures.vera', figures.replace('  let i: number = 0;', `  content.push(ui.Progress("default", "Bar zero maximum", 25, 0));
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
  const cdp = await page.context().newCDPSession(page)
  try {
    const {nodes} = await cdp.send('Accessibility.getFullAXTree')
    for (const [name, floor, ceiling, points] of [
      ['Units', '10', '20', 'Observed: Mon: 10, Tue: 20. Target: Mon: 15.'],
      ['Hundreds', '100', '200', 'Series 1: Point 1: 100, Point 2: 200.'],
    ]) {
      const scale = chart(name).locator('.vera-chart-ticks > span')
      assert.equal(await scale.first().textContent(), ceiling)
      assert.equal(await scale.last().textContent(), floor)
      assert.ok(await scale.first().isVisible())
      const image = nodes.find(node => node.role?.value === 'image' && node.name?.value === name)
      assert.equal(image?.description?.value, points, `${name}: the chart image must describe its points without renaming it`)
    }
  } finally { await cdp.detach() }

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

  const percentage = page.getByRole('slider', {name: /^Percentage /})
  const sliderValue = page.locator('.vera-slider output')
  assert.equal(await sliderValue.textContent(), '12.5', 'the Slider caption must show the fractional model value')
  await percentage.press('ArrowRight')
  await page.getByRole('slider', {name: 'Percentage 14', exact: true}).waitFor()
  assert.equal(await sliderValue.textContent(), '14', 'keyboard input must still advance one native step')

  const notifications = page.locator('#notifications')
  const messages = notifications.getByRole('status')
  const dismiss = notifications.getByRole('button', {name: 'Dismiss', exact: true})
  const snackbar = notifications.locator('.vera-snackbar').filter({hasText: 'Removed'})
  const undo = snackbar.getByRole('button', {name: 'Undo', exact: true})
  const remove = button(page, 'Remove')
  async function showRemoved(focus) {
    await withHeldResponse(page, inputURL, req => req.postDataJSON().key !== undefined, async (held, release) => {
      await remove.click()
      await held()
      await focus()
      release()
    })
    await snackbar.getByRole('status').waitFor()
  }
  async function insertBeforeFocusedReminder() {
    await dismiss.waitFor()
    assert.deepEqual(await messages.allTextContents(), ['Reminder'])
    await showRemoved(async () => {
      await dismiss.focus()
      assert.ok(await dismiss.evaluate(el => el === document.activeElement))
    })
    assert.deepEqual(await messages.allTextContents(), ['Removed', 'Reminder'], 'a new Snackbar must follow tree order')
  }
  await insertBeforeFocusedReminder()
  assert.ok(await dismiss.evaluate(el => el === document.activeElement), 'adding a Snackbar must preserve focus on the existing action')
  // Playwright's click would scroll an offscreen Undo into view, hiding this regression.
  const box = await undo.boundingBox()
  assert.ok(box, 'Undo must be laid out')
  const point = {x: box.x + box.width / 2, y: box.y + box.height / 2}
  assert.ok(await undo.evaluate((el, {x, y}) => document.querySelector('#viewport').scrollTop > 0 &&
    el.contains(document.elementFromPoint(x, y)), point), 'Undo must be clickable without scrolling back up')
  await page.mouse.click(point.x, point.y)
  await snackbar.waitFor({state: 'hidden'})
  assert.ok(await remove.isEnabled())
  assert.deepEqual(await messages.allTextContents(), ['Reminder'])
  await dismiss.click()
  await dismiss.waitFor({state: 'hidden'})
  assert.deepEqual(await messages.allTextContents(), [])

  await openProgram(page, 'pushed-notifications.vera', figuresProgram(true))
  await insertBeforeFocusedReminder()
  assert.ok(await undo.evaluate(el => el !== document.activeElement),
    'shifting Snackbar slots with push must not transfer focus from Dismiss to Undo')

  await openProgram(page, 'focused-notifications.vera', figuresProgram().replace('  return ui.Column("default", content);',
    '  content.push(ui.Button("secondary", "Keep focus", "setPercent", 25, true));\n$&'))
  const keep = button(page, 'Keep focus')
  for (const reminder of [true, false]) {
    let scroll
    await showRemoved(async () => {
      scroll = await keep.evaluate(el => {
        const viewport = document.getElementById('viewport')
        const stack = document.getElementById('notifications')
        el.focus({preventScroll: true})
        const edge = stack.firstElementChild ? stack.getBoundingClientRect().top : viewport.getBoundingClientRect().bottom
        viewport.scrollTop += el.getBoundingClientRect().bottom - edge + 8
        return {pageTop: window.scrollY, playerTop: viewport.scrollTop, edge, bottom: el.getBoundingClientRect().bottom}
      })
      assert.ok(scroll.bottom <= scroll.edge && scroll.bottom >= scroll.edge - 10, 'start with focus just above the overlay')
    })
    await page.waitForFunction(({pageTop, playerTop}) => {
      const viewport = document.getElementById('viewport')
      const stack = document.getElementById('notifications')
      const focused = document.activeElement
      return focused.textContent === 'Keep focus' && focused.getBoundingClientRect().bottom <= stack.getBoundingClientRect().top &&
        viewport.scrollTop > playerTop && window.scrollY === pageTop
    }, scroll)
    if (reminder) {
      await undo.click()
      await snackbar.waitFor({state: 'hidden'})
      await dismiss.click()
      await dismiss.waitFor({state: 'hidden'})
    }
  }

  await exerciseActionFocus(page)
  await exerciseResponsiveControls(page)
  await exerciseBoardAndSurfaces(page)
  await exerciseCanvasEffects(page)
  await exerciseSurfaceKeyboard(page)
  await exerciseTabs(page)
}

async function exerciseActionFocus(page) {
  await openProgram(page, 'action-focus.vera', `import * as ui from "std/ui"
@jsonable class AppState { orders: string[]; swapped: boolean; armed: boolean; picked: number; }
function init(): AppState { return {orders: ["Order A", "Order B"], swapped: false, armed: false, picked: 0}; }
function arm(s: AppState, v: number): AppState { s.armed = true; return s; }
function swap(s: AppState, ms: number): AppState {
  s.orders = [s.orders[1], s.orders[0]];
  s.swapped = !s.swapped;
  s.armed = false;
  return s;
}
function remove(s: AppState, index: number): AppState {
  let kept: string[] = [];
  let i: number = 0;
  while (i < s.orders.length()) {
    if (i !== index) { kept.push(s.orders[i]); }
    i = i + 1;
  }
  s.orders = kept;
  return s;
}
function pick(s: AppState, v: number): AppState { s.picked = v; return s; }
function view(s: AppState): ui.View {
  let orders: ui.View[] = [];
  let i: number = 0;
  while (i < s.orders.length()) {
    orders.push(ui.SectionHeader("default", s.orders[i], "", ""));
    orders.push(ui.ListItem("default", "Open order", "", "", "pick", i, true, ""));
    orders.push(ui.ActionBar("end", [ui.Button("secondary", "Remove", "remove", i, true)]));
    i = i + 1;
  }
  let phase: string = "Original";
  let value: number = 1;
  if (s.swapped) { phase = "Swapped"; value = 2; }
  return ui.Column("default", [
    ui.Button("primary", "Reorder", "arm", 0, true),
    ui.Ticker("default", "reorder", 16, s.armed, "swap"),
    ui.Text("body", phase),
    ui.ListGroup("default", "", orders),
    ui.Row("default", [
      ui.Button("secondary", "Action", "pick", value, true),
      ui.Button("secondary", "Keep focus", "pick", 7, true),
      ui.When(s.swapped, ui.Button("secondary", "Extra", "pick", 8, true))
    ]),
    ui.Text("body", "Picked " + ui.numberToString(s.picked))
  ]);
}`)
  for (const [label, phase, keepFocus] of [
    ['Remove', 'Swapped', false],
    ['Open order', 'Original', false],
    ['Action', 'Swapped', false],
    ['Keep focus', 'Original', true],
  ]) {
    const target = button(page, label).first()
    await withHeldResponse(page, inputURL, req => req.postDataJSON().key === undefined, async (held, release) => {
      await button(page, 'Reorder').click()
      await held()
      await target.focus()
      assert.ok(await target.evaluate(el => el === document.activeElement))
      release()
      await rendered(page, phase)
    })
    assert.equal(await target.evaluate(el => el === document.activeElement), keepFocus, `${label}: focus must follow the action, not the slot or key`)
  }
  await page.keyboard.press('Enter')
  await rendered(page, 'Picked 7')
}

async function exerciseResponsiveControls(page) {
  const viewport = page.viewportSize()
  await page.setViewportSize({width: 360, height: 900})
  try {
    await openProgram(page, 'responsive-controls.vera', `import * as ui from "std/ui"
@jsonable class AppState { picked: number; }
function init(): AppState { return {picked: 0}; }
function pick(state: AppState, v: number): AppState { state.picked = v; return state; }
function rows(value: number): ui.View[] {
  return [
    ui.Row("default", [
      ui.Cell("default", "10", "pick", value, true), ui.Cell("default", "", "pick", value + 2, true),
      ui.Cell("default", "20", "pick", value + 1, true)
    ]),
    ui.Row("default", [ui.Text("body", "Ordinary row")]),
    ui.Row("default", [
      ui.Text("body", "A long sentence that fills the line and leaves no room beside it for the board controls."),
      ui.Cell("default", "", "pick", value + 3, true), ui.Cell("default", "30", "pick", value + 4, true)
    ]),
    ui.MetricGroup("default", 3, [
      ui.NumberStat("default", "Tip", 19, "$", "", 1, "", "", 2),
      ui.NumberStat("default", "Total", 119, "$", "", 1, "", "", 2),
      ui.NumberStat("default", "Per person", 59.5, "$", "", 1, "", "", 2)
    ])
  ];
}
function view(state: AppState): ui.View {
  return ui.AppTheme("clean", "", [
    ui.Text("body", "Picked " + ui.numberToString(state.picked)),
    ui.Column("center", rows(10)), ui.Column("end", rows(20)),
    ui.Grid("default", 2, [
      ui.Cell("default", "", "pick", 30, true), ui.Cell("default", "Marked", "pick", 31, true),
      ui.Cell("default", "", "pick", 32, true)
    ]),
    ui.InsetBanner("warning", "Permission required", "Choose another option.", "Open notification settings", "pick", "warning"),
    ui.Card("surface", [ui.Skeleton("default", 120, 16, false)])
  ]);
}`)
    for (const [alignment, picked] of [['center', 11], ['end', 21]]) {
      const column = page.locator(`.vera-column[data-style="${alignment}"]`)
      const layout = await column.evaluate(el => {
        const [board, ordinary, mixed, metrics] = el.children
        const width = el.getBoundingClientRect().width
        const fillsColumn = child => Math.abs(child.getBoundingClientRect().width - width) < 1
        const labelsFit = row => [...row.querySelectorAll('.vera-cell-label')].filter(label => label.textContent).map(label => {
          const range = document.createRange()
          range.selectNodeContents(label)
          const {left, right, top, bottom, width, height} = range.getBoundingClientRect()
          const {parentElement: cell} = label
          const box = cell.getBoundingClientRect()
          return range.getClientRects().length === 1 && width > 0 && height > 0 &&
            left >= box.left + cell.clientLeft && right <= box.right - cell.clientLeft &&
            top >= box.top + cell.clientTop && bottom <= box.bottom - cell.clientTop
        })
        return {
          boardFillsColumn: fillsColumn(board),
          boardLabelsFit: labelsFit(board),
          ordinaryFitsContent: ordinary.getBoundingClientRect().width < width - 1,
          mixedWraps: mixed.lastElementChild.getBoundingClientRect().top >= mixed.firstElementChild.getBoundingClientRect().bottom,
          mixedLabelsFit: labelsFit(mixed),
          metricsFillColumn: fillsColumn(metrics),
        }
      })
      assert.ok(layout.boardFillsColumn, `${alignment}: the cell row must fill the column`)
      assert.deepEqual(layout.boardLabelsFit, [true, true], `${alignment}: both labels must fit without clipping`)
      assert.ok(layout.ordinaryFitsContent, `${alignment}: an ordinary row must not stretch`)
      assert.ok(layout.mixedWraps, `${alignment}: cells in a mixed row must wrap after the long text`)
      assert.deepEqual(layout.mixedLabelsFit, [true], `${alignment}: the mixed row's cell label must fit`)
      assert.ok(layout.metricsFillColumn, `${alignment}: the metrics must fill the column`)
      for (const name of ['Row 1, column 2', 'Row 3, column 2']) {
        assert.equal(await column.getByRole('button', {name, exact: true}).count(), 1)
      }
      await column.getByRole('button', {name: '20', exact: true}).click()
      await rendered(page, `Picked ${picked}`)
    }

    const grid = page.locator('.vera-grid')
    for (const name of ['Row 1, column 1', 'Marked', 'Row 2, column 1']) {
      assert.equal(await grid.getByRole('button', {name, exact: true}).count(), 1)
    }

    const banner = page.locator('.vera-banner')
    const bannerLayout = await banner.evaluate(el => {
      const message = el.querySelector('.vera-titleblock').getBoundingClientRect()
      const action = el.querySelector('button').getBoundingClientRect()
      return {below: action.top >= message.bottom, fits: action.right <= message.right + 1}
    })
    assert.ok(bannerLayout.below && bannerLayout.fits, 'the long banner action must fit below the message')

    const visibleFill = await page.locator('.vera-card[data-style="surface"] > .vera-skeleton').evaluate(el => {
      const {width, height} = el.getBoundingClientRect()
      const fill = getComputedStyle(el).backgroundColor
      return width > 0 && height > 0 && fill !== 'rgba(0, 0, 0, 0)' &&
        fill !== getComputedStyle(el.parentElement).backgroundColor
    })
    assert.ok(visibleFill, 'a Skeleton must have visible fill distinct from its light Card')
  } finally { await page.setViewportSize(viewport) }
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
      const {top, left, right, bottom, width} = cell.getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(document.createTreeWalker(cell, NodeFilter.SHOW_TEXT).nextNode())
      const label = range.getBoundingClientRect()
      return {top, text: cell.textContent, fits: width > 0 && left >= bounds.left - 1 && right <= bounds.right + 1,
        labelFits: range.getClientRects().length === 1 && label.left >= left + cell.clientLeft &&
          label.right <= right - cell.clientLeft && label.top >= top + cell.clientTop && label.bottom <= bottom - cell.clientTop}
    })
  })
  assert.equal(board.length, 10)
  assert.ok(board.every(cell => cell.fits && Math.abs(cell.top - board[0].top) < 1), 'all ten cells must fit on one row')
  assert.equal(board.at(-1).text, '10')
  assert.ok(board.every(cell => cell.labelFits), 'all ten labels, including 10, must be visible on one line at 360px')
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
  const surfaces = page.getByRole('button', {name: 'Drawing surface', exact: true})
  let restingDrawing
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
    restingDrawing = await surfaces.first().evaluate(canvas => canvas.toDataURL())
  } finally { await page.emulateMedia({reducedMotion: 'no-preference'}) }
  // No input, resize, or VM frame should be needed to wake a resting Surface.
  await page.waitForFunction(resting => document.querySelector('.vera-surface canvas').toDataURL() !== resting, restingDrawing)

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

async function exerciseCanvasEffects(parent) {
  const source = `import * as ui from "std/ui"
import * as gfx from "std/gfx"
@jsonable class AppState { n: number; frame: number; }
function init(): AppState { return {n: 0, frame: 0}; }
function advance(state: AppState, value: number): AppState {
  state.n = state.n + value;
  state.frame = state.frame + 1;
  return state;
}
function draw(state: AppState): gfx.Shape[] {
  return [
    gfx.shadow(-20, 20, 8, "#00ff00", [gfx.rect(36, 10, 18, 18, "#ff0000")]),
    gfx.glow(10, "#00ff00", [gfx.rect(65, 20, 15, 15, "#ff0000")]),
    gfx.blur(5, [gfx.rect(40, 65, 20, 20, "#0000ff")]),
    gfx.rect(85, 75, 10, 10, "success")
  ];
}
function view(state: AppState): ui.View {
  return ui.AppTheme("clean", "", [
    ui.Surface("clear", 100, 100, "draw", "", ""),
    ui.Surface("clear", 100, 220, "draw", "", ""),
    ui.Motion("spin", state.n, [ui.Path("success", "M50 10 L65 50 L35 50 Z", 0)]),
    ui.Motion("flip", state.n, [ui.Text("body", "Frame " + ui.numberToString(state.frame))]),
    ui.Button("secondary", "Animate", "advance", 1, true),
    ui.Button("secondary", "Redraw", "advance", 0, true)
  ]);
}`
  const baseline = []
  for (const deviceScaleFactor of [1, 2]) {
    const context = await parent.context().browser().newContext({viewport: {width: 1100, height: 1100}, deviceScaleFactor,
      reducedMotion: 'no-preference'})
    context.setDefaultTimeout(10000)
    try {
      const page = await context.newPage()
      if (deviceScaleFactor === 1) await page.clock.install()
      await page.goto(new URL('/runner', parent.url()).href)
      await openProgram(page, 'canvas-effects.vera', source)
      for (const [index, unitsHigh] of [100, 220].entries()) {
        // Sample the shadow center and the soft edges of all three effects, in surface units at both densities.
        const sample = await page.waitForFunction(({index, unitsHigh}) => {
          const canvas = document.querySelectorAll('.vera-surface canvas')[index]
          if (!canvas) return false
          const ctx = canvas.getContext('2d')
          const pixel = (x, y) => ctx.getImageData(Math.floor(x * canvas.width / 100),
            Math.floor(y * canvas.height / unitsHigh), 1, 1).data
          const alpha = (x, y) => pixel(x, y)[3]
          if (alpha(45, 19) !== 255) return false // The source rectangle has not been painted yet.
          const style = getComputedStyle(canvas)
          return {width: parseFloat(style.width), height: parseFloat(style.height), bitmapHeight: canvas.height,
            alphas: [alpha(25, 39), alpha(13, 39), alpha(62, 27), alpha(36, 75)],
            success: Array.from(pixel(90, 80).subarray(0, 3))}
        }, {index, unitsHigh})
        const {width, height, bitmapHeight, alphas, success} = await sample.jsonValue()
        await sample.dispose()
        assert.equal(height * 2 > 960, index === 1, 'only the tall fixture exercises the bitmap cap at DPR 2')
        assert.equal(bitmapHeight, Math.min(960, Math.round(height * deviceScaleFactor)))
        if (deviceScaleFactor === 1) {
          assert.ok(alphas[0] > 200 && alphas.slice(1).every(alpha => alpha > 16 && alpha < 128),
            `DPR 1 must draw the displaced shadow and all soft edges: ${alphas}`)
          if (index === 0) {
            const fill = await page.locator('.vera-path path').evaluate(path => getComputedStyle(path).fill)
            assert.equal(fill, `rgb(${success.join(', ')})`, 'a success Path must use the same pigment as a success shape')
          }
          baseline.push({width, height, alphas})
        } else {
          const expected = baseline[index]
          assert.deepEqual([width, height], [expected.width, expected.height], 'DPR must not change the CSS drawing size')
          for (const [i, effect] of ['shadow offset', 'shadow blur', 'glow', 'filter blur'].entries()) {
            assert.ok(Math.abs(alphas[i] - expected.alphas[i]) <= 12,
              `DPR 2 (${unitsHigh} units): ${effect} alpha ${alphas[i]} must match DPR 1 (${expected.alphas[i]})`)
          }
        }
      }
      if (deviceScaleFactor === 1) await exerciseCanvasMotion(page)
    } finally { await context.close() }
  }
}

async function exerciseCanvasMotion(page) {
  const pose = preset => page.locator(`.vera-motion[data-style="${preset}"]`).evaluate(el => {
    const transform = getComputedStyle(el).transform
    const {b, m13} = new DOMMatrix(transform === 'none' ? undefined : transform)
    return {transform, b, m13}
  })
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000))
  await button(page, 'Animate').press('Enter')
  await rendered(page, 'Frame 1')
  await page.clock.runFor(350)
  assert.ok(Math.abs((await pose('flip')).m13) > .01, 'flip must still be rotating about Y at 350 ms')
  await button(page, 'Redraw').press('Enter')
  await rendered(page, 'Frame 2')
  await page.clock.runFor(200)
  assert.equal((await pose('flip')).transform, 'none', 'flip must finish on time after an unrelated redraw')
  assert.ok((await pose('spin')).b < -.97, 'spin should have turned about 630 degrees at 550 ms, not 360')
  await page.clock.runFor(600)
  assert.equal((await pose('spin')).transform, 'none', 'spin must finish at rest')

  await page.emulateMedia({reducedMotion: 'reduce'})
  await button(page, 'Animate').press('Enter')
  await rendered(page, 'Frame 3')
  await page.clock.runFor(100)
  assert.equal((await pose('spin')).transform, 'none', 'reduced motion must skip the spin')
}

async function exerciseSurfaceKeyboard(page) {
  await openProgram(page, 'surface-keyboard.vera', `import * as ui from "std/ui"
import * as gfx from "std/gfx"
@jsonable class AppState { taps: number; trigger: number; restyled: boolean; }
function init(): AppState { return {taps: 0, trigger: 0, restyled: false}; }
function tap(state: AppState, p: gfx.Pointer): AppState {
  if (p.phase === "down") { state.trigger = 1; }
  if (p.phase === "up") { state.taps = state.taps + 1; }
  return state;
}
function clear(state: AppState, value: number): AppState { state.taps = value; state.restyled = true; return state; }
function draw(state: AppState): gfx.Shape[] {
  let preset: string = "fade";
  if (state.restyled) { preset = "flash"; }
  let parts: gfx.Shape[] = [gfx.moving(preset, state.trigger, 30, 20, [gfx.circle(30, 20, 5, "#ff3300")])];
  if (state.trigger > 0) { parts.push(gfx.moving("fade", 0, 90, 20, [gfx.circle(90, 20, 5, "#0033ff")])); }
  return parts;
}
function view(state: AppState): ui.View {
  return ui.Column("default", [ui.Text("body", "Surface taps " + ui.numberToString(state.taps)),
    ui.Surface("clear", 120, 40, "draw", "", "tap"), ui.Surface("clear", 120, 40, "draw", "", ""),
    ui.Button("secondary", "Clear taps", "clear", 0, true)]);
}`)
  const surface = button(page, 'Drawing surface'), clear = button(page, 'Clear taps')
  await page.getByRole('img', {name: 'Drawing surface', exact: true}).waitFor()
  await clear.focus()
  await page.keyboard.press('Shift+Tab')
  assert.ok(await surface.evaluate(el => {
    const style = getComputedStyle(el)
    return el === document.activeElement && el.matches(':focus-visible') && style.outlineStyle !== 'none' &&
      parseFloat(style.outlineWidth) > 0 && parseFloat(style.outlineOffset) < 0
  }), 'Tab must skip the decorative image and show a focus ring inside the interactive Surface')

  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000))
  const {inputs, stop} = recordInputs(page)
  const bitmap = () => surface.evaluate(canvas => canvas.toDataURL())
  const alphas = () => surface.evaluate(canvas => {
    const ctx = canvas.getContext('2d')
    return [.25, .75].map(x => ctx.getImageData(Math.floor(canvas.width * x), Math.floor(canvas.height / 2), 1, 1).data[3])
  })
  try {
    await page.clock.runFor(32)
    let rest = await bitmap()
    const assertReplay = async activation => {
      await page.clock.runFor(120)
      assert.notEqual(await bitmap(), rest, `${activation} must replay gfx.moving without a trigger change`)
      await page.clock.runFor(400)
      assert.equal(await bitmap(), rest, 'the drawing must return to rest before the next activation')
    }
    await page.keyboard.down('Space')
    await page.keyboard.press('Tab')
    assert.ok(await clear.evaluate(el => el === document.activeElement), 'the decorative Surface must not take focus')
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.up('Space') // Returning to the Surface must not revive the abandoned press.
    await page.clock.runFor(120)
    assert.equal(await bitmap(), rest, 'a Space press abandoned on blur must not animate')

    await withHeldResponse(page, inputURL, req => req.postDataJSON().value?.phase === 'down', async (held, release) => {
      await page.keyboard.down('Enter')
      await held()
      await page.keyboard.down('Enter')
      await page.keyboard.up('Enter')
      assert.deepEqual(inputs.map(value => value.phase), ['down'], 'Enter sends its down before the release can run')
      await page.clock.runFor(120)
      assert.equal(await bitmap(), rest, 'the interactive drawing must not start a separate animation before the down ACK')
      await page.clock.runFor(400)
      release()
      await rendered(page, 'Surface taps 1')
    })
    await page.clock.runFor(120)
    const [existing, added] = await alphas()
    assert.ok(existing > 0 && existing < 255, 'the existing part must fade on the accepted down')
    assert.ok(added > 0 && added < 255, 'the new moving part must fade on the accepted down even with a constant trigger')
    await page.clock.runFor(400)
    assert.deepEqual(await alphas(), [255, 255], 'both parts must return to rest after one replay')
    rest = await bitmap()
    await page.keyboard.down('Space')
    await page.keyboard.down('Space')
    await page.clock.runFor(120)
    assert.equal(await bitmap(), rest, 'Space must wait for release before playing')
    await page.keyboard.up('Space')
    await rendered(page, 'Surface taps 2')
    await assertReplay('Space')
    const box = await surface.boundingBox()
    await page.mouse.click(box.x + 5, box.y + 5)
    await rendered(page, 'Surface taps 3')
    await assertReplay('Physical press')
    await surface.evaluate(el => el.click()) // An assistive-technology click has no physical pointer.
    await rendered(page, 'Surface taps 4')
    await assertReplay('Accessible click')
    await clear.press('Enter')
    await rendered(page, 'Surface taps 0')
    await page.clock.runFor(120)
    assert.equal(await bitmap(), rest, 'changing the preset without changing its trigger must not start motion')

    const events = inputs.filter(value => value?.phase)
    assert.deepEqual(events.map(value => value.phase), ['down', 'up', 'down', 'up', 'down', 'up', 'down', 'up'],
      'each activation must send one pair, without repeats, a release after blur, or an extra click pair')
    for (const i of [0, 2, 6]) {
      const [down, up] = [events[i], events[i + 1]]
      assert.deepEqual(up, {...down, phase: 'up'})
      assert.deepEqual([down.x, down.y], [60, 20], 'non-pointer activation must use the center in Surface units')
      assert.notEqual(down.id, events[4].id, 'synthetic and physical pointers must not share an ID')
    }
    assert.equal(events[4].id, events[5].id)
    try {
      await page.emulateMedia({reducedMotion: 'reduce'})
      await surface.press('Enter')
      await rendered(page, 'Surface taps 1')
      await page.clock.runFor(120)
      assert.equal(await bitmap(), rest, 'reduced motion must preserve the action without playing the drawing')
    } finally { await page.emulateMedia({reducedMotion: 'no-preference'}) }
  } finally {
    stop()
    await page.clock.resume()
  }
  await exerciseSurfaceForm(page)
}

async function exerciseSurfaceForm(page) {
  await openProgram(page, 'surface-form.vera', `import * as ui from "std/ui"
import * as gfx from "std/gfx"
import * as time from "std/time"
@jsonable class AppState { note: string; presses: number; }
function init(): AppState { return {note: "initial", presses: 0}; }
function edit(state: AppState, note: string): AppState {
  if (note === "bad") { state.presses = time.atLocalTime(0, 1440); }
  state.note = note;
  return state;
}
function reset(state: AppState, value: number): AppState { state.note = "reset"; return state; }
function touch(state: AppState, p: gfx.Pointer): AppState {
  if (p.phase === "down") { state.presses = state.presses + 1; }
  return state;
}
function draw(state: AppState): gfx.Shape[] { return [gfx.circle(50, 20, 10, "accent")]; }
function view(state: AppState): ui.View {
  return ui.Column("default", [
    ui.Text("body", "Surface note: " + state.note),
    ui.Text("body", "Surface presses: " + ui.numberToString(state.presses)),
    ui.Section("content", "", "", [ui.TextField("default", "Stake", state.note, "edit"),
      ui.Surface("clear", 100, 40, "draw", "", "touch")]),
    ui.Section("content", "", "", [ui.Button("secondary", "Reset stake", "reset", 0, true)])
  ]);
}`)
  const field = page.getByRole('textbox', {name: 'Stake', exact: true})
  const surface = button(page, 'Drawing surface')
  const {inputs, stop} = recordInputs(page)
  const cdp = await page.context().newCDPSession(page)
  const submit = async text => {
    await field.fill(text)
    await field.press('Enter')
  }
  const edit = async text => {
    await submit(text)
    await rendered(page, `Surface note: ${text}`)
  }
  try {
    await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 'bad', async (held, release) => {
      await submit('bad')
      await held()
      await surface.focus()
      await page.keyboard.down('Space')
      release()
      await page.locator('#notice').filter({hasText: 'Program error'}).waitFor()
      await page.keyboard.up('Space')
    })
    await edit('after rollback')
    assert.deepEqual(inputs.splice(0), ['bad', 'after rollback'], 'rollback must cancel a held Surface Space press')

    const oversized = 'x'.repeat(4097)
    await submit(oversized)
    await page.locator('.vera-draft-issue').filter({hasText: '4096 characters'}).waitFor()
    await surface.click()
    await edit('after rejection')
    assert.deepEqual(inputs.splice(0), [oversized, 'after rejection'], 'a rejected field must block a dependent Surface down')

    await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 0, async (held, release) => {
      await button(page, 'Reset stake').click()
      await held()
      await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000))
      try {
        await field.selectText()
        await cdp.send('Input.imeSetComposition', {text: '次', selectionStart: 1, selectionEnd: 1})
        release()
        await rendered(page, 'Surface note: reset')
        assert.equal(await field.inputValue(), '次', 'the cancelled composition must still be visible at pointerdown')
        await surface.click({force: true})
        await page.clock.runFor(32)
      } finally { await page.clock.resume() }
    })
    await edit('after IME')
    assert.deepEqual(inputs.splice(0), [0, 'after IME'], 'an IME reset must not submit a Surface down on the replacement value')
    await surface.click()
    await rendered(page, 'Surface presses: 1')
  } finally {
    stop()
    await cdp.detach()
  }
}

async function exerciseTabs(page) {
  await openProgram(page, 'tab-panels.vera', `import * as ui from "std/ui"
import * as math from "std/math"
@jsonable class AppState { selected: number; }
function init(): AppState { return {selected: 0}; }
function pick(state: AppState, index: number): AppState { state.selected = index; return state; }
function view(state: AppState): ui.View {
  let selected: number = state.selected;
  if (selected === 2) { selected = math.pow(10, 400); }
  if (selected === 3) { selected = math.sqrt(-1); }
  return ui.Column("default", [
    ui.Tabs("default", ["First", "Second"], selected, "pick", [
      ui.Text("body", "First pane content"), ui.Text("body", "Second pane content")]),
    ui.Button("primary", "Select infinity", "pick", 2, true),
    ui.Button("primary", "Select NaN", "pick", 3, true)
  ]);
}`)
  const tabs = page.getByRole('tab')
  async function checkPanel(name) {
    const pane = page.getByRole('tabpanel', {name, exact: true})
    await pane.getByText(`${name} pane content`, {exact: true}).waitFor()
    assert.deepEqual(await page.getByRole('tab', {selected: true}).allTextContents(), [name])
    assert.deepEqual(await tabs.evaluateAll(items => items.map(tab => {
      const panel = document.getElementById(tab.getAttribute('aria-controls'))
      return panel?.getAttribute('role') === 'tabpanel' &&
        (tab.getAttribute('aria-selected') !== 'true' || panel.getAttribute('aria-labelledby') === tab.id)
    })), [true, true], 'both tabs must control an existing panel, and the active tab must name its panel')
  }
  await checkPanel('First')
  await tabs.first().press('ArrowRight')
  await checkPanel('Second')
  await tabs.first().click()
  await checkPanel('First')
  for (const [action, panel] of [['Select infinity', 'Second'], ['Select NaN', 'First']]) {
    await button(page, action).click()
    await checkPanel(panel)
  }

  const longPanel = `let i: number = 0;
  while (i < 36) { content.push(ui.Text("body", "Row " + ui.numberToString(i))); i = i + 1; }`
  const scrollDown = async pane => assert.ok(await pane.evaluate(el => {
    el.scrollTop = 220
    return el.scrollTop
  }), 'the test pane must have scrollable content')

  for (const mode of ['caption', 'reorder', 'banner', 'ambiguous', 'new-screen']) {
    const tabbed = mode !== 'banner', reorder = mode === 'reorder'
    const keepDraft = mode === 'caption' || reorder || !tabbed
    await openProgram(page, `draft-${mode}.vera`, `import * as ui from "std/ui"
@jsonable class AppState { note: string; changed: boolean; }
function init(): AppState { return {note: "", changed: false}; }
function pick(s: AppState, index: number): AppState { return s; }
function edit(s: AppState, note: string): AppState {
  s.note = note;
  if (note === "Show") { s.changed = true; }
  if (note === "Hide") { s.changed = false; }
  return s;
}
function view(s: AppState): ui.View {
  let content: ui.View[] = [ui.TextField("default", "Note", s.note, "edit")];
  ${longPanel}
  let id: string = "draft";
  ${mode === 'new-screen' ? `if (s.changed) { id = "other-draft"; content.push(ui.Text("body", "Other draft")); }` : ''}
  let draft: ui.View = ui.Screen(id, content);
  ${tabbed ? `let caption: string = "Draft";
  let other: ui.View = ui.Column("default", []);
  ${mode === 'caption' || mode === 'ambiguous' ? `if (s.changed) { caption = "Draft *"; }` : ''}
  ${mode === 'ambiguous' ? `if (!s.changed) { other = ui.Screen("draft", []); }` : ''}
  ${reorder ? `if (s.changed) { return ui.Tabs("default", ["Other", caption], 1, "pick", [other, draft]); }` : ''}
  return ui.Tabs("default", [caption, "Other"], 0, "pick", [draft, other]);`
    : `let panels: ui.View[] = [];
  if (s.changed) { panels.push(ui.InsetBanner("default", "Draft notice", "Keep editing", "", "", "info")); }
  panels.push(draft);
  return ui.Scroll("default", panels);`}
}`)
    const pane = tabbed ? page.getByRole('tabpanel') : page.locator('.vera-scroll')
    const field = pane.getByRole('textbox', {name: 'Note', exact: true})
    for (const value of keepDraft ? ['Show', 'Hide'] : ['Show']) {
      const draft = `${value} continued`
      await withHeldResponse(page, inputURL, req => req.postDataJSON().value === value, async held => {
        await field.fill(value)
        await field.press('Enter')
        await held()
        await field.fill(draft)
        await scrollDown(pane)
      })
      if (mode === 'new-screen') await pane.getByText('Other draft', {exact: true}).waitFor()
      else if (reorder) {
        await tabs.nth(value === 'Show' ? 1 : 0)
          .and(page.getByRole('tab', {name: 'Draft', exact: true, selected: true})).waitFor()
      } else if (tabbed) await page.getByRole('tabpanel', {name: value === 'Show' ? 'Draft *' : 'Draft', exact: true}).waitFor()
      else await pane.getByText('Draft notice', {exact: true}).waitFor({state: value === 'Show' ? 'visible' : 'hidden'})
      assert.deepEqual(await field.evaluate(el => [el.value, el === document.activeElement]),
        keepDraft ? [draft, true] : [value, false], `${mode}: only a matched Screen can keep the unfinished edit and focus`)
      assert.equal(await pane.evaluate(el => el.scrollTop > 0), keepDraft, `${mode}: only a matched Screen keeps its scroll`)
    }
  }

  await openProgram(page, 'tab-replacement.vera', `import * as ui from "std/ui"
@jsonable class AppState { removed: boolean; }
function init(): AppState { return {removed: false}; }
function pick(s: AppState, index: number): AppState { return s; }
function remove(s: AppState, index: number): AppState { s.removed = true; return s; }
function pane(name: string): ui.View {
  let content: ui.View[] = [
    ui.Text("body", name),
    ui.Select("default", "Options", ["One", "Two"], 0, "pick"),
    ui.Button("primary", "Remove first tab", "remove", 0, true)
  ];
  ${longPanel}
  return ui.Column("default", content);
}
function view(s: AppState): ui.View {
  if (s.removed) { return ui.Tabs("default", ["Second"], 0, "pick", [pane("Second content")]); }
  return ui.Tabs("default", ["First", "Second"], 0, "pick", [pane("First content"), pane("Second content")]);
}`)
  const panel = page.getByRole('tabpanel'), list = panel.getByRole('listbox', {name: 'Options'})
  await withHeldResponse(page, inputURL, req => req.postDataJSON().value === 0, async held => {
    await button(page, 'Remove first tab').click()
    await held()
    await button(page, 'Options').press('ArrowDown')
    await list.waitFor()
    await scrollDown(panel)
  })
  await panel.getByText('Second content', {exact: true}).waitFor()
  assert.equal(await list.isVisible(), false, 'the replacement pane must not inherit the open Select')
  assert.equal(await panel.evaluate(el => el.scrollTop), 0, 'the replacement pane must start at the top')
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
      finishedAt: busy ? undefined : new Date(startedAt + 1).toISOString(),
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

    const runURL = '**/api/run', ownPrompt = 'Manually submitted in the first tab'
    const release = Promise.withResolvers()
    const submitManual = async route => {
      const submitted = route.request().postDataJSON().prompt
      const own = submitted === ownPrompt
      snapshot = withRun(submitted, own ? 'First manual run finished' : 'Second manual run finished')
      if (own) await release.promise
      await route.fulfill({status: 202, json: {ok: true}})
    }
    const second = await page.context().newPage()
    await page.route(runURL, submitManual)
    try {
      await prompt.fill(ownPrompt)
      await page.click('#run')
      await rendered(page, 'First manual run finished')
      await second.route(stateURL, readState)
      await second.route(runURL, submitManual)
      await second.goto(base)
      await second.fill('#prompt', remotePrompt)
      await second.click('#run')
      await rendered(second, 'Second manual run finished')
      await page.bringToFront()
      await poll()
      assert.equal(await page.inputValue('#history'), snapshot.history[0].id)
      assert.equal(await prompt.inputValue(), ownPrompt, 'keep the submitted text while its response is pending')
      release.resolve()
      await page.locator('#run:enabled').waitFor()
      assert.equal(await prompt.inputValue(), remotePrompt, 'a delayed acknowledgment must not bind our text to the other tab’s run')
    } finally {
      release.resolve()
      await page.unroute(runURL, submitManual)
      await second.close()
    }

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
    const readyRandom = promptGeneration => ({...snapshot, busy: false, notice: 'Random draft ready', promptGeneration})
    // The first state response after Random already includes a newer manual run.
    let nextRandomState = promptGeneration => ({...withRun(remotePrompt, 'Another tab finished before the Random poll'), promptGeneration})
    const acceptRandom = async route => {
      const createdAt = runTime++
      const generation = {...randomDraft, id: `${createdAt}-00000004`, createdAt: new Date(createdAt).toISOString()}
      snapshot = nextRandomState(generation)
      await route.fulfill({status: 202, json: {ok: true, promptGenerationId: generation.id}})
    }
    await page.route(randomURL, acceptRandom)
    try {
      await page.click('#random')
      await rendered(page, 'Another tab finished before the Random poll')
      assert.equal(await page.inputValue('#history'), snapshot.history[0].id)
      assert.equal(await prompt.inputValue(), randomDraft.prompt, 'the first completed poll must load our Random draft, not the newer run')

      const laterPrompt = 'Yet another request after Random'
      snapshot = withRun(laterPrompt, 'Another tab finished after the Random poll')
      await poll()
      assert.equal(await page.inputValue('#history'), snapshot.history[0].id)
      assert.equal(await prompt.inputValue(), randomDraft.prompt, 'following a new run must not replace the accepted Random draft')
      await page.reload()
      await rendered(page, snapshot.notice)
      assert.equal(await prompt.inputValue(), laterPrompt, 'opening history must not restore an older draft')
      await page.locator('#notes').getByText(/An unused generated request is saved/).waitFor()
      const draftLink = page.locator('#notes').getByRole('link', {name: /Draft request and novelty provenance/})
      assert.equal(await draftLink.getAttribute('href'), `/prompts/${snapshot.promptGeneration.id}.json`)

      const error = 'Cannot read service credentials from ~/.env. Check that it is a readable file.'
      nextRandomState = generation => ({...snapshot, busy: false, canStop: false, notice: error,
        promptGeneration: {...generation, status: 'failed', prompt: undefined, error, afterRunId: snapshot.history[0].id}})
      await page.click('#random')
      await page.locator('#errors').getByText('Prompt generation: ' + error, {exact: true}).waitFor()
      const notes = page.locator('#notes')
      await notes.getByText('Request generation: failed · 1 attempt(s). Novelty checks are heuristic.', {exact: true}).waitFor()
      const failureLink = notes.getByRole('link', {name: /Draft request and novelty provenance/})
      assert.equal(await failureLink.getAttribute('href'), `/prompts/${snapshot.promptGeneration.id}.json`)
      assert.equal(await page.inputValue('#history'), snapshot.history[0].id)
      assert.equal(await prompt.inputValue(), laterPrompt)
      assert.ok(await page.locator('#stop').isDisabled())

      // A newer run in another tab supersedes the failure even while this tab is pinned.
      await page.selectOption('#history', older)
      await page.locator('#decisions').getByText(earlierPrompt).waitFor()
      await page.locator('#errors').getByText('Prompt generation: ' + error, {exact: true}).waitFor()
      snapshot = withRun('Manual request after Random failed', 'Manual request is running', true)
      await poll()
      assert.equal(await page.inputValue('#history'), older)
      assert.equal(await page.locator('#errors').getByText(error, {exact: false}).count(), 0)
      assert.equal(await notes.getByText('Request generation: failed', {exact: false}).count(), 0)
      assert.equal(await failureLink.count(), 0)
      snapshot = {...snapshot, busy: false, notice: 'Manual request finished', history: [
        {...snapshot.history[0], finishedAt: new Date(runTime).toISOString(), paths: {cloud: {status: 'complete'}, local: {status: 'skipped'}}},
        ...snapshot.history.slice(1)]}
      await page.selectOption('#history', snapshot.history[0].id)
      await rendered(page, snapshot.notice)
      assert.equal(await page.locator('#errors').getByText(error, {exact: false}).count(), 0)
      assert.equal(await notes.getByText('Request generation: failed', {exact: false}).count(), 0)

      nextRandomState = generation => ({...snapshot, busy: true, notice: 'Random is generating',
        promptGeneration: {...generation, status: 'generating', prompt: undefined}})
      await page.click('#random')
      await rendered(page, 'Random is generating')
      await page.selectOption('#history', older)
      await page.locator('#decisions').getByText(earlierPrompt).waitFor()
      snapshot = readyRandom({...snapshot.promptGeneration, status: 'complete', prompt: randomDraft.prompt})
      await page.clock.fastForward(1000)
      await page.locator('#run:enabled').waitFor()
      assert.equal(await prompt.inputValue(), earlierPrompt, 'a manual history choice must cancel the pending draft fill')
      await prompt.fill('Edit after choosing history')
      await prompt.blur()
      snapshot = withRun(remotePrompt, 'Another tab finished after the history choice')
      await poll()
      assert.equal(await prompt.inputValue(), 'Edit after choosing history')

      nextRandomState = readyRandom
      snapshot = {...snapshot, history: [], promptGeneration: null, notice: 'Empty lab'}
      await page.reload()
      await rendered(page, snapshot.notice)
      await page.click('#random')
      await rendered(page, 'Random draft ready')
      const provenance = page.getByRole('link', {name: /Draft request and novelty provenance/})
      await provenance.focus()
      const link = await provenance.elementHandle()
      // Change status only to signal that the heartbeat with identical Notes data was rendered.
      snapshot = {...snapshot, notice: 'Empty lab heartbeat received'}
      await poll()
      assert.ok(await link.evaluate(el => el === document.activeElement), 'an unchanged draft provenance link must keep focus')

      const foreignId = `${runTime}-00000005`
      nextRandomState = generation => readyRandom({...generation, id: foreignId, prompt: 'Random generated in another tab'})
      await page.click('#random')
      await page.locator(`#notes a[href="/prompts/${foreignId}.json"]`).waitFor()
      assert.equal(await prompt.inputValue(), randomDraft.prompt, 'a different generation must not fill the editor')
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
  const response = await page.request.get(new URL('/api/state?selected=' + older, page.url()).href)
  assert.ok(response.ok())
  const {history} = await response.json()
  const writer = {provider: 'DevAgent', model: 'writer'}
  const codeWriter = {model: 'model-' + 'x'.repeat(160)}
  const restore = await overrideLabState(page, {auto: true, busy: true, canStop: true, writer, codeWriter,
    history: history.map(row => row.id === older ? {...row, writer, codeWriter} : row)})
  const viewport = page.viewportSize()
  try {
    await page.clock.fastForward(1000)
    await rendered(page, 'Auto mode on')
    await page.setViewportSize({...viewport, width: 1400})
    for (const [label, neighbour] of [['#writer', '.auto-controls'], ['#cloud-subtitle', '.cloud .panel-header dl']]) {
      assert.ok(await page.locator(label).evaluate((node, neighbour) => {
        const range = document.createRange()
        range.selectNodeContents(node)
        const lines = [...range.getClientRects()]
        const left = document.querySelector(neighbour).getBoundingClientRect().left
        return lines.length > 1 && lines.every(line => line.right <= left)
      }, neighbour), `${label} must wrap a long model ID without overlapping its neighbour`)
    }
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
    await page.setViewportSize(viewport)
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
      paths: {cloud: {status: {complete: 'complete', generating: 'pending', cancelled: 'interrupted', failed: 'interrupted'}[status]}, local: {status: 'skipped'}}}
  }
  const foreign = autoRow(1, 'Auto request accepted in another tab', 'complete')
  const waiting = autoRow(2, '', 'generating'), stopped = autoRow(2, '', 'cancelled')
  const accepted = autoRow(3, 'Our fast accepted Auto request', 'complete'), next = autoRow(4, '', 'generating')
  const response = await page.request.get(base + 'api/state')
  assert.ok(response.ok())
  const {history} = await response.json()
  const patch = {history, promptGeneration: randomDraft, notice: 'Draft before Auto'}
  const restore = await overrideLabState(page, patch)
  const stopAuto = route => {
    Object.assign(patch, {auto: false, busy: false, canStop: false, history: [stopped, foreign, ...history],
      promptGeneration: stopped.promptGeneration, notice: 'Own Auto stopped before accepting a request'})
    return route.fulfill({json: {ok: true}})
  }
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
    await page.route('**/api/stop', stopAuto)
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

    const replacing = autoRow(5, '', 'generating')
    const replacement = autoRow(5, 'Replacement Auto request from the second tab', 'complete')
    replacement.paths.cloud.note = replacement.prompt
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000))
    const other = await page.context().newPage()
    try {
      await overrideLabState(other, patch)
      await other.route('**/api/stop', stopAuto)
      await other.route('**/api/run', route => {
        Object.assign(patch, {auto: true, busy: true, canStop: true, history: [replacing, ...patch.history],
          promptGeneration: replacing.promptGeneration, notice: 'Replacement Auto is waiting for a request'})
        return route.fulfill({status: 202, json: {ok: true, autoRunId: replacing.id}})
      })
      const firstAccepted = autoRow(2, 'First tab accepted a request before the stop', 'complete')
      const pendingAfterReplacement = autoRow(6, '', 'generating')
      const cases = [
        ['history', history[0].prompt], ['edit', 'Unsaved edit before Auto'], ['draft', randomDraft.prompt],
        ['history', history[0].prompt, firstAccepted],
        ['history', history[0].prompt, stopped, pendingAfterReplacement],
      ]
      for (const [editor, initialPrompt, settled, latest = replacement] of cases) {
        Object.assign(patch, {auto: false, busy: false, canStop: false, history,
          promptGeneration: editor === 'draft' ? randomDraft : null, notice: 'Before the first tab starts Auto'})
        await page.goto(base)
        await rendered(page, patch.notice)
        if (editor === 'edit') await page.fill('#prompt', initialPrompt)
        assert.equal(await page.inputValue('#prompt'), initialPrompt)
        await page.locator('#auto:enabled').press('Enter')
        await rendered(page, 'Own Auto is waiting for a request')
        await other.goto(base)
        await other.locator('#stop:enabled').press('Enter')
        await rendered(other, 'Own Auto stopped before accepting a request')
        await other.locator('#auto:enabled').press('Enter')
        await rendered(other, 'Replacement Auto is waiting for a request')

        if (!settled) {
          // See the cancellation while the replacement is still promptless.
          await page.clock.runFor(1000)
          await rendered(page, patch.notice)
          assert.equal(await page.inputValue('#history'), replacement.id)
          assert.equal(await page.inputValue('#prompt'), initialPrompt, `keep ${editor} while the replacement has no request`)
        }
        // Otherwise settle the first Auto and follow the replacement request in the same poll.
        const latestIsPending = latest !== replacement
        Object.assign(patch, {busy: latestIsPending, history: [
          ...(latestIsPending ? [latest] : []), replacement, settled || stopped, foreign, ...history],
          promptGeneration: latest.promptGeneration, notice: 'Replacement Auto request finished'})
        await page.clock.runFor(1000)
        await rendered(page, patch.notice)
        if (!latestIsPending) await page.locator('#decisions').getByText(replacement.prompt, {exact: true}).waitFor()
        assert.equal(await page.inputValue('#history'), latest.id)
        assert.equal(await page.inputValue('#prompt'), editor === 'history' ? replacement.prompt : initialPrompt,
          editor === 'history' ? 'the editor must follow the replacement run once its request arrives' : `the replacement request must not overwrite the ${editor}`)
      }

      const refusal = 'VERA_CODER_PROVIDER must be cloud or local'
      const independent = 'The previous host process stopped.'
      const errors = page.locator('#errors p')
      for (const [cortexOnly, localError] of [[false, refusal], [true], [false, independent]]) {
        const failed = autoRow(7, '', 'failed')
        failed.promptGeneration.error = refusal
        failed.paths.cloud.error = refusal
        if (!cortexOnly) {
          failed.selector = 'cloud'
          failed.plan = {status: 'not-started', planningCalls: 0, error: refusal}
          failed.paths.local = {status: 'interrupted', error: localError}
        }
        Object.assign(patch, {cortexOnly, auto: false, busy: false, canStop: false, history: [failed, ...history],
          promptGeneration: failed.promptGeneration, notice: `Auto request rejected (${cortexOnly ? 'Cortex' : localError})`})
        await page.clock.runFor(1000)
        await rendered(page, patch.notice)
        const reasons = await errors.allTextContents()
        assert.equal(reasons.filter(reason => reason.includes(refusal)).length, 1)
        assert.ok(reasons.includes('Prompt generation: ' + refusal))
        assert.equal(reasons.some(reason => reason.endsWith(independent)), localError === independent)
      }
    } finally {
      await other.close()
      await page.clock.resume()
    }
  } finally { await restore() }
}

async function main() {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'vera-browser-'))
  const selector = process.env.VERA_SELECTOR
  let app, browser, port = 0
  async function start(mode) {
    if (app) await new Promise(resolve => app.server.close(resolve))
    process.env.VERA_SELECTOR = mode
    app = createPlayground({output, credentials: () => ({}), runPath: () => assert.fail('Playback must not generate a program')})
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
