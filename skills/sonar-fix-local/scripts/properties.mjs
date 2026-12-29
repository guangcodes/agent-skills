import path from "node:path";

const whitespace = /[ \t\f]/;

// Scanner 的多值配置按 RFC 4180 解析，不能把单个值中的逗号当作分隔符。
export function serializeCsvValues(values) {
  return values.map((value) => {
    if (typeof value !== "string") throw Error("Sonar 多值配置必须为字符串数组");
    return /[",\r\n]|^\s|\s$/.test(value)
      ? '"' + value.replaceAll('"', '""') + '"'
      : value;
  }).join(",");
}

function unescape(value) {
  let result = "";
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== "\\") {
      result += value[i];
      continue;
    }
    const escaped = value[++i];
    if (escaped === "u") {
      const hex = value.slice(i + 1, i + 5);
      if (!/^[\da-fA-F]{4}$/.test(hex))
        throw Error("无效 Sonar properties Unicode 转义");
      result += String.fromCharCode(Number.parseInt(hex, 16));
      i += 4;
    } else {
      result += { t: "\t", r: "\r", n: "\n", f: "\f" }[escaped] ?? escaped ?? "";
    }
  }
  return result;
}

// 与 Scanner 的 java.util.Properties.load + String.trim 语义保持一致；
// 续行仍按当前流程的限制明确拒绝，不静默改变分析范围。
export function parseProperties(text, { allowContinuations = false } = {}) {
  const properties = new Map();
  const lines = text.split(/\r\n|\n|\r/);
  for (let row = 0; row < lines.length; row++) {
    let line = lines[row].replace(/^[ \t\f]+/, "");
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    while ((line.match(/\\+$/)?.[0].length ?? 0) % 2) {
      if (!allowContinuations)
        throw Error("暂不支持续行 Sonar properties；不能静默改变扫描范围");
      line = line.slice(0, -1);
      if (++row >= lines.length) break;
      line += lines[row].replace(/^[ \t\f]+/, "");
    }
    let end = 0;
    while (end < line.length) {
      if (line[end] === "\\") end += 2;
      else if (whitespace.test(line[end]) || line[end] === "=" || line[end] === ":")
        break;
      else end++;
    }
    let start = end;
    while (start < line.length && whitespace.test(line[start])) start++;
    if (line[start] === "=" || line[start] === ":") start++;
    while (start < line.length && whitespace.test(line[start])) start++;
    properties.set(
      unescape(line.slice(0, end)),
      unescape(line.slice(start)).replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, ""),
    );
  }
  return properties;
}

