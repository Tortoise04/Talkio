package com.Tortoise04.talkio.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.Tortoise04.talkio.ui.theme.Accent
import com.Tortoise04.talkio.ui.theme.AccentInk
import com.Tortoise04.talkio.ui.theme.Ink
import com.Tortoise04.talkio.ui.theme.Ink2
import com.Tortoise04.talkio.ui.theme.Ink3
import com.Tortoise04.talkio.ui.theme.Line2
import com.Tortoise04.talkio.ui.theme.Surface3
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

private val clockFmt = SimpleDateFormat("HH:mm", Locale.getDefault())
private val dateFmt = SimpleDateFormat("MM-dd", Locale.getDefault())

fun fmtTime(ts: Long): String {
    if (ts <= 0) return ""
    val now = Calendar.getInstance()
    val then = Calendar.getInstance().apply { timeInMillis = ts }
    val sameDay = now.get(Calendar.YEAR) == then.get(Calendar.YEAR) &&
        now.get(Calendar.DAY_OF_YEAR) == then.get(Calendar.DAY_OF_YEAR)
    return if (sameDay) clockFmt.format(Date(ts)) else dateFmt.format(Date(ts))
}

fun fmtAgo(ts: Long): String {
    if (ts <= 0) return "—"
    val d = System.currentTimeMillis() - ts
    return when {
        d < 60_000 -> "刚刚"
        d < 3_600_000 -> "${d / 60_000} 分钟前"
        d < 86_400_000 -> "${d / 3_600_000} 小时前"
        else -> "${d / 86_400_000} 天前"
    }
}

fun fmtUptime(ms: Long): String {
    if (ms <= 0) return "—"
    val m = ms / 60_000
    return when {
        m < 1 -> "不到 1 分钟"
        m < 60 -> "$m 分钟"
        m < 1440 -> "${m / 60} 小时 ${m % 60} 分"
        else -> "${m / 1440} 天 ${(m % 1440) / 60} 小时"
    }
}

/**
 * 一组同明度、同饱和度的淡彩，只用来给头像上底色。
 * 挑法看名字 hash —— 同一个人每次都同一个色，改了名才换。
 * 全部压在蓝白体系里，不引入第二种风格。
 */
private val AVATAR_TINTS: List<Pair<Color, Color>> = listOf(
    Color(0xFFDCE8FD) to Color(0xFF2563EB), // 蓝
    Color(0xFFD6F2F0) to Color(0xFF0D9488), // 青
    Color(0xFFDBF3E3) to Color(0xFF16A34A), // 绿
    Color(0xFFFDF0D5) to Color(0xFFB45309), // 黄
    Color(0xFFFDE4D6) to Color(0xFFEA580C), // 橙
    Color(0xFFFCE0EA) to Color(0xFFDB2777), // 粉
    Color(0xFFEBE4FD) to Color(0xFF7C3AED), // 紫
    Color(0xFFE4EAF2) to Color(0xFF475569), // 石板
)

/**
 * 头像上只放一个字符：名字叫什么就取第一个字。
 * 叫「泡泡」就是「泡」，叫「大肥鱼」就是「大」—— 不做额外推断。
 */
fun avatarChar(name: String): String = name.trim().take(1).ifBlank { "?" }

@Composable
fun Avatar(name: String, size: Dp = 42.dp, emphasis: Boolean = false) {
    val ch = avatarChar(name)
    val tint = AVATAR_TINTS[Math.floorMod(name.hashCode(), AVATAR_TINTS.size)]
    val bg = if (emphasis) Accent else tint.first
    val fg = if (emphasis) AccentInk else tint.second
    Box(
        modifier = Modifier
            .size(size)
            .clip(RoundedCornerShape(size * 0.32f))
            .background(bg),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = ch,
            color = fg,
            fontSize = (size.value * 0.4f).sp,
            fontWeight = FontWeight.SemiBold,
        )
    }
}

@Composable
fun Dot(color: Color, size: Dp = 7.dp, modifier: Modifier = Modifier) {
    Box(modifier.size(size).clip(CircleShape).background(color))
}

/** 无底色图标按钮：顶栏用，按下去只有一点点变化，不抢视觉 */
@Composable
fun GhostIcon(
    icon: ImageVector,
    onClick: () -> Unit,
    tint: Color = Ink3,
    size: Dp = 36.dp,
) {
    Box(
        modifier = Modifier
            .size(size)
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(19.dp))
    }
}

/**
 * 暂停符号自己画两条竖线。
 * material-icons-core 里没有 Pause（只有 extended 包有），为一个图标拖进整个扩展包不值得。
 */
@Composable
fun PauseGlyph(color: Color = Ink3, dimension: Dp = 19.dp) {
    Canvas(Modifier.size(dimension)) {
        val barW = size.width * 0.20f
        val gap = size.width * 0.22f
        val h = size.height * 0.84f
        val top = (size.height - h) / 2f
        val left = (size.width - barW * 2 - gap) / 2f
        val radius = CornerRadius(barW / 2f, barW / 2f)
        drawRoundRect(color, Offset(left, top), Size(barW, h), radius)
        drawRoundRect(color, Offset(left + barW + gap, top), Size(barW, h), radius)
    }
}

/** 和 GhostIcon 同尺寸的槽位，用来塞自绘图形 */
@Composable
fun GhostSlot(onClick: () -> Unit, size: Dp = 36.dp, content: @Composable () -> Unit) {
    Box(
        modifier = Modifier
            .size(size)
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        content()
    }
}

@Composable
fun Chip(text: String, selected: Boolean, onClick: () -> Unit) {
    val bg = if (selected) Accent.copy(alpha = 0.14f) else Color.Transparent
    val fg = if (selected) Accent else Ink3
    Box(
        modifier = Modifier
            .clip(RoundedCornerShape(9.dp))
            .background(bg)
            .clickable(onClick = onClick)
            .padding(horizontal = 11.dp, vertical = 6.dp),
    ) {
        Text(text, color = fg, fontSize = 12.sp, fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal)
    }
}

@Composable
fun SectionCard(content: @Composable androidx.compose.foundation.layout.ColumnScope.() -> Unit) {
    androidx.compose.foundation.layout.Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(com.Tortoise04.talkio.ui.theme.Surface1)
            .border(
                1.dp,
                com.Tortoise04.talkio.ui.theme.Line2,
                RoundedCornerShape(14.dp),
            )
            .padding(14.dp),
        content = content,
    )
}

@Composable
fun KV(key: String, value: String, valueColor: Color = Ink) {
    Row(modifier = Modifier.padding(vertical = 5.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(key, color = Ink3, fontSize = 12.sp, modifier = Modifier.padding(end = 10.dp))
        Text(value, color = valueColor, fontSize = 12.sp, fontWeight = FontWeight.Medium)
    }
}

@Composable
fun Hairline() {
    Box(
        Modifier
            .padding(vertical = 10.dp)
            .size(width = 0.dp, height = 0.dp)
    )
    Box(
        Modifier
            .background(Line2)
            .size(width = 1.dp, height = 0.dp)
    )
}
