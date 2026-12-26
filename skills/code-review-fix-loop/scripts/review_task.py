"""Bind a single approved launch and a blank receipt to an outstanding assignment."""
import json
import re
import runpy
import sys
from collections import Counter
from pathlib import Path

sys.dont_write_bytecode = True
from review_coverage import (BUDGET, MAX_ITEMS, CROSS, identified_task, interval_id,
                             evidence_snapshot, inventory, partition, small, supplements_exhausted)

workspace = runpy.run_path(str(Path(__file__).with_name("workspace-snapshot.py")))


def assignment(state, task_id):
    snap = state["snapshot"]
    if state["stop"] or state.get("paused") or not state["next"] or supplements_exhausted(state):
        raise ValueError("dispatch is not active")
    tasks = state.get("assignments", [state["next"]])
    task, = [t for t in tasks if t.get("id", "legacy") == task_id]
    mode, items = task["mode"], task["items"]
    if (task["requirements"] != state["requirement_digest"] or task["hash"] != snap["diff_hash"]
            or task["generation"] != state["generation"] or not items):
        raise ValueError("stale assignment")
    if "id" in task:
        body = {k: v for k, v in task.items() if k != "id"}
        if identified_task(body, snap["project_root"]) != task:
            raise ValueError("invalid assignment ID")
    pending = partition(state.copy(), inventory(snap))
    if mode == "cross":
        checks = state["cross"]
        if (pending or not checks or not set(CROSS) <= checks.keys() or len(items) > MAX_ITEMS
                or any(checks.get(k) != v or v["status"] == "covered" for k, v in items.items())):
            raise ValueError("invalid cross assignment")
    else:
        rows = {i: state["rows"][i] for i in pending}
        available = {interval_id(r) if "id" in task else str(i): r for i, r in rows.items()}
        size = sum(r["end"] - r["start"] for r in items.values())
        if (mode not in ("cumulative", "batch") or any(available.get(k) != v for k, v in items.items())
                or size > BUDGET or (len(items) > MAX_ITEMS and not small(len(items), size))
                or (mode == "cumulative" and (state["cross"] or len(items) != len(state["rows"])
                                              or any(r["attempts"] for r in items.values())))):
            raise ValueError("invalid local assignment")
    return task


def ready(state, in_flight):
    """Only list candidates. The host still checks independence and approves each launch."""
    if state["stop"] or state.get("paused") or not state["next"] or supplements_exhausted(state):
        return []
    ids = [t.get("id", "legacy") for t in state.get("assignments", [state["next"]])]
    if not set(in_flight) <= set(ids):
        raise ValueError("in-flight IDs do not match the current manifest")
    return [key for key in ids if key not in in_flight]


def draft(task, output, raw):
    # Only prefill coordinates, never evidence, dependencies or coverage.
    # Accept equivalent JSON escapes in quoted IDs embedded in free-form prose.
    quoted = set()
    decoder = json.JSONDecoder()
    for match in re.finditer(r'(?<!\\)"', raw):
        try:
            value, _ = decoder.raw_decode(raw, match.start())
            quoted.add(value)
        except json.JSONDecodeError:
            continue

    def echoed(key):
        if re.fullmatch("[0-9a-f]{64}", key):
            return re.search(r"(?<![\w/])" + key + r"(?![\w/])", raw)
        return key in quoted

    bound = "id" not in task or echoed(task["id"])
    results = {}
    for key, row in task["items"].items():
        if not bound or not echoed(key):
            results[key] = dict(status="uncovered", gap="uncertain", reason="missing exact ID echo")
            continue
        results[key] = dict(status="uncovered", evidence="", related=None)
        if "path" in row:
            results[key]["ranges"] = [[row["start"], row["end"]]]
    return dict(task=task, source=output, results=results)


def metrics(state, files):
    calls, seconds, failures, tasks = Counter(), Counter(), Counter(), Counter()
    starts, ends = [], []
    supplements = 0
    for path in set(files):
        fields = dict(line.split("=", 1) for line in Path(path).read_text().splitlines())
        starts.append(int(fields["started_at_epoch"]))
        ends.append(int(fields["finished_at_epoch"]))
        if fields["failure_kind"] != "none":
            failures[fields["failure_kind"]] += 1
        if fields["failure_kind"] in ("capability_check_failed", "launch_failed", "startup_permission_denied"):
            continue
        calls[fields["mode"]] += 1
        seconds[fields["mode"]] += int(fields["duration_seconds"])
        if fields.get("task_id") not in (None, "", "legacy"):
            tasks[fields["task_id"]] += 1
        if fields["failure_kind"] == "none":
            supplements += int(fields.get("supplement", 0))
    covered = [r for r in state["rows"] if r["status"] == "covered"]
    return dict(calls=calls, seconds=seconds, reviewer_seconds=sum(seconds.values()),
                wall_seconds=max(ends) - min(starts), failures=failures, supplements=supplements,
                repeated_task_calls=sum(tasks.values()) - len(tasks), stalled=state["stalled"],
                coverage=state["coverage_status"], covered_intervals=len(covered),
                earlier_snapshot_intervals=sum(r["proof"] != state["snapshot"]["diff_hash"] for r in covered))


def main(stage, manifest, task_id, output):
    state = json.loads(Path(manifest).read_text(encoding="utf-8"))
    task = assignment(state, task_id)
    snap = state["snapshot"]
    root = workspace["resolve_git_root"](Path.cwd())
    tree = snap["baseline_tree"]
    if str(root) != snap["project_root"] or workspace["resolve_tree"](root, tree) != tree:
        raise ValueError("wrong worktree or baseline")
    current = workspace["compute_workspace_snapshot"](root, tree, inventory=True, screened=snap)
    if stage != "preview":
        with open(output + "." + stage + ".json", "x", encoding="utf-8") as stream:
            json.dump(current, stream)
    if evidence_snapshot(current) != evidence_snapshot(snap):
        raise ValueError("workspace snapshot changed")
    if stage == "after":
        with open(output + ".report.json", "x", encoding="utf-8") as stream:
            json.dump(draft(task, output, Path(output).read_text(encoding="utf-8")), stream, indent=2)
        return
    scope = {k: [r["path"], r["layer"], r["start"], r["end"]] if "path" in r else k
             for k, r in task["items"].items()}
    retry = int(any(r["attempts"] for r in task["items"].values()))
    print(task["mode"], tree, retry, "Task", task_id, json.dumps(scope, separators=(",", ":")))


if __name__ == "__main__":
    try:
        if sys.argv[1:2] == ["ready"] and len(sys.argv) >= 3:
            print(json.dumps(ready(json.loads(Path(sys.argv[2]).read_text()), sys.argv[3:])))
        elif sys.argv[1:2] == ["metrics"] and len(sys.argv) >= 4:
            print(json.dumps(metrics(json.loads(Path(sys.argv[2]).read_text()), sys.argv[3:])))
        else:
            main(*sys.argv[1:])
    except (KeyError, OSError, TypeError, ValueError) as exc:
        sys.exit(f"review assignment rejected: {exc}")
