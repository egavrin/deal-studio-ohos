# VERA Studio — Runtime Sandbox Analysis

**Scope:** the execution sandbox for generated VBC2 programs in the current tree (`cortex/camera-live-preview` worktree).
**Method:** read-only review of the interpreter, host-effect path, compiler checks, permission manifest, SDK adapter table, renderer budgets and generation-time checks. No code was changed for this analysis.
**Date:** 2026-11-19.

---

## Executive summary

The generated program runs inside a **genuine language-level sandbox**, but not inside an OS-level sandbox.

- **Strong:** the VM has no native handles, no file/socket API and no reflection. It produces data values and, from handlers only, queues `std/sdk.call` effects. The host is the only code that crosses into the platform.
- **Weak:** the host is one system-signed app. Generated programs inherit its UID and permissions. The SDK adapter table contains **530 entries**, including destructive system operations, and the per-call consent control is **currently disabled**. Intent targets are checked for shape, not allowlisted. Compile-time target checks do not cover dynamically built targets.
- **Resource controls exist**, but most are generation-time gates or per-execute traps, not a runtime CPU/memory/effect quota. The app renderer has no node/timer/surface cap equivalent to the widget renderer's.

In short: **the VM is a good containment boundary against accidental code behavior; it is not yet a security boundary against a hostile generated program.**

---

## 1. How the sandbox is constructed

### 1.1 The VM boundary

`VirtualMachine` (`entry/src/main/ets/vera/VeraInterpreter.ets`) executes a closed instruction set over plain value classes (`VeraNumberValue`, `VeraStringValue`, `VeraArrayValue`, `VeraObjectValue`, closures). It has no file descriptor, socket, ArkUI object or native pointer.

The only external call path is `HostEnvironment.invoke`.

`UiHostEnvironment` (`entry/src/main/ets/vera/VeraUi.ets:473-1018`) exposes only:

- `std/time`, `std/math`, `std/strings`
- `std/gfx`, `std/scene`
- `std/ui` constructors
- `std/sdk.call`

An unknown module or function traps with `R0015`. A crafted VBC2 can name a module/function through `load-external`, but the host still has to recognize it; there is no generic reflection path.

### 1.2 Effects are data, not synchronous platform calls

`std/sdk.call` does not execute inside the VM. It records a `HostEffect` (`VeraUi.ets:440-470`) and returns an effect id:

- `UiHostEnvironment.effectsAllowed` is true only while a handler runs (`VeraPreview.ets:2305-2345`).
- `queueSdk` traps if called from `view()` with `R0026` (`VeraUi.ets:995-1004`).
- After the handler, the renderer drains the queue (`VeraPreview.ets:2365-2393`).

The effect is then routed by target shape (`VeraPreview.ets:2492-2510`):

- a target containing `/` goes to `runRawIntent` (`entry/src/main/ets/vera/VeraIntents.ets`);
- a dot-separated target goes to a curated adapter (`entry/src/main/ets/vera/VeraSdkBackend.ets`);
- its answer is dispatched back to the named result handler.

This is a sound design: `view` stays pure, handlers are the only effect origin, and a handler that traps clears its pending effects (`VeraPreview.ets:2336-2345`).

### 1.3 Compile-time checks

For **literal** targets, the compiler checks:

- intent targets have the shape `bundle/module/ability/IntentName` or `bundle/module/ability` (`VeraCompiler.ets:2279-2286`);
- SDK targets must exist in the static SDK index, except `Vera.Live.fetch`, `Vera.Source.fetch` and `Vera.Ask.text` (`VeraCompiler.ets:2287-2291`);
- parameter arrays are name/value pairs (`VeraCompiler.ets:2310-2320`);
- the result handler takes `(state, value: string)` (`VeraCompiler.ets:2337-2341`).

This is a model-guidance and accidental-error check. It is not a runtime capability boundary (see §4.4).

---

## 2. Permission model

### 2.1 The host is the security principal

