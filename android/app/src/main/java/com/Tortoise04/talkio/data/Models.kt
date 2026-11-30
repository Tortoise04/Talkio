package com.Tortoise04.talkio.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonArray

/**
 * 全部字段都带默认值：后端随时可能加字段，或者某个分支少给一个字段，
 * 缺一个就让整份 state 解析失败，代价太大。
 *
 * 结构与 Talkio 的 src/console/server.ts 对齐。
 * 三处最容易踩的差异：
 *   - self 是字符串（鱼的昵称），不是对象
 *   - chats[].messages 是**条数**，不是消息数组 —— 消息要靠 /api/history 单独拉
 *   - counts 是四个数字，没有 health 接口
 */

/** GET /api/state */
@Serializable
data class ConsoleState(
    /** 鱼的昵称，例如「大肥鱼」 */
    val self: String = "",
    /** runtime 在跑（不是 QQ 在线；QQ 的事在 adapter 里） */
    val online: Boolean = false,
    /** 演练模式：判定照跑，但不真发出去 */
    val dryRun: Boolean = false,
    val tenant: String = "",
    /** cfg.relationship，形状随人格配置走，这里不猜，原样留着 */
    val relation: JsonElement? = null,
    /** 已认定的主人，personId 列表 */
    val owner: List<String> = emptyList(),
    /** config.json 里写死的 owner（还没被认领时用这个兜底） */
    val ownerBootstrap: String = "",
    val claimedAt: String? = null,
    val uptimeMs: Long = 0,
    val chats: List<ChatSummary> = emptyList(),
    val counts: Counts = Counts(),
)

/**
 * 一条会话摘要。注意 messages 是**条数**。
 *
 * key 形如 p:12345 / g:12345 / user:personId，前缀就是渠道。
 */
@Serializable
data class ChatSummary(
    val key: String = "",
    val kind: String = "private",
    val name: String = "",
    /** 内存里存着的条数 */
    val messages: Int = 0,
    /** 归档里还留着多少条（只含对方说的） */
    val archived: Int = 0,
    val archivedFrom: Long? = null,
    /** 进 prompt 的窗口大小，不是保留量 */
    val window: Int = 0,
    /** 还没接的话有几条（服务端给的是数字，不是布尔） */
    val unanswered: Int = 0,
    val lastActive: Long = 0,
    val lastSpoke: Long = 0,
    /** 最后一句的前 60 字 */
    val lastText: String = "",
) {
    val isGroup: Boolean get() = kind == "group"

    /** 有没接的话 */
    val isUnanswered: Boolean get() = unanswered > 0

    /** 从 key 前缀推渠道。服务端不单独给 channel 字段 */
    val channel: String
        get() = when {
            key.startsWith("p:") || key.startsWith("g:") -> "qq"
            key.startsWith("a:") -> "app"
            key.startsWith("app:") -> "app"
            key.startsWith("user:") -> "app"
            else -> ""
        }

    /** 列表里显示什么。App 那条不给 key、也不给「我」，统一叫「app对话」 */
    val displayName: String
        get() = if (channel == "app") "app对话" else name.ifBlank { key }

    val channelLabel: String
        get() = when (channel) {
            "qq" -> if (isGroup) "QQ群" else "QQ"
            "app" -> "App"
            else -> ""
        }
}

@Serializable
data class Counts(
    val conversations: Int = 0,
    val people: Int = 0,
    val identities: Int = 0,
    val stickers: Int = 0,
)

/** 一条消息。src 标记它来自内存（live）还是归档（archive） */
@Serializable
data class HistoryMessage(
    val ts: Long = 0,
    /** me = 鱼说的，them = 对方说的，other = 群里第三个人 */
    val role: String = "them",
    val name: String = "",
    val text: String = "",
    val src: String = "live",
)

@Serializable
data class ArchiveInfo(
    val lines: Int = 0,
    val from: Long = 0,
    val to: Long = 0,
)

/**
 * GET /api/history?key=&before=&limit=
 * limit 上限 200（服务端 clamp），默认 60；往前翻传 before=oldest。
 */
@Serializable
data class HistoryResp(
    val key: String = "",
    val kind: String = "private",
    val id: String = "",
    val name: String = "",
    /** 内存里留着的条数 */
    val stored: Int = 0,
    /** 进 prompt 的窗口大小 */
    val windowSize: Int = 0,
    val archive: ArchiveInfo = ArchiveInfo(),
    val messages: List<HistoryMessage> = emptyList(),
    /** 本页最早一条的 ts，下一页的 before 就传它 */
    val oldest: Long = 0,
    /** 还有更早的没有 */
    val hasMore: Boolean = false,
)

/** 画像的一行：{"type":"identity","text":"..."} */
@Serializable
data class ProfileLine(val type: String = "", val text: String = "")

