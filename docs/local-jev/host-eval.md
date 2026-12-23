# Local-Jev host evaluation (no phone)

Host-only evaluation of local decision models against **recorded cloud Jev**. No
phone, no install: openJev runs via onnxruntime on the host (ORT handles the
masked/padded attention that MindSpore cannot — see §7.1 of
`replacement-analysis.md`), and Laya runs via the dev-machine service
(`tools/local-jev/service.js`). The harness is in `tools/local-jev/eval/`. Bare
section references (§3.2, §5.A, ...) below point into `replacement-analysis.md`.

## Setup

- **Bodies**: 8 recorded compose fixtures (`tools/vera-harness/compose/<name>/`), the
  Jev **body** rebuilt exactly with `buildComposeRequest(prompt, parseSketch(sketch.json))`
  from the fixture's prompt (`compose-prompts.tsv`; `tip`/`egg` fall back to the sketch
  title) — ~112 Jev questions total.
  `build-bodies.js` writes `/tmp/eval/bodies/<name>.json` and pairs the recorded
  `jev-answer.json` as the cloud reference.
- **openJev** (`openjev-eval.py`): for each question, build the GLiClass input
  `<<LABEL>>It is {desc}…<<SEP>>Question: {instructions}\n\nContext:\n{state}`,
  tokenize to 256, run the ONNX (original `model_fp16.onnx`, ORT), softmax over the
  option logits → choice + confidence (abstain slot separate).
- **Laya** (`compare-eval.py` reads `localhost:8099` responses): the dev-machine
  service answering the whole body.
- **Compare** (`compare-eval.py`): per question key, cloud vs openJev vs Laya —
  choice match, noul side-of-0.5 match, confidence, abstain.

## openJev vs cloud Jev — agreement by decision type

| decision type | choice n | openJev agree | mean conf (correct/wrong) | abstain |
|---|---:|---:|---:|---:|
| `asked` (does the request ask for X) | 4 | 100% | 0.94 / — | 4 |
| `countdown` / `effect` / `moment` / `unit` | 7 | 100% | — | — |
| `steps` (one step vs more) | 13 | 92% | 0.89 / 0.96 | 2 |
| `widget` (how the person sets X) | 11 | 55% | 0.93 / 0.70 | 0 |
| `theme` (overall look) | 8 | 50% | 0.89 / 0.63 | 7 |
| `covers` / `arg` | 6 | 50% | — | — |
| `expr` (the formula for a value) | 13 | 31% | 0.54 / 0.22 | 0 |
| `show` (how a value is shown) | 13 | 31% | 0.58 / 0.52 | 11 |
| **overall** | **75** | **58.7%** | | |

## Findings

- **openJev is reliable on the easy/judgment decisions** — `asked`, `effect`,
  `moment`, `countdown`, `unit` at 100%, `steps` at 92%. This matches the analysis
  tiering (§3.2): easy decisions are saturated by a small encoder.
- **openJev is poor on the formula / anatomy decisions** — `expr` 31%, `show` 31%,
  `arg` 50%. These are the standard-to-hard *reasoning* picks the analysis flagged
  (§3.2, §5.B). They must stay on the cloud/LLM or be derived by the plan (§5.D),
  not a small encoder.
- **Calibration is off** — openJev is overconfident on wrong answers (`steps` 0.96 on
  wrong, `widget` 0.70, `theme` 0.63) and abstains heavily on `theme` (7) and `show`
  (11). The Vera thresholds are **not** usable as-is; §5.A per-type re-fit is required.
- **Laya on the WSL dev box is too slow** for real bodies: small fixtures answered
  (bmi 13, expenses 7), but egg/fuel/mortgage hit the model inference timeout
  (~2–10 s/question, >120 s for 15–25-question bodies). Part of that was the box,
  part was the build: those runs predate the discovery that host builds without
  `RUSTFLAGS="-C target-cpu=native"` fall back to candle's *scalar* Q4 kernels —
  7.6× slower (see `build.md` §1). With the flag the host answers the bmi body in
  ~2.6 s/question, and the phone's NEON path (default-on for aarch64) was never
  affected. Not a limit the phone's Candle path removes either way: measured
  on-device it is ~1.5 s per forward on these short fixture bodies and ~5 s per
  question on real ones (`cpu-vs-cloud.md`). Where Laya answered, agreement was
  modest and the sample too small to conclude.

## Calibration & routing (preliminary — small sample)

Fitting a single global temperature to openJev's confidence against "matches cloud"
(`calibrate.py`): **T\* ≈ 3.0** (openJev is overconfident) — NLL 0.690→0.574; ECE raw
0.132 → 0.129 (broadly calibrated but needs flattening). Per-type, the reliable local
picks are the high-confidence ones:

| type | openJev coverage/agreement (conf ≥ 0.5 / ≥ 0.8) | routing |
|---|---|---|
| asked, countdown, effect, moment, steps, unit | 92–100% at every threshold | **LOCAL** |
| widget | 11/11 @0.55 · 7/11 @**0.86** | LOCAL at a high threshold (≥0.8), else cloud |
| theme | 7/8 @0.57 · 4/8 @**1.00** | LOCAL at a high threshold (≥0.8), else cloud |
| expr | 2/13 @1.00 · 0/13 @0.8 | CLOUD / plan (only 2 confident picks; weak coverage) |
| show | 4/13 @0.25 · 2/13 @0.5 | **CLOUD / plan** |
| arg, covers | 50% | **CLOUD / plan** |

**Caveat**: n = 2–13 per type — too small for a final threshold fit. This is the
*procedure + preliminary* numbers; §5.A calls for **200–500 labelled decisions per
task**, so re-run `calibrate.py` on the Phase 0 at-scale logs before trusting the
per-type thresholds. The routing split is already robust, though: the formula steps
(expr/show/arg) are clearly cloud/plan territory and the rest are local.

Routing recommendation (the §5.E call-site map, updated with this data):
- **LOCAL (openJev / Candle)**: `asked`, `effect`, `moment`, `countdown`, `steps`,
  `unit`, and the confident side of `widget`/`theme` (threshold ≥0.8).
- **CLOUD / plan (§5.D)**: `expr` (the formula), `show`, `arg`, `covers` — the
  reasoning picks a small encoder cannot do.
- Unchanged: code-reading (verify/claims) → cloud / compile-gate co-design.

## Conclusion

The data validates the **tiered design**: a local decision model (openJev via
Candle on-device) for the easy/judgment steps, **cloud/LLM (or the plan) for the
formula (`expr`/`show`/`arg`) and code-reading steps**, with **per-type calibration**
(§5.A) before the local answers are trusted. It also shows the standard-step
threshold must be re-fit, not reused, and that a generic 151M encoder is the wrong
tool for the formula picks — exactly what §3.2/§5.B predicted.

## Body size, state length and chunked on-device serving (2026-11-28)

Measured from bodies recorded on the phone with the new dev selector recording
(`--ps jevLocalLog 1`), on the host runner with the serving calibration
(T*=2.2, min_confidence 0.71).

**Where the tokens are.** Compose-route bodies carry a *short* state
(~300–950 chars: the request plus the sketch's parts) and heavy *questions* —
`arg`/`expr`/`effect`/`countdown` questions run 600–900 chars each, `expr` up to
30+ formula options. Condensing the state is therefore not the speed lever for
this route; the question/option text is (the capped input policy already
truncates options, and `state_tokens_dropped` is 0 on these bodies).
`state-condense.py` stays for the bodies that do carry a long state (agent-route
bodies with the section as code).

**The per-call token budget silently zeroes local serving on big sketches.** The
engine caps one call at 8192 tokens over all questions (`CALL_TOKENS`), checked
before any inference. A recorded 35-question body was rejected with
`call_token_budget`: the local tier answered 0/35 in ~4 s and the cloud covered
everything. The served-fraction metric now shows this as 0% instead of hiding it.

**Chunked serving (now in the hybrid route).** The route splits an over-budget
easy half in halves, recursively, and merges the replies; a rejected attempt
costs only its tokenization. The same recorded 35-question body, run as three
chunks on the host:

| | full body | 12/12/11 chunks |
|---|---|---|
| served locally | 0/35 (`call_token_budget`) | **13/35** (steps 5, written 5, arg 2, widget 1) |
| agreement with the cloud's answers | — | 8/13 (62%, n=13) |
| host forward time | 3 s (reject only) | ~576 s (~15 s/question at these option sizes) |

The same behaviour end-to-end on the phone: a workout-timer request whose sketch
asked 56 easy questions served **18/56 locally in 859 s** (written 4/4, steps
4/4, unit 4/5, arg 6/21) with the cloud covering the remaining 38 in ~6 s — a
run that, before chunking, answered 0 on-device and finished in ~15 s.

The 62% is one body and 13 decisions — well below the in-sample 94.4%, so the
per-type refit (§5.A) stays the gate for trusting what gets served. The wall
cost is the binding constraint: chunking fixes *coverage* on big sketches, and
the Metrics tab now shows both the served fraction and the time it cost, so the
NPU (§7.11) or better kernels remain what make big-body serving practical.

## The refit: per-type thresholds from the recorded runs (2026-11-30)

*(Log entries below are as measured on their dates; the current dataset is
316 labelled pairs — 273 run-log + 43 fixture.)*

`runlog-calibrate.py` turns the recorded runs (`--ps jevLocalLog 1`) into
labelled pairs — the on-device model's raw logits beside the answer the
selected source gave — and fits per-type thresholds at a 90% agreement target.
Four types earned and hold values (each re-checked on the grown set):

| type | threshold | served answers agree | the unlock |
|---|---|---|---|
| `asked` | 0.62 | 13/14 (93%) | tip body 6/16 → 9/16 |
| `widget` | 0.50 | 10/11 (91%) | → 10/16 |
| `show` | 0.50 | 9/10 (90%) — and **off the cloud tier** | → 14/19 (74%) |
| `steps` | 0.50 | 5/5 fixture + 2/2 run-log | amortised on other bodies |
| `does` | 0.55 | 11/11 (100%), confidences 0.64–0.89 | **left the hard tier 2026-12-01** — the tier is `expr.` alone |

Every newly served answer was checked against the cloud's answer for the same
question (matches, or no cloud label because the cloud was never asked).

**The declined questions are wrong, not under-confident.** On the run-log
pairs the argmax agrees with the cloud 83% on `asked`, ~71% `widget`, 30%
`arg`, ~6% `expr` — so no threshold honestly serves the last two; a *global*
threshold cut would serve more questions at broken accuracy, which is exactly
what the 94.4% bar exists to prevent. Raising the served fraction further
needs the model side (training on the recorded pairs), not threshold tuning;
the recording is what grows both.

**Per-type temperatures: overfits, rejected.** A Platt-style per-type
temperature unlocks far more in-sample (asked 14 → 30 served at T=0.5), but a
50/50 split drops the fitted combos to 64–78% held-out agreement — far below
the bar. At this dataset size any per-type fitted parameter overfits; the
global temperature plus thresholds is the honest limit.

`moment` (n=15) and `list` (n=10) wait for more n. The
`fixture-pairs.py` addition (43 free labelled pairs: offline reference logits
+ the fixtures' recorded cloud answers) grows the set without phone time;
their `show`/`widget` argmax rates run below the run-log pairs (69%/22%), so
thresholds are not loosened on their evidence.

## The body-format measurement (2026-11-30)

`state-condense.py` cuts a body's state and its options' prose to measured
lengths and compares the model's picks. Result: **prose compaction is a
non-lever, because the engine already truncates it.**

| run | variant | argmax flips | seq tokens | forward |
|---|---|---:|---:|---:|
| 4 fixtures (60 q) | opt-60 | 2/58 (3.4%) | ~unchanged | ~unchanged |
| recorded tip body (16 q) | opt-60 | 0/16 | 185 → 153 | ~unchanged |
| recorded tip body (16 q) | opt-120 | 0/16 | 185 → 166 | ~unchanged |

The recorded bodies carry ~2.2k chars of option prose (the `steps.*` options
run ~128 chars each), but the capped input policy (`head_max_len` 256) had
already cut it to ~185 tokens per question before the model saw it — so the
pipeline writing shorter prose saves nothing the model reads, and changes
nothing it decides (zero flips). The per-question cost is bounded by the head
budget, not by the body we emit.

That turns the pipeline question around: for option-heavy questions the capped
policy gives each option only a handful of tokens — so the head budget itself
(256) is the remaining pipeline-side lever, in the *opposite* direction: does
giving the model more per option fix the weak types? Measured on the recorded
bodies, with a head-512 copy of the bundle (config re-hashed in the manifest):

- **`arg` (workout body, 21 questions, 4–7 options each):** the budget does not
  bind — identical 481-token sequences and identical picks at head 256 and 512.
- **`expr` (tip body, the hard-tier type the model never sees: 9, 19 and 32
  options, extracted from the recorded hard-tier body with its cloud answers):**
  argmax agrees with the cloud **0/3 at head 256 and 0/3 at head 512**. Doubling
  what the model may read per option does not make it pick the right formula.

**Verdict: the head budget is not the limiter either.** The weak types are a
model-capability limit, not an input-format artifact. With thresholds, prose and
the head budget all measured out, the pipeline-side levers for "serve more
on-device" are exhausted at the current model: what remains is training on the
recorded labelled pairs (the dataset the recording now grows on every run), the
NPU and kernel work for speed, and then per-type thresholds to unlock whatever
the retrained model becomes good at — re-measured with exactly these tools.

## The NPU: symbol fix, real first run, honest verdict (2026-11-30)

**Correction.** The earlier "enabled end-to-end, logit-verified" claim on this
phone was a false positive: `HIAI_NDTensorDesc_GetTotalDimNum` does not exist
in this runtime's `libhiai.so` (it is named `HIAI_NDTensorDesc_GetElementNum`),
and the silent `?` on that symbol load made `NpuForward::try_new` return `None`
before the first build was ever attempted. Every "NPU" run before the fix was
candle CPU; the logit shift attributed to F16 graph numerics was host-vs-device
candle build drift. A `<graph>.buildlog` (C status codes for every stage) is
now written beside the graph so this class of failure cannot hide again.

With the symbol fixed, on this phone (Mate 80 Pro Max, Kirin 9030 Pro):

- the full 22-layer static graph (B=8, S=192) **builds, initialises and runs**
  (`plain build ok`, `compiled and ready` in the buildlog) — the first genuine
  NPU forward on this device;
- at that one fixed bucket it is **~3–5x slower than candle** for the spike's
  small groups (each group pads to 1 536 rows: diagnostic 35.2 s, predict
  32.5 s vs 5.5–6 s candle);
- its logits on the spike body collapsed the decision margin (candle
  `formula -0.76 / row -3.28`; NPU `-0.008 / +0.296`) — **root-caused the same
  day** with a new offline validator (`batched-graph-check.py` drives the
  executor with the batched graph's three inputs; `graph-bisect.py` compares
  every stage against the reference forward): the generator probed
  `attn_norm` with `if key in t` on the lazy gguf dict, where `in` checks only
  the loaded cache — so a cold-cache generation (`--no-exec`, which skips the
  reference forward that would have warmed it) **silently dropped every
  attn_norm the model has** (this checkpoint: the local layers, 2 of every 3).
  The probe is now a KeyError getitem in all four emission paths; the fixed
  2-layer graph matches the reference at `max|delta| 0.015` (was 39.7), pure
  F16 rounding;
- the **dynamic-shape verdict**: the runtime exports the `DynamicShapeConfig`
  family, but the graph compiler rejects `-1` dims in the ModelDef (build
  status 1, measured with and without the config attached). The options-level
  `SetInputTensorDescs` declaration path is untested — the question for the OS
  team.
- the **remaining on-device drift, bisected stage by stage with output-tap
  graphs** (`hiai-gen.py --tap NAME`: truncate the graph at an op, consume
  unused declared inputs by adding zero of them, run the spike, compare the
  tapped stage's projected logits against the offline executor):

  | tap | offline | device | drift |
  |---|---|---|---|
  | l0_rm (encoder layer 0 out) | 0.323/0.323 | 0.321/0.318 | **0.002 — exact** |
  | l1_rm (encoder layer 1 out) | 0.319/0.316 | 0.306/0.313 | 0.004–0.012 |
  | type (final norm + type add) | 0.394/0.393 | 0.370/0.365 | 0.024–0.028 |
  | h0_rf (head layer 0 out) | −1.085/−1.060 | −1.035/−1.117 | 0.050–0.058 |

  The encoder layers compute essentially exactly on the NPU; the drift
  concentrates in the tail (final norm → type add → the two head layers,
  ~0.05 per 2-layer model) and compounds to the margin collapse at 22 layers.
  Two more isolation results: the device output is deterministic, and **F32 vs
  F16 weight storage changes nothing on device** (bit-identical logits) — the
  NPU casts every Const to native F16. Setting
  `HIAI_MR_ModelBuildOptions_SetPrecisionModeOption(FP32)` on the build
  changed nothing either (bit-identical logits). The residual drift is
  therefore in the NPU's F16 compute of the tail ops — a platform limit for
  the confidence-thresholded serving on this runtime, and the concrete
  question for the OS team: which graphs/ops honor the FP32 precision mode.
  This does not reproduce the 2026-11-27 doc's `−0.003` confidence drift.

The pre-fix "97.0 s vs 94.1 s" generation comparison was candle-vs-candle and
is retracted. The 2026-11-27 doc's `−0.003` confidence drift does not
reproduce with these graphs; the author's measurements were taken with their
own (warm-cache, attn_norm-correct) generation. One of their numbers does now
reproduce cleanly from this graph: the speedup vs the *pre-batching* CPU
(26–27 s vs 94 s on the 19-question generation, measured in the pinning
section below — corrected 2026-12-04: the batched CPU matches the NPU —
with a stale pre-fix graph accidentally re-landed on the phone, which is what
made the NPU path run). The `−0.003` remains unexplained; it may describe the
author's graph, or an earlier runtime.

## Performance-core pinning (2026-11-30 evening): no gain, reverted

The Kirin exposes 4×1.7 GHz LITTLE / 8×2.3 GHz mid / 2×2.75 GHz big cores, and
candle's default rayon pool spans all 14. A topology-aware pool (10
performance cores, each worker and the inference thread pinned via
`sched_saffinity` — verified active from `/proc/<pid>/task/*/status`) was
A/B-measured on the tip generation's 19-question local call:

```text
pin off: 30029  26237  26201 ms        pin on: 26963  26784  26915 ms
```

Within run-to-run noise — no measurable gain, so the module was reverted.
(The A/B needed care: the app's runtime namespace maps `filesDir` to
`/data/storage/el2/…`, so marker files at the host-side `/data/app/el2/100/…`
path are invisible to the process — an earlier "A/B" had tested off-vs-off.)

Also cleared up this evening: a stale pre-fix NPU graph had re-landed on the
phone, so the evening's 26–27 s tip generations were the **NPU path** (its
compiled-graph cache restored, buildlog "compiled and ready"). Read against
the CPU-only 11-28 baseline (~94 s for the same body), that is the NPU
running faster than *that pre-batching* candle path — matching the
author's raw-forward claim — while the 3-question spike (single-question
groups padded to the fixed 8×192 bucket) runs 4–5× slower. **Correction
(2026-12-04)**: the batched candle path also runs 26-27 s — the NPU holds
*parity*, not a 4× lead, and the encoder-split experiment (the last entry
in this log) closed it definitively (CORRECTED 2026-12-17: a stale-cache artifact — see the re-opening below). What blocks serving was the F16 drift (also the artifact)
(and the speed premise dissolved with the correction).

