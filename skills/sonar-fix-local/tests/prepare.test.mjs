import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkSnapshot, generateCoverage, prepare, read, save } from "../scripts/local.mjs";

function fixture(t, settings, { yaml = false, languages = [], onFirstGet } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "sonar-prepare-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "project");
  fs.mkdirSync(root);
  execFileSync("git", ["init", "-q", "--template="], { cwd: root });
  // 配置导出测试只需要固定的 HEAD 标识，不创建提交。
  fs.writeFileSync(
    path.join(root, ".git/HEAD"),
    "0123456789abcdef0123456789abcdef01234567\n",
  );
  fs.writeFileSync(path.join(root, ".gitignore"), ".env.local\n");
  fs.writeFileSync(path.join(root, ".env.local"), "SONAR_TOKEN=squ_fixture\n");
  fs.writeFileSync(
    path.join(root, "sonar-project.properties"),
    "sonar.projectKey=fixture\n",
  );
  fs.writeFileSync(path.join(root, "business.ts"), "export const total = 1;\n");
  const previous = {
    SONAR_TOKEN: process.env.SONAR_TOKEN,
    SONAR_HOST_URL: process.env.SONAR_HOST_URL,
  };
  Object.assign(process.env, {
    SONAR_TOKEN: "squ_fixture",
    SONAR_HOST_URL: "https://sonar.rydev.work",
  });
  t.after(() => {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push(url);
    if (calls.length === 1) onFirstGet?.(root);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(url.origin, "https://sonar.rydev.work");
    if (url.pathname === "/api/server/version")
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => Buffer.from("26.10.0.133078"),
      };
    if (url.pathname === "/api/qualityprofiles/backup")
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => Buffer.from("<profile><rules/></profile>"),
      };
    if (url.pathname === "/api/plugins/download") {
      assert.equal(url.searchParams.get("plugin"), "yaml");
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => Buffer.from("PKfixture"),
      };
    }
    const responses = {
      "/api/plugins/installed": { plugins: [] },
      "/api/qualityprofiles/search": {
        profiles: ["js", "ts", ...(yaml ? ["yaml"] : []), ...languages].map((language) => ({
          language,
          name: language,
          activeRuleCount: 0,
        })),
      },
      "/api/qualitygates/get_by_project": { qualityGate: { name: "fixture" } },
      "/api/qualitygates/show": { conditions: [] },
      "/api/settings/values": {
        settings: settings.filter((setting) =>
          !url.searchParams.has("keys") || url.searchParams.get("keys").split(",").includes(setting.key),
        ),
      },
    };
    assert.ok(responses[url.pathname], `Unexpected GET ${url.pathname}`);
    return { ok: true, status: 200, json: async () => responses[url.pathname] };
  };
  return {
    base,
    root,
    calls,
    prepare: () => prepare(root, { cache: path.join(base, "cache"), fetcher }),
    options: { cache: path.join(base, "cache"), fetcher },
  };
}

