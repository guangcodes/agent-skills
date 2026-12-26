import errno
import importlib.util
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


SCRIPT_PATH = Path(__file__).parents[1] / "scripts" / "supervisor-state.py"
SPEC = importlib.util.spec_from_file_location("supervisor_state_matrix", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
SUPERVISOR_STATE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SUPERVISOR_STATE)


class SensitivePathMatrixTests(unittest.TestCase):
    def test_path_semantics_matrix(self) -> None:
        cases = {
            ".env/config.yaml": True,
            "backup/.env.production/config.yaml": True,
            ".npmrc.local": True,
            ".netrc.backup": True,
            "auth.json.old": True,
            "home/.config/gh/hosts.yml": True,
            "backup/.docker/config.json": True,
            "backup/.docker/config.json.backup": True,
            "home/.kube/config.backup": True,
            "tokens.json": True,
            "access_tokens.json": True,
            "accessToken.json": True,
            "session_tokens.txt": True,
            "refresh_token_backup.json": True,
            "client_secret.txt": True,
            "clientSecret.txt": True,
            "APIKey.json": True,
            "APIKeys.json": True,
            "apikeys.json": True,
            "access_key.json": True,
            "access_keys.json": True,
            "accessKey.json": True,
            "private_keys.json": True,
            "password_backup.json": True,
            "secret_old.txt": True,
            "server.pem.bak": True,
            "id_rsa.old": True,
            "credentials/prod.json": True,
            "src/tokenizer.py": False,
            "src/token_bucket.py": False,
            "src/secret_parser.py": False,
            "docs/cookie_policy.md": False,
        }

        for relative, sensitive in cases.items():
            with self.subTest(relative=relative):
                reason = SUPERVISOR_STATE.sensitive_path_reason(relative)
                self.assertEqual(reason is not None, sensitive)


