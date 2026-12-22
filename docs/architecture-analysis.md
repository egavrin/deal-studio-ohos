# VERA Studio on HarmonyOS — architecture analysis

**Scope.** This document analyses the implementation and documentation in this repository
(`deal-studio-ohos`, the app `com.vera.probe.dyn`) and validates the architecture against a real
end-to-end run on the connected HarmonyOS device. It describes the language, compiler, VM, generation
pipeline, on-device execution/rendering, host-app structure, native layer, and the measured device
behaviour.

**Tree analysed.** Branch `cortex/persisted-run-log` at commit `d6d9797` (the PR #55 branch after
merging upstream `main` at `6c70d37`).

**Evidence conventions.** `[C]` = verified in code with `path:line`; `[D]` = verified in a repository
document; `[E]` = observed on the device in this session, with the command/output or log line quoted.
Documentation that has drifted from the code is called out where it matters (notably
`docs/vera-ui-architecture.md`, which says so itself, and the older counts in `docs/architecture.html`).

---

## 0. Executive summary

VERA Studio is a HarmonyOS application that turns a plain-language request into a working app made of
native ArkUI components. The generated app is a program in **VERA-L**, a small statically-typed
language; the program is written (mostly) by a cloud chat model, **compiled on the phone**, executed by
an in-process **virtual machine**, and drawn by one renderer that maps the VM's data tree onto ArkUI.
The program never touches ArkUI or the platform directly: it returns *data*, the host owns every
native object and every system call.

Three design choices carry the architecture:

1. **The catalogue is the single source of truth.** One table describes each `std/ui` component; the
   compiler's accepted signatures, the prompt text and the renderer's vocabulary are all generated
   from it ([C] `entry/src/main/ets/vera/VeraUiCatalog.ets:167`, `VeraCompiler.ets:1231`,
   `describeCatalogForPrompt` at `VeraUiCatalog.ets:811`). The renderer keeps a second explicit list of
   node kinds and reports any drift against the catalogue at mount ([C]
   `components/VeraPreview.ets:607`, `:618-627`).
2. **Compilation and checking happen on the device.** The model's reply is parsed, type-checked against
   the catalogue and platform index, compiled to VBC2 bytecode, smoke-run, and only then served
   ([C] `VeraCompiler.ets:3426`, `GeneratePage.ets:1579-1808`, `VeraSmoke.ets`). Compiler diagnostics go
   back to the model for at most three attempts.
3. **The VM is sealed.** It runs bytecode with an external-function table and no system handle; the
   only outward path is an *effect* queued from a handler and executed by the host after the handler
   returns ([C] `VeraInterpreter.ets:133`, `VeraUi.ets:440-470`, `VeraPreview.ets:2423`). A wrong
   generation can produce a wrong screen or a trapped program, not an arbitrary system call.

Today there are two families of screen construction, chosen by the route:

* **Compose-first (agent) path** — the model writes a *plan of needs* in JSON; the phone chooses
  catalogue blocks (parts/sections), has the model fill their content, and assembles and compiles the
  program on the device. A simple screen may involve no model-written program at all.
* **Model-written program path** — the model writes the whole VERA-L program (from scratch, as a
  refinement, or as a game/surface/3D program), with retries fed by compiler diagnostics.

Both end in the same place: VBC2 → VM → data UI tree → ArkUI, with state persisted per project
version and every run optionally logged to an append-only run log.

**Key counts (verified in this tree):** 71,256 lines of ArkTS in `entry/src/main/ets`; 64
`std/ui` components in the catalogue; 60 style sets; 16 icons; 6 theme presets; 31 VM opcodes;
317 lines in the main prompt (`vera-skill.txt`); 3 generation modes; 7 `std` modules exposed to
programs.

![Figure 1 — Where each part runs: the cloud model supplies plan/source text; the host app routes, compiles, runs the sealed VM and renders; the renderer is the only bridge to ArkUI](figures/1-system-map.svg)

*Figure 1 — System map. The VM holds no system handle: data goes to the renderer, taps come back as handler dispatches, and platform calls leave through a queued effect.*

---

## 1. Repository and host-app map

| Piece | Location | Role |
|---|---|---|
| App manifest | `AppScope/app.json5`, `entry/src/main/module.json5` | Bundle `com.vera.probe.dyn`; abilities `EntryAbility`, `VeraFormAbility` (form), `UsbNetAbility` (VPN) |
| UI pages | `entry/src/main/ets/pages/` | `AppShell` navigation; `Index` (library), `ProjectPage`, `GeneratePage`, `RunnerPage`, `ChatPage`/`ChatListPage`, `AppsPage`, `SettingsPage`, `WidgetBindPage` |
| Renderer | `entry/src/main/ets/components/VeraPreview.ets` (5,460 lines) | The one component that draws a generated program and dispatches its input |
| Language | `entry/src/main/ets/vera/VeraCompiler.ets` (3,435), `VeraInterpreter.ets` (627) | Lexer/parser/analyser/bytecode compiler; VM |
| UI model | `VeraUi.ets` (1,226), `VeraUiCatalog.ets` (882), `VeraTheme.ets` (632), `VeraIcons.ets` (69), `VeraGfx.ets` (439) | Decode/validate the view tree, the component table, style presets, icons, vector graphics |
| Composition | `VeraCompose.ets` (4,866), `VeraTemplates.ets` (4,485), `VeraLayouts.ets`, `VeraHoles.ets`, `VeraComposition.ets` | Parts, sections, layouts, holes, the composable record |
| Agent | `entry/src/main/ets/vera/agent/` | Route (`VeraBuildRoute`), plan (`NeedsPlan`), choose (`NeedsChoose`), align, fill, section writers, surface/3D/widget writers, surface play |
| Models | `DeepSeekEngine.ets` (1,341), `LlamaEngine.ets` (206 + NAPI) | Cloud OpenAI-compatible chat; on-device llama.cpp |
| Discovery | `VeraIntentRegistry.ets`, `VeraIntentIndex.ets`, `VeraSdkIndex.ets`, `VeraUiIndex.ets`, `VeraEmbeddings.ets` | Keyword and embedding search over intents, SDK functions and UI components |
| Platform seam | `VeraIntents.ets`, `VeraSdkBackend.ets` (5,430), `VeraCalendarSdk.ets` | `insightIntentDriver` dispatch, curated SDK adapters, Calendar Kit |
| Storage | `ProjectStore.ets` (451), `SettingsStore.ets` (404), `VeraRunLog.ets` | Projects/versions/state, device settings, run log |
| Widgets | `VeraLiveWidget.ets` (1,106), `LiveFormService.ets`, `FormBindings.ets`, `formability/VeraFormAbility.ets`, `widget/` | Home-screen cards and the form extension |
| Native | `entry/src/main/cpp/` (2,507 lines) | `libllama.so` (llama.cpp), `libphys.so` (Jolt), `libusbnet.so` |
| Host checks | `tools/vera-harness/` (≈70 checks) | Node runner over the `.ets` sources, mock models, render proofs |

The module declares one UI ability (`EntryAbility`), a form extension (`VeraFormAbility`) and a VPN
extension (`UsbNetAbility`) ([C] `entry/src/main/module.json5`); the form and VPN are described in
§6.7 and §6.10. The app targets OpenHarmony (`runtimeOS: "OpenHarmony"`).

---

## 2. The VERA-L language

### 2.1 Surface syntax

VERA-L is deliberately small. The lexer's keyword set is `import as from class function async let if
else while for of break continue return true false null try catch new` ([C]
`VeraCompiler.ets:422-425`). The parser accepts:

* imports (`import * as ui from "std/ui"`);
* `@jsonable` classes with typed fields — the annotation marks the state classes whose values the host
  may serialise;
* functions, including `async` functions and lambdas;
* statements `let`, assignment, `if`/`else`, `while`, `for (... of ...)`, `break`, `continue`,
  `return`, `try`/`catch`, expression statements ([C] `VeraCompiler.ets:851-930`);
* expressions: numbers, strings, booleans, null, arrays, object literals, field select, index,
  calls, unary/binary operators, lambdas, `await`, and the ensure-not-null postfix (`!`) ([C]
  `VeraCompiler.ets:178-291`).

Line comments (`//`) are the only comment form; block comments do not parse ([D]
`docs/examples/shanghai-layover.vera:13-14`; [C] `VeraCompiler.ets:468-480`). String literals
support `\n`, `\t`, `\\`, `\"` and `\uXXXX` escapes ([C] `VeraCompiler.ets:505-537`). Platform
parameters are nevertheless passed as flat name/value arrays and the host builds the JSON payload,
so a program never has to construct JSON text ([D] `docs/intent-call-contract.md:10-25`).

The language changed over time: `docs/examples/shanghai-layover.vera` and the checked-in `vera-src/`
sources import `std/intent` and `std/calendar`, which the current compiler no longer registers.
The current registry is `std/ui`, `std/time`, `std/math`, `std/strings`, `std/sdk`, `std/gfx`,
`std/scene` ([C] `VeraCompiler.ets:1602-1608`). Saved programs still run because they are executed
from stored VBC2, not recompiled from source; but old *sources* are historical artifacts.

### 2.2 Types

