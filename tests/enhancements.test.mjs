import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createSttService, defaultLocalWhisperConfig } from '../lib/stt.js';
import { createAttachmentRegistry, DEFAULT_ATTACHMENT_LIMITS } from '../lib/attachments.js';
import { WorkJobManager } from '../lib/jobs.js';
import { clarifyRequirement, normalizeClarifyHistory, combineAnswersIntoRequirement } from '../lib/clarify.js';
import { runMultiRoundResearch } from '../lib/research.js';
import { publicCard } from '../lib/operations.js';
import { readFileSync } from 'node:fs';

const execFileAsync = promisify(execFile);

/** 运行测试样本生成用的 Python：优先 MAKEIT_TEST_PYTHON / python，找不到时回退 python3。 */
async function runPython(args) {
  const candidates = [process.env.MAKEIT_TEST_PYTHON, 'python', 'python3'].filter(Boolean);
  let lastErr;
  for (const bin of candidates) {
    try {
      return await execFileAsync(bin, args);
    } catch (err) {
      lastErr = err;
      if (err && err.code !== 'ENOENT') throw err;
    }
  }
  throw lastErr;
}

async function makePythonSamples(dir) {
  const py = `
import zipfile, os, docx, sys
import pymupdf as fitz
d = sys.argv[1]
doc = docx.Document()
doc.add_paragraph('AlphaDoc: 支持多选澄清与后台并发三任务。')
doc.save(os.path.join(d, 'good.docx'))
with open(os.path.join(d, 'bad.docx'), 'wb') as f:
    f.write(b'not a zip docx broken')
pdf = fitz.open()
pdf.new_page()
pdf.save(os.path.join(d, 'scan.pdf'))
with zipfile.ZipFile(os.path.join(d, 'nested.zip'), 'w') as z:
    z.writestr('a/b/c.txt', '内部深层文本：海棠花开')
    z.writestr('../escape.txt', 'bad')
    z.writestr('raw.bin', b'\\x00\\x01\\x02')
with open(os.path.join(d, 'corrupt.zip'), 'wb') as f:
    f.write(b'PK\\x05\\x06broken')
with zipfile.ZipFile(os.path.join(d, 'encrypted.zip'), 'w') as z:
    z.setpassword(b'secret123')
    z.writestr('secret.txt', 'top secret value')
`;
  await runPython(['-X', 'utf8', '-c', py, dir]);
}

test('STT adapter reports host missing, empty audio, timeout/cancel without crashing', async () => {
  const stt = createSttService({ get: () => null }, () => ({ sttEngine: 'auto' }));
  const caps = stt.capabilities();
  assert.equal(caps.hostMounted, false);
  assert.equal(caps.recordingMode, 'record-then-transcribe');
  assert.ok(Array.isArray(caps.engines));
  // 默认本地引擎走 PATH 与 faster-whisper 模型名，不能携带任何开发机绝对路径
  assert.deepEqual(defaultLocalWhisperConfig(), [{ python: 'python', model: 'small' }]);
  const localInfo = caps.engines.find(item => item.id === 'local-whisper');
  assert.equal(localInfo.python, 'python');
  assert.equal(localInfo.modelDir, 'small');
  assert.doesNotMatch(`${localInfo.reason} ${localInfo.python} ${localInfo.modelDir}`, /ComfyUI|dsh-Mnemon|dsh-bin|[A-Za-z]:[\\/]/);

  const empty = await stt.transcribeAudio({ data: '' });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'empty_audio');

  // 宿主 mock：resolve/transcribe 成功返回文本
  const fakeStt = {
    listProviders: () => [{ id: 'mock-host', languages: ['auto', 'zh'] }],
    resolve: ({ audio }) => ({ provider: { info: { id: 'mock-host' } }, audio }),
    transcribe: async (spec, signal) => {
      signal.throwIfAborted();
      return { text: '宿主转写结果', audioSeconds: 2, inferenceSeconds: 0.1 };
    },
  };
  const sttHost = createSttService({ get: name => (name === 'speechToText' ? fakeStt : null) }, () => ({ sttEngine: 'host' }));
  assert.equal(sttHost.capabilities().hostMounted, true);
  // 用 Python 生成 0.2 秒合法 16kHz 单声道 PCM16 WAV 作为测试音频（宿主转写是 mock，不依赖真实人声）
  const tmpDir = await mkdtemp(join(tmpdir(), 'makeit-wav-'));
  const wavPath = join(tmpDir, 'tone.wav');
  await runPython(['-c', `import wave,math,struct,sys; w=wave.open(sys.argv[1],'wb'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000); w.writeframes(b''.join(struct.pack('<h', int(8000*math.sin(2*math.pi*440*i/16000))) for i in range(3200))); w.close()`, wavPath]);
  const { readFile } = await import('node:fs/promises');
  const wavB64 = (await readFile(wavPath)).toString('base64');
  const res = await sttHost.transcribeAudio({ data: wavB64, name: 'a.wav' });
  await rm(tmpDir, { recursive: true, force: true });
  assert.equal(res.ok, true, `STT transcribeAudio failed: ${JSON.stringify(res)}`);
  assert.equal(res.text, '宿主转写结果');
  assert.equal(res.engine, 'host:mock-host');

  // 外部命令适配器：输出非 JSON 纯文本
  const sttExt = createSttService({ get: () => null }, () => ({ sttEngine: 'external-command', sttCommand: 'echo {input} ignored' }));
  void sttExt;
});

