# Building & deploying the on-device local Jev (Candle-CPU)

**Start with `README.md` in this directory** — the overview of the whole
on-device Jev effort: status, measured data, gaps and the roadmap.

The runner is PR #62's `native/local-jev` (Rust/Candle). It cross-compiles for
`aarch64-unknown-linux-ohos` and is linked into `liblocaljev.so` (CMake target
`localjev`), which the app imports through `VeraLocalNapi.ets` and registers at
startup (`setLocalDecisionModel`). The hybrid route (`askJevViaLocal` in
`VeraCompose.ets`) uses it as the local backend; an empty answer falls back to the
cloud.

## 1. Cross-build the Rust static lib (host)

For **host-side experiments** (`local-laya --bundle ...`), build with
`RUSTFLAGS="-C target-cpu=native"` — candle's quantized kernels gate their SIMD
paths on compile-time `target_feature`s (`avx2` on x86, `neon` on aarch64), and
x86's default baseline is SSE2: without the flag the Q4 dot products run the
scalar fallback, **7.6× slower** (measured: a 6-question body 117 s → 15 s). The
aarch64-ohos cross-build needs nothing — `neon` is default-on for that target.
`LOCAL_JEV_TRACE=1` prints phase timings (tokenize / infer / marker) to stderr.

```bash
export OHOS=$HOME/ohos-sdk/<version>/native; BIN=$OHOS/llvm/bin
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_OHOS_LINKER=$BIN/aarch64-unknown-linux-ohos-clang
export CC_aarch64_unknown_linux_ohos=$BIN/aarch64-unknown-linux-ohos-clang
export CXX_aarch64_unknown_linux_ohos=$BIN/aarch64-unknown-linux-ohos-clang++
export AR_aarch64_unknown_linux_ohos=$BIN/llvm-ar
export CARGO_TARGET_DIR=$HOME/vlj/target-ohos
# optional: embed calibrated weights (else the build has empty consts):
#   export LAYA_BUNDLE_DIR=<bundle dir with the .gguf manifest>
cargo build --locked --release --lib --target aarch64-unknown-linux-ohos \
  --manifest-path native/local-jev/Cargo.toml
# -> $CARGO_TARGET_DIR/aarch64-unknown-linux-ohos/release/liblocal_jev.a
```

## 2. Link it into the app

Set the archive path in `entry/build-profile.json5` (this file is machine-local;
do **not** commit the path):

```json5
"externalNativeOptions": {
  "arguments": "-DVERA_LOCAL_JEV_ARCHIVE=/abs/path/to/liblocal_jev.a", ...
}
```

The committed `CMakeLists.txt` reads `VERA_LOCAL_JEV_ARCHIVE` from `-D` (or the
environment); with nothing set it builds a stub `liblocaljev.so` and the app
falls back to the cloud. A fresh CMake configure is needed after changing the
argument (delete `entry/.cxx/.../CMakeCache.txt`).

## 3. Build (and install)

```bash
./build-hap.sh --unsigned     # then ./sign-system.sh, ./update-phone.sh, etc.
```

## Troubleshooting: phone not appearing in `hdc` (usbipd → WSL)

A single `usbipd attach --wsl --busid <id>` can **race the phone's first USB
enumeration**: it attaches, then immediately drops —
`vhci_hcd: connection closed`, or `usb 1-1: device descriptor read/all, error -62`
(ETIME). Repeated detach/attach, `modprobe -r/-a vhci_hcd`, and re-plugging do not
reliably clear it. The reliable fix is **`--auto-attach`**, which retries through
the transient until a clean enumeration succeeds:

```
usbipd attach --wsl --busid <id> --auto-attach
```

It stays in the foreground (keep it running); once attached, `lsusb` shows
`12d1:1101 HDC Device` and `hdc list targets` shows the serial.

## 4. The NPU serving graph (machine-local, never committed)

