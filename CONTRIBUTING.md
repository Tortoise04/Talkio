# 参与贡献

个人项目，Issue / PR 都欢迎。提之前先看一眼这里，能省两轮来回。

## 环境

- Windows（当前唯一验证过的平台）+ Node ≥ 22.6
- `npm ci` 之后即可跑，无需构建

## 跑起来

```bash
npm ci
npm run check            # tsc --noEmit
node scripts/smoke.ts    # 离线断言，不需要 QQ
npm run doctor           # 只读体检，看缺什么
```

不连 QQ 走完整条链路：

```bash
node scripts/mock-onebot.mjs
LLM_BASE_URL=http://127.0.0.1:3002/v1 LLM_API_KEY=mock node src/index.ts
```

## 代码约定

1. **保持依赖只有两个**（`ws`、`sharp`）。要加新依赖，先说明为什么现有能力做不到。
2. **不引构建链**。源码就是 `node xx.ts` 直接跑的 TypeScript；前端是单个 `ui.html`。
3. **不要在注释里写"AI 生成"或作者署名**；写为什么这么改。
4. **不要提交**：`.env`、`config.json`、`data/`、`napcat/`、日志。`.gitignore` 已经挡住，别再手工加。
5. **碰这几处要特别小心**（改坏会直接跑到用户群里）：
   - `src/agent/llm.ts`：正文为空时的行为
   - `src/agent/runner.ts`：合批时说话人的保留方式
   - `src/agent/prompt.ts`：`[存表情]` / `[提醒:]` 只在主人轮次出现
   - `src/agent/voice.ts`：合成失败必须退回打字

   这四条写在 [docs/架构说明.md](docs/架构说明.md) 的「不变量」一节。

## 提交 PR

- 标题写改了什么，正文写"复现路径 / 改法 / 怎么验的"
- 提交前跑过 `npm run check` 与 `node scripts/smoke.ts`，把结果贴进正文
- 涉及拟人化参数（`humanize.*`、`behavior.*`）的改动，附一段真实对话截图或日志，说明改前改后的差别

## 报告问题

用 Issue 模板。附上：

- 现象与时间点
- `npm run doctor` 的输出（可自行打码）
- 相关日志片段（`.tmp/bot.log`，同样请先打码账号）
