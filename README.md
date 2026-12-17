<div align="center">

# XfyQQ-bot

**在超低配 Linux 系统上跑起来的 QQ 机器人**

NapCat（OneBot v11）或 **QQ 官方机器人（QQ 开放平台）** ↔ pi-agent-core，单进程、无 native 依赖、ARM64 直接跑。
已在 **512M/4G 的随身WiFi棒子 debian11（ARM64）** 上实测跑通。

</div>

![XfyQQ-bot 控制台](docs/console.png)

---

## 为什么是 XfyQQ-bot

想在低配机器上跑一个能自己聊天、能记人、能接梗的 QQ 机器人，通常会撞上两堵墙：

1. **qq-bridge（或大部分agent桥接） 依赖 harness / DSH**，而 harness 在 ARM64、低内存设备上装不起来；
2. 很多机器人框架如astrbot等虽然功能丰富但在 512MB 内存的棒子上太过重量级。

XfyQQ-bot 把这两件事都绕开了：

- **单 Node 进程**：不连 harness、不连 DSH、不连 SnowLuma，Agent 直接跑在进程内；
- **零 native 依赖**：只依赖 `@earendil-works/pi-*` 和 `typebox`，纯 JS，`npm install` 不需要编译；
- **低内存**：systemd 单元默认 `MemoryMax=512M`，512MB 内存设备可运行；
- **ARM64 友好**：Node 官方 ARM64 构建即可，不需要交叉编译。

> 已经在 512M/4G 的 4G 随身 WiFi 棒（ARM64）上跑通：收消息、唤醒、回复、观察、记忆、控制台都正常。

---

## 应用场景

| 场景 | 说明 |
|---|---|
| **4G 随身 WiFi 棒 / 随身路由** | 512M 内存、ARM64、无风扇，插电即跑 |
| **电视盒子 / 旧手机 / 开发板** | 树莓派、香橙派、玩客云等 ARM64 设备 |
| **软路由 / NAS 旁挂** | 和现有服务共存，只占一个端口 |
| **装不了 harness 的机器** | 原版 qq-bridge 的替代实现，功能对齐主要能力 |
| **想低成本试水** | 一台几十块的棒子 + 一个模型 API Key 就能跑 |

不适合：需要语音、多角色卡等重度拟真玩法的场景。

---

## 核心能力

| 能力 | 说明 |
|---|---|
| **多模型** | 内置 DeepSeek 目录；任意 OpenAI 兼容端点（LongCat 等）填 `baseUrl + apiKey` 即用 |
| **会话持久化** | 每个 QQ 会话一份 transcript，重启恢复；超长自动摘要压缩 |
| **长期记忆** | CJK bigram 记忆池，中文子串可召回；按会话隔离 |
| **14 个 QQ 工具** | 读未读 / 群历史 / 发消息 / 引用回复 / 连发 / 观察等待 / 设唤醒 / 记记忆 |
| **二代仿真** | AI 自主收发：合并窗口、分档限频、巡逻、睡眠定时、回复检查、防呆 |
| **一代仿真** | 四相状态机：观望 / 活跃 / 试探 / 退场，选择性参与 |
| **Web 控制台** | 9 个页面，运行状态 / 会话 / 花费 / 记忆 / 人设 / 权限控制 / 两代仿真 / API 面板 |
| **系统指令** | `/sid` 查会话 ID（配置白名单/管理员）、`/stats` 查本会话 Token 用量、`/zt` 查服务器状态、`/op` `/deop` 增删管理员、`/help` |
| **安全** | 收发双侧白名单、出站脱敏、SSRF 防护、单实例锁 |
| **低配友好** | 单进程、纯 JS、无编译、内存可控、日志轮转 |

---

## 快速开始

### 1. 准备

- 运行中的 NapCat，开启 OneBot v11 **正向 WebSocket**（默认 `ws://127.0.0.1:3001`）与 HTTP API（默认 `http://127.0.0.1:3000`）
- Node.js **≥ 22.19**（ARM64 官方构建即可）
- 一个模型 API Key（DeepSeek，或任意 OpenAI 兼容端点）

### 2. 安装