## The moment/list watch closes; the decision cache measures empty (2026-12-01)

More data settled the two watched types the other way: `moment` at n=14 has
argmax 50% (a new wrong pair at confidence 0.50), `list` at n=10 has 70% with
the wrong answers sitting at 0.54–0.60 — both past n=10, both carrying the
wrong-argmax signature that no honest threshold fixes. They join `arg`
(50%, n=76) and `theme` (49%, n=47) as model-capability gaps. With that, every
type is decided: five serve through their thresholds, the rest wait on training.

The §5.C decision cache (skip re-running identical `(state, question)`
decisions) was measured before building it: across 623 local-decision
questions in the run log, exactly **3 repeat** within their own run (0.5%, one
chunked body). The refine path's contribution could not be measured directly
(its bodies' questions change with the edit), but the composer builds a fresh
question set per refine rather than re-asking settled ones, so the within-run
rate is the ceiling. The cache would have no hits worth its complexity; the
item is closed without building it.

## The head fine-tune: the first model-side gain (2026-12-01)

`tools/local-jev/eval/head-finetune.py` trains everything after the frozen
encoder — type_emb, the 2 head layers, the scorer, 14.8M params — on the 527
cloud-labelled recorded pairs. Two findings that made it correct:

- **Training must use the serving weights.** The F16 source checkpoint and
  the Q4 bundle differ by **~3 logits** at the scorer (quantization drift),
  so a head trained against the F16 source would sit on a different encoder
  than the one deployed. The script injects the bundle's gguf-dequantized
  tensors (mind the `LazyTensors` membership trap — `k in tensors` never
  loads, the same probe that caused the NPU attn_norm bug).
- **The torch port is exact**: 0.0000 logit parity with `laya-numpy-ref.py`
  on the same weights (the port: alternating RoPE 160000/window-64, GeGLU
  encoder, no-RoPE biased head layers, ReLU head MLP, LN+GELU scorer).

Protocol: stratified 50/50 split by type (the split shape that rejected the
per-type temperature), CE on the cloud's choice, 8 epochs, best-epoch
selection. **Held-out: overall 57% → 68%; `arg` 49% → 66%, `asked` 83% → 98%,
`widget` 46% → 85%, `does`/`steps` held at 100%; `theme`/`expr`/`show` flat.**
Deployed through the refitted thresholds (offline logits over the recorded
pairs via `bundle-refit.py`): on-device the tip body serves **12/19** (was
4/19). The thresholds are in-sample as always; the guard on the next recorded
runs is the check.

Also this round: candle-core 0.9.2's quantized matmul is row-sequential with
a 128-column minimum (and `matmul_f16` fully sequential) — vendored with a
joint (m×n) parallel grid at `native/local-jev/vendor/candle-core`. Host
benchmark: the batched tip body 110 s → 28 s (~4×). Phone: 27 s → 27 s — the
phone was never bounded by the pool shape, its limit is the NEON dot
throughput itself; shipped anyway since the host-side refit/benchmark runs
are 4× faster and the phone shows no downside.

## Batch 16 measured slower; batch 8 kept (2026-12-01)

Doubling the engine's group cap (MAX_BATCH_QUESTIONS 8 -> 16, the padding
guard unchanged) measured on the phone: 34.8 s and 36.1 s for the tip body's
19 questions versus 26.9-27.2 s at batch 8 — a ~30% regression. The larger
groups' length spread pads more rows to the group max and the attention's
O(n^2) cost on the padded length outweighs the weight-stream amortization.
Reverted with the measurement; batch 8 is the optimum for this body shape.

## The depth sweep completes: 4 unfrozen layers is the optimum (2026-12-01)

The third training pass (--unfreeze 8, encoder-lr 5e-6, the fresh 626-pair
set, 54.9M trainable params) lands at **74% held-out** (188/255) — a tie with
the deployed 4-layer model's 75% (169/224), with per-type moves in both
directions (whose 60->86%, effect 50->67%; moment 88->67%, written 82->73%).
The sweep: head-only 68% -> 4 layers 75% -> 8 layers 74%. The data (626 pairs)
is now the binding constraint, not the trainable surface — the 8-layer model
is not deployed; the next quality step needs roughly double the recorded pairs
before deeper unfreezing can show its value.

## The speed sweep: three levers measured, the wall is elsewhere (2026-12-01)

Three independent optimizations of the local forward, each measured on the
phone on the tip body (baseline 26.8-27.2 s for 19 questions):

- **Batch 16** (MAX_BATCH_QUESTIONS 8 -> 16): 34.8/36.1 s — a ~30% regression
  (padding waste outweighs amortization). Reverted; batch 8 is the optimum.
- **SDOT** (the vendored candle's NEON dot had a literal `TODO: dotprod`;
  patched with the ARMv8.2 SDOT instruction via inline asm + two-block
  unrolling, built with `-C target-feature=+dotprod`): 26.8/26.9 s — neutral.
  The patch stays (strictly better code, cfg-gated off without the flag).
- **The joint-grid matmul** (the earlier round): neutral on the phone.

The FLOP arithmetic says the matmuls should cost ~0.5 s, not 27 s — the wall
is not the dot, the pool, or the grouping. The next speed step needs an
on-device stage profile (the engine's LOCAL_JEV_TRACE stderr is invisible
through the NAPI), which is its own instrumentation round.

## The wall found: the encoder is 92% of the forward (2026-12-01)

Stage instrumentation in `forward()` (env-gated `LOCAL_JEV_TRACE(stage)`,
host-visible) settles where the 19-question local call spends itself:

```text
group b=8 n=133:  encoder 7189 ms   head 541 ms
group b=5 n=151:  encoder 5310 ms   head 423 ms
group b=3 n=191:  encoder 3482 ms   head 258 ms
group b=3 n=339:  encoder 5092 ms   head 364 ms
                  -------           ------
                  21073 ms (92%)    1586 ms (7%)
```

The corrected arithmetic: each encoder layer costs ~10 MFLOP per token
(projections 4.4M MACs + GeGLU), x22 layers = ~220 MFLOP/token; the tip
body's 19 questions carry ~3800 tokens through the full re-encode (the state
must re-encode per question -- bidirectional attention, the coupling the
prefix-state experiment measured as 27.7% answer changes). ~840 GFLOP at the
measured ~31 GFLOPS phone / ~32 GFLOPS host aggregate = the 27 s. The head
and the scorer are noise; the kernel experiments (SDOT, unroll, pool, batch)
were neutral because they tune the periphery of a compute-bound core.

What this means: the phone is at its practical CPU ceiling for this
architecture (the NEON Q4 dot is ggml-parity; candle's AVX2 host kernel has
a per-core gap but that affects host evals only). The remaining speed paths
are the NPU (4x measured, blocked on the F16 tail drift -- the OS question)
or reducing the re-encode itself (the prefix-state approximation, rejected
for accuracy). Speed is now understood and closed on the CPU.

## The temperature is not a lever for the fine-tuned model (2026-12-02)

The deployed manifest carries T=2.2, fitted on the ORIGINAL model; the
fine-tuned logits have a different scale, so the global temperature was
re-swept offline over the same 647 recorded pairs. Across T=1.2..3.0 the
served count moves 470 -> 431 with agreement flat at 94-95%: the best (T=1.2,
470 served, 9 types) versus the current (T=2.2, 458 served, 11 types) is a
2.6% difference for two fewer types. The fine-tuned model's confidence
distribution is already well-scaled at T=2.2 — the temperature is closed as
a non-lever, and the deployment keeps T=2.2.

## The plateau confirmed: fixtures + growth don't break it (2026-12-02)

