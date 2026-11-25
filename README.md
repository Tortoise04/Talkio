<div align="center">

# Dyu

**把 AI 人格养进一个真实 QQ 小号 —— 单仓一体化的对话工程实践**

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Node](https://img.shields.io/badge/node-%E2%89%A522.6-339933.svg)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6.svg)
![Runtime deps](https://img.shields.io/badge/runtime%20deps-2-success.svg)
![Vibe coding](https://img.shields.io/badge/vibe%20coded-with%20AI-ff69b4.svg)

[中文](README.md) · [English](README.en.md) · [架构说明](docs/架构说明.md) · [使用手册](docs/使用手册.md)

</div>

一个 Node 单进程程序：一侧用 OneBot v11 接真实 QQ 消息（NapCat 注入本机 QQNT），一侧调任意 OpenAI 兼容模型生成回复，中间由 900ms 合批窗口把「要不要回 / 说什么 / 怎么发」串起来；另开一个 HTTP 控制台读写同一份状态。前后端同仓，前端不经过构建。

- **运行时代码**：6 521 行 TypeScript（`src/`）+ 一个 124 KB 的单文件前端（`src/console/ui.html`）
- **运行时依赖**：2 个（`ws`、`sharp`）
- **控制台接口**：11 个（含 token 鉴权、配置热更白名单）
- **离线可测**：不连 QQ 也能跑通整条对话链（`scripts/mock-onebot.mjs`）

## 界面

![控制台](docs/screenshots/console.png)

左：会话列表；中：聊天记录（可直接以这个号的身份手动发一句）；右：状态、「我记得」、刚发生的判断过程（为什么回、为什么没回）。

![表情库](docs/screenshots/stickers.jpg)

340 张表情按情绪标签索引，标签由视觉模型逐张看图产出，不是从文件名拆的。

## 解决的问题

这些都是真跑出来的事故，改法留在代码里，规则固化成 [架构说明 §10 不变量](docs/架构说明.md#10-不变量改代码时别破坏)。

| 现象 | 做法 | 位置 |
| --- | --- | --- |
| 群里「回 B 却答 A」 | 900ms 合批后仍保留每条说话人，prompt 里是 `A：…／B：…（@你）` | `src/agent/runner.ts` |
| 模型的思考过程被当正文发进群 | `content` 为空就抛错，绝不回退到 `reasoning_content` | `src/agent/llm.ts` |
| 拟人风格写在提示词里改不动 | 断句、打字延迟、错字后改、深夜变慢全部后置到发送前 | `src/agent/humanize.ts` |
| 每轮都调模型，费用涨 | `Gate` 先判该不该回，不回的消息不花 token | `src/agent/decide.ts` |
| 语音合成失败留一条听不见的语音 | TTS 失败把这条改回打字 | `src/agent/voice.ts` |
| 表情发错图 | 视觉模型看图中帧产出 `emotions` + `desc`，替代文件名拆词 | `scripts/label-stickers.mjs` |
| 掉线后没人知道 | 日志 + 控制台红色告警 + Windows 气泡；重连自动 | `src/health.ts` |

## 架构

```mermaid
flowchart LR
  Q[QQ 小号<br/>QQNT] -->|NapCat 注入| OB[OneBot v11<br/>正向 WS :3001]
  OB --> C[onebot/client.ts]
  C --> R[agent/runner.ts<br/>900ms 合批 · 调度 · 发送]
  R --> D[decide.ts<br/>该不该回]
  R --> P[prompt.ts<br/>人设 + 三档记忆 + 情境]
  P --> L[llm.ts<br/>OpenAI 兼容 + 视觉]
  L --> H[humanize.ts<br/>断句 · 延迟 · 错字]
  H --> C
  R --> V[voice.ts<br/>火山 / Edge 双引擎]
  R --> S[stickers.ts<br/>情绪标签选图]
  R <--> M[(store<br/>JSON 记忆)]
  K[console/server.ts<br/>:8788] <--> R
  SP[supervisor.mjs<br/>退避重启] --> R
```

分层、一次消息的完整生命周期（含时序图）、数据文件与上限、配置三层与热更、扩展点，见 **[docs/架构说明.md](docs/架构说明.md)**。

## 快速开始

```bash
# 1. 协议端
node scripts/setup-napcat.mjs      # 下载 NapCat 到 ./napcat
node scripts/enable-ws.mjs         # 把 :3001 正向 WS 写进配置
# 2. 登录小号：双击 login-qq.bat 扫码
# 3. 模型
cp .env.example .env               # 填 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL
# 4. 起进程（守护进程 + 内核）
npm start                          # 控制台 http://127.0.0.1:8788
```

不连 QQ 先看效果：

```bash
node scripts/mock-onebot.mjs       # 终端 A：假协议端 + 假模型
LLM_BASE_URL=http://127.0.0.1:3002/v1 LLM_API_KEY=mock node src/index.ts   # 终端 B
```

装、调参、语音、排错的完整步骤见 **[docs/使用手册.md](docs/使用手册.md)**。

## 技术栈

| 层 | 选型 | 为什么 |
| --- | --- | --- |
| 运行时 | Node ≥ 22.6，原生执行 `.ts` | 不引构建链，`node src/index.ts` 直接跑 |
| 协议 | OneBot v11 正向 WebSocket + NapCat | 接的是真实 QQ 客户端，不是模拟号 |
| 模型 | 任意 OpenAI 兼容接口（DeepSeek / 智谱 / Ollama…） | 换模型只改 `.env` 三行 |
| 后端 | `node:http` 手写路由 | 11 个接口不值得引框架 |
| 前端 | 单文件 `ui.html`（原生 JS + CSS） | 服务端每次现读，改样式刷新即生效 |
| 语音 | 火山豆包 2.0 + 微软 Edge 兜底 | 主引擎要自然，兜底要免费 |
| 图片 | `sharp` | 送模型前统一转 JPEG，GIF 取中间帧 |

## 仓库结构

```
src/
  index.ts        装配：配置 → 存储 → OneBot 客户端 → Runner → 控制台
  config.ts       三层配置（默认值 / config.json / .env）
  agent/          对话内核：决定 / 提示词 / 模型 / 拟人 / 语音 / 表情 / 提醒 / 主循环
  store/          会话记忆、人设、收件图、只增归档
  onebot/         OneBot v11 客户端与类型
  console/        server.ts（路由与 token）+ ui.html（单文件前端）
scripts/          协议端安装、体检、守护、离线自检、表情打标、语音实测
docs/             架构说明、使用手册、探针说明、截图
data/             运行时数据（人设 / 记忆 / 表情 / 语音 / 收件箱）——不入库
napcat/           NapCat 协议端与 QQ 登录态——不入库
```

## 工程自检

```bash
npm run check            # tsc --noEmit
node scripts/smoke.ts    # 离线断言：时间解析 / 指令 / 提醒 / 主动排班 / 表情库存 / 语音权限
npm run doctor           # 只读体检：缺哪个依赖、哪个端口没听、人设和记忆跟过来没有
npm run voice:check      # 语音真合成一句，报哪一步不对
```

CI 跑 `npm ci` + `npm run check`（见 `.github/workflows/ci.yml`）。

## 怎么开发的

AI 结对产出：人给约束（协议语义、状态机、验收点），AI 出实现，`tsc --noEmit` 与离线断言判对错。踩出来的事故不写进注释就写进不变量——上面「解决的问题」那 7 条，就是这套流程的产物。设计取舍见 [README 下方](#设计取舍)。

## 设计取舍

- **单仓、单进程**：内核、控制台、脚本共享 `config.ts` 与 `store/`；代价是单机单号。
- **前端不用构建**：省一条构建链，代价是没有组件化和类型检查。
- **记忆用三档 JSON**：印象 40 / 熟悉的人 15 / 答应过的事 10，删印象不影响另外两档；代价是并发写依赖单进程。
- **配置热更只开一个口子**：`POST /api/config` 白名单只允许 `behavior` / `debug`，不碰 apiKey 与端口。

## Roadmap

- [x] 内核 + 控制台 + 双引擎语音 + 表情情绪索引 + 守护进程
- [x] 离线自检与只读体检脚本
- [ ] 语音在 QQ 内的听感验收（目前只验到本地合成成功）
- [ ] 弱标签表情重打（只有画面描述、判不出情绪的约 150 张）
- [ ] 非 Windows 环境的适配验证（当前只在 Windows 验证过）

## 参与贡献

见 [CONTRIBUTING.md](CONTRIBUTING.md)。个人项目，Issue / PR 都欢迎，尤其欢迎：拟人化规则的实测反馈、语音引擎适配、非 Windows 环境验证。

## 协议

[MIT](LICENSE)

## 免责声明

本项目通过 NapCat 注入本机 QQ 客户端接入非官方协议，**只建议用不常用的小号**，并自行评估账号风险。仓库不含任何账号、密钥或聊天数据：`.env`、`config.json`、`data/`、`napcat/` 均不入库；截图中的 QQ 号已打码。
