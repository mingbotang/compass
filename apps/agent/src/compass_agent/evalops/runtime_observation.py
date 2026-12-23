"""Trial-local observations from the Runtime, independent of case expectations."""

from __future__ import annotations

import json
import re
from typing import Any

from compass_agent.runtime.service import RunService
from compass_agent.runtime.task_state import TaskState
from compass_agent.schemas import RunProgressEvent
from compass_agent.tools.builtin.database_query import parse_read_sql
from compass_agent.tools.builtin.database_query.slim import is_metadata
from compass_agent.tools.builtin.todo_write.plan import ExecutionPlan, TodoDefinition


def _plan_snapshot(plan: ExecutionPlan[TodoDefinition]) -> dict[str, Any]:
    return {
        "version": plan.version,
        "count": len(plan.items),
        "verified_count": len(plan.verified),
        "items": [{"id": key, "status": plan.status[key]} for key in plan.items],
    }


class TrialRunService(RunService):
    """A scripted reply starts a fresh Run. Pair snapshots on the same final Run."""

    def __init__(self, *args, state_probes: list[str], **kwargs):
        super().__init__(*args, **kwargs)
        self.observe_plan = "todo_plan" in state_probes
        self.observed_state: dict[str, Any] = {}

    async def execute_turn(self, state: TaskState, *args, **kwargs):
        if not self.observe_plan or state.tools is None:
            return await super().execute_turn(state, *args, **kwargs)
        plan = state.tools.todo_plan
        before = _plan_snapshot(plan)
        try:
            return await super().execute_turn(state, *args, **kwargs)
        finally:
            self.observed_state = {
                "before": {"todo_plan": before},
                "after": {"todo_plan": _plan_snapshot(plan)},
            }


def _safe_arguments(tool: str, raw: str | None) -> dict[str, Any]:
    """Only persist bounded enum fields, never raw SQL, task text or connection IDs."""
    if not raw:
        return {}
    try:
        args = json.loads(raw)
    except (ValueError, RecursionError):
        return {}
    if not isinstance(args, dict):
        return {}
    op = args.get("op")
    if tool == "database_query" and op in (
        "query",
        "list_tables",
        "describe_table",
        "list_connections",
    ):
        return {"op": op}
    if tool == "todo_write":
        if op in ("replace", "select", "complete", "skip"):
            return {"op": op}
        todos = args.get("todos")
        if (
            isinstance(todos, list)
            and 1 <= len(todos) <= 6
            and all(
                isinstance(row, dict)
                and row.get("status") in ("pending", "in_progress", "done", "skipped")
                for row in todos
            )
        ):
            # The slim tool applies the full list as a single replacement. Use the
            # same operation as RunToolBindings.action_event for both protocols.
            return {"op": "replace", "todos": [{"status": row["status"]} for row in todos]}
    return {}


type CallKey = tuple[int, str, str]

# Only expose bounded intersections with the already visible answer/materials. Neither
# the raw query, its arguments, nor unmentioned database cells belong in EvalOps.
_PRIVATE = re.compile(
    r"password|passwd|credential|token|secret|authorization|cookie|api[_-]?key|private[_-]?key"
    r"|email|phone|address|account|contact|identity|passport|user_?id|full_?name"
    r"|身份证|邮箱|手机|电话|密码|姓名|住址|账号",
    re.I,
)
_SCALAR = re.compile(r"(?:[+-]?\d{1,9}(?:\.\d{1,8})?|[\w.:-]{2,40})")
_DECIMAL = re.compile(r"([+-]?)(0|[1-9][0-9]{0,8})(?:\.([0-9]{1,8}))?")
_MAX_MATCHES = 24
_RECEIPT_BYTE_BUDGET = 12 * 1024


def _query_kind(raw: str | None) -> str:
    """Use the tool's read-only parser. Do not retain table names, literals or SQL."""
    try:
        args = json.loads(raw or "{}")
        if isinstance(args, dict):
            if args.get("op") in ("list_tables", "describe_table", "list_connections"):
                return "metadata"
            if isinstance(args.get("sql"), str):
                _, relations = parse_read_sql(args["sql"])
                if is_metadata(relations):
                    return "metadata"
                return "relation" if relations else "expression"
    except (ValueError, RecursionError):
        pass
    return "unknown"


