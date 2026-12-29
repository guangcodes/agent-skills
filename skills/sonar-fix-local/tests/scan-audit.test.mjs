import assert from "node:assert/strict";
import test from "node:test";
import { auditScan, keepScannerLine, scannerLogFilter } from "../scripts/scan-audit.mjs";
import { parseProperties, scanScope } from "../scripts/properties.mjs";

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

test("Community 单列 SCA 跳过和配置排除的目录计数，不放行文件或传感器异常", () => {
  const notices = [
    "07:11:02.412 INFO  6 directories skipped because of exclusion patterns (content not counted)",
    "07:11:24.377 INFO  ------------- Gather SCA dependencies on project",
    "07:11:24.391 INFO  Dependency analysis skipped",
  ].join("\n");
  const run = (log, rows) => audit(config, log + "\n" + success, rows);
  const result = run(notices);
  assert.equal(result.complete, true);
  assert.equal(result.dependencyAnalysis, "skipped");
  assert.equal(result.excludedDirectories, 6);
  assert.equal(run("").dependencyAnalysis, "unknown");
  assert.equal(run(notices, []).complete, false);
  for (const failure of [
    "WARN Dependency analysis skipped", "INFO Dependency analysis skipped for src/error.ts",
    "INFO JavaScript analysis skipped", "INFO 3 files skipped because of exclusion patterns (content not counted)",
    "WARN 1 directory skipped because of exclusion patterns (content not counted)",
    "INFO 1 directory skipped because of exclusion patterns (content not counted) ERROR",
    "DEBUG Failed to parse src/error.ts",
  ]) assert.equal(run(notices + "\n" + failure).complete, false, failure);
  assert.equal(run("INFO Dependency analysis skipped").complete, false);
});

const profiles = [{ language: "json", rules: 0, match: true }];
const jsonFile = "src/data.json";
const index = "07:11:03.082 DEBUG 'src/data.json' indexed with language 'json'";
const profile = "07:11:03.112 INFO  Quality profile for json: Local json fixture";
const metadata = "07:11:03.728 DEBUG 'src/data.json' generated metadata with charset 'UTF-8'";
const textSensor = "INFO  Sensor TextAndSecretsSensor [text]";
const count = "INFO  2 source files to be analyzed for the text and secrets analysis";
const summary = "INFO  2/2 source files have been analyzed for the text and secrets analysis";
const done = textSensor + " (done) | time=13ms";
const records = [index, profile, metadata, textSensor, count, summary, done, success].join("\n");
const runJson = (log, rules = profiles, rows = [], name = jsonFile, properties = "") =>
  auditScan([[name]], properties, [], rows, log, rules, "fixture");

test("零规则 JSON 只接受同一路径的索引和元数据双回执，保留真实缺失及语言错配", () => {
  const result = runJson(records);
  assert.equal(result.complete, true);
  assert.deepEqual(result.expected, [jsonFile]);
  assert.deepEqual(result.indexedJson, [{ file: jsonFile, indexLine: 1, metadataLine: 3 }]);
  for (const invalid of [[], [{ ...profiles[0], rules: 1 }], [{ ...profiles[0], match: false }],
                         [...profiles, ...profiles], [...profiles, { ...profiles[0], rules: 2 }]])
    assert.equal(runJson(records, invalid).complete, false);
  for (const bad of ["indexed with", "generated metadata", "Quality profile", "2/2", "EXECUTION SUCCESS", "Local json fixture"])
    assert.equal(runJson(records.replace(bad, "1/2")).complete, false, bad);
  assert.equal(runJson(records.replace("data.json", "other.json")).complete, false);
  assert.equal(runJson(records + "\nWARN File src/data.json was skipped").complete, false);
  assert.equal(runJson(records, profiles, [{ path: jsonFile, language: "ts" }]).complete, false);
  assert.equal(runJson(records, profiles, [{ path: jsonFile }]).complete, false);
  for (const file of ["types.d.ts", ".gitlab-ci.yml"])
    assert.equal(runJson(records.replaceAll(jsonFile, file), profiles, [], file).complete, false);
});

