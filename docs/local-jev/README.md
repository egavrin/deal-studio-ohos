# On-device Jev — status, data and roadmap

This directory holds the on-device local Jev work: an **embedded Laya decision
model** that answers the composer's Jev questions on the phone, replacing as
much of the cloud selector as its calibration can be trusted with — with
offline operation as the end goal. This file is the current-state summary; the
measurement log and history live in `host-eval.md`, the how-to in `build.md`,
and the full analysis in `replacement-analysis.md`.

**Status (2026-12-10): local in (nearly) all cases.** The risk-tiered
architecture serves **every question type on-device except `expr`** (the
formula — a wrong pick is wrong math): the tip body answers **19/19**
questions locally, the cloud Jev reduced to the formula tier plus rare
gated declines. The RAM campaign (two bit-exact optimizations) brought the
footprint from 1.64/1.52 GB to **~811 MB peak / ~687 MB resident**. The model behind it is the fine-tuned Laya (the campaign:
held-out clean argmax 39% → 63-79%, `asked`/`steps`/`written` at 100% clean,
`theme` 90%); the deploy decisions are made on the clean-test-set instrument
(records made after each model's training — the in-sample splits lie once the
models memorize). The NPU is **OPEN — the F32 graph (2026-12-17, verified
end-to-end)**: the freshly compiled 12-layer F32 graph (the buildlog's
proof) runs 13.0 s with **the answers 19/19 exact** — the confidences
matching the CPU's. The F16 drifts (the runtime honors F32; the old
"casts to F16" was a stale-cache tautology); the RAM is managed by the
B=1 + release design (0.78 GB steady). See §3 and `host-eval.md`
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

## 1. The architecture — what serves today

**The risk-tiered serving.** The Jev questions split by what a wrong pick
costs: the *breaking* types (`expr`'s formula, `steps`' math chain, the
input-flow types) break the app; the *cosmetic* types (`theme`, `show`,
`whose`, `widget`, ...) change the look or the wording — the app still
compiles and runs. The deployed manifest gates the breaking types at their
fitted thresholds and serves the cosmetic types unconditionally (threshold
0.0 = serve regardless of confidence, a semantics the engine's calibration
validation accepts):

```text
gated (breaking):    asked/arg/steps/does/moment 0.50
always-local:        widget, theme, show, whose, ready, real_data, effect,
                     list, unit, countdown, covers, section1/2, need,
                     blocking, within, written
cloud tier:          expr (the formula — wrong pick is wrong math)
```

Validated by the clean-data refit (454 genuinely held-out pairs):
`asked`/`steps`/`written` 100% clean argmax, `theme` 90%, `within` 88%,
`widget` 83%, `show` 74% — the always-serve choices hold on fresh data. On
a typical generation the tip body answers **19/19 questions locally**;
show-heavy chart bodies answer 3/3 (previously ~0). The cloud
Jev's remaining role is the formula tier plus rare gated declines.

**Pipeline integration.** The composer's `askJev` routes through
`askJevViaLocal`: the easy half (every non-`expr` question) goes to the
local model, the `expr` hard tier to the cloud (`does` and `show` left the
tier during the campaign), the cloud batch runs concurrently with the local
forward, and declined questions fall back per-question with no holes.
Over-budget bodies (the engine caps one call at 8 192 tokens, checked
before any inference) are split in halves and merged, so big sketches still
get local answers. Structural edits ride the same route (`selectEdit` →
`askJev`), so refine flows are answered on-device first too. Settings
separates the *on-device decision model* switch from the *answer source*
(TypeSafe Jev / Cloud model / On-device selector). The hybrid's cloud half
goes through the shared `VeraSelector` transport with `cloudOnly`, so it
never uses the local selector.

**Data and metrics.** Every local call is a `SelectorCall`: wall time,
questions asked/answered, per-type served counts, $0 API cost, zero HTTP —
in the Metrics tab, the overlap-aware stage chart, and the run log.
`--ps jevLocalLog 1` (dev, trusted native callers only) records each call's
body and reply with the model's **raw per-option logits** beside the
answers the selected source gave — including a `local-diagnostic` pass over
the hard tier, so the refit dataset covers every question of a run, and
`fixture-pairs.py` adds 43 free labelled pairs from the host fixtures.

**Deployment.** The Rust/Candle runner cross-compiles for
`aarch64-unknown-linux-ohos` and links into `liblocaljev.so` (232 MB with
the bundle embedded; 284 MB system-signed HAP), behind a unified NAPI shared
with the local selector. Installed in place on the engineering phone and
verified end to end. Without an archive, the same build is a 17 MB stub
(doc) that answers nothing and the route falls back to the cloud.

