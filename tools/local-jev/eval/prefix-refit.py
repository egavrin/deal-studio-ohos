import importlib.util, json, glob, ast, os, sys
import numpy as np
from tokenizers import Tokenizer

spec = importlib.util.spec_from_file_location('ref', 'tools/local-jev/eval/laya-numpy-ref.py')
ref = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ref)

def rope_tables_offset(seq, theta, offset):
    inv = 1.0 / theta ** (np.arange(0, 64, 2, dtype=np.float32) / 64)
    t = (np.arange(seq, dtype=np.float32)[:, None] + offset) * inv[None, :]
    return np.cos(t), np.sin(t)

def encode_prefix(model, state_ids):
    t = model.t; seq = len(state_ids)
    x = t['encoder.embeddings.tok_embeddings.weight'][np.asarray(state_ids)]
    x = ref.ln(x, t['encoder.embeddings.norm.weight'])
    cache = []
    for i in range(model.nlayers):
        local = (i % model.global_every) != 0
        theta = model.theta_local if local else model.theta_global
        cos, sin = ref.rope_tables(seq, theta)
        res = x
        an = 'encoder.layers.%d.attn_norm.weight' % i
        try: anw = t[an]
        except KeyError: h = x
        else: h = ref.ln(x, anw)
        qkv = h @ t['encoder.layers.%d.attn.Wqkv.weight' % i].T
        qkv = qkv.reshape(seq, 3, 12, 64)
        q, k, v = qkv[:, 0], qkv[:, 1], qkv[:, 2]
        q, k, v = (a.transpose(1, 0, 2) for a in (q, k, v))
        q = q / 8.0
        q = ref.apply_rope(q, cos, sin); k = ref.apply_rope(k, cos, sin)
        cache.append((k.copy(), v.copy()))
        scores = q @ k.transpose(0, 2, 1)
        if local:
            pos = np.arange(seq); dist = np.abs(pos[:, None] - pos[None, :])
            scores = np.where(dist > 64, -np.inf, scores)
        a = ref.softmax(scores, -1) @ v
        a = a.transpose(1, 0, 2).reshape(seq, 768)
        a = a @ t['encoder.layers.%d.attn.Wo.weight' % i].T
        x = res + a
        res = x
        h = ref.ln(x, t['encoder.layers.%d.mlp_norm.weight' % i])
        wi = h @ t['encoder.layers.%d.mlp.Wi.weight' % i].T
        gate, up = wi[..., :1152], wi[..., 1152:]
        m = (ref.gelu_erf(gate) * up) @ t['encoder.layers.%d.mlp.Wo.weight' % i].T
        x = res + m
    return cache, ref.ln(x, t['encoder.final_norm.weight'])

def forward_with_prefix(model, question_ids, cache):
    t = model.t
    q_len = len(question_ids); prefix_len = cache[0][0].shape[1]; total_len = prefix_len + q_len
    x = t['encoder.embeddings.tok_embeddings.weight'][np.asarray(question_ids)]
    x = ref.ln(x, t['encoder.embeddings.norm.weight'])
    for i in range(model.nlayers):
        local = (i % model.global_every) != 0
        theta = model.theta_local if local else model.theta_global
        cos, sin = rope_tables_offset(q_len, theta, prefix_len)
        res = x
        an = 'encoder.layers.%d.attn_norm.weight' % i
        try: anw = t[an]
        except KeyError: h = x
        else: h = ref.ln(x, anw)
        qkv = h @ t['encoder.layers.%d.attn.Wqkv.weight' % i].T
        qkv = qkv.reshape(q_len, 3, 12, 64)
        q, k, v = qkv[:, 0], qkv[:, 1], qkv[:, 2]
        q, k, v = (a.transpose(1, 0, 2) for a in (q, k, v))
        q = q / 8.0
        q = ref.apply_rope(q, cos, sin); k = ref.apply_rope(k, cos, sin)
        k_full = np.concatenate([cache[i][0], k], axis=1)
        v_full = np.concatenate([cache[i][1], v], axis=1)
        scores = q @ k_full.transpose(0, 2, 1)
        if local:
            pos_q = np.arange(prefix_len, prefix_len + q_len)
            pos_all = np.arange(total_len)
            dist = np.abs(pos_q[:, None] - pos_all[None, :])
            scores = np.where(dist > 64, -np.inf, scores)
        a = ref.softmax(scores, -1) @ v_full
        a = a.transpose(1, 0, 2).reshape(q_len, 768)
        a = a @ t['encoder.layers.%d.attn.Wo.weight' % i].T
        x = res + a
        res = x
        h = ref.ln(x, t['encoder.layers.%d.mlp_norm.weight' % i])
        wi = h @ t['encoder.layers.%d.mlp.Wi.weight' % i].T
        gate, up = wi[..., :1152], wi[..., 1152:]
        m = (ref.gelu_erf(gate) * up) @ t['encoder.layers.%d.mlp.Wo.weight' % i].T
        x = res + m
    return ref.ln(x, t['encoder.final_norm.weight'])

