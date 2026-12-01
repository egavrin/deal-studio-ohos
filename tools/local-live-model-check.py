from __future__ import annotations

import dataclasses
import json
import unittest
from unittest.mock import patch

from local_live import (
    MAX_FIELD_CHARS,
    MAX_JSON_LINE_BYTES,
    MAX_MARKER_CHARS,
    TRUNCATION_MARKER,
    LiveStore,
    Request,
    sanitize,
)


LOCAL_HEADER = "======== request 12 · screen · repair · 12:34:56 · prompt 1234 chars · up to 800 tokens\n"
CLOUD_HEADER = "======== cloud 3 · plan (provider/model-v2, cloud) · first · 12:35:00\n"
LOCAL_SUMMARY = "stop, 400 tokens in (300 kept, prefill 125 ms), 20 out (500 ms, 40.0 tok/s)"
CLOUD_SUMMARY = "tool_calls, 800 tokens in (640 cached), 50 out, 1500 ms"
LOCAL = (
    "\n" + LOCAL_HEADER
    + "--- system: You write 世界.\nContinue the system prompt.\n"
    + "--- user: Fix café 🦊\nKeep both lines.\n"
    + "--- problem:\nCompiler: expected number\nCheck: wrong output\n"
    + "--- reply:\nHere is 修正 🦊\nA second line.\n--- end: " + LOCAL_SUMMARY + "\n"
)
CLOUD = (
    CLOUD_HEADER
    + "--- system: Plan neutrally.\n--- user: My trip\n--- reply:\nA plan 🌍\n--- end: "
    + CLOUD_SUMMARY + "\n"
)


def feed_bytes(store: LiveStore, text: str) -> None:
    for byte in text.encode("utf-8"):
        store.feed(bytes((byte,)))


