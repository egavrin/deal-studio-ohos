from __future__ import annotations

import codecs
import io
import json
import math
import re
import time
from dataclasses import dataclass, field
from typing import Any


MAX_FIELD_CHARS = 262144
MAX_MARKER_CHARS = 16384
MAX_JSON_LINE_BYTES = 2 * 1024 * 1024
TRUNCATION_MARKER = "\n[truncated]\n"
_TEXT_FIELDS = frozenset(("prompt", "problem", "reply", "reasoning", "tool_calls"))
_ROLES = ("system", "user", "assistant", "tool")
_HEADERS = ("======== request ", "======== cloud ")
_MARKERS = (
    *_HEADERS,
    *(f"--- {role}: " for role in _ROLES),
    "--- problem:",
    "--- reply:",
    "--- end: ",
    "(the file started again)",
)
_NUMBER = r"(?<![0-9.])([0-9]{1,18}(?:\.[0-9]{1,18})?)"


def sanitize(text: str) -> str:
    result: list[str] = []
    index = 0
    while index < len(text):
        char = text[index]
        code = ord(char)
        if char == "\x1b" or char in "\x90\x98\x9b\x9d\x9e\x9f":
            if char == "\x1b":
                index += 1
                if index == len(text):
                    break
                command = text[index]
                index += 1
            else:
                command = {"\x90": "P", "\x98": "X", "\x9b": "[", "\x9d": "]", "\x9e": "^", "\x9f": "_"}[char]
                index += 1
            if command == "[":
                while index < len(text):
                    final = ord(text[index])
                    index += 1
                    if 0x40 <= final <= 0x7E:
                        break
            elif command in ("]", "P", "X", "^", "_"):
                while index < len(text):
                    if text[index] in "\x07\x9c":
                        index += 1
                        break
                    if text.startswith("\x1b\\", index):
                        index += 2
                        break
                    index += 1
            elif 0x20 <= ord(command) <= 0x2F:
                while index < len(text) and 0x20 <= ord(text[index]) <= 0x2F:
                    index += 1
                if index < len(text):
                    index += 1
            continue
        if char in "\n\t" or (code >= 0x20 and not 0x7F <= code <= 0x9F):
            result.append(char)
        index += 1
    return "".join(result)


MAX_RUN_ID_CHARS = 256
_RUN_ID = re.compile(r"[A-Za-z0-9_.:-]{1,256}\Z")
_MODES = ("deepseek", "local", "server")
_SOURCES = ("cloud", "local", "server")


def valid_run_id(value: Any) -> bool:
    return isinstance(value, str) and _RUN_ID.fullmatch(value) is not None


def display_text(text: str, limit: int = MAX_FIELD_CHARS) -> str:
    text = sanitize(text[:limit])
    text = re.sub(r"\b(?:Bearer|Basic)\s+[^\s\"'\\\\]+", "[redacted]", text, flags=re.IGNORECASE)
    text = re.sub(r"\bsk-[A-Za-z0-9_-]+", "[redacted]", text)
    text = re.sub(r"(authorization[\"']?\s*[:=]\s*[\"']?)[^\r\n\"']+", r"\1[redacted]", text, flags=re.IGNORECASE)
    return text if len(text) <= limit else text[:limit - len(TRUNCATION_MARKER)] + TRUNCATION_MARKER


def valid_run_event(event: dict[str, Any]) -> bool:
    if not valid_run_id(event.get("id")) or not isinstance(event.get("time"), str):
        return False
    if "seq" in event and (type(event["seq"]) is not int or not 0 <= event["seq"] <= 10**18):
        return False
    if event.get("event") == "run_begin":
        return (
            isinstance(event.get("title"), str)
            and event.get("mode") in _MODES and event.get("source") in _SOURCES
        )
    if event.get("event") != "run_end" or event.get("outcome") not in ("accepted", "failed", "cancelled"):
        return False
    if "error" in event and not isinstance(event["error"], str):
        return False
    elapsed = event.get("elapsed_ms")
    return "elapsed_ms" not in event or (
        isinstance(elapsed, (int, float)) and not isinstance(elapsed, bool)
        and 0 <= elapsed <= 10**18 and math.isfinite(elapsed)
    )