def run_head(model, x):
    t = model.t
    x = x + t['type_emb.weight'][0][None, :]
    for hl in range(2):
        p = 'head.layers.%d.' % hl
        seq = x.shape[0]; res = x
        h = ref.ln(x, t[p + 'norm1.weight'], t[p + 'norm1.bias'])
        qkv = h @ t[p + 'self_attn.in_proj_weight'].T + t[p + 'self_attn.in_proj_bias']
        qkv = qkv.reshape(seq, 3, 12, 64)
        q, k, v = qkv[:, 0], qkv[:, 1], qkv[:, 2]
        q, k, v = (a.transpose(1, 0, 2) for a in (q, k, v))
        q = q / 8.0
        a = ref.softmax(q @ k.transpose(0, 2, 1), -1) @ v
        a = a.transpose(1, 0, 2).reshape(seq, 768)
        a = a @ t[p + 'self_attn.out_proj.weight'].T + t[p + 'self_attn.out_proj.bias']
        x = res + a; res = x
        h = ref.ln(x, t[p + 'norm2.weight'], t[p + 'norm2.bias'])
        ff = np.maximum(h @ t[p + 'linear1.weight'].T + t[p + 'linear1.bias'], 0)
        ff = ff @ t[p + 'linear2.weight'].T + t[p + 'linear2.bias']
        x = res + ff
    return x

model = ref.Model('.local-jev/bundle-ft11-prefix')
tok = Tokenizer.from_file('.local-jev/bundle-ft11-prefix/tokenizer.json')
spec2 = importlib.util.spec_from_file_location('hf', 'tools/local-jev/eval/head-finetune.py')
hf = importlib.util.module_from_spec(spec2); spec2.loader.exec_module(hf)
cfg = hf.SeqConfig('.local-jev/laya-base/tokenizer')

pairs = hf.pairs_from_runlog(['/tmp/vera-runlog-grown8.jsonl', '/tmp/fixture-as-runlog.jsonl'])
print('pairs: %d' % len(pairs), flush=True)

records = []
body_cache_map = {}
for p in pairs:
    body_sig = id(p['body'])
    if body_sig not in body_cache_map:
        state_text = p['body'].get('state', '')
        state_ids = [cfg.cls] + tok.encode(state_text, add_special_tokens=False).ids + [cfg.sep]
        cache, hidden = encode_prefix(model, state_ids)
        body_cache_map[body_sig] = (cache, hidden, len(state_ids))
    cache, hidden, plen = body_cache_map[body_sig]
    q = p['q']
    crit = q.get('criteria') or {}
    if isinstance(crit, str): crit = ast.literal_eval(crit)
    opts = sorted(crit.items()) if q.get('type') != 'noul' else [('false', crit.get('false','')), ('true', crit.get('true',''))]
    def toks(text):
        return tok.encode(text.replace(cfg.mask_str, ' '), add_special_tokens=False).ids
    instr = toks('%s question: %s' % (q.get('type', 'choice'), q.get('instructions', '')))
    q_ids = [cfg.cls] + instr + [cfg.sep]; q_m = []
    for oid, desc in opts:
        ot = toks(' %s: %s' % (oid, desc))
        q_m.append(len(q_ids)); q_ids.append(cfg.mask); q_ids.extend(ot)
    q_ids.append(cfg.sep)
    if len(q_ids) > 1024 or len(q_m) < 2:
        continue
    q_h = forward_with_prefix(model, q_ids, cache)
    x = np.concatenate([hidden, q_h], axis=0)
    x_head = run_head(model, x)
    logits = model.marker_logits(x_head, [m + plen for m in q_m])
    lg = dict(zip([o[0] for o in opts], logits))
    scaled = {k: v / 2.2 for k, v in lg.items()}
    top = max(scaled.values())
    e = {k: pow(2.718281828, v - top) for k, v in scaled.items()}
    z = sum(e.values())
    probs = {k: v / z for k, v in e.items()}
    pick = max(probs, key=probs.get)
    records.append({'type': p['type'], 'pick': pick, 'conf': float(probs[pick]), 'correct': pick == p['label']})

print('processed: %d' % len(records), flush=True)
json.dump(records, open('/tmp/ft11-prefix-records.json', 'w'))

print()
print('=== the per-type refit (target >=90%% agreement, prefix layout)')
print('%-10s %5s %5s %8s   %s' % ('type', 'n', 'ok', 'thresh', 'served/ok-at-thresh'))
for t in sorted(set(r['type'] for r in records)):
    rs = [r for r in records if r['type'] == t]
    n = len(rs); ok = sum(1 for r in rs if r['correct'])
    best = None
    for th in [x / 20 for x in range(20)]:
        served = [r for r in rs if r['conf'] >= th]
        if not served: continue
        sok = sum(1 for r in served if r['correct'])
        if sok / len(served) >= 0.90 and (best is None or len(served) > best[2]):
            best = (th, sok, len(served))
    if best:
        print('%-10s %5d %5d %8.2f   %d/%d (%.0f%%)' % (t, n, ok, best[0], best[1], best[2], 100 * best[1] / best[2]))
    else:
        served_all = [r for r in rs if r['conf'] >= 0.0]
        print('%-10s %5d %5d %8s   cannot reach 90%% (all-served acc %.0f%%)' % (t, n, ok, '-', 100 * ok / max(1, n)))