test("Sonar 以规范化根目录区分同一 HEAD 的工作区，续跑和报告须匹配", async (t) => {
  const { base, root, calls, options } = fixture(t, []);
  const main = fs.realpathSync(root);
  const linked = path.join(fs.realpathSync(base), "linked");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(main, "symbolic-ref", "HEAD", "refs/heads/main");
  fs.mkdirSync(path.join(main, "src"));
  fs.writeFileSync(path.join(main, "src/file.ts"), "export {};");
  git(main, "add", ".");
  git(main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "seed");
  git(main, "switch", "-q", "--detach");
  git(main, "worktree", "add", "-q", "--detach", linked);
  const head = git(main, "rev-parse", "HEAD");
  const previous = process.cwd();
  try {
    process.chdir(path.join(main, "src"));
    const mainRun = await prepare(undefined, options);
    const selected = await prepare(linked, { ...options, head, worktree: main });
    const boundRun = await prepare(undefined, { ...options, worktree: linked });
    process.chdir(path.join(linked, "src"));
    const cwdRun = await prepare(undefined, options);
    const state = run => read(path.join(run, "state.json"));
    const manifest = run => read(path.join(run, "source-manifest.json"));
    for (const [run, expectedRoot] of [[mainRun, main], [selected, linked], [boundRun, linked], [cwdRun, linked]]) {
      for (const data of [state(run), manifest(run)])
        assert.deepEqual([data.root, data.branch, data.head], [expectedRoot, null, head]);
    }
    assert.equal(state(mainRun).projectKey, state(selected).projectKey);
    assert.equal(manifest(mainRun).sourceFingerprint, manifest(selected).sourceFingerprint);
    process.chdir(main);
    const report = path.join(base, "fresh.info");
    const command = [process.execPath, "-e", `
      const fs = require("node:fs");
      if (process.cwd() !== ${JSON.stringify(linked)}) process.exit(1);
      fs.writeFileSync(${JSON.stringify(report)}, "SF:business.ts\\nDA:1,1\\nend_of_record\\n");
    `];
    await assert.rejects(generateCoverage(selected, path.join(main, "foreign.info"), command), /root 不匹配.*linked.*project/);
    await generateCoverage(selected, report, command);
    assert.equal(read(path.join(selected, "coverage-receipt.json")).root, linked);
    assert.equal(fs.readFileSync(path.join(selected, "source/src/file.ts"), "utf8"), "export {};");

    const cli = (script, ...args) => spawnSync(process.execPath, [
      fileURLToPath(new URL(`../scripts/${script}.mjs`, import.meta.url)), ...args,
    ], { cwd: main, encoding: "utf8" });
    const check = (run, ...args) => cli("local", "check", run, ...args, "--worktree", linked);
    for (const [script, args] of [
      ["local", ["check", mainRun]],
      ["local", ["coverage", mainRun, "lcov.info", "--worktree", linked, "--", process.execPath]],
      ["local", ["collect", mainRun]],
      ["runtime", ["start", mainRun]],
      ["runtime", ["scan", mainRun]],
    ]) {
      const rejected = cli(script, ...args, ...(args.includes("--") ? [] : ["--worktree", linked]));
      assert.equal(rejected.status, 1, rejected.stderr);
      assert.match(rejected.stderr, /root 不匹配.*linked.*project/);
    }
    const resultPath = path.join(base, "result.json");
    const result = {
      root: linked, head, branch: null, project: state(selected).project,
      sourceFingerprint: manifest(selected).sourceFingerprint, analysisId: "fixture",
      scanAudit: { complete: true }, snapshotMatchesCurrent: true,
    };
    const { scanAudit, snapshotMatchesCurrent, ...receipt } = result;
    save(path.join(selected, "analysis-success.json"), receipt);
    save(resultPath, result);
    assert.equal(check(selected, resultPath).status, 0);
    save(resultPath, { ...result, root: main });
    assert.match(check(selected, resultPath).stderr, /root 不匹配.*linked.*project/);
    save(resultPath, result);
    save(path.join(selected, "analysis-success.json"), { ...receipt, root: main });
    assert.match(check(selected, resultPath).stderr, /root 不匹配.*linked.*project/);

    const onlineCalls = calls.length;
    await assert.rejects(prepare(linked, { ...options, branch: "requested" }), /branch 不匹配.*requested.*null/);
    await assert.rejects(prepare(linked, { ...options, head: "missing-commit" }), /missing-commit.*实际 HEAD/);
    assert.equal(calls.length, onlineCalls);
    git(linked, "switch", "-qc", "moved");
    assert.match(check(selected).stderr, /branch 不匹配.*null.*moved/);
    const literalPath = cli("local", "prepare", "--branch", "expected", "--", linked);
    assert.equal(literalPath.status, 1, literalPath.stderr);
    assert.match(literalPath.stderr, /branch 不匹配.*expected.*moved/);
    git(main, "worktree", "remove", "--force", linked);
    assert.match(check(selected).stderr, /linked.*ENOENT/);
    const nested = path.join(main, "lost-worktree");
    git(main, "worktree", "add", "-q", "--detach", nested);
    git(main, "worktree", "remove", nested);
    fs.mkdirSync(nested);
    const rebound = cli("local", "prepare", "--worktree", nested, "--branch", "expected");
    assert.equal(rebound.status, 1, rebound.stderr);
    assert.match(rebound.stderr, /root 不匹配.*lost-worktree.*project"/);
  } finally {
    process.chdir(previous);
  }
});

test("显式子项目使用自身规则、源码和覆盖率工作目录，锁仍按 worktree 所属仓库共享", async (t) => {
  const { base, root, calls, options } = fixture(t, []);
  const project = fs.realpathSync(root);
  const web = path.join(project, "apps/web");
  fs.mkdirSync(web, { recursive: true });
  fs.writeFileSync(path.join(web, "sonar-project.properties"), "sonar.projectKey=web-project\n");
  fs.writeFileSync(path.join(web, "page.ts"), "export {};\n");
  const fullRun = await prepare(project, options);
  const run = await prepare(web, options);
  const state = read(path.join(run, "state.json"));
  const manifest = read(path.join(run, "source-manifest.json"));
  assert.deepEqual([state.root, state.projectRoot], [project, web]);
  assert.deepEqual([manifest.root, manifest.projectRoot], [project, web]);
  assert.equal(state.projectKey, read(path.join(fullRun, "state.json")).projectKey);
  assert.equal(calls.findLast(url => url.pathname === "/api/qualityprofiles/search").searchParams.get("project"), "web-project");
  assert.deepEqual(manifest.files.map(([name]) => name), ["page.ts", "sonar-project.properties"]);
  const report = path.join(base, "web.info");
  await generateCoverage(run, report, [process.execPath, "-e", `
    if (process.cwd() !== ${JSON.stringify(web)}) process.exit(1);
    require("node:fs").writeFileSync(${JSON.stringify(report)},
      "SF:" + process.cwd() + "/page.ts\\nDA:1,1\\nend_of_record\\n");
  `]);
  assert.equal(read(path.join(run, "coverage-receipt.json")).projectRoot, web);
  assert.match(fs.readFileSync(path.join(run, "source/coverage/lcov.info"), "utf8"), /^SF:page\.ts/m);
});

test("被忽略的中间目录符号链接不能把主工作区源码带入快照", async (t) => {
  const { base, root, options } = fixture(t, []);
  const main = fs.realpathSync(root);
  const linked = path.join(fs.realpathSync(base), "linked");
  const git = (...args) => execFileSync("git", args, { cwd: main, encoding: "utf8" }).trim();
  git("symbolic-ref", "HEAD", "refs/heads/main");
  fs.appendFileSync(path.join(main, ".gitignore"), "src\n");
  fs.mkdirSync(path.join(main, "src"));
  fs.writeFileSync(path.join(main, "src/page.ts"), "export const total = 1;\n");
  git("add", ".");
  git("add", "-f", "src/page.ts");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "seed");
  git("worktree", "add", "-q", "--detach", linked);
  const run = await prepare(linked, options);
  assert.equal(checkSnapshot(run), true);

  fs.rmSync(path.join(linked, "src"), { recursive: true });
  fs.symlinkSync(path.join(main, "src"), path.join(linked, "src"), "dir");
  fs.writeFileSync(path.join(main, "src/page.ts"), "export const total = 2;\n");
  assert.throws(() => checkSnapshot(run), /符号链接源码：src\/page\.ts/);
  await assert.rejects(prepare(linked, options), /符号链接源码：src\/page\.ts/);
});