The generated program is not a separate app, UID or process. It runs inside VERA's UI process; widgets run in the form extension process but use the same bundle and card-only VM.

`entry/src/main/module.json5:51-86` declares:

| Permission | Type | Purpose |
|---|---|---|
| `INTERNET` | normal | model, live data, network media |
| `VIBRATE` | normal | haptics |
| `READ_CALENDAR`, `WRITE_CALENDAR` | user_grant | calendar adapters |
| `MICROPHONE` | user_grant | audio recorder |
| `CAMERA` | user_grant | in-app preview and picker |
| `EXECUTE_INSIGHT_INTENT` | system_grant / ACL | intent execution |
| `START_INVISIBLE_ABILITY` | system_grant / ACL | background intent targets |
| `ABILITY_BACKGROUND_COMMUNICATION` | system_grant / ACL | background execution mode |
| `GET_BUNDLE_INFO_PRIVILEGED` | system_grant / ACL | intent metadata |
| `STORAGE_MANAGER` | system_grant / ACL | storage statistics |
| `GET_WIFI_INFO`, `SET_WIFI_INFO` | system_grant / ACL | WiFi adapters |
| `GET_TELEPHONY_STATE`, `SET_TELEPHONY_STATE` | system_grant / ACL | telephony adapters |
| `NOTIFICATION_CONTROLLER` | system_grant / ACL | notification adapters |
| `GET_NETWORK_INFO` | system_grant / ACL | network state adapters |
| `MANAGE_SHORTCUTS` | system_grant / ACL | shortcut adapters |
| `INPUT_MONITORING` | system_grant / ACL | input-monitor adapter |

Calendar and microphone are requested at startup (`EntryAbility.ets:581-583`, `VeraPermissions.ets:25-80`); camera is requested on first camera use (`VeraPermissions.ets:44-60`). These grants belong to **VERA**, not to an individual generated program. A generated app that reaches a calendar adapter inherits the user's grant to VERA.

The intent path is gated twice at the OS level: the signing profile must carry `hos_system_app`, and `EXECUTE_INSIGHT_INTENT` must be granted (`VeraIntents.ets:1-15`). The validated engineering build is system-signed, so that gate is satisfied.

### 2.2 Consent infrastructure exists but is disabled

The renderer has a consent sheet, a queue and a remembered-grant store:

- `ASK_BEFORE_CALLS` — `VeraPreview.ets:231`, currently `false`
- `needsConsent` — `VeraPreview.ets:2404-2418`
- `ConsentStore` — `entry/src/main/ets/vera/VeraConsentStore.ets`
- consent sheet — `VeraPreview.ets:2520+`

The code comment at `VeraPreview.ets:2405-2418` is explicit:

> “the phone accepts Pay and SendTextMessage as readily as OpenFlashlight, and the person sees neither.”

With the current constant, `needsConsent` returns `false` for every effect, and `runQueued` runs it immediately (`VeraPreview.ets:2379-2393`). The consent sheet and store are dead code in this build.

If enabled, the store is well designed: per program, per version and per target. Two details still need attention:

- **Grant key is target-only** (`VeraPreview.ets:2426-2428`; `ConsentStore.key`). Approving `makeCall` once approves any number passed later; the values shown at first approval are not bound to the grant.
- **The program fingerprint is weak** (`VeraStateStamp.ets:2-4`): `length + first 64 characters of VBC2`, not a cryptographic hash. Different programs with the same length and header share state/consent keys.

### 2.3 Per-adapter permission checks are partial

Some adapters do real checks:

- camera: `ensureCameraPermission` (`VeraSdkBackend.ets:213-216`, `VeraCamera.ets`)
- microphone/recorder: `checkAccessToken('ohos.permission.MICROPHONE')` (`VeraSdkBackend.ets:651-654`)
- audio volume/mute: `requireAudioPermission` (`VeraSdkBackend.ets:304-315`)
- calendar: startup `READ/WRITE_CALENDAR` request (`VeraPermissions.ets:25-43`)

