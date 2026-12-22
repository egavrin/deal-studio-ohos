# Runtime Sandbox Hardening — Implementation Record

**Branch:** `cortex/runtime-sandbox-hardening` (based on the camera-preview commit; PR #60 is untouched)
**Date:** 2026-11-20
**Source analysis:** [`runtime-sandbox-analysis.md`](runtime-sandbox-analysis.md) · [HTML](runtime-sandbox-analysis.html)

This record covers the first hardening pass: consent and capability policy, effect bounds, network mediation, VM resource traps, state limits and app-level UI limits. Each step was built and tested with host unit checks; the user-visible steps were also exercised on the engineering phone (SGT-AL10, OpenHarmony 7.0, API 26).

---

## Summary

| Step | Change | Unit test | Device E2E |
|---|---|---|---|
| 1 | Consent policy: allow / ask / deny, parameter-bound grants, strong consent fingerprint | `runtime-policy-check.js` | Notification consent sheet; allow; remembered grant; torch runs without a prompt |
| 2 | `sdk.call` payload caps, serialized effects, queue cap, 30 s effect timeout | `runtime-policy-check.js` | Notification consent still works after the queue refactor |
| 3 | `ui.Image` source policy, public-HTTPS `AVPlayer`, Source/Live rate limits | `runtime-policy-check.js` | Captured `file://` photo still renders; no "Image blocked" |
| 4 | VM array-literal cap and recursive call-depth trap | `runtime-vm-check.js` | Normal generated app runs unchanged |
| 5 | State size cap and non-forced save debounce | `runtime-policy-check.js` | Saved Camera Snap photo restored after force-stop/restart |
| 6 | App screen node cap and live-ticker cap | `runtime-policy-check.js` | Normal generated app runs unchanged |

---

## Step 1 — Consent and capability policy

### Implementation

- Added `entry/src/main/ets/vera/VeraRuntimePolicy.ets`:
  - `POLICY_ALLOW`: local/read-only actions that do not prompt (torch, vibration, sound, getters, `Vera.Source.fetch`).
  - `POLICY_ASK`: state-changing, privacy or paid actions (camera capture, recorder, player, notifications, `Vera.Ask.text`, `Vera.Live.fetch`, default adapter targets).
  - `POLICY_DENY`: explicit destructive/system targets, including:
    - process abort/chdir
    - screen-lock unlock
    - user-key deactivation / DLP changes
    - private selection reading / arbitrary local-file hashing
    - WiFi/radio factory reset and network removal
    - telephony calls, call control, SMS configuration
  - High-risk intent names (`Pay`, `RequestPayment`, `SendRedPacket`, `SendTextMessage`, `SendMessage`, `MakeAiCall`, `Uninstall`, etc.) are denied.
  - `consentKeyFor(target, mode, values)` binds a grant to the exact target, mode and sorted parameter set.
  - `imageSourceError` and `sdkParamProblem` pure helpers (used by later steps).
- `VeraPreview.ets`:
  - `ASK_BEFORE_CALLS = true`.
  - `needsConsent` uses the policy; denied targets never prompt, ALLOW targets run immediately, ASK targets prompt once per program/target/parameter set.
  - Consent key uses `consentKeyFor`; consent fingerprint uses `stateDigest(vbc2)` rather than the old length + first-64-character stamp.
- `VeraSdkBackend.ets`:
  - `runSdkAdapter` refuses denied targets before any platform call.
  - `isSdkTargetImplemented` excludes denied targets, so `find_sdk_function` no longer offers them.
- `VeraIntents.ets`:
  - `runRawIntent` refuses denied payment/messaging/sharing/install intents before dispatch.

### Tests

Host:

```bash
VERA_TYPESCRIPT_PATH=/home/ls/tools/command-line-tools/ohpm/node_modules/typescript/lib/typescript.js \
  node tools/vera-harness/runtime-policy-check.js
```

Covers ALLOW/ASK/DENY classification, the denied intent names, parameter-bound consent keys, stable state digest, payload caps, image policy, Source/Live rates, screen limits and state limits.

Device:

- Generated an app whose button publishes a notification.
- Tap → consent sheet showed `NotificationKit.notificationManager.publish`, its values, and Allow/Not now.
- Allow → effect executed; log:
  `VERA-CONSENT allowed ...` and `VERA-CONSENT remembered [...]`.
- Tap again → no second consent sheet; effect ran directly.
- Generated a flashlight app (`CameraKit.CameraManager.setTorchMode`, ALLOW): tap ran the effect with no consent dialog.
- Generated/saved Camera Snap project (`CameraKit.PhotoOutput.capture`, ASK): tap showed the consent sheet, Allow opened the system camera, and the photo completed.

---

## Step 2 — Effect payload and queue bounds

### Implementation

- `VeraRuntimePolicy.sdkParamProblem`:
  - target ≤ 512 characters
  - at most 64 flattened items (32 name/value pairs)
  - target plus parameters ≤ 32,768 characters
- `VeraUi.queueSdk` traps with `R0030` when a call exceeds those limits.
- `VeraPreview`:
  - at most 32 effects wait in `heldEffects`; overflow answers `error: too many phone actions at once`.
  - one effect in flight at a time (`effectBusy`); the next starts only after the answer/timeout is delivered.
  - `EFFECT_TIMEOUT_MS = 30000`; a slow call answers `error: phone action timed out` without holding the queue forever.
  - `invalidateEffects` resets the busy state and generation guard for a new program.

### Tests

- Host: payload cap assertions in `runtime-policy-check.js`.
- Device: notification consent flow repeated after the queue refactor; consent/allow/remembered behavior unchanged.

---

## Step 3 — Network mediation and rate limits

### Implementation

- `ui.Image` source policy (`imageSourceError`):
  - allows public `https://` hosts and app-sandbox `file://` paths;
  - rejects cleartext, credentials, numeric/local hosts and `..` traversal.
  - blocked images render an explicit "Image blocked: …" box instead of making the request.
- `AVPlayer.play` remote URLs:
  - requires `https://`, a named public host, no credentials and no private/local resolution; uses the same `sourceUrlError`/`publicHostError` checks as `Vera.Source.fetch`.
  - local media remains confined to `filesDir` with no `..`.
- `Vera.Source.fetch`: 20 reads/minute per process.
- `Vera.Live.fetch`: 6 search/model calls/minute after cache misses.
- `Vera.Ask.text` already had 6 calls/minute, 2,000 prompt characters and 300 words.

### Tests

Host: image policy cases, `sourceUrlError` HTTPS/public-host cases, Source and Live rate-limit counters via `runtime-policy-check.js`.

Device: captured `file://com.vera.probe.dyn/.../photos/…jpg` still rendered through the new image policy; no "Image blocked" message.

---

## Step 4 — VM resource traps

### Implementation

- `MAX_ARRAY_LENGTH = 4096`; `make-array` now checks the literal count before taking values, closing the array-literal bypass of the existing `array-push` cap.
- `MAX_CALL_DEPTH = 1000`; recursive Vera calls trap with `R0031` instead of overflowing the JavaScript stack.

### Tests

```bash
VERA_TYPESCRIPT_PATH=/home/ls/tools/command-line-tools/ohpm/node_modules/typescript/lib/typescript.js \
  node tools/vera-harness/runtime-vm-check.js
```

Checks:

- a 4,097-element literal traps `R0022`;
- a self-recursive function traps `R0031`;
- a 4,096-element literal still runs.

Device: normal generated app ran unchanged after the VM changes.

---

## Step 5 — State size and persistence debounce

### Implementation

- `MAX_STATE_CHARS = 262144`.
- `stateSizeProblem` is used by both the state snapshot and `persistState`.
- Non-forced saves are debounced to at most one per 250 ms; `aboutToDisappear` saves with `force=true`.
- A state over the ceiling is not written; the app keeps running and logs `VERA-STATE save skipped`.
- Snapshot delivery to the Generate page is skipped for oversized state.

### Tests

Host: boundary assertions for `stateSizeProblem`.

Device:

1. Opened the saved Camera Snap project and ran it.
2. Captured a photo through the system camera (consent → Allow → shutter → confirm).
3. Force-stopped and restarted the app.
4. Reopened My apps → Camera Snap → Run.
5. The screen still showed the captured photo (`Take another`) instead of `No photo yet`, confirming the state survived restart through the debounced/capped save path.

---

## Step 6 — App-level UI and timer limits

### Implementation

- `MAX_APP_NODES = 3000`; the live tree is counted iteratively after reconciliation; a larger screen stops with “This screen is too large…”.
- `MAX_APP_TIMERS = 8`; extra ticker ids are not started (existing ids still update).
- These complement the card renderer's existing limits (`LIVE_MAX_*`, node/shape/timer/depth budgets).

### Tests

Host: `screenNodeProblem` boundary and timer constant in `runtime-policy-check.js`.
Device: normal generated app and consent flow ran unchanged after the limits.

---

## Final checks

```bash
export DEVECO_SDK_HOME=/home/ls/tools/ohos-sdk-28-full
export OHOS_BASE_SDK_HOME=/home/ls/tools/ohos-sdk-28-full
node /home/ls/.arktsx/ohos/clt/command-line-tools/hvigor/bin/hvigorw.js \
  --no-parallel --no-incremental --no-daemon assembleHap

VERA_TYPESCRIPT_PATH=/home/ls/tools/command-line-tools/ohpm/node_modules/typescript/lib/typescript.js \
  node tools/vera-harness/runtime-policy-check.js
VERA_TYPESCRIPT_PATH=/home/ls/tools/command-line-tools/ohpm/node_modules/typescript/lib/typescript.js \
  node tools/vera-harness/runtime-vm-check.js
```

Result: build successful; both host checks passed; the final HAP was installed in place and the consent/state E2E flows passed.

---

## Remaining work (not part of this pass)

- Replace the intent **denylist** with a curated allowlist/capability tiers; the current policy blocks known payment/messaging/sharing/install names but does not enumerate every safe intent.
- Add a runtime wall-clock watchdog for a single synchronous `execute`/frame. The 1,000-call-depth and 5,000,000-step caps bound recursion and instructions, but a long single call still cannot be interrupted inside the current synchronous VM.
- Resolve `ui.Image` hosts asynchronously and pin the checked address; the current policy is a pure URL/shape check, so DNS rebinding remains a residual risk.
- Add lifetime quotas for camera photos and `AVRecorder` recordings; the VM still has no file-deletion capability.
- Move generated programs to a separate least-privilege process/ability if true OS-level isolation is required. The VM remains a language-level containment boundary, not an OS sandbox.