test("prepare 在首次 GET 前拒绝 Scanner 不支持的续行及无效本地参数", async (t) => {
  const f = fixture(t, []);
  for (const [setting, error] of [
    ["sonar.exclusions=src/**,\\\n  tests/**", /不支持续行/],
    ["sonar.filesize.limit=large", /整数字符串/],
  ]) {
    fs.writeFileSync(path.join(f.root, "sonar-project.properties"), "sonar.projectKey=one\n" + setting);
    await assert.rejects(f.prepare(), error);
    assert.equal(f.calls.length, 0);
  }
});

test("导出期间项目标识发生变化时不接受错配快照", async (t) => {
  const writeProject = (root, key) =>
    fs.writeFileSync(path.join(root, "sonar-project.properties"), "sonar.projectKey=" + key);
  const f = fixture(t, [], { onFirstGet: root => writeProject(root, "two") });
  writeProject(f.root, "one");
  await assert.rejects(f.prepare(), /变化/);
  assert.equal(f.calls.find(u => u.pathname === "/api/qualityprofiles/search").searchParams.get("project"), "one");
});

test("快照无法包含项目配置时不发起 GET", async (t) => {
  const f = fixture(t, []);
  fs.appendFileSync(path.join(f.root, ".gitignore"), "sonar-project.properties\n");
  await assert.rejects(f.prepare(), /清单缺少 sonar-project.properties/);
  assert.equal(f.calls.length, 0);
});

test("严格 umask 下 YAML 插件仍可供容器读取，运行目录保持私有", async (t) => {
  const previous = process.umask(0o077);
  t.after(() => process.umask(previous));
  const f = fixture(t, [], { yaml: true });
  const run = await f.prepare();
  assert.equal(fs.statSync(path.join(run, "yaml.jar")).mode & 0o777, 0o644);
  assert.equal(fs.statSync(run).mode & 0o777, 0o700);
});

