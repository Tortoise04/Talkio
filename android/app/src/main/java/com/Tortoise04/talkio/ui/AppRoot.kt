package com.Tortoise04.talkio.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import com.Tortoise04.talkio.ui.theme.Bg

/**
 * 一个 Activity、一个 ViewModel、四层覆盖，不用 navigation-compose。
 *
 *   聊天（根）     ← 打开就在这，跟这条鱼说话
 *   └ 设置        ← 右上角齿轮
 *      └ 会话      ← 它在别处（QQ 群 / 私聊）跟谁聊了什么，纯只读
 *         └ 详情
 *
 * 「会话」这一侧只读，不发：想以鱼的身份说话，直接登 QQ，比在这演两个角色清楚。
 */
@Composable
fun AppRoot(ui: UiState, vm: ConsoleViewModel) {
    var showSettings by rememberSaveable { mutableStateOf(false) }
    var showChats by rememberSaveable { mutableStateOf(false) }
    var openKey by rememberSaveable { mutableStateOf<String?>(null) }

    // 聊天那条会话固定是 a:<personId>；configured 进 key，否则启动那一帧拉不到就再也不拉
    LaunchedEffect(ui.configured, ui.appKey) {
        if (ui.configured && ui.appKey.isNotBlank()) vm.loadHistory(ui.appKey)
    }

    // 左上角要显示人设名，聊天页不经过设置页，所以在这里拉一次
    LaunchedEffect(ui.configured) {
        if (ui.configured) vm.loadPersona()
    }

    // 监控列表里正在看的那条被清掉了 → 退回列表
    LaunchedEffect(ui.state) {
        val k = openKey ?: return@LaunchedEffect
        if (ui.chats.none { it.key == k }) openKey = null
    }

    LaunchedEffect(openKey) {
        openKey?.let { vm.loadHistory(it) }
    }

    Box(Modifier.fillMaxSize().background(Bg)) {
        if (!ui.configured) {
            // 第一次装：还没地址，只有设置页可看
            SettingsScreen(ui, vm, firstRun = true)
        } else {
            TalkScreen(ui, vm, onSettings = { showSettings = true })

            if (showSettings) {
                SettingsScreen(
                    ui = ui,
                    vm = vm,
                    onClose = { showSettings = false },
                    onOpenChats = {
                        showSettings = false
                        showChats = true
                        vm.loadSettings()
                    },
                )
            }

            if (showChats) {
                ChatListScreen(
                    ui = ui,
                    onOpen = { openKey = it },
                    onBack = { showChats = false },
                )
            }

            val open = ui.chat(openKey)
            if (openKey != null && open != null) {
                ChatScreen(
                    chat = open,
                    ui = ui,
                    onBack = { openKey = null },
                    onLoadOlder = { vm.loadHistory(open.key, before = ui.historyOldest) },
                )
            }
        }
    }
}