def _numeric_pattern(number: re.Match[str]) -> str:
    """Match only equivalent decimal spellings, with no rounding or unit conversion."""
    sign, whole, fraction = number.groups("")
    if len(whole) > 3:
        whole = f"(?:{whole}|{int(whole):,})"
    fraction = fraction.rstrip("0")
    tail = rf"\.{fraction}0{{0,{8 - len(fraction)}}}" if fraction else r"(?:\.0{1,8})?"
    return re.escape(sign) + whole + tail


def _overlap(value: object, visible: str, *, cell: bool = False) -> str | None:
    if not isinstance(value, str | int | float):
        return None
    text = str(value).lower() if isinstance(value, bool) else str(value)
    if (
        not _SCALAR.fullmatch(text)
        or _PRIVATE.search(text)
        or re.search(r"\d{10}|[\da-f]{20}|^[\da-f]{8}(?:-[\da-f]{4}){3}-", text, re.I)
    ):
        return None
    # Return the actual visible spelling. Never join words or punctuation to get a number.
    if cell and (number := _DECIMAL.fullmatch(text)):
        token = _numeric_pattern(number)
    elif text in visible:
        token = re.escape(text)
    else:
        return None
    pattern = r"(?<![\w.+\-−])(?<!\d,)" + token + r"(?![\w.\-]|,\d)"
    hit = re.search(pattern, visible, re.ASCII)
    return hit[0] if hit else None


def _receipt_summary(preview: str, count: int, visible: str) -> dict[str, Any]:
    """Project a single valid receipt. Column positions preserve row associations."""
    try:
        data = json.loads(preview, parse_float=str)
    except (ValueError, RecursionError):
        return {}
    if not isinstance(data, dict) or data.get("status") != "ok":
        return {}
    columns, rows, truncated = data.get("columns"), data.get("rows"), data.get("truncated")
    if (
        not isinstance(columns, list)
        or not all(isinstance(col, str) for col in columns)
        or not isinstance(truncated, bool)
        or not isinstance(rows, list)
        or len(rows) != count
        or any(not isinstance(row, list) or len(row) != len(columns) for row in rows)
    ):
        return {}
    summary: dict[str, Any] = {"column_count": len(columns), "truncated": truncated}
    allowed = {str(i): col for i, col in enumerate(columns) if not _PRIVATE.search(col)}
    labels = {i: label for i, col in allowed.items() if (label := _overlap(col, visible))}
    if labels:
        summary["column_matches"] = labels
    matches = []
    remaining = _MAX_MATCHES
    for row in rows:
        hit = {}
        for i in allowed:
            if value := _overlap(row[int(i)], visible, cell=True):
                hit[i] = value
                remaining -= 1
                if remaining == 0:
                    break
        if hit:
            matches.append(hit)
        if remaining == 0:
            break
    if matches:
        summary["row_matches"] = matches
    return summary


