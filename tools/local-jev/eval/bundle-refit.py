#!/usr/bin/env python3
"""Fit the per-type thresholds for a fine-tuned bundle over the recorded pairs.

Computes the new model's logits offline (the numpy reference, exact against the
device), then fits per-type min-confidence at a 90% agreement target — the same
fit runlog-calibrate.py makes on recorded logits, but for the new head before
it ever reaches the phone.
"""
import importlib.util, json, math, sys
import numpy as np
from tokenizers import Tokenizer

import importlib.util, os, sys
_here = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location('head_finetune', os.path.join(_here, 'head-finetune.py'))
hf = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(hf)

bundle = sys.argv[1]
runlogs = sys.argv[2:]

spec = importlib.util.spec_from_file_location('ref', 'tools/local-jev/eval/laya-numpy-ref.py')
ref = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ref)

model = ref.Model(bundle)
tok = Tokenizer.from_file(bundle + '/tokenizer.json')

class Cfg: pass
cfg = Cfg()
cfg.cls = model.cls; cfg.sep = model.sep; cfg.mask = model.mask_tok; cfg.mask_str = model.mask_str

pairs = hf.pairs_from_runlog(runlogs)
print('pairs: %d' % len(pairs))
rows = []
for p in pairs:
    ids, markers, opts = hf.build_sequence(cfg, tok, p['body'], p['key'], p['q'])
    if len(ids) > 1024 or len(markers) < 2:
        continue
    x = model.forward(ids, p['q'].get('type', 'choice'))
    logits = model.marker_logits(x, markers)
    label = p['label']
    pick = int(np.argmax(logits))
    # softmax with the serving temperature T*=2.2 (the global calibration)
    sc = {o: v / 2.2 for o, v in zip(opts, logits)}
    top = max(sc.values())
    tot = sum(math.exp(v - top) for v in sc.values())
    conf = math.exp(sc[opts[pick]] - top) / tot
    rows.append((p['type'], pick == label, conf))

by_type = {}
for t, ok, conf in rows:
    by_type.setdefault(t, []).append((ok, conf))
print('\nper-type (new head, T=2.2):')
print('%-10s %4s %6s   candidates' % ('type', 'n', 'argmax'))
fits = {}
for t in sorted(by_type):
    grp = sorted(by_type[t], key=lambda p: -p[1])
    n = len(grp)
    acc = sum(1 for ok, _ in grp if ok)
    line = '%-10s %4d %5.0f%%' % (t, n, 100 * acc / n)
    best = None
    for thr in [x / 100 for x in range(50, 96)]:
        sv = [g for g in grp if g[1] >= thr]
        if not sv:
            continue
        a = sum(1 for ok, _ in sv if ok)
        if a / len(sv) >= 0.9 and len(sv) >= 2:
            best = (thr, a, len(sv))
            break
    if best:
        fits[t] = best[0]
        line += '   thr %.2f -> %d/%d served (%.0f%%)' % (best[0], best[1], best[2], 100 * best[1] / best[2])
    print(line)
print('\nsuggested calibration.types: %s' % json.dumps(fits))