// Sonar path patterns only use *, ** and ?. Match dotfiles too.
export function pattern(value) {
  const source = value.replace(/^\.\//, "").replace(/[.+^$(){}|[\]\\]/g, "\\$&")
    .replace(/\*\*\/|\*\*|\*|\?/g, token =>
      ({ "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" })[token]);
  return new RegExp("^" + source + "$");
}

function csv(text) {
  const fields = [];
  let field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') {
      if (quoted && text[i + 1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && text[i] === ",") {
      fields.push(field.trim());
      field = "";
    } else field += text[i];
  }
  if (quoted) throw Error("Sonar 范围配置引号未闭合");
  return [...fields, field.trim()].filter(Boolean);
}

export const matches = (patterns, file) => patterns.some(p => p.test(file));
const within = (root, file) => root === "." || file === root || file.startsWith(root + "/");
const safeRoot = root => !root.startsWith("/") && !/[\\*?\r\n]/.test(root) && root.trim() === root;

// Scanner 参数与事后核验必须使用同一份原始范围，不能用展开后的目录反推预期文件。
export function scanScope(local, settings) {
  const configured = key => local.has("sonar." + key) || settings.some(s => s.key === "sonar." + key);
  function values(key, fallback = "") {
    const name = "sonar." + key;
    const online = settings.find(s => s.key === name);
    if (local.has(name) && !key.startsWith("global.")) return csv(local.get(name));
    return online?.values ?? csv(online?.value ?? fallback);
  }
  const testIncludes = values("test.inclusions").map(pattern);
  function scope(roots, prefix, include, extra = []) {
    const dirs = roots.map(root => path.posix.normalize(root).replace(/(.+)\/$/, "$1"));
    if (dirs.some(d => !safeRoot(d) || d === ".." || d.startsWith("../")))
      throw Error("无法核验扫描路径");
    const exclude = [...values("global." + prefix + "exclusions"),
                     ...values(prefix + "exclusions")].map(pattern).concat(extra);
    const contains = file => dirs.some(d => within(d, file))
      && (!include.length || matches(include, file)) && !matches(exclude, file);
    return { roots: dirs, contains };
  }
  const test = scope(values("tests"), "test.", testIncludes);
  // Scanner 只在源码、测试入口均未配置时默认从根目录扫描源码。
  const source = scope(values("sources", test.roots.length ? "" : "."), "", values("inclusions").map(pattern), testIncludes);
  const suffixes = (key, defaults) => values(key + ".file.suffixes", defaults)
    .map(s => s.startsWith(".") ? s : "." + s);
  return { source, test, values, suffixes, configured };
}

// Scanner 在遍历目录时记录隐藏标记，源码与测试共享标记。两侧都需要
// 避开通往隐藏 YAML 的目录入口，保留其他子树和原有的包含/排除规则。
function expandHiddenYaml({ source, test, suffixes, values }, files, result) {
  const yaml = suffixes("yaml", ".yaml,.yml");
  const split = new Set();
  for (const [file] of files) {
    if (!/(?:^|\/)\./.test(file) || !yaml.some(s => file.toLowerCase().endsWith(s.toLowerCase()))
        || !(source.contains(file) || test.contains(file))) continue;
    for (let dir = path.posix.dirname(file); !split.has(dir); dir = path.posix.dirname(dir))
      split.add(dir);
  }
  if (!split.size) return;
  for (const [key, { roots, contains }] of [["sonar.sources", source], ["sonar.tests", test]]) {
    if (!roots.some(root => split.has(root))) continue;
    if (values("scanner.excludeHiddenFiles").some(v => v.toLowerCase() === "true"))
      throw Error("显式排除隐藏文件，无法安全展开 YAML 扫描范围");
    // 即使本侧过滤后零命中，也不能留下会重新标记隐藏文件的目录。
    // 此时等价拆分物理入口，仍由 Scanner 按原配置过滤。
    const hasInputs = files.some(([file]) => contains(file));
    const paths = new Set();
    for (const root of roots) {
      // 清单外入口可能是有效挂载或空目录。原样传递，由 Scanner 校验是否存在。
      if (roots.some(other => other !== root && within(other, root))
          && files.some(([file]) => within(root, file))) continue;
      if (!split.has(root)) {
        paths.add(root);
        continue;
      }
      for (const [file] of files) {
        if (!within(root, file) || (hasInputs && !contains(file))) continue;
        if (source.contains(file) && test.contains(file)) throw Error("源码与测试范围重叠，可能重复索引：" + file);
        let entry = file;
        while (!split.has(path.posix.dirname(entry))) entry = path.posix.dirname(entry);
        if (!safeRoot(entry)) throw Error("无法安全展开隐藏 YAML 的扫描路径");
        paths.add(entry);
      }
    }
    const expanded = serializeCsvValues([...paths]);
    // 避免在宿主或容器中触发 E2BIG，绝不截断文件清单。
    if (Buffer.byteLength(`-D${key}=${expanded}`) >= 128 * 1024)
      throw Error(`${key} 展开后的 Scanner 参数过长，无法安全传入完整范围`);
    if (expanded) result[key] = expanded;
  }
}

export function zeroRuleJson(profiles = []) {
  const json = profiles.filter(p => p.language === "json");
  return json.length === 1 && json[0].rules === 0 && json[0].match === true;
}

// 此隐藏参数仅由 Scanner 消费，不能通过服务端项目设置 API 写入。
export const SCANNER_ONLY_SETTINGS = new Set(["sonar.filesize.limit"]);
export function scannerSettings(settings, properties = new Map(), files = [], profiles = []) {
  const result = {};
  if (files.length) {
    const scope = scanScope(properties, settings);
    const { source, test, suffixes } = scope;
    const json = suffixes("json", ".json");
    if (zeroRuleJson(profiles) && files.some(([file]) => (source.contains(file) || test.contains(file))
        && json.some(s => file.toLowerCase().endsWith(s.toLowerCase()))))
      result["sonar.log.level"] = "DEBUG";
    expandHiddenYaml(scope, files, result);
  }
  for (const key of SCANNER_ONLY_SETTINGS) {
    const setting = settings.find((item) => item.key === key);
    const value = properties.has(key) ? properties.get(key) : setting?.value;
    if (value === undefined) {
      if (setting) throw Error(`扫描参数形态不支持：${key}`);
      continue;
    }
    if (typeof value !== "string" || !/^-?\d+$/.test(value))
      throw Error(`扫描参数必须为整数字符串：${key}`);
    result[key] = value;
  }
  return result;
}