The type system has primitives (`int`, `number`, `string`, `boolean`), class types (identity strings
such as `std/gfx:Shape`), arrays, nullable types, function types and namespace types ([C]
`VeraCompiler.ets:293-355`). The analyser performs assignability with subtype rules (`identical`,
`subtypeOf`, `assignable`, `VeraCompiler.ets:355-390`) and enforces the signatures of every external
function.

The **state class** is part of the program contract: `init()` returns it, every handler takes it and
returns it, `view(state)` reads it. State values are carried across program versions by a shape
check: the VM exposes every class identity and field list it builds (`classShapes`, [C]
`VeraInterpreter.ets:154-161`), and the host only restores saved state when the stamp and shape
still match ([C] `ProjectStore.ets:143-171`, `VeraStateCarry.ets`).

### 2.3 Program contract

Every program is a set of functions; the VM can call any of them as an entry ([C]
`VeraCompiler.ets:2572-2575`). The host and the checks rely on:

| Entry | Signature | Used by |
|---|---|---|
| `init` | `() -> AppState` | boot: initial state ([C] `VeraPreview.ets:704`) |
| `view` | `(state) -> ui.View` | every render ([C] `VeraPreview.ets:1102`) |
| handlers | `(state, value: number\|string\|boolean) -> state`, or `(state, pointer: gfx.Pointer)`, or `(state, event: scene.Event)` | taps, fields, surfaces, 3D events ([C] `VeraCompiler.ets:3094-3108`) |
| `widget` | `(state[, size]) -> ui.View`, synchronous | home-screen cards ([C] `VeraCompiler.ets:1567-1579`) |
| `widgetRefresh` | synchronous update of a card | periodic card refresh ([C] `VeraCompiler.ets:1579-1585`) |

The compiler derives the handler map (`CompileResult.handlers`) so the smoke runner can call every
handler before a program is served ([C] `VeraCompiler.ets:3043-3060`).

### 2.4 `std/ui` — the UI language

`std/ui` is not hand-written: the compiler's module interface is generated from the catalogue ([C]
`VeraCompiler.ets:1231-1259`). The catalogue currently contains **65 components** ([C]
`VeraUiCatalog.ets:167`; counted entries) across primitives and composites — e.g. `Column`, `Row`,
`Card`, `Scroll`, `Text`, `Spacer`, `Image`, `Path`, `Button`, `Cell`, `TextField`, `Toggle`,
`Checkbox`, `Slider`, `Canvas`, `Grid`, `Motion`, `Layers`, `Transform`, `Surface`, `World`,
`ListItem`, `Ticker`, `Divider`, `BackHandler`, `Progress`, `ProgressRing`, `Select`, `Tabs`,
`AppTheme`, `Hero`, `AdaptiveColumns`, `Header`, `Section`, `ListGroup`, `InsetBanner`,
`EmptyState`, `Stat`, `MetricGroup`, `TileGrid`, `Tile`, `NumberText`, `ClockText`, `NumberStat`,
`NumberField`, `TimeField`, `DateField`, `NumberListItem`, `ActionBar`, timelines, tables,
sparklines and the remaining composites.

Each row carries the language name, the node kind, typed props, a summary, an optional "when to reach
for it" guidance string, and whether the card renderer supports it ([C]
`VeraUiCatalog.ets:42-82`). Styles are closed sets: **60 style sets** are defined ([C]
`VeraUiCatalog.ets:84`), and `resolveStyle` maps a style name to a concrete vocabulary ([C]
`VeraUiCatalog.ets:682`).

![Figure 2 — One catalogue row feeds three consumers: the compiler signature, the prompt paragraph and the renderer branch; the renderer checks the list at mount](figures/2-catalogue.svg)

*Figure 2 — The catalogue triangle. A drift between the catalogue and the renderer is reported at startup rather than discovered as a blank area in a generated app.*

The typed-number layer is a deliberate design response to a real failure mode: the language has no
number formatting and no string-to-int. `IntText`/`IntStat`/`IntListItem` take a number and
`IntField`/`TimeField` return one; the decoder formats them through `formatVeraNumber`
([C] `VeraUi.ets:89-160`, `VeraUiNode.numberValue/prefix/suffix/decimals` at `VeraUi.ets:61-82`).

The catalogue also defines **34 core components** that are always described to the model when the
catalogue is cut down ([C] `VeraUiCatalog.ets:703-713`) and an embedding-selectable remainder
(`selectUiComponents`, `VeraUiCatalog.ets:738`).

### 2.5 Other `std` modules

| Module | Contents | Source |
|---|---|---|
| `std/time` | clock arithmetic/formatting | [C] `VeraCompiler.ets:1314` |
| `std/math` | arithmetic helpers | [C] `VeraCompiler.ets:1295` |
| `std/strings` | string helpers | [C] `VeraCompiler.ets:1346` |
| `std/sdk` | one function, `call(target, params, mode, handler): int`: intents and SDK targets | [C] `VeraCompiler.ets:1390-1395`, [D] `docs/intent-call-contract.md` |
| `std/gfx` | shape constructors and the `gfx.Pointer` passed to a `ui.Surface` | [C] `VeraCompiler.ets:1402-1425`, `VeraGfx.ets` |
| `std/scene` | things, events and poses for `ui.World` | [C] `VeraCompiler.ets:1441-1455`, `VeraScene.ets`, `VeraPhysics.ets` |

`std/sdk.call` has two target shapes, distinguished by the target string: an intent address
(`bundle/module/ability[/IntentName]`, three or four slash-separated parts) or an SDK index entry
(dots). The compiler checks SDK targets against a **static index built offline**
(`isValidSdkTarget`, [C] `VeraCompiler.ets:4`, `:2273`), so a target the model invented is a compile
error rather than a silent no-op; intent values are no longer type-checked because the typed intent
catalogue was retired ([C] `VeraCompiler.ets:1368-1389` — the comment records the trade-off).

### 2.6 Purity, effects, traps, limits

* `view` is re-run on every state change and must be pure. Effects are refused while it runs:
  `UiHostEnvironment.effectsAllowed` is false during `renderView` and true only around a handler
  ([C] `VeraUi.ets:461-470`, `VeraPreview.ets:1092-1100`, `:2236-2246`).
* A handler that asks for a platform call queues a `HostEffect`; the host drains the queue after the
  handler returns ([C] `VeraUi.ets:440-460`, `VeraPreview.ets:2296-2325`).
* Runtime traps carry codes (`R0001`, `R0015`, `R0017`, `R0021`, …), and the renderer catches them,
  shows `Action error:`/`View error:`, and stops the program's timers ([C]
  `VeraInterpreter.ets:47`, `VeraPreview.ets:2236-2295`).
* The VM enforces a step budget (5,000,000 per `execute`, [C] `VeraInterpreter.ets:141`, `:184-185`) and the
  view decoder enforces a depth limit of 8 ([C] `VeraUi.ets:1028`).

---

## 3. Compiler and bytecode

### 3.1 Pipeline

`compileVeraSource(source, sourceName, options)` is the single entry point ([C]
`VeraCompiler.ets:3426-3435`):

```ts
let app = new Parser(source, sourceName).parse()
let model = new Analyzer(app, options).analyze()
let module = new BytecodeCompiler(model).compile()
let result = new CompileResult(serializeVbc2(module))
result.handlers = handlersOf(model)
result.unreadFields = unreadStateFields(app)
```

* **Lexer/Parser** (`Parser`, [C] `VeraCompiler.ets:612-1519`): hand-written, diagnostic-recording,
  error-synchronising recursive descent.
* **Analyser** (`Analyzer`, [C] `VeraCompiler.ets:1520-2560`): name resolution, type checking,
  external-module signatures generated from the catalogues, handler-role checks, widget contract
  checks, `sdk.call` target checks. Errors are `CompileError` carrying `Diagnostic[]` ([C]
  `VeraCompiler.ets:390-410`), which the generation loop feeds back to the model.
* **Bytecode compiler** (`BytecodeCompiler`, [C] `VeraCompiler.ets:2561-2920`): one stack-machine
  function per source function, with locals, captured cells, jumps, closures and class construction.
* **Serialisation**: VBC2 is JSON `["VBC2", entries, functions]`; each function is
  `[name, parameterCount, localCount, isAsync, instructions, lines]` ([C]
  `VeraCompiler.ets:2921-2967`).

![Figure 3 — Compiler pipeline: source → parser → analyzer → bytecode compiler → VBC2 → VM; diagnostics are fed back for the retry loop](figures/3-compiler.svg)

*Figure 3 — Compilation stays on the phone. The analyzer checks types, catalogue signatures, handler roles and `sdk.call` targets before a program can run.*

### 3.2 Instruction set

`Instruction` is `{op, value, numValue, boolValue, slot, name, module, operator, target, count,
awaited, classIdentity, fields, functionName, captures}` ([C] `VeraInterpreter.ets:66-84`). The VM
executes **31 opcodes** ([C] `VeraInterpreter.ets:186-458`; encoded by `encodeInstruction`,
`VeraCompiler.ets:2921-2958`):

`push-number`, `push-int`, `push-string`, `push-boolean`, `push-null`, `load-local`, `store-local`,
`load-capture`, `store-capture`, `load-function`, `load-external`, `pop`, `duplicate`, `unary`,
`binary`, `jump`, `jump-if-false`, `call`, `return`, `make-array`, `array-push`, `array-pop`,
`length`, `string-symbols`, `ensure-not-null`, `load-index`, `store-index`, `make-object`,
`load-field`, `store-field`, `make-closure`.