```bash
git clone <本仓库地址> XfyQQ-bot
cd XfyQQ-bot
npm install
cp config.example.jsonc config.json
```

### 3. 配置

编辑 `config.json`，最少改这几项：

```jsonc
{
  "qq": {
    "wsUrl": "ws://127.0.0.1:3001",
    "httpUrl": "http://127.0.0.1:3000",
    "accessToken": ""          // 填 NapCat 的 OneBot token（没设就留空）
  },
  "model": {
    "baseUrl": "https://api.deepseek.com",
    "provider": "deepseek",
    "model": "deepseek-flash",
    "apiKey": ""               // 留空则读环境变量 DEEPSEEK_API_KEY
  },
  "allow": {
    "groups": ["你的群号"],     // 只响应白名单里的群
    "private": [],
    "allowAllWhenEmpty": false
  }
}
```

使用自定义端点（例如 LongCat）：

```jsonc
"model": {
  "baseUrl": "https://api.longcat.chat/openai/v1",
  "provider": "api",
  "model": "LongCat-2.5-Preview",
  "apiKey": "ak_..."
}
```

### 3.1 使用 QQ 官方机器人（可选，默认仍是 OneBot）

桥接默认 `provider: "onebot"`，旧配置无需改动。要改用 QQ 开放平台官方机器人：

1. 在 QQ 开放平台创建机器人，获取 `AppID` / `AppSecret`，让机器人进群或开启单聊；
2. 确认平台侧已开通“接收所有消息”（群全量消息）与主动消息权限；
3. 修改配置：

```jsonc
"qq": {
  "provider": "official",
  "official": {
    "appId": "你的 AppID",
    "clientSecretEnv": "QQ_BOT_CLIENT_SECRET",
    "apiBase": "https://api.bot.qq.com",
    "allowActiveMessages": true,
    "passiveGroupLimit": 5,
    "passiveC2cLimit": 4
  }
}
```

```bash
export QQ_BOT_CLIENT_SECRET=你的AppSecret
```

说明：

- 只走 **WebSocket 网关**（出站连接），不需要公网 HTTPS 回调地址；Webhook 方式暂未实现。
- 身份是 `group_openid` / `user_openid`，不是 QQ 号。白名单和控制台填 OpenID；会话 key 会是 `g<group_openid>` / `p<user_openid>`。第一次配置时可临时把 `allow.allowAllWhenEmpty` 设为 `true`，收到一条消息后从控制台“会话”页看到 key，再去掉 `g`/`p` 前缀填白名单。
- 发送优先用被动回复（`msg_id` + 递增 `msg_seq`，60 分钟内 · 群 5 次 / 单聊 4 次）；次数用尽或过期后，若 `allowActiveMessages` 为 `true` 会自动改发主动消息（受平台频率、权限与用户开关限制）。连发/burst 会自动在被动/主动之间切换。
- 官方没有 OneBot 的群历史、群列表、群成员列表与转发查询接口：`qq_get_group_history` / `qq_list_groups` / `qq_get_group_members` 会退化为**本地已收到的消息**，`qq_get_forward_msg` 在官方模式隐藏；转发/聊天记录内容会直接出现在入站消息文本里。戳一戳事件不存在，`poke` 触发器自动失效。
- 官方接口对每条消息的被动回复次数有限，模型提示词和工具描述会按 provider 自动调整。

### 4. 启动

```bash
export DEEPSEEK_API_KEY=sk-...   # 或写进 config.model.apiKey
npm start
```

看到下面两行就成功了：

```
[bridge] 内部 HTTP 就绪 http://127.0.0.1:3210
[bridge] 机器人身份: <QQ号>
```

浏览器打开 `http://<设备IP>:3210/` 进入控制台。

---

## 控制台

浏览器打开 `http://<设备IP>:3210/`，九个页面覆盖日常运维：

