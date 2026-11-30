package com.Tortoise04.talkio.data

import android.content.Context
import android.content.SharedPreferences

/** 只存两样东西：后端地址、口令。别的状态全在 PC 上，手机上不落副本。 */
class ServerPrefs(context: Context) {

    private val sp = openPrefs(context.applicationContext)

    var baseUrl: String
        get() = sp.getString(KEY_URL, DEFAULT_URL) ?: DEFAULT_URL
        set(value) = sp.edit().putString(KEY_URL, normalize(value)).apply()

    var token: String
        get() = sp.getString(KEY_TOKEN, "") ?: ""
        set(value) = sp.edit().putString(KEY_TOKEN, value.trim()).apply()

    /**
     * 注意：不能写成 baseUrl.isNotBlank()。
     * 没存过的时候 getter 也会回落到 DEFAULT_URL，那样一装完就当成「已配置」，
     * 直接拿空口令去请求，屏幕上只剩 401。这里必须问存储里到底有没有这一项。
     */
    val configured: Boolean get() = sp.contains(KEY_URL) && baseUrl.isNotBlank()

    /**
     * 「我在 App 这边是谁」。
     *
     * 服务端的 app 渠道会话 key 是 `a:<personId>`，personId 形如 `app:xxxxxx`（见 Talkio
     * 的 newAppPersonId）。App 没有登录流程，所以自己在本地第一次启动时生成一个然后一直用它 ——
     * 每次启动换一个新 id 就等于每次开一条新会话，历史全丢。
     */
    val personId: String
        get() {
            sp.getString(KEY_PERSON, null)?.let { if (it.isNotBlank()) return it }
            val fresh = "app:" + (1..6)
                .map { ALPHABET.random() }
                .joinToString("")
            sp.edit().putString(KEY_PERSON, fresh).apply()
            return fresh
        }

    /** 会话 key：`a:app:xxxxxx` */
    val chatKey: String get() = "a:${personId}"

    companion object {
        private const val PREFS_NAME = "talkio_console"

        /**
         * 改名前的旧存储键。只为把老用户已存的地址与口令搬过来而存在，
         * 搬迁成功后旧键即被清空，之后不会再触发。除下面的搬迁外不要读写它。
         */
        private const val LEGACY_PREFS_NAME = "dyu_console"

        /**
         * 打开配置：新键为空、而旧键还有数据时，把旧键整份搬过来，再清掉旧键。
         *
         * 两个细节不能省：
         * - 判空用 all.isEmpty()，不能只看某一个字段 —— 用户可能只存过地址没存过口令。
         * - 搬迁用 commit() 而不是 apply()：要先确认新键已落盘再清旧键，
         *   否则中间崩一次，用户存过的地址和口令就一起没了。
         */
        @Suppress("UNCHECKED_CAST")
        private fun openPrefs(ctx: Context): SharedPreferences {
            val fresh = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            if (fresh.all.isEmpty()) {
                val legacy = ctx.getSharedPreferences(LEGACY_PREFS_NAME, Context.MODE_PRIVATE)
                val old = legacy.all
                if (old.isNotEmpty()) {
                    fresh.edit().apply {
                        for ((k, v) in old) {
                            when (v) {
                                is String -> putString(k, v)
                                is Int -> putInt(k, v)
                                is Long -> putLong(k, v)
                                is Float -> putFloat(k, v)
                                is Boolean -> putBoolean(k, v)
                                is Set<*> -> putStringSet(k, v as Set<String>)
                            }
                        }
                    }.commit()
                    legacy.edit().clear().apply()
                }
            }
            return fresh
        }

        private const val KEY_URL = "base_url"
        private const val KEY_TOKEN = "token"
        private const val KEY_PERSON = "person_id"

        private const val ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"

        /**
         * PC 的局域网地址。只是初值，设置页随时能改。
         * 这条已经变过一次了（192.168.130.72 → 10.0.48.231），说明写死靠不住，
         * 所以它只是给设置页当预填，判断「配没配过」另有一套（见 configured）。
         */
        const val DEFAULT_URL = "http://10.0.48.231:8789"

        /** 用户常常只打 192.168.1.5:8788，补上 scheme，不然 OkHttp 直接崩 */
        fun normalize(raw: String): String {
            val t = raw.trim()
            if (t.isEmpty()) return ""
            return when {
                t.startsWith("http://") || t.startsWith("https://") -> t.trimEnd('/')
                else -> "http://$t".trimEnd('/')
            }
        }
    }
}