def valid_request_context(event: dict[str, Any]) -> bool:
    return (
        ("run_id" not in event or valid_run_id(event["run_id"]))
        and ("mode" not in event or event["mode"] in _MODES)
    )


@dataclass
class Run:
    sequence: int
    run_id: str
    title: str
    mode: str
    source: str
    time_label: str
    outcome: str = ""
    error: str = ""
    elapsed_ms: float | None = None
    code: str = ""
    artifact_sequence: int = 0
    has_output: bool = False
    interrupted: bool = False


@dataclass
class Request:
    sequence: int
    request_id: str = ""
    run_id: str = ""
    mode: str = ""
    history_sequence: int = 0
    kind: str = ""
    turn: str = ""
    source: str = "local"
    model: str | None = None
    time_label: str = ""
    prompt_chars: int | None = None
    token_limit: int | None = None
    prompt: str = ""
    problem: str = ""
    reply: str = ""
    reasoning: str = ""
    tool_calls: str = ""
    completion_status: str | None = None
    finish: str | None = None
    summary: str = ""
    input_tokens: int | None = None
    cached_tokens: int | None = None
    cache_kind: str | None = None
    output_tokens: int | None = None
    prefill_ms: float | None = None
    decode_ms: float | None = None
    elapsed_ms: float | None = None
    tokens_per_second: float | None = None
    observed_at: float = field(default_factory=time.monotonic)
    first_output_at: float | None = None
    ended_at: float | None = None
    _buffers: dict[str, io.StringIO] = field(default_factory=dict, init=False, repr=False, compare=False)
    _truncated: set[str] = field(default_factory=set, init=False, repr=False, compare=False)

    def __getattribute__(self, name: str) -> Any:
        if name in _TEXT_FIELDS:
            buffers = object.__getattribute__(self, "__dict__").get("_buffers", {})
            if name in buffers:
                return buffers[name].getvalue()
        return object.__getattribute__(self, name)

    def __setattr__(self, name: str, value: Any) -> None:
        if name in _TEXT_FIELDS:
            state = object.__getattribute__(self, "__dict__")
            buffers = state.get("_buffers")
            if buffers is not None:
                buffers.pop(name, None)
                state["_truncated"].discard(name)
        object.__setattr__(self, name, value)

    @property
    def status(self) -> str:
        if self.completion_status is not None:
            return self.completion_status
        if self.finish is not None:
            return {
                "stop": "done",
                "tool_calls": "done",
                "end_turn": "done",
                "length": "limit",
                "limit": "limit",
                "cancelled": "cancelled",
                "canceled": "cancelled",
                "error": "error",
                "interrupted": "interrupted",
                "content_filter": "blocked",
            }.get(self.finish, "unknown")
        if self.ended_at is not None:
            return "unknown"
        return "writing" if self.first_output_at is not None or self.reply else "waiting"

    def _append(self, name: str, text: str) -> bool:
        if not text or name in self._truncated:
            return False
        buffer = self._buffers.get(name)
        if buffer is None:
            initial = str(object.__getattribute__(self, name))
            buffer = io.StringIO()
            buffer.write(initial)
            self._buffers[name] = buffer
        available = max(0, MAX_FIELD_CHARS - len(TRUNCATION_MARKER) - buffer.tell())
        buffer.write(text[:available])
        if len(text) > available:
            buffer.write(TRUNCATION_MARKER)
            self._truncated.add(name)
        return True


@dataclass
class _JsonRequest:
    request: Request
    ended: bool = False
    lengths: dict[str, int] = field(default_factory=dict)
    replay: dict[str, tuple[int, int]] = field(default_factory=dict)
    generation: int = 0
    last_seq: int | None = None