| 页面 | 能做什么 |
|---|---|
| **运行总览** | 看连接状态、机器人 QQ、会话数、token 总量、累计花费；热切换模型与运行参数 |
| **会话管理** | 查看每个 QQ 会话、中断正在跑的回合、清除会话 |
| **令牌与花费** | 按会话看 token 用量与金额，含峰谷时段走势图 |
| **记忆池** | 查看 / 删除长期记忆 |
| **人设** | 在线编辑当前人格文件，保存即生效（历史会话保留）；下拉切换 `roles/` 下的人格文件，切换同时更新人格名称用于唤醒与身份提示 |
| **权限控制** | 两块配置：白名单 / 黑名单（增删允许的群与私聊，立即生效）；系统指令管理员（QQ 号 / OpenID，与 `/op` `/deop` 共用 `admin.users`，立即生效）。写回 `config.json` 时保留模板注释 |
| **二代仿真** | 看唤醒状态、手动唤醒、切潜水/活跃、改调度参数、写会话初始提示词 |
| **一代仿真** | 看四相状态、手动设相位、投喂摘要、改参与参数 |
| **API 面板** | 配置 API 池规则，查看命中日志与测试结果 |

> 控制台默认仅监听 `127.0.0.1` 且免 token；需要局域网访问时把 `internalHost` 显式设为 `0.0.0.0`，并仅限可信局域网使用，**不要把端口映射到公网**。控制面会校验 Host/Origin（拒绝任意域名，缓解 DNS rebinding），也可配置 `consoleToken` 后通过 `http://<地址>:3210/?token=<令牌>` 打开。出站抓取与图片下载均固定到已校验的公网 IP（防 DNS rebinding）。

---

## 系统指令

在 QQ 里直接发指令即可：私聊直接发送；**群聊必须 @ 机器人**（@别人或 @全体不算）。指令在入站最前面拦截，不进入 AI / 仿真，不写未读与记忆。

| 指令 | 权限 | 作用 |
|---|---|---|
| `/sid` | 所有人（含未进白名单的会话） | 查看当前会话 ID（`g群号` / `pQQ号` 或官方 OpenID），附白名单与管理员配置提示 |
| `/stats` | 管理员 | 当前会话累计 Token 用量（请求次数 / 未命中输入 / 缓存命中 / 输出 / 费用）与今日用量 |
| `/zt` | 管理员 | 服务器状态：运行时间、负载、内存、磁盘、温度、QQ 连接、模型、会话数 |
| `/op <QQ号或OpenID> [...]` | 管理员 | 添加用户管理员（必须带参数；仅支持 QQ 号 / OpenID，不支持群/会话） |
| `/deop <QQ号或OpenID> [...]` | 管理员 | 移除用户管理员（必须带参数；仅支持 QQ 号 / OpenID，不支持群/会话） |
| `/help` | 所有人 | 显示指令列表 |

管理员可在会话内直接用 `/op` / `/deop` 管理用户管理员（例如 `/op 10001` 或 `/op 10001 OPENID_A`），结果写回 `config.json` 的 `admin.users` 并立即生效；也可以手动编辑配置（改完需重启）：

```jsonc
"admin": {
  "sessions": ["g20002"],  // 可选：整个会话放行管理指令（仅手动配置；/op、/deop 不会写入此项）
  "users": ["10001"]       // 用户管理员（QQ 号 / OpenID），在任意会话生效
}
```

- 群聊里系统指令必须 @ 机器人；未 @ 机器人的 `/xxx`（包括只 @ 别人或 @全体）不会被当作系统指令，继续走普通消息流程；私聊无需 @。
- 首次认领：`admin` 两个列表都为空时，在**白名单私聊**（私聊被 `allow.private` 或 `allowAllWhenEmpty` 放行）发送 `/op <自己的QQ号或OpenID>` 可把自己设为第一个管理员；已有管理员后仅管理员可执行 `/op`、`/deop`。参数不是自己时不会认领。
- 先用 `/sid` 拿到会话 ID 和配置提示；`/sid` 与 `/help` 对白名单外会话也会回复（同一会话 1 秒内只回一次）。
- `/stats`、`/zt`、`/op`、`/deop` 对非管理员只提示无权限；白名单外的管理指令静默忽略。
- `/op` / `/deop` 必须带参数，只接受 QQ 号或 OpenID（可多个，空格/逗号分隔）；空参数只返回用法提示，不会默认操作自己或当前会话；`g群号` / `pQQ号` 等会话 ID 会作为无效目标忽略，不会把整个群设为管理员。
- 未识别的 `/xxx` 不会被拦截，仍按原链路走 API 池规则或 AI 对话。