class LiveModelTests(unittest.TestCase):
    def assert_fixture(self, store: LiveStore) -> None:
        self.assertEqual(len(store.requests), 2)
        local, cloud = store.requests
        self.assertEqual(local.sequence, 1)
        self.assertEqual(local.request_id, "request 12")
        self.assertEqual(local.kind, "screen")
        self.assertEqual(local.turn, "repair")
        self.assertEqual(local.source, "local")
        self.assertIsNone(local.model)
        self.assertEqual(local.time_label, "12:34:56")
        self.assertEqual(local.prompt_chars, 1234)
        self.assertEqual(local.token_limit, 800)
        self.assertEqual(
            local.prompt,
            "system: You write 世界.\nContinue the system prompt.\nuser: Fix café 🦊\nKeep both lines.\n",
        )
        self.assertEqual(local.problem, "Compiler: expected number\nCheck: wrong output\n")
        self.assertEqual(local.reply, "Here is 修正 🦊\nA second line.\n")
        self.assertEqual(local.finish, "stop")
        self.assertEqual(local.status, "done")
        self.assertEqual(local.summary, LOCAL_SUMMARY)
        self.assertEqual(local.input_tokens, 400)
        self.assertEqual(local.cached_tokens, 300)
        self.assertEqual(local.cache_kind, "kept")
        self.assertEqual(local.output_tokens, 20)
        self.assertEqual(local.prefill_ms, 125.0)
        self.assertEqual(local.decode_ms, 500.0)
        self.assertEqual(local.elapsed_ms, 625.0)
        self.assertEqual(local.tokens_per_second, 40.0)
        self.assertIsNotNone(local.first_output_at)
        self.assertIsNotNone(local.ended_at)
        self.assertEqual(cloud.sequence, 2)
        self.assertEqual(cloud.request_id, "cloud 3")
        self.assertEqual(cloud.kind, "plan")
        self.assertEqual(cloud.turn, "first")
        self.assertEqual(cloud.source, "cloud")
        self.assertEqual(cloud.model, "provider/model-v2")
        self.assertEqual(cloud.time_label, "12:35:00")
        self.assertIsNone(cloud.prompt_chars)
        self.assertIsNone(cloud.token_limit)
        self.assertEqual(cloud.prompt, "system: Plan neutrally.\nuser: My trip\n")
        self.assertEqual(cloud.problem, "")
        self.assertEqual(cloud.reply, "A plan 🌍\n")
        self.assertEqual(cloud.finish, "tool_calls")
        self.assertEqual(cloud.status, "done")
        self.assertEqual(cloud.summary, CLOUD_SUMMARY)
        self.assertEqual(cloud.input_tokens, 800)
        self.assertEqual(cloud.cached_tokens, 640)
        self.assertEqual(cloud.cache_kind, "cached")
        self.assertEqual(cloud.output_tokens, 50)
        self.assertEqual(cloud.elapsed_ms, 1500.0)
        self.assertIsNone(cloud.prefill_ms)
        self.assertIsNone(cloud.decode_ms)
        self.assertIsNone(cloud.tokens_per_second)
        self.assertIs(store.current, cloud)

    def test_fixture_one_byte_at_a_time(self) -> None:
        store = LiveStore()
        feed_bytes(store, LOCAL + CLOUD)
        store.end_stream()
        self.assert_fixture(store)

    def test_fixture_at_every_byte_boundary(self) -> None:
        payload = (LOCAL + CLOUD).encode("utf-8")
        for boundary in range(len(payload) + 1):
            with self.subTest(boundary=boundary):
                store = LiveStore()
                store.feed(payload[:boundary])
                store.feed(payload[boundary:])
                store.end_stream()
                self.assert_fixture(store)

    def test_incomplete_reply_is_immediate_and_not_duplicated(self) -> None:
        store = LiveStore()
        store.feed((LOCAL_HEADER + "--- reply:\n").encode())
        request = store.requests[0]
        self.assertEqual(request.status, "waiting")
        with patch("local_live.time.monotonic", return_value=20.0):
            store.feed(b"hel")
        self.assertEqual(request.reply, "hel")
        self.assertEqual(request.status, "writing")
        self.assertEqual(request.first_output_at, 20.0)
        store.feed(b"lo")
        self.assertEqual(request.reply, "hello")
        store.feed(b"\n--- en")
        self.assertEqual(request.reply, "hello\n")
        self.assertIsNone(request.finish)
        store.feed(b"d: stop, nothing else\n")
        self.assertEqual(request.reply, "hello\n")
        self.assertEqual(request.status, "done")
        self.assertEqual(request.first_output_at, 20.0)

    def test_possible_markers_are_held_then_disambiguated(self) -> None:
        store = LiveStore()
        store.feed((LOCAL_HEADER + "--- reply:\n").encode())
        request = store.requests[0]
        store.feed(b"--- re")
        self.assertEqual(request.reply, "")
        store.feed(b"ally just text")
        self.assertEqual(request.reply, "--- really just text")
        store.feed(b"\n======== cloud ")
        self.assertEqual(request.reply, "--- really just text\n")
        store.feed(b"not a number")
        self.assertEqual(request.reply, "--- really just text\n======== cloud not a number")
        store.end_stream()
        self.assertEqual(request.status, "interrupted")

    def test_malformed_headers_are_reply_content(self) -> None:
        malformed = (
            "======== content\n======== request nope · kind · first · 00:00:00\n"
            "======== request 3 not a header\n======== request 9 · incomplete\n"
            "======== cloud 2\n--- problem: not a marker\n--- reply: neither\n"
            "(the file started again) not really\n======== request 2 · · first · 00:00:00\n"
        )
        store = LiveStore()
        feed_bytes(store, LOCAL_HEADER + "--- reply:\n" + malformed)
        self.assertEqual(len(store.requests), 1)
        self.assertEqual(store.requests[0].reply, malformed)
        store.end_stream()

    def test_new_header_interrupts_and_wire_id_is_not_sequence(self) -> None:
        store = LiveStore()
        with patch("local_live.time.monotonic", return_value=10.0):
            store.feed((LOCAL_HEADER + "--- reply:\nunfinished").encode())
        previous = store.requests[0]
        with patch("local_live.time.monotonic", return_value=11.0):
            feed_bytes(store, "\n" + LOCAL_HEADER)
        self.assertEqual(previous.status, "interrupted")
        self.assertEqual(previous.reply, "unfinished\n")
        self.assertEqual(previous.observed_at, 10.0)
        self.assertEqual(previous.ended_at, 11.0)
        self.assertEqual(store.requests[1].observed_at, 11.0)
        self.assertEqual([request.sequence for request in store.requests], [1, 2])
        self.assertEqual(store.requests[1].request_id, previous.request_id)
        self.assertEqual(store.requests[1].status, "waiting")

    def test_restart_discards_parser_state_not_history(self) -> None:
        store = LiveStore()
        store.feed((LOCAL_HEADER + "--- reply:\ntext\n--- en").encode())
        store.feed(b"\xf0\x9f")
        previous = store.requests[0]
        revision = store.revision
        store.restart()
        self.assertGreater(store.revision, revision)
        self.assertEqual(previous.status, "interrupted")
        self.assertEqual(previous.reply, "text\n")
        store.feed(CLOUD.encode())
        self.assertEqual(len(store.requests), 2)
        self.assertEqual(store.requests[1].reply, "A plan 🌍\n")
        self.assertIs(store.requests[0], previous)

    def test_old_restart_sentinel(self) -> None:
        store = LiveStore()
        feed_bytes(store, LOCAL_HEADER + "--- reply:\nstopped\n(the file started again)\nnoise\n" + CLOUD)
        self.assertEqual(len(store.requests), 2)
        self.assertEqual(store.requests[0].finish, "interrupted")
        self.assertEqual(store.requests[0].reply, "stopped\n")
        self.assertEqual(store.requests[1].finish, "tool_calls")

    def test_eof_flushes_unterminated_content_and_decoder(self) -> None:
        store = LiveStore()
        store.feed((LOCAL_HEADER + "--- reply:\nabc").encode() + b"\xf0\x9f")
        self.assertEqual(store.requests[0].reply, "abc")
        store.end_stream()
        self.assertEqual(store.requests[0].reply, "abc�")
        self.assertEqual(store.requests[0].status, "interrupted")
        revision = store.revision
        store.end_stream()
        self.assertEqual(store.revision, revision)
        store.feed(CLOUD.encode())
        self.assertEqual(len(store.requests), 2)

    def test_eof_flushes_marker_and_potential_prefix(self) -> None:
        for final in ("--- end: length, more details", "--- end: stop, more details"):
            with self.subTest(final=final):
                store = LiveStore()
                feed_bytes(store, LOCAL_HEADER + "--- reply:\nreply\n" + final)
                store.end_stream()
                self.assertEqual(store.requests[0].summary, final[len("--- end: "):])
                self.assertEqual(store.requests[0].reply, "reply\n")
                self.assertIsNotNone(store.requests[0].ended_at)
        store = LiveStore()
        feed_bytes(store, LOCAL_HEADER + "--- reply:\n--- en")
        store.end_stream()
        self.assertEqual(store.requests[0].reply, "--- en")
        store = LiveStore()
        store.feed(LOCAL_HEADER.rstrip("\n").encode())
        self.assertEqual(store.requests, [])
        store.end_stream()
        self.assertEqual(store.requests[0].status, "interrupted")

    def test_multiline_prompt_and_problem_at_eof(self) -> None:
        store = LiveStore()
        feed_bytes(
            store,
            LOCAL_HEADER + "--- system: System\nMore system\n--- assistant: Earlier\n"
            + "--- tool: Tool result\n--- user: User\nMore user\n--- problem:\nError one\nError two",
        )
        store.end_stream()
        request = store.requests[0]
        self.assertEqual(
            request.prompt,
            "system: System\nMore system\nassistant: Earlier\ntool: Tool result\nuser: User\nMore user\n",
        )
        self.assertEqual(request.problem, "Error one\nError two")
        self.assertEqual(request.reply, "")
        self.assertIsNone(request.first_output_at)

    def test_unknown_metrics_and_finish_are_preserved(self) -> None:
        summary = "provider_specific_reason, unknown tokens in (unknown cached), ? out, mystery time, details 🦊"
        store = LiveStore()
        feed_bytes(store, CLOUD_HEADER + "--- reply:\nanswer\n--- end: " + summary + "\n")
        request = store.requests[0]
        self.assertEqual(request.summary, summary)
        self.assertEqual(request.finish, "provider_specific_reason")
        self.assertEqual(request.status, "unknown")
        for name in (
            "input_tokens", "cached_tokens", "cache_kind", "output_tokens", "prefill_ms",
            "decode_ms", "elapsed_ms", "tokens_per_second",
        ):
            self.assertIsNone(getattr(request, name))

    def test_statuses(self) -> None:
        for finish, status in (
            ("stop", "done"), ("tool_calls", "done"), ("end_turn", "done"), ("length", "limit"),
            ("cancelled", "cancelled"), ("error", "error"), ("interrupted", "interrupted"),
            ("provider_specific_reason", "unknown"), ("content_filter", "blocked"),
        ):
            with self.subTest(finish=finish):
                store = LiveStore()
                feed_bytes(store, LOCAL_HEADER + "--- reply:\n--- end: " + finish + ", details\n")
                self.assertEqual(store.requests[0].status, status)
        request = Request(sequence=1)
        self.assertEqual(request.status, "waiting")
        request.reply = "hello"
        self.assertEqual(request.status, "writing")
        request.finish = "stop"
        self.assertEqual(request.status, "done")
        self.assertTrue(dataclasses.is_dataclass(request))

    def test_content_filter_is_blocked_and_preserves_summary(self) -> None:
        summary = "content_filter, 800 tokens in (640 cached), 0 out, 1500 ms"
        store = LiveStore()
        feed_bytes(store, CLOUD_HEADER + "--- reply:\n--- end: " + summary + "\n")
        request = store.requests[0]
        self.assertEqual(request.finish, "content_filter")
        self.assertEqual(request.status, "blocked")
        self.assertEqual(request.summary, summary)
        self.assertIsNotNone(request.ended_at)

    def test_ended_request_without_finish_is_unknown(self) -> None:
        request = Request(sequence=1, ended_at=1.0)
        self.assertEqual(request.status, "unknown")

    def test_long_streaming_line_is_bounded_and_not_pending(self) -> None:
        store = LiveStore()
        store.feed((LOCAL_HEADER + "--- reply:\n").encode())
        request = store.requests[0]
        for _ in range(4096):
            store.feed(b"x" * 256)
            self.assertEqual(store._pending.tell(), 0)
        self.assertLessEqual(len(request.reply), MAX_FIELD_CHARS)
        self.assertTrue(request.reply.endswith(TRUNCATION_MARKER))
        self.assertEqual(request.reply.count(TRUNCATION_MARKER), 1)
        self.assertEqual(set(request.reply.removesuffix(TRUNCATION_MARKER)), {"x"})
        store.feed(b"\n--- end: stop, details\n")
        self.assertEqual(request.finish, "stop")
        self.assertEqual(request.summary, "stop, details")

    def test_long_one_byte_line_without_reassembly(self) -> None:
        store = LiveStore()
        store.feed((LOCAL_HEADER + "--- reply:\n").encode())
        for _ in range(30000):
            store.feed(b"z")
        self.assertEqual(store.requests[0].reply, "z" * 30000)
        store.feed(b"\n--- end: stop, details\n")
        self.assertEqual(store.requests[0].reply, "z" * 30000 + "\n")

    def test_all_body_fields_are_capped(self) -> None:
        store = LiveStore()
        store.feed(LOCAL_HEADER.encode())
        for marker in ("--- system: ", "--- problem:\n", "--- reply:\n"):
            store.feed(marker.encode())
            store.feed(b"a" * (MAX_FIELD_CHARS * 2))
            store.feed(b"\n")
        request = store.requests[0]
        for name in ("prompt", "problem", "reply"):
            value = str(getattr(request, name))
            self.assertLessEqual(len(value), MAX_FIELD_CHARS)
            self.assertTrue(value.endswith(TRUNCATION_MARKER))
            self.assertEqual(value.count(TRUNCATION_MARKER), 1)

    def test_unbounded_marker_candidates_are_capped(self) -> None:
        store = LiveStore()
        store.feed((LOCAL_HEADER + "--- reply:\n--- end: ").encode())
        for _ in range(100):
            store.feed(b"a" * 1000)
            self.assertLessEqual(store._pending.tell(), MAX_MARKER_CHARS)
        store.end_stream()
        self.assertLessEqual(len(store.requests[0].summary), MAX_MARKER_CHARS + len(TRUNCATION_MARKER))
        self.assertTrue(store.requests[0].summary.endswith(TRUNCATION_MARKER))

    def test_huge_numeric_metrics_are_unknown_not_partial(self) -> None:
        huge = "9" * 2000
        summary = f"error, {huge} tokens in ({huge} kept, prefill {huge} ms), {huge} out ({huge} ms, {huge} tok/s)"
        store = LiveStore()
        store.feed((LOCAL_HEADER + "--- reply:\n--- end: " + summary + "\n").encode())
        request = store.requests[0]
        self.assertEqual(request.finish, "error")
        self.assertEqual(request.summary, summary)
        self.assertIsNone(request.input_tokens)
        self.assertIsNone(request.cached_tokens)
        self.assertIsNone(request.output_tokens)
        self.assertIsNone(request.prefill_ms)
        self.assertIsNone(request.decode_ms)
        self.assertIsNone(request.tokens_per_second)

    def test_dataclass_text_fields_remain_strings_and_assignable(self) -> None:
        store = LiveStore()
        store.feed(LOCAL.encode())
        request = store.requests[0]
        snapshot = dataclasses.asdict(request)
        self.assertEqual(snapshot["reply"], request.reply)
        self.assertEqual(snapshot["prompt"], request.prompt)
        self.assertEqual(snapshot["problem"], request.problem)
        request.reply = "replacement"
        self.assertEqual(request.reply, "replacement")
        copied = dataclasses.replace(request, sequence=2)
        self.assertEqual(copied.reply, "replacement")
        self.assertEqual(copied.prompt, request.prompt)

    def test_sanitize_terminal_sequences_and_controls(self) -> None:
        cases = (
            ("plain café 🦊\n\ttab", "plain café 🦊\n\ttab"),
            ("a\x1b[31mred\x1b[0mz", "aredz"),
            ("a\x1b]0;window title\x07z", "az"),
            ("a\x1b]8;;https://example.invalid\x1b\\link\x1b]8;;\x1b\\z", "alinkz"),
            ("a\x1bPpayload\x1b\\z", "az"),
            ("a\x1b^payload\x1b\\z", "az"),
            ("a\x1b_payload\x1b\\z", "az"),
            ("a\x9b31mred\x9b0mz", "aredz"),
            ("a\x9dtitle\x9cz", "az"),
            ("a\x00\r\b\x07\x7f\x85z", "az"),
            ("a\x1b[31", "a"),
            ("a\x1b]unfinished", "a"),
            ("a\x1b", "a"),
            ("a\x1b(Bz", "az"),
        )
        for text, expected in cases:
            with self.subTest(text=repr(text)):
                self.assertEqual(sanitize(text), expected)
        store = LiveStore()
        feed_bytes(store, LOCAL_HEADER + "--- reply:\n\x1b[31munsafe\x1b[0m")
        self.assertEqual(sanitize(store.requests[0].reply), "unsafe")

    def test_headers_and_connection_are_sanitized(self) -> None:
        store = LiveStore()
        feed_bytes(store, LOCAL_HEADER.replace("screen", "\x1b[31mscreen\x1b[0m"))
        self.assertEqual(store.requests[0].kind, "screen")
        feed_bytes(store, CLOUD_HEADER.replace("provider/model-v2", "\x1b]0;title\x07provider/model-v2"))
        self.assertEqual(store.requests[1].model, "provider/model-v2")
        self.assertEqual(store.connection, "Waiting for source")
        revision = store.revision
        store.set_connection("\x1b[32mConnected\x1b[0m\r")
        self.assertEqual(store.connection, "Connected")
        self.assertGreater(store.revision, revision)
        revision = store.revision
        store.set_connection("Connected")
        self.assertEqual(store.revision, revision)

    def test_history_eviction_and_unique_sequences(self) -> None:
        store = LiveStore(max_requests=2)
        for _ in range(5):
            store.feed(LOCAL.encode())
        self.assertEqual([request.sequence for request in store.requests], [4, 5])
        self.assertEqual([request.request_id for request in store.requests], ["request 12"] * 2)
        store.restart()
        store.feed(CLOUD.encode())
        self.assertEqual([request.sequence for request in store.requests], [5, 6])
        self.assertIs(store.current, store.requests[-1])
        with self.assertRaises(ValueError):
            LiveStore(max_requests=0)
        default = LiveStore()
        for _ in range(205):
            default.feed(LOCAL.encode())
        self.assertEqual(len(default.requests), 200)
        self.assertEqual(default.requests[0].sequence, 6)

    def test_empty_stream_and_unframed_content(self) -> None:
        store = LiveStore()
        store.feed(b"orphan reply\n--- end: stop\n")
        store.end_stream()
        self.assertEqual(store.requests, [])
        self.assertIsNone(store.current)
        self.assertEqual(store.revision, 0)

    def test_mode_and_history_metadata_setters_track_only_changes(self) -> None:
        store = LiveStore()
        self.assertEqual(store.active_mode, "")
        self.assertTrue(store.history_complete)
        revision = store.revision
        store.set_active_mode("")
        store.set_history_complete(True)
        self.assertEqual(store.revision, revision)
        for mode in ("local", "deepseek", "server", ""):
            revision = store.revision
            store.set_active_mode(mode)
            self.assertEqual(store.active_mode, mode)
            self.assertEqual(store.revision, revision + 1)
            store.set_active_mode(mode)
            self.assertEqual(store.revision, revision + 1)
        store.set_history_complete(False)
        revision = store.revision
        store.set_history_complete(False)
        store.restart()
        self.assertEqual(store.revision, revision)
        self.assertFalse(store.history_complete)
        store.set_history_complete(True)
        self.assertEqual(store.revision, revision + 1)
        with self.assertRaises(ValueError):
            store.set_active_mode("unknown")

    def test_history_eviction_marks_missing_prefix(self) -> None:
        store = LiveStore(max_requests=1)
        store.feed(LOCAL.encode())
        self.assertTrue(store.history_complete)
        store.feed(CLOUD.encode())
        self.assertFalse(store.history_complete)

    def test_revision_tracks_reply_and_finish(self) -> None:
        store = LiveStore()
        self.assertEqual(store.revision, 0)
        store.feed(LOCAL_HEADER.encode())
        before = store.revision
        store.feed(b"--- reply:\na")
        self.assertGreater(store.revision, before)
        before = store.revision
        store.feed(b"b")
        self.assertGreater(store.revision, before)
        before = store.revision
        store.feed(b"\n--- end: stop\n")
        self.assertGreater(store.revision, before)


