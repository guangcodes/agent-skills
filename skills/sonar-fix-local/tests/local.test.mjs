import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  onlineClient,
  localOrigin,
  localClient,
  configureGate,
  bootstrap,
  pages,
  save,
  fingerprint,
  checkSnapshot,
  normalizeLcov,
  generateCoverage,
  collectLocal,
} from "../scripts/local.mjs";
import { stop } from "../scripts/runtime.mjs";
import { worktree } from "../scripts/worktree.mjs";

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "sonar-local-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "project");
  const run = path.join(base, "run");
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(run, "source/coverage"), { recursive: true });
  execFileSync("git", ["init", "-q", "--template="], { cwd: root });
  fs.writeFileSync(path.join(root, "business.ts"), "export const total = 1;\n");
  fs.copyFileSync(path.join(root, "business.ts"), path.join(run, "source/business.ts"));
  const target = worktree(root);
  save(path.join(run, "state.json"), { ...target, project: "local-test" });
  save(path.join(run, "source-manifest.json"), { ...target, ...fingerprint(root) });
  return { base, root, run };
}
test("Git 目录读取不完整时拒绝生成源码指纹", { skip: process.getuid?.() === 0 }, t => {
  const { root } = fixture(t);
  const dir = path.join(root, "locked");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "hidden.ts"), "export {}");
  fs.chmodSync(dir, 0);
  try { assert.throws(() => fingerprint(root), /locked/); }
  finally { fs.chmodSync(dir, 0o700); }
});

test("Git 跟踪输出和目录替换不会阻断快照", t => {
  const { root } = fixture(t);
  const dir = path.join(root, "old");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "child.ts"), "export {}");
  execFileSync("git", ["add", "old"], { cwd: root });
  fs.rmSync(dir, { recursive: true });
  fs.writeFileSync(dir, "replacement");
  const before = process.env.GIT_TRACE;
  execFileSync("git", ["config", "core.fsyncObjectFiles", "false"], { cwd: root });
  process.env.GIT_TRACE = path.join(root, "missing/trace");
  try { assert.deepEqual(fingerprint(root).files.map(([n]) => n), ["business.ts", "old"]); }
  finally {
    if (before === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = before;
  }
});

