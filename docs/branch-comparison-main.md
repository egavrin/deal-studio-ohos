# Our branch vs origin/main (2026-12-21)

Merge-base: `184bb0c` (PR #63, the local-Jev integration).
Main: 71 commits, 415 files, +71,007/−13,442. Ours: 156 commits, 222 files, +64,277/−152.
**17 files changed by both; the real merge surface: 8 files, 18 conflict hunks.**

## The one-line difference

**The two branches built different halves of the same pipeline.** Main's
work is the on-phone CODE WRITER (VERA v4, Qwen3.5-2B via llama.cpp);
ours is the on-phone DECISION MODEL (the fine-tuned Laya on the NPU).
Main's askJev still routes to TypeSafe / the cloud proxy / the
uncalibrated `local-experimental` path; ours routes to the calibrated
Laya with the NPU serving (the 0.69 s path). Both inject through the
same seam: AgentAppHost → VeraCompose.askJev → (main:
`askSelector`) / (ours: the hybrid `askJevViaLocal`). A merge would
give the phone BOTH: its own code writer AND the 0.69 s decision tier.

## What main built (the 71 commits)

- **VERA v2→v4** (Qwen3.5-0.8B→2B, fully fine-tuned, `local-model.json`,
  1.27 GB from HuggingFace, `--ps localModel 1`): the phone writes the
  program code. The legacy Qwen2.5+GBNF mode and the Server mode were
  REMOVED (Generate's modes simplified).
- **Phone functions** (PRs #73/#75): the embeddings-only intent/SDK
  search, the hand-checked catalogue, the relevance threshold.
- **AppState persistence & VM safety** (PR #68): StateIo, LOST recovery,
  transactions.
- **Widget snapshot pipeline** (PR #76): the frame builder, the store,
  the form fallback, the background refresh.
- **Cleanup** (#77) + the settings reorder (#78) + the codewriter
  benchmarks (`tools/codewriter-benchmarks`).

## What we built (the 156 commits)

- The Laya fine-tuning campaign (the 1093-pair optimum, the risk-tiered
  serving, the per-type thresholds) — the DECISION tier, production.
- The NPU path: the HiAI graphs, the fast-mode boundary discovery, the
  F32 artifact, the double-head fix — **0.69 s on the 90**.
- The distillation (−41%), the memory optimizations (−451 MB disk), the
  RAM campaign (−50%).
- The token A/B campaigns + the four decks, the run-log instrumentation,
  the data-integrity law, the measurement infrastructure.

## The common part (untouched by the divergence)

- `native/local-jev/src/`: **main changed NOTHING since the merge-base**
  (a README tweak only) — our entire NPU/engine work merges clean.
- The agent architecture (VeraAgent, NeedsChoose, AgentHost,
  AgentAppHost) — both still use it; both inject askJev at the same
  seam.
- The plumbing: LocalJev.ets, JevProxy.ets, SelectorMetrics,
  the launch-parameter system, usb-net, the CMake/VERA_LOCAL_JEV_ARCHIVE
  build.

## The merge surface (the 8 files, 18 hunks)

| file | hunks | the clash |
|---|---|---|
| GeneratePage.ets | 2 | their codewriter integration vs our stage metrics/flags |
| SettingsPage.ets | 8 | their model-settings reorder vs our local-Jev toggles |
| EntryAbility.ets | 3 | their VM-safety benchmark vs our NPU release + params |
| VeraSelector.ets | 1 | **the integration seam**: their simplified backend pick (+ getCloudModel) vs our cloudOnly hybrid routing |
| LaunchTrust.ets, docs/local-selector-integration.md, caller-snapshot-check.js, visual-check.js | 1 each | small |

CLAUDE.md and VeraCompose.ets auto-merge (both sides appended in
different regions).

## The integration work (if we merge)

1. Resolve the 8 files — mostly mechanical (keep both sides' additions;
   the VeraSelector hunk needs a deliberate choice: our hybrid routing
   subsumes their backend pick).
2. Rebase our GeneratePage instrumentation onto their new flow (the
   stage recording still applies; the modes they removed are gone).
3. The `getModel → getCloudModel` rename in their SettingsStore (their
   localModel needs its own model getter) — a small mechanical rename.
4. The two on-device models coexist: Qwen (the writer, 1.27 GB, llama.cpp,
   CPU) + Laya (the decisions, 323 MB, the NPU) — the flags
   (`localModel 1` / `jevLocal 1`) are independent and both can be on.
