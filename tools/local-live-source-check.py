from __future__ import annotations

import asyncio
import base64
import dataclasses
import gzip
import hashlib
import json
import os
import re
import select
import sys
import tracemalloc
import unittest
from collections.abc import Callable
from typing import Any
from unittest.mock import patch

from local_live import MAX_MARKER_CHARS, LiveStore
from local_live_source import PHONE_DIR, PhoneSource, _Bookmark, _MAX_JSON_LINE, _MAX_JSON_SCAN, _MAX_OUTPUT


LOCAL = "======== request 1 · screen · first · 12:00:00\n--- reply:\n世界\r\n".encode()
CLOUD = "======== cloud 2 · plan · first · 12:00:01\n--- reply:\ncafé\n".encode()


class RecordingStore(LiveStore):
    def __init__(self) -> None:
        super().__init__()
        self.restarts = 0
        self.connections: list[str] = []
        self.feeds: list[bytes] = []

    def feed(self, data: bytes) -> None:
        self.feeds.append(data)
        super().feed(data)

    def restart(self) -> None:
        self.restarts += 1
        super().restart()

    def set_connection(self, text: str) -> None:
        self.connections.append(text)
        super().set_connection(text)


class FakeSource(PhoneSource):
    def __init__(self, data: bytes = LOCAL, all_requests: bool = False) -> None:
        super().__init__("fake-hdc", all_requests=all_requests, poll_interval=0.001)
        self.data: bytes | None = data
        self.prompt: bytes | None = None
        self.marker: bytes | None = None
        self.files: dict[str, bytes | None] = {}
        self.marker_reads: list[int] = []
        self.on_marker: Callable[[], None] | None = None
        self.inode = 10
        self.mtime = 20
        self.targets = b"device-1\r\n"
        self.calls: list[tuple[str, ...]] = []
        self.pins: list[str | None] = []
        self.offsets: list[int] = []
        self.fail_read: int | None = None
        self.fail_header = False
        self.bad_stat = False
        self.short_read = 512 * 1024
        self.on_read: Callable[[int, int], None] | None = None
        self.on_stat: Callable[[], None] | None = None

    async def command(self, *args: str, output_limit: int = 65536) -> bytes:
        self.calls.append(args)
        self.pins.append(self.phone)
        if args == ("list", "targets"):
            return self.targets
        if len(args) != 2 or args[0] != "shell":
            raise AssertionError(args)
        script = args[1]
        marker = "generation-mode.json" in script
        filename = next((name for name in self.files if "/" + name in script), None)
        if marker:
            if self.on_marker is not None:
                self.on_marker()
            data = self.marker
            if "printf 'present\\n'" in script:
                if self.bad_stat:
                    raise RuntimeError("Invalid remote file metadata; check the phone connection")
                if data is None:
                    return b"missing\n"
                bounded = re.search(r"head -c ([0-9]+)", script)
                if bounded is None:
                    raise AssertionError(script)
                count = int(bounded[1])
                self.marker_reads.append(count)
                return b"present\n" + data[:count]
        elif filename is not None:
            data = self.files[filename]
        else:
            data = self.prompt if "local-prompt.txt" in script else self.data
        if "stat -c" in script:
            if self.bad_stat:
                return b"warning: private data\x1b[31m\n"
            if data is None:
                return b"missing\r\n"
            metadata = f"{self.inode} {len(data)} {self.mtime}\r\n".encode()
            if self.on_stat is not None and not marker:
                self.on_stat()
            return metadata
        if "grep -b" in script:
            if self.fail_header:
                self.fail_header = False
                raise RuntimeError("Header query failed")
            if data is None:
                raise RuntimeError("File disappeared")
            matches = list(re.finditer(rb"^======== (request|cloud) ", data, re.MULTILINE))
            return f"{matches[-1].start()}\r\n".encode() if matches else b"none\r\n"
        match = re.search(r"tail -c \+([0-9]+) .* \| head -c ([0-9]+)$", script)
        if match is None or data is None:
            raise RuntimeError("Remote read failed")
        offset, count = int(match[1]) - 1, int(match[2])
        if marker:
            self.marker_reads.append(count)
        else:
            self.offsets.append(offset)
        if not marker and offset == self.fail_read:
            self.fail_read = None
            raise RuntimeError("Read failed")
        self.assert_chunk(count)
        if count > output_limit:
            raise AssertionError((count, output_limit))
        raw = data[offset:offset + min(count, self.short_read)]
        if self.on_read is not None and not marker:
            self.on_read(offset, count)
        return raw

    async def _bulk_snapshot(self, selected: Any, snapshot: Any, offset: int, count: int, anchor: bytes = b"") -> bytes:
        await self._require_selection(selected)
        raw = await self._checked_read(selected.log, offset, min(count, 512 * 1024), snapshot, anchor, 512 * 1024)
        await self._require_selection(selected)
        return raw

    async def _scan_read(self, selected: Any, snapshot: Any, start: int, count: int) -> bytes:
        output = bytearray()
        while len(output) < count:
            output.extend(await self._bulk_snapshot(selected, snapshot, start + len(output), count - len(output)))
        return bytes(output)

    def mode(self, mode: str) -> None:
        self.marker = json.dumps({"version": 1, "mode": mode}).encode()

    def assert_chunk(self, count: int) -> None:
        if not 0 < count <= 512 * 1024:
            raise AssertionError(count)


def event(action: str, identity: object, **fields: Any) -> bytes:
    defaults: dict[str, Any] = {}
    if action == "begin":
        defaults = {"source": "local", "kind": "screen", "model": "fixture",
                    "turn": "first", "time": "12:00:00", "prompt": "ask"}
    elif action == "delta":
        defaults = {"channel": "content"}
    return (json.dumps({"event": action, "id": identity, **defaults, **fields}, ensure_ascii=False) + "\n").encode()


