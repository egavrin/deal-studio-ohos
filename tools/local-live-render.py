#!/usr/bin/env python3
from __future__ import annotations

import argparse
import asyncio
import contextlib
import difflib
import os
import re
import sys
from pathlib import Path
from typing import TYPE_CHECKING, cast

from local_live import LiveStore, Request, sanitize
from local_live_runs import Generation, generations
from local_live_source import PhoneSource

if TYPE_CHECKING:
    from collections.abc import AsyncIterator


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="VERA LIVE — follow the phone's selected cloud, local or server generation mode automatically.",
        epilog="TUI setup: python3 -m venv .local-live-venv && "
        ".local-live-venv/bin/python -m pip install -r tools/local-live-requirements.txt",
    )
    parser.add_argument("--all", action="store_true", help="read the log from the beginning")
    parser.add_argument("--prompt", action="store_true", help="print the last full prompt for the phone's selected generation mode")
    parser.add_argument("--plain", action="store_true", help="print raw log bytes (including any terminal control sequences)")
    parser.add_argument("--replay", type=Path, help="read a saved live log instead of the phone")
    parser.add_argument("--hdc", default="hdc", help=argparse.SUPPRESS)
    parser.add_argument("--color", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--theme", choices=("light", "dark"), default="dark", help="GitHub theme (default: dark; t switches in the monitor)")
    args = parser.parse_args()
    if args.replay and args.prompt:
        parser.error("--prompt reads the phone's last full prompt; it cannot be used with --replay")
    return args


async def replay_chunks(path: Path) -> AsyncIterator[bytes]:
    with path.open("rb") as stream:
        while chunk := stream.read(65536):
            yield chunk
            await asyncio.sleep(0)


async def plain(args: argparse.Namespace) -> None:
    def output(data: bytes) -> None:
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()

    if args.replay:
        async for chunk in replay_chunks(args.replay):
            output(chunk)
    else:
        source = PhoneSource(args.hdc, os.environ.get("VERA_PHONE"), args.all)
        if args.prompt:
            data = await source.read_prompt()
            output(sanitize(data.decode("utf-8", errors="replace")).encode() if sys.stdout.isatty() else data)
        else:
            await source.run(LiveStore(), output)


def number(value: int | None) -> str:
    return f"{value:,}" if value is not None else "—"


def duration(value: float | None) -> str:
    return f"{value / 1000:.2f} s" if value is not None else "—"


def main() -> None:
    args = arguments()
    if args.plain or args.prompt or not sys.stdout.isatty():
        asyncio.run(plain(args))
        return
    try:
        app_type = make_app()
    except ModuleNotFoundError as error:
        if error.name not in ("textual", "rich"):
            raise
        raise RuntimeError(
            "Textual is not installed. Run:\n"
            "  python3 -m venv .local-live-venv\n"
            "  .local-live-venv/bin/python -m pip install -r tools/local-live-requirements.txt\n"
            "Or use ./local-live.sh --plain."
        ) from None
    app_type(args).run()


def step_title(request: Request) -> str:
    return {
        "plan": "Plan", "UI needs": "Plan needs", "catalogue holes": "Fill blocks",
        "section": "Write section", "program rewrite": "Write program", "program edit": "Edit program",
        "assembled source": "Record source", "widget": "Write widget", "chat": "Chat",
    }.get(request.kind, request.kind.capitalize() or "Request")


def changes(generation: Generation | None) -> str:
    if generation is None or not generation.code:
        return "No accepted result for this generation yet; no diff to show.\nPress 3 for Activity and the current stage."
    if generation.previous_code is None and not generation.baseline_known:
        return "Previous accepted result not loaded; diff unavailable. Use --all to load earlier history."
    previous = generation.previous_code or ""
    diff = "\n".join(difflib.unified_diff(
        previous.splitlines(), generation.code.splitlines(),
        fromfile="previous accepted.vera" if previous else "/dev/null (new file)",
        tofile="accepted.vera", lineterm="",
    ))
    return diff or "No changes from the previous accepted result."


def make_app():
    from local_live_syntax import cached_reply_text, reply_text
    from rich.cells import cell_len
    from rich.text import Text
    from textual import events
    from textual.app import App, ComposeResult
    from textual.binding import Binding
    from textual.color import Color
    from textual.containers import Horizontal, Vertical, VerticalScroll
    from textual.content import Content
    from textual.screen import ModalScreen
    from textual.scrollbar import ScrollTo, ScrollUp
    from textual.theme import Theme
    from textual.widgets import Button, Footer, Input, OptionList, Static, Tab, Tabs
    from textual.widgets.option_list import Option
    from vera_syntax import syntax_background, syntax_color, ui_color

    status_roles = {
        "waiting": "warning", "writing": "accent", "done": "success",
        "limit": "warning", "cancelled": "muted", "error": "error",
        "interrupted": "warning", "unknown": "muted", "blocked": "warning",
    }

    def theme_color(role: str, dark: bool) -> str:
        background = Color.parse(syntax_background(dark=dark))
        return (background + Color.parse(ui_color(role, dark=dark))).hex6

    class SaveSource(ModalScreen):
        BINDINGS = [Binding("escape", "cancel", "Cancel")]
        DEFAULT_CSS = """
        SaveSource { align: center middle; background: $background 80%; }
        #save-dialog { width: 64; max-width: 100%; height: auto; padding: 1 2; border: round $accent; background: $surface; }
        #save-dialog Static { height: auto; }
        #save-error { color: $error; }
        #save-actions { height: 3; }
        #save-actions Button { min-width: 10; }
        """

        def __init__(self, source: str) -> None:
            super().__init__()
            self.source = source

        def compose(self) -> ComposeResult:
            with Vertical(id="save-dialog"):
                yield Static("Save accepted source · existing files will not be overwritten", markup=False)
                yield Input(value="vera-source.vera", id="save-path")
                yield Static("", id="save-error", markup=False)
                with Horizontal(id="save-actions"):
                    yield Button("Save", id="save-confirm", variant="primary")
                    yield Button("Cancel", id="save-cancel")

        def on_mount(self) -> None:
            self.query_one(Input).focus()

        def action_cancel(self) -> None:
            self.dismiss()

        def on_input_submitted(self, event: Input.Submitted) -> None:
            self.save()

        def on_button_pressed(self, event: Button.Pressed) -> None:
            if event.button.id == "save-confirm":
                self.save()
            else:
                self.dismiss()

        def save(self) -> None:
            value = self.query_one(Input).value.strip()
            try:
                if not value:
                    raise ValueError("Enter a file path.")
                path = Path(value).expanduser()
                with path.open("x", encoding="utf-8", newline="") as stream:
                    stream.write(self.source)
            except (OSError, ValueError) as error:
                self.query_one("#save-error", Static).update(f"Not saved: {sanitize(str(error))}")
                return
            self.app.notify(f"Saved source to {sanitize(str(path))}")
            self.dismiss()

    class ContentScroll(VerticalScroll):
        def on_mouse_scroll_up(self, event: events.MouseScrollUp) -> None:
            cast(LiveApp, self.app).hold_output()

        def on_mouse_scroll_down(self, event: events.MouseScrollDown) -> None:
            cast(LiveApp, self.app).hold_output()

        def on_key(self, event: events.Key) -> None:
            if event.key in ("up", "down", "left", "right", "pageup", "pagedown", "home", "ctrl+home"):
                cast(LiveApp, self.app).hold_output()

        def on_scroll_to(self, message: ScrollTo) -> None:
            cast(LiveApp, self.app).hold_output()

        def on_scroll_up(self, message: ScrollUp) -> None:
            cast(LiveApp, self.app).hold_output()

    class LiveApp(App):
        TITLE = "VERA LIVE"
        ENABLE_COMMAND_PALETTE = False
        CSS = """
        Screen { background: $background; color: $foreground; }
        #masthead { height: 1; padding: 0 1; background: $surface; }
        #connection { height: auto; min-height: 1; max-height: 2; padding: 0 1; background: $surface; color: $warning; }
        #workspace { height: 1fr; }
        #history { width: 30; border: round $border; }
        #history-title { height: 1; padding: 0 1; color: $accent; }
        #generations { height: 1fr; border: none; background: $background; padding: 0; }
        OptionList > .option-list--option-highlighted { background: $selection; color: $foreground; }
        OptionList > .option-list--option { padding: 0 1; }
        #detail { width: 1fr; min-width: 0; padding: 0 1; }
        #generation-title { height: auto; max-height: 2; }
        #tabs, #activity-tabs { height: 3; }
        #notice { height: auto; max-height: 2; color: $warning; }
        #toolbar { height: 3; }
        #toolbar Button { min-width: 8; width: auto; padding: 0 1; }
        #activity-controls { height: auto; max-height: 50%; display: none; }
        #activity-controls.visible { display: block; }
        #timeline { height: auto; max-height: 7; min-height: 2; border: round $border; padding: 0; }
        #request-metrics { height: auto; max-height: 4; color: $foreground-muted; }
        #search-row { height: 3; display: none; }
        #search-row.visible { display: block; }
        #search { width: 1fr; }
        #search-count { width: 12; height: 1; margin: 1 0; }
        #content-scroll { height: 1fr; min-height: 1; border: round $border; padding: 0 1; overflow-x: auto; }
        #content-scroll:focus { border: round $accent; }
        #body { height: auto; width: 1fr; text-wrap: wrap; text-overflow: fold; }
        #body.unwrapped { text-wrap: nowrap; text-overflow: clip; }
        Footer { background: $surface; }
        Screen.narrow #history { display: none; }
        Screen.narrow.history-open #history { display: block; width: 100%; }
        Screen.narrow.history-open #detail { display: none; }
        Screen.tiny #toolbar { display: none; }
        Screen.tiny #request-metrics { display: none; }
        Screen.tiny #masthead, Screen.tiny #generation-title { display: none; }
        Screen.tiny #notice { max-height: 1; }
        Screen.tiny #connection { max-height: 1; }
        Screen.tiny #activity-controls { max-height: 4; height: 4; }
        Screen.tiny #tabs, Screen.tiny #activity-tabs { height: 2; }
        Screen.tiny #timeline { height: 2; min-height: 2; max-height: 2; border: none; }
        Screen.tiny.searching #activity-controls, Screen.tiny.searching #notice { display: none; }
        """
        BINDINGS = [
            Binding("g", "history", "Generations"),
            Binding("f", "follow", "Latest"),
            Binding("/", "search", "Find"),
            Binding("c", "copy", "Copy"),
            Binding("e", "save", "Save"),
            Binding("w", "wrap", "Wrap"),
            Binding("t", "theme", "Theme"),
            Binding("?", "help", "Help"),
            Binding("q", "quit", "Quit"),
            Binding("ctrl+c", "quit", "Quit", show=False, priority=True),
            Binding("1", "view('code')", "Code", show=False),
            Binding("2", "view('changes')", "Changes", show=False),
            Binding("3", "view('activity')", "Activity", show=False),
            Binding("4", "view('diagnostics')", "Diagnostics", show=False),
            Binding("[", "previous", "Previous generation", show=False),
            Binding("]", "next", "Next generation", show=False),
            Binding("ctrl+n", "search_next", "Next match", show=False, priority=True),
            Binding("ctrl+p", "search_previous", "Previous match", show=False, priority=True),
            Binding("shift+enter", "search_previous", "Previous match", show=False, priority=True),
            Binding("end", "tail", "Follow output", show=False, priority=True),
            Binding("escape", "dismiss", "Back", show=False),
        ]

        def __init__(self, args: argparse.Namespace, store: LiveStore | None = None) -> None:
            super().__init__()
            self.args = args
            for dark in (False, True):
                palette = {role: theme_color(role, dark) for role in (
                    "surface", "border", "accent", "focus", "muted", "warning", "error", "success", "selection"
                )}
                self.register_theme(Theme(
                    name="github-dark" if dark else "github-light", dark=dark,
                    primary=palette["accent"], secondary=palette["accent"], accent=palette["accent"],
                    foreground=syntax_color("plain", dark=dark), background=syntax_background(dark=dark),
                    surface=palette["surface"], panel=palette["surface"], warning=palette["warning"],
                    error=palette["error"], success=palette["success"], text_alpha=1.0,
                    variables={
                        "warning": palette["warning"], "error": palette["error"], "success": palette["success"],
                        "foreground-muted": palette["muted"], "border": palette["border"],
                        "border-blurred": palette["border"], "selection": palette["selection"],
                        "footer-background": palette["surface"], "footer-key-foreground": palette["accent"],
                        "input-selection-background": palette["selection"],
                        "block-cursor-background": palette["focus"],
                        "block-cursor-foreground": syntax_background(dark=dark),
                    },
                ))
            self.dark_mode = getattr(args, "theme", "dark") != "light"
            self.theme = "github-dark" if self.dark_mode else "github-light"
            self.store = store if store is not None else LiveStore()
            self.items: list[Generation] = []
            self.selected: str | None = None
            self.selected_request: int | None = None
            self.following = True
            self.tail_output = True
            self.reading = False
            self._step_held = False
            self._active_mode: str | None = None
            self.view = "code"
            self.activity_view = "reply"
            self.wrapped = True
            self.search_term = ""
            self.search_index = -1
            self.matches: list[tuple[int, int]] = []
            self._raw = ""
            self._syntax_task: asyncio.Task | None = None
            self._syntax_pending: tuple | None = None
            self._syntax_context: tuple | None = None
            self._syntax_generation = 0
            self._syntax_latest = ""
            self._syntax_cache: Text | None = None
            self._revision = -1
            self._options: dict[str, str] = {}
            self._steps: dict[int, str] = {}
            self._body_key: tuple | None = None
            self._selection_changed = False
            self._source_task: asyncio.Task | None = None
            self._positions: dict[tuple, tuple[float, float]] = {}
            self._position_key: tuple | None = None

        def compose(self) -> ComposeResult:
            yield Static("VERA LIVE", id="masthead", markup=False)
            yield Static("Locating phone…", id="connection", markup=False)
            with Horizontal(id="workspace"):
                with Vertical(id="history"):
                    yield Static("GENERATIONS", id="history-title", markup=False)
                    yield OptionList(id="generations")
                with Vertical(id="detail"):
                    yield Static("Ready for a generation", id="generation-title", markup=False)
                    yield Tabs(Tab("Code 1", id="code"), Tab("Changes 2", id="changes"),
                               Tab("Activity 3", id="activity"), Tab("Diagnostics 4", id="diagnostics"),
                               active="code", id="tabs")
                    yield Static("", id="notice", markup=False)
                    with Horizontal(id="toolbar"):
                        yield Button("Latest f", id="latest")
                        yield Button("Copy c", id="copy")
                        yield Button("Save e", id="save")
                        yield Button("Wrap w", id="wrap")
                        yield Button("Theme t", id="theme")
                    with Vertical(id="activity-controls"):
                        yield OptionList(id="timeline")
                        yield Tabs(Tab("Reply", id="reply"), Tab("Prompt", id="prompt"),
                                   Tab("Reasoning", id="reasoning"), Tab("Tools", id="tools"),
                                   Tab("Metrics", id="request-details"), id="activity-tabs")
                        yield Static("", id="request-metrics", markup=False)
                    with Horizontal(id="search-row"):
                        yield Input(placeholder="Find · Enter/Ctrl+n next · Ctrl+p previous", id="search")
                        yield Static("0/0", id="search-count", markup=False)
                    with ContentScroll(id="content-scroll", can_focus=True):
                        yield Static("", id="body", markup=False)
            yield Footer()

        def on_mount(self) -> None:
            self.on_resize()
            self.refresh_view()
            self.screen.screen_layout_refresh_signal.subscribe(self, self.after_layout)
            self.set_interval(0.1, self.tick)
            self.query_one("#content-scroll").focus()
            self._source_task = asyncio.create_task(self.read_source())

        async def read_source(self) -> None:
            try:
                if self.args.replay:
                    self.store.set_connection("Replay · saved log")
                    async for chunk in replay_chunks(self.args.replay):
                        self.store.feed(chunk)
                    self.store.end_stream()
                    self.store.set_connection("Replay complete · saved log")
                elif self.args.hdc:
                    await PhoneSource(self.args.hdc, os.environ.get("VERA_PHONE"), self.args.all).run(self.store)
            except (OSError, RuntimeError) as error:
                self.store.end_stream()
                self.store.set_connection(f"Source error · {sanitize(str(error))}")

        async def on_unmount(self) -> None:
            self._syntax_pending = None
            for task in (self._syntax_task, self._source_task):
                if task is not None:
                    task.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await task

        def on_resize(self, event: events.Resize | None = None) -> None:
            size = event.size if event is not None else self.size
            self.screen.set_class(size.width < 90, "narrow")
            self.screen.set_class(size.height < 20, "tiny")

        def after_layout(self, screen: object) -> None:
            self.anchor_output()

        def anchor_output(self) -> None:
            if self.view == "activity" and self.activity_view in ("reply", "reasoning", "tools") and self.tail_output:
                self.query_one("#content-scroll").scroll_end(animate=False, x_axis=False, immediate=True)

        def generation(self) -> Generation | None:
            return next((g for g in self.items if g.identity == self.selected), None)

        def latest(self) -> Generation | None:
            mode = self.store.active_mode
            return next((g for g in reversed(self.items) if not mode or g.mode == mode), None)

        def request(self) -> Request | None:
            generation = self.generation()
            return next((r for r in generation.requests if r.sequence == self.selected_request), None) if generation else None

        def code_content(self, generation: Generation | None) -> str:
            if generation is None:
                mode = self.store.active_mode
                if mode:
                    return (f"Waiting for a generation matching active mode: {mode}.\n\n"
                            "No matching result is loaded. Other modes remain in Generations; "
                            "no source is selected for copy or save.\nPress 3 for Activity.")
                return ("No generation recorded yet.\n\nGenerate or refine a program on the phone. "
                        "The accepted source will open here, from the top.\nPress 3 for Activity; "
                        "connection status stays visible above.")
            if generation.code:
                return generation.code
            if generation.previous_code:
                return generation.previous_code
            stage = step_title(generation.requests[-1]) if generation.requests else "Waiting for the first step"
            return (f"No accepted source for this generation.\n\nState: {generation.status.upper()}\nStage: {stage}\n\n"
                    "Only a completed, accepted source is shown as Code; model replies and patches stay in Activity.\n"
                    "Press 3 for Activity and request details.")

        def tick(self) -> None:
            if self.store.revision != self._revision and self.screen.query("#body"):
                self.refresh_view()
            if self.screen.query("#body"):
                self.anchor_output()

        def color(self, role: str) -> str:
            return theme_color(role, self.dark_mode)

        def status_color(self, status: str) -> str:
            return self.color(status_roles.get(status, "muted"))

        @property
        def search_style(self) -> str:
            return f"bold {self.color('search_foreground')} on {self.color('search_background')}"

        def refresh_view(self) -> None:
            self._revision = self.store.revision
            self.items = generations(self.store)
            mode = self.store.active_mode
            mode_changed = mode != self._active_mode
            self._active_mode = mode
            latest = self.latest()
            if mode_changed or self.generation() is None or (self.following and not self.reading):
                identity = latest.identity if latest else None
                if identity != self.selected:
                    self.selected = identity
                    self.selected_request = None
                    self._step_held = False
                    self._selection_changed = True
            generation = self.generation()
            selection = f"Selected: {generation.source}/{generation.mode}" if generation else "Selected: none"
            self.query_one("#connection", Static).update(
                f"{selection} · Active: {mode or 'all modes'} · {self.store.connection}")
            self.query_one("#masthead", Static).update(Text.assemble(
                ("VERA LIVE", f"bold {self.color('accent')}"), f"   ·   {len(self.items)} generations   ·   ",
                "Following newest" if self.following else "History",
                " · Reading held" if self.reading else "",
                f"   ·   GitHub {'dark' if self.dark_mode else 'light'}",
            ))
            options = self.query_one("#generations", OptionList)
            keys = {g.identity for g in self.items}
            with options.prevent(OptionList.OptionHighlighted):
                for identity in list(self._options):
                    if identity not in keys:
                        options.remove_option(identity)
                        del self._options[identity]
                for generation in self.items:
                    label = f"{generation.title}\n{generation.status.upper()} · {generation.source}"
                    if self._options.get(generation.identity) != f"{self.theme}:{label}":
                        prompt = Text(label, style=self.status_color(generation.status), overflow="fold")
                        if generation.identity in self._options:
                            options.replace_option_prompt(generation.identity, prompt)
                        else:
                            options.add_option(Option(prompt, id=generation.identity))
                        self._options[generation.identity] = f"{self.theme}:{label}"
                options.highlighted = next((i for i, g in enumerate(self.items) if g.identity == self.selected), None)
            self.render_detail()

        def refresh_timeline(self, generation: Generation | None) -> None:
            requests = generation.requests if generation else []
            if self.selected_request not in {r.sequence for r in requests} or (
                self.following and not self.reading and not self._step_held
            ):
                self.selected_request = requests[-1].sequence if requests else None
            options = self.query_one("#timeline", OptionList)
            with options.prevent(OptionList.OptionHighlighted):
                keys = {r.sequence for r in requests}
                for sequence in list(self._steps):
                    if sequence not in keys:
                        options.remove_option(str(sequence))
                        del self._steps[sequence]
                for index, request in enumerate(requests, 1):
                    metrics = "source event · not a model request" if request.kind == "assembled source" else (
                        f"in {number(request.input_tokens)} · out {number(request.output_tokens)} · {duration(request.elapsed_ms)}")
                    label = f"{index}. {step_title(request)} · {request.status.upper()} · {metrics}"
                    key = f"{self.theme}:{label}"
                    if self._steps.get(request.sequence) != key:
                        prompt = Text(label, style=self.status_color(request.status), overflow="fold")
                        if request.sequence in self._steps:
                            options.replace_option_prompt(str(request.sequence), prompt)
                        else:
                            options.add_option(Option(prompt, id=str(request.sequence)))
                        self._steps[request.sequence] = key
                if self.selected_request is not None:
                    options.highlighted = next(i for i, r in enumerate(requests) if r.sequence == self.selected_request)
            selected = self.request()
            options.border_title = "Steps · select a request for details"
            self.query_one("#request-metrics", Static).update(self.metric_details(selected) if selected else "No request recorded yet.")

        def metric_details(self, request: Request) -> str:
            if request.kind == "assembled source":
                return "Final source event · not a model request. No model tokens or latency."
            cache_label = "Reused prefix" if request.cache_kind == "kept" else "Provider cached input"
            rows = [
                f"{request.source.upper()} · {request.model or 'Model not recorded'} · {request.status.upper()}",
                f"Input {number(request.input_tokens)} · {cache_label} {number(request.cached_tokens)} · "
                f"Output {number(request.output_tokens)} · Budget {number(request.token_limit)} · Finish {request.finish or 'pending'}",
            ]
            if request.source == "local":
                rate = f"{request.tokens_per_second:.1f} tok/s" if request.tokens_per_second is not None else "— tok/s"
                rows.append(f"Native prefill {duration(request.prefill_ms)} · decode {duration(request.decode_ms)} · "
                            f"total {duration(request.elapsed_ms)} · {rate}")
            else:
                rows.append(f"Provider request time {duration(request.elapsed_ms)}")
            rows.append("— = not reported; arrival time is not latency. Native timings exclude queue/loading.")
            return "\n".join(rows)

        def diagnostics(self, generation: Generation | None) -> str:
            if generation is None:
                return "No generation recorded. Connection status is shown above; press 3 for Activity."
            rows = [f"Generation: {generation.status.upper()}"]
            if generation.error:
                rows.extend(("", "Run error:", generation.error))
            for request in generation.requests:
                if request.problem or request.status in ("error", "limit", "blocked", "interrupted", "cancelled"):
                    rows.extend(("", f"{step_title(request)} · {request.status.upper()}",
                                 request.problem or request.summary or f"Finish: {request.finish or 'not recorded'}"))
            if len(rows) == 1:
                rows.append("No run errors or repair diagnostics recorded.")
            rows.append("\nConnection/source errors are shown in the banner, not as model failures.")
            return "\n".join(rows)

        def render_detail(self) -> None:
            generation = self.generation()
            self.refresh_timeline(generation)
            mode = self.store.active_mode
            title = f"Waiting for {mode} generation · no selection" if mode else "Ready for a generation"
            if generation:
                title = f"{generation.title} · {generation.status.upper()} · {generation.source} / {generation.mode}"
                if generation.started_at:
                    title += f" · {generation.started_at}"
                if generation.code and generation.elapsed_ms is not None:
                    title += f" · accepted in {duration(generation.elapsed_ms)} (recorded)"
            self.query_one("#generation-title", Static).update(title)
            notices = []
            latest = self.latest()
            if latest and self.selected != latest.identity:
                newer = sum(g.sequence > (generation.sequence if generation else 0)
                            and (not mode or g.mode == mode) for g in self.items)
                notices.append(f"New result · {newer} newer generation(s) · f opens latest {mode}".rstrip())
            if generation and not generation.code and generation.previous_code and self.view == "code":
                notices.append(f"Previous accepted result · selected generation {generation.status.upper()} · 3 Activity")
            self.query_one("#notice", Static).update("\n".join(notices))
            self.query_one("#activity-controls").set_class(self.view == "activity", "visible")
            source = (generation.code or generation.previous_code) if generation else None
            for selector in ("#copy", "#save"):
                self.query_one(selector, Button).disabled = not bool(source)
            self.query_one("#wrap", Button).label = "Wrap on w" if self.wrapped else "Wrap off w"
            request = self.request()
            kind = "program"
            syntax_view = False
            if self.view == "code":
                raw = self.code_content(generation)
                syntax_view = bool(source)
                label = "Accepted source" if generation and generation.code else "Previous accepted result" if source else "Generation lifecycle"
            elif self.view == "changes":
                raw, label = changes(generation), "Changes · accepted results only"
            elif self.view == "diagnostics":
                raw, label = self.diagnostics(generation), "Diagnostics"
            else:
                channel_label = "Metrics" if self.activity_view == "request-details" else self.activity_view.capitalize()
                label = f"{step_title(request)} · {channel_label}" if request else "Activity · waiting for steps"
                raw = {
                    "reply": request.reply or "Waiting for output…",
                    "prompt": request.prompt or "No prompt recorded.",
                    "reasoning": request.reasoning or "No reasoning recorded.",
                    "tools": request.tool_calls or "No tool activity recorded.",
                    "request-details": self.metric_details(request) + "\n\n"
                    + (f"Prompt characters: {number(request.prompt_chars)}\n\nRecorded summary:\n"
                       + (request.summary or "Not finished yet.") if request.kind != "assembled source" else ""),
                }[self.activity_view] if request else "No steps recorded yet. Generate on the phone; request details will appear here."
                kind = request.kind if request else ""
                syntax_view = self.activity_view == "reply" and request is not None
            clean = sanitize(raw).expandtabs(4)
            key = (self.selected, self.view, self.selected_request if self.view == "activity" else None,
                   self.activity_view if self.view == "activity" else None)
            pane = self.query_one("#content-scroll", ContentScroll)
            if key != self._position_key:
                if self._position_key is not None:
                    self._positions[self._position_key] = (pane.scroll_x, pane.scroll_y)
                position = (0.0, 0.0) if self._selection_changed else self._positions.get(key, (0.0, 0.0))
                self._position_key = key
                self.search_index = -1
                self.call_after_refresh(pane.scroll_to, x=position[0], y=position[1], animate=False)
            self._selection_changed = False
            pane.border_title = label
            body_key = (key, clean, kind, syntax_view, self.dark_mode, self.search_term, self.wrapped)
            if body_key == self._body_key:
                return
            self._body_key = body_key
            self._raw = clean
            self._syntax_pending = None
            context = (key, kind, syntax_view, self.dark_mode)
            if context != self._syntax_context or not clean.startswith(self._syntax_latest):
                self._syntax_generation += 1
                self._syntax_cache = None
            self._syntax_context = context
            self._syntax_latest = clean
            if syntax_view and len(clean) <= 8192:
                text = reply_text(clean, kind, self.dark_mode)
                self._syntax_cache = text.copy()
            else:
                text = cached_reply_text(self._syntax_cache, clean) if self._syntax_cache is not None else Text(clean)
                if syntax_view:
                    self._syntax_pending = (self._syntax_generation, clean, kind, self.dark_mode)
                    if self._syntax_task is None or self._syntax_task.done():
                        self._syntax_task = asyncio.create_task(self.render_syntax())
            if self.view == "changes" and generation and generation.code:
                offset = 0
                for line in clean.splitlines(keepends=True):
                    if line.startswith(("+", "-", "@@")):
                        text.stylize(self.color("success" if line.startswith("+") else "error" if line.startswith("-") else "accent"),
                                     offset, offset + len(line))
                    offset += len(line)
            self.publish_text(text)

        def publish_text(self, text: Text) -> None:
            if self.search_term:
                self.matches = [(m.start(), m.end()) for m in re.finditer(re.escape(self.search_term), text.plain, re.IGNORECASE)]
                text.highlight_words([self.search_term], style=self.search_style, case_sensitive=False)
            else:
                self.matches = []
            self.search_index = min(self.search_index, len(self.matches) - 1)
            self.update_search_count()
            body = self.query_one("#body", Static)
            body.set_class(not self.wrapped, "unwrapped")
            body.styles.width = "1fr" if self.wrapped else max(1, max((cell_len(line) for line in text.plain.split("\n")), default=1))
            text.no_wrap = not self.wrapped
            text.overflow = "fold" if self.wrapped else "crop"
            body.update(text)
            self.call_after_refresh(self.anchor_output)

        async def render_syntax(self) -> None:
            while self._syntax_pending is not None:
                generation, clean, kind, dark = self._syntax_pending
                self._syntax_pending = None
                snapshot = await asyncio.to_thread(reply_text, clean, kind, dark)
                if generation != self._syntax_generation or dark != self.dark_mode or not self._syntax_latest.startswith(clean):
                    continue
                self._syntax_cache = snapshot
                self.publish_text(cached_reply_text(snapshot, self._syntax_latest))

        def hold_output(self) -> None:
            self.tail_output = False
            self.reading = True

        def on_option_list_option_highlighted(self, event: OptionList.OptionHighlighted) -> None:
            if event.option_list.has_focus:
                self.select_option(event.option_id, activity=event.option_list.id == "timeline")

        def on_option_list_option_selected(self, event: OptionList.OptionSelected) -> None:
            self.select_option(event.option_id, activity=event.option_list.id == "timeline")
            if event.option_list.id == "generations":
                self.screen.remove_class("history-open")
            self.query_one("#content-scroll").focus()

        def select_option(self, identity: str | None, *, activity: bool = False) -> None:
            if identity is None:
                return
            if activity:
                self._step_held = True
                self.tail_output = False
                self.reading = True
                if self.selected_request == int(identity):
                    return
                self.selected_request = int(identity)
            else:
                if self.selected == identity:
                    return
                self.selected = identity
                self.selected_request = None
                self._step_held = False
                latest = self.latest()
                self.following = latest is not None and identity == latest.identity
                self.reading = not self.following
            self._selection_changed = True
            self.refresh_view()

        def on_tabs_tab_activated(self, event: Tabs.TabActivated) -> None:
            if event.tab.id is None:
                return
            if event.tabs.id == "tabs":
                self.view = event.tab.id
            else:
                self.activity_view = event.tab.id
            self.render_detail()

        def action_follow(self) -> None:
            self.following = True
            self.reading = False
            self._step_held = False
            self.screen.remove_class("history-open")
            self.refresh_view()
            self.query_one("#content-scroll").focus()

        def action_tail(self) -> None:
            if not self.screen.query("#content-scroll"):
                return
            if self.view == "activity":
                self.tail_output = True
                self.reading = False
                self.anchor_output()
            else:
                self.hold_output()
                self.query_one("#content-scroll").scroll_end(animate=False)

        def action_history(self) -> None:
            if self.screen.has_class("narrow"):
                self.screen.toggle_class("history-open")
            self.query_one("#generations").focus()

        def navigate(self, delta: int) -> None:
            if not self.items:
                return
            index = next((i for i, g in enumerate(self.items) if g.identity == self.selected), 0)
            self.select_option(self.items[max(0, min(len(self.items) - 1, index + delta))].identity)

        def action_previous(self) -> None:
            self.navigate(-1)

        def action_next(self) -> None:
            self.navigate(1)

        def action_view(self, view: str) -> None:
            self.query_one("#tabs", Tabs).active = view

        def action_theme(self) -> None:
            self.dark_mode = not self.dark_mode
            self.theme = "github-dark" if self.dark_mode else "github-light"
            self.refresh_view()

        def action_wrap(self) -> None:
            self.wrapped = not self.wrapped
            self.render_detail()

        def source_to_export(self) -> str:
            generation = self.generation()
            return (generation.code or generation.previous_code or "") if generation else ""

        def action_copy(self) -> None:
            source = self.source_to_export()
            if not source:
                self.notify("No accepted source to copy.", severity="warning")
                return
            self.copy_to_clipboard(source)
            self.notify("Accepted source sent via OSC52; clipboard support depends on your terminal.")

        def action_save(self) -> None:
            source = self.source_to_export()
            if not source:
                self.notify("No accepted source to save.", severity="warning")
                return
            self.push_screen(SaveSource(source))

        def on_button_pressed(self, event: Button.Pressed) -> None:
            action = {"latest": self.action_follow, "copy": self.action_copy, "save": self.action_save,
                      "wrap": self.action_wrap, "theme": self.action_theme}.get(event.button.id or "")
            if action:
                action()

        def action_search(self) -> None:
            self.screen.add_class("searching")
            self.query_one("#search-row").add_class("visible")
            self.query_one("#search", Input).focus()

        def update_search_count(self) -> None:
            self.query_one("#search-count", Static).update(f"{self.search_index + 1}/{len(self.matches)}")

        def on_input_changed(self, event: Input.Changed) -> None:
            if event.input.id == "search":
                self.search_term = event.value
                self.search_index = -1
                self.render_detail()

        def on_input_submitted(self, event: Input.Submitted) -> None:
            if event.input.id == "search":
                self.action_search_next()

        def find_match(self, delta: int) -> None:
            if not self.matches or not self.screen.query("#body"):
                return
            self.hold_output()
            self.search_index = (self.search_index + delta) % len(self.matches)
            self.update_search_count()
            start, _ = self.matches[self.search_index]
            body = self.query_one("#body", Static)
            pane = self.query_one("#content-scroll", ContentScroll)
            before = self._raw[:start]
            if self.wrapped:
                content = Content.from_text(Text(before))
                row = sum(max(1, len(line.wrap(max(1, body.size.width)))) for line in content.split(allow_blank=True)) - 1
                column = 0
            else:
                row = before.count("\n")
                column = max(0, cell_len(before.rsplit("\n", 1)[-1]) - pane.size.width // 2)
            pane.scroll_to(x=column, y=row, animate=False)

        def action_search_next(self) -> None:
            self.find_match(1)

        def action_search_previous(self) -> None:
            self.find_match(-1 if self.search_index >= 0 else 0)

        def action_dismiss(self) -> None:
            self.screen.remove_class("searching")
            self.query_one("#search-row").remove_class("visible")
            self.screen.remove_class("history-open")
            self.query_one("#content-scroll").focus()

        def action_help(self) -> None:
            self.notify("1 Code · 2 Changes · 3 Activity · 4 Diagnostics\n"
                        "Activity: select a step, then Reply / Prompt / Reasoning / Tools. Tab changes focus.\n"
                        "g Generations · [ / ] history · f Latest (does not enable output tail)\n"
                        "Scroll holds reading, not history following. End follows Activity output; Code always opens at the top.\n"
                        "/ Find · Enter/Ctrl+n next · Ctrl+p/Shift+Enter previous · c Copy accepted source · e Save\n"
                        "w Wrap · t Theme · Esc Back · q quits only the monitor. Mouse selection uses terminal copy.",
                        title="VERA LIVE", timeout=15)

    return LiveApp


if __name__ == "__main__":
    try:
        main()
    except (KeyboardInterrupt, BrokenPipeError):
        pass
    except (OSError, RuntimeError, ValueError) as error:
        print(sanitize(str(error)), file=sys.stderr)
        sys.exit(1)
