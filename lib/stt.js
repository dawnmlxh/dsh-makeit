/**
 * 可插拔语音转文字（STT）适配层：
 * - 默认引擎 auto：优先调用宿主统一 STT 服务 `ctx.get('speechToText')`（接口存在且已挂载时），
 *   宿主未挂载或不可用时按配置回退到可替换本地/外部引擎，并在结果中说明实际使用的引擎与原因；
 * - 也可在设置中显式指定 sttEngine = 'host' | 'local-whisper' | 'external-command'；
 * - 所有非标准音频统一经 ffmpeg（或宿主环境 ffmpeg）转为严格 44 字节头 16kHz 单声道 PCM16 WAV，
 *   以满足宿主 `validateWave` 的硬限制；空音频、超时、取消、空结果、识别失败均返回结构化错误，
 *   不抛未处理异常、不触碰用户已有需求文本。
 */
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanEnvForChild } from './attachments.js';

const WHISPER_SCRIPT = fileURLToPath(new URL('../scripts/stt_whisper.py', import.meta.url));

export const STT_ENGINES = Object.freeze(['auto', 'host', 'local-whisper', 'external-command']);
export const STT_DEFAULT_LIMITS = Object.freeze({
  maxAudioBytes: 25 * 1024 * 1024,
  maxDurationSeconds: 600,
});

const MIME_EXT = {
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
};

function errResult(code, error, extra = {}) {
  return { ok: false, code, error: String(error), engine: extra.engine || '', text: '', ...extra };
}

export function defaultLocalWhisperConfig() {
  const candidates = [
    { python: 'D:/ComfyUI/python_embeded/python.exe', model: 'D:/dsh-Mnemon/Work/wemeet-caption/models/faster-whisper-small' },
    { python: 'python', model: 'small' },
  ];
  return candidates;
}

function findExecutable(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate.includes('/') || candidate.includes('\\')) {
      if (existsSync(candidate)) return candidate;
    } else {
      return candidate; // 走 PATH
    }
  }
  return candidates[0] || 'ffmpeg';
}

/** 转标准 16kHz 单声道 PCM16 WAV 并确保严格 44 字节 RIFF/WAVE 头（剥离 ffmpeg 可能写入的 LIST chunk）。 */
export function normalizeToStrictWav(wavBuffer) {
  if (wavBuffer.length < 44 || wavBuffer.toString('ascii', 0, 4) !== 'RIFF' || wavBuffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('ffmpeg 转换结果不是有效的 WAV 文件');
  }
  // 扫描 RIFF chunks 找 fmt 和 data
  let offset = 12;
  let fmtChunk = null;
  let dataChunk = null;
  while (offset + 8 <= wavBuffer.length) {
    const id = wavBuffer.toString('ascii', offset, offset + 4);
    const size = wavBuffer.readUInt32LE(offset + 4);
    const body = wavBuffer.subarray(offset + 8, offset + 8 + size);
    if (id === 'fmt ') fmtChunk = body.subarray(0, 16);
    if (id === 'data') { dataChunk = body; break; }
    offset += 8 + size + (size % 2);
  }
  if (!fmtChunk || !dataChunk) throw new Error('WAV 缺少 fmt/data 块');
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataChunk.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  fmtChunk.copy(header, 20, 0, 16);
  header.write('data', 36);
  header.writeUInt32LE(dataChunk.length, 40);
  return Buffer.concat([header, dataChunk]);
}

export function inspectWavDuration(wavBuffer) {
  if (wavBuffer.length < 44) return 0;
  const channels = wavBuffer.readUInt16LE(22);
  const sampleRate = wavBuffer.readUInt32LE(24);
  const bitsPerSample = wavBuffer.readUInt16LE(34);
  const bytesPerSec = sampleRate * channels * (bitsPerSample / 8);
  if (bytesPerSec <= 0) return 0;
  return (wavBuffer.length - 44) / bytesPerSec;
}

