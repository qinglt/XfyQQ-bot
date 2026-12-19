// 控制台 / 工具 API 路由（/api/*、/status、/memory、/sessions/*）。
import fs from 'node:fs';
import path from 'node:path';
import { readJsonBody } from '../http-utils.js';
import { clampInt } from '../util.js';
import { readConfigFile } from '../config-store.js';
import { normalizeAdminConfig } from '../system-commands.js';
import { loadSystemPrompt, derivePersonaName } from '../prompt.js';
import { DEFAULT_WAKE_CONFIG } from '../social-v2.js';
import { SocialV2Store } from '../social-v2.js';
import { SocialV1Store } from '../social-v1.js';
import { WakeScheduler } from '../wake-scheduler.js';

/** 控制台展示用的脱敏 key：长 key（≥12 位）显示「前缀 6 位 + … + 末 4 位」，短 key 全圆点。 */
export function maskApiKey(key) {
  const k = String(key ?? '');
  if (!k) return '';
  return k.length >= 12 ? `${k.slice(0, 6)}……${k.slice(-4)}` : '••••••••';
}

export const apiRoutes = [
  {
    method: 'GET',
    path: '/api/simulation',
    handler: async (bridge, req, res, url, sendJson) => {
      sendJson(200, { v1: { enabled: !!bridge.socialV1, mode: bridge.config.socialV1?.mode ?? 'off' }, v2: { enabled: !!bridge.socialV2, mode: bridge.config.socialV2?.mode ?? 'off' } }); return;
    },
  },
  {
    method: 'POST',
    path: '/api/simulation',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      for (const v of ['v1', 'v2']) {
        if (!body[v] || typeof body[v].enabled !== 'boolean' || !['off', v].includes(body[v].mode)) { sendJson(400, { error: '模式参数非法' }); return; }
      }
      const file = bridge._configPath();
      const raw = readConfigFile(file);
      for (const v of ['v1', 'v2']) raw[v === 'v1' ? 'socialV1' : 'socialV2'] = { ...raw[v === 'v1' ? 'socialV1' : 'socialV2'], ...body[v] };
      bridge._writeConfigFile(file, raw);
      bridge.config.socialV1 = raw.socialV1; bridge.config.socialV2 = raw.socialV2;
      clearInterval(bridge.v1LoopTimer);
      if (!body.v1.enabled) { bridge.socialV1?.save(); bridge.socialV1 = null; }
      else { bridge.socialV1 ??= new SocialV1Store(bridge.stateDir, { limits: raw.socialV1.limits }); bridge.v1LoopTimer = setInterval(() => bridge._v1Tick(), 5000); }
      bridge.wakeScheduler?.stop();
      if (!body.v2.enabled) { bridge.socialV2?.save(); bridge.socialV2 = null; bridge.wakeScheduler = null; }
      else {
        bridge.socialV2 ??= new SocialV2Store(bridge.stateDir, { limits: raw.socialV2.limits });
        bridge.wakeScheduler = new WakeScheduler({ store: bridge.socialV2, onWake: (key, reason) => bridge._deliverWakePrompt(key, reason), myName: String(bridge.config.persona?.name ?? ''), proactiveConfig: bridge.config.socialV2 });
        for (const key of bridge.socialV2.keys()) { bridge.wakeScheduler.setupSleepTimer(key); bridge.wakeScheduler.scheduleProactiveCheck(key); }
      }
      sendJson(200, { ok: true }); return;
    },
  },
  {
    method: 'GET',
    path: '/api/runtime',
    handler: async (bridge, req, res, url, sendJson) => {
      sendJson(200, {
        ok: true,
        runtime: {
          ackMessage: bridge.config.ackMessage ?? '',
          sendDelayMs: bridge.config.sendDelayMs ?? 800,
          maxTurnSeconds: bridge.config.maxTurnSeconds ?? 300,
          historyMaxMessages: bridge.config.history?.maxMessages ?? 120,
          historySummarize: bridge.config.history?.summarize !== false,
          internalHost: bridge.internalHost ?? bridge.config.internalHost ?? '127.0.0.1',
          internalPort: bridge.internalPort,
          wsUrl: bridge.config.qq?.wsUrl ?? '',
          httpUrl: bridge.config.qq?.httpUrl ?? '',
          provider: bridge._qqProvider(),
          protocolLabel: bridge._qqProvider() === 'official'
            ? 'QQ 官方机器人 · WebSocket'
            : (bridge.config.qq?.wsUrl ?? bridge.config.qq?.httpUrl ?? ''),
        },
      });
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/runtime',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      const configPath = bridge._configPath();
      try {
        const raw = readConfigFile(configPath);
        // 白名单字段：只接受这几项运行参数（其余需改 config 重启）
        // 先算候选 → 落盘 → 再提交内存（落盘失败内存完全不动）
        const candidate = {};
        if (body.ackMessage !== undefined) candidate.ackMessage = String(body.ackMessage ?? '').slice(0, 200);
        if (Number.isFinite(Number(body.sendDelayMs))) candidate.sendDelayMs = clampInt(Number(body.sendDelayMs), 0, 60000, 800);
        if (Number.isFinite(Number(body.maxTurnSeconds))) candidate.maxTurnSeconds = clampInt(Number(body.maxTurnSeconds), 30, 3600, 300);
        if (Number.isFinite(Number(body.historyMaxMessages))) candidate.historyMaxMessages = clampInt(Number(body.historyMaxMessages), 20, 1000, 120);
        if (typeof body.historySummarize === 'boolean') candidate.historySummarize = body.historySummarize;

        if (candidate.ackMessage !== undefined) raw.ackMessage = candidate.ackMessage;
        if (candidate.sendDelayMs !== undefined) raw.sendDelayMs = candidate.sendDelayMs;
        if (candidate.maxTurnSeconds !== undefined) raw.maxTurnSeconds = candidate.maxTurnSeconds;
        if (candidate.historyMaxMessages !== undefined) raw.history = { ...(raw.history ?? {}), maxMessages: candidate.historyMaxMessages };
        if (candidate.historySummarize !== undefined) raw.history = { ...(raw.history ?? {}), summarize: candidate.historySummarize };

        bridge._writeConfigFile(configPath, raw);
        // 落盘成功 → 提交运行态

        if (candidate.ackMessage !== undefined) bridge.config.ackMessage = candidate.ackMessage;
        if (candidate.sendDelayMs !== undefined) bridge.config.sendDelayMs = candidate.sendDelayMs;
        if (candidate.maxTurnSeconds !== undefined) {
          bridge.config.maxTurnSeconds = candidate.maxTurnSeconds;
          bridge.sessionManager?.applyRuntimeLimits({ maxTurnSeconds: candidate.maxTurnSeconds });
        }
        if (candidate.historyMaxMessages !== undefined) {
          bridge.config.history ??= {};
          bridge.config.history.maxMessages = candidate.historyMaxMessages;
          bridge.sessionManager?.applyRuntimeLimits({ maxMessages: candidate.historyMaxMessages });
        }
        if (candidate.historySummarize !== undefined) {
          bridge.config.history ??= {};
          bridge.config.history.summarize = candidate.historySummarize;
          bridge.sessionManager?.applyRuntimeLimits({ summarize: candidate.historySummarize });
        }
        sendJson(200, { ok: true, note: '已保存并即时生效（已开始的回合不追溯，下一个回合起按新值）' });
      } catch (error) {
        sendJson(400, { ok: false, error: error?.message ?? '写 config 失败（运行态未变更）' });
      }
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/model',
    handler: async (bridge, req, res, url, sendJson) => {
      const m = bridge.config.model ?? {};
      const key = String(m.apiKey ?? '');
      sendJson(200, {
        ok: true,
        model: {
          provider: m.provider ?? 'deepseek',
          model: m.model ?? '',
          baseUrl: m.baseUrl ?? '',
          // 只回传脱敏串（长 key 显示前缀 6 位 + … + 末 4 位），不回传完整 key
          apiKeyMasked: maskApiKey(key),
          hasApiKey: key.length > 0,
          thinkingLevel: m.thinkingLevel ?? 'off',
          maxTokens: m.maxTokens ?? 2048,
        },
        builtins: ['deepseek-flash', 'deepseek-v4-pro'],
      });
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/model',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      const configPath = bridge._configPath();
      try {
        const raw = readConfigFile(configPath);
        raw.model ??= {};
        const m = { ...bridge.config.model };
        // 白名单字段校验
        if (body.provider !== undefined) {
          const p = String(body.provider).trim().replace(/[^a-z0-9_-]/gi, '').slice(0, 40);
          if (!p) throw new Error('provider 非法');
          raw.model.provider = p;
          m.provider = p;
        }
        if (body.model !== undefined) {
          const mid = String(body.model).trim().slice(0, 120);
          if (!mid) throw new Error('model 非法');
          raw.model.model = mid;
          m.model = mid;
        }
        if (body.baseUrl !== undefined) {
          const url = String(body.baseUrl).trim();
          if (url && !/^https?:\/\//.test(url)) throw new Error('baseUrl 必须 http(s)://');
          // 语义明确：baseUrl 传空串 = **显式清空**（不是「保留旧值」）
          raw.model.baseUrl = url;
          m.baseUrl = url;
        }
        let keepApiKey = false;
        if (body.apiKey !== undefined) {
          const key = String(body.apiKey).trim();
          if (key.length > 0) {
            raw.model.apiKey = key;
            m.apiKey = key;
            bridge.knownTokens.add(key); // 新 key 进脱敏名单
          } else {
            // 语义明确：apiKey 传空串 = **保留旧 key**（控制台脱敏提交场景）
            keepApiKey = true;
          }
        }
        if (body.thinkingLevel !== undefined) {
          const level = String(body.thinkingLevel);
          if (!['off', 'minimal', 'low', 'medium', 'high'].includes(level)) throw new Error('thinkingLevel 非法');
          raw.model.thinkingLevel = level;
          m.thinkingLevel = level;
        }
        if (Number.isFinite(Number(body.maxTokens))) {
          raw.model.maxTokens = clampInt(Number(body.maxTokens), 64, 32768, 2048);
          m.maxTokens = raw.model.maxTokens;
        }
        // 先验证新配置可用，再落盘（避免写了配置但模型根本加载不了）
        const { createSessionAgent } = await import('../pi-host.js');
        await createSessionAgent({ modelConfig: m, systemPrompt: '' });
        bridge._writeConfigFile(configPath, raw);

        // 落盘成功 → 提交运行态
        bridge.config.model = m;
        const result = await bridge.sessionManager?.reconfigure({
          modelConfig: {
            baseUrl: m.baseUrl,
            provider: m.provider,
            model: m.model,
            apiKey: m.apiKey || process.env.DEEPSEEK_API_KEY,
            thinkingLevel: m.thinkingLevel,
            maxTokens: m.maxTokens,
            keepApiKey,
          },
          systemPrompt: loadSystemPrompt(bridge.config, bridge.rootDir),
        });
        sendJson(200, {
          ok: true,
          model: { provider: m.provider, model: m.model, baseUrl: m.baseUrl, thinkingLevel: m.thinkingLevel, maxTokens: m.maxTokens },
          note: (result?.pending ? `已保存，${result.pending} 个会话待回合结束生效` : '已保存并生效') + (keepApiKey ? '（API Key 保留原值）' : ''),
          version: result?.version ?? null,
          applied: result?.applied ?? 0,
          pendingSessions: result?.pending ?? 0,
        });
      } catch (error) {
        // 失败必须非 2xx，且运行态完全不变
        sendJson(400, { ok: false, error: error?.message ?? '写 config 失败（运行态未变更）' });
      }
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/socialv2/states',
    handler: async (bridge, req, res, url, sendJson) => {
      if (!bridge.socialV2) {
        sendJson(200, { ok: true, enabled: false, states: [] });
        return;
      }
      const states = bridge.socialV2.keys().map((key) => {
        const s = bridge.socialV2.get(key);
        const t = s.wakeConfig.triggers ?? {};
        const wakeable = t.atMention === true || t.nameMention === true || t.question === true
          || t.poke === true || t.anyMessage === true || Number(t.probability) > 0
          || (Array.isArray(t.keywords) && t.keywords.length > 0)
          || (Array.isArray(t.speakerIds) && t.speakerIds.length > 0);
        return {
          key,
          mode: s.wakeConfig.mode,
          infinite: s.wakeConfig.infinite,
          sleepUntil: s.wakeConfig.sleepUntil,
          hasTimer: s.wakeConfig.infinite === false && s.wakeConfig.sleepUntil > Date.now(),
          wakeable,
          triggers: {
            atMention: t.atMention === true,
            nameMention: t.nameMention === true,
            question: t.question === true,
            poke: t.poke === true,
            anyMessage: t.anyMessage === true,
            keywords: Array.isArray(t.keywords) ? t.keywords.length : 0,
            speakerIds: Array.isArray(t.speakerIds) ? t.speakerIds.length : 0,
            probability: Number(t.probability) || 0,
          },
          unreadCount: s.unread.length,
          noActionCount: s.noActionCount,
          wakeCount: s.wakeCount,
          topics: s.activeTopics.length,
          thoughts: s.pendingThoughts.length,
          impressions: Object.keys(s.memberImpressions).length,
          lastIncomingAt: s.lastIncomingAt,
          lastAiReplyAt: s.lastAiReplyAt,
        };
      });
      sendJson(200, { ok: true, enabled: true, states });
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/socialv2/wake',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      const r = bridge.manualWake(String(body?.sessionKey ?? ''), String(body?.reason ?? 'manual'));
      sendJson(r.status ?? 200, { ok: r.woke === true, ...r });
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/socialv2/state',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = String(url.searchParams.get('key') ?? '');
      if (!bridge.socialV2 || !bridge.socialV2.has(key)) {
        sendJson(404, { ok: false, error: '会话无二代状态' });
        return;
      }
      const s = bridge.socialV2.get(key);
      sendJson(200, {
        ok: true,
        key,
        lastConsoleAction: s.lastConsoleAction ?? null,
        wakeConfig: s.wakeConfig,
        initialPrompt: s.initialPrompt ?? '',
        unread: s.unread.map(({ seq, sender, userId, text, time, messageId, atMe, questionToMe }) => ({ seq, sender, userId, text, time, messageId, atMe, questionToMe })),
        recentMessages: s.recentMessages.slice(-30).map(({ seq, sender, text, time, messageId }) => ({ seq, sender, text, time, messageId })),
        memory: bridge.socialV2.formatMemory(key),
        lastReadThroughSeq: s.lastReadThroughSeq,
        noActionCount: s.noActionCount,
        wakeCount: s.wakeCount,
      });
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/socialv2/config',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      const key = String(body?.sessionKey ?? '');
      if (!bridge.socialV2 || !bridge.socialV2.has(key)) {
        sendJson(404, { ok: false, error: '会话无二代状态' });
        return;
      }
      const s = bridge.socialV2.get(key);
      if (body?.wakeConfig && typeof body.wakeConfig === 'object') {
        const c = body.wakeConfig;
        const t = c.triggers;
        if (Array.isArray(c) || (c.mode !== undefined && !['active', 'diving'].includes(c.mode)) ||
            (c.infinite !== undefined && typeof c.infinite !== 'boolean') ||
            (c.batchWindowMs !== undefined && (!Number.isFinite(c.batchWindowMs) || c.batchWindowMs < 0 || c.batchWindowMs > 60000)) ||
            (t !== undefined && (!t || typeof t !== 'object' || Array.isArray(t) ||
              ['atMention', 'nameMention', 'question', 'poke', 'anyMessage'].some(k => t[k] !== undefined && typeof t[k] !== 'boolean') ||
              ['keywords', 'speakerIds'].some(k => t[k] !== undefined && (!Array.isArray(t[k]) || t[k].some(v => typeof v !== 'string'))) ||
              (t.probability !== undefined && (!Number.isFinite(t.probability) || t.probability < 0 || t.probability > 1))))) {
          sendJson(400, { error: '唤醒配置字段类型或范围非法' }); return;
        }
        if (body.wakeConfig.infinite === false && (!Number.isFinite(body.wakeConfig.sleepUntil) || body.wakeConfig.sleepUntil <= Date.now())) {
          sendJson(400, { error: '定时唤醒必须是未来时间' }); return;
        }
        const candidate = {
          ...s.wakeConfig,
          ...body.wakeConfig,
          triggers: { ...s.wakeConfig.triggers, ...(body.wakeConfig.triggers ?? {}) },
        };
        // 控制台设定的睡眠同样受「最短/最长睡眠」硬钳制
        if (Number.isFinite(Number(body.wakeConfig.sleepUntil)) && Number(body.wakeConfig.sleepUntil) > 0) {
          const { until, clamped } = bridge._clampSleepUntil(Number(body.wakeConfig.sleepUntil));
          candidate.sleepUntil = until;
          if (clamped) body.__clampNote = `睡眠时长已调整为${clamped}`;
        }
        const previousWake = s.wakeConfig;
        const previousAction = s.lastConsoleAction;
        s.wakeConfig = candidate;
        s.lastConsoleAction = { at: Date.now(), text: s.wakeConfig.infinite === false ? '已设定定时唤醒' : '已更新配置；当前无定时任务' };
        const saved = bridge.socialV2.save();
        if (!saved) {
          s.wakeConfig = previousWake;
          s.lastConsoleAction = previousAction;
          sendJson(500, { ok: false, error: '保存二代状态失败（磁盘写入失败），运行态未提交' });
          return;
        }
        if (s.wakeConfig.infinite === false) bridge.wakeScheduler?.setupSleepTimer(key);
        else bridge.wakeScheduler?.clearSleepTimer(key);
        sendJson(200, { ok: true, wakeConfig: s.wakeConfig, note: body.__clampNote ?? undefined });
        return;
      }
      sendJson(200, { ok: true, wakeConfig: s.wakeConfig });
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/socialv2/initial-prompt',
    handler: async (bridge, req, res, url, sendJson) => {
      // 会话初始提示词：预写圈子背景/氛围/忌讳，下次首次唤醒注入一次
      const body = await readJsonBody(req);
      const key = String(body?.sessionKey ?? '');
      if (!bridge.socialV2 || !bridge.socialV2.has(key)) {
        sendJson(404, { ok: false, error: '会话无二代状态' });
        return;
      }
      const s = bridge.socialV2.get(key);
      const text = String(body?.initialPrompt ?? '').trim().slice(0, 2000);
      const prevPrompt = s.initialPrompt;
      const prevBootstrap = s.bootstrapSent;
      s.initialPrompt = text;
      if (text) s.bootstrapSent = false; // 有新背景 → 下次唤醒重新注入
      s.lastConsoleAction = { at: Date.now(), text: text ? '已更新会话初始提示词' : '已清空会话初始提示词' };
      // 持久化失败必须是非 2xx，且不提交运行态（内存与文件保持一致）
      if (!bridge.socialV2.save()) {
        s.initialPrompt = prevPrompt;
        s.bootstrapSent = prevBootstrap;
        sendJson(500, { ok: false, error: '保存二代状态失败（磁盘写入失败），运行态未提交' });
        return;
      }
      sendJson(200, { ok: true, initialPrompt: s.initialPrompt });
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/socialv2/initial-prompt',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = String(new URL(req.url ?? '/', 'http://localhost').searchParams.get('key') ?? '');
      if (!bridge.socialV2 || !bridge.socialV2.has(key)) {
        sendJson(404, { ok: false, error: '会话无二代状态' });
        return;
      }
      sendJson(200, { ok: true, initialPrompt: bridge.socialV2.get(key).initialPrompt ?? '' });
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/socialv2/activity',
    handler: async (bridge, req, res, url, sendJson) => {
      sendJson(200, { ok: true, activity: bridge.v2Activity.slice(-100).reverse() });
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/socialv2/schedule',
    handler: async (bridge, req, res, url, sendJson) => {
      if (!bridge.socialV2) {
        sendJson(200, { ok: false, enabled: false });
        return;
      }
      const L = bridge.socialV2.limits;
      sendJson(200, {
        ok: true,
        schedule: {
          proactiveMinMs: bridge.config.socialV2?.proactiveMinMs ?? 30 * 60 * 1000,
          proactiveMaxMs: bridge.config.socialV2?.proactiveMaxMs ?? 90 * 60 * 1000,
          sleepMinMs: bridge.config.socialV2?.sleepMinMs ?? 60 * 1000,
          sleepMaxMs: bridge.config.socialV2?.sleepMaxMs ?? 120 * 60 * 1000,
          batchWindowMs: bridge.config.socialV2?.batchWindowMs ?? DEFAULT_WAKE_CONFIG.batchWindowMs,
          burstMaxMessages: L.burstMaxMessages,
          // 分档唤醒限频
          maxWakePerMinute: L.maxWakePerMinute,
          maxWakePerHour: L.maxWakePerHour,
          maxDirectWakePerMinute: L.maxDirectWakePerMinute,
          maxDirectWakePerHour: L.maxDirectWakePerHour,
          maxFollowUpWakePerMinute: L.maxFollowUpWakePerMinute,
          maxFollowUpWakePerHour: L.maxFollowUpWakePerHour,
          maxProactiveWakePerMinute: L.maxProactiveWakePerMinute,
          maxProactiveWakePerHour: L.maxProactiveWakePerHour,
          followUpWindowMs: L.followUpWindowMs,
          staleChatMs: L.staleChatMs,
          maxSendPerMinute: L.maxSendPerMinute,
          maxSendPerHour: L.maxSendPerHour,
        },
      });
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/socialv2/schedule',
    handler: async (bridge, req, res, url, sendJson) => {
      if (!bridge.socialV2) {
        sendJson(400, { ok: false, error: '二代仿真未启用' });
        return;
      }
      const body = await readJsonBody(req);
      const configPath = bridge._configPath();
      try {
        const raw = readConfigFile(configPath);
        raw.socialV2 ??= {};
        // 运行态即时生效（限频在 store.limits 上）
        const L = bridge.socialV2.limits;
        const numFields = [
          ['batchWindowMs', 1000, 60000],
          ['proactiveMinMs', 5 * 60 * 1000, 24 * 3600 * 1000],
          ['proactiveMaxMs', 5 * 60 * 1000, 24 * 3600 * 1000],
          ['sleepMinMs', 30 * 1000, 24 * 3600 * 1000],
          ['sleepMaxMs', 30 * 1000, 24 * 3600 * 1000],
        ];
        // 先算出**候选值**，落盘成功后才提交内存（内存与文件不得分叉）
        const candidate = {};
        for (const [field, min, max] of numFields) {
          if (Number.isFinite(Number(body[field]))) {
            candidate[field] = clampInt(Number(body[field]), min, max, min);
          }
        }
        // 最小值不得大于最大值（否则「最短/最长睡眠」互相矛盾）
        const curMin = candidate.sleepMinMs ?? Number(raw.socialV2.sleepMinMs ?? bridge.config.socialV2?.sleepMinMs ?? 60 * 1000);
        const curMax = candidate.sleepMaxMs ?? Number(raw.socialV2.sleepMaxMs ?? bridge.config.socialV2?.sleepMaxMs ?? 120 * 60 * 1000);
        if (curMin > curMax) {
          sendJson(400, { ok: false, error: '睡眠最短时间不得大于最长时间' });
          return;
        }
        const proMin = candidate.proactiveMinMs ?? Number(raw.socialV2.proactiveMinMs ?? bridge.config.socialV2?.proactiveMinMs ?? 30 * 60 * 1000);
        const proMax = candidate.proactiveMaxMs ?? Number(raw.socialV2.proactiveMaxMs ?? bridge.config.socialV2?.proactiveMaxMs ?? 90 * 60 * 1000);
        if (proMin > proMax) {
          sendJson(400, { ok: false, error: '巡逻最短间隔不得大于最长间隔' });
          return;
        }
        const limitCandidate = {};
        for (const f of ['maxWakePerMinute', 'maxWakePerHour', 'maxSendPerMinute', 'maxSendPerHour', 'burstMaxMessages',
          'maxDirectWakePerMinute', 'maxDirectWakePerHour', 'maxFollowUpWakePerMinute', 'maxFollowUpWakePerHour',
          'maxProactiveWakePerMinute', 'maxProactiveWakePerHour']) {
          if (Number.isFinite(Number(body[f]))) {
            limitCandidate[f] = clampInt(Number(body[f]), 1, 1000, L[f] ?? 1);
          }
        }
        // 落盘（原子写）——失败则内存完全不动
        raw.socialV2 = { ...raw.socialV2, ...candidate, limits: { ...(raw.socialV2.limits ?? {}), ...limitCandidate } };
        bridge._writeConfigFile(configPath, raw);
        // 提交运行态
        bridge.config.socialV2 = { ...(bridge.config.socialV2 ?? {}), ...candidate, limits: { ...(bridge.config.socialV2?.limits ?? {}), ...limitCandidate } };
        // 调度器持有 proactiveConfig 引用：上面是整对象替换，必须同步，否则巡逻间隔改动不生效
        if (bridge.wakeScheduler) bridge.wakeScheduler.proactiveConfig = bridge.config.socialV2;
        for (const [k, v] of Object.entries(limitCandidate)) L[k] = v;
        for (const key of bridge.socialV2.keys()) {
          if (candidate.batchWindowMs !== undefined) bridge.socialV2.get(key).wakeConfig.batchWindowMs = candidate.batchWindowMs;
          bridge.wakeScheduler.scheduleProactiveCheck(key);
        }
        bridge.socialV2.save();
        sendJson(200, { ok: true, schedule: raw.socialV2, limits: L });
      } catch (error) {
        sendJson(500, { ok: false, error: error?.message ?? '写 config 失败（运行态未变更）' });
      }
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/socialv2/memory',
    handler: async (bridge, req, res, url, sendJson) => {
      // 记忆编辑（控制台）：append / remove / clear
      const body = await readJsonBody(req);
      const key = String(body?.sessionKey ?? '');
      if (!bridge.socialV2 || !bridge.socialV2.has(key)) {
        sendJson(404, { ok: false, error: '会话无二代状态' });
        return;
      }
      const action = String(body?.action ?? 'append');
      let result;
      if (action === 'append') result = bridge.socialV2.appendMemory(key, body);
      else if (action === 'remove') result = bridge.socialV2.removeMemory(key, body);
      else if (action === 'clear') result = bridge.socialV2.clearMemory(key, body);
      else result = { ok: false, error: `未知 action: ${action}` };
      if (result.ok) bridge.socialV2.save();
      sendJson(result.ok ? 200 : 400, { ok: result.ok, error: result.error, memory: bridge.socialV2.formatMemory(key) });
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/socialv2/reset',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      const key = String(body?.sessionKey ?? '');
      if (!bridge.socialV2) {
        sendJson(400, { ok: false, error: '二代仿真未启用' });
        return;
      }
      const rt = bridge.wakeScheduler?._runtime(key);
      if (rt) {
        for (const h of rt.timers.values()) clearTimeout(h);
        if (rt.batchHandle) clearTimeout(rt.batchHandle);
        bridge.wakeScheduler.runtimes.delete(key);
      }
      const had = bridge.socialV2.delete(key);
      bridge.socialV2.save();
      bridge._v2Log(key, '控制台重置二代状态');
      sendJson(200, { ok: true, had });
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/socialv1/states',
    handler: async (bridge, req, res, url, sendJson) => {
      if (!bridge.socialV1) {
        sendJson(200, { ok: true, enabled: false, states: [], pendingSummaries: {} });
        return;
      }
      const states = [];
      const pendingSummaries = {};
      const keys = new Set([...bridge.socialV1.states.keys(), ...bridge.socialV1.recentMessages.keys()]);
      for (const key of keys) {
        const st = bridge.socialV1.state(key);
        states.push({
          key,
          phase: st.phase,
          lastActiveMessageAt: st.lastActiveMessageAt || null,
          activeDeadlineAt: st.activeDeadlineAt || null,
          lastAiReplyAt: st.lastAiReplyAt || null,
          activeEnteredAt: st.activeEnteredAt || null,
        });
        const entry = bridge.socialV1.pendingSummaries.get(key);
        pendingSummaries[key] = entry ? entry.items.length : 0;
      }
      sendJson(200, { ok: true, enabled: true, states, pendingSummaries, config: bridge.socialV1.limits });
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/socialv1/config',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      if (!bridge.socialV1) {
        sendJson(400, { ok: false, error: '一代仿真未启用' });
        return;
      }
      const configPath = bridge._configPath();
      try {
        const raw = readConfigFile(configPath);
        raw.socialV1 ??= {};
        const clean = {};
        for (const [f, min, max] of [['triggerProbability',0,1],['skipProbability',0,1],['idleRetryProbability',0,1],['contextWindow',1,100],['idleWindowMs',1000,86400000],['maxReplyChars',1,4000]]) {
          if (body[f] !== undefined) { if (!Number.isFinite(Number(body[f]))) throw new Error(f + ' 非法'); clean[f] = Math.min(max, Math.max(min, Number(body[f]))); }
        }
        if (Array.isArray(body.mustReplyKeywords)) clean.mustReplyKeywords = body.mustReplyKeywords.map(x => String(x).slice(0,40)).slice(0,30);
        Object.assign(body, clean);
        raw.socialV1.limits = { ...raw.socialV1.limits, ...clean };
        // 先落盘再提交内存（写失败则运行态不变）
        bridge._writeConfigFile(configPath, raw);
        // 运行态即时生效（只接受白名单数值字段）
        const L = bridge.socialV1.limits;
        const numFields = ['triggerProbability', 'skipProbability', 'contextWindow', 'idleWindowMs', 'idleRetryProbability', 'maxReplyChars'];
        for (const f of numFields) {
          if (Number.isFinite(Number(body[f]))) L[f] = Number(body[f]);
        }
        if (Array.isArray(body.mustReplyKeywords)) {
          L.mustReplyKeywords = body.mustReplyKeywords.map((x) => String(x).slice(0, 40)).slice(0, 30);
        }
        sendJson(200, { ok: true, config: L });
      } catch (error) {
        sendJson(500, { ok: false, error: error?.message ?? '写 config 失败（运行态未变更）' });
      }
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/socialv1/activity',
    handler: async (bridge, req, res, url, sendJson) => {
      sendJson(200, { ok: true, activity: bridge.v1Activity.slice(-100).reverse() });
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/socialv1/state',
    handler: async (bridge, req, res, url, sendJson) => {
      // 手动设相位（对齐旧版 /api/social/state）
      const body = await readJsonBody(req);
      const key = String(body?.sessionKey ?? '');
      const phase = String(body?.phase ?? '');
      if (!bridge.socialV1) {
        sendJson(400, { ok: false, error: '一代仿真未启用' });
        return;
      }
      if (!['idle', 'active'].includes(phase)) {
        sendJson(400, { ok: false, error: 'phase 只支持 idle | active' });
        return;
      }
      if (phase === 'active') {
        bridge.socialV1.enterActive(key);
      } else {
        bridge.socialV1.leaveActive(key);
      }
      bridge.socialV1.save();
      bridge._v1Log(key, `控制台手动设相位 → ${phase}`);
      sendJson(200, { ok: true, phase });
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/socialv1/flush',
    handler: async (bridge, req, res, url, sendJson) => {
      // 立刻投喂观望期攒的摘要（对齐旧版 /api/social/flush）
      const body = await readJsonBody(req);
      const key = String(body?.sessionKey ?? '');
      if (!bridge.socialV1) {
        sendJson(400, { ok: false, error: '一代仿真未启用' });
        return;
      }
      if (!bridge.socialV1.hasSummaries(key)) {
        sendJson(200, { ok: false, error: '该会话没有待投喂的摘要' });
        return;
      }
      const seen = bridge.socialV1.drainSummaries(key);
      bridge._enqueueV1Turn(key, bridge._buildBatchPromptV1(key, seen, true), []);
      bridge._v1Log(key, `控制台手动投喂 ${seen.length} 条摘要`);
      sendJson(200, { ok: true, fed: seen.length });
      return;
    },
  },
  {
    method: 'GET',
    path: '/status',
    handler: async (bridge, req, res, url, sendJson) => {
      sendJson(200, {
        running: bridge.running,
        myQQId: bridge.myQQId,
        myQQName: bridge.myQQName,
        provider: bridge._qqProvider(),
        sessions: bridge.sessionManager ? [...bridge.sessionManager.agents.keys()] : [],
        sessionBusy: bridge.sessionManager ? Object.fromEntries([...bridge.sessionManager.agents.entries()].map(([k, a]) => [k, a.isBusy()])) : {},
        ledger: bridge.ledger.total,
        memory: bridge.memoryPool ? { count: bridge.memoryPool.count() } : null,
        model: {
          provider: bridge.config.model?.provider,
          model: bridge.config.model?.model,
          baseUrl: bridge.config.model?.baseUrl,
        },
        connected: bridge.bot?.connected ?? false,
        connection: {
          provider: bridge._qqProvider(),
          state: bridge.bot?.connectionState ?? 'idle',
          lastError: bridge.bot?.lastError ?? '',
          lastErrorAt: bridge.bot?.lastErrorAt ?? 0,
          wsUrl: bridge.config.qq?.wsUrl ?? '',
          gatewayUrl: bridge.bot?.wsUrl ?? '',
        },
        simulation: {
          v2: bridge.socialV2 ? { enabled: true, mode: bridge.config.socialV2?.mode ?? 'off' } : { enabled: false, mode: null },
          v1: bridge.socialV1 ? { enabled: true, mode: bridge.config.socialV1?.mode ?? 'off' } : { enabled: false, mode: null },
        },
      });
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/tokens/summary',
    handler: async (bridge, req, res, url, sendJson) => {
      const limit = clampInt(Number(url.searchParams.get('limit')) || 200, 1, 500);
      sendJson(200, bridge.ledger.summary({ limit }));
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/tokens/series',
    handler: async (bridge, req, res, url, sendJson) => {
      const hours = clampInt(Number(url.searchParams.get('hours')) || 24, 1, 24 * 90);
      const buckets = clampInt(Number(url.searchParams.get('buckets')) || 48, 6, 120);
      sendJson(200, bridge.ledger.series({ hours, maxBuckets: buckets }));
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/tokens/daily',
    handler: async (bridge, req, res, url, sendJson) => {
      const days = clampInt(Number(url.searchParams.get('days')) || 7, 1, 180);
      sendJson(200, bridge.ledger.daily({ days }));
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/persona',
    handler: async (bridge, req, res, url, sendJson) => {
      const { file, content } = bridge._readPersonaFile();
      sendJson(200, { ok: true, file, content });
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/persona',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      const content = String(body?.content ?? '');
      const r = bridge._writePersonaFile(content);
      if (!r.ok) {
        // 写盘失败必须是非 2xx，不能「ok:false 但 HTTP 200」
        sendJson(500, { ok: false, error: `人设文件写入失败：${r.error}` });
        return;
      }
      // 层3 防复发：人设以文件为唯一来源——清空 config.json 里的 inline 值（非空时它优先级高于文件）
      try {
        const configPath = bridge._configPath();
        const raw = readConfigFile(configPath);
        if (String(raw.persona?.systemPrompt ?? '').trim()) {
          raw.persona.systemPrompt = '';
          bridge._writeConfigFile(configPath, raw);
          bridge.config.persona.systemPrompt = '';
        }
      } catch {
        // inline 清理失败不阻塞保存（下次 loadSystemPrompt 仍以文件为准）
      }
      // 热生效不再全局等待所有会话 idle。
      //   传入**解析后**的人设（空文件 → loadSystemPrompt 走默认兜底，永远非空），
      //   避免「保存成功却仍是旧人设」的空 trim 拒绝路径。
      const resolved = loadSystemPrompt(bridge.config, bridge.rootDir);
      try {
        const result = await bridge.sessionManager?.reconfigure({ systemPrompt: resolved });
        sendJson(200, {
          ok: true,
          note: result?.pending ? `已保存，${result.pending} 个会话待回合结束生效` : '已保存并生效（历史会话保留，人设已替换）',
          version: result?.version ?? null,
          applied: result?.applied ?? 0,
          pendingSessions: result?.pending ?? 0,
        });
      } catch (error) {
        // reconfigure 失败时文件已保存——下次重启或重建会话仍会生效
        sendJson(200, { ok: true, note: `已保存；即时生效失败（${error?.message ?? error}），新会话将使用新人设` });
      }
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/personas',
    handler: async (bridge, req, res, url, sendJson) => {
      sendJson(200, {
        ok: true,
        active: bridge._personaFileRel(),
        name: String(bridge.config.persona?.name ?? ''),
        personas: bridge._listPersonas(),
      });
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/personas/switch',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      const target = bridge._resolvePersonaFile(body?.file);
      if (!target) {
        sendJson(400, { ok: false, error: '人格文件不存在或路径不合法（仅支持 roles/ 下的 .md 文件）' });
        return;
      }
      let content = '';
      try {
        content = fs.readFileSync(target.path, 'utf8');
      } catch (error) {
        sendJson(500, { ok: false, error: `读取人格文件失败：${error?.message ?? error}` });
        return;
      }
      if (!content.trim()) {
        sendJson(400, { ok: false, error: '人格文件为空，无法切换' });
        return;
      }
      const name = derivePersonaName(content, path.basename(target.path));
      const configPath = bridge._configPath();
      try {
        const raw = readConfigFile(configPath);
        raw.persona = { ...(raw.persona ?? {}), systemPrompt: '', systemPromptFile: target.file, name };
        bridge._writeConfigFile(configPath, raw);
      } catch (error) {
        sendJson(500, { ok: false, error: `写入配置失败：${error?.message ?? error}` });
        return;
      }
      // 落盘成功 → 提交运行态
      bridge.config.persona = { ...(bridge.config.persona ?? {}), systemPrompt: '', systemPromptFile: target.file, name };
      if (bridge.wakeScheduler) bridge.wakeScheduler.myName = name;
      const resolved = loadSystemPrompt(bridge.config, bridge.rootDir);
      try {
        const result = await bridge.sessionManager?.reconfigure({ systemPrompt: resolved });
        sendJson(200, {
          ok: true,
          file: target.file,
          name,
          note: result?.pending ? `已切换为「${name}」，${result.pending} 个会话待回合结束生效` : `已切换为「${name}」并即时生效（历史会话保留）`,
          version: result?.version ?? null,
          applied: result?.applied ?? 0,
          pendingSessions: result?.pending ?? 0,
        });
      } catch (error) {
        // 配置已落盘：即使即时重建失败，新会话/重启后仍使用新人格
        sendJson(200, { ok: true, file: target.file, name, note: `已切换为「${name}」；即时生效失败（${error?.message ?? error}），新会话将使用新人格` });
      }
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/whitelist',
    handler: async (bridge, req, res, url, sendJson) => {
      sendJson(200, {
        ok: true,
        allow: { ...(bridge.config.allow ?? {}) },
        deny: { ...(bridge.config.deny ?? {}) },
      });
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/whitelist',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      const r = bridge._writeWhitelist(body);
      if (!r.ok) {
        sendJson(400, { ok: false, error: r.error });
        return;
      }
      sendJson(200, { ok: true });
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/admin',
    handler: async (bridge, req, res, url, sendJson) => {
      const admin = normalizeAdminConfig(bridge.config.admin);
      sendJson(200, { ok: true, users: admin.users, sessions: admin.sessions });
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.users)) {
        sendJson(400, { ok: false, error: 'users 必须是数组' });
        return;
      }
      const r = bridge._writeAdminUsers(body.users);
      if (!r.ok) {
        sendJson(400, { ok: false, error: r.error });
        return;
      }
      sendJson(200, { ok: true, users: r.users, sessions: r.sessions });
      return;
    },
  },
  {
    method: 'GET',
    path: '/memory',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = url.searchParams.get('session');
      sendJson(200, {
        ok: true,
        records: bridge.memoryPool ? bridge.memoryPool.listRecords(key ? { namespace: key } : {}) : [],
      });
      return;
    },
  },
  {
    method: 'DELETE',
    path: '/memory',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = url.searchParams.get('session');
      const removed = bridge.memoryPool ? bridge.memoryPool.clear(key ?? null) : 0;
      bridge.saveMemory();
      sendJson(200, { ok: true, removed });
      return;
    },
  },
  {
    method: 'POST',
    path: '/sessions/abort',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      const key = String(body?.sessionKey ?? '');
      const agent = bridge.sessionManager?.has(key) ? await bridge.sessionManager.get(key) : null;
      if (!agent) {
        sendJson(404, { ok: false, error: '会话不存在' });
        return;
      }
      if (!agent.isBusy()) {
        sendJson(200, { ok: true, aborted: false, note: '会话空闲，无需中断' });
        return;
      }
      agent.abort();
      sendJson(200, { ok: true, aborted: true });
      return;
    },
  },
  {
    method: 'POST',
    path: '/sessions/retire',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      const key = String(body?.sessionKey ?? '');
      if (!key) {
        sendJson(400, { error: 'sessionKey 必填' });
        return;
      }
      await bridge.sessionManager.retire(key);
      bridge.sessionRuntime.delete(key);
      sendJson(200, { retired: key });
      return;
    },
  },
  {
    method: 'GET',
    path: '/api/apipool',
    handler: async (bridge, req, res, url, sendJson) => {
      sendJson(200, { rules: bridge.apiPool.list(), logs: bridge.apiPool.logs });
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/apipool/save',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      try {
        const rule = bridge.apiPool.saveRule(body?.rule ?? body);
        bridge._registerApiRuleSecrets(bridge.apiPool.get(rule.id));
        sendJson(200, { ok: true, rule, rules: bridge.apiPool.list() });
      } catch (error) {
        sendJson(400, { ok: false, error: error?.message ?? '保存失败' });
      }
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/apipool/toggle',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      try {
        const rule = bridge.apiPool.toggle(body?.id, body?.enabled);
        sendJson(200, { ok: true, rule, rules: bridge.apiPool.list() });
      } catch (error) {
        sendJson(400, { ok: false, error: error?.message ?? '操作失败' });
      }
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/apipool/delete',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      try {
        bridge.apiPool.deleteRule(body?.id);
        sendJson(200, { ok: true, rules: bridge.apiPool.list() });
      } catch (error) {
        sendJson(400, { ok: false, error: error?.message ?? '删除失败' });
      }
      return;
    },
  },
  {
    method: 'POST',
    path: '/api/apipool/test',
    handler: async (bridge, req, res, url, sendJson) => {
      const body = await readJsonBody(req);
      const draft = body?.rule && typeof body.rule === 'object' && !Array.isArray(body.rule)
        ? body.rule
        : (body?.id ? bridge.apiPool.get(String(body.id)) : null);
      if (!draft) { sendJson(400, { ok: false, error: '缺少测试规则' }); return; }
      const vars = {
        text: String(body?.text ?? ''),
        keyword: String(body?.keyword ?? ''),
        rest: String(body?.rest ?? ''),
        sender: String(body?.sender ?? '测试用户'),
        userId: String(body?.userId ?? '10001'),
        groupId: String(body?.groupId ?? ''),
        sessionKey: String(body?.sessionKey ?? 'p10001'),
        messageId: '',
      };
      try {
        const result = await bridge.apiPool.test(draft, vars);
        sendJson(200, result);
      } catch (error) {
        sendJson(400, { ok: false, error: error?.message ?? '测试失败' });
      }
      return;
    },
  },
];