This is a compact, non-optimising compiler: its purpose is a safe, fast, retryable execution of
small programs, not throughput.

---

## 4. The virtual machine

`VirtualMachine` (`VeraInterpreter.ets:133`) is a straightforward interpreter:

* a function table from the module; `execute(entry, args)` creates a `Frame` and runs it ([C]
  `VeraInterpreter.ets:163-171`);
* each frame has an operand stack, locals as `Cell` objects (so closures share mutable slots),
  captured cells, a program counter and a step counter ([C] `VeraInterpreter.ets:106-156`);
* values are `VeraNumberValue`, `VeraStringValue`, `VeraBooleanValue`, `VeraNullValue`,
  `VeraArrayValue`, `VeraObjectValue` (class identity + field map), `FunctionValue`,
  `ExternalFunctionValue` ([C] `VeraInterpreter.ets:13-45`);
* external functions are dispatched through a `HostEnvironment`; `EmptyHostEnvironment` refuses
  everything ([C] `VeraInterpreter.ets:60-64`);
* `encodeRuntimeValue`/`decodeRuntimeValue` serialise state for persistence ([C]
  `VeraInterpreter.ets:485-553`), and `deserializeVbc2` reads a stored bytecode module ([C]
  `VeraInterpreter.ets:554`).

The VM holds **no** ArkUI object, socket, timer or clock. Time, randomness and all platform access are
external functions provided by the host environment (`std/time`, `std/sdk`, `std/gfx`, `std/scene`).
That is what allows the same bytecode to run in the app, in a smoke runner, and in host checks.

---

## 5. Generation pipeline

### 5.1 Modes and configuration

`GeneratePage` cycles three modes ([C] `GeneratePage.ets:853`, `SettingsStore.ets:87-89`):

| Mode | Model location | Who writes source |
|---|---|---|
| `deepseek` (cloud) | any OpenAI-compatible `/chat/completions` endpoint | the model; phone compiles |
| `local` | Qwen2.5-Coder-3B-Instruct Q4_K_M in-process via llama.cpp | the model; phone compiles |
| `server` | `vera-server` over HTTP | the server returns source + VBC2 |

Configuration is never compiled in. It is passed as launch parameters and stored in
`{filesDir}/vera/settings.json`: `deepseekKey`/`cloudKey`, `apiBase`, `apiModel`, `typesafeKey`,
`exaKey`, `reasoningEffort`, `jevProxy`, `veraServer` ([C] `SettingsStore.ets:86-176`,
`EntryAbility.ets:95-340`, [D] `CLAUDE.md`). Device-only parameters are ignored when another app
starts the ability (the exported ability would otherwise be a confused deputy; [C]
`EntryAbility.ets:95-114`, `components/LaunchTrust.ets`).

### 5.2 Prompt assembly

* `entry/src/main/resources/rawfile/vera-skill.txt` (317 lines) is the main prompt, with
  `{{UI_CATALOG}}` and `{{UI_TOOL_NOTE}}` splice points ([C] `vera-skill.txt:61-62`).
* `GeneratePage.loadResources` loads it plus `vera-surface-skill.txt` and `vera-world-skill.txt`
  ([C] `GeneratePage.ets:933-951`).
* For a model-written program, the catalogue may be cut to the components the request needs:
  `selectUiForPrompt` has `full`, `phrases` (an LLM lists needs; each is embedded and searched in
  `VeraUiIndex`) and `prompt` (one embedding query) ([C] `VeraUiSelect.ets:1-60`). The selected set
  is closed under `selectUiComponents`, and the prompt gets `UI_TOOL_NOTE` telling the model it may
  look up anything absent ([C] `VeraUiSelect.ets:25-31`).
* The final system prompt is `skillText.replace('{{UI_CATALOG}}', describeCatalogForPrompt(selected))`
  ([C] `GeneratePage.ets:1395`).
* Request history is prepended for refinements (`modelRequestHistory`,
  `GeneratePage.ets:542-551`).

The prompt's own text is the language and design contract: source-only output; the
`AppState`/`init`/`view`/handler shape; immutable state updates and a pure `view`; refinement and
repair rules; restricted syntax (`===` only, no ternary, annotated `let`, no `++`, no arrow
functions, `switch`, spread or destructuring); and the `std/time`, `std/math`, `std/strings`
reference ([C] `vera-skill.txt:1-120`). The UI catalogue is spliced in at line 61, and the
visual-composition section tells the model to use only catalogue components/styles/icons or a
discovery tool ([C] `vera-skill.txt:63-120`).

### 5.3 The cloud engine

`DeepSeekEngine` posts to `{baseUrl}/chat/completions` with a Bearer key, streaming SSE
([C] `DeepSeekEngine.ets:10-25`, `:1159`). The body includes `model`, `messages`, `stream: true`,
`stream_options.include_usage`, temperature and `max_tokens` ([C] `DeepSeekEngine.ets:1199-1240`).

Provider dialect is chosen from the configured host/model (`SettingsStore.isDeepSeek`, [C]
`SettingsStore.ets:342-345`): DeepSeek-native requests carry `thinking: {type: enabled|disabled}` and
`reasoning_effort`; other OpenAI-compatible providers get `reasoning_effort` when thinking is on and
`enable_thinking: false` for the fast side calls ([C] `DeepSeekEngine.ets:1209-1237`). This is what
lets one app target `api.deepseek.com`, dashscope's `deepseek-v4.1-flash-1017` and `glm-5.2` without
rebuilding.

The engine offers tools: `find_sdk_function`, `find_intent_function`, `find_ui_component` and, when an
Exa key is set, `web_search` ([C] `DeepSeekEngine.ets:214-242`). A generation can have tool rounds
inside one attempt; when the round budget is exhausted it forces a final tools-off request rather
than losing the answer ([C] `DeepSeekEngine.ets:104-110`, `:756-825`). Auxiliary calls (plan,
component needs, section content) are recorded as `SideCall`s for the metrics screen ([C]
`DeepSeekEngine.ets:136-151`, `:607-618`).

The local engine uses the same `GenerateRequest` shape but calls the llama.cpp NAPI with a GBNF
grammar (`vera.gbnf`) and Qwen chat formatting ([C] `LlamaEngine.ets:99-206`). Server mode skips
generation entirely: it POSTs the prompt (or a refine request) and receives source + bytecode ([C]
`GeneratePage.ets:1414-1550`).

### 5.4 Discovery: intents, SDK functions, components

* **SDK targets**: `VeraSdkIndex` + a bundled index (`rawfile/sdk-index.json`, `sdk-embeddings.bin`);
  `find_sdk_function` returns targets whose adapters exist in `VeraSdkBackend.ets` ([D]
  `docs/sdk-backend-500.md`; [C] `VeraSdkIndex.ets`).
* **Intents**: `VeraIntentCatalog.ets` rows and the *device registry* read by `VeraIntentRegistry`
  (`loadRegistry`), with per-intent summaries/embeddings (`intent-summaries.json`,
  `intent-embeddings.json`); `find_intent_function` merges catalogue and device evidence ([C]
  `VeraIntentRegistry.ets:130-353`, `DeepSeekEngine.ets:214-232`).
* **UI components**: `VeraUiIndex` over component embedding text ([C]
  `VeraUiCatalog.ets:770-790`).
* Embeddings are produced by **EmbeddingGemma-300M Q4_K_M** (~236 MB) through the llama.cpp NAPI,
  downloaded once from Hugging Face ([C] `VeraEmbeddings.ets:1-70`). Every caller treats a missing
  model as "fall back to keywords", never as an error ([C] `VeraEmbeddings.ets:30-38`; [D]
  `docs/embeddings-benchmark.md`).

### 5.5 The route: surface → agent → whole screen

`buildScreen` ([C] `agent/VeraBuildRoute.ets:164-193`) is the whole strategy:

1. **Surface route** (`buildSurface`, [C] `agent/VeraBuildRoute.ets:164-176`): requests that may be a
   game/toy/drawing are classified by one model call (`surface` = whole/part/none); a whole-surface
   program is written on one `ui.Surface`, compiled, run with every handler tapped, played
   (240 frames), repaired at most twice, and either served or reported not built ([D]
   `docs/agent.md:13-52`; [C] `VeraSurfacePlay.ets`, `VeraSmoke.ets`).
2. **Agent** (`runAgent`, [C] `agent/VeraAgent.ets:133`): the plan of needs (`NeedsPlan`), questions
   the person answers, one Jev call that decides parts vs catalogue sections
   (`buildChooseRequest`/`composeNeeds`, [C] `NeedsChoose.ets:99`, `:377`), Align
   (`agent/AgentAlign.ets`), section filling (`SectionFill.ets`), slots/claims
   (`agent/AgentClaims.ets`), and holes written by the model (`agent/AgentHole.ets:112`,
   `agent/AgentCustom.ets:400`). Each written piece is compiled, smoke-run with every handler tapped,
   and read against its need by Jev; failures are repaired and retried at most twice, with a final
   thinking-on attempt ([D] `docs/agent.md:145-231`).
3. **Whole-screen hole** (`writeWholeScreen`, [C] `agent/VeraBuildRoute.ets:60`): the plan as one
   section, when the agent did not build it.
