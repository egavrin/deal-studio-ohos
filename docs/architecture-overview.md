# VERA Studio — architecture overview

**In one sentence:** someone describes an app in plain words; a cloud model supplies the plan and the program text, and the phone compiles, verifies, executes and renders the result as native ArkUI — with the generated program running inside a sealed VM that can produce data, but never touch the platform directly.

This is the short, high-level view. The full analysis, with code and line references, is in
[`architecture-analysis.md`](architecture-analysis.md) (中文版：[`architecture-analysis.zh-CN.md`](architecture-analysis.zh-CN.md)).

---

## Design invariants

| Invariant | Why it matters |
|---|---|
| **The catalogue is the single source of truth** | The compiler's accepted signatures, the prompt's component descriptions and the renderer's vocabulary all derive from one table, so they cannot drift apart unnoticed. |
| **Generation is verified on the device** | Compiling, type-checking, smoke-running and repairing happen locally; the cloud only supplies text. A generated program is checked before anyone sees it. |
| **The VM is sealed** | It holds no ArkUI object, socket, timer or clock. It returns data; the host owns every native object and every system call. A bad generation can produce a wrong screen or a trapped program, not an arbitrary system call. |
| **ArkUI stays native** | Every visible element is a real ArkUI component. One renderer is the only bridge between the generated program and the system. |

---

## 1. System at a glance

![Figure 1 — System map: the cloud model supplies plan/source text; the host app routes, compiles, runs the sealed VM and renders; the renderer is the only bridge to ArkUI](figures/1-system-map.svg)

*Figure 1 — Where each part runs. The cloud writes text (a plan and/or program source). The phone assembles the prompt, compiles the result, runs the VM, renders the data tree and stores state. Platform access leaves through a queued effect, and answers return as ordinary handler dispatches.*

The system divides cleanly into three worlds:

* **Cloud** — an OpenAI-compatible chat model. It writes a *plan of needs*, section content, or a whole program. It receives no code execution authority.
* **Host app** — the HarmonyOS ArkTS application. It owns the generation route, the compiler, the VM, the renderer, project storage, chat, widgets and platform integrations.
* **Platform seam** — intent dispatch, curated SDK adapters and Calendar Kit. Only the host crosses this seam, and only through catalogued targets.

---

## 2. The language and the UI model

VERA-L is deliberately small: JSON-serialisable state classes (`@jsonable`), `init()`, a pure `view(state)`, and handlers of the form `(state, value) -> state`. State is immutable; `view` is re-evaluated on every change. Besides `std/ui`, the language offers `std/time`, `std/math`, `std/strings` and the platform-facing `std/sdk`, plus `std/gfx` and `std/scene` for drawing and 3D.

`std/ui` is generated from the catalogue: currently **65 components**, **60 style sets**, **16 icons** and **6 theme presets**. Components range from primitives (`Column`, `Text`, `Button`) to full-screen composites (`Hero`, `Section`, `TileGrid`, `ProgressRing`, `Surface`, `World`). Typed number components exist because the language deliberately has no number formatting or string-to-int conversion.

![Figure 2 — One catalogue row feeds the compiler signature, the prompt paragraph and the renderer branch; the renderer checks its list at mount](figures/2-catalogue.svg)

*Figure 2 — The catalogue triangle. One row becomes three things: the signature the compiler accepts, the paragraph the model reads, and the branch the renderer draws. A startup check compares the renderer's node-kind list with the catalogue, so an added component cannot silently render as a blank area.*

---

## 3. From source to execution

The compiler is a conventional pipeline, implemented on the phone: **lexer/parser → analyser → bytecode compiler → VBC2 JSON**. The analyser checks types, catalogue signatures, handler roles and `sdk.call` targets before anything runs. Diagnostics are structured and are fed back to the model when a program is repaired.

The VM is a compact stack machine with 31 opcodes. It executes functions, closures and state updates, enforces a step budget, and reports runtime traps with codes. Because it has no system handles, the same bytecode can run in the app, in a smoke runner, and in host checks.

