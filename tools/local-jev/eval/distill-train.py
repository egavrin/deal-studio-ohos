#!/usr/bin/env python3
"""Distill the fine-tuned 22-layer Laya decision model to a 12-layer student.

The teacher: the ft10 serving model (the checkpoint + the gguf injection =
exactly what the phone serves). The student: 12 encoder layers selected
from the teacher's 22 (pattern-matched to the local/global attention
schedule), the head/type_emb/final_norm inherited, then trained with the
KD loss: alpha * KL(student_logits/T || teacher_logits/T) + (1-alpha) *
CE(student_logits, hard_label), T=2, alpha=0.5.

The teacher's logits are precomputed once over every pair (the exact
path, torch no_grad) and cached to a .pt file; the training loop only
runs the student's 12-layer forward.

Usage:
  python tools/local-jev/eval/distill-train.py --ckpt .local-jev/laya-base \
      --gguf .local-jev/bundle-ft10 \
      --runlog /tmp/vera-runlog-grown8.jsonl /tmp/fixture-as-runlog.jsonl \
      --student-layers 12 --epochs 12 --lr 1e-4 \
      --out /tmp/distill-12.safetensors
"""
import argparse
import importlib.util
import json
import os
import random
import sys

import torch

_here = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location('hf', os.path.join(_here, 'head-finetune.py'))
hf = importlib.util.module_from_spec(_spec)
sys.modules['hf'] = hf
_spec.loader.exec_module(hf)

from tokenizers import Tokenizer

# The layer selection: the student's layer i takes the teacher's SRC[i].
# The engine's schedule is local attention unless layer_id % 3 == 0 (global
# every 3rd). The teacher's globals are 0,3,6,9,12,15,18,21; picking the
# student's 0,3,6,9 from the teacher's 0,6,12,18 keeps every global slot
# global. The last student layer (11, local in the schedule) takes the
# teacher's 21 (global) — one attention-type mismatch, adapted in training.
SRC_12 = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 21]