4. **Not built**: an explicit outcome with the reason; the Generate screen shows it ([C]
   `VeraBuildRoute.ets:27-34`, `GeneratePage.ets:1260-1325`).

![Figure 4 — Generation paths: compose-first, surface, and whole-screen; all converge on on-device compile, smoke/play checks, repair, and serve](figures/4-generation.svg)

*Figure 4 — Three ways to a program, one verification gate. A compose-first screen may involve no model-written program; a surface/game or a failed agent ends in a written program; all are compiled and checked on the device.*

Jev is either TypeSafe System One (`api.typesafe.ai/v1/systemone`, [C] `JevSelector.ets:36`) or the
in-process **Jev proxy**, which answers the same question shape with the configured cloud model, one
chat call per question, reading a letter and its logprob as the choice/confidence ([C]
`JevProxy.ets:1-35`, `:462`; `SettingsStore.useJevProxy`, [C] `SettingsStore.ets:245-264`).

### 5.6 Assembly, checks and the retry loop

* The composer's **parts** (inputs, figures, clock, list, effects) and the catalogue's **sections**
  are both blocks in one format (`FragmentSpec`: state fields, handlers, view, tokens) ([D]
  `docs/agent.md:138`; [C] `VeraTemplates.ets`, `VeraLayouts.ets`, `VeraHoles.ets`).
* A **composition record** is kept when a served screen rebuilds exactly from its plan
  ([C] `VeraComposition.ets:69`, `:260`); it lets add/remove/replace/move requests be answered without
  the model (`tryStructuralEdit`, [C] `GeneratePage.ets:2093-2150`; `editComposition`,
  `VeraComposition.ets:551`).
* `settleProgram` compiles, boots, draws, runs every handler and repairs with SEARCH/REPLACE edits,
  at most twice ([C] `agent/AgentRepair.ets:57`; `VeraSmoke.ets`). Every served program goes through
  it.
* In the model-written path, `runAttempt` compiles on the phone, runs `smokeRun`, and feeds
  diagnostics back to the model for up to `MAX_RETRIES` (3) attempts; a repair may be asked for as
  edits instead of a rewrite ([C] `GeneratePage.ets:1579-1808`; `VeraRepair.ets`). A runaway reply is
  cut at 32,768 output tokens (`DEEPSEEK_GENERATION_MAX_TOKENS`, [C] `DeepSeekEngine.ets:56`).

### 5.7 Refinement

`doRefine` ([C] `GeneratePage.ets:2071-2091`) chooses, in order:

1. structural edit of a composed screen (no model; [C] `GeneratePage.ets:2093`);
2. surface edit for a program that draws on a `ui.Surface` (`editSurfaceProgram`,
   `agent/AgentSurfaceEdit.ets`; [C] `GeneratePage.ets:2195`), which answers with edits, plays the
   result, and repairs by edits;
3. widget-only write for Make widget (`writeWidget`, `agent/AgentWidget.ets:73`; [C]
   `GeneratePage.ets:2268`), spliced into the saved program with `spliceWidget`;
4. otherwise, a general model refine, from the last compiled source ([C]
   `GeneratePage.ets:2152-2194`).

### 5.8 Metrics and the run log (PR #55)

The page keeps **cumulative** `metricTotals` for the Metrics tab and saved versions (`runs`,
`attempts`, tokens, USD), and a **run-local** `runMetrics` plus `runModelCalls` for the append-only
log ([C] `GeneratePage.ets:523-525`, `:650-678`). `finishMetrics` writes one JSONL record through
`VeraRunLog.appendRunLog` ([C] `VeraRunLog.ets:15-66`) when the run's terminal state is final; a
generation is never broken by a logging failure. `modelCalls` is counted at the model-request
boundary: each `callModel`, tool round trips, each auxiliary `SideCall`, each selector call (the
host's `askJev` is wrapped), each structural `selectEdit`, and a server `/compile` ([C]
`GeneratePage.ets:642-676`, `:1552`, `:1463`, `:1275`, `:2114`, `:2212`, `:2280`). This was the
subject of the PR #55 review and the on-device verification in §8.

### 5.9 Quality and performance of model-written code

The system does not guarantee that a generated program is *correct*. It guarantees that **nothing unverified is
served**. For code the model writes — a surface program, a written section, a whole screen — five layers of pressure
apply.

| Layer | What it does | Where |
|---|---|---|
| **Constrain the language and the prompt** | A small language with a closed UI vocabulary; surface/3D writers get dedicated guides with a worked example carried verbatim, and their catalogue is cut to the components they may use. The surface guide states the limits the checks enforce. | `vera-surface-skill.txt` (219 lines incl. a 194-line example), `vera-world-skill.txt`, `AgentSurface.ets:192`, `:27` |
| **Reject at compile time** | Every reply is parsed and type-checked against the catalogue and static SDK index; handler roles, widget contracts, `sdk.call` targets and the phone targets a section may call are checked before execution. | `VeraCompiler.ets:3426`, `AgentCustom.ets:360` |
| **Run before serving** | `smokeRun` starts the program, draws it, draws every `ui.Surface`/`ui.World`, taps every handler twice, refuses screens with fewer than two nodes, and catches traps, runaway handlers and widget breakage. A surface is then played for 240 frames with scripted taps/drags; a world for 600 frames with physics. A written section is additionally read by Jev against each need. | `VeraSmoke.ets:21,60`, `VeraSurfacePlay.ets:20,106`, `VeraWorldPlay.ets:26`, `AgentCustom.ets:400` |
| **Repair, bounded** | Surface/3D: at most two writes (the second with thinking on), each with at most two SEARCH/REPLACE repairs. A section: at most seven asks, three edit rounds, truncation/duplicate detection, a final thinking try at up to 3× token room. A whole program: three attempts. | `AgentSurface.ets:282`, `AgentRepair.ets:57`, `AgentCustom.ets:31-48`, `GeneratePage.ets:69,1579` |
| **Predict and bound runtime cost** | A frame's phone time is predicted from VM steps and shapes; played surfaces and worlds are held to a frame budget and repaired if too slow. Generation itself is bounded by token, tool-round and attempt budgets. | `VeraBudget.ets:14-23,93`, `DeepSeekEngine.ets:56` |

**The constraints are explicit in the guides.** The surface guide fixes the program shape (`draw`, `onFrame`,
`onPointer`), the 360×640 canvas, immutable per-frame state, collision and control idioms, and the operational limits:
about **200 moving things** and **1,500 shapes per frame**, the top-right corner kept free, controls reachable with a
thumb, and no per-pixel work (`vera-surface-skill.txt:55-56`). The world guide fixes metres, body counts (at most 300
bodies; about 100 loose ones is plenty) and the rule that only state changes rebuild the world, never a frame. The main
prompt fixes the program shape, immutability and restricted syntax; local generation adds a GBNF grammar
(`vera.gbnf`) so decoding cannot leave the syntax, though semantics are still checked by the compiler.

**The dynamic gates are concrete.** `smokeRun` runs twice through every handler, allows a handler that traps on a
made-up value to be set aside, but fails on a trap while starting/drawing, a blank screen, a runaway handler, or a
broken widget (`VeraSmoke.ets:21,60`). The surface play scripts a tap, drags, a right-side tap and a middle drag across
240 frames at 16 ms, fails on a trap, a blank surface, a scene with a frame handler that never changes, or a surface that does not start when
touched; for a scene among sections (`pressButtons`), when fingers move nothing, it presses up to six on-screen buttons for 120 frames each (`VeraSurfacePlay.ets`).
The world play adds 13 codes of its own (P0002–P0014), plus the shared P0001 too-slow code, for "not seen", overlap, leaving the world, never moving/settling, unread results,
crossing orbits, a too-small body, being stuck, walking through obstacles, an unreachable zone and missing travel
(`VeraWorldPlay.ets:36-48`). The section writer also asks Jev whether the section does each need; an unread need is
asked for again, a declined need becomes a notice, and a partial section is served with a notice rather than silently
dropping a requirement (`AgentCustom.ets:400`, `AgentHole.ets:112`).

**Runtime performance is predicted, not guessed.** `VeraBudget.ets` models a frame as `3.6 ms + 0.31 µs × VM steps +
4 µs × shapes drawn`, calibrated on the phone with eight programs (fit within about 2 ms). A played surface must keep
its median frame under **12 ms**; a world's event-plus-build under **8 ms**. A program that plays but is too slow gets a
`P0001` repair ("draw fewer shapes or do less work per frame") — the same advice the guide gives. On the phone the
measured brick game runs at **50–56 fps** with **8–9 ms** of program and painting per frame (`docs/agent.md:49`).

**What this does not guarantee.** Semantic correctness. Jev reads code, not behaviour, so a rule of a game can still
be wrong while every gate passes; a roulette payout bug is recorded in `docs/agent.md:126`. The whole-screen hole is the
least exercised path (the 121-prompt benchmark table shows zero served by the whole screen,
`docs/agent.md:248-260`): it has the same gates but less measured evidence than the surface route (16–33 s, 0–1 repair
rounds, `docs/agent.md:39-52`). And the frame model is calibrated on one phone; changing the device changes the
constants (`VeraBudget.ets:1-12`).

---

## 6. On-device execution and rendering