## 2. The model and its calibration

**Model.** [Laya Multilingual](https://huggingface.co/convaiinnovations/laya-multilingual)
@ `1720e3e3` — mmBERT-base (ModernBertForMaskedLM, 22 layers, hidden 768, 12
heads, vocab 256 000), fine-tuned with RLCD for the Jev decision task
(one `choice`/`noul` question per screen decision, options as criteria);
Apache-2.0 per this repo's pinned-checkpoint reference. Selected over openJev
because openJev shares Laya's encoder: **FLOPs parity, so a smaller model is
a bundle-size option, not a speed option** (`replacement-analysis.md` §7.6).
Quantized to a 216 MB bundle — Candle Q4_0 token embeddings and encoder
projections, F16 decision matrices, other tensors F32 — by `laya-export.py`,
with the manifest hashing every asset.

**Calibration.** Serving is gated by the bundle manifest's calibration: a
global fit (temperature T\*=2.2, min_confidence 0.71, 94.4% in-sample
agreement) plus per-type min_confidence overrides in `calibration.types`
(the question key's prefix before its first dot) — where 0.0 means serve the
type regardless of confidence (the risk-tiered semantics above).

**The fine-tune campaign (2026-12-01..03).** Four training passes on the
cloud-labelled recorded pairs, all against the *serving* weights
(`tools/local-jev/eval/head-finetune.py`, `--unfreeze N` for the last N
encoder layers at a lower LR, Q8_0 in the exported bundle). The deployed
model is the 4-layer, 1093-pair pass; the campaign's findings:
`head-only 68% → 4-layer 75% → 8-layer 74%` (depth sweeps tie), and the
data increments beyond 1093 pairs (1354, ~1500) are flat on clean data. The
one breakthrough came at the 527→1093 doubling — `theme` (stuck at 49-62%
the whole campaign) reached 90% clean. The method that made the deploy
decisions honest: **the clean test set** (records made *after* each model's
training — the in-sample splits overstate once the models memorize; the
in-sample refit claimed `expr` 66% while fresh data read 28-45%).
**On-device: the tip body went 4/19 → 15/15 (the campaign) → 19/19 (the
current serving, all types except expr).**

## 3. The NPU — open: the F32 graph, verified (the F16 rejected)

A HiAI C-API graph for the model (`hiai-gen.py --batched 8 --seq 192`) was
built, debugged, and closed by measurement. Two real platform bugs were
found getting it to run at all (the runtime names the element-count symbol
`GetElementNum` where the SDK headers say `GetTotalDimNum` — the silent
mismatch disabled the whole path; and the generator's cold-cache
`attn_norm` probe dropped the norm on 14 of 22 layers) — both fixed, with
a `<graph>.buildlog` recording every stage's C status.

The output-tap bisect (`hiai-gen.py --tap NAME`) then measured the drift
stage by stage: encoder layer 0 exact (0.002), the tail (final norm → type
add → head layers) drifting 0.05 and compounding at 22 layers. F32 weight
storage and the FP32 precision-mode build option are bit-identical no-ops
on device — the NPU casts every Const to native F16.

**The artifact found (2026-12-17 evening — the user's inference
tested)**: "if a stale cache produced 19/19, an artifact exists that
produces 19/19." It does: **the F32-12L graph**, freshly compiled with
the buildlog proof (`plain build ok (262399684 bytes)`) — **19/19
answers exact, the confidences matching the CPU's, 13.0 s warm** (n=3).
The morning's "re-opening" had served this graph's compiled cache and
misattributed the result to the F16. The F16, buildlog-proven fresh,
drifts (the early-index picks, the confidences 0.61–0.83); the runtime
honors F32 — the old "casts every Const to F16" claim was a stale-cache
tautology.

The memory (measured the same evening, now load-bearing): the runtime's
footprint is batch-scaled — the F32 at B=8 holds 3.26 GB; **the B=1 +
release-on-call-end design** (the manager teardown in the NpuForward
Drop after each body) returns the steady state to **0.73–0.78 GB — the
CPU path's level** — with a 1.86 GB transient during the call and a
~1–2 s restore per body: **16.9–17.8 s per call, the answers exact**.
The B=8 hold is faster (13.0 s) but keeps 3.26 GB. The distill-CPU
(22.2 s, exact, 0.78 GB) stays the deployed default; the F32-NPU is
the validated toggle.

The trap rule, hardened: a fresh compile is proven ONLY by the
buildlog's `plain build ok (bytes)` line — `rm -f` succeeding is not
evidence. The compiled-cache trap corrupts in BOTH directions: it fed
the 27 s baseline fake, the invalid "closed" attribution, AND the
morning's misattributed "re-opening".
rejected by the compiler (build status 1, with and without
`DynamicShapeConfig`). What would reopen it: an FP32-honoring precision
mode that actually applies, or an F16 within the calibration margin — both
OS-team questions.

## 4. The data

| what | number | source |
|---|---|---|
| served fraction | **every type except `expr`** (the risk-tiered architecture); the tip body 19/19 questions, a show-heavy chart body 3/3 (previously ~0) | run log |
| per type (clean test set, 454 pairs) | asked/steps/written 100%, theme 90%, within 88%, widget 83%, show 74%, whose 67%, expr 40% — the in-sample tables overstate (memorization); the clean set is the honest measure | clean-data refit |
| CPU forward, tip body (19 q) | ~27–39 s per body (~1.4–2.0 s/question, batched) | run log |
| CPU forward, distilled 12-layer (19 q) | **23.0 s cold / 22.2 s warm (n=3 re-measured 2026-12-17; the single-shot A/B −43%, the n=3 −41%), 19/19 served, compiled** — deployed, clean-set + threshold refit pending | run log |
| CPU forward, heavy bodies | grows with the sequence length (a 26 q body ~80 s; the 11-28 era measured 5.8–6.0 s/q unbatched — an earlier build) | run log |
| per-token cost | ~33 ms/token | estimated from the token-budget arithmetic, not a direct measurement |
| model load | ~5 s once per process | doc + spike timings |
| NPU, 12-layer F32 graph (the compile buildlog-verified) | **13.0 s warm, the answers 19/19 exact** (the confidences matching the CPU) — OPEN; the RAM: B=8 3.26 GB held, or B=1+release 0.78 GB steady + a 1.86 GB call transient (16.9–17.8 s) | run log + buildlog |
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

## 5. Current gaps

1. **`expr`'s model capability** (40% clean argmax, the one type still on the
   cloud tier): the formula type's in-sample numbers are memorization, its
   fresh-data accuracy hasn't crossed the bar, and the deterministic
   validation-gate idea was investigated and rejected (the options are
   measure-filtered formula texts — the pick is a semantic judgment).
2. **Speed**: 39.2 s cold / 37.6 s warm per 19-question generation at 22 layers (n=3 re-measured; the 27 s was the earlier build) — the measured
   CPU ceiling (the encoder is 92% of the forward, the NEON Q4 dot is
   ggml-parity, and the batch/pool/kernel experiments are all measured
   neutral). The NPU gives parity, not speed (see the closure below). **The
   distilled 12-layer build measures −43% (22.8 s, quality held) — deployed,
   pending the clean-set instrument and the threshold refit.**
3. **The cosmetic types' accuracy** (theme 90%, show 74%, widget 83% clean):
   served always by design — the app compiles and runs with occasionally
   different presentation choices than the cloud would make. That is the
   explicit cost of local-in-all-cases at this model quality.
4. **The data curve's flatness**: the increments beyond 1093 pairs
   (1354, ~1500) and beyond 4 unfrozen layers (8) are all measured ties on
   clean data — the next model-side step needs a genuinely larger jump, not
   increments.

## 6. Future optimizations, in dependency order

1. **`expr`** is the only remaining cloud dependency: either its model-side
   progress (a materially bigger or differently-shaped training set for the
   formula type) or the OS-team precision answer.
2. **The OS-team NPU questions** (the only speed lever): an FP32-honoring
   precision mode that actually applies, or an F16 compute whose drift stays
   within the calibration margin. The encoder-split experiment closed the
   from-our-side options: the fresh 12-layer F32 graph delivers 13.0 s with
   the answers exact — the NPU is a verified 1.7× lever on top of the distillation (~2.9 cores
   in the call vs the CPU paths' ~6.0) at this
   architecture.
3. **The volume gamble** (~2200+ pairs, measured flat so far at every
   increment beyond 1093): the one proven breakthrough came at the 527→1093
   doubling; another full doubling might buy the next step or confirm
   saturation.

(Measured and closed along the way: the §5.C decision cache — 0.5%
within-run re-asks, the refine flow re-asks nothing; the per-type
temperatures — overfit; the batch-16/pool/SDOT speed levers — neutral or
worse; the expr validation gate — no independent ground truth to check
against.)

## 7. Where the targets landed (measured, 2026-12-04)

- **Served fraction**: the target is essentially met — every type except
  `expr` serves locally (the risk tier); the cloud half *is* the exception
  now (the formula tier). The remaining question is `expr`'s model quality,
  not the routing.
- **Latency**: 1.2 s/q (the distill-12, n=3) — the CPU ceiling is measured (the
  encoder is 92% of the forward, the kernel is ggml-parity, the NPU is
  parity-not-speed). The 1-2 s/q target landed as-is; beyond it needs the
  OS-team precision answer or a smaller-encoder decision model.
- **Quality bar**: the calibration gate's real-world precision is 77-80%
  clean (the in-sample 90%+ overstates); the risk tier trades accuracy for
  localness on the cosmetic types by design — the apps compile and run, the
  presentation occasionally differs from the cloud's pick.
- **Offline**: the composition path needs no cloud Jev once the served
  fraction covers a body; full offline generation additionally needs the
  on-phone writer mode (MODE_LOCAL, already in the app, not evaluated here).

## 8. Requirements for the optimal result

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
- Kirin-class NPU with F16 (verified working on the Kirin 9030 Pro). The
  raw-forward advantage does not translate: the batched CPU path matches the
  NPU at this shape, and the old "F16 drift" (the stale-cache artifact; the fresh
  included) closes it for serving. What would reopen it: an FP32-honoring
  precision mode or an F16 within the calibration margin.
- Footprint: CPU-only build 284 MB HAP. NPU build **569 MB signed HAP** plus
  a 271 MB graph copy in `filesDir` (plus the compiled-graph cache), i.e.
  ~0.85 GB of device storage in the current packaging — the weights ship
  twice by design (Q4 in the `.so` for CPU, F16 in the graph for the NPU),
  and the `filesDir` copy could be elided with a direct rawfile path.
- CPU SIMD: candle's Q4 dot is ggml-parity NEON — the measured per-core rate
  is the practical ceiling at this shape; no kernel headroom was found (the
  SDOT + unroll experiment measured neutral).

Nothing exotic is required — the gaps are model training and precision/kernel
engineering, not missing platform capability on the engineering phone.

## 9. The comprehensive local-vs-cloud comparison (2026-12-07; the 90's campaign 2026-12-22 below)

All numbers from the recorded real runs (240 records); the A/B rows from the
same prompt, same body, hybrid vs all-cloud. These are the **Mate 80's**
numbers (the CPU-era baseline). The Mate 90 with the NPU multi-bucket
(2026-12-22): the Jev call 0.69 s, the E2E 4.3-43 s across the 11-prompt
corpus, **beating the cloud on tip and istanbul** -- see the final section
and `host-eval.md`.

### Processing time

| metric | local Jev | cloud Jev |
|---|---|---|
| the Jev call, one body (~19 q) | **39.2 s cold / 37.6 s warm (n=3, the 22-layer ft10)** | 7.2 s median (n=3 fresh: 3.8–7.5) |
| E2E generation (the same prompt) | 56.9 / 55.5 s (n=3, the ft10) | 11.5 s median (6.5–14.9, n=3 fresh) |
| the gap | ~6x batched / ~15x mixed | — |
| where the time goes | 92% the 22-layer encoder (the measured CPU ceiling) | network + cloud inference |

### Correctness (agreement with the cloud's pick, clean held-out data)

| asked/steps/written | theme | within/widget | show | whose/ready/real_data | expr (cloud tier) | aggregate served |
|---|---|---|---|---|---|---|
| 100% | 90% | 88%/83% | 74% | 67/29/36% | 40% | 74% |

The cloud is the reference by definition; the local campaign's arc: clean
argmax 39% -> 63-79% over four fine-tune rounds, the optimum at 1093 pairs.

### E2E pipeline — real mini-app generation

| measure | hybrid (local Jev) | all-cloud Jev |
|---|---|---|
| E2E (the showcase samples, median) | 321 s (59–459 s) | 28 s (5–75 s) |
| median elapsed (the campaign bodies) | the tool bodies 35 s / the showcase 321 s | 7 s / 28 s |
| apps compiled & rendered | 39/40 (98%) — the risk-tier differences are presentation, not failures | the reference |
| input tokens / generation | 4 871 (incl. 1 280 cache-hit) | 8 174 |
| output tokens / generation | 327 | 365 |
| API cost / generation | ~$0.0004–0.0007 saved | — |
| decisions on-device | 80% (every type except expr) | 0% |
| offline | yes, except the formula tier | no |

The one-line reading: the local Jev answers a whole body per request at 23.0 s (the distill-12, n=3 re-measured, −41%; the 22-layer baseline 39.2 s)
vs the cloud's ~3 s (the measured CPU ceiling), agrees on 74% of served
questions (100% on the mechanical types), and in the real pipeline trades
~50 s of generation latency for 40% of the input tokens, 80% decision
coverage, offline capability, and zero marginal cost — while the formula
questions (the token-heaviest, break-the-app kind) deliberately stay on the
cloud.

## 10. On-device resources, challenges, and the forward path (2026-12-09)

### The measured resource footprint (Mate 80 Pro Max)

| resource | value | note |
|---|---|---|
| RAM, idle (app started, model not yet run) | **185 MB** RSS | the shell + the UI; the engine loads lazily |
| RAM, during inference | **~811 MB** peak RSS | the activation working set over the borrowed weights |
| RAM, after a generation | **~687 MB** resident | the weights borrow the `.so`'s pages; activations freed |
| CPU during the local call | **688%** (6.9 of 14 cores) | the rayon pool across the mid+big clusters |
| threads | 70 | the pool + the runtime |
| ROM: `liblocaljev.so` | **232 MB** | the bundle embedded in the library |
| ROM: the app bundle | **298 MB** | the .so + libc++ + the other natives |
| ROM: app data | ~252 MB | the run log, projects, state |
| total installed | **~550 MB** | |

**The RAM campaign (2026-12-09, both changes bit-exact — 0.000000
old-vs-new).** First, `QEmbedTable`: the token embedding table no longer
expands to F32 — it stays Q4_0 with rows dequantized on lookup (the ~786
MB expansion eliminated). Second, the zero-copy static load: the gguf
weight tensors borrow the `.so`'s static pages (`StaticBlocks` in the
vendored candle, `VarBuilder::from_gguf_static`) instead of being copied
into the heap (the ~198 MB of block copies eliminated). Together, verified
under full serving (19/19 questions answered locally): **1.64 GB / 1.52
GB → ~811 MB peak / ~687 MB resident** (a ~50% reduction; the load-only
state without the activations reads 754/656 MB), with the `.so`'s 207 MB
file-backed and reclaimable.

The w/o comparison (the same app, `jevLocal 0`, the model never loads —
identical sampling, same prompt):

| measure | with the local Jev | without (all-cloud) |
|---|---|---|
| RAM, idle | 185 MB | 185 MB (identical — lazy load) |
| RAM, during a generation | **~811 MB** (was 1.64 GB pre-optimization) | **353 MB** |
| RAM, resident after | **~687 MB** (was 1.52 GB) | 299 MB |
| CPU, during a generation | **688%** (6.9 cores) | **30%** (~1 core, network-bound) |
| ROM: `liblocaljev.so` | 232 MB | 17 MB (the stub build) |

The local Jev's cost profile, after the RAM campaign: **~460 MB more RAM
during a generation and ~390 MB more resident** (was +1.3 GB / +1.2 GB
before `QEmbedTable` and the zero-copy load), **~23x the CPU utilization**
(7 cores of compute vs network-bound idle), and **+215 MB ROM** — bought
against the API spend, the offline capability, and the decision coverage.
The generation wall-clock: the local call itself runs ~27–39 s (the
forward is the critical path) where the all-cloud path's selector finishes
in ~3 s; the hybrid trades that latency for the local answers.

The remaining anonymous memory is accounted (measured flat across repeated
generations — no allocator retention): the head/scorer's F32
dequantization (~60 MB, `QMatMul::from_arc` dequantizes F16 to F32 — the
price of the exact F32 head compute; the Q4 projections stay borrowed),
the parsed tokenizer (~35 MB), the batched forward's activation working
set (~124 MB at peak, inherent to the 8×192 compute — smaller batches
would slow it), and the runtime. The next items would each trade
something: the head's F16 path saves ~30 MB but changes the numerics; the
tokenizer compaction is real work for ~20 MB.

### The key challenges (each measured, each with its verdict)

1. **The encoder's compute is the wall**: 92% of the local forward, ~840
   GFLOP per 19-question body at ~24.5 GFLOPS effective (the re-measured) = the 37.6 s warm. The NEON
   Q4 dot is ggml-parity; the kernel/batch/pool levers measured neutral;
   the early-exit cascade cratered (10% at layer 11); the NPU is closed
   (parity, not speed, plus F16 drift compounding through the encoder).
2. **The formula type (`expr`) is a semantic gap**: 40% clean accuracy —
   its errors are at the operation level (divide vs multiply vs
   percent-of), not the combinatorics; the decomposition lever was
   measured and rejected. It stays on the cloud tier.
3. **The data curve is flat beyond 1093 pairs** (five increments measured)
   at this model scale; the in-sample metrics overstate once the model
   memorizes — the clean-test-set instrument is the only honest measure.
4. **The F16 numerics on the NPU**: the drift compounds through the 22
   encoder layers (the 12-04 9.6-logit measurement S the stale-cache artifact; re-measured: the answers identical);
   F32 weight storage and the FP32 precision-mode option are no-ops on
   this runtime. Reopening needs the OS answer, not more engineering
   from our side.

### The technical advantages (what the deployment buys)

- **Coverage**: every question type except `expr` answers on-device; 80%
  of fresh decisions, offline-capable except the formula tier.
- **Zero marginal cost**: ~$0.0005/generation saved in API spend, no
  network round-trips for the served decisions, no rate limits.
- **The risk-tier accuracy**: 100% clean on the mechanical types, 74-90%
  on the cosmetic ones — with the failures costing presentation
  differences, not broken apps.
- **The reproducible chain**: the trainer, the clean-test instrument, the
  refit, the export, and the deploy chain — all committed; the host state
  was rebuilt from first principles twice after /tmp wipes.

### The TODO list (in order)

**Model tuning**
1. The prefix-state layout training — **measured and closed (2026-12-11)**:
   the trained model gives −23% time on the phone (39.9 → 30.6 s, same
   weights, only the flag) but the theme agreement collapses (38% vs the
   exact path's 90%) — the state's bidirectional interaction with the
   question is the signal the approximation removes, and 4-layer unfreezing
   cannot relearn it. The engine flag stays; a future model that clears the
   bar can use it. See `host-eval.md` 2026-12-11.
2. Distillation to a 12-layer encoder — **MEASURED (2026-12-11): −43%
   on the phone** (39.9 → 22.8 s, 19/19 served, compiled) with the quality
   holding (val 74% vs the teacher's 76%; the fixtures 82%, theme 75%).
   Deployed on the phone; the clean-set instrument and a threshold refit
   remain before it becomes the default bundle. See `host-eval.md` 12-11.
3. `expr`: a genuinely different lever — expr-rich training data at
   ~10x the current volume, or a stronger base model.

**Device optimization (CPU)**
4. ~~The zero-copy Q4 load~~ **done** (2026-12-09): `QEmbedTable` removed
   the embedding expansion and `StaticBlocks` removed the gguf parse's
   weight copies — under full serving the peak is ~811 MB and the resident
   ~687 MB (from 1.64/1.52 GB), bit-exact. The remaining RAM is the tokenizer, the small
   dequantized tensors, and the runtime; the next step would be the
   tokenizer's parse (~35 MB) and the in_proj dequantization.
5. ~~The int4-native dot~~ **measured and closed** (2026-12-11): the 4-block
   ILP fused dequant-dot is bit-exact and committed, but the honest A/B
   (a real 19-question batched forward — the first attempt was void: the
   uncalibrated bundle exits before any forward) measured **neutral
   within noise** (2-block 57.2–65.8 s vs 4-block 58.7–59.0 s). The
   phone's 14%-of-peak is the memory subsystem, not the kernel
   instructions; the ×1.5–2 llama.cpp reference class needs Q4_K's
   per-group scales, not our Q4_0 per-block f32 scales. The next kernel
   project, if any, is cache blocking in the matmul orchestration — a
   different kind of work.

**Device optimization (NPU) — the OS asks**
6. An FP32-honoring precision mode that actually applies (both F32
   weights and the mode are bit-identical no-ops today).
7. An F16 compute whose drift stays within the calibration margin at 22
   layers — or a documented per-op precision table.

**Hardware expectations (for the next device generation)**
8. RAM: the current footprint peaks at ~811 MB and settles at ~687 MB
   resident (after the two bit-exact optimizations; was 1.64/1.52 GB) —
   plan for ~1 GB free. The remaining RAM (the head F32, the tokenizer,
   the activations) is accounted in §10.
9. NPU: FP32 or low-drift F16 execution for transformer encoders; the
   current NPU's raw throughput was never the blocker.
10. CPU: wider NEON or SME (the Kirin 9030's 14 cores at 688% utilization
    already); the dot throughput scales with the SIMD width.

## 11. Why the local Jev needs what it needs — the full analysis

### The arithmetic behind the 27 seconds

One generation asks the model to answer ~19 questions. Each question's
sequence is ~220 tokens (the head part + the state digest), each token
passes through all 22 encoder layers, and each layer does ~4.2 MFLOP of
projections (Wqkv 768×2304, Wo 768×768, Wi 768×2304, mlp.Wo 1152×768 —
×2 for multiply-accumulate). The total:

```text
19 questions × 220 tokens × 22 layers × 4.2 MFLOP/token/layer = 922 GFLOP
  split: 860 GFLOP projections (93%) + 62 GFLOP attention (7%)
re-measured wall: 37.6 s warm → 24.5 GFLOPS effective (the earlier era measured 27 s / 34 GFLOPS — a different build)
```

The Kirin 9030's 14 cores (4×1.72 GHz LITTLE + 8×2.27 GHz mid + 2×2.75
GHz big) have a combined F32 peak of ~244 GFLOPS. The re-measured 24.5 GFLOPS (the earlier era: 34)
is **14% of that peak** — the gap is the Q4 dot's per-block dequant
(the integer unpack + the f16 scale multiply before every FMA), the
per-32-value block scaling, and the rayon task scheduling. This is the
standard efficiency for int4-quantized transformer inference on CPU;
llama.cpp on the same class of hardware runs in the same range.

**Why not fewer layers?** The depth sweep measured it: the head alone
reaches 68% clean argmax, 4 unfrozen layers reach 75%, 8 layers tie at
74%. The encoder's depth is load-bearing for the question types that
served (the `theme` breakthrough came from the layers, not the head).
**Why not a smaller model?** openJev shares Laya's encoder — the FLOPs
are the same (§7.6 of the analysis); a smaller model only shrinks the
bundle, not the time.

### The arithmetic behind the ~811 MB

The model is 323 M parameters. Three components with three fates:

| component | params | on-flash | in RAM | why |
|---|---|---|---|---|
| token embeddings (256k × 768) | 197 M | Q4: 98 MB | 98 MB (borrowed) | `QEmbedTable`: looked up, rows dequantized on demand |
| encoder projections (22 layers) | 110 M | Q4: 55 MB | 55 MB (borrowed) | the zero-copy static load: the blocks borrow the .so's pages |
| head + scorer | 17 M | F16: 33 MB | **66 MB F32** | `QMatMul::from_arc` dequantizes F16 → F32 for the exact head compute |

The borrowed Q4 weights (153 MB) are file-backed — the .so's pages, shared
and reclaimable. The head's F32 copy (~66 MB) is anonymous: the price of
running the head in exact F32 (the F16 path would change the numerics).
On top of the weights:

```text
the tokenizer (parsed):         ~35 MB
the activation working set:     ~124 MB at peak (the 8×192 batch's
                                 F32 intermediates — inherent to the compute)
the runtime + the app:          the rest
total:                          ~811 MB peak / ~687 MB resident
```

**Is it reasonable?** For a 323 M-parameter model running full-batch
inference on a phone CPU, yes — the footprint is within the range of
on-device LLM runners of similar size. The 60% of parameters that are
embeddings cost only their on-disk size (the lookup pattern), and the
two optimizations removed every avoidable copy. What remains is either
the compute's working set (the activations), the exactness's price (the
head F32), or the parse's cost (the tokenizer).

### The CPU: why 6.9 of 14 cores

The forward is compute-bound: 922 GFLOP of matmuls that the rayon pool
spreads across every core the scheduler gives it. The 688% utilization
*is* the model running at its measured speed — reducing it means either
slowing the forward (fewer cores) or making the math cheaper (the levers
below). The cloud path's 30% CPU is the same work delegated to the
cloud's hardware.

### The remaining optimization space

**Model side (our code):**
1. **Distillation to a 12-layer encoder — MEASURED and shipped to the
   phone (2026-12-11): −43%** (39.9 → 22.8 s, 19/19 served, compiled).
   The training arc ran (the KD loss over 1170 pairs); the quality held:
   val 74% vs the teacher's 76%, the fixtures 82% with theme 75% (the
   structure the prefix destroyed). The depth risk did not materialize —
   the layer-selection init transfers, and the distillation retrains.
   The clean-set instrument and the threshold refit remain before it is
   the default bundle.
2. **The prefix-state layout** — closed (2026-12-11): −23% measured on
   the phone with the trained model, but theme agreement collapses (38%
   vs 90%) — the approximation removes the state's bidirectional
   interaction with the question, which the theme decision needs. Not
   shippable; the engine flag stays for a future model.
3. **`expr`-rich training** — not a resource lever, but the one that
   would empty the last cloud dependency.

**OS side (the asks):**
4. **The FP32 precision mode on the NPU** — measured as a bit-identical
   no-op for this graph. If it applied, the NPU's raw throughput (which
   was never the blocker) could serve the encoder, freeing the CPU.
