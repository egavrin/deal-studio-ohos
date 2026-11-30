# On-device Jev — status, data and roadmap

This directory holds the on-device local Jev work: an **embedded Laya decision
model** that answers the composer's Jev questions on the phone, replacing as
much of the cloud selector as its calibration can be trusted with — with
offline operation as the end goal. This file is the summary; the detail lives
beside it:

- `build.md` — how the bundle, the Rust runner, the app build and the NPU graph
  are produced and deployed; the measured build/serving facts.
- `host-eval.md` — the host evaluation and every measurement taken since
  (agreement by type, the refit passes, the body-format and head-budget
  experiments, the chunked-serving numbers, the NPU measurement).
- `cpu-vs-cloud.md`, `cpu-vs-npu-vs-cloud.md` — the fair comparisons that set
  the routing and the NPU verdict.
- `replacement-analysis.md` — the full analysis (§7.11 the NPU plan, §5.A the
  at-scale calibration refit).

**Status (2026-11-30):** the hybrid route serves real decisions in real
generations on the phone (CPU and NPU paths both live), the metrics and a
self-collecting refit dataset exist, and the remaining limits are measured, not
guessed: the model is wrong (not under-confident) on the types it declines, and
~15 s/question on heavy bodies is the binding constraint. The cloud Jev
dependency is still load-bearing for quality; removing it is a training-plus-
speed program, both now instrumented end to end.

**Provenance.** Unless a row says otherwise, every number below was measured on
the connected engineering phone — HUAWEI Mate 80 Pro Max (SGT-AL10), Kirin 9030
Pro (Chipset-8425C), OpenHarmony 7.0.0.125, API 26, engineering build, app
system-signed — from the run log (`run-log.jsonl`), the spike logs, or host
runs of the same binary. Numbers marked *doc* come from the earlier measurement
rounds in this directory (which also used a Mate 70 / Kirin 9010). Targets are
labelled as targets.

---

## 1. What has been achieved