def record(event: str, identity: str = "a", **values: object) -> str:
    return json.dumps({"event": event, "id": identity, **values}, ensure_ascii=False) + "\n"


def begin(identity: str = "a", source: str = "local", **values: object) -> str:
    return record(
        "begin", identity, source=source,
        **{"kind": "screen", "model": "model-v1", "turn": "first", "time": "12:34:56", "prompt": "Write 世界 🦊", **values},
    )


def delta(text: str, identity: str = "a", channel: str = "content", **values: object) -> str:
    return record("delta", identity, channel=channel, text=text, **values)


class JsonModelTests(unittest.TestCase):
    def test_explicit_run_context_is_optional_validated_and_not_inferred(self) -> None:
        store = LiveStore()
        feed_bytes(store, begin() + begin("b", run_id="run-1", mode="deepseek"))
        legacy, explicit = store.requests
        self.assertEqual((legacy.run_id, legacy.mode), ("", ""))
        self.assertEqual((explicit.run_id, explicit.mode), ("run-1", "deepseek"))
        self.assertEqual(store.runs, [])
        revision = store.revision
        invalid_contexts: tuple[object, ...] = (None, True, 3, [], {}, "", "bad\nID", "x" * 257)
        for value in invalid_contexts:
            store.feed(begin("bad", run_id=value).encode())
        invalid_modes: tuple[object, ...] = (None, True, 3, [], {}, "unknown")
        for value in invalid_modes:
            store.feed(begin("bad", mode=value).encode())
        self.assertEqual(store.revision, revision)
        self.assertEqual(len(store.requests), 2)

    def test_interleaved_requests_and_channels(self) -> None:
        store = LiveStore()
        feed_bytes(store, begin(budget=100) + delta("let a = ") + begin("b", "cloud") + begin("c", "server"))
        local, cloud, server = store.requests
        self.assertTrue(all(request.finish is None for request in store.requests))
        feed_bytes(store, delta("thinking 世界", channel="reasoning") + delta('{"name":', channel="tool"))
        self.assertEqual(local.status, "writing")
        feed_bytes(store, delta("1;", "a") + delta("cloud", "b") + delta("server", "c"))
        feed_bytes(store, record("end", "b", finish="tool_calls", input_tokens=10, cached_tokens=5, output_tokens=2, elapsed_ms=12.5))
        self.assertIsNone(local.finish)
        self.assertIsNone(server.finish)
        self.assertEqual(local.reply, "let a = 1;")
        self.assertEqual(local.reasoning, "thinking 世界")
        self.assertEqual(local.tool_calls, '{"name":')
        self.assertEqual(local.prompt, "Write 世界 🦊")
        self.assertEqual(local.prompt_chars, len(local.prompt))
        self.assertEqual(local.token_limit, 100)
        self.assertEqual(cloud.reply, "cloud")
        self.assertEqual(server.reply, "server")
        self.assertEqual(server.source, "server")
        self.assertEqual(cloud.status, "done")
        self.assertEqual(cloud.summary, "tool_calls, 10 tokens in, 5 cached, 2 out, 12.5 ms")
        self.assertEqual(cloud.cache_kind, "cached")
        self.assertIs(store.current, server)
        store.end_stream()
        self.assertEqual([r.status for r in store.requests], ["interrupted", "done", "interrupted"])

    def test_all_byte_boundaries_and_unterminated_end(self) -> None:
        payload = (begin() + delta("世界 🦊 café\n") + record("end", finish="stop").rstrip()).encode()
        for boundary in range(len(payload) + 1):
            with self.subTest(boundary=boundary):
                store = LiveStore()
                store.feed(payload[:boundary])
                store.feed(payload[boundary:])
                store.end_stream()
                self.assertEqual(len(store.requests), 1)
                self.assertEqual(store.requests[0].reply, "世界 🦊 café\n")
                self.assertEqual(store.requests[0].status, "done")

    def test_partial_record_not_visible_until_complete(self) -> None:
        store = LiveStore()
        store.feed(begin().encode())
        request = store.requests[0]
        store.feed(delta("🦊").encode()[:-2])
        self.assertEqual(request.reply, "")
        store.feed(b"}\n")
        self.assertEqual(request.reply, "🦊")
        store.end_stream()
        revision = store.revision
        store.end_stream()
        self.assertEqual(store.revision, revision)

    def test_reasoning_and_tool_only_are_writing(self) -> None:
        for channel, field in (("reasoning", "reasoning"), ("tool", "tool_calls")):
            with self.subTest(channel=channel):
                store = LiveStore()
                store.feed(begin().encode())
                request = store.requests[0]
                self.assertEqual(request.status, "waiting")
                with patch("local_live.time.monotonic", return_value=12.0):
                    store.feed(delta("output", channel=channel).encode())
                self.assertEqual(request.status, "writing")
                self.assertEqual(request.first_output_at, 12.0)
                self.assertEqual(request.reply, "")
                self.assertEqual(getattr(request, field), "output")
                store.feed(delta("more", channel=channel).encode())
                self.assertEqual(request.first_output_at, 12.0)

    def test_marker_looking_text_is_literal_and_not_protocol(self) -> None:
        text = LOCAL + CLOUD + begin("injected") + delta("injected") + "(the file started again)\n--- end: error\n"
        store = LiveStore()
        feed_bytes(store, begin() + delta(text) + record("end", finish="stop"))
        self.assertEqual(len(store.requests), 1)
        self.assertEqual(store.requests[0].reply, text)
        self.assertEqual(store.requests[0].status, "done")

    def test_legacy_reply_json_never_injects_protocol(self) -> None:
        text = begin("injected") + delta("injected") + record("end", "injected", finish="error")
        store = LiveStore()
        feed_bytes(store, LOCAL_HEADER + "--- reply:\n" + text + "--- end: stop\n")
        self.assertEqual(len(store.requests), 1)
        self.assertEqual(store.requests[0].reply, text)
        self.assertEqual(store.requests[0].status, "done")

    def test_mixed_formats_only_switch_outside_legacy_body(self) -> None:
        store = LiveStore()
        feed_bytes(store, LOCAL + begin() + delta("json") + CLOUD + delta(" continuation"))
        self.assertEqual(len(store.requests), 3)
        self.assertEqual([r.reply for r in store.requests], ["Here is 修正 🦊\nA second line.\n", "json continuation", "A plan 🌍\n"])
        self.assertIsNone(store.requests[1].finish)
        feed_bytes(store, record("end", finish="stop"))
        self.assertEqual(store.requests[1].status, "done")

    def test_reordered_keys_leading_blanks_whitespace_crlf(self) -> None:
        event = json.loads(begin())
        event = dict(reversed(list(event.items())))
        store = LiveStore()
        feed_bytes(store, "\n \t\n  " + json.dumps(event) + "\r\n" + delta("ok"))
        self.assertEqual(store.requests[0].reply, "ok")

    def test_restart_retains_concurrent_ids_and_does_not_interrupt(self) -> None:
        store = LiveStore()
        store.feed((begin() + delta("before") + begin("b", "cloud") + delta("cloud", "b")).encode())
        previous = list(store.requests)
        revision = store.revision
        store.restart()
        self.assertEqual(store.revision, revision)
        self.assertTrue(all(request.finish is None for request in previous))
        store.feed((delta(" after", "a") + begin("c", "server") + delta("server", "c")).encode())
        store.restart()
        store.restart()
        feed_bytes(store, delta(" after", "b") + record("end", "a", finish="stop"))
        self.assertIs(store.requests[0], previous[0])
        self.assertEqual(previous[0].reply, "before after")
        self.assertEqual(previous[1].reply, "cloud after")
        self.assertEqual(previous[0].status, "done")
        self.assertIsNone(previous[1].finish)
        self.assertEqual(len(store._ids), 3)

    def test_eof_interrupts_all_and_known_delta_revives(self) -> None:
        store = LiveStore()
        store.feed((begin() + delta("one") + begin("b", "server")).encode())
        store.end_stream()
        self.assertEqual([r.status for r in store.requests], ["interrupted", "interrupted"])
        feed_bytes(store, delta("two") + record("end", "b", finish="stop"))
        self.assertEqual(store.requests[0].reply, "onetwo")
        self.assertEqual(store.requests[0].status, "writing")
        self.assertIsNone(store.requests[0].ended_at)
        self.assertEqual(store.requests[1].status, "done")

    def test_restart_discards_incomplete_record_and_utf8(self) -> None:
        store = LiveStore()
        store.feed(begin().encode())
        store.feed(b'{"event":"delta","id":"a","text":"\xf0\x9f')
        store.restart()
        feed_bytes(store, delta("clean"))
        self.assertEqual(store.requests[0].reply, "clean")
        self.assertIsNone(store.requests[0].finish)

    def test_duplicate_begin_and_end_are_noops(self) -> None:
        store = LiveStore()
        store.feed((begin() + delta("a")).encode())
        request = store.requests[0]
        revision = store.revision
        store.feed(begin(prompt="different", source="server").encode())
        self.assertEqual(store.revision, revision)
        self.assertEqual(request.source, "local")
        self.assertEqual(request.prompt, "Write 世界 🦊")
        store.feed(record("end", finish="stop", output_tokens=1).encode())
        revision = store.revision
        ended_at = request.ended_at
        feed_bytes(store, begin() + delta("ignored") + record("end", finish="error", output_tokens=999))
        self.assertEqual(store.revision, revision)
        self.assertEqual(request.reply, "a")
        self.assertEqual(request.output_tokens, 1)
        self.assertEqual(request.ended_at, ended_at)
        self.assertEqual(request.status, "done")

    def test_rotation_replay_suppresses_known_prefix_and_appends_suffix(self) -> None:
        store = LiveStore()
        prefix = begin() + delta("a") + delta("b") + delta("think", channel="reasoning") + delta("tool", channel="tool")
        store.feed(prefix.encode())
        request = store.requests[0]
        store.restart()
        revision = store.revision
        feed_bytes(store, prefix)
        self.assertEqual(store.revision, revision)
        feed_bytes(store, delta("c") + delta("more", channel="reasoning") + delta("!", channel="tool"))
        self.assertEqual(request.reply, "abc")
        self.assertEqual(request.reasoning, "thinkmore")
        self.assertEqual(request.tool_calls, "tool!")
        self.assertEqual(len(store.requests), 1)
        store.restart()
        feed_bytes(store, begin() + delta("abcd") + record("end", finish="stop"))
        self.assertEqual(request.reply, "abcd")
        self.assertEqual(request.status, "done")
        revision = store.revision
        store.restart()
        store.feed((prefix + record("end", finish="error")).encode())
        self.assertEqual(store.revision, revision)

    def test_eof_replayed_delta_revives_without_duplicate_content(self) -> None:
        store = LiveStore()
        payload = begin() + delta("before")
        store.feed(payload.encode())
        store.end_stream()
        request = store.requests[0]
        self.assertEqual(request.status, "interrupted")
        feed_bytes(store, payload)
        self.assertEqual(request.status, "writing")
        self.assertEqual(request.reply, "before")
        self.assertIsNone(request.ended_at)

    def test_truncated_channel_replay_remains_bounded(self) -> None:
        store = LiveStore()
        text = "x" * (MAX_FIELD_CHARS + 100)
        payload = begin() + delta(text) + delta("more")
        store.feed(payload.encode())
        request = store.requests[0]
        reply = request.reply
        store.restart()
        revision = store.revision
        store.feed((payload + delta("suffix") + record("end", finish="stop")).encode())
        self.assertEqual(request.reply, reply)
        self.assertEqual(store.revision, revision + 1)
        self.assertEqual(request.status, "done")
        self.assertLessEqual(len(request.reply), MAX_FIELD_CHARS)

    def test_legacy_restart_still_interrupts_after_json_switch(self) -> None:
        store = LiveStore()
        store.feed((begin() + delta("json") + LOCAL_HEADER + "--- reply:\nlegacy").encode())
        local_json, legacy = store.requests
        self.assertIsNone(local_json.finish)
        store.restart()
        self.assertEqual(legacy.status, "interrupted")
        self.assertIsNone(local_json.finish)
        store.feed(delta(" continued").encode())
        store.restart()
        self.assertIsNone(local_json.finish)
        self.assertEqual(local_json.reply, "json continued")
        self.assertEqual(legacy.status, "interrupted")

    def test_malformed_utf8_and_unfinished_json_do_not_damage_following_records(self) -> None:
        store = LiveStore()
        store.feed(begin().encode())
        store.feed(b'{"event":"delta","id":"a","channel":"content","text":"\xff"}\n')
        store.feed(b'{"event":\xff}\n')
        store.feed(delta("ok").encode())
        self.assertEqual(store.requests[0].reply, "�ok")
        store.feed(b'{"event":"end","id":"a","finish":')
        store.end_stream()
        self.assertEqual(store.requests[0].status, "interrupted")
        store.feed((delta(" resumed") + record("end", finish="stop")).encode())
        self.assertEqual(store.requests[0].reply, "�ok resumed")
        self.assertEqual(store.requests[0].status, "done")

    def test_missing_required_begin_fields_and_long_metadata(self) -> None:
        for key in ("id", "source", "kind", "model", "turn", "time", "prompt"):
            event = json.loads(begin())
            del event[key]
            store = LiveStore()
            store.feed((json.dumps(event) + "\n").encode())
            self.assertEqual(store.requests, [])
        store = LiveStore()
        long = "x" * (MAX_MARKER_CHARS * 2)
        store.feed((begin(kind=long, model=long, turn=long, time=long) + record("end", finish=long)).encode())
        for name in ("kind", "model", "turn", "time_label", "finish"):
            self.assertEqual(len(getattr(store.requests[0], name)), MAX_MARKER_CHARS)

    def test_duplicate_begin_same_stream_does_not_hide_repeated_tokens(self) -> None:
        store = LiveStore()
        feed_bytes(store, begin() + delta("ha") + begin() + delta("ha"))
        self.assertEqual(store.requests[0].reply, "haha")

    def test_unknown_ids_and_events_are_noops(self) -> None:
        store = LiveStore()
        store.feed((delta("orphan") + record("end", finish="stop") + record("something", text="ignored")).encode())
        self.assertEqual(store.requests, [])
        self.assertEqual(store.revision, 0)
        store.feed(begin().encode())
        revision = store.revision
        feed_bytes(store, record("unknown", text="ignored") + delta("orphan", "b") + record("end", "b", finish="stop"))
        self.assertEqual(store.revision, revision)

    def test_malformed_records_do_not_corrupt_neighbors(self) -> None:
        bad = (
            '{"event":"delta"\n', "not json\n", "[]\n", "null\n", "true\n", "42\n",
            '{"event":"delta","id":"a","channel":"content","text":\n',
            "{" * 2000 + "\n", "{\"id\": " + "9" * 10000 + "}\n",
        )
        store = LiveStore()
        feed_bytes(store, begin())
        for broken in bad:
            with self.subTest(broken=broken[:60]):
                store.feed(broken.encode())
                store.feed(delta("ok").encode())
        self.assertEqual(store.requests[0].reply, "ok" * len(bad))
        self.assertIsNone(store.requests[0].finish)

    def test_invalid_required_values_are_dropped(self) -> None:
        invalid: tuple[object, ...] = (None, True, 3, [], {})
        for key in ("id", "source", "kind", "model", "turn", "time", "prompt"):
            for value in invalid:
                with self.subTest(key=key, value=value):
                    event = json.loads(begin())
                    event[key] = value
                    store = LiveStore()
                    store.feed((json.dumps(event) + "\n" + begin()).encode())
                    self.assertEqual(len(store.requests), 1)
                    self.assertEqual(store.requests[0].sequence, 1)
        for identity in ("", " \t", "x" * (MAX_MARKER_CHARS + 1)):
            store = LiveStore()
            store.feed(begin(identity).encode())
            self.assertEqual(store.requests, [])
        store = LiveStore()
        store.feed((begin(source="other") + begin()).encode())
        request = store.requests[0]
        revision = store.revision
        for value in (None, True, 3, [], {}):
            store.feed(record("delta", channel=value, text="bad").encode())
            store.feed(record("delta", channel="content", text=value).encode())
            store.feed(record("end", finish=value).encode())
        store.feed((record("delta", text="missing channel") + record("delta", channel="unknown", text="bad") + delta("")).encode())
        self.assertEqual(store.revision, revision)
        self.assertEqual(request.reply, "")
        self.assertIsNone(request.finish)
        store.feed(record("end", finish="stop").encode())
        self.assertEqual(request.status, "done")

    def test_error_and_cancellation_override_finish_without_losing_it(self) -> None:
        for status in ("error", "cancelled"):
            store = LiveStore()
            feed_bytes(store, begin() + delta("partial") + record("end", finish="stop", status=status, error="bad\nreason"))
            request = store.requests[0]
            self.assertEqual(request.finish, "stop")
            self.assertEqual(request.status, status)
            self.assertEqual(request.problem, "bad\nreason")
            self.assertEqual(request.reply, "partial")
            self.assertIn(status, request.summary)
            self.assertIsNotNone(request.ended_at)
        for finish, expected in (("error", "error"), ("cancelled", "cancelled"), ("length", "limit"), ("content_filter", "blocked"), ("custom", "unknown"), ("", "unknown")):
            store = LiveStore()
            store.feed((begin() + record("end", finish=finish)).encode())
            self.assertEqual(store.requests[0].status, expected)

    def test_unknown_metrics_are_omitted_and_zero_is_known(self) -> None:
        for source in ("local", "cloud", "server"):
            store = LiveStore()
            store.feed((begin(source=source) + record("end", finish="stop", input_tokens=0, cached_tokens=0, output_tokens=0, elapsed_ms=0)).encode())
            request = store.requests[0]
            self.assertEqual(request.input_tokens, 0)
            self.assertEqual(request.cached_tokens, 0)
            self.assertEqual(request.output_tokens, 0)
            self.assertEqual(request.elapsed_ms, 0.0)
            self.assertEqual(request.cache_kind, "kept" if source == "local" else "cached")
            self.assertIsNone(request.tokens_per_second)
            self.assertIsNone(request.prefill_ms)
            self.assertIsNone(request.decode_ms)
        store = LiveStore()
        store.feed((begin() + record("end", finish="stop")).encode())
        self.assertEqual(store.requests[0].summary, "stop")
        self.assertIsNone(store.requests[0].cache_kind)

    def test_invalid_numbers_including_booleans_are_not_metrics(self) -> None:
        invalid: tuple[object, ...] = (None, True, False, -1, "10", [], {}, 10**30, float("inf"), float("nan"))
        for value in invalid:
            with self.subTest(value=value):
                store = LiveStore()
                store.feed((begin(budget=value) + record("end", finish="stop", status=value, error=value, input_tokens=value, cached_tokens=value, output_tokens=value, elapsed_ms=value)).encode())
                request = store.requests[0]
                for name in ("token_limit", "input_tokens", "cached_tokens", "output_tokens", "elapsed_ms", "cache_kind", "completion_status"):
                    self.assertIsNone(getattr(request, name))
                self.assertEqual(request.problem, "10" if value == "10" else "")
                self.assertEqual(request.status, "done")
                self.assertEqual(request.summary, "stop")
        store = LiveStore()
        store.feed((begin(budget=1.5) + record("end", finish="stop", input_tokens=1.5, cached_tokens=1.0, output_tokens=2.5, elapsed_ms=1.5)).encode())
        request = store.requests[0]
        self.assertIsNone(request.token_limit)
        self.assertIsNone(request.input_tokens)
        self.assertIsNone(request.cached_tokens)
        self.assertIsNone(request.output_tokens)
        self.assertEqual(request.elapsed_ms, 1.5)

    def test_metadata_controls_are_sanitized_bodies_remain_literal(self) -> None:
        unsafe = "a\x1b[31mred\x1b[0m\n\t\r\x00z"
        store = LiveStore()
        store.feed((begin(unsafe, kind=unsafe, model=unsafe, turn=unsafe, time=unsafe, prompt=unsafe) + delta(unsafe, unsafe) + record("end", unsafe, finish=unsafe, error=unsafe)).encode())
        request = store.requests[0]
        for name in ("request_id", "kind", "model", "turn", "time_label", "finish"):
            self.assertEqual(getattr(request, name), "ared  z")
        self.assertEqual(request.prompt, unsafe)
        self.assertEqual(request.reply, unsafe)
        self.assertEqual(request.problem, unsafe)
        self.assertEqual(len(store._ids), 1)
        store.feed(begin("b").encode())
        self.assertEqual(len(store._ids), 2)

    def test_history_and_id_eviction_are_bounded_together(self) -> None:
        store = LiveStore(max_requests=2)
        feed_bytes(store, begin() + begin("b") + begin("c"))
        self.assertEqual([r.request_id for r in store.requests], ["b", "c"])
        self.assertEqual(set(store._ids), {"b", "c"})
        store.feed((delta("evicted") + record("end", finish="stop") + LOCAL).encode())
        self.assertEqual(set(store._ids), {"c"})
        self.assertEqual(len(store.requests), 2)
        store.restart()
        store.feed((delta("retained", "c") + begin()).encode())
        self.assertEqual([r.sequence for r in store.requests], [4, 5])
        self.assertEqual(set(store._ids), {"a"})
        default = LiveStore()
        for number in range(205):
            default.feed(begin(str(number)).encode())
        self.assertEqual(len(default.requests), 200)
        self.assertEqual(len(default._ids), 200)
        self.assertEqual(default.requests[0].sequence, 6)

    def test_all_new_text_fields_are_bounded_and_dataclass_compatible(self) -> None:
        store = LiveStore()
        text = "x" * (MAX_FIELD_CHARS + 10)
        store.feed(begin(prompt=text).encode())
        for channel in ("content", "reasoning", "tool"):
            store.feed(delta(text, channel=channel).encode())
            store.feed(delta(text, channel=channel).encode())
        store.feed(record("end", finish="error", error=text).encode())
        request = store.requests[0]
        snapshot = dataclasses.asdict(request)
        for name in ("prompt", "reply", "reasoning", "tool_calls", "problem"):
            value = getattr(request, name)
            self.assertLessEqual(len(value), MAX_FIELD_CHARS)
            self.assertTrue(value.endswith(TRUNCATION_MARKER))
            self.assertEqual(value.count(TRUNCATION_MARKER), 1)
            self.assertEqual(snapshot[name], value)
        for name in ("reasoning", "tool_calls"):
            setattr(request, name, "replacement")
            self.assertEqual(getattr(request, name), "replacement")
            self.assertEqual(getattr(dataclasses.replace(request), name), "replacement")
        self.assertEqual(request.prompt_chars, len(text))

    def test_large_json_escaped_prompt_over_marker_limit(self) -> None:
        prompt = "\x00" * MAX_FIELD_CHARS
        payload = begin(prompt=prompt)
        self.assertGreater(len(payload), 1500000)
        self.assertLess(len(payload), MAX_JSON_LINE_BYTES)
        store = LiveStore()
        raw = payload.encode()
        for offset in range(0, len(raw), 8191):
            store.feed(raw[offset:offset + 8191])
            self.assertLessEqual(store._pending.tell(), MAX_JSON_LINE_BYTES)
        self.assertEqual(len(store.requests), 1)
        self.assertEqual(store.requests[0].prompt_chars, MAX_FIELD_CHARS)
        self.assertTrue(store.requests[0].prompt.endswith(TRUNCATION_MARKER))
        self.assertEqual(store._pending.tell(), 0)

    def test_oversized_json_is_dropped_through_newline(self) -> None:
        store = LiveStore()
        store.feed(begin().encode())
        store.feed(b'{"event":"delta","id":"a","channel":"content","text":"')
        for _ in range(MAX_JSON_LINE_BYTES // 4096 + 1):
            store.feed(b"x" * 4096)
            self.assertLessEqual(store._pending.tell(), MAX_JSON_LINE_BYTES)
        store.feed(b'"}\n')
        store.feed((delta("good") + record("end", finish="stop")).encode())
        self.assertEqual(store.requests[0].reply, "good")
        self.assertEqual(store.requests[0].status, "done")
        store = LiveStore()
        store.feed(b" " * (MAX_JSON_LINE_BYTES + 1))
        store.feed(begin().encode())
        self.assertEqual(store.requests, [])
        store.feed(begin().encode())
        self.assertEqual(len(store.requests), 1)

    def test_exact_json_byte_limit_and_multibyte_overflow(self) -> None:
        for extra in (0, 1):
            store = LiveStore()
            store.feed(begin().encode())
            line = delta("").rstrip("\n")
            padding = MAX_JSON_LINE_BYTES - len(line.encode()) + extra
            store.feed((line[:-2] + "x" * padding + line[-2:] + "\n").encode())
            if extra:
                self.assertEqual(store.requests[0].reply, "")
            else:
                self.assertTrue(store.requests[0].reply.endswith(TRUNCATION_MARKER))
        store = LiveStore()
        store.feed(begin().encode())
        store.feed(delta("🦊" * (MAX_JSON_LINE_BYTES // 4)).encode())
        self.assertEqual(store.requests[0].reply, "")
        store.feed(delta("ok").encode())
        self.assertEqual(store.requests[0].reply, "ok")


class SequencedJsonModelTests(unittest.TestCase):
    def test_rotation_replay_deduplicates_divergent_and_repeated_text(self) -> None:
        store = LiveStore()
        payload = (
            begin(seq=0) + delta("ha", seq=1) + delta("ha", seq=2)
            + delta("think", channel="reasoning", seq=3)
            + delta("tool", channel="tool", seq=4)
        )
        feed_bytes(store, payload)
        request = store.requests[0]
        store.restart()
        revision = store.revision
        feed_bytes(store, payload)
        feed_bytes(store, delta("different replay", seq=1) + delta("different", channel="tool", seq=4))
        self.assertEqual(store.revision, revision)
        self.assertEqual(request.reply, "haha")
        self.assertEqual(request.reasoning, "think")
        self.assertEqual(request.tool_calls, "tool")
        self.assertEqual(store._ids["a"].last_seq, 4)
        self.assertEqual(store._ids["a"].replay, {})
        feed_bytes(store, delta("ha", seq=5) + record("end", seq=6, finish="stop"))
        self.assertEqual(request.reply, "hahaha")
        self.assertEqual(request.status, "done")
        revision = store.revision
        store.restart()
        feed_bytes(store, payload + record("end", seq=6, finish="error"))
        self.assertEqual(store.revision, revision)
        self.assertEqual(len(store.requests), 1)

    def test_switch_continuations_without_begin_keep_independent_sequences(self) -> None:
        store = LiveStore()
        feed_bytes(store, begin(seq=0) + delta("same", seq=1) + begin("b", "cloud", seq=0))
        local, cloud = store.requests
        store.restart()
        feed_bytes(store, delta("same", "b", seq=1) + delta("same", seq=2))
        store.restart()
        feed_bytes(store, delta("bad", "b", seq=1) + delta("same", "b", seq=2))
        self.assertEqual(local.reply, "samesame")
        self.assertEqual(cloud.reply, "samesame")
        self.assertIsNone(local.finish)
        self.assertIsNone(cloud.finish)
        self.assertEqual(store._ids["a"].last_seq, 2)
        self.assertEqual(store._ids["b"].last_seq, 2)

    def test_duplicate_begin_never_resets_metadata_or_sequence_state(self) -> None:
        store = LiveStore()
        feed_bytes(store, begin(seq=0) + delta("first", seq=10))
        request = store.requests[0]
        for restart in (False, True):
            if restart:
                store.restart()
            revision = store.revision
            feed_bytes(store, begin(source="server", seq=0, prompt="changed", model="changed"))
            self.assertEqual(store.revision, revision)
            self.assertEqual(store._ids["a"].last_seq, 10)
            self.assertEqual(store._ids["a"].replay, {})
            self.assertEqual(request.source, "local")
            self.assertEqual(request.model, "model-v1")
            self.assertEqual(request.prompt, "Write 世界 🦊")
            feed_bytes(store, delta("bad", seq=1))
            self.assertEqual(store.revision, revision)
        feed_bytes(store, delta("first", seq=11))
        self.assertEqual(request.reply, "firstfirst")

    def test_gaps_and_maximum_sequence_are_accepted_out_of_order_is_ignored(self) -> None:
        store = LiveStore()
        feed_bytes(store, begin(seq=0) + delta("one", seq=5) + delta("bad", seq=4))
        feed_bytes(store, record("end", seq=3, finish="error") + delta("two", seq=10**18 - 1))
        request = store.requests[0]
        self.assertEqual(request.reply, "onetwo")
        self.assertIsNone(request.finish)
        feed_bytes(store, record("end", seq=10**18, finish="stop"))
        self.assertEqual(request.status, "done")
        self.assertEqual(store._ids["a"].last_seq, 10**18)

    def test_duplicate_end_and_later_records_are_noops(self) -> None:
        store = LiveStore()
        feed_bytes(store, begin(seq=0) + delta("done", seq=1) + record("end", seq=2, finish="stop", output_tokens=1))
        request = store.requests[0]
        revision = store.revision
        ended_at = request.ended_at
        feed_bytes(store, record("end", seq=2, finish="error") + record("end", seq=99, finish="error"))
        feed_bytes(store, delta("bad", seq=100) + begin(seq=0))
        self.assertEqual(store.revision, revision)
        self.assertEqual(request.ended_at, ended_at)
        self.assertEqual(request.status, "done")
        self.assertEqual(request.reply, "done")
        self.assertEqual(request.output_tokens, 1)
        self.assertEqual(store._ids["a"].last_seq, 2)

    def test_invalid_sequences_drop_whole_records_without_poisoning_state(self) -> None:
        invalid: tuple[object, ...] = (
            None, True, False, -1, 1.0, 1.5, "1", [], {}, 10**18 + 1,
            float("inf"), float("nan"),
        )
        for value in invalid:
            with self.subTest(seq=value):
                store = LiveStore()
                feed_bytes(store, begin(seq=value))
                self.assertEqual(store.requests, [])
                feed_bytes(store, begin(seq=0))
                revision = store.revision
                feed_bytes(store, begin(seq=value, prompt="bad") + delta("bad", seq=value))
                feed_bytes(store, record("end", seq=value, finish="error"))
                self.assertEqual(store.revision, revision)
                self.assertEqual(store._ids["a"].last_seq, 0)
                feed_bytes(store, delta("ok", seq=1) + record("end", seq=2, finish="stop"))
                self.assertEqual(store.requests[0].reply, "ok")
                self.assertEqual(store.requests[0].status, "done")

    def test_begin_sequence_must_be_zero_and_unknown_ids_are_ignored(self) -> None:
        store = LiveStore()
        feed_bytes(store, begin(seq=1) + begin(seq=10**18))
        feed_bytes(store, delta("orphan", seq=10**18) + record("end", seq=10**18, finish="stop"))
        self.assertEqual(store.requests, [])
        self.assertEqual(store.revision, 0)
        feed_bytes(store, begin(seq=0) + delta("ok", seq=1))
        self.assertEqual(store.requests[0].reply, "ok")
        self.assertEqual(store._ids["a"].last_seq, 1)

    def test_invalid_event_fields_do_not_consume_high_sequence(self) -> None:
        invalid = (
            record("delta", seq=10**18, channel="unknown", text="bad"),
            record("delta", seq=10**18, channel="content", text=True),
            record("delta", seq=10**18, channel="content"),
            record("end", seq=10**18, finish=False),
            record("end", seq=10**18),
            record("unknown", seq=10**18, text="bad"),
            begin(seq=0, prompt=False),
            begin(seq=10**18),
        )
        for malformed in invalid:
            with self.subTest(record=malformed):
                store = LiveStore()
                feed_bytes(store, begin(seq=0) + delta("one", seq=1))
                revision = store.revision
                feed_bytes(store, malformed)
                self.assertEqual(store.revision, revision)
                self.assertEqual(store._ids["a"].last_seq, 1)
                feed_bytes(store, delta("two", seq=2) + record("end", seq=3, finish="stop"))
                self.assertEqual(store.requests[0].reply, "onetwo")
                self.assertEqual(store.requests[0].status, "done")

    def test_valid_empty_delta_consumes_sequence_without_starting_output(self) -> None:
        store = LiveStore()
        feed_bytes(store, begin(seq=0))
        revision = store.revision
        feed_bytes(store, delta("", seq=1) + delta("bad", seq=1))
        self.assertEqual(store.revision, revision)
        self.assertEqual(store._ids["a"].last_seq, 1)
        self.assertEqual(store.requests[0].status, "waiting")
        self.assertIsNone(store.requests[0].first_output_at)
        feed_bytes(store, delta("ok", seq=2))
        self.assertEqual(store.requests[0].reply, "ok")

    def test_eof_replay_does_not_revive_but_new_sequence_does(self) -> None:
        store = LiveStore()
        payload = begin(seq=0) + delta("same", seq=1)
        feed_bytes(store, payload)
        store.end_stream()
        request = store.requests[0]
        revision = store.revision
        ended_at = request.ended_at
        feed_bytes(store, payload)
        self.assertEqual(store.revision, revision)
        self.assertEqual(request.status, "interrupted")
        self.assertEqual(request.ended_at, ended_at)
        feed_bytes(store, delta("same", seq=2))
        self.assertEqual(request.reply, "samesame")
        self.assertEqual(request.status, "writing")
        self.assertIsNone(request.ended_at)

    def test_sequence_events_bypass_legacy_replay_heuristic(self) -> None:
        store = LiveStore()
        feed_bytes(store, begin() + delta("same"))
        self.assertIsNone(store._ids["a"].last_seq)
        store.restart()
        feed_bytes(store, begin())
        self.assertTrue(store._ids["a"].replay)
        feed_bytes(store, delta("same", seq=1))
        self.assertEqual(store.requests[0].reply, "samesame")
        self.assertEqual(store._ids["a"].last_seq, 1)
        self.assertEqual(store._ids["a"].replay, {})
        feed_bytes(store, delta("unsequenced") + delta("bad", seq=1) + delta("new", seq=2))
        self.assertEqual(store.requests[0].reply, "samesameunsequencednew")
        self.assertEqual(store._ids["a"].last_seq, 2)

    def test_truncated_replay_still_tracks_sequence_numbers(self) -> None:
        store = LiveStore()
        feed_bytes(store, begin(seq=0))
        store.feed(delta("x" * (MAX_FIELD_CHARS + 1), seq=1).encode())
        reply = store.requests[0].reply
        store.restart()
        feed_bytes(store, begin(seq=0) + delta("different", seq=1) + delta("new", seq=2))
        self.assertEqual(store.requests[0].reply, reply)
        self.assertEqual(store._ids["a"].last_seq, 2)
        feed_bytes(store, record("end", seq=3, finish="stop"))
        self.assertEqual(store.requests[0].status, "done")


if __name__ == "__main__":
    unittest.main()