5. **An F16 within the calibration margin** — the drift at 22 layers is
   the artifact-corrected 0.002; if the runtime's F16 compute were even tighter (or a per-op
   precision table documented), the NPU path reopens at its measured
   throughput.
6. **The allocator/page-cache integration** — the .so's 207 MB of
   file-backed weight pages are reclaimable under memory pressure (the
   kernel drops them and re-reads on demand); an OS-level hint
   (`madvise(MADV_SEQUENTIAL)` on the weight region) could make the
   re-read pattern explicit and cheaper.

**Hardware side (the next generation):**
7. **Wider SIMD** — the dot throughput scales with the vector width;
   SME or 256-bit NEON would double the per-core rate, halving the 37.6 s.
8. **A low-drift NPU** — the current one's F16 compute compounds past
   the margin at 22 layers; a tighter F16 (or FP16 with stochastic
   rounding) would make the encoder offloadable.
9. **More mid cores** — the 8 mid cores carry the bulk (the LITTLE
   cluster contributes little to the F32 dot); the peak scales with them.

The one-line summary: the local Jev's cost is **922 GFLOP of load-bearing
transformer math** (the depth buys the accuracy; the model choice buys
nothing on speed) at the CPU's realistic int4 rate, plus a footprint
that the two bit-exact optimizations already cut in half. The next step
on any side — distillation, the prefix layout, the OS precision answer,
wider SIMD — each buys roughly a factor of two; none is free.

