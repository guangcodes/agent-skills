#!/usr/bin/env python3
"""Create the canonical, content-stable workspace snapshot used for handoff."""

from __future__ import annotations

import argparse
import errno
import hashlib
import json
import os
import re
import shutil
import stat
import tempfile
import subprocess
from pathlib import Path, PurePosixPath
from typing import Any


SNAPSHOT_CONTRACT = "git-cumulative-diff-sha256-v1"


def git_environment() -> dict[str, str]:
    environment = os.environ.copy()
    environment["GIT_NO_LAZY_FETCH"] = "1"
    environment["GIT_TERMINAL_PROMPT"] = "0"
    return environment


def run_git(root: Path, *args: str, index=None) -> bytes:
    env = git_environment()
    if index is not None:
        env["GIT_INDEX_FILE"] = str(index)
    try:
        return subprocess.run(
            ["git", "-C", str(root), *args],
            check=True,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ).stdout
    except (OSError, subprocess.CalledProcessError) as exc:
        raise ValueError(f"Git command failed: {' '.join(args)}: {exc}") from exc


def normalize_repo_path(value: str) -> str:
    candidate = PurePosixPath(value)
    if (
        not value
        or candidate.is_absolute()
        or value.startswith("./")
        or value.endswith("/")
        or any(part in {"", ".", ".."} for part in candidate.parts)
    ):
        raise ValueError(f"invalid repository-relative path: {value}")
    return candidate.as_posix()


def resolve_git_root(candidate: Path) -> Path:
    root = candidate.resolve()
    if not root.is_dir():
        raise ValueError(f"project root is not a directory: {root}")
    discovered = Path(
        os.fsdecode(run_git(root, "rev-parse", "--show-toplevel")).strip()
    ).resolve()
    if discovered != root:
        raise ValueError(f"project root must be the Git repository root: {discovered}")
    return root


def current_head(root: Path) -> str:
    try:
        return os.fsdecode(run_git(root, "rev-parse", "HEAD")).strip()
    except ValueError as exc:
        raise ValueError(
            "workspace snapshots require a Git repository with an initial commit"
        ) from exc


def resolve_tree(root: Path, revision: str) -> str:
    try:
        return os.fsdecode(
            run_git(root, "rev-parse", "--verify", f"{revision}^{{tree}}")
        ).strip()
    except ValueError as exc:
        raise ValueError(f"cannot resolve review baseline tree: {revision}") from exc


def collect_workspace_paths(root: Path, baseline_tree: str, *, order=None) -> dict[str, Any]:
    head = current_head(root)
    resolved_baseline = resolve_tree(root, baseline_tree)
    committed_raw = run_git(
        root,
        "diff",
        "--ignore-submodules=none",
        "--no-renames",
        "--name-only",
        "-z",
        resolved_baseline,
        head,
        "--",
    )
    staged_raw = run_git(
        root,
        "diff",
        "--ignore-submodules=none",
        "--cached",
        "--no-renames",
        "--name-only",
        "-z",
        head,
        "--",
    )
    unstaged_raw = run_git(
        root,
        "diff",
        "--ignore-submodules=none",
        "--no-renames",
        "--name-only",
        "-z",
        "--",
    )
    untracked_raw = run_git(root, "ls-files", "--others", "--exclude-standard", "-z")

    def decode_paths(raw: bytes, layer=None) -> list[str]:
        names = [normalize_repo_path(os.fsdecode(item)) for item in raw.split(b"\0") if item]
        if order is not None and layer:
            order[layer] = names  # Git patch order can differ under diff.orderFile.
        return sorted(set(names))

    committed_paths = decode_paths(committed_raw, "committed")
    staged_paths = decode_paths(staged_raw, "staged")
    unstaged_paths = decode_paths(unstaged_raw, "unstaged")
    untracked_paths = decode_paths(untracked_raw)
    return {
        "baseline_tree": resolved_baseline,
        "head": head,
        "committed_paths": committed_paths,
        "staged_paths": staged_paths,
        "unstaged_paths": unstaged_paths,
        "untracked_paths": untracked_paths,
        "changed_paths": sorted(
            set(committed_paths + staged_paths + unstaged_paths + untracked_paths)
        ),
    }


