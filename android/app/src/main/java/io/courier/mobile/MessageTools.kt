package io.courier.mobile

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import org.json.JSONArray

internal data class ChatMessage(val value: String, val prompt: String)
internal val LocalMessageMenu = staticCompositionLocalOf<((ChatMessage) -> Unit)?> { null }
internal val LocalChatSize = compositionLocalOf { 16 }
internal data class Shortcut(val name: String, val text: String)

internal val standardCommands = listOf("提交代码", "提交并推送", "检查改动", "编译运行", "更新文档", "发布 Release")
    .map { Shortcut(it, it) }

internal fun readCommands(encoded: String): List<Shortcut> {
    if (encoded.isBlank()) return standardCommands
    return runCatching {
        JSONArray(encoded).mapRows { Shortcut(it.getString("name"), it.getString("text")) }
    }.getOrDefault(standardCommands)
}

internal fun quoteMessage(text: String) = text.lines().joinToString("\n") { "> " + it } + "\n\n"

internal fun commandKey(pin: String, turn: Turn) =
    draftKey(pin, "commands", turn.workspace.ifBlank { turn.projectKey.ifBlank { turn.target + "/" + turn.session } })

@Composable
internal fun CommandBar(app: CourierApp, pin: String, turn: Turn, insert: (String) -> Unit) {
    val id = commandKey(pin, turn)
    val raw = app.drafts[id].text
    val commands = remember(raw) { readCommands(raw) }
    var editing by remember(id) { mutableStateOf<Int?>(null) }
    var name by remember(id) { mutableStateOf("") }
    var content by remember(id) { mutableStateOf("") }
    fun start(i: Int) {
        name = commands.getOrNull(i)?.name.orEmpty()
        content = commands.getOrNull(i)?.text.orEmpty()
        editing = i
    }
    fun save(list: List<Shortcut>) {
        val updated = JSONArray(list.map { obj("name" to it.name,"text" to it.text) }).toString()
        if (app.drafts.put(id, Draft(updated), true)) editing = null
    }
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp).horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        commands.forEachIndexed { index, c ->
            InputChip(false, { insert(c.text) }, { Text(c.name) },
                trailingIcon = { Text("✎", Modifier.clickable { start(index) }.padding(5.dp)) })
        }
        if (commands.size < 24) TextButton({ start(commands.size) }) { Text("＋ 自定义") }
    }
    val index = editing ?: return
    AlertDialog(onDismissRequest = { editing = null }, title = {
        Text(if (turn.workspace.isBlank() && turn.projectKey.isBlank()) "会话快捷指令" else "项目快捷指令")
    }, text = {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Label("点击指令只会填入草稿，核对后再发送。")
            OutlinedTextField(name,{ name = it.take(16) }, singleLine = true, label = { Text("按钮名称") })
            OutlinedTextField(content,{ content = it.take(4000) }, minLines = 3, maxLines = 7, label = { Text("任务内容") })
            if (index < commands.size) TextButton({ save(commands.filterIndexed { i, _ -> i != index }) }) { Text("删除此指令", color = rust) }
        }
    }, confirmButton = {
        TextButton({
            val next = commands.toMutableList()
            val c = Shortcut(name.trim(),content.trim())
            if (index < next.size) next[index] = c else next.add(c)
            save(next)
        },enabled = name.isNotBlank() && content.isNotBlank()) { Text("保存") }
    }, dismissButton = { TextButton({ editing = null }) { Text("取消") } })
}

@Composable
internal fun MessageMenu(app: CourierApp, pin: String, msg: ChatMessage, canEdit: Boolean,
                         canRepeat: Boolean, insert: (String) -> Unit, repeat: (String) -> Unit, close: () -> Unit) {
    val ctx = androidx.compose.ui.platform.LocalContext.current
    val key = pin + ".star." + pinOf(msg.value.toByteArray())
    val marked = app.drafts[key].text.isNotBlank()
    var mode by remember(msg) { mutableStateOf("") }
    val blocks = remember(msg) { codeBlocks(msg.value) }
    val text = msg.value
    fun copy(value: String) {
        ctx.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Courier",value))
    }
    AlertDialog(onDismissRequest = close, title = { Text(mode.ifBlank { "消息操作" }) }, text = {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
            when (mode) {
                "选择复制" -> SelectionContainer { Text(text) }
                "重新执行" -> { Label("将以下内容作为新任务发送到当前会话"); Text(msg.prompt) }
                "代码块" -> blocks.forEachIndexed { i, code ->
                    TextButton({ copy(code) }) { Text("复制代码 " + (i + 1)) }
                    SelectionContainer { Text(code, Modifier.horizontalScroll(rememberScrollState()), fontFamily = FontFamily.Monospace) }
                }
                else -> {
                    Text(text.take(120),maxLines = 2,color = muted)
                    TextButton({ copy(text); close() }) { Text("复制全文") }
                    TextButton({ mode = "选择复制" }) { Text("选择复制") }
                    if (blocks.isNotEmpty()) TextButton({ mode = "代码块" }) { Text("查看代码块 · " + blocks.size) }
                    if (canEdit) {
                        TextButton({ insert(quoteMessage(text)); close() }) { Text("引用回复") }
                        TextButton({ insert(text); close() }) { Text("编辑后发送") }
                    }
                    if (canRepeat && msg.prompt.isNotBlank())
                        TextButton({ mode = "重新执行" }) { Text("重新执行原提问") }
                    TextButton({
                        if (app.drafts.put(key, if (marked) Draft() else Draft(text), true)) close()
                    }) { Text(if (marked) "取消收藏" else "收藏消息") }
                    TextButton({
                        runCatching {
                            ctx.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).apply {
                                type = "text/plain"
                                putExtra(Intent.EXTRA_TEXT,text)
                            }, "分享消息"))
                        }.onFailure { app.note("无法分享，请复制后重试。") }
                        close()
                    }) { Text("分享") }
                }
            }
        }
    }, confirmButton = {
        if (mode == "重新执行") TextButton({ repeat(msg.prompt); close() },enabled = canRepeat) { Text("确认发送") }
        else if (mode.isNotBlank()) TextButton({mode = ""}) { Text("返回") }
    }, dismissButton = { TextButton(close) { Text("关闭") } })
}

@Composable
internal fun MessageShelf(app: CourierApp, pin: String, open: (ChatMessage) -> Unit, close: () -> Unit) {
    val items = app.drafts.favorites(pin)
    AlertDialog(onDismissRequest = close, title = { Text("这台电脑的收藏") },text = {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
            if (items.isEmpty()) Label("长按消息可收藏到本机。")
            for (item in items) {
                Text(item.take(240), Modifier.fillMaxWidth().clickable { close(); open(ChatMessage(item,"")) }.padding(12.dp), maxLines = 5)
                HorizontalDivider()
            }
        }
    }, confirmButton = { TextButton(close) { Text("关闭") } })
}
