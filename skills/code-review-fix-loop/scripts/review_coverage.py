"""Plan one independent review at a time from verified, normalized evidence."""
from __future__ import annotations

import argparse
import json
import re
from functools import lru_cache

BUDGET = 48000
MAX_ITEMS = 12
MAX_ATTEMPTS = 4  # Initial review plus three supplements
SMALL_BYTES = BUDGET // 4
CROSS = ("shared", "callers", "permissions", "data", "transactions", "rules")
LAYERS = ("committed", "staged", "unstaged", "untracked")


def inventory(snapshot):
    entries = {(e["path"], e["layer"]): e for e in snapshot["inventory"]}
    expected = {(p, layer) for layer in LAYERS for p in snapshot[layer + "_paths"]}
    if (set(entries) != expected or len(entries) != len(snapshot["inventory"])
            or sorted({p for p, _ in expected}) != snapshot["changed_paths"]):
        raise ValueError("inventory does not match cumulative scope")
    return entries


@lru_cache(maxsize=1024)
def canonical(path):
    if (not path or path != path.strip() or path.startswith("/")
            or path.endswith("/") or re.search(r"[\\:\x00-\x1f]", path)):
        raise ValueError("invalid evidence path")
    parts = [part for part in path.split("/") if part not in ("", ".")]
    if not parts or ".." in parts:
        raise ValueError("invalid evidence path")
    return "/".join(parts)


def paths(values):
    if not isinstance(values, list) or not all(isinstance(p, str) for p in values):
        raise ValueError("expected repository paths")
    return [canonical(p) for p in values]


def invalidate(old, after, affected):
    before = inventory(old["snapshot"])
    dirty = set(paths(affected))
    changed = {key for key in before.keys() | after.keys() if before.get(key) != after.get(key)}
    dirty.update(path for path, _ in changed)
    # Reverse evidence dependencies. Legacy related lists have no direction.
    users = {}
    for row in old["rows"]:
        for dep in paths(row.get("depends_on", row.get("related", []))):
            users.setdefault(dep, set()).add(row["path"])
            if "depends_on" not in row:
                users.setdefault(row["path"], set()).add(dep)
    pending = list(dirty)
    while pending:
        for user in users.get(pending.pop(), ()):
            if user not in dirty:
                dirty.add(user)
                pending.append(user)
    return dirty, changed


def fresh(entry):
    size = max(1, entry["size"])  # one metadata unit for an empty file
    for start in range(0, size, BUDGET):
        yield dict(path=entry["path"], layer=entry["layer"], start=start,
                   end=min(start + BUDGET, size), status="uncovered",
                   reason="pending", attempts=0)


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def apply(row, result, source, proof):
    """A partial receipt can credit only explicitly attested subranges."""
    if not isinstance(result, dict):
        result = {}
    reason = result.get("reason") or "missing independent analysis"
    status = result.get("status")
    pending = dict(row, attempts=row["attempts"] + 1, reason=reason)
    if status not in ("covered", "partial") or not nonempty(result.get("evidence")):
        return [pending]
    try:
        related = paths(result.get("related"))
        if "depends_on" in result:
            deps = paths(result["depends_on"])
            if not all(p in related for p in deps):
                raise ValueError("invalid evidence dependencies")
            row = dict(row, depends_on=deps)
    except ValueError as exc:
        return [dict(pending, reason=str(exc))]
    credited = dict(row, status="covered", evidence=result["evidence"], related=related,
                    reason="reviewed", source=source, proof=proof)
    if "path" not in row:
        return [credited if status == "covered" and "ranges" not in result else pending]
    if status == "covered" and "ranges" not in result:
        return [credited]
    spans = result.get("ranges")
    if status == "covered":
        whole = [[row["start"], row["end"]]]
        if spans != whole:
            return [dict(pending, reason="contradictory coverage ranges")]
    if not isinstance(spans, list) or not spans:
        return [pending]
    pending.pop("capacity_cut", None)  # Partial evidence creates independent residuals.
    parts = []
    cursor = row["start"]
    for span in spans:
        if not isinstance(span, list) or len(span) != 2:
            return [dict(pending, reason="invalid reviewed interval")]
        start, end = span
        if type(start) != int or type(end) != int or not cursor <= start < end <= row["end"]:
            return [dict(pending, reason="invalid reviewed interval")]
        if cursor < start:
            parts.append(dict(pending, start=cursor, end=start))
        parts.append(dict(credited, start=start, end=end))
        cursor = end
    if cursor < row["end"]:
        parts.append(dict(pending, start=cursor))
    if status == "partial" and all(p["status"] == "covered" for p in parts):
        return [pending]
    return parts


