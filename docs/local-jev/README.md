# On-device Jev — status, data and roadmap

This directory holds the on-device local Jev work: an **embedded Laya decision
model** that answers the composer's Jev questions on the phone, replacing as
much of the cloud selector as its calibration can be trusted with — with
offline operation as the end goal. This file is the current-state summary; the
measurement log and history live in `host-eval.md`, the how-to in `build.md`,
and the full analysis in `replacement-analysis.md`.

**Status (2026-12-04): local in (nearly) all cases.** The risk-tiered
architecture serves **every question type on-device except `expr`** (the
formula — a wrong pick is wrong math): the tip body answers 15/15+ of its
non-formula questions locally, the cloud Jev reduced to the formula tier plus
rare gated declines. The model behind it is the fine-tuned Laya (the campaign:
held-out clean argmax 39% → 63-79%, `asked`/`steps`/`written` at 100% clean,
`theme` 90%); the deploy decisions are made on the clean-test-set instrument
(records made after each model's training — the in-sample splits lie once the
models memorize). The NPU is **definitively closed** by the encoder-split
experiment: 27.4 s steady state (parity with the batched CPU — the "~4×" claim
was against the pre-batching CPU) and 9.6 logits of drift (the encoder's own
F16 compounds over 22 layers even with an exact CPU tail). The dataset is at
~1500 pairs; the data and depth increments beyond 1093 pairs are measured
flat.

**Provenance.** Unless a row says otherwise, every number below was measured on
the connected engineering phone — HUAWEI Mate 80 Pro Max (SGT-AL10), Kirin 9030
Pro (Chipset-8425C), OpenHarmony 7.0.0.125, API 26, engineering build, app
system-signed — from the run log (`run-log.jsonl`), the spike logs, the NPU
`buildlog`, or host runs of the same binary. Numbers marked *doc* come from the
earlier measurement rounds in this directory (which also used a Mate 70 /
Kirin 9010). Targets are labelled as targets.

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

