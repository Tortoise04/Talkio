# 参与贡献

个人项目，Issue / PR 都欢迎。提之前先看一眼这里，能省两轮来回。

## 环境

- Windows（当前唯一验证过的平台）+ Node ≥ 22.6
- `npm ci` 之后即可跑，无需构建步骤

## 跑起来

```bash
npm ci
cp config.example.json config.json   # 填 llm.apiKey、onebot.wsUrl
npm run check                        # 必过
npm run doctor                       # 体检，看有没有硬伤
npm start                            # 第一次跑 debug.dryRun=true，只打印不真发
```

## 提 PR 之前

1. `npm run check` 必须绿（类型 + 依赖方向 + 关系文案 + 记忆/回复断言）
2. 动过 `src/core/gate.ts` 或判定路径 → **必须**跑 `npm run replay:gate` 和 `npm run replay:inbound`，要逐条全等
3. 动过 `src/core/memory/**` → 跑 `npm run test:memory`
4. 不要提交 `config.json`、`.env`、`data/`、`napcat/`、`.tmp/`，也不要往代码里写真实账号

## 两条硬规矩

```
core/*     不许 import '../adapter/'
core/*     不许 import 'node:fs'
```

判定与记忆必须能在没有 QQ、没有磁盘的情况下被测试。`npm run layers` 会检查这两条，`npm run check` 里已经包含。

## 风格

- 注释写"为什么"，不写"做了什么"
- 一个新开关的默认值倾向于**关**：多补一句口语没人会想到是配置问题，少补立刻能发现
- 判定的分支文案（`reason`）是对拍用的比对键，改动会让 912 组对拍全红 —— 要改就连 `tools/replay/gate-legacy.ts` 一起改，并说明理由
