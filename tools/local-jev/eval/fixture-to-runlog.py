#!/usr/bin/env python3
"""Convert the compose fixtures into run-log-shaped records for training.

The fixtures (bodies + recorded cloud answers) already feed the threshold
refit via fixture-pairs.py; this emits them as run-log records so
head-finetune.py can train on them too -- 72 free labelled pairs, including
the weak types (expr, show) that the phone recording produces slowly.

Usage:
  python tools/local-jev/eval/fixture-to-runlog.py /tmp/eval/bodies /tmp/eval/cloud \
      [--out /tmp/fixture-as-runlog.jsonl]
Then pass the output as another --runlog to head-finetune.py.
"""
import argparse
import glob
import json
import os


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('bodies')
    ap.add_argument('cloud')
    ap.add_argument('--out', default='/tmp/fixture-as-runlog.jsonl')
    args = ap.parse_args()
    n = 0
    with open(args.out, 'w') as out:
        for body_path in sorted(glob.glob(os.path.join(args.bodies, '*.json'))):
            name = os.path.basename(body_path)
            cloud_path = os.path.join(args.cloud, name)
            if not os.path.exists(cloud_path):
                continue
            body = json.load(open(body_path))
            answers = json.load(open(cloud_path)).get('answers') or {}
            if not answers:
                continue
            rec = {
                'prompt': 'fixture:' + name,
                'selectorCalls': [
                    {'backend': 'local-decision', 'body': json.dumps(body), 'reply': '{}'},
                    {'backend': 'llm', 'body': '', 'reply': json.dumps({'answers': answers})},
                ],
            }
            out.write(json.dumps(rec) + '\n')
            n += 1
    print('fixture records: %d -> %s' % (n, args.out))


if __name__ == '__main__':
    main()
