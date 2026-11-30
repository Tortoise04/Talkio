package com.Tortoise04.talkio.ui

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.Tortoise04.talkio.data.ApiException
import com.Tortoise04.talkio.data.ChatSummary
import com.Tortoise04.talkio.data.ConsoleRepo
import com.Tortoise04.talkio.data.ConsoleState
import com.Tortoise04.talkio.data.HistoryMessage
import com.Tortoise04.talkio.data.IdentitiesResp
import com.Tortoise04.talkio.data.PersonaResp
import com.Tortoise04.talkio.data.ServerPrefs
import com.Tortoise04.talkio.data.SettingSpec
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.JsonArray
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * QQ 昵称里常被塞进自己的号，比如「大肥鱼（不白吃大白饭版 2598809478）」。
 * 状态栏那一行本来就窄，把尾巴上的号去掉再显示。
 */
/** persona.md 第一行通常写「名字：泡泡（别人也这么叫…）」，取冒号后到括号前那一截 */
fun personaDeclaredName(raw: String): String {
    val m = Regex("""名字\s*[：:]\s*([^\s（(，,、]+)""").find(raw) ?: return ""
    return m.groupValues.getOrNull(1)?.trim().orEmpty()
}

fun cleanName(raw: String): String =
    raw.replace(Regex("""\s*[（(][^）)]*?\d{5,}\s*[)）]\s*$"""), "").trim().ifBlank { raw.trim() }

enum class Conn { Unknown, Live, Down }

data class UiState(
    val conn: Conn = Conn.Unknown,
    /** 断线时保留上一份，不许清空 —— 现场断网一次就白屏，演示没法看 */
    val state: ConsoleState? = null,
    val error: String? = null,
    val sending: Boolean = false,
    val configured: Boolean = false,
    val endpoint: String = "",
    val lastSyncAt: Long = 0,

    /** 当前打开的会话 key —— 只有和它对上，history 才允许被用 */
    val historyKey: String? = null,
    /** 消息只从 /api/history 来：state 里的 chats[].messages 是条数，不是消息 */
    val history: List<HistoryMessage> = emptyList(),
    val historyOldest: Long = 0,
    val historyHasMore: Boolean = false,
    val historyLoading: Boolean = false,

    /** 设置页才用，进页面时才拉 */
    val persona: PersonaResp? = null,
    val identities: IdentitiesResp? = null,
    val settings: List<SettingSpec> = emptyList(),
    val settingsLoaded: Boolean = false,
    /** 正在写盘的那一项 path —— 只锁它自己，不锁整页 */
    val savingPath: String? = null,

    /** App 自己的渠道会话 key，形如 a:app:xxxxxx；首次启动时本地生成后固定 */
    val appKey: String = "",
) {
    /** 去掉 QQ 昵称尾巴上的号码 —— 状态栏一行放不下，也没必要露 */
    /** config 的 behavior.names[0] —— 没有 persona.md 时最后的依据 */
    private fun configName(): String {
        val spec = settings.firstOrNull { it.path == "behavior.names" } ?: return ""
        val el = spec.value ?: return ""
        return if (el is JsonArray) el.firstOrNull()?.jsonPrimitive?.contentOrNull?.trim().orEmpty() else ""
    }

    /**
     * 左上角显示什么：人设叫什么就显示什么。
     * 三级兜底 —— QQ 昵称（连了协议端才有）→ persona.md 第一行的「名字：」→ config 的 behavior.names[0]。
     */
    val selfName: String
        get() = cleanName(state?.self.orEmpty())
            .ifBlank { personaDeclaredName(persona?.raw.orEmpty()) }
            .ifBlank { configName() }
            .ifBlank { "它" }
    val online: Boolean get() = state?.online ?: false
    val dryRun: Boolean get() = state?.dryRun ?: false
    val uptimeMs: Long get() = state?.uptimeMs ?: 0
    val chats: List<ChatSummary> get() = state?.chats.orEmpty()

    fun chat(key: String?): ChatSummary? = chats.firstOrNull { it.key == key }
}

