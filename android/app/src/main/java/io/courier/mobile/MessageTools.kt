package io.courier.mobile

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import org.json.JSONArray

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

// Keep previously saved messages accessible after removing the long-press menu.
@Composable
internal fun MessageShelf(app: CourierApp, pin: String, close: () -> Unit) {
    val items = app.drafts.favorites(pin)
    AlertDialog(onDismissRequest = close, title = { Text("这台电脑的收藏") }, text = {
        Column(Modifier.verticalScroll(rememberScrollState())) {
            for (item in items) {
                SelectionContainer { Text(item, Modifier.padding(vertical = 12.dp)) }
                TextButton({
                    val key = pin + ".star." + pinOf(item.toByteArray())
                    if (app.drafts.put(key, Draft(), true) && items.size == 1) close()
                }) { Text("取消收藏") }
                HorizontalDivider()
            }
        }
    }, confirmButton = { TextButton(close) { Text("关闭") } })
}
