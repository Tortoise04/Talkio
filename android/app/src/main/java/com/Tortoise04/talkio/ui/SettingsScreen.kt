package com.Tortoise04.talkio.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.Tortoise04.talkio.data.ServerPrefs
import com.Tortoise04.talkio.ui.theme.Accent
import com.Tortoise04.talkio.ui.theme.AccentInk
import com.Tortoise04.talkio.ui.theme.Bg
import com.Tortoise04.talkio.ui.theme.Danger
import com.Tortoise04.talkio.ui.theme.Ink
import com.Tortoise04.talkio.ui.theme.Ink2
import com.Tortoise04.talkio.ui.theme.Ink3
import com.Tortoise04.talkio.ui.theme.Line2
import com.Tortoise04.talkio.ui.theme.Ok
import com.Tortoise04.talkio.ui.theme.Surface1
import com.Tortoise04.talkio.ui.theme.Surface2
import com.Tortoise04.talkio.ui.theme.Warn

/**
 * 设置页同时也是首次启动页：没配过地址时只露连接卡，其余分组藏起来。
 * 顶栏不再放暂停 / 齿轮 —— 那些动作归这里。
 */
@Composable
fun SettingsScreen(
    ui: UiState,
    vm: ConsoleViewModel,
    firstRun: Boolean = false,
    onClose: (() -> Unit)? = null,
    onOpenChats: (() -> Unit)? = null,
) {
    LaunchedEffect(firstRun) {
        if (!firstRun) {
            vm.loadPersona()
            vm.loadIdentities()
            vm.loadSettings()
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .background(Bg)
            .verticalScroll(rememberScrollState())
            .statusBarsPadding()
            .imePadding()
            .padding(horizontal = 16.dp, vertical = 10.dp)
    ) {
        if (onClose != null) {
            // 覆盖层形态：左上角返回，右下角什么都不放，标题居中偏左
            Row(
                Modifier.fillMaxWidth().padding(top = 4.dp, bottom = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                GhostIcon(Icons.AutoMirrored.Filled.ArrowBack, onClick = onClose, tint = Ink2)
                Spacer(Modifier.width(4.dp))
                Text(
                    "设置",
                    color = Ink,
                    fontSize = 21.sp,
                    fontWeight = FontWeight.Bold,
                )
            }
        } else {
            Text(
                if (firstRun) "Talkio" else "设置",
                color = Ink,
                fontSize = if (firstRun) 32.sp else 21.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.padding(start = 2.dp, top = if (firstRun) 22.dp else 12.dp, bottom = 8.dp),
            )
        }
        if (firstRun) {
            Text(
                "手机只是遥控器，人格、记忆、模型全在 PC 上跑。\n先把 Talkio 控制台的地址填进来。",
                color = Ink2,
                fontSize = 12.5.sp,
                lineHeight = 19.sp,
                modifier = Modifier.padding(start = 2.dp, bottom = 14.dp),
            )
        } else {
            Text(
                "连接、人格、绑定都在这里改",
                color = Ink3,
                fontSize = 11.sp,
                modifier = Modifier.padding(start = 2.dp, bottom = 12.dp),
            )
        }

        ConnectionCard(ui, vm, firstRun)

        if (!firstRun) {
            Spacer(Modifier.height(12.dp))
            FishCard(ui)
            Spacer(Modifier.height(12.dp))
            MemoryCard(ui)
            if (onOpenChats != null) {
                Spacer(Modifier.height(12.dp))
                SectionCard {
                    Row(
                        Modifier.fillMaxWidth().clickableNoRipple { onOpenChats() },
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text("会话", color = Ink, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                            Spacer(Modifier.height(3.dp))
                            Text("它在 QQ 群里跟谁聊了什么 · 只看不发", color = Ink3, fontSize = 9.5.sp)
                        }
                        Text("${ui.chats.size} 条", color = Ink3, fontSize = 10.sp)
                        Spacer(Modifier.width(6.dp))
                        Text("›", color = Ink3, fontSize = 16.sp)
                    }
                }
            }
            Spacer(Modifier.height(12.dp))
            PersonaCard(ui, vm)
            Spacer(Modifier.height(12.dp))
            BindCard(ui)
            Spacer(Modifier.height(12.dp))
            SettingCards(ui, vm)
        }

        Spacer(Modifier.height(18.dp))
    }
}

@Composable
private fun ConnectionCard(ui: UiState, vm: ConsoleViewModel, firstRun: Boolean) {
    var url by remember(ui.endpoint) {
        mutableStateOf(ui.endpoint.ifBlank { ServerPrefs.DEFAULT_URL })
    }
    var token by remember { mutableStateOf(vm.savedToken) }
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf<String?>(null) }
    var resultOk by remember { mutableStateOf(false) }

    SectionCard {
        if (!firstRun) {
            StatusRow(ui)
            Spacer(Modifier.height(12.dp))
        }

        FieldLabel("控制台地址")
        OutlinedTextField(
            value = url,
            onValueChange = { url = it },
            singleLine = true,
            placeholder = { Text(ServerPrefs.DEFAULT_URL, color = Ink3, fontSize = 13.sp) },
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(12.dp),
            colors = fieldColors(),
        )
        Spacer(Modifier.height(5.dp))
        Text("PC 上 ipconfig 看到的那个地址，Talkio 端口默认 8789", color = Ink3, fontSize = 10.sp)

        Spacer(Modifier.height(14.dp))
        FieldLabel("口令 console.token")
        OutlinedTextField(
            value = token,
            onValueChange = { token = it },
            singleLine = true,
            placeholder = {
                Text(
                    if (ui.configured) "已保存过，留空就不改" else "config.json 里的 console.token",
                    color = Ink3,
                    fontSize = 13.sp,
                )
            },
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(12.dp),
            colors = fieldColors(),
        )

        Spacer(Modifier.height(14.dp))
        Row(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(if (busy) Surface2 else Accent)
                .clickable(enabled = !busy) {
                    busy = true
                    result = null
                    vm.saveAndTest(url, token) { err ->
                        busy = false
                        resultOk = err == null
                        result = err ?: "连上了"
                    }
                }
                .padding(vertical = 14.dp),
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (busy) {
                CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 1.5.dp, color = Ink3)
                Spacer(Modifier.width(8.dp))
            }
            Text(
                if (busy) "正在连接…" else "测试并保存",
                color = if (busy) Ink3 else AccentInk,
                fontSize = 14.sp,
                fontWeight = FontWeight.SemiBold,
            )
        }

        result?.let {
            Spacer(Modifier.height(10.dp))
            Box(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background((if (resultOk) Ok else Danger).copy(alpha = 0.10f))
                    .padding(horizontal = 12.dp, vertical = 10.dp)
            ) {
                Text(it, color = if (resultOk) Ok else Danger, fontSize = 11.5.sp, lineHeight = 17.sp)
            }
        }

        if (firstRun) {
            Spacer(Modifier.height(16.dp))
            Box(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(Surface2)
                    .padding(12.dp)
            ) {
                Column {
                    Text("PC 那边要先跑起来", color = Ink3, fontSize = 10.sp)
                    Spacer(Modifier.height(5.dp))
                    Text("cd Talkio && npm start", color = Ink2, fontSize = 12.sp)
                    Spacer(Modifier.height(6.dp))
                    Text(
                        "控制台不能只听 127.0.0.1：config.json 里 host 要 0.0.0.0 并且有 token。",
                        color = Ink3,
                        fontSize = 10.sp,
                        lineHeight = 16.sp,
                    )
                }
            }
        }
    }
}