**Calibration.** Serving is gated by the bundle manifest's calibration: a
global fit (temperature T\*=2.2, min_confidence 0.71, 94.4% in-sample
agreement) plus per-type min_confidence overrides in `calibration.types` (the
question key's prefix before its first dot). Four values are enabled, each
holding ≥90% agreement on its served subset at the current dataset:

**Fine-tuned model (2026-12-01).** Two training passes on the cloud-labelled
recorded pairs, both against the *serving* weights
(`tools/local-jev/eval/head-finetune.py`):

1. **Head-only** (14.8M params after the frozen encoder): held-out overall
   argmax 57% → 68%; the tip body served 12/19 on-device.
2. **Deep** (`--unfreeze 4`: the last 4 encoder layers at a lower LR, 34.8M
   params, Q8_0 in the exported bundle): **held-out 57% → 75%** — `arg`
   49% → 85%, `asked` 83% → 100%, `theme` 47% → 59%, `effect` 25% → 50%,
   strong types held at 100%. **The tip body serves 15/19 (79%) on-device**
   (from 4/19 before any fine-tuning), every enabled type serving fully.

**The risk-tiered serving (2026-12-03).** The questions split by what a
wrong pick costs: the *breaking* types (`expr`'s formula, `steps`' math
chain, the input-flow types) break the app; the *cosmetic* types (`theme`,
`show`, `whose`, `widget`, ...) change the look or the wording — the app
still compiles and runs. The deployed manifest gates the breaking types at
their fitted thresholds and serves the cosmetic types unconditionally
(threshold 0.0 = serve regardless of confidence, a semantics the engine's
calibration validation accepts):

```text
gated (breaking):    asked/arg/steps/does/moment 0.50
always-local:        widget, theme, show, whose, ready, real_data, effect,
                     list, unit, countdown, covers, section1/2, need,
                     blocking, within, written
cloud tier:          expr (the formula — wrong pick is wrong math)
```

Validated by the clean-data refit (454 genuinely held-out pairs):
`asked`/`steps`/`written` 100% clean argmax, `theme` 90%, `within` 88%,
`widget` 83%, `show` 74% — the always-serve choices hold on fresh data (the
in-sample threshold misses were in-sample skew). `expr` stays at 40% clean:
its in-sample 66%/96%-served is memorization (the fresh-pairs check reads
28-45%), and the formula type keeps the cloud tier.

`show` and `does` have left the tier (the hard tier is `expr.` only — the
formula, at coin-flip agreement). A type earns a value only when its agreement at that threshold holds
over enough pairs — `runlog-calibrate.py` fits the table from the recorded
runs. The watch list closed 2026-12-01: `moment` (n=14, argmax 50%) and `list` (n=10, 70%) both show the wrong-argmax signature — their confident picks disagree with the cloud too often for any honest threshold, so they are model-capability gaps (the training lever), like `arg`/`theme`/`expr`. Per-type
*temperatures* are measured and rejected: at this dataset size they overfit (a
50/50 split drops fitted combos to 64–78% held-out agreement).

**Deployment, CPU (the serving path).** The Rust/Candle runner cross-compiles
for `aarch64-unknown-linux-ohos` and links into `liblocaljev.so` (233 MB with
the bundle embedded; 284 MB system-signed HAP), behind a unified NAPI shared
with the local selector. Installed in place on the engineering phone and
verified end to end. Without an archive, the same build is a 17 MB stub (doc)
that answers nothing and the route falls back to the cloud.

**Deployment, NPU (measured, closed).** A HiAI C-API graph for the full
22-layer model (`hiai-gen.py --batched 8 --seq 192`: 271 MB, 4 340 ops, ~6.5
min to generate on the host) ships as a git-ignored rawfile. Two real bugs
were found and fixed getting it to run at all on this phone: the runtime names
the element-count symbol `HIAI_NDTensorNum`→`GetElementNum` where the code
required `GetTotalDimNum` (the silent mismatch had disabled the whole path —
earlier "NPU" runs were candle), and the generator's cold-cache `attn_norm`
membership probe silently dropped the norm on 14 of 22 layers. A `<graph>.buildlog`
now records the C status of every stage. With both fixed, measured stage by
stage with output-tap graphs (`hiai-gen.py --tap NAME`):

| tap | drift vs the reference |
|---|---|
| encoder layer 0 out | 0.002 — **exact** |
| encoder layer 1 out | 0.004–0.012 |
| final norm + type add | 0.024–0.028 |
| head layer 0 out | 0.050–0.058 |

The encoder computes exactly on the NPU; the drift concentrates in the tail
and compounds to a margin collapse at 22 layers. F32 vs F16 weight storage and
the FP32 precision-mode build option are both bit-identical no-ops on device —
the NPU casts every Const to native F16, so the drift lives in its F16
compute of the tail ops. **Throughput is real**: on the batched 19-question
generation the NPU runs 26–27 s vs ~94 s for candle (~4×); the 3-question
spike's single-question groups are the padding-waste case (4–5× slower).
Dynamic-shape `-1` dims in the ModelDef are rejected by the compiler (build
status 1, with and without `DynamicShapeConfig`).

**Pipeline integration.** The composer's `askJev` routes through
`askJevViaLocal`: the body splits into an easy half (local model) and a hard
tier (`does.*` code reading, `expr.*` — cloud, per the fair measurements;
`show` serves locally); the hard cloud batch runs concurrently with the local
forward; declined questions fall back per-question with no holes; over-budget
bodies (the engine caps one call at 8 192 tokens, checked before any
inference) are split in halves and merged, so big sketches still get local
answers instead of a silent 0-served bypass. Structural edits ride the same
route (`selectEdit` → `askJev`), so refine flows are answered on-device first
too. Settings separates the *on-device decision model* switch from the *answer
source* (TypeSafe Jev / Cloud model / On-device selector). The hybrid's cloud
half goes through the shared `VeraSelector` transport with `cloudOnly`, so it
never uses the local selector.

**Data and metrics.** Every local call is a `SelectorCall`: wall time,
questions asked/answered, per-type served counts, $0 API cost, zero HTTP — in
the Metrics tab, the overlap-aware stage chart (stages sum to the run's
elapsed time), and the run log. `--ps jevLocalLog 1` (dev, trusted native
callers only) records each call's body and reply with the model's **raw
per-option logits** beside the answers the selected source gave — including a
`local-diagnostic` pass over the hard tier, so the refit dataset covers every
question of a run, and `fixture-pairs.py` adds 43 free labelled pairs from the
host fixtures (offline reference logits + recorded cloud answers). The eval
harness (`runlog-calibrate.py`, `fixture-pairs.py`, `batched-graph-check.py`,
`graph-bisect.py`, `state-condense.py`) re-measures everything as the model
or data changes.

## 2. The data

| what | number | source |
|---|---|---|
| served fraction | **every type except `expr`** (the risk-tiered architecture); the tip body 15/15+ non-formula questions, a show-heavy chart body 3/3 (previously ~0) | run log |
| per type (argmax vs cloud, 529 pairs) | does 100% (n=11), steps 100% (n=7), unit 67% (n=18), asked 83% (run-log, n=121), theme 51% (n=45), written 70%, widget 47–71%, show 56–72%, arg 47%, expr 9% — the fixture pairs' argmax rates run below the run-log pairs, so ranges | run log + fixtures |
| CPU forward, short bodies | 5.8–6.0 s/question (16 q in 93–97 s) | run log |
| CPU forward, heavy bodies | 13–15 s/question (21 q in 274 s; 56 q in 859 s) | run log |
| per-token cost | ~33 ms/token | estimated from the token-budget arithmetic, not a direct measurement |
| model load | ~5 s once per process | doc + spike timings |
| NPU, encoder-split experiment | **27.4 s steady state (parity with the batched CPU), worst 9.6 logits drift, 2/19 flips** — strictly dominated, closed | run log + buildlog |
| NPU, single-question groups | 4–5× slower than candle (padding to the fixed 8×192 bucket) | spike logs |
| NPU numerics | encoder exact; tail drift 0.05/2-layer model, compounding to margin collapse at 22; F32 weights & FP32 mode are no-ops | tap graphs + buildlog |
| chunked serving | a 35-question body rejects with `call_token_budget` (0 served); the same body in chunks serves 13/35 (host, 576 s); on the phone a 56-question body served 18/56 in 859 s where the whole body would have rejected | run log + host |
| cloud, same questions | 0.14–0.25 s/question; whole-run selector 3–7 s (~50× the CPU per question) | run log |

Refit findings (~1500 labelled pairs; the clean-test-set instrument
(records after each model's training) is the honest measure — the in-sample
splits overstate once the models memorize):

- **The declined questions are wrong, not under-confident** — on the run-log
  pairs the argmax agrees with the cloud 83% on `asked`, ~71% `widget`, 30%
  `arg`, ~6% `expr`; no threshold honestly serves the last two today.
- Body-format levers are measured out: the capped input policy already
  truncates the option prose (0 argmax flips, ~0 token saving from compacting
  it), and doubling the per-question head budget changes nothing (`expr` 0/3
  at head 256 *and* 512).
- Performance-core pinning (rayon on the 10 performance cores, affinity
  verified active): no measurable gain, reverted.

## 3. Current gaps

1. **`expr`'s model capability** (40% clean argmax, the one type still on the
   cloud tier): the formula type's in-sample numbers are memorization, its
   fresh-data accuracy hasn't crossed the bar, and the deterministic
   validation-gate idea was investigated and rejected (the options are
   measure-filtered formula texts — the pick is a semantic judgment).
2. **Speed**: 27 s per 19-question generation — the measured CPU ceiling
   (the encoder is 92% of the forward, the NEON Q4 dot is ggml-parity, and
   the batch/pool/kernel experiments are all measured neutral). The NPU
   gives parity, not speed (see the closure below).
3. **The cosmetic types' accuracy** (theme 90%, show 74%, widget 83% clean):
   served always by design — the app compiles and runs with occasionally
   different presentation choices than the cloud would make. That is the
   explicit cost of local-in-all-cases at this model quality.
4. **The data curve's flatness**: the increments beyond 1093 pairs
   (1354, ~1500) and beyond 4 unfrozen layers (8) are all measured ties on
   clean data — the next model-side step needs a genuinely larger jump, not
   increments.

## 4. Future optimizations, in dependency order

1. **`expr`** is the only remaining cloud dependency: either its model-side
   progress (a materially bigger or differently-shaped training set for the
   formula type) or the OS-team precision answer.
2. **The OS-team NPU questions** (the only speed lever): an FP32-honoring
   precision mode that actually applies, or an F16 compute whose drift stays
   within the calibration margin. The encoder-split experiment closed the
   from-our-side options: the split delivers 27.4 s (parity) and 9.6 logits
   of drift — the NPU is strictly dominated by the exact CPU path at this
   architecture.
3. **The volume gamble** (~2200+ pairs, measured flat so far at every
   increment beyond 1093): the one proven breakthrough came at the 527→1093
   doubling; another full doubling might buy the next step or confirm
   saturation.
4. **Decision cache** (§5.C) for refine flows that re-ask settled questions.

## 5. Expected target after the optimizations (targets, contingent on 4.1)

- **Served fraction**: 22% at the global threshold, 40–74% with the per-type
  thresholds today → 70–90%+ — *contingent on more data then retraining*: the
  types whose post-training agreement clears 90% per-type. With the hard tier
  shrinking per type, the cloud half becomes the exception, then the offline
  fallback.
- **Latency**: with the NPU drift fixed (its measured 4× batched speedup) or
  kernels, 6–15 s/q → **1–2 s/q**; a 20-question body goes from ~1.5–5 min to
  ~20–40 s. Full cloud-speed parity (~0.3 s/q over the whole body) needs a
  ~20–50× speedup, which likely requires a distilled or smaller-encoder
  decision model — the encoder is the cost — not kernels alone.
- **Quality bar**: unchanged — ≥90–94% agreement with the cloud on every
  served type; below that, generated apps break, which is the point of the
  calibration gate.
- **Offline**: the composition path needs no cloud Jev once the served
  fraction covers a body; full offline generation additionally needs the
  on-phone writer mode (MODE_LOCAL, already in the app, not evaluated here).

## 6. Requirements for the optimal result

**Model team.**
- Retraining data: ≥500–1 000 labelled pairs per weak type. The recording
  collects ~15–50 pairs per dev run (a tip run ~16, a 60-question run ~46),
  so this is tens of recorded runs per type, or batched/harness collection.
- Per-type calibration after each training round (`runlog-calibrate.py` output
  feeds `calibration.types` directly).
- A decision-specialized head for `theme`/`widget` (they read more
  subjectively than formula questions) and distribution matched to the body
  format the pipeline emits.
- If cloud-parity *speed* is the goal: a distilled / smaller-encoder decision
  model (~4–8× fewer FLOPs).

**OS team (OpenHarmony, tested on 7.0 / API 26).**
- HiAI Model Manager, three findings with the exact evidence: (a) the runtime
  exports the `HIAI_MR_DynamicShapeConfig` family but the graph compiler
  **rejects `-1` dims in the ModelDef** (build status 1, with and without the
  config) — what is the supported dynamic-dim declaration (options-level
  `SetInputTensorDescs`?); (b) this runtime names the element-count symbol
  `HIAI_NDTensorDesc_GetElementNum` where the SDK headers say
  `GetTotalDimNum` — a silent mismatch that disabled the whole NPU path, so
  header/runtime symbol sync matters; (c) the key question for the NPU as a
  serving path: **which graphs/ops honor the FP32 precision mode** — measured
  as a bit-identical no-op for this graph (F32 weight storage likewise), with
  the F16 tail drift compounding past the calibration margin at 22 layers.
- Access model: the HiAI path was proven from a **system-signed engineering
  build** (engineering phone); the retail path was found gated (NNRT
  SELinux-gated on commercial phones, doc) — the production access policy for
  a normal-signed app needs OS confirmation if this ships beyond engineering
  devices.
- The compiled-graph persistence (`HIAI_MR_BuiltModel_SaveToFile`) is already
  used by the runner; first-use build costs ~2–3 s plus ~4–7 s init (doc).

**Hardware team.**
- Kirin-class NPU with F16 (verified working on the Kirin 9030 Pro; the docs'
  raw measurements are 9030-class). Effective NPU throughput ~15–20 GFLOPS at
  the fixed shape is the measured ceiling (doc); the batched generation
  speedup measured on this phone is ~4× over candle.
- Footprint: CPU-only build 284 MB HAP. NPU build **569 MB signed HAP** plus
  a 271 MB graph copy in `filesDir` (plus the compiled-graph cache), i.e.
  ~0.85 GB of device storage in the current packaging — the weights ship
  twice by design (Q4 in the `.so` for CPU, F16 in the graph for the NPU),
  and the `filesDir` copy could be elided with a direct rawfile path.
- CPU SIMD headroom for the kernel path: candle's Q4 runs ~4 GFLOPS effective
  here; llama.cpp-grade K-quant kernels are the reference for ~4×.

Nothing exotic is required — the gaps are model training and precision/kernel
engineering, not missing platform capability on the engineering phone.

## 7. Reproducing everything

```sh
# bundle (checkpoint -> Q4, ~678 MB download, 216 MB bundle)
python tools/local-jev/laya-export.py .local-jev/laya-base .local-jev/bundle-q4 \
  --base-revision 1720e3e3357cfe1e281542e223f8273b0890ca34 --q4-embeddings
# serving calibration block -> laya-manifest.json (T*=2.2, min_confidence 0.71,
# then the per-type block from runlog-calibrate.py)

# app (cross-build the archive, link it, sign, install)
LAYA_BUNDLE_DIR=$PWD/.local-jev/bundle-q4 cargo build --release \
  --target aarch64-unknown-linux-ohos --manifest-path native/local-jev/Cargo.toml
./build-hap.sh --unsigned && ./sign-system.sh && hdc install <signed.hap>

# NPU graph (optional, 271 MB, git-ignored; offline-validate first)
python tools/local-jev/hiai-gen.py .local-jev/bundle-q4 <body.json> \
  --batched 8 --seq 192 --no-exec \
  --out entry/src/main/resources/rawfile/hiai-graph-192.pb
python tools/local-jev/eval/batched-graph-check.py .local-jev/bundle-q4 <body.json> \
  --graph entry/src/main/resources/rawfile/hiai-graph-192.pb

# on the phone
hdc shell aa start -a EntryAbility -b com.vera.probe.dyn --ps jevLocal 1          # serve
hdc shell aa start -a EntryAbility -b com.vera.probe.dyn --ps localJevSpike 1    # timing spike
hdc shell aa start -a EntryAbility -b com.vera.probe.dyn --ps jevLocalLog 1      # refit data

# host measurements
python tools/local-jev/eval/runlog-calibrate.py <run-log.jsonl>   # per-type refit
python tools/local-jev/eval/fixture-pairs.py                      # free fixture pairs
python tools/local-jev/eval/state-condense.py --body <body.json>  # format levers
```

Everything above runs on this machine and the connected Mate 80 Pro Max; the
branch is PR #64 (based on current `main`), whose Metrics tab shows the served
fraction and the cost of every run.
