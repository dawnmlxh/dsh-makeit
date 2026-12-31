#!/usr/bin/env node
// Run from the repository root after npm ci. The planner never installs a host.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import semver from 'semver';

const cli = '@deepseek-ai/dsh';
const peers = [cli + '-tools', cli + '-llm'];
const schema = '@deepseek-ai/schemastery';
const packages = [cli, ...peers, cli + '-web-app', cli + '-app-boot'];
const registry = process.env.DSH_COMPAT_REGISTRY || 'https://registry.npmjs.org';
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const exact = v => typeof v === 'string' && !!semver.valid(v) && semver.valid(v) === v;
const list = value => (value || '').split(',').map(s => s.trim()).filter(Boolean);
const line = v => semver.major(v) + '.' + semver.minor(v);
const key = ['dsh', process.platform, process.arch, process.version, process.env.GITHUB_SHA].join('-') + '-';

async function metadata(name) {
  const response = await fetch(registry + '/' + name.replace('/', '%2F'), {
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw Error(name + ' registry HTTP ' + response.status);
  const data = await response.json();
  if (data.name !== name || !Object.keys(data.versions || {}).length) throw Error('Incomplete registry metadata for ' + name);
  return data;
}

export function plan(pkg, npm, { mode, probe, pins, passed = new Set() }) {
  if (!['pr', 'release', 'weekly', 'scan', 'alpha', 'manual'].includes(mode)) throw Error('Unknown mode: ' + mode);
  const range = pkg.engines?.dsh;
  if (!range?.trim() || !semver.validRange(range)) throw Error('Invalid engines.dsh');
  for (const name of peers) {
    if (pkg.peerDependencies?.[name] !== range) throw Error(name + ' peer range differs from engines.dsh');
  }
  const versions = Object.keys(npm[cli].versions).filter(exact).sort(semver.compare);
  // app-boot includes prereleases. npm peers use the default SemVer algorithm.
  const declared = versions.filter(v => semver.satisfies(v, range, {includePrerelease: true}));
  if (!declared.length) throw Error('No published DSH version in ' + range);
  for (const n of peers) {
    if (!declared.includes(pkg.devDependencies?.[n])) throw Error('Invalid development pin for ' + n);
  }
  const pinned = new Set(mode === 'pr' ? list(pins) : []);
  for (const v of pinned) if (!declared.includes(v)) throw Error('Pin outside support range: ' + v);
  const tags = npm[cli]['dist-tags'] || {};
  const requested = new Set();
  if (mode === 'manual') {
    if (probe?.trim() && !list(probe).length) throw Error('Unknown DSH probe version or line');
    for (const input of list(probe)) {
      const matches = /^\d+\.\d+\.x$/.test(input)
        ? versions.filter(v => line(v) + '.x' === input)
        : versions.filter(v => v === input);
      if (!matches.length) throw Error('Unknown DSH probe version or line: ' + input);
      for (const v of matches) requested.add(v);
    }
  }
  if (mode === 'scan' || (mode === 'manual' && !requested.size)) {
    if (!versions.includes(tags.latest)) throw Error('Missing or unresolved dist-tags.latest');
    if (tags.next && !versions.includes(tags.next)) throw Error('Unresolved dist-tags.next');
  }
  if (mode === 'alpha' && tags.alpha && !versions.includes(tags.alpha)) throw Error('Unresolved dist-tags.alpha');

  const include = [], pending = [], blocking = [], skipped = [];
  for (const v of versions) {
    const required = declared.includes(v);
    const channel = semver.prerelease(v)?.[0];
    const tracked = v === tags.latest || v === tags.next;
    const newRelease = semver.gte(v, declared[0]) && (channel === undefined || channel === 'rc');
    if (mode === 'manual' && requested.size) {
      if (!requested.has(v)) continue;
    } else if (mode === 'alpha') {
      if (v !== tags.alpha || required || tracked) continue;
    } else if (!required && !((mode === 'scan' && newRelease) ||
                (['scan','manual'].includes(mode) && tracked))) continue;

    const missing = packages.filter(n => !Object.hasOwn(npm[n].versions, v));
    if (missing.length) {
      pending.push({version: v, missing});
      if (required) blocking.push(v + ' missing ' + missing.join(', '));
      continue;
    }
    if (required && !peers.every(n => semver.satisfies(v, pkg.peerDependencies[n]))) {
      blocking.push(v + ' accepted by DSH but excluded by npm peer range');
      continue;
    }
    if (mode === 'pr') {
      const family = declared.filter(w => line(v) === line(w));
      if (family.length > 5 && ![family[0], family.at(-1)].includes(v) && !pinned.has(v)) continue;
    }
    if (mode === 'scan' && passed.has(v)) {
      skipped.push(v);
      continue;
    }
    const constraint = npm[peers[0]].versions[v].dependencies?.[schema];
    const resolved = constraint && semver.validRange(constraint)
      ? semver.maxSatisfying(Object.keys(npm[schema].versions), constraint) : null;
    if (!resolved) {
      pending.push({version: v, missing: [schema + '@' + (constraint || 'unknown')]});
      if (required) blocking.push(v + ' unresolved schemastery dependency');
      continue;
    }
    const schemaPeer = semver.satisfies(resolved, pkg.peerDependencies[schema]);
    if (required && !schemaPeer) blocking.push(v + ' schemastery ' + resolved + ' outside plugin peer range');
    include.push({version: v, kind: required ? 'in-range' : 'probe', schema: resolved, schemaPeer});
  }
  if (include.length > 256) throw Error('Matrix exceeds 256 jobs. Split by version line.');
  return {range, declared, include, pending, blocking, skipped};
}

// Only successful scheduled jobs at the exact same revision and Node/platform can
// save work. Missing or expired artifacts simply trigger a fresh test.
export function successes(artifacts, branch, sha, prefix) {
  return new Set(artifacts.filter(a => !a.expired && a.workflow_run?.head_sha === sha &&
    a.workflow_run.head_branch === branch && a.workflow_run.repository_id &&
    a.workflow_run.head_repository_id === a.workflow_run.repository_id &&
    a.name.startsWith(prefix)).map(a => a.name.slice(prefix.length)).filter(exact));
}

async function history() {
  const env = process.env;
  if (!env.GH_TOKEN) return new Set();
  try {
    const url = env.GITHUB_API_URL + '/repos/' + env.GITHUB_REPOSITORY + '/actions/artifacts?per_page=100';
    const res = await fetch(url, {headers: {authorization: 'Bearer ' + env.GH_TOKEN}, signal: AbortSignal.timeout(15000)});
    if (!res.ok) throw Error('HTTP ' + res.status);
    return successes((await res.json()).artifacts, env.GITHUB_REF_NAME, env.GITHUB_SHA, key);
  } catch (e) {
    console.warn('::warning::No prior results. Retesting. ' + e.message);
    return new Set();
  }
}

function output(name, value) {
  const row = name + '=' + value;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, row + '\n');
  else console.log(row);
}

async function resolve(pkg, mode) {
  const data = await Promise.all([...packages, schema].map(metadata));
  const npm = Object.fromEntries(data.map(p => [p.name, p]));
  const result = plan(pkg, npm, {mode, probe: process.env.DSH_PROBE_VERSION,
    pins: process.env.DSH_COMPAT_PINS, passed: mode === 'scan' ? await history() : new Set()});
  const {range, include, pending, blocking, skipped, declared} = result;
  const report = [
    '### DSH · ' + mode + ' · MakeIt ' + pkg.version, '',
    'Declared `' + range + '` · ' + declared.join(', '), '',
    '| DSH | Check |', '| --- | --- |',
    ...include.map(row => '| ' + row.version + ' | ' + row.kind +
      (row.schemaPeer ? '' : ' · schemastery ' + row.schema + ' outside plugin peer range') + ' |'),
    ...skipped.map(v => '| ' + v + ' | passed on same revision |'),
    ...pending.map(p => '| ' + p.version + ' | pending ' + p.missing.join(', ') + ' |'),
    ...blocking.map(reason => '| blocked | ' + reason + ' |'), '',
    'Probes use a temporary manifest. A passing probe does not change the supported range.', '',
  ].join('\n');
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  else console.error(report);
  for (const p of pending) console.warn('::warning::Waiting for ' + p.version + ' ' + p.missing.join(', '));
  for (const row of include) if (row.kind === 'probe' && !row.schemaPeer) {
    console.warn('::warning::DSH ' + row.version + ' requires schemastery ' + row.schema + ' outside the plugin peer range');
  }
  for (const reason of blocking) console.error('::error::' + reason);
  output('matrix', JSON.stringify({include}));
  output('has_work', include.length > 0);
  output('blocked', blocking.length > 0);
  output('key', key);
}

export function candidate(pkg, version) {
  if (!exact(version)) throw Error('Expected an exact version');
  const copy = structuredClone(pkg);
  const range = copy.engines.dsh + ' || ' + version;
  copy.engines.dsh = range;
  for (const n of peers) copy.peerDependencies[n] = range;
  return copy;
}

function installed(version, constraint) {
  const get = name => json('node_modules/' + name + '/package.json').version;
  const actual = Object.fromEntries([...peers, schema].map(n => [n, get(n)]));
  console.log(actual);
  if (!exact(version) || peers.some(n => actual[n] !== version) ||
      !semver.satisfies(actual[schema], constraint)) throw Error('Installed DSH package versions differ from matrix');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, arg, constraint] = process.argv.slice(2);
  const pkg = json('package.json');
  if (command === 'resolve') await resolve(pkg, arg || 'manual');
  else if (command === 'candidate') writeFileSync('package.json', JSON.stringify(candidate(pkg, arg), null, 2) + '\n');
  else if (command === 'installed') installed(arg, constraint);
  else throw Error('Use resolve [mode], candidate <version> or installed <version> <schema range>');
}
