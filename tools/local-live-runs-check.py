from __future__ import annotations

import dataclasses
import json
import unittest
from typing import Any, cast

from local_live import MAX_FIELD_CHARS, MAX_MARKER_CHARS, LiveStore
from local_live_runs import Generation, generations


def record(event: str, identity: object, **fields: object) -> bytes:
    defaults: dict[str, object] = {}
    if event == "run_begin":
        defaults = {"title": "Same title", "mode": "local", "source": "local", "time": "12:00:00"}
    elif event == "run_end":
        defaults = {"outcome": "accepted", "time": "12:00:01"}
    elif event == "begin":
        defaults = {"kind": "screen", "source": "local", "model": "fixture", "turn": "first",
                    "time": "12:00:00", "prompt": "ask", "seq": 0}
    elif event == "delta":
        defaults = {"channel": "content", "seq": 1}
    elif event == "end":
        defaults = {"finish": "stop", "seq": 2}
    return (json.dumps({"event": event, "id": identity, **defaults, **fields}) + "\n").encode()


def artifact(identity: str, text: str, run_id: str | None = None, **fields: object) -> bytes:
    context = {"run_id": run_id} if run_id is not None else {}
    return (record("begin", identity, kind="assembled source", **context)
            + record("delta", identity, text=text) + record("end", identity, **fields))