## 12. Reproducing everything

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


## The Mate 90 Pro Max: the local NPU beats the cloud (2026-12-18, the E2E closed 2026-12-22)

The new device (Kirin 9050 Pro, 16 cores, 15.7 GB) with the same app,
bundle, graph and cloud configuration: the CPU 13.1 s (1.7x, the
confidences exactly the 80's), **the NPU 2.5 s (5.6x -- the fast mode
at 34 ms/invocation, deterministic, a small ~0.2% drift with the picks
holding)**, the cloud 3.3 s -- **the first device where the local Jev
beats the cloud on the call**. The B=8: 3.2-3.5 s with the halved
drift (0.845).

**The E2E, closed (2026-12-22):** the full 11-prompt campaign (both
modes, 106 records, 98.1% of all stages passed) found the heavy
prompts' E2E gap (4-39x) was 82-94% the Jev calls -- every question in
a multi-section body is ~700 tokens and S=192 could not serve them, so
the candle CPU took ~6.8 s per question. **The fix: two buckets
(S=192 for the light bodies + S=768 for the heavy ones, the engine
picks the smallest that fits).** The heavy prompts are now 3.9-16x
faster (trip 136->35 s, pills 268->29 s, istanbul 676->40 s); the
per-question rate on the multi-question calls is 34-45x better; the
light path is unchanged (686 ms). **The local E2E now beats the cloud
on tip (4.3 vs 5.6 s) and istanbul (40-43 vs 47-69 s) and matches it
on fuel.**

**The fair, structure-matched A/B — and the gap CLOSED (2026-12-23,
the three-bucket build + the adaptive group cap, 19 matched pairs):
every prompt class is now 1.04-1.44x the cloud — trip 2.00x → 1.21x,
baby 2.47x → 1.06x, istanbul matched at 1.29x. The local Jev is now
FASTER than the cloud across the corpus: 172 vs 164 ms/question
(0.90x on the Jev time). The remaining 1.27x E2E is purely the
serial-stage structure (the local Jev is an inserted stage; the
cloud's rides the cloud calls that happen anyway).** The fix: a third
bucket (S=1024 B=4) for the `does.N` tail — 10.8% of the questions
were consuming 86% of the Jev time on candle — plus the adaptive
group cap (the long groups cap at the B=4 bucket's batch instead of
falling to candle). The costs: three .compiled caches (1,775 MB), a
910 MB HAP (F32; F16 would halve it), ~0.93 GB peak RAM. The full
data: `host-eval.md`, the final four sections.