![Figure 3 — Compiler pipeline: source → parser → analyzer → bytecode compiler → VBC2 → VM; diagnostics drive the retry loop](figures/3-compiler.svg)

*Figure 3 — Compilation and checking stay on the device. The model's reply is never trusted directly: it becomes bytecode only after passing the analyser, and it is smoke-run before being served.*

---

## 4. How a request becomes a program

Three generation modes share the same on-device pipeline: a **cloud** OpenAI-compatible endpoint, a **local** llama.cpp model, and a **server** that returns source plus bytecode. Key configuration (provider, model, keys, server address, Jev proxy) is supplied at runtime and stored on the device, never compiled in.

The request is handled by a **route**:

1. **Surface route** — requests that look like games, toys or drawings are classified first and may become a single `ui.Surface` program (written, compiled, played and repaired).
2. **Agent route** — the model writes a *plan of needs*; the phone asks the user any blocking questions, chooses ready-made parts or catalogue sections, fills section content, writes any remaining holes, and assembles the program. A simple screen may contain no model-written program at all.
3. **Whole-screen hole** — if neither builds the screen, the plan itself is written as one section.
4. **Not built** — otherwise the result is reported explicitly, with a reason.

All produced programs converge on the same gate: **compile → smoke-run (and play, for surfaces) → repair with bounded retries → serve and save**. Refinements follow the same spirit: structural edits reuse a stored composition record without the model; surface edits, widget writes and general model refinements each go through their own targeted loop and check.

![Figure 4 — Generation paths: compose-first, surface and whole-screen; all converge on on-device compile, smoke/play checks, repair and serve](figures/4-generation.svg)

*Figure 4 — Three ways to a program, one verification gate. Diagnostics and failed plays are fed back — as edits or as a fresh attempt — but the number of rounds is bounded.*

---

## 5. On the device: execution and rendering

When a program runs, the VM's `view(state)` returns a fresh tree of data values. The decoder turns that into typed UI nodes, and the renderer **reconciles** them into a persistent tree of observed (`@Trace`) nodes. ArkUI subscribes to those nodes and redraws only what changed. This is why VERA uses **three trees**:

1. the VM's view tree — rebuilt and discarded every frame;
2. the decoded plain tree — rebuilt and discarded every frame;
3. the observed live tree — survives and is written field by field.

The trees are the renderer's own data structures; ArkUI supplies the `@ObservedV2`/`@Trace` observation and the component/layout/paint pipeline, while `reconcile` is VERA code.

A tap becomes a handler call in the VM; the new state is rendered and persisted. Platform calls do not run inside the handler: they are queued as effects, executed by the host after the handler returns, and their answers re-enter through the same dispatcher a tap uses.

![Figure 5 — Three trees per frame: the VM and decoded trees are rebuilt and discarded; the @Trace LiveNode tree persists and is written field by field](figures/5-three-trees.svg)

*Figure 5 — Why the renderer keeps its own tree: ArkUI redraws on mutation of what it observes, not on replacement. Replacing a node instead of writing into it leaves the screen stale while the VM remains correct.*

![Figure 6 — Runtime loop: view → decode → reconcile → ArkUI; a tap runs a handler, effects are queued, and answers return as dispatches](figures/6-runtime-loop.svg)

*Figure 6 — One loop and one branch. The loop is state → screen → tap → state; the branch is a platform call queued inside a handler, executed afterwards, and answered through the dispatcher.*

The renderer also drives timers, spin/motion and 3D frame loops; `ui.Surface` draws vector shapes through a shared painter, and `ui.World` uses Jolt physics on its own thread. Widgets reuse the same model at card scale, with strict budgets and a form extension for the home screen.

