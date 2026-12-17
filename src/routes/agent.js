// 内部 Agent 工具回调路由（/agent/*）：QQ 工具与模型回合交互，需要双请求头鉴权。
import { readJsonBody } from '../http-utils.js';
import { clampInt, sleep } from '../util.js';
import { planBurst } from '../burst.js';

export const agentRoutes = [
  {
    method: 'GET',
    path: '/agent/unread',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = bridge._currentSessionKey(req);
      const afterSeq = Number(url.searchParams.get('afterSeq') ?? 0) || 0;
      const limit = clampInt(Number(url.searchParams.get('limit') ?? 0), 0, 200, 0);
      const result = bridge._takeUnreadForModel(key, { afterSeq, limit });
      sendJson(200, result);
      return;
    },
  },
  {
    method: 'GET',
    path: '/agent/history',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = bridge._currentSessionKey(req);
      const count = clampInt(Number(url.searchParams.get('count') ?? 20), 1, 50);
      if (!key.startsWith('g')) {
        sendJson(200, { messages: [] });
        return;
      }
      if (bridge._qqProvider() === 'official') {
        // 官方没有群历史消息接口：只用本地实际收到过的消息（受“接收所有消息”权限影响）。
        sendJson(200, { messages: bridge._localHistory(key, count) });
        return;
      }
      try {
        const messages = await bridge.bot.getGroupHistory(key.slice(1), count);
        sendJson(200, { messages });
      } catch (error) {
        sendJson(502, { error: error?.message ?? 'get_group_msg_history 失败' });
      }
      return;
    },
  },
  {
    method: 'POST',
    path: '/agent/send',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = bridge._currentSessionKey(req);
      if (!bridge._sessionSendable(key)) {
        sendJson(403, { error: key ? `会话 ${key} 不在发送白名单内` : '会话上下文缺失（x-qq-session 未设置）' });
        return;
      }
      const body = await readJsonBody(req);
      const messages = Array.isArray(body?.messages) ? body.messages : [String(body?.messages ?? '')];
      const count = Math.min(messages.length, 10);
      // 统一出站闸门（SILENT / 退场话 / 脱敏）。
      // 过滤**先于**额度预占：被拦下的条目不占额度，未发送路径必须回滚。
      const prepared = [];
      const blocked = [];
      for (const t of messages.slice(0, 10)) {
        const guard = bridge._guardOutbound(t);
        if (!guard.ok) { blocked.push({ text: String(t).slice(0, 40), reason: guard.blocked }); continue; }
        prepared.push(guard.text);
      }
      if (prepared.length === 0) {
        sendJson(200, { sent: [], blocked, note: blocked.length > 0 ? '内容被出站策略拦截（沉默标记/退场话/过程旁白/空内容）' : '[SILENT]' });
        return;
      }
      // S4：限频预占（与 burst 同一套账本），失败 429——单发不能绕过 maxSendPerMinute/Hour
      let reserved = 0;
      if (bridge._sendBudget()) {
        const gate = bridge._sendBudget().reserveSendSlots(key, prepared.length);
        if (!gate.ok) {
          sendJson(429, { error: '发送限频', retryAfterMs: gate.retryAfterMs });
          return;
        }
        reserved = prepared.length;
      }
      const sent = [];
      let failed = false;
      for (const text of prepared) {
        try {
          const res = await bridge._sendToSession(key, text, undefined, { reserved: true });
          if (res?.blocked) { blocked.push({ text: text.slice(0, 40), reason: res.blocked }); continue; }
          sent.push(text);
          bridge._recordSendReceipt(key, text);
        } catch (error) {
          failed = true;
          break;
        }
        if (bridge.config.sendDelayMs > 0) await sleep(bridge.config.sendDelayMs);
      }
      if ((failed || sent.length < prepared.length) && bridge._sendBudget()) {
        // 按实际未发送数回滚
        bridge._sendBudget().releaseSendSlots(key, prepared.length - sent.length);
      }
      sendJson(failed ? 502 : 200, failed ? { error: 'QQ 发送失败', sent, blocked } : { sent, blocked });
      return;
    },
  },
  {
    method: 'POST',
    path: '/agent/reply',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = bridge._currentSessionKey(req);
      if (!bridge._sessionSendable(key)) {
        sendJson(403, { error: key ? `会话 ${key} 不在发送白名单内` : '会话上下文缺失（x-qq-session 未设置）' });
        return;
      }
      const body = await readJsonBody(req);
      // 统一出站闸门——引用回复同样不许发沉默标记/退场话
      const guard = bridge._guardOutbound(body?.text ?? '');
      if (!guard.ok) {
        sendJson(200, { sent: false, blocked: guard.blocked, note: '内容被出站策略拦截（沉默标记/退场话/过程旁白/空内容）' });
        return;
      }
      const messageId = String(body?.messageId ?? '').trim();
      try {
        const res = await bridge._sendToSession(key, guard.text, messageId);
        if (res?.blocked) {
          sendJson(200, { sent: false, blocked: res.blocked, note: '内容被出站策略拦截（沉默标记/退场话/过程旁白）' });
          return;
        }
      } catch (error) {
        // 限频（429）与其它失败区分开——前端要能区分「等一会」和「坏了」
        sendJson(error?.status ?? 502, { error: error?.message ?? 'QQ 发送失败' });
        return;
      }
      bridge._recordSendReceipt(key, guard.text);
      sendJson(200, { sent: true, text: guard.text });
      return;
    },
  },
  {
    method: 'POST',
    path: '/agent/wait',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = bridge._currentSessionKey(req);
      const body = await readJsonBody(req);
      // 睡前观察（对齐原版长轮询）：AI 回合内挂 wait 等新消息，消息到达立即返回、超时返回空。
      // 观察总时长预算（复刻原版 15 分钟租约的自由度）：每回合 waitBudgetMs=12 分钟，
      // 每次 wait 按实际等待时长扣减；轮数不限——短观察可以多轮，预算用完立即返回空。
      // （等待时间占用回合时长，maxTurnSeconds 需相应放宽。）
      const runtime = bridge._runtimeFor(key);
      if (runtime.waitBudgetMs === undefined) runtime.waitBudgetMs = 12 * 60 * 1000; // 兜底（正常由回合开始初始化）
      const timeoutSeconds = clampInt(Number(body?.timeoutSeconds ?? 300), 1, 600);
      // 单次等待不超过剩余预算（截断到秒）——预算见底时也允许最后一小段观察
      const effectiveSeconds = Math.max(1, Math.min(timeoutSeconds, Math.floor(runtime.waitBudgetMs / 1000)));
      if (runtime.waitBudgetMs <= 0) {
        sendJson(200, { messages: [], waitBudgetLeftMs: 0, note: '本回合观察时间预算已用完，请用 qq_set_wake_config 收尾' });
        return;
      }
      // 静默窗：收到消息后再静默 8s 才返回（对方连发多条时不抢答）；0 = 立即返回
      const quietMs = clampInt(Number(body?.quietMs ?? 8000), 0, 60000);
      const waitStart = Date.now();
      const raw = await bridge._waitForMessages(key, effectiveSeconds, quietMs);
      runtime.waitBudgetMs -= (Date.now() - waitStart);
      // F2：观察结果带相对时间与指向标注（模型要知道这条消息有多新、是不是在叫它）
      runtime.responseSeqs = raw.map(m => m.seq).filter(Number.isFinite);
      const messages = raw.map((m) => (bridge.socialV2 ? bridge._renderModelMessage(m) : { ...m, text: bridge._renderPlainMessage(m) }));
      sendJson(200, { messages, waitBudgetLeftMs: Math.max(0, runtime.waitBudgetMs), throughSeq: bridge._lastThroughSeq(key) });
      return;
    },
  },
  {
    method: 'POST',
    path: '/agent/wake-config',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = bridge._currentSessionKey(req);
      if (!bridge.socialV2) {
        sendJson(400, { error: '二代仿真未启用' });
        return;
      }
      // 睡前观察硬闸：本回合投喂过未读但模型一次观察都没做就急着收尾 → 409 指引先观察。
      // （对齐原版 preSleepWaitBlockedV2；豁免：上一轮观察超限的 note 已说明可直接收尾——
      //   waitBudgetMs 小于初始预算说明已观察过，放行）
      const rt = bridge._runtimeFor(key);
      const body = await readJsonBody(req);
      const state = bridge.socialV2.get(key);
      const c = body ?? {};
      // 睡前观察硬闸：投喂过未读但没做观察，就要「设潜水/定时睡」→ 409 指引先观察。
      // （对齐原版 preSleepWaitBlockedV2。只拦「要睡了」的显式转换；管理 active/触发器等不受影响。
      //   豁免：观察预算用完（waitBudgetMs<=0）说明观察额度用尽，放行。）
      const wantsSleep = c.mode === 'diving' || c.infinite === false;
      if (wantsSleep && rt.hadUnreadThisTurn === true && !(rt.waitBudgetMs !== undefined && rt.waitBudgetMs < 12 * 60 * 1000)) {
        sendJson(409, {
          error: '睡前观察未完成：处理完未读后先调 qq_wait_for_messages(timeoutSeconds=300) 观察一场（有人接话继续陪聊，超时没人说再收尾）',
          canObserve: true,
        });
        return;
      }
      // 触发器列表类型校验：类型错误直接 400，保留原状态（坏类型会让后续 join/评估抛异常）
      if (c.triggers !== undefined) {
        const bad = c.triggers === null || typeof c.triggers !== 'object' || Array.isArray(c.triggers)
          || (c.triggers.keywords !== undefined && !Array.isArray(c.triggers.keywords))
          || (c.triggers.speakerIds !== undefined && !Array.isArray(c.triggers.speakerIds));
        if (bad) {
          sendJson(400, { error: 'triggers 类型非法（keywords/speakerIds 必须为数组）' });
          return;
        }
      }
      const previousWake = structuredClone(state.wakeConfig);
      // 白名单字段合并（防未知字段注入）
      let clampNote = null;
      if (c.mode === 'active' || c.mode === 'diving') state.wakeConfig.mode = c.mode;
      if (typeof c.infinite === 'boolean') state.wakeConfig.infinite = c.infinite;
      if (Number.isFinite(Number(c.sleepUntil))) {
        // 硬钳制：定时睡眠最长 4 小时——防止模型把定时设得过长导致长期失联；
        // 同时套用配置里的「睡眠最短/最长」——// 这两个值以前只保存不回显，没有任何执行端消费；现在它们是真实约束。
        const { until, clamped } = bridge._clampSleepUntil(Number(c.sleepUntil));
        state.wakeConfig.sleepUntil = until;
        if (clamped) clampNote = `睡眠时长已按配置的最小/最大值调整为${clamped}`;
      }
      // 模式归一：有定时睡眠的必须是 diving（消灭 active+定时 的 UI 盲区组合）
      if (state.wakeConfig.infinite === false && state.wakeConfig.mode !== 'diving') {
        state.wakeConfig.mode = 'diving';
      }
      if (c.triggers && typeof c.triggers === 'object') {
        const t = state.wakeConfig.triggers;
        for (const k of ['nameMention', 'question', 'poke', 'anyMessage']) {
          if (typeof c.triggers[k] === 'boolean') t[k] = c.triggers[k];
        }
        if (Array.isArray(c.triggers.keywords)) t.keywords = c.triggers.keywords.map((x) => String(x).slice(0, 40)).slice(0, 20);
        if (Array.isArray(c.triggers.speakerIds)) t.speakerIds = c.triggers.speakerIds.map((x) => String(x).trim()).filter(Boolean).slice(0, 50);
        if (Number.isFinite(Number(c.triggers.probability))) t.probability = Math.min(1, Math.max(0, Number(c.triggers.probability)));
      }
      // 硬钳制：atMention 是最后的保险丝，潜水时强制开启不可关闭（模型无法让用户失联）
      if (c.triggers && typeof c.triggers === 'object' && typeof c.triggers.atMention === 'boolean' && c.triggers.atMention === false) {
        state.wakeConfig.mode = 'diving';
        state.wakeConfig.triggers.atMention = true;
      } else if (state.wakeConfig.mode === 'diving') {
        state.wakeConfig.triggers.atMention = true;
      }
      if (bridge._qqProvider() === 'official') state.wakeConfig.triggers.poke = false; // 官方没有戳一戳事件
      if (Number.isFinite(Number(c.batchWindowMs))) state.wakeConfig.batchWindowMs = clampInt(Number(c.batchWindowMs), 1000, 60000, 8000);
      const saved = bridge.socialV2.save();
      if (!saved) {
        state.wakeConfig = previousWake;
        sendJson(500, { ok: false, error: '保存二代状态失败（磁盘写入失败），运行态未提交' });
        return;
      }
      bridge.wakeScheduler?.noteAction(key);
      if (state.wakeConfig.infinite === false) {
        bridge.wakeScheduler.setupSleepTimer(key);
      } else {
        bridge.wakeScheduler.clearSleepTimer(key);
      }
      sendJson(200, { ok: true, wakeConfig: state.wakeConfig, note: clampNote ?? undefined });
      return;
    },
  },
  {
    method: 'POST',
    path: '/agent/mark-read',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = bridge._currentSessionKey(req);
      if (!bridge.socialV2) {
        sendJson(400, { error: '二代仿真未启用' });
        return;
      }
      // 睡前观察硬闸（同 wake-config）：投喂过未读但没观察就收尾 → 409 指引
      // 豁免：观察预算已动用过（waitBudgetMs < 满额）说明至少做过一场观察
      const rt = bridge._runtimeFor(key);
      if (rt.hadUnreadThisTurn === true && !(rt.waitBudgetMs !== undefined && rt.waitBudgetMs < 12 * 60 * 1000)) {
        sendJson(409, {
          error: '睡前观察未完成：先调 qq_wait_for_messages(timeoutSeconds=300) 观察一场再确认已读收尾',
          canObserve: true,
        });
        return;
      }
      const body = await readJsonBody(req);
      // 已读只推进「已读水位」，不等于「已回应」——
      // 显式请求是否回应由实际发送回执判定（见 _runWakeTurn）。
      const readSeq = bridge.socialV2.markRead(key, Number(body?.seq ?? 0), { tool: String(body?.tool ?? 'qq_mark_read') });
      bridge.wakeScheduler?.noteAction(key);
      sendJson(200, {
        ok: true,
        lastReadThroughSeq: readSeq,
        shownSeq: bridge.socialV2.get(key).shownSeq ?? 0,
        handledSeq: bridge.socialV2.get(key).handledSeq ?? 0,
      });
      return;
    },
  },
  {
    method: 'POST',
    path: '/agent/memory',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = bridge._currentSessionKey(req);
      if (!bridge.socialV2) {
        sendJson(400, { error: '二代仿真未启用' });
        return;
      }
      const body = await readJsonBody(req);
      const action = String(body?.action ?? 'append');
      let result;
      if (action === 'append') result = bridge.socialV2.appendMemory(key, body);
      else if (action === 'remove') result = bridge.socialV2.removeMemory(key, body);
      else if (action === 'clear') result = bridge.socialV2.clearMemory(key, body);
      else result = { ok: false, error: `未知 action: ${action}` };
      if (result.ok) {
        bridge.socialV2.save();
        bridge.wakeScheduler?.noteAction(key);
      }
      sendJson(result.ok ? 200 : 400, result);
      return;
    },
  },
  {
    method: 'GET',
    path: '/agent/memory',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = bridge._currentSessionKey(req);
      if (!bridge.socialV2) {
        sendJson(400, { error: '二代仿真未启用' });
        return;
      }
      sendJson(200, { memory: bridge.socialV2.formatMemory(key) });
      return;
    },
  },
  {
    method: 'POST',
    path: '/agent/burst',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = bridge._currentSessionKey(req);
      if (!bridge._sessionSendable(key)) {
        sendJson(403, { error: key ? `会话 ${key} 不在发送白名单内` : '会话上下文缺失（x-qq-session 未设置）' });
        return;
      }
      const body = await readJsonBody(req);
      // 统一出站闸门——burst 里的沉默标记/退场话条目先剔除，再校验/预占额度
      const blocked = [];
      const burstInput = [];
      for (const t of (Array.isArray(body?.messages) ? body.messages : [])) {
        const guard = bridge._guardOutbound(t);
        if (!guard.ok) { blocked.push({ text: String(t).slice(0, 40), reason: guard.blocked }); continue; }
        burstInput.push(guard.text);
      }
      if (burstInput.length === 0) {
        // 全部被出站策略拦下：正常返回「没发」，不是 400（模型不该因此报错重试）
        sendJson(200, { sent: [], blocked, note: '内容被出站策略拦截（沉默标记/退场话/过程旁白/空内容）' });
        return;
      }
      const plan = planBurst(burstInput, { gapMode: body?.gapMode, limits: bridge.socialV2?.limits });
      if (!plan.ok) {
        sendJson(400, { error: plan.error });
        return;
      }
      if (plan.messages.length === 0) {
        sendJson(200, { sent: [], blocked, note: '内容被出站策略拦截（沉默标记/退场话/过程旁白/空内容）' });
        return;
      }
      // 限频预占（失败回滚）
      const gate = bridge._sendBudget().reserveSendSlots(key, plan.messages.length);
      if (gate && !gate.ok) {
        sendJson(429, { error: '发送限频', retryAfterMs: gate.retryAfterMs });
        return;
      }
      const sent = [];
      try {
        for (let i = 0; i < plan.messages.length; i++) {
          const safe = plan.messages[i];
          if (!safe) continue;
          const res = await bridge._sendToSession(key, safe, undefined, { reserved: true });
          if (res?.blocked) { blocked.push({ text: String(safe).slice(0, 40), reason: res.blocked }); continue; }
          sent.push(safe);
          bridge._recordSendReceipt(key, safe);
          if (i < plan.gaps.length) await sleep(plan.gaps[i]);
        }
        if (bridge.socialV2) {
          const state = bridge.socialV2.get(key);
          state.lastAiReplyAt = Date.now();
          state.lastAiReplyWasQuestion = /[?？]\s*$/.test(String(plan.messages[plan.messages.length - 1] ?? ''));
          bridge.socialV2.save();
          // 回复检查：30s 后回看有没有人接（与 send/reply/兜底同一策略）
          const lastMsg = plan.messages[plan.messages.length - 1] ?? '';
          bridge.wakeScheduler?.scheduleReplyCheck(key, { wasQuestion: /[?？]\s*$/.test(String(lastMsg)), wasBurst: plan.messages.length > 1 });
        }
        sendJson(200, { sent, blocked });
      } catch (error) {
        // M6：按实际未发送数回滚（原 _sentCount 从未定义，恒释放全部）
        bridge._sendBudget().releaseSendSlots(key, Math.max(0, plan.messages.length - (sent?.length ?? 0)));
        sendJson(502, { error: error?.message ?? '发送失败', sent, blocked });
      }
      return;
    },
  },
  {
    method: 'GET',
    path: '/agent/v2-status',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = bridge._currentSessionKey(req);
      if (!bridge.socialV2) {
        sendJson(400, { error: '二代仿真未启用' });
        return;
      }
      const state = bridge.socialV2.get(key);
      sendJson(200, {
        key,
        wakeConfig: state.wakeConfig,
        unreadCount: state.unread.length,
        lastReadThroughSeq: state.lastReadThroughSeq,
        noActionCount: state.noActionCount,
        memory: bridge.socialV2.formatMemory(key),
      });
      return;
    },
  },
  {
    method: 'GET',
    path: '/agent/status',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = bridge._currentSessionKey(req);
      const runtime = bridge.sessionRuntime.get(key);
      sendJson(200, {
        sessionKey: key,
        type: key.startsWith('g') ? 'group' : 'private',
        unread: runtime?.unread.length ?? 0,
        busy: bridge.sessionManager?.has(key) ? (await bridge.sessionManager.get(key)).isBusy() : false,
      });
      return;
    },
  },
  {
    method: 'GET',
    path: '/agent/groups',
    handler: async (bridge, req, res, url, sendJson) => {
      if (bridge._qqProvider() === 'official') {
        // 官方没有“机器人所在群列表”接口：返回本地见过的群。
        const groupIds = new Set(bridge._knownGroups.keys());
        for (const key of [...bridge._recentByKey.keys(), ...(bridge.socialV2?.keys() ?? [])]) {
          if (typeof key === 'string' && key.startsWith('g') && key.length > 1) groupIds.add(key.slice(1));
        }
        const groups = [...groupIds]
          .filter(Boolean)
          .map((groupId) => {
            const known = bridge._knownGroups.get(groupId);
            const members = new Set((bridge._recentByKey.get(`g${groupId}`) ?? []).map((m) => m.userId));
            return {
              groupId,
              groupName: known?.groupName ?? '',
              memberCount: members.size || null,
            };
          })
          .sort((a, b) => a.groupId.localeCompare(b.groupId));
        sendJson(200, { groups, local: true, note: '官方模式仅列出本地已见过的群（通过群消息或进群事件获得）' });
        return;
      }
      try {
        const groups = await bridge.bot.call('get_group_list', {}, { timeoutMs: 10000 });
        const list = (Array.isArray(groups) ? groups : []).map((g) => ({
          groupId: String(g.group_id ?? ''),
          groupName: g.group_name ?? '',
          memberCount: g.member_count ?? null,
        }));
        sendJson(200, { groups: list });
      } catch (error) {
        sendJson(502, { error: error?.message ?? 'get_group_list 失败' });
      }
      return;
    },
  },
  {
    method: 'GET',
    path: '/agent/members',
    handler: async (bridge, req, res, url, sendJson) => {
      const key = bridge._currentSessionKey(req);
      if (!key.startsWith('g')) {
        sendJson(400, { error: '该工具只在群会话可用' });
        return;
      }
      if (bridge._qqProvider() === 'official') {
        // 官方没有群成员列表接口：返回本地从消息里见到的成员（可能不全）。
        const members = new Map();
        const source = [
          ...(bridge._recentByKey.get(key) ?? []),
          ...(bridge.socialV2?.has(key) ? bridge.socialV2.get(key).recentMessages ?? [] : []),
        ];
        for (const m of source) {
          if (!m?.userId || members.has(String(m.userId))) continue;
          members.set(String(m.userId), {
            userId: String(m.userId),
            nickname: String(m.sender ?? ''),
            card: '',
            role: 'member',
          });
        }
        sendJson(200, { members: [...members.values()], local: true, note: '官方模式仅返回本地已知成员（可能不全）' });
        return;
      }
      try {
        const members = await bridge.bot.call('get_group_member_list', { group_id: Number(key.slice(1)) }, { timeoutMs: 15000 });
        const list = (Array.isArray(members) ? members : []).map((m) => ({
          userId: String(m.user_id ?? ''),
          nickname: m.nickname ?? '',
          card: m.card ?? '',
          role: m.role ?? 'member',
        }));
        sendJson(200, { members: list });
      } catch (error) {
        sendJson(502, { error: error?.message ?? 'get_group_member_list 失败' });
      }
      return;
    },
  },
  {
    method: 'GET',
    path: '/agent/forward',
    handler: async (bridge, req, res, url, sendJson) => {
      if (bridge._qqProvider() === 'official') {
        sendJson(400, { error: 'QQ 官方机器人没有转发消息查询接口；转发内容会在入站消息中直接展开' });
        return;
      }
      const forwardId = String(url.searchParams.get('id') ?? '').trim();
      if (!forwardId || forwardId.length > 256 || !/^[\w:.\-/=+@]+$/.test(forwardId)) {
        sendJson(400, { error: 'forwardId 非法' });
        return;
      }
      try {
        // OneBot v11：get_forward_msg 兼容 message_id / id 两种键（NapCat 两者都认）
        const data = await bridge.bot.call('get_forward_msg', { message_id: forwardId, id: forwardId }, { timeoutMs: 15000 });
        sendJson(200, data ?? {});
      } catch (error) {
        sendJson(502, { error: error?.message ?? 'get_forward_msg 失败' });
      }
      return;
    },
  },
];