for (const [key, fields] of [
  ["sonar.issue.ignore.multicriteria", { ruleKey: "typescript:S3776", resourceKey: "**/generated/**" }],
  ["sonar.issue.ignore.allfile", { fileRegexp: "@Generated" }],
  ["sonar.issue.ignore.block", { beginBlockRegexp: "START-NOSCAN", endBlockRegexp: "END-NOSCAN" }],
  ["sonar.issue.enforce.multicriteria", { ruleKey: "typescript:S3776", resourceKey: "business.ts" }],
])
for (const [name, value] of [
  [
    "结构化数组",
    {
      fieldValues: [
        fields,
      ],
    },
  ],
  [
    "结构化对象",
    {
      fieldValues: {
        fieldValues: [
          {
            value: fields,
          },
        ],
      },
    },
  ],
  ["旧 scalar", { value: "criteria-1" }],
  ["旧数组", { values: ["criteria-1"] }],
])
  test(`配置导出拒绝未支持的 ${key}：${name}`, async (t) => {
    const f = fixture(t, [
      { key, ...value },
    ]);
    await assert.rejects(f.prepare(), /需同步完整子配置/);
  });

for (const [key, values] of [
  ["sonar.test.inclusions", ["tests/**/*.ts"]],
  ["sonar.javascript.exclusions", ["**/generated/**"]],
  ["sonar.javascript.file.suffixes", [".js", ".cjs"]],
  ["sonar.typescript.file.suffixes", [".ts"]],
  ["sonar.css.file.suffixes", [".css", ".scss"]],
  ["sonar.html.file.suffixes", [".html"]],
  ["sonar.yaml.file.suffixes", [".yaml"]],
  ["sonar.docker.file.patterns", ["Dockerfile", "*.dockerfile"]],
  ["sonar.text.inclusions", ["**/*.custom-config"]],
  ["sonar.text.excluded.file.suffixes", [".binary"]],
])
test(`配置导出包含仅在线上设置的 ${key}`, async (t) => {
  const setting = {
    key,
    values,
    inherited: true,
  };
  const f = fixture(t, [setting]);
  const run = await f.prepare();
  assert.deepEqual(read(path.join(run, "config/settings.json")).settings, [
    setting,
  ]);
  assert.ok(f.calls.some((url) => url.pathname === "/api/settings/values"));
});

for (const key of ["sonar.text.activate", "sonar.text.inclusions.activate"])
for (const value of ["true", "false"])
test(`配置导出保留 ${key}=${value}`, async (t) => {
  const setting = { key, value, inherited: true };
  const f = fixture(t, [setting]);
  const run = await f.prepare();
  assert.deepEqual(read(path.join(run, "config/settings.json")).settings, [setting]);
});

test("按分析器配置前缀导出范围参数，同时隔离服务器和其他语言设置", async (t) => {
  const scope = [
    { key: "sonar.javascript.maxFileSize", value: "2000" },
    { key: "sonar.filesize.limit", value: "30" },
    { key: "sonar.sourceEncoding", value: "UTF-8" },
    { key: "sonar.cloudformation.file.identifier", value: "Resources" },
    { key: "sonar.kubernetes.activate", value: "false" },
  ];
  const f = fixture(t, [...scope,
    { key: "sonar.core.serverBaseURL", value: "https://example.invalid" },
    { key: "sonar.python.version", value: "3.12" },
    { key: "sonar.javascriptx.exclusions", value: "**/*" },
  ]);
  const run = await f.prepare();
  assert.deepEqual(read(path.join(run, "config/settings.json")).settings, scope);
});

test("JSON/YAML 的 IaC Profiles 与现有规则走相同导出路径", async (t) => {
  const languages = ["json", "cloudformation", "kubernetes", "azureresourcemanager", "ansible", "githubactions", "azurepipelines"];
  const f = fixture(t, [], { languages });
  fs.writeFileSync(path.join(f.root, "stack.yaml"), "Resources: {}\n");
  const run = await f.prepare();
  const profiles = read(path.join(run, "config/profiles.json"));
  assert.deepEqual(profiles.map((profile) => profile.language), ["js", "ts", ...languages]);
  for (const language of languages) {
    assert.ok(fs.existsSync(path.join(run, "config", `${language}.xml`)));
    assert.ok(f.calls.some((url) => url.pathname === "/api/qualityprofiles/backup" && url.searchParams.get("language") === language));
  }
});

for (const suffix of ["kt", "kts", "KTS", "xml", "XML", "xsd", "xsl", "xslt", "tf", "TF", "tfvars", "tf.json", "tfvars.json", "hcl", "bicep"])
test(`未同步相关 Profile 时拒绝 ${suffix} 源码`, async (t) => {
  const f = fixture(t, []);
  fs.writeFileSync(path.join(f.root, `source.${suffix}`), "<root/>\n");
  await assert.rejects(f.prepare(), /其他语言需先补充配置同步方案/);
  assert.equal(f.calls.length, 0);
});