class SourceTests(unittest.IsolatedAsyncioTestCase):
    async def poll(
        self,
        source: FakeSource,
        store: RecordingStore,
        ticks: list[Callable[[], None]],
        on_data: Callable[[bytes], None] | None = None,
    ) -> None:
        remaining = iter(ticks)

        async def sleep(delay: float) -> None:
            self.assertEqual(delay, source.poll_interval)
            try:
                action = next(remaining)
            except StopIteration:
                raise asyncio.CancelledError from None
            action()

        with patch("local_live_source.asyncio.sleep", sleep):
            with self.assertRaises(asyncio.CancelledError):
                await source.run(store, on_data)

    async def test_last_header_local_and_cloud_byte_offsets(self) -> None:
        for first, last, expected in ((LOCAL, CLOUD, "cloud"), (CLOUD, LOCAL, "local")):
            with self.subTest(expected=expected):
                source = FakeSource(first + last)
                store = RecordingStore()
                output: list[bytes] = []
                await self.poll(source, store, [], output.append)
                self.assertEqual(b"".join(output), last)
                self.assertEqual(source.offsets, [len(first), len(first)])
                self.assertEqual(len(store.requests), 1)
                self.assertEqual(store.requests[0].source, expected)
                self.assertIsNone(source.pins[0])
                self.assertTrue(all(pin == "device-1" for pin in source.pins[1:]))

    async def test_retry_without_lost_bytes_and_bounded_initial_reads(self) -> None:
        payload = LOCAL + b"x" * 140000
        source = FakeSource(payload, all_requests=True)
        source.fail_read = 65536
        store = RecordingStore()
        output: list[bytes] = []
        await self.poll(source, store, [lambda: None], output.append)
        self.assertEqual(b"".join(output), payload)
        self.assertEqual(source.offsets.count(0), 2)
        self.assertEqual(source.offsets.count(65536), 3)
        self.assertEqual(source.offsets.count(131072), 2)
        self.assertTrue(any("Read failed" in text for text in store.connections))
        self.assertEqual(source.calls.count(("list", "targets")), 1)

    async def test_header_failure_retries_instead_of_skipping(self) -> None:
        source = FakeSource(LOCAL + CLOUD)
        source.fail_header = True
        store = RecordingStore()
        output: list[bytes] = []
        await self.poll(source, store, [lambda: None], output.append)
        self.assertEqual(b"".join(output), CLOUD)
        self.assertEqual(source.offsets, [len(LOCAL), len(LOCAL)])
        self.assertTrue(any("Header query failed" in text for text in store.connections))

    async def test_short_reads_preserve_utf8_and_crlf(self) -> None:
        source = FakeSource(LOCAL, all_requests=True)
        source.short_read = 1
        store = RecordingStore()
        output: list[bytes] = []
        await self.poll(source, store, [], output.append)
        self.assertEqual(b"".join(output), LOCAL)
        self.assertEqual(store.requests[0].reply, "世界\r\n")
        self.assertTrue(all(index in source.offsets for index in range(len(LOCAL))))

    async def test_rotation_truncation_and_same_size_rewrite(self) -> None:
        for kind in ("inode", "truncate", "rewrite"):
            with self.subTest(kind=kind):
                source = FakeSource(LOCAL + CLOUD, all_requests=True)
                store = RecordingStore()
                output: list[bytes] = []
                replacement = LOCAL if kind == "truncate" else CLOUD + LOCAL

                def rotate() -> None:
                    source.data = replacement
                    if kind == "inode":
                        source.inode += 1
                    if kind == "rewrite":
                        source.mtime += 1

                await self.poll(source, store, [rotate], output.append)
                self.assertEqual(b"".join(output), LOCAL + CLOUD + replacement)
                self.assertEqual(store.restarts, 1)
                self.assertEqual(source.offsets, [0, 0, 0, 0])

    async def test_same_inode_regrow_checks_consumed_anchor(self) -> None:
        for grown in (False, True):
            with self.subTest(grown=grown):
                source = FakeSource(LOCAL, all_requests=True)
                store = RecordingStore()
                output: list[bytes] = []
                replacement = LOCAL.replace("世界".encode(), b"abcdef")
                if grown:
                    replacement += CLOUD

                def rewrite() -> None:
                    source.data = replacement

                await self.poll(source, store, [rewrite, lambda: None], output.append)
                self.assertEqual(b"".join(output), LOCAL + replacement)
                self.assertEqual(store.restarts, 1)
                self.assertEqual(store.requests[0].reply, "世界\r\n")

    async def test_rotation_during_read_never_commits_mixed_data(self) -> None:
        for same_inode in (False, True):
            with self.subTest(same_inode=same_inode):
                source = FakeSource(LOCAL + b"x" * 70000, all_requests=True)
                store = RecordingStore()
                output: list[bytes] = []
                replacement = CLOUD + b"y" * 80000

                def rotate(offset: int, count: int) -> None:
                    source.on_read = None
                    source.data = replacement
                    if not same_inode:
                        source.inode += 1

                source.on_read = rotate
                await self.poll(source, store, [lambda: None], output.append)
                self.assertEqual(b"".join(output), replacement)
                self.assertEqual(len(store.requests), 1)
                self.assertEqual(store.requests[0].source, "cloud")
                self.assertEqual(store.restarts, 1)

    async def test_rotation_between_stat_and_first_read_discards_payload(self) -> None:
        source = FakeSource(LOCAL, all_requests=True)
        store = RecordingStore()
        output: list[bytes] = []
        calls = 0

        def rotate() -> None:
            nonlocal calls
            calls += 1
            if calls == 3:
                source.on_stat = None
                source.data = CLOUD + b"x" * 100
                source.inode += 1

        source.on_stat = rotate
        await self.poll(source, store, [lambda: None], output.append)
        self.assertEqual(b"".join(output), CLOUD + b"x" * 100)
        self.assertEqual(store.restarts, 1)
        self.assertEqual(len(store.requests), 1)

    async def test_rotation_after_partial_commit_restarts_without_bad_suffix(self) -> None:
        source = FakeSource(LOCAL + b"x" * 70000, all_requests=True)
        store = RecordingStore()
        output: list[bytes] = []
        replacement = CLOUD + b"y" * 90000

        def rotate(offset: int, count: int) -> None:
            if offset == 65536:
                source.on_read = None
                source.data = replacement

        source.on_read = rotate
        await self.poll(source, store, [lambda: None], output.append)
        self.assertEqual(b"".join(output), (LOCAL + b"x" * 70000)[:65536] + replacement)
        self.assertEqual(store.restarts, 1)
        self.assertEqual(source.offsets.count(0), 4)

    async def test_growth_during_read_commits_without_retry(self) -> None:
        source = FakeSource(LOCAL, all_requests=True)
        store = RecordingStore()
        output: list[bytes] = []

        def grow(offset: int, count: int) -> None:
            source.on_read = None
            source.data = LOCAL + CLOUD

        source.on_read = grow
        await self.poll(source, store, [lambda: None], output.append)
        self.assertEqual(b"".join(output), LOCAL + CLOUD)
        self.assertEqual(store.restarts, 0)
        self.assertEqual(source.offsets.count(0), 2)
        self.assertFalse(any("Disconnected" in text for text in store.connections))

    async def test_continuous_append_does_not_starve_reads(self) -> None:
        source = FakeSource(LOCAL + b"x" * 70000, all_requests=True)
        store = RecordingStore()
        output: list[bytes] = []
        boundaries: list[int] = []

        def grow() -> None:
            if source.data is not None:
                source.data += b"z"
                source.mtime += 1

        def boundary() -> None:
            self.assertIsNotNone(source.data)
            if source.data is not None:
                boundaries.append(len(source.data))
            self.assertEqual(len(b"".join(output)), len(LOCAL) + 70000)

        source.on_stat = grow
        source.on_read = lambda offset, count: grow()
        await self.poll(source, store, [boundary], output.append)
        self.assertEqual(len(b"".join(output)), boundaries[0])
        self.assertEqual(b"".join(output), (LOCAL + b"x" * 70000).ljust(boundaries[0], b"z"))
        self.assertEqual(store.restarts, 0)
        self.assertFalse(any("Disconnected" in text for text in store.connections))

    async def test_append_during_initial_header_lookup_is_accepted(self) -> None:
        source = FakeSource(LOCAL)
        store = RecordingStore()
        output: list[bytes] = []

        def append() -> None:
            source.on_stat = None
            source.data = LOCAL + b"more reply bytes\n"
            source.mtime += 1

        source.on_stat = append
        await self.poll(source, store, [], output.append)
        self.assertEqual(b"".join(output), LOCAL)
        self.assertEqual(store.restarts, 0)
        self.assertFalse(any("Disconnected" in text for text in store.connections))

    async def test_append_does_not_restart(self) -> None:
        source = FakeSource(LOCAL)
        store = RecordingStore()
        output: list[bytes] = []

        def append() -> None:
            source.data = LOCAL + CLOUD
            source.mtime += 1

        await self.poll(source, store, [append], output.append)
        self.assertEqual(b"".join(output), LOCAL + CLOUD)
        self.assertEqual(store.restarts, 0)

    async def test_reconnect_stays_pinned_and_detects_regression(self) -> None:
        source = FakeSource(LOCAL + CLOUD, all_requests=True)
        store = RecordingStore()
        output: list[bytes] = []

        def disconnect() -> None:
            source.bad_stat = True
            source.targets = b"other-phone\n"

        def reconnect() -> None:
            source.bad_stat = False
            source.data = LOCAL

        await self.poll(source, store, [disconnect, reconnect], output.append)
        self.assertEqual(b"".join(output), LOCAL + CLOUD + LOCAL)
        self.assertEqual(source.phone, "device-1")
        self.assertEqual(source.calls.count(("list", "targets")), 1)
        self.assertEqual(store.restarts, 1)
        self.assertNotIn("private data", " ".join(store.connections))

    async def test_missing_file_waits_then_reads_first_request(self) -> None:
        source = FakeSource()
        source.data = None
        store = RecordingStore()
        output: list[bytes] = []

        def create() -> None:
            source.data = CLOUD

        await self.poll(source, store, [create], output.append)
        self.assertTrue(any("Connected; waiting for first request" in text for text in store.connections))
        self.assertEqual(b"".join(output), CLOUD)
        self.assertFalse(any("Disconnected" in text for text in store.connections))

    async def test_disappeared_file_restarts_from_zero(self) -> None:
        source = FakeSource(LOCAL)
        store = RecordingStore()
        output: list[bytes] = []

        def remove() -> None:
            source.data = None

        def create() -> None:
            source.data = LOCAL + CLOUD

        await self.poll(source, store, [remove, create], output.append)
        self.assertEqual(b"".join(output), LOCAL + LOCAL + CLOUD)
        self.assertEqual(store.restarts, 1)

    async def test_no_targets_multiple_targets_and_malformed_metadata(self) -> None:
        for targets, status in (
            (b"[Empty]\r\n", "No phone"),
            (b"", "No phone"),
            (b"one\r\ntwo\r\n", "Multiple phones"),
            (b"bad target\x1b\n", "Invalid hdc target list"),
        ):
            with self.subTest(targets=targets):
                source = FakeSource()
                source.targets = targets
                store = RecordingStore()
                await self.poll(source, store, [])
                self.assertIn(status, store.connection)
                self.assertIsNone(source.phone)
                self.assertEqual(source.calls, [("list", "targets")])
        source = FakeSource()
        source.bad_stat = True
        store = RecordingStore()
        await self.poll(source, store, [])
        self.assertIn("Invalid remote file metadata", store.connection)
        self.assertEqual(source.offsets, [])

    async def test_discovery_recovers(self) -> None:
        source = FakeSource()
        source.targets = b"[Empty]\n"
        store = RecordingStore()

        def connect() -> None:
            source.targets = b"device-2\n"

        await self.poll(source, store, [connect])
        self.assertEqual(source.phone, "device-2")
        self.assertEqual(len(store.requests), 1)

    async def test_read_prompt_missing_and_multichunk(self) -> None:
        source = FakeSource()
        self.assertEqual(await source.read_prompt(), b"No request yet...\n")
        source.prompt = b"\r\n" + "世界".encode() * 25000 + b"\n"
        self.assertEqual(await source.read_prompt(), source.prompt)
        self.assertEqual(source.offsets.count(0), 2)
        self.assertEqual(source.offsets.count(65536), 2)
        self.assertEqual(source.offsets.count(131072), 2)
        self.assertEqual(source.calls.count(("list", "targets")), 1)
        source.prompt = b""
        self.assertEqual(await source.read_prompt(), b"")

    async def test_read_prompt_rejects_ambiguous_targets(self) -> None:
        source = FakeSource()
        source.targets = b"one\ntwo\n"
        with self.assertRaisesRegex(RuntimeError, "Multiple phones"):
            await source.read_prompt()

    async def test_explicit_target_never_discovers(self) -> None:
        source = FakeSource()
        source.phone = "explicit"
        store = RecordingStore()
        await self.poll(source, store, [])
        self.assertNotIn(("list", "targets"), source.calls)
        self.assertTrue(all(pin == "explicit" for pin in source.pins))

    async def test_marker_missing_fallback_and_live_upgrade(self) -> None:
        source = FakeSource()
        source.files["cloud-live.jsonl"] = event("begin", "cloud-1")
        store = RecordingStore()
        output: list[bytes] = []
        await self.poll(source, store, [lambda: source.mode("deepseek")], output.append)
        self.assertIn("rebuilt-app-needed", store.connections[0])
        self.assertIn("legacy local-live.txt fallback", store.connections[0])
        self.assertIn("mode=deepseek, log=cloud-live.jsonl", store.connection)
        self.assertEqual(b"".join(output), LOCAL + event("begin", "cloud-1"))
        self.assertEqual(store.restarts, 1)

    async def test_mode_validation_is_bounded_and_never_interpolates(self) -> None:
        invalid = (
            b"", b"x" * 1025, b"not json", b"\xff", b"[]", b"null",
            b'{"version":true,"mode":"local"}',
            b'{"version":2,"mode":"local"}',
            b'{"version":1,"mode":[]}',
            b'{"version":1,"mode":"../../settings.json; private"}',
        )
        for marker in invalid:
            with self.subTest(marker=marker[:40]):
                source = FakeSource()
                source.marker = marker
                store = RecordingStore()
                await self.poll(source, store, [])
                self.assertIn("Invalid generation-mode.json", store.connection)
                self.assertEqual(store.feeds, [])
                self.assertTrue(all(count <= 1025 for count in source.marker_reads))
                scripts = " ".join(args[-1] for args in source.calls)
                self.assertNotIn("settings.json", scripts)
                self.assertNotIn("private", store.connection)
                self.assertNotIn("local-live.txt", scripts)
        source = FakeSource()
        source.marker = b'{"version":1,"mode":"local"}' + b" " * 996
        source.files["local-live.jsonl"] = b""
        store = RecordingStore()
        await self.poll(source, store, [])
        self.assertIn("mode=local", store.connection)
        self.assertTrue(all(count <= 1025 for count in source.marker_reads))

    async def test_modes_latest_begin_json_byte_offsets_and_all(self) -> None:
        first = (event("begin", "first", prompt="世界") + event("delta", "first", text="café")
                 + event("end", "first", finish="stop"))
        last = event("begin", "last", prompt="世界") + event("delta", "last", text="new")
        suffix = b'{"event":"begin","id":"unfinished"'
        for mode, stem in (("deepseek", "cloud"), ("local", "local"), ("server", "server")):
            for all_requests in (False, True):
                with self.subTest(mode=mode, all_requests=all_requests):
                    source = FakeSource(all_requests=all_requests)
                    source.mode(mode)
                    source.files[stem + "-live.jsonl"] = first + last + suffix
                    store = RecordingStore()
                    output: list[bytes] = []
                    await self.poll(source, store, [], output.append)
                    self.assertEqual(b"".join(output), (first if all_requests else b"") + last)
                    self.assertEqual(b"".join(store.feeds), (first if all_requests else b"") + last)
                    self.assertIn(f"mode={mode}, log={stem}-live.jsonl", store.connection)
                    self.assertFalse(any("grep -b" in args[-1] for args in source.calls))

    async def test_attach_retains_completed_artifact_before_latest_json_and_capture(self) -> None:
        code = 'function view() { return "世界"; }\n'
        for mode, stem in (("deepseek", "cloud"), ("local", "local"), ("server", "server")):
            for sequenced in (False, True):
                for history in (b"", event("begin", "old") + event("end", "old", finish="stop")):
                    with self.subTest(mode=mode, sequenced=sequenced, history=bool(history)):
                        def record(action: str, identity: str, seq: int, **fields: Any) -> bytes:
                            return event(action, identity, **({"seq": seq} if sequenced else {}), **fields)

                        artifact = (record("begin", "artifact", 0, source=stem, kind="assembled source",
                                           model="", turn="", prompt="")
                                    + record("delta", "artifact", 1, text=code)
                                    + record("end", "artifact", 2, finish="stop"))
                        latest = (record("begin", "latest", 0, source=stem, kind="plan",
                                         prompt="世界" * 25000)
                                  + record("delta", "latest", 1, text='{"plan":'))
                        tail = (record("delta", "latest", 2, text='"next"}')
                                + record("end", "latest", 3, finish="stop"))
                        source = FakeSource()
                        source.mode(mode)
                        source.files[stem + "-live.jsonl"] = history + artifact + latest
                        store = RecordingStore()
                        output: list[bytes] = []

                        def append() -> None:
                            source.files[stem + "-live.jsonl"] = history + artifact + latest + tail

                        await self.poll(source, store, [append], output.append)
                        capture = b"".join(output)
                        self.assertEqual(capture, artifact + latest + tail)
                        self.assertEqual(capture, b"".join(store.feeds))
                        for size in (1, len(capture)):
                            replay = LiveStore()
                            for offset in range(0, len(capture), size):
                                replay.feed(capture[offset:offset + size])
                            replay.end_stream()
                            self.assertEqual([request.request_id for request in replay.requests],
                                             ["artifact", "latest"])
                            self.assertEqual([request.reply for request in replay.requests],
                                             [code, '{"plan":"next"}'])
                            self.assertTrue(all(request.finish == "stop" for request in replay.requests))
                            self.assertIs(replay.current, replay.requests[-1])
                        self.assertEqual(store.requests[0].kind, "assembled source")
                        self.assertEqual(store.requests[0].reply, code)
                        self.assertEqual(store.current, store.requests[-1])

    async def test_attach_retains_only_newest_completed_artifact(self) -> None:
        old = (event("begin", "previous", kind="assembled source")
               + event("delta", "previous", text="previous code")
               + event("end", "previous", finish="stop"))
        newest = (event("begin", "newest", kind="assembled source", prompt="世界" * 25000)
                  + event("delta", "newest", text="accepted code")
                  + event("end", "newest", finish="stop"))
        for latest in (b"", event("begin", "plan", kind="plan") + event("end", "plan", finish="stop")):
            for all_requests in (False, True):
                with self.subTest(latest=bool(latest), all_requests=all_requests):
                    source = FakeSource(all_requests=all_requests)
                    source.mode("local")
                    source.files["local-live.jsonl"] = old + newest + latest
                    store = RecordingStore()
                    output: list[bytes] = []
                    await self.poll(source, store, [], output.append)
                    expected = (old if all_requests else b"") + newest + latest
                    self.assertEqual(b"".join(output), expected)
                    self.assertEqual(b"".join(store.feeds), expected)
                    self.assertEqual([request.request_id for request in store.requests],
                                     (["previous"] if all_requests else []) + ["newest"]
                                     + (["plan"] if latest else []))
                    self.assertTrue(all(request.finish == "stop" for request in store.requests))

    async def test_attach_artifact_preserves_earlier_active_concurrent_begin(self) -> None:
        history = (event("begin", "old", kind="assembled source")
                   + event("end", "old", finish="stop"))
        for active_first in (False, True):
            with self.subTest(active_first=active_first):
                active = event("begin", "active") + event("delta", "active", text="started")
                artifact = (event("begin", "artifact", kind="assembled source")
                            + event("delta", "artifact", text="accepted code")
                            + event("end", "artifact", finish="stop"))
                latest = event("begin", "latest", kind="plan") + event("end", "latest", finish="stop")
                retained = (active + artifact if active_first else artifact + active) + latest
                source = FakeSource()
                source.mode("local")
                source.files["local-live.jsonl"] = history + retained
                store = RecordingStore()
                output: list[bytes] = []
                tail = (event("delta", "active", text=" continued")
                        + event("end", "active", finish="stop"))

                def append() -> None:
                    source.files["local-live.jsonl"] = history + retained + tail

                await self.poll(source, store, [append], output.append)
                self.assertEqual(b"".join(output), retained + tail)
                self.assertEqual(b"".join(output), b"".join(store.feeds))
                self.assertEqual(len(store.requests), 3)
                self.assertEqual(next(request.reply for request in store.requests
                                      if request.request_id == "active"), "started continued")
                self.assertTrue(all(request.finish == "stop" for request in store.requests))

    async def test_attach_ignores_malformed_artifact_begins(self) -> None:
        invalid = [
            event("begin", " ", kind="assembled source"),
            event("begin", "x" * (MAX_MARKER_CHARS + 1), kind="assembled source"),
            event("begin", "bad", kind="assembled source", source="unknown"),
            b'{"event":"begin","id":"bad","kind":"assembled source"}\n',
            b'{"event":"begin","kind":"assembled source",broken}\n',
            event("begin", "bad", kind="assembled source", prompt="x" * _MAX_JSON_LINE),
        ]
        invalid.extend(event("begin", "bad", kind="assembled source", seq=seq)
                       for seq in (None, True, -1, 1, 10**18 + 1))
        invalid.extend(event("begin", "bad", kind="assembled source", **{field: None})
                       for field in ("model", "turn", "time", "prompt"))
        latest = event("begin", "latest", kind="plan") + event("delta", "latest", text='{"next":1}')
        for malformed in invalid:
            with self.subTest(malformed=malformed[:100]):
                source = FakeSource()
                source.mode("local")
                source.files["local-live.jsonl"] = malformed + latest
                store = RecordingStore()
                output: list[bytes] = []
                await self.poll(source, store, [], output.append)
                self.assertEqual(b"".join(output), latest)
                self.assertEqual([request.request_id for request in store.requests], ["latest"])
                self.assertEqual(store.requests[0].reply, '{"next":1}')

    async def test_attach_malformed_newer_artifact_does_not_hide_valid_artifact(self) -> None:
        artifact = (event("begin", "artifact", kind="assembled source")
                    + event("delta", "artifact", text="accepted code")
                    + event("end", "artifact", finish="stop"))
        latest = event("begin", "latest", kind="plan") + event("end", "latest", finish="stop")
        malformed = event("begin", "bad", kind="assembled source", seq=1)
        source = FakeSource()
        source.mode("local")
        source.files["local-live.jsonl"] = artifact + latest + malformed
        store = RecordingStore()
        output: list[bytes] = []
        await self.poll(source, store, [], output.append)
        self.assertEqual(b"".join(output), artifact + latest + malformed)
        self.assertEqual([request.request_id for request in store.requests], ["artifact", "latest"])
        self.assertEqual(store.requests[0].reply, "accepted code")

    async def test_attach_does_not_extend_scan_for_artifact_outside_window(self) -> None:
        artifact = (event("begin", "artifact", kind="assembled source")
                    + event("end", "artifact", finish="stop"))
        history = artifact + b"x" * (_MAX_JSON_SCAN * 2) + b"\n"
        latest = event("begin", "latest", kind="plan") + event("end", "latest", finish="stop")
        source = FakeSource()
        source.mode("local")
        source.files["local-live.jsonl"] = history + latest
        store = RecordingStore()
        output: list[bytes] = []
        await self.poll(source, store, [], output.append)
        self.assertEqual(b"".join(output), latest)
        self.assertEqual([request.request_id for request in store.requests], ["latest"])
        self.assertGreaterEqual(min(source.offsets), len(history + latest) - _MAX_JSON_SCAN)

    async def test_attach_finds_artifact_inside_large_log_scan_suffix(self) -> None:
        history = b"x" * (_MAX_JSON_SCAN * 2) + b"\n"
        artifact = (event("begin", "artifact", kind="assembled source", prompt="世界" * 25000)
                    + event("delta", "artifact", text="accepted code")
                    + event("end", "artifact", finish="stop"))
        latest = event("begin", "latest", kind="plan") + event("end", "latest", finish="stop")
        source = FakeSource()
        source.mode("local")
        source.files["local-live.jsonl"] = history + artifact + latest
        store = RecordingStore()
        output: list[bytes] = []
        await self.poll(source, store, [], output.append)
        self.assertEqual(b"".join(output), artifact + latest)
        self.assertEqual([request.request_id for request in store.requests], ["artifact", "latest"])
        self.assertEqual(store.requests[0].reply, "accepted code")
        self.assertGreaterEqual(min(source.offsets), len(history + artifact + latest) - _MAX_JSON_SCAN)

    async def test_attach_completed_artifact_scans_bounded_history_in_batches(self) -> None:
        transaction = (event("begin", "old") + event("delta", "old", text="x" * 1000)
                       + event("end", "old", finish="stop"))
        artifact = (event("begin", "artifact", kind="assembled source")
                    + event("delta", "artifact", text="accepted code")
                    + event("end", "artifact", finish="stop"))
        latest = event("begin", "latest", kind="plan") + event("end", "latest", finish="stop")
        counts = []
        for size in (1_400_000, _MAX_JSON_SCAN * 2):
            with self.subTest(size=size):
                history = b"".join(
                    event("begin", f"old-{index}") + event("delta", f"old-{index}", text="x" * 1000)
                    + event("end", f"old-{index}", finish="stop")
                    for index in range(size // len(transaction) + 1)
                )
                source = FakeSource()
                source.mode("local")
                source.files["local-live.jsonl"] = history + artifact + latest
                store = RecordingStore()
                output: list[bytes] = []
                await self.poll(source, store, [], output.append)
                self.assertEqual(b"".join(output), artifact + latest)
                self.assertEqual([request.request_id for request in store.requests], ["artifact", "latest"])
                self.assertEqual(store.requests[0].reply, "accepted code")
                self.assertEqual(min(source.offsets), max(0, len(history + artifact + latest) - _MAX_JSON_SCAN))
                self.assertLessEqual(len(source.calls), 90)
                counts.append(len(source.calls))
        self.assertLess(counts[0], counts[1])

    async def test_attach_artifact_resolves_active_delta_before_stopping(self) -> None:
        for gap in (140000, _MAX_JSON_SCAN + 65536):
            for sequenced in (False, True):
                with self.subTest(gap=gap, sequenced=sequenced):
                    def record(action: str, identity: str, seq: int, **fields: Any) -> bytes:
                        return event(action, identity, **({"seq": seq} if sequenced else {}), **fields)

                    history = record("begin", "old", 0) + record("end", "old", 1, finish="stop")
                    active = (record("begin", "A", 0) + record("delta", "A", 1, text="started")
                              + (b"x" * 1000 + b"\n") * (gap // 1001 + 1))
                    artifact = (record("begin", "artifact", 0, kind="assembled source")
                                + record("delta", "artifact", 1, text="accepted code")
                                + record("end", "artifact", 2, finish="stop"))
                    latest = (record("begin", "B", 0) + record("delta", "A", 2, text=" continued")
                              + record("end", "B", 1, finish="stop"))
                    source = FakeSource()
                    source.mode("local")
                    source.files["local-live.jsonl"] = history + active + artifact + latest
                    store = RecordingStore()
                    output: list[bytes] = []
                    tail = record("delta", "A", 3, text=" done") + record("end", "A", 4, finish="stop")

                    def append() -> None:
                        source.files["local-live.jsonl"] = history + active + artifact + latest + tail

                    await self.poll(source, store, [append], output.append)
                    self.assertEqual(b"".join(output), active + artifact + latest + tail)
                    self.assertEqual([request.request_id for request in store.requests], ["A", "artifact", "B"])
                    self.assertEqual(store.requests[0].reply, "started continued done")
                    self.assertTrue(all(request.finish == "stop" for request in store.requests))

    async def test_attach_ignores_invalid_delta_dependencies_and_completed_orphans(self) -> None:
        malformed = [
            event("delta", "missing", text="x", channel="invalid"),
            event("delta", "missing", text=None),
            event("delta", "missing", text="x", seq=True),
            event("delta", "missing", text="x", seq=-1),
            event("delta", "missing", text="x", seq=10**18 + 1),
            event("delta", " ", text="x"),
            event("delta", "x" * (MAX_MARKER_CHARS + 1), text="x"),
            event("end", "completed", finish="stop"),
            event("delta", "completed", text="ignored after end"),
        ]
        history = b"x" * 140000 + b"\n"
        artifact = (event("begin", "artifact", kind="assembled source")
                    + event("delta", "artifact", text="accepted code")
                    + event("end", "artifact", finish="stop"))
        for trailing in malformed:
            with self.subTest(trailing=trailing[:100]):
                source = FakeSource()
                source.mode("local")
                suffix = artifact + trailing
                if b'"id": "completed"' in trailing:
                    suffix = (event("delta", "completed", text="finished earlier")
                              + event("end", "completed", finish="stop") + suffix)
                source.files["local-live.jsonl"] = history + suffix
                store = RecordingStore()
                await self.poll(source, store, [])
                self.assertEqual([request.request_id for request in store.requests], ["artifact"])
                self.assertEqual(store.requests[0].reply, "accepted code")
                self.assertEqual(min(source.offsets), 0)
                self.assertEqual(len(source.offsets), 4)

    async def test_attach_pending_or_torn_artifact_keeps_completed_source(self) -> None:
        artifact = (event("begin", "artifact", kind="assembled source")
                    + event("delta", "artifact", text="accepted code")
                    + event("end", "artifact", finish="stop"))
        pending = event("begin", "pending", kind="assembled source")
        for trailing in (pending, pending + event("delta", "pending", text="unfinished"),
                         pending + event("end", "pending", finish="stop").rstrip(b"\n"),
                         pending[:len(pending) // 2]):
            with self.subTest(trailing=trailing):
                source = FakeSource()
                source.mode("local")
                history = b"x" * 140000 + b"\n"
                source.files["local-live.jsonl"] = history + artifact + trailing
                store = RecordingStore()
                output: list[bytes] = []
                await self.poll(source, store, [], output.append)
                self.assertTrue(b"".join(output).startswith(artifact))
                self.assertEqual(store.requests[0].request_id, "artifact")
                self.assertEqual(store.requests[0].reply, "accepted code")
                self.assertEqual(store.requests[0].finish, "stop")
                self.assertEqual(len(source.offsets), 4)

    async def test_tail_early_stop_still_rejects_rotation_and_mode_switch(self) -> None:
        artifact = (event("begin", "artifact", kind="assembled source")
                    + event("delta", "artifact", text="accepted code")
                    + event("end", "artifact", finish="stop"))
        replacement = event("begin", "replacement", source="server", prompt="x" * 1000)
        for change in ("inode", "content", "mode"):
            with self.subTest(change=change):
                source = FakeSource()
                source.mode("local")
                source.files["local-live.jsonl"] = b"x" * 140000 + b"\n" + artifact
                store = RecordingStore()
                output: list[bytes] = []

                def replace(offset: int, count: int) -> None:
                    source.on_read = None
                    if change == "mode":
                        source.files["server-live.jsonl"] = replacement
                        source.mode("server")
                    else:
                        source.files["local-live.jsonl"] = b"y" * 140000 + b"\n" + replacement
                        if change == "inode":
                            source.inode += 1

                source.on_read = replace
                await self.poll(source, store, [lambda: None], output.append)
                expected = replacement if change == "mode" else b"y" * 140000 + b"\n" + replacement
                self.assertEqual(b"".join(output), expected)
                self.assertEqual([request.request_id for request in store.requests], ["replacement"])
                self.assertEqual(store.restarts, 1)

    async def test_attach_publishes_connection_before_awaiting_scan(self) -> None:
        source = FakeSource()
        source.mode("local")
        source.files["local-live.jsonl"] = event("begin", "latest")
        store = RecordingStore()
        entered = asyncio.Event()
        release = asyncio.Event()
        scan = source._json_start_offset

        async def delayed_scan(*args: Any) -> int:
            entered.set()
            await release.wait()
            return await scan(*args)

        with patch.object(source, "_json_start_offset", delayed_scan):
            task = asyncio.create_task(source.run(store))
            try:
                await asyncio.wait_for(entered.wait(), 1)
                self.assertEqual(store.connection,
                                 "Connected; locating latest request; mode=local, log=local-live.jsonl")
                self.assertGreater(store.revision, 0)
                self.assertEqual(store.feeds, [])
            finally:
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task

    async def test_attach_keeps_open_run_between_completed_requests(self) -> None:
        from local_live_runs import generations

        history = event("begin", "old") + event("end", "old", finish="stop")
        active = (event("run_begin", "A", title="same", mode="local", source="local", time="now")
                  + event("begin", "plan-A", run_id="A", prompt="x" * 75000)
                  + event("delta", "plan-A", text="completed plan")
                  + event("end", "plan-A", finish="stop"))
        accepted = (event("run_begin", "B", title="same", mode="local", source="local", time="now")
                    + event("begin", "code-B", run_id="B", kind="assembled source")
                    + event("delta", "code-B", text="B source") + event("end", "code-B", finish="stop")
                    + event("run_end", "B", outcome="accepted", time="later"))
        source = FakeSource()
        source.mode("local")
        source.files["local-live.jsonl"] = history + active + accepted
        store = RecordingStore()
        output: list[bytes] = []
        tail = (event("begin", "screen-A", run_id="A")
                + event("delta", "screen-A", text="next request")
                + event("run_end", "A", outcome="failed", time="later"))

        def resume() -> None:
            a, b = generations(store)
            self.assertEqual((a.identity, a.status), ("run:A", "writing"))
            self.assertEqual((b.identity, b.code), ("run:B", "B source"))
            source.files["local-live.jsonl"] = history + active + accepted + tail

        await self.poll(source, store, [resume], output.append)
        self.assertEqual(b"".join(output), active + accepted + tail)
        a, b = generations(store)
        self.assertEqual([r.request_id for r in a.requests], ["plan-A", "screen-A"])
        self.assertEqual((a.status, b.status), ("error", "done"))

    async def test_phone_mode_updates_without_bytes_and_history_is_uncertain(self) -> None:
        source = FakeSource()
        source.mode("local")
        source.files.update({"local-live.jsonl": b"", "cloud-live.jsonl": b"", "server-live.jsonl": None})
        store = RecordingStore()
        revisions: list[int] = []

        def cloud() -> None:
            self.assertEqual(store.active_mode, "local")
            self.assertFalse(store.history_complete)
            revisions.append(store.revision)
            source.mode("deepseek")

        def server() -> None:
            self.assertEqual(store.active_mode, "deepseek")
            self.assertGreater(store.revision, revisions[-1])
            revisions.append(store.revision)
            source.mode("server")

        await self.poll(source, store, [cloud, server])
        self.assertEqual(store.active_mode, "server")
        self.assertGreater(store.revision, revisions[-1])
        self.assertEqual(store.feeds, [])
        source = FakeSource(all_requests=True)
        source.mode("local")
        source.files["local-live.jsonl"] = event("begin", "a")
        store = RecordingStore()
        await self.poll(source, store, [])
        self.assertFalse(store.history_complete)
        self.assertEqual(store.active_mode, "local")

    async def test_attach_retains_two_accepted_runs_for_diff(self) -> None:
        from local_live_runs import generations

        def accepted(identity: str) -> bytes:
            return (event("run_begin", identity, title=identity, mode="local", source="local", time="now")
                    + event("begin", "code-" + identity, kind="assembled source", run_id=identity)
                    + event("delta", "code-" + identity, text=identity)
                    + event("end", "code-" + identity, finish="stop")
                    + event("run_end", identity, outcome="accepted", time="later"))

        source = FakeSource()
        source.mode("local")
        source.files["local-live.jsonl"] = accepted("old") + accepted("prior") + accepted("latest")
        store = RecordingStore()
        output: list[bytes] = []
        await self.poll(source, store, [], output.append)
        self.assertEqual(b"".join(output), accepted("prior") + accepted("latest"))
        prior, latest = generations(store)
        self.assertEqual((prior.previous_code, prior.baseline_known), (None, False))
        self.assertEqual((latest.previous_code, latest.baseline_known), ("prior", True))

    async def test_run_attach_includes_latest_and_accepted_enclosing_runs(self) -> None:
        from local_live_runs import generations

        def run(action: str, identity: str, **fields: Any) -> bytes:
            defaults = ({"title": "Same title", "mode": "local", "source": "local", "time": "now"}
                        if action == "run_begin" else {"outcome": "accepted", "time": "later"})
            return event(action, identity, **{**defaults, **fields})

        old = run("run_begin", "old") + run("run_end", "old", outcome="failed")
        accepted = (run("run_begin", "accepted")
                    + event("begin", "plan", run_id="accepted") + event("end", "plan", finish="stop")
                    + event("begin", "code", run_id="accepted", kind="assembled source")
                    + event("delta", "code", text="accepted code") + event("end", "code", finish="stop")
                    + run("run_end", "accepted"))
        for latest in (run("run_begin", "latest"),
                       run("run_begin", "latest") + run("run_end", "latest", outcome="failed"),
                       run("run_begin", "latest") + event("begin", "new", run_id="latest", prompt="x" * 75000)):
            with self.subTest(latest_size=len(latest)):
                source = FakeSource()
                source.mode("local")
                source.files["local-live.jsonl"] = old + accepted + latest
                store = RecordingStore()
                output: list[bytes] = []
                await self.poll(source, store, [], output.append)
                self.assertEqual(b"".join(output), accepted + latest)
                self.assertEqual([run.run_id for run in store.runs], ["accepted", "latest"])
                self.assertEqual(generations(store)[0].code, "accepted code")

    async def test_run_attach_latest_begin_differs_from_last_ended_run(self) -> None:
        history = event("begin", "old") + event("end", "old", finish="stop")
        accepted = (event("run_begin", "A", title="same", mode="local", source="local", time="now")
                    + event("begin", "code", kind="assembled source", run_id="A")
                    + event("delta", "code", text="A source") + event("end", "code", finish="stop"))
        latest = (event("run_begin", "B", title="same", mode="local", source="local", time="now")
                  + event("run_end", "B", outcome="failed", time="later")
                  + event("run_end", "A", outcome="accepted", time="later"))
        source = FakeSource()
        source.mode("local")
        source.files["local-live.jsonl"] = history + accepted + latest
        store = RecordingStore()
        output: list[bytes] = []
        await self.poll(source, store, [], output.append)
        self.assertEqual(b"".join(output), accepted + latest)
        self.assertEqual([run.run_id for run in store.runs], ["A", "B"])

    async def test_run_attach_rejected_artifact_cannot_hide_accepted_source(self) -> None:
        from local_live_runs import generations

        def transaction(identity: str, outcome: str) -> bytes:
            return (event("run_begin", identity, title="same", mode="local", source="local", time="now")
                    + event("begin", "code-" + identity, kind="assembled source", run_id=identity)
                    + event("delta", "code-" + identity, text=identity)
                    + event("end", "code-" + identity, finish="stop")
                    + event("run_end", identity, outcome=outcome, time="later"))

        accepted = transaction("accepted", "accepted")
        for outcome in ("failed", "cancelled"):
            source = FakeSource()
            source.mode("local")
            history = transaction("old", "accepted")
            latest = transaction("latest", outcome)
            source.files["local-live.jsonl"] = history + accepted + latest
            store = RecordingStore()
            output: list[bytes] = []
            await self.poll(source, store, [], output.append)
            self.assertEqual(b"".join(output), history + accepted + latest)
            baseline, previous, failed = generations(store)
            self.assertFalse(baseline.baseline_known)
            self.assertTrue(previous.baseline_known)
            self.assertEqual(previous.previous_code, "old")
            self.assertEqual(previous.code, "accepted")
            self.assertEqual(failed.code, "")
            self.assertEqual(failed.previous_code, "accepted")

    async def test_run_attach_resolves_context_before_early_stop_and_scan_limit(self) -> None:
        from local_live_runs import generations

        for gap in (140000, _MAX_JSON_SCAN + 65536):
            for run_end_first in (False, True):
                with self.subTest(gap=gap, run_end_first=run_end_first):
                    old = event("begin", "old") + event("end", "old", finish="stop")
                    run_begin = event("run_begin", "R", title="run", mode="local", source="local", time="now")
                    request = event("begin", "active", run_id="R")
                    padding = (b"x" * 1000 + b"\n") * (gap // 1001 + 1)
                    run_end = event("run_end", "R", outcome="accepted", time="later")
                    artifact = (event("begin", "code", run_id="R", kind="assembled source")
                                + event("delta", "code", text="source") + event("end", "code", finish="stop"))
                    suffix = ((run_end + artifact) if run_end_first else (artifact + run_end))
                    suffix += event("delta", "active", text="late request delta")
                    data = old + run_begin + request + padding + suffix
                    source = FakeSource()
                    source.mode("local")
                    source.files["local-live.jsonl"] = data
                    store = RecordingStore()
                    output: list[bytes] = []
                    await self.poll(source, store, [], output.append)
                    self.assertEqual(b"".join(output), data[len(old):])
                    generation, = generations(store)
                    self.assertEqual((generation.status, generation.code), ("done", "source"))
                    self.assertEqual(generation.requests[0].reply, "late request delta")

    async def test_run_attach_concurrent_late_delta_does_not_cross_group(self) -> None:
        from local_live_runs import generations

        history = event("begin", "old") + event("end", "old", finish="stop")
        active = (event("run_begin", "A", title="same", mode="local", source="local", time="now")
                  + event("begin", "a", run_id="A") + event("delta", "a", text="A")
                  + b"x" * 140000 + b"\n")
        accepted = (event("run_begin", "B", title="same", mode="local", source="local", time="now")
                    + event("begin", "b", run_id="B", kind="assembled source")
                    + event("delta", "b", text="B source") + event("end", "b", finish="stop")
                    + event("run_end", "B", outcome="accepted", time="later")
                    + event("delta", "a", text=" late"))
        source = FakeSource()
        source.mode("local")
        source.files["local-live.jsonl"] = history + active + accepted
        store = RecordingStore()
        output: list[bytes] = []
        await self.poll(source, store, [], output.append)
        self.assertEqual(b"".join(output), active + accepted)
        a, b = generations(store)
        self.assertEqual((a.code, b.code), ("", "B source"))
        self.assertEqual([r.reply for r in a.requests], ["A late"])
        self.assertEqual(a.status, "writing")

    async def test_run_attach_scans_1_4mb_in_batches_under_five_seconds(self) -> None:
        import time

        history = (event("run_begin", "old", title="old", mode="local", source="local", time="old")
                   + event("run_end", "old", outcome="failed", time="old")
                   + b"x" * 1_400_000 + b"\n")
        accepted = (event("run_begin", "R", title="run", mode="local", source="local", time="now")
                    + event("begin", "code", run_id="R", kind="assembled source")
                    + event("delta", "code", text="source") + event("end", "code", finish="stop")
                    + event("run_end", "R", outcome="accepted", time="later"))
        latest = event("run_begin", "S", title="latest", mode="local", source="local", time="now")
        source = FakeSource()
        source.mode("local")
        source.files["local-live.jsonl"] = history + accepted + latest
        store = RecordingStore()
        output: list[bytes] = []
        started = time.monotonic()
        await self.poll(source, store, [], output.append)
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(b"".join(output), accepted + latest)
        self.assertEqual(min(source.offsets), 0)
        self.assertLessEqual(len(source.calls), 40)

    async def test_run_boundary_validation_matches_store_and_drops_bad_context(self) -> None:
        from local_live_source import _json_boundary

        for action in ("run_begin", "run_end"):
            defaults = ({"title": "title", "mode": "local", "source": "local", "time": "now"}
                        if action == "run_begin" else {"outcome": "accepted", "time": "later"})
            valid = event(action, "R", **defaults)
            self.assertIsNotNone(_json_boundary(valid))
            for key, value in (("id", []), ("id", "bad\nID"), ("id", "x" * 257), ("time", []),
                               ("seq", True), ("seq", 10**19)):
                malformed = event(action, "R", **{**defaults, key: value}) if key != "id" else event(action, value, **defaults)
                self.assertIsNone(_json_boundary(malformed))
            for field in defaults:
                malformed = event(action, "R", **{**defaults, field: []})
                self.assertIsNone(_json_boundary(malformed))
        for key, value in (("run_id", []), ("run_id", "bad\nID"), ("mode", []), ("mode", "unknown")):
            self.assertIsNone(_json_boundary(event("begin", "a", **{key: value})))

    async def test_latest_begin_crosses_chunk_boundary(self) -> None:
        first = event("begin", "first") + event("end", "first", finish="stop")
        last = event("begin", "last", prompt="世界" * 25000)
        source = FakeSource()
        source.mode("server")
        source.files["server-live.jsonl"] = first + last + event("end", "last", finish="stop")
        store = RecordingStore()
        output: list[bytes] = []
        await self.poll(source, store, [], output.append)
        self.assertEqual(b"".join(output), last + event("end", "last", finish="stop"))
        self.assertEqual(b"".join(store.feeds), b"".join(output))

    async def test_latest_begin_ignores_invalid_or_incomplete_records(self) -> None:
        for padding in (0, 1, 65470, 65535, 65536, 65537, 131071):
            with self.subTest(padding=padding):
                source = FakeSource()
                source.mode("local")
                first = event("begin", "old", prompt="x" * padding) + event("end", "old", finish="stop")
                last = event("begin", "new")
                suffix = b'{"event":"begin","id":[]}\n{"event":"begin","id":"pending"}'
                source.files["local-live.jsonl"] = first + last + suffix
                store = RecordingStore()
                output: list[bytes] = []
                await self.poll(source, store, [], output.append)
                self.assertEqual(b"".join(output), last + suffix.split(b"\n")[0] + b"\n")

    async def test_latest_begin_matches_parser_validation(self) -> None:
        invalid = [
            event("begin", " "), event("begin", "x" * (MAX_MARKER_CHARS + 1)),
            event("begin", "bad", seq=True), event("begin", "bad", seq=-1),
            event("begin", "bad", seq=1), event("begin", "bad", seq=10**18 + 1),
            event("begin", "bad", source="unknown"),
            b'{"event":"begin","id":"missing"}\n',
        ]
        invalid.extend(event("begin", "bad", **{field: None})
                       for field in ("kind", "model", "turn", "time", "prompt"))
        for trailing in invalid:
            with self.subTest(trailing=trailing[:100]):
                source = FakeSource()
                source.mode("local")
                old = event("begin", "old") + event("end", "old", finish="stop")
                latest = event("begin", "latest", seq=0) + event("delta", "latest", text="世界", seq=1)
                source.files["local-live.jsonl"] = old + latest + trailing
                store = RecordingStore()
                output: list[bytes] = []
                await self.poll(source, store, [], output.append)
                self.assertEqual(b"".join(output), latest + trailing)
                self.assertEqual([request.request_id for request in store.requests], ["latest"])
                self.assertEqual(store.requests[0].reply, "世界")

    async def test_attach_retains_active_concurrent_requests_not_finished_history(self) -> None:
        for sequenced in (False, True):
            for ended in (None, "A", "B"):
                for all_requests in (False, True):
                    with self.subTest(sequenced=sequenced, ended=ended, all_requests=all_requests):
                        def record(kind: str, identity: str, seq: int, **fields: Any) -> bytes:
                            return event(kind, identity, **({"seq": seq} if sequenced else {}), **fields)

                        old = record("begin", "old", 0) + record("end", "old", 1, finish="stop")
                        active = (record("begin", "A", 0, prompt="世界" * 25000)
                                  + record("delta", "A", 1, text="A first")
                                  + record("begin", "B", 0)
                                  + record("delta", "B", 1, text="B first"))
                        if ended is not None:
                            active += record("end", ended, 2, finish="stop")
                        source = FakeSource(all_requests=all_requests)
                        source.mode("local")
                        source.files["local-live.jsonl"] = old + active
                        store = RecordingStore()
                        output: list[bytes] = []

                        def append() -> None:
                            tail = b"".join(record("delta", identity, 2, text=" 世界")
                                            + record("end", identity, 3, finish="stop")
                                            for identity in ("A", "B") if identity != ended)
                            source.files["local-live.jsonl"] = old + active + tail

                        await self.poll(source, store, [append], output.append)
                        retained = ["B"] if ended == "A" and not all_requests else ["A", "B"]
                        self.assertEqual([request.request_id for request in store.requests],
                                         (["old"] if all_requests else []) + retained)
                        self.assertEqual([request.reply for request in store.requests[-len(retained):]],
                                         [identity + " first" + (" 世界" if identity != ended else "")
                                          for identity in retained])
                        self.assertTrue(all(request.finish == "stop" for request in store.requests))
                        self.assertEqual(b"".join(output), b"".join(store.feeds))

    async def test_legacy_partial_upgrade_only_adds_newline_at_boundary(self) -> None:
        for complete in (False, True):
            with self.subTest(complete=complete):
                raw = LOCAL if complete else LOCAL.rstrip(b"\r\n")
                source = FakeSource(raw)
                begin = event("begin", "cloud-1", source="cloud")
                source.files["cloud-live.jsonl"] = begin
                store = RecordingStore()
                output: list[bytes] = []
                await self.poll(source, store, [lambda: source.mode("deepseek")], output.append)
                self.assertEqual(b"".join(output), raw + (b"" if complete else b"\n") + begin)
                self.assertEqual(store.feeds, [raw, begin])

    def test_pending_cap_drop_through_newline_and_exact_limit(self) -> None:
        bookmark = _Bookmark()
        chunk = b"x" * 65536
        for _ in range(_MAX_JSON_LINE // len(chunk)):
            self.assertEqual(bookmark.lines(chunk), b"")
            self.assertLessEqual(len(bookmark.pending), _MAX_JSON_LINE)
        self.assertEqual(len(bookmark.pending), _MAX_JSON_LINE)
        self.assertEqual(bookmark.lines(b"\n"), chunk * 32 + b"\n")
        self.assertFalse(bookmark.dropping)
        for _ in range(128):
            self.assertEqual(bookmark.lines(chunk), b"")
            self.assertLessEqual(len(bookmark.pending), _MAX_JSON_LINE)
        self.assertTrue(bookmark.dropping)
        self.assertEqual(bookmark.pending, b"")
        valid = event("begin", "recovered")
        self.assertEqual(bookmark.lines(b'{"event":"begin","id":"fake"}\n' + valid), valid)
        self.assertFalse(bookmark.dropping)
        bookmark.lines(chunk * 33)
        bookmark.reset()
        self.assertFalse(bookmark.dropping)
        self.assertEqual(bookmark.lines(valid), valid)

    async def test_oversized_pending_recovers_after_switch_and_append(self) -> None:
        source = FakeSource(all_requests=True)
        source.mode("local")
        begin = event("begin", "local-1")
        oversized = b'{"text":"' + b"x" * (_MAX_JSON_LINE + 1)
        cloud = event("begin", "cloud-1")
        valid = event("delta", "local-1", text="世界")
        source.files.update({"local-live.jsonl": begin + oversized, "cloud-live.jsonl": cloud})
        store = RecordingStore()

        def recover() -> None:
            source.files["local-live.jsonl"] = begin + oversized + b'"}\n' + valid
            source.mode("local")

        await self.poll(source, store, [lambda: source.mode("deepseek"), recover])
        self.assertEqual(store.feeds, [begin, cloud, valid])
        self.assertEqual(store.restarts, 2)

    async def test_backward_scan_caps_suffix_and_keeps_byte_offsets(self) -> None:
        first = event("begin", "old") + event("end", "old", finish="stop")
        last = event("begin", "latest", prompt="世界")
        giant = b"x" * (_MAX_JSON_LINE * 8)
        for complete in (False, True):
            with self.subTest(complete=complete):
                source = FakeSource()
                source.mode("local")
                source.files["local-live.jsonl"] = first + last + giant + (b"\n" if complete else b"")
                selected = await source._selection()
                snapshot = await source._stat(selected.log)
                self.assertIsNotNone(snapshot)
                if snapshot is None:
                    raise AssertionError("missing fixture")
                tracemalloc.start()
                try:
                    offset = await source._json_start_offset(snapshot, selected)
                    _, peak = tracemalloc.get_traced_memory()
                finally:
                    tracemalloc.stop()
                self.assertEqual(offset, len(first))
                self.assertLess(min(source.offsets), snapshot.size - _MAX_JSON_SCAN)
                self.assertLess(peak, _MAX_JSON_LINE * 5)

    async def test_attach_finds_active_begin_beyond_scan_window(self) -> None:
        for invalid_begin in (False, True):
            with self.subTest(invalid_begin=invalid_begin):
                source = FakeSource()
                source.mode("local")
                history = event("begin", "old") + event("end", "old", finish="stop")
                begin = event("begin", "active")
                delta = event("delta", "active", text="x" * 60000)
                backlog = begin + delta * (_MAX_JSON_SCAN // len(delta) + 2)
                if invalid_begin:
                    backlog += event("begin", "invalid", source="unknown")
                self.assertGreater(len(backlog), _MAX_JSON_SCAN)
                source.files["local-live.jsonl"] = history + backlog
                store = RecordingStore()
                output: list[bytes] = []

                def append() -> None:
                    source.files["local-live.jsonl"] = (history + backlog
                        + event("end", "active", finish="stop", output_tokens=42))

                await self.poll(source, store, [append], output.append)
                self.assertEqual([request.request_id for request in store.requests], ["active"])
                self.assertTrue(store.requests[0].reply.startswith("x" * 60000))
                self.assertEqual(store.requests[0].finish, "stop")
                self.assertEqual(store.requests[0].output_tokens, 42)
                self.assertEqual(b"".join(output), backlog
                                 + event("end", "active", finish="stop", output_tokens=42))
                self.assertEqual(b"".join(output), b"".join(store.feeds))
                self.assertLess(min(source.offsets), len(history + backlog) - _MAX_JSON_SCAN)

    async def test_large_log_attach_is_bounded_with_valid_concurrent_tail(self) -> None:
        source = FakeSource()
        source.mode("local")
        history = (event("begin", "old") + event("end", "old", finish="stop")
                   + b"x" * (_MAX_JSON_SCAN * 2) + b"\n")
        active = (event("begin", "A", prompt="世界" * 25000)
                  + event("begin", "B") + event("end", "B", finish="stop")
                  + event("delta", "A", text="still active"))
        source.files["local-live.jsonl"] = history + active
        store = RecordingStore()
        output: list[bytes] = []
        await self.poll(source, store, [], output.append)
        self.assertEqual(b"".join(output), active)
        self.assertEqual([request.request_id for request in store.requests], ["A", "B"])
        self.assertEqual(store.requests[0].reply, "still active")
        self.assertGreaterEqual(min(source.offsets), len(history + active) - _MAX_JSON_SCAN)
        self.assertLess(len(source.offsets), 220)

    async def test_backward_scan_accepts_begin_at_exact_line_limit(self) -> None:
        source = FakeSource()
        source.mode("local")
        first = event("begin", "old") + event("end", "old", finish="stop")
        blank = event("begin", "latest", prompt="")
        latest = event("begin", "latest", prompt="x" * (_MAX_JSON_LINE - len(blank) + 1))
        self.assertEqual(len(latest), _MAX_JSON_LINE + 1)
        source.files["local-live.jsonl"] = first + latest + event("end", "latest", finish="stop")
        selected = await source._selection()
        snapshot = await source._stat(selected.log)
        if snapshot is None:
            raise AssertionError("missing fixture")
        self.assertEqual(await source._json_start_offset(snapshot, selected), len(first))

    async def test_backward_scan_skips_oversized_begin_and_deep_json(self) -> None:
        source = FakeSource()
        source.mode("local")
        first = event("begin", "first")
        oversized = event("begin", "oversized", prompt="x" * _MAX_JSON_LINE)
        deep = b'{"nested":' + b"[" * 2000 + b"0" + b"]" * 2000 + b"}\n"
        source.files["local-live.jsonl"] = first + oversized + deep
        selected = await source._selection()
        snapshot = await source._stat(selected.log)
        if snapshot is None:
            raise AssertionError("missing fixture")
        self.assertEqual(await source._json_start_offset(snapshot, selected), 0)

    async def test_parser_continuation_seq_map_partial_utf8_and_rotation(self) -> None:
        for sequenced in (False, True):
            with self.subTest(sequenced=sequenced):
                def record(action: str, identity: str, seq: int, **fields: Any) -> bytes:
                    values = {"event": action, "id": identity, **fields}
                    if sequenced:
                        values["seq"] = seq
                    return (json.dumps(values, ensure_ascii=False) + "\n").encode()

                begin = record("begin", "local-1", 0, source="cloud", kind="plan", model="fixture",
                               turn="1", time="12:00:00", prompt="ask 世界")
                delta = record("delta", "local-1", 1, channel="content", text="café 世界")
                tail = record("delta", "local-1", 2, channel="content", text="more 世界")
                end = record("end", "local-1", 3, finish="stop", output_tokens=7)
                split = tail.index("世".encode()) + 1
                cloud = record("begin", "cloud-1", 0, source="cloud", kind="screen", model="fixture",
                               turn="1", time="12:00:01", prompt="other")
                source = FakeSource(all_requests=True)
                source.mode("local")
                source.files.update({"local-live.jsonl": begin + delta + tail[:split],
                                     "cloud-live.jsonl": cloud})
                store = RecordingStore()

                def resume() -> None:
                    source.files["local-live.jsonl"] = begin + delta + tail + end
                    source.mode("local")

                def rotate() -> None:
                    source.inode += 1

                await self.poll(source, store, [lambda: source.mode("deepseek"), resume, rotate])
                self.assertEqual(len(store.requests), 2)
                local = next(request for request in store.requests if request.request_id == "local-1")
                self.assertEqual(local.reply, "café 世界more 世界")
                self.assertEqual(local.finish, "stop")
                self.assertEqual(local.output_tokens, 7)
                self.assertNotIn("�", local.reply)

    async def test_invalid_marker_pauses_without_resetting_bookmark(self) -> None:
        source = FakeSource(all_requests=True)
        source.mode("local")
        begin = event("begin", "local-1")
        delta = event("delta", "local-1", text="continued")
        source.files["local-live.jsonl"] = begin
        store = RecordingStore()

        def invalid() -> None:
            source.marker = b'{"version":1,"mode":"unknown"}'
            source.files["local-live.jsonl"] = begin + delta

        await self.poll(source, store, [invalid, lambda: source.mode("local")])
        self.assertEqual(store.feeds, [begin, delta])
        self.assertEqual(store.restarts, 0)
        self.assertTrue(any("Invalid generation-mode.json" in text for text in store.connections))

    async def test_marker_poll_is_one_bounded_command(self) -> None:
        source = FakeSource()
        source.mode("local")
        await source._ensure_phone()
        source.calls.clear()
        selected = await source._selection()
        self.assertEqual(selected.mode, "local")
        self.assertEqual(len(source.calls), 1)
        self.assertEqual(source.marker_reads, [1025])
        self.assertIn("head -c 1025", source.calls[0][-1])
        source.mode("server")
        self.assertEqual((await source._selection()).mode, "server")
        self.assertEqual(len(source.calls), 2)

    async def test_switch_bookmarks_no_duplicate_or_partial_crossfile_bytes(self) -> None:
        for sequenced in (False, True):
            for all_requests in (False, True):
                with self.subTest(sequenced=sequenced, all_requests=all_requests):
                    def record(kind: str, identity: str, seq: int, **fields: Any) -> bytes:
                        return event(kind, identity, **({"seq": seq} if sequenced else {}), **fields)

                    begin = record("begin", "local-1", 0, source="local")
                    delta = record("delta", "local-1", 1, text="世界")
                    end = record("end", "local-1", 2, finish="stop")
                    split = delta.index("世".encode()) + 1
                    cloud = (record("begin", "cloud-1", 0, source="cloud")
                             + record("delta", "cloud-1", 1, text="café")
                             + record("end", "cloud-1", 2, finish="stop"))
                    server = (record("begin", "server-1", 0, source="server")
                              + record("delta", "server-1", 1, text="server 世界")
                              + record("end", "server-1", 2, finish="stop"))
                    source = FakeSource(all_requests=all_requests)
                    source.mode("local")
                    source.files.update({
                        "local-live.jsonl": begin + delta[:split],
                        "cloud-live.jsonl": cloud,
                        "server-live.jsonl": server,
                    })
                    store = RecordingStore()
                    output: list[bytes] = []

                    def append_and_return() -> None:
                        source.files["local-live.jsonl"] = begin + delta + end
                        source.mode("local")

                    await self.poll(source, store, [
                        lambda: source.mode("deepseek"), lambda: source.mode("server"),
                        append_and_return, lambda: source.mode("deepseek"), lambda: source.mode("local"),
                    ], output.append)
                    self.assertEqual(store.feeds, [begin, cloud, server, delta + end])
                    self.assertEqual(store.restarts, 5)
                    capture = b"".join(output)
                    self.assertEqual(capture, begin + cloud + server + delta + end)
                    self.assertEqual(output, store.feeds)
                    self.assertEqual(capture.count(begin), 1)
                    store.end_stream()
                    for size in (1, len(capture)):
                        replay = LiveStore()
                        for offset in range(0, len(capture), size):
                            replay.feed(capture[offset:offset + size])
                        replay.end_stream()
                        for live, saved in zip(store.requests, replay.requests, strict=True):
                            for field in dataclasses.fields(live):
                                if field.name.startswith("_") or field.name in (
                                    "observed_at", "first_output_at", "ended_at",
                                ):
                                    continue
                                self.assertEqual(getattr(live, field.name), getattr(saved, field.name), field.name)
                        self.assertEqual([request.reply for request in replay.requests],
                                         ["世界", "café", "server 世界"])
                        self.assertEqual([request.source for request in replay.requests],
                                         ["local", "cloud", "server"])

    async def test_marker_checks_interrupt_large_backlog_between_chunks(self) -> None:
        source = FakeSource(all_requests=True)
        source.short_read = 65536
        source.mode("local")
        local = event("begin", "local-1") + event("delta", "local-1", text="x" * 150000)
        cloud = event("begin", "cloud-1")
        source.files.update({"local-live.jsonl": local, "cloud-live.jsonl": cloud})
        store = RecordingStore()
        output: list[bytes] = []

        def switch(raw: bytes) -> None:
            output.append(raw)
            if len(output) == 1:
                source.mode("deepseek")

        await self.poll(source, store, [], switch)
        self.assertEqual(output, [event("begin", "local-1"), cloud])
        self.assertEqual(store.feeds, [event("begin", "local-1"), cloud])
        self.assertEqual(store.restarts, 1)

    async def test_mode_change_during_read_does_not_commit_old_bytes(self) -> None:
        source = FakeSource(all_requests=True)
        source.mode("local")
        source.files.update({"local-live.jsonl": event("begin", "old"),
                             "server-live.jsonl": event("begin", "new")})
        source.on_read = lambda offset, count: source.mode("server")
        store = RecordingStore()
        await self.poll(source, store, [])
        self.assertEqual(store.feeds, [event("begin", "new")])

    async def test_waiting_selected_file_does_not_read_another_mode(self) -> None:
        source = FakeSource()
        source.mode("server")
        source.files["server-live.jsonl"] = None
        store = RecordingStore()
        await self.poll(source, store, [])
        self.assertIn("waiting for first request; mode=server, log=server-live.jsonl", store.connection)
        self.assertEqual(store.feeds, [])
        self.assertFalse(any("local-live.txt" in args[-1] for args in source.calls))

    async def test_prompt_uses_selected_mode_and_rejects_switch(self) -> None:
        source = FakeSource()
        for mode, stem in (("deepseek", "cloud"), ("local", "local"), ("server", "server")):
            source.mode(mode)
            source.files[stem + "-prompt.txt"] = (mode + " 世界\n").encode()
            self.assertEqual(await source.read_prompt(), source.files[stem + "-prompt.txt"])
        source.files["server-prompt.txt"] = b"x" * 70000
        source.on_read = lambda offset, count: source.mode("local")
        with self.assertRaisesRegex(RuntimeError, "Generation mode changed"):
            await source.read_prompt()

    async def test_selected_json_rotation_and_anchor_preserved(self) -> None:
        source = FakeSource(all_requests=True)
        source.mode("local")
        begin = event("begin", "old")
        replacement = event("begin", "new")
        source.files["local-live.jsonl"] = begin
        store = RecordingStore()

        def rotate() -> None:
            source.files["local-live.jsonl"] = replacement
            source.inode += 1

        await self.poll(source, store, [rotate])
        self.assertEqual(store.feeds, [begin, replacement])
        self.assertEqual(store.restarts, 1)

    def test_configuration(self) -> None:
        self.assertTrue(PHONE_DIR.endswith("/files/vera"))
        for interval in (0.0, -1.0, float("inf"), float("nan")):
            with self.assertRaises(ValueError):
                PhoneSource("hdc", poll_interval=interval)
        for phone in ("", "bad\nphone"):
            with self.assertRaises(ValueError):
                PhoneSource("hdc", phone=phone)


class BulkSnapshotTests(unittest.IsolatedAsyncioTestCase):
    def frame(self, body: bytes, **changes: bytes) -> bytes:
        fields = {
            "before": f"10 {len(body)} 20".encode(), "after": f"10 {len(body)} 20".encode(),
            "marker_before": base64.b64encode(b'{"version":1,"mode":"local"}'),
            "marker_after": base64.b64encode(b'{"version":1,"mode":"local"}'),
            "hash_before": hashlib.sha256(body).hexdigest().encode() + b"  -",
            "hash_after": hashlib.sha256(body).hexdigest().encode() + b"  -",
        }
        fields.update(changes)
        framed = (b"VERA-SNAPSHOT-1\n" + fields["before"] + b"\n" + fields["marker_before"]
                  + b"\n" + fields["hash_before"] + b"\n" + body + b"\nVERA-SNAPSHOT-END\n"
                  + fields["after"] + b"\n" + fields["marker_after"] + b"\n" + fields["hash_after"] + b"\n")
        return base64.b64encode(gzip.compress(framed, compresslevel=1)) + b"\n"

    def source(self, encoded: bytes) -> PhoneSource:
        source = PhoneSource("fixture", phone="fixture")
        self.commands: list[tuple[str, ...]] = []

        async def command(*args: str, output_limit: int = 65536) -> bytes:
            self.commands.append(args)
            self.assertLessEqual(len(encoded), output_limit)
            return encoded

        patcher = patch.object(source, "command", command)
        patcher.start()
        self.addCleanup(patcher.stop)
        return source

    async def test_one_command_binary_safe_snapshot_with_anchor_and_append(self) -> None:
        from local_live_source import _Selection, _Snapshot

        body = b"anchor\x00\xff\r\nVERA-SNAPSHOT-END\n" + "世界".encode()
        selected = _Selection("local", "/fixed/local-live.jsonl", "/fixed/prompt")
        snapshot = _Snapshot(10, len(body), 20)
        source = self.source(self.frame(body, after=f"10 {len(body) + 99} 21".encode()))
        result = await source._bulk_snapshot(selected, snapshot, 6, len(body) - 6, b"anchor")
        self.assertEqual(result, body[6:])
        self.assertEqual(len(self.commands), 1)
        self.assertIn("sha256sum", self.commands[0][-1])
        self.assertIn("gzip -1 | base64", self.commands[0][-1])

    async def test_rejects_rewrites_rotation_mode_and_anchor_changes(self) -> None:
        from local_live_source import _FileChanged, _ModeChanged, _Selection, _Snapshot

        body = b"anchor-payload"
        selected = _Selection("local", "/fixed/local-live.jsonl", "/fixed/prompt")
        snapshot = _Snapshot(10, len(body), 20)
        invalid = (
            ({"before": f"11 {len(body)} 20".encode()}, _FileChanged),
            ({"after": f"11 {len(body)} 20".encode()}, _FileChanged),
            ({"after": f"10 {len(body) - 1} 20".encode()}, _FileChanged),
            ({"after": f"10 {len(body)} 21".encode()}, _FileChanged),
            ({"hash_before": b"0" * 64 + b"  -"}, _FileChanged),
            ({"hash_after": b"0" * 64 + b"  -"}, _FileChanged),
            ({"marker_before": base64.b64encode(b'{"version":1,"mode":"server"}')}, _ModeChanged),
            ({"marker_after": base64.b64encode(b'{"version":1,"mode":"server"}')}, _ModeChanged),
            ({"marker_after": base64.b64encode(b'{"version":true,"mode":"local"}')}, _ModeChanged),
            ({"before": b"bad"}, RuntimeError),
            ({"marker_after": b"!"}, RuntimeError),
            ({"marker_after": base64.b64encode(b"x" * 1025)}, RuntimeError),
        )
        for changes, error in invalid:
            with self.subTest(changes=list(changes)):
                source = self.source(self.frame(body, **changes))
                with self.assertRaises(error):
                    await source._bulk_snapshot(selected, snapshot, 0, len(body))
        source = self.source(self.frame(body))
        with self.assertRaises(_FileChanged):
            await source._bulk_snapshot(selected, snapshot, 6, len(body) - 6, b"wrong!")

    async def test_strict_transport_and_decompression_bounds(self) -> None:
        from local_live_source import _Selection, _Snapshot

        selected = _Selection("local", "/fixed/local-live.jsonl", "/fixed/prompt")
        snapshot = _Snapshot(10, 4, 20)
        malformed = (b"!", base64.b64encode(b"not gzip"), self.frame(b"short")[:-4],
                     base64.b64encode(gzip.compress(b"x" * 5000)),
                     base64.b64encode(gzip.compress(b"bad frame")),
                     base64.b64encode(gzip.compress(b"valid") + gzip.compress(b"extra")))
        for encoded in malformed:
            with self.subTest(size=len(encoded)):
                source = self.source(encoded)
                with self.assertRaises(RuntimeError):
                    await source._bulk_snapshot(selected, snapshot, 0, 4)

    async def test_scanner_cache_is_fed_without_second_bulk_read(self) -> None:
        from local_live_source import _Snapshot
        from local_live_runs import generations

        data = (event("run_begin", "A", title="A", mode="local", source="local", time="now")
                + event("begin", "plan-A", run_id="A", prompt="x" * 75000)
                + event("end", "plan-A", finish="stop")
                + event("run_begin", "B", title="B", mode="local", source="local", time="now")
                + event("begin", "code-B", run_id="B", kind="assembled source")
                + event("delta", "code-B", text="accepted code") + event("end", "code-B", finish="stop")
                + event("run_end", "B", outcome="accepted", time="later"))
        source = self.source(self.frame(data))
        selection = FakeSource()
        selection.mode("local")
        selected = await selection._selection()
        calls = 0

        async def choose() -> Any:
            return selected

        async def stat(path: str) -> Any:
            return _Snapshot(10, len(data), 20)

        async def sleep(delay: float) -> None:
            raise asyncio.CancelledError

        store = RecordingStore()
        with (
            patch.object(source, "_selection", choose), patch.object(source, "_stat", stat),
            patch("local_live_source.asyncio.sleep", sleep),
        ):
            with self.assertRaises(asyncio.CancelledError):
                await source.run(store)
        calls = len(self.commands)
        self.assertEqual(calls, 1)
        self.assertEqual([run.run_id for run in store.runs], ["A", "B"])
        self.assertEqual(generations(store)[-1].code, "accepted code")
        self.assertEqual(b"".join(store.feeds), data)
        self.assertIsNone(source._scan_cache)

    async def test_full_snapshot_peak_memory_is_bounded(self) -> None:
        from local_live_source import _Selection, _Snapshot

        size = _MAX_JSON_SCAN
        encoded = self.frame(b"x" * size)
        source = self.source(encoded)
        tracemalloc.start()
        try:
            data = await source._bulk_snapshot(_Selection("local", "/fixed/log", "/fixed/prompt"),
                                               _Snapshot(10, size, 20), 0, size)
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        self.assertEqual(len(data), size)
        self.assertLess(peak, 9 * 1024 * 1024)

    async def test_snapshot_shell_executes_on_host(self) -> None:
        from local_live_source import _Selection, _Snapshot

        data = b"binary\x00\xff\n" * 10000
        source = PhoneSource("fixture", phone="fixture")
        scripts: list[str] = []

        async def command(*args: str, output_limit: int = 65536) -> bytes:
            scripts.append(args[-1])
            return self.frame(data)

        selected = _Selection("local", "/fixture/log", "/fixture/prompt")
        with patch.object(source, "command", command):
            await source._bulk_snapshot(selected, _Snapshot(10, len(data), 20), 0, len(data))
        script = scripts[0]
        start = script.index("m1=$(vera_marker)")
        shell = ("vera_meta() { printf '10 " + str(len(data)) + " 20\\n'; }; "
                 + "vera_marker() { printf 'eyJ2ZXJzaW9uIjoxLCJtb2RlIjoibG9jYWwifQ=='; }; "
                 + "vera_range() { python3 -c \"import os; os.write(1, b'binary\\\\x00\\\\xff\\\\n' * 10000)\"; }; "
                 + "( set -e; set -o pipefail; " + script[start:])
        transport = PhoneSource("bash")
        encoded = await transport.command("-c", shell, output_limit=_MAX_OUTPUT)
        self.assertEqual(len(encoded) > 0, True)
        replay = self.source(encoded)
        self.assertEqual(await replay._bulk_snapshot(selected, _Snapshot(10, len(data), 20), 0, len(data)), data)


class CommandTests(unittest.IsolatedAsyncioTestCase):
    async def test_raw_bytes_and_suppressed_stderr(self) -> None:
        source = PhoneSource(sys.executable)
        raw = await source.command(
            "-c", "import os; os.write(1, b'\\xff\\r\\n'); os.write(2, b'secret')"
        )
        self.assertEqual(raw, b"\xff\r\n")

    async def test_failed_command_does_not_leak_output(self) -> None:
        source = PhoneSource(sys.executable)
        with self.assertRaisesRegex(RuntimeError, r"^hdc command failed \(exit status 7\)$"):
            await source.command("-c", "import sys; print('secret'); sys.exit(7)")
        with self.assertRaisesRegex(RuntimeError, "64 KiB"):
            await source.command("-c", "import os; os.write(1, b'x' * 65537)")
        self.assertEqual(
            len(await source.command("-c", "import os; os.write(1, b'x' * 65536)")),
            65536,
        )

    async def test_batched_scan_command_limits(self) -> None:
        source = PhoneSource(sys.executable)
        size = 512 * 1024
        raw = await source.command("-c", f"import os; os.write(1, b'x' * {size})", output_limit=size)
        self.assertEqual(len(raw), size)
        with self.assertRaisesRegex(RuntimeError, "524288 byte limit"):
            await source.command("-c", f"import os; os.write(1, b'x' * {size + 1})", output_limit=size)
        for limit in (0, -1, True, _MAX_OUTPUT + 1):
            with self.assertRaises(ValueError):
                await source.command("-c", "pass", output_limit=limit)

    async def test_missing_executable_is_sanitized(self) -> None:
        source = PhoneSource("/nonexistent/private-secret/hdc")
        with self.assertRaisesRegex(RuntimeError, "^hdc executable not found;") as raised:
            await source.command("list", "targets")
        self.assertNotIn("private-secret", str(raised.exception))

    async def test_cancel_and_timeout_reap_process(self) -> None:
        create = asyncio.create_subprocess_exec
        for timeout in (False, True):
            with self.subTest(timeout=timeout):
                started = asyncio.Event()
                processes: list[asyncio.subprocess.Process] = []

                async def spawn(*args: str, **kwargs: Any) -> asyncio.subprocess.Process:
                    process = await create(*args, **kwargs)
                    processes.append(process)
                    started.set()
                    return process

                with (
                    patch("local_live_source.asyncio.create_subprocess_exec", spawn),
                    patch("local_live_source._COMMAND_TIMEOUT", 0.1 if timeout else 8.0),
                ):
                    task = asyncio.create_task(
                        PhoneSource(sys.executable).command("-c", "import time; time.sleep(60)")
                    )
                    await started.wait()
                    if timeout:
                        with self.assertRaisesRegex(RuntimeError, "timed out"):
                            await task
                    else:
                        task.cancel()
                        with self.assertRaises(asyncio.CancelledError):
                            await task
                self.assertEqual(len(processes), 1)
                self.assertIsNotNone(processes[0].returncode)

    async def test_cancel_during_launch_reaps_process(self) -> None:
        create = asyncio.create_subprocess_exec
        started = asyncio.Event()
        release = asyncio.Event()
        processes: list[asyncio.subprocess.Process] = []

        async def spawn(*args: str, **kwargs: Any) -> asyncio.subprocess.Process:
            started.set()
            await release.wait()
            process = await create(*args, **kwargs)
            processes.append(process)
            return process

        with patch("local_live_source.asyncio.create_subprocess_exec", spawn):
            task = asyncio.create_task(
                PhoneSource(sys.executable).command("-c", "import time; time.sleep(60)")
            )
            await started.wait()
            task.cancel()
            release.set()
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(task, 2.0)
        self.assertEqual(len(processes), 1)
        self.assertIsNotNone(processes[0].returncode)

    async def test_large_output_failure_reaps_without_deadlock(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "64 KiB"):
            await asyncio.wait_for(
                PhoneSource(sys.executable).command(
                    "-c", "import os; os.write(1, b'x' * 4000000)"
                ),
                2.0,
            )

    async def test_descendant_inheriting_stdout_is_killed(self) -> None:
        create = asyncio.create_subprocess_exec
        for timeout in (False, True):
            with self.subTest(timeout=timeout):
                read_fd, write_fd = os.pipe()
                started = asyncio.Event()
                processes: list[asyncio.subprocess.Process] = []

                async def spawn(*args: str, **kwargs: Any) -> asyncio.subprocess.Process:
                    self.assertTrue(kwargs["start_new_session"])
                    process = await create(*args, pass_fds=(write_fd,), **kwargs)
                    processes.append(process)
                    started.set()
                    return process

                script = (
                    "import os, subprocess, sys; "
                    "subprocess.Popen([sys.executable, '-c', "
                    "'import time; time.sleep(60)'], pass_fds=(int(sys.argv[1]),)); "
                    "os.write(int(sys.argv[1]), b'ready'); os._exit(0)"
                )
                try:
                    with (
                        patch("local_live_source.asyncio.create_subprocess_exec", spawn),
                        patch("local_live_source._COMMAND_TIMEOUT", 0.3 if timeout else 8.0),
                    ):
                        task = asyncio.create_task(
                            PhoneSource(sys.executable).command("-c", script, str(write_fd))
                        )
                        await started.wait()
                        os.close(write_fd)
                        write_fd = -1
                        ready: tuple[list[int], list[int], list[int]] = await asyncio.to_thread(
                            select.select, [read_fd], [], [], 2.0
                        )
                        self.assertTrue(ready[0])
                        self.assertEqual(os.read(read_fd, 5), b"ready")
                        if timeout:
                            with self.assertRaisesRegex(RuntimeError, "timed out"):
                                await asyncio.wait_for(task, 3.0)
                        else:
                            task.cancel()
                            with self.assertRaises(asyncio.CancelledError):
                                await asyncio.wait_for(task, 3.0)
                    closed: tuple[list[int], list[int], list[int]] = await asyncio.to_thread(
                        select.select, [read_fd], [], [], 2.0
                    )
                    self.assertTrue(closed[0])
                    self.assertEqual(os.read(read_fd, 1), b"")
                    self.assertIsNotNone(processes[0].returncode)
                finally:
                    os.close(read_fd)
                    if write_fd >= 0:
                        os.close(write_fd)

    async def test_launch_cleanup_is_bounded_and_reaps_late_launch(self) -> None:
        create = asyncio.create_subprocess_exec
        started = asyncio.Event()
        release = asyncio.Event()
        processes: list[asyncio.subprocess.Process] = []

        async def spawn(*args: str, **kwargs: Any) -> asyncio.subprocess.Process:
            started.set()
            await release.wait()
            process = await create(*args, **kwargs)
            processes.append(process)
            return process

        with (
            patch("local_live_source.asyncio.create_subprocess_exec", spawn),
            patch("local_live_source._CLEANUP_TIMEOUT", 0.05),
        ):
            task = asyncio.create_task(
                PhoneSource(sys.executable).command("-c", "import time; time.sleep(60)")
            )
            await started.wait()
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(task, 0.5)
            release.set()
            for _ in range(100):
                if processes and processes[0].returncode is not None:
                    break
                await asyncio.sleep(0.01)
            self.assertEqual(len(processes), 1)
            self.assertIsNotNone(processes[0].returncode)

    async def test_selected_target_is_passed_without_shell(self) -> None:
        create = asyncio.create_subprocess_exec
        received: list[tuple[str, ...]] = []

        async def spawn(*args: str, **kwargs: Any) -> asyncio.subprocess.Process:
            received.append(args)
            return await create(sys.executable, "-c", "pass", **kwargs)

        with patch("local_live_source.asyncio.create_subprocess_exec", spawn):
            await PhoneSource("hdc", phone="target;$x").command("shell", "stat")
        self.assertEqual(received, [("hdc", "-t", "target;$x", "shell", "stat")])


if __name__ == "__main__":
    unittest.main()