Many adapters have no check at all. `runSdkAdapter` (`VeraSdkBackend.ets:5442-5459`) is a plain map lookup; there is no central permission gate.

---

## 3. Capability surface

### 3.1 530 adapters, mechanically selected

`ADAPTERS` starts at `entry/src/main/ets/vera/VeraSdkBackend.ets:1368` and contains **530 entries**. Most are generated by `tools/generate-sdk-backend.py` from `tools/select-sdk-backend-candidates.py`. That selector's criteria are mechanical:

- namespace-level function;
- at most a few simple-typed parameters;
- primitive or void return;
- no permission that is not already granted.

It is not a risk classification. The selector explicitly added WiFi, telephony and notification permissions “to reach 500 candidates” (`tools/select-sdk-backend-candidates.py:113-134`). The generated table is therefore broad by construction.

### 3.2 Examples of high-risk reachable adapters

These are real rows in the generated table:

| Target | Line | What it can do |
|---|---:|---|
| `ArkTS.process.abort` | `VeraSdkBackend.ets:2241` | terminates the host process |
| `BasicServicesKit.screenLock.unlock` | `:2782` | attempts to unlock the screen |
| `ConnectivityKit.wifiManager.factoryReset` | `:3149` | resets WiFi state |
| `TelephonyKit.call.makeCall` | `:5117` | places a call |
| `TelephonyKit.radio.factoryReset` | `:5254` | resets radio state |
| `BasicServicesKit.selectionManager.getSelectionContent` | `:2789` | reads selected content |
| `CoreFileKit.keyManager.deactivateUserKey` | near `:3433` | deactivates a user key |
| `MediaKit.AVPlayer.play` | `:1512` | streams arbitrary HTTP(S) media |
| `MediaKit.AVRecorder.start` | `:1521` | records microphone audio (permission-checked, no duration cap) |

`find_sdk_function` returns entries marked `implemented`; it does not attach a risk class. A model following a user prompt can discover these, and a crafted VBC can name any adapter key directly.

### 3.3 Intent targets are not allowlisted

For a slash-separated target, the compiler checks only the number of parts (`VeraCompiler.ets:2279-2286`). `runRawIntent` then executes it (`VeraIntents.ets:65-100`); a three-part target calls `context.startAbility` (`:118-133`).

The only runtime exclusion is `com.huawei.hmos.clock` (`VeraIntentCatalog.ets:463-480`), which exists because that app answers success and does nothing — not because it is a security boundary. Any other exported ability/intent is reachable if the phone exposes it. With `ASK_BEFORE_CALLS=false`, there is no per-call prompt.

### 3.4 Dynamic targets bypass the literal-only check

The compiler validates the target only when the first argument is a string literal:

```ts
if (expr.argumentsList.length > 0 && expr.argumentsList[0] instanceof StringExpression) { ... }
```

(`VeraCompiler.ets:2275`). A target held in a variable, field or concatenation is not checked. `UiHostEnvironment.queueSdk` accepts any string (`VeraUi.ets:995-1024`), and `runEffect` routes it (`VeraPreview.ets:2492-2510`) with no runtime `isValidSdkTarget`/allowlist call.

This means the “targets must be returned by `find_sdk_function`” rule is a model-guidance/compile-time rule, not a capability boundary. The same applies to the literal-only rule for `Vera.Source.fetch`/`Vera.Live.fetch` (`VeraCompiler.ets:2297-2306`); `Vera.Source` still validates the URL, but `Vera.Live` can receive a dynamically built query.

### 3.5 Network side channels outside the effect layer

Two UI/media paths bypass the effect queue entirely:

- **`ui.Image`** renders `Image(node.source)` directly (`VeraPreview.ets:5560`). The catalogue only says “https image” (`VeraUiCatalog.ets:180-181`); there is no URL validation, consent or rate limit. A generated program can build a URL from state and cause an outbound HTTPS request in the host process. This is also a data-exfiltration path for state placed in the query string.
- **`AVPlayer.play`** accepts arbitrary `http(s)` URLs (`VeraSdkBackend.ets:430-470`). Local files are correctly restricted to `filesDir` with no `..`, but remote media has no consent or size/rate control.