def parse_gitlink_paths(raw: bytes) -> list[str]:
    gitlinks: list[str] = []
    for record in raw.split(b"\0"):
        if not record:
            continue
        header, separator, raw_path = record.partition(b"\t")
        if not separator:
            raise ValueError("cannot parse Git index entry while checking gitlinks")
        if header.split(maxsplit=1)[0] == b"160000":
            gitlinks.append(normalize_repo_path(os.fsdecode(raw_path)))
    return sorted(set(gitlinks))


def list_path_metadata(root: Path, paths: list[str], *args: str) -> bytes:
    if not paths:
        return b""
    # Large literal lists cost more to match than a single metadata scan.
    if len(paths) > 128:
        return run_git(root, *args)
    try:
        return run_git(root, "--literal-pathspecs", *args, "--", *paths)
    except ValueError as exc:
        if not isinstance(exc.__cause__, OSError) or exc.__cause__.errno != errno.E2BIG:
            raise
        # Metadata only. Callers check exact path membership even after this fallback.
        return run_git(root, *args)


def tracked_gitlink_paths(
    root: Path, baseline_tree: str, head: str, changed: list[str],
) -> list[str]:
    sources = (
        ("ls-files", "--stage", "-z"),
        ("ls-tree", "-r", "-z", baseline_tree),
        ("ls-tree", "-r", "-z", head),
    )
    return sorted({
        path
        for args in sources
        for path in parse_gitlink_paths(list_path_metadata(root, changed, *args))
    })


def reject_changed_gitlinks(changed: list[str], gitlinks: list[str]) -> None:
    changed_gitlinks = sorted(set(changed) & set(gitlinks))
    if changed_gitlinks:
        raise ValueError(
            "changed gitlinks are not supported in reusable snapshots: "
            + ", ".join(changed_gitlinks)
        )


def read_screened_diff(
    root: Path,
    diff_args: tuple[str, ...],
    screened_paths: list[str], *, mutable_index=True,
) -> bytes:
    if not screened_paths:
        return b""
    literal_pathspecs = [f":(literal){item}" for item in screened_paths]
    args = (*diff_args, "--", *literal_pathspecs)
    if not mutable_index:
        return run_git(root, *args)  # Both endpoints are immutable.
    # A literal file path also selects new descendants. Pin the index
    # used by both --name-only and the patch read, including unstaged paths.
    index_path = run_git(root, "rev-parse", "--git-path", "index")
    if not index_path.endswith(b"\n"):
        raise ValueError("unterminated Git index path")
    source = root / os.fsdecode(index_path[:-1])
    # gettempdir() probes candidates by writing. Check containment first.
    candidates = [os.environ.get(k) for k in ("TMPDIR", "TEMP", "TMP")]
    temp_root = None
    for candidate in [*candidates, "/tmp", "/private/tmp", "/var/tmp"]:
        if not candidate:
            continue
        try:
            directory = Path(candidate).resolve(strict=True)
            if (directory.is_dir() and os.access(directory, os.W_OK | os.X_OK)
                    and not any(root.samefile(d) for d in (directory, *directory.parents))):
                temp_root = directory
                break
        except (OSError, RuntimeError):
            continue
    if not temp_root:
        raise ValueError("no external temporary directory")
    with tempfile.TemporaryDirectory(dir=temp_root) as directory:
        index = Path(directory) / "index"
        if source.exists():
            with source.open("rb") as original, index.open("xb") as pinned:
                metadata = os.fstat(original.fileno())
                shutil.copyfileobj(original, pinned)
            os.utime(index, ns=(metadata.st_atime_ns, metadata.st_mtime_ns))
        names = run_git(root, "diff", "--name-only", "-z", *args[1:], index=index)
        if sorted(os.fsdecode(n) for n in names.split(b"\0") if n) != sorted(screened_paths):
            raise ValueError("screened diff paths changed")
        return run_git(root, *args, index=index)