class ConsoleViewModel(app: Application) : AndroidViewModel(app) {

    private val prefs = ServerPrefs(app)
    private val repo = ConsoleRepo(prefs)

    /** 这台设备在服务端的身份，会话 key 就是 a:<它> */
    val appKey: String = prefs.chatKey

    private val _ui = MutableStateFlow(
        UiState(configured = prefs.configured, endpoint = prefs.baseUrl, appKey = appKey)
    )
    val ui: StateFlow<UiState> = _ui.asStateFlow()

    /** 由 Activity 在 RESUMED 期间驱动：切后台就停，回来重新拉 */
    suspend fun poll() {
        while (true) {
            refreshState()
            delay(3000)
        }
    }

    private suspend fun refreshState() {
        try {
            val s = repo.state()
            _ui.update {
                it.copy(
                    conn = Conn.Live,
                    state = s,
                    error = null,
                    configured = true,
                    endpoint = prefs.baseUrl,
                    lastSyncAt = System.currentTimeMillis(),
                )
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            _ui.update {
                it.copy(
                    conn = if (e.kind == ApiException.Kind.UNREACHABLE) Conn.Down else it.conn,
                    error = e.message,
                )
            }
        }
    }

    // ---------- 对话 ----------

    /**
     * 打开对话页时拉最近一页；before 传上一页的 oldest 就是往前翻。
     *
     * history 和 state 是两条独立的数据流：state 每 3 秒刷新只动会话摘要，
     * 不碰这里。所以刷新不会把已经翻出来的消息冲掉 —— 这是刻意的。
     */
    fun loadHistory(key: String, before: Long = 0) {
        viewModelScope.launch {
            _ui.update {
                if (it.historyKey != key) {
                    it.copy(historyKey = key, history = emptyList(), historyOldest = 0,
                        historyHasMore = false, historyLoading = true)
                } else {
                    it.copy(historyLoading = true)
                }
            }
            try {
                val h = repo.history(key, before = before, limit = 60)
                _ui.update { cur ->
                    if (cur.historyKey != key) cur
                    else cur.copy(
                        history = if (before == 0L) h.messages else mergeOlder(h.messages, cur.history),
                        historyOldest = h.oldest,
                        historyHasMore = h.hasMore,
                        historyLoading = false,
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                _ui.update { it.copy(historyLoading = false, error = e.message) }
            }
        }
    }

    /** 往前翻要把更早的接在前面；同一条（ts 相同、内容相同）只留一份 */
    private fun mergeOlder(older: List<HistoryMessage>, current: List<HistoryMessage>): List<HistoryMessage> {
        if (older.isEmpty()) return current
        val seen = current.mapTo(HashSet()) { "${it.ts}|${it.role}|${it.text}" }
        val head = older.filter { seen.add("${it.ts}|${it.role}|${it.text}") }
        return (head + current).sortedBy { it.ts }
    }

    /**
     * App 渠道发一句话。
     *
     * 和 [send] 的区别不只是接口：这里服务端会**真的调模型**并把问与答都写进会话，
     * 所以返回的 replies 可能有零条（它选择不说话），也可能好几条。
     * 无论几条都以服务端落库的结果为准 —— 本地不自己拼气泡。
     */
    fun sendApp(text: String, onResult: (String?) -> Unit) {
        val body = text.trim()
        if (body.isEmpty() || _ui.value.sending) return
        viewModelScope.launch {
            _ui.update { it.copy(sending = true) }
            try {
                val r = repo.chat(appKey, body)
                if (!r.ok) {
                    onResult(r.reason ?: "没发出去")
                } else {
                    onResult(null)
                    loadHistory(appKey)
                    refreshState()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                onResult(e.message)
            } finally {
                _ui.update { it.copy(sending = false) }
            }
        }
    }

    fun send(key: String, text: String, onResult: (String?) -> Unit) {
        val body = text.trim()
        if (body.isEmpty()) return
        viewModelScope.launch {
            _ui.update { it.copy(sending = true) }
            try {
                val ok = repo.send(key, body)
                if (ok) {
                    onResult(null)
                    // 发完把这一页重新拉一遍：服务端记了账，本地不用猜
                    loadHistory(key)
                } else {
                    onResult("没发出去：会话 key 服务端不认")
                }
                refreshState()
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                onResult(e.message)
            } finally {
                _ui.update { it.copy(sending = false) }
            }
        }
    }

    // ---------- 设置页用 ----------

    fun loadPersona() {
        viewModelScope.launch {
            runCatching { repo.persona() }.onSuccess { p ->
                _ui.update { it.copy(persona = p) }
            }
        }
    }

    fun loadIdentities() {
        viewModelScope.launch {
            runCatching { repo.identities() }.onSuccess { x ->
                _ui.update { it.copy(identities = x) }
            }
        }
    }

    fun loadSettings() {
        viewModelScope.launch {
            runCatching { repo.settings() }
                .onSuccess { r ->
                    _ui.update { it.copy(settings = r.settings, settingsLoaded = true) }
                }
                .onFailure { e ->
                    if (e is CancellationException) throw e
                    _ui.update { it.copy(settingsLoaded = true, error = e.message ?: "请求失败") }
                }
        }
    }

    /**
     * 改一项就写一项 —— 设置页没有"整体保存"。
     * 成功后用服务端回的值就地替换，避免再拉一次整张表。
     */
    fun applySetting(spec: SettingSpec, value: JsonElement) {
        if (_ui.value.savingPath != null) return
        _ui.update { it.copy(savingPath = spec.path) }
        viewModelScope.launch {
            runCatching { repo.saveSetting(spec.path, value) }
                .onSuccess { r ->
                    _ui.update { st ->
                        val merged = if (r.ok) {
                            st.settings.map { if (it.path == spec.path) it.copy(value = r.value) else it }
                        } else {
                            st.settings
                        }
                        st.copy(settings = merged, savingPath = null)
                    }
                }
                .onFailure { e ->
                    if (e is CancellationException) throw e
                    _ui.update { it.copy(savingPath = null, error = e.message ?: "请求失败") }
                }
        }
    }

    fun savePersona(text: String, onResult: (String?) -> Unit) {
        viewModelScope.launch {
            try {
                repo.savePersona(text)
                loadPersona()
                onResult(null)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                onResult(e.message)
            }
        }
    }

    // ---------- 连接设置 ----------

    /** 给设置页回填用：口令存过就带出来，免得改个端口就把口令弄丢 */
    val savedToken: String get() = prefs.token

    fun saveAndTest(rawUrl: String, rawToken: String, onResult: (String?) -> Unit) {
        viewModelScope.launch {
            // 空口令直接拦在这里：发出去只能换来一个 401，还会把空 Cookie 漏到底层
            val given = rawToken.trim()
            if (given.isBlank() && prefs.token.isBlank()) {
                val msg = "先把口令填上：PC 上 config.json 里的 console.token"
                _ui.update { it.copy(error = msg) }
                onResult(msg)
                return@launch
            }
            repo.saveEndpoint(rawUrl, given)
            try {
                val s = repo.state()
                _ui.update {
                    it.copy(
                        configured = true,
                        endpoint = prefs.baseUrl,
                        conn = Conn.Live,
                        state = s,
                        error = null,
                    )
                }
                onResult(null)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                _ui.update {
                    it.copy(
                        configured = prefs.configured,
                        endpoint = prefs.baseUrl,
                        conn = if (e.kind == ApiException.Kind.UNREACHABLE) Conn.Down else it.conn,
                        error = e.message,
                    )
                }
                onResult(e.message)
            }
        }
    }

    fun clearError() = _ui.update { it.copy(error = null) }
}
