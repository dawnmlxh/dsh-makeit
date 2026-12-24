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

export function createTaskCardsHandler(operations, { warn, clarifier, perceptor, settings, launchOptions, researchResolver, skillCatalog } = {}) {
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
      try {
        body = await readJsonBody(req, 256 * 1024);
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
              })
            : undefined;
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
            directiveMode: launchText(body.directiveMode),
            directiveText: optionalText(body.directiveText),
            ...(research !== undefined ? { research } : {}),
          });
          break;
        }
        case 'skillCatalog':
          // 只读扫盘：确认页发生在新会话创建之前，那时拿不到 agent，无法用宿主 skills 服务。
          if (typeof skillCatalog !== 'function') throw new Error('当前环境未启用技能目录');
          result = await skillCatalog();
          break;
        case 'launchOptions':
          result = typeof launchOptions === 'function'
            ? await launchOptions({ sessionId: optionalText(body.sessionId) })
            : { agentPresets: [], permissionPresets: { options: [], defaultPreset: '' }, workspaces: [], defaults: { agentPreset: '', permissionPreset: '', workspaceId: 'auto' }, current: null, subagentsAvailable: false };
          break;
        case 'clarify':
          if (typeof clarifier !== 'function') throw new Error('当前环境未启用需求澄清');
          result = await clarifier({
            requirement: body.requirement,
            title: body.title,
            history: body.history,
            sessionId: optionalText(body.sessionId),
            forceFinalize: body.forceFinalize === true,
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
          result = await operations.approve({ id: body.id });
          break;
        case 'unapprove':
          result = await operations.unapprove({ id: body.id });
          break;
        case 'detail': {
          const card = await operations.getDetail(body.id);
          const decorated = perceptor && typeof perceptor.decorateCards === 'function'
            ? perceptor.decorateCards([card])[0]
            : card;
          result = { card: decorated };
          break;
        }
        case 'modelCatalog':
          if (!settings || typeof settings.modelCatalog !== 'function') throw new Error('当前环境未启用任务卡片设置');
          result = await settings.modelCatalog({ refresh: body.refresh === true });
          break;
        case 'settings':
          if (!settings || typeof settings.get !== 'function') throw new Error('当前环境未启用任务卡片设置');
          result = await settings.get({ refresh: body.refresh === true });
          break;
        case 'saveSettings':
          if (!settings || typeof settings.save !== 'function') throw new Error('当前环境未启用任务卡片设置');
          result = await settings.save(body.settings);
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