**Inside ArkUI.** Every VERA node is mapped directly to a real ArkUI component: containers become `Column`/`Row`/wrapping `Flex`/`Stack`/`Scroll`, controls become `Button`/`TextInput`/`Toggle`/`Slider`/`Select`/`Tabs`/`Progress`, vector shapes become `Path` and `Canvas`, and a 3D world becomes ArkUI's `Component3D`. ArkUI's layout engine measures and places everything; the theme supplies colours, type, spacing, radii and control heights, while only phone-fitting constants (a scroll limit, a canvas band, an image box) stay in the renderer. Rows wrap so controls never clip, rows of cells/cards share width by weight, and `ForEach` keys combine position and kind so a retained component rebuilds when its node kind changes. Normal content is painted by ArkUI itself; a `ui.Surface` is a real `Canvas` painted by `paintGfx`, a `canvas` node is a scaled 100×100 coordinate space, and `ui.World` uses `Component3D`. Frame handlers run at display cadence (`displaySync`, or a 16 ms fallback), while timers, `TextTimer`, `LoadingProgress`, motion and spin animate through host-driven `@Trace` fields.

---

## 6. The host application

The app is a single ArkTS/ArkUI application with one UI ability, a form extension and a VPN extension.

* **Navigation** — `AppShell` hosts the project library, project page, Generate screen, saved-program runner, Chat, Apps, Settings and widget binding.
* **Generate** — owns the route, prompt assembly, retry loops, metrics and the run log.
* **Runner** — hosts `VeraPreview` for a saved version, including state restore.
* **Chat** — a second generation surface; a reply can ask for a widget, which is built by the same route and rendered inline.
* **Widgets** — two home-screen card types (a project launcher and a live project view), refreshed by a form extension.
* **Storage** — projects, versions, saved program state and settings live under the app sandbox; a run log appends one JSON record per completed run.
* **Effects** — intents, curated SDK adapters and Calendar Kit are reached only through the host, with a consent surface and a documented answer contract. The camera is reached two ways: `CameraKit.PhotoOutput.capture` opens the system camera picker, copies the shot into the app sandbox, and answers a `file://` URI that `ui.Image` draws; `ui.Camera` is a real in-app `XComponent` backed by a CameraKit preview session, with its own shutter and the same sandboxed photo answer. The app declares and requests `ohos.permission.CAMERA` on first use.
* **USB network** — an optional VPN extension lets the phone use the computer's network when Wi-Fi is poor.

---

## 7. What the device run showed

The architecture was exercised end-to-end on a real HarmonyOS device (`SGT-AL10`, OpenHarmony 7.0, API 26), with the cloud endpoint set to DashScope and the Jev proxy enabled:

| Run | Request | Path | Result |
|---|---|---|---|
| 1 | “a packing checklist for a weekend trip” | compose-first | ready in **6.6 s**; 5 model requests; 3,542 input / 292 output tokens |
| 2 | “change the title to Weekend Packing List” | model-written refinement | compiled on **attempt 1** in **7.3 s**; 2 model requests |
| 3 | “a shopping checklist” (after upstream merge) | compose-first | ready in **4.9 s**; 5 model requests |
| 4 | “a button that takes a photo with the camera and shows the photo” | compose + camera SDK adapter | ready in **11.1 s**; system picker returned a **7,471,379-byte** JPEG; the photo rendered in the generated `ui.Image` |
| 5 | the Exam Prep starter prompt | compose + fixed `ui.Camera` section | live **1440×1080** preview; **Capture page** saved a **1,696,832-byte** JPEG shown under the preview |

The resulting screens rendered as native ArkUI — a working checklist, then the refined title and progress card. The on-device run log recorded each run's own metrics and final verdict, confirming that run-level accounting, terminal-state capture and model-call counting behave as designed. The 65-kind catalogue/renderer invariant held throughout. Run 4 exercised the camera adapter end-to-end: the generated “Camera Snap” screen's button queued an `sdk.call`; the system camera picker opened with a viewfinder, the shot was copied into `{filesDir}/vera/photos/` (7.47 MB), and the renderer displayed it as an ordinary `ui.Image`. The first camera use showed the CAMERA permission dialog with the declared reason; later captures reused the grant. Run 5 is the live-preview path: the Exam Prep screen now contains a **Photograph** section with the camera running inside the app; its shutter returned a 1,696,832-byte JPEG through `photoAssetAvailable` and the renderer displayed it under the still-live preview.