---

## 两种仿真模式

### 二代仿真（推荐）

AI 像群友一样自主收发。桥接侧维护四个定时器（合并窗口 / 睡眠 / 巡逻 / 回复检查），到点把「唤醒 prompt」投给 AI，AI 自己决定读未读、发言、观察、设置下次醒来的条件。

- **唤醒限频分四档**：`direct`（@/私聊/戳）、`followUp`（接我的话）、`normal`（名字/提问/关键词）、`proactive`（巡逻/定时），互不挤占
- **睡前观察**：回应后可以 `qq_wait_for_messages` 观察有没有人接话，每回合 12 分钟预算
- **防呆**：无触发条件自动重置、连续 3 次空醒重置、潜水时强制保留 @ 唤醒

完整机制见 **[README-V.md](README-V.md)**。

### 一代仿真

四相状态机：观望 → 活跃 → 试探 → 退场。观望期按概率参与，活跃期选择性沉默，冷场试探，活跃 15–30 分钟后自然退场。AI 用 `[SILENT]` 潜水、用 CJK 空格分条。

两层可以共存：v2 管唤醒与自主收发，v1 管参与节奏。

---

## 常用命令

```bash
npm start            # 前台启动
npm test             # 全量离线测试（无需 API Key）
npm run lint         # 零依赖静态检查（语法 / 内联脚本 / 配置与路由表）
npm run test:official # QQ 官方机器人适配层离线测试
npm run self-test    # 冒烟自检

./start.sh           # 后台守护启动（setsid，断开 SSH 不影响）
./start.sh --foreground   # 前台调试
./stop.sh            # 停止（清理监督进程 / 桥接 / 孤儿 MCP / 残留锁）
./stop.sh --status   # 只看状态
```

---

## 部署到低配 ARM64 设备

### 方式一：systemd（推荐）

```bash
sudo cp xfyqq-bot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now xfyqq-bot
journalctl -u xfyqq-bot -f
```

`xfyqq-bot.service` 里记得改 `User` / `WorkingDirectory`，并把 API Key 写进 `Environment=`（不要写进 config.json）。单元默认带 `MemoryMax=512M` 与 `CPUQuota=80%`，低配设备可直接用。

### 方式二：start.sh

```bash
./start.sh
tail -f state/bridge.log
```

`start.sh` 会 `setsid` 脱离终端、进程退出 5 秒后自动重启、日志超过 5MB 自动清空，适合没有 systemd 的精简系统。

### 低配优化建议

- **内存**：`MemoryMax=512M` 够用；图片走磁盘引用（`state/images/`），不占会话内存
- **存储**：小盘设备（≤4G）用 `./disk-cleanup.sh` 一键回收（见下节）
- **日志**：`start.sh` 已做 5MB 轮转；systemd 用 `journalctl --vacuum-size`
- **swap**：512MB 设备建议开 256–512MB swap，防 `npm install` / 摘要压缩时 OOM
- **模型**：低配设备建议用便宜、响应快的模型（如 `deepseek-flash`），少开 `thinkingLevel`

### 存储维护（小盘设备）

3.3G 小盘上 QQ 生态（本体 + 缓存）是空间大户。`disk-cleanup.sh` 把这套维护固化了：

```bash
./disk-cleanup.sh --status        # 只看占用报告
./disk-cleanup.sh                 # 交互清理（apt 缓存 / journald / QQ 缓存 / bot 旧图）
./disk-cleanup.sh --full          # 全量：QQ 运行中会询问，自动"停 QQ → 清缓存 → 重启 QQ"
./disk-cleanup.sh --full --auto   # 全量无人值守（同上，不询问）
```

安全设计：聊天记录数据库（`nt_db`）、QQ 程序本体、NapCat 运行时永不触碰；脚本中断会自动恢复 QQ；每次操作写 `state/disk-cleanup.log`。建议每月或磁盘 85% 时跑一次。