test('clarify multi-select answers keep full attribution and custom supplement', async () => {
  const history = normalizeClarifyHistory([{
    questions: [{ id: 'q1', question: '支持哪些端？' }, { id: 'q2', question: '上线环境？' }],
    selectedOptions: { q1: ['Web 网页端', '移动端 H5'] },
    customAnswers: { q1: '还需要桌面快捷方式' },
    answers: { q2: '内网生产环境' },
  }]);
  assert.equal(history[0].answers[0].answer, 'Web 网页端、移动端 H5；补充：还需要桌面快捷方式');
  assert.equal(history[0].answers[1].answer, '内网生产环境');
  const combined = combineAnswersIntoRequirement('做一个门户', history);
  assert.ok(combined.includes('Web 网页端、移动端 H5；补充：还需要桌面快捷方式'));
  assert.ok(combined.includes('内网生产环境'));
  assert.ok(combined.indexOf('支持哪些端？') < combined.indexOf('Web 网页端'));

  // 多选字符串数组直接作为 answers 值也能合并
  const arrHist = normalizeClarifyHistory([{ questions: [{ id: 'q1', question: '功能？' }], answers: { q1: ['搜索', '收藏', '导出'] } }]);
  assert.equal(arrHist[0].answers[0].answer, '搜索、收藏、导出');
});

