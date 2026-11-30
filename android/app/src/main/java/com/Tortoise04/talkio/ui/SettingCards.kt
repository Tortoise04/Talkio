package com.Tortoise04.talkio.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.text.KeyboardOptions
import com.Tortoise04.talkio.data.ConsoleRepo
import com.Tortoise04.talkio.data.SettingSpec
import com.Tortoise04.talkio.data.asBool
import com.Tortoise04.talkio.data.asText
import com.Tortoise04.talkio.data.displayValue
import com.Tortoise04.talkio.ui.theme.Accent
import com.Tortoise04.talkio.ui.theme.AccentInk
import com.Tortoise04.talkio.ui.theme.Bg
import com.Tortoise04.talkio.ui.theme.Ink
import com.Tortoise04.talkio.ui.theme.Ink2
import com.Tortoise04.talkio.ui.theme.Ink3
import com.Tortoise04.talkio.ui.theme.Line
import com.Tortoise04.talkio.ui.theme.Line2
import com.Tortoise04.talkio.ui.theme.Surface1
import com.Tortoise04.talkio.ui.theme.Surface2
import com.Tortoise04.talkio.ui.theme.Warn
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.jsonPrimitive

/**
 * 控制台那 24 项参数。
 *
 * 手机上没有地方摆 24 个常驻输入框，所以一行一项、点开才编辑；
 * 布尔项无所谓，直接给开关。
 * 改一项就写一项，服务端语义就是"没有整体保存"。
 */
@Composable
fun SettingCards(ui: UiState, vm: ConsoleViewModel) {
    var editing by remember { mutableStateOf<SettingSpec?>(null) }

    if (!ui.settingsLoaded) {
        SectionCard {
            Text("参数", color = Ink3, fontSize = 10.sp, modifier = Modifier.padding(bottom = 4.dp))
            Text("读取中…", color = Ink3, fontSize = 12.sp)
        }
        Spacer(Modifier.height(12.dp))
        return
    }

    if (ui.settings.isEmpty()) {
        SectionCard {
            Text("参数", color = Ink3, fontSize = 10.sp, modifier = Modifier.padding(bottom = 4.dp))
            Text("服务端没开放可改的项", color = Ink3, fontSize = 12.sp)
        }
        Spacer(Modifier.height(12.dp))
        return
    }

    // groupBy 返回 LinkedHashMap，组的先后跟服务端白名单一致
    ui.settings.groupBy { it.group }.forEach { (group, items) ->
        SectionCard {
            Text(group, color = Ink3, fontSize = 10.sp, modifier = Modifier.padding(bottom = 2.dp))
            items.forEach { spec ->
                SettingRow(
                    spec = spec,
                    saving = ui.savingPath == spec.path,
                    onToggle = { on -> vm.applySetting(spec, JsonPrimitive(on)) },
                    onEdit = { editing = spec },
                )
            }
        }
        Spacer(Modifier.height(12.dp))
    }

    editing?.let { spec ->
        EditDialog(
            spec = spec,
            onDismiss = { editing = null },
            onSubmit = { v ->
                editing = null
                vm.applySetting(spec, v)
            },
        )
    }
}

@Composable
private fun SettingRow(
    spec: SettingSpec,
    saving: Boolean,
    onToggle: (Boolean) -> Unit,
    onEdit: () -> Unit,
) {
    val isBool = spec.kind == "bool"
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .then(if (isBool) Modifier else Modifier.clickable(enabled = !saving) { onEdit() })
            .padding(vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(spec.label, color = Ink2, fontSize = 12.sp, lineHeight = 17.sp)
            if (spec.restart) {
                Text("重启后生效", color = Warn, fontSize = 9.5.sp)
            }
        }
        when {
            saving -> Text("…", color = Ink3, fontSize = 12.sp)
            isBool -> Switch(
                checked = spec.value.asBool(),
                onCheckedChange = onToggle,
                colors = SwitchDefaults.colors(
                    checkedThumbColor = AccentInk,
                    checkedTrackColor = Accent,
                    uncheckedThumbColor = Ink3,
                    uncheckedTrackColor = Surface2,
                    uncheckedBorderColor = Line2,
                ),
            )
            else -> Text(
                spec.displayValue(),
                color = Ink3,
                fontSize = 11.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 180.dp),
            )
        }
    }
}