/** 一条 L1 事实。promise 会额外带 status/dueAt/saidAs */
@Serializable
data class MemoryFact(
    val id: String = "",
    val type: String = "",
    val personId: String = "",
    /** 只在某个群成立，空 = 到哪儿都成立 */
    val group: String? = null,
    val text: String = "",
    val confidence: String = "mid",
    val source: String? = null,
    val ts: Long = 0,
    val expiresAt: Long? = null,
    val status: String? = null,
    val dueAt: Long? = null,
    val saidAs: String? = null,
)

/** GET /api/memory?person= */
@Serializable
data class MemoryResp(
    val personId: String = "",
    /** L2 画像，≤8 行 */
    val profile: List<ProfileLine> = emptyList(),
    val rewrittenAt: Long = 0,
    val version: Int = 0,
    /** L1 事实（不含 promise / taboo） */
    val facts: List<MemoryFact> = emptyList(),
    val promises: List<MemoryFact> = emptyList(),
    val taboos: List<MemoryFact> = emptyList(),
)

/** GET /api/persona */
@Serializable
data class PersonaResp(
    val path: String = "",
    /** 用户写的原文 */
    val raw: String = "",
    /** 填了关系与名字之后的样子 */
    val rendered: String = "",
)

/** 某渠道上的一个 id，指向某个人 */
@Serializable
data class IdentityDto(
    val personId: String = "",
    val channel: String = "",
    val externalId: String = "",
    val displayName: String? = null,
    val boundAt: Long = 0,
    /** manual = 用绑定码显式绑定 */
    val source: String = "manual",
)

@Serializable
data class PendingBind(
    val code: String = "",
    val personId: String = "",
    val expiresAt: Long = 0,
    val leftSeconds: Long = 0,
)

@Serializable
data class ClaimCode(
    val code: String = "",
    val expiresAt: Long = 0,
    val leftSeconds: Long = 0,
)

/** GET /api/identities */
@Serializable
data class IdentitiesResp(
    val identities: List<IdentityDto> = emptyList(),
    val pending: List<PendingBind> = emptyList(),
    val claimCodes: List<ClaimCode> = emptyList(),
)

/** POST /api/bind 的返回，personId 由服务端生成 */
@Serializable
data class BindResp(
    val code: String = "",
    val personId: String = "",
    val expiresAt: Long = 0,
    val leftSeconds: Long = 0,
)

/** POST /api/send: { ok: true } */
@Serializable
data class OkResp(val ok: Boolean = false)

/**
 * GET /api/settings 的一条。
 *
 * `value` 的类型随 `kind` 变：bool 是布尔、number/range 是数字或二元数组、
 * list 是字符串数组、其余是字符串 —— 所以按 JsonElement 收，用下面的扩展函数取。
 */
@Serializable
data class SettingSpec(
    val path: String = "",
    val label: String = "",
    val group: String = "",
    val kind: String = "text",
    val min: Double? = null,
    val max: Double? = null,
    val unit: String? = null,
    val restart: Boolean = false,
    val hint: String? = null,
    val masked: Boolean = false,
    val value: JsonElement? = null,
)

@Serializable
data class SettingsResp(
    val path: String = "",
    val settings: List<SettingSpec> = emptyList(),
)

/** POST /api/settings 的返回 */
@Serializable
data class ApplyResp(
    val ok: Boolean = false,
    val path: String = "",
    val value: JsonElement? = null,
    val restart: Boolean = false,
    val error: String? = null,
)

fun JsonElement?.asBool(fallback: Boolean = false): Boolean =
    this?.jsonPrimitive?.booleanOrNull ?: fallback

fun JsonElement?.asNum(fallback: Double = 0.0): Double =
    this?.jsonPrimitive?.doubleOrNull ?: fallback

fun JsonElement?.asText(): String = when (this) {
    null -> ""
    is JsonArray -> this.joinToString("\n") { it.jsonPrimitive.content }
    else -> this.jsonPrimitive.content
}

/** 给界面上「当前值」用的一行摘要 */
fun SettingSpec.displayValue(): String = when (kind) {
    "bool" -> if (value.asBool()) "开" else "关"
    "range" -> {
        val arr = value
        if (arr is JsonArray && arr.size >= 2) {
            "${arr[0].jsonPrimitive.content} ~ ${arr[1].jsonPrimitive.content}${unit ?: ""}"
        } else {
            "未设置"
        }
    }
    "list" -> value.asText().split("\n").filter { it.isNotBlank() }.joinToString("、").ifBlank { "空" }
    "secret" -> value.asText().ifBlank { "没填" }
    else -> {
        val t = value.asText()
        if (t.isBlank()) "未设置" else t + (unit ?: "")
    }
}

/** POST /api/chat */
@Serializable
data class ChatResp(
    val ok: Boolean = false,
    /** 模型可能回好几条气泡；空数组 = 它这次选择不说话 */
    val replies: List<String> = emptyList(),
    val reason: String? = null,
)

/** GET /api/bot */
@Serializable
data class BotResp(
    val online: Boolean = false,
    val paused: Boolean = false,
    val canRestart: Boolean = false,
    /** POST /api/bot 的返回 */
    val restarting: Boolean = false,
    val error: String? = null,
)
