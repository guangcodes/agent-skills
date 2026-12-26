import json
import os
import runpy
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/handoff.py"


ENV = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}


ENV.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)


class Handoff(unittest.TestCase):
    def git(self, root, *args):
        return subprocess.check_output(["git", "-c", "user.name=Example", "-c",
                                        "user.email=test@example.org", "-c", "commit.gpgsign=false",
                                        *args], cwd=root, env=self.env)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.env = dict(ENV, XDG_CONFIG_HOME=str(self.root / "xdg"))
        self.src, self.dst = self.root / "source", self.root / "target space"
        self.dst.mkdir()
        self.git(self.dst, "init", "-q", "--template=")
        for name in ["old name", "delete", "mode", "edit"]:
            (self.dst / name).write_text("initial")
        (self.dst / ".gitignore").write_text("ignored\n")
        self.commit(self.dst)
        self.git(self.dst, "worktree", "add", "-q", "-b", "feature", str(self.src))

    def commit(self, root):
        self.git(root, "add", "-A")
        self.git(root, "commit", "-qm", "fixture")

    def invoke(self, *args, error=False):
        result = subprocess.run([sys.executable, SCRIPT, self.src, self.dst, *args],
                                capture_output=True, text=True, env=self.env)
        self.assertEqual(result.returncode, int(error), result.stderr)
        return result.stderr if error else json.loads(result.stdout)

    def apply(self):
        return self.invoke("apply", "--plan", self.invoke()["plan_id"])

    def test_apply_binds_preview_and_verify_can_check_original_scope(self):
        (self.src / "edit").write_text("approved")
        plan = self.invoke()["plan_id"]
        self.assertIn("plan", self.invoke("apply", error=True))
        (self.src / "edit").write_text("modified")
        self.assertIn("plan", self.invoke("apply", "--plan", plan, error=True))
        (self.src / "edit").write_text("approved")
        (self.src / "other").write_text("later")
        (self.src / "delete").unlink()
        self.assertIn("plan", self.invoke("apply", "--plan", plan, error=True))
        self.assertFalse((self.dst / "other").exists())
        self.assertTrue((self.dst / "delete").exists())
        self.assertEqual((self.dst / "edit").read_text(), "initial")
        approved = self.invoke()["plan_id"]
        applied = self.invoke("apply", "--plan", approved)
        verified = self.invoke("verify", "--plan", approved)
        self.assertTrue(verified["verified"])
        self.assertEqual(applied["target"], verified["target"])
        self.assertEqual(applied["target_before"]["unstaged"], [])
        self.assertEqual(applied["target"]["unstaged"], ["delete", "edit"])
        self.assertEqual(applied["target"]["untracked"], ["other"])
        (self.src / "other").unlink()
        (self.dst / "other").unlink()
        self.assertIn("plan", self.invoke("verify", "--plan", approved, error=True))

    def test_plan_rejects_branch_switch_between_inventories(self):
        (self.src / "edit").write_text("changed")
        self.git(self.dst, "switch", "-q", "-c", "unrelated")
        (self.dst / "other").write_text("unrelated")
        self.commit(self.dst)
        self.git(self.dst, "switch", "-q", "-")
        transfer = runpy.run_path(str(SCRIPT))["transfer"]
        inventory = transfer.__globals__["inventory"]

        def switch_after_source(root, *args):
            result = inventory(root, *args)
            if root == self.src:
                self.git(self.dst, "switch", "-q", "unrelated")
            return result

        with patch.dict(os.environ, self.env, clear=True), \
                patch.dict(transfer.__globals__, inventory=switch_after_source), \
                self.assertRaisesRegex(ValueError, "identity"):
            transfer(self.src, self.dst, "plan")
        preview = self.invoke()
        self.assertEqual(preview["target"]["branch"], "unrelated")
        self.assertEqual(preview["target"]["committed"], ["other"])
        self.assertEqual(preview["target"]["staged"], [])

    def test_apply_rechecks_target_branch_before_writes(self):
        (self.src / "edit").write_text("changed")
        plan = self.invoke()["plan_id"]
        transfer = runpy.run_path(str(SCRIPT))["transfer"]
        rules = transfer.__globals__["rule_conflicts"]

        def detach_target(*args):
            result = rules(*args)
            self.git(self.dst, "switch", "-q", "--detach")
            return result

        with patch.dict(os.environ, self.env, clear=True), \
                patch.dict(transfer.__globals__, rule_conflicts=detach_target), \
                self.assertRaisesRegex(ValueError, "identity"):
            transfer(self.src, self.dst, "apply", plan)
        self.assertEqual((self.dst / "edit").read_text(), "initial")
        self.assertEqual(self.invoke()["target"]["branch"], "")

    def test_preview_does_not_run_filters(self):
        (self.src / "edit").write_text("new")
        (self.dst / ".gitattributes").write_text("edit filter=unspecified\n")
        self.git(self.dst, "config", "filter.unspecified.smudge", "tee marker")
        self.assertIn("filter", self.invoke(error=True))
        self.assertFalse((self.dst / "marker").exists())
        self.git(self.dst, "config", "--unset", "filter.unspecified.smudge")
        for root in (self.dst, self.src):
            (root / ".gitattributes").write_text("edit filter=example\n")
        for direction in ("smudge", "clean"):
            self.git(self.dst, "config", "filter.example." + direction, "tee marker")
        self.assertIn("filter", self.invoke(error=True))
        self.assertFalse(any((r / "marker").exists() for r in (self.src, self.dst)))

    def test_unreadable_untracked_directory_blocks_inventory(self):
        (self.src / "visible").write_text("new")
        locked = self.src / "locked"
        locked.mkdir()
        (locked / "more").write_text("untracked")
        self.addCleanup(locked.chmod, 0o700)
        locked.chmod(0)
        if os.access(locked, os.R_OK):
            self.skipTest("privileged user can list mode 000 directories")
        self.assertIn("locked", self.invoke(error=True))
        self.invoke("verify", error=True)

    def test_filter_introduced_for_target_only_file_blocks_preview(self):
        (self.dst / "unique").write_text("target only")
        self.commit(self.dst)
        (self.src / ".gitattributes").write_text("unique filter=example\n")
        (self.src / "delete").unlink()
        self.assertIn("filter", self.invoke(error=True))
        self.assertTrue((self.dst / "delete").exists())
        (self.src / ".gitattributes").write_text("unique diff\n")
        self.assertTrue(self.apply()["verified"])

    def test_checkout_conversion_change_blocks_before_delete(self):
        (self.dst / ".gitattributes").write_text("unique text eol=crlf\n")
        (self.dst / "unique").write_bytes(b"base\r\n")
        self.commit(self.dst)
        self.git(self.src, "switch", "-q", "--detach", self.git(self.dst, "rev-parse", "HEAD").strip())
        (self.src / "unique").write_bytes(b"base\n")
        (self.src / ".gitattributes").write_text("unique -text\n")
        (self.src / "delete").unlink()
        self.assertIn("conversion", self.invoke(error=True))
        self.assertTrue((self.dst / "delete").exists())

    def test_ident_sentinel_cannot_hide_checkout_change(self):
        (self.dst / ".gitattributes").write_text("unique ident\n")
        (self.dst / "unique").write_text("$Id$\n")
        self.commit(self.dst)
        self.git(self.src, "switch", "-q", "--detach", self.git(self.dst, "rev-parse", "HEAD").strip())
        (self.dst / "unique").unlink()
        self.git(self.dst, "checkout", "--", "unique")
        (self.src / "unique").write_text("$Id$\n")
        (self.src / "delete").unlink()
        (self.src / ".gitattributes").write_text("unique ident=set\n")
        self.assertIn("conversion", self.invoke(error=True))
        self.assertTrue((self.dst / "delete").exists())
        self.assertEqual(self.git(self.dst, "status", "--short"), b"")
        # A normal boolean attribute is safe when only an unrelated rule changes.
        (self.src / ".gitattributes").write_text("unique ident\nother diff\n")
        self.assertTrue(self.apply()["verified"])

    def test_unchanged_literal_conversion_is_safe(self):
        (self.dst / ".gitattributes").write_text("edit ident=set\n")
        self.commit(self.dst)
        self.git(self.src, "switch", "-q", "--detach", self.git(self.dst, "rev-parse", "HEAD").strip())
        (self.src / ".gitattributes").write_text("edit ident=set\nother diff\n")
        self.assertTrue(self.apply()["verified"])

    def test_scratch_index_does_not_run_post_index_change(self):
        hooks = self.root / "hooks"
        hooks.mkdir()
        hook = hooks / "post-index-change"
        hook.write_text("#!/bin/sh\necho invoked >> marker\n")
        hook.chmod(0o755)
        self.git(self.src, "config", "core.hooksPath", str(hooks))
        (self.src / "edit").write_text("changed")
        self.assertEqual(self.invoke()["changes"], {"edit": "M"})
        self.assertTrue(self.apply()["verified"])
        self.assertTrue(self.invoke("verify")["verified"])
        self.assertFalse(any((root / "marker").exists() for root in (self.src, self.dst)))

    def test_ignore_stat_cannot_hide_worktree_edits(self):
        self.git(self.src, "config", "core.ignoreStat", "true")
        (self.src / "edit").write_text("changed")
        (self.src / "other").write_text("added")
        self.assertEqual(self.invoke()["changes"], {"edit": "M", "other": "A"})
        self.assertTrue(self.apply()["verified"])
        self.assertEqual((self.dst / "edit").read_text(), "changed")

    def test_ignore_stat_only_mismatches_and_trace(self):
        self.git(self.src, "config", "diff.autoRefreshIndex", "false")
        self.git(self.src, "config", "core.fsyncObjectFiles", "false")
        self.env["GIT_TRACE"] = "trace.log"
        (self.src / "only").write_text("new")
        self.assertEqual(self.apply()["changes"], {"only": "A"})

    def test_attribute_rule_spelling_matches_filesystem(self):
        (self.dst / "unique").write_text("target only")
        self.commit(self.dst)
        self.git(self.dst, "config", "core.attributesFile", "RULES")
        for name in (".GITATTRIBUTES", "rules"):
            rule = self.src / name
            rule.write_text("unique filter=example\n")
            if (self.dst / ".GIT").exists():
                self.invoke(error=True)
            else:
                self.assertIn(name, self.invoke()["changes"])
            rule.unlink()

    def test_relative_attributes_are_checked_against_projected_rules(self):
        (self.dst / ".gitattributes").write_text("unique -filter\n")
        self.commit(self.dst)
        self.git(self.src, "switch", "-q", "--detach", self.git(self.dst, "rev-parse", "HEAD").strip())
        self.git(self.dst, "config", "core.attributesFile", "rules")
        (self.dst / "unique").write_text("target only")
        self.commit(self.dst)
        (self.src / "rules").write_text("unique filter=example\n")
        self.assertIn("core.attributesFile", self.invoke(error=True))
        (self.src / "rules").rename(self.dst / "rules")
        (self.src / ".gitattributes").write_text("unique text\n")
        self.assertIn("filter", self.invoke(error=True))

    def test_scratch_index_outside_worktrees(self):
        # Observe temporary paths during preview, not just files left behind.
        (self.src / "edit").write_text("changed")
        transfer = runpy.run_path(str(SCRIPT))["transfer"]
        alias = self.dst.with_name("TARGET SPACE")
        with patch.dict(os.environ, {**self.env, "TMPDIR": str(alias if alias.exists() else self.dst)}, clear=True), \
                patch("tempfile.mkdtemp", wraps=tempfile.mkdtemp) as scratch:
            transfer(self.src, self.dst, "plan")
        self.assertTrue(scratch.called)
        for call in scratch.call_args_list:
            directory = Path(call.kwargs["dir"] if "dir" in call.kwargs else call.args[2])
            self.assertFalse(any(directory.samefile(root) for root in (self.dst, self.src)))

    def test_staged_file_blocks_descendant_even_when_missing(self):
        (self.src / "pkg").mkdir()
        (self.src / "pkg/readme").write_text("new")
        plan = self.invoke()["plan_id"]
        (self.dst / "pkg").write_text("user")
        self.git(self.dst, "add", "pkg")
        (self.dst / "pkg").unlink()
        self.assertIn("conflicts", self.invoke(error=True))
        self.invoke("apply", "--plan", plan, error=True)
        self.assertFalse((self.dst / "pkg").exists())
        self.assertEqual(self.git(self.dst, "show", ":pkg"), b"user")

    def test_missing_staged_descendant_blocks_file(self):
        (self.src / "pkg").write_text("new")
        (self.dst / "pkg").mkdir()
        (self.dst / "pkg/child").write_text("user")
        self.git(self.dst, "add", "pkg/child")
        (self.dst / "pkg/child").unlink()
        (self.dst / "pkg").rmdir()
        self.assertIn("conflicts", self.invoke(error=True))

    def test_staged_alias_uses_target_case_sensitivity(self):
        (self.src / "delete").unlink()
        (self.src / "foo").mkdir()
        (self.src / "foo/b").write_text("added")
        plan = self.invoke()["plan_id"]
        (self.dst / "Foo").write_text("user")
        self.git(self.dst, "add", "Foo")
        (self.dst / "Foo").unlink()
        if (self.dst / ".GIT").exists():
            self.assertIn("conflicts", self.invoke("apply", "--plan", plan, error=True))
            self.assertTrue((self.dst / "delete").exists())
            self.assertFalse((self.dst / "foo").exists())
        else:
            self.assertTrue(self.invoke("apply", "--plan", plan)["verified"])
        self.assertEqual(self.git(self.dst, "show", ":Foo"), b"user")

    def test_parent_aliases_block_before_writes(self):
        check = runpy.run_path(str(SCRIPT))["check_aliases"]
        with self.assertRaisesRegex(ValueError, "conflicts"):
            check(self.dst, ["Foo/a", "foo/b"], [], [])
        (self.src / "foo").mkdir()
        (self.src / "foo/b").write_text("new")
        (self.src / "delete").unlink()
        plan = self.invoke()["plan_id"]
        (self.dst / "Foo").mkdir()
        if (self.dst / ".GIT").exists():
            self.assertIn("conflicts", self.invoke("apply", "--plan", plan, error=True))
            self.assertTrue((self.dst / "delete").exists())
        else:
            self.assertTrue(self.invoke("apply", "--plan", plan)["verified"])

    def test_hidden_source_edit_and_overlapping_index(self):
        self.git(self.src, "config", "core.trustctime", "false")
        f = self.src / "edit"
        (self.src / "other").write_text("visible")
        for staged in (False, True):
            f.write_text("staging" if staged else "initial")
            stamp = 1000000000 + int(staged)
            os.utime(f, (stamp, stamp))
            self.git(self.src, "add", "edit")
            f.write_text("changed")
            os.utime(f, (stamp, stamp))
            if staged:
                self.assertIn("Overlapping", self.invoke(error=True))
            else:
                self.assertIn("edit", self.invoke()["source"]["unstaged"])

    def test_private_parent_and_nested_directories(self):
        folder = self.src / "private"
        folder.mkdir()
        folder.chmod(0o700)
        (folder / "inner").mkdir()
        (folder / "inner/data").write_text("data")
        (folder / "inner/data").chmod(0o644)
        self.assertTrue(self.apply()["verified"])
        dest = self.dst / "private"
        self.assertEqual(dest.stat().st_mode & 0o777, 0o700)
        dest.chmod(0o755)
        self.invoke("verify", error=True)

    def test_modified_file_binds_ancestor_permissions(self):
        source, target = self.src / "private", self.dst / "private"
        (target / "inner").mkdir(parents=True)
        (target / "inner/report").write_text("initial")
        self.commit(self.dst)
        self.git(self.src, "switch", "-q", "--detach", self.git(self.dst, "rev-parse", "HEAD").strip())
        (source / "inner/report").write_text("changed")
        for folder in (source, target):
            (folder / "inner/report").chmod(0o644)
            (folder / "inner").chmod(0o755)
        source.chmod(0o700)
        target.chmod(0o755)
        self.assertIn("private", self.invoke(error=True))
        target.chmod(0o700)
        plan = self.invoke()["plan_id"]
        target.chmod(0o755)
        self.assertIn("private", self.invoke("apply", "--plan", plan, error=True))
        self.assertEqual((target / "inner/report").read_text(), "initial")
        target.chmod(0o700)
        source.chmod(0o750)
        self.assertIn("plan", self.invoke("apply", "--plan", plan, error=True))
        self.assertTrue(self.apply()["verified"])
        self.assertEqual(target.stat().st_mode & 0o777, 0o700)
        target.chmod(0o755)
        self.assertIn("private", self.invoke("verify", error=True))

    def test_preflight_rejects_unwritable_parent_before_delete(self):
        (self.src / "delete").unlink()
        (self.src / "folder").mkdir()
        (self.src / "folder/child").write_text("data")
        folder = self.dst / "folder"
        folder.mkdir()
        self.addCleanup(folder.chmod, 0o700)
        plan = self.invoke()["plan_id"]
        folder.chmod(0o555)
        if os.access(folder, os.W_OK):
            self.skipTest("privileged user can write mode 555 directories")
        self.assertIn("folder", self.invoke(error=True))
        self.invoke("apply", "--plan", plan, error=True)
        self.assertTrue((self.dst / "delete").exists())

    def test_net_delta_and_unrelated_edits(self):
        self.git(self.src, "mv", "old name", "new name")
        self.commit(self.src)
        (self.dst / "unrelated").write_text("committed")
        self.commit(self.dst)
        (self.dst / "unrelated").write_text("user")
        self.git(self.dst, "add", "unrelated")
        (self.dst / "user").write_text("private")
        staged = self.git(self.dst, "diff", "--cached")
        (self.src / "edit").write_text("changed")
        self.git(self.src, "add", "edit")
        (self.src / "delete").unlink()
        (self.dst / "mode").chmod(0o644)
        (self.src / "mode").chmod(0o751)
        (self.src / "-binary").write_bytes(b"\0\xfe")
        (self.src / "dir").mkdir()
        (self.src / "dir/新\n文件").write_text("new")
        self.assertEqual(len(self.invoke()["changes"]), 7)
        self.assertTrue((self.dst / "delete").exists())
        self.assertTrue(self.apply()["verified"])
        self.assertTrue(self.invoke("verify")["verified"])
        self.assertEqual(self.git(self.dst, "diff", "--cached"), staged)
        self.assertEqual((self.dst / "user").read_text(), "private")
        self.assertEqual((self.dst / "-binary").read_bytes(), b"\0\xfe")
        self.assertEqual((self.dst / "mode").stat().st_mode & 0o777, 0o751)
        self.assertFalse((self.dst / "delete").exists())
        self.assertTrue((self.src / "new name").exists())
        (self.dst / "mode").chmod(0o755)
        self.invoke("verify", error=True)

    def test_collision_prevents_all_writes(self):
        (self.src / "edit").write_text("source")
        (self.src / "delete").unlink()
        (self.dst / "edit").write_text("user")
        self.git(self.dst, "add", "edit")
        (self.dst / "edit").write_text("initial")
        self.assertIn("conflicts", self.invoke("plan", error=True))
        self.assertTrue((self.dst / "delete").exists())

    def test_ignored_new_file_and_symlink_parent(self):
        (self.src / "ignored").write_text("forced")
        self.git(self.src, "add", "-f", "ignored")
        self.invoke("plan", error=True)
        self.assertFalse((self.dst / "ignored").exists())
        (self.src / "dir").mkdir()
        (self.src / "dir/test").write_text("unused")
        (self.dst / "dir").symlink_to(self.root)
        self.assertIn("Symlink", self.invoke("plan", error=True))
        self.assertFalse((self.root / "test").exists())

    def test_different_repositories_and_untracked_collision(self):
        (self.src / "extra").write_text("source")
        (self.dst / "extra").write_text("user")
        self.invoke("plan", error=True)
        self.assertEqual((self.dst / "extra").read_text(), "user")
        self.dst = self.root / "separate"
        self.dst.mkdir()
        self.git(self.dst, "init", "-q", "--template=")
        self.git(self.dst, "commit", "--allow-empty", "-qm", "empty")
        self.invoke("plan", error=True)

    def test_same_worktree_and_overlapping_source_versions(self):
        (self.src / "edit").write_text("index")
        self.git(self.src, "add", "edit")
        (self.src / "edit").write_text("working")
        self.assertIn("Overlapping", self.invoke("plan", error=True))
        self.dst = self.src
        self.assertIn("separate", self.invoke(error=True))

    def test_ignore_changes_checked_before_writes(self):
        (self.dst / "ignored").write_text("private")
        (self.src / ".gitignore").unlink()
        self.invoke("plan", error=True)
        self.assertTrue((self.dst / ".gitignore").exists())
        (self.src / ".gitignore").write_text("ignored\ncache\n")
        self.assertTrue(self.apply()["verified"])

    def test_nested_repository_and_private_mode(self):
        (self.src / "edit").write_text("edited")
        (self.src / "edit").chmod(0o644)
        (self.dst / "edit").chmod(0o600)
        self.invoke("plan", error=True)
        (self.src / "vendor").mkdir()
        (self.src / "vendor/tool").write_text("new")
        self.git(self.dst, "init", "-q", "--template=", "vendor")
        self.assertIn("Nested", self.invoke("plan", error=True))
        self.assertFalse((self.dst / "vendor/tool").exists())

    def test_file_to_directory(self):
        (self.src / "edit").unlink()
        (self.src / "edit").mkdir()
        (self.src / "edit/readme").write_text("moved")
        self.assertTrue(self.apply()["verified"])

    def test_directory_to_file_with_ignored_child(self):
        (self.dst / "folder").mkdir()
        (self.dst / "folder/child").write_text("base")
        self.git(self.dst, "add", "folder/child")
        (self.dst / ".gitignore").write_text("ignored\nfolder/\n")
        self.commit(self.dst)
        self.git(self.src, "switch", "-q", "--detach", self.git(self.dst, "rev-parse", "HEAD").strip())
        (self.src / "folder/child").unlink()
        (self.src / "folder").rmdir()
        (self.src / "folder").write_text("new")
        (self.dst / "folder/ignored").write_text("protected")
        self.invoke("plan", error=True)
        self.assertTrue((self.dst / "folder/child").exists())
        (self.dst / "folder/ignored").unlink()
        self.assertTrue(self.apply()["verified"])

    def test_hidden_target_edit(self):
        self.git(self.dst, "config", "core.trustctime", "false")
        file = self.dst / "edit"
        before = file.stat()
        file.write_text("private")
        os.utime(file, ns=(before.st_atime_ns, before.st_mtime_ns))
        (self.src / "edit").unlink()
        self.invoke("plan", error=True)
        self.assertEqual(file.read_text(), "private")

    @unittest.skipIf(sys.platform == "darwin", "macOS filenames require valid UTF-8")
    def test_non_utf8_filenames(self):
        name = os.fsdecode(b"not-utf8-\xff")
        (self.src / name).write_text("new")
        self.assertIn(name, self.apply()["changes"])

    def test_reject_git_symlink_even_when_checked_out_as_text(self):
        (self.src / "link").symlink_to("edit")
        self.commit(self.src)
        self.git(self.src, "config", "core.symlinks", "false")
        (self.src / "link").unlink()
        self.git(self.src, "restore", "link")
        self.assertTrue((self.src / "link").is_file())
        self.invoke("plan", error=True)
        self.assertFalse((self.dst / "link").exists())

    def test_blocking_parent_and_bare_repository(self):
        (self.src / "delete").unlink()
        (self.src / "vendor").mkdir()
        (self.src / "vendor/tool").write_text("new")
        (self.dst / "vendor").write_text("user data")
        self.invoke("plan", error=True)
        self.assertTrue((self.dst / "delete").exists())
        (self.dst / "vendor").unlink()
        self.git(self.dst, "init", "--bare", "--template=", "-q", "vendor")
        self.assertIn("Nested", self.invoke("plan", error=True))
        self.assertTrue((self.dst / "delete").exists())

    def test_literal_ignore_names_and_custom_excludes(self):
        (self.dst / ":draft").write_text("user data")
        (self.src / ".gitignore").write_text(":draft\n")
        self.invoke("plan", error=True)
        self.assertEqual((self.dst / ".gitignore").read_text(), "ignored\n")
        (self.src / "rules").write_text("ignore-this")
        self.git(self.dst, "config", "core.excludesFile", str(self.dst / "rules"))
        self.assertIn("core.excludesFile", self.invoke(error=True))


    def test_combined_bare_markers_block_deletion(self):
        (self.dst / "vendor/objects").mkdir(parents=True)
        (self.dst / "vendor/HEAD").write_text("placeholder")
        (self.src / "vendor/refs/heads").mkdir(parents=True)
        (self.src / "vendor/refs/heads/main").write_text("incoming")
        (self.src / "delete").unlink()
        self.assertIn("Nested", self.invoke("plan", error=True))
        self.assertTrue((self.dst / "delete").exists())

    def test_default_excludes_and_configured_newline(self):
        self.env["XDG_CONFIG_HOME"] = ".xdg"
        (self.src / ".xdg/git").mkdir(parents=True)
        (self.src / ".xdg/git/ignore").write_text("user")
        self.assertIn("core.excludesFile", self.invoke(error=True))
        name = "rules\n"
        (self.src / name).write_text("user")
        self.git(self.dst, "config", "core.excludesFile", str(self.dst / name))
        self.assertIn("core.excludesFile", self.invoke(error=True))

    def test_dangling_bare_marker_blocks_before_deletion(self):
        (self.dst / "vendor/objects").mkdir(parents=True)
        (self.dst / "vendor/HEAD").write_text("placeholder")
        (self.dst / "vendor/refs").symlink_to("../r")
        (self.src / "r/heads").mkdir(parents=True)
        (self.src / "r/heads/main").write_text("main")
        (self.src / "vendor").mkdir()
        (self.src / "vendor/tool").write_text("incoming")
        (self.src / "delete").unlink()
        self.assertIn("Nested", self.invoke("plan", error=True))
        self.assertTrue((self.dst / "delete").exists())

    def test_deleted_marker_does_not_complete_incoming_set(self):
        (self.dst / "vendor/objects").mkdir(parents=True)
        (self.dst / "vendor/objects/data").write_text("content")
        (self.dst / "vendor/HEAD").write_text("placeholder")
        self.commit(self.dst)
        self.git(self.src, "switch", "-q", "--detach", self.git(self.dst, "rev-parse", "HEAD").strip())
        (self.src / "vendor/HEAD").unlink()
        (self.src / "vendor/refs/heads").mkdir(parents=True)
        (self.src / "vendor/refs/heads/main").write_text("incoming")
        self.assertTrue(self.apply()["verified"])