test("DOCKER_HOST 远端覆盖项在接触 Docker 前被拒绝", async (t) => {
  const before = process.env.DOCKER_HOST;
  t.after(() => {
    if (before === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = before;
  });
  process.env.DOCKER_HOST = "tcp://remote.example:2376";
  await assert.rejects(() => stop("/nonexistent-run"), /DOCKER_HOST/);
});
test("线上客户端始终 GET，禁止重定向，拒绝其他主机", async () => {
  let request;
  const get = onlineClient(
    { host: "https://sonar.rydev.work", token: "private-test-token" },
    async (u, options) => {
      request = { u, options };
      return { ok: true, status: 200, json: async () => ({ profiles: [] }) };
    },
  );
  await get("/api/qualityprofiles/search", { project: "admin" });
  assert.equal(request.u.origin, "https://sonar.rydev.work");
  assert.equal(request.options.method, "GET");
  assert.equal(request.options.redirect, "error");
  assert.equal(request.options.body, undefined);
  assert.throws(
    () => onlineClient({ host: "https://other.example", token: "secret" }),
    /其他线上/,
  );
  await assert.rejects(get("//other.example/api/test"), /无效 API/);
});
test("线上 GET 仅报告可识别的传输错误，不回显凭据、网址或任意错误码", async (t) => {
  const config = { host: "https://sonar.rydev.work", token: "squ_fixture_private" };
  const sensitive = "private-message " + config.token + " https://internal.example/secret";
  const withCode = (code) => Object.assign(new Error(sensitive), { code });
  const cases = [
    ["DNS", new TypeError(sensitive, { cause: withCode("ENOTFOUND") }), [/ENOTFOUND/]],
    ["多个连接错误", new TypeError(sensitive, {
      cause: new AggregateError([withCode("UND_ERR_CONNECT_TIMEOUT"), withCode("ECONNREFUSED")], sensitive),
    }), [/UND_ERR_CONNECT_TIMEOUT/, /ECONNREFUSED/]],
    ["超时", new DOMException(sensitive, "TimeoutError"), [/timeout|超时/i]],
    ["未知错误码", new TypeError(sensitive, { cause: withCode("PRIVATE_CUSTOM_CODE") }), []],
  ];
  for (const [name, failure, expected] of cases) {
    await t.test(name, async () => {
      const get = onlineClient(config, async () => { throw failure; });
      await assert.rejects(get("/api/server/version", { project: "private-query" }), (error) => {
        assert.match(error.message, /\/api\/server\/version/);
        for (const pattern of expected) assert.match(error.message, pattern);
        assert.doesNotMatch(error.message, /squ_fixture_private|https?:\/\/|private-message|private-query|PRIVATE_CUSTOM_CODE/);
        return true;
      });
    });
  }
});
test("线上 GET 收到 HTTP 403 时保留状态码并隐藏响应正文", async () => {
  const get = onlineClient({ host: "https://sonar.rydev.work", token: "squ_fixture_private" },
    async () => new Response("private-response-body squ_fixture_private", { status: 403 }));
  await assert.rejects(get("/api/server/version"), (error) => {
    assert.match(error.message, /HTTP 403/);
    assert.doesNotMatch(error.message, /private-response-body|squ_fixture_private/);
    return true;
  });
});
test("本机写 API 拒绝线上、主机别名与重定向；错误不泄露正文", async () => {
  for (const url of [
    "https://sonar.rydev.work",
    "http://localhost:19090",
    "http://127.0.0.1:19090/path",
    "http://127.0.0.1:19090/?target=online",
    "http://secret@127.0.0.1:19090",
  ])
    assert.throws(() => localOrigin(url));
  let request;
  const api = localClient(
    "http://127.0.0.1:19090",
    "Bearer local-token",
    async (url, options) => {
      request = options;
      return {
        ok: false,
        status: 403,
        text: async () => "secret response token",
      };
    },
  );
  await assert.rejects(
    api("/api/projects/create", { project: "local" }, true),
    (error) =>
      !error.message.includes("secret") && error.message.includes("403"),
  );
  assert.equal(request.method, "POST");
  assert.equal(request.redirect, "error");
});
test("本机分页读取所有记录，并拒绝提前结束或变化的总数", async () => {
  const result = await pages(
    async (_, p) => ({
      paging: { total: 2 },
      issues: [{ key: "issue-" + p.p, rule: "ts:S1" }],
    }),
    "/api/issues/search",
    {},
    "issues",
  );
  assert.equal(result.length, 2);
  const components = await pages(async (_, params) => ({
    paging: { total: 10001 }, components: Array(params.p === "101" ? 1 : 100).fill({}),
  }), "/api/components/tree", {}, "components");
  assert.equal(components.length, 10001);
  await assert.rejects(
    pages(
      async () => ({ paging: { total: 2 }, issues: [] }),
      "/api/issues/search",
      {},
      "issues",
    ),
    /提前结束/,
  );
  let i = 0;
  await assert.rejects(
    pages(
      async () => ({ paging: { total: ++i + 1 }, issues: [{ key: "issue-" + i }] }),
      "/api/issues/search",
      {},
      "issues",
    ),
    /正在变化/,
  );
});
test("本机分页总数稳定时仍拒绝缺失或重复的 Issue 或 Hotspot key", async () => {
  for (const field of ["issues", "hotspots"]) {
    for (const key of [undefined, " "])
      await assert.rejects(pages(async () => ({
        paging: { total: 1 }, [field]: [{ key }],
      }), "/api/" + field + "/search", {}, field), /分页.*缺少/);
    await assert.rejects(pages(async () => ({
      paging: { total: 2 }, [field]: [{ key: "same" }],
    }), "/api/" + field + "/search", {}, field), /分页.*重复/);
  }
});
test("新建本机 Gate 的默认条件不会重复添加，阈值不同的条件会替换", async () => {
  let current = [
    { id: "1", metric: "new_coverage", op: "LT", error: "80" },
    { id: "2", metric: "new_violations", op: "GT", error: "1" },
    { id: "3", metric: "unwanted", op: "GT", error: "0" },
  ];
  const desired = [
    { metric: "new_coverage", op: "LT", error: "80" },
    { metric: "new_violations", op: "GT", error: "0" },
  ];
  await configureGate(
    async (endpoint, params) => {
      if (endpoint.endsWith("/show")) return { conditions: [...current] };
      if (endpoint.endsWith("/delete_condition"))
        current = current.filter((x) => x.id !== params.id);
      if (endpoint.endsWith("/create_condition")) {
        assert.ok(!current.some((x) => x.metric === params.metric));
        current.push(params);
      }
      return {};
    },
    "Local",
    desired,
    "local",
  );
  assert.deepEqual(
    current.map(({ metric, op, error }) => ({ metric, op, error })),
    desired,
  );
});
test("源码编辑、删除和新增文件均使快照失效", (t) => {
  const { root, run } = fixture(t);
  assert.equal(checkSnapshot(run), true);
  fs.writeFileSync(path.join(root, "business.ts"), "export const total = 2;");
  assert.equal(checkSnapshot(run), false);
  fs.writeFileSync(path.join(root, "business.ts"), "export const total = 1;\n");
  fs.writeFileSync(path.join(root, "new.ts"), "export {};");
  assert.equal(checkSnapshot(run), false);
  fs.unlinkSync(path.join(root, "new.ts"));
  fs.unlinkSync(path.join(root, "business.ts"));
  assert.equal(checkSnapshot(run), false);
});
test("LCOV 将宿主绝对路径改为快照相对路径，并拒绝外部路径", (t) => {
  const { root } = fixture(t);
  const result = normalizeLcov(
    Buffer.from(`SF:${root}/business.ts\nDA:1,1\nend_of_record\n`),
    root,
    fingerprint(root).files,
  );
  assert.match(result.toString(), /^SF:business\.ts/m);
  assert.throws(
    () =>
      normalizeLcov(
        Buffer.from("SF:../secret.ts\nend_of_record"),
        root,
        fingerprint(root).files,
      ),
    /不在源码快照/,
  );
});
test("覆盖率命令失败时不会给旧报告签发有效凭证", async (t) => {
  const { base, run } = fixture(t);
  const report = path.join(base, "old.info");
  fs.writeFileSync(report, "SF:business.ts\nend_of_record\n");
  await assert.rejects(
    generateCoverage(run, report, [process.execPath, "-e", "process.exit(1)"]),
    /命令失败/,
  );
  assert.equal(fs.existsSync(path.join(run, "coverage-receipt.json")), false);
});
test("覆盖率子进程忽略终止信号时超时强杀并执行清理", async (t) => {
  const { base, run } = fixture(t);
  const report = path.join(base, "interrupted.info");
  const controller = new AbortController();
  const started = Date.now();
  const pending = generateCoverage(
    run,
    report,
    [
      process.execPath,
      "-e",
      'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)',
    ],
    controller.signal,
  );
  setTimeout(() => {
    const reason = Error("测试中断");
    reason.signal = "SIGTERM";
    controller.abort(reason);
  }, 50);
  await assert.rejects(pending, /覆盖率命令被终止/);
  assert.ok(Date.now() - started < 3000);
  assert.equal(fs.existsSync(path.join(run, "coverage-receipt.json")), false);
});
for (const [name, data] of [
  ["尾部截断", "SF:business.ts\nDA:1,1\nend_of_record\nSF:business.ts\nDA:1,1\n"],
  ["中间记录未终止", "SF:business.ts\nDA:1,1\nSF:business.ts\nDA:1,1\nend_of_record\n"],
  ["孤立终止标记", "end_of_record\nSF:business.ts\nDA:1,1\nend_of_record\n"],
])
  test(`拒绝不完整 LCOV：${name}`, async (t) => {
    const { base, run } = fixture(t);
    const report = path.join(base, "incomplete.info");
    await assert.rejects(
      generateCoverage(run, report, [
        process.execPath, "-e",
        'require("node:fs").writeFileSync(process.argv[1],process.argv[2])',
        report, data,
      ]),
      /LCOV 不完整/,
    );
    assert.equal(fs.existsSync(path.join(run, "coverage-receipt.json")), false);
  });

test("完整的多记录 LCOV 支持 CRLF 和末尾无换行", (t) => {
  const { root } = fixture(t);
  const record = `SF:${root}/business.ts\r\nDA:1,1\r\nend_of_record`;
  const normalized = normalizeLcov(Buffer.from(record + "\r\n" + record), root, fingerprint(root).files);
  assert.equal(normalized.toString().match(/^SF:business\.ts$/gm)?.length, 2);
});
test("生成覆盖率后只有对应源码快照能获得凭证", async (t) => {
  const { base, run } = fixture(t);
  const report = path.join(base, "fresh.info");
  await generateCoverage(run, report, [
    process.execPath,
    "-e",
    'require("node:fs").writeFileSync(process.argv[1],"SF:business.ts\\nDA:1,1\\nend_of_record\\n")',
    report,
  ]);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(run, "coverage-receipt.json")))
      .sourceFingerprint,
    JSON.parse(fs.readFileSync(path.join(run, "source-manifest.json")))
      .sourceFingerprint,
  );
});
for (const failure of ["测试失败", "无法启动", "报告无效"]) {
  test(`覆盖率成功后重跑${failure}会使旧凭证失效`, async (t) => {
    const { base, run } = fixture(t);
    const report = path.join(base, "retry.info");
    const successfulCommand = [
      process.execPath,
      "-e",
      'require("node:fs").writeFileSync(process.argv[1],"SF:business.ts\\nDA:1,1\\nend_of_record\\n")',
      report,
    ];
    const receipt = path.join(run, "coverage-receipt.json");
    await generateCoverage(run, report, successfulCommand);
    assert.equal(fs.existsSync(receipt), true);
    const failedCommand =
      failure === "测试失败"
        ? [process.execPath, "-e", "process.exit(1)"]
        : failure === "无法启动"
          ? [path.join(base, "missing-test-runner")]
          : [
              process.execPath,
              "-e",
              'require("node:fs").writeFileSync(process.argv[1],"invalid coverage report")',
              report,
            ];
    await assert.rejects(generateCoverage(run, report, failedCommand));
    // 旧 LCOV 可保留用于诊断，但没有凭证时 Scanner 必须拒绝使用。
    assert.equal(
      fs.existsSync(path.join(run, "source/coverage/lcov.info")),
      true,
    );
    assert.equal(fs.existsSync(receipt), false);
    await generateCoverage(run, report, successfulCommand);
    assert.equal(fs.existsSync(receipt), true);
  });
}
function localCollector({ run, root }, log, components, properties = "") {
  fs.writeFileSync(path.join(root, "sonar-project.properties"), properties);
  const manifest = { ...worktree(root), ...fingerprint(root) };
  save(path.join(run, "source-manifest.json"), manifest);
  save(path.join(run, "credentials.json"), {
    origin: "http://127.0.0.1:19090",
    token: "local-only",
  });
  save(path.join(run, "config-parity.json"), { profiles: [] });
  save(path.join(run, "analysis-success.json"), {
    ...worktree(root), project: "local-test", sourceFingerprint: manifest.sourceFingerprint,
    analysisId: "analysis-1", scannerLogHash: createHash("sha256").update(log).digest("hex"),
  });
  fs.writeFileSync(path.join(run, "source/sonar-project.properties"), properties);
  fs.writeFileSync(path.join(run, "scanner.log"), log);
  save(path.join(run, "config/settings.json"), { settings: [] });
  return () => collectLocal(run, {
    fetcher: async (u) => {
      if (u.pathname === "/api/components/tree") {
        assert.equal(u.searchParams.get("strategy"), "leaves");
        return Response.json({ paging: { total: components.length }, components });
      }
      if (u.pathname === "/api/hotspots/search") {
        assert.equal(u.searchParams.get("project"), "local-test");
        assert.equal(u.searchParams.has("projectKey"), false);
      }
      const data =
        u.pathname === "/api/ce/component"
          ? {
              current: { status: "SUCCESS", analysisId: "analysis-1" },
              queue: [],
            }
          : u.pathname === "/api/issues/search"
            ? {
                paging: { total: 1 },
                issues: [
                  {
                    key: "issue-1",
                    rule: "docker:S7020",
                    component: "local:Dockerfile",
                    line: 35,
                  },
                ],
              }
            : u.pathname === "/api/hotspots/search"
              ? {
                  paging: { total: 1 },
                  hotspots: [
                    {
                      key: "hotspot-1",
                      ruleKey: "typescript:S4790",
                      component: "local:business.ts",
                      line: 1,
                    },
                  ],
                }
              : u.pathname === "/api/qualitygates/project_status"
                ? { projectStatus: { status: "OK", conditions: [] } }
                : { component: { measures: [] } };
      return { ok: true, text: async () => JSON.stringify(data) };
    },
  });
}

