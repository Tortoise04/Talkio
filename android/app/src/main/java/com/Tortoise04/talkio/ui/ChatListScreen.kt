package com.Tortoise04.talkio.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.Tortoise04.talkio.data.ChatSummary
import com.Tortoise04.talkio.ui.theme.Accent
import com.Tortoise04.talkio.ui.theme.Bg
import com.Tortoise04.talkio.ui.theme.Danger
import com.Tortoise04.talkio.ui.theme.Ink
import com.Tortoise04.talkio.ui.theme.Ink2
import com.Tortoise04.talkio.ui.theme.Ink3
import com.Tortoise04.talkio.ui.theme.Ok
import com.Tortoise04.talkio.ui.theme.Surface3

/** 只有「谁最近说过话」这一种切法，静音在这版没有对应概念 */
private val FILTERS = listOf("全部", "私聊", "群")

@Composable
fun ChatListScreen(
    ui: UiState,
    onOpen: (String) -> Unit,
    onBack: (() -> Unit)? = null,
) {
    var filter by rememberSaveable { mutableIntStateOf(0) }
    val chats = ui.chats

    val filtered = remember(chats, filter) {
        when (filter) {
            1 -> chats.filter { !it.isGroup }
            2 -> chats.filter { it.isGroup }
            else -> chats
        }
    }

    Column(Modifier.fillMaxSize().background(Bg)) {
        Header(ui, onBack)
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp).padding(bottom = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            FILTERS.forEachIndexed { i, label ->
                Chip(label, filter == i) { filter = i }
            }
        }

        if (filtered.isEmpty()) {
            EmptyHint(if (ui.state == null) "还没连上" else "这个筛选下没有会话")
        } else {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(bottom = 16.dp),
            ) {
                items(filtered, key = { it.key }) { chat ->
                    ChatRow(chat) { onOpen(chat.key) }
                }
            }
        }
    }
}

/**
 * 顶栏只放「是谁 + 通不通」。
 *
 * 暂停/静音/齿轮这些动作类的东西一个都不留在这儿 —— 名字一长就会把它们挤出屏幕，
 * 全都收到设置页去。名字用 weight(1f) 吃掉剩余宽度，右侧的状态因此永远有位置。
 */
@Composable
private fun Header(ui: UiState, onBack: (() -> Unit)? = null) {
    val connColor = when (ui.conn) {
        Conn.Live -> Ok
        Conn.Down -> Danger
        Conn.Unknown -> Ink3
    }
    val connText = when (ui.conn) {
        Conn.Live -> "已连接"
        Conn.Down -> "连不上"
        Conn.Unknown -> "未连接"
    }
    Column(Modifier.fillMaxWidth().statusBarsPadding().padding(horizontal = 16.dp, vertical = 10.dp)) {
        // 名字独占第一行：长名字只会自己省略，不会去挤右边任何东西
        Row(verticalAlignment = Alignment.CenterVertically) {
            if (onBack != null) {
                GhostIcon(Icons.AutoMirrored.Filled.ArrowBack, onClick = onBack, tint = Ink2)
                Spacer(Modifier.width(2.dp))
            }
            Avatar(ui.selfName.ifBlank { "鱼" }, size = 36.dp, emphasis = true)
            Spacer(Modifier.width(11.dp))
            Text(
                text = ui.selfName.ifBlank { "还没连上" },
                color = Ink,
                fontSize = 19.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
        }
        Spacer(Modifier.height(7.dp))
        // 状态、地址、会话数全收在第二行，左对齐，互相不抢地方
        Row(verticalAlignment = Alignment.CenterVertically) {
            Dot(connColor)
            Spacer(Modifier.width(5.dp))
            Text(connText, color = connColor, fontSize = 11.sp, maxLines = 1)
            Spacer(Modifier.width(8.dp))
            Text(
                text = buildString {
                    append(ui.endpoint.ifBlank { "还没设置地址" })
                    val n = ui.chats.size
                    if (n > 0) append(" · $n 个会话")
                    if (ui.dryRun) append(" · 演练中")
                },
                color = Ink3,
                fontSize = 11.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
        }
        ui.error?.takeIf { ui.conn != Conn.Live }?.let {
            Spacer(Modifier.height(8.dp))
            Box(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(Danger.copy(alpha = 0.08f))
                    .padding(horizontal = 10.dp, vertical = 7.dp)
            ) {
                Text(it, color = Danger, fontSize = 11.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

@Composable
private fun ChatRow(chat: ChatSummary, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Avatar(chat.displayName, size = 42.dp)
        Spacer(Modifier.width(11.dp))
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = chat.displayName,
                    color = Ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                Spacer(Modifier.width(6.dp))
                Tag(chat.channelLabel)
                if (chat.isUnanswered) {
                    Spacer(Modifier.width(4.dp))
                    Tag("没接", Accent)
                }
            }
            Spacer(Modifier.height(3.dp))
            Text(
                text = chat.lastText.ifBlank { "还没有消息" }.replace('\n', ' '),
                color = Ink3,
                fontSize = 12.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Spacer(Modifier.width(8.dp))
        Column(horizontalAlignment = Alignment.End) {
            Text(fmtTime(chat.lastActive), color = Ink3, fontSize = 10.sp)
            Spacer(Modifier.height(4.dp))
            Text("${chat.messages} 条", color = Ink3.copy(alpha = 0.55f), fontSize = 10.sp)
        }
    }
}

@Composable
private fun Tag(text: String, color: androidx.compose.ui.graphics.Color = Ink3) {
    if (text.isBlank()) return
    Box(
        Modifier
            .clip(RoundedCornerShape(5.dp))
            .background(color.copy(alpha = 0.12f))
            .padding(horizontal = 5.dp, vertical = 1.dp)
    ) {
        Text(text, color = color, fontSize = 9.sp)
    }
}

@Composable
private fun EmptyHint(text: String) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Text(text, color = Ink2, fontSize = 13.sp)
    }
}