class TrialTrace:
    """Join dispatch and receipt events in start order, including the legacy DB stream."""

    def __init__(self):
        self.by_key: dict[CallKey, dict[str, Any]] = {}
        self.events: list[str] = []
        self.sources: list[str] = []
        self.timeline: list[dict[str, Any]] = []
        self.incomplete = False
        self._kinds: dict[CallKey, str] = {}
        self._previews: dict[CallKey, str] = {}

    def project_receipts(self, answer: str, materials: list[dict[str, str]]) -> None:
        """Only run after generation. Never use gold, judge output or unsent script steps."""
        visible = "\n".join([answer, *(item["text"] for item in materials)])
        remaining = _RECEIPT_BYTE_BUDGET
        for key, call in self.by_key.items():
            if key not in self._previews or call["status"] != "succeeded":
                continue
            receipt = call["receipt"]
            details = _receipt_summary(self._previews[key], receipt["returned_rows"], visible)
            size = len(json.dumps(details, ensure_ascii=False).encode())
            if details and size <= min(remaining, 1536):
                receipt.update(details)
                remaining -= size
        self._previews.clear()

    @property
    def complete(self) -> bool:
        return not self.incomplete and all(c["status"] != "pending" for c in self.by_key.values())

    @property
    def dispatches(self) -> list[dict[str, Any]]:
        # Preserve the previous format without retaining a second, raw copy of arguments.
        return [
            {
                "seq": i,
                "tool": call["name"],
                "args": json.dumps(call["arguments"]),
                "source": call["name"],
                "status": "ok"
                if call["status"] in ("succeeded", "empty")
                else call.get("error_code", call["status"]),
            }
            for i, call in enumerate(self.by_key.values(), 1)
        ]

    def _start(self, key: CallKey, name: str | None, raw: str | None) -> None:
        if not name or name == "unavailable":
            self.incomplete = True
            return
        if previous := self.by_key.get(key):
            # A database call also emits tool.started and another running node update.
            if previous["name"] != name or previous["status"] != "pending":
                self.incomplete = True
            return
        turn, step_id, call_id = key
        self.by_key[key] = {
            "turn": turn,
            "step_id": step_id,
            "call_id": call_id,
            "name": name,
            "arguments": _safe_arguments(name, raw),
            "status": "pending",
        }
        self.events.append(name)

    def _finish(self, key: CallKey, status: str, code: str | None) -> None:
        call = self.by_key.get(key)
        if call is None:
            self.incomplete = True
            return
        result = {
            "ok": "succeeded",
            "empty": "empty",
            "error": "failed",
            "rejected": "failed",
            "timeout": "failed",
            "canceled": "failed",
        }.get(status, "pending")
        if call["status"] != "pending":
            # An empty database result can have a successful outer dispatcher receipt.
            if call["status"] != result and (call["status"], result) != ("empty", "succeeded"):
                self.incomplete = True
                call.pop("receipt", None)
                self._previews.pop(key, None)
            return
        call["status"] = result
        if result == "pending":
            return
        if code:
            call["error_code"] = code
        name = call["name"]
        if (
            result == "succeeded"
            and name not in ("todo_write", "load_skill")
            and name not in self.sources
        ):
            self.sources.append(name)
        self.timeline.append(
            {
                "step": len(self.timeline) + 1,
                "type": f"工具 · {name}",
                "summary": f"拒绝/失败 ({code or 'error'})" if result == "failed" else "成功",
                "detail": json.dumps(call["arguments"]),
            }
        )

    def observe(self, turn: int, event: RunProgressEvent) -> None:
        if event.type == "tool.started":
            start = event.payload
            key = (turn, start.step_id, start.tool_call_id)
            self._start(key, start.tool_kind, start.input_preview)
            if start.tool_kind == "database_query":
                self._kinds[key] = _query_kind(start.input_preview)
        elif event.type == "tool.finished":
            end = event.payload
            key = (turn, end.step_id, end.tool_call_id)
            call = self.by_key.get(key)
            if (
                end.status != "error"
                and call
                and call["name"] == "database_query"
                and call["status"] == "pending"
                and key in self._kinds
            ):
                call["receipt"] = {"kind": self._kinds[key], "returned_rows": end.row_count}
                if end.result_preview and end.status == "ok":
                    self._previews[key] = end.result_preview
            self._finish(
                key,
                end.status,
                end.error_code if end.status == "error" else None,
            )
        elif event.type == "stream.extension" and event.payload.name in (
            "compass.execution.node",
            "compass.tool.execution",
        ):
            data = event.payload.data
            is_node = event.payload.name == "compass.execution.node"
            if is_node and (data.get("status") != "running" or not data.get("toolCallId")):
                return
            step, call_id = data.get("stepId"), data.get("toolCallId")
            if not isinstance(step, str) or not isinstance(call_id, str):
                self.incomplete = True
                return
            key = (turn, step, call_id)
            if is_node:
                origin, detail = data.get("origin"), data.get("detail")
                name = origin.get("toolName") if isinstance(origin, dict) else None
                raw = detail.get("input") if isinstance(detail, dict) else None
                self._start(
                    key,
                    name if isinstance(name, str) else None,
                    raw if isinstance(raw, str) else None,
                )
            else:
                if key not in self.by_key and data.get("cleanup") == "not_started":
                    # A preflight rejection never invoked the tool.
                    return
                call = self.by_key.get(key)
                status, code = data.get("status"), data.get("reasonCode")
                if not call or call["name"] != data.get("toolName") or not isinstance(status, str):
                    self.incomplete = True
                    return
                self._finish(key, status, code if isinstance(code, str) else None)
