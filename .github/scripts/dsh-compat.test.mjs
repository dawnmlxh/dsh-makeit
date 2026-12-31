import assert from 'node:assert/strict';
import test from 'node:test';
import plugin from '../../package.json' with { type: 'json' };
import { candidate, plan, successes } from './dsh-compat.mjs';

const cli = '@deepseek-ai/dsh';
const tools = cli + '-tools';
const llm = cli + '-llm';
const web = cli + '-web-app';
const schema = '@deepseek-ai/schemastery';
const floor = '0.3.0-rc.3';
const supported = [3, 4, 5].map(i => '0.3.0-rc.' + i);
const next = ['0.4.0-rc.1', '0.4.0-rc.2'];
const alpha = '0.4.1-alpha.1';
const legacy = ['0.2.0-rc.1', '0.2.2-rc.5', '0.2.3-alpha.4'];
const standard = '>=0.3.0-rc.3 <0.4.0-0';

function manifest(range = standard) {
  return {
    engines: {dsh: range},
    peerDependencies: {[tools]: range, [llm]: range, [schema]: '^3.18.4'},
    devDependencies: {[tools]: floor, [llm]: floor},
  };
}

function registry(extra = []) {
  const all = [...legacy, '0.3.0-alpha.1', ...supported, ...next, alpha, ...extra].reverse();
  const registry = {};
  for (const name of [cli, tools, llm, web, cli + '-app-boot']) {
    registry[name] = {
      versions: Object.fromEntries(all.map(v => [v, {dependencies: {[schema]: '~3.19.0'}}])),
    };
  }
  registry[cli]['dist-tags'] = {latest: next[1], next: next[1], alpha};
  registry[schema] = {versions: {'3.19.0': {}, '3.19.1': {}, '3.18.6-alpha.2': {}}};
  return registry;
}

const versions = p => p.include.map(row => row.version);

test('manual accepts exact versions and complete lines including alpha, deduplicating overlapping inputs', () => {
  const p = plan(manifest(), registry(), {mode: 'manual', probe: '0.2.x, 0.3.x,0.4.0-rc.2,0.2.2-rc.5'});
  assert.deepEqual(versions(p), [...legacy, '0.3.0-alpha.1', ...supported, next[1]]);
  assert.deepEqual(p.include.filter(r => r.kind === 'in-range').map(r => r.version), supported);
  assert.equal(p.include[0].schema, '3.19.1');
  assert.deepEqual(p.blocking, []);
});

test('the shipped manifest covers both Desktop RCs without rewriting peer ranges', () => {
  const p = plan(plugin, registry(), {mode: 'release'});
  assert.deepEqual(p.blocking, []);
  for (const v of next) {
    assert.equal(p.include.find(row => row.version === v)?.kind, 'in-range', v);
  }
});

test('explicit probes cannot select unknown versions, ranges or arbitrary strings', () => {
  for (const probe of [', ,', '0.1.x', 'latest', '0.4.0-rc.99', '0.2.x,foo', '0.3.x > 0']) {
    assert.throws(() => plan(manifest(), registry(), {mode: 'manual', probe}), /Unknown DSH/);
  }
  assert.throws(() => candidate(manifest(), '0.2.x'), /exact/);
});

test('default manual follows latest and next only once; scan includes the RC between polls', () => {
  assert.deepEqual(versions(plan(manifest(), registry(), {mode: 'manual'})), [...supported, next[1]]);
  const p = plan(manifest(), registry(), {mode: 'scan', passed: new Set([...supported, next[1]])});
  assert.deepEqual(versions(p), [next[0]]);
  assert.deepEqual(p.skipped, [...supported, next[1]]);
  const done = plan(manifest(), registry(), {mode: 'scan', passed: new Set([...supported, ...next])});
  assert.deepEqual(done.include, []);
});

test('only the untracked alpha needs a separate daily job', () => {
  const npm = registry();
  assert.deepEqual(versions(plan(manifest(), npm, {mode: 'alpha'})), [alpha]);
  npm[cli]['dist-tags'].next = alpha;
  assert.deepEqual(versions(plan(manifest(), npm, {mode: 'alpha'})), []);
  assert.ok(versions(plan(manifest(), npm, {mode: 'scan'})).includes(alpha));
});

test('weekly and release always include the full declared set regardless of prior successes or tags', () => {
  const npm = registry();
  delete npm[cli]['dist-tags'];
  for (const mode of ['weekly', 'release']) {
    const p = plan(manifest(), npm, {mode, passed: new Set(supported), probe: '0.2.x'});
    assert.deepEqual(versions(p), supported);
    assert.ok(p.include.every(r => r.kind === 'in-range'));
  }
  assert.throws(() => plan(manifest(), npm, {mode: 'scan'}), /dist-tags.latest/);
});

test('pull request exercises small lines exhaustively and larger ones at endpoints and pins', () => {
  assert.deepEqual(versions(plan(manifest(), registry(), {mode: 'pr'})), supported);
  const npm = registry([6, 7, 8, 9, 10].map(i => '0.3.0-rc.' + i));
  const p = plan(manifest(standard + ' || ' + next[1]), npm, {mode: 'pr', pins: supported[1]});
  assert.deepEqual(versions(p), [floor, supported[1], '0.3.0-rc.10', next[1]]);
  assert.throws(() => plan(manifest(), npm, {mode: 'pr', pins: next[0]}), /Pin outside/);
});

