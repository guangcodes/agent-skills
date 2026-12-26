import assert from "node:assert/strict";
import test from "node:test";
import { auditScan } from "../scripts/scan-audit.mjs";

const success = "INFO EXECUTION SUCCESS";
const files = ["src/error.ts", "src/a,b.ts", "src/x.vue", "src/a.md", "test/a.ts", "other.ts"];
const components = files.map(path => ({ path, language: "ts" }));
const settings = [{ key: "sonar.exclusions", values: ["src/a,b.ts"] },
  { key: "sonar.global.exclusions", values: ["**/x.vue"] }];
const config = "sonar.sources=src\nsonar.tests=test\nsonar.test.inclusions=**/*.ts";
function audit(properties = config, log = success, rows = components) {
  return auditScan(files.map(f => [f]), properties, settings, rows, log);
}

test("区分多值排除、测试、非语言文件及本地覆盖", () => {
  const result = audit("sonar.sources=src\nsonar.tests=test\nsonar.test.inclusions=test/**/*.ts");
  assert.deepEqual(result.expected, ["src/error.ts", "test/a.ts"]);
  assert.deepEqual(result.excluded, ["src/a,b.ts", "src/x.vue", "other.ts"]);
  assert.deepEqual(result.notApplicable, ["src/a.md"]);
  assert.equal(result.complete, true);
  assert.deepEqual(audit("sonar.exclusions=").expected, ["src/error.ts", "src/a,b.ts", "test/a.ts", "other.ts"]);
  assert.deepEqual(audit('sonar.exclusions="src/a,b.ts",test/?.ts').expected, ["src/error.ts", "other.ts"]);
});

test("组件缺失、语言缺失及重复分页均不能通过", () => {
  const result = audit("", success, [{ path: "other.ts" }]);
  assert.equal(result.complete, false);
  assert.deepEqual(result.missing.map(row => row.file), ["src/error.ts", "test/a.ts", "other.ts"]);
  assert.throws(() => audit("", success, [...components, components[0]]), /重复/);
  assert.equal(audit("sonar.sources=none").complete, false);
});

test("解析失败、未归属异常和空日志使完整性失效，报告不复制敏感日志", () => {
  const result = audit("", "WARN Unable to parse file /usr/src/src/error.ts SECRET\nERROR bridge\n" + success);
  assert.equal(result.complete, false);
  assert.deepEqual(result.failed.map(row => row.file), ["src/error.ts", null]);
  assert.ok(!JSON.stringify(result).includes("SECRET"));
  assert.equal(audit("", "").complete, false);
  assert.equal(audit("", "INFO src/error.ts\n" + success).complete, true);
});

test("文件被跳过或分析器抛出异常时，组件存在也不通过", () => {
  assert.equal(audit("", "INFO Analyzing skipped.ts\nINFO Analyzing exception.ts\nWARN 0 files skipped\n" + success).complete, true);
  for (const failure of ["WARN File /usr/src/src/error.ts was skipped", "WARN java.lang.IllegalStateException",
                         "WARN java.lang.Exception", "INFO 1 file was skipped", "INFO 2 files were skipped.",
                         "WARN 0 files skipped; failed to parse /usr/src/src/error.ts",
                         "WARN File /usr/src/src/error.ts was skipped."]) {
    assert.equal(audit("", failure + "\n" + success).complete, false);
  }
});

test("覆盖后缀、Docker 模式与实际语言标记", () => {
  const config = "sonar.typescript.file.suffixes=.ts\nsonar.javascript.file.suffixes=.es6\nsonar.javascript.exclusions=generated/**";
  const result = auditScan([["src/a.ts"], ["a.tsx"], ["generated/a.es6"], ["app/Containerfile"]],
    config, [{ key: "sonar.docker.file.patterns", values: ["Containerfile"] }],
    [{ path: "src/a.ts", language: "css" }], success);
  assert.deepEqual(result.notApplicable, ["a.tsx"]);
  assert.deepEqual(result.excluded, ["generated/a.es6"]);
  assert.deepEqual(result.missing.map(m => m.actual), ["css", null]);
  assert.equal(result.complete, false);
});

test("文件组件存在仍识别分析失败和未解析，不抄录路径旁的日志内容", () => {
  for (const message of ["Cannot analyze file '/usr/src/src/error.ts'",
                        "Analysis of file '/usr/src/src/error.ts' failed",
                        "Analysis of src/error.ts has failed",
                        "File '/usr/src/src/error.ts' was not parsed"]) {
    const result = audit("", "WARN " + message + " SECRET\n" + success);
    assert.equal(result.complete, false, message);
    assert.deepEqual(result.failed.map(row => row.file), ["src/error.ts"]);
    assert.ok(!JSON.stringify(result).includes("SECRET"));
  }
});