`Vera.Source.fetch` itself has good defenses: HTTPS only, no credentials, no numeric host, no local suffix, address resolution rejects private ranges, no redirects, 400k character ceiling, 3s/4s timeouts (`VeraSource.ets:30`, `:69-112`, `:158-186`). The residual issue is DNS-rebinding TOCTOU: the host is resolved for the check, then the HTTP client resolves again. Pinning the resolved address would close it.

---

## 4. Resource controls

### 4.1 VM and value limits

| Limit | Value | Where |
|---|---:|---|
| VM steps per `execute` | 5,000,000 | `VeraInterpreter.ets:141`, `:183-185` |
| Array `push` limit | 4,096 | `VeraInterpreter.ets:266` |
| Array literal (`make-array`) | no cap | `VeraInterpreter.ets:260` |
| String length | no cap | `VeraInterpreter.ets` |
| Call depth | no explicit cap | recursive `this.run` at `:363` |
| Total heap / state size | no cap | `VeraInterpreter.ets`, state encoding |

Nested calls share the step counter because `steps` is reset only at `execute`, not at each `run`; that part is sound. But the budget is per invocation, not a wall-clock or memory budget, and recursive Vera calls use the JavaScript stack. A deep recursion or a very large state can surface as a generic `RangeError`, not a dedicated `RuntimeTrap`.

`encodeRuntimeValue`/`decodeRuntimeValue` (`VeraInterpreter.ets:480-524`) recursively serialize arrays and records with no depth or total-size cap. A large or deeply nested state can throw during persistence.

### 4.2 Drawing and world limits

| Area | Limit |
|---|---|
| `ui.Surface` shapes | 4,000 per frame (`VeraGfx.ets:30-31`, `:219-220`) |
| `ui.Surface` group depth | 12 (`VeraGfx.ets:33`, `:216-217`) |
| Polyline/polygon points | 2,000 (`VeraGfx.ets:35`, `:174-175`) |
| `gfx.repeat` copies | 400 (`GfxPaint.ets:120`) |
| `ui.World` bodies | 300 (`VeraScene.ets:32`, `:993-994`) |
| `ui.World` zones | 32 (`VeraScene.ets:49`, `:961-962`) |
| Sky stars | 3,000 (`VeraScene.ets:35`, `:528`) |

These are enforced inside decoded graphics/scene data, not merely in the editor. They are real runtime caps.

### 4.3 Card/widget limits

`WidgetSession` is the strongest runtime sandbox in the app:

| Limit | Value | Where |
|---|---:|---|
| VM steps | 100,000 | `VeraLiveWidget.ets:74`, `:381` |
| Encoded card JSON | 8,000 chars | `VeraLiveWidget.ets:76` |
| Timers | 3 | `CardModel.ets:17`, `:70` |
| Pictures | 5 | `CardModel.ets:14` |
| Shapes per picture | 60 | `CardModel.ets:15` |
| Motions | 5 | `CardModel.ets:10` |
| Node count / depth | 40–80 nodes, depth 4 | `CardModel.ets:30-56`, `VeraLiveWidget.ets:17` |
| Settle | 600 steps / 6,000,000 work | `VeraLiveWidget.ets:36`, `:60` |

Widget frames run with effects disabled (`VeraLiveWidget.ets:501`); a handler that asks for a phone action is rejected (`:943-951`); the settle loop discards pending effects. Cards cannot reach the effect/adapter surface.

### 4.4 Generation-time checks are not runtime enforcement

