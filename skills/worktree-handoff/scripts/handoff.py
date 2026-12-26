#!/usr/bin/env python3
"""Preview, apply or verify a net worktree delta without changing either Git index."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unicodedata


def diagnostics(result):
    return [line for line in result.stderr.splitlines()
            if line.startswith((b"error:", b"fatal:", b"warning: could not open directory",
                                b"warning: unable to access", b"warning: could not read",
                                b"warning: failed to ", b"warning: cannot "))]


def git(root, *args, data=None, index=None):
    env = dict(os.environ, GIT_NO_LAZY_FETCH="1", LC_ALL="C")
    if index is not None:
        env["GIT_INDEX_FILE"] = str(index)
    result = subprocess.run(["git", "--no-optional-locks", "-c", "core.filemode=true",
                             "-c", f"core.hooksPath={os.devnull}", "-c", "core.ignoreStat=false",
                             "-c", "diff.autoRefreshIndex=true",
                             "-c", "core.fsmonitor=false", "-c", "core.splitIndex=false",
                             "--literal-pathspecs", *args], cwd=root, env=env, input=data,
                            capture_output=True)
    # Git can exit successfully even when it could not enumerate a directory.
    errors = diagnostics(result)
    if result.returncode or (errors and ("ls-files" in args or "check-attr" in args)):
        raise ValueError(os.fsdecode(b"\n".join(errors) or result.stderr).strip() or f"Git {args[0]} failed")
    return result.stdout


def value(root, *args):
    return os.fsdecode(git(root, *args)).rstrip("\n")


def paths(root, *args, index=None):
    return {os.fsdecode(p) for p in git(root, *args, "-z", index=index).split(b"\0") if p}


def identify(root):
    if Path(value(root, "rev-parse", "--show-toplevel")).resolve() != root:
        raise ValueError("Specify a worktree root")
    common = (root / value(root, "rev-parse", "--git-common-dir")).resolve()
    flags = git(root, "ls-files", "-v", "-z").split(b"\0")
    if any(entry and not entry.startswith(b"H ") for entry in flags):
        raise ValueError("Resolve conflicts, sparse or hidden index entries first")
    head, ref = value(root, "rev-parse", "HEAD", "--symbolic-full-name", "HEAD").split("\n")
    if ref != "HEAD" and not ref.startswith("refs/heads/"):
        raise ValueError("Expected a local branch or detached HEAD")
    branch = "" if ref == "HEAD" else ref.removeprefix("refs/heads/")
    return dict(root=str(root), common=str(common), branch=branch, head=head)


def file_state(root, name, incoming=(), removed=()):
    file = root / name
    for parent in file.relative_to(root).parents:
        if (root / parent).is_symlink():
            raise ValueError(f"Symlink parent: {name}")
        folder = root / parent
        if not parent.parts:
            continue
        markers = {folder / part for part in ("HEAD", "objects", "refs")}
        present = {p for p in markers if os.path.lexists(p)}
        if (os.path.lexists(folder / ".git") or markers == present or
                (incoming and all(p in incoming or (p in present and p not in removed) for p in markers))):
            raise ValueError(f"Nested repository: {name}")
    try:
        info = file.lstat()
    except (FileNotFoundError, NotADirectoryError):
        return None
    if stat.S_ISDIR(info.st_mode):
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o7000:
        raise ValueError(f"Unsupported file type or special mode: {name}")
    return (hashlib.sha256(file.read_bytes()).hexdigest(), stat.S_IMODE(info.st_mode))


def changes(root, base, index, untracked):
    # Normalize rename pairs to deletion + addition, including untracked destinations.
    raw = git(root, "diff", "--no-ext-diff", "--no-renames", "--raw", "-z", base, "--", index=index)
    fields = raw.split(b"\0")[:-1]
    result = {}
    for header, name in zip(fields[::2], fields[1::2]):
        old, new, _, _, kind = header[1:].split()
        if {old, new} - {b"000000", b"100644", b"100755"}:
            raise ValueError(f"Unsupported Git mode: {os.fsdecode(name)}")
        result[os.fsdecode(name)] = kind.decode()
    for name in untracked:
        if name in result:
            raise ValueError(f"Recreated staged deletion: {name}")
        result[name] = "A"
    return result


def ignored(root, names, *options):
    if not names:
        return set()
    result = subprocess.run(["git", *options, "check-ignore", "--no-index", "-z", "--stdin"], cwd=root,
                            env=dict(os.environ, LC_ALL="C"),
                            input=b"".join(b"./" + os.fsencode(n) + b"\0" for n in names), capture_output=True)
    if result.returncode not in (0, 1) or diagnostics(result):
        raise ValueError("Unable to verify ignored paths")
    return {n.removeprefix("./") for n in os.fsdecode(result.stdout).split("\0") if n}


def check_filters(root, names, *options):
    # Both working-tree diffs and checkout conversion can run external drivers.
    # check-attr cannot distinguish these literal names from its sentinel values.
    config = git(root, *options, "config", "--name-only", "--list", "-z").split(b"\0")
    if any(key.startswith((b"filter.unset.", b"filter.unspecified.")) for key in config):
        raise ValueError("Ambiguous Git filter driver name")
    attrs = git(root, *options, "check-attr", "-z", "--stdin", "filter", data=names).split(b"\0")
    for name, driver in zip(attrs[::3], attrs[2::3]):
        if driver not in (b"unspecified", b"unset"):
            raise ValueError(f"Unsupported Git filter on {os.fsdecode(name)}")


def check_aliases(dst, delta, occupied, folders):
    # Reject alternate spellings of incoming paths and their parent directories,
    # even when a staged target entry is no longer present on disk.
    incoming = {}
    for name in (*delta, *occupied):
        path = Path(name)
        for part in (path, *path.parents):
            key = unicodedata.normalize("NFC", str(part)).casefold()
            if incoming.get(key, part) != part:
                raise ValueError(f"Target path conflicts: {incoming[key]} and {part}")
            if name in delta:
                incoming[key] = part
    # Empty or clean directories need not occur in the Git change lists.
    entries = {}
    for name in folders:
        folder = dst / name
        if folder.is_dir():
            if folder.parent not in entries:
                entries[folder.parent] = {unicodedata.normalize("NFC", n) for n in os.listdir(folder.parent)}
            if unicodedata.normalize("NFC", folder.name) not in entries[folder.parent]:
                raise ValueError(f"Target directory spelling conflicts: {name}")


def rule_conflicts(src, dst, delta, untracked, scratch, insensitive):
    added = {n for n in delta if delta[n] == "A"}
    key_for = str.casefold if insensitive else str
    rule_names = (".gitignore", ".gitattributes")
    changed = {n for n in delta if key_for(Path(n).name) in rule_names}
    xdg = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    options = []
    for key, default in (("core.excludesFile", "ignore"), ("core.attributesFile", "attributes")):
        raw = git(dst, "config", "-z", "--path", "--default", str(xdg / "git" / default), "--get", key)
        configured = (dst / os.fsdecode(raw.removesuffix(b"\0"))).resolve()
        if any(key_for(str(configured)) == key_for(str(dst / n)) for n in delta):
            raise ValueError(f"Incoming change to {key}")
        options.extend(["-c", f"{key}={configured}"])
    if not changed and not any((dst / n).is_dir() for n in added):
        return ignored(dst, added)
    # Let Git evaluate the proposed rules without touching the destination.
    hidden = paths(dst, "ls-files", "--others", "--ignored", "--exclude-standard")
    rules = paths(dst, "ls-files", "--cached", "--others", "--exclude-standard") | hidden | changed
    with tempfile.TemporaryDirectory(dir=scratch) as tmp:
        alias = Path(tmp).with_name(Path(tmp).name.swapcase())
        if insensitive != (alias.exists() and alias.samefile(tmp)):
            raise ValueError("Use a temporary volume with the same case sensitivity as the target")
        for name in rules:
            if key_for(Path(name).name) not in rule_names:
                continue
            owner = src if name in changed else dst
            if file_state(owner, name):
                dest = Path(tmp) / Path(name).parent / key_for(Path(name).name)
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes((owner / name).read_bytes())
        options.extend(["--git-dir=" + value(dst, "rev-parse", "--absolute-git-dir"), "--work-tree=" + tmp])
        if any(key_for(Path(n).name) == ".gitattributes" for n in changed):
            names = git(dst, "ls-files", "-z")
            check_filters(tmp, names, *options)
            # Changing checkout conversions can dirty untouched target files.
            attrs = ("text", "crlf", "eol", "ident", "working-tree-encoding")
            query = ("check-attr", "-z", "--stdin", *attrs)
            if git(dst, *query, data=names) != git(tmp, *options, *query, data=names):
                raise ValueError("Incoming Git conversion changes on tracked target files")
            # check-attr prints ident and ident=set alike. Attribute pathspecs
            # distinguish literal sentinel strings from Git's boolean states.
            for attr in attrs:
                literals = ("--no-literal-pathspecs", "ls-files", "-z", "--",
                            f":(attr:{attr}=set)", f":(attr:{attr}=unset)", f":(attr:{attr}=unspecified)")
                if git(dst, *literals) != git(tmp, *options, *literals):
                    raise ValueError(f"Incoming Git conversion change for {attr}")
        projected = ignored(tmp, hidden | added | set(untracked), *options)
        return (projected ^ hidden) | (hidden & added)


def inventory(root, base, scratch, identity=None):
    info = identify(root) if identity is None else identity.copy()
    check_filters(root, git(root, "ls-files", "-z"))
    untracked = sorted(paths(root, "ls-files", "--others", "--exclude-standard"))
    staged = paths(root, "diff", "--name-only", "--no-renames", "--cached", info["head"])
    # Rebuild only the index entries, without cached file stats. Equal size and
    # mtime must not hide a changed working copy (including a staged path).
    with tempfile.TemporaryDirectory(dir=scratch) as tmp:
        index = Path(tmp) / "index"
        git(root, "update-index", "-z", "--index-info", index=index,
            data=git(root, "ls-files", "--stage", "-z"))
        diff = changes(root, base, index, untracked)
        dirty = paths(root, "diff", "--name-only", "--no-renames", index=index)
    info.update(staged=sorted(staged), unstaged=sorted(dirty),
                untracked=untracked,
                committed=sorted(paths(root, "diff", "--name-only", "--no-renames", base, info["head"])))
    return info, diff


def check_directory(src, dst, name, mode):
    if (src / name).stat().st_mode & 0o777 != mode or (dst / name).stat().st_mode & ~mode & 0o077:
        raise ValueError(f"Directory permissions changed or broadened: {name}")


def transfer(src, dst, action, plan=None):
    if any(os.environ.get(k) for k in ("GIT_DIR", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE")):
        raise ValueError("Clear Git worktree and index overrides")
    if src.samefile(dst) or src in dst.parents or dst in src.parents:
        raise ValueError("Expected separate worktrees of one repository")
    source_id, target_id = identify(src), identify(dst)
    if source_id["common"] != target_id["common"]:
        raise ValueError("Expected separate worktrees of one repository")
    base, = value(src, "merge-base", "--all", source_id["head"], target_id["head"]).splitlines()
    # gettempdir() itself writes probe files. Check containment first.
    for candidate in (os.getenv("TMPDIR"), "/tmp", "/var/tmp"):
        if candidate:
            scratch = Path(candidate).resolve()
            if (scratch.is_dir() and os.access(scratch, os.W_OK | os.X_OK)
                    and not any(root.samefile(p) for root in (src, dst) for p in (scratch, *scratch.parents))):
                break
    else:
        raise ValueError("No writable temporary directory outside the worktrees")
    source, delta = inventory(src, base, scratch, source_id)
    target, existing = inventory(dst, base, scratch, target_id)
    if any(".git" in (part.lower() for part in Path(n).parts) or Path(n).is_absolute()
           or ".." in Path(n).parts for n in delta):
        raise ValueError("Unsafe Git path")
    if set(source["staged"]) & (set(source["unstaged"]) | set(source["untracked"])):
        raise ValueError("Overlapping staged and unstaged source versions")
    if not delta:
        raise ValueError("No net source changes")
    expected = {n: file_state(src, n) for n in delta}
    for n, kind in delta.items():
        if kind not in ("A", "M", "D") or (expected[n] is None) != (kind == "D"):
            raise ValueError(f"Unsupported or ambiguous source change: {n}")
    folders = {str(p): (src / p).stat().st_mode & 0o777
               for n, kind in delta.items() if kind in ("A", "M") for p in Path(n).parents if p.parts}
    binding = [base, source, {k: target[k] for k in ("root", "branch", "head")}, delta, expected, folders]
    plan_id = hashlib.sha256(json.dumps(binding, sort_keys=True).encode()).hexdigest()
    report = dict(source=source, target=target, base=base, changes=delta, plan_id=plan_id)
    if plan is not None and plan != plan_id:
        raise ValueError("Handoff plan changed; review a fresh preview")
    create = {}
    for n, mode in folders.items():
        directory = dst / n
        if directory.is_dir():
            if directory.stat().st_mode & ~mode & 0o077:
                raise ValueError(f"Directory permissions would broaden access: {n}")
        else:
            create[directory] = mode
    if action != "verify":
        insensitive = (dst / ".GIT").exists() and (dst / ".GIT").samefile(dst / ".git")
        occupied = set(existing).union(target["committed"], target["staged"], target["unstaged"])
        conflicts = set(delta) & occupied
        for names, other in ((delta, occupied), (occupied, delta)):
            conflicts.update(str(p) for n in names for p in Path(n).parents if str(p) in other)
        original, remove_dirs = {}, set()
        incoming = {dst / p for n in delta if delta[n] == "A" for p in (Path(n), *Path(n).parents)}
        removed = {dst / n for n in delta if delta[n] == "D"}
        deleted_parents = {p for file in removed for p in file.parents}
        for n, kind in delta.items():
            original[n] = file_state(dst, n, incoming, removed)
            if (original[n] is None) != (kind == "A"):
                conflicts.add(n)
                continue
            if n in conflicts:
                continue
            if kind != "A":
                clean = git(dst, "cat-file", "--filters", target_id["head"] + ":" + n)
                if original[n][0] != hashlib.sha256(clean).hexdigest():
                    conflicts.add(n)
                if kind == "M" and expected[n][1] & ~original[n][1] & 0o666:
                    conflicts.add(n)
            else:
                for parent in Path(n).parents:
                    if (os.path.lexists(dst / parent) and not (dst / parent).is_dir()
                            and delta.get(str(parent)) != "D"):
                        conflicts.add(str(parent))
                # Enumerate every directory before deletion, propagating permission errors.
                pending = [dst / n] if (dst / n).is_dir() else []
                while pending:
                    folder = pending.pop()
                    if folder not in deleted_parents:
                        conflicts.add(str(folder.relative_to(dst)))
                        continue
                    remove_dirs.add(folder)
                    for child in folder.iterdir():
                        relative = str(child.relative_to(dst))
                        if child.is_dir() and not child.is_symlink():
                            pending.append(child)
                        elif delta.get(relative) != "D":
                            conflicts.add(relative)
        if insensitive:
            check_aliases(dst, delta, occupied, folders)
        conflicts.update(rule_conflicts(src, dst, delta, target["untracked"], scratch, insensitive))
        if conflicts:
            raise ValueError("Target conflicts: " + repr(sorted(conflicts)))
        writes = {dst / n for n in delta} | remove_dirs | set(create)
        for directory in {p.parent for p in writes}:
            if directory in create:
                if create[directory] & 0o700 != 0o700:
                    raise ValueError(f"Cannot populate new directory: {directory}")
            elif not os.access(directory, os.W_OK | os.X_OK):
                raise ValueError(f"Directory is not writable: {directory}")
        if identify(src) != source_id or identify(dst) != target_id:
            raise ValueError("Worktree identity changed during preflight")
        if action == "plan":
            return report
        if not plan:
            raise ValueError("apply requires --plan from the reviewed preview")
        # Recheck before writes. Use exclusive creation for additions and replace
        # modified files via a sibling to avoid following symlinks or hardlinks.
        for n, kind in sorted(delta.items(), key=lambda item: item[1] != "D"):
            if file_state(src, n) != expected[n] or file_state(dst, n) != original[n]:
                raise ValueError(f"Drift during handoff: {n}")
            file = dst / n
            if kind == "D":
                file.unlink()
                continue
            if remove_dirs:
                for directory in sorted(remove_dirs, key=lambda d: -len(d.parts)):
                    directory.rmdir()
                remove_dirs.clear()
            for parent in reversed(file.relative_to(dst).parents):
                directory = dst / parent
                if directory in create:
                    directory.mkdir(mode=create.pop(directory))
            with tempfile.TemporaryDirectory(dir=file.parent) as tmp:
                temp = Path(tmp) / "file"
                temp.write_bytes((src / n).read_bytes())
                temp.chmod(expected[n][1])
                if file_state(Path(tmp), "file") != expected[n] or file_state(dst, n) != original[n]:
                    raise ValueError(f"Drift during copy: {n}")
                for parent in Path(n).parents:
                    if parent.parts:
                        check_directory(src, dst, str(parent), folders[str(parent)])
                if kind == "A":
                    os.link(temp, file)
                else:
                    os.replace(temp, file)
        current, after = inventory(dst, base, scratch)
        if any(current[k] != v for k, v in target_id.items()):
            raise ValueError("Target identity changed")
        if after != {**existing, **delta} or current["staged"] != target["staged"]:
            raise ValueError("Unexpected target Git diff or staging change")
        report.update(target_before=target, target=current)
    else:
        if identify(dst) != target_id:
            raise ValueError("Target identity changed")
        after = existing
    if inventory(src, base, scratch) != (source, delta):
        raise ValueError("Source changed")
    for n, mode in folders.items():
        check_directory(src, dst, n, mode)
    for n, kind in delta.items():
        if after.get(n) != kind or file_state(src, n) != expected[n] or file_state(dst, n) != expected[n]:
            raise ValueError(f"Verification failed: {n}")
    return dict(report, verified=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("target", type=Path)
    parser.add_argument("action", nargs="?", choices=["plan", "apply", "verify"], default="plan")
    parser.add_argument("--plan", help="plan_id from the reviewed preview (required for apply)")
    args = parser.parse_args()
    try:
        result = transfer(args.source.resolve(), args.target.resolve(), args.action, args.plan)
        print(json.dumps(result, indent=2))
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