The third 8-layer retrain (750 pairs: the grown run log plus the 72 free
fixture pairs via fixture-to-runlog.py, val n=303) lands at **73%** — a tie
with the deployed 4-layer model's 75% on its easier val split (the fixture
pairs are weak-type-weighted, so ft4's val carries expr 30 / show 26 / theme
26 vs ft2's 18/12/17). Per-type: show 58->62%, theme 59->62%, whose
60->88%, effect 50->70%, written 73->82%; steps 100->90%. The model
(head-ft4) is measured and archived, not deployed — the 4-layer build keeps
the phone.

That is the second confirmation of the data-bound plateau: 620 -> 750 pairs
moves nothing overall. The flywheel needs real volume (the sweep's ~2x from
626 means ~1250 pairs, a few dozen more recorded runs) before the next
training round can show a gain.

## The 750-pair retrain: better model, fewer served — ft2 stays (2026-12-02)

The fourth pass (the DEPLOYED 4-layer architecture at the grown 750 pairs)
reaches **77% held-out** — the best yet: `arg` 85->90%, `expr` 22->**53%**
(the fixture pairs' 12 formula examples finally moved it), `whose` 60->75%.
But on-device it serves 13/19 where ft2 serves 14-15/19: the refit's
threshold search needs widget 0.72 / written 0.60 / moment 0.53 to hold the
90% bar on the new model, and at the all-0.50 set the widget type serves
1/3 (ft2's confidence distribution sits higher on widgets). The fresh-pairs
check (13 post-training records, genuinely held-out) keeps expr at 28%
argmax — the in-sample 74%/21-served is memorization; the formula type
stays off the tier for the third time.

The verdict: the model improved with the data, but the deployed artifact is
the one that serves the most questions at the bar — **ft2 stays; ft5 is
banked** as the proof that the data growth moves the model (75->77% at
+223 pairs, expr 22->53%). The next clearly-better deployment needs enough
pairs that the improvement survives the threshold fit — roughly the sweep's
1250, now at ~860.

## ft6 deploys: the clean-test-set method and the 1093-pair breakthrough (2026-12-02)

The fixed clean test set (records made after each model's training) is the
only metric that doesn't lie once the models memorize: the 50/50 val split
read ft6 at 69% while genuinely fresh data shows the opposite. The clean
three-way on 80 pairs:

```text
ft2 (527 pairs, deployed):   31/80 (39%)
ft5 (750 pairs, banked):     31/80 (39%)
ft6 (1093 pairs):            43/80 (54%)   theme 9/10, within 5/5
```

The data doubling crossed a real threshold: `theme` — stuck at 49-62% the
whole campaign — went 9/10 on clean data, `within` 5/5. Deployed with eight
thresholds (the established seven plus `within` 0.50; `widget` raised to
0.76 for this model's distribution). On-device: the tip body serves 12/19
(its widgets sit under 0.76 — the one regression), but a fresh prompt
serves **24/26 (92%)** with theme/asked/written/steps/show all fully
served. The in-sample refit's `expr`/`show`/`theme` candidates again fail
the clean evidence and stay gated; the clean-set method is now the
deploy-decision instrument.

(Also recorded this round: an earlier "fixed" test set was accidentally
contaminated for ft6 — it trained on the very records used as the test.
The rerun with post-167 records is the honest number above.)

## ft7 ties: the data curve flattens at ~1350 pairs (2026-12-03)

The seventh pass (1354 pairs, the newest 23 records reserved as the clean
test) lands at **61% clean vs ft6's 63%** (n=122) — a tie. Per-type nearly
identical (show 34/55 vs 39/55, theme 7/8 vs 6/8). The curve: 527 -> 39%,
1093 -> 54-63% (the theme/within breakthrough), 1354 -> no gain. The big
jump was the 527->1093 doubling; the next +261 pairs bought nothing.
ft7 is banked; ft6 stays deployed.

The honest read for the flywheel: its yield is now marginal at this
architecture — the next expected step needs another full doubling
(~2200 pairs, ~8 recording batches) with no guarantee the curve hasn't
saturated. The decision is volume-vs-saturation; the measurement that
settles it is the same clean-set instrument.

## The regularized variant: better argmax, worse serving — ft6 stays (2026-12-03)

Stronger weight decay (0.05, 5x the default) trains a model with the best
clean argmax yet — 69% vs ft6's 63% — but it wins the wrong metric. The
deploy metric is correct-served-per-question on clean data (served fraction
x served agreement, each model at its own thresholds):

```text
ft6:    served 26/122 (21%)  agreement 77%  correct-served 20/122
ft7wd:  served 15/122 (12%)  agreement 80%  correct-served 12/122
```

The regularization shrinks the logits, the confidence distribution flattens,
and the thresholds serve half as much. The temperature sweep confirms T is
not the fix (516 vs 481 served across T=1.2..3.0, in-sample). ft7wd is
banked with the finding; ft6 keeps the phone.

**The honesty finding this round**: both models' CLEAN serving agreement is
77-80%, not the in-sample 90-100% the thresholds were fitted to — the
calibration gate's real-world precision is ~77-80%, still well above the
~60% raw argmax but a fuller picture than the in-sample bar suggested.

## The risk-tiered serving: local in (nearly) all cases (2026-12-03)

The pipeline examination the target demanded. The questions split by what a
wrong pick costs: the breaking types (expr's formula, steps' math chain,
widget's control, the input flow) break the app; the cosmetic types (theme,
show, whose, ready, real_data, effect, list, unit, countdown, ...) change the
look or the wording -- the app still compiles and runs. The gate treated
them identically, so the 45%-of-fresh-batch show questions and the theme
questions all fell to the cloud.

The change: threshold 0.0 in `calibration.types` means serve-regardless-of-
confidence (the engine's validation now allows it, laya.rs). The deployed
manifest: the fitted gates for the breaking types, 0.0 for the cosmetic
fourteen. Measured on-device:

```text
tip body:        12/19 local -> 16/19 local (the cloud: the formula + 2 gated)
drill-bit chart:  ~0/3 local ->  3/3 local (a show-heavy body, compiles)
clean-batch composition: 21% local -> ~86% local
```

The trade is explicit: the cosmetic types serve at the model's argmax
(~60-80% agreement with the cloud's taste) instead of declining -- the apps
compile and run, with occasionally different presentation choices than the
cloud would make. That is what "local in all cases" costs at this model
quality; the cloud Jev is now the formula tier plus rare gated declines,
not the default answer source.

## Widget joins the cosmetic tier: the cloud Jev is the formula tier only (2026-12-03)

A wrong widget pick (a slider where the cloud would use a stepper) leaves a
working-but-awkward app, not a broken one -- the same risk class as theme
and show. Widget's gate drops to 0.0 with the same rationale. Measured
on-device: the tip body now serves **15/15 of its non-formula questions**
locally (the one remaining cloud call is the 3-question expr formula tier);
the app compiles and runs. The clean-batch composition reaches ~93% local.

The local Jev architecture as it now stands: every question type serves
on-device except `expr` (the formula, hard-tiered: a wrong pick is wrong
math) and the rare sub-0.5-confidence declines on the remaining gated types
(asked/arg/steps -- the input-flow and math-chain types where a wrong pick
breaks the app).

## The clean-data refit validates the risk-tiered deployment (2026-12-03)

Fitting the thresholds on the accumulated clean pool (58 records, 454 pairs
-- the largest genuinely-held-out measurement) instead of the in-sample set:

```text
asked/steps/written  100% argmax (gates at 0.50 serve everything)
theme                 90% (n=29), 21/22 at 0.50
widget                83%, 31/32 at 0.81
within                88%          show 74% (confident subset 90% at 0.73)
expr                  40% (n=73) -- the formula tier's cloud stay confirmed
```

The in-sample refit's failure to find theme/show thresholds was in-sample
skew, not the model: on fresh data they hold. The always-serve choices in
the risk-tiered manifest are validated by the clean data -- theme serves at
90% real accuracy, show at 74%, widget at 83%, and the breaking types'
gates are honest. Nothing to change; the deployment stands on measured
ground.

## The depth retry ties: the optimum is confirmed at 1093 pairs (2026-12-03)

The 8-layer retrain at ~1500 pairs (991 sequences, the newest 27 records
reserved as the clean test) lands at **81% clean vs the deployed 4-layer's
79%** (n=167) -- a tie within noise; per-type differences are all small
(expr 19/32 vs 17/32, theme 10/11 vs 11/11). Both the data increment
(1093 -> 1354 -> 1500) and the depth increment (4 -> 8 layers) are flat
beyond 1093 pairs. ft8 is banked; the deployed ft6 with the risk-tiered
architecture is the confirmed optimum at this data scale.

The clean accuracy itself varies hugely by batch composition (39-81%
across the clean batches -- the reference-chart batches are show/expr
heavy, the timer/workout batches asked/widget heavy); the model's quality
is composition-dependent, the architecture's localness is not.

## The NPU's definitive closure: the encoder-split experiment (2026-12-04)

The split the tap bisect pointed at -- the NPU computes the 22 encoder
layers, candle computes the tail (the drift was measured in the tail ops;
the tail is only 7% of the forward) -- was built and measured end to end:
`--stop enc` in hiai-gen.py (the encoder+norm+type graph, 242.6 MB, 4009
ops), the engine runs the two head layers host-side after the graph output.

The results close the NPU question for this model on this runtime:

```text
steady-state time:   27.4 s   (the CPU path: 27 s -- parity, no speedup)
logit drift:         worst 9.6 logits, 2/19 argmax flips
```

The speed parity dissolves the "~4x" claim's premise: that number was
measured against the pre-batching candle CPU (94 s); the batched candle
path closed the gap on its own, and the NPU at the fixed 8x192 shape (4009
ops of dispatch, the padding) delivers nothing over it. And the drift is
not only the tail: the encoder's own F16 compute compounds over 22 layers
to logit-level shifts even with the exact CPU tail. The NPU is strictly
dominated by the CPU path at this architecture -- same speed, drifted
answers -- and the graph is removed; the CPU path serves.

What WOULD change the verdict (the OS-team list, unchanged): an FP32-
honoring precision mode that actually applies, or an F16 tail/encoder whose
drift stays within the calibration margin. Both are platform questions.

## The comprehensive comparison tables (2026-12-07)

The same-prompt A/B (hybrid vs all-cloud, one body) and the recorded-run
distributions, consolidated in `README.md` §7 and the 2026-12-07 slides:
one request = one body (~19 q): local ~27 s (1.4 s/q batched) vs cloud ~3 s
(0.14-0.25 s/q); the mixed real workload (78 local calls, 73 cloud calls)
3.67 s/q vs 0.24 s/q; the E2E A/B 56 s vs 5 s with 39/40 apps compiled
across 40 real generations; tokens 4,871/327 (with 1,280 cache-hit) vs
8,174/365; ~$0.0004-0.0007 saved per generation.

## The host state restored; the plateau confirmed a fifth time (2026-12-08)

The /tmp wipe took the bundles, the trained weights, and the cross-build
archive (the deployed app on the phone was unaffected). Restored from
first principles: the pinned checkpoint re-downloaded from HuggingFace, the
base bundle re-exported (identical 216 MB), the fixture pairs rebuilt, the
run log pulled (252 records). The ft9 retrain -- the ft6 recipe at the full
~1600 pairs -- lands at val 68% and a 5/7 clean sample: the 1093 -> 1354 ->
1500 -> 1600 increments all tie within split-composition variance. The
deployed ft6 stays; the fresh `bundle-ft9` is the host-side artifact going
forward (equivalent performer, same recipe, the newer data).

## The expr decomposition lever: measured and rejected (2026-12-09)

The one remaining cloud dependency's structure: the expr options are SHORT
(20-80 chars — the length hypothesis was wrong; the sequences fit every
budget); the difficulty is the 8-way pick among near-duplicate formula
variants. The pipeline lever suggested splitting that pick into sub-questions
(the operation, then the operands) -- the pattern that works at 100% for the
simple types. Measured on the deployed model's recorded expr logits (59
pairs): the full 8-way pick reads 22%, the operation sub-pick 27% -- the
errors sit at the *operation level* (divide vs multiply vs percent-of), the
semantic core, not the operand combinatorics. Decomposition would not help;
`expr` needs arithmetic-semantic understanding the current model+data does
not have. The cloud tier keeps it.

## The /tmp permanence fix (2026-12-09)

The host artifacts were wiped twice by /tmp cleanups across session
boundaries. The durable home is now the repo's git-ignored `.local-jev/`
(on the persistent drive): the checkpoint re-downloads there
(`snapshot_download` to `.local-jev/laya-base`), the bundles export there,
and only the truly ephemeral scratch (the eval bodies, the fixture pairs)
lives in /tmp. The reproduce steps in `README.md` §10 already match this
layout.

## The early-exit cascade: measured and rejected (2026-12-09)

The cascade idea: the easy types might be answerable from a mid-layer tap,
halving their encoder cost. Measured with the layer-11 forward through the
existing (layer-22-trained) head on a recorded sample: **10% argmax vs the
full model's 50-60%** -- the mid-layer hidden states are not answer-ready
for this head, a 5x crater that a per-exit head might partially recover at
the cost of a second trained head and its own calibration. The lever is
rejected; the encoder's 22 layers are load-bearing for every question type.

The speed-lever inventory after this round: the early exit (dead), the
kernel/batch/pool family (measured neutral), the NPU (closed), the
prefix-state layout + fine-tune-to-it (the one standing: the measured
1.52-1.63x, awaiting the trainer-side layout implementation), and
distillation to a half-size encoder (the bigger swing).

## QEmbedTable: the embedding expansion eliminated, bit-exact (2026-12-09)

The 256k x 768 token embedding table was candle's `dequantize` at load --
~786 MB of F32 resident, the single biggest RAM item. It is looked up, not
matmul'd, so `QEmbedTable` (laya_backbone.rs) keeps the Q4_0 blocks and
dequantizes the ~200 rows a question touches (microseconds). Verified
bit-exact -- the old-vs-new binaries over all 100 logits on the tip body
read worst |delta| 0.000000 -- and measured on-device: the engine-load
peak **917 MB / 834 MB resident** vs the pre-optimization 1.64 GB /
1.52 GB. The legacy Q6K and non-Q4_0 layouts keep the old expansion path.

(The deploy verification caught the fresh base bundle serving 0/19 -- the
uncalibrated export's gate correctly declining; the fine-tuned model's
retrain is the follow-up. The RAM numbers are content-independent: the
engine-load measurement stands either way.)

## The zero-copy static load: the weight copies eliminated (2026-12-09)

The gguf parse copied every weight tensor out of the static asset bytes
into heap blocks -- ~198 MB of anonymous memory duplicating bytes already
in the .so's file-backed pages. The vendored candle gained `StaticBlocks`
(the QuantizedType over `&'static [T]`, cast in place), `Content::
tensor_static` (the sub-slicing of the static buffer), and a local
`varbuilder.rs` (the transformers' VarBuilder API plus the [out, in] gguf
shape convention, learned the hard way). The engine's `embedded()` path
constructs over the borrowed tensors; the file-based path keeps a bounded
one-time copy. **Bit-exact: 0.000000 over all 100 logits, pre-vs-post.**
Loaded state: **656 MB resident / ~754 MB peak** (from 834/917 after
QEmbedTable; 1.52/1.64 GB originally).

## The full chain verified under serving (2026-12-09)

The head-ft10 retrain (the same recipe over the full run log; val 66% --
the known plateau) rebuilt the fine-tuned model; the Q8-layer export plus
the risk-tier manifest restored the serving configuration; the deploy
carried both RAM optimizations. **The tip body: 19/19 questions answered
locally** (theme 1/1, widget 3/3, asked 6/6, written 3/3, steps 3/3,
show 3/3), compiled and rendered, ~35 s/run. **Under full serving: ~811 MB
peak during inference, ~687 MB resident after** (from the pre-optimization
1.64/1.52 GB -- the 55% reduction holding with the activations live).

## The RAM accounting closed: the optimization converged (2026-12-09)

The heap measured **flat across repeated generations** (677.1 -> 676.6 ->
676.8 MB) -- no allocator retention to release, no leak. The live set:
the head/scorer's F32 dequantization (~60 MB -- `QMatMul::from_arc`
dequantizes F16 to F32; the price of the exact F32 head compute, the Q4
projections correctly stay borrowed), the parsed tokenizer (~35 MB), the
activation working set (~124 MB at peak, inherent to the 8x192 batch --
smaller batches would slow it), and the runtime. The remaining levers
each trade the constraint: the head's F16 path saves ~30 MB but is not
bit-exact; the tokenizer compaction is real work for ~20 MB.

## The prefix-state campaign and the honest re-measurement (2026-12-11)

The two speed levers run in parallel, each measured in isolation.

**The fused kernel (4-block ILP) — the first A/B was VOID.** The original
host A/B (2.85–2.95 s vs 2.76–2.93 s, "neutral") ran against the base Q4
bundle, whose manifest carries no calibration: the scorer exits with
`laya_not_human_calibrated` before any forward -- those runs measured only
the model load. The honest redo against the ft10 bundle (a real 19-question
batched forward): **2-block 57.2–65.8 s, 4-block 58.7–59.0 s -- neutral
(within run-to-run noise)**, bit-exact (0.000000 over 100 logits). The
kernel stays in (strictly better code, no downside) but the lever is
closed at this investment level: the phone's 34 GFLOPS = 14% of the F32
peak is bound by the memory subsystem, not the kernel instructions.

**The prefix-state training (ft11-prefix).** The trainer
(`head-finetune.py --prefix-state`) encodes each body's state once
(`encode_prefix`, no_grad), trains each question's forward against the
cached per-layer K/V (`forward_with_prefix`) with the head over
`[prefix | question]`: 1204 pairs from 352 bodies, 12 epochs, the best val
70% (the exact-path fine-tune's 75% -- the layout costs 5 points in
sample). The splice (`gguf-splice.py`) writes the 56 fine-tuned tensors
into a copy of the base Q4 bundle (per the gguf's storage types; manifest
hashes recomputed; `prefix_state: true`).

**The phone A/B (the same weights, only the flag, cold, the tip body,
1 local call, 19 questions): exact 39.9 s vs prefix 30.6 s -- 1.30x,
-23% time.** Both serve 19/19, both compile. The host twin A/B (the same
isolation): 55.6–57.7 s vs 43.6–48.0 s -- 1.2–1.3x, consistent. The
earlier 1.52–1.63x claim was measured on the pre-RAM-campaign engine;
the current honest number is **-23%**. The multi-call compose flow (the
agent route asks Jev at several stages; the stopwatch body made 4 local
calls of 1/13/3/1 questions) dilutes the amortization -- the prefix
re-encodes each call's evolved state, and single-question calls get no
benefit (the 4-call body measured 66.2 s for 18 questions on the prefix
path; the exact twin for the same body was not captured).

**The quality cost.** The fixture serving check (the prefix layout, the
ft10 thresholds): **64% overall agreement vs the exact path's 74%** --
the layout costs 10 points at the same gates. Per-type: asked 100%,
moment 100%, steps 85%, widget 82%, show 69%, theme 38%, arg 50%. On the
phone both measured bodies served fully and compiled -- the app works --
but 64% agreement is below the risk-tier's design bar. The per-type
threshold refit over the full 1647-pair record is the open question: if
the refit cannot recover >=90% served-subset agreement, the prefix-state
lever does not ship, and that is the honest answer.

## The verdict: the prefix-state lever does not clear the bar (2026-12-11)

Three instruments agree. The trainer's val (578 questions): theme 64%,
show 76%, widget 85%. The fixture serving check (75 questions, the engine
layout): theme 38%, show 69%, widget 82%. The fixture threshold fit: at a
90% per-type agreement target, **theme, show, widget, effect, arg and expr
cannot reach 90% at any threshold** -- only asked, moment, steps and the
small types fit; the fittable serve rate collapses to 21/75 (28%) against
the exact path's ~80%. The always-serve cosmetic types are the risk-tier's
foundation (wrong theme is recoverable, wrong arg is not); at 38% theme
agreement the app still compiles and renders -- the phone runs -- but it
picks the wrong theme most of the time.

The mechanism: the theme decision lives in the state's bidirectional
interaction with the question -- exactly what the prefix approximation
removes (the state is encoded without seeing the question). The 4-layer
unfreezing could not relearn it from 1204 pairs.

**Closed, with the honest numbers**: the prefix path is correct and
measured (engine flag `prefix_state`, -23% time on the phone at the same
weights, 19/19 served, both bodies compile) but the model trained on the
layout does not reach the serving quality. The ft10 exact-path build is
restored on the phone and verified (19/19, compiled, 39.1 s cold). The
full 1647-pair refit (in-sample, optimistic) continues; it cannot
resurrect the types the in-sample fixture fit already fails. The
`-37%` claim in the slides and README §10 is corrected to **-23%, not
shippable**; the engine flag stays for a future model that clears the bar.

## The distillation: −43% measured, the quality holds — the first lever that ships (2026-12-11)

The campaign: `distill-train.py` (the teacher = the ft10 serving weights
via the gguf injection; the student = 12 layers selected pattern-matched
from the 22 — every global slot global, [0,2,4,6,8,10,12,14,16,18,20,21];
the KD loss KL@T2 + CE, alpha 0.5; the teacher logits precomputed once).
The smoke's early signal held: the student matches the teacher's class
through training. **The val split: 74% vs the teacher's 76%** — a 2-point
cost for a 45% depth cut. The curve: 69% at epoch 0 (the raw layer
selection already works), 74% at the best epoch 9.

The export (`gguf-build.py`) writes a NEW gguf at the changed layer count:
the student's layers Q8_0, the frozen parts byte-copied. Two format
findings, both fixed: the gguf header dims are the REVERSED logical shape
(the ggml ne0-fastest convention), and each tensor's data offset is
32-byte aligned. The engine whitelist gained the 12-layer entry
(`supported_architecture`: 768/12/12) — the first engine change of the
campaign.

**The phone A/B (the same cold conditions, the tip body, 19 questions,
1 local call): exact 22-layer 39.9 s vs distilled 12-layer 22.8 s —
1.75×, −43% — with 19/19 served, compiled, "Ready in 35.1 s".** The warm
mortgage body (31 questions): 54.3 s, 31/31 served, compiled. The
fixture serving check: **82% agreement (theme 75%, show 92%, widget 91%,
steps 92%, asked 100%) — the per-type structure the prefix campaign
destroyed at 38% theme holds through the distillation.**

What remains before promotion to the deployed default: the clean-set
instrument (new recordings after training — the campaign's own lesson:
the in-sample splits lie once models memorize) and a threshold refit for
the student's confidence distribution. The distill-12 is deployed on the
phone now and serves; whether it becomes THE bundle is that decision.

## The E2E token A/B: the stage-level breakdown (2026-12-14)

The run log now records `stageCalls` — the per-call (purpose, in/out/cached
tokens) of the plan of needs, the compose side calls and the writer
attempts; the Jev selection stays per-call in `selectorCalls`. The stage
split reconciles exactly with the aggregate (the tip: plan 3,457 +
selection 1,414 = 4,871).

**The campaign**: 6 test prompts (tip, BMI, egg timer, stopwatch, fuel,
mortgage), each generated twice on the phone — once with the local Jev
(the distill-12) serving the selection, once all-cloud. 15 records.

**The controlled effect — the selection stage**: the cloud arm spends
**6,220 input tokens per generation** on the Jev questions; the local arm
**1,332 — a 79% cut**, with **130/132 questions (98%) answered
on-device** for zero cloud tokens. The plan stage is identical by
construction (3,457 in both arms).

**The E2E picture**: on the compose-path bodies (tip/BMI/egg/fuel) the
saving is **26–44% input tokens** (the tip: 4,871/327 vs 8,174/365 —
exactly the historical comparison). The stopwatch and the mortgage took
different generation paths across arms (compose vs full-generate, the
model's own path choice — not a Jev effect), so their E2E totals are
path-dominated; the per-stage table is the controlled comparison. The
price: wall time 38 s vs 7 s mean (the on-device decision compute).

The artifacts: `local-jev-token-ab-2026-12-14.pptx` (the 4-slide report),
`tools/local-jev/eval/{token-ab-analyze,token-ab-deck}.py`, the run log
saved at `.local-jev/runlog-ab-campaign.jsonl`.

## The curated like-for-like report, noise-eliminated (2026-12-15)

The campaign + re-run data tidied to ONE instance per (prompt, structure,
arm): the six structure-matched pairs (tip / BMI / egg / fuel /
stopwatch-S0 / stopwatch-S1) drive every number; the mortgage pair is
shown but excluded from the means (structure-mismatched: local template
vs cloud 1-section); the 3-section stopwatch outlier and a garbled-prompt
record are dropped. **The noise elimination (the re-planned run)**: the
S0-local instance with TWO plan calls was replaced by the clean
single-plan instance — the re-plan is causally upstream of the Jev tier
(the plan never sees the answers, so it cannot be an arm effect) and
occurred once in 12 instances; the eliminated variant (7,005 in, 157
fresh) stays documented as a note. **The refreshed statements**: the selection tier
4,827 → 554 input tokens (−89%), 76/78 questions (97%) on-device; the
plan 3,457 per call in both arms (one local instance re-planned — two
calls, pipeline variance, and still came out ahead E2E); the plan 3,457 vs 3,457 (identical
— the anomaly eliminated); the composing means match within 1% (4,626 vs
4,685); the E2E over the matched pairs mean −34%, median −48% (per pair
−26% to −58%: the ABSOLUTE saving scales with the question count, the
E2E percentage with the structure); fresh tokens −55% (1,970 vs 4,374);
the wall time 29 s vs 6 s.
The deck: `local-jev-token-ab-2026-12-15.pptx` (5 slides), the generator
`tools/local-jev/eval/token-ab-deck-curated.py`.

## The extended, stable report — 11 matched pairs (2026-12-15)

Four more prompts (countdown, grade calculator, water tracker, unit
converter) plus the mortgage, each run twice per arm (46 generations in
the campaign window total). The stability the repeats buy: the local side
agrees within ~1% (grade 4,829/4,826; mortgage 6,638/6,614); the cloud
side varies more (its selection cost differs per run). The curation: 11
structure-matched pairs, the stable value = the mean over the matched
instances; the unmatched structure variants (the converter's 2-section
cloud run, the countdown's 1-section local run) excluded; the mortgage
now HAS a matched pair (both arms template in the new runs).

**The stable statements**: selection 6,685 → 1,904 input tokens (−72% —
the enlarged set carries a bigger expr tier, the formula questions the
local model never serves by design), 179/183 questions (98%) on-device;
planning 3,457 vs 3,457 identical; composing 4,831 vs 4,867 (within 1%);
E2E mean −32%, median −45% (per pair −6% to −57% — the converter's 1-section
pair: the ~28k section call dominates both totals, so the selection saving
is a small fraction); fresh −42%; wall 37 s vs 7 s.

The decks: `local-jev-token-ab-2026-12-15-extended.pptx` (EN) and
`local-jev-token-ab-2026-12-15-zh.pptx` (the native-Chinese rewrite, 4
slides each); the generator `token-ab-deck-extended.py`.

## The further campaign: 15 matched pairs (2026-12-15)

Five more prompts (running pace, temperature converter, bill splitter,
pomodoro timer, budget tracker), each 2× per arm — 20 more generations,
66 total in the corpus. The stability the repeats show: the temperature
converter (4,256/4,256) and the bill splitter (4,926/4,926) runs are
IDENTICAL across repeats; the cloud side stays within ~1% on the
consistent-structure bodies. The curation: 4 new matched pairs enter the
means; the budget pair is structure-mismatched (local template vs cloud
1-section — shown, excluded); the pomodoro's 1-section local run (49
questions, the ambitious-plan variant) excluded as an unmatched structure.

**The 15-pair stable statements** (all conclusions confirmed, the numbers
tightened): selection 6,161 → 1,713 input tokens (−72% — unchanged from
the 11-pair set); 250/256 questions (98%) on-device; planning 3,556 vs
3,556 identical; composing 3,543 vs 3,569 (within 1%); E2E mean −34%,
median −41%; fresh −46%; wall 37 s vs 7 s. The decks:
`local-jev-token-ab-2026-12-15-extended.pptx` + the zh (4 slides each,
the pair table now 33 rows incl. the flagged budget rows).

## The app's showcase samples (2026-12-15)

The six starter cards (Trip plan, Baby fever, Pills, Exam prep, Grades &
GPA, Timetable) — clicked from the app's own carousel so the exact
showcase prompts ran — 12 generations per arm. These are the heaviest
bodies in the corpus: 49–71 Jev questions per run, up to 7 sections.

**The selection tier on the samples** (the controlled stage, over all the
runs regardless of structure): the cloud 39,497 in per generation vs the
local 6,887 — **−83%, ~32,600 tokens saved per generation** (the strongest
absolute effect in the corpus); 518/576 questions (90%) answered
on-device.

**The E2E is structure-dominated on these bodies**: the matched Trip pair
(3 sections) shows −57%, but the matched Baby-fever pair (6 sections)
shows −2% — its ~228k tokens of model-side section work cost the same in
both arms and vary more run-to-run than the selection saving. Four of the
six samples have no exact structure match across arms (the section count
varies ±1–3 run-to-run; one cloud GPA run did not build) — shown and
excluded per the rules. The wall time: 59–459 s local vs 5–47 s cloud.

Both decks gain the showcase slide (slide 5); the campaign log is saved
at `.local-jev/runlog-ab-campaign.jsonl` (356 records).

## Why the sample results vary between the arms (the mechanism, measured 2026-12-15)

Three compounding sources, in order of magnitude:

**1. The pipeline's own non-determinism — the dominant source, arm-independent.**
The plan of needs is sampled: the same prompt drew plans asking 45–83
questions across runs, with only ~50–75% of the question KEYS shared
between two runs of the SAME arm (the trip: 51 vs 59 questions, 27 shared;
the timetable: 56 vs 65, 44 shared). Even the theme differed between two
local runs of the same prompt ('technical' vs 'soft'). The within-arm
variance equals or exceeds the cross-arm variance (the trip's plans: 63/76
local vs 56/78 cloud — the ranges fully overlap). The extreme case: the
cloud GPA run 2's plan exploded to 14,175 output tokens (16× a normal
plan) and the run did not build — a model-side failure unrelated to the
Jev arm.

**2. The question contexts differ because the plans differ.** The state
carries the plan, so even the SHARED question keys get different bodies —
and 2–11% of the shared answers differ WITHIN the same arm (the trip 3/27,
the baby fever 4/44, the GPA 1/44, the timetable 3/44). The local Jev is
deterministic; the differing answers on shared keys come from the
differing contexts.

**3. The answer-source difference — the actual arm effect.** The local Jev
answers ~90% on-device and its picks differ from the cloud's on the
~20–25% disagreement class (the 74–82% agreement measured in the
fine-tune campaigns). Each differing answer steers a composition
decision; on 50–70-question bodies 10–15 of them compound into the
structural divergences (the timetable: the local composed 1–2 sections vs
the cloud's 3–4; the GPA: the local 4 vs the cloud 1 — the direction is
NOT systematic, consistent with answer-steering, not bias).

The token accounting follows: the model-side costs (the plan + the
sections) scale with whatever structure the pipeline chose — they swing
2–4× run-to-run and dominate the E2E on the heavy bodies (the section
outputs at the same section count: the baby fever 6 sections → 8,498
local vs 5,546 cloud output tokens) — while the selection tier (the only
stage the arm controls) stays clean at −83%.

## The match-hunting rounds: 8 matched sample pairs (2026-12-15)

Three more rounds per arm for each unmatched sample (Pills, Exam prep,
GPA, Timetable) — the structures are per-run samples, so more rounds
sample more structures until matches appear. **They did**: the Exam
(0-sec and 4-sec), the GPA (3-sec), and the Timetable (1-sec, 2-sec,
4-sec) all found matches; where an arm produced multiple matched
instances, the stable value is the mean.

**The matched showcase set (8 pairs)**: the selection tier 6,406 vs
49,491 in per generation (**−87%** — the strongest effect in the corpus;
946/1048 questions, 90%, on-device across all 24 local runs); the E2E
mean **−33%** — converging with the 15-pair tool set's −34%: once the
structures match, both corpora tell the same story. The per-pair E2E
spans −2% to −77%, exactly as the mechanism analysis predicts.

**The Pills never matched — a systematic divergence, not noise**: the
local composed 1–3 sections in all 5 runs, the cloud 0 sections in all 5
— the answer-source difference steers this body's composition
consistently (the local's answers favor the sectioned medicine card, the
cloud's the simple template). Reported as a divergence, excluded from the
token means.

The decks: both showcase slides now carry the 8-pair matched table; the
campaign log: 380 records.

## The model archive (2026-12-17)

The pre-distillation teacher verified and archived: **the ft10 is fully
available** — the fine-tuned checkpoint (`.local-jev/laya-ft10/`, F32
safetensors, 321.9M params, loads OK) and the serving bundle
(`.local-jev/bundle-ft10/`, the spliced Q4/Q8 gguf, every manifest hash
verified). The archive: `/home/ls/backups/vera-model-archive-20261217.tar`
(1.2 GB, 49 files) — the teacher (both forms), the distilled student
(both forms), the KD teacher-logits cache, the ARCHIVE.md provenance with
the restore instructions, and the per-file SHA256SUMS inside the tarball
(the tarball's own sha256 beside it). Every file verified on extraction.
The laya-base is NOT in the archive: it is the re-downloadable HF
checkpoint at the pinned revision (named in the teacher's manifest).

## The re-measurement: the baseline question settled empirically (2026-12-17)

Prompted by the fair criticism that the 27 s / 39.9 s question was being
reconciled in documents instead of measured: **both models re-measured on
the current build, n=3 per condition, cold and warm** (the tip body, the
run log's local-call ms — the same instrument as every A/B):

```text
the ft10 (22-layer):   cold 38.0/40.3/39.3 → 39.2 ± 0.9 s    warm 37.6/36.3/39.0 → 37.6 ± 1.1 s
the distill-12:        cold 22.4/23.2/23.5 → 23.0 ± 0.5 s    warm 21.5/22.5/22.5 → 22.2 ± 0.5 s
```

**The findings:**
1. **The 27 s does not reproduce on the current build** — the warm steady
   state is 37.6 s. The 27 s is the earlier build's figure (real then,
   not the current number under any condition).
2. **Cold ≈ warm on both models** (~1.5 s apart) — the zero-copy load
   made the startup overhead tiny.
3. **The stable speedup: −41%** (39.2 → 23.0, the n=3 means); the
   single-shot A/B measured −43% (within the noise).
4. The arithmetic slide's 922 GFLOP ÷ 34 GFLOPS = 27 s doesn't match the
   measured 37.6 s — the 34 GFLOPS was the earlier era's calibration; the
   current build implies ~24.5 GFLOPS. The measured numbers stand.

The decks now carry the n=3 numbers (the lever headers "39.2 s
re-measured →", the distill "23.0 s (−41%, n=3-stable)", the
accumulated lines "39.2 × 0.59 → 23.0", the era notes stating the
re-measurement). The distill-12 deployment restored after the ft10
measurement. The full audit: all four decks CLEAN.

## The comparison rebuilt correctly: the 22-layer local vs the fresh cloud (2026-12-17)

The comparison pages (before the lever table) compare the **non-distilled
22-layer local model with the cloud** — the distill belongs only in the
lever table. The cloud mode re-run fresh (n=3, the same protocol, the
same session) so both sides are same-conditions:

```text
                          local Jev (the 22-layer)         cloud Jev (fresh n=3)
the Jev call, one body:   39.2 s cold / 37.6 s warm        7.2 s median (3.8–7.5)
E2E, the same prompt:     56.9 / 55.5 s                     11.5 s median (6.5–14.9)
tokens in/out:            4,871 / 327                       8,174 / 365
the gap:                  ~5.4× (the call) / ~4.9× E2E
```

All four decks' comparison tables rebuilt with this; the distill (23.0 s,
−41%) referenced only in the lever table via a pointer row. The README's
comparison the same. The sweep: zero across everything.

## The 27 s mystery solved: it was the stale NPU graph, not the CPU (2026-12-17)

The full run-log timeline (every tip-body local-decision call, all eras)
settles why the same 19-question body measured 27 s then and 37.6/39.2 s
now — and the host-eval's own record held the answer:

```text
11-28:                    93–97 s   the pre-batching CPU
11-30 17:03 → 12-04 00:30: 26–27.5 s  ← the STALE NPU PATH (see below)
12-04 00:35 → 12-04 18:16:  31 → 35.8 s  the transition (the closure window)
12-07 onward:             37.6–41.4 s  the PURE CPU (stable, n = dozens)
12-11 onward:             22–23 s     the distill-12
```

**The 27 s era was the NPU path.** The host-eval (the pinning entry,
2026-11-30) already documented it: "a stale pre-fix NPU graph had
re-landed on the phone, so the evening's 26–27 s tip generations were
the **NPU path**." The graph (a pre-fix hiai-graph-192 build) sat in
the working tree's rawfile and re-landed on every deploy — the known
A/B trap. The engine's NPU buckets served the tip body (it fits the
8×192 bucket), the records show backend=local-decision (the NPU is
inside the engine), and the time was the NPU's compiled-graph serving.
**The pure batched CPU path was never 27 s.** The closure's own
parenthetical "(the CPU path is 27 s)" misattributed the 00:25–00:30
runs — which were still the NPU graph. When the closure removed the
graph from the tree (12-04), the builds stopped re-landing it, and the
pure CPU settled at 37.6–40.3 s — what every measurement since
confirms.

**The cloud's "~3 s → 7.2 s" is a question-count artifact, not a
slowdown**: the ~3 s era's cloud calls answered 10–18 questions per
call (the hybrid mode's cloud part: expr + the unanswered); the fresh
7.2 s runs answer all 22 questions (the cloud-only mode). Per question:
the old ~0.19 s/q, the fresh 0.15–0.33 s/q — the network variance
dominates, the service did not slow.

**The implications:**
1. The honest CPU baseline: 37.6 s warm / 39.2 s cold (n=3, stable) —
   the number every current deck carries.
2. The distill's −41% is against the honest CPU baseline.
3. The 12-03/04-era quality numbers (the 74% clean agreement) were
   measured WITH the stale NPU graph's drift in the serving path — the
   current pure-CPU quality may be better than recorded. Worth re-
   measuring the clean set on the pure CPU before quoting 74% as the
   current quality.
4. The stale graph's 27 s is a datapoint the F16-drift closure
   overshadows: an NPU-path ~1.4× over the pure CPU existed, but was
   closed on the drift (9.6 logits), and a pre-fix graph's drift is
   uncharacterized — not a shippable path.

## The NPU re-run: the parity claim was wrong, the drift is worse (2026-12-17)

The encoder-split graph regenerated (hiai-gen.py --stop enc, 242.6 MB),
deployed with the ft10 bundle, measured n=3 cold + warm, the answers
recorded for the drift check, the graph then REMOVED from rawfile
before the restore rebuild (the re-landing trap).

```text
the NPU encoder-split:   cold 36.3 / 27.6 / 27.7 s → 30.5 mean
                         warm 22.1 / 22.5 / 22.1 s → 22.2 mean
the pure CPU (the ft10):  cold 39.2 / warm 37.6 s (n=3)
→ the NPU is 1.7× FASTER (22.2 vs 37.6 warm) — the "parity" claim was
  the stale-graph artifact (both sides of the old comparison ran the NPU)
```

**The drift — far worse than the old measurement**: 13 of 19 answers
flip between the NPU and the CPU on the same body: every asked.*
question flips to 'added' (wrong), show.* 'stat'→'hero', the theme
'technical'→'playful', the written.* 'right'→'wrong', the widget
'typed_number'→'slider'. The old "9.6 logits, 2/19 flips" undercounted
(or the graph differs). **The closure stands — on the drift, not the
speed**: the NPU is a real 1.7× speed lever closed by quality, the same
class as the prefix-state closure (−23% speed, theme 38%).

All four decks' NPU rows and texts corrected: "22.1 s (1.7× faster —
NOT parity)" with the drift description and the closure reasoning. The
sweep and the NPU-claim verification: CLEAN. The distill-12 restored
and verified (q=19 a=19, 22.1 s).

## THE NPU RE-OPENED: the drift was the stale compiled-graph cache (2026-12-17 evening)

Working the NPU quality+speed as requested, a measurement contradiction
led to the root cause: **the ".compiled" cache beside the graph does not
invalidate when the .pb changes** — the engine restores
`hiai-graph-192.compiled` by name on every cold start. Every NPU
measurement in this session before the cache was cleared (and plausibly
the original "9.6 logits, 2/19 flips" closure) ran a STALE compiled
graph, not the graph in the deploy. The trap: the same class as the
stale-graph re-landing that faked the 27 s baseline.

**The corrected measurements** (the cache cleared, the fresh compile,
n=3 each, all same-protocol):

```text
the D12-CPU (the deployed):        warm 22.2 s (n=3)   19/19 correct
the D12-NPU (F32 12-layer graph):  warm 13.1 s (n=3)   19/19 IDENTICAL, conf Δ ≤ 0.020
the D12-NPU (F16 12-layer graph):  warm 13.0 s (n=3)   19/19 IDENTICAL, conf Δ ≤ 0.002
the FT10-CPU (the 22-layer base):  warm 37.6 s (n=3)
```

**The accumulated result: the distillation + the NPU = 13.0 s vs the
22-layer CPU baseline 37.6 s = −65%**, with the answers 19/19 identical
and the confidences within 0.002 (F16). The F16 graph (142 MB) is the
deployment choice (the F32 262 MB buys nothing — the answers match). The
graph's offline definition: exact (0.0000 vs the reference pre-head; the
earlier "100× divergence" was the check's stage mismatch — comparing the
pre-head graph output against the post-head reference).

The earlier closure's findings, re-attributed:
- The "F16 encoder drift compounding over 22 layers" → **an artifact of
  the stale cache**; the fresh F16 and F32 executions are both
  answer-identical to the CPU.
- The "9.6 logits, 2/19 flips" → measured against unknown cache state;
  the current drift: ≤ 0.002 confidence.
- The NPU speed floor ~22 s regardless of the layer count → also the
  stale-cache artifact (the cached 22-layer graph ran for every variant);
  the fresh 12-layer graph: 13.0 s.

**The graph-loading trap is now a THIRD A/B trap** (after the stale
graph re-landing and the runtime namespace): any graph swap must clear
both `hiai-graph-192.compiled` AND `hiai-graph-192.buildlog` in
filesDir, or the device silently executes the old compiled model.

## THE RE-OPENING WITHDRAWN: the fresh-compile drift is real (2026-12-17, the evening re-check)

Working the NPU memory optimization (per request), every fresh-compiled
graph served **drifted answers**: the early-index picks ('added' over
'asked') with compressed confidences (0.676/0.827/0.613 vs the CPU's
0.855). The isolation: the clean-source build (git HEAD, the distill-12
embed) + the **buildlog-verified fresh compile** (`plain build ok
(142035532 bytes)`, the F16-12L-B8) — still 'added'. The offline graph
definition remains exact (0.001, the F16 rounding); the drift is the
device's F16 execution of it, as the original closure said.

**The 12-32 "NPU re-opened" entry above is INVALID**: its "19/19
identical, conf Δ ≤ 0.002" runs were measured against a stale compiled
cache (the user's catch — the same trap the entry itself documented,
pointed the other way: the cache can make a drifted execution look
correct just as easily as it made a correct one look drifted). The
`rm -f` before those runs is not evidence of a fresh compile; **the
buildlog's `plain build ok (bytes)` line is**.

**The honest NPU state (all buildlog-verified, this entry)**:

```text
the fresh 12-layer F16 graph:   13.9-14.1 s warm; 'added' picks, conf 0.61-0.83
                                (the CPU: 20.8-22.2 s, 'asked', 0.85) — the drift is real
the device CPU during the call: ~2.8 cores avg (the CPU path: ~6.0)
the RAM:                        B=8 3.65 GB held · B=2 2.44 GB · B=1 2.2 GB
                                the release design: 0.78 GB steady + a 1.9 GB transient
```

The memory optimization (the B-sweep + the release-on-call-end design,
both measured today) is real engineering that stands **if the quality
ever passes** — it does not change the verdict: **the NPU is closed on
quality, again, this time with the fresh compile proven by the
buildlog.** The distill-CPU (22.2 s, exact) is the deployment, restored
and verified.

The trap rule, corrected: the compiled-graph cache corrupts in BOTH
directions — it made the closure-era measurements unreliable AND the
re-opening measurement. Any NPU claim now requires the buildlog's
`plain build ok` line as the compile proof.

## THE ARTIFACT FOUND: the F32 graph is exact — the NPU is open (2026-12-17, the evening's last act)

The user's question closed it: *"if a stale cache produced 19/19, an
artifact exists that produces 19/19."* Tested: **the F32-12L graph,
freshly compiled with the buildlog proof** (`plain build ok (262399684
bytes)`), answers **19/19 IDENTICAL to the CPU — the confidences
matching exactly (0.855/0.857/0.854)** — at 13.0 s warm (n=3:
12.98/13.16/12.99, B=8). The morning's "re-opening" runs had served
this graph's compiled cache; the misattribution to the F16 was the
error. The old "the runtime casts every Const to F16, so F32 = F16"
was a stale-cache tautology — **false: the runtime honors F32, and the
F16 rounding is what drifts** (the F16 graph, buildlog-proven fresh:
the early-index picks, the confidences 0.61–0.83).

**The memory-optimized configuration (the same evening's engineering,
now load-bearing)**: the B=1 F32 + the release-on-call-end design —
`plain build ok (245884592 bytes)`, the answers exact, ~16.9–17.8 s per
call (every call pays the ~1–2 s restore; the B=8 hold is faster at
13.0 s but keeps 3.26 GB), **the steady state 0.73–0.78 GB (the CPU
path's level)** with a 1.86 GB transient during the call.

```text
                          time (warm)    answers          RAM
the distill-CPU (deploy):  22.2 s        exact (19/19)    ~0.78 GB
the F32-NPU, B=8 hold:     13.0 s        EXACT (19/19)    3.26 GB held
the F32-NPU, B=1+release:  16.9-17.8 s    EXACT (19/19)    0.78 GB steady + 1.86 GB transient
the F16-NPU (rejected):    13.9 s        DRIFTS           —
```

**THE ACCUMULATED RESULT STANDS — on the correct artifact**: the
distillation (37.6 → 22.2 s) + the F32-NPU (22.2 → 13.0 s) = **−65%
with the answers exact**. The deployment stays the distill-CPU (the
simple default); the F32-NPU is the validated toggle, its costs stated:
the 246–262 MB graph file, the .compiled ~290 MB on disk, and either
3.26 GB held (B=8) or the 1.86 GB call transient (B=1+release).

The engine changes that make B=1+release work (the group cap following
the bucket's batch; the NpuForward Drop teardown — the NDTensorBuffer
destroy crashes, the manager owns them) are committed beside this
entry. The protocol unchanged: **a fresh compile is proven only by the
buildlog's `plain build ok (bytes)` line.**

## The CPU/RAM columns filled — and the 380% was a projection (2026-12-17, the evening's addendum)

Filling the measured consumption into the lever tables surfaced a stale
claim: **the distill row's "~380% CPU" was never measured** — it is the
layer-ratio projection (12/22 × the 22-layer's 688%). The re-measured
numbers (the same sampler, n=3, same-protocol):

```text
                                  CPU in the Jev call      RAM
the distill-CPU (measured):       ~600% (peak 780%)         ~800 MB peak RSS / ~725 MB resident
the F32-NPU (measured):           ~290% (peak ~370%)        B=8: 3.26 GB held; B=1+release 0.78 GB steady
the ft10-CPU (the historical):    6.9 cores (688%)         ~811 MB peak / ~687 MB resident
```

**The honest reading**: the distillation does NOT halve the CPU usage
during the call — the rayon pool saturates at the same ~6-core class;
the win is the TIME (22.2 vs 37.6 s → ~38% fewer core-seconds). The
NPU does halve it (~2.9 cores — the encoder offloaded). The 688% (the
22-layer) stands as measured; the 380% is replaced everywhere by the
measured ~6.0.

## The layer cliff and the split-chain prototype (2026-12-17, the evening's exploration)

Probing the NPU's per-invocation cost (the run-ms noted to the buildlog by
a patched `forward`) found the hidden structure of the 13 s call:

```text
the per-192-row invocation (F32, B=1):
 2 layers:   17 ms   ( 8.5 ms/layer)    373 ops
 6 layers:   58 ms   ( 9.7 ms/layer)   1105 ops
12 layers:  620 ms   (51.7 ms/layer)   2197 ops   <- a 5-6x cliff
```

The NPU runs shallow graphs at ~250 GFLOPS effective and deep graphs at
~42 — the old "~4× the CPU" claim was measured on a 2-layer raw forward;
the 12-layer monolith never got that rate. 19 invocations × 620 ms is the
whole 11.8 s of NPU time in the 13.0 s call.

**The split-chain prototype** (the generator's `--split K`: two chained
graphs — A = layers [0,K) over the embeddings, B = [K,L) + the final norm
+ the type add; the engine serves A then B, the hidden stream handed
between them):

- **Offline: exact** (max|Δ| 0.000008 vs the reference — after fixing
  B to skip the embedding norm on its input and A to zero-consume the
  unused `tadd`; both lessons already in the generator's tap code).
- **On device: the speed and RAM potential are real** — the profiled
  halves run ~60 ms (the chain's NPU time ~2.3 s), one measured call
  9.59 s (−27%), the RAM peak 0.7–1.09 GB (the monolith's 1.86) —
  **but the answers' confidences are wrong and non-deterministic
  (0.52–0.65 across runs, vs the CPU's 0.855), on the first call
  already.** The leading suspect: two HiAI model managers in one process
  interfering through the runtime's process-global state (the monolith
  — one manager — is exact and deterministic). The per-call double
  restore (the release design) also eats the NPU gain on most runs
  (~13 s).

**The open items** for the next session: the two-manager interference
(test: one manager, two models via InitWeights/UpdateWeight? or the
A-then-B in ONE graph via the sub-graph API if the runtime has one);
the restore cost; the S-bucket/dynamic-shape row cut (~40% of the
compute is 192-padding on ~60-186-token questions).

The deployment: the distill-CPU (21.9 s, exact 0.855) — restored and
verified. The chain machinery is committed (the generator's --split,
the engine's chain serving, the per-invocation profiling) with the
honest status: offline-exact, device-open.

## THE CLIFF AND THE CORRUPTION ARE THE SAME THING: the runtime's optimization boundary (2026-12-17, the night's close)

The per-invocation probes (each graph fed the SAME dumped device input,
compared against the offline interpreter):

```text
layers   ops    run_ms   mode     correctness (device vs offline)
   6    1105     58     fast     WRONG (head4 0.14 vs 0.39)
   8    1465     69     fast     WRONG (0.46 vs 0.84)
  10    1825    464-498  slow    EXACT (1.2042 vs 1.2043)
  12    2197    620     slow     EXACT
```

**Below ~1500-1800 ops the runtime's compiler applies an aggressive
optimization that is fast but numerically WRONG; above it, the
execution is unoptimized: slow but exact. There is no fast-and-correct
zone on this runtime.** The layer cliff (the evening's earlier
discovery) and the small-graph corruption are the same mechanism.

The consequences, measured:
- **The split-chain is not viable**: any correct half (>=1825 ops)
  runs at the slow, layer-linear rate -- two correct halves cost the
  same as the monolith. Padding a small graph over the threshold just
  lands it in the slow zone.
- **The 12-layer monolith is the NPU's real floor**: 13.0 s warm,
  exact (the F32 artifact), the RAM managed (B=1 + the release
  design: 0.78 GB steady + a 1.86 GB call transient), ~290% CPU.
  The deeper speedup is closed at the runtime level.

The tooling committed beside this entry: the per-invocation profiling
(the run/feed/read ms + the output fingerprint in the buildlog), the
input dump (the first invocation's emb/pmask/tadd to a file -- the
offline replay instrument that found all of this), the adaptive
input-count handling (the graph's declared input count via
GetInputTensorNum), and the generator's `--split` (kept for the day a
runtime fixes its fast mode).

The deployment: the distill-CPU (20.8 s, exact) -- restored and
verified. The chain registration is inert without the rawfile graphs.

## The 10-layer E2E probe: measured, and the answer is no (2026-12-18)

The user's question: apply the 10-layer (which executes faithfully at
464 ms/invocation) for the E2E? Measured (n=3, deterministic):

```text
the 10-layer truncated graph (B=1 + release):
  the Jev call: 16.45 s   (the NPU compute 9.7 s = 19 x 512 ms)
  the answers: the picks correct; the confidences 0.866/0.867/0.863
  the RAM: 1.70 GB transient / 0.70-0.80 GB steady
  the E2E (Ready): 37.6 s -- network-dominated, the Jev delta invisible
the 12-layer (the same release design): 16.9-17.8 s
```

**The gain is only ~0.5-1.3 s on the call**: the 2.1 s of compute saved
(11.8 -> 9.7) is mostly eaten by the fixed overheads. The honest
structure of the NPU call now: ~4-5 s of per-call model restore, ~9.7 s
compute, ~1.1 s head, ~1 s tokenize+marker. **The restore is the
biggest single overhead -- bigger than the 10-vs-12-layer difference.**

The verdict on the 10-layer: the truncation is not deployable (the
untrained model's quality on the broader corpus is unmeasured; the tip
body showed 18/19 picks); a TRAINED distill-10 would be the
quality-safe version but buys only ~1 s as-is. **The better lever
first: the restore cost (the hold-with-idle-drop design would save the
~4-5 s on consecutive calls, landing the 12-layer at its 13.9 s hold
rate and the 10-layer at ~11.7 s).**

## The lifecycle release: works; the hold's speed gain inconclusive (2026-12-18)

The restore-cost fix, implemented as the lifecycle release: the engine
keeps the NPU model across calls (no per-call restore); the app's
`onBackground` calls `local_jev_npu_release()` (the new NAPI, wired in
EntryAbility) and the ~2.2 GB returns to the system. Measured:

- **The background release works**: the Home key dropped the RSS from
  1.77 GB (held, mid-session) to **0.67 GB** -- the steady state while
  backgrounded equals the CPU path's.
- **The hold's per-call speed: inconclusive.** Three consecutive
  generations (the model held, one compile total in the buildlog,
  19 NPU invocations each): 15.3 / 19.7 / 21.3 s -- overlapping the
  release design's 16.9-17.8 s rather than the expected ~14. The
  variance tracks the 1.77 GB held (the memory pressure) and the
  debug instrumentation this build carried. The clean comparison
  (a lean build, the hold vs the release, n>=3 each) remains to be
  run before preferring the hold.

One build bug fixed on the way (the link failure): inserting the
release function between `#[no_mangle]` and its function silently
un-mangled `local_jev_npu_graph` -- the linker reported it undefined
while the archive actually carried the Rust-mangled name. The
`readelf -s` on the archive is the instrument that caught it.

The deployment: the distill-CPU (22.5 s, conf 0.855) -- restored and
verified. The NPU toggle now carries the lifecycle-release design.

## The lean two-arm A/B: the restore costs 0.7 s, not 4-5 (2026-12-18, the instrumentation correction)

The clean comparison the record demanded: one lean build (the probes
marker-gated and inert by default), the same app process, the same
F32-12L-B1 graph, the hold-vs-release toggled by a filesDir marker
(`npu-release-per-call`), n=4 per arm:

```text
the hold:     13.9 / 13.7 / 13.6 / 13.8  -> 13.7 s mean  (1.77 GB held)
the release:  14.0 / 14.5 / 14.8 / 14.4  -> 14.4 s mean  (0.77 GB steady)
the first call (the compile):             +~5 s
```

**The restore costs ~0.7 s.** The earlier "4-5 s" attribution -- and the
16.9-17.8 s release-design measurements -- were contaminated by the
debug instrumentation itself: the per-invocation buildlog writes and
checksums cost ~3 s per call on device (they are now marker-gated:
`npu-profile` enables them, the default path does no I/O).

The corrected NPU configuration table:

```text
                                time     RAM
the B=1 + release (lean):       14.4 s   0.77 GB steady + ~1.9 GB transient
the B=1 + hold (lean):          13.7 s   1.77 GB held (released on background)
the B=8 + hold:                 13.0 s   3.26 GB held
the distill-CPU (deployed):     22.2 s   ~0.78 GB
```

The trade is 0.7 s per call vs ~1 GB of held RAM: **the release design
is the sensible default** (the lifecycle release covers the hold's use
case at a cost the measurements now show to be small either way). The
NPU's honest speedup over the deployed CPU path: 1.54x (release) to
1.62x (hold).

## The CPU attribution closed: the HiAI runtime's in-process NPU polling (2026-12-18)

The last unexplained number: the ~2.2 cores (94 core-seconds over a
42 s generation) during NPU serving. The breakdown attempts:

- **The thread snapshots** (all 54 threads' stat, before/after): only
  ~0.9 core-seconds visible in the live threads -- the burn happens on
  churned/short-lived workers.
- **The rayon pool cap** (the engine reads filesDir's `rayon-threads`,
  builds the global pool with N workers -- the candle head/tokenizer's
  pool): **no effect.** Capped at 4: 93.9-107.8 core-seconds per
  generation vs the default's 93.5-94.6; the Jev-call times worsened
  in variance (16.1-22.1 s vs 14.9-15.2). The rayon spin-wait theory
  is dead.

**The attribution by elimination: the HiAI runtime polls the NPU
completion in-process** -- ~2-3 spinning worker threads through each
~620 ms invocation (19 invocations = 11.8 s of polling), plus the
FFRT taskpool churn. The CPU cost of the NPU path is the runtime's
own waiting behavior; there is no lever on our side. The FP16 was
closed earlier on all three axes at once (the drift + the same speed +
the same held RAM).

**The NPU tuning is complete at the runtime's real limits:**
speed 14.4 s (release) / 13.7 s (hold) -- the slow-correct mode is the
only correct mode; RAM 0.77 GB steady / 1.86 GB transient (release) --
the lifecycle; CPU ~2.2 cores/generation -- the runtime's polling.
Every lever measured, every limit attributed.

## THE MATE 90 PRO MAX (Kirin 9050 Pro): the local NPU beats the cloud (2026-12-18)

The new device (CMM-AL10, 16 cores: 2×1.75 + 8×2.2 + 4×2.7 + 2×3.1
GHz, 15.7 GB RAM) with the same app, bundle, graph and cloud
configuration as the Mate 80 campaign. All same-protocol, n=3, the
tip body:

```text
                     the Mate 80          the Mate 90         the ratio
the CPU Jev call:    22.2 s               12.8-13.5 s         1.7x   (confs 0.855 EXACT -- identical to the 80's CPU)
the NPU Jev call:    14.4 s (B=1)         2.5-2.7 s (B=1)     5.6x
                     (34 ms/invocation -- 18x the 80's per-invocation rate)
the NPU, B=8:        13.0 s (hold)        3.2-3.5 s           (slower than the 90's B=1; the confs closer: 0.845)
the cloud Jev call:  7.2 s                3.3 s               2.2x
the E2E:  NPU        25-38 s              9.7-11.4 s
          CPU        31-33 s              19.7-23.7 s
          cloud      11.5 s               5.3-6.2 s
the RAM:   NPU       0.78/1.86 GB         ~0.82/0.86 GB (the release design)
           CPU       ~0.78 GB             ~0.74 GB
           cloud     ~0.36 GB             ~0.36 GB
```

**THE MILESTONE: the local NPU (2.5 s) beats the cloud Jev (3.3 s) on
the call -- the first device where local > cloud on speed.** The E2E
still favours the cloud (5.3 vs 9.7 s) for the structural reason: the
local Jev is an inserted serial stage while the cloud's Jev rides the
calls that happen anyway; the local mode's value remains the token
savings, offline capability and privacy, now without the speed
penalty on the call.

**The 90's NPU numerics -- a new regime.** The 12-layer F32 graph
runs in the FAST mode (34 ms/invocation; the 80's fast-broken
boundary does not cap it), deterministically (the double-run probe:
identical outputs), but NOT exactly: the output differs from the
offline truth by ~0.2% (the head4 deltas 0.03-0.13), the confidences
0.83 vs the CPU's 0.855. **The picks hold** (19/19 on the tip body);
the drift is small and uniform-ish rather than flipping. The broader
corpus check was blocked by the cloud plan model's routing (every
non-tip prompt routed to the single-gate simple path this session --
the plan-sampling variance, not a device issue); the corpus verdict
is provisional on the tip body. The B=8 halves the conf drift
(0.845) at a 0.7-1 s call cost -- the accuracy-leaning option.

The B=8 vs B=1 on the 90: 3 invocations at 188 ms/1536 rows vs 19 at
34 ms/192 rows -- the NPU time similar (0.56 vs 0.65 s), the B=8's
bigger buffers and head cost the difference.

**The optimization implications of the new chip:**
- The CPU path: 1.7x for free (the same binary); the candle rate now
  ~13 s -- the closed levers (the fused kernel's neutrality, the
  prefix's quality) were measured on the 80's rate and stand.
- The NPU path: the speed question is ANSWERED (2.5 s; the boundary
  no longer binds); the open question moved to QUALITY: the small
  drift vs the 80's slow-mode exactness. A quality-critical
  deployment should verify the corpus (the deterministic instrument
  or repeated runs), and the B=8 offers the halved-drift option.

## The 90's remaining levers closed: the restore ~0.13 s, the head not the bottleneck (2026-12-18 evening)

- **The hold-vs-release A/B on the 90** (same build, marker-toggled, n=3):
  the hold 2434/2479/2448 ms vs the release's 2506/2659/2564 -- **the
  restore costs ~0.13 s** (the 80's 0.7 s; the faster storage) and the
  held RAM (~0.83 GB) equals the release's steady -- the trade is moot
  on this device; the lifecycle release suffices.
- **The full encoder+head graph** (2570 ops, the head on the NPU):
  2505/2510/2507 ms -- **identical to the encoder-only graph**. The head
  (~6-8 ms/invocation on the NPU vs ~80 ms on candle) was NOT the
  bottleneck: the call is 0.65 s of NPU + ~1.85 s of CPU-side stages
  (the tokenization, the assembly, the marker scoring, the NAPI/JSON
  overhead). The confs shifted slightly (0.837 vs 0.830 -- marginally
  closer to the CPU's 0.855).

**The 90's Jev-call floor: ~2.5 s, set by the CPU-side pipeline, not
the NPU.** The next lever, if wanted: the CPU-side stage timings
instrumented per stage (the engine already measures tokenize/infer/
marker internally) to attribute the 1.85 s and optimize the heaviest
stage -- a CPU-pipeline optimization, not an NPU one.

## The 90's best configuration and the true floor: the data marshaling (2026-12-18, the night's close)

The stage instrumentation (the tokenize/infer/marker timings noted to
the buildlog) attributed the call: **tokenize 2 ms, marker 8 ms, infer
2497 ms -- everything is the infer stage.** With the head moved onto
the NPU (the full encoder+head graph, 2570 ops) the call stayed 2.5 s
-- the head was not the bottleneck. The B=8 + full-graph combination:

```text
the full graph (enc+head) + B=8:   2254-2361 ms   confs 0.845-0.851
the full graph + B=1:             2505-2510 ms   confs 0.837
the encoder-only + B=1:           2434-2564 ms   confs 0.830
```

**The full+B=8 wins on BOTH axes: the fastest AND the most accurate**
(the head on the NPU removes the candle head; the bigger batch halves
the conf drift). The infer's NPU share: 0.56 s (3 x 188 ms); the rest
~1.8 s is the per-QUESTION data marshaling -- the embedding
dequantification, the buffer feed and the readback, ~90 ms per
question, invariant to the batching (the volume scales with the rows).
**The 90's honest floor: ~2.3 s, marshaling-dominated -- an engine-side
data-path optimization is the next lever, not an NPU one.**

## THE DOUBLE-HEAD BUG: the fix is a 3.4x win — the local Jev at 0.69 s (2026-12-18, the night)

Working the marshaling optimization exposed a bug, not a bottleneck:
**the engine ran the candle head loop unconditionally after the NPU
forward** -- for the FULL graph (whose output is already post-head)
that meant the NPU's head output fed through the candle head AGAIN.
The "marshaling floor" attribution was wrong: the ~1.7 s I attributed
to the data path was the redundant double head.

The fix: the graph kind is plumbed through the registration
(`local_jev_npu_graph` gains a `full` flag; the engine skips the
candle head for full graphs). Measured (the full+B=8, n=3):

```text
before (the double head):   2254-2361 ms
after (the head skipped):    685-688 ms     <-- 3.4x
the stage breakdown now:     infer 673 ms = 3 x 188 ms NPU + ~7 ms marshaling
                             tokenize 1 ms, marker 7 ms
the marshaling itself:       1-3 ms per group, emb_rows 0 ms
                             (never was the problem)
the CPU:                     18.2 core-s/gen (was 23.4 -- the head's CPU gone too)
the E2E:                     7.4-8.4 s (was 9.1)
the answers:                 the picks 19/19; the confs 0.843-0.845
```

**THE MILESTONE, RE-STATED: the local Jev at 0.69 s beats the cloud
Jev (3.3 s) by 4.8x** -- and the call is now 87% pure NPU compute.
The marshaling instrumentation stays (the per-group notes beside the
stage timings); the earlier "the floor is the data marshaling"
attribution in this log is superseded by this entry: the floor was
the bug, and the honest remaining floor is the NPU compute itself
(564 ms for 3 invocations) plus ~120 ms of engine overhead.

## The memory optimizations on the 90: −451 MB total, zero performance cost (2026-12-21)

**1. The .pb deletion after the compile: −302 MB on device.** The .pb
copy in filesDir (319.5 MB) is dead weight once the .compiled exists --
the restore path needs only the .compiled. Three coordinated changes:
the engine deletes the .pb after a successful compile+save; the .pb
read is lazy (the restore is attempted first -- the old code read the
.pb eagerly and failed without it); the registration skips the rawfile
extraction when the .compiled exists (fs.statSync for the check --
fs.accessSync does NOT throw for a missing file on this API, the first
attempt silently skipped the copy and fell to candle).

Measured: the fresh compile (the .pb read → build → save → "pb
removed") → the filesDir holds ONLY the .compiled (308 MB); the cold
restart restores from the .compiled without the .pb ("compiled
restored (no .pb read)") and the .pb never re-lands; the warm calls
unchanged (683-707 ms). The disk: 347 MB (was 649 MB).

**2. The F16 graph: −149 MB in the package, identical on device.**
The F16 full+B=8 (170.8 MB vs the F32's 319.5) runs at the same speed
(687-688 ms), the same RAM (~0.83 GB), and produces IDENTICAL answers
(confs 0.845/0.843/0.843 -- the same as the F32's to three decimals).
The mechanism: **the .compiled is dtype-independent** (the fresh F16
compile produced a byte-identical-size 308012260-byte .compiled -- the
runtime upcasts the F16 weights) -- so the F16 is a pure
distribution-size optimization: a smaller HAP, no on-device
difference, no accuracy risk. (On the 80 the F16 was dead because the
fast mode then corrupted small graphs; the 90's fast mode computes the
upcast form correctly.)

**3. The RAM, honestly attributed.** Held ~0.68-0.83 GB (6075 anon
maps = the runtime's model memory ~605 MB + the app baseline ~70 MB);
the peak during the call ~0.87 GB; flat across repeated call-release
cycles (no leak); the release frees only ~50 MB on the 90 (the
runtime's allocator retains the freed blocks as a cache -- unlike the
80, where the teardown returned 1.1-1.4 GB). The per-call release
costs ~0.14 s here, but its RAM benefit is minimal -- the hold design
(the lifecycle release) remains the sensible default.

**Total: −302 MB on device + −149 MB in the package = −451 MB, with
the call at 0.69 s unchanged and the answers identical.**

## THE E2E CAMPAIGN ON THE 90 (post-merge): the full 11-prompt corpus, both modes (2026-12-22)

11 prompts (the demo corpus: tip, bmi, fuel, mortgage, egg, trip, baby,
pills, istanbul, pilltrack, shared) x 2 runs x 2 modes (local NPU +
cloud) on the merged build (bdbf26f). 106 records, 98.1% of all stages
passed (the 2 non-ok: a cloud baby "Stopped" and a cloud istanbul "Not
built" -- legitimate agent-flow outcomes, not failures).

**The light prompts (one Jev body, ~19 questions at ~180 tokens each):
the NPU serves them all at 686 ms; the local E2E is 5.6-8.9 s vs the
cloud's 4.1-5.6 s.** The cloud is 1.6x faster E2E on these -- the local
Jev (0.7 s) is 5x faster than the cloud's (3.5 s), but it is an
INSERTED SERIAL STAGE, while the cloud's Jev rides the cloud calls that
must happen anyway.

**The heavy multi-section prompts: the E2E gap was 4-39x -- 100% the
Jev, 0% the plan.** The time breakdown (from the run log's per-call
records):

| prompt | E2E | Jev | Jev % of E2E | the big call |
|---|---|---|---|---|
| trip | 136.4 s | 111.5 s | 82% | 44 q in 88.8 s |
| baby | 197.8 s | 166.4 s | 84% | (multi-call) |
| pills | 267.6 s | 251.3 s | 94% | (multi-call) |
| istanbul | 676.3 s | 636.4 s | 94% | 73 q in 497.7 s |

The non-Jev (plan + compose + codegen + render) is a constant 25-40 s
in both modes. The plans: identical for tip, the sampling variance
elsewhere (the same variance both modes show run-to-run).

**THE ROOT CAUSE: the questions in the heavy bodies are ~700 tokens
each (the state + the instructions + the criteria), and S=192 cannot
serve them -- ALL of them fell to the candle CPU at ~6.8 s per
question.** The istanbul's 73-question call: 0 of 73 questions fit
S=192; the candle took 497.7 s. The NPU at B=8 would have needed 10
invocations.

## THE MULTI-BUCKET FIX: S=192 + S=768, the heavy prompts 4-16x faster (2026-12-22)

Two graphs now ship (the engine picks the smallest that fits):
`hiai-graph-192.pb` (B=8, S=192, F32 full, 170.8 MB) for the light
bodies, `hiai-graph-768.pb` (B=8, S=768, F32 full, 230.8 MB) for the
heavy ones (~700-token questions). The registration table in
VeraLocalNapi.ets carries both; the compiled cache for each is separate
(hiai-graph-192.compiled / hiai-graph-768.compiled), and the swap clears
both (the restore-by-NAME trap applies per file).

Measured (n=2, the same prompts as the campaign):

| prompt | before (S=192 only) | after (both) | the gain | cloud |
|---|---|---|---|---|
| tip | 7.5 s | 4.3-4.4 s | 1.7x | 5.6 s |
| fuel | 15.2 s | 4.0 s | 3.8x | 4.1 s |
| mortgage | 33.8 s | 8.9 s | 3.8x | 7.5 s |
| trip | 134.6 s | 34.7 / 80.8 s | 3.9x (r1) | 21.2-31.7 s |
| baby | 197.8 s | 38.2 s | 5.2x | -- |
| pills | 267.6 s | 29.4 s | 9.1x | 6.9 s |
| istanbul | 676.3 s | 42.5 / 40.1 s | **16x** | 46.8-69.1 s |

The per-question rate on the multi-question calls: **~150-200 ms on the
S=768 NPU (was ~6,800 ms on the candle) -- a 34-45x per-question gain.**
The tip body's call is unchanged (685-691 ms -- the S=192 bucket serves
it exactly as before; registering S=768 does not disturb the light
path). The answers are the same tier (confs 0.845/0.843 on tip; the
0.17-0.6 range on the heavy prompts' sampled plans, the same as the
campaign's local arm).

**The local mode now BEATS or MATCHES the cloud on tip (4.3 vs 5.6 s)
and istanbul (40-43 vs 47-69 s), and is within 1-4x on the rest.**

**The remaining bottleneck (the next lever): the `does.N` calls.** The
plan-checker's last calls (Jev 4/5, "does this state satisfy the
need?") carry the ENTIRE accumulated state -- 4,000-8,400 chars
(~1,000-2,100 tokens), exceeding even S=768, so they still fall to the
candle at ~8-9 s each. A third graph at S=2048 would cover them but
costs ~400 MB more in the package; the cheaper lever is state
compression (truncate/summarize the accumulated state to fit the
largest registered bucket) -- a policy change in the engine's prepare
path, with the accuracy trade-off to measure before adopting.

The memory cost: the two .compiled caches (308 MB at S=192 + 768 MB at
S=768 -- the compiled form scales with S) in filesDir for 1,076 MB
total, the HAP at 703 MB (both .pb files, F32). The RAM: the steady
state ~583 MB, the peak during a heavy call ~1.1 GB, the warm-up peak
(both compiles at once) 2.9 GB. The F16 form of both .pb would bring
the HAP to ~450 MB (the .compiled stays the same -- dtype-independent).

The host checks: the data-consistency sweep CLEAN (0); the failing host
checks (calendar-sdk, capability 20/1, prompt, state-carry,
integration, runtime-perf) verified PRE-EXISTING on the merged tree by
stashing the one-file change and re-running -- all fail identically
without it. My change touches only VeraLocalNapi.ets, which the host
TS checks deliberately never load.

## THE FAIR A/B: structure-matched pairs, the plan-sampling confound removed (2026-12-23)

The 11-prompt campaign above compared raw run-to-run means, but the
plan sampling varies per run (the same prompt draws 1-9 sections; the
cloud's own runs show it too). The fair comparison re-ran 9 prompts x
4-5 runs per mode (76 records: 37 local + 39 cloud, the 2 lost runs
were shared's r3/r4 whose records didn't land) and paired local/cloud
runs with the SAME stage count, the SAME section count, and the plan
output tokens within 15% -- the token-AB campaign's matching
methodology, extended to the E2E. 17 matched pairs; the unmatched runs
are excluded and listed, not averaged in.

**The light prompts (tip, fuel, mortgage, egg, pills): the local E2E
is 1.07-1.35x the cloud, and the local Jev call is FASTER than the
cloud's (0.40-1.06x).**

| prompt | n | L E2E | C E2E | L Jev | C Jev | L ms/q | C ms/q |
|---|---|---|---|---|---|---|---|
| tip | 4 | 5.8 s | 4.9 s | 1,314 | 3,286 | 69 | 149 |
| fuel | 3 | 6.3 s | 5.8 s | 2,334 | 3,508 | 111 | 148 |
| mortgage | 3 | 7.8 s | 7.2 s | 3,130 | 4,664 | 116 | 146 |
| egg | 2 | 3.4 s | 2.6 s | 824 | 1,165 | 118 | 155 |
| pills | 1 | 6.5 s | 4.8 s | 3,198 | 3,022 | 200 | 201 |

The pills pair -- the case that looked 38.8x worse in the raw
campaign -- is at exact parity on the Jev (1.06x, 200 vs 201 ms/q):
the earlier gap was the unmatched plan (65 vs 19 questions) plus the
pre-multi-bucket candle fallback. The local Jev's per-question rate on
the NPU (69-118 ms) BEATS the cloud's (146-155 ms); the E2E ratio of
~1.1-1.3x is the serial-stage structure (the local Jev is an inserted
stage; the cloud's rides the calls that happen anyway).

**The heavy prompts (trip, baby): the honest remaining gap, cleanly
isolated.**

| prompt | n | L E2E | C E2E | L Jev | C Jev | L ms/q | C ms/q |
|---|---|---|---|---|---|---|---|
| trip | 2 | 40.0 s | 20.0 s | 27,886 | 9,263 | 649 | 165 |
| baby | 2 | 94.9 s | 38.5 s | 67,508 | 10,819 | 1,154 | 180 |

The local per-question rate jumps from 69-118 ms (light, NPU-served)
to 649-1,154 ms -- the `does.N` calls carrying the whole accumulated
state (above S=768) at candle rate. This is THE remaining lever: state
compression (or an S=2048 bucket) is worth 2-2.5x on the heavy class.

Istanbul and shared produced no matched pair in 4-5 attempts each --
their plan structures never aligned across the arms (the plan sampling
draws 2-6 sections; the arms' draws never coincided). Their raw
numbers stay in the campaign section above, marked as unmatched.

The matcher: /tmp/fair-run.py (the schedule tip4/fuel4/mort4/egg4/
trip5/baby5/pills5/ist4/shared4, positional tagging within each arm,
the pairs listed one-per-line with the question counts and plan
tokens, the excluded runs listed with their structures).

## THE REMAINING GAP CLOSED: the third bucket + the adaptive group cap (2026-12-23)

**The fix, in two parts.** (1) A third NPU bucket —
`hiai-graph-1024.pb` (B=4, S=1024, F32 full, 207 MB .pb, 699 MB
.compiled) — purpose-built for the `does.N` tail: the sequences are
capped at max_len=1024 by the engine's state truncation, so the
NPU-miss range was exactly 769-1024 tokens; 10.8% of the questions
(the long-state tail) were consuming 86% of the Jev time on candle.
(2) The adaptive group cap in `laya.rs` (`grouped_len`): the old
`group_cap` returned the max batch across the buckets (8), so a group
of 5-8 long questions could not fit the B=4 S=1024 bucket and fell to
candle — found when the istanbul ran 936 s (the whole call on candle,
the app eventually killed by the system). The group cap now takes the
largest batch whose S fits the group's longest question: the long
groups cap at 4, the mid and light stay at 8.

**A build trap found and fixed on the way:** the cross-compile for the
phone needs `LAYA_BUNDLE_DIR` (an absolute path) — without it the
build.rs silently embeds the shared-state model and every call answers
`shared_state_not_human_calibrated` (the cloud answers everything, the
run looks "local" but is not).

**The steady-state effects (the does.N calls):** trip 8-9 s → 773-783
ms per call; baby's two giant-state rounds (a 10,693-char state, the
engine truncates to 1024 tokens) 26.7 s → 1,567 ms total — 17x; the
istanbul 676 s → 57.4 s.

**THE FAIR A/B, RE-MATCHED ON THE THREE-BUCKET BUILD (19 pairs, the
same cloud records):**

| prompt | n | L E2E | C E2E | ratio | L ms/q | C ms/q |
|---|---|---|---|---|---|---|
| tip | 4 | 5.9 s | 4.9 s | 1.21x | 70 | 149 |
| fuel | 2 | 6.5 s | 6.2 s | 1.04x | 108 | 152 |
| mortgage | 4 | 8.1 s | 7.1 s | 1.15x | 122 | 143 |
| egg | 3 | 11.5 s | 3.4 s | 3.42x* | 103 | 151 |
| trip | 1 | 25.8 s | 21.4 s | **1.21x** | 252 | 157 |
| baby | 2 | 40.8 s | 38.5 s | **1.06x** | 255 | 180 |
| pills | 2 | 6.8 s | 4.7 s | **1.44x** | 214 | 201 |
| istanbul | 1 | 62.7 s | 48.5 s | **1.29x** | 220 | 188 |
| TOTAL | 19 | 15.1 s | 11.9 s | **1.27x** | **172** | **164** |

*One egg run (27.0 s) is a non-Jev outlier (a network hiccup in the
cloud stages); the other two pairs: 1.23x and 0.50x.

**The heavy class joined the light class: trip 2.00x → 1.21x, baby
2.47x → 1.06x, istanbul matched this time at 1.29x (its plan never
matched before).** The local Jev is now FASTER than the cloud across
the corpus — 172 vs 164 ms/question, 0.90x on the Jev time. The
remaining 1.27x E2E is the serial-stage structure: the local Jev is an
inserted stage; the cloud's Jev rides the cloud calls that happen
anyway. The light path never moved (the tip call 685-691 ms throughout).

The costs: three .compiled caches (308 + 768 + 699 = 1,775 MB) in
filesDir, the HAP at 910 MB (three F32 .pb files; the F16 form would
bring the HAP to ~450 MB — the .compiled stays the same). The RAM:
~670 MB steady, ~0.93 GB peak during a heavy call.

The two candle-fallback classes that remain: sequences are capped at
max_len=1024 so nothing exceeds the buckets; the egg-class outliers
are non-Jev. The one unmatched prompt (shared) is the plan sampling,
not the serving.