test('incomplete candidate releases retry without hiding healthy supported jobs', () => {
  const npm = registry();
  delete npm[web].versions[next[1]];
  const p = plan(manifest(), npm, {mode: 'manual'});
  assert.deepEqual(p.pending, [{version: next[1], missing: [web]}]);
  assert.deepEqual(p.blocking, []);
  assert.deepEqual(versions(p), supported);
});

test('incomplete supported releases block publishing even if a prior result exists', () => {
  const npm = registry();
  delete npm[tools].versions[floor];
  const p = plan(manifest(), npm, {mode: 'release', passed: new Set(supported)});
  assert.match(p.blocking[0], /0\.3\.0-rc\.3 missing/);
  assert.deepEqual(versions(p), supported.slice(1));
});

test('unsupported schemastery prerelease remains testable but blocks official support', () => {
  const npm = registry();
  npm[tools].versions[next[1]].dependencies[schema] = '~3.18.6-alpha.1';
  const p = plan(manifest(), npm, {mode:'manual', probe:next[1]});
  assert.equal(p.include[0].schema, '3.18.6-alpha.2');
  assert.equal(p.include[0].schemaPeer, false);
  assert.deepEqual(p.blocking, []);
  const expanded = candidate(manifest(), next[1]);
  const official = plan(expanded, npm, {mode:'release'});
  assert.match(official.blocking[0], /schemastery .* outside/);
});

test('a pending schema package cannot suppress the other jobs', () => {
  const npm = registry();
  npm[tools].versions[next[1]].dependencies[schema] = '~99.0.0';
  const p = plan(manifest(), npm, {mode:'manual'});
  assert.deepEqual(versions(p), supported);
  assert.deepEqual(p.pending, [{version: next[1], missing: [schema + '@~99.0.0']}]);
  assert.deepEqual(p.blocking, []);
});

test('DSH prerelease matching cannot silently admit untested versions excluded by npm', () => {
  const p = plan(manifest('>=0.3.0-rc.3 <0.5.0-0'), registry(), {mode: 'release'});
  assert.deepEqual(p.declared, [...supported, ...next, alpha]);
  assert.deepEqual(p.blocking.map(msg => msg.split(' ')[0]), [...next, alpha]);
});

test('a candidate adds exactly one DSH version, keeps development pins and does not mutate the input', () => {
  const pkg = manifest();
  const testPkg = candidate(pkg, next[1]);
  assert.deepEqual(pkg, manifest());
  assert.deepEqual(testPkg, manifest(standard + ' || ' + next[1]));
  const p = plan(testPkg, registry(), {mode: 'release'});
  assert.deepEqual(versions(p), [...supported, next[1]]);
  assert.deepEqual(p.blocking, []);
});

test('planner rejects inconsistent version requirements or out-of-range dev pins', () => {
  const pkg = manifest();
  pkg.peerDependencies[tools] = '*';
  assert.throws(() => plan(pkg, registry(), {mode: 'release'}), /peer range/);
  pkg.peerDependencies[tools] = standard;
  pkg.devDependencies[llm] = next[0];
  assert.throws(() => plan(pkg, registry(), {mode: 'release'}), /development pin/);
});

test('scheduled evidence must match the revision, branch, repository, platform and exact version', () => {
  const run = {head_sha: 'abc', head_branch: 'main', head_repository_id: 1, repository_id: 1};
  const artifact = (v, overrides = {}) => ({name:'platform-' + v, workflow_run:{...run, ...overrides}});
  const rows = [artifact(floor), artifact(next[0], {head_sha:'old'}), artifact(next[1], {head_branch:'other'}),
    artifact(alpha, {head_repository_id: 2}), {...artifact(supported[2]), expired: true},
    {name:'other-' + supported[1], workflow_run:run}, artifact('not-a-version')];
  assert.deepEqual([...successes(rows, 'main', 'abc', 'platform-')], [floor]);
});

test('scan retries an incomplete RC after tags move and skips only completed work', () => {
  const npm = registry();
  delete npm[web].versions[next[0]];
  const first = plan(manifest(), npm, {mode: 'scan'});
  assert.deepEqual(first.pending, [{version: next[0], missing: [web]}]);
  const run = {head_sha: 'abc', head_branch: 'main', head_repository_id: 1, repository_id: 1};
  const evidence = versions(first).map(v => ({name:'ci-' + v, workflow_run:run}));
  const passed = successes(evidence, 'main', 'abc', 'ci-');
  const second = plan(manifest(), npm, {mode: 'scan', passed});
  assert.deepEqual(second.pending, first.pending);
  assert.deepEqual(second.include, []);
  npm[web].versions[next[0]] = {};
  const retry = plan(manifest(), npm, {mode: 'scan', passed});
  assert.deepEqual(versions(retry), [next[0]]);
  assert.deepEqual(retry.skipped, versions(first));
  assert.deepEqual(retry.pending, []);
  assert.deepEqual(versions(plan(manifest(), npm, {mode: 'manual', probe:next[1], passed})), [next[1]]);
});
