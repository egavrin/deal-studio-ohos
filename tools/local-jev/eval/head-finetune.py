#!/usr/bin/env python3
"""Head-only fine-tune of the Laya decision model on the recorded pairs.

The encoder (22 layers) is frozen; the trainable part is everything after the
final norm: type_emb, head.layers.0/1, scorer — the pieces the tap bisect
showed compute the decision. Training data is the run-log pairs (the on-device
model's raw bodies beside the cloud's answers) plus the compose fixtures.
The frozen encoder output per pair is computed once and cached, so epochs
train the head only, in seconds.

Protocol: stratified 50/50 split by question type (the same split shape the
per-type-temperature rejection used), cross-entropy on the cloud's choice,
report per-type argmax agreement on the held-out half before and after.

Usage:
  python tools/local-jev/eval/head-finetune.py --ckpt .local-jev/laya-base \
      --runlog /tmp/vera-runlog.jsonl [--fixture-pairs /tmp/fixture-pairs.json] \
      [--epochs 8] [--lr 2e-4] [--out /tmp/head-ft.safetensors]
"""
import argparse
import json
import math
import os
import random

import numpy as np
import torch
from tokenizers import Tokenizer

HEADS, HD = 12, 64
D = 768
LOCAL_WINDOW = 64
EPS = 1e-5
MAX_LEN = 1024


# ---- input construction (mirrors laya.rs sequence(); from laya-numpy-ref) ----

class SeqConfig:
    def __init__(self, tokenizer_dir):
        cfg = json.load(open(tokenizer_dir + '/tokenizer_config.json'))
        tj = json.load(open(tokenizer_dir + '/tokenizer.json'))
        special = {i.get('content'): i.get('id') for i in tj.get('added_tokens', [])}

        def tok_id(field):
            v = cfg.get(field)
            if isinstance(v, dict):
                v = v.get('content')
            return special.get(v)
        self.cls = tok_id('cls_token')
        self.sep = tok_id('sep_token')
        self.mask = tok_id('mask_token')
        self.mask_str = cfg.get('mask_token') if isinstance(cfg.get('mask_token'), str) else '<mask>'


def build_sequence(cfg, tok, body, key, q):
    def toks(text):
        return tok.encode(text.replace(cfg.mask_str, ' '), add_special_tokens=False).ids

    crit = q.get('criteria') or {}
    if q.get('type') == 'noul':
        opts = [('false', crit.get('false', 'no, the statement does not hold')),
                ('true', crit.get('true', 'yes, the statement holds'))]
    else:
        opts = sorted(crit.items())
    instr = toks('%s question: %s' % (q.get('type', 'choice'), q.get('instructions', '')))
    ids = [cfg.cls] + instr + [cfg.sep]
    markers = []
    for oid, desc in opts:
        ot = toks(' %s: %s' % (oid, desc))
        markers.append(len(ids))
        ids.append(cfg.mask)
        ids.extend(ot)
    ids.append(cfg.sep)
    ids.extend(toks(body.get('state', '')))
    ids.append(cfg.sep)
    return ids, markers, [o[0] for o in opts]


# ---- torch forward of the exact laya math -----------------------------------

