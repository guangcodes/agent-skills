import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/scan.mjs", import.meta.url));

function fakeServer(dir) {
  const server = path.join(dir, "server");
  fs.writeFileSync(server, "#!" + process.execPath + "\n" + serverMain.toString() + "\nserverMain();", { mode: 0o700 });
  return server;
}

// Exercise the transport without installing a server in the target project.
function fixture(t, mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tw-lsp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "app");
  fs.mkdirSync(path.join(root, "node_modules/tailwindcss"), { recursive: true });
  execFileSync("git", ["init", "-q", "--template="], { cwd: root });
  fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
  fs.writeFileSync(path.join(root, "node_modules/tailwindcss/package.json"), '{"version":"4.0.0"}');
  for (const name of ["a.html", "b.HTML", "style.css"]) fs.writeFileSync(path.join(root, name), "x");
  if (mode === "scope") {
    fs.mkdirSync(path.join(root, "venv"));
    fs.writeFileSync(path.join(root, "venv/test.html"), '<div class="block hidden"></div>');
  }
  if (mode === "replaced") {
    fs.mkdirSync(path.join(root, "old"));
    fs.writeFileSync(path.join(root, "old/page.html"), "x");
    execFileSync("git", ["add", "old"], { cwd: root });
    execFileSync("git", ["config", "core.fsyncObjectFiles", "false"], { cwd: root });
    fs.rmSync(path.join(root, "old"), { recursive: true });
    fs.writeFileSync(path.join(root, "old"), "replacement");
  }
  if (mode === "unreadable") {
    const locked = path.join(root, "locked");
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, "hidden.html"), "x");
    fs.chmodSync(locked, 0);
  }
  if (mode === "encoding") fs.writeFileSync(path.join(root, "a.html"), Buffer.from([0xff]));
  const server = fakeServer(dir);
  const result = spawnSync(process.execPath, [script, root], { encoding: "utf8", timeout: 15000,
    env: { ...process.env, GIT_TRACE: mode === "replaced" ? path.join(dir, "missing/trace") : "1",
      MODE: mode, TAILWIND_SERVER: server, TAILWIND_TIMEOUT_MS: mode === "timeout" ? "800" : "5000",
      TAILWIND_TEST_MODE: mode === "compat" ? "0" : undefined } });
  if (mode === "unreadable") fs.chmodSync(path.join(root, "locked"), 0o700);
  assert.ifError(result.error);
  assert.equal(result.status, ["ok", "scope", "compat", "restore", "tw-", "ui:", "replaced"].includes(mode) ? 0 : 2,
    result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  return report;
}

function serverMain() {
  const mode = process.env.MODE;
  function send(message) {
    const body = JSON.stringify(message);
    process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
  }
  let input = "", open = false, rootUri;
  process.stdin.on("data", chunk => {
    input += chunk;
    while (input.includes("\r\n\r\n")) {
      const start = input.indexOf("\r\n\r\n") + 4;
      const end = start + Number(input.match(/Content-Length: (\d+)/)[1]);
      if (input.length < end) return;
      const m = JSON.parse(input.slice(start, end));
      input = input.slice(end);
      if (m.method === "initialize") {
        rootUri = m.params.rootUri;
        const options = m.params.initializationOptions;
        if (mode === "compat" ? options !== undefined : JSON.stringify(options) !== '{"testMode":true}')
          return send({ id: m.id, error: { code: -32602 } });
        send({ id: m.id, result: {} });
      }
      if (m.id === 3) {
        const [current, all, exclude, global, root, closed, other] = m.result;
        if (global.files || root.files || closed.files || other.files || current.lint.cssConflict !== "warning")
          return send({ id: 3, error: { code: -32603 } });
        const probe = open.endsWith("probe.html");
        const valid = probe ? !current.files && !all.tailwindCSS.files && !Array.isArray(exclude)
          : [current.files?.exclude, all.tailwindCSS.files?.exclude, exclude].every(v => Array.isArray(v) && !v.length);
        const diagnostics = valid ? [{ code: "cssConflict" }] : [];
        send({ method: "textDocument/publishDiagnostics", params: { uri: open, diagnostics } });
      }
      if (m.method === "textDocument/completion") {
        const items = ["inline-block", "block", "hidden"].map(name => ({ label: mode + name }));
        send({ id: m.id, result: mode === "ui:" ? [{ label: "ui:" }] : { items } });
      }
      if (m.method === "textDocument/didClose") open = false;
      if (m.method !== "textDocument/didOpen") continue;
      if (open) process.exit(1);
      const uri = m.params.textDocument.uri;
      open = uri;
      const probe = uri.endsWith("probe.html");
      if (probe) {
        if (mode === "switch") require("node:child_process").execFileSync("git", ["switch", "-q", "-c", "moved"]);
        const projects = mode === "unknown" ? [] : [{ config: process.cwd() + "/style.css" }];
        for (const message of ["[Global] Creating projects: " + JSON.stringify(projects), "Loaded tailwindcss v4.0.0: local"])
          send({ method: "window/logMessage", params: { type: 3, message } });
      }
      if (mode === "scope" && (probe || uri.endsWith("/venv/test.html"))) {
        const section = "tailwindCSS";
        send({ id: 3, method: "workspace/configuration", params: { items: [
          { section, scopeUri: uri }, { scopeUri: uri }, { section: "tailwindCSS.files.exclude", scopeUri: uri },
          { section }, { section, scopeUri: rootUri },
          { section, scopeUri: rootUri + "/a.html" }, { section: "editor", scopeUri: uri },
        ] } });
        continue;
      }
      if (mode === "restore" && uri.endsWith("a.html")) {
        if (m.params.textDocument.text !== "x") process.exit(1);
        require("node:fs").writeFileSync("a.html", "x");
      }
      if (["drift", "restore"].includes(mode) && probe) require("node:fs").writeFileSync("a.html", "edited");
      if (mode === "timeout" && uri.endsWith("a.html")) {
        send({ method: "textDocument/publishDiagnostics", params: { uri: uri + ".other", diagnostics: [] } });
        continue;
      }
      const prefix = ["tw-", "ui:", "badprobe"].includes(mode) ? mode : "";
      const matches = m.params.textDocument.text.includes('class="' + prefix + 'block ' + prefix + 'hidden"');
      const diagnostics = probe && matches && mode !== "badprobe" ? [{ code: "cssConflict" }] : [];
      send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
    }
  });
}

