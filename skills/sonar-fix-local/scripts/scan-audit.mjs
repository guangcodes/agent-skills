import { isUtf8 } from "node:buffer";
import path from "node:path";
import { matches, parseProperties, pattern, scanScope, zeroRuleJson } from "./properties.mjs";

// Recognize complete path operands, not arbitrary words that happen to be
// filenames. Keep the subject separate from the reason and any context paths.
function logPaths(line, names, hasLanguage) {
  const paths = [];
  const level = /(?:^|\s)(?:INFO|DEBUG|WARN(?:ING)?|TRACE|ERROR):?$/i;
  let masked = line;
  for (const name of names) {
    for (let i = masked.indexOf(name); i >= 0; i = masked.indexOf(name, i + 1)) {
      const before = masked.slice(0, i);
      const end = i + name.length;
      const prefix = before.match(/(?:^|[\s(])((['"]?)(?:\/usr\/src\/|\.\/)?)$/);
      if (!prefix) continue;
      const quote = prefix[2];
      if (quote ? masked[end] !== quote : end < masked.length && !/[\s):]/.test(masked[end])) continue;
      if (!prefix[1]) {
        // "parse file X" can mean "parse X" or a literal "file X".
        // Prefer a known labelled operand. Keep mandatory keywords intact.
        const afterVerb = /\b(?:analy[sz]e|parse|analysis of|process)\s+$/i.test(before);
        const labelled = name.match(/^file(?:\s+(.+))?$/i);
        if (afterVerb && labelled) {
          // Longer paths already have markers. Only treat subsequent text
          // as an operand when it is a path, not arbitrary diagnostic prose.
          const next = labelled[1] ?? masked.slice(end).trimStart().split(/[\s):]/, 1)[0];
          if (/\bskipping analysis of\s+$/i.test(before)
              || /^(?:\0|['"]|\/usr\/src\/|\.\/)/.test(next) || names.includes(next)) continue;
        }
        const skipSubject = !/\s|Exception$/i.test(name) && !level.test(name)
          && (!before.trim() || level.test(before.trimEnd()))
          && /^(?: was)? skipped(?![\w/-]|\.\w)\b/i.test(masked.slice(end));
        // A bare word after "Skipping" may describe an operation, e.g. cache.
        const skipObject = /\bskipping\s+$/i.test(before) && !/^(?:file|analysis)\b/i.test(name)
          && (/[./]/.test(name) || (hasLanguage(name) && /^(?:\s+(?:due to|by|because)\b|\s*$)/i.test(masked.slice(end))));
        if (!afterVerb && !/\bfile:?\s+$/i.test(before) && !skipSubject && !skipObject &&
            (!/^[^\s]*[./]/.test(name) || /Exception$/i.test(name))) continue;
      }
      const marker = "\0" + paths.length + "\0";
      paths.push(name);
      masked = masked.slice(0, i - prefix[1].length)
        + marker + masked.slice(end + (quote ? 1 : 0));
    }
  }
  return { message: masked.replace(/\b0 files? (?:(?:was|were) )?skipped\b/gi, ""), paths };
}

const normalized = line => line.replace(/^\s*(?:\d\d:\d\d:\d\d(?:[.,]\d+)?\s+)?/, "").trimEnd();
const sensorSkip = /^DEBUG:?\s+'(.+)' skipped because (there is no related file in current project|of missing configuration requirements\.)$/;
const jsLanguages = ["js", "ts", "css"];
const noInput = new Map([
  ["YAML Sensor", ["yaml"]], ["HTML", ["web"]],
  ["JavaScript/TypeScript/CSS analysis", jsLanguages],
  ["IaC Docker Sensor", ["docker"]], ["IaC Terraform Sensor", ["terraform"]],
  ["IaC TFLint report Sensor", ["terraform"]], ["Java CPD Block Indexer", ["java"]],
]);
const optionalSettings = new Map([
  ["Import external issues report", ["externalIssuesReportPaths"]],
  ["Import external issues report for module", ["externalIssuesReportPaths"]],
  ["Import external issues report from SARIF file.", ["sarifReportPaths"]],
  ["Import of TSLint issues", ["typescript.tslint.reportPaths"]],
  ["Import of stylelint issues", ["css.stylelint.reportPaths"]],
  ["JavaScript/TypeScript module configuration", ["typescript.tsconfigPaths", "typescript.tsconfigPath", "eslint.reportPaths"]],
]);

// 仅识别固定的非分析操作。带额外错误的行和任何文件/传感器跳过都交给审计。
const noise = new Set([
  "DEBUG Analysis of unchanged files will not be skipped (current analysis requires all files to be analyzed)",
  "DEBUG Build system auto-configuration was skipped: Disabled by default; set property 'sonar.scanner.autoconfig.enabled' to true to enable it",
  "DEBUG Exception caught during execution of command '[/usr/bin/git, config, --system, --show-origin, --list, -z]' in '/usr/bin', return code '128', error message 'fatal: unable to read config file '/etc/gitconfig': No such file or directory",
]);
const diagnostic = /(?:^|\s)(?:skipped|skipping|failed to|unable to|could not|cannot|not (?:be )?(?:analy[sz]ed|parsed)|error\b|(?:\w+\.)*\w*Exception\b)|\b(?:analysis|sensor)\b.*\bfailed\b|removed from the analysis scope/i;
const cacheOperation = /^(?:INFO|DEBUG):?\s+(?:cache update skipped|skipping cache (?:update|because caching is disabled))$/i;
const cssIdle = /^INFO:?\s+No CSS, PHP, HTML or VueJS files are found in the project\. CSS analysis is skipped\.?$/i;
const yamlStatus = /^DEBUG:?\s+File file:\/\/\/usr\/src\/(.+) has syntax error\? (true|false)$/;
const lookup = /^DEBUG:?\s+Parsing error rule key found: (?:null|yaml:[\w.-]+)$/;
const excludedDirs = /^INFO:?\s+(\d+) director(?:y|ies) skipped because of exclusion patterns \(content not counted\)$/;
const scaStart = /^INFO:?\s+-+ Gather SCA dependencies on project$/;
const scaSkipped = /^INFO:?\s+Dependency analysis skipped$/;

export function keepScannerLine(raw) {
  const line = normalized(raw);
  if (/^(?:INFO|WARN(?:ING)?|ERROR):?\s/.test(line)) return true;
  if (noise.has(line.replace(/^DEBUG:?\s+/, "DEBUG "))) return false;
  return indexed.test(line) || metadata.test(line) || diagnostic.test(line) || textProgress.test(line);
}

const reportUploaded = /^INFO:?\s+Analysis report uploaded\b/;
const success = /^INFO:?\s+(?:EXECUTION SUCCESS|ANALYSIS SUCCESSFUL(?:, you can find the results at: .+)?)$/;
const indexed = /^DEBUG:?\s+'(.+)' indexed (as test )?with (?:no language|language '([\w.+-]*)')$/;
const metadata = /^DEBUG:?\s+'(.+)' generated metadata with charset '[\w.:-]+'$/;

const yamlStart = /^INFO:?\s+Sensor YAML Sensor \[yaml\]$/;
const textStart = /^INFO:?\s+Sensor TextAndSecretsSensor \[text\]$/;
const textDone = /^INFO:?\s+Sensor TextAndSecretsSensor \[text\] \(done\)(?: \| time=\d+ms)?$/;
const jsStart = /^INFO:?\s+Sensor JavaScript\/TypeScript\/CSS analysis \[javascript\]$/;
const jsDone = /^INFO:?\s+Sensor JavaScript\/TypeScript\/CSS analysis \[javascript\] \(done\)(?: \| time=\d+ms)?$/;
const sensorDone = / \(done\)(?: \| time=\d+ms)?$/;
const skippedHighlight = /^DEBUG:?\s+Skipping highlight with unsupported text type: TEXT_TYPE_UNSPECIFIED$/;
const nonFileSensor = /^INFO:?\s+Sensor (?:Generic Coverage Report|IaC Project Sensor \[iac\]|Zero Coverage Sensor)(?: \(done\)(?: \| time=\d+ms)?)?$/;
const sourceCount = /^INFO:?\s+(\d+) source files? to be analyzed$/;
const sourceSummary = /^INFO:?\s+(\d+)\/(\d+) source (?:file has|files have) been analyzed$/;
const textCount = /^INFO:?\s+([1-9]\d*) source files? to be analyzed for the text and secrets analysis$/;
const textSummary = /^INFO:?\s+(\d+)\/(\d+) source (?:file has|files have) been analyzed for the text and secrets analysis$/;
const textDebug = /^DEBUG:?\s+Analyzed files for the text and secrets analysis: (\d+)$/;
const textProgress = /\d.*source files?.*for the text and secrets analysis|Analyzed files for the text and secrets analysis:/i;
const invalidProgress = "ERROR Inconsistent text and secrets analysis";
const jsonProfile = /^INFO:?\s+Quality profile for json:/;
const inventory = files => files.map(([file]) => file).sort((a, b) => b.length - a.length);

function yamlFile(uri) {
  try { return decodeURIComponent(uri); } catch { return null; }
}

// SonarJS 14.6 按行排除 Helm 指令，允许注释、引号中的模板和 Codefresh 变量。
function unsafeHelmLine(line) {
  const last = line.lastIndexOf("{{");
  if (last < 0 || line.lastIndexOf("#", last) >= 0 || /\{\{[\w \t\v\f]+\}\}/.test(line)) return false;
  for (const quote of ["'", '"']) {
    const start = line.indexOf(quote);
    if (start >= 0 && line.slice(start + 1, line.lastIndexOf(quote)).includes("{{")) return false;
  }
  return true;
}

function sonarJsExtensions(suffixes) {
  const extensions = new Set(suffixes.map(s => s.trim().toLowerCase().replace(/^\./, "")).filter(Boolean));
  return name => {
    const file = path.posix.basename(name);
    const dot = file.lastIndexOf(".");
    return dot >= 0 && extensions.has(file.slice(dot + 1).toLowerCase());
  };
}

// Scanner 先检查 BOM，再用前 4192 字节的换行和空字节分布判断无 BOM 的 UTF-16。
function templateCharset(bytes, fallback) {
  if (bytes.length >= 4 && [0xfffe0000, 0x0000feff].includes(bytes.readUInt32BE())) return null;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  const sample = bytes.subarray(0, 4192);
  if (!sample.includes(0)) {
    // 样本可能截断多字节字符，只有完整字节序列有效时才覆盖配置的字符集。
    if (fallback && sample.some(b => b > 127) && isUtf8(bytes)) return "utf-8";
    return fallback;
  }
  let be = 0, le = 0, beLine = false, leLine = false;
  for (let i = 0; i + 1 < sample.length; i += 2) {
    const a = sample[i], b = sample[i + 1];
    if (!a && !b) return null;
    if (!a) {
      be++;
      beLine ||= b === 10 || b === 13;
    } else if (!b) {
      le++;
      leLine ||= a === 10 || a === 13;
    }
  }
  if (beLine && leLine) return null;
  const pairs = sample.length / 2;
  if (beLine || leLine) return beLine ? "utf-16be" : "utf-16le";
  if (be >= pairs * 0.7 && le < pairs * 0.1) return "utf-16be";
  if (le >= pairs * 0.7 && be < pairs * 0.1) return "utf-16le";
  return null;
}

// SonarJS 在建立分析计划前合并两组路径排除。只有两项均未配置时才使用默认值。
function sonarJsExclusions({ values, configured }) {
  const keys = ["javascript.exclusions", "typescript.exclusions"];
  const defaults = ["**/.git/**", "**/node_modules/**", "**/bower_components/**", "**/dist/**",
    "**/vendor/**", "**/external/**", "**/contrib/**", "**/*.d.ts"];
  return (keys.some(configured) ? keys.flatMap(key => values(key)) : defaults).map(pattern);
}

// 对齐 JavaScriptFilePredicate 的扩展名和内容条件，独立于 YAML 插件的后缀设置。
export function sonarJsSamPredicate(scope) {
  const { source, test, values } = scope;
  const supported = sonarJsExtensions(values("javascript.yaml.file.suffixes", ".yml,.yaml"));
  const exclusions = sonarJsExclusions(scope);
  // Java 允许 ISO8859_1 等别名。解码器不支持的字符集不能用来推断计划数量。
  const encoding = values("sourceEncoding")[0]?.trim()
    .replace(/^iso[-_]?8859[-_](\d+)$/i, "iso-8859-$1")
    .replace(/^utf[-_]?(8|16)(le|be)?$/i, "utf-$1$2")
    .replace(/^utf-16$/i, "utf-16be");
  return (name, bytes) => {
    if (!supported(name) || (!source.contains(name) && !test.contains(name)) || matches(exclusions, name)) return false;
    const charset = templateCharset(bytes, encoding);
    if (charset === null) return null;
    let text;
    try {
      text = new TextDecoder(charset, { fatal: true }).decode(bytes);
    } catch (error) {
      if (error.code === "ERR_ENCODING_NOT_SUPPORTED" || error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") return null;
      throw error;
    }
    if (!text.includes("AWS::Serverless-2016-10-31")) return false;
    let node = false;
    for (const line of text.split(/[\n\r\u0085\u2028\u2029]/)) {
      if (unsafeHelmLine(line)) return false;
      if (/^[ \t\v\f]*Runtime:[ \t\v\f]*['"]?nodejs/.test(line)) node = true;
    }
    return node;
  };
}

// 日志只写已知事件、快照路径和归一化的诊断。多行配置、HTTP 头及错误详情不透传。
export function scannerLogFilter(files, scope, runId) {
  const names = inventory(files);
  const known = new Set(names);
  const json = scope.suffixes("json", ".json");
  function filterLine(raw, line, before) {
    if (/^(?:docker:|.*\bexec:).*\bargument list too long\b/i.test(line))
      return "ERROR Scanner argument list too long (E2BIG)\n";
    if (/^(?:docker:\s*)?Cannot connect to the Docker daemon\b/i.test(line))
      return "ERROR Cannot connect to the Docker daemon\n";
    if (/^docker: Error response from daemon:/i.test(line)) {
      if (/\bnetwork .+ not found\b/i.test(line)) return "ERROR Docker network not found\n";
      if (/\bConflict\b.*container name/i.test(line)) return "ERROR Docker container name conflict\n";
      return "ERROR Docker daemon failure\n";
    }
    if (!keepScannerLine(line)) return "";
    const receipt = line.match(indexed) ?? line.match(metadata);
    if (receipt && known.has(receipt[1]))
      return json.some(s => receipt[1].toLowerCase().endsWith(s.toLowerCase())) ? raw : "";
    if (jsonProfile.test(line)) return line.replace(/^INFO:?\s+/, "") === "Quality profile for json: Local json " + runId
      ? raw : "ERROR JSON profile mismatch\n";
    const status = line.match(yamlStatus);
    if (status && known.has(yamlFile(status[1]))) return raw;
    const skip = line.match(sensorSkip);
    if (skip && (known.has(skip[1]) || noInput.has(skip[1]) || optionalSettings.has(skip[1]))) return raw;
    if (excludedDirs.test(line) || scaStart.test(line) || (scaSkipped.test(line) && scaStart.test(before))
        || jsStart.test(line) || jsDone.test(line) || nonFileSensor.test(line) || skippedHighlight.test(line)
        || yamlStart.test(line) || lookup.test(line) || cssIdle.test(line)
        || textStart.test(line) || textDone.test(line) || textCount.test(line) || textSummary.test(line)
        || textDebug.test(line) || cacheOperation.test(line)) return raw;
    if (textProgress.test(line)) return invalidProgress + "\n";
    const problem = fileProblem(line, names, () => true);
    if (problem) {
      if (problem.exclusion) return raw;
      const subject = problem.file ? " file '" + problem.file + "'" : "";
      if (/^skip/i.test(problem.reason)) return "WARN" + (subject || " file or sensor") + " skipped\n";
      const reason = /Exception/i.test(problem.reason) ? "Exception" : problem.reason;
      return "ERROR" + (reason === "ERROR" ? "" : " " + reason) + subject + "\n";
    }
    if (success.test(line)) return line.split(",", 1)[0] + "\n";
    if (/^INFO:?\s+Sensor /.test(line)) {
      const status = line.match(sensorDone)?.[0] ?? "";
      const plugin = line.slice(0, line.length - status.length).match(/\[(?:iac|javascript|yaml|web|text)\]$/);
      return "INFO Sensor " + (plugin?.[0] ?? "[other]") + status + "\n";
    }
    if (sourceCount.test(line) || sourceSummary.test(line) || /^INFO:?\s+\d+ files? indexed(?: \(done\) \| time=\d+ms)?$/.test(line)) return raw;
    return "";
  }
  let previous;
  return raw => {
    const line = normalized(raw);
    const saved = filterLine(raw, line, previous);
    previous = line;
    // 上传行也可能带有诊断，归档时同时保留截止事件和脱敏后的错误。
    return reportUploaded.test(line) ? "INFO Analysis report uploaded\n" + saved : saved;
  };
}

// 中间进度允许停留或前进。总数必须稳定，抵达终值后不再接受进度。
function advance(progress, [, current, total]) {
  if ((progress.total !== undefined && progress.total !== total) || progress.current === total
      || !Number.isSafeInteger(Number(total)) || Number(current) > Number(total)
      || Number(current) < Number(progress.current ?? 0)) return false;
  progress.total = total;
  progress.current = current;
  return true;
}

// 核验整轮传感器，不用汇总数量推断具体文件接受过密钥检查。
function textSensorComplete(lines, end) {
  let start = false, done = false;
  const progress = {};
  for (const [i, line] of lines.entries()) {
    if (line === invalidProgress) return false;
    if (textStart.test(line)) {
      if (start || i >= end) return false;
      start = true;
    } else if (textDone.test(line)) {
      if (!progress.total || progress.current !== progress.total || done || i >= end) return false;
      done = true;
    } else if (start && !done && /^INFO:?\s+Sensor /.test(line)) return false;
    else if (textProgress.test(line)) {
      if (!start || done) return false;
      const count = line.match(textCount);
      const summary = line.match(textSummary);
      const debug = line.match(textDebug);
      if (count && !progress.total) progress.total = count[1];
      else if (summary && progress.total) {
        if (!advance(progress, summary)) return false;
      } else if (!debug || progress.current !== progress.total || debug[1] !== progress.total) return false;
    }
  }
  return start ? done : null;
}

function jsonReceipts(lines, profiles, runId, test, end) {
  const receipts = new Map();
  const loaded = lines.filter(line => jsonProfile.test(line));
  if (!zeroRuleJson(profiles) || !runId || loaded.length !== 1 || lines.indexOf(loaded[0]) >= lines.findIndex(line => textStart.test(line)) ||
      loaded[0].replace(/^INFO:?\s+/, "") !== "Quality profile for json: Local json " + runId) return receipts;
  for (const [i, line] of lines.entries()) {
    const index = line.match(indexed);
    const read = line.match(metadata);
    const file = index?.[1] ?? read?.[1];
    if (!file) continue;
    // 重复、错序、错语言或错范围的证据不能被后面的正常日志覆盖。
    const previous = receipts.get(file);
    if (index && !receipts.has(file) && index[3] === "json" && Boolean(index[2]) === test.contains(file) && i < end)
      receipts.set(file, { file, indexLine: i + 1 });
    else if (read && previous && !previous.metadataLine && i < end) previous.metadataLine = i + 1;
    else receipts.set(file, null);
  }
  return receipts;
}

function fileProblem(line, names, hasLanguage) {
  if (/^INFO:?\s+EXECUTION FAILURE$/.test(line)) return { file: null, reason: "EXECUTION FAILURE" };
  if (/^(?:ERROR|WARN):?\s+.*\b(?:Java heap space|heap out of memory|OutOfMemoryError)\b/i.test(line))
    return { file: null, reason: "heap out of memory" };
  if (/^(?:ERROR|WARN):?\s+.*\bbridge(?: server)? (?:is )?unresponsive\b/i.test(line))
    return { file: null, reason: "bridge server unresponsive" };
  if (!diagnostic.test(line)) return;
  const warning = line.match(/^WARN:?\s+Syntax error in file: ([^/]+)$/);
  if (warning) {
    const candidates = names.filter(name => path.posix.basename(name) === warning[1]);
    return { file: candidates.length === 1 ? candidates[0] : null, reason: "syntax error" };
  }
  const { message, paths } = logPaths(line, names, hasLanguage);
  // A real failure takes precedence over any mention of skipping on the same line.
  const failure = message.match(/(?:^|\s)(?:(?:(?:failed|unable) to|could not|cannot) (?:analy[sz]e|parse)|failed to process(?: file|(?=\s+\0))|syntax error)\b/i)
    ?? message.match(/(?:^|\s)(?:ERROR(?=[:\s]|$)|parsing error|not (?:be )?(?:analy[sz]ed|parsed)|(?:\w+\.)*\w*Exception(?![\w/-]|\.\w))\b/i);
  if (/\bsensor\b.*\bfailed\b/i.test(message)) return { file: null, reason: "sensor failed" };
  const analysisFailed = message.match(/\banalysis(?: of .+?)? (?:has )?failed\b/i);
  if (cacheOperation.test(message)) return;
  if (/\bremoved from the analysis scope\b/i.test(message))
    return { file: paths.length === 1 ? paths[0] : null, reason: "removed from the analysis scope" };
  const skips = [...message.matchAll(/(?:^|\s)(?:(skipping (?:analysis of )?(?:file\b:?|(?=\0|['"]?(?:\/usr\/src\/|\.\/))))|skipped(?![\w/-]|\.\w)\b|skipping\b)/gi)];
  const skip = skips[0];
  if (!failure && !analysisFailed && !skip) return;
  // Select the last clause before resolving its path. An unknown subject
  // must not backtrack to a known skip or borrow a context path.
  const target = analysisFailed?.[0].match(/^.*\banalysis of (.*)$/i)?.[1]
    ?? (!failure && !analysisFailed && skips.length === 1 && skip[1]
      ? message.slice(skip.index + skip[0].length).trimStart() : undefined);
  const subject = (failure && message.slice(failure.index + failure[0].length)
    .match(/^(?: file)?\s+\0(\d+)\0/i))
    ?? target?.match(/^(?:file )?\0(\d+)\0/i);
  const unambiguous = target === undefined && paths.length === 1 && skips.length <= 1;
  const file = subject ? paths[subject[1]] : unambiguous ? paths[0] : null;
  const explicit = /^(?:(?:INFO|DEBUG|WARN(?:ING)?|TRACE):?\s+)?(?:(?:file:? )?\0\d+\0 (?:was )?skipped|skipping (?:analysis of )?(?:file:? )?\0\d+\0) (?:by|due to) (?:an? )?exclusions?(?: patterns?)?\.?\s*$/i;
  const reason = failure?.[0].trim() ?? (analysisFailed ? "analysis failed" : skip[0].trim());
  return { file, reason, exclusion: !failure && !analysisFailed && explicit.test(message) };
}

export function auditScan(files, properties, settings, components, log, profiles = [], runId, sam = {}) {
  const scope = scanScope(parseProperties(properties), settings);
  const { source, test, values, suffixes } = scope;
  const jsExclude = values("javascript.exclusions").map(pattern);
  const planExclusions = sonarJsExclusions(scope);
  const yamlPatterns = values("lang.patterns.yaml").map(pattern);
  const embedded = sonarJsExtensions([
    ...values("javascript.html.file.suffixes", ".html,.htm,.xhtml"),
    ...values("javascript.css.additional.file.suffixes", ".vue,.html,.htm,.xhtml"),
  ]);
  const languages = [
    ["js", "javascript", ".js,.jsx,.cjs,.mjs,.vue"],
    ["ts", "typescript", ".ts,.tsx,.mts,.cts"],
    ["css", "css", ".css,.scss,.less"],
    ["web", "html", ".html,.htm,.xhtml"],
    ["yaml", "yaml", ".yaml,.yml"],
    ["json", "json", ".json"],
  ].map(([id, key, defaults]) => [id, suffixes(key, defaults)]);
  const docker = values("docker.file.patterns", "Dockerfile,Dockerfile.*,*.dockerfile").map(pattern);
  const actual = new Map();
  for (const component of components) {
    if (!component.path || actual.has(component.path)) throw Error("本机文件组件缺失路径或分页重复");
    actual.set(component.path, component.language);
  }
  const names = inventory(files);
  const expected = [], excluded = [], notApplicable = [], missing = [], failed = [], componentJson = [], indexedJson = [];
  const lines = log.split(/\r?\n/).map(normalized);
  // 报告上传后不能再补交分析证据，上传本身也不能证明 Scanner 执行成功。
  const cutoff = lines.findIndex(line => reportUploaded.test(line) || success.test(line));
  const end = cutoff < 0 ? lines.length : cutoff;
  const succeeded = lines.some(line => success.test(line));
  if (!succeeded) failed.push({ file: null, reason: "缺少本轮 Scanner 成功日志" });
  const text = textSensorComplete(lines, end);
  if (text === false) failed.push({ file: null, reason: "文本与密钥传感器完成证据不完整或矛盾" });
  const json = succeeded && text ? jsonReceipts(lines, profiles, runId, test, end) : new Map();
  const inputs = new Set();
  let jsCountKnown = !sam.unknown;
  if (!jsCountKnown) inputs.add("js"); // 无法排除 SAM 输入时，不放行 SonarJS 跳过。
  let dependencyAnalysis = "unknown", excludedDirectories = 0, skippedHighlights = 0, jsFiles = 0, sensor;
  for (const [file] of files) {
    const ids = languages.filter(([, suffixes]) =>
      suffixes.some(s => file.toLowerCase().endsWith(s.toLowerCase()))).map(([id]) => id);
    if (matches(docker, path.basename(file)) || matches(docker, file)) ids.push("docker");
    const isSam = sam.files?.has(file);
    if (!ids.length && matches(yamlPatterns, file)) ids.push("yaml");
    if ((!source.contains(file) && !test.contains(file)) ||
        (ids.length && ids.every(id => ["js", "ts"].includes(id)) && matches(jsExclude, file))) {
      excluded.push(file);
      continue;
    }
    const language = actual.get(file);
    if (language) inputs.add(language);
    // SonarJS 按扩展名选取内嵌脚本和样式，这不为 Scanner 注册新的组件语言。
    const jsInput = (isSam || embedded(file) || jsLanguages.includes(language)) && !matches(planExclusions, file);
    if (jsInput) inputs.add("js");
    if (jsInput && (!language || !ids.length)) jsCountKnown = false;
    if (!ids.length) {
      notApplicable.push(file);
      if (/\.java$/i.test(file)) inputs.add("java");
      if (/\.tf(?:vars)?(?:\.json)?$/i.test(file)) inputs.add("terraform");
    } else {
      expected.push(file);
      for (const id of ids) inputs.add(id);
      // Community 的零规则 JSON 可能没有服务端叶组件。不能替代错配的组件或其他语言。
      const onlyJson = ids.length === 1 && ids[0] === "json";
      if (language && ids.includes(language)) {
        if (language === "json") componentJson.push(file);
        if (jsInput) jsFiles++;
      } else if (!actual.has(file) && onlyJson && json.get(file)?.metadataLine)
        indexedJson.push(json.get(file));
      else
        missing.push({ file, expected: ids, actual: language ?? null,
          reason: actual.has(file) ? (language ? "语言不匹配" : "未识别语言")
            : onlyJson ? "无文件组件或有效的零规则 JSON 回执" : "本次分析无文件组件" });
    }
  }
  const cssInput = name => ["css", "web", "php"].includes(actual.get(name)) || /\.(?:vue|php)$/i.test(name);
  const hasLanguage = name => Boolean(actual.get(name)) || matches(docker, name);
  // A file can still have a component even when its analyzer failed.
  let progress = {};
  function checkProgress(line) {
    if (progress.total && progress.total !== progress.current)
      failed.push({ file: null, line, reason: "传感器缺少完整的文件分析汇总" });
  }
  for (const [i, line] of lines.entries()) {
    if (scaSkipped.test(line) && scaStart.test(lines[i - 1])) {
      dependencyAnalysis = "skipped";
      continue;
    }
    const dirs = line.match(excludedDirs);
    if (dirs) {
      excludedDirectories += Number(dirs[1]);
      continue;
    }
    const count = line.match(sourceCount);
    const summary = line.match(sourceSummary);
    const boundary = /^INFO:?\s+Sensor /.test(line);
    const phaseEnd = scaStart.test(line) || i === end;
    if (count && progress.total && (jsStart.test(sensor) || progress.jsEnded)) {
      failed.push({ file: null, line: i + 1, reason: "SonarJS 文件分析计划重复" });
      continue;
    }
    // SonarJS 的进度由 Node 桥接进程输出，终值可能晚于 Java 传感器结束。
    // 仅在计划与组件数相符时跨过不产生文件进度的项目步骤，不能借用下一轮计划。
    const endsJs = jsDone.test(line) && jsStart.test(sensor) && progress.total
      && (progress.total === progress.current || (jsCountKnown && progress.total === String(jsFiles)));
    const nextSensor = boundary && !(progress.jsEnded && nonFileSensor.test(line));
    if (endsJs) {
      progress.jsEnded = true;
    } else if (nextSensor || count || phaseEnd) {
      checkProgress(i + 1);
      progress = { total: count?.[1] };
    }
    // 延迟汇总只延续计划，不延续传感器内的诊断豁免。
    if (phaseEnd) sensor = undefined;
    else if (boundary && i < end) sensor = sensorDone.test(line) || nonFileSensor.test(line) ? undefined : line;
    if (count || summary) {
      // 其他文件传感器仍可直接报告进度。SonarJS 和无所属传感器的汇总必须有计划。
      const unplanned = summary && !progress.total && (!sensor || jsStart.test(sensor));
      const latePartial = progress.jsEnded && summary && summary[1] !== summary[2];
      if (i >= end || unplanned || latePartial || (summary && !advance(progress, summary)))
        failed.push({ file: null, line: i + 1, reason: "文件分析进度矛盾" });
      continue;
    }
    // 该调试消息只涉及语法着色，不能放宽其他跳过或失败的判断。
    if (skippedHighlight.test(line) && jsStart.test(sensor)) {
      skippedHighlights++;
      continue;
    }
    // YAML 插件先查询解析规则，再逐文件报告是否有语法错误。
    if (lookup.test(line) && yamlStart.test(sensor)) continue;
    const syntaxError = line.match(yamlStatus);
    if (syntaxError) {
      if (syntaxError[2] === "true") {
        const file = yamlFile(syntaxError[1]);
        failed.push({ file: names.includes(file) ? file : null, line: i + 1, reason: "YAML syntax error" });
      }
      continue;
    }
    if (!keepScannerLine(line)) continue;
    const skip = line.match(sensorSkip);
    if (skip && !names.includes(skip[1])) {
      const [, sensor, why] = skip;
      const idle = why.startsWith("there") ? noInput.get(sensor)?.every(id => !inputs.has(id))
        : optionalSettings.get(sensor)?.every(key => !values(key).length);
      if (!idle) failed.push({ file: null, line: i + 1, reason: "传感器跳过，无法确认不适用" });
      continue;
    }
    if (cssIdle.test(line) && !expected.some(cssInput) && !notApplicable.some(cssInput)) continue;
    const problem = fileProblem(line, names, hasLanguage);
    if (problem && !(problem.exclusion && excluded.includes(problem.file)))
      failed.push({ file: problem.file, line: i + 1, reason: problem.reason });
  }
  if (cutoff < 0) checkProgress(lines.length);
  if (!expected.length) failed.push({ file: null, reason: "未识别到预期语言文件，需核对范围" });
  return { complete: !missing.length && !failed.length,
           expected, excluded, notApplicable, missing, failed, componentJson, indexedJson, excludedDirectories, skippedHighlights, dependencyAnalysis };
}
