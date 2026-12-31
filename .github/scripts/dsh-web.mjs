// Exercise the actual DSH Web CLI twice. No model account or browser session needed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const [, , root, version] = process.argv;
const host = resolve(root, 'node_modules/@deepseek-ai/dsh');
assert.equal(JSON.parse(readFileSync(join(host, 'package.json'), 'utf8')).version, version);
assert.ok(process.env.DSH_HOME && !process.env.DEEPSEEK_API_KEY, 'Use a fresh profile without credentials');
const log = resolve('web-startup.log');
const title = 'MakeIt smoke ' + version;
const requirement = 'Save a local draft without starting a session';

async function boot(test) {
  const fd = openSync(log, 'w', 0o600);
  const child = spawn(process.execPath, [join(host, 'lib/bin.js'),
    '--profile', 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'],
    {stdio: ['ignore', fd, fd], windowsHide: true});
  closeSync(fd);
  const exit = new Promise(resolve => child.once('close', resolve));
  // The startup log may contain a one-time login URL. Never print it or upload it.
  try {
    let login;
    for (let i = 0; i < 180 && child.exitCode === null; i++) {
      const text = readFileSync(log, 'utf8');
      login = text.match(/http:\/\/127\.0\.0\.1:\d+\/[^\s\x1b]*/)?.[0];
      if (login) break;
      await wait(500);
    }
    if (!login) {
      const errors = readFileSync(log, 'utf8').split('\n')
        .filter(s => /error|failed|missing|incompatible/i.test(s) && !/http|cookie|token|secret|auth/i.test(s));
      throw Error('DSH Web failed to start ' + errors.slice(-5).join(' ').slice(-800));
    }
    const origin = new URL(login).origin;
    const session = await fetch(login, {redirect: 'manual', signal: AbortSignal.timeout(10000)});
    const cookie = session.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
    const home = await fetch(origin, {headers: {cookie}, signal: AbortSignal.timeout(10000)});
    assert.equal(home.status, 200, 'Web home');
    assert.match(home.headers.get('content-type') || '', /text\/html/);
    async function api(body) {
      const res = await fetch(origin + '/makeit/api', {method: body ? 'POST' : 'GET',
        headers: {cookie, origin, 'content-type': 'application/json'},
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(30000)});
      console.log('MakeIt', body?.action || 'list', res.status);
      assert.equal(res.status, 200);
      const result = await res.json();
      assert.equal(result.ok, true);
      return result;
    }
    return await test(api);
  } finally {
    if (child.exitCode === null) child.kill();
    const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exit;
    clearTimeout(timeout);
  }
}

const id = await boot(async api => {
  assert.deepEqual((await api()).cards, [], 'Smoke profile must start empty');
  const {card} = await api({action:'create', title, requirement, clarified:true, start:false});
  assert.ok(card.id);
  assert.equal((await api({action:'detail', id:card.id})).card.title, title);
  await api({action:'update', id:card.id, title:title + ' edited', requirement});
  return card.id;
});
await boot(async api => {
  assert.equal((await api()).cards.find(c => c.id === id)?.title, title + ' edited');
  await api({action:'delete', id});
  assert.ok(!(await api()).cards.some(c => c.id === id));
  await api({action:'restoreDeleted', id});
  assert.ok((await api()).cards.some(c => c.id === id));
});
console.log('DSH Web passed: create, read, edit, restart, delete and restore');