- `VeraSmoke` runs `init`, `view` and every handler twice with synthetic values (`VeraSmoke.ets:60-110`). It drops `pendingEffects`, so no platform call is made; it checks traps, blank screens and runaway loops.
- `VeraSurfacePlay` plays 240 frames (`VeraSurfacePlay.ets:20`) and predicts a 12 ms frame budget (`VeraBudget.ets:21`, `:30`).
- `VeraWorldPlay` plays 600 frames (`VeraWorldPlay.ets:26`) and checks an 8 ms build/event budget (`VeraBudget.ets:23`).

These gates are useful, but they are **generation-time**. A saved VBC can run much slower on a later frame or path; the app renderer has no watchdog. The surface loop logs frame timing (`VeraPreview.ets:1429-1513`) but never aborts or skips work.

### 4.5 The app renderer has no widget-equivalent caps

The card renderer limits nodes, timers, shapes and motion. The app renderer does not:

- `collectTickers`/`startTimer` (`VeraPreview.ets:942-985`) accepts any number of tickers; only the minimum interval is clamped to 16 ms;
- surfaces, worlds, images, `ForEach` rows and the overall UI tree have no node-count cap;
- `persistState` (`VeraPreview.ets:1087`) runs after normal dispatch and after fast ticker dispatch (`:976-983`, `:2331`); there is no debounce or state-size cap;
- `notifyStateSnapshot` re-encodes the state on every dispatch.

A generated view can build a large tree or many tickers within the 5M-step budget. A 16 ms ticker can write the full state JSON every 16 ms.

### 4.6 Storage growth

- `ui.Camera` writes one JPEG per shutter and keeps a `photos` list; `VeraCamera` has a 15 s capture timeout but no lifetime quota or cleanup.
- `AVRecorder` starts a microphone recording with a permission check, but no duration or file-size cap (`VeraSdkBackend.ets:574-690`).
- `AVPlayer` streams remote media; local paths are correctly confined to `filesDir`.
- The VM cannot delete files; storage can grow until the app's data is cleared.

---

## 5. Effect and network resource controls

| Path | Control | Gap |
|---|---|---|
| `Vera.Ask.text` | 6 calls/min, prompt 2,000 chars, 300 words, 3 s reuse, 30-answer cache (`VeraAsk.ets:19-22`, `:58`, `:111-131`) | no per-program consent; sends state-derived prompt to configured model |
| `Vera.Live.fetch` | 30 s answer cache, 20 entries, 3 labels, 5 s/15 s timeouts (`VeraLive.ets:195-228`) | no per-minute limit; a ticker/frame can spend search+model budget every 30 s |
| `Vera.Source.fetch` | HTTPS/public-host checks, private-address rejection, no redirects, 400k chars, 3 s/4 s timeouts (`VeraSource.ets:69-112`, `:158-186`) | **no cache and no rate limit**; a frame/ticker can issue a GET every 16 ms |
| `ui.Image` | none | arbitrary HTTPS request, no consent or rate |
| `AVPlayer` | local file confinement | arbitrary HTTP(S) stream, no consent/size/rate |
| effect queue | one-at-a-time only if consent is enabled | with consent off, unbounded concurrent effects; no queue cap, parameter-size cap, per-program budget or central timeout |

`runQueued` (`VeraPreview.ets:2379-2393`) calls `runEffect` without awaiting it. A handler can queue thousands of calls; each adapter starts independently. `runRawIntent` has no timeout. The effect queue is the main availability/cost risk after consent.

---

## 6. Findings by severity

### Critical

1. **Per-call consent is disabled.**
   `ASK_BEFORE_CALLS=false` (`VeraPreview.ets:231`) makes `needsConsent` return false for every effect (`:2404-2418`). The consent sheet/store are dead code. A generated program can auto-run state-changing SDK/intent calls from a handler, ticker or surface frame.

2. **The adapter surface is broad and not risk-classified.**
   530 mechanically selected adapters (`VeraSdkBackend.ets:1368`) include destructive system operations: `process.abort`, screen-lock unlock, WiFi/radio factory reset, telephony calls, key operations and selection reading. The selection script's criteria are syntactic, not semantic (`tools/select-sdk-backend-candidates.py:113-134`, `:177-190`).