@Composable
private fun EditDialog(
    spec: SettingSpec,
    onDismiss: () -> Unit,
    onSubmit: (JsonElement) -> Unit,
) {
    // range 用空格分隔两个数；secret 留空 = 不改
    val initial = remember(spec.path) {
        when (spec.kind) {
            "range" -> (spec.value as? JsonArray)
                ?.takeIf { it.size >= 2 }
                ?.joinToString(" ") { it.jsonPrimitive.content }
                ?: ""
            "list" -> spec.value.asText()
            "secret" -> ""
            else -> spec.value.asText()
        }
    }
    var text by remember(spec.path) { mutableStateOf(initial) }
    var err by remember(spec.path) { mutableStateOf<String?>(null) }

    val rangeHint = when (spec.kind) {
        "range" -> "两个数用空格隔开"
        "list" -> "一行一个"
        "secret" -> if (initial.isEmpty()) "贴完整的一串" else "不动就留空"
        else -> null
    }
    val boundHint = buildString {
        if (spec.min != null || spec.max != null) {
            append("范围 ")
            append(spec.min?.let { fmtNum(it) } ?: "-∞")
            append(" ~ ")
            append(spec.max?.let { fmtNum(it) } ?: "∞")
            spec.unit?.let { append(" $it") }
        }
    }.ifBlank { null }

    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = Surface1,
        title = {
            Column {
                Text(spec.label, color = Ink, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                spec.hint?.let {
                    Text(it, color = Ink3, fontSize = 11.sp, lineHeight = 16.sp, modifier = Modifier.padding(top = 4.dp))
                }
            }
        },
        text = {
            Column {
                rangeHint?.let {
                    Text(it, color = Ink3, fontSize = 10.5.sp, modifier = Modifier.padding(bottom = 4.dp))
                }
                boundHint?.let {
                    Text(it, color = Ink3, fontSize = 10.5.sp, modifier = Modifier.padding(bottom = 6.dp))
                }
                OutlinedTextField(
                    value = text,
                    onValueChange = {
                        text = it
                        err = null
                    },
                    singleLine = spec.kind != "list",
                    minLines = if (spec.kind == "list") 5 else 1,
                    textStyle = TextStyle(color = Ink, fontSize = 14.sp),
                    keyboardOptions = KeyboardOptions(
                        keyboardType = if (spec.kind == "number" || spec.kind == "range") {
                            KeyboardType.Decimal
                        } else {
                            KeyboardType.Text
                        },
                    ),
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 52.dp),
                    colors = fieldColors(),
                    shape = RoundedCornerShape(10.dp),
                )
                err?.let {
                    Text(it, color = Warn, fontSize = 10.5.sp, modifier = Modifier.padding(top = 4.dp))
                }
            }
        },
        confirmButton = {
            TextButton(onClick = {
                val r = buildValue(spec, text)
                if (r.first == null) {
                    err = r.second
                } else {
                    onSubmit(r.first!!)
                }
            }) { Text("保存", color = Accent, fontSize = 14.sp, fontWeight = FontWeight.Medium) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("取消", color = Ink3, fontSize = 14.sp) }
        },
    )
}

/** 返回 (提交值, 错误文案)，两者只有一个非空 */
private fun buildValue(spec: SettingSpec, raw: String): Pair<JsonElement?, String?> {
    val t = raw.trim()
    return when (spec.kind) {
        "number" -> {
            val n = t.toDoubleOrNull() ?: return null to "要填数字"
            spec.min?.let { if (n < it) return null to "不能小于 ${fmtNum(it)}" }
            spec.max?.let { if (n > it) return null to "不能大于 ${fmtNum(it)}" }
            JsonPrimitive(n) to null
        }
        "range" -> {
            val parts = t.split(Regex("[\\s,，]+")).filter { it.isNotBlank() }
            if (parts.size < 2) return null to "要填两个数，用空格隔开"
            val a = parts[0].toDoubleOrNull() ?: return null to "第一个数不对"
            val b = parts[1].toDoubleOrNull() ?: return null to "第二个数不对"
            spec.min?.let { if (a < it || b < it) return null to "不能小于 ${fmtNum(it)}" }
            spec.max?.let { if (a > it || b > it) return null to "不能大于 ${fmtNum(it)}" }
            if (a > b) return null to "下限不能大于上限"
            buildJsonArray {
                add(JsonPrimitive(a))
                add(JsonPrimitive(b))
            } to null
        }
        "time" -> {
            if (!Regex("""^([01]\d|2[0-3]):[0-5]\d$""").matches(t)) {
                null to "要 24 小时制的 HH:MM"
            } else {
                JsonPrimitive(t) to null
            }
        }
        "list" -> {
            val items = t.split(Regex("[\\n,，]")).map { it.trim() }.filter { it.isNotBlank() }
            if (items.isEmpty()) return null to "至少要填一个"
            buildJsonArray { items.forEach { add(JsonPrimitive(it)) } } to null
        }
        "secret" -> {
            if (t.isEmpty()) null to "留空就没东西可以提交"
            else JsonPrimitive(t) to null
        }
        else -> JsonPrimitive(t) to null
    }
}

private fun fmtNum(d: Double): String =
    if (d == d.toLong().toDouble()) d.toLong().toString() else d.toString()
