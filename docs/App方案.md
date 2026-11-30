# Talkio App 方案（v0 留档，2026-11-29）

> 目标：手机上打开就能与自己那只鱼对话，不需要在手机上打开 QQ。
> v0 结论：先做 PWA，复用控制台现有的 HTTP 接口；原生客户端作为备选方案记录在第 2 节。

> **状态（2026-11-30）**：实现路线已改为原生 Android Compose，工程在本仓库 `android/`（工程名 `Talkio`，包名 `com.Tortoise04.talkio`）。现状与缺口见 [`docs/App端.md`](App端.md)；本文作为 v0 方案记录保留，第 6 节的阶段划分与估时为当时的估算。

---

## 1. v0 时的接口盘点

控制台已是一份可用的后端（`src/console/server.ts`，8789 端口）。下表是 v0 时的接口与 App 侧可用性：

| 接口 | 干什么 | App 侧能否直接使用 |
|---|---|---|
| `GET /api/ping` | 连通性检查 | 可用 |
| `GET /api/state` | 协议端连接、dryRun、租户、关系、拥有者、会话列表、计数 | 可用 |
| `GET /api/memory?person=` | 某个人的画像 / 事实 / 承诺 / 规矩 | 可用 |
| `GET·POST /api/persona` | 读原文、保存即生效 | 可用 |
| `POST /api/send` | 手动让它说一句（走同一条出站链路） | 可用（仅 QQ 会话；`a:` 会话被拦截） |
| `POST /api/chat` | App 会话说一句，只入库不出站 | 可用 |
| `GET /api/history?key=&before=&limit=` | 按会话翻历史（现有实现下限 1 条、上限 200 条、默认 60） | 可用 |
| `POST /api/bind` `/api/bind/cancel` | 生成、作废绑定口令 | 可用 |
| `GET /api/identities` `POST /api/unbind` | 已挂账号、解绑 | 可用 |
| `POST /api/claim` `/api/claim/cancel` | 认领码（升主人） | 可用 |
| `POST /api/owner` | 加/去主人 | 可用 |
| — | 实时收消息（推送） | 缺，靠轮询 `/api/history` |
| — | 发图 / 发语音 / 发贴纸 | 缺，只发文字 |
| — | 按人区分的身份校验 | 缺，只有一个共享 `console.token` |

v0 的缺口集中在两类：一是实时性与消息类型，二是按人区分的身份。界面层不构成主要工作量。

---

## 2. 形态比较

| 方案 | 优点 | 缺点 | v0 结论 |
|---|---|---|---|
| **PWA** | 一套 HTML/TS；手机"添加到主屏幕"即为图标；不需上架、签名与审核；改完刷新即生效；与现有 `ui.html` 同一套栈 | 通知受限（iOS 需 16.4+ 且从主屏打开）；后台推消息不保证 | v0 采用 |
| React Native / Flutter | 真通知、后台运行、原生体感 | 需签名与打包链，双端各一套问题；iOS 需开发者账号 | 留作后路 |
| 微信小程序 | 传播路径短 | 审核、域名备案、类目限制（AI 陪聊类目敏感）；与自部署分发方式不匹配 | 不采用 |

v0 的判断标准是"手机上能不能说上话"，不是"能不能后台推送"：PWA 一天可出原型，原生客户端以周计。

---

## 3. 架构：App 是控制台的客户端

```
手机（PWA / 原生）
   │  HTTPS（Tailscale / Cloudflare Tunnel / 自建反代）
   ▼
console (node:http, 8789)  ←— 现在的 server.ts，补接口
   │  进程内直接调
   ▼
core/runtime  ←→  memory / prompt / replier
   │
   ▼
adapter/onebot (WS)  →  NapCat  →  真实 QQ
```

三条约束（沿用已有设计）：

1. **App 是同一只鱼的第二个入口**，不替代 QQ。App 里说的话属于 App 会话；如需在 QQ 里可见，走第 4.3 节的镜像模式。
2. **同一个人跨渠道一份记忆**：App 侧 `personId = app:xxxxxx`，在 QQ 里发 `/绑定 口令` 合并为一个人。这条链路已通，App 只需调用 `/api/bind`。
3. **只允许显式绑定**，不做设备指纹或 IP 合并。

---

## 4. 接口设计（v0 草案）

### 4.1 版本前缀与实时通道

- 路径加版本前缀（`/api/v1/*`），老路径保留一个版本做兼容
- **`GET /api/v1/events`（SSE）**：一条长连接下行推 `{type:'message'|'state'|'typing'|'promise'}`。选 SSE 不选 WS：单向够用、断线自动重连、过反向代理无需额外配置
- `GET /api/v1/messages?key=&before=&limit=`：翻历史（读 `conversations/` 的环形缓冲，一次 ≤50 条）
- `POST /api/v1/send` 扩成能发 `text | image | voice | sticker`（`Outgoing` 已含 `text / image / sticker / voice / poke / reply` 六种段，定义在 `src/core/types.ts:92`）

### 4.2 身份：从共享口令到每人一个令牌

现状是 `?t=<console.token>` 换 cookie，一个口令给所有人：App 分发出去等于人人都是主人。v0 提出的改法：

