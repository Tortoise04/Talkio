package com.Tortoise04.talkio.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.Tortoise04.talkio.data.HistoryMessage
import com.Tortoise04.talkio.ui.theme.Accent
import com.Tortoise04.talkio.ui.theme.AccentInk
import com.Tortoise04.talkio.ui.theme.Bg
import com.Tortoise04.talkio.ui.theme.Danger
import com.Tortoise04.talkio.ui.theme.Ink
import com.Tortoise04.talkio.ui.theme.Ink2
import com.Tortoise04.talkio.ui.theme.Ink3
import com.Tortoise04.talkio.ui.theme.Ok
import com.Tortoise04.talkio.ui.theme.Surface1
import com.Tortoise04.talkio.ui.theme.Surface3

/**
 * 「对话」—— 我在手机上直接跟这条鱼说话。
 *
 * 跟会话列表里点开的那个不是一回事：
 *   - 那边看的是它在别处（QQ）跟谁聊了什么，只读为主
 *   - 这边就是我跟它，一问一答，服务端调模型回我
 *
 * 走的是 `a:<personId>` 这一条会话，personId 在本地生成后固定，换了就换房间了。
 */
@Composable
fun TalkScreen(ui: UiState, vm: ConsoleViewModel, onSettings: () -> Unit) {
    var draft by rememberSaveable { mutableStateOf("") }
    var err by remember { mutableStateOf<String?>(null) }
    val listState = rememberLazyListState()

    val messages: List<HistoryMessage> =
        if (ui.historyKey == ui.appKey) ui.history else emptyList()
    val lastSig = messages.lastOrNull()?.let { "${it.ts}|${it.role}|${it.text}" }

    LaunchedEffect(lastSig) {
        if (messages.isEmpty()) return@LaunchedEffect
        val headerSlots = if (ui.historyHasMore || ui.historyLoading) 1 else 0
        listState.animateScrollToItem(messages.lastIndex + headerSlots)
    }

    Column(Modifier.fillMaxSize().background(Bg)) {
        // 顶栏：头像 + 名字 + 它现在什么状态，一行说完
        Row(
            Modifier
                .fillMaxWidth()
                .statusBarsPadding()
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Avatar(ui.selfName.ifBlank { "鱼" }, size = 34.dp, emphasis = true)
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    text = ui.selfName.ifBlank { "这条鱼" },
                    color = Ink,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Dot(if (ui.online) Ok else Ink3, size = 5.dp)
                    Spacer(Modifier.width(5.dp))
                    Text(
                        text = buildString {
                            append(if (ui.conn == Conn.Live) "在" else "没连上")
                            if (ui.dryRun) append(" · 演练中，说出的话不会真发到 QQ")
                        },
                        color = Ink3,
                        fontSize = 10.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            GhostIcon(Icons.Default.Settings, onClick = onSettings, tint = Ink2)
        }

        LazyColumn(
            state = listState,
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(9.dp),
        ) {
            if (ui.historyLoading || ui.historyHasMore) {
                item {
                    Box(Modifier.fillMaxWidth().padding(vertical = 6.dp), contentAlignment = Alignment.Center) {
                        Text(
                            text = if (ui.historyLoading) "正在翻…" else "↑ 往上翻更多",
                            color = if (ui.historyLoading) Ink3 else Accent,
                            fontSize = 10.sp,
                            textAlign = TextAlign.Center,
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickableNoRipple {
                                    if (!ui.historyLoading) vm.loadHistory(ui.appKey, before = ui.historyOldest)
                                },
                        )
                    }
                }
            }
            if (messages.isEmpty() && !ui.historyLoading) {
                item {
                    Box(
                        Modifier.fillMaxWidth().padding(top = 60.dp, start = 24.dp, end = 24.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = if (ui.conn == Conn.Live)
                                "说第一句话吧 —— 它记得你们之前聊过的事"
                            else
                                "还没连上控制台",
                            color = Ink3,
                            fontSize = 12.5.sp,
                            lineHeight = 19.sp,
                            textAlign = TextAlign.Center,
                        )
                    }
                }
            }
            // App 渠道里 role 是反的：them = 我说的，me = 它说的
            itemsIndexed(messages) { _, m ->
                Bubble(m, showName = false, isApp = true)
            }
        }

        err?.let {
            Box(
                Modifier
                    .fillMaxWidth()
                    .background(Danger.copy(alpha = 0.10f))
                    .padding(horizontal = 14.dp, vertical = 6.dp)
            ) {
                Text(it, color = Danger, fontSize = 11.sp, maxLines = 2)
            }
        }

        Row(
            Modifier
                .fillMaxWidth()
                .background(Surface1)
                .windowInsetsPadding(WindowInsets.ime.union(WindowInsets.navigationBars))
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.Bottom,
        ) {
            Box(
                Modifier
                    .weight(1f)
                    .clip(RoundedCornerShape(18.dp))
                    .background(Surface3)
                    .padding(horizontal = 14.dp, vertical = 10.dp)
            ) {
                if (draft.isEmpty()) {
                    Text("跟它说点什么…", color = Ink3, fontSize = 13.sp)
                }
                BasicTextField(
                    value = draft,
                    onValueChange = { draft = it },
                    textStyle = TextStyle(color = Ink, fontSize = 13.sp),
                    cursorBrush = SolidColor(Accent),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            Spacer(Modifier.width(8.dp))
            val canSend = draft.isNotBlank() && !ui.sending
            Box(
                Modifier
                    .size(40.dp)
                    .clip(CircleShape)
                    .background(if (canSend) Accent else Surface3)
                    .clickableNoRipple {
                        if (!canSend) return@clickableNoRipple
                        val text = draft
                        err = null
                        vm.sendApp(text) { e ->
                            if (e == null) draft = "" else err = e
                        }
                    },
                contentAlignment = Alignment.Center,
            ) {
                if (ui.sending) {
                    Text("…", color = AccentInk, fontSize = 15.sp)
                } else {
                    Icon(
                        Icons.AutoMirrored.Filled.Send,
                        contentDescription = "发送",
                        tint = if (canSend) AccentInk else Ink3,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }
    }
}