### 6.1 Host app structure

`EntryAbility.onCreate` initialises storage, the form bindings, the catalogue file, the power-key
probe, and applies trusted launch parameters ([C] `EntryAbility.ets:50-115`); the window stage loads
`pages/AppShell` ([C] `EntryAbility.ets:555`). `AppShell` is a `Navigation` stack with destinations
`library` (`Index`), `project` (`ProjectPage`), `runner` (`RunnerPage`), `generate`
(`GeneratePage`), `chat`/`chatList`, `apps`, `widgetBind`, `settings` ([C]
`pages/AppShell.ets:14-69`). `RunnerPage` hosts `VeraPreview` for a saved version and supplies the
persistence key ([C] `pages/RunnerPage.ets:1-45`).

### 6.2 Booting a program

`VeraPreview.load` ([C] `components/VeraPreview.ets:680-715`):

1. `deserializeVbc2(vbc2)` → `BytecodeModule`;
2. `new VirtualMachine(module, host)` with a fresh `UiHostEnvironment`;
3. restore saved state if the stamp matches (`restoreState`), otherwise `vm.execute('init')`;
4. `renderView()`: `vm.execute('view', [state])` → `decodeVeraUi` → reconcile into the live tree.

`decodeVeraUi` walks the `VeraObjectValue` fields the node actually carries and fills a typed
`VeraUiNode` ([C] `VeraUi.ets:1019-1120`, node model at `:17-88`). Depth is capped at 8; validation
of kinds/styles happens here and in the compiler.

### 6.3 Three trees and ArkUI reconciliation

ArkUI reacts to **mutations of observed objects**, not to replaced trees. VERA therefore uses three
trees (the design is drawn in [D] `docs/architecture.html`, "Why there are three trees"):

1. the **VM's view tree** — new value objects every frame, discarded;
2. the **decoded plain tree** (`VeraUiNode[]`) — new every frame, used for decisions;
3. the **observed live tree** (`LiveNode` with `@Trace` fields, [C]
   `components/VeraLiveTree.ets:25-40`) — persists across frames;
   `reconcile` writes the new values into it, and ArkUI redraws only what it watches
   ([C] `VeraPreview.ets:209-230`, `:1092-1145`).

These trees are the renderer's own data structures, not an ArkUI feature. ArkUI provides the observation (`@ObservedV2`/`@Trace`) and the component/layout/paint pipeline; comparing the new decoded tree with the persistent one and writing the changed fields is VERA's own `reconcile` (`components/VeraLiveTree.ets:205`).

![Figure 5 — Three trees per frame: the VM and decoded trees are rebuilt and discarded; the @Trace LiveNode tree persists and is written field by field](figures/5-three-trees.svg)

*Figure 5 — Why the renderer keeps a tree of its own: ArkUI redraws on mutation of what it observes, not on replacement. Replacing a node instead of writing into it leaves the screen stale while the VM stays correct.*

`build()` is called by ArkUI; the renderer never calls ArkUI to render ([C]
`VeraPreview.ets:2449`). `renderNode` and its branches map each node kind to ArkUI components; the
renderer keeps an explicit list of **65 node kinds** it can draw and, at mount, compares it with
`catalogKinds()` and reports any missing branch ([C] `VeraPreview.ets:607-627`). This is the drift
guard that keeps a catalogue addition from silently drawing nothing.

Timers, spin animations, motion and 3D frames are reconciled separately from the tree: tickers are
identified by the program's own id, not by position; spin is decoration advanced by the host, not by
state transitions ([C] `VeraPreview.ets:725-790`).

### 6.3.1 Components: one branch per node kind

`renderNode` (`VeraPreview.ets:3606`) is one if/else chain over `LiveNode.kind` — 65 branches, one per catalogue node
kind — and every branch constructs actual ArkUI components and sets their properties directly. There is no second
"virtual ArkUI tree": ArkUI owns the component instances, the layout and the pixels.

| VERA node kind | ArkUI construct | Notable choice |
|---|---|---|
| `column`, `row` | `Column`, `Row`, wrapping `Flex` | a row holding `cell`/`card` gives children width by weight; other rows wrap in `Flex` so a control is never pushed past the right edge (`:3642-3674`) |
| `card` | `Column` | theme fill, border, radius, shadow; `layoutWeight(1)` inside a row |
| `scroll` | `Scroll` + `Column` | `maxHeight: 420`, `scrollBar: Auto`, top aligned |
| `grid` | wrapping `Flex` with percentage widths | ArkUI's `Grid` needs an explicit height; a generated tree grows (`:4981`) |
| `adaptivecolumns` | `Flex` wrap + measured width | child width recalculated from `onAreaChange` |
| `layers`, `transform` | `Stack`, `Stack` + `transform` | stack order and pose |
| `apptheme` | `Column` | paints the page background |
| `text`, `hero`, `header`, `section` | `Text`, `Column` | type scale, weights, colours and gradients from the theme |
| `listgroup`, `listitem` | `Column`, `Row` | the group draws one border/radius and the separators; rows inside are transparent |
| `button`, `cell` | `Button` (Capsule), `Column` + `onClick` | handler dispatch |
| `field` | `TextInput` | commits on submit, not per keystroke; keyed by `fieldGeneration` to remount |
| `toggle`, `checkbox`, `slider` | `Toggle(Switch)`, `Checkbox`, `Slider` | slider dispatches on move and persists at the end of the drag |
| `select` | `Row` + `bindMenu` | a system overlay menu instead of an always-visible chip row |
| `tabs` | `Row` of buttons + `Scroll` pane | one pane at a time; nested scroll passes to the page |
| `progress`, `progressring` | `Progress(Linear)`, `Progress(Ring)` | native progress drawing |
| `timer`, `spinner` | `TextTimer`, `LoadingProgress` | animation runs inside ArkUI, no host timer |
| `divider`, `spacer` | `Divider`, `Blank` | |
| `surface` | `Canvas` + `CanvasRenderingContext2D` | the program paints it (§6.3.3) |
| `world` | `Component3D(SceneOptions)` + backdrop `Canvas` | ArkUI's 3D scene component, with host physics behind it |
| `canvas`, `path` | `Stack` scaled to a 100-unit box, `Path` | vector drawing; paths use SVG commands |
| `image` | `Image` | `ImageFit.Contain`, or a labelled placeholder |
| unknown kind | `Text` error | a visible error rather than a blank area |

### 6.3.2 Layout: ArkUI measures, the theme decides

The renderer never computes positions for ordinary content; ArkUI's layout engine measures and places the components
it builds. VERA only chooses the component and its properties.

* **Theme tokens.** `ResolvedTheme` carries the palette, type scale, radii, padding, gaps and control height; one of six
  presets fills it, and the dark palette follows the system setting (`watchDarkMode`, `:654`). `densityPad`/`densityGap`
  map style names such as `compact`/`spacious`/`joined` to theme values; `containerFill`, `toneFill`, `textInk`,
  `buttonFill`/`buttonInk` map tone names.
* **Structural literals stay in the renderer.** How tall a canvas band, image box or scroll region may be is about
  fitting a phone, not about the look, so those numbers are constants in `VeraPreview` rather than theme tokens.
* **Flex rules.** A row holding cells or cards uses `Row` with weighted children so boards and stat pairs keep equal
  widths; other rows use `Flex(wrap)` so controls wrap instead of being clipped; text in a row shrinks (`flexShrink(1)`)
  and is capped at the row width; grid cells use an aspect ratio of 1; filled sections use `calc(100% - 2×pad)` plus
  margins so the fill is inset from the screen edge.
* **Nested scrolling.** The program sits in a root `Scroll`; a `scroll` node adds its own bounded `Scroll`; a `tabs`
  pane has its own `Scroll` with `NestedScrollMode.SELF_FIRST`, so the page keeps scrolling after the pane reaches its
  end. Snackbars are drawn in a separate overlay `Column` whose height is measured with `onAreaChange`.
* **Measured widths.** `adaptivecolumns` and the sparkline line read their measured width from `onAreaChange`; the root
  updates `viewportWidth` (guarded by 1 vp) so column counts can adapt.
* **ForEach keys.** Children are keyed by `index:kind`: position lets a retained component keep reading the same live
  node, while the kind makes ArkUI rebuild the branch when a node changes kind. Chart bars key on value/height/label
  (a zero bar must update), a tab pane is keyed by the selected tab, and a field by its generation.

### 6.3.3 Painting, animation and input

* **Native painting.** Text, buttons, fields, progress and the rest are painted by ArkUI; the renderer only sets their
  colours, fonts, borders, radii and shadows from the theme.
* **Surface painting.** A `ui.Surface` is a real ArkUI `Canvas` (`:5301`). Each paint runs `draw(state)` in the VM,
  decodes the returned `gfx.Shape[]`, and `paintGfx` fits the program's 360×640 units into the measured box (scale and
  offset from `gfxFit`, clipped to the surface); the background is the theme background unless the surface style is
  `clear`. It paints only while the surface is visible; a short timer repaints while a moving part is playing.
* **Frame loop.** When a surface has a frame handler, the renderer starts `displaySync.DisplaySync` at 60 fps (range
  30–120) or a 16 ms interval as fallback (`:1370-1395`). Each frame calls the frame handler with elapsed milliseconds
  (capped at 100), paints every surface, refreshes the view every 100 ms and saves every 5 s. A frame handler may queue
  platform effects; `draw` may not. A trap stops the loop instead of repeating 60 times a second.