test("完整本机结果保留非空热点 ruleKey；空门禁不能报告新代码通过", async (t) => {
  const { run, root } = fixture(t);
  const collect = localCollector({ run, root }, "INFO ANALYSIS SUCCESSFUL", [{ path: "business.ts", language: "ts" }]);
  const result = await collect();
  assert.equal(result.scanAudit.complete, true);
  fs.writeFileSync(path.join(run, "scanner.log"), "another attempt");
  await assert.rejects(collect(), /日志与本次分析不匹配/);
  assert.equal(result.hotspots[0].ruleKey, "typescript:S4790");
  assert.equal(result.newCodeGateEvaluated, false);
  assert.equal(result.testExecutionReportsImported, false);
  assert.match(result.testExecutionNote, /不导入测试执行 XML/);
  assert.equal(result.snapshotMatchesCurrent, true);
  assert.equal(result.issues.length, 1);
});

test("采集结果时按已校验的 SAM 快照核对 SonarJS 延迟汇总，源码漂移不改变本轮输入", async t => {
  const { run, root } = fixture(t);
  const template = [
    "Transform: AWS::Serverless-2016-10-31", "Resources:", "  Fn:",
    "    Type: AWS::Serverless::Function", "    Properties:", "      Runtime: nodejs20.x",
    "      InlineCode: exports.handler = () => 'PRIVATE';",
  ].join("\n");
  for (const dir of [root, path.join(run, "source")]) {
    fs.writeFileSync(path.join(dir, "template.yml"), template);
    fs.writeFileSync(path.join(dir, "ordinary.yaml"), "name: example\n");
  }
  const js = "INFO Sensor JavaScript/TypeScript/CSS analysis [javascript]";
  const log = [js, "INFO 2 source files to be analyzed", js + " (done)", "INFO Sensor Generic Coverage Report",
    "INFO 2/2 source files have been analyzed", "INFO Analysis report uploaded", "INFO EXECUTION SUCCESS"].join("\n");
  const collect = localCollector({ run, root }, log, [
    { path: "business.ts", language: "ts" }, { path: "template.yml", language: "yaml" },
    { path: "ordinary.yaml", language: "yaml" },
  ]);
  const result = await collect();
  assert.equal(result.scanAudit.complete, true, JSON.stringify(result.scanAudit.failed));
  assert.equal(result.snapshotMatchesCurrent, true);
  assert.doesNotMatch(fs.readFileSync(path.join(run, "result.json"), "utf8"), /PRIVATE|InlineCode/);
  fs.writeFileSync(path.join(root, "template.yml"), "Runtime: python3.12\n");
  const drift = await collect();
  assert.equal(drift.snapshotMatchesCurrent, false);
  assert.deepEqual(drift.scanAudit, result.scanAudit);
  fs.writeFileSync(path.join(run, "source/template.yml"), "name: changed\n");
  await assert.rejects(collect(), /快照与清单哈希不符/);
});

