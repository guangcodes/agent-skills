import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { read } from "./state.mjs";

export function worktree(directory, { worktree: boundRoot, branch, head } = {}) {
  const selected = directory ?? boundRoot ?? process.cwd();
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) {
    if (process.env[name] !== undefined)
      throw Error(`预期按目录 ${selected} 解析 Git 工作区，实际环境设置了 ${name}，请移除此覆盖后重试`);
  }
  const git = (cwd, args, optional = false) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (optional && result.status === 1) return null;
    if (result.status !== 0)
      throw Error(`预期 Git 工作区路径 ${cwd}，实际无法解析：${result.error?.code ?? result.stderr.trim()}`);
    return result.stdout.replace(/\r?\n$/, "");
  };
  const root = fs.realpathSync(git(selected, ["rev-parse", "--show-toplevel"]));
  const physical = fs.realpathSync(selected);
  if (directory === undefined && boundRoot !== undefined)
    match({ root: physical }, { root }, ["root"]);
  const relative = path.relative(root, physical);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
    throw Error(`预期 Git 根目录包含 ${physical}，实际根目录为 ${root}`);
  const actual = {
    root,
    branch: git(root, ["symbolic-ref", "--quiet", "HEAD"], true)?.replace(/^refs\/heads\//, "") ?? null,
    head: git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], true),
  };
  if (branch !== undefined) match({ branch: branch.replace(/^refs\/heads\//, "") }, actual, ["branch"]);
  if (head !== undefined) {
    const commit = git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${head}^{commit}`], true);
    if (!commit) throw Error(`预期提交 ${head} 无法解析，实际 HEAD 为 ${actual.head}（${root}）`);
    match({ head: commit }, actual, ["head"]);
  }
  return actual;
}

export function match(expected, actual, keys = ["root", "branch", "head"]) {
  for (const key of keys) {
    if (!Object.hasOwn(expected, key) || !Object.hasOwn(actual, key) || expected[key] !== actual[key])
      throw Error(`${key} 不匹配：预期 ${JSON.stringify(expected[key])}，实际 ${JSON.stringify(actual[key])}`);
  }
}

export function projectTarget(directory, selection) {
  const target = worktree(directory, selection);
  return { ...target, projectRoot: directory === undefined ? target.root : fs.realpathSync(directory) };
}

export function matchProject(target, actual) {
  match({ ...target, projectRoot: target.projectRoot ?? target.root },
    { ...actual, projectRoot: actual.projectRoot ?? actual.root },
    ["root", "branch", "head", "projectRoot"]);
}

export function checkRunPath(run, { worktree: directory }) {
  if (directory === undefined) return;
  if (directory === "") throw Error("预期 --worktree 为根目录，实际路径为空");
  const state = read(path.join(run, "state.json"));
  if (!state.root) throw Error("运行目录缺少源码根目录，请使用新 run");
  // 这里只核对 run 归属，分支与 HEAD 由各阶段在清理保护内校验。
  const requested = path.resolve(directory);
  if (requested === state.root) return;
  match({ root: fs.realpathSync(requested) }, state, ["root"]);
}

export function readRunTarget(run, refs) {
  const state = read(path.join(run, "state.json"));
  if (!state.root) throw Error("运行目录缺少源码根目录，请使用新 run");
  const manifest = read(path.join(run, "source-manifest.json"));
  const target = projectTarget(state.projectRoot ?? state.root, refs);
  matchProject(state, target);
  matchProject(state, manifest);
  return { target, state, manifest };
}

export function worktreeArgs(args) {
  return parseArgs({
    args, allowPositionals: true,
    options: { worktree: { type: "string" }, branch: { type: "string" }, head: { type: "string" } },
  });
}
