<div align="center">

# Talkio

**判定、记忆、表达三层分离的 QQ AI 人格运行时；同一份记忆同时服务 QQ 和原生 Android 客户端**

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Node](https://img.shields.io/badge/node-%E2%89%A522.6-339933.svg)
![Runtime deps](https://img.shields.io/badge/runtime%20deps-2-success.svg)

[架构说明](docs/架构说明.md) · [App 端](docs/App端.md) · [App 方案](docs/App方案.md)

</div>

Talkio 是一个 Node 单进程服务。入站有两条并列通道：QQ 消息经 OneBot v11（NapCat 注入本机 QQNT）进入，App 消息经控制台 HTTP 接口直接进入。出站只有 QQ 一条：适配器把回复组装成 OneBot 段发出去；App 侧的回复只写入会话文件，不出站。中间由 `core` 决定记得什么、怎么发；QQ 入站另加一道要不要回。

`core/` 与渠道的边界由两条 import 禁令守住，`tools/check-layers.mjs` 在 `npm run check` 里强制：

```
core/*     禁止 import '../adapter/'
core/*     禁止 import 'node:fs'
```

判定与记忆不依赖 QQ，可以脱离协议端单独回放验证（见「对拍」一节）。

## 它做什么

- **判定**：`core/gate.ts` 在 QQ 入站上先于模型给出 `{reply, reason, score}`。群聊有四条通路（`被@ / 回我上一条 / 叫到名字 / 概率插话`），另有十分钟配额、冷却、深夜降权；判定为不回的消息不产生模型调用。App 入站不经判定，一次请求即一次发言
- **记忆**：六类事实（身份 / 关系 / 偏好 / 事件 / 承诺 / 禁忌）+ 一层不进 prompt 的原始归档；按当前姿态召回，不按时间全量塞入
- **承诺**：「明天八点叫我」落成一条带状态的记忆：到点前 2 小时进待履行池，到点后 2 小时仍无人提及则兜底直发
- **表达**：一次回多条、引用回复、表情包、语音、看图、编故事；文本先过 `cleanText`（去 markdown / 旁白 / 句末句号），再切气泡，最后加节奏
- **控制台**：浏览器打开即可改人格、查记忆、手动让它说一句（`src/console/server.ts`，8789 端口）
- **App 通道**：会话键 `a:<personId>`，走控制台 `POST /api/chat`；与 QQ 是两份会话、一份记忆（记忆挂 `personId`，不挂会话）

## 快速开始

```bash
npm install
cp config.example.json config.json   # 填 llm.apiKey、onebot 的 ws 地址
npm run check                        # 类型检查 + 依赖方向 + 人格文案 + 记忆/回复/会话断言
npm run doctor                       # 体检：配置、协议端、记忆、语音、表情
npm start                            # 起 bot（前台）
```

再单独起协议端（NapCat，需与本机 QQ 同机），`npm run enable-ws` 生成一份 WS 配置。

`debug.dryRun` 默认为 `true`（`src/infra/config.ts` 的 `DEFAULTS.debug.dryRun`）：所有回复只打印、不发送。核对回复内容符合预期后，把它改成 `false`。

手机上打开控制台：`console.access` 三档 —— `local`（只本机）/ `lan`（同一 WiFi，token 至少 16 位，`src/infra/config.ts:535`）/ `tunnel`（外网经 Tailscale 或 Cloudflare）。`npm run lan` 打印带 token 的地址。

## 目录

```
src/
├── core/        判定、记忆、prompt、表达 —— 不依赖 QQ
├── adapter/     onebot：入站翻译、出站组装
├── infra/       配置、日志、模型、语音、视觉、归档
└── console/     8789 端口的那套 HTTP + 单页界面
android/         原生 Android Compose 客户端（连控制台 HTTP 接口）
tools/           对拍、断言、评测、迁移（replay:* / test:* / eval:tone / migrate:conv）
scripts/         体检、启动、协议端、表情、语音
```

## 对拍（判定回归验证）

```bash
npm run replay:gate       # 912 组用例（19 用例 × 24 种子 × 2 组授权），逐条比对 {要不要回, 原因, 分数}
npm run replay:inbound    # 21 个手写事件 → 翻译成 Incoming 再比判定
npm run replay:archive    # 用真实归档的十万条消息回放一整天
```

改动判定逻辑前后各跑一遍：输出全等，才算行为未变。

## 记忆口吻评测

```bash
npm run eval:tone                            # 4 个场景 × 2 组（有/无记忆）× 20 轮 = 160 次调用
node tools/eval-memory-tone.mjs --rounds 40  # 换轮次
```

要真模型：读 `config.json` 的 `llm.apiKey`，缺失时以 `2` 退出。报告写到 `docs/_drafts/eval/memory-tone.md`，该目录不入库。

读法是按「场景 × 有/无记忆」两组对照看违规次数：出现「我记着呢 / 我记得你说过 / 记下来了 / 你上次说过」之一即记一次。无记忆组本不该出现这类句子，那一列的数字就是误报。退出码 `0` 全部通过、`1` 有违规、`2` 参数或环境错误。

## 文档

- [docs/架构说明.md](docs/架构说明.md) —— 三层结构、两条入站通道、记忆四层六类、召回规则表、承诺状态机、跨渠道同一个人
- [docs/App端.md](docs/App端.md) —— 原生 Compose 客户端：渠道模型、界面、接口契约、当前限制
- [docs/App方案.md](docs/App方案.md) —— 手机端方案 v0（留档）

## 范围外

- 多租户 SaaS：一份部署对应一只鱼（一进程、一个账号、一个协议端）
- 云端中转：消息不经过任何第三方服务器
- 聊天软件本身的功能：好友管理、群管理不在实现范围内

## 数据与隐私

`config.json`、`.env`、`data/`、`napcat/` 全部不进 git —— 里面有真实账号、密钥、聊天记录和表情库。仓库里只有代码、样例配置和设计文档。

## License

MIT