test("逐项区分 JSON 组件、索引读取和无效证据，不挪用其他文件回执", () => {
  const result = auditScan([["component.json"], [jsonFile], ["other.json"], ["app.ts"]], "", [],
    [{ path: "component.json", language: "json" }, { path: "app.ts", language: "ts" }], records, profiles, "fixture");
  assert.deepEqual(result.componentJson, ["component.json"]);
  assert.deepEqual(result.indexedJson.map(x => x.file), [jsonFile]);
  assert.deepEqual(result.missing.map(x => x.file), ["other.json"]);
  assert.match(result.missing[0].reason, /回执/);
  assert.equal(result.complete, false);
  assert.equal(runJson(success, [], [{ path: jsonFile, language: "json" }]).complete, true);
  for (const bad of [index, metadata, profile, index.replace("'json'", "'ts'"), profile.replace("fixture", "other")])
    assert.equal(runJson(records.replace(metadata, metadata + "\n" + bad)).complete, false, bad);
  assert.equal(runJson(records.replace(index, metadata).replace(metadata + "\n" + textSensor, index + "\n" + textSensor)).complete, false);
  assert.equal(runJson(records.replace(success, "DEBUG hint EXECUTION SUCCESS")).complete, false);
  assert.equal(runJson(records.replace("indexed with", "indexed as test with"), profiles, [], jsonFile,
    "sonar.sources=lib\nsonar.tests=src").complete, true);
  assert.equal(runJson(records, profiles, [], jsonFile, "sonar.sources=lib\nsonar.tests=src").complete, false);
});

test("文本与密钥传感器须有唯一、有序、总数一致的完成证据", () => {
  const single = records.replace(count, count.replace("2 source files", "1 source file"))
    .replace(summary, summary.replace("2/2 source files have", "1/1 source file has"));
  assert.equal(runJson(single).complete, true);
  const other = summary.replace("2/2", "1/2");
  for (const invalid of [
    ...[textSensor, count, summary, done].map(part => records.replace(part, "")),
    records.replace(count, count.replace("2", "3")), records.replace(summary, other),
    records.replace(summary, other.replace("1/2", "1/3") + "\n" + summary), records.replace(done, done + "\n" + other),
    records.replace(summary, summary + "\n" + summary.replace("2/2", "1/1")),
    records.replace(summary, summary + "\nDEBUG Analyzed files for the text and secrets analysis: 1"),
    records.replace(done, done + "\n" + done), records.replace(textSensor, done),
    records.replace(count, count + "\nINFO Sensor YAML Sensor [yaml]"),
    records.replace(summary + "\n" + done, done + "\n" + summary),
    records.replace(success, "").replace(textSensor, success + "\n" + textSensor),
    records.replace("2/2", "0/0"),
  ]) {
    assert.equal(runJson(invalid).complete, false, invalid);
    assert.equal(runJson(invalid).indexedJson.length, 0);
  }
  assert.equal(runJson(records.replace(summary, other), profiles, [{ path: jsonFile, language: "json" }]).complete, false);
});

test("逐行保留索引、元数据和文件失败，不落盘其他调试配置", () => {
  assert.equal(keepScannerLine("07:11:03.082 DEBUG 'a.json' indexed with language 'json'\n"), true);
  assert.equal(keepScannerLine("07:11:03.728 DEBUG 'a.json' generated metadata with charset 'UTF-8'\n"), true);
  assert.equal(keepScannerLine("07:11:03.728 DEBUG scanner.config=PRIVATE\n"), false);
  assert.equal(keepScannerLine("07:11:05.034 DEBUG 'a.json' skipped because it is too large\n"), true);
  assert.equal(keepScannerLine("07:11:05.034 DEBUG Unable to parse src/a.ts\n"), true);
  assert.equal(keepScannerLine("WARN File b.js skipped\n"), true);
});

