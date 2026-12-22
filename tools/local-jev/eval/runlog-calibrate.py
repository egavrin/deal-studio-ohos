#!/usr/bin/env python3
"""Refit per-type serving thresholds from recorded run logs.

Every run recorded with `--ps jevLocalLog 1` carries, for each Jev question the
on-device model was asked, its raw per-option logits (the local reply's
`scores`) and, for the questions the calibration declined, the answer the
selected source gave (the cloud replies). Those pairs are exactly what the
at-scale refit of §5.A needs; this script turns them into a per-type threshold
table while the data is still small, so the direction is visible early.

For each question type (the key prefix before its first dot) it reports, over
the labelled pairs:

  - n, and how many the current global threshold (min_confidence) would serve
  - the argmax agreement with the recorded cloud answers, over all labelled
    pairs of that type (what the model picks, regardless of confidence)
  - the smallest threshold that keeps agreement-at-that-threshold at or above
    the target, and how many more questions it would serve

The output table is the shape of the manifest's `calibration.types` block. The
numbers are only as good as n: treat types with few labelled pairs as
directional, and re-run as the recorded logs grow. In-sample, like the 2026-11
calibration it extends.
"""
import argparse
import json
import math


def load_fixture_pairs(path, temperature):
    """Pairs from fixture-pairs.py: per-option logits plus the label index."""
    pairs = []
    for item in json.load(open(path, encoding='utf-8')):
        raw = item['logits']
        if len(raw) < 2:
            continue
        sc = [v / temperature for v in raw]
        top = max(sc)
        total = sum(math.exp(v - top) for v in sc)
        best = sc.index(max(sc))
        pairs.append({
            'type': item['type'],
            'agree': best == item['label'],
            'confidence': math.exp(sc[best] - top) / total,
        })
    return pairs


def load_pairs(path, temperature):
    pairs = []
    with open(path, encoding='utf-8') as stream:
        records = [json.loads(line) for line in stream if line.strip()]
    for record in records:
        calls = record.get('selectorCalls') or []
        local = [c for c in calls
                 if c.get('backend') in ('local-decision', 'local-diagnostic')]
        if not local:
            continue
        cloud_answers = {}
        for call in calls:
            if call.get('backend') == 'local-decision' or not call.get('reply'):
                continue
            try:
                found = json.loads(call['reply']).get('answers') or {}
            except ValueError:
                continue
            for key, value in found.items():
                if isinstance(value, dict) and 'choice' in value:
                    cloud_answers[key] = value['choice']
        for call in local:
            if not call.get('reply'):
                continue
            try:
                scores = (json.loads(call['reply']).get('scores') or {})
            except ValueError:
                continue
            for key, question in scores.items():
                if key not in cloud_answers:
                    continue
                raw = question.get('logits') or {}
                if len(raw) < 2:
                    continue
                # The serving rule scales the logits by the calibration
                # temperature before the softmax (crate::decisions).
                scaled = {k: v / temperature for k, v in raw.items()}
                top = max(scaled.values())
                total = sum(math.exp(v - top) for v in scaled.values())
                best_id = max(scaled, key=scaled.get)
                pairs.append({
                    'type': key.split('.')[0],
                    'agree': best_id == cloud_answers[key],
                    'confidence': math.exp(scaled[best_id] - top) / total,
                })
    return pairs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('runlog')
    parser.add_argument('--temperature', type=float, default=2.2)
    parser.add_argument('--threshold', type=float, default=0.71,
                        help='the current global min_confidence')
    parser.add_argument('--target', type=float, default=0.90,
                        help='agreement the per-type threshold must keep')
    parser.add_argument('--min-n', type=int, default=3,
                        help='report only types with at least this many labelled pairs')
    parser.add_argument('--fixture-pairs', help='merge pairs from fixture-pairs.py '
                        '(free labelled data: offline logits + recorded cloud answers)')
    parser.add_argument('--out', help='write the per-type threshold table as JSON')
    args = parser.parse_args()

    pairs = load_pairs(args.runlog, args.temperature)
    if args.fixture_pairs:
        extra = load_fixture_pairs(args.fixture_pairs, args.temperature)
        print('merged %d fixture pairs (%d total)' % (len(extra), len(pairs) + len(extra)))
        pairs += extra
    if not pairs:
        raise SystemExit('no labelled pairs: record runs with --ps jevLocalLog 1')
    print('labelled pairs: %d (in-sample; grow with every recorded run)' % len(pairs))

    by_type = {}
    for pair in pairs:
        by_type.setdefault(pair['type'], []).append(pair)

    print('%-10s %4s %6s %8s %10s %12s %8s' % (
        'type', 'n', 'agree', 'served@%.2f' % args.threshold, 'best thr', 'served@best', 'gain'))
    table = {}
    for name in sorted(by_type, key=lambda k: -len(by_type[k])):
        group = sorted(by_type[name], key=lambda p: -p['confidence'])
        n = len(group)
        if n < args.min_n:
            continue
        agree_all = sum(1 for p in group if p['agree'])
        served_now = sum(1 for p in group if p['confidence'] >= args.threshold)
        agree_now = sum(1 for p in group if p['confidence'] >= args.threshold and p['agree'])
        best = None
        for threshold in [x / 100.0 for x in range(50, 96)]:
            served = [p for p in group if p['confidence'] >= threshold]
            if not served:
                continue
            agreement = sum(1 for p in served if p['agree']) / len(served)
            if agreement >= args.target:
                best = (threshold, len(served))
                break
        row = 'unknown'
        if best is not None:
            threshold, served_best = best
            table[name] = round(threshold, 2)
            row = '%.2f' % threshold
            served_text = '%d' % served_best
            gain = '+%d' % max(0, served_best - served_now)
        else:
            served_text = '%d' % served_now
            gain = '+0'
        print('%-10s %4d %5.0f%% %5d/%-4d %10s %12s %8s' % (
            name, n, 100.0 * agree_all / n, agree_now, served_now, row,
            served_text, gain))
    total_now = sum(1 for p in pairs if p['confidence'] >= args.threshold)
    print('\nat the current global threshold: %d/%d served (%.0f%%), '
          'agreement %d/%d (%.0f%%)' % (
              total_now, len(pairs), 100.0 * total_now / len(pairs),
              sum(1 for p in pairs if p['confidence'] >= args.threshold and p['agree']),
              total_now,
              100.0 * sum(1 for p in pairs if p['confidence'] >= args.threshold and p['agree'])
              / max(1, total_now)))
    if args.out and table:
        with open(args.out, 'w', encoding='utf-8') as stream:
            json.dump({'types': table, 'target_agreement': args.target,
                       'labelled_pairs': len(pairs)}, stream, indent=2)
        print('wrote %s' % args.out)
        print('paste into the bundle manifest: calibration.types = %s' % json.dumps(table))


if __name__ == '__main__':
    main()