test("空回执计作零告警，探针不计入结果", t => {
  const r = fixture(t, "ok");
  assert.deepEqual([r.status, r.received, r.issues], ["complete", 3, 0]);
  assert.ok(r.files.some(row => row.file === "b.HTML" && row.status === "clean"));
});
test("完整配置、Tailwind 分节和排除列表仅对当前 Git 清单文档覆盖默认排除", t => {
  const r = fixture(t, "scope");
  assert.deepEqual([r.received, r.issues, r.files.find(f => f.file === "venv/test.html").status], [4, 1, "issues"]);
});
test("关闭 testMode 时完全省略初始化选项，照常核验探针与清单", t => {
  const r = fixture(t, "compat");
  assert.deepEqual([r.probe, r.received], [true, 3]);
});
test("目录被普通文件替换后跳过已删除的子文件", t => {
  assert.equal(fixture(t, "replaced").expected, 3);
});
for (const prefix of ["tw-", "ui:"])
  test("带前缀的探针仍需真实冲突回执 " + prefix, t => {
    const r = fixture(t, prefix);
    assert.deepEqual([r.prefix, r.probe, r.received], [prefix, true, 3]);
  });
test("Git 以警告跳过未跟踪目录时拒绝完整扫描", { skip: process.getuid?.() === 0 }, t => {
  const r = fixture(t, "unreadable");
  assert.equal(r.status, "failed");
  assert.match(r.error, /locked/);
});
test("其他文件的诊断不能填补缺口，继续检查剩余文件", t => {
  const r = fixture(t, "timeout");
  assert.deepEqual([r.status, r.files[0].status, r.received], ["incomplete", "missing", 2], r.error);
});
for (const [mode, status] of [["restore", "complete"], ["unknown", "unrecognized"], ["drift", "drift"], ["badprobe", "failed"]])
  test(mode, t => {
    const r = fixture(t, mode);
    assert.equal(r.status, status);
    assert.equal(r.files.length, r.expected);
    if (mode === "badprobe") assert.ok(r.files.every(f => f.status === "unattempted"));
  });

