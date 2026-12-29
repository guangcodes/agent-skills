import test from "node:test";
import assert from "node:assert/strict";
import { parseProperties, serializeCsvValues, scannerSettings } from "../scripts/properties.mjs";

test("Properties 支持分隔符、注释、空值和最后一次赋值", () => {
  const result = parseProperties(" # comment\\\r\n! comment\rkey=old\r\nkey\t : final  \nempty:\nnoValue\ncolon:one:two\n");
  assert.deepEqual([...result], [
    ["key", "final"], ["empty", ""], ["noValue", ""], ["colon", "one:two"],
  ]);
});

test("Sonar 多值 CSV 保留字段逗号、双引号、换行和空白", () => {
  assert.equal(serializeCsvValues(["plain", "comma,name", 'quote"name', " padded ", "two\nlines"]),
    'plain,"comma,name","quote""name"," padded ","two\nlines"');
  assert.equal(serializeCsvValues([]), "");
  assert.throws(() => serializeCsvValues([{}]), /字符串数组/);
});

test("Properties 解码键和值的转义，保留值中的反斜线及特殊字符", () => {
  const result = parseProperties(String.raw`escaped\ key\:\==\tvalue\u002f**\nnext\\end\!`);
  assert.equal(result.get("escaped key:="), "value/**\nnext\\end!");
  assert.equal(parseProperties(String.raw`key=C:\\`).get("key"), "C:\\");
  assert.equal(parseProperties(String.raw`key=\u00a0value\u00a0`).get("key"), "\u00a0value\u00a0");
});

test("Properties 明确拒绝续行和无效 Unicode 转义", () => {
  assert.throws(() => parseProperties("key=one,\\\n two\n"), /不支持续行/);
  assert.throws(() => parseProperties("key=one,\\\r two\r"), /不支持续行/);
  assert.throws(() => parseProperties(String.raw`key=\u12XZ`), /Unicode/);
});

test("允许续行的读取按 Java 语义拼接键、值与后续缩进", () => {
  const text = "sonar.project\\\r\n  Key=first\nsonar.projectKey:final\\\r\n\t-key\nvalue=one\\\n #two\n";
  const properties = parseProperties(text, { allowContinuations: true });
  assert.equal(properties.get("sonar.projectKey"), "final-key");
  assert.equal(properties.get("value"), "one#two");
  assert.equal(parseProperties("key=value\\", { allowContinuations: true }).get("key"), "value");
});

test("扫描根目录中的隐藏 YAML 时显式列出所有快照根路径，不重叠或扩展子目录范围", () => {
  const files = [[".ci.yml"], ["src/a.ts"], ["src/b.ts"], ["spec/a.ts"], ["a,b.ts"], ["docs/a.md"]];
  assert.deepEqual(scannerSettings([], parseProperties("sonar.sources=."), files),
    { "sonar.sources": '.ci.yml,src,spec,"a,b.ts",docs' });
  assert.deepEqual(scannerSettings([], parseProperties("sonar.sources=src"), files), {});
  assert.deepEqual(scannerSettings([], new Map(), files.slice(1)), {});
});

test("等价根、多级目录和同一范围的重复入口按隐藏 YAML 所在分支拆分", () => {
  const files = [[".ci.yml"], ["src/sub/.job.YAML"], ["src/sub/normal.yml"], ["src/app.ts"],
    ["src/other/.tool.yml"], ["lib/a.ts"], ["lib/b.ts"], ["docs/notes.md"]];
  for (const root of [".", "./", "././", "./,src,./src/sub/"]) {
    assert.deepEqual(scannerSettings([], parseProperties("sonar.sources=" + root), files),
      { "sonar.sources": ".ci.yml,src/sub/.job.YAML,src/sub/normal.yml,src/app.ts,src/other/.tool.yml,lib,docs" });
  }
  const paths = { "sonar.sources": "src/sub/.job.YAML,src/sub/normal.yml,src/app.ts,src/other/.tool.yml,lib" };
  assert.deepEqual(scannerSettings([], parseProperties("sonar.sources=./src/,lib"), files), paths);
  assert.deepEqual(scannerSettings([{ key: "sonar.sources", values: ["src", "lib"] }], new Map(), files), paths);
  for (const roots of ["src/sub/.job.YAML,lib", "src/app.ts,docs", "lib", ""])
    assert.deepEqual(scannerSettings([], parseProperties("sonar.sources=" + roots), files), {});
});

