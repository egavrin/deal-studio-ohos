'use strict'
const assert = require('node:assert/strict')
const {execFileSync, spawnSync} = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {setTimeout: delay} = require('node:timers/promises')
const {askCortex} = require('../vera-harness/host-writer')
const {askCortexSelector} = require('../vera-harness/cortex-selector')
const {loadVera} = require('../vera-harness/source-loader')
const {createPlayground} = require('./server')

const env = {VERA_WRITER: 'cortex', VERA_DEVAGENT_MODEL: 'cortex-light',
  DEVAGENT_BASE_URL: 'https://devagent.example/v1/', DEVAGENT_API_KEY: 'fixture-key'}
const endpoint = 'https://devagent.example/v1/chat/completions'
const project = path.resolve(__dirname, '../..')

function programVM(source) {
  const {compileVeraSource} = loadVera('VeraCompiler')
  const {VirtualMachine, deserializeVbc2} = loadVera('VeraInterpreter')
  const {UiHostEnvironment} = loadVera('VeraUi')
  return new VirtualMachine(deserializeVbc2(compileVeraSource(source).vbc2), new UiHostEnvironment())
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vera-cortex-'))
  const originalFetch = global.fetch
  const savedWriter = process.env.VERA_WRITER
  const savedModel = process.env.VERA_DEVAGENT_MODEL
  const savedSelector = process.env.VERA_SELECTOR
  let app
  try {
    const completion = {system: 'Plan', user: 'Test request', maxTokens: 700, json: true}
    global.fetch = () => assert.fail('Invalid configuration must not send a request')
    await assert.rejects(askCortex({...env, DEVAGENT_API_KEY: ''}, completion), /Missing DEVAGENT_API_KEY/)
    await assert.rejects(askCortex({...env, DEVAGENT_BASE_URL: 'http://devagent.example/v1'}, completion), /HTTPS API base/)
    await assert.rejects(askCortex({...env, VERA_DEVAGENT_MODEL: 'unknown'}, completion), /must be cortex or cortex-light/)
    global.fetch = async () => Response.json({choices: [{finish_reason: 'length', message: {content: 'partial'}}]})
    await assert.rejects(askCortex(env, {...completion, retryCodeOnLength: true}), /completion token limit/)
    await assert.rejects(askCortex(env, {...completion, json: false}), /completion token limit/)
    global.fetch = async () => new Response('private response body', {status: 401})
    await assert.rejects(askCortex(env, completion), {message: 'DevAgent HTTP 401'})

    const {CustomRequest, verifyRequest, undone, SECTION_TOKENS, SCREEN_TOKENS} = loadVera('agent/AgentCustom')
    const verification = Object.assign(new CustomRequest(), {needs: ['a tap counter']})
    const {questions: does} = JSON.parse(verifyRequest(verification, ''))
    const questions = JSON.stringify({state: 'A timer.', questions: {
      view: {type: 'choice', criteria: {timer: 'Timer', list: 'List'}},
      live: {type: 'noul'},
      ...does,
    }})
    const picks = (answers, finish = 'stop') => async () => Response.json({choices: [{finish_reason: finish, message: {content: JSON.stringify({answers})}}]})
    global.fetch = picks(['timer', false, null])
    const selected = JSON.parse(await askCortexSelector(env, questions))
    assert.equal(selected.calibrated, false)
    assert.equal(selected.answers.view.choice, 'timer')
    assert.equal(selected.answers.live.noul, 0)
    assert.deepEqual(undone(verification, JSON.stringify(selected)), verification.needs, 'abstention must not satisfy verification')
    global.fetch = picks(['unknown', true, 'yes'])
    await assert.rejects(askCortexSelector(env, questions), /Invalid Cortex selector option/)
    global.fetch = picks(['timer'])
    await assert.rejects(askCortexSelector(env, questions), /Incomplete Cortex selector reply/)
    global.fetch = picks(['timer', false, 'yes'], 'length')
    await assert.rejects(askCortexSelector(env, questions), /completion token limit/)
    global.fetch = async () => Response.json({choices: [{finish_reason: 'stop', message: {content: '{"answers":["timer"'}}]})
    await assert.rejects(askCortexSelector(env, questions), /Invalid Cortex selector JSON/)

    const {Composition, parseSketch, buildComposeRequest, readComposition, assembleProgram} = loadVera('VeraCompose')
    const select = (request, byKey) => {
      global.fetch = async (url, options) => {
        assert.equal(url, endpoint)
        const {questions} = JSON.parse(JSON.parse(options.body).messages[1].content)
        return picks(questions.map(({id}) => byKey[id] ?? null))()
      }
      return askCortexSelector(env, request)
    }
    {
      const {AlignResult, buildAlignRequest, readAlignment, applyAlignment} = loadVera('agent/AgentAlign')
      const {BlockRequest, BlockCalls, fillSections} = loadVera('SectionFill')
      const playerScores = 'a table of the players and points I enter'
      const planetFacts = 'reference facts about the planets'
      const prompt = `Show ${playerScores} and ${planetFacts}.`
      const sketch = parseSketch(JSON.stringify({title: 'Tables', ready: [playerScores, planetFacts]}))
      const readyRequest = buildComposeRequest(prompt, sketch)
      const composed = readComposition(await select(readyRequest, {
        'ready.0': 'data_table', 'ready.1': 'key_facts', 'whose.1': 'written',
      }), sketch)
      assert.deepEqual(composed.readyKinds, ['', 'key_facts'])
      assert.deepEqual(composed.blocks, ['key_facts'], 'do not substitute static rows for the player scores')
      assert.deepEqual(composed.custom, [playerScores])

      const needs = [playerScores, planetFacts, 'a form for entering scores', 'a breakdown of the entered scores', 'a round timer']
      const kinds = ['data_table', 'key_facts', 'record_log', 'breakdown_table', 'timer']
      const aligned = new Composition(sketch)
      aligned.custom = needs.slice()
      const result = new AlignResult()
      const alignRequest = buildAlignRequest(prompt, needs, kinds)
      readAlignment(await select(alignRequest, {
        ...Object.fromEntries(kinds.map((kind, i) => [`need.${i}`, kind])), 'whose.1': 'written',
      }), needs, result, kinds)
      applyAlignment(aligned, result)
      assert.deepEqual(aligned.blocks, ['key_facts', 'record_log', 'breakdown_table', 'timer'])
      assert.deepEqual(result.taken, needs.slice(1))
      assert.deepEqual(aligned.custom, [playerScores], 'leave the score table for real implementation')

      const entryNeeds = needs.slice(2)
      const entryKinds = kinds.slice(2)
      const entries = new Composition(sketch)
      entries.custom = entryNeeds.slice()
      const entryAlignment = new AlignResult()
      const entryRequest = buildAlignRequest(prompt, entryNeeds, entryKinds)
      readAlignment(await select(entryRequest, {'need.0': 'record_log', 'need.1': 'breakdown_table', 'need.2': 'timer',
        real_data: null}), entryNeeds, entryAlignment, entryKinds)
      applyAlignment(entries, entryAlignment)
      assert.deepEqual(entries.blocks, entryKinds)
      assert.equal(entries.realData, false, 'entry sections and readers need no search')

      const realPrices = 'a table of actual local grocery prices'
      const pricePrompt = `Show ${realPrices}.`
      const priceSketch = parseSketch(JSON.stringify({title: 'Grocery prices', ready: [realPrices]}))
      const priceNeeds = [realPrices]
      const priceKinds = ['data_table']
      const alignPrices = body => {
        const comp = new Composition(priceSketch)
        comp.custom = priceNeeds.slice()
        const result = new AlignResult()
        readAlignment(body, priceNeeds, result, priceKinds)
        applyAlignment(comp, result)
        return comp
      }
      for (const [key, request, read] of [
        ['ready.0', buildComposeRequest(pricePrompt, priceSketch), body => readComposition(body, priceSketch)],
        ['need.0', buildAlignRequest(pricePrompt, priceNeeds, priceKinds), alignPrices],
      ]) {
        const answers = {[key]: 'data_table', 'whose.0': 'written'}
        const comp = read(await select(request, {...answers, real_data: null}))
        assert.deepEqual(comp.blocks, priceKinds, key)
        const blocks = Object.assign(new BlockRequest(), {kinds: comp.blocks, prompt: pricePrompt, realData: comp.realData})
        const calls = new BlockCalls()
        calls.content = async () => assert.fail(`${key}: do not write price rows without a search`)
        assert.match((await fillSections(blocks, calls)).failed, /real data and no search/, key)
        assert.equal(read(await select(request, {...answers, real_data: 'false'})).realData, false, key)
      }

      const {composeNeeds} = loadVera('NeedsChoose')
      const {needsOf} = require('../vera-harness/needs-lib')
      const breakdown = 'a breakdown of the expenses I enter by category'
      const taxFacts = 'reference facts about local sales tax rates'
      for (const withFacts of [false, true]) {
        const logPrompt = `Log my expenses and show ${breakdown}${withFacts ? ` and ${taxFacts}` : ''}.`
        const plan = JSON.stringify(needsOf({title: 'Expenses',
          list: {label: 'Expenses', text: 'Category', number: 'Amount', measure: 'money', unit: '$'},
          ready: withFacts ? [breakdown, taxFacts] : [breakdown]}))
        const answers = {'list.part': 'record_log', 'ready.0': 'data_table', 'whose.0': 'written', real_data: null}
        if (withFacts) Object.assign(answers, {'ready.1': 'key_facts', 'whose.1': 'written'})
        const {composition: comp, note} = await composeNeeds(logPrompt, async () => plan, body => select(body, answers))
        assert.ok(comp, note)
        assert.deepEqual(comp.blocks, withFacts ? ['breakdown_table', 'key_facts', 'record_log'] : ['breakdown_table', 'record_log'])
        const request = Object.assign(new BlockRequest(), {kinds: comp.blocks, prompt: logPrompt, realData: comp.realData})
        const calls = new BlockCalls()
        if (withFacts) calls.content = async () => assert.fail('Do not write tax facts without a search')
        const fill = await fillSections(request, calls)
        if (withFacts) assert.match(fill.failed, /real data and no search/)
        else assert.equal(fill.failed, '', 'the expense breakdown reads the log and needs no search')
      }

      // Older Jev replies may omit ownership and grounding answers entirely.
      const choice = {choice: 'key_facts', confidence: 1}
      const legacyReady = readComposition(JSON.stringify({answers: {'ready.1': choice}}), sketch)
      assert.deepEqual(legacyReady.blocks, ['key_facts'])
      assert.equal(legacyReady.realData, false)
      const legacy = new AlignResult()
      readAlignment(JSON.stringify({answers: {'need.0': choice}}), [planetFacts], legacy, kinds)
      assert.equal(legacy.asked[0].kind, 'key_facts')
      assert.equal(legacy.realData, false)
    }
    const {encodeRuntimeValue, decodeRuntimeValue} = loadVera('VeraInterpreter')
    const count = {kind: 'count', measure: 'seconds', value: 30, min: 1, max: 180}
    const choiceLength = options => ({kind: 'choice', measure: 'number', value: 0, options})
    const boundary = limit => choiceLength([{label: 'Short', value: 5}, {label: 'Long', value: limit}])
    const smallSeconds = {...choiceLength([{label: 'Short', value: 10}, {label: 'Long', value: 30}]), unit: 'seconds'}
    const largeMinutes = {...choiceLength([{label: 'Short', value: 180}, {label: 'Long', value: 240}]), unit: 'minutes'}
    const minuteLabels = {...choiceLength([{label: '1 minute', value: 60}, {label: '5 minutes', value: 300}]), unit: 'minutes', value: 1}
    const fractionalLabels = {...minuteLabels, options: [{label: '1.5 min', value: 90}, {label: '5 min', value: 300}]}
    const secondsCount = {...choiceLength([{label: '10 seconds', value: 10}, {label: '30 seconds', value: 30}]), unit: 'seconds', measure: 'count'}
    for (const [name, input, unit, seconds] of [
      ['planned seconds', count, null, 30],
      ['planned minutes', {...count, measure: 'minutes', value: 121}, null, 7260],
      ['planned hours', {...count, measure: 'number', unit: 'hours', value: 2}, null, 7200],
      ['selector override', count, 'minutes', 1800],
      ['not a length', count, 'neither', 300],
      ['choice explicitly in seconds', smallSeconds, null, 10],
      ['choice in s', {...smallSeconds, unit: 's'}, null, 10],
      ['choice in sec with whitespace and mixed case', {...smallSeconds, unit: ' Sec '}, null, 10],
      ['choice explicitly in large minutes', largeMinutes, null, 10800],
      ['choice in min', {...largeMinutes, unit: 'min'}, null, 10800],
      ['choice in mins with whitespace and mixed case', {...largeMinutes, unit: ' MinS '}, null, 10800],
      ['choice labelled in minutes but stored in seconds', minuteLabels, null, 300],
      ['minute measure with options stored in seconds', {...minuteLabels, measure: 'minutes'}, null, 300],
      ['whole-minute selection alongside fractional label stored in seconds', fractionalLabels, null, 300],
      ['fractional-minute selection with mixed-case unit and label', {...fractionalLabels, unit: ' MinS ', value: 0,
        options: [{label: ' 1.5 MIN ', value: 90}, fractionalLabels.options[1]]}, null, 90],
      ['fractional-minute labels with minute measure stored in seconds', {...fractionalLabels, measure: 'minutes'}, null, 300],
      ['fractional-minute labels stored in minutes', {...fractionalLabels, value: 0,
        options: [{label: '1.5 min', value: 1.5}, {label: '5 min', value: 5}]}, null, 90],
      ['count choice explicitly in seconds', secondsCount, null, 10],
      ['selector overrides explicit choice unit', {...smallSeconds, unit: 's'}, 'minutes', 600],
      ['legacy omission preserves numeric choice', largeMinutes, undefined, 180],
      ['legacy omission does not infer a choice unit from s', {...smallSeconds, unit: 's'}, undefined, 10],
      ['choice with minute labels', choiceLength([{label: '5 min', value: 5}, {label: '10 min', value: 10}]), null, 300],
      // The selected option stays at 5; the largest option determines the unit.
      ['choice with maximum 120', boundary(120), null, 300],
      ['choice with maximum 121', boundary(121), null, 5],
    ]) {
      const timer = parseSketch(JSON.stringify({title: 'Timer', inputs: [{id: 'len', label: 'Length', ...input}],
        countdown: {label: 'Timer', length: 'len'}}))
      const timerRequest = buildComposeRequest('Set a countdown', timer)
      const timerQuestions = Object.keys(JSON.parse(timerRequest).questions)
      assert.ok(timerQuestions.includes('countdown.length'), name)
      if (input.unit !== 'hours') assert.ok(timerQuestions.includes('unit.len'), name)
      const reply = unit === undefined ? JSON.stringify({answers: {'countdown.length': {choice: 'len'}}}) :
        await select(timerRequest, {'countdown.length': 'len', 'unit.len': unit})
      const comp = readComposition(reply, timer)
      assert.equal(comp.countdownFrom === 'len', unit !== 'neither', name)
      const vm = programVM(assembleProgram(comp))
      assert.deepEqual(encodeRuntimeValue(vm.execute('countdownSeconds', [vm.execute('init')])), ['n', seconds], name)
    }

    const harness = path.join(project, 'tools/vera-harness')
    const fixture = path.join(harness, 'compose/tip')
    const plan = require('../vera-harness/needs-lib').asPlan(fs.readFileSync(path.join(fixture, 'sketch.json'), 'utf8'))
    const jev = fs.readFileSync(path.join(fixture, 'jev-answer.json'), 'utf8')
    const counter = JSON.parse(plan)
    counter.needs.push({type: 'other', what: 'a tap counter'})
    const counterInput = path.join(dir, 'counter.json')
    fs.writeFileSync(counterInput, JSON.stringify({prompt: 'Tip calculator with a separate tap counter.'}))
    const section = `<classes>
</classes>
<fields>
c_count: number = 0
</fields>
<functions>
function c_bump(state: AppState, value: number): AppState {
  return {c_count: state.c_count + 1__PASSTHROUGH__};
}
</functions>
<view>
sections.push(ui.Section("content", "", "", [ui.Button("primary", "Count " + ui.numberToString(state.c_count), "c_bump", 0, true)]));
</view>`
    const thirdPrompt = 'Third tip calculator, with a separate tap counter.'
    const titles = ['Tip Total', 'Tip Split']
    const changes = titles.map(title => 'Rename the screen to ' + title)
    const cutoffUsage = {prompt_tokens: 120, completion_tokens: 80, total_tokens: 200}
    const filteredTitle = 'Filtered title that must not be stored'
    const preload = path.join(dir, 'providers.cjs')
    fs.writeFileSync(preload, `const assert = require('node:assert/strict');
      const fixture = process.env.VERA_CORTEX_FIXTURE;
      const plan = ${JSON.stringify(plan)};
      const counterPlan = ${JSON.stringify(JSON.stringify(counter))};
      const section = ${JSON.stringify(section)};
      const changes = ${JSON.stringify(changes)};
      const titles = ${JSON.stringify(titles)};
      const thirdPrompt = ${JSON.stringify(thirdPrompt)};
      const unavailable = () => new Response('private response body', {status: 503});
      const completion = (content, finish = 'stop') => Response.json({choices: [{finish_reason: finish, message: {content}}]});
      let codeCalls = 0, planCalls = 0;
      const failedPlanning = fixture === 'plan-http' || fixture === 'plan-config';
      const requests = [];
      if (failedPlanning) process.on('exit', () => {
        assert.deepEqual(requests, fixture === 'plan-http' ? [${JSON.stringify(endpoint)}] : []);
      });
      const [catalogueTask, catalogueFinish = 'length'] = (fixture || '').split(':');
      const catalogue = catalogueTask === 'content' || catalogueTask === 'catalogue-hole';
      const catalogueAsks = [];
      if (catalogue) process.on('exit', () => {
        assert.deepEqual(catalogueAsks, catalogueTask === 'content' ? ['content'] : ['content', 'catalogue-hole']);
      });
      const refineRequests = [];
      if (fixture === 'supplements') process.on('exit', () => {
        assert.deepEqual(refineRequests, [[0, 'program-edit'], [0, 'section-edit'], [0, 'program-rewrite'],
          [1, 'program-edit'], [1, 'section-edit']]);
      });
      const stoppedSection = () => {
        assert.ok(++codeCalls <= 2, 'The second section should be usable');
        return codeCalls === 1 ? section.slice(0, section.indexOf('</view>')) : section;
      };
      global.fetch = async (url, options) => {
        assert.notEqual(fixture, 'reject-temperature', 'Invalid CLI option must not send a request');
        if (failedPlanning) {
          requests.push(url);
          return new Response('private response body', {status: 401});
        }
        if (url === 'http://llama.example/tokenize') return Response.json({tokens: [1]});
        if (url === 'http://llama.example/completion') {
          assert.equal(fixture, 'local');
          assert.equal(JSON.parse(options.body).temperature, 0.3);
          return Response.json({content: stoppedSection(), stop_type: 'stop'});
        }
        if (url === 'http://127.0.0.1:1234/v1/chat/completions') {
          assert.equal(fixture, 'coder');
          const body = JSON.parse(options.body);
          assert.equal(body.model, 'local-test');
          assert.equal(body.temperature, 0.3);
          return Response.json({model: body.model, choices: [{finish_reason: 'stop', message: {content: stoppedSection()}}]});
        }
        if (url === 'https://api.deepseek.com/chat/completions') {
          assert.equal(fixture, 'deepseek');
          const body = JSON.parse(options.body);
          const planning = Object.hasOwn(body, 'response_format');
          assert.equal(body.temperature, planning ? 0 : 0.3);
          return completion(planning ? counterPlan : stoppedSection());
        }
        if (url === 'https://api.typesafe.ai/v1/systemone') {
          assert.equal(options.headers.Authorization, 'Bearer fixture-jev');
          if (fixture === 'supplements') {
            const {state, questions} = JSON.parse(options.body);
            if (questions['does.0']) {
              const {instructions} = questions['does.0'];
              const title = titles.find((_, at) => instructions.includes(changes[at]));
              const matches = title ? state.split('\\n').some(line => line.includes('ui.Header(') && line.includes(JSON.stringify(title))) :
                instructions.includes('a tap counter') && state.includes('function c_bump(');
              return Response.json({answers: {'does.0': {probabilities: {yes: matches ? 1 : 0}}}});
            }
          }
          return new Response(${JSON.stringify(jev)});
        }
        assert.equal(url, ${JSON.stringify(endpoint)});
        const body = JSON.parse(options.body);
        assert.equal(options.headers.Authorization, 'Bearer fixture-key');
        assert.equal(options.redirect, 'error');
        assert.equal(body.model, 'cortex-light');
        assert.equal(body.messages[0].role, 'developer');
        assert.ok(body.max_completion_tokens > 0);
        for (const key of ['max_tokens', 'thinking', 'temperature', 'response_format']) assert.ok(!Object.hasOwn(body, key), key);
        assert.equal(body.reasoning_effort, 'low');
        if (body.messages[0].content.includes('decision backend')) {
          const recorded = JSON.parse(${JSON.stringify(jev)}).answers;
          const {state, questions} = JSON.parse(body.messages[1].content);
          const answers = questions.map(q => {
            if (catalogue) {
              if (q.id === 'clock.part') return 'timer';
              if (q.id === 'countdown.length') return 'brewTime';
              if (q.id === 'section1.timer.finish_action') return true;
              return null;
            }
            if (q.id.startsWith('does.')) return state.includes('function c_bump(') ? 'yes' : null;
            return q.type === 'noul' ? null : recorded[q.id]?.choice ?? null;
          });
          return completion(JSON.stringify({answers}));
        }
        if (body.messages[0].content.endsWith('Return only a JSON object.')) {
          if (catalogue) return completion(JSON.stringify({title: 'Tea Timer',
            constants: [{id: 'brewTime', label: 'Brew time', value: 240, measure: 'seconds'}],
            needs: [{type: 'countdown', label: 'Brewing time left', length: 'brewTime'}]}));
          if (fixture === 'supplements') {
            const system = body.messages[0].content;
            const user = body.messages[1].content;
            const first = user.startsWith('The app was made for: First tip calculator.');
            if (system.startsWith('You suggest changes')) {
              if (user.startsWith('The app was made for: ' + thirdPrompt)) return completion(JSON.stringify({changes}));
              return first ? completion(JSON.stringify({changes: changes.slice(0, 1)}), 'length') : unavailable();
            }
            if (system.startsWith('You suggest what a person')) {
              return first ? unavailable() : completion('{"shows":"the total including tip"}', 'length');
            }
            return completion(user === thirdPrompt ? counterPlan : plan);
          }
          if (fixture === 'plan-cutoff') return completion(plan, 'length');
          if (fixture === 'plan-retry') {
            assert.ok(++planCalls <= 2, 'The second plan should be usable');
            // A transport-successful but malformed reply makes the real planner ask again.
            return completion(planCalls === 1 ? '{"title":' : plan);
          }
          return completion(fixture ? counterPlan : plan);
        }
        if (catalogue) {
          let task, reply;
          if (body.messages[0].content.startsWith('Write the display text for a screen')) {
            task = 'content';
            assert.match(body.messages[0].content, /section1_presets/);
            reply = {title: 'Tea Timer', section1_presets: [['Tea', 240]]};
          } else {
            task = 'catalogue-hole';
            // Content numbers catalogue sections alone; holes count the composed screen's parts first.
            const hole = /^Functions to write:\\n"(whenFinished\\d+)": function \\1\\(pick: number\\): number/.exec(body.messages[1].content);
            assert.ok(hole, 'Expected the timer finish-action hole');
            reply = {holes: {[hole[1]]: 'return 999;'}};
          }
          catalogueAsks.push(task);
          if (task !== catalogueTask) return completion(JSON.stringify(reply));
          if (catalogueFinish === 'null') return Response.json(null);
          if (catalogueFinish === 'content_filter') reply.title = ${JSON.stringify(filteredTitle)};
          const content = catalogueFinish === 'stop' ? '  ' : JSON.stringify(reply);
          const completionTokens = body.max_completion_tokens;
          return Response.json({choices: [{finish_reason: catalogueFinish, message: {content}}], usage: {
            prompt_tokens: 120, completion_tokens: completionTokens, total_tokens: 120 + completionTokens,
            completion_tokens_details: {reasoning_tokens: 4096},
          }});
        }
        if (fixture === 'supplements') {
          const user = body.messages[1].content;
          if (user.includes('The section must do:\\n- a tap counter\\n')) return completion(section);
          const at = changes.findIndex(change => user.includes('The change asked for now: ' + change + '\\n') ||
            user.includes('The section must do:\\n- ' + change + '\\n'));
          assert.ok(at >= 0, 'Unexpected supplements code request');
          if (user.includes('The section as it is now.')) {
            refineRequests.push([at, 'section-edit']);
            return at === 0 ? new Response('private response body', {status: 502}) :
              completion('<cannot>This section does not control the screen title.</cannot>');
          }
          const header = user.split('\\n').find(line => line.includes('ui.Header(') && line.includes('"Tip Calculator"'));
          assert.ok(header, 'The independent change must start from the original screen');
          const renamed = header.replace('"Tip Calculator"', JSON.stringify(titles[at]));
          if (user.includes('Edits of this program could not make the change.')) {
            refineRequests.push([at, 'program-rewrite']);
            const source = user.slice('The program:\\n'.length, user.indexOf('\\n\\nIt was made for: '));
            return completion(source.replace(header, renamed));
          }
          assert.ok(user.includes('Answer with edits, not the whole program.'));
          refineRequests.push([at, 'program-edit']);
          if (at === 0) return unavailable();
          return completion(['<<<<<<< SEARCH', header, '=======', renamed, '>>>>>>> REPLACE'].join('\\n'));
        }
        if (fixture === 'stop') return completion(stoppedSection());
        const failedRetry = fixture === 'retry-http';
        assert.ok(fixture === 'retry' || failedRetry);
        // Even a compilable section with closing tags is not safe to serve on a length stop.
        if (++codeCalls === 1) {
          const content = section.replace('state.c_count + 1', 'state.c_count + 2');
          if (failedRetry) return Response.json({choices: [{finish_reason: 'length', message: {content}}],
            usage: ${JSON.stringify(cutoffUsage)}});
          return completion(content, 'length');
        }
        assert.equal(codeCalls, 2);
        return failedRetry ? unavailable() : completion(section);
      };`)
    const runEnv = {...process.env, ...env, ARKESTR_API_KEY: '', DEEPSEEK_API_KEY: '', TYPESAFE_API_KEY: 'fixture-jev',
      EXA_API_KEY: '', VERA_SELECTOR: '', VERA_CORTEX_FIXTURE: '', NODE_OPTIONS: '--require=' + preload}
    const planFile = path.join(dir, 'plan.json')
    const out = path.join(dir, 'cli')
    const cli = path.join(harness, 'agent-run.js')
    const cliOptions = (overrides = {}) => ({cwd: project, env: {...runEnv, ...overrides}, timeout: 20000})
    const runWith = (overrides, ...args) => execFileSync(process.execPath, [cli, ...args], cliOptions(overrides))
    const run = (...args) => runWith({}, ...args)
    run('-s', 'cloud', '-o', out, '--capture-plan', planFile, 'tip')
    const artifact = JSON.parse(fs.readFileSync(planFile, 'utf8'))
    assert.equal(artifact.valid, true)
    assert.equal(artifact.provider, 'DevAgent')
    assert.equal(artifact.model, 'cortex-light')
    assert.equal(artifact.planningCalls, 1)
    run('-s', 'cloud', '-r', '-o', out, '--shared-plan', planFile, 'tip')
    const result = JSON.parse(fs.readFileSync(path.join(out, 'tip/result.json'), 'utf8'))
    assert.equal(result.served, true, JSON.stringify(result))
    assert.equal(result.planningCalls, 0)
    assert.ok(fs.readFileSync(path.join(out, 'tip/program.vera'), 'utf8').trim())
    const cortexOut = path.join(dir, 'cli-cortex')
    runWith({TYPESAFE_API_KEY: '', VERA_CORTEX_FIXTURE: 'plan-retry'}, '-r', '-s', 'cortex', '-o', cortexOut, 'tip')
    const cortexResult = JSON.parse(fs.readFileSync(path.join(cortexOut, 'tip/result.json'), 'utf8'))
    assert.equal(cortexResult.served, true, JSON.stringify(cortexResult))
    assert.equal(cortexResult.planningCalls, 2, 'both the malformed plan and its replacement count')

    const planCutoff = path.join(dir, 'cli-plan-cutoff')
    runWith({VERA_CORTEX_FIXTURE: 'plan-cutoff'}, '-s', 'cortex', '-o', planCutoff, 'tip')
    const refused = JSON.parse(fs.readFileSync(path.join(planCutoff, 'tip/result.json'), 'utf8'))
    assert.match(refused.transportFailure, /completion token limit/)
    assert.equal(refused.planningCalls, 1)
    assert.equal(fs.existsSync(path.join(planCutoff, 'tip/program.vera')), false)

    const failedCapture = path.join(dir, 'failed-plan.json')
    for (const [name, missingKey, args] of [
      ['http', false, ['-r']],
      ['http-local', false, ['-r', '--local', 'http://llama.example']],
      ['config', true, ['-s', 'cortex']],
      ['capture-config', true, ['--capture-plan', failedCapture]],
      ['capture-http', false, ['--capture-plan', failedCapture]],
    ]) {
      const output = path.join(dir, 'cli-' + name)
      runWith({VERA_CORTEX_FIXTURE: missingKey ? 'plan-config' : 'plan-http',
        ...(missingKey ? {DEVAGENT_API_KEY: ''} : {})}, '-o', output, ...args, 'tip')
      const failed = JSON.parse(fs.readFileSync(path.join(output, 'tip/result.json'), 'utf8'))
      assert.equal(failed.error, missingKey ? 'Missing DEVAGENT_API_KEY' : 'DevAgent HTTP 401', name)
      assert.equal(failed.transportFailure, failed.error, name)
      assert.equal(failed.planningCalls, missingKey ? 0 : 1, name)
      assert.equal(fs.existsSync(path.join(output, 'tip/program.vera')), false, name)
    }
    assert.equal(fs.existsSync(failedCapture), false)

    const batch = path.join(dir, 'supplements.tsv')
    const batchOut = path.join(dir, 'cli-supplements')
    // A previous run had one failed edit. The proposal in the new run will fail before slot 0.
    const stale = path.join(batchOut, 'first', 'refine', '0')
    fs.mkdirSync(stale, {recursive: true})
    const oldEdit = {kind: 'edit', route: 'program', ok: false, change: changes[0], prompt: thirdPrompt,
      base: fs.readFileSync(path.join(out, 'tip/program.vera'), 'utf8')}
    fs.writeFileSync(path.join(stale, 'asks.jsonl'), JSON.stringify(oldEdit) + '\n')
    fs.writeFileSync(batch, 'first\tFirst tip calculator.\nsecond\tSecond tip calculator.\nthird\t' + thirdPrompt + '\n')
    runWith({VERA_CORTEX_FIXTURE: 'supplements'}, '-j', '1', '-p', batch, '-o', batchOut, '--refine', '2', '--home-widget')
    const cutoff = 'DevAgent reply exceeded the completion token limit'
    const unavailable = 'DevAgent HTTP 503'
    for (const [label, refineError, widgetError] of [['first', cutoff, unavailable], ['second', unavailable, cutoff]]) {
      const read = file => JSON.parse(fs.readFileSync(path.join(batchOut, label, file), 'utf8'))
      assert.equal(read('result.json').served, true, label)
      assert.deepEqual(read('refine/changes.json'), [], label)
      assert.deepEqual(read('refine/outcomes.json'), [{at: null, depth: 0, stage: 'proposal', error: refineError}], label)
      const card = read('widget/asks.jsonl')
      assert.deepEqual([card.kind, card.ok, card.attempts, card.shows, card.failed], ['widget', false, 0, '', widgetError], label)
    }

    const readRefine = file => fs.readFileSync(path.join(batchOut, 'third', 'refine', file), 'utf8')
    const refinements = JSON.parse(readRefine('outcomes.json'))
    assert.deepEqual(refinements.map(({at, depth, change}) => [at, depth, change]), [['0', 0, changes[0]], ['1', 0, changes[1]]])
    const readEvents = at => readRefine(at + '/asks.jsonl').trim().split('\n').map(line => JSON.parse(line))
    const firstSectionError = 'DevAgent HTTP 502'
    const firstEvents = readEvents('0')
    assert.deepEqual(firstEvents.filter(entry => entry.kind === 'ask').map(({task, error, finish}) => [task, error, finish]), [
      ['program-edit', unavailable, undefined], ['section-edit', firstSectionError, undefined], ['program-rewrite', undefined, 'stop'],
    ])
    assert.deepEqual(refinements[0].program, {error: unavailable})
    assert.deepEqual(refinements[0].section, {error: firstSectionError})
    assert.deepEqual(refinements[0].rewrite, {ok: true, does: true, attempts: 1, rounds: 0, failed: ''})
    const rewrite = firstEvents.find(entry => entry.kind === 'rewrite')
    assert.ok(rewrite?.ok && rewrite.does && rewrite.source.includes(JSON.stringify(titles[0])))

    const secondAsks = readEvents('1').filter(entry => entry.kind === 'ask')
    assert.deepEqual(secondAsks.map(({task, provider, finish}) => [task, provider, finish]), [
      ['program-edit', 'DevAgent', 'stop'], ['section-edit', 'DevAgent', 'stop'],
    ])
    assert.equal(refinements[1].program.ok, true)
    assert.equal(refinements[1].program.does, true)
    assert.equal(refinements[1].section.cannot, 'This section does not control the screen title.')
    assert.equal(refinements[1].rewrite, undefined)

    // Only the other archive, with a real outstanding edit and no outcomes index, should reach the provider.
    const legacy = path.join(batchOut, 'legacy', 'refine', '0')
    fs.mkdirSync(legacy, {recursive: true})
    fs.writeFileSync(path.join(legacy, 'asks.jsonl'), JSON.stringify(oldEdit) + '\n')
    const rewriteOut = path.join(dir, 'cli-rewrites')
    fs.appendFileSync(batch, 'legacy\tOlder tip calculator.\n')
    runWith({VERA_CORTEX_FIXTURE: 'plan-http'}, '-p', batch, '-o', rewriteOut, '--rewrites-for', batchOut)
    assert.equal(fs.existsSync(path.join(rewriteOut, 'first/refine')), false)
    const legacyEvents = fs.readFileSync(path.join(rewriteOut, 'legacy/refine/0/asks.jsonl'), 'utf8').trim().split('\n')
    assert.equal(JSON.parse(legacyEvents.at(-1)).failed, 'DevAgent HTTP 401')

    const archive = path.join(dir, 'agent-run')
    const alias = path.join(dir, 'archive-link')
    const archiveIndex = path.join(archive, 'tip/refine/outcomes.json')
    const previousEdit = {...oldEdit, base: undefined, change: 'Change the old screen title'}
    // The old index owns just slot 0; earlier, longer runs left other replayable journals on disk.
    const staleJournal = JSON.stringify({...previousEdit, base: oldEdit.base}) + '\n'
    const previousFiles = [['language.txt', 'Old archive language\n'], ['tip/program.vera', oldEdit.base],
      ['tip/refine/outcomes.json', JSON.stringify([{change: previousEdit.change}])],
      ['tip/refine/0/asks.jsonl', JSON.stringify(previousEdit) + '\n'],
      ...['0.1', '1', '2.1'].map(at => ['tip/refine/' + at + '/asks.jsonl', staleJournal])]
    for (const [file, text] of previousFiles) {
      const target = path.join(archive, file)
      fs.mkdirSync(path.dirname(target), {recursive: true})
      fs.writeFileSync(target, text)
    }
    fs.symlinkSync(archive, alias, 'dir')
    const childAlias = path.join(dir, 'archive-child-link')
    fs.symlinkSync(path.join(archive, 'tip'), childAlias, 'dir')
    for (const [source, ...outputArgs] of [[archive, '-o', archive], [archive, '-o', path.relative(project, archive)],
      [archive, '-o', archive + '/tip/..'], [archive, '-o', alias], [archive, '-o', childAlias + '/..'], [alias]]) {
      const collision = spawnSync(process.execPath, [cli, '--rewrites-for', source, ...outputArgs, 'tip'],
        {...cliOptions({TMPDIR: dir, VERA_CORTEX_FIXTURE: 'plan-config'}), encoding: 'utf8'})
      assert.equal(collision.status, 1, collision.stderr)
      assert.match(collision.stderr, /--rewrites-for and -o must be different directories/)
      for (const [file, text] of previousFiles) assert.equal(fs.readFileSync(path.join(archive, file), 'utf8'), text, file)
    }
    const archivedSlot = path.join(archive, 'tip/refine/0')
    const detachedSlot = path.join(dir, 'detached-source-slot')
    fs.renameSync(archivedSlot, detachedSlot)
    fs.symlinkSync(detachedSlot, archivedSlot, 'dir')
    for (const part of ['tip', 'tip/refine', 'tip/refine/0']) {
      const output = path.join(dir, 'collision-' + part.replaceAll('/', '-'))
      const link = path.join(output, part)
      fs.mkdirSync(path.dirname(link), {recursive: true})
      fs.symlinkSync(part === 'tip/refine/0' ? detachedSlot : path.join(archive, part), link, 'dir')
      const collision = spawnSync(process.execPath, [cli, '--rewrites-for', archive, '-o', output, 'tip'],
        {...cliOptions({VERA_CORTEX_FIXTURE: 'plan-config'}), encoding: 'utf8'})
      assert.equal(collision.status, 1, collision.stderr)
      assert.match(collision.stderr, /Rewrite output would overwrite the source archive/)
      assert.equal(fs.existsSync(path.join(output, 'language.txt')), false)
      for (const [file, text] of previousFiles) assert.equal(fs.readFileSync(path.join(archive, file), 'utf8'), text, file)
    }
    fs.unlinkSync(archivedSlot)
    fs.renameSync(detachedSlot, archivedSlot)

    const archiveChanges = [...changes, 'Rename the screen to Tip Archive']
    const chainedChange = 'Rename the screen once more'
    const archivePreload = path.join(dir, 'archive-providers.cjs')
    fs.writeFileSync(archivePreload, `const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const archivedSlots = () => JSON.parse(fs.readFileSync(${JSON.stringify(archiveIndex)}, 'utf8')).map(row => row.at);
      const changes = ${JSON.stringify(archiveChanges)};
      const titles = ${JSON.stringify(titles)};
      const chained = ${JSON.stringify(chainedChange)};
      const verifyRewrites = process.env.VERA_CORTEX_FIXTURE === 'rewrite-verification';
      const nextFetch = global.fetch;
      const completion = content => Response.json({choices: [{finish_reason: 'stop', message: {content}}]});
      global.fetch = async (url, options) => {
        const body = JSON.parse(options.body);
        if (url === ${JSON.stringify(endpoint)}) {
          const [system, user] = body.messages.map(message => message.content);
          if (verifyRewrites && system.includes('decision backend')) {
            const {state, questions} = JSON.parse(user);
            assert.deepEqual(questions.map(q => q.id), ['does.0']);
            const at = changes.findIndex(change => questions[0].instructions.includes(change));
            assert.ok(at === 0 || at === 1);
            assert.ok(state.split('\\n').some(line => line.includes('ui.Header(') && line.includes(JSON.stringify(titles[at]))));
            return at === 0 ? new Response('private response body', {status: 503}) : completion('{"answers":["yes"]}');
          }
          if (verifyRewrites && user.startsWith('The program:\\n')) {
            if (user.includes('Repair the failed source against these diagnostics.')) {
              const source = user.slice('The program:\\n'.length, user.indexOf('\\n\\nRequest: '));
              assert.ok(source.includes('ui.RewriteFixtureMissingHeader('));
              return completion(source.replace('ui.RewriteFixtureMissingHeader(', 'ui.Header('));
            }
            const at = changes.findIndex(change => user.includes('The change asked for now: ' + change + '\\n'));
            assert.ok(at === 0 || at === 1);
            const source = user.slice('The program:\\n'.length, user.indexOf('\\n\\nIt was made for: '));
            const header = source.split('\\n').find(line => line.includes('ui.Header(') && line.includes('"Tip Calculator"'));
            assert.ok(header);
            const renamed = header.replace('"Tip Calculator"', JSON.stringify(titles[at]));
            return completion(source.replace(header, at === 0 ? renamed.replace('ui.Header(', 'ui.RewriteFixtureMissingHeader(') : renamed));
          }
          if (system.startsWith('You suggest changes')) {
            const following = user.includes('\\n\\nRefinement:\\n');
            assert.deepEqual(archivedSlots(), following ? ['0', '1', '2'] : [], 'the index must be current before a proposal');
            return completion(JSON.stringify({changes: following ? [chained] : changes}));
          }
          if (user.includes('Edits of this program could not make the change.')) return new Response('', {status: 503});
          if (user.includes('Answer with edits, not the whole program.')) {
            if (user.includes(chained)) return process.kill(process.pid, 'SIGKILL');
            const header = user.split('\\n').find(line => line.includes('ui.Header(') && line.includes('"Tip Calculator"'));
            assert.ok(header);
            const search = user.includes(changes[2]) ? header : 'A line not in the program';
            return completion(['<<<<<<< SEARCH', search, '=======', header.replace('Tip Calculator', 'Tip Archive'), '>>>>>>> REPLACE'].join('\\n'));
          }
        } else if (url === 'https://api.typesafe.ai/v1/systemone' && body.questions['does.0']) {
          const yes = body.state.includes('"Tip Archive"');
          return Response.json({answers: {'does.0': {probabilities: {yes: yes ? 1 : 0}}}});
        }
        return nextFetch(url, options);
      };`)
    const archiveEnv = {NODE_OPTIONS: runEnv.NODE_OPTIONS + ' --require=' + archivePreload}
    const indexedLegacyOut = path.join(dir, 'cli-indexed-legacy-rewrites')
    runWith(archiveEnv, '-o', indexedLegacyOut, '--rewrites-for', archive, 'tip')
    assert.deepEqual(fs.readdirSync(path.join(indexedLegacyOut, 'tip/refine')), ['0'], 'the old index uses positional slots')
    const legacyRewrite = fs.readFileSync(path.join(indexedLegacyOut, 'tip/refine/0/asks.jsonl'), 'utf8').trim().split('\n').at(-1)
    assert.equal(JSON.parse(legacyRewrite).base, oldEdit.base, 'older journals use the original program as their base')
    const interrupted = spawnSync(process.execPath, [cli, '-o', archive, '--refine', '3', '--chain', '1', 'tip'],
      {...cliOptions(archiveEnv), encoding: 'utf8'})
    assert.equal(interrupted.signal, 'SIGKILL', interrupted.stdout + interrupted.stderr)
    assert.deepEqual(JSON.parse(fs.readFileSync(archiveIndex, 'utf8')).map(({at, change}) => [at, change]),
      archiveChanges.map((change, at) => [String(at), change]))
    for (const at of ['0.1', '2.1']) {
      assert.equal(fs.readFileSync(path.join(archive, 'tip/refine', at, 'asks.jsonl'), 'utf8'), staleJournal)
    }
    const interruptedRewriteOut = path.join(dir, 'cli-interrupted-rewrites')
    runWith(archiveEnv, '-o', interruptedRewriteOut, '--rewrites-for', archive, 'tip')
    const replay = path.join(interruptedRewriteOut, 'tip/refine')
    assert.deepEqual(fs.readdirSync(replay).sort(), ['0', '1'])
    for (const at of ['0', '1']) {
      const events = fs.readFileSync(path.join(replay, at, 'asks.jsonl'), 'utf8').trim().split('\n')
      const result = JSON.parse(events.at(-1))
      assert.deepEqual([result.kind, result.change, result.failed], ['rewrite', archiveChanges[Number(at)], unavailable])
    }

    const protectedFiles = [...previousFiles.map(([file]) => file), 'tip/refine/2/asks.jsonl']
    const beforeRewrite = protectedFiles.map(file => fs.readFileSync(path.join(archive, file)))
    const verifyEnv = {...archiveEnv, VERA_CORTEX_FIXTURE: 'rewrite-verification'}
    const verifyOut = path.join(dir, 'cli-rewrite-verification')
    const replayArgs = ['-s', 'cortex', '--rewrites-for', archive]
    const stdout = runWith(verifyEnv, ...replayArgs, '-o', verifyOut, 'tip').toString()
    assert.match(stdout, /rewrite\s+1 of 2 made/)
    for (const at of [0, 1]) {
      const events = fs.readFileSync(path.join(verifyOut, 'tip/refine', String(at), 'asks.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
      const result = events.at(-1)
      const header = result.base.split('\n').find(line => line.includes('ui.Header(') && line.includes('"Tip Calculator"'))
      assert.ok(header)
      const renamed = header.replace('"Tip Calculator"', JSON.stringify(titles[at]))
      const source = result.base.replace(header, renamed).trim()
      const written = at === 0 ? result.base.replace(header, renamed.replace('ui.Header(', 'ui.RewriteFixtureMissingHeader(')).trim() : source
      assert.deepEqual([result.kind, result.change], ['rewrite', changes[at]])
      assert.deepEqual([result.ok, result.does, result.error, result.failed], [true, at === 1, at === 0 ? unavailable : undefined, ''])
      assert.deepEqual([result.attempts, result.rounds], [1, at === 0 ? 1 : 0])
      assert.deepEqual([result.written, result.source], [written, source])
    }
    const decisions = fs.readFileSync(path.join(verifyOut, 'tip/selector-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(decisions.map(event => [event.error, event.response?.answers['does.0'].choice]), [[unavailable, undefined], ['', 'yes']])
    const readProtectedFiles = () => protectedFiles.map(file => fs.readFileSync(path.join(archive, file)))
    assert.deepEqual(readProtectedFiles(), beforeRewrite)

    const selectorCollision = path.join(dir, 'collision-selector-events')
    fs.mkdirSync(path.join(selectorCollision, 'tip'), {recursive: true})
    fs.symlinkSync(path.join(archive, 'tip/refine/0/asks.jsonl'), path.join(selectorCollision, 'tip/selector-events.jsonl'))
    const collision = spawnSync(process.execPath, [cli, ...replayArgs, '-o', selectorCollision, 'tip'],
      {...cliOptions(verifyEnv), encoding: 'utf8'})
    assert.equal(collision.status, 1, collision.stderr)
    assert.match(collision.stderr, /Rewrite output would overwrite the source archive: .*selector-events\.jsonl/)
    assert.equal(fs.existsSync(path.join(selectorCollision, 'language.txt')), false)
    assert.deepEqual(readProtectedFiles(), beforeRewrite)

    const noTemperatureOut = path.join(dir, 'cli-reject-temperature')
    const noTemperature = spawnSync(process.execPath, [cli, '-s', 'cortex', '-o', noTemperatureOut, '-t', '0', 'tip'],
      {...cliOptions({VERA_CORTEX_FIXTURE: 'reject-temperature'}), encoding: 'utf8'})
    assert.equal(noTemperature.status, 1, noTemperature.stderr)
    assert.match(noTemperature.stderr, /-t is not supported by the Cortex writer/)
    assert.equal(fs.existsSync(noTemperatureOut), false)

    for (const [mode, overrides, args] of [
      ['retry', {}, []],
      ['stop', {}, []],
      ['local', {}, ['--local', 'http://llama.example', '--local-requests', 'v1', '-t', '0.3']],
      ['coder', {}, ['--coder', 'local', '--coder-base', 'http://127.0.0.1:1234/v1', '--coder-model', 'local-test', '-t', '0.3']],
      ['deepseek', {VERA_WRITER: 'deepseek', ARKESTR_API_KEY: 'fixture-deepseek'}, ['-t', '0.3']],
    ]) {
      const output = path.join(dir, 'cli-' + mode)
      runWith({VERA_CORTEX_FIXTURE: mode, ...overrides}, '-s', 'cortex', '-i', counterInput, '-o', output, ...args)
      const read = file => fs.readFileSync(path.join(output, 'request', file), 'utf8')
      const built = JSON.parse(read('result.json'))
      assert.equal(built.transportFailure, '', JSON.stringify(built))
      assert.equal(built.served, true, JSON.stringify(built))
      assert.equal(built.custom.failed, '', JSON.stringify(built))
      const vm = programVM(read('program.vera'))
      const next = vm.execute('c_bump', [vm.execute('init'), decodeRuntimeValue(['n', 0])])
      assert.equal(next.fields.get('c_count').value, 1)
      const asks = read('asks.jsonl').trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.kind === 'ask')
      assert.equal(built.custom.attempts, 2, mode)
      // The typed writer reports stop for every backend; only an actual cutoff needs extra room.
      const secondBudget = mode === 'retry' ? SCREEN_TOKENS : SECTION_TOKENS
      assert.deepEqual(asks.map(entry => [entry.finish, entry.budget]),
        [[mode === 'retry' ? 'length' : 'stop', SECTION_TOKENS], ['stop', secondBudget]], mode)
      if (mode === 'retry') assert.equal(asks[0].reply, null, 'the cutoff must not be logged as usable code')
      if (mode === 'retry' || mode === 'stop') {
        assert.ok(asks.every(entry => !Object.hasOwn(entry, 'temperature') && !entry.error), mode)
      } else {
        assert.deepEqual(asks.map(entry => entry.temperature), [0.3, 0.3], mode)
      }
    }

    const retryFailureOut = path.join(dir, 'cli-retry-http')
    runWith({VERA_CORTEX_FIXTURE: 'retry-http'}, '-s', 'cortex', '-i', counterInput, '-o', retryFailureOut)
    const failedRequest = path.join(retryFailureOut, 'request')
    const failedRetry = JSON.parse(fs.readFileSync(path.join(failedRequest, 'result.json'), 'utf8'))
    assert.equal(failedRetry.error, unavailable)
    assert.equal(failedRetry.transportFailure, unavailable)
    assert.equal(fs.existsSync(path.join(failedRequest, 'program.vera')), false)
    const failedAsks = fs.readFileSync(path.join(failedRequest, 'asks.jsonl'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).filter(entry => entry.kind === 'ask')
    assert.deepEqual(failedAsks.map(({label, task, budget, finish, reply, error}) => [label, task, budget, finish, reply, error]), [
      ['request', 'section', SECTION_TOKENS, 'length', null, undefined],
      ['request', 'section', SCREEN_TOKENS, undefined, undefined, unavailable],
    ])
    assert.deepEqual(failedAsks[0].usage, cutoffUsage)
    // Capturing just a plan, unlike a new generation, does not own the writer's journal.
    const journal = path.join(failedRequest, 'asks.jsonl')
    const lastGeneration = fs.readFileSync(journal, 'utf8')
    runWith({VERA_CORTEX_FIXTURE: 'plan-http'}, '--capture-plan', failedCapture, '-i', counterInput, '-o', retryFailureOut)
    assert.equal(fs.readFileSync(journal, 'utf8'), lastGeneration)
    // Reusing -o for a run that never reaches the writer must not report the last run's attempts.
    runWith({VERA_CORTEX_FIXTURE: 'plan-http'}, '-s', 'cortex', '-i', counterInput, '-o', retryFailureOut)
    assert.equal(JSON.parse(fs.readFileSync(path.join(failedRequest, 'result.json'), 'utf8')).error, 'DevAgent HTTP 401')
    assert.equal(fs.readFileSync(journal, 'utf8'), '')

    const catalogueInput = path.join(dir, 'catalogue.json')
    fs.writeFileSync(catalogueInput, JSON.stringify({prompt: 'Make a four-minute tea timer that vibrates when it ends.'}))
    for (const [task, budget, finish] of [
      ['content', 380, 'length'], ['catalogue-hole', 500, 'length'],
      ['content', 380, 'content_filter'], ['catalogue-hole', 500, 'stop'], ['content', 380, null],
    ]) {
      const fixture = task + ':' + finish
      const output = path.join(dir, 'cli-cutoff-' + task + '-' + finish)
      runWith({VERA_CORTEX_FIXTURE: fixture}, '-r', '-s', 'cortex', '-i', catalogueInput, '-o', output)
      const request = path.join(output, 'request')
      const result = JSON.parse(fs.readFileSync(path.join(request, 'result.json'), 'utf8'))
      const error = finish === 'length' ? cutoff : 'DevAgent returned no complete text'
      assert.equal(result.error, error, fixture)
      assert.equal(result.transportFailure, error, fixture)
      assert.equal(fs.existsSync(path.join(request, 'program.vera')), false, fixture)
      const journal = fs.readFileSync(path.join(request, 'asks.jsonl'), 'utf8')
      const asks = journal.trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.kind === 'ask')
      assert.deepEqual(asks.map(entry => entry.task), task === 'content' ? ['content'] : ['content', 'catalogue-hole'])
      if (task === 'catalogue-hole') {
        assert.equal(asks[0].finish, 'stop', 'Content must complete before asking for the hole')
        assert.equal(asks[0].error, undefined)
      }
      const last = asks.at(-1)
      assert.deepEqual([last.label, last.budget, last.error], ['request', budget, error], fixture)
      if (finish === null) {
        assert.equal(last.finish, undefined, fixture)
        assert.equal(last.usage, undefined, fixture)
      } else {
        assert.deepEqual([last.provider, last.model, last.finish], ['DevAgent', 'cortex-light', finish], fixture)
        assert.deepEqual(last.usage, {prompt_tokens: 120, completion_tokens: budget + 4096, total_tokens: 120 + budget + 4096,
          completion_tokens_details: {reasoning_tokens: 4096}}, fixture)
      }
      assert.equal(Object.hasOwn(last, 'reply'), false, fixture)
      if (finish === 'content_filter') assert.ok(!journal.includes(filteredTitle), fixture)
    }

    const prompt = 'Make a reading log with a total page count and a field for the book title.'
    global.fetch = async (url, options) => {
      assert.equal(url, endpoint)
      assert.equal(options.headers.Authorization, 'Bearer fixture-key')
      return Response.json({choices: [{finish_reason: 'stop', message: {content: JSON.stringify({prompt})}}]})
    }
    process.env.VERA_WRITER = env.VERA_WRITER
    process.env.VERA_DEVAGENT_MODEL = env.VERA_DEVAGENT_MODEL
    process.env.VERA_SELECTOR = 'cortex'
    const playgroundOutput = path.join(dir, 'playground')
    const playgroundPreload = path.join(__dirname, 'cortex-playground-fixture.cjs')
    const playgroundEnv = {...env, ARKESTR_API_KEY: '', DEEPSEEK_API_KEY: '', TYPESAFE_API_KEY: '', EXA_API_KEY: '',
      VERA_CORTEX_FIXTURE: '', VERA_PLAYGROUND_CRASH: '', NODE_OPTIONS: `--require="${preload}" --require="${playgroundPreload}"`}
    let playgroundCredentials = playgroundEnv
    app = createPlayground({output: playgroundOutput, credentials: () => playgroundCredentials})
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${app.server.address().port}`
    const state = () => originalFetch(url + '/api/state').then(reply => reply.json())
    const {token, writer, cortexOnly} = await state()
    assert.deepEqual(writer, {provider: 'DevAgent', model: 'cortex-light'})
    assert.equal(cortexOnly, true)
    const post = async (route, body) => {
      const response = await originalFetch(url + route, {method: 'POST',
        headers: {'Content-Type': 'application/json', 'X-Playground-Token': token}, body: JSON.stringify(body)})
      assert.equal(response.status, 202, JSON.stringify(await response.json()))
    }
    await post('/api/random', {})
    let generated
    for (let i = 0; i < 100; i++) {
      generated = (await state()).promptGeneration
      if (generated?.status === 'complete') break
      await delay(10)
    }
    assert.equal(generated?.status, 'complete', JSON.stringify(generated))
    assert.equal(generated.provider, 'DevAgent')
    assert.equal(generated.model, 'cortex-light')
    assert.equal(generated.prompt, prompt)
    assert.equal((await state()).history.length, 0, 'random prompt generation must not run the pipeline')

    const runPlayground = async planningCalls => {
      const previousId = (await state()).history[0]?.id
      await post('/api/run', {prompt: artifact.prompt})
      let completed
      const deadline = Date.now() + 20000
      do {
        completed = (await state()).history[0]
        if (completed?.finishedAt && completed.id !== previousId) break
        await delay(25)
      } while (Date.now() < deadline)
      assert.ok(completed?.finishedAt && completed.id !== previousId, JSON.stringify(completed))
      const runDir = path.join(playgroundOutput, completed.id)
      const read = file => fs.readFileSync(path.join(runDir, 'cloud', file), 'utf8')
      const savedRun = JSON.parse(fs.readFileSync(path.join(runDir, 'comparison.json'), 'utf8'))
      const cloud = completed.paths.cloud
      assert.equal(cloud.planningCalls, planningCalls)
      assert.equal(savedRun.paths.cloud.planningCalls, planningCalls)
      const assertSelectorCalls = expected => {
        assert.equal(cloud.selectorCalls, expected)
        assert.equal(savedRun.paths.cloud.selectorCalls, expected)
      }
      return {cloud, read, cloudDir: path.join(runDir, 'cloud'), assertSelectorCalls}
    }

    const success = await runPlayground(1)
    assert.equal(success.cloud.status, 'complete', JSON.stringify(success.cloud))
    assert.equal(success.cloud.served, true)
    assert.equal(JSON.parse(success.read('result.json')).planningCalls, 1)
    const events = success.read('selector-events.jsonl').trim().split('\n').map(JSON.parse)
    assert.ok(events.length > 0)
    success.assertSelectorCalls(events.length)
    for (const event of events) {
      assert.equal(event.selector, 'cortex')
      assert.equal(event.error, '')
      assert.equal(event.response.model, 'cortex-light')
      assert.equal(event.response.calibrated, false)
    }
    assert.deepEqual(success.cloud.selectorSource, {provider: 'DevAgent', models: ['cortex-light']})

    playgroundCredentials = {...playgroundEnv, VERA_PLAYGROUND_CRASH: '1'}
    const crashed = await runPlayground(null)
    assert.equal(crashed.cloud.status, 'failed')
    assert.equal(crashed.cloud.error, 'Host process failed or exceeded its limit')
    assert.equal(crashed.read('playground-child.log'), 'started\nplan\nselector\n')
    assert.equal(Object.hasOwn(JSON.parse(crashed.read('result.json')), 'planningCalls'), false)
    assert.equal(fs.existsSync(path.join(crashed.cloudDir, 'selector-events.jsonl')), false)
    crashed.assertSelectorCalls(null)

    const partialPreload = path.join(dir, 'playground-crash-after-selector.cjs')
    fs.writeFileSync(partialPreload, `const fs = require('node:fs');
      const append = fs.appendFileSync;
      fs.appendFileSync = (file, ...args) => {
        append(file, ...args);
        if (require('node:path').basename(file) === 'selector-events.jsonl') process.exit(1);
      };`)
    playgroundCredentials = {...playgroundEnv, NODE_OPTIONS: playgroundEnv.NODE_OPTIONS + ` --require="${partialPreload}"`}
    const partial = await runPlayground(null)
    assert.equal(partial.cloud.error, 'Host process failed or exceeded its limit')
    const event = JSON.parse(partial.read('selector-events.jsonl'))
    assert.equal(event.selector, 'cortex')
    assert.equal(event.error, '')
    partial.assertSelectorCalls(1)
    assert.equal(partial.cloud.selectorMs, event.ms)

    playgroundCredentials = {...playgroundEnv, VERA_CORTEX_FIXTURE: 'plan-http'}
    const planFailed = await runPlayground(1)
    assert.equal(planFailed.cloud.error, 'DevAgent HTTP 401')
    assert.equal(planFailed.read('playground-child.log'), 'started\n')
    assert.equal(JSON.parse(planFailed.read('result.json')).planningCalls, 1)
    planFailed.assertSelectorCalls(0)

    playgroundCredentials = {...playgroundEnv, DEVAGENT_API_KEY: ''}
    const misconfigured = await runPlayground(0)
    assert.equal(misconfigured.cloud.status, 'failed')
    assert.equal(misconfigured.cloud.error, 'Missing DEVAGENT_API_KEY')
    assert.equal(fs.existsSync(path.join(misconfigured.cloudDir, 'playground-child.log')), false)
    misconfigured.assertSelectorCalls(0)
    console.log('Cortex: configuration, timer units, CLI retries and temperatures, planning counts, batch failures, Jev and Playground passed')
  } finally {
    global.fetch = originalFetch
    if (savedWriter === undefined) delete process.env.VERA_WRITER
    else process.env.VERA_WRITER = savedWriter
    if (savedModel === undefined) delete process.env.VERA_DEVAGENT_MODEL
    else process.env.VERA_DEVAGENT_MODEL = savedModel
    if (savedSelector === undefined) delete process.env.VERA_SELECTOR
    else process.env.VERA_SELECTOR = savedSelector
    if (app) { app.close(); await new Promise(resolve => app.server.close(resolve)) }
    fs.rmSync(dir, {recursive: true, force: true})
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
