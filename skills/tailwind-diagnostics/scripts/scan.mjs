#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const languages = {
  html: "html", htm: "html", css: "css", scss: "scss", less: "less",
  mjs: "javascript", cjs: "javascript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascriptreact", ts: "typescript", tsx: "typescriptreact",
  vue: "vue", svelte: "svelte", astro: "astro", mdx: "mdx", php: "php",
};
const gitPath = file => file.split(path.sep).join("/");
const timeout = Number(process.env.TAILWIND_TIMEOUT_MS ?? 15000);
const report = { status: "failed", files: [] };

function git(directory, args, optional = false) {
  const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
  if (optional && result.status === 1) return null;
  if (result.status !== 0)
    throw Error(`Expected Git worktree at ${directory}, could not resolve it: ${result.error?.code ?? result.stderr.trim()}`);
  return result.stdout.replace(/\r?\n$/, "");
}

function match(expected, actual) {
  for (const [key, value] of Object.entries(expected)) {
    if (actual[key] !== value)
      throw Error(`${key} mismatch: expected ${JSON.stringify(value)}, actual ${JSON.stringify(actual[key])}`);
  }
}

function resolveTarget(directory, options = {}) {
  if (options.worktree === "") throw Error("--worktree must not be empty");
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) {
    if (process.env[name] !== undefined)
      throw Error(`Expected Git worktree from the selected directory, but ${name} overrides it`);
  }
  const expected = options.worktree === undefined ? undefined : fs.realpathSync(options.worktree);
  const selected = directory ?? expected ?? process.cwd();
  const worktree = fs.realpathSync(git(selected, ["rev-parse", "--show-toplevel"]));
  if (expected !== undefined) match({ worktree: expected }, { worktree });
  const physical = fs.realpathSync(selected);
  const relative = path.relative(worktree, physical);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
    throw Error(`Expected Git worktree to contain ${physical}, actual root: ${worktree}`);
  const target = {
    root: directory === undefined ? worktree : physical,
    worktree,
    branch: git(worktree, ["symbolic-ref", "--quiet", "HEAD"], true)?.replace(/^refs\/heads\//, "") ?? null,
    head: git(worktree, ["rev-parse", "--verify", "--quiet", "HEAD"], true),
  };
  if (options.branch !== undefined) match({ branch: options.branch.replace(/^refs\/heads\//, "") }, target);
  if (options.head !== undefined) {
    const commit = git(worktree, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${options.head}^{commit}`], true);
    if (!commit) throw Error(`Expected commit ${options.head} cannot be resolved, actual HEAD: ${target.head}`);
    match({ head: commit }, target);
  }
  return target;
}

function snapshot(root, capture = false) {
  const listing = spawnSync("git", ["ls-files", "-co", "--exclude-standard", "-z", "--", "."],
    { cwd: root, maxBuffer: 32 << 20, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  if (listing.error) throw listing.error;
  // A directory read failure can exit 0. Trace and deprecation notices are unrelated.
  const diagnostic = listing.stderr.match(/^(?:warning: (?:could not open directory|could not read|unable to access|failed to |cannot )|error:|fatal:).*$/m);
  if (listing.status !== 0 || diagnostic) throw Error("Incomplete Git inventory: " + (diagnostic?.[0] ?? listing.status));
  const names = listing.stdout.split("\0").filter(Boolean);
  const hash = createHash("sha256");
  const sources = [];
  for (const file of [...new Set(names)].sort()) {
    const full = path.join(root, file);
    let stat;
    try { stat = fs.lstatSync(full, { throwIfNoEntry: false }); }
    catch (error) {
      if (error.code === "ENOTDIR") continue; // A tracked directory was replaced by a file.
      throw error;
    }
    if (!stat) continue;
    if (!stat.isFile() || fs.realpathSync(full) !== full) throw Error("Unsupported file: " + file);
    const bytes = fs.readFileSync(full);
    hash.update(file + "\0" + bytes.length + "\0").update(bytes);
    const language = languages[path.extname(file).slice(1).toLowerCase()];
    if (capture && typeof language === "string")
      sources.push({ file, language, bytes });
  }
  return { names: new Set(names), sources, digest: hash.digest("hex") };
}

// One outstanding operation. Ignore notifications for closed or unrelated documents.
async function scan(target, config) {
  const { root } = target;
  const uri = file => pathToFileURL(path.resolve(root, file)).href;
  Object.assign(report, target);
  const initial = snapshot(root, true);
  report.files = initial.sources.map(({ file }) => ({ file, status: "unattempted" }));
  report.before = initial.digest;
  report.expected = initial.sources.length;
  const req = createRequire(path.join(root, "package.json"));
  report.version = req("tailwindcss/package.json").version;
  if (config && (path.isAbsolute(config) || config.split("/").includes("..") ||
      !initial.names.has(config) || !fs.statSync(path.join(root, config)).isFile())) throw Error("Invalid config");
  const server = spawn(process.env.TAILWIND_SERVER ?? "tailwindcss-language-server", ["--stdio"],
    { cwd: root, stdio: ["pipe", "pipe", "ignore"] });
  let pending, failure, sourceUri, buffer = Buffer.alloc(0), loaded = false;
  function fail(error) {
    failure ??= error;
    pending?.reject(failure);
  }
  function send(message) {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    server.stdin.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
  }
  function wait(matches, message) {
    if (failure) throw failure;
    let timer;
    return new Promise((resolve, reject) => {
      pending = { matches, resolve, reject };
      timer = setTimeout(() => reject(Error("No response: " + message.method)), timeout);
      send(message);
    }).finally(() => { clearTimeout(timer); pending = null; });
  }
  const settings = { tailwindCSS: { validate: true, lint: { cssConflict: "warning" },
    experimental: config ? { configFile: config } : {} } };
  const sourceSettings = { ...settings, tailwindCSS: { ...settings.tailwindCSS, files: { exclude: [] } } };
  function receive({ method, id, params, result, error }) {
    if (method && id !== undefined) {
      const reply = method === "workspace/configuration" ? params.items.map(({ section, scopeUri }) => {
        // Git determines the source list. Keep default exclusions for project discovery and probes.
        const scoped = sourceUri && scopeUri === sourceUri ? sourceSettings : settings;
        return section ? section.split(".").reduce((v, k) => v?.[k], scoped) ?? {} : scoped;
      }) : null;
      send({ id, result: reply });
      return;
    }
    if (method === "window/logMessage" || method === "window/showMessage") {
      const text = params.message;
      if (process.env.TAILWIND_DEBUG) console.error(text);
      if (text.includes("Loaded tailwindcss v" + report.version + ":")) loaded = true;
      if (text.includes("[Global] Creating projects: ")) {
        const projects = JSON.parse(text.split("[Global] Creating projects: ")[1]);
        report.configs = projects.map(p => gitPath(path.relative(root, p.config)));
        if (projects.length !== 1 || !initial.names.has(report.configs[0])
            || (config && config !== report.configs[0]) || projects[0].tailwind?.isDefaultVersion) {
          report.status = "unrecognized";
          fail(Error("Expected one Tailwind project"));
        }
      }
      if (params.type === 1) fail(Error("Language server error"));
    }
    if (error) fail(Error("LSP error " + error.code));
    if (pending?.matches({ method, id, params })) pending.resolve(result ?? params);
  }
  server.on("error", fail);
  server.stdin.on("error", fail);
  server.on("exit", () => fail(Error("Language server exited")));
  server.stdout.on("data", data => {
    buffer = Buffer.concat([buffer, data]);
    try {
      for (;;) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const size = Number(buffer.toString("ascii", 0, end).match(/Content-Length: *(\d+)/i)[1]);
        if (buffer.length < end + 4 + size) return;
        receive(JSON.parse(buffer.toString("utf8", end + 4, end + 4 + size)));
        buffer = buffer.subarray(end + 4 + size);
      }
    } catch (e) { fail(e); }
  });
  async function diagnose(file, languageId, text, tryPrefix = false) {
    const doc = { uri: uri(file), languageId, version: 1, text };
    if (initial.names.has(file)) sourceUri = doc.uri;
    try {
      const receipt = await wait(m => m.method === "textDocument/publishDiagnostics"
        && m.params.uri === doc.uri && (m.params.version == null || m.params.version === doc.version),
        { method: "textDocument/didOpen", params: { textDocument: doc } });
      if (!Array.isArray(receipt.diagnostics)) throw Error("Invalid diagnostics");
      // Ask the loaded project for a prefix only if the ordinary probe failed.
      if (tryPrefix && loaded && !receipt.diagnostics.some(d => d.code === "cssConflict")) {
        const result = await wait(m => m.id === 2, { id: 2, method: "textDocument/completion", params: {
          textDocument: { uri: doc.uri }, position: { line: 0, character: text.indexOf("block") },
        } });
        const labels = new Set((result?.items ?? result ?? []).map(item => item.label));
        for (const label of labels) {
          if (!label.endsWith("block")) continue;
          const prefix = label.slice(0, -5);
          if (prefix && labels.has(prefix + "hidden")) { report.prefix = prefix; break; }
        }
        if (!report.prefix && report.version.startsWith("4.")) {
          const variants = [...labels].filter(label => /^[a-z]+:$/.test(label));
          if (variants.length === 1) report.prefix = variants[0];
        }
      }
      return receipt.diagnostics.map(({ code, severity, range, message }) => ({ code, severity, range, message }));
    } finally {
      sourceUri = undefined;
      send({ method: "textDocument/didClose", params: { textDocument: { uri: doc.uri } } });
    }
  }
  try {
    await wait(m => m.id === 1, { id: 1, method: "initialize", params: {
      processId: process.pid, rootUri: uri("."), workspaceFolders: [{ uri: uri("."), name: "project" }],
      initializationOptions: process.env.TAILWIND_TEST_MODE === "0" ? undefined : { testMode: true },
      capabilities: { workspace: { configuration: true, workspaceFolders: true, didChangeWatchedFiles: { dynamicRegistration: true } }, textDocument: { publishDiagnostics: {} } },
    } });
    send({ method: "initialized", params: {} });
    let probeFile = "tailwind-probe.html";
    while (initial.names.has(probeFile)) probeFile = "_" + probeFile;
    let probe = await diagnose(probeFile, "html", '<div class="block hidden"></div>', true);
    if (report.prefix) {
      do { probeFile = "_" + probeFile; } while (initial.names.has(probeFile));
      probe = await diagnose(probeFile, "html", '<div class="' + report.prefix + 'block ' + report.prefix + 'hidden"></div>');
    }
    report.probe = probe.some(d => d.code === "cssConflict");
    if (!loaded || !report.configs?.length || !report.probe) {
      report.status = loaded ? "failed" : "unrecognized";
      throw Error("Project version or cssConflict probe not verified");
    }
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    for (const [index, { file, language, bytes }] of initial.sources.entries()) {
      const row = report.files[index];
      row.status = "failed";
      try {
        row.diagnostics = await diagnose(file, language, decoder.decode(bytes));
        row.status = row.diagnostics.length ? "issues" : "clean";
      } catch (e) {
        if (e.message.startsWith("No response")) row.status = "missing";
        else if (e.code === "ERR_ENCODING_INVALID_ENCODED_DATA") row.error = "Invalid UTF-8";
        else throw e;
      }
    }
    if (failure) throw failure;
    report.status = report.expected && report.files.every(f => f.diagnostics) ? "complete" : "incomplete";
  } finally {
    server.kill();
    match(target, resolveTarget(root));
    report.after = snapshot(root).digest;
    if (report.after !== report.before) report.status = "drift";
  }
}

let check;
try {
  const { values, positionals: [directory, configArg] } = parseArgs({
    allowPositionals: true,
    options: {
      worktree: { type: "string" }, branch: { type: "string" },
      head: { type: "string" }, check: { type: "string" },
    },
  });
  check = values.check;
  report.root = directory ?? values.worktree ?? process.cwd();
  const target = resolveTarget(directory, values);
  const config = configArg && gitPath(path.normalize(configArg));
  if (check !== undefined) {
    const saved = JSON.parse(fs.readFileSync(check, "utf8"));
    match(target, saved);
    if (config) match({ config }, { config: saved.configs?.[0] });
    if (saved.status !== "complete" || !(saved.expected > 0) || saved.received !== saved.expected ||
        !saved.probe || !saved.before || saved.after !== saved.before)
      throw Error("Report is incomplete or its scan snapshot changed");
    const { root } = target;
    match({ digest: saved.before }, { digest: snapshot(root).digest });
    match(target, resolveTarget(root));
  } else {
    await scan(target, config);
  }
}
catch (e) {
  if (check !== undefined) console.error(e.message);
  if (report.status === "complete") report.status = "failed";
  if (e.code === "MODULE_NOT_FOUND") report.status = "unrecognized";
  report.error = e.message;
  process.exitCode = 2;
}
if (check === undefined) {
  report.received = report.files.filter(f => f.diagnostics).length;
  report.issues = report.files.reduce((total, f) => total + (f.diagnostics?.length ?? 0), 0);
  console.log(JSON.stringify(report, null, 2));
  if (report.status !== "complete") process.exitCode = 2;
}