def build_student(teacher, n_layers):
    """A Laya with n_layers encoder layers, tensors from the teacher."""
    student = hf.Laya.__new__(hf.Laya)
    # the nn.Module internals (train/eval need them) without the checkpoint load
    torch.nn.Module.__init__(student)
    # copy the scalar config (Laya keeps nlayers/global_every/thetas, no cfg attr)
    student.nlayers = n_layers
    student.global_every = teacher.global_every
    student.theta_local = teacher.theta_local
    student.theta_global = teacher.theta_global
    # the shared (non-layer) tensors: borrowed from the teacher, detached
    student.t = {}
    for k, v in teacher.t.items():
        if k.startswith('encoder.layers.'):
            continue
        student.t[k] = v.detach().clone()
    # the layer selection
    if n_layers == 12:
        src = SRC_12
    else:
        # even sampling over the teacher's layers, the last always kept
        step = teacher.nlayers / n_layers
        src = [min(teacher.nlayers - 1, round(i * step)) for i in range(n_layers)]
    for new_i, old_i in enumerate(src):
        # copy the source layer's actual tensors (layer 0 has no attn_norm —
        # the forward handles its absence)
        for k_old in list(teacher.t):
            if not k_old.startswith('encoder.layers.%d.' % old_i):
                continue
            k_new = 'encoder.layers.%d.%s' % (new_i, k_old.split('.', 3)[3])
            student.t[k_new] = teacher.t[k_old].detach().clone()
    print('student: %d layers from the teacher %r' % (n_layers, src))
    return student


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--ckpt', required=True)
    ap.add_argument('--gguf', help='the serving gguf (the teacher = these weights)')
    ap.add_argument('--runlog', nargs='+', required=True)
    ap.add_argument('--student-layers', type=int, default=12)
    ap.add_argument('--epochs', type=int, default=12)
    ap.add_argument('--lr', type=float, default=1e-4)
    ap.add_argument('--wd', type=float, default=0.01)
    ap.add_argument('--seed', type=int, default=7)
    ap.add_argument('--kd-alpha', type=float, default=0.5,
                    help='the KD weight (1-alpha is the hard-label CE weight)')
    ap.add_argument('--kd-T', type=float, default=2.0,
                    help='the distillation temperature')
    ap.add_argument('--teacher-cache', default='/tmp/distill-teacher-logits.pt',
                    help='where the precomputed teacher logits live')
    ap.add_argument('--out', help='write the student tensors as safetensors')
    args = ap.parse_args()
    random.seed(args.seed)
    torch.manual_seed(args.seed)

    device = 'cpu'
    torch.set_num_threads(max(1, torch.get_num_threads()))

    # the teacher: the checkpoint + the gguf injection = the serving weights
    teacher = hf.Laya(args.ckpt, device)
    if args.gguf:
        # the same injection head-finetune's --gguf performs
        import numpy as np
        spec = importlib.util.spec_from_file_location(
            'ref', os.path.join(_here, 'laya-numpy-ref.py'))
        ref = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(ref)
        meta, tensors = ref.read_gguf(args.gguf + '/model.gguf')
        n_inj = 0
        # the gguf reader is lazy (a dict subclass loading on __missing__), so
        # iterate the model's keys and index the gguf by name — iterating the
        # gguf dict itself yields nothing
        for k in list(teacher.t.keys()):
            try:
                arr = tensors[k]
            except KeyError:
                continue
            if list(arr.shape) != list(teacher.t[k].shape):
                continue
            teacher.t[k] = torch.from_numpy(np.ascontiguousarray(arr)).to(torch.float32)
            n_inj += 1
        print('teacher: injected %d serving tensors from %s' % (n_inj, args.gguf))
    teacher.t = {k: v.detach() for k, v in teacher.t.items()}
    for k in teacher.t:
        teacher.t[k].requires_grad_(False)

    cfg = hf.SeqConfig(args.ckpt + '/tokenizer')
    tok = Tokenizer.from_file(args.ckpt + '/tokenizer/tokenizer.json')
    pairs = hf.pairs_from_runlog(args.runlog)
    seen = set()
    uniq = []
    for p in pairs:
        sig = json.dumps([p['body'].get('state'), p['key'], p['q']], sort_keys=True)
        if sig in seen:
            continue
        seen.add(sig)
        uniq.append(p)
    pairs = uniq
    print('pairs: %d (deduped from %d)' % (len(pairs), len(seen)))

    # the sequences (the exact path: question + state per pair)
    data = []
    skipped = 0
    for p in pairs:
        ids, markers, opts = hf.build_sequence(cfg, tok, p['body'], p['key'], p['q'])
        if len(ids) > hf.MAX_LEN or len(markers) < 2:
            skipped += 1
            continue
        data.append({'ids': ids, 'markers': markers, 'label': p['label'],
                     'type': p['type'], 'opts': opts,
                     'kind': 0 if p['q'].get('type', 'choice') == 'choice' else 2})
    print('trainable sequences: %d (skipped %d)' % (len(data), skipped))

    # ---- the teacher logits: precompute once, cache ----
    tcache = args.teacher_cache
    if os.path.exists(tcache):
        cache = torch.load(tcache)
        print('teacher logits loaded from %s (%d entries)' % (tcache, len(cache)))
    else:
        print('precomputing the teacher logits (%d forwards)...' % len(data))
        cache = []
        with torch.no_grad():
            for i, d in enumerate(data):
                x = teacher.encoder(d['ids'])
                x = teacher.head(x, d['kind'])
                logits = teacher.marker_logits(x, d['markers'])
                cache.append(logits.detach().clone())
                if (i + 1) % 200 == 0:
                    print('  %d/%d' % (i + 1, len(data)), flush=True)
        torch.save(cache, tcache)
        print('teacher logits cached to %s' % tcache)

    # ---- the student ----
    student = build_student(teacher, args.student_layers)
    trainable = [k for k in student.t
                 if k.startswith(('encoder.layers.', 'encoder.final_norm.weight',
                                  'head.layers.', 'scorer.', 'type_emb.'))]
    for k in student.t:
        student.t[k].requires_grad_(k in trainable)
    n_params = sum(student.t[k].numel() for k in trainable)
    print('trainable tensors: %d (%.1fM params)' % (len(trainable), n_params / 1e6))

    # the stratified 50/50 split (the same instrument as the campaign)
    by_type = {}
    for i, d in enumerate(data):
        by_type.setdefault(d['type'], []).append(i)
    train_idx, val_idx = set(), set()
    for t, idxs in by_type.items():
        random.shuffle(idxs)
        half = len(idxs) // 2
        train_idx.update(idxs[:half])
        val_idx.update(idxs[half:])
    print('split: %d train / %d val' % (len(train_idx), len(val_idx)))

    def student_logits(d):
        x = student.encoder(d['ids'])
        x = student.head(x, d['kind'])
        return student.marker_logits(x, d['markers'])

    def eval_argmax(indices):
        correct = {}
        total = {}
        with torch.no_grad():
            for i in indices:
                d = data[i]
                logits = student_logits(d)
                pick = int(torch.argmax(logits))
                t = d['type']
                total[t] = total.get(t, 0) + 1
                correct[t] = correct.get(t, 0) + (1 if pick == d['label'] else 0)
        return correct, total

    # ---- the training ----
    opt = torch.optim.AdamW([student.t[k] for k in trainable],
                            lr=args.lr, weight_decay=args.wd)
    order = sorted(train_idx)
    best = {'acc': -1, 'state': None}
    T = args.kd_T
    alpha = args.kd_alpha
    for epoch in range(args.epochs):
        random.shuffle(order)
        student.train()
        tot_loss = tot_kd = tot_ce = 0.0
        for i in order:
            d = data[i]
            logits = student_logits(d)
            t_logits = cache[i]
            # the KD loss: KL(softmax(s/T) || softmax(t/T)), both over the options
            log_p = torch.log_softmax(logits / T, dim=-1)
            q = torch.softmax(t_logits / T, dim=-1)
            kd = torch.nn.functional.kl_div(log_p, q, reduction='batchmean') * (T * T)
            ce = torch.nn.functional.cross_entropy(logits[None], torch.tensor([d['label']]))
            loss = alpha * kd + (1 - alpha) * ce
            opt.zero_grad()
            loss.backward()
            opt.step()
            tot_loss += float(loss.detach())
            tot_kd += float(kd.detach())
            tot_ce += float(ce.detach())
        c, t = eval_argmax(val_idx)
        acc = sum(c.values()) / max(1, sum(t.values()))
        print('epoch %d: loss %.4f (kd %.4f ce %.4f)  val acc %.0f%% (%d/%d)' % (
            epoch, tot_loss / len(order), tot_kd / len(order), tot_ce / len(order),
            100 * acc, sum(c.values()), sum(t.values())), flush=True)
        if acc > best['acc']:
            best['acc'] = acc
            best['state'] = {k: student.t[k].detach().clone() for k in trainable}
    for k, v in best['state'].items():
        student.t[k] = v
    c1, t1 = eval_argmax(val_idx)
    print()
    print('AFTER (val, best epoch):')
    for t in sorted(t1):
        print('  %-10s %2d/%2d (%.0f%%)' % (t, c1.get(t, 0), t1[t], 100 * c1.get(t, 0) / t1[t]))
    print('  overall    %d/%d (%.0f%%)' % (sum(c1.values()), sum(t1.values()),
                                           100 * sum(c1.values()) / max(1, sum(t1.values()))))
    # the teacher's own val accuracy for the same split (the reference line)
    with torch.no_grad():
        t_ok = sum(1 for i in val_idx if int(torch.argmax(cache[i])) == data[i]['label'])
    print('  teacher on the same val split: %d/%d (%.0f%%)' % (t_ok, len(val_idx), 100 * t_ok / max(1, len(val_idx))))
    if args.out:
        from safetensors.torch import save_file
        save_file({k: v.to(torch.float16) for k, v in best['state'].items()}, args.out)
        print('wrote %s' % args.out)


if __name__ == '__main__':
    main()