* **Vector drawing.** A `canvas` node scales its children from a 100×100 coordinate box to the measured side; `path`
  nodes use ArkUI `Path` with SVG commands. A lone `Path` is scaled to a 240 vp band and rotated by the host's `@Trace`
  angle; paths inside a canvas are left bare so their positions and sizes survive. A sparkline's line, grid, area and
  dots are `Shape`/`Path` built from measured coordinates, while its bars are flex columns that ArkUI divides evenly.
* **3D.** A `ui.World` is an ArkUI `Component3D` with `SceneOptions` (`:5334`), with a `Canvas` behind it for sky,
  stars and glow; physics and body updates are host-side, and the component receives touches for camera/throw gestures.
* **Animation.** `motion` and `transform` poses are `@Trace` fields applied through `rotate`, `scale`, `translate` and
  `opacity`; spin advances a shared angle every 50 ms; motion advances its clock every 33 ms; `TextTimer` and
  `LoadingProgress` animate natively; sections arrive with an opacity/translate transition (280 ms).
* **Input.** ArkUI callbacks (`onClick`, `onChange`, `onSubmit`, `onTouch`) enter the dispatcher. `PanGesture` plus
  `onGestureJudgeBegin` lets a surface or world claim a drag when the program accepts fingers, so the page does not
  scroll underneath it. Fields commit on submit; sliders persist at the end of a drag; every other action runs the
  handler, renders, saves and drains effects as described in §6.4.

### 6.4 Input, state and persistence

An ArkUI tap/field change calls `handleAction`/`handleStringAction`/`handleBoolAction`
([C] `VeraPreview.ets:2053-2070`), which dispatch into `dispatch` ([C]
`VeraPreview.ets:2236-2295`):

1. `effectsAllowed = true`;
2. `vm.execute(action, [state, payload])` — one handler;
3. `effectsAllowed = false`;
4. if the state changed: `renderView()` (view → decode → reconcile);
5. persist state (atomic replace through `ProjectStore.saveState`, [C] `ProjectStore.ets:143-171`);
6. drain queued effects.

Field edits are debounced and ordered; a handler that traps discards its queued effects, because the
program never committed to that state ([C] `VeraPreview.ets:2274-2295`). Saved state is tied to the
program by a stamp, so a refine that changes the state shape starts clean instead of trapping.

![Figure 6 — The runtime loop: view → decode → reconcile → ArkUI; a tap runs a handler, then effects are queued and answers return as normal dispatches](figures/6-runtime-loop.svg)

*Figure 6 — One loop and one branch. A platform call made inside a handler runs after it returns, and its answer re-enters through the same dispatcher a tap uses.*

### 6.5 Effects: intents, SDK adapters, Calendar

A handler's `std/sdk.call` becomes a `HostEffect {kind:'sdk', fn:'call', target, params, mode,
resultHandler}` ([C] `VeraUi.ets:440-460`). The host shows a consent sheet (the target and values are
shown before anything is sent; [C] `VeraPreview.ets:2335-2465`) and then `runEffect` ([C]
`VeraPreview.ets:2423-2447`):

* an **intent-style target** goes to `runRawIntent` → `insightIntentDriver.execute` ([C]
  `VeraIntents.ets:65`);
* an **sdk-style target** goes to a curated adapter in `VeraSdkBackend.ets` when one exists, otherwise
  the honest stub;
* Calendar operations use Calendar Kit directly (`VeraCalendarSdk.ets`), since it is public and does
  not need the system-intent signature ([D] `docs/architecture.html`, "Intents are gated by
  signature, the calendar is not").

An adapter is not obliged to keep the native signature: it can supply its own params, return type
and description through `sdkContract`, and `find_sdk_function` shows that contract instead ([C]
`VeraSdkContracts.ets:19-22`, `DeepSeekEngine.ets:272-285`). The camera row is the current example.
The target is `CameraKit.PhotoOutput.capture`, but the adapter implements it with the system camera
picker (`cameraPicker.pick`), not by constructing a `PhotoSession`: on the validated phone a session
with only a `PhotoOutput` accepted `capture()` and then never delivered `photoAvailable` without a
preview surface. The picker owns the viewfinder, shutter and confirmation; the host copies the
returned media URI into `{filesDir}/vera/photos/` and answers the sandbox `file://...` URI, which
`ui.Image` draws ([C] `VeraSdkBackend.ets:213-260`, `:1384-1386`). `ohos.permission.CAMERA` is a
user_grant permission, declared with a reason and requested on the first capture ([C]
`module.json5:69-73`, `VeraPermissions.ets:36-63`; [E] the device dialog in §8.5).

`ui.Camera` is the in-app counterpart of that picker: a real ArkUI `XComponent`, backed by
`VeraCamera`, which starts a CameraKit `PhotoSession` with a `PreviewOutput` on the surface, starts
and stops with the component, and whose shutter captures one JPEG and dispatches its sandbox file URI
to the handler ([C] `VeraCamera.ets`, `VeraPreview.ets` camera branch). This phone delivers the
capture as `photoAssetAvailable` rather than `photoAvailable`; the host copies that media asset into
`{filesDir}/vera/photos/` before answering. The component is a catalogue row like any other, so the
compiler, prompt and renderer learn it together ([C] `VeraUiCatalog.ets:183-191`). A camera need is
also filled by a fixed section (`cameraCaptureFragment`) rather than written by the model, so it
cannot collide with the screen's own list or clock ([C] `VeraTemplates.ets:4010-4045`,
`agent/AgentHole.ets`). The same CAMERA grant gates both paths.

The answer is delivered back as a normal dispatch to the handler the program named — either the
target's JSON, the literal `"ok"`, `"declined code=N"`, or `"error N: ..."`; the only correct success
test is the negative one ([D] `docs/intent-call-contract.md:90-140`).

### 6.6 Surfaces, 3D and animation

* A `ui.Surface` draws through `std/gfx`: the program returns a shape list; `paintGfx` (shared by the
  phone's Canvas and the host SVG proofs) paints it ([C] `VeraGfx.ets`, `GfxPaint.ets`; [D]
  `CLAUDE.md`, "Where the pieces are", VeraGfx row). A surface runs its frame handler while visible; a
  covered or scrolled-away surface stops or is not drawn ([D] `docs/agent.md:75-78`).
* A `ui.World` is a 3D scene: `VeraScene` (poses, paths, events), `VeraPhysics` (Jolt bodies),
  `VeraWorld3D`/`VeraWorldPlay` (play codes P0011–P0014) ([C] `VeraScene.ets`, `VeraPhysics.ets`,
  `VeraWorldPlay.ets`; [D] `CLAUDE.md`). Physics runs on its own thread with a two-phase step
  (`phys_stepper.h`; [D] `CLAUDE.md`).
* Motion and transform presets are host-driven animations; a program can also spin a `ui.Path` with
  `spinPeriodMs` ([C] `VeraUiCatalog.ets:167` Path row; `VeraPreview.ets:780-900`).

### 6.7 Widgets and forms

`form_config.json` declares two cards: `widget` (a project launcher, 2×2/2×4/4×4) and `live` (a live
project view) ([C] `entry/src/main/resources/base/profile/form_config.json`). `VeraFormAbility`
implements `onAddForm`, `onUpdateForm`, `onFormEvent` and `onRemoveForm` ([C]
`formability/VeraFormAbility.ets:8-60`); `LiveFormService` runs a card, commits only after a redraw,
and refreshes periodically ([C] `LiveFormService.ets:8-160`; [D] `docs/live-widget-proof.md`).
`VeraLiveWidget.WidgetSession` runs `widget(state)`, checks it against card budgets (depth, text,
commands, shapes, timers) and turns it into the plain nodes the card draws ([C]
`VeraLiveWidget.ets:17-72`; `widget/CardView.ets`, `CardModel.ets`). Make widget writes only the
widget and splices it into the saved program (`spliceWidget`, [C] `agent/AgentWidget.ets:73`).

### 6.8 Storage layout

`ProjectStore` uses `{filesDir}/vera` ([C] `ProjectStore.ets:124-146`):

```
{filesDir}/vera/
  index.json                     projects (id, name, icon, createdAt)
  <projectId>/<versionId>.json   Version: source, vbc2, prompt, origin, composition, metrics...
  <projectId>/<versionId>.state.json  saved program state + stamp (atomic replace)
  settings.json                  keys, base URL, model, server, flags (masked in logs)
  run-log.jsonl                  one JSON record per completed run
  models/                        EmbeddingGemma (236 MB), local Qwen (~1.9 GB when used)
```

A `Version` stores the source, the compiled VBC2, the full prompt, the composition record and its
metrics ([C] `ProjectStore.ets:35-66`). The app never logs the API key; only `sk-...abcd` is ever
shown ([C] `SettingsStore.ets:373-379`).

### 6.9 Chat and other host surfaces

The app has a second generation surface: Chat (`ChatPage`, `VeraChat`, `ChatStore`). It shares the
same engine, prompt and route: an assistant reply may hand `<<app: ...>>` to the widget builder,
which calls `buildScreen` under the chat's operation and renders the resulting program in the chat
row ([C] `pages/ChatPage.ets:22`, `:1083`; [D] `docs/chat-widget-verification.md`). The Settings
page owns the provider/model picker and the masked key display; the library (`Index`), project
(`ProjectPage`) and apps (`AppsPage`) pages read the same `ProjectStore`.

