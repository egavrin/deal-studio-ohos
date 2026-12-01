from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import io
import json
import math
import os
import re
import shlex
import signal
import zlib
from collections.abc import Callable
from dataclasses import dataclass

from local_live import (
    MAX_JSON_LINE_BYTES,
    MAX_MARKER_CHARS,
    LiveStore,
    valid_request_context,
    valid_run_event,
)


PHONE_DIR = "/data/app/el2/100/base/com.vera.probe.dyn/haps/entry/files/vera"
_LIVE_PATH = shlex.quote(PHONE_DIR + "/local-live.txt")
_PROMPT_PATH = shlex.quote(PHONE_DIR + "/local-prompt.txt")
_MODE_PATH = shlex.quote(PHONE_DIR + "/generation-mode.json")
_MODE_FILES = {
    "deepseek": ("cloud-live.jsonl", "cloud-prompt.txt"),
    "local": ("local-live.jsonl", "local-prompt.txt"),
    "server": ("server-live.jsonl", "server-prompt.txt"),
}
_MAX_MARKER = 1024
_MAX_JSON_LINE = MAX_JSON_LINE_BYTES
_MAX_JSON_SCAN = 4 * 1024 * 1024
_MAX_CHUNK = 65536
_FRAME_OVERHEAD = 4096
_MAX_OUTPUT = ((_MAX_JSON_SCAN + _FRAME_OVERHEAD + 8192 + 2) // 3) * 4 + 131072
_COMMAND_TIMEOUT = 8.0
_CLEANUP_TIMEOUT = 1.0
_ANCHOR_SIZE = 64


class _FileChanged(RuntimeError):
    pass


class _ModeChanged(RuntimeError):
    pass


@dataclass(frozen=True)
class _Selection:
    mode: str
    log: str
    prompt: str

    @property
    def status(self) -> str:
        status = f"mode={self.mode}, log={self.log.rsplit('/', 1)[-1]}"
        if self.mode == "legacy":
            status += "; generation-mode.json missing: rebuilt-app-needed for automatic mode selection; legacy local-live.txt fallback"
        return status


@dataclass
class _Bookmark:
    previous: _Snapshot | None = None
    offset: int | None = None
    anchor: bytes = b""
    pending: bytes = b""
    dropping: bool = False

    def lines(self, raw: bytes) -> bytes:
        output = bytearray()
        start = 0
        while start < len(raw):
            end = raw.find(b"\n", start)
            complete = end >= 0
            stop = end if complete else len(raw)
            piece = raw[start:stop]
            if not self.dropping:
                if len(self.pending) + len(piece) > _MAX_JSON_LINE:
                    self.pending = b""
                    self.dropping = True
                elif complete:
                    output.extend(self.pending)
                    output.extend(piece)
                    output.append(10)
                    self.pending = b""
                else:
                    self.pending += piece
            if complete:
                self.dropping = False
            start = stop + 1
        return bytes(output)

    def reset(self) -> None:
        self.previous = None
        self.offset = 0
        self.anchor = b""
        self.pending = b""
        self.dropping = False


@dataclass(frozen=True)
class _Snapshot:
    inode: int
    size: int
    mtime: int

    def replaced(self, previous: _Snapshot) -> bool:
        return (
            self.inode != previous.inode
            or self.size < previous.size
            or (self.mtime != previous.mtime and self.size <= previous.size)
        )


def _kill_group(process: asyncio.subprocess.Process) -> None:
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


async def _reap(launch: asyncio.Task[asyncio.subprocess.Process]) -> None:
    process: asyncio.subprocess.Process | None = None
    try:
        process = await asyncio.wait_for(asyncio.shield(launch), _CLEANUP_TIMEOUT)
        _kill_group(process)

        async def drain() -> None:
            if process is not None:
                if process.stdout is not None:
                    while await process.stdout.read(_MAX_CHUNK):
                        pass
                await process.wait()

        await asyncio.wait_for(drain(), _CLEANUP_TIMEOUT)
    except (OSError, asyncio.TimeoutError):
        if process is not None:
            _kill_group(process)
        else:
            def reap_late(task: asyncio.Task[asyncio.subprocess.Process]) -> None:
                if not task.cancelled() and task.exception() is None:
                    _kill_group(task.result())
                    asyncio.create_task(_reap(task))

            launch.add_done_callback(reap_late)


@dataclass(frozen=True)
class _Boundary:
    action: str
    identity: str
    assembled: bool = False
    run_id: str = ""
    accepted: bool = False


def _json_boundary(line: bytes) -> _Boundary | None:
    if len(line) > _MAX_JSON_LINE:
        return None
    try:
        event = json.loads(line.decode("utf-8", errors="replace"))
    except (ValueError, UnicodeError, RecursionError):
        return None
    if not isinstance(event, dict):
        return None
    identity = event.get("id")
    if not isinstance(identity, str) or not identity.strip() or len(identity) > MAX_MARKER_CHARS:
        return None
    seq = event.get("seq")
    if "seq" in event and (type(seq) is not int or not 0 <= seq <= 10**18):
        return None
    action = event.get("event")
    if action in ("run_begin", "run_end"):
        if not valid_run_event(event):
            return None
        return _Boundary(action, identity, accepted=event.get("outcome") == "accepted")
    if action == "begin":
        if (
            (seq is not None and seq != 0)
            or event.get("source") not in ("local", "cloud", "server")
            or not all(isinstance(event.get(key), str) for key in ("kind", "model", "turn", "time", "prompt"))
            or not valid_request_context(event)
        ):
            return None
    elif action == "delta":
        if event.get("channel") not in ("content", "reasoning", "tool") or not isinstance(event.get("text"), str):
            return None
    elif action != "end" or not isinstance(event.get("finish"), str):
        return None
    return _Boundary(
        action, identity, action == "begin" and event["kind"] == "assembled source",
        event.get("run_id", "") if action == "begin" else "",
        action == "end" and event.get("finish") in ("stop", "end_turn", "tool_calls")
        and event.get("status") not in ("error", "cancelled"),
    )


class PhoneSource:
    def __init__(
        self,
        hdc: str,
        phone: str | None = None,
        all_requests: bool = False,
        poll_interval: float = 0.5,
    ) -> None:
        if not math.isfinite(poll_interval) or poll_interval <= 0:
            raise ValueError("poll_interval must be positive and finite")
        if phone is not None and (not phone or any(ord(char) < 33 for char in phone)):
            raise ValueError("phone must be a nonempty target identifier")
        self.hdc = hdc
        self.phone = phone
        self.all_requests = all_requests
        self.poll_interval = poll_interval
        self._scan_cache: tuple[_Selection, _Snapshot, int, bytes] | None = None

    async def command(self, *args: str, output_limit: int = _MAX_CHUNK) -> bytes:
        if type(output_limit) is not int or not 1 <= output_limit <= _MAX_OUTPUT:
            raise ValueError("output_limit exceeds the bounded encoded snapshot limit")
        target = ("-t", self.phone) if self.phone is not None else ()
        launch = asyncio.create_task(
            asyncio.create_subprocess_exec(
                self.hdc,
                *target,
                *args,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
                limit=_MAX_CHUNK,
                start_new_session=True,
            )
        )

        async def collect() -> bytes:
            process = await asyncio.shield(launch)
            if process.stdout is None:
                raise RuntimeError("hdc stdout is unavailable")
            output = io.BytesIO()
            while True:
                chunk = await process.stdout.read(min(_MAX_CHUNK, output_limit + 1 - output.tell()))
                if not chunk:
                    break
                output.write(chunk)
                if output.tell() > output_limit:
                    label = "64 KiB" if output_limit == _MAX_CHUNK else f"{output_limit} byte"
                    raise RuntimeError(f"hdc output exceeded the {label} limit")
            status = await process.wait()
            if status != 0:
                raise RuntimeError(f"hdc command failed (exit status {status})")
            return output.getvalue()

        try:
            try:
                return await asyncio.wait_for(collect(), timeout=_COMMAND_TIMEOUT)
            except asyncio.TimeoutError:
                raise RuntimeError("hdc command timed out after 8 seconds") from None
            except FileNotFoundError:
                raise RuntimeError("hdc executable not found; check its configured path") from None
            except PermissionError:
                raise RuntimeError("hdc executable permission denied") from None
            except OSError:
                raise RuntimeError("hdc subprocess could not be started or read") from None
        finally:
            cleanup = asyncio.create_task(_reap(launch))
            cancelled = False
            while not cleanup.done():
                try:
                    await asyncio.shield(cleanup)
                except asyncio.CancelledError:
                    cancelled = True
            cleanup.result()
            if cancelled:
                raise asyncio.CancelledError

    async def _ensure_phone(self) -> None:
        if self.phone is not None:
            return
        raw = await self.command("list", "targets")
        lines = raw.splitlines()
        targets = [line.strip() for line in lines if line.strip()]
        if not targets or targets == [b"[Empty]"]:
            raise RuntimeError("No phone connected; waiting for one target")
        if any(re.fullmatch(rb"[!-~]{1,256}", target) is None for target in targets):
            raise RuntimeError("Invalid hdc target list; check the phone connection")
        if len(targets) != 1:
            raise RuntimeError("Multiple phones connected; select a phone explicitly")
        self.phone = targets[0].decode("ascii")

    async def _stat(self, path: str) -> _Snapshot | None:
        raw = await self.command(
            "shell",
            f"if [ -f {path} ]; then stat -c '%i %s %Y' {path}; "
            f"elif [ ! -e {path} ]; then printf 'missing\\n'; else exit 1; fi",
        )
        if raw.strip() == b"missing":
            return None
        match = re.fullmatch(rb"([0-9]{1,20}) ([0-9]{1,20}) (-?[0-9]{1,20})\r?\n?", raw)
        if match is None:
            raise RuntimeError("Invalid remote file metadata; check the phone connection")
        return _Snapshot(*(int(part) for part in match.groups()))

    async def _selection(self) -> _Selection:
        raw = await self.command(
            "shell",
            f"if [ -f {_MODE_PATH} ]; then printf 'present\\n'; head -c {_MAX_MARKER + 1} {_MODE_PATH}; "
            f"elif [ ! -e {_MODE_PATH} ]; then printf 'missing\\n'; else exit 1; fi",
        )
        if raw in (b"missing\n", b"missing\r\n"):
            return _Selection("legacy", _LIVE_PATH, _PROMPT_PATH)
        prefix, separator, raw = raw.partition(b"\n")
        if prefix.rstrip(b"\r") != b"present" or not separator or not 0 < len(raw) <= _MAX_MARKER:
            raise RuntimeError("Invalid generation-mode.json: expected a version 1 mode marker of at most 1024 bytes")
        try:
            descriptor = json.loads(raw)
        except (ValueError, UnicodeError, RecursionError):
            raise RuntimeError("Invalid generation-mode.json: expected version 1 and a known mode") from None
        if (
            not isinstance(descriptor, dict)
            or type(descriptor.get("version")) is not int
            or descriptor["version"] != 1
            or not isinstance(descriptor.get("mode"), str)
            or descriptor["mode"] not in _MODE_FILES
        ):
            raise RuntimeError("Invalid generation-mode.json: expected version 1 and deepseek, local or server")
        mode = descriptor["mode"]
        log, prompt = _MODE_FILES[mode]
        return _Selection(mode, shlex.quote(PHONE_DIR + "/" + log), shlex.quote(PHONE_DIR + "/" + prompt))

    async def _require_selection(self, selected: _Selection) -> None:
        if await self._selection() != selected:
            raise _ModeChanged("Generation mode changed; selecting the active log")

    async def _bulk_snapshot(
        self, selected: _Selection, snapshot: _Snapshot, offset: int, count: int, anchor: bytes = b"",
    ) -> bytes:
        if not 0 <= offset <= snapshot.size or not 0 <= count <= min(_MAX_JSON_SCAN, snapshot.size - offset):
            raise ValueError("snapshot range is invalid")
        if len(anchor) > min(_ANCHOR_SIZE, offset) or count + len(anchor) > _MAX_JSON_SCAN:
            raise ValueError("snapshot anchor is invalid")
        start = offset - len(anchor)
        size = count + len(anchor)
        range_command = f"tail -c +{start + 1} {selected.log} | head -c {size}"
        marker_command = (
            f"if [ -f {_MODE_PATH} ]; then head -c {_MAX_MARKER + 1} {_MODE_PATH} | base64 -w 0; "
            f"elif [ ! -e {_MODE_PATH} ]; then printf 'missing'; else exit 1; fi"
        )
        script = (
            "set -e; set -o pipefail; "
            f"vera_meta() {{ stat -c '%i %s %Y' {selected.log}; }}; "
            f"vera_range() {{ ( set +o pipefail; {range_command} ); }}; "
            f"vera_marker() {{ {marker_command}; }}; "
            "m1=$(vera_marker); s1=$(vera_meta); h1=$(vera_range | sha256sum); "
            "printf 'VERA-SNAPSHOT-1\\n%s\\n%s\\n%s\\n' \"$s1\" \"$m1\" \"$h1\"; "
            "vera_range; h2=$(vera_range | sha256sum); s2=$(vera_meta); m2=$(vera_marker); "
            "printf '\\nVERA-SNAPSHOT-END\\n%s\\n%s\\n%s\\n' \"$s2\" \"$m2\" \"$h2\""
        )
        encoded_limit = ((size + _FRAME_OVERHEAD + 8192 + 2) // 3) * 4 + 131072
        encoded = await self.command("shell", "( " + script + " ) | gzip -1 | base64", output_limit=encoded_limit)
        try:
            output = io.BytesIO()
            view = memoryview(encoded)
            offset = 0
            while offset < len(encoded):
                end = encoded.find(b"\n", offset)
                if end < 0:
                    end = len(encoded)
                stop = end - 1 if end > offset and encoded[end - 1] == 13 else end
                output.write(base64.b64decode(view[offset:stop], validate=True))
                offset = end + 1
            compressed = output.getvalue()
            del output, view
        except (ValueError, binascii.Error):
            raise RuntimeError("Invalid snapshot transport encoding") from None
        del encoded
        decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
        try:
            framed = decoder.decompress(compressed, size + _FRAME_OVERHEAD + 1)
        except zlib.error:
            raise RuntimeError("Invalid compressed snapshot") from None
        if len(framed) > size + _FRAME_OVERHEAD or not decoder.eof or decoder.unused_data or decoder.unconsumed_tail:
            raise RuntimeError("Invalid or oversized compressed snapshot")
        del compressed
        header: list[bytes] = []
        body_start = 0
        for _ in range(4):
            end = framed.find(b"\n", body_start, min(len(framed), _FRAME_OVERHEAD))
            if end < 0:
                raise RuntimeError("Invalid snapshot frame")
            header.append(framed[body_start:end])
            body_start = end + 1
        if header[0] != b"VERA-SNAPSHOT-1":
            raise RuntimeError("Invalid snapshot frame")
        body_end = body_start + size
        trailer = framed[body_end:].split(b"\n")
        if len(trailer) != 6 or trailer[:2] != [b"", b"VERA-SNAPSHOT-END"] or trailer[-1] != b"":
            raise _FileChanged("Incomplete snapshot frame; restarting")
        before = self._snapshot_metadata(header[1])
        after = self._snapshot_metadata(trailer[2])
        if before.replaced(snapshot) or after.replaced(before):
            raise _FileChanged("Remote file rotated during snapshot; restarting")
        for marker in (header[2], trailer[3]):
            try:
                decoded = base64.b64decode(marker, validate=True)
            except (ValueError, binascii.Error):
                raise RuntimeError("Invalid snapshot mode frame") from None
            if len(decoded) > _MAX_MARKER:
                raise RuntimeError("Invalid snapshot mode marker")
            try:
                descriptor = json.loads(decoded)
            except (ValueError, UnicodeError, RecursionError):
                raise _ModeChanged("Generation mode changed during snapshot") from None
            if (
                not isinstance(descriptor, dict) or type(descriptor.get("version")) is not int
                or descriptor.get("version") != 1 or descriptor.get("mode") != selected.mode
            ):
                raise _ModeChanged("Generation mode changed during snapshot")
        body = memoryview(framed)[body_start:body_end]
        expected = hashlib.sha256(body).hexdigest().encode()
        for digest in (header[3], trailer[4]):
            if re.fullmatch(rb"[0-9a-f]{64}  -", digest) is None or digest[:64] != expected:
                raise _FileChanged("Remote file content changed during snapshot; restarting")
        if body[:len(anchor)] != anchor:
            raise _FileChanged("Remote file content changed; restarting")
        return bytes(body[len(anchor):])

    @staticmethod
    def _snapshot_metadata(raw: bytes) -> _Snapshot:
        match = re.fullmatch(rb"([0-9]{1,20}) ([0-9]{1,20}) (-?[0-9]{1,20})", raw)
        if match is None:
            raise RuntimeError("Invalid snapshot metadata")
        return _Snapshot(*(int(part) for part in match.groups()))

    async def _scan_read(self, selected: _Selection, snapshot: _Snapshot, start: int, count: int) -> bytes:
        self._scan_cache = None
        raw = await self._bulk_snapshot(selected, snapshot, start, count)
        self._scan_cache = (selected, snapshot, start, raw)
        return raw

    async def _json_start_offset(self, snapshot: _Snapshot, selected: _Selection) -> int:
        self._scan_cache = None
        offset = snapshot.size
        suffix = b""
        suffix_size = 0
        suffix_complete = False
        lower = max(0, snapshot.size - _MAX_JSON_SCAN)
        earliest: int | None = None
        artifact: int | None = None
        ended: set[str] = set()
        accepted_requests: set[str] = set()
        unresolved: set[str] = set()
        unresolved_runs: set[str] = set()
        found_runs: set[str] = set()
        ended_runs: dict[str, bool] = {}
        run_artifacts: dict[str, int] = {}
        latest_run_id: str | None = None
        latest_run_begin_found = False
        accepted_artifacts: dict[str, int] = {}

        def remember_artifact(identity: str, position: int, explicit: bool) -> None:
            nonlocal artifact
            if identity not in accepted_artifacts and len(accepted_artifacts) < (2 if explicit else 1):
                accepted_artifacts[identity] = position
                artifact = min(accepted_artifacts.values())

        def visit(boundary: _Boundary, position: int) -> None:
            nonlocal earliest, artifact, latest_run_id, latest_run_begin_found
            action, identity = boundary.action, boundary.identity
            if action in ("run_begin", "run_end") and latest_run_id is None:
                latest_run_id = identity
            if action == "run_end":
                ended_runs[identity] = boundary.accepted
                if identity == latest_run_id or (boundary.accepted and identity in run_artifacts):
                    unresolved_runs.add(identity)
                if boundary.accepted and identity in run_artifacts:
                    candidate = run_artifacts[identity]
                    remember_artifact(identity, candidate, True)
            elif action == "run_begin":
                is_latest_begin = not latest_run_begin_found
                latest_run_begin_found = True
                selected_run = identity in unresolved_runs or identity not in ended_runs or identity == latest_run_id or is_latest_begin
                unresolved_runs.discard(identity)
                found_runs.add(identity)
                if selected_run:
                    earliest = min(earliest, position) if earliest is not None else position
            elif action == "end":
                ended.add(identity)
                if boundary.accepted:
                    accepted_requests.add(identity)
                unresolved.discard(identity)
            elif action == "delta":
                if identity not in ended:
                    unresolved.add(identity)
            else:
                unresolved.discard(identity)
                selected_request = earliest is None or identity not in ended
                if selected_request:
                    earliest = position
                if boundary.assembled and identity in accepted_requests:
                    if boundary.run_id:
                        run_artifacts.setdefault(boundary.run_id, position)
                    if not boundary.run_id or ended_runs.get(boundary.run_id) is True:
                        remember_artifact(boundary.run_id or identity, position, bool(boundary.run_id))
                retained = earliest is not None and position >= min(earliest, artifact if artifact is not None else earliest)
                if boundary.run_id and (retained or selected_request) and boundary.run_id not in found_runs:
                    unresolved_runs.add(boundary.run_id)

        while offset and (offset > lower or earliest is None or unresolved or unresolved_runs):
            start = max(lower if offset > lower else 0, offset - _MAX_JSON_SCAN)
            raw = await self._scan_read(selected, snapshot, start, offset - start)
            end = len(raw)
            last = True
            while True:
                position = raw.rfind(b"\n", 0, end)
                if position < 0:
                    break
                size = end - position - 1
                if size <= _MAX_JSON_LINE and (not last or (suffix_complete and size + suffix_size <= _MAX_JSON_LINE)):
                    line = raw[position + 1:end]
                    if last:
                        line += suffix
                    boundary = _json_boundary(line)
                    if boundary is not None:
                        visit(boundary, start + position + 1)
                end = position
                last = False
            if not last:
                suffix_size = end
                suffix = raw[:end] if end <= _MAX_JSON_LINE else b""
                suffix_complete = True
            else:
                suffix_size += len(raw)
                suffix = raw + suffix if suffix_size <= _MAX_JSON_LINE else b""
            offset = start
            del raw
        if offset == 0 and suffix_complete:
            boundary = _json_boundary(suffix) if suffix_size <= _MAX_JSON_LINE else None
            if boundary is not None:
                visit(boundary, 0)
        if earliest is not None:
            return min(earliest, artifact) if artifact is not None else earliest
        return 0

    async def _start_offset(self, size: int) -> int:
        raw = await self.command(
            "shell",
            f"matches=$(LC_ALL=C grep -b -E '^======== (request|cloud) ' {_LIVE_PATH}); "
            'status=$?; if [ "$status" -gt 1 ]; then exit "$status"; '
            'elif [ "$status" -eq 1 ]; then printf \'none\\n\'; '
            'else printf \'%s\\n\' "$matches" | tail -n 1 | cut -d: -f1; fi',
        )
        if raw.strip() == b"none":
            return 0
        if re.fullmatch(rb"[0-9]{1,20}\r?\n?", raw) is None:
            raise RuntimeError("Invalid request header offset; waiting to retry")
        offset = int(raw)
        if offset > size:
            raise RuntimeError("Live log changed while locating the last request; retrying")
        return offset

    async def _read(self, path: str, offset: int, count: int, limit: int = _MAX_CHUNK) -> bytes:
        count = min(count, limit)
        script = f"tail -c +{offset + 1} {path} | head -c {count}"
        raw = await self.command("shell", script, output_limit=limit) if limit != _MAX_CHUNK else await self.command("shell", script)
        if not raw or len(raw) > count:
            raise RuntimeError("Remote file read was empty or invalid; waiting to retry")
        return raw

    async def _read_exact(self, path: str, offset: int, count: int, limit: int = _MAX_CHUNK) -> bytes:
        output = bytearray()
        while len(output) < count:
            output.extend(await self._read(path, offset + len(output), count - len(output), limit))
        return bytes(output)

    async def _checked_read(
        self, path: str, offset: int, count: int, snapshot: _Snapshot, anchor: bytes,
        limit: int = _MAX_CHUNK,
    ) -> bytes:
        before = await self._stat(path)
        if before is None or before.replaced(snapshot):
            raise _FileChanged("Remote file rotated while reading; restarting")
        if anchor and await self._read_exact(path, offset - len(anchor), len(anchor)) != anchor:
            raise _FileChanged("Remote file content changed; restarting")
        raw = await self._read(path, offset, count, limit) if count else b""
        if raw and await self._read_exact(path, offset, len(raw), limit) != raw:
            raise _FileChanged("Remote file content changed during read; restarting")
        if anchor and await self._read_exact(path, offset - len(anchor), len(anchor)) != anchor:
            raise _FileChanged("Remote file content changed during read; restarting")
        after = await self._stat(path)
        if after is None or after.replaced(before):
            raise _FileChanged("Remote file rotated during read; restarting")
        return raw

    async def read_prompt(self) -> bytes:
        await self._ensure_phone()
        selected = await self._selection()
        snapshot = await self._stat(selected.prompt)
        if snapshot is None:
            await self._require_selection(selected)
            return b"No request yet...\n"
        output = bytearray()
        while len(output) < snapshot.size:
            await self._require_selection(selected)
            output.extend(
                await self._checked_read(
                    selected.prompt, len(output), snapshot.size - len(output),
                    snapshot, bytes(output[-_ANCHOR_SIZE:]),
                )
            )
        if await self._stat(selected.prompt) != snapshot:
            raise RuntimeError("Prompt changed while reading; retry the prompt command")
        await self._require_selection(selected)
        return bytes(output)

    async def run(
        self, store: LiveStore, on_data: Callable[[bytes], None] | None = None
    ) -> None:
        store.set_history_complete(False)
        bookmarks: dict[_Selection, _Bookmark] = {}
        selected: _Selection | None = None
        bookmark = _Bookmark()
        last_output = b""
        while True:
            try:
                await self._ensure_phone()
                active = await self._selection()
                store.set_active_mode("" if active.mode == "legacy" else active.mode)
                if active != selected:
                    if selected is not None:
                        store.restart()
                        if (
                            selected.mode == "legacy" and active.mode != "legacy"
                            and on_data is not None and last_output and not last_output.endswith(b"\n")
                        ):
                            on_data(b"\n")
                            last_output = b"\n"
                    selected = active
                    bookmark = bookmarks.setdefault(selected, _Bookmark())
                snapshot = await self._stat(selected.log)
                if snapshot is None:
                    if bookmark.previous is not None:
                        store.restart()
                        bookmark.reset()
                    store.set_connection(f"Connected; waiting for first request; {selected.status}")
                else:
                    if bookmark.previous is not None and snapshot.replaced(bookmark.previous):
                        store.restart()
                        bookmark.reset()
                    if bookmark.offset is None:
                        store.set_connection(f"Connected; locating latest request; {selected.status}")
                        if self.all_requests:
                            self._scan_cache = None
                            candidate = 0
                        elif selected.mode == "legacy":
                            candidate = await self._start_offset(snapshot.size)
                        else:
                            candidate = await self._json_start_offset(snapshot, selected)
                        if selected.mode == "legacy":
                            located = await self._stat(selected.log)
                            if located is None or located.replaced(snapshot):
                                raise RuntimeError("Live log changed while locating the last request; retrying")
                        bookmark.offset = candidate
                    bookmark.previous = snapshot
                    store.set_connection(f"Connected; following live requests; {selected.status}")
                    if bookmark.offset == snapshot.size:
                        await self._checked_read(
                            selected.log, bookmark.offset, 0, snapshot, bookmark.anchor,
                        )
                    while bookmark.offset < snapshot.size:
                        cache = self._scan_cache
                        if (
                            selected.mode != "legacy" and cache is not None
                            and cache[0] == selected and cache[1] == snapshot
                            and cache[2] <= bookmark.offset < cache[2] + len(cache[3])
                        ):
                            raw = cache[3][bookmark.offset - cache[2]:]
                            self._scan_cache = None
                        elif selected.mode != "legacy":
                            self._scan_cache = None
                            raw = await self._bulk_snapshot(
                                selected, snapshot, bookmark.offset,
                                min(snapshot.size - bookmark.offset, _MAX_JSON_SCAN - len(bookmark.anchor)),
                                bookmark.anchor,
                            )
                        else:
                            await self._require_selection(selected)
                            raw = await self._checked_read(
                                selected.log, bookmark.offset, snapshot.size - bookmark.offset,
                                snapshot, bookmark.anchor,
                            )
                            await self._require_selection(selected)
                        if selected.mode == "legacy":
                            payload = raw
                        else:
                            payload = bookmark.lines(raw)
                        if payload:
                            store.feed(payload)
                        bookmark.offset += len(raw)
                        bookmark.anchor = (bookmark.anchor + raw)[-_ANCHOR_SIZE:]
                        if on_data is not None and payload:
                            on_data(payload)
                            last_output = payload[-1:]
            except _ModeChanged:
                self._scan_cache = None
                continue
            except _FileChanged as error:
                self._scan_cache = None
                store.restart()
                bookmark.reset()
                context = f"; {selected.status}" if selected is not None else ""
                store.set_connection(f"Connected; {error}{context}")
            except RuntimeError as error:
                self._scan_cache = None
                context = f"; {selected.status}" if selected is not None else ""
                store.set_connection(f"Disconnected; {error}{context}")
            await asyncio.sleep(self.poll_interval)