def cross_check():
    return dict(attempts=0, status="uncovered", reason="pending")


def refresh_cross(checks, dirty, same_scope):
    # Always recheck entry points and business rules against the whole snapshot.
    refreshed = {}
    for key, check in checks.items():
        if check["status"] != "covered":
            refreshed[key] = check  # No evidence to invalidate. Keep the outstanding budget.
            continue
        deps = check.get("depends_on")
        reuse = (same_scope and key not in ("callers", "rules") and deps
                 and dirty.isdisjoint(paths(deps)))
        refreshed[key] = check if reuse else cross_check()
    return refreshed


def require_cross(state):
    if state["cross"] is None:
        state["cross"] = {key: cross_check() for key in CROSS}


def small(count, size):
    return count <= 2 * MAX_ITEMS and size <= SMALL_BYTES


def restore(snapshot, entries, requirement_digest, previous, impact, in_flight):
    state = dict(snapshot=snapshot, requirement_digest=requirement_digest,
                 modules={}, sources=[], stalled=0, drift=0, total_drift=0,
                 generation=0, cross=None)
    if previous is None:
        state["rows"] = [r for e in entries.values() for r in fresh(e)]
        return state
    if "sources" not in previous:
        raise ValueError("replay original receipts before resuming a legacy manifest")
    if previous["stop"]:
        raise ValueError("coverage budget exhausted")
    old = previous["snapshot"]
    if previous["requirement_digest"] != requirement_digest or any(
        old[k] != snapshot[k] for k in ("snapshot_contract", "project_root", "baseline_tree")
    ):
        raise ValueError("review binding changed")
    if old == snapshot and impact is None:
        state.update(previous, rows=list(previous["rows"]),
                     cross=dict(previous["cross"]) if previous["cross"] else None)
        return state
    if impact is None:
        raise ValueError("drift requires explicit impact analysis")
    state["modules"] = previous["modules"]
    state["sources"] = previous["sources"]
    state["generation"] = previous["generation"] + 1
    dirty, changed = invalidate(previous, entries, impact)
    state["rows"] = [r for r in previous["rows"] if r["path"] not in dirty]
    if previous["cross"]:
        state["cross"] = refresh_cross(previous["cross"], dirty,
                                       old["changed_paths"] == snapshot["changed_paths"])
    elif (not in_flight and previous["coverage_status"] == "covered"
          and small(len(entries), sum(max(1, e["size"]) for e in entries.values()))):
        # A single complete review is cheaper than local plus cross.
        dirty = set(snapshot["changed_paths"])
        state["rows"] = []
    elif any(r["status"] == "covered" or r["attempts"] for r in state["rows"]):
        require_cross(state)
    # On drift, unchanged layers lose affected evidence but keep outstanding intervals.
    for key, entry in entries.items():
        if entry["path"] in dirty and (not in_flight or key in changed):
            state["rows"].extend(fresh(entry))
    if in_flight:
        for row in previous["rows"]:
            if row["path"] in dirty and (row["path"], row["layer"]) not in changed:
                if row["status"] == "covered":
                    row = dict(path=row["path"], layer=row["layer"], start=row["start"],
                               end=row["end"], status="uncovered", attempts=0, reason="impact")
                state["rows"].append(row)
        outstanding = (*state["rows"], *(state["cross"] or {}).values())
        if any(r["attempts"] and r["status"] != "covered" for r in outstanding):
            state["stalled"] = previous["stalled"]
        state["drift"] = previous["drift"] + 1
        state["total_drift"] = previous.get("total_drift", 0) + 1
    return state


def group(row, modules):
    return modules.get(row["path"], row["path"].rpartition("/")[0] or ".")


def full_size(row, entries):
    return min(BUDGET, max(1, entries[row["path"], row["layer"]]["size"]))


def scope(row, modules):
    return "local:" + group(row, modules) if "path" in row else "cross"