**Not exercised in these runs:** server mode, local generation (llama.cpp support was absent), embedding search (the embedding model was unavailable; keyword fallback ran), intent/Calendar effects, and 3D physics (Jolt support was absent). Home-screen cards were verified separately after the `ets/widgets.abc` packaging fix. These are documented limits, not failures of the measured path.

---

## 8. How quality and performance are held

The system does not prove a generated program correct; it ensures that nothing unverified is served. For model-written code — a surface program, a written section, or the whole-screen fallback — the controls are:

* **Constrain the input.** A small language with a closed UI vocabulary; the surface/3D writers get dedicated guides with a worked example carried verbatim, and their catalogue is cut to the components they may use. The surface guide states the limits the checks enforce: about 200 moving things, about 1,500 shapes per frame, 360×640, controls within thumb reach, and no per-pixel work.
* **Compile and inspect.** Every reply is parsed and type-checked against the catalogue and SDK index; handler roles, widget contracts and platform targets are checked before anything runs.
* **Run before serving.** A smoke run starts the program, draws it, taps every handler twice, refuses blank screens and catches traps; a surface is then played for 240 frames with scripted taps and drags, and a 3D world for 600 frames with physics. A written section is also read by Jev against each need.
* **Repair within bounds.** Surface/3D: two writes (the second with thinking on), each with at most two edit repairs. A section: up to seven asks, three edit rounds, truncation/duplicate detection, and a thinking try at up to 3× token room. A whole program: three attempts.
* **Bound the cost.** Output budgets run from 2,000 tokens for edits to 32,768 for a whole program; tool rounds and attempts are capped. On the phone a frame is predicted as 3.6 ms + 0.31 µs per VM step + 4 µs per shape; a surface frame must stay under 12 ms and a world build under 8 ms, and a played program that exceeds the budget is sent back for repair.

**What it does not guarantee:** semantic correctness. Jev reads code, not behaviour, so a game rule can still be wrong while every gate passes (a roulette payout bug is recorded). The whole-screen fallback is the least exercised path — it served none of the 121 benchmark prompts — so it has the same gates but less measured evidence than the surface route.

---

## 9. Design consequences

* **Safety by construction.** A generated program can be wrong, but it cannot make an arbitrary system call; platform access is a catalogue row plus a host-side consent/answer path.
* **Fast iteration on the device.** Compilation, diagnostics and repair loops are local, so the model's output is checked without a round trip.
* **One vocabulary, three consumers.** Catalogue edits propagate to compiler, prompt and renderer together.
* **Bounded generation.** Retries, repair rounds, tool rounds and output length are all capped, which keeps cost and latency predictable.
* **Explicit degradation.** Missing optional native capabilities switch off embeddings/local generation or 3D physics and say so, rather than failing silently.
* **Conscious trade-offs.** `std/sdk.call` gives broad platform coverage in exchange for weaker compile-time checking of intent values; the Jev proxy trades Jev's calibrated confidence for using the same cloud model everywhere.

---

## 10. Where to go deeper

* **Full analysis (English):** [`architecture-analysis.md`](architecture-analysis.md) · [HTML](architecture-analysis.html)
* **完整分析（中文）:** [`architecture-analysis.zh-CN.md`](architecture-analysis.zh-CN.md) · [HTML](architecture-analysis.zh-CN.html)
* **Agent and composition:** [`agent.md`](agent.md)
* **`std/ui` reference:** [`std-ui.md`](std-ui.md)
* **Intent answers:** [`intent-call-contract.md`](intent-call-contract.md)
* **Live data and widgets:** [`live-sources.md`](live-sources.md), [`live-widget-proof.md`](live-widget-proof.md)
* **Diagrams:** [`figures/`](figures/)