class LiveStore:
    def __init__(self, max_requests: int = 200, max_runs: int = 200) -> None:
        if type(max_requests) is not int or max_requests < 1:
            raise ValueError("max_requests must be positive")
        if type(max_runs) is not int or max_runs < 1:
            raise ValueError("max_runs must be positive")
        self.max_requests = max_requests
        self.max_runs = max_runs
        self.requests: list[Request] = []
        self.runs: list[Run] = []
        self._runs: dict[str, Run] = {}
        self._history_sequence = 0
        self.current: Request | None = None
        self.revision = 0
        self.connection = "Waiting for source"
        self.active_mode = ""
        self.history_complete = True
        self._sequence = 0
        self._ids: dict[str, _JsonRequest] = {}
        self._generation = 0
        self._json_current = False
        self._reset_parser()

    def _reset_parser(self) -> None:
        self._decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self._pending = io.StringIO()
        self._plain = False
        self._locked = False
        self._section: str | None = None
        self._ended = False
        self._protocol: str | None = None
        self._json_candidate: bool | None = None
        self._line_bytes = 0
        self._drop_line = False

    def set_connection(self, text: str) -> None:
        text = sanitize(text)
        if self.connection != text:
            self.connection = text
            self.revision += 1

    def set_active_mode(self, mode: str) -> None:
        if mode not in ("", *_MODES):
            raise ValueError("active_mode must be empty or a known generation mode")
        if self.active_mode != mode:
            self.active_mode = mode
            self.revision += 1

    def set_history_complete(self, complete: bool) -> None:
        if type(complete) is not bool:
            raise ValueError("history_complete must be a boolean")
        if self.history_complete != complete:
            self.history_complete = complete
            self.revision += 1

    def _interrupt(self) -> None:
        if not self._json_current and self.current is not None and self.current.finish is None:
            self.current.finish = "interrupted"
            self.current.ended_at = time.monotonic()
            self.revision += 1

    def restart(self) -> None:
        self._interrupt()
        self._generation += 1
        for state in self._ids.values():
            state.replay.clear()
        self._reset_parser()

    def feed(self, data: bytes) -> None:
        if self._ended:
            self.restart()
        self._consume(self._decoder.decode(data))

    def end_stream(self) -> None:
        if self._ended:
            return
        self._consume(self._decoder.decode(b"", final=True))
        if self._pending.tell() and not self._drop_line:
            if self._json_candidate:
                self._json_line(self._pending.getvalue())
            else:
                self._dispatch(self._pending.getvalue(), False)
        self._pending = io.StringIO()
        self._interrupt()
        for state in self._ids.values():
            if not state.ended and state.request.finish != "interrupted":
                state.request.finish = "interrupted"
                state.request.ended_at = time.monotonic()
                self.revision += 1
        for run in self.runs:
            if not run.outcome and not run.interrupted:
                run.interrupted = True
                self.revision += 1
        self._section = None
        self._ended = True

    def _consume(self, text: str) -> None:
        start = 0
        while start < len(text):
            end = text.find("\n", start)
            if end < 0:
                self._piece(text[start:], False)
                break
            self._piece(text[start:end], True)
            start = end + 1

    def _potential(self, text: str) -> bool:
        for marker in _MARKERS:
            if marker.startswith(text):
                return True
            if not text.startswith(marker):
                continue
            if marker in _HEADERS:
                rest = text[len(marker):]
                if re.match(r"[0-9]+\s*·", rest):
                    self._locked = True
                    return True
                return len(rest) <= 128 and re.fullmatch(r"[0-9]+\s*", rest) is not None
            if marker.endswith(": "):
                self._locked = True
                return True
        return False

    def _piece(self, text: str, newline: bool) -> None:
        if self._json_candidate is None:
            eligible = self._protocol != "legacy" or self._section is None
            if not eligible:
                self._json_candidate = False
            elif text.strip():
                self._json_candidate = text.lstrip().startswith("{") or (
                    self._protocol == "json" and not text.lstrip().startswith("=")
                )
                if self._json_candidate:
                    self._protocol = "json"
                else:
                    self._protocol = "legacy"
                    self._pending = io.StringIO()
        if self._json_candidate is not False:
            self._line_bytes += len(text.encode("utf-8"))
            if self._line_bytes > MAX_JSON_LINE_BYTES:
                self._drop_line = True
                self._pending = io.StringIO()
            if not self._drop_line:
                self._pending.write(text)
                if newline and self._json_candidate:
                    self._json_line(self._pending.getvalue())
            if newline:
                self._pending = io.StringIO()
        else:
            self._legacy_piece(text, newline)
        if newline:
            self._json_candidate = None
            self._line_bytes = 0
            self._drop_line = False

    def _legacy_piece(self, text: str, newline: bool) -> None:
        if self._plain:
            self._body(text + ("\n" if newline else ""))
        else:
            room = MAX_MARKER_CHARS - self._pending.tell()
            self._pending.write(text[:room])
            overflow = text[room:]
            if not self._locked and not self._potential(self._pending.getvalue()):
                self._plain = True
                self._body(self._pending.getvalue() + overflow + ("\n" if newline else ""))
                self._pending = io.StringIO()
            elif newline or overflow:
                line = self._pending.getvalue()
                if overflow and line.startswith("--- end: "):
                    line += TRUNCATION_MARKER
                self._dispatch(line, newline and not overflow)
                self._pending = io.StringIO()
                if overflow:
                    self._plain = True
                    self._body(overflow + ("\n" if newline else ""))
        if newline:
            self._pending = io.StringIO()
            self._plain = False
            self._locked = False

    @staticmethod
    def _metadata(text: str) -> str:
        return sanitize(text[:MAX_MARKER_CHARS]).replace("\n", " ").replace("\t", " ")

    @staticmethod
    def _count(value: Any) -> int | None:
        return value if type(value) is int and 0 <= value <= 10**18 else None

    def run_by_id(self, run_id: str) -> Run | None:
        return self._runs.get(run_id)

    def _run_event(self, event: dict[str, Any]) -> None:
        if not valid_run_event(event):
            return
        identity = event["id"]
        run = self.run_by_id(identity)
        if event["event"] == "run_begin":
            if run is not None:
                return
            self._history_sequence += 1
            run = Run(
                sequence=self._history_sequence, run_id=identity,
                title=display_text(event["title"], MAX_MARKER_CHARS).replace("\n", " ").replace("\t", " "),
                mode=event["mode"], source=event["source"],
                time_label=display_text(event["time"], MAX_MARKER_CHARS).replace("\n", " ").replace("\t", " "),
            )
            self.runs.append(run)
            self._runs[identity] = run
            if len(self.runs) > self.max_runs:
                self.set_history_complete(False)
            for removed in self.runs[:-self.max_runs]:
                self._runs.pop(removed.run_id, None)
            del self.runs[:-self.max_runs]
            for request in self.requests:
                if request.run_id == identity:
                    self._update_run(request)
        elif run is None or run.outcome:
            return
        else:
            run.outcome = event["outcome"]
            run.error = display_text(event.get("error", ""))
            run.elapsed_ms = float(event["elapsed_ms"]) if "elapsed_ms" in event else None
            run.interrupted = False
        self.revision += 1

    def _update_run(self, request: Request) -> None:
        run = self.run_by_id(request.run_id)
        if run is None:
            return
        if request.first_output_at is not None:
            run.has_output = True
        if not run.outcome:
            run.interrupted = False
        if (
            request.kind == "assembled source" and request.status == "done"
            and request.reply and "reply" not in request._truncated
            and request.history_sequence >= run.artifact_sequence
        ):
            run.code = display_text(request.reply)
            run.artifact_sequence = request.history_sequence

    def _remember(self, request: Request) -> None:
        self._history_sequence += 1
        request.history_sequence = self._history_sequence
        self.requests.append(request)
        removed = self.requests[:-self.max_requests]
        del self.requests[:-self.max_requests]
        if removed:
            self.set_history_complete(False)
            retained = {request.sequence for request in self.requests}
            self._ids = {key: state for key, state in self._ids.items() if state.request.sequence in retained}

    def _json_line(self, line: str) -> None:
        try:
            event = json.loads(line)
        except (ValueError, RecursionError):
            return
        if not isinstance(event, dict):
            return
        identity = event.get("id")
        if not isinstance(identity, str) or not identity.strip() or len(identity) > MAX_MARKER_CHARS:
            return
        seq = self._count(event.get("seq"))
        if "seq" in event and seq is None:
            return
        action = event.get("event")
        if action in ("run_begin", "run_end"):
            self._run_event(event)
            return
        if action == "begin":
            if (
                (seq is not None and seq != 0)
                or event.get("source") not in ("local", "cloud", "server")
                or not all(isinstance(event.get(key), str) for key in ("kind", "model", "turn", "time", "prompt"))
                or not valid_request_context(event)
            ):
                return
            state = self._ids.get(identity)
            if state is not None:
                if seq is None and state.generation != self._generation:
                    state.replay = {name: (0, size) for name, size in state.lengths.items()}
                    state.generation = self._generation
                return
            self._interrupt()
            self._sequence += 1
            request = Request(
                sequence=self._sequence,
                request_id=self._metadata(identity),
                run_id=event.get("run_id", ""),
                mode=event.get("mode", ""),
                source=event["source"],
                kind=self._metadata(event["kind"]),
                model=self._metadata(event["model"]) or None,
                turn=self._metadata(event["turn"]),
                time_label=self._metadata(event["time"]),
                prompt_chars=len(event["prompt"]),
                token_limit=self._count(event.get("budget")),
            )
            request._append("prompt", event["prompt"])
            self._remember(request)
            self._ids[identity] = _JsonRequest(request, generation=self._generation, last_seq=seq)
            self._update_run(request)
            self.current = request
            self._json_current = True
            self._section = None
            self.revision += 1
            return
        state = self._ids.get(identity)
        if state is None or state.ended:
            return
        if seq is not None and state.last_seq is not None and seq <= state.last_seq:
            return
        request = state.request
        if action == "delta":
            channel = event.get("channel")
            if channel not in ("content", "reasoning", "tool") or not isinstance(event.get("text"), str):
                return
            text = event["text"]
            if seq is not None:
                state.last_seq = seq
                state.replay.clear()
            if not text:
                return
            if request.finish == "interrupted":
                request.finish = None
                request.ended_at = None
                self.revision += 1
            name = {"content": "reply", "reasoning": "reasoning", "tool": "tool_calls"}[channel]
            if name in state.replay:
                offset, size = state.replay[name]
                count = min(len(text), size - offset)
                stored = getattr(request, name)
                comparable = count
                if name in request._truncated:
                    comparable = min(count, max(0, len(stored) - len(TRUNCATION_MARKER) - offset))
                if text[:comparable] == stored[offset:offset + comparable]:
                    text = text[count:]
                    offset += count
                    if offset < size:
                        state.replay[name] = (offset, size)
                    else:
                        del state.replay[name]
                else:
                    del state.replay[name]
            if not text:
                return
            if request.first_output_at is None:
                request.first_output_at = time.monotonic()
                self.revision += 1
            state.lengths[name] = state.lengths.get(name, 0) + len(text)
            if request._append(name, text):
                self.revision += 1
            self._update_run(request)
        elif action == "end":
            if not isinstance(event.get("finish"), str):
                return
            if seq is not None:
                state.last_seq = seq
            state.ended = True
            state.replay.clear()
            request.finish = self._metadata(event["finish"]).strip() or "unknown"
            status = event.get("status")
            if status in ("error", "cancelled"):
                request.completion_status = status
            error = event.get("error")
            if isinstance(error, str):
                request._append("problem", error)
            request.ended_at = time.monotonic()
            request.input_tokens = self._count(event.get("input_tokens"))
            request.cached_tokens = self._count(event.get("cached_tokens"))
            request.output_tokens = self._count(event.get("output_tokens"))
            if request.cached_tokens is not None:
                request.cache_kind = "kept" if request.source == "local" else "cached"
            elapsed = event.get("elapsed_ms")
            if (
                isinstance(elapsed, (int, float)) and not isinstance(elapsed, bool)
                and 0 <= elapsed <= 10**18 and math.isfinite(elapsed)
            ):
                request.elapsed_ms = float(elapsed)
            parts = [request.finish]
            if request.completion_status is not None:
                parts.append(request.completion_status)
            if request.input_tokens is not None:
                parts.append(f"{request.input_tokens} tokens in")
            if request.cached_tokens is not None:
                parts.append(f"{request.cached_tokens} {request.cache_kind}")
            if request.output_tokens is not None:
                parts.append(f"{request.output_tokens} out")
            if request.elapsed_ms is not None:
                parts.append(f"{request.elapsed_ms:g} ms")
            request.summary = ", ".join(parts)
            self._update_run(request)
            self.revision += 1

    def _body(self, text: str) -> None:
        request = self.current
        if request is None or request.finish is not None or self._section is None:
            return
        if self._section == "reply" and text and request.first_output_at is None:
            request.first_output_at = time.monotonic()
            self.revision += 1
        if request._append(self._section, text):
            self.revision += 1

    def _dispatch(self, line: str, newline: bool) -> None:
        if line == "(the file started again)":
            self._interrupt()
            self._section = None
            return
        if self._header(line):
            return
        request = self.current
        if self._json_current or request is None or request.finish is not None:
            return
        if line.startswith("--- end: "):
            self._finish(line[len("--- end: "):])
            return
        if line == "--- reply:":
            self._section = "reply"
            return
        if line == "--- problem:":
            self._section = "problem"
            return
        for role in _ROLES:
            marker = f"--- {role}: "
            if line.startswith(marker):
                self._section = "prompt"
                self._body(f"{role}: " + line[len(marker):] + ("\n" if newline else ""))
                return
        self._body(line + ("\n" if newline else ""))

    def _header(self, line: str) -> bool:
        parts = [part.strip() for part in sanitize(line).split("·")]
        identity = re.fullmatch(r"======== (request|cloud) ([0-9]+)", parts[0])
        if identity is None or len(parts) < 4 or not all(parts[1:4]):
            return False
        self._interrupt()
        self._sequence += 1
        source = "cloud" if identity[1] == "cloud" else "local"
        kind = parts[1]
        model: str | None = None
        cloud_kind = re.fullmatch(r"(.*?) \((.*), cloud\)", kind)
        if source == "cloud" and cloud_kind is not None:
            kind, model = cloud_kind.groups()
        request = Request(
            sequence=self._sequence,
            request_id=f"{identity[1]} {identity[2]}",
            kind=kind,
            turn=parts[2],
            source=source,
            model=model,
            time_label=parts[3],
            observed_at=time.monotonic(),
        )
        for part in parts[4:]:
            prompt = re.fullmatch(r"prompt ([0-9]+) chars", part)
            limit = re.fullmatch(r"up to ([0-9]+) tokens", part)
            if prompt is not None and len(prompt[1]) <= 18:
                request.prompt_chars = int(prompt[1])
            if limit is not None and len(limit[1]) <= 18:
                request.token_limit = int(limit[1])
        self._remember(request)
        self.current = request
        self._json_current = False
        self._protocol = "legacy"
        self._section = "prompt"
        self.revision += 1
        return True

    def _finish(self, summary: str) -> None:
        request = self.current
        if request is None:
            return
        request.summary = summary
        request.finish = sanitize(summary.partition(",")[0]).strip() or "unknown"
        request.ended_at = time.monotonic()
        incoming = re.search(r"\b([0-9]{1,18}) tokens in\b", summary)
        cached = re.search(r"\(([0-9]{1,18}) (kept|cached)\b", summary)
        outgoing = re.search(r"\b([0-9]{1,18}) out\b", summary)
        if incoming is not None:
            request.input_tokens = int(incoming[1])
        if cached is not None:
            request.cached_tokens = int(cached[1])
            request.cache_kind = cached[2]
        if outgoing is not None:
            request.output_tokens = int(outgoing[1])
        if request.source == "local":
            prefill = re.search(r"\bprefill " + _NUMBER + r" ms\b", summary)
            decode = re.search(r"\bout \(" + _NUMBER + r" ms\b", summary)
            rate = re.search(_NUMBER + r" tok/s\b", summary)
            if prefill is not None:
                request.prefill_ms = float(prefill[1])
            if decode is not None:
                request.decode_ms = float(decode[1])
            if rate is not None:
                request.tokens_per_second = float(rate[1])
            if request.prefill_ms is not None and request.decode_ms is not None:
                request.elapsed_ms = request.prefill_ms + request.decode_ms
        else:
            elapsed = re.search(r"\bout, " + _NUMBER + r" ms\b", summary)
            if elapsed is not None:
                request.elapsed_ms = float(elapsed[1])
        self._section = None
        self.revision += 1