### 6.10 USB network (optional host capability)

`UsbNetAbility` is a VPN extension and `libusbnet.so` copies IPv4 packets between the tun device
and a relay on the computer (`usb-net.sh` plus gnirehtet's relay on 127.0.0.1:31416; the phone
reaches it through `hdc rport` as 127.0.0.1:28416). It exists because the phone's Wi-Fi can be
poor; it is off by default and is started from the app's settings with a consent dialog ([D]
`CLAUDE.md`, "Internet through the computer"; [C] `usbnetability/UsbNetAbility.ets`,
`vera/UsbNet.ets`, `entry/src/main/cpp/usbnet_tunnel.h`).

---

## 7. Native layer and verification

### 7.1 Native modules

Three C++ modules sit under the ArkTS host ([C] `entry/src/main/cpp/CMakeLists.txt`):

* `libllama.so` — the llama.cpp NAPI used by the local generation engine and by the embedding
  model ([C] `napi_llama.cpp`, `LlamaEngine.ets`, `VeraEmbeddings.ets`).
* `libphys.so` — Jolt Physics behind NAPI for the 3D world's rigid bodies
  ([C] `napi_phys.cpp`, `VeraPhysics.ets`, `phys_stepper.h`).
* `libusbnet.so` — the USB tunnel used by the VPN extension (§6.10) ([C] `napi_usbnet.cpp`).

The llama.cpp and Jolt sources are optional: without them the corresponding module is a
stub, and the app degrades explicitly — embeddings and local generation fall back to keywords and
no model, and `physInit()` returns 0 ([C] `CMakeLists.txt`). In the validated app both were stubs
(§8.7).

### 7.2 Host verification

`tools/vera-harness/source-loader.js` transpiles the `.ets` modules to CommonJS with TypeScript and
loads them under Node, stubbing platform kits ([C] `source-loader.js:1-80`). Around seventy checks
cover the compiler, VM, UI decoding, gfx, templates, composition, agent planning/choose/align/holes,
live figures, widgets and physics. For the run-log semantics, a temporary harness extracted the real
metric methods from `GeneratePage.ets` and exercised them; its results are quoted in §8.

## 8. End-to-end validation on the real device

### 8.1 Device and runtime environment

| Fact | Value | Evidence |
|---|---|---|
| Device model | `SGT-AL10` | `[E] param get const.product.model` |
| OS certification | `OpenHarmony 7.0` | `[E] param get const.ohos.version.certified` |
| API level | `26` | `[E] param get const.ohos.apiversion` |
| Software version | `SGT-AL10 7.0.0.125(SP51DEMC735E123R3P1log)` | `[E] param get const.product.software.version` |

The app was configured at run time for dashscope's OpenAI-compatible endpoint, model
`deepseek-v4.1-flash-1017`, with the Jev proxy on. The runs below were driven through the app's own
Generate screen with `uitest` (English prompts, as the screen expects).

### 8.2 Run 1 — compose path (no model-written program)

Prompt (typed in English through `uitest`): **“a packing checklist for a weekend trip”**.

hilog ([E]):

```
VERA-T mark gen-start at=… chars=38
VERA-COMPOSE sketch ms=3197
VERA-COMPOSE ready.0 "A packing checklist … -> checklist {"choice":"checklist","confidence":1}
VERA-COMPOSE served composed: 0 inputs, 0 values, sections checklist; content: title=filled eyebrow=default supporting=default s1_items=7
```

On-device run-log record (`{filesDir}/vera/run-log.jsonl`, [E]):

```json
{"ts":1794966280907,"prompt":"a packing checklist for a weekend trip","mode":"deepseek",
 "provider":"DashScope","model":"deepseek-v4.1-flash-1017","path":"compose","compiled":true,
 "verdict":"Ready in 6.6 s","elapsedMs":6589,"attempts":0,"modelCalls":5,
 "inputTokens":3542,"cacheHitTokens":0,"outputTokens":292,"estimatedUsd":-1,"partial":true}
```

The screenshot taken right after showed the generated screen: header **“Weekend Packing”**, subtitle
“Tick off what goes in the bag”, a checklist card with T-shirts/Sweater/Socks/… rows and a
“0 of 7 done” line — i.e. the assembled program was compiled by the on-device compiler, executed by
the VM, and drawn as native ArkUI.

This run also showed the expected degraded capability of the validated app: hilog
`VERA-EMBED model unavailable: …` — `llama.cpp` was a stub and the embedding model download failed,
so discovery ran on its keyword fallback; this compose run succeeded without embeddings.

### 8.3 Run 2 — refinement (model-written program)

Prompt: **“change the title to Weekend Packing List”**.

hilog: `VERA-T mark gen-compiled … attempt=1`. Run-log record:

```json
{"ts":1794966367365,"prompt":"change the title to Weekend Packing List","mode":"deepseek",
 "provider":"DashScope","model":"deepseek-v4.1-flash-1017","path":"generate","compiled":true,
 "verdict":"Compiled successfully on attempt 1","elapsedMs":7325,"attempts":1,"modelCalls":2,
 "inputTokens":16033,"cacheHitTokens":0,"outputTokens":1242,"estimatedUsd":-1,"partial":true}
```

The screenshot showed the same checklist with the title **“Weekend Packing List”** and a new
progress card (“Packed 0 of 7 / Left 7 still to go”) — the model's refined program compiled on the
device and rendered.

