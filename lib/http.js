/**
 * 任务卡片面板的本地 HTTP API：同源校验、JSON 内容类型校验、有限请求体与动作分发。
 */
import { listCard } from './operations.js';

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** 浏览器请求必须来自当前页面同源；没有 Origin/Referer 的本地请求（如 curl）放行。 */
function requestFromSameOrigin(req) {
  try {
    const origin = req.headers?.origin || req.headers?.referer;
    if (!origin) return true;
    if (origin === 'null') return false;
    const host = req.headers?.host;
    if (!host) return false;
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = error => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', chunk => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) {
        const error = new Error('body-too-large');
        error.code = 'BODY_TOO_LARGE';
        fail(error);
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const error = new Error('invalid-json');
        error.code = 'INVALID_JSON';
        reject(error);
      }
    });
    req.on('error', fail);
  });
}

async function invokeEvolutionHandler(handler, args = {}) {
  if (typeof handler !== 'function') return { ok: false, error: '本地自进化不可用' };
  try {
    const result = await handler(args);
    return result && typeof result === 'object' ? result : { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function createTaskCardsHandler(operations, {
  warn, clarifier, perceptor, settings, launchOptions, researchResolver, acceptanceDeriver,
  predictor, promptPreviewTokens, skillCatalog, skillRanker, skillDetail, reframe, splitPlan, splitAccept, stt, environmentCheck,
  attachments, workJobs, evolution, evolutionState, evolutionGenerateProposals, evolutionAcceptProposal,
  evolutionDismissProposal, evolutionUpdateRule, evolutionDeleteRule,
} = {}) {
  return async function taskCardsHandler(req, res) {
    try {
      if (!requestFromSameOrigin(req)) {
        sendJson(res, 403, { ok: false, error: '已拒绝跨源请求' });
        return;
      }
      if (req.method === 'GET') {
        const requestUrl = new URL(req.url || '/', 'http://localhost');
        const includeDeleted = requestUrl.searchParams.get('includeDeleted') === '1';
        const cards = await operations.list({ includeDeleted });
        const decorated = perceptor && typeof perceptor.decorateCards === 'function'
          ? perceptor.decorateCards(cards)
          : cards;
        sendJson(res, 200, { ok: true, cards: decorated.map(listCard) });
        return;
      }
      if (req.method !== 'POST') {
        res.setHeader('allow', 'GET, POST');
        sendJson(res, 405, { ok: false, error: '不支持的请求方法' });
        return;
      }
      const contentType = String(req.headers?.['content-type'] ?? '').toLowerCase();
      if (!(contentType === 'application/json' || contentType.startsWith('application/json;'))) {
        sendJson(res, 415, { ok: false, error: '请求必须使用 application/json' });
        return;
      }
      let body;
      const isBinaryUpload = String(req.headers?.['x-makeit-upload'] || '') === '1';
      const withParsedFiles = req.headers?.['x-makeit-attachments'] === '1';
      // 给已解析文本与清单单独的预算。非附件字段仍受 256 KiB 限制。
      try {
        body = await readJsonBody(req, isBinaryUpload ? 160 * 1024 * 1024 : withParsedFiles ? 8 * 1024 * 1024 : 256 * 1024);
        if (withParsedFiles && !isBinaryUpload) {
          const target = body?.action === 'create' ? body : body?.action === 'previewPrompt' ? body.draft : null;
          const files = target?.attachments;
          if (!Array.isArray(files?.items) || !files.items.length || files.items.length > 100) {
            sendJson(res, 400, { ok: false, error: '缺少有效的附件清单' });
            return;
          }
          const fields = { ...target, attachments: undefined };
          const rest = target === body ? fields : { ...body, draft: fields };
          if (Buffer.byteLength(JSON.stringify(rest)) > 256 * 1024) {
            throw Object.assign(new Error('body-too-large'), { code: 'BODY_TOO_LARGE' });
          }
        }
      } catch (error) {
        if (error?.code === 'BODY_TOO_LARGE') {
          sendJson(res, 413, { ok: false, error: '请求体过大' });
        } else {
          sendJson(res, 400, { ok: false, error: '请求体不是有效的 JSON' });
        }
        return;
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' });
        return;
      }
      const action = typeof body.action === 'string' ? body.action : '';
      const optionalText = value => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined);
      const launchText = value => (typeof value === 'string' ? value.trim() : undefined);
      let result;
      switch (action) {
        case 'create': {
          // 澄清 refine 后 requirement 是改写文本；服务端功课缓存按澄清前的原文建键。
          const originalRequirement = optionalText(body.originalRequirement);
          const research = typeof researchResolver === 'function'
            ? await researchResolver({
                requirement: originalRequirement ?? body.requirement,
                title: body.title,
                sessionId: optionalText(body.sessionId),
                ...(typeof body.language === 'string' && body.language ? { language: body.language } : {}),
              })
            : undefined;
          let requirementAcceptance = [];
          const hasResearchAcceptance = Array.isArray(research?.dossier?.acceptance) && research.dossier.acceptance.length > 0;
          if (!hasResearchAcceptance && typeof acceptanceDeriver === 'function') {
            try {
              const deriveInput = { requirement: body.requirement, title: body.title };
              if (typeof body.language === 'string' && body.language) deriveInput.language = body.language;
              const deriveSessionId = optionalText(body.sessionId);
              if (deriveSessionId) deriveInput.sessionId = deriveSessionId;
              const derived = await acceptanceDeriver(deriveInput);
              requirementAcceptance = Array.isArray(derived) ? derived : [];
            } catch {
              requirementAcceptance = [];
            }
          }
          result = await operations.create({
            title: body.title,
            requirement: body.requirement,
            originalRequirement: body.originalRequirement,
            clarified: body.clarified === true,
            start: body.start === true,
            launchTarget: launchText(body.launchTarget),
            agentPreset: launchText(body.agentPreset),
            permissionPreset: launchText(body.permissionPreset),
            sessionModelProvider: launchText(body.sessionModelProvider),
            sessionModelName: launchText(body.sessionModelName),
            parentSessionId: launchText(body.parentSessionId),
            workspaceId: launchText(body.workspaceId),
            cwd: optionalText(body.cwd),
            sessionId: optionalText(body.sessionId),
            skills: Array.isArray(body.skills) ? body.skills : [],
            skillRecommendations: body.skillRecommendations,
            directiveMode: launchText(body.directiveMode),
            directiveText: optionalText(body.directiveText),
            attachments: body.attachments && typeof body.attachments === 'object' ? body.attachments : null,
            requirementAcceptance,
            notDoing: body.notDoing,
            clarifyStats: body.clarifyStats,
            ...(research !== undefined ? { research } : {}),
          });
          break;
        }
        case 'skillCatalog':
          // 只读扫盘：确认页发生在新会话创建之前，那时拿不到 agent，无法用宿主 skills 服务。
          if (typeof skillCatalog !== 'function') throw new Error('当前环境未启用技能目录');
          result = await skillCatalog();
          break;
        case 'rankSkills': {
          if (typeof skillRanker !== 'function') throw new Error('当前环境未启用技能评价');
          const sessionId = optionalText(body.sessionId);
          result = await skillRanker({
            requirement: body.requirement,
            language: body.language,
            offset: body.offset,
            count: body.count,
            ...(sessionId ? { sessionId } : {}),
          });
          break;
        }
        case 'skillDetail':
          if (typeof skillDetail !== 'function') throw new Error('当前环境未启用技能详情');
          result = await skillDetail({ name: body.name });
          break;
        case 'launchOptions':
          result = typeof launchOptions === 'function'
            ? await launchOptions({ sessionId: optionalText(body.sessionId) })
            : { agentPresets: [], permissionPresets: { options: [], defaultPreset: '' }, workspaces: [], defaults: { agentPreset: '', permissionPreset: '', workspaceId: 'auto' }, current: null, subagentsAvailable: false };
          break;
        case 'predictInput': {
          let suggestion = '';
          if (typeof predictor === 'function') {
            try {
              const predicted = await predictor({
                field: body.field === 'feedback' ? 'feedback' : 'requirement',
                text: typeof body.text === 'string' ? body.text : '',
                title: optionalText(body.title),
                cardId: optionalText(body.cardId),
                language: typeof body.language === 'string' ? body.language : undefined,
                sessionId: optionalText(body.sessionId),
              });
              suggestion = typeof predicted === 'string' ? predicted : '';
            } catch {
              suggestion = '';
            }
          }
          result = { ok: true, suggestion };
          break;
        }
        case 'previewPrompt': {
          try {
            const draft = body.draft && typeof body.draft === 'object' && !Array.isArray(body.draft) ? body.draft : {};
            const preview = typeof promptPreviewTokens === 'function'
              ? await promptPreviewTokens(draft)
              : { ok: false, error: '分词计数失败' };
            const normalized = preview && typeof preview === 'object' ? preview : { ok: false, error: '分词计数失败' };
            result = normalized.ok === false
              ? {
                  ...normalized,
                  ok: false,
                  error: typeof normalized.error === 'string' && normalized.error ? normalized.error : '分词计数失败',
                }
              : normalized;
          } catch (error) {
            result = {
              ok: false,
              error: error instanceof Error && error.message ? error.message : '分词计数失败',
            };
          }
          break;
        }
        case 'clarify':
          if (typeof clarifier !== 'function') throw new Error('当前环境未启用需求澄清');
          result = await clarifier({
            requirement: body.requirement,
            title: body.title,
            history: body.history,
            sessionId: optionalText(body.sessionId),
            forceFinalize: body.forceFinalize === true,
            language: body.language,
            attachmentContext: typeof body.attachmentContext === 'string' ? body.attachmentContext : '',
          });
          break;
        case 'existingSessions':
          result = perceptor && typeof perceptor.listExistingSessions === 'function'
            ? await perceptor.listExistingSessions({ page: body.page, query: body.query })
            : { sessions: [], total: 0, page: 1, pageSize: 10, totalPages: 1, query: '' };
          break;
        case 'importSession':
          if (!perceptor || typeof perceptor.importSession !== 'function') throw new Error('当前环境未启用会话感知');
          {
            const card = await perceptor.importSession(body.sessionId);
            const decorated = typeof perceptor.decorateCards === 'function'
              ? perceptor.decorateCards([card])[0]
              : card;
            result = { card: decorated };
          }
          break;
        case 'reframe': {
          if (typeof reframe !== 'function') {
            result = { ok: false, error: '换个说法功能暂不可用' };
            break;
          }
          try {
            result = await reframe({
              requirement: body.requirement,
              dossier: body.dossier && typeof body.dossier === 'object' && !Array.isArray(body.dossier) ? body.dossier : null,
              language: body.language,
              sessionId: optionalText(body.sessionId),
            });
          } catch (error) {
            result = { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
          break;
        }
        case 'splitPlan': {
          if (typeof splitPlan !== 'function') {
            result = { ok: false, error: '分步拆卡功能暂不可用' };
            break;
          }
          try {
            result = await splitPlan({
              id: optionalText(body.id),
              requirement: body.requirement,
              language: body.language,
              sessionId: optionalText(body.sessionId),
            });
          } catch (error) {
            result = { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
          break;
        }
        case 'splitAccept': {
          if (typeof splitAccept !== 'function') {
            result = { ok: false, error: '分步拆卡功能暂不可用' };
            break;
          }
          try {
            result = await splitAccept({
              id: optionalText(body.id),
              steps: body.steps,
              language: body.language,
              sessionId: optionalText(body.sessionId),
            });
          } catch (error) {
            result = { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
          break;
        }
        case 'revise':
          result = await operations.revise({
            id: body.id,
            feedback: body.feedback,
            workspaceId: optionalText(body.workspaceId),
            cwd: optionalText(body.cwd),
            sessionId: optionalText(body.sessionId),
          });
          break;
        case 'start':
          result = await operations.start(body.id, {
            workspaceId: optionalText(body.workspaceId),
            cwd: optionalText(body.cwd),
            sessionId: optionalText(body.sessionId),
          });
          break;
        case 'update':
          result = await operations.update({
            id: body.id,
            title: body.title,
            requirement: body.requirement,
            priority: body.priority,
            dueDate: body.dueDate,
            launchTarget: launchText(body.launchTarget),
            workspaceId: launchText(body.workspaceId),
            agentPreset: launchText(body.agentPreset),
            permissionPreset: launchText(body.permissionPreset),
            sessionModelProvider: launchText(body.sessionModelProvider),
            sessionModelName: launchText(body.sessionModelName),
            parentSessionId: launchText(body.parentSessionId),
          });
          break;
        case 'archive':
          if (typeof body.archived !== 'boolean') throw new Error('archived 必须是布尔值');
          result = await operations.archive({ id: body.id, archived: body.archived });
          break;
        case 'delete':
          result = await operations.delete({ id: body.id });
          break;
        case 'restoreDeleted':
          result = await operations.restoreDeleted({ id: body.id });
          break;
        case 'purge':
          result = await operations.purge({ id: body.id });
          break;
        case 'approve':
          result = await operations.approve({ id: body.id, sessionId: optionalText(body.sessionId) });
          break;
        case 'unapprove':
          result = await operations.unapprove({ id: body.id });
          break;
        case 'setAcceptance':
          result = await operations.setAcceptance({
            id: body.id,
            itemId: body.itemId,
            checked: body.checked === true,
          });
          break;
        case 'setAcceptanceEvidence':
          result = await operations.setAcceptanceEvidence({
            id: body.id,
            itemId: body.itemId,
            evidence: body.evidence,
          });
          break;
        case 'detail': {
          const card = await operations.getDetail(body.id);
          const decorated = perceptor && typeof perceptor.decorateCards === 'function'
            ? perceptor.decorateCards([card])[0]
            : card;
          result = { card: decorated };
          break;
        }
        case 'modelCatalog': {
          if (!settings || typeof settings.modelCatalog !== 'function') throw new Error('当前环境未启用任务卡片设置');
          const sessionId = optionalText(body.sessionId);
          result = await settings.modelCatalog({
            refresh: body.refresh === true,
            ...(sessionId ? { sessionId } : {}),
          });
          break;
        }
        case 'settings': {
          if (!settings || typeof settings.get !== 'function') throw new Error('当前环境未启用任务卡片设置');
          const sessionId = optionalText(body.sessionId);
          result = await settings.get({
            refresh: body.refresh === true,
            ...(sessionId ? { sessionId } : {}),
          });
          break;
        }
        case 'saveSettings':
          if (!settings || typeof settings.save !== 'function') throw new Error('当前环境未启用任务卡片设置');
          result = await settings.save(body.settings);
          break;
        case 'evolutionState':
          result = await invokeEvolutionHandler(
            typeof evolution?.state === 'function' ? evolution.state : evolutionState,
          );
          break;
        case 'evolutionGenerateProposals': {
          const sessionId = optionalText(body.sessionId);
          result = await invokeEvolutionHandler(
            typeof evolution?.generateProposals === 'function' ? evolution.generateProposals : evolutionGenerateProposals,
            sessionId ? { sessionId } : undefined,
          );
          break;
        }
        case 'evolutionAcceptProposal':
          result = await invokeEvolutionHandler(
            typeof evolution?.acceptProposal === 'function' ? evolution.acceptProposal : evolutionAcceptProposal,
            { id: body.id },
          );
          break;
        case 'evolutionDismissProposal':
          result = await invokeEvolutionHandler(
            typeof evolution?.dismissProposal === 'function' ? evolution.dismissProposal : evolutionDismissProposal,
            { id: body.id },
          );
          break;
        case 'evolutionUpdateRule':
          result = await invokeEvolutionHandler(
            typeof evolution?.updateRule === 'function' ? evolution.updateRule : evolutionUpdateRule,
            { id: body.id, patch: body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch) ? body.patch : {} },
          );
          break;
        case 'evolutionDeleteRule':
          result = await invokeEvolutionHandler(
            typeof evolution?.deleteRule === 'function' ? evolution.deleteRule : evolutionDeleteRule,
            { id: body.id },
          );
          break;
        case 'environmentCheck':
          if (typeof environmentCheck !== 'function') {
            result = { ok: false, error: '本机能力检测不可用' };
            break;
          }
          try {
            result = await environmentCheck();
          } catch (error) {
            result = { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
          break;
        case 'sttCapabilities':
          if (!stt || typeof stt.capabilities !== 'function') throw new Error('当前环境未启用语音转写能力');
          result = stt.capabilities();
          break;
        case 'transcribeAudio':
          if (!stt || typeof stt.transcribeAudio !== 'function') throw new Error('当前环境未启用语音转写能力');
          {
            const transcript = await stt.transcribeAudio({
              data: body.data,
              name: optionalText(body.name),
              mediaType: optionalText(body.mediaType),
              language: optionalText(body.language) || 'auto',
              providerId: optionalText(body.providerId) || '',
              timeoutMs: Number.isInteger(body.timeoutMs) ? body.timeoutMs : undefined,
            });
            // 转写失败同样返回 200 + ok:true 包壳内的 transcript 结果，避免浏览器把可理解的业务错误吞成笼统网络错。
            result = { transcript };
          }
          break;
        case 'processAttachments':
          if (!attachments || typeof attachments.processBatch !== 'function') throw new Error('当前环境未启用附件解析能力');
          {
            const sessionId = optionalText(body.sessionId);
            const processed = await attachments.processBatch(
              Array.isArray(body.attachments) ? body.attachments : [],
              sessionId ? { sessionId } : {},
            );
            // 返回给前端的结构去掉 preview dataURL 以外的大字段无需删（前端只展示小图缩略），剔除多余 preview 节省带宽
            result = {
              attachmentResult: {
                ...processed,
                items: processed.items.map(item => {
                  const copy = { ...item };
                  return copy;
                }),
              },
            };
          }
          break;
        case 'workJobs':
          if (!workJobs) throw new Error('当前环境未启用多任务做功课队列');
          result = { jobs: workJobs.list(), stats: workJobs.stats() };
          break;
        case 'getWorkJob':
          if (!workJobs) throw new Error('当前环境未启用多任务做功课队列');
          result = { job: workJobs.getCompact(body.id), stats: workJobs.stats() };
          break;
        case 'createWorkJob':
          if (!workJobs) throw new Error('当前环境未启用多任务做功课队列');
          const createSessionId = optionalText(body.sessionId);
          result = await workJobs.createStaged({
            requirement: body.requirement,
            title: body.title,
            ...(createSessionId ? { sessionId: createSessionId } : {}),
            attachments: Array.isArray(body.attachments) ? body.attachments : [],
            attachmentResult: body.attachmentResult && typeof body.attachmentResult === 'object' ? body.attachmentResult : null,
            transcriptions: Array.isArray(body.transcriptions) ? body.transcriptions : [],
            launchOptions: body.launchOptions && typeof body.launchOptions === 'object' ? body.launchOptions : {},
            maxRounds: Number.isInteger(body.maxRounds) ? body.maxRounds : undefined,
            language: body.language === 'en' || body.language === 'zh' ? body.language : undefined,
            skills: Array.isArray(body.skills) ? body.skills : undefined,
          });
          result = { job: result, stats: workJobs.stats() };
          break;
        case 'workJobAnswers':
          if (!workJobs) throw new Error('当前环境未启用多任务做功课队列');
          result = { job: await workJobs.submitAnswers(body.id, body), stats: workJobs.stats() };
          break;
        case 'workJobSkip':
          if (!workJobs) throw new Error('当前环境未启用多任务做功课队列');
          result = { job: await workJobs.skipToFinalize(body.id, { useRecommended: body.useRecommended === true }), stats: workJobs.stats() };
          break;
        case 'workJobCancel':
          if (!workJobs) throw new Error('当前环境未启用多任务做功课队列');
          result = { job: await workJobs.cancel(body.id), stats: workJobs.stats() };
          break;
        case 'workJobRetry':
          if (!workJobs) throw new Error('当前环境未启用多任务做功课队列');
          result = { job: await workJobs.retry(body.id), stats: workJobs.stats() };
          break;
        case 'workJobUpdate':
          if (!workJobs) throw new Error('当前环境未启用多任务做功课队列');
          result = { job: await workJobs.updateDraft(body.id, body), stats: workJobs.stats() };
          break;
        case 'workJobCreateCard':
          if (!workJobs) throw new Error('当前环境未启用多任务做功课队列');
          result = await workJobs.createCardFromJob(body.id, {
            requirement: body.requirement,
            confirmedTranscriptions: Array.isArray(body.confirmedTranscriptions) ? body.confirmedTranscriptions : [],
            overrides: body.overrides && typeof body.overrides === 'object' ? body.overrides : {},
            operations,
          });
          result = { ...result, stats: workJobs.stats() };
          break;
        default:
          sendJson(res, 400, { ok: false, error: '未知操作' });
          return;
      }
      sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (typeof warn === 'function') {
        try {
          warn(message);
        } catch {
          // 日志回调自身的异常不影响响应。
        }
      }
      sendJson(res, 400, { ok: false, error: message });
    }
  };
}