test("YAML 传感器的解析规则查询不代表解析错误，明确的语法错误仍阻断", () => {
  const file = ".ci.yml";
  const header = "07:30:36.845 INFO  Sensor YAML Sensor [yaml]";
  const lookup = "07:30:36.847 DEBUG Parsing error rule key found: null";
  const status = "07:30:36.971 DEBUG File file:///usr/src/.ci.yml has syntax error? ";
  const run = (...lines) => auditScan([[file]], "", [], [{ path: file, language: "yaml" }],
    [...lines, success].join("\n"));
  assert.equal(run(header, lookup, status + "false").complete, true);
  assert.equal(run(header, lookup, status + "true").failed[0].file, file);
  assert.equal(run(header, lookup, status + "true").complete, false);
  assert.equal(run(header, "DEBUG Parsing error in .ci.yml").complete, false);
  assert.equal(run(header, lookup + " ERROR").complete, false);
  assert.equal(run(header, lookup.replace("DEBUG", "WARN")).complete, false);
  assert.equal(run(lookup).complete, false);
});

const unrelated = " skipped because there is no related file in current project";
const unconfigured = " skipped because of missing configuration requirements.";
const filtered = (...lines) => [...lines, success].filter(keepScannerLine).join("\n");

test("跳过记录保留到范围核验，已索引文件、适用或未知传感器均不能提前放行", () => {
  for (const why of [unrelated, unconfigured]) {
    for (const subject of ["src/error.ts", "JavaScript/TypeScript/CSS analysis", "TextAndSecretsSensor", "New Sensor"]) {
      const line = "07:11:03.728 DEBUG '" + subject + "'" + why;
      assert.equal(keepScannerLine(line + "\n"), true, line);
      const result = audit("", filtered(line));
      assert.equal(result.complete, false, line);
      if (subject === "src/error.ts") assert.equal(result.failed[0].file, subject);
    }
  }
  for (const line of ["DEBUG Sensor YAML Sensor skipped", "INFO Skipping sensor JavaScript",
                      "DEBUG Skipping 'Unknown Sensor'", "DEBUG Skipping analysis of absent.js",
                      "DEBUG Could not analyze src/error.ts", "DEBUG Failed to process src/error.ts",
                      "DEBUG Build system auto-configuration was skipped: Disabled by default; ERROR parsing error",
                      "DEBUG Exception caught during execution of command '[/usr/bin/git, config, --system, ERROR"])
    assert.equal(audit("", filtered(line)).complete, false, line);
});

test("只有已知不适用的传感器和未配置的可选导入可以跳过，同名文件不能借用例外", () => {
  const skip = (name, why = unrelated) => "DEBUG '" + name + "'" + why;
  const notices = [
    skip("YAML Sensor"), skip("IaC Terraform Sensor"), skip("IaC TFLint report Sensor"), skip("Java CPD Block Indexer"),
    skip("Import external issues report for module", unconfigured), skip("Import external issues report", unconfigured),
    skip("JavaScript/TypeScript module configuration", unconfigured), skip("Import of TSLint issues", unconfigured),
    skip("Import of stylelint issues", unconfigured), skip("Import external issues report from SARIF file.", unconfigured),
  ];
  assert.equal(audit("", notices.join("\n") + "\n" + success).complete, true);
  const check = (file, props = "") => auditScan([["app.ts"], [file]], props, [],
    [{ path: "app.ts", language: "ts" }, { path: file, language: "yaml" }], filtered(skip("YAML Sensor")));
  assert.equal(check("a.yml").complete, false);
  assert.equal(check("a.cfg", "sonar.yaml.file.suffixes=.cfg").complete, false);
  assert.equal(check("a.yml", "sonar.exclusions=a.yml").complete, true);
  assert.equal(check("YAML Sensor").complete, false);
  for (const [name, key] of [["Import of stylelint issues", "css.stylelint.reportPaths"],
                             ["JavaScript/TypeScript module configuration", "typescript.tsconfigPaths"],
                             ["Import external issues report", "externalIssuesReportPaths"]])
    assert.equal(audit("sonar." + key + "=custom", filtered(skip(name, unconfigured))).complete, false, name);
  assert.equal(audit("", filtered("WARN 'YAML Sensor'" + unrelated)).complete, false);
});