test("SonarJS 自定义 SAM 后缀不注册 YAML 语言，已注册的模板仍须匹配组件", async t => {
  const { run, root } = fixture(t);
  for (const dir of [root, path.join(run, "source")])
    fs.writeFileSync(path.join(dir, "stack.sam"), "Transform: AWS::Serverless-2016-10-31\nRuntime: nodejs20.x\n");
  const js = "INFO Sensor JavaScript/TypeScript/CSS analysis [javascript]";
  const done = js + " (done)", final = "INFO 2/2 source files have been analyzed";
  const log = (...events) => [js, "INFO 2 source files to be analyzed", ...events, "INFO EXECUTION SUCCESS"].join("\n");
  const components = [{ path: "business.ts", language: "ts" }, { path: "stack.sam", language: "yaml" }];
  const suffixes = "sonar.javascript.yaml.file.suffixes=sam";
  const unregistered = await localCollector({ run, root }, log(final, done), components.slice(0, 1), suffixes)();
  assert.equal(unregistered.scanAudit.complete, true);
  assert.ok(unregistered.scanAudit.notApplicable.includes("stack.sam"));
  const late = await localCollector({ run, root }, log(done, final), components.slice(0, 1), suffixes)();
  assert.equal(late.scanAudit.complete, false);
  assert.deepEqual(late.scanAudit.missing, []);
  const collect = localCollector({ run, root }, log(done, final), components, suffixes + "\nsonar.lang.patterns.yaml=**/*.sam");
  const result = await collect();
  assert.equal(result.scanAudit.complete, true);
  assert.ok(result.scanAudit.expected.includes("stack.sam"));
  components[1].language = "ts";
  const mismatch = await collect();
  assert.equal(mismatch.scanAudit.complete, false);
  assert.equal(mismatch.scanAudit.missing[0].file, "stack.sam");
});