@Composable
private fun StatusRow(ui: UiState) {
    val color = when {
        ui.conn == Conn.Down -> Danger
        ui.online -> Ok
        ui.conn == Conn.Live -> Warn
        else -> Ink3
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Dot(color, 8.dp)
        Spacer(Modifier.width(8.dp))
        Text(
            text = when {
                ui.conn == Conn.Down -> "连不上"
                ui.conn != Conn.Live -> "还没连上"
                ui.online -> "在线"
                else -> "控制台在，鱼没跑起来"
            },
            color = color,
            fontSize = 13.sp,
            fontWeight = FontWeight.Medium,
        )
        Spacer(Modifier.weight(1f))
        Text("${fmtAgo(ui.lastSyncAt)}同步", color = Ink3, fontSize = 10.sp)
    }
    if (ui.conn == Conn.Down && !ui.error.isNullOrBlank()) {
        Spacer(Modifier.height(6.dp))
        Text(ui.error, color = Danger, fontSize = 10.5.sp, lineHeight = 16.sp)
    }
}

@Composable
private fun FishCard(ui: UiState) {
    val s = ui.state
    SectionCard {
        Text("人设", color = Ink3, fontSize = 10.sp, modifier = Modifier.padding(bottom = 4.dp))
        KV("名字", ui.selfName)
        KV("租户", s?.tenant.orEmpty().ifBlank { "—" }, Ink2)
        KV("运行了", fmtUptime(ui.uptimeMs), Ink2)
        if (ui.dryRun) KV("演练模式", "开：判定照跑，不真发出去", Accent)
        val owners = s?.owner.orEmpty()
        if (owners.isNotEmpty()) {
            Spacer(Modifier.height(6.dp))
            Text("主人", color = Ink3, fontSize = 10.sp)
            owners.forEach { o ->
                Text(o, color = Ink2, fontSize = 11.sp, modifier = Modifier.padding(top = 2.dp))
            }
            if (s?.claimedAt == null && !s?.ownerBootstrap.isNullOrBlank()) {
                Spacer(Modifier.height(4.dp))
                Text("还没人认领，临时用配置里的 ${s?.ownerBootstrap}", color = Warn, fontSize = 10.sp)
            }
        }
    }
}