- `POST /api/v1/login {code}`：手机端首次用认领码或绑定口令换一个自己的 token（`apptoken_<32位>`，落 `data/global/app_tokens.json`，带 `personId` 与 `scope`）
- 每个 token 绑一个 `personId`；`scope` 两种：`owner`（能改人格/记忆/主人）与 `friend`（只能聊天、看自己的记忆）
- 吊销：控制台"已登录设备"列表，一键踢出

### 4.3 消息归属：App 里说的话算什么

三种语义，界面上给一个开关，默认"只在这里说"：

| 模式 | 行为 | 适用场景 |
|---|---|---|
| **只在 App** | 只进 `conversations/a:<personId>`，QQ 侧看不到 | 单独对话 |
| **镜像到 QQ** | 进 App 会话，同时把回复发到指定 QQ 会话 | 手机上不方便开 QQ，但需要在群里可见 |
| **只发 QQ** | App 只作遥控器，不产生 App 会话 | 临时使用 |

注意键名层级：`a:<personId>` 是会话键，其中 `<personId>` 对 App 用户形如 `app:xxxxxx`，因此实际文件名为 `conversations/a:app:xxxxxx`。`app:xxxxxx` 本身是身份，不是会话键。

### 4.4 语音

- 收：鱼的语音是 `data/tenants/<id>/voice/*.mp3`，`GET /api/v1/voice/:id` 直接返回播放
- 发：手机上按住说话 → 上传音频 → 服务端第一版不做转写，按"收到一段语音、回复文字"处理（与 QQ 侧收到语音的处理一致）

### 4.5 界面（四个页面）

1. **聊天**：气泡流、底部输入、长按引用、语音按钮；顶部显示当前状态（是否在线、免打扰、dryRun）
2. **记忆**：画像 → 事实 → 承诺 → 规矩四段分开，每条可删（`/忘` 的图形版）
3. **人格**：`persona.md` 原文编辑 + 实时渲染预览（控制台已有这套，可复用）
4. **设置**：绑定账号、认领主人、已登录设备、网关地址、通知开关

### 4.6 分发

- App 不内置服务器地址：首次打开要求填 `https://你的域名`，或扫控制台上的二维码（`publicUrl` 已在配置里）
- v0 的打包方式是 PWA"添加到主屏幕"，不做安装包；原生客户端另计

---

## 5. 安全

| 项 | 做法 |
|---|---|
| 传输 | 只走 HTTPS。三条路：Tailscale（无需公网 IP）/ Cloudflare Tunnel / 自建反代 + 证书 |
| 暴露面 | 只暴露 console，不暴露 NapCat 的 3001 |
| 口令 | 现有 `console.access=lan` 强制 token ≥16 位（`src/infra/config.ts:535`）保持不变；App token 另有独立存储与吊销 |
| 限速 | 登录/绑定/认领三个口按 IP 与按人限速（现状只有失败 5 次锁定） |
| 危险动作 | 改主人、删记忆、切换 `dryRun` → 二次确认 + 与 `bind_log` 同级的操作日志 |

---

## 6. v0 的阶段划分与估算

下表为 v0 当时的分阶段与估时。

| 阶段 | 内容 | 出口标准 | 估时 |
|---|---|---|---|
| A1 接口 | `/api/v1` + SSE + 历史 + 四种发送 | curl 能完成一轮完整收发 | 1 天 |
| A2 身份 | app token、scope、吊销、设备列表 | 两个手机两个 token，互不越权 | 1 天 |
| A3 PWA 聊天 | 聊天页 + 断线重连 + 通知（尽力而为） | 手机上连续 100 条不丢 | 2 天 |
| A4 记忆/人格页 | 四段记忆 + 人格编辑 | 手机改人格，QQ 侧立即生效 | 1 天 |
| A5 上线 | 二维码引导 + 分发说明 + 一条隧道跑通 | 关掉 WiFi、用 4G 能对话 | 1 天 |
| 原生（可选，后置） | RN/Flutter + 真推送 | 后台也能收到消息 | 2 周 |

---

## 7. 风险与范围外

- **iOS 通知不可靠**：PWA 在 iOS 需 16.4+，且必须从主屏打开才收得到；后台进程被杀即断。v0 接受"打开才收"，不承诺推送。
- **不把 App 做成第二个 QQ**：好友列表、群管理、抢红包均不实现。做这些等于用 App 重写一遍 IM，成本无法收敛。
- **不做多租户 SaaS**：一份部署一只鱼，App 连的是自己那台机器（沿用分发型定位）。
- **不做云端中转**：消息不经过第三方服务器。

---

## 8. v0 未决的三个问题

记录 v0 提出、当时未定的三项与其倾向，后续结论以 `docs/App端.md` 为准：

1. App 里说的话默认算哪种（4.3 三选一）—— 当时的倾向是"只在 App"
2. 朋友能否登录（`friend` scope 是否实现）—— 当时的倾向是"第一版只有主人能登"
3. 是否在 App 里只读显示 QQ 群消息 —— 当时的倾向是"显示，只读"