3. **Intent targets have no allowlist.**
   Slash-separated targets are shape-checked only (`VeraCompiler.ets:2279-2286`); `runRawIntent` executes any exposed target (`VeraIntents.ets:65-100`); the only exclusion is the clock bundle (`VeraIntentCatalog.ets:463-480`).

### High

4. **Literal-only compile checks do not cover dynamic targets.**
   The target check is inside an `instanceof StringExpression` branch (`VeraCompiler.ets:2275`); `queueSdk` accepts any string (`VeraUi.ets:995-1024`); runtime has no allowlist. A program can construct a target from state and reach any adapter or intent shape.

5. **Effect queue is unbounded and concurrent.**
   No max queue, no per-program effect budget, no concurrency cap, no parameter-size cap, no central timeout (`VeraPreview.ets:2365-2393`, `:2492-2510`). With consent off, calls start immediately.

6. **`ui.Image` and `AVPlayer` are unmediated network paths.**
   `Image(node.source)` (`VeraPreview.ets:5560`) and `AVPlayer` HTTP URLs (`VeraSdkBackend.ets:430-470`) bypass `Vera.Source`'s SSRF controls and the effect queue. State can be placed in a URL query; no consent or rate limit.

### Medium

7. **No runtime CPU watchdog/per-frame budget.**
   Limits are per `execute` (5M steps) and generation-time plays; the app runtime only logs frame timing (`VeraPreview.ets:1429-1513`). A slow frame or handler can freeze the UI.

8. **No app-level node/timer/surface cap.**
   Widgets have hard caps; the app renderer does not (`VeraPreview.ets:942-985`). A generated tree can be large within the step budget.

9. **State persistence is unbounded and fast-ticker driven.**
   `persistState` on every dispatch/ticker (`VeraPreview.ets:1087`, `:976-983`, `:2331`); no debounce/size cap; `notifyStateSnapshot` also re-encodes.

10. **Storage quotas are absent.**
    Camera photos and `AVRecorder` output grow in the app sandbox without a lifetime or file-size cap; recordings have no duration limit.

11. **`Vera.Source.fetch` has no rate limit; `Vera.Live.fetch` has no per-minute limit.**
    Source has good SSRF/size/timeout controls but no cache/rate; a frame/ticker can issue a GET every 16 ms. Live caches for 30 s but has no call-per-minute cap. Ask is rate-limited at 6/min.

12. **VM memory/depth controls are incomplete.**
    `array-push` is capped at 4,096 (`VeraInterpreter.ets:266`), but `make-array` (`:260`) has no cap, strings have no cap, recursive calls use the JS stack (`:363`), and state encoding has no depth/size cap.

### Low / defense-in-depth

13. **Consent key does not bind parameters.**
    A grant is keyed by target only (`VeraPreview.ets:2426-2428`, `ConsentStore.key`); after approving one call, later calls to the same target with different values are not re-prompted.

14. **Program stamp is weak.**
    `length + first 64 characters of VBC2` (`VeraStateStamp.ets:2-4`) is used for state and consent; a collision can carry state/grants to a different program. `stateDigest` is stronger but is not used for this key.

15. **SDK index validation fails open before load.**
    `isValidSdkTarget` returns true while the SDK index cache is empty (`VeraSdkIndex.ets:200-203`), so an invented literal target can compile if the index has not loaded. The runtime adapter map/allowlist is the real boundary.

16. **DNS-rebinding TOCTOU in `Vera.Source`.**
    `publicHostError` resolves and rejects private addresses (`VeraSource.ets:103-112`), but the HTTP client resolves again. Pinning the checked address would close this.

---

## 7. What is already good