The HiAI graph is generated on the host from the bundle (~6 min, needs `numpy`
and `tokenizers`), placed in `rawfile` and picked up by `VeraLocalNapi`'s
`NPU_BUCKETS` (batch 8, seq 192: the engine serves a group from the NPU when
its rows and padded length fit the bucket, and from candle otherwise):

```sh
python tools/local-jev/hiai-gen.py .local-jev/bundle-q4 <any recorded body.json> \
  --batched 8 --seq 192 --no-exec --out entry/src/main/resources/rawfile/hiai-graph-192.pb
```

The graph is 271 MB: with it in `rawfile` the signed HAP is **569 MB**, plus a
271 MB copy in `filesDir` at registration (the engine reads the graph from a
file path). It is git-ignored
(`entry/src/main/resources/rawfile/hiai-graph-*.pb`) — regenerate it per
machine like the bundle itself, and validate it offline first
(`tools/local-jev/eval/batched-graph-check.py`, which compares the graph
against the reference forward). The first NPU use in a process pays the graph
build (~2-3 s) and init (~4-7 s); a failed compile or forward falls back to
candle, and a `<graph>.buildlog` beside the graph records the C status of
every stage, so which path ran is written down, not inferred.

**Serving status (2026-12-17 evening): OPEN — the F32 graph, verified
with a buildlog-proven fresh compile.** The engine restores `hiai-graph-192.compiled` BY
NAME on every cold start; the 12-04 experiment silently executed a stale
compiled model, not the graph it thought it was testing (the same trap
class as the stale-graph re-landing that faked the 27 s CPU baseline).
The user's inference tested: the stale cache that produced the
morning's 19/19 was the F32 graph's compiled form. Deployed with the
buildlog proof (`plain build ok (262399684 bytes)`): **13.0 s warm,
the answers 19/19 exact — the confidences matching the CPU's**. The
F16 drifts (buildlog-proven fresh); the runtime honors F32 — the old
"casts to F16" was a stale-cache tautology. The memory: the F32 at B=8
holds 3.26 GB; the B=1 + release design (the engine's group cap + the
NpuForward Drop teardown) gives 0.73-0.78 GB steady with a 1.86 GB
call transient at 16.9-17.8 s per call. A fresh compile is proven ONLY
by the buildlog's `plain build ok` line — `rm -f` succeeding is not
evidence.

## Build history (the 11-23/24 bring-up log — read as history)

The current serving state is in `README.md` (the risk-tiered architecture,
the fine-tuned bundle); what follows is the dated bring-up record.

- **Candle cross-compiles for aarch64-ohos** — `liblocal_jev.a`.
- **The NAPI integrates** — `liblocaljev.so` links and the HAP builds with **0 diagnostics**.
- **Empty-bundle build is safe**: `local_jev_predict` returns empty answers, which
  the hybrid route treats as "ask the cloud".
- **The public Laya bundle now serves real local decisions** (2026-11-24): a
  calibration fitted from the recorded device run (T\*=2.2, min_confidence 0.71 —
  `tools/local-jev/eval/laya-calibrate.py`) sits in the bundle's
  `laya-manifest.json`, and `local_jev_predict` runs the batched scorer through it
  instead of the unconditional `laya_not_human_calibrated` gate. Low-confidence
  questions are simply absent from the answers and the app asks the cloud for
  exactly those (`unansweredJevBody` in VeraLocalDecision.ets); `expr`
  questions never reach the local model (cloud-tier prefix; `show` has served
  locally since 2026-11-30 through its per-type threshold). A real
  generation on the phone logged `VERA-JEVLOCAL local answered 8/16` and produced
  a correct, compiled, rendered app.
