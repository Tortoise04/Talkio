package com.Tortoise04.talkio

import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.Tortoise04.talkio.ui.AppRoot
import com.Tortoise04.talkio.ui.ConsoleViewModel
import com.Tortoise04.talkio.ui.theme.TalkioTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // 全屏深色：状态栏、导航栏都透明，内容一直铺到屏幕边
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )
        setContent {
            TalkioTheme {
                val vm: ConsoleViewModel = viewModel()
                val ui by vm.ui.collectAsStateWithLifecycle()

                // 轮询只在界面真正可见时跑：切后台停、回来重拉，
                // 免得演示中切出去再回来还是五分钟前的画面
                val lifecycle = LocalLifecycleOwner.current.lifecycle
                LaunchedEffect(lifecycle) {
                    lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
                        vm.poll()
                    }
                }

                AppRoot(ui, vm)
            }
        }
    }
}