test("调试配置中的诊断关键词、遥测和多行配置不是日志证据", () => {
  for (const line of ["DEBUG sonar.token=failed-SECRET", "  09:30:12.412 DEBUG: sonar.password=error-SECRET",
                      "DEBUG Authorization: Bearer skip-SECRET", "DEBUG Telemetry saved: {creation.failed=0}",
                      "DEBUG Checking rule: yaml:ParsingErrorCheck", "  - sonar.login=SECRET",
                      "DEBUG settings: sonar.example=exception-SECRET"])
    assert.equal(keepScannerLine(line + "\n"), false, line);
});

test("落盘后的语境仍能区分 YAML 规则查询、真实语法错误和其他传感器", () => {
  const file = "my dir/.ci.yml";
  const header = "INFO Sensor YAML Sensor [yaml]";
  const context = "DEBUG YAML sensor executed with context: org.sonar.scanner.sensor.ModuleSensorContext@706f6d26";
  const rule = "DEBUG Parsing error rule key found: null";
  const error = "DEBUG File file:///usr/src/my%20dir/.ci.yml has syntax error? true";
  const run = (...lines) => {
    const files = [[file]];
    const save = scannerLogFilter(files, scanScope(new Map(), []), "fixture");
    const log = [...lines, success].map(line => save(line + "\n")).join("");
    return auditScan(files, "", [], [{ path: file, language: "yaml" }], log);
  };
  assert.equal(run(header, context, rule).complete, true);
  assert.equal(run(header, context, rule.replace("null", "yaml:ParsingErrorCheck")).complete, true);
  assert.equal(run(header, context, rule, error).failed[0].file, file);
  assert.equal(run(header, "INFO Sensor YAML Sensor [yaml] (done) | time=5ms", rule).complete, false);
  assert.equal(run(header, "INFO Sensor Other [other]", rule).complete, false);
  assert.equal(run("INFO ------- Gather SCA dependencies on project", "INFO unrelated", "INFO Dependency analysis skipped").complete, false);
});

test("日志过滤不能拼出完整传感器记录、丢失矛盾计数或误认报告成功", () => {
  const save = log => {
    const filter = scannerLogFilter([[jsonFile]], scanScope(new Map(), []), "fixture");
    return log.split("\n").map(line => filter(line + "\n")).join("");
  };
  assert.equal(runJson(save(records)).complete, true);
  for (const invalid of [
    records.replace(count, count + "\nINFO Sensor Other [other]"),
    records.replace(done, "DEBUG Analyzed files for the text and secrets analysis: 1\n" + done),
    records.replace(done, "INFO 1/2 source files have been analyzed for the text and secrets analysis\n" + done),
    records.replace(summary, "DEBUG 'TextAndSecretsSensor' skipped because of missing configuration requirements.\n" + summary),
    records.replace(index, index + "\n" + index.replace("'json'", "'ts'")),
    records.replace(profile + "\n", "") + "\n" + profile,
    records.replace(success, "WARN diagnostic: EXECUTION SUCCESS"),
  ]) assert.equal(runJson(save(invalid)).complete, false, invalid);
});

test("仅配置测试根时不隐式扫描项目源码", () => {
  const files = [["src/app.ts"], [".ci.yml"], ["spec/check.ts"]];
  const result = auditScan(files, "sonar.tests=spec", [], [{ path: "spec/check.ts", language: "ts" }], success);
  assert.equal(result.complete, true);
  assert.deepEqual(result.expected, ["spec/check.ts"]);
  assert.deepEqual(result.excluded, ["src/app.ts", ".ci.yml"]);
});