- **Serving cost**: the 16-question easy half of that body took **~84 s → ~80 s** on the
  Kirin CPU (~5 s/question; ~1.5 s only on the short fixture bodies) — one-time model
  load ~5 s included. This makes a hybrid generation ~85 s vs ~11 s all-cloud. Tuning
  was measured, not guessed: the matmuls are already rayon-parallel (~5.3 of 8 cores
  busy during inference — candle uses `Parallelism::Rayon(num_cpus)`); raising the
  question batch 4→8 gained ~5%; halving `max_len` 1024→512 gained only ~3% with
  identical answers, so the cost is **not** attention/length-bound and truncating state
  is not worth it (config kept at 1024). The structural levers, one now measured:
  - **Shared state encoding (prefix KV) — implemented, trained, and CLOSED
    (the 2026-11-25 rejection, re-tested 2026-12-11).** The state is encoded
    once per body and each question attends to the cached per-layer K/V
    (`prefix_state` in the bundle config, default off; the parity harness is
    `tools/local-jev/eval/prefix-parity.py`). The 2026-11-25 measurement:
    1.52–1.63× host speedup but 27.7% argmax changes, a prefix-specific
    calibration refit capping at ~85–87% cloud-agreement. The 2026-12-11
    campaign trained a model ON the layout (`head-finetune.py
    --prefix-state`, 1204 pairs) and measured it in isolation on the phone
    (the same weights, only the flag): **−23% (39.9 → 30.6 s)** — the
    speedup is real but smaller than the old claim. **The quality closed it
    for good**: theme agreement 38% vs the exact path's 90% — the state's
    bidirectional interaction with the question is signal the layout cannot
    relearn at this scale. Not shippable; the flag stays in the engine and
    the splice/serve/refit tooling is `tools/local-jev/eval/{gguf-splice,
    prefix-serving-check,prefix-refit}.py`.
  - **Better Q4 kernels — measured and closed (2026-12-11).** The 4-block
    ILP fused dequant-dot is bit-exact and committed, but the honest A/B (a
    real 19-question forward) measured **neutral within noise** (2-block
    57.2–65.8 s vs 4-block 58.7–59.0 s host). candle's effective ~4 GFLOPS
    on the phone is memory-bound, not kernel-bound; a llama.cpp-grade
    rewrite would need Q4_K's per-group scales to batch the float
    conversion. The remaining kernel-side project is cache blocking in the
    matmul orchestration — different work.
  - **The NPU** (§7.11) or **decision caching** (§5.C of the analysis).
  - A smaller model is **not** a speed lever: openJev-151M shares Laya's encoder
    (§7.6's corrected math) — same FLOPs; it is a bundle-size and
    calibration-quality option.
- **Size**: with the bundle embedded, a **284 MB HAP / 233 MB `liblocaljev.so`**
  (0.71-threshold Q4 bundle). The empty-bundle build (17 MB `.so`) is for daily
  use without local serving.

## On-device validation (2026-11-24, Kirin 9010, engineering Mate 70)

Deployed with embedded Laya Q4 weights and run via
`hdc shell aa start -a EntryAbility -b com.vera.probe.dyn --ps localJevSpike 1`:

- The NAPI loads (`abi=1`). Candle **runs the model on the device CPU**: a
  `diagnosticScores` call (cold — model load + a 3-question forward pass) took
  **5261 ms** and returned real diagnostic output (model name, per-question
  truncation) with no NaN or crash.
- `predict` returned the uncalibrated gate (`{"answers":{}}`) in ~1 ms without
  re-running inference (this was the pre-calibration morning run; the calibrated
  build serves — see the status above).
- This was a **284 MB HAP / 223 MB `liblocaljev.so`** (weights embedded; the current
  calibrated build links 233 MB). For daily use the empty-bundle build (17 MB `.so`)
  does not serve local decisions — it has no embedded weights, so predict reports
  `model_unavailable` and the route answers from the cloud — at a fraction of the
  size; embed weights to serve locally or run on-device inference tests.

So the on-device path is proven end to end (NAPI → Candle → Kirin CPU) **and now
serves real decisions in real generations** (see the status above). What remains is the
at-scale per-type calibration refit (§5.A of `replacement-analysis.md`) and speed:
per-question warm latency on real bodies is ~5 s (the 5261 ms cold figure above
includes the one-time model load).