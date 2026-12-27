package io.courier.mobile

import android.widget.TextView
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.*
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import io.noties.markwon.Markwon
import io.noties.markwon.ext.tables.TablePlugin
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.*

@Composable
private fun Body(text: String) {
    val context = LocalContext.current
    val markdown = remember(context) { Markwon.builder(context).usePlugin(TablePlugin.create(context)).build() }
    AndroidView(factory = { ctx -> TextView(ctx).apply {
        setTextColor(ink.toArgb()); textSize = 16f; setLineSpacing(4f, 1.1f); setTextIsSelectable(true)
    } }, modifier = Modifier.fillMaxWidth(), update = { view ->
        if (view.tag != text) {
            view.tag = text
            runCatching { markdown.setMarkdown(view, text) }.onFailure { view.text = text }
        }
    })
}

@Composable
fun TaskCard(task: Task, computer: String, open: () -> Unit) {
    var expanded by rememberSaveable(task.id) { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Label(computer + "  /  " + task.title, modifier = Modifier.weight(1f))
            Badge(statusText(task.status), task.status in listOf("failed", "question", "interrupted"))
        }
        Text(task.prompt, fontWeight = FontWeight.Medium, maxLines = if (expanded) Int.MAX_VALUE else 2, overflow = TextOverflow.Ellipsis)
        if (expanded) Body(task.text.ifBlank { "等待回复…" })
        else Text(task.text.ifBlank { "等待回复…" }, maxLines = 3, overflow = TextOverflow.Ellipsis, color = muted)
        Row(verticalAlignment = Alignment.CenterVertically) {
            Label(DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(task.at)), modifier = Modifier.weight(1f))
            TextButton({ expanded = !expanded }) { Text(if (expanded) "收起" else "全文") }
            TextButton(open) { Text("查看窗口") }
        }
    }
}