### 验证

```bash
curl http://127.0.0.1:3210/status
```

---

## 项目结构

```
XfyQQ-bot/
├─ src/
│  ├─ bridge.js            调度总控（入站/唤醒/回合/发送生命周期）
│  ├─ config-store.js      配置 JSONC 解析 / 原子写入 / 保留注释的增量写回
│  ├─ onebot.js            OneBot v11 客户端（WS + HTTP）
│  ├─ qq-official.js       QQ 官方机器人客户端（Access Token + WebSocket 网关 + 发送）
│  ├─ system-commands.js   系统指令（/sid /stats /zt /op /deop /help：解析、权限、渲染）
│  ├─ pi-host.js           SessionAgent / SessionManager（pi 封装）
│  ├─ social-v2.js         二代仿真状态仓库
│  ├─ wake-scheduler.js    唤醒调度器（合并/限频/巡逻/睡眠/防呆）
│  ├─ social-v1.js         一代仿真四相状态机
│  ├─ memory-pool.js       CJK bigram 记忆池
│  ├─ outbound.js          出站策略（格式/拦截沉默标记与退场话/脱敏/分条）
│  ├─ prompt.js            系统提示词组装（人设 + 聊天行为规则）
│  ├─ http-utils.js        内部 HTTP 公共工具（JSON 响应/请求体解析/控制面鉴权）
│  ├─ routes/              内部 HTTP 路由（index 分发、api、agent、static）
│  ├─ util.js              通用小工具（数值钳制等）
│  ├─ mcp/
│  │  ├─ qq-tools-server.mjs    14 个 QQ 工具
│  │  ├─ web-search-server.mjs  只读联网搜索
│  │  └─ wrap.js                MCP → AgentTool 包装
│  └─ ...                  媒体/转发/脱敏/价目等工具模块
├─ public/
│  ├─ console.html         控制台
│  └─ alpine.js            本地 Alpine.js（无外网依赖）
├─ roles/default.md        人设文件
├─ scripts/
│  ├─ clean-legacy-images.mjs   存量内联图片清理（一次性）
│  └─ lint.mjs                  零依赖静态检查（语法/内联脚本/路由表）
├─ .github/workflows/ci.yml     CI：lint + 全量测试
├─ disk-cleanup.sh         存储回收（apt/journal/QQ 缓存，QQ 生命周期自动管理）
├─ state/                  运行时数据（会话/记忆/账本/锁/图片落盘）
├─ config.example.jsonc    配置模板
├─ README.md               本文件
└─ README-V.md             项目详细技术文档
```

---

## 文档

- **[README-V.md](README-V.md)** — 项目详细技术文档（架构 / 模块 / 数据流 / 仿真 / 记忆 / 安全 / 配置 / 部署）

---

## 已知边界

- 记忆是**词面匹配**：零词面重叠的同义改写召回不到
- 图片走简化链路：≤1 MiB，jpeg/png/webp/gif；GIF 不抽帧
- 模型不支持视觉时设 `"media": {"images": false}`，完全关闭图片链路（不下载/不落盘/不发送，图片工具一并隐藏）
- 自定义端点的金额按 0 计（价目表只内置 DeepSeek），token 照常统计
- 同一会话的回合严格串行；跨会话并发
- 未实现：表情包斗图、语音、主动戳人、多角色卡；系统指令仅 `/sid` `/stats` `/zt` `/op` `/deop` `/help`
- QQ 官方机器人模式：暂无 Webhook 接入（只支持 WebSocket 网关）；没有官方群历史/群列表/群成员/转发查询接口，相关工具只能返回本地已知信息；戳一戳不可用；主动消息和群全量消息依赖平台权限与配额
- 控制台免鉴权，**不要暴露到公网**

---


本项目的部分设计受到 **qq-bridge**（harness 扩展版 QQ 桥接）的启发

---

## 许可

本项目采用 [Apache License 2.0](LICENSE) 许可。

---

## 参考项目

- [LismQQ-bot](https://github.com/qianshengw/LismQQ-bot) —— 本项目基于其代码与设计改造而来，感谢原作者的贡献。