test("源码和测试各按适用范围展开，保留原有过滤、显式文件与带逗号的路径", () => {
  const files = [["app/.ci.yaml"], ["app/code.ts"], ["app/test/.suite.yml"], ["app/test/x.ts"],
    ["vendor/.omit.yml"], ["my,dir/.check.yml"], ["out/.other.yml"]];
  const config = 'sonar.sources=app,vendor,"my,dir"\nsonar.tests=app/test\nsonar.exclusions=app/test/**,vendor/**';
  const local = text => scannerSettings([], parseProperties(config + "\n" + text), files);
  assert.deepEqual(local(""), {
    "sonar.sources": 'app/.ci.yaml,app/code.ts,vendor,"my,dir/.check.yml"',
    "sonar.tests": "app/test/.suite.yml,app/test/x.ts",
  });
  assert.deepEqual(local("sonar.inclusions=**/*.ts\nsonar.test.exclusions=**/.*"), {});
  assert.deepEqual(local("sonar.inclusions=**/*.ts\nsonar.test.inclusions=app/test/**"),
    { "sonar.sources": 'app/code.ts,vendor,"my,dir"', "sonar.tests": "app/test/.suite.yml,app/test/x.ts" });
  assert.deepEqual(scannerSettings([{ key: "sonar.global.exclusions", values: ["**/.*"] },
    { key: "sonar.global.test.exclusions", values: ["**/.*"] }], parseProperties(config), files), {});
  assert.deepEqual(scannerSettings([], parseProperties("sonar.sources=app\nsonar.tests=app/test\nsonar.test.inclusions=app/test/**\nsonar.exclusions=app/.ci.yaml"), files),
    { "sonar.sources": "app/code.ts", "sonar.tests": "app/test/.suite.yml,app/test/x.ts" });
});

test("隐藏 YAML 遵守自定义后缀，无法安全改写的路径不能静默缩小或扩大范围", () => {
  const settings = [{ key: "sonar.yaml.file.suffixes", values: [".config"] }];
  const scope = parseProperties("sonar.sources=src");
  assert.deepEqual(scannerSettings(settings, scope, [["src/.a.yaml"]]), {});
  assert.deepEqual(scannerSettings(settings, scope, [["src/.a.config"], ["src/lib/x.ts"]]),
    { "sonar.sources": "src/.a.config,src/lib" });
  for (const root of ["/", "../src", "src/**"])
    assert.throws(() => scannerSettings([], parseProperties("sonar.sources=" + root), [["src/.a.yaml"]]), /路径|范围/);
  assert.throws(() => scannerSettings([], scope, [["src/.a.yaml"], ["src/*"]]), /路径|范围/);
  assert.throws(() => scannerSettings([], parseProperties("sonar.scanner.excludeHiddenFiles=true"), [[".ci.yml"]]), /隐藏文件/);
});

test("仅在匹配的唯一零规则 JSON Profile 和适用路径下补录调试证据", () => {
  const json = { language: "json", rules: 0, match: true };
  const level = (rules, props = "") => scannerSettings([], parseProperties(props), [["src/data.cfg"]], rules)["sonar.log.level"];
  const config = "sonar.json.file.suffixes=.cfg";
  assert.equal(level([json], config), "DEBUG");
  assert.equal(level([json]), undefined);
  assert.equal(level([json], config + "\nsonar.exclusions=src/**"), undefined);
  for (const invalid of [[], [json, json], [{ ...json, match: false }], [{ ...json, rules: "0" }]])
    assert.equal(level(invalid, config), undefined);
});