@Composable
fun Conversation(app: CourierApp, pc: Pc, target: String, back: () -> Unit) {
    val id = pc.endpoint.pin
    val turn = pc.turns[target]
    val window = pc.windows.find { it.target == target }
    val live = turn != null && pc.live(target)
    val task = pc.tasks.firstOrNull { it.target == target && it.session == turn?.session }
    val running = task?.inFlight == true
    val idle = live && !running && turn?.busy == false && turn.question.isBlank() && !turn.readOnly
    val local = target == "codex:local"
    val nativeCursor = turn?.cursorWindow == true
    val answering = live && turn?.canAnswer == true
    val switchable = idle || (nativeCursor && live && !running && turn?.minimized == false && !answering) ||
        (local && live && task?.status != "running" && turn?.stop == false && (!answering || turn.asyncQuestion))
    var draft by rememberSaveable(turn?.session) { mutableStateOf("") }
    var draftRevision by rememberSaveable(turn?.session) { mutableStateOf("") }
    var pending by remember { mutableStateOf<String?>(null) }
    var answerId by remember(turn?.session) { mutableStateOf("") }
    var answerText by remember(turn?.session) { mutableStateOf("") }
    var submittedId by rememberSaveable { mutableStateOf("") }
    var submittedDraft by rememberSaveable { mutableStateOf("") }
    var dismissed by rememberSaveable { mutableStateOf("") }
    val failure = task?.takeIf { it.status in listOf("failed", "interrupted") && it.id != dismissed }
    var showList by remember(live) { mutableStateOf(false) }
    var confirm by remember(target, live, turn?.stop) { mutableStateOf("") }
    val list = rememberLazyListState()
    fun command(type: String) = obj("type" to type, "target" to target, "revision" to (turn?.revision ?: ""))
    fun action(index: Int, reply: String? = null) {
        val message = command("control").put("index", index)
        if (!answering || index == -1) { app.send(id, message); return }
        if (answerId.isNotEmpty()) return
        val requestId = UUID.randomUUID().toString()
        if (reply != null) message.put("reply", reply)
        if (app.send(id, message.put("id", requestId))) {
            answerId = requestId
            answerText = reply.orEmpty()
        }
    }
    LaunchedEffect(answerId, pc.controlId) {
        if (answerId.isEmpty()) return@LaunchedEffect
        if (pc.controlId == answerId) {
            if (pc.controlOk && answerText.isNotBlank() && draft.trim() == answerText) {
                draft = ""; draftRevision = ""
            }
        } else {
            kotlinx.coroutines.delay(20000)
            app.note("暂未收到回答确认，请核对桌面会话后再操作。")
        }
        answerId = ""; answerText = ""
    }
    LaunchedEffect(task?.id, task?.status, turn?.session, pending) {
        if (task != null && task.id == submittedId && pending == null && !task.inFlight) {
            if (task.status == "failed" && draft.isBlank() && submittedDraft.isNotBlank()) {
                draft = submittedDraft
                draftRevision = turn?.revision.orEmpty()
            }
            submittedId = ""; submittedDraft = ""
        }
    }
    LaunchedEffect(pending, pc.tasks, pc.online) {
        val taskId = pending ?: return@LaunchedEffect
        if (pc.tasks.any { it.id == taskId }) {
            draft = ""; draftRevision = ""; pending = null
        } else if (pc.online) {
            kotlinx.coroutines.delay(9000)
            app.note("未收到确认，请先核对电脑端的执行状态。")
            pending = null
        }
    }

    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(end = 6.dp, top = 6.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回") }
            Column(Modifier.weight(1f)) {
                Text(turn?.title ?: window?.title ?: "窗口已关闭", fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Label(pc.endpoint.name + " · " + (window?.ide ?: "") + " · " + when {
                    !pc.online -> pc.status
                    !live -> "等待窗口"
                    turn?.minimized == true -> "窗口已最小化"
                    turn?.readOnly == true -> "只读"
                    !turn?.question.isNullOrEmpty() -> "等待回答"
                    task?.desktopPending == true -> statusText(task.status)
                    turn?.busy == true || running -> "执行中"
                    failure != null -> statusText(failure.status)
                    local && turn?.session.isNullOrEmpty() -> "未选会话"
                    else -> "已同步"
                }, pine)
            }
            TextButton({
                app.send(id, obj("type" to "sessions", "target" to target))
                showList = true
            }, enabled = live) { Text("会话") }
            IconButton({ confirm = "new" }, enabled = if (nativeCursor) idle else switchable) { Icon(Icons.Default.Add, "新对话") }
        }
        val useTask = task?.showsCurrentTurn(turn) == true
        val prompt = if (useTask) task!!.prompt else turn?.prompt.orEmpty()
        val answer = if (useTask) task!!.text else turn?.text.orEmpty()
        // Start at the end on the first layout, including when reopening an already loaded conversation.
        val scroll = remember(turn?.session) { ScrollState(Int.MAX_VALUE) }
        val autoFollow = app.settings.followReplies
        val scope = rememberCoroutineScope()
        var follow by remember(scroll, autoFollow) { mutableStateOf(autoFollow) }
        LaunchedEffect(scroll, autoFollow) {
            if (!autoFollow) return@LaunchedEffect
            snapshotFlow { scroll.isScrollInProgress to scroll.canScrollForward }.collect { (moving, moreBelow) ->
                // A layout change alone (e.g. streamed Markdown) must not cancel following.
                if (moving && moreBelow) follow = false
                else if (!moving && !moreBelow) follow = true
            }
        }
        LaunchedEffect(scroll, scroll.maxValue, follow) {
            if (follow && !scroll.isScrollInProgress && scroll.maxValue != Int.MAX_VALUE) {
                scroll.scrollTo(scroll.maxValue)
            }
        }
        Box(Modifier.weight(1f)) {
            Column(Modifier.fillMaxSize().verticalScroll(scroll).padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                if (!live) Label(if (turn != null) "正在显示上次同步的内容，连接恢复后可继续操作。"
                    else "暂时无法同步，请检查电脑、调试窗口和 ZeroTier。")
                if (local && live) Label(when {
                    turn.session.isEmpty() -> "在 Courier 项目里发送新任务，或点右上角「会话」选择已有项目。"
                    task?.desktopPending == true -> "由桌面 Codex 接收并执行。可切换会话，或在「任务记录」查看后续进度。"
                    else -> "显示最近一轮对话。已在桌面打开的会话会通过 Codex 队列接收任务。"
                })
                if (prompt.isNotBlank()) SelectionContainer(Modifier.align(Alignment.End)) {
                    Text(prompt, Modifier.background(mint, rounded).padding(15.dp), color = ink)
                }
                if (answer.isNotEmpty()) Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(16.dp)) {
                    Body(answer)
                } else if (live && turn.question.isBlank() && turn.questionHint.isBlank()) {
                    Label(if (!idle) "等待桌面回复…" else "当前没有可见回复，可以发送任务。")
                }
                if (live && turn.question.isEmpty() && turn.questionHint.isNotBlank()) Label(turn.questionHint, pine)
                if (live && turn.minimized) OutlinedButton({ action(-5) }) { Text("还原 Cursor 窗口") }
                if (live && turn.questionHidden) OutlinedButton({ action(-5) }) { Text("展开问题") }
                if (!live && turn != null && turn.question.isNotBlank() && !answer.endsWith(turn.question)) {
                    Text(turn.question, fontWeight = FontWeight.Medium)
                }
                if (live && turn.question.isNotBlank()) {
                    Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Badge(if (nativeCursor) "Cursor 提问" else if (turn.asyncQuestion) "Codex 提问" else "等待回答", true)
                        if (turn.asyncQuestion || nativeCursor || !answer.endsWith(turn.question)) Text(turn.question, fontWeight = FontWeight.Medium)
                        if (turn.questionHint.isNotBlank()) Label(turn.questionHint)
                        turn.choices.forEachIndexed { i, option ->
                            OutlinedButton({ action(i) }, Modifier.fillMaxWidth(), enabled = answerId.isEmpty() && !turn.readOnly) {
                                Text((if (i in turn.selected) "✓  " else "") + option)
                            }
                        }
                        if (answerId.isNotEmpty()) Label("正在提交回答…", pine)
                        if (turn.asyncQuestion) TextButton({ action(-4) }, enabled = answerId.isEmpty()) { Text("收起问题") }
                        if (turn.submit) Button({ action(-2) }, Modifier.fillMaxWidth(), enabled = answerId.isEmpty() && !turn.readOnly) { Text("提交选择") }
                    }
                }
                if (idle) {
                    val choices = Regex("(?m)^\\s*([A-D])[.、:：)）]\\s*(.{1,100})$").findAll(answer).toList()
                    if (choices.size in 2..4 && choices.map { it.groupValues[1] }.distinct().size == choices.size)
                        choices.forEach { match ->
                            OutlinedButton({
                                draft = "我选择 " + match.value.trim()
                                draftRevision = turn!!.revision
                            }, Modifier.fillMaxWidth()) { Text(match.value.trim()) }
                        }
                }
            }
            if (!follow && scroll.canScrollForward) FilledTonalButton({
                if (autoFollow) follow = true else scope.launch { scroll.scrollTo(scroll.maxValue) }
            }, Modifier.align(Alignment.BottomCenter).padding(6.dp)) { Text("回到最新") }
        }
        if (failure != null && live) {
            Column(Modifier.fillMaxWidth().background(Color(0xFFFFF2EA)).padding(horizontal = 16.dp, vertical = 8.dp)) {
                Text(statusText(failure.status) + " · " + failure.prompt, color = rust, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(failure.text, maxLines = 3, overflow = TextOverflow.Ellipsis, fontSize = 14.sp)
                Row {
                    if (draft.isBlank()) TextButton({
                        draft = failure.prompt; draftRevision = turn?.revision.orEmpty()
                    }) { Text("放回输入框") }
                    TextButton({ dismissed = failure.id }) { Text("关闭提示") }
                }
            }
        }
        if (turn != null && turn.stop && live) TextButton({ confirm = "stop" }, Modifier.align(Alignment.End)) { Text("停止桌面任务", color = rust) }
        if (live && draft.isNotBlank() && draftRevision != turn?.revision) {
            TextButton({ draftRevision = turn!!.revision }) { Text("桌面已更新，点此确认向当前会话发送", color = rust) }
        }
        if (turn?.readOnly != true && (!nativeCursor || !answering || turn.freeform))
        Row(Modifier.fillMaxWidth().background(Color.White).padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(draft, {
                if (draft.isBlank()) draftRevision = turn?.revision.orEmpty()
                draft = it.take(16000)
            }, Modifier.weight(1f), enabled = live && pending == null && answerId.isEmpty(), shape = rounded,
                placeholder = { Text(if (answering && nativeCursor) "填写其他答案" else if (answering) "输入回答" else if (idle) "回复或下发任务" else "等待窗口空闲") }, maxLines = 5)
            Spacer(Modifier.width(8.dp))
            FilledIconButton({
                if (answering) {
                    action(-3, draft.trim())
                } else {
                    val taskId = UUID.randomUUID().toString()
                    if (app.send(id, command("send").put("id", taskId).put("text", draft.trim()))) {
                        submittedId = taskId; submittedDraft = draft; pending = taskId
                    }
                }
            }, enabled = (idle || answering) && pending == null && answerId.isEmpty() && draft.isNotBlank() && draftRevision == turn?.revision) {
                Icon(Icons.AutoMirrored.Filled.Send, "发送")
            }
        }
    }
    if (showList) Dialog(onDismissRequest = { showList = false }) {
        Column(Modifier.fillMaxWidth().fillMaxHeight(.82f).background(Color.White, rounded).padding(18.dp)) {
            Text("切换会话", fontSize = 21.sp, fontWeight = FontWeight.Bold)
            Label(when {
                !switchable -> "任务期间仅可查看列表。"
                nativeCursor -> "选择已打开的标签会同步切换电脑窗口。历史记录仅供查看。"
                local -> "仅切换手机查看的会话，电脑窗口保持不变。"
                else -> "切换会同步改变电脑上显示的会话。"
            })
            val rows = pc.sessions[target]
            LazyColumn(Modifier.weight(1f), state = list) {
                if (rows.isNullOrEmpty()) item { Label(if (rows == null) "正在读取…" else if (local) "暂无本机会话。" else "请在电脑上展开会话列表。") }
                items(rows.orEmpty()) { row ->
                    Column(Modifier.fillMaxWidth().clickable(enabled = switchable && !row.selected) {
                        app.send(id, command("switch").put("key", row.key)); showList = false
                    }.padding(vertical = 12.dp)) {
                        if (row.project.isNotBlank()) Label(row.project)
                        Text((if (row.selected) "✓  " else "") + row.title, color = if (row.selected) pine else ink)
                    }
                    HorizontalDivider(color = fog)
                }
            }
            TextButton({ showList = false }, Modifier.align(Alignment.End)) { Text("关闭") }
        }
    }
    if (confirm.isNotEmpty()) {
        val revision = remember(confirm) { turn?.revision }
        AlertDialog(onDismissRequest = { confirm = "" }, title = {
            Text(if (confirm != "new") "停止电脑上正在执行的任务？" else if (local) "在 Courier 项目中新建对话？" else "在此窗口新建对话？")
        }, text = { Text(pc.endpoint.name + " · " + (turn?.title ?: "")) }, confirmButton = {
            TextButton({
                if (turn?.revision != revision) app.note("会话状态已变化，请重试。")
                else if (confirm == "new") app.send(id, command("switch")) else action(-1)
                confirm = ""
            }, enabled = live) { Text("确认") }
        }, dismissButton = { TextButton({ confirm = "" }) { Text("取消") } })
    }
}