def merge(state, report, entries):
    task = state.get("next")
    if (not task or not isinstance(report, dict) or report.get("task") != task
            or not nonempty(report.get("source"))):
        raise ValueError("receipt does not match issued task")
    if report["source"] in state["sources"]:
        raise ValueError("duplicate receipt source")
    state["sources"] = [*state["sources"], report["source"]]
    results = report.get("results")
    if not isinstance(results, dict):
        results = {}
    if not set(results) <= set(task["items"]):
        raise ValueError("unassigned evidence")
    items = task["items"]
    progress = False
    gaps = []
    cross = task["mode"] == "cross"
    for key in items if cross else sorted(items, key=int, reverse=True):
        result = results.get(key)
        parts = apply(items[key], result, report["source"], task["hash"])
        progress |= any(p["status"] == "covered" for p in parts)
        cause = result.get("gap") if isinstance(result, dict) else None
        if cross:
            check = state["cross"][key] = parts[0]
            if check["status"] != "covered":
                gaps.append((check, cause != "capacity", cause))
            continue
        index = int(key)
        state["rows"][index:index + 1] = parts
        precise = len(parts) > 1 or (cause == "omitted" and result.get("status") == "uncovered")
        gaps.extend((p, precise and cause != "capacity", cause) for p in parts if p["status"] != "covered")
    first = next(iter(items.values()))
    if gaps:
        assigned = len(items) if cross else sum(r["end"] - r["start"] for r in items.values())
        batch_full = not progress and any(cause == "capacity" for _, _, cause in gaps)
        single = batch_full and not cross and len(items) == 1
        divisor = 4 if single and first["attempts"] else 2
        for gap, precise, cause in gaps:
            if not progress or not precise:
                gap["limit"] = max(1, assigned // divisor)
                if batch_full or cause == "capacity":
                    gap["capacity"] = max(1, min(MAX_ITEMS, len(items)) // 2)
            elif not cross and "capacity" not in gap:
                gap.pop("limit", None)
            if not cross and "capacity" in gap and gap["attempts"] == MAX_ATTEMPTS - 1:
                span = gap["end"] - gap["start"]
                gap["limit"] = min(gap["limit"], max(1, span // 2))
            # A rejected batch alone cannot establish a per-file byte limit.
            if single and gap["limit"] < assigned and (
                    assigned == full_size(first, entries) or first.get("capacity_cut")):
                gap["capacity_cut"] = "bytes"
    elif first.get("capacity") == len(items):
        # A complete reduced batch proves its capacity. A singleton probe alone
        # does not establish the limit of a larger batch.
        key = scope(first, state["modules"])
        if cross or all(scope(r, state["modules"]) == key and
                        (r.get("capacity_cut") or r["end"] - r["start"] == full_size(r, entries))
                        for r in items.values()):
            capacities = state.get("capacities", {})
            count, size = capacities.get(key, (MAX_ITEMS, BUDGET))
            if first.get("capacity_cut") == "bytes" and first["end"] - first["start"] == first["limit"]:
                size = min(size, first["limit"])
            state["capacities"] = {**capacities, key: [min(count, len(items)), size]}
    if task["mode"] == "cumulative" and (gaps or report.get("associations_complete") is not True):
        require_cross(state)
    state["drift"] = 0
    if progress:
        state["stalled"] = 0
    elif any(r["attempts"] for r in task["items"].values()):
        state["stalled"] += 1


def partition(state, entries):
    rows = state["rows"]
    files = {}
    pending = []
    ends = {key: 0 for key in entries}
    for i, row in enumerate(rows):
        key = (row["path"], row["layer"])
        if row["start"] != ends.get(key) or row["end"] <= row["start"]:
            raise ValueError("coverage partition has gaps or overlaps")
        ends[key] = row["end"]
        path = row["path"]
        status = row["status"]
        if status != "covered":
            pending.append(i)
        if files.setdefault(path, status) != status:
            files[path] = "partial"
    if any(ends[key] != max(1, entry["size"]) for key, entry in entries.items()):
        raise ValueError("incomplete coverage partition")
    has_evidence = len(rows) > len(pending) or any(
        check["status"] == "covered" for check in (state["cross"] or {}).values()
    )
    state.update(files=files, next=None, stop=None,
                 coverage_status="partial" if has_evidence else "uncovered")
    return pending


def item_limit(first, count, learned, stalled):
    if stalled and "capacity" in first:
        return 1
    return min(count, first.get("capacity", count), learned)


def batch(state, pending, entries):
    rows, groups = state["rows"], state["modules"]
    capacities = state.get("capacities", {})

    pending.sort(key=lambda i: (-rows[i]["attempts"], group(rows[i], groups),
                                rows[i]["path"], rows[i]["start"]))
    first = rows[pending[0]]
    attempts = first["attempts"]
    limit = first.get("limit", BUDGET)
    key = scope(first, groups) if capacities else None
    learned, byte_limit = capacities.get(key, (2 * MAX_ITEMS, BUDGET))
    remaining = min(limit, byte_limit)
    if state["stalled"] and "capacity" in first:
        remaining = min(remaining, max(1, (first["end"] - first["start"]) // 2))
    count_limit = max(1, MAX_ITEMS >> attempts) if "limit" in first else 2 * MAX_ITEMS
    count_limit = item_limit(first, count_limit, learned, state["stalled"])
    items = {}
    for i in pending:
        row = rows[i]
        size = row["end"] - row["start"]
        if len(items) >= count_limit or (len(items) >= MAX_ITEMS and
                                         not small(len(items) + 1, BUDGET - remaining + size)):
            break
        if items and (size > remaining or attempts != row["attempts"]
                      or limit != row.get("limit", BUDGET)):
            break
        if items and (attempts or capacities) and group(row, groups) != group(first, groups):
            if attempts or key in capacities or scope(row, groups) in capacities:
                break
        if size > remaining:
            # Only split the first item, so IDs of issued rows stay stable.
            cut = row["start"] + remaining
            rows[i:i + 1] = [dict(row, end=cut), dict(row, start=cut)]
            # Only cuts originating from a full unit can teach a byte budget.
            rows[i + 1].pop("capacity_cut", None)
            if size == full_size(row, entries) or remaining == byte_limit < BUDGET:
                rows[i].setdefault("capacity_cut", "items")
            items[str(i)] = rows[i]
            break
        items[str(i)] = row
        remaining -= size
    return items


def plan(snapshot, requirement_digest, previous=None, report=None, impact=None, modules=None, chains=None):
    if not re.fullmatch("[0-9a-f]{64}", requirement_digest):
        raise ValueError("invalid requirement digest")
    entries = inventory(snapshot)
    state = restore(snapshot, entries, requirement_digest, previous, impact, report is not None)
    if report is not None and impact is None:
        merge(state, report, entries)
    if modules is not None and modules != state["modules"]:
        state.pop("capacities", None)
        state["modules"] = modules
    pending = partition(state, entries)
    if pending:
        if chains:
            raise ValueError("finish local review before assigning cross-module chains")
        items = batch(state, pending, entries)
        if len(items) < len(pending):
            require_cross(state)
        mode = "batch" if state["cross"] else "cumulative"
    else:
        if not state["rows"] or chains:
            require_cross(state)
        if state["cross"] and not set(CROSS) <= state["cross"].keys():
            raise ValueError("incomplete cross-module checklist")
        for chain in chains or ():
            category, _, name = chain.partition("/")
            if category not in CROSS or not nonempty(name):
                raise ValueError("expected category/chain")
            state["cross"].setdefault(chain, cross_check())
        mode = "cross"
        items = {}
        for key, check in (state["cross"] or {}).items():
            if check["status"] != "covered":
                if not items:
                    limit = check.get("limit", MAX_ITEMS)
                    learned = state.get("capacities", {}).get("cross", [MAX_ITEMS])[0]
                    count_limit = item_limit(check, limit, learned, state["stalled"])
                elif check.get("limit", MAX_ITEMS) != limit:
                    continue
                items[key] = check
                if len(items) == count_limit:
                    break
        if not items:
            state["coverage_status"] = "covered"
            return state
    outstanding = state["cross"].values() if mode == "cross" else items.values()
    if state["drift"] >= 2 or state.get("total_drift", 0) >= 3:
        state["stop"] = "unstable_snapshot"
    elif state["stalled"] >= 2:
        state["stop"] = "no_progress"
    elif any(item["status"] != "covered" and item["attempts"] >= MAX_ATTEMPTS for item in outstanding):
        state["stop"] = "supplements_exhausted"
    else:
        state["next"] = dict(mode=mode, hash=snapshot["diff_hash"], generation=state["generation"],
                             requirements=requirement_digest, items=items)
    return state


if __name__ == "__main__":
    def read_json(path):
        with open(path, encoding="utf-8") as stream:
            value = json.load(stream)
        if value is None:
            raise argparse.ArgumentTypeError("explicit JSON null is not allowed")
        return value

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=read_json)
    parser.add_argument("requirement_digest")
    for name in ("previous", "report", "impact", "modules", "chains"):
        parser.add_argument("--" + name, type=read_json)
    print(json.dumps(plan(**vars(parser.parse_args())), ensure_ascii=True))
