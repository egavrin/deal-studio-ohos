#!/usr/bin/env python3
"""Fixture pairs for the refit: free labelled data from the host eval.

The compose fixtures (`tools/vera-harness/compose/<name>/`) carry recorded
cloud answers; the local model's per-option logits for the same bodies can be
computed offline with the numpy reference (which matches candle to
0.03-0.1). This emits the same pair records `runlog-calibrate.py` consumes,
so the fixtures merge with the run-log pairs and grow the refit set without
any phone time.

Usage:
  python tools/local-jev/eval/fixture-pairs.py [--bundle .local-jev/bundle-q4] \
      [--bodies /tmp/eval/bodies] [--cloud /tmp/eval/cloud] [--out pairs.json]
"""
import argparse
import json
import os

import numpy as np


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--bundle', default='.local-jev/bundle-q4')
    ap.add_argument('--bodies', default='/tmp/eval/bodies',
                    help='directory of Jev bodies (build-bodies.js output)')
    ap.add_argument('--cloud', default='/tmp/eval/cloud',
                    help='directory of recorded cloud answers')
    ap.add_argument('--out', help='write the pairs as JSON')
    args = ap.parse_args()

    import importlib.util
    import sys
    here = os.path.dirname(os.path.abspath(__file__))
    spec = importlib.util.spec_from_file_location('laya_numpy_ref',
                                                  os.path.join(here, 'laya-numpy-ref.py'))
    ref = importlib.util.module_from_spec(spec)
    sys.modules['laya_numpy_ref'] = ref
    spec.loader.exec_module(ref)
    from tokenizers import Tokenizer

    model = ref.Model(args.bundle)
    tok = Tokenizer.from_file(args.bundle + '/tokenizer.json')
    pairs = []
    for name in sorted(os.listdir(args.bodies)):
        if not name.endswith('.json'):
            continue
        cloud_path = os.path.join(args.cloud, name)
        if not os.path.exists(cloud_path):
            continue
        body = json.load(open(os.path.join(args.bodies, name)))
        answers = json.load(open(cloud_path)).get('answers') or {}
        for key, q in body.get('questions', {}).items():
            answer = answers.get(key)
            if not isinstance(answer, dict) or 'choice' not in answer:
                continue
            ids, markers, opts = ref.build_sequence(model, tok, body, key, q)
            if len(ids) > 192 or len(opts) < 2:
                continue
            if answer['choice'] not in opts:
                continue
            hidden = model.forward(ids, q.get('type', 'choice'))
            logits = model.marker_logits(hidden, markers)
            label = opts.index(answer['choice'])
            pairs.append({
                'type': key.split('.')[0], 'key': key, 'source': name[:-5],
                'options': opts, 'logits': [float(x) for x in logits],
                'argmax': int(np.argmax(logits)) == label,
                'label': label,
            })
    print('fixture pairs: %d (types: %s)' % (
        len(pairs), {t: sum(1 for p in pairs if p['type'] == t)
                     for t in sorted({p['type'] for p in pairs})}))
    if args.out:
        with open(args.out, 'w', encoding='utf-8') as stream:
            json.dump(pairs, stream, indent=1)
        print('wrote %s' % args.out)


if __name__ == '__main__':
    main()
