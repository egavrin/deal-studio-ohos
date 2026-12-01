from __future__ import annotations

import argparse
import asyncio
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from typing import cast
from unittest.mock import patch

from rich.text import Text
from textual.selection import SELECT_ALL
from textual.widgets import Input, OptionList, Static, Tab, Tabs

from local_live import LiveStore, sanitize
from local_live_syntax import reply_text
from vera_syntax import syntax_color

SPEC = importlib.util.spec_from_file_location("live_render", Path(__file__).with_name("local-live-render.py"))
assert SPEC is not None and SPEC.loader is not None
RENDER = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = RENDER
SPEC.loader.exec_module(RENDER)
LiveApp = RENDER.make_app()


def record(event: str, identity: str, **fields: object) -> bytes:
    defaults: dict[str, object] = {}
    if event == "run_begin":
        defaults = {"title": "Travel planner 世界", "mode": "local", "source": "local", "time": "12:00:00"}
    elif event == "run_end":
        defaults = {"outcome": "accepted", "time": "12:00:01"}
    elif event == "begin":
        defaults = {"kind": "section", "source": "local", "model": "fixture", "turn": "first",
                    "time": "12:00:00", "prompt": "Prompt 世界", "seq": 0}
    elif event == "delta":
        defaults = {"channel": "content", "seq": 1}
    elif event == "end":
        defaults = {"finish": "stop", "seq": 2}
    return (json.dumps({"event": event, "id": identity, **defaults, **fields}, ensure_ascii=False) + "\n").encode()


def artifact(identity: str, code: str, run_id: str | None = None, complete: bool = True, **fields: object) -> bytes:
    context = {"run_id": run_id} if run_id else {}
    data = record("begin", identity, kind="assembled source", **context, **fields) + record("delta", identity, text=code)
    return data + record("end", identity) if complete else data


def accepted(identity: str = "A", source: str = 'function view() { return "世界"; }', mode: str = "local") -> bytes:
    provider = "cloud" if mode == "deepseek" else mode
    return (record("run_begin", identity, mode=mode, source=provider)
            + artifact(f"source-{identity}", source, identity, source=provider, mode=mode)
            + record("run_end", identity, elapsed_ms=1234))


def active(identity: str = "B", kind: str = "section", reply: str = "fragment") -> bytes:
    return (record("run_begin", identity) + record("begin", f"req-{identity}", kind=kind, run_id=identity)
            + record("delta", f"req-{identity}", text=reply))


def long_code() -> str:
    return '\n'.join(f'function row_{i}() {{\n\treturn "世界 é 𐐀 row {i} [bold] ' + '長い ' * 14 + '";\n}' for i in range(50))