class GenerationTests(unittest.TestCase):
    def test_exact_dataclass_interface(self) -> None:
        names = {field.name for field in dataclasses.fields(Generation)}
        self.assertEqual(names, {"identity", "sequence", "title", "source", "mode", "status", "started_at",
                                 "elapsed_ms", "error", "requests", "code", "previous_code", "baseline_known"})
        self.assertEqual(generations(LiveStore()), [])

    def test_concurrent_same_titles_and_times_use_only_explicit_ids(self) -> None:
        store = LiveStore()
        store.feed(record("run_begin", "A") + record("run_begin", "B")
                   + record("begin", "a", run_id="A") + record("begin", "b", run_id="B")
                   + record("delta", "b", text="B output") + record("delta", "a", text="A output")
                   + artifact("code-B", "B code", "B") + record("run_end", "B")
                   + record("run_end", "A", outcome="failed", error="A failed"))
        a, b = generations(store)
        self.assertEqual([a.identity, b.identity], ["run:A", "run:B"])
        self.assertEqual([a.sequence, b.sequence], [1, 2])
        self.assertEqual([r.request_id for r in a.requests], ["a"])
        self.assertEqual([r.request_id for r in b.requests], ["b", "code-B"])
        self.assertEqual((a.status, a.error, a.code), ("error", "A failed", ""))
        self.assertEqual((b.status, b.code), ("done", "B code"))
        self.assertTrue(all(r.status == "writing" for r in (a.requests[0], b.requests[0])))

    def test_run_end_authoritative_before_request_end_and_late_deltas(self) -> None:
        for outcome, status in (("accepted", "done"), ("failed", "error"), ("cancelled", "cancelled")):
            with self.subTest(outcome=outcome):
                store = LiveStore()
                store.feed(record("run_begin", "R") + record("begin", "a", run_id="R")
                           + record("run_end", "R", outcome=outcome, elapsed_ms=12.5))
                store.feed(record("delta", "a", text="late") + artifact("code", "final", "R"))
                generation, = generations(store)
                self.assertEqual(generation.status, status)
                self.assertEqual(generation.elapsed_ms, 12.5)
                self.assertEqual(generation.code, "final" if outcome == "accepted" else "")
                self.assertEqual(generation.requests[0].reply, "late")
                store.end_stream()
                self.assertEqual(generations(store)[0].status, status)

    def test_zero_model_structural_run(self) -> None:
        store = LiveStore()
        store.feed(record("run_begin", "R"))
        self.assertEqual(generations(store)[0].status, "waiting")
        store.feed(artifact("code", "structural source", "R") + record("run_end", "R"))
        generation, = generations(store)
        self.assertEqual((generation.status, generation.code), ("done", "structural source"))
        self.assertEqual(len(generation.requests), 1)

    def test_final_source_is_never_model_reply_or_unfinished_artifact(self) -> None:
        store = LiveStore()
        store.feed(record("run_begin", "R") + record("begin", "a", run_id="R")
                   + record("delta", "a", text="```vera\nmodel fragment\n```") + record("end", "a")
                   + record("begin", "partial", kind="assembled source", run_id="R")
                   + record("delta", "partial", text="partial code") + record("run_end", "R"))
        self.assertEqual(generations(store)[0].code, "")
        store.feed(record("end", "partial"))
        self.assertEqual(generations(store)[0].code, "partial code")

    def test_failed_or_truncated_artifacts_are_not_final_code(self) -> None:
        for fields, text in (({"status": "error"}, "bad"), ({"finish": "length"}, "partial"),
                             ({}, "x" * (MAX_FIELD_CHARS + 1))):
            with self.subTest(fields=fields, size=len(text)):
                store = LiveStore()
                store.feed(record("run_begin", "R") + artifact("code", text, "R", **fields)
                           + record("run_end", "R"))
                self.assertEqual(generations(store)[0].code, "")

    def test_latest_completed_artifact_by_begin_order_not_end_arrival(self) -> None:
        store = LiveStore()
        store.feed(record("run_begin", "R")
                   + record("begin", "old", kind="assembled source", run_id="R")
                   + record("delta", "old", text="old") + artifact("new", "new", "R")
                   + record("end", "old") + record("run_end", "R"))
        self.assertEqual(generations(store)[0].code, "new")

    def test_legacy_requests_not_grouped_even_same_kind_time_and_prompt(self) -> None:
        store = LiveStore()
        store.feed(record("begin", "a", kind="plan") + record("begin", "b", kind="plan")
                   + artifact("code", "standalone"))
        legacy_a, legacy_b, code = generations(store)
        self.assertEqual([g.title for g in (legacy_a, legacy_b)], ["Legacy request · plan"] * 2)
        self.assertEqual([g.identity for g in (legacy_a, legacy_b, code)],
                         ["request:1", "request:2", "artifact:3"])
        self.assertEqual(code.code, "standalone")
        self.assertEqual([len(g.requests) for g in generations(store)], [1, 1, 1])

    def test_legacy_text_headers_remain_independent_with_duplicate_wire_ids(self) -> None:
        store = LiveStore(max_requests=2)
        for _ in range(5):
            store.feed(b"======== request 1 \xc2\xb7 screen \xc2\xb7 first \xc2\xb7 12:00:00\n--- reply:\ntext\n--- end: stop\n")
        self.assertEqual([g.sequence for g in generations(store)], [4, 5])
        self.assertEqual([g.identity for g in generations(store)], ["request:4", "request:5"])

    def test_unmatched_context_never_attaches_to_other_run_or_becomes_code(self) -> None:
        store = LiveStore()
        store.feed(record("run_begin", "R") + artifact("code", "unmatched", "missing")
                   + record("run_end", "R"))
        run, orphan = generations(store)
        self.assertEqual(run.requests, [])
        self.assertEqual(orphan.title, "Unmatched run · assembled source")
        self.assertEqual(orphan.code, "")

    def test_requests_before_run_begin_can_match_only_exact_id(self) -> None:
        store = LiveStore()
        store.feed(artifact("code", "source", "R") + record("run_begin", "other") + record("run_begin", "R")
                   + record("run_end", "R"))
        other, run = generations(store)
        self.assertEqual(other.requests, [])
        self.assertEqual(run.code, "source")
        self.assertEqual([r.request_id for r in run.requests], ["code"])

    def test_run_retains_code_and_output_after_request_history_eviction(self) -> None:
        store = LiveStore(max_requests=1, max_runs=2)
        store.feed(record("run_begin", "R") + artifact("code", "kept", "R") + record("run_end", "R")
                   + record("begin", "other"))
        run = generations(store)[0]
        self.assertEqual(run.requests, [])
        self.assertEqual(run.code, "kept")
        retained = store.run_by_id("R")
        assert retained is not None
        self.assertEqual(retained.code, "kept")
        for identity in ("S", "T", "U"):
            store.feed(record("run_begin", identity))
        self.assertEqual([run.run_id for run in store.runs], ["T", "U"])
        self.assertEqual(len(store._runs), 2)
        self.assertIsNone(store.run_by_id("R"))
        self.assertEqual([g.sequence for g in generations(store)], [3, 5, 6])
        for value in (0, -1, True, 1.5):
            with self.assertRaises(ValueError):
                LiveStore(max_runs=cast(Any, value))

    def test_evicted_run_requests_stay_unmatched_without_regrouping(self) -> None:
        store = LiveStore(max_runs=1)
        store.feed(record("run_begin", "R") + artifact("code", "old", "R")
                   + record("run_end", "R") + record("run_begin", "S"))
        orphan, current = generations(store)
        self.assertEqual((orphan.code, current.code), ("", ""))
        self.assertEqual(current.requests, [])

    def test_previous_code_uses_only_prior_accepted_source(self) -> None:
        store = LiveStore()
        for identity, source, outcome, text in (("a", "local", "accepted", "local accepted"),
                                               ("b", "cloud", "accepted", "cloud accepted"),
                                               ("c", "local", "failed", "rejected"),
                                               ("d", "local", "cancelled", "cancelled"),
                                               ("e", "local", "accepted", "new accepted")):
            store.feed(record("run_begin", identity, source=source)
                       + artifact("code-" + identity, text, identity)
                       + record("run_end", identity, outcome=outcome))
        a, b, c, d, e = generations(store)
        self.assertIsNone(a.previous_code)
        self.assertIsNone(b.previous_code)
        self.assertEqual([g.previous_code for g in (c, d, e)], ["local accepted"] * 3)
        self.assertEqual((c.code, d.code), ("", ""))
        self.assertEqual(e.code, "new accepted")

    def test_baseline_unknown_for_clipped_history_until_same_source_code(self) -> None:
        store = LiveStore()
        store.set_history_complete(False)
        store.feed(record("run_begin", "first") + artifact("code-first", "first", "first")
                   + record("run_end", "first") + record("run_begin", "second")
                   + artifact("code-second", "second", "second") + record("run_end", "second")
                   + record("run_begin", "cloud", source="cloud", mode="deepseek"))
        first, second, cloud = generations(store)
        self.assertEqual((first.previous_code, first.baseline_known), (None, False))
        self.assertEqual((second.previous_code, second.baseline_known), ("first", True))
        self.assertEqual((cloud.previous_code, cloud.baseline_known), (None, False))

    def test_complete_replay_knows_first_artifact_has_no_prior_code(self) -> None:
        store = LiveStore()
        store.feed(artifact("first", "source"))
        store.end_stream()
        generation, = generations(store)
        self.assertEqual((generation.previous_code, generation.baseline_known), (None, True))
        self.assertEqual(store.active_mode, "")

    def test_accepted_run_without_artifact_invalidates_stale_baseline(self) -> None:
        store = LiveStore()
        store.feed(record("run_begin", "first") + artifact("code-first", "first", "first")
                   + record("run_end", "first") + record("run_begin", "missing")
                   + record("run_end", "missing") + record("run_begin", "next"))
        first, missing, next_run = generations(store)
        self.assertTrue(first.baseline_known)
        self.assertEqual((missing.previous_code, missing.baseline_known), ("first", True))
        self.assertEqual((next_run.previous_code, next_run.baseline_known), (None, False))
        store.feed(artifact("code-missing", "arrived late", "missing"))
        self.assertEqual(generations(store)[-1].previous_code, "arrived late")
        self.assertTrue(generations(store)[-1].baseline_known)

    def test_evicted_baseline_is_unavailable_not_new_file(self) -> None:
        store = LiveStore(max_runs=1, max_requests=1)
        store.feed(record("run_begin", "first") + artifact("code-first", "first", "first")
                   + record("run_end", "first") + record("run_begin", "second")
                   + artifact("code-second", "second", "second") + record("run_end", "second"))
        generation, = generations(store)
        self.assertEqual((generation.previous_code, generation.baseline_known), (None, False))
        self.assertFalse(store.history_complete)

    def test_new_request_revives_interrupted_run_before_first_delta(self) -> None:
        store = LiveStore()
        store.feed(record("run_begin", "R"))
        store.end_stream()
        self.assertEqual(generations(store)[0].status, "interrupted")
        store.feed(record("begin", "a", run_id="R"))
        self.assertEqual(generations(store)[0].status, "waiting")

    def test_duplicate_lifecycle_noops_and_revision(self) -> None:
        store = LiveStore()
        store.feed(record("run_end", "missing"))
        self.assertEqual(store.revision, 0)
        store.feed(record("run_begin", "R"))
        revision = store.revision
        store.feed(record("run_begin", "R", title="changed"))
        self.assertEqual(store.revision, revision)
        store.feed(record("run_end", "R", elapsed_ms=0))
        self.assertGreater(store.revision, revision)
        revision = store.revision
        store.restart()
        store.feed(record("run_begin", "R") + record("run_end", "R", outcome="failed"))
        self.assertEqual(store.revision, revision)
        self.assertEqual(store.runs[0].outcome, "accepted")

    def test_interruption_and_revival_preserve_explicit_outcomes(self) -> None:
        store = LiveStore()
        store.feed(record("run_begin", "R") + record("begin", "a", run_id="R"))
        store.restart()
        self.assertEqual(generations(store)[0].status, "waiting")
        store.end_stream()
        self.assertEqual(generations(store)[0].status, "interrupted")
        store.feed(record("delta", "a", text="new"))
        self.assertEqual(generations(store)[0].status, "writing")
        store.feed(record("end", "a"))
        self.assertEqual(generations(store)[0].status, "writing")
        store.feed(record("run_end", "R"))
        self.assertEqual(generations(store)[0].status, "done")

    def test_public_metadata_sanitized_redacted_and_bounded(self) -> None:
        store = LiveStore()
        store.feed(record("run_begin", "R", title="\x1b[31mTitle\x1b[0m sk-secret\nBearer hidden")
                   + record("run_end", "R", outcome="failed", error="\x1b]0;title\x07authorization: secret"))
        generation, = generations(store)
        self.assertEqual(generation.title, "Title [redacted] [redacted]")
        self.assertEqual(generation.error, "authorization: [redacted]")
        store.feed(record("run_begin", "long", title="x" * (MAX_MARKER_CHARS * 2))
                   + record("run_end", "long", error="x" * (MAX_FIELD_CHARS * 2)))
        self.assertLessEqual(len(store.runs[-1].title), MAX_MARKER_CHARS)
        self.assertLessEqual(len(store.runs[-1].error), MAX_FIELD_CHARS)

    def test_legacy_display_redacted_but_request_parser_stays_literal(self) -> None:
        store = LiveStore()
        store.feed(record("begin", "a", kind="sk-secret") + record("end", "a", error="Bearer hidden")
                   + artifact("code", "\x1b[31mlet key = 'sk-secret';\x1b[0m"))
        legacy, code = generations(store)
        self.assertEqual(legacy.title, "Legacy request · [redacted]")
        self.assertEqual(legacy.error, "[redacted]")
        self.assertEqual(code.code, "let key = '[redacted]';")
        self.assertEqual(store.requests[0].problem, "Bearer hidden")

    def test_malformed_lifecycle_and_context_are_noops(self) -> None:
        value: Any
        invalid: tuple[object, ...] = (None, True, 3, [], {}, "", " ", "x\ny", "x\x1by", "x" * 257)
        for identity in invalid:
            store = LiveStore()
            store.feed(record("run_begin", identity) + record("begin", "a", run_id=identity))
            self.assertEqual((store.runs, store.requests, store.revision), ([], [], 0))
        for field in ("title", "source", "mode", "time"):
            for value in (None, True, [], {}):
                store = LiveStore()
                store.feed(record("run_begin", "R", **{field: value}))
                self.assertEqual(store.runs, [])
        for field, values in (("outcome", (None, [], "done", "unknown")),
                              ("time", (None, [], 3)), ("error", (None, [], 3)),
                              ("elapsed_ms", (None, True, -1, "2", [], float("nan"), float("inf"), 10**19))):
            for value in values:
                store = LiveStore()
                store.feed(record("run_begin", "R"))
                revision = store.revision
                store.feed(record("run_end", "R", **{field: value}))
                self.assertEqual(store.revision, revision)
                self.assertEqual(store.runs[0].outcome, "")
        store = LiveStore()
        store.feed(record("begin", "a", mode=[]))
        self.assertEqual(store.requests, [])

    def test_bytewise_replay_and_unknown_generation_statuses(self) -> None:
        store = LiveStore()
        payload = record("run_begin", "R") + artifact("code", "世界", "R") + record("run_end", "R")
        for byte in payload:
            store.feed(bytes((byte,)))
        store.end_stream()
        self.assertEqual(generations(store)[0].code, "世界")
        for finish in ("length", "content_filter", "custom"):
            store.feed(record("begin", finish) + record("end", finish, finish=finish))
            self.assertEqual(generations(store)[-1].status, "unknown")


if __name__ == "__main__":
    unittest.main()