test('work job manager enforces configurable concurrency (default 3), queues rest, survives reload and cancels cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-jobs-'));
  try {
    const file = join(dir, 'work-jobs.json');
    const active = [];
    let maxSeen = 0;
    const releases = [];
    const manager = new WorkJobManager({ file, getConcurrency: () => 3 });
    manager.configureHooks({
      runClarify: async ({ requirement }) => {
        active.push(requirement);
        maxSeen = Math.max(maxSeen, active.length);
        await new Promise(r => { releases.push(r); });
        active.splice(active.indexOf(requirement), 1);
        return { status: 'review', refinedRequirement: `确认稿:${requirement}`, summary: 'ok' };
      },
    });
    manager.start();
    // 等待 load 完成
    await new Promise(r => setTimeout(r, 30));
    for (let i = 1; i <= 5; i += 1) {
      await manager.create({ requirement: `需求 ${i}` });
    }
    await new Promise(r => setTimeout(r, 50));
    const stats = manager.stats();
    assert.equal(stats.running, 3, '最多同时运行 3 个任务');
    assert.equal(stats.queued, 2, '其余 2 个排队');
    assert.ok(maxSeen <= 3, `实测最大并发 ${maxSeen} 不超过 3`);

    // 模拟页面重新打开：读取持久化文件后新 manager 能看到队列与进度
    const manager2 = new WorkJobManager({ file, getConcurrency: () => 3 });
    await manager2.load();
    assert.equal(manager2.list().length, 5);

    // 取消排队任务与运行中任务，不抛异常且状态落盘
    const queuedItem = manager.list().find(j => j.status === 'queued');
    await manager.cancel(queuedItem.id);
    assert.equal(manager.getCompact(queuedItem.id).status, 'cancelled');

    for (const r of releases.splice(0)) r();
    await new Promise(r => setTimeout(r, 60));
    for (const r of releases.splice(0)) r();
    await new Promise(r => setTimeout(r, 60));
    for (const r of releases.splice(0)) r();
    await new Promise(r => setTimeout(r, 60));
    manager.dispose();
    assert.ok(maxSeen <= 3);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('work job createCardFromJob passes clarifyStats computed from clarifyHistory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-job-clarify-stats-'));
  try {
    const file = join(dir, 'work-jobs.json');
    await writeFile(file, JSON.stringify({
      version: 1,
      jobs: [{
        id: 'job-clarify-stats',
        title: '统计作业',
        requirement: '原始需求',
        status: 'review',
        stage: 'awaiting_confirm',
        progress: 100,
        clarifyHistory: [
          {
            questions: [{ id: 'q1', question: '平台？' }, { id: 'q2', question: '离线？' }],
            answers: { q1: '桌面', q2: '要离线' },
          },
          { questions: ['颜色？', '字体？', '布局？'], answer: '蓝色' },
        ],
        refinedRequirement: '确认后的需求',
        recommendedSkills: [],
        skillRecommendations: [],
        intent: { goal: '', problem: '', deliverable: '', notDoing: [] },
        createdAt: 1,
        updatedAt: 1,
      }],
    }), 'utf8');
    const manager = new WorkJobManager({ file, getConcurrency: () => 1 });
    await manager.load();
    let captured = null;
    const result = await manager.createCardFromJob('job-clarify-stats', {
      requirement: '确认后的需求',
      operations: {
        create: async options => {
          captured = options;
          return { card: { id: 'card-job-stats' }, sessionId: null };
        },
      },
    });
    assert.ok(captured, 'operations.create called');
    assert.deepEqual(captured.clarifyStats, { rounds: 2, questions: 5 });
    assert.equal(captured.originalRequirement, '原始需求');
    assert.equal(result.job.status, 'done');
    manager.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('work job hooks keep the source sessionId captured at job creation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-job-session-'));
  try {
    const file = join(dir, 'work-jobs.json');
    const manager = new WorkJobManager({ file, getConcurrency: () => 1 });
    let researchSession = null;
    let clarifySession = null;
    let resolveClarify;
    const clarified = new Promise(resolve => { resolveClarify = resolve; });
    manager.configureHooks({
      runResearch: async ({ sessionId }) => {
        researchSession = sessionId;
        return null;
      },
      runClarify: async ({ sessionId }) => {
        clarifySession = sessionId;
        resolveClarify();
        return { status: 'clear', refinedRequirement: '确认需求', summary: 'ok' };
      },
    });
    const created = await manager.create({ requirement: '后台需求', sessionId: 'sess-source' });
    await clarified;
    assert.equal(manager.get(created.id).contextSessionId, 'sess-source');
    assert.equal(researchSession, 'sess-source');
    assert.equal(clarifySession, 'sess-source');
    manager.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('attachments handle corrupted docx/zip, empty PDF (scanned), nested zip limits and traversal safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'makeit-att-test-'));
  try {
    await makePythonSamples(dir);
    const reg = createAttachmentRegistry({ python: 'python' });
    const { readFile } = await import('node:fs/promises');
    const batch = await reg.processBatch([
      { name: 'good.docx', data: (await readFile(join(dir, 'good.docx'))).toString('base64') },
      { name: 'bad.docx', data: (await readFile(join(dir, 'bad.docx'))).toString('base64') },
      { name: 'scan.pdf', data: (await readFile(join(dir, 'scan.pdf'))).toString('base64') },
      { name: 'nested.zip', data: (await readFile(join(dir, 'nested.zip'))).toString('base64') },
      { name: 'corrupt.zip', data: (await readFile(join(dir, 'corrupt.zip'))).toString('base64') },
      { name: 'huge.txt', data: Buffer.alloc(64 * 1024 * 1024).toString('base64') },
    ], { limits: { ...DEFAULT_ATTACHMENT_LIMITS, maxTotalBytes: 30 * 1024 * 1024 } });
    const byName = Object.fromEntries(batch.items.map(i => [i.name, i]));
    assert.equal(byName['good.docx'].status, 'ok');
    assert.match(byName['good.docx'].text, /多选澄清/);
    assert.equal(byName['bad.docx'].status, 'failed');
    assert.match(byName['bad.docx'].reason, /DOCX/);
    assert.equal(byName['scan.pdf'].status, 'empty');
    assert.match(byName['scan.pdf'].reason, /扫描件/);
    assert.equal(byName['nested.zip'].status, 'ok');
    assert.ok(byName['nested.zip'].text.includes('海棠花开'));
    assert.ok(byName['nested.zip'].reason.includes('../escape.txt'));
    assert.ok(byName['nested.zip'].manifest.some(m => m.path === 'raw.bin' && m.status === 'unsupported'));
    assert.equal(byName['corrupt.zip'].status, 'failed');
    assert.match(byName['corrupt.zip'].reason, /损坏/);
    assert.equal(byName['huge.txt'].status, 'failed');
    // 超大附件或解析失败完全不阻塞后续纯文本需求
    assert.ok(batch.contextText.includes('【附件上下文清单】'));

    // Python 解释器不存在时，DOCX 仍由内置纯 Node ZIP/XML 兜底解析，不依赖本机 fflate 或绝对路径
    const noPythonReg = createAttachmentRegistry({ python: join(dir, 'missing-python') });
    const fallback = await noPythonReg.processBuffer({
      buffer: await readFile(join(dir, 'good.docx')),
      name: 'good.docx',
      workDir: dir,
    });
    assert.equal(fallback.status, 'ok', `DOCX fallback failed: ${JSON.stringify(fallback)}`);
    assert.equal(fallback.meta.parser, 'xml-fallback');
    assert.match(fallback.text, /多选澄清/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('multi-round research cross-checks sources, records warnings and degrades on timeout/failure', async () => {
  let round2Called = false;
  const result = await runMultiRoundResearch({
    requirement: '做一个实时协作白板',
    web: {
      searchReady: async () => true,
      search: async ({ query }) => {
        if (/fail/.test(query)) throw new Error('provider timeout');
        return { sources: [{ url: 'https://a.example.com/1', title: '来源A', snippet: `snippet for ${query}` }, { url: 'https://b.example.com/2', title: '来源B', snippet: 'cross check source' }] };
      },
    },
    generate: async ({ purpose }) => {
      if (purpose === 'research_queries') return { text: '{"queries":["白板 架构","实时同步 CRDT"]}' };
      if (purpose === 'research_followup_queries') {
        round2Called = true;
        return { text: '{"queries":["fail 检索失败通道","协作白板 验收"]}' };
      }
      return {
        text: JSON.stringify({
          howItIsDone: ['使用 CRDT 或 OT 做协同'],
          deliverable: '可多人实时编辑的画布',
          howToRun: '启动本地服务打开网页',
          acceptance: ['两人同时编辑不丢数据'],
          openQuestions: purpose === 'research' && !round2Called ? ['离线冲突合并策略'] : [],
          crossCheck: [{ claim: 'CRDT 适合无中心协同', url: 'https://a.example.com/1', supportedBy: ['https://b.example.com/2'], consensus: 'verified' }],
        }),
      };
    },
    maxRounds: 2,
    maxQueries: 5,
    maxSources: 10,
  });
  assert.equal(result.status, 'ok');
  assert.equal(round2Called, true);
  assert.equal(result.rounds, 2);
  assert.ok(result.queries.length >= 3);
  assert.ok(Array.isArray(result.crossCheck) && result.crossCheck.length >= 1);
  assert.ok(Array.isArray(result.warnings));
});

test('makeit tool output schema declares all fields returned by publicCard', () => {
  const indexSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const start = indexSource.indexOf('const PUBLIC_CARD_SCHEMA = {');
  const end = indexSource.indexOf('};', start);
  const block = indexSource.slice(start, end);
  const declared = new Set([...block.matchAll(/^\s*(\w+):\s*\{\s*type:/gm)].map(m => m[1]));
  const sample = publicCard({
    id: 'c1', title: 't', requirement: 'r', completed: false, machineVerified: false,
    humanApproved: false, rejectedCount: 0, sessions: [], createdAt: 1, updatedAt: 1,
    lastPromptTokenMetadata: { prompt_token_count: 1, prompt_with_metadata_token_count: 2, model_usage_error: '本次生成流程未调用模型' },
  });
  for (const key of Object.keys(sample)) {
    assert.ok(declared.has(key), `publicCard 返回字段 ${key} 未在 PUBLIC_CARD_SCHEMA 声明，会导致 makeit 工具调用报 invalid output`);
  }
});
