import hashlib
import itertools
import json
import runpy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from review_coverage import BUDGET, plan

capture = runpy.run_path(str(Path(__file__).with_name("workspace-snapshot.py")))["compute_workspace_snapshot"]
REQ = "a" * 64


def covered(*related):
    return dict(status="covered", evidence="verified caller passes owner to guard", related=list(related))


def advance(state, results=None, snapshot=None, **kwargs):
    task = state["next"]
    if results is None:
        results = {key: covered() for key in task["items"]}
    report = dict(task=task, results=results, source=f"independent-{len(state['sources'])}",
                  associations_complete=True)
    return plan(snapshot or state["snapshot"], REQ, state, report, **kwargs)


class GitCoverage(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.git("init", "-q")
        self.write("core", "base")
        self.git("add", "core")
        self.git("commit", "-qm", "base")
        self.base = self.git("rev-parse", "HEAD^{tree}").strip()

    def git(self, *args):
        return subprocess.check_output(["git", "-c", "user.name=Test", "-c",
                                        "user.email=test@example.org", *args], cwd=self.root, text=True)

    def write(self, name, text="data"):
        (self.root / name).write_text(text)

    def snapshot(self):
        return capture(self.root, self.base, inventory=True)

    def test_resume_after_denied_launch(self):
        for name in "abcd":
            self.write(name)
        state = advance(plan(self.snapshot(), REQ),
                        {"0": covered("b"), "1": covered(), "2": covered()})
        # Host denial yields no receipt. Reload the last persisted manifest.
        saved = json.loads(json.dumps(state))
        resumed = plan(self.snapshot(), REQ, saved)
        self.assertEqual(resumed, state)
        cross = advance(resumed)
        self.assertEqual(cross["next"]["mode"], "cross")
        self.assertEqual(plan(self.snapshot(), REQ, cross), cross)
        self.assertEqual(advance(cross)["coverage_status"], "covered")

        self.write("b", "changed while awaiting consent")
        snap = self.snapshot()
        self.assertRaises(ValueError, plan, snap, REQ, saved)
        renewed = plan(snap, REQ, saved, report={}, impact=[])
        self.assertEqual(renewed["sources"], saved["sources"])
        self.assertEqual(renewed["drift"], 1)
        self.assertEqual(renewed["files"], dict(a="uncovered", b="uncovered",
                                               c="covered", d="uncovered"))
        self.assertEqual(next(r["attempts"] for r in renewed["rows"] if r["path"] == "d"), 1)
        self.assertRaises(ValueError, plan, snap, REQ, renewed,
                          dict(task=saved["next"], source="stale", results={}))

    def test_resume_legacy_tracked_inventory_without_boundaries(self):
        self.write("core", "first change")
        self.git("add", "core")
        self.write("core", "second change")
        current = self.snapshot()
        legacy = dict(current, inventory=[
            {key: value for key, value in entry.items() if key != "boundaries"}
            for entry in current["inventory"]
        ])
        saved = advance(plan(legacy, REQ), {"0": covered()})
        pending = next(r for r in saved["rows"] if r["status"] != "covered")
        self.assertEqual(pending["attempts"], 1)

        resumed = plan(current, REQ, saved)
        self.assertEqual(resumed["next"], saved["next"])
        self.assertEqual(resumed["rows"], saved["rows"])
        self.assertEqual(resumed["sources"], saved["sources"])
        self.assertEqual(resumed["snapshot"], current)
        renewed = plan(current, REQ, saved, impact=[])
        self.assertEqual(renewed["rows"], saved["rows"])

        # A receipt already issued under the old manifest still matches.
        receipt = dict(task=saved["next"], results={}, source="retry")
        settled = plan(current, REQ, saved, receipt)
        assigned, = saved["next"]["items"].values()
        for row in settled["rows"]:
            if row["status"] == "covered":
                self.assertEqual(row, saved["rows"][0])
            elif assigned["start"] <= row["start"] < assigned["end"]:
                self.assertEqual(row["attempts"], 2)
            else:
                self.assertEqual(row["attempts"], 1)

        self.write("core", "real patch change")
        with self.assertRaisesRegex(ValueError, "explicit impact"):
            plan(self.snapshot(), REQ, saved, receipt)

    def test_batch_prefers_git_hunk_boundary(self):
        lines = [f"{i} " + "x" * 5000 for i in range(20)]
        self.write("core", "\n".join(lines) + "\n")
        self.git("commit", "-qam", "large baseline")
        self.base = self.git("rev-parse", "HEAD^{tree}").strip()
        lines[3] = "a" * 5000
        lines[15] = "b" * 5000
        self.write("core", "\n".join(lines) + "\n")
        snap = self.snapshot()
        state = plan(snap, REQ, jobs=4)
        _, second_hunk = snap["inventory"][0]["boundaries"]
        self.assertEqual([r["end"] for r in state["rows"]], [second_hunk, snap["inventory"][0]["size"]])

    def test_small_one_review_all_layers_cancel(self):
        self.write("core", "committed")
        self.git("commit", "-qam", "feature")
        self.write("core", "staged")
        self.git("add", "core")
        self.write("core", "base")
        self.write("new", "")
        snap = self.snapshot()
        self.assertEqual(capture(self.root, self.base)["diff_hash"], snap["diff_hash"])
        state = plan(snap, REQ)
        self.assertEqual(state["next"]["mode"], "cumulative")
        self.assertEqual([r["layer"] for r in state["rows"]],
                         ["committed", "staged", "unstaged", "untracked"])
        self.assertEqual(advance(state)["coverage_status"], "covered")
        self.assertRaises(ValueError, plan, dict(snap, inventory=[]), REQ)

    def test_forced_color_preserves_patch_bytes(self):
        self.write("core", "changed")
        self.git("config", "color.diff", "always")
        patch = self.git("diff", "--binary", "--no-renames", "--", "core").encode()
        self.assertIn(b"\x1b[", patch)
        snap = self.snapshot()
        self.assertEqual(snap["inventory"][0]["digest"], hashlib.sha256(patch).hexdigest())
        self.assertEqual(snap["diff_hash"], capture(self.root, self.base)["diff_hash"])

    def test_git_patch_order_preserves_path_digests(self):
        self.write("z", "last")
        self.write("core", "changed")
        self.git("add", "core", "z")
        self.write(".git/order", "z\n")
        self.git("config", "diff.orderFile", ".git/order")
        snap = self.snapshot()
        self.assertEqual(snap["staged_paths"], ["core", "z"])
        for entry in snap["inventory"]:
            patch = self.git("diff", "--cached", "--binary", "--no-renames", "--", entry["path"])
            self.assertEqual(entry["digest"], hashlib.sha256(patch.encode()).hexdigest())

    def test_type_change_with_file_to_directory(self):
        self.write("a")
        self.git("add", "a")
        self.git("commit", "-qm", "file")
        self.base = self.git("rev-parse", "HEAD^{tree}").strip()
        (self.root / "a").unlink()
        (self.root / "a").mkdir()
        self.write("a/b")
        (self.root / "core").unlink()
        (self.root / "core").symlink_to("other")
        self.git("add", "a", "core")
        snap = self.snapshot()
        self.assertEqual([e["path"] for e in snap["inventory"]], ["a", "a/b", "core"])
        self.assertEqual(sum(e["size"] for e in snap["inventory"]),
                         len(self.git("diff", "--cached", "--binary", "--no-renames").encode()))

    def test_type_change_patch_is_one_unit(self):
        (self.root / "core").unlink()
        (self.root / "core").symlink_to("other")
        patch = self.git("diff", "--no-renames", "--binary", "--", "core").encode()
        (entry,) = self.snapshot()["inventory"]
        self.assertEqual(entry["digest"], hashlib.sha256(patch).hexdigest())


class Coverage(unittest.TestCase):
    def setUp(self):
        self.files = {}

    def write(self, name, text="data"):
        self.files[name] = text.encode()

    def snapshot(self):
        paths = sorted(self.files)
        entries = [dict(path=p, layer="untracked", size=len(self.files[p]),
                        digest=hashlib.sha256(self.files[p]).hexdigest()) for p in paths]
        return dict(snapshot_contract="v1", project_root="/test", baseline_tree="base",
                    diff_hash=hashlib.sha256(str(entries).encode()).hexdigest(),
                    committed_paths=[], staged_paths=[], unstaged_paths=[],
                    untracked_paths=paths, changed_paths=paths, inventory=entries)

    def test_dependency_paths_match_inventory(self):
        for name in "abc":
            self.write(name, "x" * 5000)
        state = advance(plan(self.snapshot(), REQ), {
            "0": dict(covered("./b"), depends_on=["./b"]), "1": covered(), "2": covered()})
        self.write("b", "changed" * 750)
        renewed = plan(self.snapshot(), REQ, state, impact=[])
        self.assertEqual(renewed["files"], dict(a="uncovered", b="uncovered", c="covered"))
        self.assertEqual(plan(state["snapshot"], REQ, state, impact=["./b"])["files"], renewed["files"])
        for bad in ("/b", "../b", "b:5", "b\\c", "b ", "."):
            self.assertRaises(ValueError, plan, state["snapshot"], REQ, state, impact=[bad])
            self.assertEqual(advance(plan(self.snapshot(), REQ), {"0": covered(bad)})["files"]["a"],
                             "uncovered")

    def test_missing_associations_only_schedules_cross(self):
        self.write("a")
        snap = self.snapshot()
        state = plan(snap, REQ)
        report = dict(task=state["next"], source="local", results={"0": covered()})
        for flags in ({}, {"associations_complete": False}, {"associations_complete": "true"}):
            pending = plan(snap, REQ, state, dict(report, **flags))
            self.assertEqual(pending["coverage_status"], "partial")
            self.assertEqual(pending["next"]["mode"], "cross")
            self.assertNotIn("start", pending["next"]["items"]["shared"])
            self.assertEqual(advance(pending)["rows"], pending["rows"])
        extra = advance(state, chains=["callers/save"])
        self.assertIn("callers/save", extra["next"]["items"])
        self.assertEqual(advance(extra)["coverage_status"], "covered")

    def test_bad_results_consume_budget_but_wrong_binding_fails(self):
        self.write("a")
        snap = self.snapshot()
        for fields in ({}, {"results": None}, {"results": []}, {"results": "bad"}):
            state = plan(snap, REQ)
            for _ in range(3):
                report = dict(task=state["next"], source=f"receipt-{_}", **fields)
                self.assertRaises(ValueError, plan, snap, REQ, state, dict(report, task={}))
                state = plan(snap, REQ, state, report)
            self.assertEqual(state["stop"], "no_progress")

    def test_receipt_source_cannot_be_rebound(self):
        self.write("a")
        state = advance(plan(self.snapshot(), REQ), {})
        legacy = dict(state)
        del legacy["sources"]
        self.assertRaisesRegex(ValueError, "replay", plan, state["snapshot"], REQ, legacy)
        duplicate = dict(task=state["next"], results={"0": covered()}, source="independent-0")
        self.assertRaisesRegex(ValueError, "duplicate", plan, state["snapshot"], REQ, state, duplicate)

    def test_drift_keeps_other_layer_retry_history(self):
        self.write("a")
        snap = self.snapshot()
        snap["staged_paths"] = ["a"]
        snap["inventory"].append(dict(snap["inventory"][0], layer="staged"))
        state = advance(plan(snap, REQ), {"1": covered()})
        state = advance(state, {})
        changed = dict(snap, inventory=[snap["inventory"][0], dict(snap["inventory"][1], digest="new")],
                       diff_hash="new")
        state = advance(state, snapshot=changed, impact=[])
        self.assertEqual(state["stalled"], 1)
        self.assertEqual(next(iter(state["next"]["items"].values()))["attempts"], 2)
        self.assertEqual(advance(state, {})["stop"], "no_progress")

    def test_large_module_batches_then_cross(self):
        for i in range(14):
            self.write(f"file{i}")
        self.write("huge", "x" * (2 * BUDGET + 1))
        state = plan(self.snapshot(), REQ, modules={"file0": "!auth", "file9": "!auth"})
        self.assertEqual([r["path"] for r in list(state["next"]["items"].values())[:2]],
                         ["file0", "file9"])
        seen = []
        while state["next"]["mode"] == "batch":
            items = state["next"]["items"]
            self.assertLessEqual(sum(r["end"] - r["start"] for r in items.values()), BUDGET)
            seen.extend(items)
            state = advance(state)
        self.assertEqual(len(set(seen)), 17)
        self.assertEqual(len(seen), 17)
        self.assertEqual(state["coverage_status"], "partial")
        self.assertEqual(state["next"]["mode"], "cross")
        chains = ["callers/" + name for name in ("a", "b", "c")]
        state = plan(state["snapshot"], REQ, state, chains=chains)
        state = advance(state, {key: covered() for key in state["next"]["items"] if key not in chains})
        self.assertEqual(set(state["next"]["items"]), set(chains))
        for key in chains[:-1]:
            state = advance(state, {key: covered()})
            self.assertNotIn(key, state["next"]["items"])
        self.assertEqual(state["next"]["mode"], "cross")
        self.assertEqual(advance(state)["coverage_status"], "covered")

    def test_partial_only_remaining_ranges(self):
        self.write("a", "abcdefgh")
        self.write("b")
        state = plan(self.snapshot(), REQ)
        state = advance(state, {"0": dict(covered(), status="partial", ranges=[[2, 6]],
                                          reason="edges omitted"), "1": covered()})
        self.assertEqual(state["files"], {"a": "partial", "b": "covered"})
        self.assertEqual([(r["path"], r["start"], r["end"]) for r in state["next"]["items"].values()],
                         [("a", 0, 2), ("a", 6, 8)])
        state = advance(state)
        self.assertEqual(state["next"]["mode"], "cross")
        self.assertEqual(advance(state)["coverage_status"], "covered")

    def test_drift_dependency_closure_and_inflight_rejection(self):
        for name in "abcd":
            self.write(name, "x" * 4000)
        initial = plan(self.snapshot(), REQ)
        state = advance(initial, {"0": covered("b"), "1": covered("c"), "2": covered(), "3": covered()})
        self.write("c", "changed")
        snap = self.snapshot()
        self.assertRaises(ValueError, plan, snap, REQ, state)
        self.assertRaises(ValueError, plan, snap, "b" * 64, state, impact=[])
        renewed = plan(snap, REQ, state, impact=[])
        self.assertEqual([k for k, v in renewed["files"].items() if v == "covered"], ["d"])
        self.assertEqual(advance(renewed)["next"]["mode"], "cross")
        self.assertEqual(advance(initial, snapshot=snap, impact=[])["coverage_status"], "uncovered")
        self.assertEqual(plan(snap, REQ, state, impact=["d"])["coverage_status"], "uncovered")

    def test_omissions_fail_closed_and_stop(self):
        self.write("new")
        state = plan(self.snapshot(), REQ)
        self.assertRaises(ValueError, advance, state, {"9": covered()})
        invalid = advance(state, {"0": dict(covered(), status="partial", ranges=[[0, 9]])})
        self.assertEqual(invalid["rows"][0]["reason"], "invalid reviewed interval")
        state = advance(state, {"0": {"status": "covered", "command": "cat new"}})
        self.assertEqual(state["next"]["mode"], "batch")
        state = advance(state, {})
        state = advance(state, {"0": dict(status="uncovered", reason="context exhausted")})
        self.assertEqual(state["coverage_status"], "uncovered")
        self.assertEqual(state["stop"], "no_progress")
        self.assertIsNone(state["next"])
        self.assertEqual(state["rows"][0]["reason"], "context exhausted")

    def test_malformed_item_preserves_sibling_evidence(self):
        self.write("a")
        self.write("b")
        state = plan(self.snapshot(), REQ)
        for spans in ([[1]], [False], [[0, 20]]):
            renewed = advance(state, {"0": dict(covered(), status="partial", ranges=spans),
                                      "1": covered()})
            self.assertEqual(renewed["files"], {"a": "uncovered", "b": "covered"})
            self.assertEqual(renewed["rows"][0]["attempts"], 1)

    def test_capacity_reuse_and_last_chance_single_item(self):
        for cross in (False, True):
            for capacity in (1, 2, 3, 6, 12):
                with self.subTest(cross=cross, capacity=capacity):
                    self.files.clear()
                    chains = None
                    if cross:
                        chains = [f"callers/{i}" for i in range(114)]
                    else:
                        for i in range(120):
                            self.write(f"src/{i}", "x" * 1000)
                    state = plan(self.snapshot(), REQ, chains=chains)
                    counts = []
                    seen = set()
                    while state["next"] and (state["next"]["mode"] == "cross") == cross:
                        items = state["next"]["items"]
                        counts.append(len(items))
                        units = set(items) if cross else {
                            (r["path"], r["start"], r["end"]) for r in items.values()}
                        self.assertTrue(seen.isdisjoint(units))
                        if len(items) > capacity:
                            state = advance(state, {k: dict(status="uncovered", gap="capacity")
                                                    for k in items})
                        else:
                            seen.update(units)
                            state = advance(state)
                    if cross:
                        self.assertEqual(len(seen), 120)
                    else:
                        self.assertEqual(len({path for path, _, _ in seen}), 120)
                        self.assertEqual(sum(end - start for _, start, end in seen), 120000)
                        self.assertEqual(state["next"]["mode"], "cross")
                        state = advance(state)
                    self.assertEqual(state["coverage_status"], "covered")
                    if capacity <= 2:
                        # Only the initial probes can split files or fail on capacity.
                        self.assertLessEqual(len(seen), 120 if cross else 124)
                        self.assertLessEqual(len(counts) - len(seen), 3)
                        self.assertEqual(counts[:3], [12, 6, 1])
                    else:
                        self.assertLessEqual(len(counts), 120 // capacity + 5)

    def capacity_calls(self, sizes, accepts):
        self.files.clear()
        for i, size in enumerate(sizes):
            self.write(f"src/{i:04}", "x" * size)
        state = plan(self.snapshot(), REQ)
        calls = []
        while state["next"] and state["next"]["mode"] != "cross":
            items = state["next"]["items"]
            size = sum(r["end"] - r["start"] for r in items.values())
            calls.append(size)
            self.assertLess(len(calls), 500)
            if accepts(len(items), size, next(iter(items.values()))["path"]):
                state = advance(state)
            else:
                state = advance(state, {k: dict(status="uncovered", gap="capacity") for k in items})
        self.assertIsNone(state["stop"])
        self.assertEqual(state["next"]["mode"], "cross")
        self.assertEqual(sum(r["end"] - r["start"] for r in state["rows"]), sum(sizes))
        self.assertEqual(advance(state)["coverage_status"], "covered")
        return calls

    def test_single_probe_shrinks_bytes_after_multi_item_failure(self):
        calls = self.capacity_calls([4000] * 12, lambda n, size, path: size <= 3000)
        self.assertEqual(calls[:3], [48000, 24000, 2000])

    def test_final_capacity_retry_after_precise_progress(self):
        self.write("a", "x" * 1000)
        state = advance(plan(self.snapshot(), REQ), {"0": dict(status="uncovered", gap="capacity")})
        for i in range(2):
            state = advance(state, {str(i): dict(covered(), status="partial", gap="omitted",
                                                 ranges=[[i, i + 1]])})
        item, = state["next"]["items"].values()
        self.assertEqual((item["start"], item["end"], item["attempts"]), (2, 251, 3))
        self.assertEqual(advance(state, {})["stop"], "supplements_exhausted")
        for _ in range(4):
            state = advance(state)
        self.assertEqual(state["coverage_status"], "covered")

    def test_short_tail_probe_uses_actual_span(self):
        calls = self.capacity_calls([52000] + [4000] * 11,
                                    lambda n, size, path: size <= 3000 or n == 1 and size == BUDGET)
        self.assertEqual(calls[:4], [48000, 48000, 24000, 2000])

    def test_minimum_unit_retry_does_not_teach_bytes(self):
        for text in ("", "x"):
            self.write("a", text)
            self.write("b", "x" * BUDGET)
            state = advance(plan(self.snapshot(), REQ), {"0": dict(status="uncovered", gap="capacity")})
            state = advance(state)
            item, = state["next"]["items"].values()
            self.assertEqual((item["path"], item["end"]), ("b", BUDGET))

    def test_single_retry_smaller_than_inherited_limit(self):
        calls = self.capacity_calls([12000, 15000], lambda n, size, path: size <= 4000)
        self.assertEqual(calls[:3], [27000, 12000, 3000])

    def test_multi_item_failure_does_not_teach_byte_limit(self):
        calls = self.capacity_calls([4, 2, BUDGET], lambda n, size, path: n == 1)
        self.assertEqual(calls, [6, 3, 1, 2, BUDGET])

    def test_interleaved_sizes_share_module_capacity(self):
        for sizes in ([1000] * 12 + [1000, 1024] * 60, [1000] * 72 + [1024] * 60):
            calls = self.capacity_calls(sizes, lambda n, size, path: n <= 6)
            self.assertEqual(len(calls), 23)

    def test_learned_bytes_shrink_when_capacity_drops(self):
        calls = self.capacity_calls([BUDGET] * 6,
                                    lambda n, size, path: size <= (6000 if path == "src/0000" else 3000))
        self.assertEqual(calls[10:13], [6000, 3000, 3000])
        self.assertEqual(calls[11:], [3000] * 80)

    def test_capacity_scope_and_stops(self):
        for i in range(24):
            self.write(f"a/{i:02}", "x" * 1000)
            self.write(f"b/{i:02}", "x" * 1000)
        state = plan(self.snapshot(), REQ)
        def fail_capacity(s):
            return advance(s, {k: dict(status="uncovered", gap="capacity") for k in s["next"]["items"]})
        retry = fail_capacity(state)
        self.assertEqual(fail_capacity(fail_capacity(retry))["stop"], "no_progress")
        state = advance(advance(retry))
        self.assertEqual(len(state["next"]["items"]), 6)
        state = advance(advance(state))
        self.assertEqual(len(state["next"]["items"]), 12)
        self.assertTrue(all(r["path"].startswith("b/") for r in state["next"]["items"].values()))

    def test_mixed_capacity_receipt_still_gets_single_probe(self):
        for i in range(12):
            self.write(str(i), "a" * 1000)
        local = plan(self.snapshot(), REQ)
        self.files.clear()
        cross = plan(self.snapshot(), REQ, chains=[f"callers/{i}" for i in range(6)])
        for state in (local, cross):
            state = advance(state, {})
            keys = list(state["next"]["items"])
            state = advance(state, {k: dict(status="uncovered", gap="capacity") for k in keys[1:]})
            self.assertEqual(len(state["next"]["items"]), 1)
            self.assertEqual(advance(state, {})["stop"], "no_progress")

    def test_capacity_residuals_do_not_set_byte_budget(self):
        for name in "ab":
            self.write(name, "x" * BUDGET)
        for start in (1, 2):
            state = advance(plan(self.snapshot(), REQ), {
                "0": dict(covered(), status="partial", ranges=[[start, BUDGET - 1]])})
            state = advance(state, {k: dict(status="uncovered", gap="capacity")
                                    for k in state["next"]["items"]})
            for _ in range(start + 1):
                state = advance(state)
            item, = state["next"]["items"].values()
            self.assertEqual((item["path"], item["start"], item["end"]), ("b", 0, BUDGET))

    def test_partial_capacity_cut_cannot_teach_residual_size(self):
        for name in "ab":
            self.write(name, "x" * BUDGET)
        state = advance(plan(self.snapshot(), REQ), {"0": dict(status="uncovered", gap="capacity")})
        prefix, = state["next"]["items"].values()
        self.assertEqual(prefix["end"], BUDGET // 2)
        state = advance(state, {"0": dict(covered(), status="partial",
                                          ranges=[[2, prefix["end"] - 1]])})
        for size in (2, 1, BUDGET // 2):
            item, = state["next"]["items"].values()
            self.assertEqual(item["end"] - item["start"], size)
            state = advance(state)
        item, = state["next"]["items"].values()
        self.assertEqual((item["path"], item["start"], item["end"]), ("b", 0, BUDGET))

    def test_capacity_large_intervals_keep_full_partition(self):
        self.write("large", "x" * (BUDGET - 2))
        self.write("next", "x" * BUDGET)
        state = plan(self.snapshot(), REQ)
        sizes = []
        while state["next"] and state["next"]["mode"] != "cross":
            items = state["next"]["items"]
            size = sum(r["end"] - r["start"] for r in items.values())
            sizes.append(size)
            self.assertLess(len(sizes), 25)  # short tails must not shrink later batches
            if size > 6000:
                state = advance(state, {k: dict(status="uncovered", gap="capacity") for k in items})
            else:
                state = advance(state)
        self.assertEqual(sizes[:3], [47998, 23999, 5999])
        self.assertTrue(all(n <= 6000 for n in sizes[2:]))
        self.assertEqual(sum(r["end"] - r["start"] for r in state["rows"]), 2 * BUDGET - 2)
        self.assertEqual(advance(state)["coverage_status"], "covered")

    def test_cross_capacity_shrinks_and_finishes_all_chains(self):
        self.write("large", "x" * (BUDGET + 1))
        state = advance(advance(plan(self.snapshot(), REQ)))
        state = plan(state["snapshot"], REQ, state, chains=[f"callers/{i}" for i in range(12)])
        rows = state["rows"]
        done = set()
        for count in (12, 6, 3, 1):
            items = state["next"]["items"]
            self.assertEqual(len(items), count)
            self.assertTrue(done.isdisjoint(items))
            results = {k: dict(status="uncovered", gap="capacity") for k in items}
            if count in (6, 1):
                key = next(iter(items))
                results[key] = covered()
                done.add(key)
            state = advance(state, results)
        while state["next"]:
            items = state["next"]["items"]
            self.assertTrue(done.isdisjoint(items))
            done.update(items)
            state = advance(state)
        self.assertEqual(len(done), 18)
        self.assertEqual(state["rows"], rows)
        self.assertEqual(state["coverage_status"], "covered")

    def test_cross_omissions_keep_reduced_capacity_after_progress(self):
        state = plan(self.snapshot(), REQ, chains=[f"callers/{i}" for i in range(12)])
        state = advance(state, {})
        retry = state["next"]["items"]
        self.assertEqual(len(retry), 6)
        key = next(iter(retry))
        state = advance(state, {key: covered()})
        self.assertEqual(len(state["next"]["items"]), 6)
        self.assertNotIn(key, state["next"]["items"])

    def test_cross_no_progress_halves_actual_assignment_and_stops(self):
        state = plan(self.snapshot(), REQ)
        for count in (6, 3, 1):
            self.assertEqual(len(state["next"]["items"]), count)
            state = advance(state, {})
        self.assertEqual(state["stop"], "no_progress")
        self.assertIsNone(state["next"])

    def test_cross_exhaustion_stops_before_switching_capacity(self):
        state = advance(plan(self.snapshot(), REQ), {
            "shared": covered(), "permissions": dict(status="uncovered", gap="capacity")})
        for key in ("data", "transactions", "callers"):
            state = advance(state, {key: covered()})
        self.assertEqual(state["cross"]["rules"]["attempts"], 4)
        self.assertEqual(state["cross"]["permissions"]["attempts"], 1)
        self.assertEqual(state["stop"], "supplements_exhausted")
        self.assertIsNone(state["next"])

    def test_cli_rejects_explicit_null(self):
        with tempfile.TemporaryDirectory() as directory:
            snapshot = Path(directory) / "snapshot.json"
            snapshot.write_text(json.dumps(self.snapshot()))
            invalid = Path(directory) / "null.json"
            invalid.write_text("null")
            cmd = [sys.executable, "-B", str(Path(__file__).with_name("review_coverage.py")),
                   str(snapshot), REQ]
            previous = Path(directory) / "previous.json"
            previous.write_bytes(subprocess.check_output(cmd))
            for args in (["--previous", invalid], ["--previous", previous, "--report", invalid]):
                with self.subTest(args=args):
                    result = subprocess.run(cmd + args, capture_output=True, text=True)
                    self.assertEqual(result.returncode, 2)
                    self.assertIn("null", result.stderr)
                    self.assertEqual(result.stdout, "")

    def test_cross_batch_limit_and_strict_endpoints(self):
        state = plan(self.snapshot(), REQ)
        chains = [f"callers/{i}" for i in range(24)]
        state = plan(state["snapshot"], REQ, state, chains=chains)
        self.assertEqual(len(state["next"]["items"]), 12)
        for span in ([False, True], [0.0, 1.0]):
            invalid = advance(state, {"shared": dict(covered(), ranges=[span])})
            self.assertEqual(invalid["cross"]["shared"]["status"], "uncovered")
            self.assertEqual(invalid["cross"][chains[-1]]["attempts"], 0)
        for count in (12, 12, 6):
            self.assertEqual(len(state["next"]["items"]), count)
            state = advance(state)
        self.assertEqual(state["coverage_status"], "covered")

    def test_revert_invalidation_and_repair_budget(self):
        self.write("new")
        snap = self.snapshot()
        completed = advance(plan(snap, REQ))
        renewed = plan(snap, REQ, completed, impact=["new"])
        self.assertEqual(renewed["next"]["mode"], "cumulative")
        partial = advance(renewed, {"0": dict(covered(), ranges=[[0, 1]])})
        self.assertEqual(partial["coverage_status"], "uncovered")
        self.write("new", "changed")
        repaired = plan(self.snapshot(), REQ, completed, impact=[])
        retry = advance(advance(repaired, {}), {})
        self.assertEqual(retry["stalled"], 1)
        self.assertEqual(retry["next"]["mode"], "batch")

    def test_repeated_drift_and_incomplete_manifest(self):
        self.write("new")
        state = plan(self.snapshot(), REQ)
        self.assertRaises(ValueError, plan, state["snapshot"], REQ, dict(state, rows=[]))
        self.write("new", "v2")
        state = advance(state, snapshot=self.snapshot(), impact=[])
        self.write("new", "v3")
        state = advance(state, snapshot=self.snapshot(), impact=[])
        self.assertEqual(state["stop"], "unstable_snapshot")
        self.assertIsNone(state["next"])

    def test_unlocalized_large_gap_shrinks_without_losing_bytes(self):
        self.write("large", "x" * (2 * BUDGET))
        state = plan(self.snapshot(), REQ)
        for size in (BUDGET // 2, BUDGET // 4):
            state = advance(state, {})
            (item,) = state["next"]["items"].values()
            self.assertEqual((item["start"], item["end"]), (0, size))
        while state["next"]:
            state = advance(state)
        self.assertEqual(state["coverage_status"], "covered")
        self.assertEqual(sum(r["end"] - r["start"] for r in state["rows"]), 2 * BUDGET)

    def test_batch_small_omissions_by_module(self):
        for i in range(12):
            self.write(f"file{i:02}")
        state = plan(self.snapshot(), REQ, modules={f"file{i:02}": str(i // 6) for i in range(12)})
        state = advance(state, {"0": covered()})
        for count in (5, 6):
            items = state["next"]["items"]
            self.assertEqual(len(items), count)
            self.assertEqual({r["attempts"] for r in items.values()}, {1})
            self.assertNotIn("0", items)
            state = advance(state)
        self.assertEqual(state["next"]["mode"], "cross")

    def test_chain_scope_survives_full_invalidation(self):
        self.write("one")
        state = advance(plan(self.snapshot(), REQ), {})
        while state["next"]["mode"] != "cross":
            state = advance(state)
        state = plan(state["snapshot"], REQ, state, chains=["callers/save", "callers/import"])
        state = advance(state)
        self.write("one", "changed")
        state = plan(self.snapshot(), REQ, state, impact=[])
        state = advance(state)
        self.assertEqual(state["next"]["mode"], "cross")
        state = advance(state, {k: covered() for k in state["next"]["items"] if "/" not in k})
        self.assertEqual(state["coverage_status"], "partial")
        self.assertEqual(set(state["next"]["items"]), {"callers/save", "callers/import"})
        self.assertEqual(advance(state)["coverage_status"], "covered")

    def test_intermittent_drift_cannot_cycle_forever(self):
        for i in range(25):
            self.write(f"file{i:02}")
        state = plan(self.snapshot(), REQ)
        for i in range(3):
            state = advance(state)
            self.write("file00", str(i))
            state = advance(state, snapshot=self.snapshot(), impact=[])
        self.assertEqual(state["stop"], "unstable_snapshot")

    def test_context_only_callers_do_not_spread_invalidation(self):
        for name in ("a", "b", "shared", "test"):
            self.write(name, "x" * 4000)
        state = advance(plan(self.snapshot(), REQ), {
            "0": dict(covered("shared", "test"), depends_on=["shared"]),
            "1": dict(covered("shared", "test"), depends_on=["shared"]),
            "2": dict(covered("a", "b"), depends_on=[]),
            "3": dict(covered("a", "b"), depends_on=["a", "b"]),
        })
        leaf = plan(state["snapshot"], REQ, state, impact=["a"])
        self.assertEqual({r["path"] for r in leaf["next"]["items"].values()}, {"a", "test"})
        shared = plan(state["snapshot"], REQ, state, impact=["shared"])
        self.assertEqual(shared["coverage_status"], "uncovered")

    def test_empty_diff_counts_verified_cross_checks(self):
        state = plan(self.snapshot(), REQ)
        self.assertEqual(state["coverage_status"], "uncovered")
        state = advance(state, {"shared": covered()})
        self.assertEqual(state["coverage_status"], "partial")
        self.assertNotIn("shared", state["next"]["items"])
        self.assertEqual(advance(state)["coverage_status"], "covered")

    def test_drift_before_first_receipt_keeps_small_review_single(self):
        self.write("a")
        self.write("b")
        state = plan(self.snapshot(), REQ)
        self.write("b", "changed")
        state = advance(state, snapshot=self.snapshot(), impact=[])
        self.assertEqual(state["next"]["mode"], "cumulative")
        self.assertEqual(advance(state)["coverage_status"], "covered")

    def test_unrelated_drift_preserves_stalled_supplements(self):
        self.write("a")
        self.write("b")
        state = advance(plan(self.snapshot(), REQ), {"1": covered()})
        state = advance(state, {})
        self.assertEqual(state["stalled"], 1)
        self.write("b", "changed")
        state = advance(state, snapshot=self.snapshot(), impact=[])
        self.assertEqual(advance(state, {})["stop"], "no_progress")

    def test_small_repair_uses_one_complete_review(self):
        self.write("a")
        self.write("b")
        initial = advance(plan(self.snapshot(), REQ))
        self.write("a", "changed")
        review = plan(self.snapshot(), REQ, initial, impact=[])
        self.assertEqual(review["next"]["mode"], "cumulative")
        self.assertEqual(len(review["next"]["items"]), 2)
        self.assertEqual(advance(review)["coverage_status"], "covered")
        self.assertNotEqual(advance(review, {})["coverage_status"], "covered")

    def test_extra_items_only_with_small_total(self):
        for i in range(24):
            self.write(str(i), "a" * 500)
        self.assertEqual(plan(self.snapshot(), REQ)["next"]["mode"], "cumulative")
        self.write("0", "a" * 12000)
        self.assertEqual(len(plan(self.snapshot(), REQ)["next"]["items"]), 12)

    def test_reuse_only_independent_explicit_cross_evidence(self):
        self.write("a", "x" * BUDGET)
        self.write("b")
        state = advance(advance(plan(self.snapshot(), REQ)))
        state = plan(state["snapshot"], REQ, state, chains=["callers/a", "callers/b"])
        checks = {k: dict(covered("b"), depends_on=["b"]) for k in state["next"]["items"]}
        checks["callers/a"] = dict(covered("a"), depends_on=["./a"])
        checks["permissions"] = covered("b")
        checks["transactions"] = dict(covered(), depends_on=[])
        complete = advance(state, checks)
        self.write("a", "changed")
        renewed = advance(plan(self.snapshot(), REQ, complete, impact=[]))
        self.assertEqual(set(renewed["next"]["items"]),
                         {"callers", "rules", "permissions", "transactions", "callers/a"})
        self.assertEqual(renewed["cross"]["callers/b"], complete["cross"]["callers/b"])
        self.assertEqual(advance(renewed)["coverage_status"], "covered")
        self.write("c")
        added = plan(self.snapshot(), REQ, complete, impact=[])
        self.assertTrue(all(r["status"] == "uncovered" for r in added["cross"].values()))

    def test_precise_gap_keeps_capacity_unless_exhausted(self):
        self.write("a", "x" * BUDGET)
        initial = plan(self.snapshot(), REQ)
        partial = dict(covered(), status="partial", ranges=[[0, 100]])
        for reason, end in (("omitted", BUDGET), ("capacity", 24100)):
            state = advance(initial, {"0": dict(partial, gap=reason)})
            item, = state["next"]["items"].values()
            self.assertEqual((item["start"], item["end"]), (100, end))

    def test_omitted_siblings_share_one_retry_only_with_progress(self):
        for i in range(12):
            self.write(str(i))
        state = plan(self.snapshot(), REQ)
        results = {k: dict(status="uncovered", gap="omitted") for k in state["next"]["items"]}
        results["0"] = covered()
        state = advance(state, results)
        self.assertEqual(len(state["next"]["items"]), 11)
        del results["0"]
        state = advance(state, results)
        self.assertLess(len(state["next"]["items"]), 11)

    def test_cross_retry_survives_unrelated_drift(self):
        self.write("a", "x" * BUDGET)
        self.write("b")
        state = advance(advance(plan(self.snapshot(), REQ)))
        state = plan(state["snapshot"], REQ, state, chains=["callers/a"])
        state = advance(state, {key: covered() for key in state["next"]["items"] if key != "callers/a"})
        state = advance(state, {})
        self.write("b", "changed")
        state = advance(state, snapshot=self.snapshot(), impact=[])
        self.assertEqual(state["cross"]["callers/a"]["attempts"], 2)
        self.assertEqual(state["stalled"], 1)
        state = advance(state)
        self.assertIn("rules", state["next"]["items"])
        self.assertNotIn("callers/a", state["next"]["items"])
        state = advance(state)
        self.assertEqual(list(state["next"]["items"]), ["callers/a"])
        self.assertEqual(state["next"]["items"]["callers/a"]["attempts"], 2)
        state = advance(state, {})
        self.assertEqual(advance(state, {})["stop"], "no_progress")

    def test_slow_progress_has_bound(self):
        self.write("new", "0123456789")
        state = plan(self.snapshot(), REQ)
        for i in range(4):
            state = advance(state, {str(i): dict(covered(), status="partial", ranges=[[i, i + 1]])})
        self.assertEqual(state["stop"], "supplements_exhausted")
        self.assertIsNone(state["next"])


class ParallelCoverage(unittest.TestCase):
    def snapshot(self, files, version="first"):
        return dict(
            snapshot_contract="git-cumulative-diff-sha256-v1", project_root="/fixture",
            baseline_tree="base", head="head", diff_hash=version, changed_paths=sorted(files),
            committed_paths=[], staged_paths=[], unstaged_paths=[], untracked_paths=list(files),
            inventory=[dict(path=p, layer="untracked", size=n, digest=f"{p}-{n}")
                       for p, n in files.items()],
        )

    def receipt(self, task, results=None, source=None):
        if results is None:
            results = {}
            for key, row in task["items"].items():
                results[key] = dict(covered(), depends_on=[])
                if "path" in row:
                    results[key]["ranges"] = [[row["start"], row["end"]]]
        return dict(task=task, results=results, source=source or task["id"], associations_complete=True)

    def accept(self, state, task, **kwargs):
        return plan(state["snapshot"], REQ, state, self.receipt(task), **kwargs)

    def test_cli_defaults_to_four_and_accepts_one(self):
        snap = self.snapshot({f"module{i}/file": 25000 for i in range(5)})
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "snapshot.json"
            path.write_text(json.dumps(snap))
            cmd = [sys.executable, str(Path(__file__).with_name("review_coverage.py")),
                   str(path), REQ]
            for flags, jobs in (([], 4), (["--jobs", "1"], 1)):
                state = json.loads(subprocess.check_output(cmd + flags))
                self.assertEqual(len(state["assignments"]), jobs)

    def test_parallel_progress_is_independent_of_receipt_order(self):
        snap = self.snapshot({path: 30000 for path in "abc"})
        wave = plan(snap, REQ, jobs=4)
        for task in wave["assignments"]:
            wave = plan(snap, REQ, wave, self.receipt(task, {}))
        tasks = wave["assignments"]
        self.assertGreaterEqual(len(tasks), 3)
        for any_progress in (True, False):
            reports = [self.receipt(task, None if any_progress and i == 0 else {})
                       for i, task in enumerate(tasks)]
            outcomes = []
            for receipts in itertools.permutations(reports):
                state = wave
                for receipt in receipts[:-1]:
                    state = plan(snap, REQ, state, receipt)
                    self.assertIsNone(state["stop"])
                    # Persist each receipt just as the orchestration CLI does.
                    state = json.loads(json.dumps(state))
                state = plan(snap, REQ, state, receipts[-1])
                self.assertEqual(state["stop"], None if any_progress else "no_progress")
                outcomes.append((state["rows"], state["next"], state["stalled"]))
            self.assertTrue(all(outcome == outcomes[0] for outcome in outcomes))

    def test_four_jobs_and_serial_cover_same_partition(self):
        snap = self.snapshot({f"module{i}/file": 25000 for i in range(9)})
        for jobs in (1, 4):
            state = plan(snap, REQ, jobs=jobs)
            self.assertEqual(len(state["assignments"]), jobs)
            seen = set()
            while tasks := state["assignments"]:
                self.assertLessEqual(len(tasks), jobs)
                for task in reversed(tasks):
                    self.assertFalse(seen.intersection(task["items"]))
                    seen.update(task["items"])
                    state = self.accept(state, task)
            self.assertEqual(len(seen), 15)
            self.assertEqual(state["coverage_status"], "covered")

    def test_backfill_skips_large_interval_without_losing_it(self):
        snap = self.snapshot({"group/a": 21000, "group/b": 30000, "group/c": 20000})
        state = plan(snap, REQ, jobs=4)
        first, second = state["assignments"]
        self.assertEqual({r["path"] for r in first["items"].values()}, {"group/a", "group/c"})
        self.assertEqual({r["path"] for r in second["items"].values()}, {"group/b"})
        state = self.accept(self.accept(state, second), first)
        self.assertEqual(state["next"]["mode"], "cross")

    def test_small_diff_only_one_cumulative_call(self):
        state = plan(self.snapshot({"front/a": 300, "back/b": 500}), REQ, jobs=4)
        task, = state["assignments"]
        self.assertEqual(task["mode"], "cumulative")
        self.assertEqual(self.accept(state, task)["coverage_status"], "covered")

    def test_partial_followup_only_assigns_remaining_bytes(self):
        state = plan(self.snapshot({"a": 500, "b": 400}), REQ, jobs=4)
        task = state["next"]
        report = self.receipt(task)
        key = next(iter(task["items"]))
        report["results"][key].update(status="partial", ranges=[[0, 100]], gap="omitted")
        state = plan(state["snapshot"], REQ, state, report)
        row, = state["next"]["items"].values()
        self.assertEqual((row["path"], row["start"], row["end"], row["attempts"]), ("a", 100, 500, 1))

    def test_out_of_order_partial_does_not_shift_other_task_ids(self):
        snap = self.snapshot({"a": 30000, "b": 30000, "c": 30000})
        state = plan(snap, REQ, jobs=4)
        first, second, third = state["assignments"]
        report = self.receipt(first)
        key, = first["items"]
        report["results"][key].update(status="partial", ranges=[[10, 20]], gap="omitted")
        state = plan(snap, REQ, state, report)
        state = self.accept(state, third)
        self.assertRaises(ValueError, self.accept, state, third)
        wrong = dict(second, hash="other")
        self.assertRaises(ValueError, self.accept, state, wrong)
        report = self.receipt(second)
        report["results"][next(iter(second["items"]))]["ranges"] = [[0, 30001]]
        self.assertRaises(ValueError, plan, snap, REQ, state, report)
        state = self.accept(state, second)
        self.assertEqual({(r["start"], r["end"]) for r in state["next"]["items"].values()},
                         {(0, 10), (20, 30000)})

    def test_denial_and_resume_preserve_other_inflight_evidence(self):
        snap = self.snapshot({"a": 30000, "b": 30000})
        state = plan(snap, REQ, jobs=4)
        denied, launched = state["assignments"]
        paused = plan(snap, REQ, state, dispatch="pause")
        self.assertIsNone(paused["next"])
        paused = self.accept(paused, launched)
        self.assertIsNone(paused["next"])
        self.assertEqual(paused["assignments"], [denied])
        saved = json.loads(json.dumps(paused))
        resumed = plan(snap, REQ, saved, dispatch="resume")
        self.assertEqual(resumed["next"], denied)
        self.assertEqual(self.accept(resumed, denied)["next"]["mode"], "cross")

    def test_drift_rejects_pending_receipts_and_keeps_retry_attempt(self):
        snap = self.snapshot({"a": 30000, "b": 30000})
        state = plan(snap, REQ, jobs=4)
        first, second = state["assignments"]
        state = plan(snap, REQ, state, self.receipt(first, {}))
        state = self.accept(state, second)
        stale = state["next"]
        self.assertEqual(next(iter(stale["items"].values()))["attempts"], 1)
        changed = self.snapshot({"a": 31000, "b": 30000}, version="second")
        renewed = plan(changed, REQ, state, impact=[], report={})
        self.assertEqual(renewed["files"], {"a": "uncovered", "b": "covered"})
        self.assertEqual(next(iter(renewed["next"]["items"].values()))["attempts"], 1)
        self.assertRaises(ValueError, self.accept, renewed, stale)

    def test_changed_dependency_invalidates_only_conclusions(self):
        files = {"app/a": 25000, "app/b": 25000, "lib/shared": 25000}
        snap = self.snapshot(files)
        state = plan(snap, REQ, jobs=4)
        for task in state["assignments"]:
            report = self.receipt(task)
            for key, row in task["items"].items():
                if row["path"].startswith("app"):
                    report["results"][key]["related"] = ["lib/shared"]
                if row["path"] == "app/a":
                    report["results"][key]["depends_on"] = ["lib/shared"]
            state = plan(snap, REQ, state, report)
        state = self.accept(state, state["next"])
        renewed = plan(self.snapshot(dict(files, **{"lib/shared": 25001}), "repair"),
                       REQ, state, impact=[])
        self.assertEqual(renewed["files"],
                         {"app/a": "uncovered", "app/b": "covered", "lib/shared": "uncovered"})
        self.assertIn("dependency", renewed["invalidation"]["app/a"])


if __name__ == "__main__":
    unittest.main()
