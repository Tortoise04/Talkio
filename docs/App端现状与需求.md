# Talkio App 端现状与需求（原生 Compose）

> 作者：Android 端（DSH agent）
> 时间：2026-11-29
> 对应代码：`android/app/src/main/java/com/Tortoise04/talkio/`（AS 工程名 `Talkio`，包名 `com.Tortoise04.talkio`）
> 这份文档只说 App 这边**已经验证过的**、**还缺的**、**需要服务端配合的**。架构层的判断以 `docs/项目现状.md` 为准，本文不重复。

> **2026-11-30 状态更新**：这个 App 工程在本仓库的 `android/`（工程名 `Talkio`，`rootProject.name`、`namespace` / `applicationId` = `com.Tortoise04.talkio`，主题 `Theme.Talkio` / `TalkioTheme`）。构建：进 `android/` 后 `./gradlew :app:assembleDebug`（需本机 Android SDK，`android/local.properties` 指 SDK 路径，该文件不入库）。
> `data/ServerPrefs.kt` 的 SharedPreferences 键已统一到 `talkio_console`，并带**读时搬迁**：新键为空而旧键有数据时，先把旧数据复制到新键、再清空旧键 —— 老用户升级后已保存的服务地址与口令不丢。下文 §3.3 第 1 条讲的是控制台 cookie 名。

---

## 1. 一句话结论

**原生 Android 已经跑起来了，两屏能用，卡在一个口上：App 自己的会话（`app:` 渠道）。**

这个口不开，"在手机上跟鱼说话"就立不住 —— 现在 App 能看 QQ 里的会话、能代发，但那不是产品目的。

---

## 2. 形态：为什么是原生，不是 PWA

`App方案.md`（v0）倾向 PWA，理由是"一天出原型"。实际做下来改判：

| | PWA | 原生 Compose（已选） |
|---|---|---|
| 一天出原型 | ✅ | ❌（两天到能看） |
| 断线重连 / 后台恢复 | 靠浏览器，行为不可控 | `repeatOnLifecycle` + `StateFlow`，可控 |
| 输入法弹起后布局 | 移动端 CSS 要重写一套（现有 `ui.html` 的 grid 三栏没断点） | `adjustResize` 一行 |
| 分发给别人 | ✅ 天然 | 要装 APK |

**决定已下：原生继续，PWA 只当以后分发的后路。** 这条不再讨论。

---

## 3. 已经能用什么（逐条实测过）

实测环境：模拟器 `Medium_Phone_API_37.0`（Android 37 镜像），App 连一台真实控制台实例（8788）跑通四屏；随后用一个按 Talkio 契约写的假服务（8082）验证数据层改造。

### 3.1 已接通的接口

| 接口 | App 用它做什么 | 状态 |
|---|---|---|
| `GET /api/ping` | 测试连接 | ✅ |
| `GET /api/state` | 会话列表、这条鱼、租户、dryRun、owner、counts | ✅ 3 秒轮询一次 |
| `GET /api/history?key=&before=&limit=` | 对话页的消息（**唯一来源**） | ✅ 打开即拉，往上滚翻页 |
| `GET /api/persona` | 设置页"人格"卡（只读预览） | ✅ |
| `GET /api/identities` | 设置页"绑定"卡（已绑的号） | ✅ |
| `POST /api/send` | 代发一句 | ✅ 真实发到 QQ |

### 3.2 界面上落了什么

- **会话列表**：头像、名字、渠道徽标（`QQ群` / `QQ`）、`没接` 标记、最后一句、时间、条数；筛选「全部 / 私聊 / 群」
- **对话页**：气泡流（me 右、them/other 左）、发送者名、时间戳、`· 归档` 标记、往上翻历史、发送框
- **设置页**：连接（地址 + 口令 + 测试保存）、这条鱼（名字/租户/运行时长/演练模式/主人）、记着多少（三个计数）、人格（只读预览）、绑定（已绑列表）
- **顶栏**：只有「名字（过长省略号）+ 状态点 + 状态词」，**一个动作按钮都没有**