function toWavViaFfmpeg(inputPath, outputPath, timeoutMs, signal) {
  const ffmpeg = findExecutable([process.env.MAKEIT_FFMPEG, 'ffmpeg', 'D:/dsh-bin/ffmpeg.exe']);
  return new Promise((resolvePromise, reject) => {
    execFile(ffmpeg, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', inputPath,
      '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
      '-map_metadata', '-1',
      outputPath,
    ], { timeout: timeoutMs, windowsHide: true, env: cleanEnvForChild(), ...(signal ? { signal } : {}) }, async (error, _stdout, stderr) => {
      if (signal?.aborted) return reject(Object.assign(new Error('语音转写已取消'), { code: 'cancelled' }));
      if (error) return reject(new Error(`音频解码/转码失败（请确认是有效音频文件）：${String(stderr || error.message).slice(0, 240)}`));
      try {
        resolvePromise(await readFile(outputPath));
      } catch (readErr) {
        reject(readErr);
      }
    });
  });
}

/** 判断 buffer 是否已是标准 PCM16 / 16kHz / 单声道 RIFF WAV（可直接规范头部而不依赖 ffmpeg）。 */
function isStandard16kMonoPcmWav(buffer) {
  if (!buffer || buffer.length < 44) return false;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return false;
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === 'fmt ' && offset + 24 <= buffer.length) {
      return buffer.readUInt16LE(offset + 8) === 1
        && buffer.readUInt16LE(offset + 10) === 1
        && buffer.readUInt32LE(offset + 12) === 16000
        && buffer.readUInt16LE(offset + 22) === 16;
    }
    offset += 8 + size + (size % 2);
  }
  return false;
}

