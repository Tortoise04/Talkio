package com.Tortoise04.talkio.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

/**
 * 单一浅色主题，不跟随系统 —— 这套界面没有为深色单独调过对比，
 * 跟随系统切换会得到一套没人验证过的配色。
 */
private val TalkioColors = lightColorScheme(
    primary = Accent,
    onPrimary = AccentInk,
    primaryContainer = Surface2,
    onPrimaryContainer = Accent,
    secondary = Ok,
    onSecondary = Color.White,
    tertiary = Warn,
    background = Bg,
    onBackground = Ink,
    surface = Surface1,
    onSurface = Ink,
    surfaceVariant = Surface3,
    onSurfaceVariant = Ink2,
    surfaceTint = Accent,
    outline = Line2,
    outlineVariant = Line,
    error = Danger,
    onError = Color.White,
)

@Composable
fun TalkioTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = TalkioColors,
        typography = Typography,
        content = content,
    )
}