test("未启用 DEBUG 的 YAML 语法告警仅按唯一文件名归属，原因中的内容不落盘", () => {
  const check = names => {
    const files = names.map(name => [name]);
    const filter = scannerLogFilter(files, scanScope(new Map(), []), "fixture");
    const log = ["INFO Sensor YAML Sensor [yaml]", "WARN Syntax error in file: .ci.yml",
      "WARN Cause: syntax error: expected PRIVATE", success].map(line => filter(line + "\n")).join("");
    assert.doesNotMatch(log, /PRIVATE/);
    const result = auditScan(files, "", [], names.map(path => ({ path, language: "yaml" })), log);
    assert.equal(result.complete, false);
    return result.failed[0].file;
  };
  assert.equal(check(["src/.ci.yml"]), "src/.ci.yml");
  assert.equal(check(["src/.ci.yml", ".ci.yml"]), null);
});

test("诊断脱敏后仍阻断失败传感器、不完整汇总与冲突的执行状态", () => {
  const files = [["app.ts"]];
  for (const line of ["DEBUG Sensor JavaScript has failed", "WARN File app.ts could not be analyzed",
                      "WARN Parsing error.", "DEBUG Syntax error.", "INFO EXECUTION FAILURE",
                      "INFO 1/2 source files have been analyzed", "ERROR Java heap space PRIVATE",
                      "WARN The bridge server is unresponsive PRIVATE"]) {
    const save = scannerLogFilter(files, scanScope(new Map(), []), "fixture");
    const log = save(line + "\n") + save(success + "\n");
    const result = auditScan(files, "", [], [{ path: "app.ts", language: "ts" }], log);
    assert.equal(result.complete, false, line);
    assert.doesNotMatch(log, /PRIVATE/);
    if (/heap|bridge/.test(line)) assert.match(log, /heap|bridge/i);
  }
});

function savedAudit(names, rows, lines, properties = "") {
  const files = names.map(file => [file]);
  const save = scannerLogFilter(files, scanScope(parseProperties(properties), []), "fixture");
  const log = lines.split("\n").map(line => save(line + "\n")).join("");
  return auditScan(files, properties, [], rows, log, profiles, "fixture");
}

test("同一传感器的中间进度可以推进到完整汇总，不接受回退、跨传感器或缺少最终汇总", () => {
  const rows = ["a.ts", "b.ts"].map(path => ({ path, language: "ts" }));
  const start = "INFO Sensor JavaScript/TypeScript analysis [javascript]";
  const plan = "INFO 2 source files to be analyzed";
  const progress = "INFO 1/2 source files have been analyzed";
  const final = progress.replace("1/2", "2/2");
  const check = (...lines) => savedAudit(rows.map(r => r.path), rows,
    [start, plan, ...lines, start + " (done)", success].join("\n"));
  assert.equal(check(progress, final).complete, true);
  for (const parts of [[], [progress], [progress, start, final], [progress, success, final],
    [progress, progress.replace("1/2", "0/2"), final], [progress.replace("1/2", "1/3"), final],
    [progress.replace("1/2", "3/2"), final], [final, progress, final]])
    assert.equal(check(...parts).complete, false, parts.join("\n"));
});

test("文本与密钥允许同一计划内递增的进度，不能跨越终值或回退", () => {
  const progress = summary.replace("2/2", "1/2");
  const check = (...lines) => savedAudit([jsonFile], [], records.replace(summary, lines.join("\n")));
  assert.equal(check(progress, summary).complete, true);
  for (const parts of [[progress, progress.replace("1/2", "0/2"), summary], [summary, progress, summary],
    [progress.replace("1/2", "3/2"), summary], [summary, summary], [progress]])
    assert.equal(check(...parts).indexedJson.length, 0, parts.join("\n"));
});

test("归档回执不能丢失 DEBUG 进度冲突、无语言索引或接受报告提交以后的证据", () => {
  const submitted = "INFO ANALYSIS SUCCESSFUL";
  const bad = [
    records.replace(done, summary.replace("INFO  2/2", "DEBUG 1/2") + "\n" + done),
    records.replace(metadata, submitted + "\n" + metadata),
    records.replace(textSensor, submitted + "\n" + textSensor),
    records.replace(profile, "DEBUG 'src/data.json' indexed with no language\n" + profile),
  ];
  for (const log of bad) {
    const result = savedAudit([jsonFile], [], log);
    assert.equal(result.complete, false, log);
    assert.equal(result.indexedJson.length, 0);
  }
  assert.equal(savedAudit([jsonFile], [], records.replace(success, submitted + "\n" + success)).complete, true);
});