async function convertAudioToWav(buffer, ext, timeoutMs, signal) {
  // 已是标准 16kHz 单声道 PCM16 WAV 时直接规范化 44 字节头，省去 ffmpeg 子进程（未装 ffmpeg 也能用）。
  if (isStandard16kMonoPcmWav(buffer)) {
    const strict = normalizeToStrictWav(buffer);
    return { wav: strict, durationSeconds: inspectWavDuration(strict), cleanup: () => Promise.resolve() };
  }
  const dir = await mkdtemp(join(tmpdir(), 'makeit-stt-'));
  const inputPath = join(dir, `input${ext || '.wav'}`);
  const wavPath = join(dir, 'normalized.wav');
  try {
    await writeFile(inputPath, buffer);
    const wav = await toWavViaFfmpeg(inputPath, wavPath, timeoutMs, signal);
    const strict = normalizeToStrictWav(wav);
    return { wav: strict, durationSeconds: inspectWavDuration(strict), cleanup: () => rm(dir, { recursive: true, force: true }).catch(() => {}) };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** 宿主统一 STT 适配器。 */
function createHostSttAdapter(ctx) {
  return {
    id: 'host',
    label: '宿主语音转文字服务 (speechToText)',
    available() {
      try {
        return Boolean(ctx?.get?.('speechToText'));
      } catch {
        return false;
      }
    },
    info() {
      const stt = ctx?.get?.('speechToText');
      if (!stt) {
        return {
          id: 'host',
          label: this.label,
          available: false,
          reason: '当前宿主 Profile 未挂载 speechToText 服务（需启用宿主自带 voice-input bundle 或在 cordis.patch.yml 插入 speech-to-text 条目）；可切换「本地 faster-whisper」或配置外部 STT 引擎',
          providers: [],
        };
      }
      let providers = [];
      try {
        providers = (stt.listProviders?.() || []).map(item => ({ id: item.id, languages: item.languages || [] }));
      } catch { /* 忽略 */ }
      return { id: 'host', label: this.label, available: true, reason: '', providers };
    },
    async transcribe({ wav, language, signal, providerId }) {
      const stt = ctx?.get?.('speechToText');
      if (!stt) {
        return errResult('stt_unavailable', '宿主未挂载统一 speechToText 服务', { engine: 'host' });
      }
      if (typeof stt.resolve !== 'function' || typeof stt.transcribe !== 'function') {
        return errResult('stt_incompatible', '宿主 speechToText 接口版本不兼容（缺少 resolve/transcribe）', { engine: 'host' });
      }
      try {
        const options = { audio: new Uint8Array(wav) };
        if (providerId) options.providerId = providerId;
        if (language) options.language = language;
        const spec = stt.resolve(options);
        const result = await stt.transcribe(spec, signal);
        const text = String(result?.text || '').trim();
        if (!text) return errResult('empty_result', '宿主语音识别返回空文本（未检测到有效语音）', { engine: 'host' });
        return { ok: true, code: 'ok', text, engine: `host:${spec?.provider?.info?.id || providerId || 'auto'}`, durationSeconds: result?.audioSeconds || 0 };
      } catch (error) {
        if (signal?.aborted) return errResult('cancelled', '语音识别已取消或超时', { engine: 'host' });
        return errResult(error?.code || 'stt_failed', error?.message || String(error), { engine: 'host' });
      }
    },
  };
}

/** 本地 faster-whisper 适配器（独立子进程，可取消、超时强杀进程树）。 */
function createLocalWhisperAdapter(getConfig) {
  return {
    id: 'local-whisper',
    label: '本地 faster-whisper 离线识别',
    available() {
      const cfg = getConfig();
      const python = cfg.sttPythonPath || 'D:/ComfyUI/python_embeded/python.exe';
      return existsSync(python) || python === 'python';
    },
    info() {
      const cfg = getConfig();
      const python = cfg.sttPythonPath || defaultLocalWhisperConfig()[0].python;
      const modelDir = cfg.sttModelDir || defaultLocalWhisperConfig()[0].model;
      const pythonOk = existsSync(python) || python === 'python';
      const modelOk = !modelDir.includes(':') || existsSync(join(modelDir, 'model.bin'));
      return {
        id: 'local-whisper',
        label: this.label,
        available: pythonOk && modelOk,
        reason: !pythonOk ? `未找到本地 STT Python 解释器：${python}（可在设置中修改 sttPythonPath）` : (!modelOk ? `未找到本地 Whisper 模型目录：${modelDir}（可在设置中修改 sttModelDir）` : ''),
        python,
        modelDir,
      };
    },
    async transcribe({ audioPath, language, timeoutMs, signal }) {
      const cfg = getConfig();
      const python = cfg.sttPythonPath || defaultLocalWhisperConfig()[0].python;
      const modelDir = cfg.sttModelDir || defaultLocalWhisperConfig()[0].model;
      return new Promise(resolvePromise => {
        const device = cfg.sttDevice || 'cpu';
        const child = spawn(python, ['-X', 'utf8', WHISPER_SCRIPT, audioPath, modelDir, language || 'auto', device], {
          windowsHide: true,
          env: cleanEnvForChild(),
        });
        let stdout = '';
        let stderr = '';
        let settled = false;
        const finish = result => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener?.('abort', onAbort);
          resolvePromise(result);
        };
        const killTree = () => {
          try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
          if (process.platform === 'win32' && child.pid) {
            try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* 忽略 */ }
          }
        };
        const timer = setTimeout(() => {
          killTree();
          finish(errResult('timeout', `本地语音识别超时（${Math.round(timeoutMs / 1000)} 秒），已终止识别进程`, { engine: 'local-whisper' }));
        }, timeoutMs);
        const onAbort = () => {
          killTree();
          finish(errResult('cancelled', '语音识别已被取消', { engine: 'local-whisper' }));
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
        child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
        child.on('error', err => finish(errResult('engine_missing', `无法启动本地识别 Python：${err.message}`, { engine: 'local-whisper' })));
        child.on('close', () => {
          try {
            const parsed = JSON.parse(stdout.trim().split('\n').pop() || '{}');
            if (parsed.ok && String(parsed.text || '').trim()) {
              finish({ ok: true, code: 'ok', text: parsed.text.trim(), engine: 'local-whisper', durationSeconds: parsed.duration || 0 });
            } else {
              finish(errResult(parsed.code || 'transcribe_failed', parsed.error || stderr.slice(-300) || '本地识别未返回文本', { engine: 'local-whisper' }));
            }
          } catch {
            finish(errResult('transcribe_failed', `本地识别输出异常：${(stderr || stdout).slice(-300) || '无输出'}`, { engine: 'local-whisper' }));
          }
        });
      });
    },
  };
}

/** 外部命令适配器：命令中 {input} 会被替换为临时音频路径，stdout 即转写文本（或含 text 字段的 JSON）。 */
function createExternalCommandAdapter(getConfig) {
  return {
    id: 'external-command',
    label: '外部 STT 命令（可替换引擎）',
    available() {
      return Boolean(getConfig().sttCommand && getConfig().sttCommand.trim());
    },
    info() {
      const command = getConfig().sttCommand || '';
      return {
        id: 'external-command',
        label: this.label,
        available: Boolean(command.trim()),
        reason: command.trim() ? '' : '未配置外部 STT 命令（设置项 sttCommand，使用 {input} 代表音频文件路径）',
        command: command ? '（已配置）' : '',
      };
    },
    async transcribe({ inputPath, timeoutMs, signal }) {
      const template = getConfig().sttCommand || '';
      if (!template.trim()) return errResult('stt_unavailable', '未配置 sttCommand 外部 STT 命令', { engine: 'external-command' });
      const command = template.includes('{input}')
        ? template.replace(/\{input\}/g, `"${inputPath.replace(/"/g, '')}"`)
        : `${template} "${inputPath.replace(/"/g, '')}"`;
      return new Promise(resolvePromise => {
        const isWin = process.platform === 'win32';
        const child = spawn(isWin ? 'cmd.exe' : '/bin/sh', isWin ? ['/d', '/s', '/c', command] : ['-c', command], {
          windowsHide: true,
          env: cleanEnvForChild(),
        });
        let stdout = '';
        let stderr = '';
        let settled = false;
        const finish = r => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener?.('abort', onAbort);
          resolvePromise(r);
        };
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
          finish(errResult('timeout', '外部 STT 引擎调用超时', { engine: 'external-command' }));
        }, timeoutMs);
        const onAbort = () => {
          try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
          finish(errResult('cancelled', '外部 STT 调用已取消', { engine: 'external-command' }));
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        child.stdout.on('data', c => { stdout += c.toString('utf8'); });
        child.stderr.on('data', c => { stderr += c.toString('utf8'); });
        child.on('error', err => finish(errResult('engine_missing', `外部 STT 启动失败：${err.message}`, { engine: 'external-command' })));
        child.on('close', code => {
          if (code !== 0) return finish(errResult('transcribe_failed', `外部 STT 退出码 ${code}：${stderr.slice(-240) || '无错误输出'}`, { engine: 'external-command' }));
          const raw = stdout.trim();
          if (!raw) return finish(errResult('empty_result', '外部 STT 返回空文本', { engine: 'external-command' }));
          try {
            const parsed = JSON.parse(raw);
            const text = String(parsed.text || parsed.transcript || '').trim();
            finish(text ? { ok: true, code: 'ok', text, engine: 'external-command' } : errResult('empty_result', '外部 STT JSON 未包含 text 字段', { engine: 'external-command' }));
          } catch {
            finish({ ok: true, code: 'ok', text: raw, engine: 'external-command' });
          }
        });
      });
    },
  };
}