**What these two records prove** (the PR #55 review points):

* run-local metrics: record 2's 16,033 input tokens and 7,325 ms are its own, not the cumulative
  19,575 tokens / 13,914 ms; `modelCalls` is 2, not 7;
* terminal state: the verdicts are final (`Ready in 6.6 s`, `Compiled successfully on attempt 1`),
  and `path`/`compiled` agree with what was served;
* `modelCalls` counts real model requests: 5 for the compose run, and 2 for the refinement (the
  structural selector decision plus the model write), not 1.

### 8.4 Run 3 — after the upstream merge

On the tree after merging upstream `main` (`6c70d37`, PR #56 world-3d), one more generation was run:
**“a shopping checklist”**.
hilog: `VERA-COMPOSE sketch ms=1770`, `served composed … checklist … s1_items=8`. Record:

```json
{"ts":1794967982130,"prompt":"a shopping checklist","mode":"deepseek","provider":"DashScope",
 "model":"deepseek-v4.1-flash-1017","path":"compose","compiled":true,"verdict":"Ready in 4.9 s",
 "elapsedMs":4945,"attempts":0,"modelCalls":5,"inputTokens":3457,"cacheHitTokens":0,
 "outputTokens":185,"estimatedUsd":-1,"partial":true}
```

This confirms the merge resolution (keeping upstream's `host.worldGuide` alongside the run-log
counting wrapper) does not disturb the measured pipeline.

### 8.5 Run 4 — camera capture through the SDK adapter

This run was added after the three generation runs, on the same device, to exercise the SDK adapter
a generated screen now depends on. The prompt was **“a button that takes a photo with the camera and
shows the photo”**, and the route was compose-first. The run-log record:

```json
{"ts":1795070831609,"prompt":"a button that takes a photo with the camera and shows the photo",
 "mode":"deepseek","provider":"DashScope","model":"deepseek-v4.1-flash-1017","path":"compose",
 "compiled":true,"verdict":"Ready in 11.1 s","elapsedMs":11143,"attempts":0,"modelCalls":8,
 "inputTokens":51663,"cacheHitTokens":0,"outputTokens":731,"estimatedUsd":-1,"partial":true}
```

The generated screen was titled **“Camera Snap”** and held one **“Take a photo”** button. Tapping it
produced `VERA-ACTION c_takePhoto` and `VERA-EFFECT sdk.call -> c_onPhoto`. The first camera attempt
(while bringing the adapter up, before this run) had shown the CAMERA permission dialog —
*“允许‘VERA’访问你的相机？”* with the reason *“Take a photo when a generated app asks”* — and after it was
granted, this run's tap opened the system camera picker with a live viewfinder without another
prompt. Confirming the shot made the host log:

```
VERA-CAMERA saved file://com.vera.probe.dyn/data/storage/el2/base/haps/entry/files/vera/photos/1795070860397.jpg
```

`ls` showed a 7,471,379-byte JPEG at that path, and the next screenshot showed the photo inside the
program's `ui.Image` card, with the generated **“Take another”/“Clear”** controls. This proves the
whole path: the generated program's `sdk.call` reached the adapter, the adapter opened the platform
camera UI, a real photo came back into the app sandbox, and the VERA renderer drew it as a normal
`ui.Image`.

One device-specific correction is recorded in the adapter: setting `PickerProfile.saveUri` to a
sandbox file and expecting the picker to write it directly failed on this build
(`PickerFileWorkerService: saveImageToUri err: 13900012`, permission denied). The adapter therefore
leaves `saveUri` unset, takes the picker's media URI (the picker grants read access), and copies the
file into `{filesDir}/vera/photos/` itself ([C] `VeraSdkBackend.ets:213-260`).

### 8.6 Run 5 — Exam Prep, a live preview inside the generated app

The Exam Prep starter asks for a tool that photographs revision material; the first builds declined
the live preview (the agent's rules named a camera and a live feed as things the app could not do) and
later ones drew a fake preview. After the camera component and the fixed camera section were added,
the same prompt was generated again. The plan now keeps a camera need; the camera section is filled
by the host, not the writer, and the screen shows **“Photograph — Use the live preview, then tap
Capture”**.

The device started a 1440×1080 preview (`VERA-CAMERA started 1440x1080 photo=1440x1080`), and the
frame was live. Tapping **Capture page** produced:

```
VERA-CAMERA photo asset file://media/Photo/13/IMG_1795076917_010/IMG_20261119_162657.jpg
VERA-CAMERA saved asset /data/storage/el2/base/haps/entry/files/vera/photos/camera-1795076817724.jpg
VERA-CAMERAUI captured file://com.vera.probe.dyn/data/storage/el2/base/haps/entry/files/vera/photos/camera-1795076817724.jpg
```

The file was a 1,696,832-byte JPEG, and the screenshot showed it under the still-live preview. This is
the path the earlier build lacked: the generated app now has a live camera view inside itself, and a
capture that never leaves the app. The question bank itself is still filled in by hand; turning the
captured page into questions (OCR) is not part of this component.

### 8.7 What is proven, and what is not

**Proven on the device:** the compose path end-to-end (cloud plan → Jev-proxy choices →
on-device assembly → on-device compile → VM → ArkUI); the model-written refine path end-to-end
(cloud program → on-device compile → VM → ArkUI, first attempt); per-run metrics/terminal
verdict/model-call counting in the on-device run log; the renderer's 65-kind catalogue staying in
sync with the compiler; the camera SDK adapter path (generated `sdk.call` → system camera picker →
sandbox JPEG → `ui.Image`, §8.5); the in-app live camera path (`ui.Camera` → CameraKit preview →
`photoAssetAvailable` → sandbox JPEG → `ui.Image`, §8.6).

**Not exercised in these runs (honest limits):**

* **Server mode** (no `veraServer` configured).
* **Local generation** — llama.cpp support was absent in the validated app, so local generation was unavailable.
* **Embedding search** — the EmbeddingGemma model was unavailable at run time (`VERA-EMBED model
  unavailable`); keyword fallbacks were used.
* **Intent and Calendar effects** — the three generation screens in §8.2–§8.4 contain no such
  control, so `runRawIntent` and the Calendar adapter were not invoked. (The camera SDK adapter and
  the in-app `ui.Camera` preview are exercised separately in §8.5 and §8.6.)
* **3D/physics** — Jolt support was absent in the validated app, so physics ran as its stub.
* **Widgets on the home screen** — the three generation runs did not add or refresh a card. Cards
  were verified separately after the `ets/widgets.abc` packaging fix: the launcher showed the project
  cards' content (for example 每日吃药 08:00 and 今天没有更多课程) ([D] `docs/live-widget-proof.md`;
  [E]).
* **State persistence across an app restart** — not explicitly exercised; the design is described
  from code (`state.json` stamp, [C] `ProjectStore.ets:143-171`).

These limits do not weaken the core conclusion: the measured path is the app's main path, and the
stubbed capabilities degrade exactly as the design says they should.

---

## 9. Findings, drift and risks

1. **The design is genuinely on-device.** The prompt is assembled on the phone, the compiler and VM
   run on the phone, the UI is native ArkUI, and the only cloud dependency in the measured path is
   the chat-completions model (plus Jev, if TypeSafe is used; the Jev proxy moves that to the same
   cloud model). This matches the repository's own description ([D] `docs/architecture.html:154-179`)
   and the device evidence.
2. **The catalogue–compiler–renderer triangle is the strongest invariant.** 65 catalogue components,
   65 accepted signatures (generated), 65 renderer kinds (checked at mount). Adding a component is a
   catalogue row plus a renderer branch; the compiler interface and prompt follow automatically
   ([C] `VeraUiCatalog.ets`, `VeraCompiler.ets:1231`, `VeraPreview.ets:607-627`; [D] `CLAUDE.md`).
3. **Documentation drift is real and acknowledged.** `docs/vera-ui-architecture.md` opens with a
   warning that it predates `VeraPreview` and `std/intent` ([D] `docs/vera-ui-architecture.md:1-8`).
   `docs/architecture.html` says 38 component kinds and describes the API 22 measurement era; the
   current catalogue has 64 ([C] `VeraUiCatalog.ets:167`). `README.md` describes an earlier
   measurement product. `docs/intent-call-contract.md` states that a string literal cannot escape a
   quote, but the current lexer handles `\n \t \\ \" \uXXXX` ([C] `VeraCompiler.ets:505-537`) — the
   payload advice in that document remains correct, the lexical claim does not. `docs/agent.md`,
   `docs/std-ui.md` and `CLAUDE.md` are current and were used as authoritative where they agree with
   code.
4. **Optional native capabilities degrade explicitly.** Without llama.cpp or Jolt, embeddings and
   local generation are unavailable and 3D physics returns no bodies; the app says so in its status
   lines and logs. The fallbacks are deliberate, but a degraded app can still look like a working one.
5. **The seam is narrow by construction, and the narrowness has costs.** `std/sdk.call` trades typed
   intent parameters for coverage; the compiler records this as an accepted cost ([C]
   `VeraCompiler.ets:1368-1389`). Jev's proxy calibration caveat is recorded in `JevProxy.ets:30-35`.
   These are conscious engineering trade-offs, not accidents.
6. **Metrics/log semantics are now coherent.** The PR #55 fixes separate session totals from run
   totals, finalize outcomes before snapshots, and count model requests at the boundary. The device
   records in §8 are the proof; the extracted-method host harness (run 1: 3 attempts / 4 model
   calls / 350 tokens; run 2: 1 / 1 / 100; session totals still 4 / 2 / 450 with model “Mixed”)
   confirms the same logic on the host.

---

## Appendix A — key line references

| Topic | Reference |
|---|---|
| Language keywords | `entry/src/main/ets/vera/VeraCompiler.ets:422` |
| Compile entry | `VeraCompiler.ets:3426` |
| Compiler interface from catalogue | `VeraCompiler.ets:1231` |
| VBC2 format | `VeraCompiler.ets:2921-2967` |
| VM class / execute | `VeraInterpreter.ets:133`, `:163` |
| VM opcodes | `VeraInterpreter.ets:186-458` |
| UI node model / decode | `VeraUi.ets:17`, `:1019` |
| Effect queue | `VeraUi.ets:440-470` |
| Catalogue | `VeraUiCatalog.ets:167` (components), `:84` (styles), `:703` (core), `:811` (prompt text) |
| Theme presets | `VeraTheme.ets:7` |
| Icons | `VeraIcons.ets:39` (16 entries) |
| Renderer kinds / drift check | `VeraPreview.ets:607-627` |
| Render loop | `VeraPreview.ets:1092` |
| Dispatch | `VeraPreview.ets:2236` |
| Effect execution | `VeraPreview.ets:2423` |
| Boot | `VeraPreview.ets:680` |
| Generate entry | `GeneratePage.ets:1188` |
| Route | `agent/VeraBuildRoute.ets:164` |
| Agent | `agent/VeraAgent.ets:133` |
| Plan of needs / choose | `NeedsChoose.ets:341`, `:99`, `:377` |
| Settle/repair | `agent/AgentRepair.ets:57` |
| Composition record | `VeraComposition.ets:69`, `:260`, `:551` |
| Cloud engine | `DeepSeekEngine.ets:683`, `:1199`, `:214` |
| Local engine | `LlamaEngine.ets:99` |
| Component selection | `VeraUiSelect.ets:34` |
| Embeddings | `VeraEmbeddings.ets:1-70` |
| Intent dispatch | `VeraIntents.ets:65` |
| Intent contract | `docs/intent-call-contract.md` |
| Storage | `ProjectStore.ets:124-171` |
| Run log | `VeraRunLog.ets:15-66`, `GeneratePage.ets:523-700` |
| Widgets | `VeraLiveWidget.ets:17-72`, `formability/VeraFormAbility.ets:8-60` |
| Native modules | `entry/src/main/cpp/CMakeLists.txt` |

## Appendix B — evidence commands (this session)

```bash
# device facts and the run log
hdc shell "param get const.product.model; param get const.ohos.version.certified; param get const.ohos.apiversion"
hdc shell "cat /data/app/el2/100/base/com.vera.probe.dyn/haps/entry/files/vera/run-log.jsonl"

# generation driven through the UI
hdc shell "uitest uiInput inputText 660 2354 \"a packing checklist for a weekend trip\""
hdc shell "uitest uiInput click 1170 1597"
hdc shell snapshot_display -f /data/local/tmp/after.jpeg
```

## Appendix C — notes on evidence quality

* Code references were re-checked on the analysed commit; line numbers are stable for it but may
  shift after further edits.
* The three run-log records are quoted verbatim from the device; the screenshots are the actual
  post-run frames.
* Where a document and the code disagree, the code was taken as authoritative and the document is
  marked as drifted.
* The analysis deliberately separates **verified** behaviour (§8) from **design intent** inferred
  from code paths that were not exercised on this device (server mode, local model, intents, 3D,
  widgets).