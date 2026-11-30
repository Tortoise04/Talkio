# Talkio App 端

Talkio 是一个单进程运行的 QQ AI 人格服务。本仓库的 `android/` 是它的原生 Android 客户端，包名 `com.Tortoise04.talkio`，Kotlin + Jetpack Compose（Material3）。

客户端不含模型、人格与记忆：这些都在 PC 上的 Talkio 进程里。App 通过控制台的 HTTP 接口读写，本地只保存「控制台地址」与「口令」两项（`android/app/src/main/java/com/Tortoise04/talkio/data/ServerPrefs.kt:6`）。同一份记忆同时供 QQ 渠道与 App 渠道使用，所以 App 不是第二个机器人，而是同一个人格（项目内称「鱼」）的另一个入口（`src/core/runtime.ts:741-747`）。

## 1 渠道模型

### 1.1 三种会话键

会话键由「渠道前缀 + 渠道内标识」拼成，全仓库按前缀区分渠道：

| 会话键 | 渠道 | 前缀来源 | `/api/state` 里的 `kind` |
| --- | --- | --- | --- |
| `p:<uin>` | QQ 私聊 | 协议端私聊消息 | `private` |
| `g:<群号>` | QQ 群 | 协议端群消息 | `group` |
| `a:<personId>` | App | 控制台 `POST /api/chat` 的 `key` | `app` |

三种前缀在服务端两处被显式识别：`/api/state` 与 `/api/history` 的 kind 判定（`src/console/server.ts:185-189`、`src/console/server.ts:247-252`）；上下文归档目录转回会话键时也只认这三种（`src/core/conversation.ts:188-189`）。

### 1.2 `app:<id>` 是身份，不是会话键

`app:<id>` 是 personId，代表一个人；它由服务端生成，字符集去掉易混的 `0/O/1/I/L` 共 31 个字符，长度 6 位（`src/core/binding.ts:20`、`src/core/binding.ts:32-37`）。控制台不接受调用方指定 personId，`POST /api/bind` 里即使带了 `person` 字段也会被忽略并记一条告警（`src/console/server.ts:413-418`）。

记忆挂在 personId 上，不挂在会话键上，因此同一个人在 QQ 与 App 两侧是两份对话、一份记忆（`src/core/runtime.ts:745-746`）。

| 写法 | 是什么 | 用在哪里 | 证据 |
| --- | --- | --- | --- |
| `app:xxxxxx` | personId：一个人的身份 | `/api/memory?person=`、`/api/identities` 的 `personId`、会话里的 `id` | `src/core/binding.ts:36`、`src/console/server.ts:301-306` |
| `a:<personId>` | App 渠道的会话键：一段对话 | `/api/history?key=`、`POST /api/chat` 的 `key` | `src/console/server.ts:241`、`src/core/runtime.ts:752` |
| `a:app:xxxxxx` | 上面两者相接，即 App 客户端自己那一段对话 | 客户端字段 `appKey` | `ServerPrefs.kt:43-44`、`ConsoleViewModel.kt:102` |

`app:` 不是第四种会话键前缀。`/api/history` 的校验正则只接受 `p:`、`g:`、`a:`（`src/console/server.ts:241`），把 `app:xxxxxx` 直接当 `key` 传进来会得到 400 与一句提示（`src/console/server.ts:242`）。

服务端只认自己生成的 personId；客户端另有一份本地 personId，首次启动时生成 6 位小写字母数字并写入 `person_id`，此后固定不变（`ServerPrefs.kt:26-41`），会话键即 `"a:" + personId`（`ServerPrefs.kt:43-44`）。客户端使用的字符集是 36 个字符（`ServerPrefs.kt:92`），与服务端那 31 个字符不同，两者产出的都是 `app:` 加 6 位小写。

### 1.3 消息的 role 在 `a:` 会话里是反的

`/api/history` 返回的每条消息用 `role` 表示归属：`me` 是鱼说的话，`them` 是对话对面的人说的话（`Models.kt:104-107`）。App 渠道沿用同一套字段，但「对面的人」就是手机前的人：鱼把收到的句子记成 `them`（`src/core/runtime.ts:777`），把自己说的话记成 `me`（`src/core/runtime.ts:798-810`）。客户端因此在气泡组件上用一个 `isApp` 参数翻转左右，`them` 显示在右侧（`ChatScreen.kt:171-180`）。

