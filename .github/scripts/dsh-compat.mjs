#!/usr/bin/env node
/**
 * DSH 宿主兼容性探测辅助脚本（只用于 CI/本地兼容性检查，不随 npm 包发布）。
 *
 * 用法：
 *   node .github/scripts/dsh-compat.mjs resolve
 *   node .github/scripts/dsh-compat.mjs install <dsh-version> [--legacy-peer-deps]
 *   node .github/scripts/dsh-compat.mjs installed
 *
 * resolve 读取 package.json 的 engines.dsh，用 npm 的 semver 解析出该范围内所有
 * 同时存在于 @deepseek-ai/dsh、@deepseek-ai/dsh-tools、@deepseek-ai/dsh-llm 的版本，
 * 再追加一个 npm latest 的探测版本（可用 DSH_PROBE_VERSION 覆盖）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REGISTRY = process.env.DSH_COMPAT_REGISTRY || 'https://registry.npmjs.org';
// 通过 node 直接执行 npm-cli.js，避免 Windows 下 npm.cmd 经 cmd.exe 转义破坏含 <> 空格的 semver 范围参数。
const NODE_DIR = dirname(process.execPath);
const NPM_CLI = [
  join(NODE_DIR, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  join(NODE_DIR, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
].find(existsSync);
const HOST_CLI = '@deepseek-ai/dsh';
const HOST_TOOLS = '@deepseek-ai/dsh-tools';
const HOST_LLM = '@deepseek-ai/dsh-llm';
const SCHEMASTERY = '@deepseek-ai/schemastery';

function log(message) {
  process.stderr.write(`${message}\n`);
}

function npmExec(args, { inherit = false } = {}) {
  const options = {
    cwd: ROOT,
    env: { ...process.env, npm_config_registry: REGISTRY, NODE_NO_WARNINGS: '1' },
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    windowsHide: true,
  };
  if (!NPM_CLI) throw new Error('找不到 npm-cli.js；请确认当前 Node 安装包含 npm');
  const out = execFileSync(process.execPath, [NPM_CLI, ...args], options);
  return inherit ? '' : String(out || '').trim();
}

function npmJson(args) {
  const text = npmExec(args);
  return text ? JSON.parse(text) : null;
}

function toArray(value) {
  if (Array.isArray(value)) return value;
  return value === null || value === undefined ? [] : [value];
}

function pickVersion(value) {
  const list = toArray(value).filter(item => typeof item === 'string' && item.trim());
  return list.length > 0 ? list[list.length - 1].trim() : '';
}

function readPackageJson() {
  return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
}

function resolveVersions() {
  const pkg = readPackageJson();
  const range = typeof pkg.engines?.dsh === 'string' ? pkg.engines.dsh.trim() : '';
  if (!range) throw new Error('package.json 缺少 engines.dsh');

  for (const name of [HOST_TOOLS, HOST_LLM]) {
    const peerRange = typeof pkg.peerDependencies?.[name] === 'string' ? pkg.peerDependencies[name].trim() : '';
    if (peerRange !== range) {
      throw new Error(`peerDependencies.${name}=${JSON.stringify(peerRange)} 与 engines.dsh=${JSON.stringify(range)} 不一致；请同时更新`);
    }
  }

  const [dshVersions, toolsVersions, llmVersions] = [HOST_CLI, HOST_TOOLS, HOST_LLM].map(name =>
    new Set(toArray(npmJson(['view', name, 'versions', '--json', '--registry', REGISTRY]))));
  const matching = toArray(npmJson(['view', `${HOST_TOOLS}@${range}`, 'version', '--json', '--registry', REGISTRY]))
    .map(v => String(v).trim())
    .filter(v => dshVersions.has(v) && toolsVersions.has(v) && llmVersions.has(v));
  const inRange = [...new Set(matching)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (inRange.length === 0) {
    throw new Error(`engines.dsh 范围 ${range} 没有匹配到任何已发布的 DSH 宿主版本（需同时存在于 ${HOST_CLI} / ${HOST_TOOLS} / ${HOST_LLM}）`);
  }

  const devTools = String(pkg.devDependencies?.[HOST_TOOLS] || '').trim();
  const devLlm = String(pkg.devDependencies?.[HOST_LLM] || '').trim();
  if (devTools && !inRange.includes(devTools)) {
    throw new Error(`devDependencies.${HOST_TOOLS}=${devTools} 不在 engines.dsh 匹配版本内：${inRange.join(', ')}`);
  }
  if (devLlm && !inRange.includes(devLlm)) {
    throw new Error(`devDependencies.${HOST_LLM}=${devLlm} 不在 engines.dsh 匹配版本内：${inRange.join(', ')}`);
  }

  let probe = typeof process.env.DSH_PROBE_VERSION === 'string' ? process.env.DSH_PROBE_VERSION.trim() : '';
  if (!probe) {
    try {
      const tags = npmJson(['view', HOST_CLI, 'dist-tags', '--json', '--registry', REGISTRY]);
      probe = typeof tags?.latest === 'string' ? tags.latest.trim() : '';
    } catch (error) {
      log(`读取 ${HOST_CLI} dist-tags.latest 失败，跳过新版本探测：${error.message}`);
    }
  }
  if (probe && inRange.includes(probe)) probe = '';
  if (probe) {
    for (const [name, set] of [[HOST_CLI, dshVersions], [HOST_TOOLS, toolsVersions], [HOST_LLM, llmVersions]]) {
      if (!set.has(probe)) throw new Error(`探测版本 ${probe} 不存在于 ${name} 的已发布版本中`);
    }
  }

  const include = inRange.map(version => ({ version, kind: 'in-range' }));
  if (probe) include.push({ version: probe, kind: 'probe' });
  log(`engines.dsh=${range} → 已验证范围内 ${inRange.join(', ')}${probe ? `；探测 latest ${probe}` : ''}`);
  process.stdout.write(`matrix=${JSON.stringify({ include })}\n`);
  process.stdout.write(`in_range=${inRange.join(',')}\n`);
  process.stdout.write(`probe=${probe}\n`);
}

function installHost(version, { peerMode = '' } = {}) {
  const target = String(version || '').trim();
  if (!target) throw new Error('缺少要安装的 DSH 版本号');
  const toolsDeps = npmJson(['view', `${HOST_TOOLS}@${target}`, 'dependencies', '--json', '--registry', REGISTRY]) || {};
  const schemasteryRange = typeof toolsDeps[SCHEMASTERY] === 'string' ? toolsDeps[SCHEMASTERY] : '';
  const packages = [`${HOST_TOOLS}@${target}`, `${HOST_LLM}@${target}`];
  if (schemasteryRange) {
    const resolved = pickVersion(npmJson(['view', `${SCHEMASTERY}@${schemasteryRange}`, 'version', '--json', '--registry', REGISTRY]));
    if (!resolved) throw new Error(`无法解析 ${SCHEMASTERY} 版本（范围 ${schemasteryRange}）`);
    packages.push(`${SCHEMASTERY}@${resolved}`);
  }
  const args = ['install', '--no-save', '--no-package-lock', '--no-audit', '--no-fund', '--registry', REGISTRY];
  if (peerMode === 'force') args.push('--force');
  else if (peerMode === 'legacy-peer-deps') args.push('--legacy-peer-deps');
  args.push(...packages);
  log(`安装宿主包：${packages.join(' ')}${peerMode ? `（--${peerMode}）` : ''}`);
  npmExec(args, { inherit: true });
  installed();
}

function installed() {
  const versions = {};
  for (const name of [HOST_TOOLS, HOST_LLM, SCHEMASTERY]) {
    try {
      const pkg = JSON.parse(readFileSync(join(ROOT, 'node_modules', ...name.split('/'), 'package.json'), 'utf8'));
      versions[name] = pkg.version;
    } catch {
      versions[name] = 'missing';
    }
  }
  process.stdout.write(`${JSON.stringify(versions)}\n`);
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'resolve') {
    resolveVersions();
  } else if (command === 'install') {
    const version = rest.find(arg => !arg.startsWith('--')) || '';
    const peerMode = rest.includes('--force') ? 'force' : (rest.includes('--legacy-peer-deps') ? 'legacy-peer-deps' : '');
    installHost(version, { peerMode });
  } else if (command === 'installed') {
    installed();
  } else {
    throw new Error('用法：dsh-compat.mjs resolve | install <version> [--legacy-peer-deps] | installed');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
