<div align="center">

# Talkio

**把 AI 人格养进真实聊天账号 —— 判定、记忆、表达三层分开的对话工程**

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Node](https://img.shields.io/badge/node-%E2%89%A522.6-339933.svg)
![Runtime deps](https://img.shields.io/badge/runtime%20deps-2-success.svg)

[架构说明](docs/架构说明.md) · [App 端](docs/App端现状与需求.md) · [给服务器跑的](docs/给服务器跑的.md)

</div>

一个 Node 单进程：一侧用 OneBot v11 接真实 QQ（NapCat 注入本机 QQNT），一侧调任意 OpenAI 兼容模型生成回复，中间由 `core` 决定「要不要回 / 记得什么 / 怎么发」。

它和"给大模型套一个 QQ 壳"的区别，全在 `core/` 里那两条 import 禁令：

```
core/*     禁止 import '../adapter/'
core/*     禁止 import 'node:fs'
```

判定与记忆因此可以脱离 QQ 单独测试 —— 仓库里带三层对拍，用真实聊天记录回放，逐条比对判定结果。

## 它做什么

- **判定**：不是每条消息都回。群聊有 `被@ / 回我 / 叫到名字 / 概率插话` 四条路，十分钟配额、冷却、深夜降权都在规则里；**没点到它的消息一次模型都不调**
- **记忆**：六类事实（身份 / 关系 / 偏好 / 事件 / 承诺 / 禁忌）+ 一个不进 prompt 的原始归档；按"当前是什么场合"召回，不是把历史全塞进去
- **承诺**：「明天八点叫我」会变成一条有状态机的事：到点没人提就自己发，被提到就静默结案
- **表达**：一次回多条、引用回复、表情包、语音、看图、编故事；句子先洗干净（去 markdown / 旁白 / 句末句号），再谈节奏
- **控制台**：手机浏览器打开就能改人格、看它记住了什么、手动让它说一句
- **App 通道**：会话键 `a:<personId>` 走控制台 `POST /api/chat`，与 QQ 是两份对话、一份记忆 —— 同一份记忆按人挂，不按渠道挂

## 快速开始

```bash
npm install
cp config.example.json config.json   # 填 llm.apiKey、onebot 的 ws 地址
npm run check                        # 类型 + 依赖方向 + 关系文案 + 断言
npm run doctor                       # 体检：配置、协议端、记忆、语音、表情
npm start                            # 起 bot（前台）
```

再单独起协议端（NapCat，需与本机 QQ 同机），`npm run enable-ws` 生成一份 WS 配置。

**第一次跑默认 `debug.dryRun = true`：所有回复只打印、不真发。** 确认行为对味了再关掉。

手机上打开控制台：`console.access` 三档 —— `local`（只本机）/ `lan`（同一 WiFi，强制 token ≥16 位）/ `tunnel`（外网经 Tailscale 或 Cloudflare）。`npm run lan` 打印带 token 的地址。

## 目录

```
src/
├── core/        判定、记忆、prompt、表达 —— 不知道 QQ 的存在
├── adapter/     onebot：入站翻译、出站组装
├── infra/       配置、日志、模型、语音、视觉、归档
└── console/     8789 端口的那套 HTTP + 单页界面
android/         原生 Android Compose 客户端（连控制台 HTTP 接口）
tools/           对拍与断言（replay:gate / replay:inbound / replay:archive / test:*）
scripts/         体检、启动、表情、语音、迁移
```

## 对拍（改判定的安全网）

```bash
npm run replay:gate       # 912 组用例 × 逐条比对 {要不要回, 原因, 分数}
npm run replay:inbound    # 21 个手写事件 → 翻译成 Incoming 再比判定
npm run replay:archive    # 用真实归档的十万条消息回放一整天
```

改动判定逻辑前后都跑一遍：**全等才说明没搬坏**。

## 文档

- [docs/架构说明.md](docs/架构说明.md) —— 三层结构、记忆四层六类、召回规则表、承诺状态机、跨渠道同一个人
- [docs/App端现状与需求.md](docs/App端现状与需求.md) —— 原生 Compose 客户端：跑通了什么、缺口、要服务端配合什么
- [docs/App方案.md](docs/App方案.md) —— 手机端怎么做（v0 草案，已改判原生 Compose，留档）
- [docs/给服务器跑的.md](docs/给服务器跑的.md) —— 口吻评测怎么跑、怎么读结果

## 明确不做

- 不做多租户 SaaS：**一份部署 = 一只鱼**（一进程、一个账号、一个协议端）
- 不做云端中转：消息不经过任何第三方服务器
- 不代替聊天软件本身：好友管理、群管理这些不在范围内

## 数据与隐私

`config.json`、`.env`、`data/`、`napcat/` 全部不进 git —— 里面有真实账号、密钥、聊天记录和表情库。仓库里只有代码、样例配置和设计文档。

## License

MIT