test("无 BOM 的 UTF-16 SAM 模板按实际字节序计入计划，不能放行漏掉模板的终值", async t => {
  const { run, root } = fixture(t);
  const js = "INFO Sensor JavaScript/TypeScript/CSS analysis [javascript]";
  const components = [{ path: "business.ts", language: "ts" }, { path: "template.yml", language: "yaml" }];
  const bytes = Buffer.from("Transform: AWS::Serverless-2016-10-31\nRuntime: nodejs20.x\n", "utf16le");
  for (const [template, properties] of [[bytes, ""], [Buffer.from(bytes).swap16(), "sonar.sourceEncoding=UTF16"]]) {
    for (const dir of [root, path.join(run, "source")])
      fs.writeFileSync(path.join(dir, "template.yml"), template);
    const check = (plan, final) => localCollector({ run, root },
      [js, plan, js + " (done)", final, "INFO EXECUTION SUCCESS"].join("\n"), components, properties)();
    const complete = await check("INFO 2 source files to be analyzed", "INFO 2/2 source files have been analyzed");
    const missing = await check("INFO 1 source file to be analyzed", "INFO 1/1 source file has been analyzed");
    assert.equal(complete.scanAudit.complete, true);
    assert.equal(missing.scanAudit.complete, false);
  }
});

test("普通 YAML 使用 Java 编码别名时仍能采集本机报告", async t => {
  const { run, root } = fixture(t);
  for (const dir of [root, path.join(run, "source")])
    fs.writeFileSync(path.join(dir, "ordinary.yml"), "name: café\n", "latin1");
  const collect = localCollector({ run, root }, "INFO EXECUTION SUCCESS",
    [{ path: "business.ts", language: "ts" }, { path: "ordinary.yml", language: "yaml" }],
    "sonar.sourceEncoding=ISO8859_1");
  assert.equal((await collect()).scanAudit.complete, true);
});

test("无法解码 YAML 时保留采集结果，仅凭组件数量不能接受延迟汇总", async t => {
  const { run, root } = fixture(t);
  for (const dir of [root, path.join(run, "source")])
    fs.writeFileSync(path.join(dir, "ordinary.yml"), "name: test\n");
  const js = "INFO Sensor JavaScript/TypeScript/CSS analysis [javascript]";
  const done = js + " (done)", final = "INFO 1/1 source file has been analyzed";
  const runWith = (...events) => localCollector({ run, root },
    [js, "INFO 1 source file to be analyzed", ...events, "INFO EXECUTION SUCCESS"].join("\n"),
    [{ path: "business.ts", language: "ts" }, { path: "ordinary.yml", language: "yaml" }],
    "sonar.sourceEncoding=IBM437")();
  assert.equal((await runWith(final, done)).scanAudit.complete, true);
  assert.equal((await runWith(done, final)).scanAudit.complete, false);
});