test("不存在的项目仍输出 JSON", () => {
  const result = spawnSync(process.execPath, [script, script + "/missing"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.equal(JSON.parse(result.stdout).status, "failed");
});


test("无效编码标注失败文件，保留完整清单并继续诊断", t => {
  const r = fixture(t, "encoding");
  assert.deepEqual([r.status, r.expected, r.received], ["incomplete", 3, 2]);
  assert.deepEqual(r.files[0], { file: "a.html", status: "failed", error: "Invalid UTF-8" });
});

test("按实际工作区绑定扫描、子包和报告，即使 HEAD 和源码相同", t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tw-worktree-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const main = path.join(dir, "main");
  const linked = path.join(dir, "linked");
  fs.mkdirSync(path.join(main, "pkg"), { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: main, encoding: "utf8" }).trim();
  git("init", "-q", "--template=");
  fs.writeFileSync(path.join(main, "pkg/style.css"), "/* package */");
  fs.writeFileSync(path.join(main, "style.css"), "/* root */");
  fs.writeFileSync(path.join(main, ".gitignore"), "node_modules/\n");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "seed");
  git("switch", "-q", "--detach");
  git("worktree", "add", "-q", "--detach", linked);
  const head = git("rev-parse", "HEAD");
  for (const root of [main, linked]) {
    fs.mkdirSync(path.join(root, "node_modules/tailwindcss"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules/tailwindcss/package.json"), '{"version":"4.0.0"}');
  }
  const server = fakeServer(dir);
  const invoke = (cwd, args, mode = "ok") => spawnSync(process.execPath, [script, ...args], {
    cwd, encoding: "utf8", timeout: 15000, env: { ...process.env, TAILWIND_SERVER: server, MODE: mode },
  });
  const scan = (cwd, args, expectedRoot, expectedWorktree = expectedRoot) => {
    const result = invoke(cwd, args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual([report.root, report.worktree, report.branch, report.head], [expectedRoot, expectedWorktree, null, head]);
    return report;
  };
  const mainReport = scan(path.join(main, "pkg"), [], main);
  for (const args of [["--worktree", ""], ["--worktree="]]) {
    const empty = invoke(main, args);
    assert.equal(empty.status, 2, empty.stdout + empty.stderr);
    const report = JSON.parse(empty.stdout);
    assert.equal(report.status, "failed");
    assert.deepEqual(report.files, []);
    assert.match(report.error, /--worktree must not be empty/);
  }
  const alias = path.join(dir, "linked-alias");
  fs.symlinkSync(linked, alias, "dir");
  const linkedReport = scan(main, [alias, "--head", head], linked);
  assert.equal(mainReport.before, linkedReport.before);
  scan(main, ["--worktree", linked], linked);
  scan(path.join(linked, "pkg"), [], linked);
  scan(main, [path.join(linked, "pkg"), "style.css", "--worktree", linked], path.join(linked, "pkg"), linked);

  const reportPath = path.join(dir, "report.json");
  fs.writeFileSync(reportPath, JSON.stringify(mainReport));
  const emptyCheck = invoke(main, ["--check", reportPath, "--worktree", ""]);
  assert.equal(emptyCheck.status, 2, emptyCheck.stderr);
  assert.match(emptyCheck.stderr, /--worktree must not be empty/);
  for (const report of [mainReport, linkedReport]) {
    fs.writeFileSync(reportPath, JSON.stringify(report));
    const checked = invoke(main, ["--check", reportPath, "--worktree", linked]);
    assert.equal(checked.status, report === linkedReport ? 0 : 2);
    if (report === mainReport) assert.match(checked.stderr, /expected .*linked.*actual .*main/);
  }
  const differentConfig = invoke(main, [linked, "different.css", "--worktree", linked, "--check", reportPath]);
  assert.equal(differentConfig.status, 2);
  assert.match(differentConfig.stderr, /config mismatch.*different\.css.*style\.css/);
  const nested = path.join(main, "lost-worktree");
  git("worktree", "add", "-q", "--detach", nested);
  git("worktree", "remove", nested);
  fs.mkdirSync(nested);
  const rebound = invoke(main, ["--worktree", nested]);
  assert.equal(rebound.status, 2);
  assert.match(JSON.parse(rebound.stdout).error, /worktree mismatch.*lost-worktree.*main"/);
  const outside = path.join(linked, "outside");
  fs.symlinkSync(path.join(main, "pkg"), outside, "dir");
  for (const [args, error] of [
    [[path.join(main, "pkg"), "--worktree", linked], /worktree mismatch.*linked.*main/],
    [[outside, "--worktree", linked], /worktree mismatch.*linked.*main/],
    [[linked, "--branch", "expected-branch"], /expected-branch.*actual null/],
    [[linked, "--head", "missing-commit"], /missing-commit.*actual HEAD/],
    [[path.join(dir, "missing")], /missing.*ENOENT/],
  ]) {
    const result = invoke(main, args);
    assert.equal(result.status, 2);
    assert.match(JSON.parse(result.stdout).error, error);
  }
  fs.unlinkSync(outside);
  fs.writeFileSync(path.join(linked, "style.css"), "/* edited */");
  assert.match(invoke(main, ["--check", reportPath, "--worktree", linked]).stderr, /digest mismatch/);
  const switched = invoke(main, [linked], "switch");
  assert.equal(switched.status, 2);
  assert.match(JSON.parse(switched.stdout).error, /branch mismatch.*expected null.*actual "moved"/);
});
