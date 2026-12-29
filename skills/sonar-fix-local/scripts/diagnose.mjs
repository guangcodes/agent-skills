import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { matchProject, projectTarget, worktreeArgs } from './worktree.mjs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { execFileSync } from 'node:child_process';
import { parseProperties } from './properties.mjs';

// 只解析配置，不执行 .env.local；Git 忽略检查失败时不读取其中的凭据。
export function loadCredentials(root, env = process.env, checkIgnored = () => execFileSync('git', ['check-ignore', '-q', '.env.local'], { cwd: root, stdio: 'ignore' })) {
  let local = {};
  if (existsSync(resolve(root, '.env.local'))) {
    try { checkIgnored(); } catch { throw Error('.env.local 必须被 Git 忽略'); }
    local = parseEnv(readFileSync(resolve(root, '.env.local'), 'utf8'));
  }
  const token = env.SONAR_TOKEN || local.SONAR_TOKEN;
  if (!token) throw Error('缺少 SONAR_TOKEN：跳过 API，请提供门禁及 文件:行号 + 规则号');
  if (!token.startsWith('squ_')) throw Error('需要具备项目 Browse 权限的 User Token（squ_）');
  const host = env.SONAR_HOST_URL || local.SONAR_HOST_URL || 'https://sonar.rydev.work';
  const url = new URL(host);
  if (url.origin !== 'https://sonar.rydev.work' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw Error('仅支持 https://sonar.rydev.work，拒绝向其他目标发送凭据');
  return { host: url.origin, token };
}

export function loadConfig(root, env, checkIgnored) {
  const credentials = loadCredentials(root, env, checkIgnored);
  const properties = readFileSync(resolve(root, 'sonar-project.properties'), 'utf8');
  const project = parseProperties(properties, { allowContinuations: true }).get('sonar.projectKey');
  if (!project) throw Error('缺少 sonar.projectKey');
  return { ...credentials, project };
}

export async function pages(get, endpoint, params, field) {
  const rows = [];
  const keys = new Set();
  let total;
  for (let page = 1; page <= (field === 'components' ? (total ?? 1) : 100); page++) {
    const data = await get(endpoint, { ...params, p: String(page), ps: '100' });
    if (!Array.isArray(data[field]) || !Number.isInteger(data.paging?.total) ||
        (total !== undefined && total !== data.paging.total))
      throw Error('分页响应缺少数据或总数正在变化，停止自动修复');
    total = data.paging.total;
    // 组件由 auditScan 按路径核对。Issue 和 Hotspot 用 key 判重，同规则可有多条。
    if (field !== 'components') {
      for (const row of data[field]) {
        const key = row?.key;
        if (typeof key !== 'string' || !key.trim()) throw Error('分页缺少有效的 ' + field + ' key，结果不完整');
        if (keys.has(key)) throw Error('分页返回重复的 ' + field + ' key，结果不完整');
        keys.add(key);
      }
    }
    rows.push(...data[field]);
    if (rows.length === total) return rows;
    if (!data[field].length || rows.length > total) throw Error('分页提前结束或总数不符，结果不完整');
  }
  throw Error('分页超过 100 页，结果不完整');
}

export async function collect(config, head, fetcher = fetch) {
  const get = async (path, params) => {
    const url = new URL(path, config.host);
    url.search = new URLSearchParams(params).toString();
    let response;
    try {
      response = await fetcher(url.href, { headers: { Authorization: `Bearer ${config.token}` }, redirect: 'error', signal: AbortSignal.timeout(20000) });
    } catch { throw Error('Sonar 只读请求失败或超时，未输出凭据或响应正文'); }
    if (!response.ok) throw Error(`Sonar HTTP ${response.status}：检查权限/服务状态；停止自动修复`);
    try { return await response.json(); } catch { throw Error('Sonar 响应不是有效 JSON'); }
  };
  const before = await get('/api/ce/component', { component: config.project });
  const analysisId = before.current?.analysisId;
  if (!analysisId || before.current.status !== 'SUCCESS' || before.queue?.length) throw Error('缺少成功分析或仍有待处理扫描，停止自动修复');
  const history = await get('/api/project_analyses/search', { project: config.project, ps: '100' });
  const analysis = history.analyses?.find(item => item.key === analysisId);
  const gate = await get('/api/qualitygates/project_status', { analysisId });
  if (!gate.projectStatus?.status) throw Error('缺少有效门禁状态，停止自动修复');
  const issues = await pages(get, '/api/issues/search', { componentKeys: config.project, resolved: 'false', inNewCodePeriod: 'true' }, 'issues');
  const hotspots = await pages(get, '/api/hotspots/search', { project: config.project, status: 'TO_REVIEW', inNewCodePeriod: 'true' }, 'hotspots');
  const after = await get('/api/ce/component', { component: config.project });
  return {
    project: config.project, analysisId, analysisRevision: analysis?.revision ?? null, localHead: head,
    safeToFix: analysis?.revision === head && after.current?.analysisId === analysisId && after.current?.status === 'SUCCESS' && !after.queue?.length,
    gate: gate.projectStatus,
    issues: issues.map(({ rule, component, line, message }) => ({ rule, component, line, message })),
    hotspots: hotspots.map(({ key, ruleKey, component, line, message, vulnerabilityProbability }) => ({ key, ruleKey, component, line, message, vulnerabilityProbability })),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const { values, positionals: [directory] } = worktreeArgs(process.argv.slice(2));
    const target = projectTarget(directory, values);
    if (!target.head) throw Error('目标 Git 工作区没有 HEAD');
    const result = await collect(loadConfig(target.projectRoot), target.head);
    matchProject(target, projectTarget(target.projectRoot));
    process.stdout.write(JSON.stringify({ ...target, ...result }, null, 2) + '\n');
    if (!result.safeToFix) process.exitCode = 2;
  } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
