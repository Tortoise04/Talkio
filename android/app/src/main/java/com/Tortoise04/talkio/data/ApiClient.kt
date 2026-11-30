package com.Tortoise04.talkio.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

/**
 * 后端的每一种失败都得单独认出来。
 * 全合成一句「网络错误」的话，演示现场卡住时没人知道是口令、IP 变了、还是协议端掉了。
 */
class ApiException(
    val kind: Kind,
    override val message: String,
) : Exception(message) {
    enum class Kind {
        UNAUTHORIZED,
        UNREACHABLE,
        BAD_REQUEST,
        PROTOCOL_DOWN,
        SERVER,
    }
}

class ApiClient(baseUrl: String, token: String) {

    @Volatile
    var baseUrl: String = baseUrl

    @Volatile
    var token: String = token

    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
        coerceInputValues = true
        explicitNulls = false
    }

    private val http = OkHttpClient.Builder()
        .connectTimeout(4, TimeUnit.SECONDS)
        .readTimeout(12, TimeUnit.SECONDS)
        .callTimeout(18, TimeUnit.SECONDS)
        .retryOnConnectionFailure(false)
        .addInterceptor { chain ->
            // 后端认的是 cookie，不是 header；只在 URL 上带 ?t= 只能过一次性。
            // 这里必须写 this@ApiClient.token：直接写 token 会解析到构造参数（一个 val），
            // 拦截器就永远拿着对象刚创建时那个口令，后来在设置页改成什么都不会生效。
            val req = chain.request().newBuilder()
                .header("Cookie", "$COOKIE_NAME=${this@ApiClient.token}")
                .header("Accept", "application/json")
                .build()
            chain.proceed(req)
        }
        .build()

    val endpoint: String get() = baseUrl.trim().trimEnd('/')

    // ---------- 读 ----------

    suspend fun state(): ConsoleState =
        json.decodeFromString(call("/api/state"))

    suspend fun ping(): Boolean = runCatching { call("/api/ping") }.isSuccess

    /**
     * 拉某个会话的聊天记录。
     * key 只认 p:<数字> / g:<数字>（服务端用正则卡的），limit 上限 200。
     * 往前翻：把上一页的 oldest 传进 before。
     */
    suspend fun history(key: String, before: Long = 0, limit: Int = 60): HistoryResp {
        val sb = StringBuilder("/api/history?key=").append(enc(key)).append("&limit=").append(limit)
        if (before > 0) sb.append("&before=").append(before)
        return json.decodeFromString(call(sb.toString()))
    }

    /** person 形如 qq:12345 / app:xxxx */
    suspend fun memory(person: String): MemoryResp =
        json.decodeFromString(call("/api/memory?person=${enc(person)}"))

    suspend fun persona(): PersonaResp = json.decodeFromString(call("/api/persona"))

    suspend fun identities(): IdentitiesResp = json.decodeFromString(call("/api/identities"))

    /**
     * App 自己的对话。服务端会真的调模型、把问和答都写进 `a:<personId>` 这条会话。
     * replies 可能为空数组 —— 模型选择不吭声也是合法结果，不是失败。
     */
    suspend fun chat(key: String, text: String): ChatResp =
        json.decodeFromString(
            call(
                "/api/chat",
                buildJsonObject {
                    put("key", key)
                    put("text", text)
                }.toString(),
            ),
        )

    suspend fun bot(): BotResp = json.decodeFromString(call("/api/bot"))

    suspend fun controlBot(action: String): BotResp =
        json.decodeFromString(
            call(
                "/api/bot",
                buildJsonObject { put("action", action) }.toString(),
            ),
        )

    suspend fun settings(): SettingsResp = json.decodeFromString(call("/api/settings"))

    /** value 按类型现场构造（JsonPrimitive / JsonArray），见 [com.Tortoise04.talkio.data.SettingSpec] */
    suspend fun saveSetting(path: String, value: JsonElement): ApplyResp =
        json.decodeFromString(
            call(
                "/api/settings",
                buildJsonObject {
                    put("path", path)
                    put("value", value)
                }.toString(),
            ),
        )

    // ---------- 写 ----------

    /** 让它手动说一句。返回 false = 服务端说这次没发出去（key 不认识之类） */
    suspend fun send(key: String, text: String): Boolean {
        val body = buildJsonObject {
            put("key", key)
            put("text", text)
        }.toString()
        return json.decodeFromString<OkResp>(call("/api/send", body)).ok
    }

    suspend fun savePersona(text: String) {
        call("/api/persona", buildJsonObject { put("text", text) }.toString())
    }

    /** 发一个绑定口令：服务端生成 personId 和 6 位码，在 QQ 里发 /绑定 <码> 就挂上了 */
    suspend fun bind(): BindResp =
        json.decodeFromString(call("/api/bind", "{}"))

    suspend fun bindCancel(code: String) {
        call("/api/bind/cancel", buildJsonObject { put("code", code) }.toString())
    }

    /** 发一个认领码：在 QQ 里发 /认领 <码> 把自己变成主人 */
    suspend fun claim(): ClaimCode =
        json.decodeFromString(call("/api/claim", "{}"))

    suspend fun claimCancel(code: String) {
        call("/api/claim/cancel", buildJsonObject { put("code", code) }.toString())
    }

    suspend fun unbind(channel: String, externalId: String) {
        call("/api/unbind", buildJsonObject {
            put("channel", channel)
            put("externalId", externalId)
        }.toString())
    }

    suspend fun removeOwner(person: String) {
        call("/api/owner", buildJsonObject {
            put("person", person)
            put("action", "remove")
        }.toString())
    }

    // ---------- 内部 ----------

    private fun enc(s: String): String = URLEncoder.encode(s, "UTF-8")

    private suspend fun call(path: String, body: String? = null): String =
        withContext(Dispatchers.IO) {
            val base = endpoint
            if (base.isEmpty()) {
                throw ApiException(ApiException.Kind.UNAUTHORIZED, "还没填服务器地址")
            }
            // 空口令发出去只会被服务端 401，界面上看不出是「没填」还是「抄错」，
            // 而且会真的发出一个 talkio_console= 的空 Cookie，所以在这里先拦住。
            if (token.isBlank()) {
                throw ApiException(
                    ApiException.Kind.UNAUTHORIZED,
                    "还没填口令：PC 上 config.json 里的 console.token",
                )
            }
            val url = base + path
            val builder = Request.Builder().url(url)
            val req = if (body == null) {
                builder.get().build()
            } else {
                builder.post(body.toRequestBody(JSON_MEDIA)).build()
            }
            try {
                http.newCall(req).execute().use { resp ->
                    val text = resp.body?.string().orEmpty()
                    if (resp.isSuccessful) return@use text
                    throw when (resp.code) {
                        401, 403 -> ApiException(
                            ApiException.Kind.UNAUTHORIZED,
                            "口令不对：检查 config.json 里的 console.token",
                        )

                        400 -> ApiException(ApiException.Kind.BAD_REQUEST, errOf(text, "参数不对"))
                        404 -> ApiException(ApiException.Kind.BAD_REQUEST, errOf(text, "接口或会话不存在"))
                        503 -> ApiException(
                            ApiException.Kind.PROTOCOL_DOWN,
                            errOf(text, "协议端未连接"),
                        )

                        else -> ApiException(
                            ApiException.Kind.SERVER,
                            "HTTP ${resp.code} ${errOf(text, "")}".trim(),
                        )
                    }
                }
            } catch (e: ApiException) {
                throw e
            } catch (e: IOException) {
                throw ApiException(
                    ApiException.Kind.UNREACHABLE,
                    "连不上 $base（${e.javaClass.simpleName}）",
                )
            }
        }

    private fun errOf(body: String, fallback: String): String =
        runCatching {
            json.parseToJsonElement(body).jsonObject["error"]?.jsonPrimitive?.content
        }.getOrNull()?.takeIf { it.isNotBlank() } ?: fallback

    companion object {
        /** Talkio 的 src/console/server.ts:38 */
        const val COOKIE_NAME = "talkio_console"
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
    }
}
