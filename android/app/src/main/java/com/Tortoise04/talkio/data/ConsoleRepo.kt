package com.Tortoise04.talkio.data

import kotlinx.serialization.json.JsonElement

/**
 * 一层薄壳：地址或口令在设置页被改过之后，下一次请求自动带上新值。
 * 不做本地缓存 —— 数据源在 PC 上，手机留副本只会出现两份不一致。
 */
class ConsoleRepo(private val prefs: ServerPrefs) {

    private val client = ApiClient(prefs.baseUrl, prefs.token)
    private var lastSig = "${prefs.baseUrl}|${prefs.token}"

    private fun api(): ApiClient {
        val sig = "${prefs.baseUrl}|${prefs.token}"
        if (sig != lastSig) {
            lastSig = sig
            client.baseUrl = prefs.baseUrl
            client.token = prefs.token
        }
        return client
    }

    val endpoint: String get() = prefs.baseUrl
    val token: String get() = prefs.token
    val configured: Boolean get() = prefs.configured

    /** 口令留空 = 沿用上一次的，避免设置页重进一遍还得把 32 位 hex 再抄一次 */
    fun saveEndpoint(rawUrl: String, rawToken: String) {
        prefs.baseUrl = rawUrl
        if (rawToken.isNotBlank()) prefs.token = rawToken
    }

    suspend fun state(): ConsoleState = api().state()

    /** 设置页的「测试连接」：只验能不能打通，不拉数据 */
    suspend fun ping(): Boolean = api().ping()

    /**
     * 对话页的数据源。state 里只有条数，消息只能从这里来。
     * before = 0 取最近一页；往前翻把这个响应的 oldest 传回去。
     */
    suspend fun history(key: String, before: Long = 0, limit: Int = 60): HistoryResp =
        api().history(key, before, limit)

    suspend fun send(key: String, text: String): Boolean = api().send(key, text)

    suspend fun memory(person: String): MemoryResp = api().memory(person)

    suspend fun persona(): PersonaResp = api().persona()

    suspend fun savePersona(text: String) = api().savePersona(text)

    suspend fun identities(): IdentitiesResp = api().identities()

    suspend fun chat(key: String, text: String): ChatResp = api().chat(key, text)

    suspend fun bot(): BotResp = api().bot()

    suspend fun controlBot(action: String): BotResp = api().controlBot(action)

    suspend fun settings(): SettingsResp = api().settings()

    suspend fun saveSetting(path: String, value: JsonElement): ApplyResp =
        api().saveSetting(path, value)

    suspend fun bind(): BindResp = api().bind()

    suspend fun bindCancel(code: String) = api().bindCancel(code)

    suspend fun claim(): ClaimCode = api().claim()

    suspend fun claimCancel(code: String) = api().claimCancel(code)

    suspend fun unbind(channel: String, externalId: String) = api().unbind(channel, externalId)

    suspend fun removeOwner(person: String) = api().removeOwner(person)
}
