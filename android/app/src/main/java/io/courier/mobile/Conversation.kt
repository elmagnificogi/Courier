package io.courier.mobile

import android.widget.TextView
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.*
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import io.noties.markwon.Markwon
import io.noties.markwon.ext.tables.TablePlugin
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.*

// A page is inserted above the reader. A streamed reply grows below the reader.
// Only the latter depends on the auto-follow setting.
internal class ConversationAnchor {
    private var prepending = false

    fun onPrepend() { prepending = true }

    fun adjustment(previousMax: Int, max: Int, offset: Int, follow: Boolean): Int {
        val inserted = prepending
        prepending = false
        // The first measure and shrinking ranges are already clamped by ScrollState.
        if (max <= previousMax) return 0
        return when {
            follow -> max - offset
            inserted -> max - previousMax
            else -> 0
        }
    }
}

private fun Modifier.conversationScroll(scroll: ScrollState, anchor: ConversationAnchor, follow: Boolean) =
    layout { measurable, constraints ->
        val previousMax = Snapshot.withoutReadObservation { scroll.maxValue }
        val content = measurable.measure(constraints)
        // verticalScroll has measured the new range. Correct it before placement, so the
        // previous offset is never drawn against the new history, even for one frame.
        Snapshot.withoutReadObservation {
            val delta = anchor.adjustment(previousMax, scroll.maxValue, scroll.value,
                follow && !scroll.isScrollInProgress)
            if (delta != 0) scroll.dispatchRawDelta(delta.toFloat())
        }
        layout(content.width, content.height) { content.place(0, 0) }
    }.verticalScroll(scroll)

fun codeBlocks(text: String): List<String> {
    val result = mutableListOf<String>()
    var fence = ""
    val buffer = StringBuilder()
    for (line in text.lineSequence()) {
        val clean = line.trim()
        if (fence.isEmpty()) {
            if (clean.startsWith("```") || clean.startsWith("~~~")) {
                fence = clean.takeWhile { it == clean[0] }
                buffer.clear()
            }
        } else if (clean.length >= fence.length && clean.all { it == fence[0] }) {
            if (buffer.isNotBlank()) result.add(buffer.toString().removeSuffix("\n"))
            fence = ""
        } else buffer.appendLine(line)
    }
    return result
}

@Composable
internal fun Body(text: String) {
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
    val blocks = remember(text) { codeBlocks(text) }
    if (blocks.isNotEmpty()) Row(Modifier.horizontalScroll(rememberScrollState())) {
        blocks.forEachIndexed { index, code ->
            TextButton({
                val clipboard = context.getSystemService(android.content.ClipboardManager::class.java)
                clipboard.setPrimaryClip(android.content.ClipData.newPlainText("Courier", code))
                if (android.os.Build.VERSION.SDK_INT < 33)
                    android.widget.Toast.makeText(context, "代码已复制", android.widget.Toast.LENGTH_SHORT).show()
            }) { Text(if (blocks.size == 1) "复制代码" else "复制代码 " + (index + 1)) }
        }
    }
}

@Composable
internal fun OutgoingMessage(prompt: String, at: Long) {
    Column(Modifier.fillMaxWidth().padding(start = 32.dp), horizontalAlignment = Alignment.End,
        verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Label(if (at > 0) "我  " + messageTime(at) else "我")
        SelectionContainer {
            // The selection container may occupy the full row. Align the bubble inside it.
            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
                Text(prompt, Modifier.background(mint, rounded).padding(15.dp), color = ink)
            }
        }
    }
}

@Composable
fun TaskCard(task: Task, computer: String, showOpen: Boolean = true, pc: Pc? = null, open: () -> Unit) {
    var expanded by rememberSaveable(task.id) { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Label(computer + "  /  " + task.title, modifier = Modifier.weight(1f))
            Badge(statusText(task.status), task.status in issueStates || task.status == "question")
        }
        Text(task.prompt, fontWeight = FontWeight.Medium, maxLines = if (expanded) Int.MAX_VALUE else 2, overflow = TextOverflow.Ellipsis)
        if (expanded) Body(task.text.ifBlank { "等待回复…" })
        else Text(task.text.ifBlank { "等待回复…" }, maxLines = 3, overflow = TextOverflow.Ellipsis, color = muted)
        if (pc != null) key(task.id) {
            val app = LocalContext.current.applicationContext as CourierApp
            TrackingAction(app, pc, task)
            ArtifactCards(app, pc, task)
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            Label(DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(task.at)), modifier = Modifier.weight(1f))
            TextButton({ expanded = !expanded }) { Text(if (expanded) "收起" else "全文") }
            if (showOpen) TextButton(open) { Text("查看会话") }
        }
    }
}