接入方读 `a:` 会话的历史时，按 `me` = 鱼、`them` = 用户理解即可，不必按「自己/别人」理解。

## 2 界面

### 2.1 四层与导航

一个 Activity（`MainActivity.kt:20`）、一个 ViewModel（`ConsoleViewModel.kt:96`）；四个可显示层用 Compose 的布尔状态与一个 `openKey` 做覆盖，没有引入 navigation-compose（`AppRoot.kt:15-24`）。

本节起的 android 侧文件路径省略前缀 `android/app/src/main/java/com/Tortoise04/talkio/`，例如 `ui/TalkScreen.kt` 指该前缀下的 `ui/TalkScreen.kt`。

| 层 | 源码 | 内容 |
| --- | --- | --- |
| 对话页（根层） | `ui/TalkScreen.kt` | 与鱼的一问一答，走 `a:` 会话；底部输入行调 `POST /api/chat`（`TalkScreen.kt:184-238`） |
| 设置页（覆盖层） | `ui/SettingsScreen.kt` | 连接、人设、计数、会话入口、人格、绑定、参数（`SettingsScreen.kt:123-153`） |
| 会话列表（覆盖层） | `ui/ChatListScreen.kt` | 全部会话摘要，可按「全部 / 私聊 / 群」筛选（`ChatListScreen.kt:46-47`） |
| 会话详情（覆盖层） | `ui/ChatScreen.kt` | 单条会话的消息，只读（`ChatScreen.kt:92-165`） |

层级关系：对话页是根；设置页由对话页顶栏的齿轮打开；会话列表可从设置页进入；会话详情由列表点进（`AppRoot.kt:27-29`、`AppRoot.kt:56-88`）。会话列表与详情只读、不发消息（`AppRoot.kt:15-24`）。

首次安装且未配置地址时只显示设置页的连接卡（`AppRoot.kt:52-54`、`SettingsScreen.kt:106-113`）。

### 2.2 顶栏取舍

三处顶栏各自只保留与所在层有关的信息：

- 对话页顶栏：头像、名字、状态点与状态文本（连接与否、演练中提示），右侧一个齿轮进入设置（`TalkScreen.kt:88-123`）。
- 会话列表顶栏：身份、连接状态、地址、会话数，不放暂停、静音、齿轮这类动作按钮；对应动作都收在设置页（`ChatListScreen.kt:92-97`）。
- 会话详情顶栏：返回、名字、渠道标签、条数，以及会话未被接上时的标记，右侧不留按钮（`ChatScreen.kt:92-125`）。

### 2.3 设置页的卡片

顺序为连接卡、人设卡、记忆计数卡、会话入口、人格卡、绑定卡、参数卡（`SettingsScreen.kt:123-153`）。

- 连接卡：地址与口令输入、「测试并保存」（`SettingsScreen.kt:161-274`、`ConsoleViewModel.kt:319-356`）。
- 人设卡与记忆计数卡：名字、租户、运行时长、演练模式、主人；会话数 / 认得的人数 / 绑定的号数（`SettingsScreen.kt:308-343`）。
- 人格卡：只读展示人格正文前 600 字与文件路径，唯一个动作是「重读」（`SettingsScreen.kt:345-380`）。
- 绑定卡：只读列出已绑的号与待确认的码（`SettingsScreen.kt:382-428`）。
- 参数卡：按服务端返回的白名单逐项渲染，一行一项，点开才编辑，改一项写一项，没有整体保存按钮；标了需要重启的项在行内注明（`SettingCards.kt:57-63`、`SettingCards.kt:87-108`、`SettingCards.kt:114-158`）。

## 3 接口契约

### 3.1 鉴权

所有控制台接口通过 cookie `talkio_console` 鉴权（`src/console/server.ts:44`、`src/console/server.ts:74-82`）。配置了 `console.token` 才设门槛，为空时不校验（`src/console/server.ts:97-99`）。带 `?t=<token>` 访问一次即下发 cookie，有效期 30 天（`Max-Age=2592000`），HttpOnly、SameSite=Lax（`src/console/server.ts:106-119`）；未带或错口令一律 401（`src/console/server.ts:120-128`）。