for (const language of ["ts", "cloudformation", "kubernetes", "azureresourcemanager", "ansible", "githubactions", "azurepipelines", "json"])
test(`${language} 规则比对按语义处理导出顺序，参数或分析器变化时失败`, (t) => {
  const { run } = fixture(t);
  const config = path.join(run, "config");
  fs.mkdirSync(config);
  const xml = (n) =>
    `<profile><name>${n}</name><rules><rule><repositoryKey>typescript</repositoryKey><key>S107</key><priority>MAJOR</priority><type>CODE_SMELL</type><parameters><parameter><key>max</key><value>7</value></parameter></parameters></rule></rules></profile>`;
  fs.writeFileSync(path.join(config, `${language}.xml`), xml("Online"));
  fs.writeFileSync(path.join(config, `local-${language}.xml`), xml("Local"));
  save(path.join(config, "profiles.json"), [
    { language, activeRules: 1 },
  ]);
  const plugins = {
    plugins: ["javascript", "web", "iac", "text"].map((key) => ({
      key,
      version: "1.0",
    })),
  };
  for (const name of ["plugins", "local-plugins"])
    save(path.join(config, name + ".json"), plugins);
  for (const name of ["gate", "local-gate"])
    save(path.join(config, name + ".json"), {
      conditions: [{ metric: "new_coverage", op: "LT", error: "80" }],
    });
  const helper = fileURLToPath(
    new URL("../scripts/profile-parity.py", import.meta.url),
  );
  execFileSync("python3", [helper, run]);
  fs.writeFileSync(
    path.join(config, `local-${language}.xml`),
    xml("Local").replace("<value>7</value>", "<value>8</value>"),
  );
  assert.throws(() =>
    execFileSync("python3", [helper, run], { stdio: "pipe" }),
  );
  fs.writeFileSync(path.join(config, `local-${language}.xml`), xml("Local"));
  plugins.plugins[0].version = "2.0";
  save(path.join(config, "local-plugins.json"), plugins);
  assert.throws(() =>
    execFileSync("python3", [helper, run], { stdio: "pipe" }),
  );
});