def compute_workspace_digest(root: Path, paths: dict[str, Any], inventory=None, order=None) -> str:
    reject_changed_gitlinks(
        paths["changed_paths"],
        tracked_gitlink_paths(root, paths["baseline_tree"], paths["head"], paths["changed_paths"]),
    )
    def layer_diff(layer, *revisions):
        args = ("diff", "--ignore-submodules=none", "--no-renames", "--binary", *revisions)
        patch = read_screened_diff(root, args, paths[layer + "_paths"], mutable_index=layer != "committed")
        if inventory is not None:
            names = order[layer]
            # A type change emits adjacent deletion and creation sections
            # with identical headers. Literal pathspecs can match descendants.
            starts = []
            previous_header = None
            # Forced Git colors belong to the patch bytes and the v1 digest.
            for header in re.finditer(rb"(?m)^(?:\x1b\[[0-9;]*m)*diff --git .*", patch):
                if header.group() != previous_header:
                    starts.append(header.start())
                    previous_header = header.group()
            if len(starts) != len(names) or (patch and starts[:1] != [0]):
                raise ValueError(f"cannot inventory {layer} diff")
            starts.append(len(patch))
            chunks = (patch[a:b] for a, b in zip(starts, starts[1:]))
            for name, chunk in zip(names, chunks):
                if not chunk:
                    raise ValueError(f"missing {layer} patch for {name}")
                inventory.append(dict(path=name, layer=layer, size=len(chunk),
                                      digest=hashlib.sha256(chunk).hexdigest(),
                                      boundaries=[m.start() for m in re.finditer(
                                          rb"(?m)^(?:\x1b\[[0-9;]*m)*@@ ", chunk)]))
        return patch

    committed = layer_diff("committed", paths["baseline_tree"], paths["head"])
    staged = layer_diff("staged", "--cached", paths["head"])
    unstaged = layer_diff("unstaged")
    digest = hashlib.sha256()
    digest.update(b"baseline\0")
    digest.update(paths["baseline_tree"].encode("ascii"))
    digest.update(b"head\0")
    digest.update(paths["head"].encode("ascii"))
    digest.update(b"committed\0")
    digest.update(committed)
    digest.update(b"staged\0")
    digest.update(staged)
    digest.update(b"unstaged\0")
    digest.update(unstaged)
    for relative in paths["untracked_paths"]:
        metadata = (root / relative).lstat()
        if not stat.S_ISREG(metadata.st_mode):
            raise ValueError(f"untracked path is not a regular file: {relative}")
        fields = dict(mode=metadata.st_mode, size=metadata.st_size,
                      mtime_ns=metadata.st_mtime_ns, ctime_ns=metadata.st_ctime_ns)
        if inventory is not None:
            # Keep the existing tuple digest for recorded untracked entries.
            fingerprint = hashlib.sha256(str(tuple(fields.values())).encode()).hexdigest()
            inventory.append(dict(path=relative, layer="untracked", size=fields["size"], digest=fingerprint))
        digest.update(b"untracked-metadata\0")
        digest.update(relative.encode("utf-8", errors="surrogateescape"))
        digest.update(b"\0")
        digest.update(json.dumps(fields, sort_keys=True).encode())
    return digest.hexdigest()


def compute_workspace_snapshot(root: Path, baseline_tree: str, *, inventory=False, screened=None) -> dict[str, Any]:
    paths = collect_workspace_paths(root, baseline_tree)
    if screened is not None and any(screened[k] != v for k, v in paths.items()):
        raise ValueError("workspace paths changed before snapshot")
    first_digest = compute_workspace_digest(root, paths)
    order = {} if inventory else None
    confirmed_paths = collect_workspace_paths(root, paths["baseline_tree"], order=order)
    if confirmed_paths != paths:
        raise ValueError("workspace paths changed while computing snapshot")
    entries = [] if inventory else None
    second_digest = compute_workspace_digest(root, confirmed_paths, entries, order)
    final_paths = collect_workspace_paths(root, paths["baseline_tree"])
    if final_paths != confirmed_paths or second_digest != first_digest or current_head(root) != paths["head"]:
        raise ValueError("workspace contents changed while computing snapshot")
    return {
        **({"inventory": entries} if inventory else {}),
        "snapshot_contract": SNAPSHOT_CONTRACT,
        "project_root": str(root),
        "baseline_tree": paths["baseline_tree"],
        "head": paths["head"],
        "diff_hash": second_digest,
        "untracked_hash_mode": "metadata-only",
        "committed_paths": paths["committed_paths"],
        "staged_paths": paths["staged_paths"],
        "unstaged_paths": paths["unstaged_paths"],
        "untracked_paths": paths["untracked_paths"],
        "changed_paths": paths["changed_paths"],
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--project-root", type=Path, required=True)
    parser.add_argument("--baseline", required=True)
    parser.add_argument("--inventory", action="store_true")
    args = parser.parse_args()
    try:
        root = resolve_git_root(args.project_root)
        snapshot = compute_workspace_snapshot(root, args.baseline, inventory=args.inventory)
    except (OSError, ValueError) as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=True, sort_keys=True))
        return 2
    print(json.dumps(snapshot, ensure_ascii=True, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