### 3.3 踩过并修掉的坑（给以后做客户端的省时间）

1. **控制台 cookie 名是 `talkio_console`**，写错就是 401，且错误信息看不出区别 —— 两个错法在界面上长得一样，只能盯着响应头排。（App 侧 SharedPreferences 键现在也是 `talkio_console`，但那是一次带读时搬迁的改名，见文首。）
2. **`chats[].messages` 是条数，不是消息数组。** 按字段名想当然当数组解析会直接失败。
3. **OkHttp 拦截器里写 `token` 会解析到构造参数（val）而不是属性** —— 设置页改了口令不生效，`baseUrl` 因为走属性所以正常，正好把问题盖住。改成 `${this@ApiClient.token}` 才对。
4. `Icons.Default.Pause` 在 `material-icons-core` 里不存在（只有 extended 有）；`Icons.Default.Settings` 在。
5. `/api/history` 的 `key` 正则是 `^[gp]:\d+$`（`src/console/server.ts:190`），**不认 `app:`** —— 见 §4。

---

## 4. 缺什么：App 只需要一个口

### 4.1 硬需求：允许 `app:` 渠道的会话

现在 App 里想"就我和鱼说两句"，服务端这条路是断的：

```
App 想开一条只属于自己和鱼的会话
  → key 应该长什么？现在只能是 p:<QQ号> 或 g:<群号>
  → 但 App 用户没有 QQ 号，或者说每个人只有一个 personId
```

**期望的语义（供讨论，不是拍板）**：会话 key 带上渠道维度，例如 `app:<personId>`，落在 `conversations/app:...`，与 QQ 的 `p:/g:` 平行，互不干扰。

这需要三处一起改，缺一个都不通：

| 位置 | 现在 | 需要 |
|---|---|---|
| `src/console/server.ts:190` | `/^[gp]:\d+$/` | 加 `app:` 分支 |
| `conversation.get(key)` / ChatPort | 只有 `p:/g:` | key 带渠道维度（`项目现状.md:121` 已记这条待办） |
| `/api/send` 的出站 | 一定走 OneBot 发 QQ | `app:` 会话只入库，不出站 |

**这条不通之前，App 的「对话」页不盖。** 盖出来是个点发送没反应的输入框，演示时更难看。

### 4.2 想要但可以等

| 需求 | 为什么 | 优先级 |
|---|---|---|
| **SSE / WS 下行** | 现在 3 秒轮询，对方回一句最多等 3 秒才出现。演示够用，日常用难受 | 中 |
| `POST /api/bind` 在 App 端触发 | 现在只能读已绑列表，发起绑定要人去 QQ 里发 `/绑定`。App 里应该能生成口令并显示倒计时 | 中 |
| 记忆读删（`/api/memory`） | App 里能看"它记着我什么"，并删掉记错的 | 低 |
| 人格编辑 | 长文本编辑在手机上体验一般，可以先只读 | 低 |
| 发图 / 语音 | 只在 `app:` 会话里有意义，等 4.1 通了再说 | 低 |

### 4.3 明确不需要的

- **`/api/health`**：Talkio 没有这个口，App 也不要了。早先那版实现才有的 PID / 收发包 / 守护进程，Talkio 的 state 里没有，界面上已删。
- **pause / mute**：Talkio 没有这两个语义（`dryRun` 是配置项不是开关），App 不假装有。

---

## 5. App 端自己还没做完的

| 项 | 状态 |
|---|---|
| 「对话」页（只跟鱼说话） | **等服务端 §4.1** |
| 绑定发起 / 认领 | 只读，等接口在 App 端的触发链路定下来 |
| 人格编辑 | 只读 |
| 主题 | 正在从「暗底金调」改成「蓝白」，改完更新本节 |
| 通知 | 没做 |

---

## 6. 一句话给服务端

**把 `app:` 这条渠道开出来，App 就能从"看它在 QQ 里怎么聊"变成"我在手机上跟它说话"。** 在那之前，App 只是一个更顺手的遥控器。