test("仅忽略能与配置排除对应的单文件跳过，保留错误、漏扫和不明数量", () => {
  const run = message => audit("", "WARN " + message + "\n" + success);
  const skip = "File /usr/src/src/x.vue skipped by exclusion pattern";
  assert.equal(run(skip).complete, true);
  assert.equal(run("Skipping analysis of file src/a,b.ts due to exclusions").complete, true);
  assert.equal(run("Skipping file: src/a,b.ts due to exclusions").complete, true);
  assert.equal(run("Skipping file: src/a,b.ts due to exclusions; WARN Skipping file: test/a.ts").complete, false);
  assert.equal(run("Skipping analysis of /usr/src/src/a,b.ts due to exclusions").complete, true);
  assert.equal(run("Skipping /usr/src/src/a,b.ts by exclusion pattern").complete, true);
  assert.equal(run("Skipping /usr/src/src/error.ts by exclusion pattern").complete, false);
  const record = "WARN: Skipping /usr/src/src/x.vue by exclusion pattern";
  assert.equal(audit("", record + "\n" + success).complete, true);
  assert.equal(audit("", record + "; WARN: Skipping /usr/src/src/error.ts\n" + success).complete, false);
  assert.equal(run(skip.replace("src/x.vue", "src/error.ts")).complete, false);
  assert.equal(run(skip.replace("src/x.vue", "src/unknown.ts")).complete, false);
  assert.equal(run(skip + " ERROR bridge").complete, false);
  assert.equal(run(skip + " 2 files skipped").complete, false);
  assert.equal(run("src/a,b.ts and src/error.ts skipped by exclusion pattern").complete, false);
});

test("明确跳过路径或整项分析时，组件存在也不通过", () => {
  const rows = [{ path: "src/app.ts", language: "ts" }, { path: "Dockerfile", language: "docker" }, { path: "cache" }];
  const run = line => auditScan(rows.map(row => [row.path]), "", [], rows, line + "\n" + success);
  for (const line of ["WARN Skipping analysis of /usr/src/src/app.ts",
                      "WARN Skipping /usr/src/src/app.ts due to size",
                      "INFO Skipping 'src/app.ts'"]) {
    assert.deepEqual(run(line).failed.map(row => row.file), ["src/app.ts"], line);
  }
  assert.equal(run("WARN Skipping Dockerfile due to size").failed[0].file, "Dockerfile");
  assert.deepEqual(run("INFO JavaScript analysis is skipped").failed.map(row => row.file), [null]);
  assert.equal(run("INFO Skipping cache update").complete, true);
  assert.equal(run("INFO Skipping cache because caching is disabled").complete, true);
  assert.equal(run("WARN Skipping file cache because of size").failed[0].file, "cache");
  assert.equal(run("WARN Skipping Dockerfile because of size").failed[0].file, "Dockerfile");
  assert.equal(run("INFO Cache update skipped").complete, true);
});

test("无后缀文件和操作名称相同时区分完整的跳过对象", () => {
  const run = line => auditScan([["cache"]], "sonar.docker.file.patterns=cache", [],
    [{ path: "cache", language: "docker" }], line + "\n" + success);
  assert.equal(run("INFO Skipping cache update").complete, true);
  assert.equal(run("WARN Skipping cache due to size").failed[0].file, "cache");
});

test("含空格的完整路径即使没有组件也要核对跳过原因", () => {
  const run = reason => auditScan([["my dir/a.ts"], ["app.ts"]], "sonar.exclusions=my dir/a.ts", [],
    [{ path: "app.ts", language: "ts" }], "WARN Skipping my dir/a.ts " + reason + "\n" + success);
  assert.deepEqual(run("because of size").failed.map(row => row.file), ["my dir/a.ts"]);
  assert.equal(run("by exclusion pattern").complete, true);
});

test("跳过对象仅取动词后的直接路径，不借用原因中出现的文件", () => {
  for (const prefix of ["Skipping ", "Skipping file ", "Skipping file: ", "Skipping analysis of ",
                        "Skipping analysis of file ", "Skipping analysis of file: "]) {
    const run = target => audit("", "WARN " + prefix + target + " because it duplicates src/error.ts\n" + success);
    assert.deepEqual(run("/usr/src/unknown.ts").failed.map(row => row.file), [null], prefix);
    assert.deepEqual(run("/usr/src/test/a.ts").failed.map(row => row.file), ["test/a.ts"], prefix);
  }
});

test("未知路径以 skipped 开头时不能把 File 前导词当成路径", () => {
  const run = line => auditScan([["File"], ["app.ts"]], "", [],
    [{ path: "app.ts", language: "ts" }], line + "\n" + success);
  for (const name of ["skipped.ts", "skipped/sub.ts"])
    assert.deepEqual(run("WARN File " + name + " was skipped").failed.map(row => row.file), [null]);
  assert.equal(run("WARN File was skipped").failed[0].file, "File");
});