export function createSttService(ctx, getConfig) {
  const adapters = new Map();
  adapters.set('host', createHostSttAdapter(ctx));
  adapters.set('local-whisper', createLocalWhisperAdapter(getConfig));
  adapters.set('external-command', createExternalCommandAdapter(getConfig));

  function capabilities() {
    const list = [...adapters.values()].map(adapter => adapter.info());
    const active = getConfig().sttEngine || 'auto';
    let effective = active === 'auto' ? null : adapters.get(active);
    if (active === 'auto') {
      effective = adapters.get('host').available() ? adapters.get('host') : (adapters.get('local-whisper').available() ? adapters.get('local-whisper') : null);
    }
    return {
      engines: list,
      configuredEngine: active,
      effectiveEngine: effective ? effective.id : (active === 'auto' ? 'host' : active),
      hostMounted: adapters.get('host').available(),
      // 宿主 speechToText 为文件式一次性转写接口（无实时流式会话接口）；前端 MediaRecorder 录音完成后调用转写。
      liveStreamSupported: false,
      recordingSupported: true,
      recordingMode: 'record-then-transcribe',
      maxAudioBytes: STT_DEFAULT_LIMITS.maxAudioBytes,
      audioFormats: ['wav', 'mp3', 'webm', 'ogg', 'm4a', 'flac', 'aac'],
      note: adapters.get('host').available()
        ? '宿主 speechToText 已就绪，将优先调用宿主转写。'
        : '宿主未挂载 speechToText；默认回退本地 faster-whisper，也可在设置中切换引擎。',
    };
  }

  async function transcribeAudio({ data, base64, name, mediaType, language = 'auto', providerId = '', timeoutMs = 120000, signal }) {
    try {
      const buffer = typeof data === 'string' ? Buffer.from(data.replace(/^data:[^,]*,/, ''), 'base64') : Buffer.from(base64 || data || '');
      if (!buffer || buffer.length === 0) {
        return errResult('empty_audio', '音频为空（未收到音频数据），请重新录音或选择有效的音频文件');
      }
      const limits = STT_DEFAULT_LIMITS;
      if (buffer.length > limits.maxAudioBytes) {
        return errResult('audio_too_large', `音频大小 ${(buffer.length / 1048576).toFixed(1)} MB 超过 ${limits.maxAudioBytes / 1048576} MB 上限`);
      }
      const ext = extname(String(name || '')).toLowerCase() || MIME_EXT[String(mediaType || '').split(';')[0].toLowerCase()] || '.wav';
      const combined = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);

      let converted;
      try {
        converted = await convertAudioToWav(buffer, ext, Math.min(timeoutMs, 60000), combined);
      } catch (error) {
        if (combined.aborted) {
          const timedOut = error?.name === 'TimeoutError' || !signal?.aborted;
          return timedOut
            ? errResult('timeout', `音频预处理超时（${Math.round(timeoutMs / 1000)} 秒）`, { engine: 'ffmpeg' })
            : errResult('cancelled', '语音识别已取消', { engine: 'ffmpeg' });
        }
        return errResult('decode_failed', error?.message || String(error));
      }
      try {
        if (converted.durationSeconds < 0.05) {
          return errResult('empty_audio', `音频时长过短（${converted.durationSeconds.toFixed(2)} 秒）或为空音频，没有可识别的语音`, { engine: 'ffmpeg' });
        }
        if (converted.durationSeconds > limits.maxDurationSeconds) {
          return errResult('audio_too_long', `音频时长 ${Math.round(converted.durationSeconds)} 秒超过 ${limits.maxDurationSeconds} 秒上限，请分段转写`);
        }
        const config = getConfig();
        const selected = config.sttEngine || 'auto';
        let order = [];
        if (selected === 'auto') {
          order = adapters.get('host').available() ? ['host', 'local-whisper'] : ['local-whisper'];
        } else {
          order = [selected];
        }
        const failures = [];
        for (const id of order) {
          const adapter = adapters.get(id);
          if (!adapter) return errResult('unknown_engine', `未知的语音识别引擎：${id}`);
          if (id !== 'host' && !adapter.available()) {
            const info = adapter.info();
            failures.push(`${info.label}：${info.reason || '不可用'}`);
            if (selected !== 'auto') return errResult('stt_unavailable', `${info.label}不可用：${info.reason}`, { engine: id });
            continue;
          }
          let result;
          if (id === 'local-whisper' || id === 'external-command') {
            const tempWav = join(tmpdir(), `makeit-${id}-clip-${Date.now()}-${Math.floor(Math.random() * 1e6)}.wav`);
            await writeFile(tempWav, converted.wav);
            try {
              result = id === 'local-whisper'
                ? await adapter.transcribe({ audioPath: tempWav, language, timeoutMs, signal: combined })
                : await adapter.transcribe({ inputPath: tempWav, timeoutMs, signal: combined });
            } finally {
              await rm(tempWav, { force: true }).catch(() => {});
            }
          } else {
            result = await adapter.transcribe({ wav: converted.wav, language, providerId, signal: combined });
          }

          if (result.ok) return result;
          failures.push(`${adapter.label}：${result.error}`);
          if (result.code === 'cancelled' || combined.aborted) {
            return errResult('cancelled', '语音识别已取消（超时或被用户中止）', { engine: id });
          }
          // 宿主已显式指定时不静默切走；auto 模式下若宿主识别失败，记录原因并尝试本地兜底（除非空结果/取消）。
          if (selected !== 'auto' || result.code === 'empty_result' || result.code === 'empty_audio') {
            return { ...result, reasonChain: failures };
          }
        }
        return errResult('stt_failed', `语音识别失败：${failures.join('；')}`, { engine: order[0] || 'none', reasonChain: failures });
      } finally {
        await converted.cleanup();
      }
    } catch (error) {
      return errResult('stt_error', `语音转写出现异常：${error?.message || String(error)}`);
    }
  }

  return {
    registerAdapter(adapter) {
      if (!adapter || !adapter.id || typeof adapter.transcribe !== 'function') throw new Error('无效 STT 适配器');
      adapters.set(adapter.id, adapter);
    },
    capabilities,
    transcribeAudio,
  };
}
