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
  the routing and the honest NPU verdict.
- `replacement-analysis.md` — the full analysis (§7.11 is the NPU plan; §5.A the
  at-scale calibration refit).

**Status (2026-11-30):** the hybrid route serves real decisions in real
generations on the phone (CPU and NPU paths both live), the metrics and a
self-collecting refit dataset exist, and the remaining limits are measured, not
guessed: the model is wrong (not under-confident) on the types it declines, and
~15 s/question on heavy bodies is the binding constraint. The cloud Jev
dependency is still load-bearing for quality; removing it is a training-plus-
speed program, both now instrumented end to end.

---

## 1. What has been achieved

**Model.** [Laya Multilingual](https://huggingface.co/convaiinnovations/laya-multilingual)
@ `1720e3e3` — mmBERT-base (22 layers, hidden 768, vocab 256k), RLCD-trained for
GLiClass-style `choice`/`noul` decisions, Apache-2.0. Selected over openJev
because openJev shares Laya's encoder: **FLOPs parity, so a smaller model is a
bundle-size option, not a speed option** (`replacement-analysis.md` §7.6).
Quantized to a 216 MB bundle (Candle Q4_0 embeddings + encoder projections, F16
decision matrices, F32 elsewhere) by `laya-export.py`, with the manifest hashing
every asset.

**Calibration.** An agreement calibration fitted from a recorded device run —
global temperature T\*=2.2, min_confidence 0.71 — gates serving through the
bundle manifest: questions the calibration is not confident about are simply
absent from the reply and the cloud answers exactly those. In-sample: 18/109
choice questions served at 94.4% agreement with the cloud. The per-type
extension (`calibration.types`) is designed and its input format defined
(`runlog-calibrate.py` emits it); the recorded data does not yet support values
(see §5).

**Deployment, CPU.** The Rust/Candle runner cross-compiles for
`aarch64-unknown-linux-ohos` and links into `liblocaljev.so` (233 MB with the
bundle embedded; 284 MB HAP), behind a unified NAPI shared with the local
selector. System-signed, in-place installs; verified end to end on the
engineering phone (spike + real generations). Without an archive the same build
is a 17 MB honest stub that answers nothing and the route falls back to the
cloud.

**Deployment, NPU.** A HiAI C-API graph for the full 22-layer model
(`hiai-gen.py --batched 8 --seq 192`, 271 MB git-ignored rawfile; ~555 MB HAP)
is generated on the host, registered at startup, compiled lazily on first use,
and serves fitting groups — confirmed by the logit numerics shifting to the
graph's F16 with identical answers. Speed verdict below.

**Pipeline integration.** The composer's `askJev` routes through
`askJevViaLocal`: the body splits into an easy half (local model) and a hard
tier (`does.*` code reading, `expr.*`/`show.*` — cloud, per the fair
measurements); the hard cloud batch runs concurrently with the local forward;
declined questions fall back per-question with no holes; over-budget bodies
(>8192 tokens) are split in halves and merged, so big sketches still get local
answers instead of a silent 0-served bypass. Settings separates the *on-device
decision model* switch from the *answer source* (TypeSafe Jev / Cloud model /
On-device selector). Everything routes through the shared `VeraSelector`
transport with `cloudOnly` for the hybrid's cloud half.

**Data and metrics.** Every local call is a `SelectorCall`: wall time, questions
asked/answered, per-type served counts, $0 API cost, zero HTTP — in the Metrics
tab, the stage chart (overlap-aware, so stages sum to the run) and the run log.
`--ps jevLocalLog 1` (dev, trusted native callers) records each call's body and
reply with the model's **raw per-option logits** beside the answers the
selected source gave — including a `local-diagnostic` pass over the hard tier,
so the refit dataset covers every question of a run. The eval harness
(`runlog-calibrate.py`, `state-condense.py`, the host fixtures) re-measures
everything as the model or data changes.

## 2. The data (all measured on the engineering phone unless noted)

| what | number |
|---|---|
| served fraction, easy half (3 runs, 111 questions) | **22%** (24 served) |
| per type | written 58%, steps 58%, unit 44%, arg 21%, asked/widget/effect/moment/theme/countdown 0% |
| CPU forward, short bodies | ~5.8–6 s/question (16 q in 93–97 s) |
| CPU forward, heavy bodies | ~13–16 s/question (56 q in 859 s), ~33 ms/token |
| model load (once per process) | ~5 s |
| NPU raw forward | ~4× CPU (doc-measured), ~15–20 GFLOPS effective |
| NPU end-to-end, one fixed B=8 S=192 bucket | **97.0 s vs 94.1 s candle** — a wash (padding) |
| chunked serving, 56-question body | 0/56 (budget reject) → **18/56** in 859 s |
| cloud comparison | the same questions: ~0.15–0.25 s/question, whole-run selector ~3–7 s |

Refit findings (65 labelled pairs, in-sample, growing with every recorded run):

- **The declined questions are wrong, not under-confident** — the model's argmax
  matches the cloud 71% on `asked` (n=21), 55% `widget`, 25% `arg`, **0% `expr`
  (n=3)**, 100% `show` (n=3, the first hard-type signal). No threshold serves
  more of these honestly today.
- Body-format levers are measured out: option prose is already truncated by the
  capped input policy (0 argmax flips, ~0 token saving from compacting it), and
  doubling the per-question head budget changes nothing (`expr` 0/3 at head 256
  *and* 512).

## 3. Current gaps

1. **Model capability** on `asked`/`widget`/`arg`/`effect`/`theme` (and `expr`
   outright): the argmax is wrong, so the cloud half carries quality. This is
   the gap that matters for "as much on-device as possible".
2. **Speed**: 6–16 s/question CPU; the NPU is a wash at one fixed shape; a
   56-question body costs ~14 min locally vs ~6 s of cloud.
3. **Calibration is in-sample** (n≈109 at fit; the recorded set is at 65 pairs
   and growing); per-type thresholds are unwired pending data.
4. `selectEdit` is still not behind the hybrid switch (docs' open item).
5. The NPU graph is fixed-shape; bucket bands would need one 271 MB graph per
   shape.

## 4. Future optimizations, in dependency order

1. **Train on the recorded pairs** (RLCD continuation / SFT of Laya on the
   labelled easy *and* hard questions the app now records). The only lever that
   fixes the weak types; everything else is instrumentation around it.
2. **Per-type thresholds** (`calibration.types`) once a type's agreement holds
   at ≥90% over enough pairs — then route that type locally, and revisit the
   hard-tier split per type (`show` is the candidate to watch).
3. **Speed**: dynamic-shape support in the HiAI graph (or cached per-shape
   recompiles) to kill the padding waste, and/or a llama.cpp-grade Q4 kernel
   rewrite of candle's matmuls (~4× headroom on the numbers above).
4. **Consistency**: `selectEdit` behind the same route; the decision cache
   (§5.C) for refine flows.

## 5. Expected target after the optimizations

- **Served fraction**: 22% → 70–90%+ (the types whose retrained agreement
  clears 90% per-type), with the hard tier shrinking per type — the cloud half
  becomes the exception, then the offline fallback.
- **Latency**: with kernels or dynamic-shape NPU (4–10× forward), 6–16 s/q →
  **1–2 s/q**; a 20-question body goes from ~2–5 min to **~20–40 s** — usable
  on-device, still not cloud-parity (cloud answers all questions in ~3–7 s
  total; parity needs ~0.3 s/q, i.e. a ~20–50× speedup, which likely requires a
  smaller/distilled decision model rather than kernels alone).
- **Quality bar**: unchanged — ≥90–94% agreement with the cloud on every served
  type; anything below produces broken generated apps, which is the whole point
  of the calibration gate.
- **Offline**: the composition path works with no cloud Jev at all once the
  served fraction covers a body; full offline generation additionally needs the
  on-phone writer model (MODE_LOCAL) — orthogonal, already in the app.

## 6. Requirements for the optimal result

**Model.** Retraining on ≥500–1000 labelled pairs per weak type (the recording
collects them at ~50–110 per dev run); per-type calibration after each round;
ideally a decision-specialized head for `theme`/`widget` (they read more
subjectively than formula questions); distribution matched to the body format
the pipeline emits. If cloud-parity *speed* is the goal: a distilled or
smaller-encoder decision model (~4–8× fewer FLOPs) — the current encoder is the
cost.

**OS (HarmonyOS).** HiAI C-API with dynamic shape support, or cheap per-shape
graph recompilation (today: fixed shapes only, hence the padding waste);
`hiaiserver` reachable from the app (works for system-signed builds — the app is
system-signed); `libhiai.so` dlopen from the app sandbox (works); the NPU
driver's effective throughput is the ceiling (~15–20 GFLOPS measured).

**Hardware.** Kirin-class NPU with F16 (present on the 9010/9030 engineering
phones); ~500 MB app footprint for weights + graph (disk and resident memory);
CPU SIMD headroom for the kernel path (candle's Q4 runs ~4 GFLOPS effective;
llama.cpp-grade K-quant kernels are the reference for ~4×). Nothing exotic is
required — the gaps are model training and shape/kernel engineering, not
missing platform capability.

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

Everything above runs on this machine and the connected SGT-AL10; the branch is
PR #64 (based on current `main`), whose Metrics tab shows the served fraction
and cost of every run.