test("服务端语言参与传感器适用性判断，后缀重叠仍以匹配的服务端组件为准", () => {
  const rows = [{ path: "app.ts", language: "ts" }, { path: "pipeline.ci", language: "yaml" }];
  assert.equal(savedAudit(rows.map(r => r.path), rows, filtered("DEBUG 'YAML Sensor'" + unrelated),
    "sonar.lang.patterns.yaml=**/*.ci").complete, false);
  const docker = savedAudit(["Dockerfile.json"], [{ path: "Dockerfile.json", language: "docker" }],
    "DEBUG 'Dockerfile.json' indexed with language 'docker'\n" + success,
    "sonar.docker.file.patterns=Dockerfile.json\nsonar.lang.patterns.json=**/package.json");
  assert.equal(docker.complete, true);
  assert.deepEqual(docker.indexedJson, []);
});

test("归档不能吞掉复合回执中的失败、括号内的诊断或真实超限记录", () => {
  const rows = [{ path: "app.ts", language: "ts" }, { path: "cfg.json", language: "json" }];
  for (const line of [
    "DEBUG 'app.ts' failed to parse: 'cfg.json' generated metadata with charset 'UTF-8'",
    "WARN (Analysis of app.ts failed)",
    "WARN File 'app.ts' is bigger than 20MB and as consequence is removed from the analysis scope.",
  ]) assert.equal(savedAudit(rows.map(r => r.path), rows, line + "\n" + success).complete, false, line);
});

test("归档后仍能区分 cache 操作和同名语言文件", () => {
  const rows = [{ path: "app.ts", language: "ts" }, { path: "cache" }];
  const log = "INFO Skipping cache because caching is disabled\n" + success;
  assert.equal(savedAudit(["app.ts", "cache"], rows, log).complete, true);
  rows[1].language = "docker";
  assert.equal(savedAudit(["app.ts", "cache"], rows, log, "sonar.docker.file.patterns=cache").complete, false);
});

test("Docker 启动错误保留可区分的类别，不持久化资源名或凭据", () => {
  const save = scannerLogFilter([], scanScope(new Map(), []), "fixture");
  const network = save("docker: Error response from daemon: network PRIVATE not found\n");
  const conflict = save('docker: Error response from daemon: Conflict. The container name "PRIVATE" is already in use.\n');
  assert.match(network, /network/i);
  assert.match(conflict, /conflict/i);
  assert.doesNotMatch(network + conflict, /PRIVATE/);
});

test("Docker 无法连接时可辨认原因，日志不含本机端点", () => {
  const save = scannerLogFilter([], scanScope(new Map(), []), "fixture");
  const log = save("docker: Cannot connect to the Docker daemon at unix:///PRIVATE/docker.sock. Is the docker daemon running?\n");
  assert.match(log, /connect.*Docker daemon/i);
  assert.doesNotMatch(log, /PRIVATE|unix|sock/);
});

test("容器运行时与入口脚本的参数超限保留 E2BIG 类别，不落盘命令或参数", () => {
  const save = scannerLogFilter([], scanScope(new Map(), []), "fixture");
  for (const line of [
    "docker: Error response from daemon: failed to create task for container: runc create failed: exec /PRIVATE/sonar-scanner: argument list too long",
    "exec: /PRIVATE/sonar-scanner: Argument list too long",
    "/entrypoint.sh: line 12: exec: /PRIVATE/java: Argument list too long",
  ]) {
    const log = save(line + "\n");
    assert.match(log, /E2BIG/);
    assert.doesNotMatch(log, /PRIVATE|entrypoint/);
  }
});