test("源码与测试目录重叠时，两次遍历都不能重新隐藏另一类的 YAML", () => {
  const files = [["src/.root.yml"], ["src/lib/f.ts"], ["src/spec/.main.yaml"], ["src/spec/t.ts"], ["src/spec/d.json"]];
  const mixed = parseProperties("sonar.sources=./src\nsonar.tests=src/spec\nsonar.test.inclusions=src/spec/**/*.ts,src/spec/**/*.json");
  assert.deepEqual(scannerSettings([], mixed, files), {
    "sonar.sources": "src/.root.yml,src/lib,src/spec/.main.yaml",
    "sonar.tests": "src/spec/t.ts,src/spec/d.json",
  });
  assert.throws(() => scannerSettings([], parseProperties("sonar.sources=.\nsonar.tests=src/spec"), files), /重复|重叠/);
});

test("隐藏目录中的 YAML 保持显式范围，不展开同级的无关目录", () => {
  const files = [["src/.config/check.yaml"], ["src/.config/extra.ts"], ["src/ordinary/a.yml"], ["lib/.deploy.yaml"]];
  assert.deepEqual(scannerSettings([], parseProperties("sonar.sources=src"), files),
    { "sonar.sources": "src/.config/check.yaml,src/.config/extra.ts,src/ordinary" });
});

test("仅有 tests 时隐藏 YAML 不能新增 sources 或扩大到整个项目", () => {
  const files = [[".ci.yml"], ["src/.ci.yml"], ["spec/.suite.yml"], ["spec/check.ts"]];
  assert.deepEqual(scannerSettings([], parseProperties("sonar.tests=spec"), files),
    { "sonar.tests": "spec/.suite.yml,spec/check.ts" });
  assert.deepEqual(scannerSettings([], parseProperties("sonar.tests=spec"), files.filter(([f]) => !f.includes(".suite"))), {});
});

test("同一根目录的测试包含规则零命中时仍拆分路径，让 Scanner 沿用原过滤规则", () => {
  const files = [["src/.ci.yml"], ["src/app.ts"]];
  const config = parseProperties("sonar.sources=src\nsonar.tests=src\nsonar.test.inclusions=**/*.spec.ts");
  const roots = scannerSettings([], config, files);
  assert.equal(roots["sonar.sources"], "src/.ci.yml,src/app.ts");
  assert.equal(roots["sonar.tests"], "src/.ci.yml,src/app.ts");
});

test("隐藏 YAML 展开可能超出 Scanner 的单参数上限时提前报告，不截断范围", () => {
  const files = [["src/.ci.yml"], ...Array.from({length: 5000}, (_, i) => ["src/autogenerated-entry-" + i + ".ts"])];
  assert.throws(() => scannerSettings([], parseProperties("sonar.sources=src"), files), /参数.*过长/);
});

test("只折叠清单证明存在的子入口，缺失或无清单文件的显式入口保留给 Scanner 校验", () => {
  const files = [[".ci.yml"], ["src/app.ts"], ["src/.deploy.yml"]];
  const entries = props => scannerSettings([], parseProperties(props), files);
  assert.equal(entries("sonar.sources=.,missing")["sonar.sources"], ".ci.yml,src/app.ts,src/.deploy.yml,missing");
  assert.equal(entries("sonar.tests=src,src/missing")["sonar.tests"], "src/app.ts,src/.deploy.yml,src/missing");
  assert.equal(entries("sonar.sources=src,coverage\nsonar.exclusions=coverage/**")["sonar.sources"],
    "src/app.ts,src/.deploy.yml,coverage");
  assert.equal(entries("sonar.sources=.,coverage\nsonar.exclusions=coverage/**")["sonar.sources"],
    ".ci.yml,src/app.ts,src/.deploy.yml,coverage");
});