客户端在 OkHttp 拦截器里为每个请求加该 cookie，口令为空时在本地直接拦下、不发请求（`ApiClient.kt:56-65`、`ApiClient.kt:190-197`）。

### 3.2 接口表

| 方法 | 路径 | 用途 | 关键约束 |
| --- | --- | --- | --- |
| GET | `/api/ping` | 存活探测 | 恒回 `{ ok: true }`（`src/console/server.ts:138-141`） |
| GET | `/api/state` | 运行状态 + 会话摘要 | `chats` 按 `lastActive` 降序、最多 60 条（`src/console/server.ts:209-210`）；`chats[].messages` 是条数，不是消息数组（`src/console/server.ts:198`） |
| GET | `/api/history?key=&before=&limit=` | 单条会话的消息 | `key` 必须匹配 `^[gpa]:[\w:-]+$`（`src/console/server.ts:241`）；`limit` 取 1 到 200，默认 60（`src/console/server.ts:246`）；`before` 是不含边界的游标（`src/console/server.ts:237`） |
| GET | `/api/persona` | 人格全文 | 返回 `path` / `raw` / `rendered`（`src/console/server.ts:321-327`） |
| POST | `/api/persona` | 覆盖人格 | body 为 `{ text }`（`src/console/server.ts:330-340`） |
| GET | `/api/identities` | 已绑的号与待确认的码 | `pending` 与 `claimCodes` 各带 `leftSeconds`（`src/console/server.ts:359-371`） |
| GET | `/api/memory?person=` | 某个人的记忆 | 必须带 `person`，否则 400（`src/console/server.ts:301-306`） |
| POST | `/api/chat` | 在 App 里说一句并取回复 | body 为 `{ key, text }`，`key` 必须以 `a:` 开头（`src/core/runtime.ts:752`）；回复只入库、不出站（`src/console/server.ts:464`）；`replies` 允许为空数组（`src/core/runtime.ts:793-797`） |
| POST | `/api/send` | 以鱼的身份往 QQ 侧发言 | `key` 以 `a:` 开头直接 400，并提示改用 `/api/chat`（`src/console/server.ts:455-458`） |
| GET | `/api/settings` | 参数白名单与当前值 | 口令类字段掩码返回（`src/console/server.ts:342-357`） |
| POST | `/api/settings` | 改一项参数 | 只接受白名单里的 key，一次一项，写回 `config.json`（`src/console/server.ts:342-357`） |
| GET | `/api/bot` | 连接状态 | 返回在线、暂停、可重启等（`src/console/server.ts:144-179`） |
| POST | `/api/bot` | 启停控制 | `action` 取 `start` / `stop` / `pause` / `resume` / `restart`（`src/console/server.ts:144-179`） |
| POST | `/api/bind`、`/api/bind/cancel`、`/api/claim`、`/api/claim/cancel`、`/api/owner`、`/api/unbind` | 绑定、认领、主人与解绑 | personId 由服务端生成（`src/console/server.ts:412-422`）；绑定口令 8 位、10 分钟有效、一次性（`src/core/binding.ts:21-22`） |

### 3.3 `POST /api/chat` 与 `a:` 会话

请求的 `key` 就是会话键，服务端取 `key.slice(2)` 作为 personId（`src/core/runtime.ts:758`），走完「取最近若干条对话 → 模型 → 记回会话」后返回，不发往任何协议端（`src/core/runtime.ts:748-810`、`src/console/server.ts:464`）。

返回体的 `ok` 表示这次调用是否被接受，`replies` 是本次生成的气泡文本，模型选择不说话时为空数组（`src/core/runtime.ts:793-797`、`Models.kt:305-312`）。

### 3.4 客户端已实现的范围

`android/.../data/ApiClient.kt:72-178` 覆盖了上表全部接口，`ConsoleRepo.kt:34-77` 逐个转发。当前界面实际触发的是 `/api/state`、`/api/history`、`/api/chat`、`/api/persona`、`/api/identities`、`/api/settings`（读与写）；其余方法有实现但没有界面入口（界面调用点见 `AppRoot.kt:32-49`、`ConsoleViewModel.kt:119`、`ConsoleViewModel.kt:161`、`ConsoleViewModel.kt:200`、`ConsoleViewModel.kt:247`、`ConsoleViewModel.kt:255`、`ConsoleViewModel.kt:263`、`ConsoleViewModel.kt:282`）。