for (const mismatch of [false, true])
  test(
    mismatch
      ? "本机配置读回不一致时拒绝完成"
      : "本机配置保留全局作用域与多值项目设置",
    async (t) => {
      const { run, root } = fixture(t);
      const project = "local-test";
      const plugins = {
        plugins: ["javascript", "web", "iac", "text"].map((key) => ({
          key,
          version: "1.0",
        })),
      };
      save(path.join(run, "state.json"), {
        root,
        project,
        id: "0123456789abcdef",
        version: "26.10.0.133078",
      });
      const profiles = ["json", "cloudformation", "kubernetes", "azureresourcemanager", "ansible", "githubactions", "azurepipelines"]
        .map((language) => ({ language, name: language, activeRules: 0 }));
      const profileXml = (name) => `<profile><name>${name}</name><rules/></profile>`;
      save(path.join(run, "config/profiles.json"), profiles);
      for (const profile of profiles)
        fs.writeFileSync(path.join(run, "config", `${profile.language}.xml`), profileXml(profile.name));
      save(path.join(run, "config/plugins.json"), plugins);
      save(path.join(run, "config/gate.json"), { conditions: [] });
      const settings = [
        {
          key: "sonar.global.exclusions",
          values: ["**/dist/**", "**/node_modules/**"],
          inherited: true,
        },
        {
          key: "sonar.global.test.exclusions",
          values: ["**/test-utils/**"],
          inherited: true,
        },
        {
          key: "sonar.exclusions",
          values: ["project-generated/**", "**/comma,name/**"],
        },
        {
          key: "sonar.coverage.exclusions",
          value: "legacy/**",
          inherited: true,
        },
        {
          key: "sonar.test.inclusions",
          values: ["tests/**/*.ts"],
          inherited: true,
        },
        {
          key: "sonar.javascript.exclusions",
          values: ["**/frontend-generated/**"],
          inherited: true,
        },
        ...["sonar.javascript.file.suffixes", "sonar.typescript.file.suffixes", "sonar.css.file.suffixes", "sonar.html.file.suffixes", "sonar.yaml.file.suffixes", "sonar.docker.file.patterns"]
          .map((key) => ({ key, values: ["fixture-scope"], inherited: true })),
        { key: "sonar.text.activate", value: "true", inherited: true },
        { key: "sonar.text.inclusions.activate", value: "false", inherited: true },
        { key: "sonar.text.inclusions", values: ["**/*.custom-config"], inherited: true },
        { key: "sonar.text.excluded.file.suffixes", values: [".binary"], inherited: true },
        { key: "sonar.javascript.maxFileSize", value: "2000", inherited: true },
        { key: "sonar.filesize.limit", value: "30", inherited: true },
        { key: "sonar.cloudformation.file.identifier", value: "Resources", inherited: true },
        { key: "sonar.kubernetes.activate", value: "false", inherited: true },
      ];
      save(path.join(run, "config/settings.json"), {
        settings: [
          ...settings,
          ...["sonar.issue.ignore.multicriteria", "sonar.issue.ignore.allfile", "sonar.issue.ignore.block", "sonar.issue.enforce.multicriteria"]
            .map((key) => ({ key, fieldValues: [] })),
        ],
      });
      const applied = new Map();
      const restored = new Set();
      const bindings = new Map();
      const server = http.createServer(async (req, res) => {
        let data = "";
        for await (const chunk of req) data += chunk;
        const params = new URLSearchParams(data);
        const endpoint = new URL(req.url, "http://127.0.0.1").pathname;
        let body = {};
        if (endpoint === "/api/system/status")
          body = { status: "UP", version: "26.10.0.133078" };
        if (endpoint === "/api/user_tokens/generate")
          body = { token: "local-test-token" };
        if (endpoint === "/api/qualitygates/show") body = { conditions: [] };
        if (endpoint === "/api/plugins/installed") body = plugins;
        if (endpoint === "/api/qualityprofiles/restore") {
          for (const profile of profiles)
            if (data.includes(`<name>Local ${profile.language} 0123456789abcdef</name>`))
              restored.add(profile.language);
        }
        if (endpoint === "/api/qualityprofiles/add_project")
          bindings.set(params.get("language"), { project: params.get("project"), name: params.get("qualityProfile") });
        if (endpoint === "/api/qualityprofiles/backup") {
          const language = new URL(req.url, "http://127.0.0.1").searchParams.get("language");
          res.setHeader("Content-Type", "application/xml");
          res.end(profileXml(`Local ${language} 0123456789abcdef`));
          return;
        }
        if (endpoint === "/api/settings/set") {
          const key = params.get("key");
          if (key === "sonar.filesize.limit") {
            res.statusCode = 400;
            res.end(JSON.stringify({ errors: [{ msg: "Scanner-only property" }] }));
            return;
          }
          const isGlobal = key.startsWith("sonar.global.");
          if (
            isGlobal
              ? params.has("component")
              : params.get("component") !== project
          ) {
            res.statusCode = 400;
            body = { errors: [{ msg: "Setting scope mismatch" }] };
          } else
            applied.set(
              key,
              params.has("values")
                ? {
                    values: params.getAll("values"),
                    component: params.get("component") ?? undefined,
                  }
                : {
                    value: params.get("value"),
                    component: params.get("component") ?? undefined,
                  },
            );
        }
        if (endpoint === "/api/settings/values") {
          body = {
            settings: [...applied].map(([key, setting]) => ({
              key,
              ...setting,
            })),
          };
          if (mismatch) body.settings[0].values = ["different/**"];
        }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(body));
      });
      t.after(() => new Promise((resolve) => server.close(resolve)));
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const start = () =>
        bootstrap(run, `http://127.0.0.1:${server.address().port}`);
      if (mismatch) {
        await assert.rejects(start(), /设置不一致/);
        assert.equal(
          fs.existsSync(path.join(run, "config-parity.json")),
          false,
        );
        assert.equal(fs.existsSync(path.join(run, "scanner.env")), false);
        return;
      }
      await start();
      assert.deepEqual([...restored].sort(), profiles.map((profile) => profile.language).sort());
      for (const profile of profiles)
        assert.deepEqual(bindings.get(profile.language), {
          project,
          name: `Local ${profile.language} 0123456789abcdef`,
        });
      assert.deepEqual(
        JSON.parse(fs.readFileSync(path.join(run, "config/scanner-settings.json"))),
        { "sonar.filesize.limit": "30" },
      );
      assert.equal(applied.size, settings.length - 1);
      for (const setting of settings.filter((item) => item.key !== "sonar.filesize.limit")) {
        const actual = applied.get(setting.key);
        assert.equal(
          actual.component,
          setting.key.startsWith("sonar.global.") ? undefined : project,
        );
        assert.deepEqual(
          actual.values ?? actual.value,
          setting.values ?? setting.value,
        );
      }
      assert.equal(
        fs.existsSync(path.join(run, "config/local-settings.json")),
        true,
      );
      assert.equal(fs.existsSync(path.join(run, "config-parity.json")), true);
      assert.equal(fs.existsSync(path.join(run, "scanner.env")), true);
    },
  );

test("两秒内未重写的旧 LCOV 不得获得新凭证", async (t) => {
  const { base, run } = fixture(t);
  const report = path.join(base, "unchanged.info");
  const data = "SF:business.ts\nDA:1,1\nend_of_record\n";
  fs.writeFileSync(report, data);
  save(path.join(run, "coverage-receipt.json"), { previousAttempt: true });
  await assert.rejects(
    generateCoverage(run, report, [process.execPath, "-e", "process.exit(0)"]),
    /重新生成|未生成新的 LCOV/,
  );
  assert.equal(fs.readFileSync(report, "utf8"), data);
  assert.equal(fs.existsSync(path.join(run, "coverage-receipt.json")), false);
});

