package com.Tortoise04.talkio.ui.theme

import androidx.compose.ui.graphics.Color

/**
 * 蓝白主题。
 *
 * 底用纯白，层级靠「浅灰卡片 + 极浅描边」区分，不靠阴影 —— 手机上阴影容易糊成一片灰边。
 * 主色只出现在三处：可点的东西、发送按钮、未接标记。别的地方一律中性，蓝一多就花。
 */

// 底
val Bg = Color(0xFFFFFFFF)
val Surface1 = Color(0xFFFFFFFF)
val Surface2 = Color(0xFFF5F7FA)
val Surface3 = Color(0xFFEDF1F6)
val Surface4 = Color(0xFFE5EAF1)

// 线
val Line = Color(0xFFEEF1F5)
val Line2 = Color(0xFFDFE4EC)
val Line3 = Color(0xFFC3CBD8)

// 字
val Ink = Color(0xFF0F172A)
val Ink2 = Color(0xFF48566B)
val Ink3 = Color(0xFF8A94A6)

// 强调
val Accent = Color(0xFF2563EB)
val AccentSoft = Color(0xFF3B82F6)
val AccentInk = Color(0xFFFFFFFF)

// 语义
val Ok = Color(0xFF16A34A)
val Warn = Color(0xFFD97706)
val Danger = Color(0xFFDC2626)

// 气泡：对方浅灰底，我方蓝底（蓝底上的字用 AccentInk）
val BubbleIn = Color(0xFFF1F4F9)
val BubbleInLine = Color(0xFFE4E9F1)