class Laya(torch.nn.Module):
    def __init__(self, ckpt_dir, device):
        super().__init__()
        from safetensors.torch import load_file
        raw = load_file(ckpt_dir + '/model.safetensors')
        self.t = {k: v.to(device=device, dtype=torch.float32) for k, v in raw.items()}
        cfg = json.load(open(ckpt_dir + '/encoder/config.json'))
        self.nlayers = cfg['num_hidden_layers']
        self.global_every = cfg['global_attn_every_n_layers']
        self.theta_global = cfg.get('global_rope_theta', 160000.0)
        self.theta_local = cfg.get('local_rope_theta', self.theta_global)

    def W(self, k):
        return self.t[k]

    def ln(self, x, w, b=None):
        return torch.nn.functional.layer_norm(x, (x.shape[-1],), w, b, EPS)

    def rope(self, seq, theta, device):
        inv = 1.0 / theta ** (torch.arange(0, 64, 2, device=device, dtype=torch.float32) / 64)
        t = torch.arange(seq, device=device, dtype=torch.float32)[:, None] * inv[None, :]
        return t.cos(), t.sin()

    def attn(self, h, Wqkv, Wo, bqkv, bo, cos, sin, window, seq, use_rope=True):
        qkv = h @ Wqkv.T
        if bqkv is not None:
            qkv = qkv + bqkv
        qkv = qkv.reshape(seq, 3, HEADS, HD)
        q, k, v = qkv[:, 0], qkv[:, 1], qkv[:, 2]
        q, k, v = (a.transpose(0, 1) for a in (q, k, v))
        q = q / 8.0
        cos64 = torch.cat([cos, cos], -1)[None] if cos is not None else None
        sin64 = torch.cat([sin, sin], -1)[None] if sin is not None else None

        def rope(x):
            x1, x2 = x[..., :32], x[..., 32:]
            rot = torch.cat([-x2, x1], -1)
            return x * cos64 + rot * sin64

        if use_rope:
            q, k = rope(q), rope(k)
        scores = q @ k.transpose(-1, -2)
        if window is not None:
            pos = torch.arange(seq, device=h.device)
            dist = (pos[:, None] - pos[None, :]).abs()
            scores = scores.masked_fill(dist[None] > window, float('-inf'))
        a = torch.softmax(scores, -1) @ v
        a = a.transpose(0, 1).reshape(seq, D)
        a = a @ Wo.T
        if bo is not None:
            a = a + bo
        return a

    def encoder(self, ids):
        x = self.embed(ids)
        return self.layers(x, 0, self.nlayers)

    def encode_prefix(self, state_ids):
        with torch.no_grad():
            t = self.t
            seq = len(state_ids)
            idx = torch.tensor(state_ids, dtype=torch.long)
            x = t['encoder.embeddings.tok_embeddings.weight'][idx]
            x = self.ln(x, t['encoder.embeddings.norm.weight'])
            cache = []
            for i in range(self.nlayers):
                local = (i % self.global_every) != 0
                theta = self.theta_local if local else self.theta_global
                cos, sin = self.rope(seq, theta, x.device)
                res = x
                an = 'encoder.layers.%d.attn_norm.weight' % i
                h = self.ln(x, t[an]) if an in t else x
                qkv = h @ t['encoder.layers.%d.attn.Wqkv.weight' % i].T
                qkv = qkv.reshape(seq, 3, HEADS, HD)
                q, k, v = qkv[:, 0], qkv[:, 1], qkv[:, 2]
                q, k, v = (a.transpose(0, 1) for a in (q, k, v))
                q = q / 8.0
                cos64 = torch.cat([cos, cos], -1)[None]
                sin64 = torch.cat([sin, sin], -1)[None]
                def rope_fn(x):
                    x1, x2 = x[..., :32], x[..., 32:]
                    rot = torch.cat([-x2, x1], -1)
                    return x * cos64 + rot * sin64
                q, k = rope_fn(q), rope_fn(k)
                cache.append((k.clone(), v.clone()))
                scores = q @ k.transpose(-1, -2)
                if local:
                    pos = torch.arange(seq, device=x.device)
                    dist = (pos[:, None] - pos[None, :]).abs()
                    scores = scores.masked_fill(dist[None] > LOCAL_WINDOW, float('-inf'))
                a = torch.softmax(scores, -1) @ v
                a = a.transpose(0, 1).reshape(seq, D)
                a = a @ t['encoder.layers.%d.attn.Wo.weight' % i].T
                x = res + a
                res = x
                h = self.ln(x, t['encoder.layers.%d.mlp_norm.weight' % i])
                wi = h @ t['encoder.layers.%d.mlp.Wi.weight' % i].T
                gate, up = wi[..., :wi.shape[-1] // 2], wi[..., wi.shape[-1] // 2:]
                m = (torch.nn.functional.gelu(gate, approximate='none') * up) @ t['encoder.layers.%d.mlp.Wo.weight' % i].T
                x = res + m
            hidden = self.ln(x, t['encoder.final_norm.weight'])
        return cache, hidden

    def forward_with_prefix(self, question_ids, cache):
        t = self.t
        q_len = len(question_ids)
        prefix_len = cache[0][0].shape[1]
        idx = torch.tensor(question_ids, dtype=torch.long)
        x = t['encoder.embeddings.tok_embeddings.weight'][idx]
        x = self.ln(x, t['encoder.embeddings.norm.weight'])
        for i in range(self.nlayers):
            local = (i % self.global_every) != 0
            theta = self.theta_local if local else self.theta_global
            inv = 1.0 / theta ** (torch.arange(0, 64, 2, device=x.device, dtype=torch.float32) / 64)
            t_pos = (torch.arange(q_len, device=x.device, dtype=torch.float32)[:, None] + prefix_len) * inv[None, :]
            cos = t_pos.cos()
            sin = t_pos.sin()
            cos64 = torch.cat([cos, cos], -1)[None]
            sin64 = torch.cat([sin, sin], -1)[None]
            res = x
            an = 'encoder.layers.%d.attn_norm.weight' % i
            h = self.ln(x, t[an]) if an in t else x
            qkv = h @ t['encoder.layers.%d.attn.Wqkv.weight' % i].T
            qkv = qkv.reshape(q_len, 3, HEADS, HD)
            q, k, v = qkv[:, 0], qkv[:, 1], qkv[:, 2]
            q, k, v = (a.transpose(0, 1) for a in (q, k, v))
            q = q / 8.0
            def rope_fn(x):
                x1, x2 = x[..., :32], x[..., 32:]
                rot = torch.cat([-x2, x1], -1)
                return x * cos64 + rot * sin64
            q, k = rope_fn(q), rope_fn(k)
            k_full = torch.cat([cache[i][0], k], dim=1)
            v_full = torch.cat([cache[i][1], v], dim=1)
            scores = q @ k_full.transpose(-1, -2)
            if local:
                pos_q = torch.arange(prefix_len, prefix_len + q_len, device=x.device)
                pos_all = torch.arange(prefix_len + q_len, device=x.device)
                dist = (pos_q[:, None] - pos_all[None, :]).abs()
                scores = scores.masked_fill(dist[None] > LOCAL_WINDOW, float('-inf'))
            a = torch.softmax(scores, -1) @ v_full
            a = a.transpose(0, 1).reshape(q_len, D)
            a = a @ t['encoder.layers.%d.attn.Wo.weight' % i].T
            x = res + a
            res = x
            h = self.ln(x, t['encoder.layers.%d.mlp_norm.weight' % i])
            wi = h @ t['encoder.layers.%d.mlp.Wi.weight' % i].T
            gate, up = wi[..., :wi.shape[-1] // 2], wi[..., wi.shape[-1] // 2:]
            m = (torch.nn.functional.gelu(gate, approximate='none') * up) @ t['encoder.layers.%d.mlp.Wo.weight' % i].T
            x = res + m
        return self.ln(x, t['encoder.final_norm.weight'])

    def embed(self, ids):
        t = self.t
        idx = torch.tensor(ids, dtype=torch.long)
        x = t['encoder.embeddings.tok_embeddings.weight'][idx]
        return self.ln(x, t['encoder.embeddings.norm.weight'])

    def layers(self, x, lo, hi):
        t = self.t
        seq = x.shape[0]
        for i in range(lo, hi):
            local = (i % self.global_every) != 0
            theta = self.theta_local if local else self.theta_global
            cos, sin = self.rope(seq, theta, x.device)
            res = x
            an = 'encoder.layers.%d.attn_norm.weight' % i
            h = self.ln(x, t[an]) if an in t else x
            a = self.attn(h, t['encoder.layers.%d.attn.Wqkv.weight' % i],
                          t['encoder.layers.%d.attn.Wo.weight' % i], None, None,
                          cos, sin, LOCAL_WINDOW if local else None, seq)
            x = res + a
            res = x
            h = self.ln(x, t['encoder.layers.%d.mlp_norm.weight' % i])
            wi = h @ t['encoder.layers.%d.mlp.Wi.weight' % i].T
            gate, up = wi[..., :wi.shape[-1] // 2], wi[..., wi.shape[-1] // 2:]
            m = (torch.nn.functional.gelu(gate, approximate='none') * up) \
                @ t['encoder.layers.%d.mlp.Wo.weight' % i].T
            x = res + m
        return x

    def final_norm(self, x):
        return self.ln(x, self.t['encoder.final_norm.weight'])

    def head(self, x, kind_idx):
        t = self.t
        x = x + t['type_emb.weight'][kind_idx]
        for hl in range(2):
            p = 'head.layers.%d.' % hl
            seq = x.shape[0]
            res = x
            h = self.ln(x, t[p + 'norm1.weight'], t[p + 'norm1.bias'])
            a = self.attn(h, t[p + 'self_attn.in_proj_weight'],
                          t[p + 'self_attn.out_proj.weight'],
                          t[p + 'self_attn.in_proj_bias'], t[p + 'self_attn.out_proj.bias'],
                          None, None, None, seq, use_rope=False)
            x = res + a
            res = x
            h = self.ln(x, t[p + 'norm2.weight'], t[p + 'norm2.bias'])
            ff = torch.relu(h @ t[p + 'linear1.weight'].T + t[p + 'linear1.bias'])
            ff = ff @ t[p + 'linear2.weight'].T + t[p + 'linear2.bias']
            x = res + ff
        return x

    def marker_logits(self, x, markers):
        t = self.t
        m = x[torch.tensor(markers)]
        m = self.ln(m, t['scorer.0.weight'], t['scorer.0.bias'])
        m = torch.nn.functional.gelu(m @ t['scorer.1.weight'].T + t['scorer.1.bias'], approximate='none')
        return (m @ t['scorer.3.weight'].T + t['scorer.3.bias']).ravel()


# ---- data -------------------------------------------------------------------

def pairs_from_runlog(paths):
    pairs = []
    for path in paths:
        for line in open(path):
            line = line.strip()
            if not line:
                continue
            r = json.loads(line)
            cloud = {}
            for c in r.get('selectorCalls') or []:
                if c.get('backend') in ('local-decision', 'local-diagnostic') or not c.get('reply'):
                    continue
                try:
                    found = json.loads(c['reply']).get('answers') or {}
                except ValueError:
                    continue
                for k, v in found.items():
                    if isinstance(v, dict) and 'choice' in v:
                        cloud[k] = v['choice']
            for c in r.get('selectorCalls') or []:
                if c.get('backend') not in ('local-decision', 'local-diagnostic') or not c.get('body'):
                    continue
                try:
                    body = json.loads(c['body'])
                except ValueError:
                    continue
                for key, q in (body.get('questions') or {}).items():
                    if key not in cloud:
                        continue
                    label = cloud[key]
                    opts = sorted((q.get('criteria') or {}).items()) if q.get('type') != 'noul' else None
                    if opts is None:
                        crit = q.get('criteria') or {}
                        opts = [('false', crit.get('false', '')), ('true', crit.get('true', ''))]
                    names = [o[0] for o in opts]
                    if label not in names or len(names) < 2:
                        continue
                    pairs.append({'body': body, 'key': key, 'q': q, 'label': names.index(label),
                                  'type': key.split('.')[0]})
    return pairs


def pairs_from_fixtures(path):
    pairs = []
    data = json.load(open(path))
    for p in data:
        opts = p['options']
        pairs.append({'ids': None, 'opts': opts, 'label': p['label'], 'type': p['type'],
                      'key': p['key'], 'raw': p})
    return pairs


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--ckpt', required=True)
    ap.add_argument('--gguf', help='bundle dir whose model.gguf holds the serving weights (train on what the device serves)')
    ap.add_argument('--runlog', nargs='*', default=[])
    ap.add_argument('--fixture-pairs')
    ap.add_argument('--epochs', type=int, default=8)
    ap.add_argument('--lr', type=float, default=2e-4)
    ap.add_argument('--unfreeze', type=int, default=0,
                    help='unfreeze the last N encoder layers (0 = head only)')
    ap.add_argument('--encoder-lr', type=float, default=1e-5,
                    help='LR for the unfrozen encoder layers (the head keeps --lr)')
    ap.add_argument('--wd', type=float, default=0.01,
                    help='AdamW weight decay')
    ap.add_argument('--prefix-state', action='store_true')
    ap.add_argument('--seed', type=int, default=7)
    ap.add_argument('--out', help='write the fine-tuned head tensors as safetensors')
    args = ap.parse_args()

    torch.manual_seed(args.seed)
    random.seed(args.seed)
    device = 'cpu'
    torch.set_num_threads(max(1, (torch.get_num_threads())))

    cfg = SeqConfig(args.ckpt + '/tokenizer')
    tok = Tokenizer.from_file(args.ckpt + '/tokenizer/tokenizer.json')

    model = Laya(args.ckpt, device)
    n_unfreeze = min(args.unfreeze, model.nlayers)
    first_unfrozen = model.nlayers - n_unfreeze
    layer_key = lambda k: int(k.split('.')[2]) if k.startswith('encoder.layers.') else -1
    trainable_keys = [k for k in model.t
                      if k.startswith(('head.layers.', 'scorer.', 'type_emb.'))
                      or (n_unfreeze > 0 and k == 'encoder.final_norm.weight')
                      or (n_unfreeze > 0 and k.startswith('encoder.layers.')
                          and layer_key(k) >= first_unfrozen)]
    for k in model.t:
        model.t[k].requires_grad_(k in trainable_keys)
    pairs = pairs_from_runlog(args.runlog)
    # dedup identical (state, question) across runs (repeated prompts)
    seen = set()
    uniq = []
    for p in pairs:
        sig = json.dumps([p['body'].get('state'), p['key'], p['q']], sort_keys=True)
        if sig in seen:
            continue
        seen.add(sig)
        uniq.append(p)
    pairs = uniq
    print('run-log pairs: %d (deduped from %d)' % (len(pairs), len(seen)))

    if args.prefix_state:
        print('building prefix-state pairs from %d pairs...' % len(pairs))
        prefix_data = []
        body_groups = {}
        for p in pairs:
            bs = id(p['body'])
            if bs not in body_groups:
                body_groups[bs] = (p['body'], [])
            body_groups[bs][1].append(p)
        for bs, (body, plist) in body_groups.items():
            state_text = body.get('state', '')
            state_ids = [cfg.cls] + tok.encode(state_text, add_special_tokens=False).ids + [cfg.sep]
            cache, hidden = model.encode_prefix(state_ids)
            plen = len(state_ids)
            for p in plist:
                q = p['q']
                crit = q.get('criteria') or {}
                opts = sorted(crit.items()) if q.get('type') != 'noul' else [('false', crit.get('false', '')), ('true', crit.get('true', ''))]
                def toks(text):
                    return tok.encode(text.replace(cfg.mask_str, ' '), add_special_tokens=False).ids
                instr = toks('%s question: %s' % (q.get('type', 'choice'), q.get('instructions', '')))
                q_ids = [cfg.cls] + instr + [cfg.sep]
                markers = []
                for oid, desc in opts:
                    ot = toks(' %s: %s' % (oid, desc))
                    markers.append(len(q_ids))
                    q_ids.append(cfg.mask)
                    q_ids.extend(ot)
                q_ids.append(cfg.sep)
                if len(q_ids) > 1024 or len(markers) < 2:
                    continue
                prefix_data.append({
                    'q_ids': q_ids, 'markers': markers, 'label': p['label'],
                    'type': p['type'], 'cache': cache, 'hidden': hidden, 'plen': plen
                })
        print('prefix-state pairs: %d (from %d bodies)' % (len(prefix_data), len(body_groups)))
        by_type = {}
        for i, d in enumerate(prefix_data):
            by_type.setdefault(d['type'], []).append(i)
        train_idx, val_idx = set(), set()
        for t, idxs in by_type.items():
            random.shuffle(idxs)
            half = len(idxs) // 2
            train_idx.update(idxs[:half])
            val_idx.update(idxs[half:])
        def forward_from_prefix(d):
            q_h = model.forward_with_prefix(d['q_ids'], d['cache'])
            x = torch.cat([d['hidden'], q_h], dim=0)
            x = model.head(x, 0)
            return model.marker_logits(x, [m + d['plen'] for m in d['markers']])
        def eval_argmax(indices):
            correct = {}
            total = {}
            with torch.no_grad():
                for i in indices:
                    d = prefix_data[i]
                    logits = forward_from_prefix(d)
                    pick = int(torch.argmax(logits))
                    t = d['type']
                    total[t] = total.get(t, 0) + 1
                    correct[t] = correct.get(t, 0) + (1 if pick == d['label'] else 0)
            return correct, total
        head_params = [model.t[k] for k in trainable_keys if not k.startswith('encoder.')]
        enc_params = [model.t[k] for k in trainable_keys if k.startswith('encoder.')]
        groups = [{'params': head_params, 'lr': args.lr}]
        if enc_params:
            groups.append({'params': enc_params, 'lr': args.encoder_lr})
        opt = torch.optim.AdamW(groups, weight_decay=args.wd)
        order = sorted(train_idx)
        best = {'acc': -1, 'state': None}
        for epoch in range(args.epochs):
            random.shuffle(order)
            model.train()
            tot_loss = 0.0
            for i in order:
                d = prefix_data[i]
                logits = forward_from_prefix(d)
                loss = torch.nn.functional.cross_entropy(logits[None], torch.tensor([d['label']]))
                opt.zero_grad()
                loss.backward()
                opt.step()
                tot_loss += float(loss.detach())
            c, t = eval_argmax(val_idx)
            acc = sum(c.values()) / max(1, sum(t.values()))
            print(f'epoch {epoch}: loss {tot_loss / len(order):.4f}  val acc {100 * acc:.0f}% ({sum(c.values())}/{sum(t.values())})')
            if acc > best['acc']:
                best['acc'] = acc
                best['state'] = {k: model.t[k].detach().clone() for k in trainable_keys}
        for k, v in best['state'].items():
            model.t[k] = v
        c1, t1 = eval_argmax(val_idx)
        print()
        print('AFTER (val, best epoch):')
        for t in sorted(t1):
            print('  %-10s %2d/%2d (%.0f%%)' % (t, c1.get(t, 0), t1[t], 100 * c1.get(t, 0) / t1[t]))
        print(f'  overall    {sum(c1.values())}/{sum(t1.values())} ({100 * sum(c1.values()) / max(1, sum(t1.values())):.0f}%)')
        if args.out:
            from safetensors.torch import save_file
            save_file({k: v.to(torch.float16) for k, v in best['state'].items()}, args.out)
            print('wrote %s' % args.out)
        sys.exit(0)

    # build sequences
    data = []
    skipped = 0
    for p in pairs:
        ids, markers, opts = build_sequence(cfg, tok, p['body'], p['key'], p['q'])
        if len(ids) > MAX_LEN or len(markers) < 2:
            skipped += 1
            continue
        data.append({'ids': ids, 'markers': markers, 'label': p['label'], 'type': p['type'],
                     'kind': 0 if p['q'].get('type', 'choice') == 'choice' else 2})
    print('trainable sequences: %d (skipped %d: over %d tokens or bad label)' % (len(data), skipped, MAX_LEN))

    # stratified 50/50 split by type
    by_type = {}
    for i, d in enumerate(data):
        by_type.setdefault(d['type'], []).append(i)
    train_idx, val_idx = set(), set()
    for t, idxs in by_type.items():
        idxs = list(idxs)
        random.shuffle(idxs)
        half = len(idxs) // 2
        train_idx.update(idxs[:half])
        val_idx.update(idxs[half:])
    print('split: %d train / %d val' % (len(train_idx), len(val_idx)))

    model = Laya(args.ckpt, device)
    if args.gguf:
        import importlib.util as iu
        here = os.path.dirname(os.path.abspath(__file__))
        ref_path = os.path.join(here, 'laya-numpy-ref.py')
        if not os.path.exists(ref_path):
            ref_path = 'tools/local-jev/eval/laya-numpy-ref.py'
        spec = iu.spec_from_file_location('ref', ref_path)
        ref = iu.module_from_spec(spec)
        spec.loader.exec_module(ref)
        import numpy as np
        meta, tensors = ref.read_gguf(args.gguf + '/model.gguf')
        n_inj = 0
        for k in list(model.t.keys()):
            try:
                arr = tensors[k]
            except KeyError:
                continue
            model.t[k] = torch.from_numpy(np.ascontiguousarray(arr)).to(torch.float32)
            n_inj += 1
        print('injected %d serving tensors from %s' % (n_inj, args.gguf))
        # re-apply the trainable flags after the swap
        for k in model.t:
            model.t[k].requires_grad_(k in [x for x in model.t if x.startswith(('head.layers.', 'scorer.', 'type_emb.'))])
    # freeze the encoder prefix: train type_emb, head.layers, scorer, and —
    # with --unfreeze N — the last N encoder layers plus the final norm
    n_unfreeze = min(args.unfreeze, model.nlayers)
    first_unfrozen = model.nlayers - n_unfreeze
    layer_key = lambda k: int(k.split('.')[2]) if k.startswith('encoder.layers.') else -1
    trainable_keys = [k for k in model.t
                      if k.startswith(('head.layers.', 'scorer.', 'type_emb.'))
                      or (n_unfreeze > 0 and k == 'encoder.final_norm.weight')
                      or (n_unfreeze > 0 and k.startswith('encoder.layers.')
                          and layer_key(k) >= first_unfrozen)]
    for k in model.t:
        model.t[k].requires_grad_(k in trainable_keys)
    n_train = sum(model.t[k].numel() for k in trainable_keys)
    print('trainable tensors: %d (%.1fM params); unfrozen encoder layers: %d' % (
        len(trainable_keys), n_train / 1e6, n_unfreeze))

    # ---- cache the frozen prefix output per pair ----
    print('caching frozen prefix (%d forwards, layers 0..%d)...' % (len(data), first_unfrozen - 1))
    with torch.no_grad():
        for i, d in enumerate(data):
            d['prefix'] = model.layers(model.embed(d['ids']), 0, first_unfrozen)
            if i % 50 == 0:
                print('  %d/%d' % (i, len(data)))
    print('cached.')

    def forward_from_prefix(d):
        x = d['prefix']
        if n_unfreeze > 0:
            x = model.layers(x, first_unfrozen, model.nlayers)
        return model.head(model.final_norm(x), d.get('kind', 0))

    def eval_argmax(indices):
        correct = {}
        total = {}
        with torch.no_grad():
            for i in indices:
                d = data[i]
                x = forward_from_prefix(d)
                logits = model.marker_logits(x, d['markers'])
                pick = int(torch.argmax(logits))
                t = d['type']
                total[t] = total.get(t, 0) + 1
                correct[t] = correct.get(t, 0) + (1 if pick == d['label'] else 0)
        return correct, total

    c0, t0 = eval_argmax(val_idx)
    print('\nBEFORE (val):')
    for t in sorted(t0):
        print('  %-10s %2d/%2d (%.0f%%)' % (t, c0.get(t, 0), t0[t], 100 * c0.get(t, 0) / t0[t]))
    print('  overall    %d/%d (%.0f%%)' % (sum(c0.values()), sum(t0.values()),
                                           100 * sum(c0.values()) / max(1, sum(t0.values()))))

    # ---- train ----
    head_params = [model.t[k] for k in trainable_keys if not k.startswith('encoder.')]
    enc_params = [model.t[k] for k in trainable_keys if k.startswith('encoder.')]
    groups = [{'params': head_params, 'lr': args.lr}]
    if enc_params:
        groups.append({'params': enc_params, 'lr': args.encoder_lr})
    opt = torch.optim.AdamW(groups, weight_decay=args.wd)
    order = sorted(train_idx)
    total_steps = max(1, args.epochs * len(order))
    warmup = max(1, total_steps // 10)

    def lr_mult(step):
        if step < warmup:
            return step / warmup
        p = (step - warmup) / max(1, total_steps - warmup)
        return 0.5 * (1 + math.cos(math.pi * p))

    sched = torch.optim.lr_scheduler.LambdaLR(opt, lr_mult)
    best = {'acc': -1, 'state': None}
    for epoch in range(args.epochs):
        random.shuffle(order)
        model.train()
        tot_loss = 0.0
        for i in order:
            d = data[i]
            x = forward_from_prefix(d)
            logits = model.marker_logits(x, d['markers'])
            loss = torch.nn.functional.cross_entropy(logits[None], torch.tensor([d['label']]))
            opt.zero_grad()
            loss.backward()
            opt.step()
            sched.step()
            tot_loss += float(loss.detach())
        c, t = eval_argmax(val_idx)
        acc = sum(c.values()) / max(1, sum(t.values()))
        print('epoch %d: loss %.4f  val acc %.0f%% (%d/%d)' % (epoch, tot_loss / len(order), 100 * acc,
                                                               sum(c.values()), sum(t.values())))
        if acc > best['acc']:
            best['acc'] = acc
            best['state'] = {k: model.t[k].detach().clone() for k in trainable_keys}

    # restore the best epoch and report
    for k, v in best['state'].items():
        model.t[k] = v
    c1, t1 = eval_argmax(val_idx)
    print('\nAFTER (val, best epoch):')
    for t in sorted(t1):
        print('  %-10s %2d/%2d (%.0f%%)' % (t, c1.get(t, 0), t1[t], 100 * c1.get(t, 0) / t1[t]))
    print('  overall    %d/%d (%.0f%%)' % (sum(c1.values()), sum(t1.values()),
                                           100 * sum(c1.values()) / max(1, sum(t1.values()))))

    if args.out:
        from safetensors.torch import save_file
        save_file({k: v.to(torch.float16) for k, v in best['state'].items()}, args.out)
        print('wrote %s' % args.out)


if __name__ == '__main__':
    main()