for (const replacement of [false, true])
  test(`相同内容的 LCOV ${replacement ? "原子替换" : "重新写入"}仍可签发凭证`, async (t) => {
    const { base, run } = fixture(t);
    const report = path.join(base, "regenerated.info");
    const data = "SF:business.ts\nDA:1,1\nend_of_record\n";
    fs.writeFileSync(report, data);
    const regenerate = replacement
      ? 'const fs=require("node:fs");const p=process.argv[1];const old=fs.statSync(p);fs.copyFileSync(p,p+".new");fs.utimesSync(p+".new",old.atime,old.mtime);fs.renameSync(p+".new",p);'
      : 'const fs=require("node:fs");const p=process.argv[1];fs.writeFileSync(p,fs.readFileSync(p));';
    await generateCoverage(run, report, [
      process.execPath,
      "-e",
      regenerate,
      report,
    ]);
    assert.equal(fs.existsSync(path.join(run, "coverage-receipt.json")), true);
    assert.equal(fs.readFileSync(report, "utf8"), data);
  });

test("只改变旧 LCOV 权限不能作为重新生成的证据", async (t) => {
  const { base, run } = fixture(t);
  const report = path.join(base, "permissions-only.info");
  fs.writeFileSync(report, "SF:business.ts\nDA:1,1\nend_of_record\n", {
    mode: 0o644,
  });
  await assert.rejects(
    generateCoverage(run, report, [
      process.execPath,
      "-e",
      'require("node:fs").chmodSync(process.argv[1], 0o600)',
      report,
    ]),
    /重新生成|未生成新的 LCOV/,
  );
  assert.equal(fs.existsSync(path.join(run, "coverage-receipt.json")), false);
});

test("响应头已返回但正文未完成时仍能取消本机 API", async (t) => {
  let bodyStarted;
  const started = new Promise((resolve) => { bodyStarted = resolve; });
  const server = http.createServer((_, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.write('{"status":');
    bodyStarted();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const controller = new AbortController();
  const api = localClient(`http://127.0.0.1:${server.address().port}`, "Bearer test", fetch, controller.signal);
  const pending = api("/api/system/status");
  const rejected = assert.rejects(pending, /body-cancelled/);
  await started;
  await new Promise((resolve) => setTimeout(resolve, 30));
  controller.abort(Error("body-cancelled"));
  await rejected;
});

test("HTTP 错误正文停滞时释放连接，保留脱敏错误并正常退出", { timeout: 8000 }, async (t) => {
  let responseClosed;
  const closed = new Promise((resolve) => { responseClosed = resolve; });
  const server = http.createServer((_, response) => {
    response.once("close", responseClosed);
    response.writeHead(503, { "Content-Type": "application/json" });
    response.write('{"secret":"response-token');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const clientModule = new URL("../scripts/local.mjs", import.meta.url).href;
  const origin = `http://127.0.0.1:${server.address().port}`;
  const script = `
    import { localClient } from ${JSON.stringify(clientModule)};
    try {
      await localClient(${JSON.stringify(origin)}, "Bearer private-test-token")("/api/system/status");
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "pipe"], timeout: 4000, killSignal: "SIGKILL",
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const result = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  assert.equal(result.signal, null, "client must exit without forced termination");
  assert.equal(result.code, 1, stderr);
  assert.equal(stdout, "");
  assert.equal(stderr.trim(), "本机 /api/system/status: HTTP 503");
  await closed;
});

test("覆盖率启动器退出后仍清理忽略 SIGTERM 的后代进程", async (t) => {
  const { base, run } = fixture(t);
  const ready = path.join(base, "worker.pid");
  const worker = `require('node:fs').writeFileSync(${JSON.stringify(ready)},String(process.pid));process.on('SIGTERM',()=>{});setInterval(()=>{},1000);`;
  const launcher = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(worker)}],{stdio:'ignore'});`;
  const controller = new AbortController();
  const pending = generateCoverage(run, path.join(base, "report.info"), [process.execPath, "-e", launcher], controller.signal);
  const rejected = assert.rejects(pending, /覆盖率命令被终止/);
  const deadline = Date.now() + 3000;
  while (!fs.existsSync(ready) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(ready), "worker started");
  const pid = Number(fs.readFileSync(ready));
  t.after(() => { try { process.kill(pid, "SIGKILL"); } catch {} });
  controller.abort(Error("cancel"));
  await rejected;
  // A killed orphan can briefly remain as a zombie until the OS reaps it.
  let state = "";
  try { state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim(); } catch {}
  assert.ok(!state || state.startsWith("Z"), `worker still running: ${state}`);
  assert.equal(fs.existsSync(path.join(run, "coverage-receipt.json")), false);
});