test("路径中的关键词不能代替诊断原因，重复路径按实际出现位置归属", () => {
  const inputs = ["src/error.ts", "vendor/src/error.ts", "vendor/excluded/large.ts",
    "src/analysis of payments failed.ts", "vendor/tsconfig.json"];
  const run = line => auditScan(inputs.map(f => [f]), "sonar.exclusions=vendor/**", [],
    inputs.map(path => ({ path, language: "ts" })), line + "\n" + success);
  assert.equal(run("WARN File vendor/excluded/large.ts skipped due to size").complete, false);
  assert.equal(run("DEBUG 'src/analysis of payments failed.ts' indexed with language 'ts'").complete, true);
  assert.equal(run("WARN /usr/src/vendor/src/error.ts and /usr/src/src/error.ts skipped by exclusion pattern").complete, false);
  const result = run("WARN Failed to parse file /usr/src/vendor/tsconfig.json (used for /usr/src/src/error.ts)");
  assert.equal(result.failed[0].file, "vendor/tsconfig.json");
});

test("文件名不能覆盖失败动词，只接受完整且唯一的排除对象", () => {
  const inputs = ["parse", "src/payment.ts", "tsconfig.json", "src/a,b.ts", "src/0 files skipped.ts",
    "java.lang.IllegalStateException"];
  const run = line => auditScan(inputs.map(f => [f]), 'sonar.exclusions="src/a,b.ts"', [],
    inputs.map(path => ({ path, language: path.endsWith(".json") ? "json" : "ts" })), line + "\n" + success);
  for (const message of ["WARN File '/usr/src/src/a,b.ts,backup.ts' skipped by exclusion pattern",
                         "WARN File /usr/src/src/a,b.ts. skipped by exclusion pattern",
                         "WARN java.lang.IllegalStateException",
                         "INFO File src/a,b.ts and test.ts skipped by exclusion pattern"])
    assert.equal(run(message).complete, false);
  for (const message of ["WARN Unable to parse file /usr/src/src/payment.ts",
                         "WARN Using file /usr/src/tsconfig.json: failed to analyze file /usr/src/src/payment.ts"])
    assert.equal(run(message).failed[0].file, "src/payment.ts");
  assert.equal(run("WARN Cannot analyze file '/usr/src/src/0 files skipped.ts'").failed[0].file,
    "src/0 files skipped.ts");
  assert.equal(run("INFO /usr/src/src/0 files skipped.ts skipped by exclusion pattern").failed[0].file,
    "src/0 files skipped.ts");
});

test("跳过和失败并存时优先报告失败对象，保留明确的无后缀文件", () => {
  const inputs = ["config.ts", "parse config.ts", "Dockerfile", "src/a,b.ts", "src/error.ts"];
  const run = line => auditScan(inputs.map(f => [f]), 'sonar.exclusions="src/a,b.ts"', [],
    inputs.map(path => ({ path, language: path === "Dockerfile" ? "docker" : "ts" })), line + "\n" + success);
  assert.equal(run("WARN Failed to parse config.ts").failed[0].file, "config.ts");
  assert.equal(run("WARN Failed to parse file parse config.ts").failed[0].file, "parse config.ts");
  assert.equal(run("WARN File Dockerfile was skipped").failed[0].file, "Dockerfile");
  assert.equal(run("WARN Skipping analysis of file src/a,b.ts: failed to parse /usr/src/src/error.ts")
    .failed[0].file, "src/error.ts");
  assert.equal(run("INFO '/usr/src/src/a,b.ts,backup.ts' skipped by exclusion pattern").complete, false);
  assert.equal(run("08:31:20.012 INFO Cache update skipped").complete, true);
});

test("没有 CSS 输入的提示不算漏扫，仍核对预期文件和实际失败", () => {
  const notice = "09:01:22.030 INFO No CSS, PHP, HTML or VueJS files are found in the project. CSS analysis is skipped.";
  const run = (line, extra = [], config = "") => auditScan([["app.ts"], ...extra], config, [],
    [{ path: "app.ts", language: "ts" }, { path: "app.css", language: "css" },
      { path: "view.phtml", language: "php" }], line + "\n" + success);
  assert.equal(run(notice).complete, true);
  assert.equal(run(notice, [["app.css"]]).complete, false);
  assert.equal(run(notice, [["page.php"]]).complete, false);
  assert.equal(run(notice, [["view.phtml"]]).complete, false);
  assert.equal(run(notice, [["view.phtml"]], "sonar.exclusions=*.phtml").complete, true);
  assert.equal(run(notice, [["missing.ts"]]).complete, false);
  assert.equal(run(notice + "\nWARN 1 file was skipped").complete, false);
  assert.equal(run(notice + " ERROR bridge").complete, false);
  assert.equal(run("WARN File unknown.ts was skipped; " + notice).complete, false);
  for (const level of ["ERROR", "WARN", "WARNING", "INFO", "DEBUG", "TRACE"])
    assert.equal(run(level + " skipped by exclusion pattern", [[level]], "sonar.exclusions=" + level).complete, false);
});