@Composable
private fun MemoryCard(ui: UiState) {
    val c = ui.state?.counts
    SectionCard {
        Text("记着多少", color = Ink3, fontSize = 10.sp, modifier = Modifier.padding(bottom = 4.dp))
        KV("会话", "${c?.conversations ?: 0} 个", Ink2)
        KV("认得的人", "${c?.people ?: 0} 个", Ink2)
        KV("绑定的号", "${c?.identities ?: 0} 个", Ink2)
        Spacer(Modifier.height(4.dp))
        Text("记忆按人跨渠道共享，原始对话按渠道分开存", color = Ink3, fontSize = 9.5.sp, lineHeight = 15.sp)
    }
}

@Composable
private fun PersonaCard(ui: UiState, vm: ConsoleViewModel) {
    val p = ui.persona
    SectionCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("人格", color = Ink3, fontSize = 10.sp)
            Spacer(Modifier.weight(1f))
            Text(
                "重读",
                color = Accent,
                fontSize = 10.5.sp,
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .clickable { vm.loadPersona() }
                    .padding(horizontal = 8.dp, vertical = 4.dp),
            )
        }
        Spacer(Modifier.height(6.dp))
        if (p == null) {
            Text("还没读到", color = Ink3, fontSize = 11.sp)
        } else {
            Text(
                p.rendered.ifBlank { p.raw }.take(600),
                color = Ink2,
                fontSize = 11.5.sp,
                lineHeight = 18.sp,
            )
            if (p.path.isNotBlank()) {
                Spacer(Modifier.height(6.dp))
                Text(p.path, color = Ink3, fontSize = 9.sp, lineHeight = 14.sp)
            }
            Spacer(Modifier.height(6.dp))
            Text("编辑人格要接设备绑定那套，下一版开放", color = Ink3, fontSize = 9.5.sp)
        }
    }
}

@Composable
private fun BindCard(ui: UiState) {
    val x = ui.identities
    SectionCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("绑定", color = Ink3, fontSize = 10.sp)
            Spacer(Modifier.weight(1f))
            Text(
                "${x?.identities?.size ?: 0} 个号",
                color = Ink3,
                fontSize = 10.sp,
            )
        }
        Spacer(Modifier.height(6.dp))
        if (x == null) {
            Text("还没读到", color = Ink3, fontSize = 11.sp)
        } else {
            if (x.identities.isEmpty()) {
                Text("还没有绑定的号", color = Ink3, fontSize = 11.sp)
            }
            x.identities.forEach { id ->
                Column(Modifier.padding(vertical = 3.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            id.displayName?.ifBlank { null } ?: id.externalId,
                            color = Ink2,
                            fontSize = 12.sp,
                        )
                        Spacer(Modifier.width(6.dp))
                        Text(id.channel, color = Ink3, fontSize = 9.sp)
                    }
                    Text(id.personId, color = Ink3, fontSize = 9.sp)
                }
            }
            if (x.pending.isNotEmpty() || x.claimCodes.isNotEmpty()) {
                Spacer(Modifier.height(6.dp))
                Text(
                    "有 ${x.pending.size + x.claimCodes.size} 个码等着确认",
                    color = Warn,
                    fontSize = 10.sp,
                )
            }
            Spacer(Modifier.height(6.dp))
            Text("发起绑定 / 认领在下一版开放", color = Ink3, fontSize = 9.5.sp)
        }
    }
}

@Composable
private fun FieldLabel(text: String) {
    Text(
        text,
        color = Ink3,
        fontSize = 10.sp,
        modifier = Modifier.padding(bottom = 6.dp, start = 2.dp),
    )
}

@Composable
fun fieldColors() = OutlinedTextFieldDefaults.colors(
    focusedTextColor = Ink,
    unfocusedTextColor = Ink,
    cursorColor = Accent,
    focusedBorderColor = Accent,
    unfocusedBorderColor = Line2,
    focusedContainerColor = Surface1,
    unfocusedContainerColor = Surface1,
    errorContainerColor = Surface1,
)