class InterfaceTests(unittest.IsolatedAsyncioTestCase):
    def app(self, data: bytes = b"", theme: str = "dark"):
        store = LiveStore()
        store.feed(data)
        return LiveApp(argparse.Namespace(replay=None, hdc=None, all=False, theme=theme), store)

    def text(self, app, selector: str = "#body") -> str:
        value = app.query_one(selector, Static).content
        return value.plain if isinstance(value, Text) else str(value)

    async def settle(self, app, pilot) -> None:
        if app._syntax_task is not None:
            await asyncio.wait_for(asyncio.shield(app._syntax_task), 10)
        await pilot.pause()

    async def test_default_and_four_tabs_only(self) -> None:
        app = self.app(active(reply='{"code":"not final"}'))
        async with app.run_test(size=(120, 35)) as pilot:
            await pilot.pause()
            self.assertEqual(app.view, "code")
            tabs = app.query_one("#tabs", Tabs)
            self.assertEqual([tab.id for tab in tabs.query(Tab)], ["code", "changes", "activity", "diagnostics"])
            for key, view in (("2", "changes"), ("3", "activity"), ("4", "diagnostics"), ("1", "code")):
                await pilot.press(key)
                self.assertEqual(app.view, view)
            self.assertIn("No accepted source", self.text(app))
            self.assertIn("Stage: Write section", self.text(app))
            self.assertIn("Press 3", self.text(app))
            self.assertNotIn('{"code"', self.text(app))

    async def test_empty_lifecycle_and_connection_visible_tiny(self) -> None:
        app = self.app()
        async with app.run_test(size=(28, 12)) as pilot:
            await pilot.pause()
            self.assertIn("No generation recorded", self.text(app))
            app.store.set_connection("Disconnected · locating phone")
            app.tick()
            await pilot.pause()
            banner = app.query_one("#connection")
            self.assertTrue(banner.display)
            self.assertGreater(banner.size.height, 0)
            self.assertIn("Disconnected", self.text(app, "#connection"))
            self.assertIsNone(app.selected)

    async def test_sidebar_grouped_human_titles_not_ids(self) -> None:
        app = self.app(active("raw-secret-run-id", "plan")
                       + record("begin", "raw-request-id", run_id="raw-secret-run-id", kind="catalogue holes"))
        async with app.run_test(size=(120, 35)) as pilot:
            await pilot.pause()
            options = app.query_one("#generations", OptionList)
            self.assertEqual(options.option_count, 1)
            prompt = cast(Text, options.get_option_at_index(0).prompt).plain
            self.assertIn("Travel planner 世界", prompt)
            self.assertIn("WRITING", prompt)
            self.assertNotIn("raw-", prompt)
            self.assertEqual(self.text(app, "#history-title"), "GENERATIONS")

    async def test_accepted_only_previous_label_and_failed_state(self) -> None:
        source = 'function good() { return true; }'
        app = self.app(accepted(source=source) + active(reply="bad patch"))
        async with app.run_test(size=(120, 35)) as pilot:
            await pilot.pause()
            self.assertEqual(self.text(app), source)
            self.assertIn("Previous accepted result", self.text(app, "#notice"))
            self.assertIn("WRITING", self.text(app, "#notice"))
            app.store.feed(record("run_end", "B", outcome="failed", error="Run failed at compile"))
            app.tick()
            await pilot.pause()
            self.assertEqual(self.text(app), source)
            self.assertIn("ERROR", self.text(app, "#notice"))
            await pilot.press("4")
            self.assertIn("Run failed at compile", self.text(app))
            self.assertIn("Run error:", self.text(app))
            self.assertEqual(app.generation().code, "")

    async def test_partial_artifact_never_shown_as_code(self) -> None:
        app = self.app(record("run_begin", "A") + artifact("src", "partial", "A", complete=False))
        async with app.run_test() as pilot:
            await pilot.pause()
            self.assertNotEqual(self.text(app), "partial")
            app.store.feed(record("end", "src"))
            app.tick()
            await pilot.pause()
            self.assertIn("No accepted source", self.text(app))
            app.store.feed(record("run_end", "A"))
            app.tick()
            await pilot.pause()
            self.assertEqual(self.text(app), "partial")

    async def test_diff_new_file_and_real_previous_accepted(self) -> None:
        app = self.app(accepted(source="old\nline"))
        async with app.run_test() as pilot:
            await pilot.press("2")
            self.assertIn("/dev/null (new file)", self.text(app))
            self.assertIn("+old\n+line", self.text(app))
            app.store.feed(accepted("B", "new\nline"))
            app.tick()
            await pilot.pause()
            self.assertIn("--- previous accepted.vera", self.text(app))
            self.assertIn("-old\n+new", self.text(app))
            app.store.feed(active("C"))
            app.tick()
            await pilot.pause()
            self.assertIn("no diff to show", self.text(app))
            self.assertNotIn("@@", self.text(app))

    async def test_active_mode_round_trip_without_new_data_exports_matching_source(self) -> None:
        app = self.app(accepted("local", "local accepted") + accepted("server", "server accepted", mode="server")
                       + accepted("cloud", "cloud accepted", mode="deepseek"))
        app.store.set_active_mode("local")
        async with app.run_test(size=(130, 40)) as pilot:
            await pilot.pause()
            self.assertEqual(app.selected, "run:local")
            count = len(app.store.requests)
            with tempfile.TemporaryDirectory() as directory:
                for index, mode in enumerate(("server", "local", "deepseek", "local")):
                    app.store.set_active_mode(mode)
                    app.tick()
                    await pilot.pause()
                    provider = "cloud" if mode == "deepseek" else mode
                    expected = f"{provider} accepted"
                    self.assertEqual(self.text(app), expected)
                    self.assertIn(f"Selected: {provider}/{mode}", self.text(app, "#connection"))
                    self.assertIn(f"{provider} / {mode}", self.text(app, "#generation-title"))
                    self.assertEqual(app.source_to_export(), expected)
                    with patch.object(app, "copy_to_clipboard") as copy:
                        await pilot.press("c")
                        copy.assert_called_once_with(expected)
                    await pilot.press("e")
                    await pilot.pause()
                    path = Path(directory) / f"{index}.vera"
                    app.screen.query_one(Input).value = str(path)
                    await pilot.click("#save-confirm")
                    self.assertEqual(path.read_text(), expected)
            self.assertEqual(len(app.store.requests), count)

    async def test_active_mode_without_candidate_clears_selection_and_exports(self) -> None:
        from textual.widgets import Button

        app = self.app(accepted("server", "server only", mode="server"))
        app.store.set_active_mode("server")
        async with app.run_test(size=(130, 40)) as pilot:
            await pilot.pause()
            app.hold_output()
            app.store.set_active_mode("local")
            app.tick()
            await pilot.pause()
            self.assertIsNone(app.selected)
            self.assertIn("matching active mode: local", self.text(app))
            self.assertIn("Selected: none", self.text(app, "#connection"))
            self.assertEqual(app.source_to_export(), "")
            self.assertTrue(app.query_one("#copy", Button).disabled)
            self.assertTrue(app.query_one("#save", Button).disabled)
            with patch.object(app, "copy_to_clipboard") as copy:
                await pilot.press("c", "e", "f")
                copy.assert_not_called()
            self.assertIsNone(app.selected)
            self.assertTrue(app.screen.query("#body"))
            app.store.feed(active("local"))
            app.tick()
            await pilot.pause()
            self.assertEqual(app.selected, "run:local")
            self.assertEqual(app.source_to_export(), "")
            self.assertNotIn("server only", self.text(app))

    async def test_mode_change_while_reading_and_history_labels_are_explicit(self) -> None:
        app = self.app(accepted("local", long_code()) + accepted("server", "server result", mode="server"))
        app.store.set_active_mode("local")
        async with app.run_test(size=(120, 35)) as pilot:
            await self.settle(app, pilot)
            await pilot.press("pagedown")
            self.assertTrue(app.reading)
            app.store.set_active_mode("server")
            app.tick()
            await pilot.pause()
            self.assertEqual(app.selected, "run:server")
            self.assertEqual(app.query_one("#content-scroll").scroll_y, 0)
            self.assertIn("Selected: server/server", self.text(app, "#connection"))
            app.select_option("run:local")
            self.assertFalse(app.following)
            self.assertIn("Selected: local/local", self.text(app, "#connection"))
            self.assertIn("Active: server", self.text(app, "#connection"))
            await pilot.press("f")
            self.assertEqual(app.selected, "run:server")
            app.store.set_active_mode("local")
            app.tick()
            self.assertEqual(app.selected, "run:local")
            await pilot.press("f")
            self.assertEqual(app.selected, "run:local")
            self.assertNotIn("New result", self.text(app, "#notice"))

    async def test_unknown_baseline_disables_diff_but_loaded_previous_allows_it(self) -> None:
        app = self.app(accepted(source="old source"))
        app.store.set_history_complete(False)
        async with app.run_test(size=(120, 35)) as pilot:
            await pilot.press("2")
            self.assertIn("Previous accepted result not loaded; diff unavailable", self.text(app))
            self.assertIn("--all", self.text(app))
            self.assertNotIn("/dev/null", self.text(app))
            self.assertNotIn("@@", self.text(app))
            app.store.feed(accepted("B", "new source"))
            app.tick()
            await pilot.pause()
            self.assertIn("-old source\n+new source", self.text(app))

    async def test_activity_follows_newest_step_and_latest_resumes_manual_hold(self) -> None:
        app = self.app(active(kind="plan", reply="Finished plan") + record("end", "req-B"))
        async with app.run_test(size=(130, 40)) as pilot:
            await pilot.press("3")
            self.assertEqual(app.request().kind, "plan")
            app.store.feed(record("begin", "write", run_id="B", kind="section")
                           + record("delta", "write", text="Writing section"))
            app.tick()
            await pilot.pause()
            self.assertEqual(app.request().request_id, "write")
            self.assertEqual(self.text(app), "Writing section")
            app.select_option(str(app.generation().requests[0].sequence), activity=True)
            self.assertEqual(self.text(app), "Finished plan")
            app.store.feed(record("begin", "fill", run_id="B", kind="catalogue holes"))
            app.tick()
            await pilot.pause()
            self.assertEqual(app.request().request_id, "req-B")
            await pilot.press("f")
            self.assertEqual(app.request().request_id, "fill")
            self.assertTrue(app.following)
            self.assertFalse(app.reading)

    async def test_activity_scroll_holds_step_until_latest(self) -> None:
        app = self.app(active(kind="plan", reply="\n".join(str(i) for i in range(90))))
        async with app.run_test(size=(120, 40)) as pilot:
            await pilot.press("3", "pageup")
            self.assertTrue(app.reading)
            position = app.query_one("#content-scroll").scroll_y
            app.store.feed(record("end", "req-B") + record("begin", "write", run_id="B", kind="section"))
            app.tick()
            await pilot.pause()
            self.assertEqual(app.request().request_id, "req-B")
            self.assertEqual(app.query_one("#content-scroll").scroll_y, position)
            await pilot.press("f")
            self.assertEqual(app.request().request_id, "write")
            self.assertFalse(app.tail_output)

    async def test_identical_source_has_explicit_no_changes(self) -> None:
        app = self.app(accepted() + accepted("B"))
        async with app.run_test() as pilot:
            await pilot.press("2")
            self.assertIn("No changes", self.text(app))

    async def test_code_opens_top_never_tails(self) -> None:
        app = self.app(accepted(source=long_code()))
        async with app.run_test(size=(110, 30)) as pilot:
            await self.settle(app, pilot)
            pane = app.query_one("#content-scroll")
            self.assertGreater(pane.max_scroll_y, 50)
            self.assertEqual(pane.scroll_y, 0)
            app.tick()
            await pilot.pause()
            self.assertEqual(pane.scroll_y, 0)
            await pilot.press("end")
            await pilot.pause()
            self.assertGreater(pane.scroll_y, 0)
            self.assertTrue(app.following)
            self.assertFalse(app.tail_output)

    async def test_code_update_preserves_scroll_search_and_selection(self) -> None:
        app = self.app(accepted(source=long_code()) + active())
        async with app.run_test(size=(110, 30)) as pilot:
            await self.settle(app, pilot)
            pane = app.query_one("#content-scroll")
            await pilot.press("pagedown")
            await pilot.pause()
            self.assertTrue(app.following)
            position = pane.scroll_y
            self.assertGreater(position, 0)
            app.search_term = "return"
            app.render_detail()
            body = app.query_one("#body", Static)
            app.screen.selections = {body: SELECT_ALL}
            app.store.feed(artifact("new-source", long_code() + "\nreturn true;", "B") + record("run_end", "B"))
            app.tick()
            await self.settle(app, pilot)
            self.assertEqual(pane.scroll_y, position)
            self.assertEqual(app.search_term, "return")
            self.assertTrue(self.text(app).endswith("return true;"))
            self.assertEqual(app.screen.selections, {body: SELECT_ALL})

    async def test_scrolling_holds_navigation_without_disabling_follow(self) -> None:
        app = self.app(accepted(source=long_code()))
        async with app.run_test(size=(110, 30)) as pilot:
            await self.settle(app, pilot)
            await pilot.press("pagedown")
            old = app.selected
            app.store.feed(accepted("B", "new accepted"))
            app.tick()
            await pilot.pause()
            self.assertTrue(app.following)
            self.assertFalse(app.tail_output)
            self.assertEqual(app.selected, old)
            self.assertIn("New result", self.text(app, "#notice"))
            await pilot.press("f")
            await pilot.pause()
            self.assertEqual(app.selected, "run:B")
            self.assertEqual(self.text(app), "new accepted")
            self.assertEqual(app.query_one("#content-scroll").scroll_y, 0)
            self.assertFalse(app.tail_output)

    async def test_explicit_history_sticky_badge_and_latest(self) -> None:
        app = self.app(accepted() + accepted("B"))
        async with app.run_test(size=(80, 28)) as pilot:
            await pilot.press("[")
            self.assertFalse(app.following)
            self.assertEqual(app.selected, "run:A")
            app.store.feed(accepted("C", "latest"))
            app.tick()
            await pilot.pause()
            self.assertEqual(app.selected, "run:A")
            self.assertIn("2 newer", self.text(app, "#notice"))
            await pilot.press("g")
            self.assertTrue(app.screen.has_class("history-open"))
            await pilot.press("escape", "f")
            self.assertEqual(app.selected, "run:C")
            self.assertTrue(app.following)
            self.assertNotIn("New result", self.text(app, "#notice"))

    async def test_history_selection_homes_code(self) -> None:
        app = self.app(accepted(source=long_code()) + accepted("B", long_code()))
        async with app.run_test(size=(110, 30)) as pilot:
            await self.settle(app, pilot)
            await pilot.press("pagedown", "[")
            await pilot.pause()
            self.assertEqual(app.query_one("#content-scroll").scroll_y, 0)
            self.assertEqual(app.selected, "run:A")

    async def test_activity_nested_channels_and_step_titles(self) -> None:
        app = self.app(active(kind="plan", reply="A plan")
                       + record("delta", "req-B", channel="reasoning", seq=2, text="Reason 世界")
                       + record("delta", "req-B", channel="tool", seq=3, text="Tool call")
                       + record("begin", "fill", run_id="B", kind="catalogue holes")
                       + record("begin", "write", run_id="B", kind="section"))
        async with app.run_test(size=(130, 40)) as pilot:
            await pilot.press("3")
            app.select_option(str(app.generation().requests[0].sequence), activity=True)
            self.assertEqual(self.text(app), "A plan")
            options = app.query_one("#timeline", OptionList)
            labels = [cast(Text, options.get_option_at_index(i).prompt).plain for i in range(3)]
            self.assertIn("Plan", labels[0])
            self.assertIn("Fill blocks", labels[1])
            self.assertIn("Write section", labels[2])
            for channel, expected in (("prompt", "Prompt 世界"), ("reasoning", "Reason 世界"), ("tools", "Tool call")):
                app.query_one("#activity-tabs", Tabs).active = channel
                await pilot.pause()
                self.assertEqual(app.view, "activity")
                self.assertEqual(self.text(app), expected)
            self.assertEqual([tab.id for tab in app.query_one("#activity-tabs").query(Tab)],
                             ["reply", "prompt", "reasoning", "tools", "request-details"])

    async def test_step_selection_stable_when_concurrent_request_arrives(self) -> None:
        app = self.app(active())
        async with app.run_test(size=(120, 35)) as pilot:
            await pilot.press("3")
            selected = app.selected_request
            app.select_option(str(selected), activity=True)
            app.query_one("#timeline").focus()
            app.store.feed(record("begin", "second", run_id="B", kind="plan"))
            app.tick()
            await pilot.pause()
            self.assertEqual(app.selected_request, selected)
            self.assertEqual(self.text(app), "fragment")
            self.assertTrue(app.query_one("#timeline").has_focus)
            await pilot.press("down", "enter")
            self.assertEqual(app.request().request_id, "second")
            self.assertIn("Waiting for output", self.text(app))

    async def test_activity_tails_independently_of_code(self) -> None:
        app = self.app(accepted(source=long_code()) + active(reply="\n".join(str(i) for i in range(70))))
        async with app.run_test(size=(120, 40)) as pilot:
            await pilot.press("3")
            await pilot.pause()
            pane = app.query_one("#content-scroll")
            self.assertEqual(pane.scroll_y, pane.max_scroll_y)
            await pilot.press("pageup")
            self.assertFalse(app.tail_output)
            self.assertTrue(app.following)
            position = pane.scroll_y
            app.store.feed(record("delta", "req-B", seq=2, text="\nextra"))
            app.tick()
            await pilot.pause()
            self.assertEqual(pane.scroll_y, position)
            await pilot.press("end")
            await pilot.pause()
            self.assertTrue(app.tail_output)
            self.assertEqual(pane.scroll_y, pane.max_scroll_y)
            await pilot.press("1")
            await pilot.pause()
            self.assertEqual(pane.scroll_y, 0)

    async def test_provider_metrics_and_source_event_are_explicit(self) -> None:
        app = self.app(record("run_begin", "A", source="cloud", mode="deepseek")
                       + record("begin", "plan", run_id="A", kind="plan", source="cloud")
                       + record("end", "plan", input_tokens=100, cached_tokens=12, output_tokens=20, elapsed_ms=1200)
                       + artifact("src", "source", "A") + record("run_end", "A"))
        async with app.run_test(size=(130, 40)) as pilot:
            await pilot.press("3")
            app.select_option(str(app.generation().requests[0].sequence), activity=True)
            metrics = self.text(app, "#request-metrics")
            self.assertIn("Provider request time 1.20 s", metrics)
            self.assertIn("Input 100", metrics)
            self.assertIn("not latency", metrics)
            app.select_option(str(app.generation().requests[-1].sequence), activity=True)
            self.assertIn("not a model request", self.text(app, "#request-metrics"))
            self.assertNotIn("Input", self.text(app, "#request-metrics"))

    async def test_activity_metrics_and_body_accessible_tiny(self) -> None:
        app = self.app(active() + record("end", "req-B", input_tokens=10, output_tokens=5, elapsed_ms=1200))
        async with app.run_test(size=(24, 12)) as pilot:
            await pilot.press("3")
            app.query_one("#activity-tabs", Tabs).active = "request-details"
            await pilot.pause()
            self.assertIn("Native prefill", self.text(app))
            self.assertIn("Output 5", self.text(app))
            self.assertGreater(app.query_one("#content-scroll").content_size.height, 0)
            self.assertGreater(app.query_one("#connection").size.height, 0)
            self.assertLessEqual(app.query_one("#content-scroll").region.bottom, 12)
            await pilot.press("/")
            await pilot.pause()
            self.assertGreater(app.query_one("#content-scroll").content_size.height, 0)
            await pilot.press("escape")
            self.assertTrue(app.query_one("#activity-controls").display)

    async def test_evicted_history_does_not_loop_with_sidebar_focus(self) -> None:
        app = self.app(accepted())
        app.store.max_runs = 2
        app.store.max_requests = 2
        async with app.run_test(size=(120, 35)) as pilot:
            await pilot.press("g")
            for identity in ("B", "C", "D"):
                app.store.feed(accepted(identity))
                app.tick()
                await pilot.pause()
                self.assertEqual(app.selected, f"run:{identity}")
                self.assertTrue(app.following)
                self.assertEqual(app.query_one("#generations", OptionList).option_count, 2)

    async def test_run_summary_only_uses_recorded_accepted_elapsed(self) -> None:
        app = self.app(active() + record("run_end", "B", outcome="failed", elapsed_ms=9999))
        async with app.run_test() as pilot:
            await pilot.pause()
            self.assertNotIn("accepted in", self.text(app, "#generation-title"))
            app.store.feed(accepted("C"))
            app.tick()
            await pilot.pause()
            self.assertIn("accepted in 1.23 s (recorded)", self.text(app, "#generation-title"))

    async def test_search_next_previous_count_and_no_gutter(self) -> None:
        app = self.app(accepted(source=long_code()))
        async with app.run_test(size=(110, 30)) as pilot:
            await self.settle(app, pilot)
            await pilot.press("/")
            app.query_one("#search", Input).value = "return"
            await pilot.pause()
            self.assertEqual(self.text(app, "#search-count"), "0/50")
            await pilot.press("enter", "ctrl+n", "ctrl+n")
            self.assertEqual(self.text(app, "#search-count"), "3/50")
            await pilot.press("ctrl+p")
            self.assertEqual(self.text(app, "#search-count"), "2/50")
            await pilot.press("shift+enter")
            self.assertEqual(self.text(app, "#search-count"), "1/50")
            self.assertTrue(app.following)
            self.assertFalse(app.tail_output)
            self.assertEqual(len(app.query("#line-numbers")), 0)
            self.assertEqual(self.text(app), sanitize(long_code()).expandtabs(4))

    async def test_unicode_resize_wrap_horizontal_scroll(self) -> None:
        source = 'function view() { return "' + '世界 é 𐐀 ' * 70 + '"; }'
        app = self.app(accepted(source=source))
        async with app.run_test(size=(130, 35)) as pilot:
            await pilot.pause()
            await pilot.press("w")
            await pilot.pause()
            pane = app.query_one("#content-scroll")
            self.assertGreater(pane.max_scroll_x, 100)
            self.assertLessEqual(app.query_one("#body").size.height, 2)
            await pilot.press("right")
            await pilot.pause()
            self.assertGreater(pane.scroll_x, 0)
            for width, height in ((80, 28), (40, 20), (24, 12), (130, 35)):
                await pilot.resize_terminal(width, height)
                await pilot.pause()
                self.assertEqual(self.text(app), source)
                self.assertLessEqual(pane.region.right, width)
                self.assertTrue(app.query_one("#connection").display)
            await pilot.press("w")
            await pilot.pause()
            self.assertEqual(pane.max_scroll_x, 0)
            self.assertGreater(app.query_one("#body").size.height, 1)

    async def test_theme_selection_scroll_search_preserved(self) -> None:
        app = self.app(accepted(source=long_code()))
        async with app.run_test(size=(110, 30)) as pilot:
            await self.settle(app, pilot)
            await pilot.press("pagedown")
            app.search_term = "return"
            app.render_detail()
            body = app.query_one("#body", Static)
            app.screen.selections = {body: SELECT_ALL}
            original = self.text(app)
            position = app.query_one("#content-scroll").scroll_y
            for dark in (False, True):
                await pilot.press("t")
                await self.settle(app, pilot)
                self.assertEqual(app.dark_mode, dark)
                self.assertEqual(app.theme, "github-dark" if dark else "github-light")
                self.assertEqual(self.text(app), original)
                self.assertEqual(app.query_one("#content-scroll").scroll_y, position)
                self.assertEqual(app.screen.get_selected_text(), original.rstrip("\n"))
                spans = cast(Text, body.content).spans
                self.assertIn(syntax_color("keyword", dark=dark), [str(s.style) for s in spans])
                self.assertEqual(str(spans[-1].style), app.search_style)

    async def test_copy_exports_source_only_and_unicode_selection(self) -> None:
        source = 'function view() {\n\treturn "世界 é 𐐀";\n}'
        app = self.app(accepted(source=source))
        async with app.run_test(size=(120, 35)) as pilot:
            await pilot.pause()
            await pilot.press("2")
            with patch.object(app, "copy_to_clipboard") as copy:
                await pilot.press("c")
                copy.assert_called_once_with(source)
            await pilot.press("1")
            body = app.query_one("#body", Static)
            app.screen.selections = {body: SELECT_ALL}
            self.assertEqual(app.screen.get_selected_text(), source.expandtabs(4))

    async def test_save_modal_confirmation_no_overwrite_cancel(self) -> None:
        source = 'function view() { return "世界"; }'
        app = self.app(accepted(source=source))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "result.vera"
            async with app.run_test(size=(120, 35)) as pilot:
                await pilot.press("e")
                await pilot.pause()
                self.assertEqual(app.screen.query_one("#save-path", Input).value, "vera-source.vera")
                app.screen.query_one(Input).value = str(path)
                self.assertFalse(path.exists())
                await pilot.click("#save-confirm")
                self.assertEqual(path.read_text(), source)
                await pilot.press("e")
                await pilot.pause()
                app.screen.query_one(Input).value = str(path)
                await pilot.press("enter")
                self.assertIn("Not saved:", str(app.screen.query_one("#save-error", Static).content))
                self.assertEqual(path.read_text(), source)
                await pilot.press("escape")
                self.assertEqual(app.screen.query_one("#body", Static).content.plain, source)
                self.assertEqual(app.generation().status, "done")

    async def test_toolbar_and_save_io_error_not_model_failure(self) -> None:
        app = self.app(accepted())
        async with app.run_test(size=(130, 40)) as pilot:
            await pilot.click("#wrap")
            self.assertFalse(app.wrapped)
            await pilot.click("#theme")
            self.assertFalse(app.dark_mode)
            await pilot.click("#save")
            await pilot.pause()
            app.screen.query_one(Input).value = "/missing-parent-vera-test/output.vera"
            await pilot.click("#save-confirm")
            self.assertIn("Not saved:", str(app.screen.query_one("#save-error", Static).content))
            await pilot.click("#save-cancel")
            self.assertEqual(app.generation().status, "done")
            self.assertNotIn("Run error:", app.diagnostics(app.generation()))

    async def test_legacy_fallback_and_standalone_artifact_default(self) -> None:
        data = (b"======== request 1 \xc2\xb7 plan \xc2\xb7 first \xc2\xb7 10:00:00\n--- reply:\nA plan\n--- end: stop\n"
                + artifact("source", "function final() { return 1; }"))
        app = self.app(data)
        async with app.run_test() as pilot:
            await pilot.pause()
            self.assertEqual(len(app.items), 2)
            self.assertEqual(app.view, "code")
            self.assertEqual(self.text(app), "function final() { return 1; }")
            await pilot.press("[")
            self.assertIn("No accepted source", self.text(app))
            await pilot.press("3")
            self.assertIn("A plan", self.text(app))

    async def test_source_disconnection_retains_loaded_content_and_history(self) -> None:
        app = self.app(accepted() + accepted("B"))
        async with app.run_test(size=(28, 12)) as pilot:
            await pilot.press("[")
            original = self.text(app)
            app.store.set_connection("Disconnected · retrying phone")
            app.tick()
            await pilot.pause()
            self.assertEqual(self.text(app), original)
            self.assertEqual(app.selected, "run:A")
            self.assertIn("Disconnected", self.text(app, "#connection"))
            self.assertNotIn("Disconnected", app.diagnostics(app.generation()))
            self.assertGreater(app.query_one("#connection").size.height, 0)

    async def test_stale_worker_rejected_after_theme_and_selection(self) -> None:
        source = 'function view() { return 1; }\n' + ' ' * 9000
        app = self.app(accepted(source=source))
        jobs: asyncio.Queue[asyncio.Future[None]] = asyncio.Queue()

        async def delayed(function, clean, kind, dark):
            release = asyncio.get_running_loop().create_future()
            jobs.put_nowait(release)
            await release
            return function(clean, kind, dark)

        with patch.object(RENDER.asyncio, "to_thread", side_effect=delayed):
            async with app.run_test(size=(120, 35)) as pilot:
                release = await asyncio.wait_for(jobs.get(), 5)
                await pilot.press("t")
                release.set_result(None)
                release = await asyncio.wait_for(jobs.get(), 5)
                self.assertFalse(cast(Text, app.query_one("#body", Static).content).spans)
                release.set_result(None)
                await asyncio.wait_for(app._syntax_task, 5)
                self.assertEqual(cast(Text, app.query_one("#body", Static).content).spans,
                                 reply_text(source, "program", False).spans)
                app.store.feed(accepted("B", "short new source"))
                app.tick()
                await pilot.pause()
                self.assertEqual(self.text(app), "short new source")

    async def test_worker_generation_token_rejects_replaced_code_and_tab(self) -> None:
        source = 'function old() { return 1; }\n' + ' ' * 9000
        app = self.app(accepted(source=source))
        jobs: asyncio.Queue[asyncio.Future[None]] = asyncio.Queue()

        async def delayed(function, clean, kind, dark):
            release = asyncio.get_running_loop().create_future()
            jobs.put_nowait(release)
            await release
            return function(clean, kind, dark)

        with patch.object(RENDER.asyncio, "to_thread", side_effect=delayed):
            async with app.run_test(size=(120, 35)) as pilot:
                release = await asyncio.wait_for(jobs.get(), 5)
                replacement = 'function replacement() { return false; }\n' + ' ' * 9000
                app.store.runs[0].code = replacement
                app.store.revision += 1
                app.tick()
                self.assertEqual(self.text(app), replacement)
                release.set_result(None)
                release = await asyncio.wait_for(jobs.get(), 5)
                self.assertFalse(cast(Text, app.query_one("#body", Static).content).spans)
                await pilot.press("4")
                release.set_result(None)
                await asyncio.wait_for(app._syntax_task, 5)
                self.assertNotEqual(self.text(app), replacement)
                self.assertFalse(cast(Text, app.query_one("#body", Static).content).spans)

    async def test_continuous_reply_worker_coalesces_multiline_prefix(self) -> None:
        source = 'function view() { return "hello\nworld"; }\n' + ' ' * 9000 + 'return'
        app = self.app(active(kind="program rewrite", reply=source))
        jobs: asyncio.Queue[asyncio.Future[None]] = asyncio.Queue()
        calls: list[str] = []

        async def delayed(function, clean, kind, dark):
            calls.append(clean)
            release = asyncio.get_running_loop().create_future()
            jobs.put_nowait(release)
            await release
            return function(clean, kind, dark)

        with patch.object(RENDER.asyncio, "to_thread", side_effect=delayed):
            async with app.run_test(size=(120, 35)) as pilot:
                await pilot.press("3")
                release = await asyncio.wait_for(jobs.get(), 5)
                worker = app._syntax_task
                for seq, suffix in enumerate(("Value", ";", "\nreturn false;"), 2):
                    app.store.feed(record("delta", "req-B", seq=seq, text=suffix))
                    app.tick()
                self.assertEqual(len(calls), 1)
                self.assertIs(app._syntax_task, worker)
                release.set_result(None)
                release = await asyncio.wait_for(jobs.get(), 5)
                text = cast(Text, app.query_one("#body", Static).content)
                self.assertTrue(text.spans)
                self.assertTrue(text.plain.endswith("\nreturn false;"))
                await pilot.press("4")
                release.set_result(None)
                await asyncio.wait_for(worker, 5)
                self.assertFalse(cast(Text, app.query_one("#body", Static).content).spans)
                self.assertEqual(app.view, "diagnostics")

    async def test_replay_stream_and_cli_plain_contract(self) -> None:
        queue: asyncio.Queue[bytes | None] = asyncio.Queue()
        queue.put_nowait(active())

        async def replay(path):
            while (chunk := await queue.get()) is not None:
                yield chunk

        app = self.app()
        app.args.replay = Path("fixture.jsonl")
        with patch.object(RENDER, "replay_chunks", side_effect=replay):
            async with app.run_test(size=(120, 35)) as pilot:
                await pilot.pause()
                app.tick()
                await pilot.press("3")
                self.assertEqual(self.text(app), "fragment")
                queue.put_nowait(artifact("src", "accepted source", "B") + record("run_end", "B"))
                queue.put_nowait(None)
                await asyncio.wait_for(app._source_task, 5)
                app.tick()
                await pilot.press("1")
                self.assertEqual(self.text(app), "accepted source")
                self.assertIn("Replay complete", self.text(app, "#connection"))
        with patch.object(sys, "argv", ["monitor", "--plain", "--all", "--theme", "light"]):
            args = RENDER.arguments()
            self.assertTrue(args.plain and args.all)
            self.assertEqual(args.theme, "light")


if __name__ == "__main__":
    unittest.main()
