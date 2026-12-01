from __future__ import annotations

from dataclasses import dataclass, field

from local_live import LiveStore, Request, Run, display_text


@dataclass
class Generation:
    identity: str
    sequence: int
    title: str
    source: str
    mode: str
    status: str
    started_at: str
    elapsed_ms: float | None = None
    error: str = ""
    requests: list[Request] = field(default_factory=list)
    code: str = ""
    previous_code: str | None = None
    baseline_known: bool = True


def _run_generation(run: Run, requests: list[Request]) -> Generation:
    status = {"accepted": "done", "failed": "error", "cancelled": "cancelled"}.get(run.outcome)
    if status is None:
        status = "interrupted" if run.interrupted else "writing" if run.has_output else "waiting"
    return Generation(
        identity=f"run:{run.run_id}", sequence=run.sequence, title=run.title,
        source=run.source, mode=run.mode, status=status, started_at=run.time_label,
        elapsed_ms=run.elapsed_ms, error=run.error, requests=requests,
        code=run.code if run.outcome == "accepted" else "",
    )


def generations(store: LiveStore) -> list[Generation]:
    grouped: dict[str, list[Request]] = {run.run_id: [] for run in store.runs}
    result: list[Generation] = []
    for request in store.requests:
        if request.run_id in grouped:
            grouped[request.run_id].append(request)
            continue
        sequence = request.history_sequence or request.sequence
        artifact = request.kind == "assembled source" and not request.run_id
        status = request.status
        if status not in ("waiting", "writing", "done", "error", "cancelled", "interrupted"):
            status = "unknown"
        code = ""
        if artifact and status == "done" and "reply" not in request._truncated:
            code = display_text(request.reply)
        prefix = "Assembled source" if artifact else "Unmatched run" if request.run_id else "Legacy request"
        result.append(Generation(
            identity=f"{'artifact' if artifact else 'request'}:{sequence}", sequence=sequence,
            title=f"{prefix} · {display_text(request.kind)}", source=request.source,
            mode=request.mode or ("deepseek" if request.source == "cloud" else request.source),
            status=status, started_at=display_text(request.time_label), elapsed_ms=request.elapsed_ms,
            error=display_text(request.problem), requests=[request], code=code,
        ))
    result.extend(_run_generation(run, grouped[run.run_id]) for run in store.runs)
    result.sort(key=lambda generation: generation.sequence)
    previous: dict[str, str] = {}
    missing: set[str] = set()
    for generation in result:
        generation.previous_code = previous.get(generation.source)
        generation.baseline_known = generation.previous_code is not None or (
            store.history_complete and generation.source not in missing
        )
        if generation.status == "done":
            if generation.code:
                previous[generation.source] = generation.code
                missing.discard(generation.source)
            elif generation.identity.startswith(("run:", "artifact:")):
                previous.pop(generation.source, None)
                missing.add(generation.source)
    return result
