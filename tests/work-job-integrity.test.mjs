import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { WorkJobManager } from '../lib/jobs.js';
import { TaskCardStore } from '../lib/store.js';
import { TaskCardOperations } from '../lib/operations.js';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-job-integrity-'));
  const file = join(dir, 'work-jobs.json');
  const managers = [];
  const launches = [];
  const operations = new TaskCardOperations({
    store: new TaskCardStore({ file: join(dir, 'cards.json') }),
    startSession: async args => {
      launches.push(args);
      return { sessionId: 'test-session' };
    },
  });
  t.after(async () => {
    for (const manager of managers) manager.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  async function open() {
    const m = new WorkJobManager({ file });
    managers.push(m);
    await m.load();
    return m;
  }
  async function prepare(m, requirement, extra) {
    const { id } = await m.create({ requirement, ...extra });
    for (let i = 0; i < 300 && m.get(id).status !== 'review'; i++) await wait(10);
    assert.equal(m.get(id).status, 'review');
    await m.updateDraft(id);
    return id;
  }
  return { file, open, prepare, launches, operations };
}

test('concurrent queue instances merge jobs and reject stale edits', async t => {
  const { open, prepare } = await fixture(t);
  const a = await open(), b = await open();
  const [id] = await Promise.all([prepare(a, 'A'), prepare(b, 'B')]);
  const reader = await open();
  assert.deepEqual(reader.list().map(j => j.requirement).sort(), ['A', 'B']);
  await a.updateDraft(id, { title: 'saved' });
  await assert.rejects(reader.updateDraft(id, { title: 'stale' }), /已在其他窗口更新/);
  assert.equal((await open()).get(id).title, 'saved');
});

test('work job confirmation starts once across managers, concurrent calls and reloads', async t => {
  const { open, prepare, operations, launches } = await fixture(t);
  const a = await open();
  const id = await prepare(a, 'Check a file', {
    attachmentResult: { items: [{ name: 'file.txt', kind: 'text', status: 'ok' }], contextText: 'body-1234' },
    transcriptions: [{ text: 'not confirmed' }],
  });
  const b = await open();
  const confirm = manager => manager.createCardFromJob(id, { operations, overrides: { start: true } });
  const replies = await Promise.all([confirm(a), confirm(b), confirm(a)]);
  replies.push(await confirm(await open()));
  assert.equal(new Set(replies.map(r => r.card.id)).size, 1);
  assert.equal((await operations.list()).length, 1);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].prompt.split('body-1234').length, 2);
  assert.doesNotMatch(launches[0].prompt, /not confirmed/);
  await assert.rejects(a.retry(id), /已建卡/);
});

test('confirmation recovers an existing card after interruption before queue commit', async t => {
  const { open, prepare, operations, launches } = await fixture(t);
  const id = await prepare(await open(), 'recover');
  const { card } = await operations.create({ requirement: 'recover', workJobId: id });
  const result = await (await open()).createCardFromJob(id, { operations, overrides: { start: true } });
  assert.equal(result.card.id, card.id);
  assert.equal((await open()).get(id).cardId, card.id);
  assert.equal(launches.length, 0);
});

test('a broken queue is not replaced with a new snapshot', async t => {
  const { open, file } = await fixture(t);
  const m = await open();
  await writeFile(file, '{incomplete');
  await assert.rejects(m.create({ requirement: 'must not overwrite' }), SyntaxError);
  assert.equal(await readFile(file, 'utf8'), '{incomplete');
  assert.deepEqual(m.list(), []);
});