class UntrackedFileTypeMatrixTests(unittest.TestCase):
    def test_only_regular_files_are_reviewable(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            regular = root / "regular.txt"
            regular.write_text("safe\n", encoding="utf-8")
            directory = root / "directory"
            directory.mkdir()
            symlink = root / "symlink"
            symlink.symlink_to(regular)
            fifo = root / "fifo"
            os.mkfifo(fifo)
            cases = {
                "regular.txt": False,
                "directory": True,
                "symlink": True,
                "fifo": True,
            }
            for relative, rejected in cases.items():
                with self.subTest(relative=relative):
                    reason = SUPERVISOR_STATE.untracked_file_reason(root, relative)
                    self.assertEqual(reason is not None, rejected)

    def test_file_mode_matrix_rejects_all_special_types(self) -> None:
        cases = {
            stat.S_IFREG | 0o600: False,
            stat.S_IFDIR | 0o700: True,
            stat.S_IFLNK | 0o777: True,
            stat.S_IFIFO | 0o600: True,
            stat.S_IFSOCK | 0o600: True,
            stat.S_IFCHR | 0o600: True,
            stat.S_IFBLK | 0o600: True,
        }

        for mode, rejected in cases.items():
            with self.subTest(mode=mode):
                reason = SUPERVISOR_STATE.untracked_mode_reason(mode)
                self.assertEqual(reason is not None, rejected)


class ScreenedDiffMatrixTests(unittest.TestCase):
    def test_diff_read_is_bounded_to_literal_screened_paths(self) -> None:
        paths = ["src/ordinary.py", ":config"]
        with patch.object(
            SUPERVISOR_STATE,
            "run_git",
            side_effect=[b".git/index\n", b":config\0src/ordinary.py\0", b"screened diff"],
        ) as run_git:
            result = SUPERVISOR_STATE.read_screened_diff(
                SCRIPT_PATH.parent,
                ("diff", "--cached", "--no-renames", "--binary", "abc123"),
                paths,
            )

        self.assertEqual(result, b"screened diff")
        _, names, diff = run_git.call_args_list
        self.assertIn("--name-only", names.args)
        self.assertEqual(names.kwargs["index"], diff.kwargs["index"])
        self.assertFalse(diff.kwargs["index"].exists())
        run_git.assert_called_with(
            SCRIPT_PATH.parent,
            "diff",
            "--cached",
            "--no-renames",
            "--binary",
            "abc123",
            "--",
            ":(literal)src/ordinary.py",
            ":(literal):config",
            index=names.kwargs["index"],
        )

    def test_empty_screened_path_set_never_reads_a_live_diff(self) -> None:
        with patch.object(SUPERVISOR_STATE, "run_git") as run_git:
            result = SUPERVISOR_STATE.read_screened_diff(
                Path("/repo"),
                ("diff", "--no-renames", "--binary"),
                [],
            )

        self.assertEqual(result, b"")
        run_git.assert_not_called()


class GitPathSnapshotTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.git("init", "-q")
        self.git("config", "user.name", "Test")
        self.git("config", "user.email", "test@example.org")
        self.core = self.root / "core"
        self.core.write_text("base\n")
        self.git("add", ".")
        self.git("commit", "-qm", "base")

    def git(self, *args):
        return SUPERVISOR_STATE.run_git(self.root, *args).decode().strip()

    def test_commit_during_final_path_collection_invalidates_snapshot(self):
        self.core.write_text("staged\n")
        self.git("add", "core")
        paths = SUPERVISOR_STATE.collect_workspace_paths(self.root)
        current_head = SUPERVISOR_STATE.current_head

        def read_head(root):
            head = current_head(root)
            if reads.call_count == 2:  # Final collection, after both digests.
                self.git("commit", "-qm", "commit staged contents")
            return head

        with patch.object(SUPERVISOR_STATE, "current_head", side_effect=read_head) as reads:
            with self.assertRaisesRegex(ValueError, "workspace contents changed"):
                SUPERVISOR_STATE.compute_workspace_hash(self.root, paths)

    def test_alternate_index_keeps_trailing_newline(self):
        with patch.dict(os.environ, GIT_INDEX_FILE=str(self.root / ".git" / "alternate\n")):
            self.git("read-tree", "HEAD")
            self.core.write_text("staged\n")
            self.git("add", "core")
            args = ("diff", "--cached", "--no-renames", self.git("rev-parse", "HEAD"))
            patch_bytes = SUPERVISOR_STATE.read_screened_diff(self.root, args, ["core"])
            self.assertEqual(patch_bytes, SUPERVISOR_STATE.run_git(self.root, *args, "--", "core"))

    def test_committed_patch_is_pinned_until_snapshot_rejects_head_drift(self):
        baseline = self.git("rev-parse", "HEAD^{tree}")
        self.core.write_text("screened\n")
        self.git("commit", "-qam", "screened")
        paths = SUPERVISOR_STATE.collect_workspace_paths(self.root, baseline)
        original = SUPERVISOR_STATE.compute_workspace_digest(self.root, paths)
        self.core.unlink()
        self.core.mkdir()
        (self.core / "child").write_text("unscreened\n")
        self.git("add", ".")
        self.git("commit", "-qm", "drift")
        self.assertEqual(SUPERVISOR_STATE.compute_workspace_digest(self.root, paths), original)
        with self.assertRaisesRegex(ValueError, "workspace paths changed"):
            SUPERVISOR_STATE.compute_workspace_hash(self.root, paths)

    def test_screened_deletion_cannot_read_new_descendant_patch(self):
        self.core.unlink()
        self.git("add", "-u")
        paths = SUPERVISOR_STATE.collect_workspace_paths(self.root)
        self.assertEqual(paths["staged_paths"], ["core"])
        self.core.mkdir()
        (self.core / "child").write_text("unscreened\n")
        self.git("add", ".")
        with patch.object(SUPERVISOR_STATE, "run_git", wraps=SUPERVISOR_STATE.run_git) as git:
            with self.assertRaisesRegex(ValueError, "screened diff paths changed"):
                SUPERVISOR_STATE.compute_workspace_digest(self.root, paths)
        for call in git.call_args_list:
            if "diff" in call.args:
                self.assertIn("--name-only", call.args)

    def test_gitlinks_are_limited_to_literal_paths_in_all_three_sources(self):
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
        self.assertEqual(
            SUPERVISOR_STATE.tracked_gitlink_paths(self.root, baseline, head, changed),
            changed,
        )
        large = changed + [f"file{i}" for i in range(126)]
        links = SUPERVISOR_STATE.tracked_gitlink_paths(self.root, baseline, head, large)
        self.assertIn("new-untouched", links)
        with self.assertRaisesRegex(ValueError, "changed gitlinks") as blocked:
            SUPERVISOR_STATE.reject_changed_gitlinks(large, links)
        self.assertIn(", ".join(changed), str(blocked.exception))
        self.assertNotIn("new-untouched", str(blocked.exception))


class GitlinkSnapshotMatrixTests(unittest.TestCase):
    def test_empty_changes_skip_gitlink_inventory(self):
        with patch.object(SUPERVISOR_STATE, "run_git") as git:
            self.assertEqual(SUPERVISOR_STATE.tracked_gitlink_paths(Path("/repo"), "a", "b", []), [])
        git.assert_not_called()

    def test_metadata_falls_back_only_for_oversized_arguments(self):
        error = ValueError("Git command failed")
        error.__cause__ = OSError(errno.E2BIG, "too many arguments")
        root = Path("/repo")
        with patch.object(SUPERVISOR_STATE, "run_git", side_effect=[error, b"all"]) as git:
            self.assertEqual(SUPERVISOR_STATE.list_path_metadata(root, ["*"], "ls-files", "-z"), b"all")
        git.assert_called_with(root, "ls-files", "-z")
        with patch.object(SUPERVISOR_STATE, "run_git", side_effect=ValueError("other")) as git:
            with self.assertRaisesRegex(ValueError, "other"):
                SUPERVISOR_STATE.list_path_metadata(root, ["*"], "ls-files", "-z")
        self.assertEqual(git.call_count, 1)

    def test_changed_gitlinks_are_rejected(self) -> None:
        with self.assertRaisesRegex(ValueError, "changed gitlinks"):
            SUPERVISOR_STATE.reject_changed_gitlinks(
                ["src/app.py", "vendor/module"],
                ["vendor/module"],
            )

    def test_unchanged_gitlinks_do_not_block_other_changes(self) -> None:
        SUPERVISOR_STATE.reject_changed_gitlinks(
            ["src/app.py"],
            ["vendor/module"],
        )


class NativeOutputGrammarMatrixTests(unittest.TestCase):
    def test_explicit_coverage_grammar_does_not_match_product_impact(self) -> None:
        cases = {
            "I could not inspect the untracked files.": True,
            "I was only able to review tracked files.": True,
            "We were only able to inspect src/a.py.": True,
            "Coverage did not include untracked files.": True,
            "Coverage excluded generated changes.": True,
            "Untracked files were not reviewed.": True,
            "Generated files were not inspected.": True,
            "未跟踪文件未审查。": True,
            "Review was limited to src/a.py.": True,
            "The rest of the diff was not reviewed.": True,
            "本次审查未完成。": True,
            "部分文件未审查。": True,
            "Users cannot review the report.": False,
            "The parser cannot read empty files.": False,
            "用户无法审查报告。": False,
        }

        for text, incomplete in cases.items():
            with self.subTest(text=text):
                self.assertEqual(
                    SUPERVISOR_STATE.native_coverage_caveat(text),
                    incomplete,
                )

    def test_clean_grammar_requires_an_explicit_complete_scope(self) -> None:
        accepted = (
            "I did not find any actionable issues in the complete current diff.",
            "No material issues were found across the entire review scope.",
            "The only change adds a helper, with no evident correctness or compatibility issues.",
            "未发现由 allowlisted 变更引入的离散、可操作缺陷。按要求仅进行了只读静态检查。",
        )
        rejected = (
            "I did not find any actionable issues.",
            "src/a.py is valid, with no evident issues.",
            "No evident issues.",
            "未发现需要修复的问题。",
        )

        for text in accepted:
            with self.subTest(text=text):
                self.assertEqual(SUPERVISOR_STATE.parse_review_output(text.encode()), [])
        for text in rejected:
            with self.subTest(text=text):
                with self.assertRaisesRegex(ValueError, "unrecognized native review output"):
                    SUPERVISOR_STATE.parse_review_output(text.encode())


if __name__ == "__main__":
    unittest.main()