**Model.** [Laya Multilingual](https://huggingface.co/convaiinnovations/laya-multilingual)
@ `1720e3e3` — mmBERT-base (ModernBertForMaskedLM, 22 layers, hidden 768, 12
heads, vocab 256 000), fine-tuned with RLCD for the Jev decision task
(one `choice`/`noul` question per screen decision, options as criteria);
Apache-2.0 per this repo's pinned-checkpoint reference. Selected over openJev
because openJev shares Laya's encoder: **FLOPs parity, so a smaller model is a
bundle-size option, not a speed option** (`replacement-analysis.md` §7.6).
Quantized to a 216 MB bundle — Candle Q4_0 token embeddings and encoder
projections, F16 decision matrices, other tensors F32 — by `laya-export.py`,
with the manifest hashing every asset.

**Calibration.** An agreement calibration fitted from a recorded device run —
global temperature T\*=2.2, min_confidence 0.71 — gates serving through the
bundle manifest: questions the calibration is not confident about are simply
absent from the reply, and the cloud answers exactly those. In-sample (doc):
18/109 choice questions served at 94.4% agreement with the cloud. The per-type
extension is live: the manifest's `calibration.types` carries per-type
min_confidence overrides (the key prefix before the first dot), with three
values enabled — **`asked: 0.62`** (13/14, n=60), **`widget: 0.50`** (10/11,
n=24), **`show: 0.50`** (9/10, n=18) and **`steps: 0.50`** (5/5 fixture +
2/2 run-log) — and `show` has **left the
cloud tier** (87% argmax agreement over 15 recorded pairs; the hard tier is now
`does.` + `expr.` only). The tip-calculator body serves 6/16 → **14/19 (74%)**
across the three unlocks, every newly served answer checked against the
cloud's answer for the same question. A type earns a value only when its
agreement at that threshold holds over enough pairs (`runlog-calibrate.py`
emits the table; `moment` 4/4 (n=4) waits for n).

**Deployment, CPU.** The Rust/Candle runner cross-compiles for
`aarch64-unknown-linux-ohos` and links into `liblocaljev.so` (233 MB with the
bundle embedded; 284 MB system-signed HAP), behind a unified NAPI shared with
the local selector. Installed in place on the engineering phone and verified
end to end (spike + real generations, `installTime` unchanged). Without an
archive, the same build is a 17 MB stub (doc) that answers nothing and the
route falls back to the cloud.

**Deployment, NPU.** A HiAI C-API graph for the full 22-layer model
(`hiai-gen.py --batched 8 --seq 192`: 271 MB, 4 340 ops, ~6.5 min to generate on
the host) ships as a git-ignored rawfile; the app registers it at startup and
the engine compiles it lazily on first use. **Correction (2026-11-30):** the
NPU path had never actually run on this phone until the
`HIAI_NDTensorDesc_GetTotalDimNum` symbol fix — this runtime names it
`HIAI_NDTensorDesc_GetElementNum`, and the silent `?` on the symbol load killed
`NpuForward::try_new` before the first build was attempted, so every earlier
"NPU" run on this device was candle CPU (the earlier logit-shift "verification"
was host-vs-device candle build drift, not F16 numerics). With the symbol fixed
the graph genuinely builds, initialises and runs — a `<graph>.buildlog` beside
the graph now records the C status codes of every stage so this class of silent
failure is visible. Two measured facts about the now-live path: at one fixed
B=8 S=192 bucket it is ~3–5x *slower* than candle for the spike's small groups
(every group pads to 1 536 rows), and its logits on the spike body collapsed
the decision margin — **root-caused and fixed the same day**: the generator's
`attn_norm` membership probe on the lazy gguf dict silently dropped the norm
on every local layer when the cache was cold (see `host-eval.md`); with the
probe fixed, the 2-layer graph matches the reference forward at
`max|delta| 0.015` (was 39.7). The 22-layer serving graph regenerates with the
same fix.

**Pipeline integration.** The composer's `askJev` routes through
`askJevViaLocal`: the body splits into an easy half (local model) and a hard
tier (`does.*` code reading, `expr.*` — cloud, per the fair measurements;
`show` left the tier on 2026-11-30 and serves through its per-type
threshold); the hard cloud batch runs concurrently with the local forward;
declined questions fall back per-question with no holes; over-budget bodies
(the engine caps one call at 8 192 tokens, checked before any inference) are
split in halves and merged, so big sketches still get local answers instead of
a silent 0-served bypass. Structural edits ride the same route
(`selectEdit` → `askJev`), so refine flows are answered on-device first too. Settings separates the *on-device decision model*
switch from the *answer source* (TypeSafe Jev / Cloud model / On-device
selector). The hybrid's cloud half goes through the shared `VeraSelector`
transport with `cloudOnly`, so it never uses the local selector.

**Data and metrics.** Every local call is a `SelectorCall`: wall time, questions
asked/answered, per-type served counts, $0 API cost, zero HTTP — in the Metrics
tab, the overlap-aware stage chart (stages sum to the run's elapsed time), and
the run log. `--ps jevLocalLog 1` (dev, trusted native callers only) records
each call's body and reply with the model's **raw per-option logits** beside
the answers the selected source gave — including a `local-diagnostic` pass over
the hard tier, so the refit dataset covers every question of a run. The eval
harness (`runlog-calibrate.py`, `state-condense.py`, the host fixtures)
re-measures everything as the model or data changes.

## 2. The data

| what | number | source |
|---|---|---|
| served fraction, easy half | at the global threshold **22%** (3 runs, 111 q); with the four per-type thresholds the tip body reaches **14/19 (74%)** at best (per-run 4–14 of ~19: the sketch's confidences vary per generation) | run log |
| per type (argmax vs cloud, 248 pairs) | does 100% (n=4), unit 100% (n=4), steps 100% (n=7), asked 83% (n=64), theme 67% (n=24), widget 58–74%, show 71–72%, arg 30%, expr 8% | run log + fixtures |
| CPU forward, short bodies | 5.8–6.0 s/question (16 q in 93–97 s) | run log |
| CPU forward, heavy bodies | 13–15 s/question (21 q in 274 s; 56 q in 859 s) | run log |
| per-token cost | ~33 ms/token | estimated from the token-budget arithmetic, not a direct measurement |
| model load | ~5 s once per process | doc + spike timings |
| NPU raw forward | ~4× CPU; ~15–20 GFLOPS effective at the fixed shape | doc (Kirin 9030-class device) |
| NPU (after the symbol fix; one fixed B=8 S=192 bucket) | builds and runs; ~3–5x candle on small groups (padding to 1 536 rows) and the spike body's logits collapse the margin (declined by the calibration); the pre-fix "97.0 s vs 94.1 s wash" measurement was candle-vs-candle | run log + buildlog, this phone |
| chunked serving | a 35-question body rejects with `call_token_budget` (0 served); the same body in chunks serves 13/35 (host, 576 s); on the phone a 56-question body served 18/56 in 859 s where the whole body would have rejected | run log + host |
| cloud, same questions | 0.14–0.25 s/question; whole-run selector 3–7 s | run log |

Refit findings (248 labelled pairs — 205 from recorded runs, 43 free fixture
pairs — in-sample, growing ~15–50 pairs per recorded run):

- **The declined questions are wrong, not under-confident** — the model's
  argmax matches the cloud 71% on `asked` (n=21), 55% `widget` (n=11), 25%
  `arg` (n=12), 0% `expr` (n=3), 100% `show` (n=3, the first hard-type signal).
  No threshold serves more of these honestly today.
- Body-format levers are measured out: the capped input policy had already
  truncated the option prose (0 argmax flips, ~0 token saving from compacting
  it), and doubling the per-question head budget changes nothing (`expr` 0/3 at
  head 256 *and* 512).

## 3. Current gaps

1. **Model capability** on `asked`/`widget`/`arg`/`effect`/`theme` (and `expr`
   outright): the argmax is wrong, so the cloud half carries quality. This is
   the gap that matters for "as much on-device as possible".
2. **Speed**: 6–15 s/question CPU; the NPU is a wash at one fixed shape; a
   56-question body costs ~14 min locally vs ~6 s of cloud.
3. **Calibration is in-sample** (the global fit at n≈109; the enabled
   per-type values at n=15–60) and per-type temperatures are measured to
   overfit at this size (a 50/50 split drops fitted combos to 64–78%
   held-out agreement);
   the per-type values must be re-fitted as the recorded set grows, and each
   enabled threshold is provisional until it holds out-of-sample.
4. The NPU graph is fixed-shape; bucket bands would need one 271 MB graph per
   shape, and the graph duplicates the weights the `.so` already embeds (Q4 for
   CPU, F16 for the NPU), with a further copy in `filesDir` at registration.

## 4. Future optimizations, in dependency order

1. **Train on the recorded pairs** (RLCD continuation / SFT of Laya on the
   labelled easy *and* hard questions the app now records). The only lever that
   fixes the weak types; everything else is instrumentation around it.
2. **More per-type thresholds** as the recorded set grows (`moment` and
   `widget` already sit at 4/4 on small n) — and the hard-tier split revisited
   per type (`show` is the candidate to watch).
3. **Speed**: dynamic-shape support in the HiAI graph (or cached per-shape
   recompiles) to kill the padding waste, and/or a llama.cpp-grade Q4 kernel
   rewrite of candle's matmuls (~4× headroom on the numbers above).
4. **Decision cache** (§5.C) for refine flows that re-ask settled questions.

## 5. Expected target after the optimizations (targets, contingent on 4.1)

- **Served fraction**: 22% at the global threshold, ~40–74% with the
  per-type thresholds today → 70–90%+ — *contingent on more data then
  retraining*: the types
  whose post-training agreement clears 90% per-type. With the hard tier
  shrinking per type, the cloud half becomes the exception, then the offline
  fallback.
- **Latency**: with kernels or dynamic-shape NPU (4–10× forward, doc-derived),
  6–15 s/q → **1–2 s/q**; a 20-question body goes from ~1.5–5 min to ~20–40 s.
  Full cloud-speed parity (~0.3 s/q over the whole body) needs a ~20–50×
  speedup, which likely requires a distilled or smaller-encoder decision model
  — the encoder is the cost — not kernels alone.
- **Quality bar**: unchanged — ≥90–94% agreement with the cloud on every served
  type; below that, generated apps break, which is the point of the calibration
  gate.
- **Offline**: the composition path needs no cloud Jev once the served fraction
  covers a body; full offline generation additionally needs the on-phone writer
  mode (MODE_LOCAL, already in the app, not evaluated here).

## 6. Requirements for the optimal result

**Model team.**
- Retraining data: ≥500–1 000 labelled pairs per weak type. The recording
  collects ~15–50 pairs per dev run (a tip run ~16, a 60-question run ~46), so
  this is tens of recorded runs per type, or batched/harness collection.
- Per-type calibration after each training round (`runlog-calibrate.py` output
  feeds `calibration.types` directly).
- A decision-specialized head for `theme`/`widget` (they read more subjectively
  than formula questions) and distribution matched to the body format the
  pipeline emits.
- If cloud-parity *speed* is the goal: a distilled / smaller-encoder decision
  model (~4–8× fewer FLOPs).

**OS team (OpenHarmony, tested on 7.0 / API 26).**
- HiAI Model Manager: the runtime exports the full `HIAI_MR_DynamicShapeConfig`
  family (verified in the pulled `libhiai.so`'s symbols) — but the graph
  compiler **rejects `-1` dims in the ModelDef** (build status 1, measured with
  and without the config attached), and this runtime names the element-count
  symbol `HIAI_NDTensorDesc_GetElementNum` where the SDK headers say
  `GetTotalDimNum` (the silent mismatch disabled the whole path). The questions
  for the OS team: the supported way to declare dynamic input dims (the
  options-level `SetInputTensorDescs`?), and keeping the header/runtime symbol
  surface in sync.
- Access model: the HiAI path was proven from a **system-signed engineering
  build** (engineering phone). The earlier probes found the *retail* path
  gated (NNRT SELinux-gated on commercial phones, doc); the production access
  policy for a normal-signed app needs OS confirmation if this ships beyond
  engineering devices.
- The compiled-graph persistence (`HIAI_MR_BuiltModel_SaveToFile`) is already
  used by the runner; first-use build costs ~2–3 s plus ~4–7 s init (doc).

**Hardware team.**
- Kirin-class NPU with F16 (verified working on the Kirin 9030 Pro; the docs'
  raw measurements are 9030-class). Effective NPU throughput ~15–20 GFLOPS at
  the fixed shape is the measured ceiling (doc).
- Footprint: CPU-only build 284 MB HAP. NPU build **569 MB signed HAP** plus a
  271 MB graph copy in `filesDir` (plus the compiled-graph cache), i.e.
  ~0.85 GB of device storage in the current packaging — the weights ship twice
  by design (Q4 in the `.so` for CPU, F16 in the graph for the NPU), and the
  `filesDir` copy could be elided with a direct rawfile path.
- CPU SIMD headroom for the kernel path: candle's Q4 runs ~4 GFLOPS effective
  here; llama.cpp-grade K-quant kernels are the reference for ~4×.

Nothing exotic is required — the gaps are model training and shape/kernel
engineering, not missing platform capability on the engineering phone.

## 7. Reproducing everything

```sh
# bundle (checkpoint -> Q4, ~678 MB download, 216 MB bundle)
python tools/local-jev/laya-export.py .local-jev/laya-base .local-jev/bundle-q4 \
  --base-revision 1720e3e3357cfe1e281542e223f8273b0890ca34 --q4-embeddings
# serving calibration block -> laya-manifest.json (T*=2.2, min_confidence 0.71)

# app (cross-build the archive, link it, sign, install)
LAYA_BUNDLE_DIR=$PWD/.local-jev/bundle-q4 cargo build --release \
  --target aarch64-unknown-linux-ohos --manifest-path native/local-jev/Cargo.toml
./build-hap.sh --unsigned && ./sign-system.sh && hdc install <signed.hap>

# NPU graph (optional, 271 MB, git-ignored)
python tools/local-jev/hiai-gen.py .local-jev/bundle-q4 <body.json> \
  --batched 8 --seq 192 --no-exec \
  --out entry/src/main/resources/rawfile/hiai-graph-192.pb

# on the phone
hdc shell aa start -a EntryAbility -b com.vera.probe.dyn --ps jevLocal 1          # serve
hdc shell aa start -a EntryAbility -b com.vera.probe.dyn --ps localJevSpike 1    # timing spike
hdc shell aa start -a EntryAbility -b com.vera.probe.dyn --ps jevLocalLog 1      # refit data

# host measurements
python tools/local-jev/eval/runlog-calibrate.py <run-log.jsonl>   # per-type refit
python tools/local-jev/eval/state-condense.py --body <body.json>  # format levers
```

Everything above runs on this machine and the connected Mate 80 Pro Max; the
branch is PR #64 (based on current `main`), whose Metrics tab shows the served
fraction and the cost of every run.
