package com.Tortoise04.talkio.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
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
import com.Tortoise04.talkio.data.ChatSummary
import com.Tortoise04.talkio.data.HistoryMessage
import com.Tortoise04.talkio.ui.theme.Accent
import com.Tortoise04.talkio.ui.theme.AccentInk
import com.Tortoise04.talkio.ui.theme.Bg
import com.Tortoise04.talkio.ui.theme.BubbleIn
import com.Tortoise04.talkio.ui.theme.BubbleInLine
import com.Tortoise04.talkio.ui.theme.Danger
import com.Tortoise04.talkio.ui.theme.Ink
import com.Tortoise04.talkio.ui.theme.Ink2
import com.Tortoise04.talkio.ui.theme.Ink3
import com.Tortoise04.talkio.ui.theme.Surface1
import com.Tortoise04.talkio.ui.theme.Surface3

@Composable
fun ChatScreen(
    chat: ChatSummary,
    ui: UiState,
    onBack: () -> Unit,
    onLoadOlder: () -> Unit,
) {
    val listState = rememberLazyListState()

    // 消息只有一个来源：/api/history。state 里的 chats[].messages 是条数，不是内容。
    // history 已经按 ts 排好序，往前走翻时也接在前面，这里直接用。
    val messages: List<HistoryMessage> =
        if (ui.historyKey == chat.key) ui.history else emptyList()

    // key 只看「最后一条是谁」：只按条数当 key 的话，新消息进来时条数不变就滚不下去
    val lastSig = messages.lastOrNull()?.let { "${it.ts}|${it.role}|${it.text}" }

    LaunchedEffect(chat.key, lastSig) {
        if (messages.isEmpty()) return@LaunchedEffect
        // 顶部那行「往上翻」也占一个 index，算上它才是真正的最后一项
        val headerSlots = if (ui.historyHasMore || ui.historyLoading) 1 else 0
        listState.animateScrollToItem(messages.lastIndex + headerSlots)
    }

    Column(Modifier.fillMaxSize().background(Bg)) {
        // 顶栏：名字吃满剩余宽度，右侧不留按钮 —— 名字再长也挤不掉东西
        Row(
            Modifier
                .fillMaxWidth()
                .statusBarsPadding()
                .padding(horizontal = 6.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            GhostIcon(Icons.AutoMirrored.Filled.ArrowBack, onClick = onBack, tint = Ink2)
            Spacer(Modifier.width(2.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    text = chat.displayName,
                    color = Ink,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = buildString {
                        append(chat.channelLabel.ifBlank { if (chat.isGroup) "群聊" else "私聊" })
                        if (chat.messages > 0) append(" · ${chat.messages} 条")
                        if (chat.isUnanswered) append(" · 还没接")
                    },
                    color = Ink3,
                    fontSize = 10.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Spacer(Modifier.width(8.dp))
        }

        // 消息
        LazyColumn(
            state = listState,
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(start = 14.dp, end = 14.dp, top = 10.dp, bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(9.dp),
        ) {
            if (ui.historyLoading || ui.historyHasMore) {
                item {
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .padding(vertical = 6.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = if (ui.historyLoading) "正在翻…" else "↑ 往上翻更多",
                            color = if (ui.historyLoading) Ink3 else Accent,
                            fontSize = 10.sp,
                            textAlign = TextAlign.Center,
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickableNoRipple { if (!ui.historyLoading) onLoadOlder() },
                        )
                    }
                }
            }
            if (messages.isEmpty() && !ui.historyLoading) {
                item {
                    Box(Modifier.fillMaxWidth().padding(top = 40.dp), contentAlignment = Alignment.Center) {
                        Text("还没有消息", color = Ink3, fontSize = 12.sp)
                    }
                }
            }
            itemsIndexed(messages) { _, m ->
                Bubble(m, showName = chat.isGroup)
            }
        }


    }
}

@Composable
internal fun Bubble(m: HistoryMessage, showName: Boolean, isApp: Boolean = false) {
    /*
     * role 的语义是"这条鱼说的 / 对面说的"，不是"谁在这块屏幕旁"：
     *   me   = 这条鱼说的
     *   them = 对方说的
     * QQ 渠道时鱼在右（我在监控它跟别人），App 渠道时反过来 ——
     * 那是"我"在跟它聊，我的话该靠右。
     */
    val mine = if (isApp) m.role == "them" else m.role == "me"
    Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = if (mine) Arrangement.End else Arrangement.Start,
    ) {
        Column(
            modifier = Modifier.widthIn(max = 290.dp),
            horizontalAlignment = if (mine) Alignment.End else Alignment.Start,
        ) {
            if (!mine && showName && m.name.isNotBlank()) {
                Text(m.name, color = Ink3, fontSize = 10.sp, modifier = Modifier.padding(start = 2.dp, bottom = 3.dp))
            }
            Box(
                Modifier
                    .clip(
                        RoundedCornerShape(
                            topStart = 14.dp,
                            topEnd = 14.dp,
                            bottomEnd = if (mine) 4.dp else 14.dp,
                            bottomStart = if (mine) 14.dp else 4.dp,
                        )
                    )
                    .background(if (mine) Accent else BubbleIn)
                    .then(
                        if (mine) Modifier else Modifier.border(1.dp, BubbleInLine, RoundedCornerShape(14.dp))
                    )
                    .padding(horizontal = 11.dp, vertical = 8.dp)
            ) {
                Text(
                    text = m.text,
                    color = if (mine) AccentInk else Ink,
                    fontSize = 13.5.sp,
                )
            }
            Text(
                text = buildString {
                    append(fmtTime(m.ts))
                    if (m.src == "archive") append(" · 归档")
                },
                color = Ink3,
                fontSize = 9.sp,
                modifier = Modifier.padding(top = 2.dp, start = 2.dp, end = 2.dp),
            )
        }
    }
}

/** 聊天页按钮不要水波纹：点一下整块闪白，观感很廉价 */
@Composable
internal fun Modifier.clickableNoRipple(onClick: () -> Unit): Modifier =
    this.clickable(
        interactionSource = remember { MutableInteractionSource() },
        indication = null,
        onClick = onClick,
    )
