import path from "node:path";
import { parseProperties } from "./properties.mjs";

// Sonar path patterns only use *, ** and ?. Match dotfiles too.
function pattern(value) {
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

export function auditScan(files, properties, settings, components, log) {
  const local = parseProperties(properties);
  function values(key, fallback = "") {
    const name = "sonar." + key;
    const online = settings.find(s => s.key === name);
    if (local.has(name) && !key.startsWith("global.")) return csv(local.get(name));
    return online?.values ?? csv(online?.value ?? fallback);
  }
  const matches = (patterns, file) => patterns.some(p => p.test(file));
  const tests = values("test.inclusions").map(pattern);
  function scope(roots, prefix, include, extra = []) {
    const dirs = roots.map(root => path.posix.normalize(root).replace(/\/$/, ""));
    if (dirs.some(d => d.startsWith("/") || d === ".." || d.startsWith("../")))
      throw Error("无法核验项目外或绝对扫描路径");
    const exclude = [...values("global." + prefix + "exclusions"),
                     ...values(prefix + "exclusions")].map(pattern).concat(extra);
    return file => dirs.some(d => d === "." || file === d || file.startsWith(d + "/"))
      && (!include.length || matches(include, file)) && !matches(exclude, file);
  }
  const source = scope(values("sources", "."), "", values("inclusions").map(pattern), tests);
  const test = scope(values("tests"), "test.", tests);
  const jsExclude = values("javascript.exclusions").map(pattern);
  const languages = [
    ["js", "javascript", ".js,.jsx,.cjs,.mjs,.vue"],
    ["ts", "typescript", ".ts,.tsx,.mts,.cts"],
    ["css", "css", ".css,.scss,.less"],
    ["web", "html", ".html,.htm,.xhtml"],
    ["yaml", "yaml", ".yaml,.yml"],
    ["json", "json", ".json"],
  ].map(([id, key, defaults]) => [id, values(key + ".file.suffixes", defaults)
    .map(s => s.startsWith(".") ? s : "." + s)]);
  const docker = values("docker.file.patterns", "Dockerfile,Dockerfile.*,*.dockerfile").map(pattern);
  const actual = new Map();
  for (const component of components) {
    if (!component.path || actual.has(component.path)) throw Error("本机文件组件缺失路径或分页重复");
    actual.set(component.path, component.language);
  }
  const names = files.map(([file]) => file).sort((a, b) => b.length - a.length);
  const expected = [], excluded = [], notApplicable = [], missing = [], failed = [];
  for (const [file] of files) {
    const ids = languages.filter(([, suffixes]) =>
      suffixes.some(s => file.toLowerCase().endsWith(s.toLowerCase()))).map(([id]) => id);
    if (matches(docker, path.basename(file)) || matches(docker, file)) ids.push("docker");
    if ((!source(file) && !test(file)) ||
        (ids.length && ids.every(id => ["js", "ts"].includes(id)) && matches(jsExclude, file))) {
      excluded.push(file);
    } else if (!ids.length) notApplicable.push(file);
    else {
      expected.push(file);
      const language = actual.get(file);
      if (!language || !ids.includes(language))
        missing.push({ file, expected: ids, actual: language ?? null,
          reason: !actual.has(file) ? "本次分析无文件组件" : language ? "语言不匹配" : "未识别语言" });
    }
  }
  if (!/\b(?:EXECUTION SUCCESS|ANALYSIS SUCCESSFUL)\b/i.test(log))
    failed.push({ file: null, reason: "缺少本轮 Scanner 成功日志" });
  const cssInput = name => ["css", "web", "php"].includes(actual.get(name)) || /\.(?:vue|php)$/i.test(name);
  const hasLanguage = name => Boolean(actual.get(name)) || matches(docker, name);
  // A file can still have a component even when its analyzer failed.
  for (const [i, line] of log.split(/\r?\n/).entries()) {
    if (!/fail|error|unable|cannot|not |skip|exception/i.test(line)) continue;
    const { message, paths } = logPaths(line, names, hasLanguage);
    // A real failure takes precedence over any mention of skipping on the same line.
    const failure = message.match(/(?:^|\s)(?:(?:(?:failed|unable) to|could not|cannot) (?:analy[sz]e|parse)|failed to process(?: file|(?=\s+\0)))\b/i)
      ?? message.match(/(?:^|\s)(?:ERROR(?=[:\s]|$)|parsing error|not (?:analy[sz]ed|parsed)|(?:\w+\.)*\w*Exception(?![\w/-]|\.\w))\b/i);
    const analysisFailed = message.match(/\banalysis(?: of .+?)? (?:has )?failed\b/i);
    const skips = [...message.matchAll(/(?:^|\s)(?:(skipping (?:analysis of )?(?:file\b:?|(?=\0|['"]?(?:\/usr\/src\/|\.\/))))|skipped(?![\w/-]|\.\w)\b)/gi)];
    const skip = skips[0];
    if (!failure && !analysisFailed && !skip) continue;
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
    const count = message.match(/\b(\d+) files? (?:(?:was|were) )?skipped\b/i);
    if (!failure && !analysisFailed && !count) {
      const record = message.replace(/^\s*(?:\d\d:\d\d:\d\d(?:[.,]\d+)?\s+)?/, "");
      // An idle CSS sensor is expected only if the inventory agrees.
      if (/^INFO:?\s+No CSS, PHP, HTML or VueJS files are found in the project\. CSS analysis is skipped\.?\s*$/i.test(record)
          && !expected.some(cssInput) && !notApplicable.some(cssInput)) continue;
      const explicit = /^(?:(?:INFO|DEBUG|WARN(?:ING)?|TRACE):?\s+)?(?:(?:file:? )?\0\d+\0 (?:was )?skipped|skipping (?:analysis of )?(?:file:? )?\0\d+\0) (?:by|due to) (?:an? )?exclusions?(?: patterns?)?\.?\s*$/i;
      if (excluded.includes(file) && explicit.test(record)) continue;
      if (!paths.length && /skipped/i.test(skip[0]) &&
          !/\b(?:WARN(?:ING)?|files?|exclusions?|analysis (?:(?:is|was) )?skipped)\b|['"/]|\.[a-z]/i.test(message)) continue;
    }
    const reason = failure?.[0].trim() ?? (analysisFailed ? "analysis failed" : skip[0].trim());
    failed.push({ file, line: i + 1, reason });
  }
  if (!expected.length) failed.push({ file: null, reason: "未识别到预期语言文件，需核对范围" });
  return { complete: !missing.length && !failed.length,
           expected, excluded, notApplicable, missing, failed };
}