test("无后缀的跳过对象、诊断关键字和 ERROR 后的实际失败对象分别识别", () => {
  const rows = [{ path: "Dockerfile", language: "docker" }, { path: "file" }, { path: "analysis" },
    { path: "src/payment.ts", language: "ts" }, { path: "tsconfig.json", language: "json" }];
  const run = line => auditScan(rows.map(row => [row.path]), "", [], rows, line + "\n" + success);
  assert.equal(run("INFO Dockerfile was skipped").failed[0].file, "Dockerfile");
  assert.equal(run("WARN failed to process file").complete, false);
  assert.equal(run("WARN Failed to parse file (using tsconfig.json)").failed[0].file, "file");
  assert.equal(run("WARN Failed to parse file at line 7 (using tsconfig.json)").failed[0].file, "file");
  assert.equal(run("ERROR Analysis of file failed (using tsconfig.json)").failed[0].file, "file");
  assert.equal(run("ERROR Failed to process Dockerfile (using tsconfig.json)").failed[0].file, "Dockerfile");
  assert.equal(run("ERROR Skipping analysis of file src/payment.ts: Analysis of file tsconfig.json failed")
    .failed[0].file, "tsconfig.json");
  for (const line of ["WARN Skipping analysis of file /usr/src/src/payment.ts",
                      "WARN failed to process file /usr/src/src/payment.ts",
                      "WARN Failed to parse file src/payment.ts (using tsconfig.json)",
                      "ERROR Analysis of file '/usr/src/src/payment.ts' failed (using /usr/src/tsconfig.json)"]) {
    assert.equal(run(line).failed[0].file, "src/payment.ts", line);
  }
  assert.equal(run("INFO 0 files skipped").complete, true);
});

test("file 前导词与含空格的真实路径按诊断语法区分", () => {
  const run = (line, names) => auditScan(names.map(n => [n]), "sonar.exclusions=File app.ts", [],
    names.map(path => ({ path, language: path.endsWith(".json") ? "json" : "ts" })), line + "\n" + success);
  const skip = run("INFO File app.ts was skipped by exclusion pattern", ["File app.ts", "app.ts"]);
  assert.equal(skip.failed[0].file, "app.ts");
  const names = ["file upload.ts", "tsconfig.json"];
  for (const verb of ["parse", "process", "analyze"]) {
    const failure = "WARN Failed to " + verb + " file upload.ts (using tsconfig.json)";
    assert.equal(run(failure, names).failed[0].file, "file upload.ts");
    assert.equal(run(failure, [...names, "upload.ts"]).failed[0].file, "upload.ts");
  }
  assert.equal(run("WARN Skipping analysis of file upload.ts", [...names, "upload.ts"]).failed[0].file, "upload.ts");
});

test("单文件排除必须解释整条日志，不能吞掉同一行的其他跳过", () => {
  const run = line => auditScan([["app.ts"], ["Dockerfile"]], "sonar.exclusions=Dockerfile", [],
    [{ path: "app.ts", language: "ts" }], line + "\n" + success);
  const excluded = "INFO Dockerfile was skipped by exclusion pattern";
  assert.equal(run(excluded).complete, true);
  assert.equal(run("09:01:22.030 " + excluded).complete, true);
  const unknown = "WARN File unknown.ts was skipped";
  for (const line of [unknown + "; " + excluded, excluded + "; " + unknown]) {
    const result = run(line);
    assert.equal(result.complete, false);
    assert.equal(result.failed[0].file, null);
  }
});

test("混合日志只按失败子句归属，未识别的对象不借用跳过路径或配置路径", () => {
  const run = subject => audit("", "ERROR Skipping analysis of file src/error.ts: Analysis of file "
    + subject + " failed (using other.ts)\n" + success);
  assert.equal(run("test/a.ts").failed[0].file, "test/a.ts");
  for (const subject of ["unknown.ts", "'/usr/src/unknown.ts'"]) {
    const result = run(subject);
    assert.equal(result.complete, false);
    assert.equal(result.failed[0].file, null);
  }
  const onlySkip = audit("", "WARN Skipping analysis of file src/error.ts: Analysis of unknown.ts failed\n" + success);
  assert.equal(onlySkip.failed[0].file, null);
});
