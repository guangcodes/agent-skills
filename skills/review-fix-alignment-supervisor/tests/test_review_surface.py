import importlib.util
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


SCRIPT_PATH = Path(__file__).parents[1] / "scripts" / "screen-review-surface.py"
SPEC = importlib.util.spec_from_file_location("alignment_review_surface", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
SURFACE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SURFACE)


class ReviewSurfaceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name) / "repo"
        self.root.mkdir()
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        subprocess.run(
            ["git", "-C", str(self.root), "config", "user.email", "test@example.com"],
            check=True,
        )
        subprocess.run(
            ["git", "-C", str(self.root), "config", "user.name", "Test"],
            check=True,
        )
        (self.root / "source.py").write_text("before\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(self.root), "add", "source.py"], check=True)
        subprocess.run(
            ["git", "-C", str(self.root), "commit", "-qm", "base"],
            check=True,
        )
        self.baseline_tree = subprocess.run(
            ["git", "-C", str(self.root), "rev-parse", "HEAD^{tree}"],
            text=True,
            capture_output=True,
            check=True,
        ).stdout.strip()

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def git(self, *args: str) -> str:
        return SURFACE.run_git(self.root, *args).decode().strip()

    def test_screened_deletion_rejects_new_descendant_before_patch_read(self) -> None:
        source = self.root / "source.py"
        source.unlink()
        self.git("add", "-u")
        paths = SURFACE.collect_workspace_paths(self.root, self.baseline_tree)
        self.assertEqual(paths["staged_paths"], ["source.py"])
        source.mkdir()
        (source / "child").write_text("unscreened\n")
        self.git("add", ".")

        with patch.object(SURFACE, "run_git", wraps=SURFACE.run_git) as git:
            with self.assertRaisesRegex(ValueError, "screened diff paths changed"):
                SURFACE.compute_workspace_digest(self.root, paths)
        for call in git.call_args_list:
            if "diff" in call.args:
                self.assertIn("--name-only", call.args)

    def test_staged_patch_uses_index_from_path_check_even_if_live_index_changes(self) -> None:
        source = self.root / "source.py"
        source.unlink()
        self.git("add", "-u")
        paths = SURFACE.collect_workspace_paths(self.root, self.baseline_tree)
        expected = SURFACE.compute_workspace_digest(self.root, paths)
        run_git = SURFACE.run_git

        def change_after_check(root, *args, **kwargs):
            result = run_git(root, *args, **kwargs)
            if "--name-only" in args:
                source.mkdir()
                (source / "child").write_text("unscreened\n")
                run_git(root, "add", ".")
            return result

        with patch.object(SURFACE, "run_git", side_effect=change_after_check):
            self.assertEqual(SURFACE.compute_workspace_digest(self.root, paths), expected)
        self.assertTrue((source / "child").exists())

    def test_committed_patch_uses_screened_head(self) -> None:
        source = self.root / "source.py"
        source.write_text("screened\n")
        self.git("commit", "-qam", "screened")
        paths = SURFACE.collect_workspace_paths(self.root, self.baseline_tree)
        expected = SURFACE.compute_workspace_digest(self.root, paths)
        source.write_text("unscreened\n")
        self.git("commit", "-qam", "drift")
        self.assertEqual(SURFACE.compute_workspace_digest(self.root, paths), expected)

    def test_gitlinks_use_literal_changed_paths_in_index_and_both_trees(self) -> None:
        oid = self.git("rev-parse", "HEAD")
        changed = [":old[*]", "mid?", "new*"]
        for name in (changed[0], "new-untouched"):
            self.git("update-index", "--add", "--cacheinfo", f"160000,{oid},{name}")
        baseline = self.git("write-tree")
        self.git("update-index", "--force-remove", "--", changed[0])
        self.git("update-index", "--add", "--cacheinfo", f"160000,{oid},{changed[1]}")
        self.git("commit", "-qm", "middle")
        head = self.git("rev-parse", "HEAD")
        self.git("update-index", "--force-remove", "--", changed[1])
        self.git("update-index", "--add", "--cacheinfo", f"160000,{oid},{changed[2]}")
        self.assertEqual(SURFACE.tracked_gitlink_paths(self.root, baseline, head, changed), changed)
        with patch.object(SURFACE, "run_git") as git:
            self.assertEqual(SURFACE.tracked_gitlink_paths(self.root, baseline, head, []), [])
            git.assert_not_called()

    def test_accepts_ordinary_changed_source(self) -> None:
        (self.root / "source.py").write_text("after\n", encoding="utf-8")

        result = SURFACE.screen_review_surface(self.root, self.baseline_tree)

        self.assertEqual(result["screening_status"], "safe")
        self.assertEqual(result["changed_paths"], ["source.py"])

    def test_blocks_sensitive_tracked_and_untracked_paths(self) -> None:
        tracked_secret = self.root / ".env.local"
        tracked_secret.write_text("before\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(self.root), "add", ".env.local"], check=True)
        subprocess.run(
            ["git", "-C", str(self.root), "commit", "-qm", "tracked secret fixture"],
            check=True,
        )
        tracked_baseline = subprocess.run(
            ["git", "-C", str(self.root), "rev-parse", "HEAD^{tree}"],
            text=True,
            capture_output=True,
            check=True,
        ).stdout.strip()
        tracked_secret.write_text("after\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "sensitive changed path"):
            SURFACE.screen_review_surface(self.root, tracked_baseline)
        tracked_secret.write_text("before\n", encoding="utf-8")

        for relative in (
            "client-secret.pem",
            "cookies.json",
            "api_keys.json",
            "apikeys.json",
            "access_key.json",
            "access_keys.json",
            "accessKey.json",
            "private_keys.json",
            "server.pem.bak",
            "id_rsa.old",
        ):
            with self.subTest(relative=relative):
                candidate = self.root / relative
                candidate.write_text("placeholder\n", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "sensitive changed path"):
                    SURFACE.screen_review_surface(self.root, tracked_baseline)
                candidate.unlink()

    def test_blocks_special_untracked_files(self) -> None:
        (self.root / "ordinary-link").symlink_to(self.root / "source.py")

        with self.assertRaisesRegex(ValueError, "unsafe untracked file type"):
            SURFACE.screen_review_surface(self.root, self.baseline_tree)

    def test_blocks_changed_tracked_symlink_before_reading_it(self) -> None:
        outside = Path(self.temp_dir.name) / "outside-credential.txt"
        outside.write_text("secret\n", encoding="utf-8")
        tracked = self.root / "source.py"
        tracked.unlink()
        tracked.symlink_to(outside)

        with self.assertRaisesRegex(ValueError, "unsafe tracked worktree file type"):
            SURFACE.screen_review_surface(self.root, self.baseline_tree)

    def test_includes_committed_paths_and_binds_the_snapshot_hash(self) -> None:
        (self.root / "source.py").write_text("committed\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(self.root), "add", "source.py"], check=True)
        subprocess.run(
            ["git", "-C", str(self.root), "commit", "-qm", "feature"],
            check=True,
        )

        result = SURFACE.screen_review_surface(self.root, self.baseline_tree)

        self.assertEqual(result["committed_paths"], ["source.py"])
        self.assertEqual(result["changed_paths"], ["source.py"])
        self.assertEqual(
            result["snapshot_contract"],
            "git-cumulative-diff-sha256-v1",
        )
        self.assertEqual(len(result["diff_hash"]), 64)


if __name__ == "__main__":
    unittest.main()