## 4 连接与构建

### 4.1 服务端

控制台默认监听 `127.0.0.1:8789`，`console.access` 取 `local` / `lan` / `tunnel`，默认 `local`（`src/infra/config.ts:317-324`、`src/infra/config.ts:40`）。

| `console.access` | 监听地址 | 口令要求 |
| --- | --- | --- |
| `local` | `127.0.0.1` | 不要求 |
| `lan` | `0.0.0.0` | `console.token` 至少 16 位 |
| `tunnel` | `0.0.0.0` | `console.token` 至少 16 位 |

监听地址由 `bindHostFor` 决定，`lan` 走 `0.0.0.0`、其余走 `127.0.0.1`（`src/infra/config.ts:529-532`）；`access` 不是 `local` 时 token 不足 16 位会直接抛错、进程起不来（`src/infra/config.ts:535`、`src/infra/config.ts:560-581`）。`npm run lan` 会打印一个现成的 token（`src/infra/config.ts:569-580`）。

### 4.2 客户端

安装后先填控制台地址与口令，点「测试并保存」：保存时用 `/api/state` 验证能否连上（`ConsoleViewModel.kt:319-356`）。地址不写协议时自动补 `http://`、结尾斜杠被去掉（`ServerPrefs.kt:101-109`）。设置页的地址预填值只是一个常量（`ServerPrefs.kt:94-99`），换机器要自己改。

客户端本地存储用 SharedPreferences，文件名 `talkio_console`（`ServerPrefs.kt:47`）。旧版本用过 `dyu_console`，读取时若新键为空而旧键有内容，先整份复制再清空旧键（`ServerPrefs.kt:55-86`）。

### 4.3 构建

```bash
cd android && ./gradlew :app:assembleDebug
```

工程配置：`applicationId` 与 `namespace` 均为 `com.Tortoise04.talkio`，`minSdk 24`、`targetSdk 37`、`compileSdk 37`（`android/app/build.gradle.kts:8-16`）；依赖为 Compose Material3、OkHttp 与 kotlinx.serialization（`android/app/build.gradle.kts:41-53`）。`android/local.properties` 由本机 Android Studio 生成、指向该机 SDK 路径，不进版本库。

## 5 当前限制

以下每一条都指代码里没有这个能力。

- 消息列表不轮询。`/api/state` 每 3 秒刷新一次（`ConsoleViewModel.kt:109-115`），只更新会话摘要；对话页的消息只在进入页面、发送成功后、上翻时拉取（`AppRoot.kt:32-34`、`ConsoleViewModel.kt:205`）。鱼主动说出的话不会自动出现在 `a:` 对话页上。
- 没有推送通道。客户端只用 OkHttp 请求/响应，没有 SSE 或 WebSocket 客户端，页面切到后台即停止刷新（`MainActivity.kt:36-40`、`ApiClient.kt:51-55`）。
- 消息只有文本。`POST /api/chat` 只接收 `text` 字段，消息结构里没有图片、语音、文件字段（`src/console/server.ts:467-469`、`Models.kt:104-112`）。
- 会话列表与会话详情只读。详情页没有输入控件，界面里的发送入口只有对话页的 `a:` 会话（`ChatScreen.kt:92-165`、`AppRoot.kt:15-24`）。
- 人格只读。设置页只有「重读」，`POST /api/persona` 在客户端有实现但界面没有入口（`SettingsScreen.kt:345-380`、`ConsoleRepo.kt:34-77`）。
- 绑定与认领只读。绑定卡只展示已绑的号与待确认的码，`/api/bind`、`/api/claim` 等有实现但界面没有入口（`SettingsScreen.kt:382-428`）。
- 代发接口在界面没有入口。`POST /api/send` 有客户端方法，界面没有调用点（`ConsoleViewModel.kt:218-241`、`ChatScreen.kt:92-165`）。
- 没有本地缓存。客户端不在手机上留存对话副本，断线时只能显示上一次成功拉到的内容（`ConsoleRepo.kt:5-8`）。
- personId 无法在界面重建。客户端首次启动生成后固定写入，界面没有重建入口，换掉即等于换一段会话（`ServerPrefs.kt:26-41`）。