@Composable
fun Conversation(app: CourierApp, pc: Pc, target: String, back: () -> Unit, ticket: String, consumed: () -> Unit) {
    val id = pc.endpoint.pin
    val turn = pc.turns[target]
    val window = pc.windows.find { it.target == target }
    DisposableEffect(id, target, turn?.draftScope) {
        val dest = turn?.let { Destination(id, target, it.draftScope) }
        app.reading = dest
        if (dest != null) app.markRead(dest.tag)
        onDispose { if (app.reading == dest) app.reading = null }
    }
    val live = turn != null && pc.live(target)
    val activity = turn?.let { pc.activity(it) }
    val task = activity?.task
    val running = task?.inFlight == true
    val idle = live && !running && turn?.busy == false && turn.question.isBlank() && !turn.readOnly
    val local = target == "codex:local"
    val nativeCursor = turn?.cursorWindow == true
    val answering = live && turn?.canAnswer == true
    val lane = pc.lanes.find { it.target == target && it.session == turn?.session }
    val switchable = idle || (local && live && "parallel" in pc.features) || (nativeCursor && live && !running && turn?.minimized == false && !answering) ||
        (local && live && task?.status != "running" && turn?.stop == false && (!answering || turn.asyncQuestion))
    val draftId = remember(id, target, turn?.draftScope) { draftKey(id, target, turn?.draftScope.orEmpty()) }
    val saved = app.drafts[draftId]
    val draft = saved.text
    val draftRevision = saved.revision
    val pending = saved.ticket.takeIf { it.isNotEmpty() }
    fun edit(value: String, revision: String = turn?.revision.orEmpty()) {
        app.drafts.put(draftId, Draft(value.take(16000), revision))
    }
    var files by remember(turn?.draftScope) { mutableStateOf(false) }
    var projectPicker by remember(live, turn?.draftScope) { mutableStateOf(false) }
    var answerId by remember(turn?.session) { mutableStateOf("") }
    var answerText by remember(turn?.session) { mutableStateOf("") }
    var dismissed by rememberSaveable { mutableStateOf("") }
    val failure = task?.takeIf { activity?.problem == true && it.id != dismissed }
    var showList by remember(live) { mutableStateOf(false) }
    var confirm by remember(target, live, turn?.stop) { mutableStateOf("") }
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
                edit("")
            }
        } else {
            kotlinx.coroutines.delay(20000)
            app.note("暂未收到回答确认，请核对桌面会话后再操作。")
        }
        answerId = ""; answerText = ""
    }
    fun submit(ticket: String) {
        // A second tap may arrive before Compose has disabled the send button.
        if (app.drafts[draftId] != saved) return
        if (!app.drafts.put(draftId, saved.copy(ticket = ticket, retry = false), immediate = true)) {
            app.drafts.put(draftId, saved)
            return
        }
        if (!app.send(id, command("send").put("id", ticket).put("text", draft.trim())))
            app.drafts.receipt(id, ticket, false)
    }
    LaunchedEffect(id, target, turn?.session, live) {
        if (live) app.rememberSession(Destination(id, target, turn.session))
    }
    LaunchedEffect(pending, saved.retry, pc.online) {
        val ticket = pending ?: return@LaunchedEffect
        if (saved.retry || !pc.online) return@LaunchedEffect
        kotlinx.coroutines.delay(9000)
        if ("receipts" in pc.features) {
            app.send(id, obj("type" to "receipt", "id" to ticket))
            kotlinx.coroutines.delay(9000)
        }
        app.drafts.receipt(id, ticket, false)
    }
    if (files && turn != null) key(draftId) {
        FilePanel(app, pc, pending == null && !turn.readOnly && !answering, { files = false }) { attachment ->
            val current = app.drafts[draftId]
            val value = (current.text.trimEnd() + "\n" + attachment).trimStart()
            if (current.ticket.isNotBlank() || value.length > 16000) app.note("请先处理原草稿或减少输入内容。")
            else {
                edit(value, if (draft.isBlank()) turn.revision else current.revision)
                files = false
            }
        }
    }

    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(end = 6.dp, top = 6.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回") }
            Column(Modifier.weight(1f)) {
                Text(turn?.title ?: window?.title ?: "窗口已关闭", fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Label(pc.endpoint.name + " · " + pc.via.ifBlank { window?.ide.orEmpty() } + " · " + when {
                    !pc.online -> pc.status
                    !live -> "等待窗口"
                    turn?.minimized == true -> "窗口已最小化"
                    turn?.readOnly == true -> "只读"
                    activity?.pending == true || activity?.busy == true -> activity.label
                    failure != null -> statusText(failure.status)
                    task == null && (activity?.problem == true || activity?.state == "stopped") -> activity.label
                    local && turn?.session.isNullOrEmpty() -> "新对话"
                    else -> "已同步"
                }, pine)
            }
            if ("files" in pc.features && turn != null) TextButton({ files = true }, enabled = pc.online) { Text("文件") }
            TextButton({
                app.send(id, obj("type" to "sessions", "target" to target))
                showList = true
            }, enabled = live) { Text("会话") }
            IconButton({
                if (local && "codexProjects" in pc.features) {
                    if (app.send(id, obj("type" to "sessions", "target" to target))) projectPicker = true
                } else confirm = "new"
            }, enabled = if (nativeCursor) idle else switchable) { Icon(Icons.Default.Add, "新对话") }
        }
        val useTask = task?.showsCurrentTurn(turn) == true
        val prompt = if (useTask) task!!.prompt else turn?.prompt.orEmpty()
        val answer = if (useTask) task!!.text else turn?.text.orEmpty()
        // Start at the end on the first layout, including when reopening an already loaded conversation.
        val scroll = remember(turn?.draftScope) { ScrollState(Int.MAX_VALUE) }
        val anchor = remember(scroll) { ConversationAnchor() }
        var selectedMessage by remember(scroll) { mutableStateOf(false) }
        LaunchedEffect(selectedMessage) { if (selectedMessage) { kotlinx.coroutines.delay(2200); selectedMessage = false } }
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
        Box(Modifier.weight(1f)) {
            Column(Modifier.fillMaxSize().conversationScroll(scroll, anchor, follow).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.Bottom)) {
                if (!live && turn != null) Label("只读缓存")
                val seeking = ticket.isNotBlank() && task?.id != ticket && ticket != "turn:" + turn?.turnId
                val canLoad = turn != null && turn.session.isNotBlank() && "history" in pc.features
                if (turn != null && canLoad) key(turn.session, turn.turnId, prompt) {
                    History(app, pc, turn, task, prompt, scroll, anchor, if (seeking) ticket else "", consumed) { follow = false }
                }
                if (seeking && !canLoad && !pc.replaying) TaskFallback(pc, ticket, target, turn?.draftScope, consumed)
                if (!seeking && ticket.isNotBlank()) LaunchedEffect(ticket) {
                    selectedMessage = true
                    scroll.scrollTo(scroll.maxValue)
                    consumed()
                }
                if (prompt.isNotBlank()) {
                    val at = turn?.startedAt?.takeIf { it > 0 && !useTask }
                        ?: task?.takeIf { it.prompt.trim() == prompt.trim() }?.startedAt ?: 0
                    Box(Modifier.fillMaxWidth().then(if (selectedMessage) Modifier.background(mint, rounded) else Modifier)) {
                        OutgoingMessage(prompt, at)
                    }
                }
                if (answer.isNotEmpty()) Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(16.dp)) {
                    val split = remember(answer) { answer.split("\n\n").let { parts ->
                        val index = parts.indexOfLast { it.startsWith("› ") } + 1
                        parts.take(index).joinToString("\n\n") to parts.drop(index).joinToString("\n\n")
                    } }
                    if (split.first.isNotBlank()) {
                        ExecutionSteps(split.first, turn?.busy == true || running, turn?.turnId.orEmpty())
                    }
                    if (split.second.isNotBlank()) {
                        val at = turn?.finishedAt?.takeIf { it > 0 && !useTask } ?: task?.takeIf { it.prompt.trim() == prompt.trim() }?.at ?: 0
                        Label((if (turn?.busy == true || running) "AI 回复中" else if (turn?.question.isNullOrBlank()) "最终结果" else "AI 回答")
                            + "  " + messageTime(at), pine)
                        Body(split.second)
                    }
                } else if (live && (turn.busy || running) && turn.question.isBlank() && turn.questionHint.isBlank()) {
                    Label("等待回复…")
                }
                if (task != null) key(task.id) {
                    ArtifactCards(app, pc, task)
                    TrackingAction(app, pc, task)
                }
                if (live && !turn.minimized && !turn.questionHidden && (!turn.readOnly || turn.session.isBlank()) &&
                    turn.question.isEmpty() && turn.questionHint.isNotBlank()) Label(turn.questionHint, pine)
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
                if (idle && pending == null) {
                    val choices = Regex("(?m)^\\s*([A-D])[.、:：)）]\\s*(.{1,100})$").findAll(answer).toList()
                    if (choices.size in 2..4 && choices.map { it.groupValues[1] }.distinct().size == choices.size)
                        choices.forEach { match ->
                            OutlinedButton({
                                edit("我选择 " + match.value.trim())
                            }, Modifier.fillMaxWidth()) { Text(match.value.trim()) }
                        }
                }
            }
            if (!follow && scroll.canScrollForward) FilledTonalButton({
                scope.launch { scroll.scrollTo(scroll.maxValue) }
            }, Modifier.align(Alignment.BottomCenter).padding(6.dp)) { Text("回到最新") }
        }
        if (failure != null && live) {
            Column(Modifier.fillMaxWidth().background(Color(0xFFFFF2EA)).padding(horizontal = 16.dp, vertical = 8.dp)) {
                Text(statusText(failure.status) + " · " + failure.prompt, color = rust, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(failure.text, maxLines = 3, overflow = TextOverflow.Ellipsis, fontSize = 14.sp)
                Row {
                    if (draft.isBlank() && failure.status == "failed") TextButton({
                        edit(failure.prompt)
                    }) { Text("放回输入框") }
                    TextButton({ dismissed = failure.id }) { Text("关闭提示") }
                }
            }
        }
        if (turn != null && live && !turn.readOnly) key(draftId) {
            app.incoming?.let { share ->
                if (!share.choose) key(share.id) { ImportShare(app, pc, turn, share, draftId, pending == null && !answering) }
            }
            if ("outbox" in pc.features && turn.session.isNotEmpty())
                QueueControls(app, pc, turn, lane, saved, draftId, idle)
        }
        if (turn != null && turn.stop && live) TextButton({ confirm = "stop" }, Modifier.align(Alignment.End)) { Text("停止桌面任务", color = rust) }
        if (pending != null) {
            Column(Modifier.fillMaxWidth().background(mint).padding(horizontal = 16.dp, vertical = 6.dp)) {
                Label(if (!saved.retry) "等待电脑回执…" else "未确认接收。请先核对原任务，恢复编辑后再发会创建新任务。")
                if (saved.retry) Row {
                    TextButton({ submit(pending) }, enabled = idle && draftRevision == turn?.revision && "receipts" in pc.features) {
                        Text("用原编号重试")
                    }
                    TextButton({ edit(draft, draftRevision) }) { Text("恢复编辑") }
                }
            }
        }
        if (pending == null && live && (answering || idle && lane == null) && draft.isNotBlank() && draftRevision != turn?.revision) {
            TextButton({ edit(draft) }) { Text("桌面已更新，点此确认向当前会话发送", color = rust) }
        }
        if (turn?.readOnly != true && (!answering || turn.canWriteAnswer))
        Row(Modifier.fillMaxWidth().background(Color.White).padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(draft, {
                edit(it, if (draft.isBlank()) turn?.revision.orEmpty() else draftRevision)
            }, Modifier.weight(1f), enabled = turn != null && pending == null && answerId.isEmpty(), shape = rounded,
                placeholder = { Text(if (answering && nativeCursor) "填写其他答案" else if (answering) "输入回答" else if (idle && lane == null) "回复或下发任务" else if ("outbox" in pc.features) "输入下一项任务" else "等待窗口空闲") }, maxLines = 5)
            Spacer(Modifier.width(8.dp))
            FilledIconButton({
                if (answering) {
                    action(-3, draft.trim())
                } else {
                    submit(UUID.randomUUID().toString())
                }
            }, enabled = (idle && lane == null || answering) && pending == null && answerId.isEmpty() && draft.isNotBlank() && draftRevision == turn?.revision) {
                Icon(Icons.AutoMirrored.Filled.Send, "发送")
            }
        }
    }
    if (projectPicker && turn != null) ProjectPicker(pc, turn, switchable, { projectPicker = false }) { key ->
        val message = command("switch")
        if (key.isNotEmpty()) message.put("key", key)
        if (app.send(id, message)) projectPicker = false
    }
    if (showList) SessionPicker(app, pc, target, switchable, dismiss = { showList = false }) { key ->
        if (app.send(id, command("switch").put("key", key))) showList = false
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

@Composable
private fun ExecutionSteps(steps: String, running: Boolean, turnId: String) {
    var expanded by rememberSaveable(turnId, running) { mutableStateOf(running) }
    val labels = remember(steps) { steps.lineSequence().filter { it.startsWith("› ") }.toList() }
    val heading = if (running) labels.lastOrNull()?.removePrefix("› ") ?: "执行中" else "执行步骤 · " + labels.size
    TextButton({ expanded = !expanded }, contentPadding = PaddingValues(0.dp)) {
        Text((if (expanded) "收起  " else "展开  ") + heading, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
    if (expanded) Body(steps)
}