- The VM has no native object model; external values are a closed host interface.
- `view()` cannot emit effects; `R0026` enforces this (`VeraUi.ets:995-1004`).
- A trapping handler clears its pending effects (`VeraPreview.ets:2336-2345`), so a half-run handler cannot leave queued calls.
- Literal SDK targets are checked against a real static index; malformed intent shapes are rejected; result-handler signatures are checked.
- GFX, World, card and widget limits are real and enforced at runtime.
- Widget code cannot invoke phone effects (`VeraLiveWidget.ets:943-951`).
- `Vera.Source.fetch` has serious SSRF/size/timeout protections.
- `Vera.Ask.text` has a real rate limit and bounded prompt/output sizes.
- Camera, microphone, audio and calendar have permission checks; camera preview/session lifecycle is explicit.
- Smoke and play runs do not perform platform effects; they are safe verification, not side-effecting tests.

## 8. Recommendations, in priority order

1. **Turn consent back on or replace it with a per-target risk policy.** Start with `ASK_BEFORE_CALLS=true`; bind grants to target **and** parameter values; make the program stamp a cryptographic hash.
2. **Split the adapter table by risk.** Keep read-only/safe adapters in the generated-program surface; move destructive/system operations (`process.abort`, screen-lock unlock, WiFi/radio factory reset, telephony calls, key/DLP operations, selection reading) to a separately authorized capability. Do not let a syntactic candidate selector define the generated-code allowlist.
3. **Enforce a runtime target allowlist.** Validate `rawTarget` in `queueSdk`/`runEffect`, not only literal targets at compile time. Replace shape-only intent validation with a curated intent allowlist.
4. **Bound effects.** Add a per-program effect budget, max queue length, concurrency cap, parameter-size cap, per-target rate limits and timeouts. Keep the existing one-at-a-time consent queue when consent is on.
5. **Add runtime CPU and UI limits.** A wall-clock/frame watchdog, lower per-frame step budgets, app-level node/timer/surface caps, and explicit handling for slow or runaway frames.
6. **Mediate network paths.** Validate `ui.Image` and `AVPlayer` URLs through the same public-host/SSRF policy as `Vera.Source`, or restrict them to a safe scheme/host policy. Add rate limits/caching to `Vera.Source` and `Vera.Live`.
7. **Cap state, storage and recordings.** Debounce `persistState`, cap encoded state size, cap camera/recording storage, and cap `make-array`/string/state depth or add a dedicated trap.
8. **If genuine isolation is required, move the runtime.** Run generated programs in a separate UIAbility/process with a least-privilege manifest and only a deliberately small adapter set. The current VM is a language-level containment boundary, not an OS sandbox for untrusted code.

---

## Appendix — key files

| Area | Files |
|---|---|
| VM and values | `entry/src/main/ets/vera/VeraInterpreter.ets` |
| Host environment / effects | `entry/src/main/ets/vera/VeraUi.ets` |
| Renderer / effect queue / consent | `entry/src/main/ets/components/VeraPreview.ets` |
| Compiler target checks | `entry/src/main/ets/vera/VeraCompiler.ets` |
| SDK adapters | `entry/src/main/ets/vera/VeraSdkBackend.ets` |
| Adapter selection/generation | `tools/select-sdk-backend-candidates.py`, `tools/generate-sdk-backend.py` |
| Intent execution | `entry/src/main/ets/vera/VeraIntents.ets` |
| Permissions | `entry/src/main/ets/vera/VeraPermissions.ets`, `entry/src/main/module.json5` |
| Source / Live / Ask | `entry/src/main/ets/vera/VeraSource.ets`, `VeraLive.ets`, `VeraAsk.ets` |
| Graphics/world limits | `entry/src/main/ets/vera/VeraGfx.ets`, `VeraScene.ets`, `GfxPaint.ets` |
| Card/widget sandbox | `entry/src/main/ets/vera/VeraLiveWidget.ets`, `entry/src/main/ets/widget/CardModel.ets` |
| Build/play gates | `entry/src/main/ets/vera/VeraSmoke.ets`, `VeraSurfacePlay.ets`, `VeraWorldPlay.ets`, `VeraBudget.ets` |
| State/consent keys | `entry/src/main/ets/vera/VeraStateStamp.ets`, `VeraConsentStore.ets` |