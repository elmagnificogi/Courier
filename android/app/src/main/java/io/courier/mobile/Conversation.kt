package io.courier.mobile

import android.graphics.Picture
import android.os.SystemClock
import android.text.Spanned
import android.view.ActionMode
import android.view.Menu
import android.view.MenuItem
import android.view.MotionEvent
import android.view.textclassifier.TextClassifier
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.*
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.SecureFlagPolicy
import io.noties.markwon.Markwon
import io.noties.markwon.ext.tables.TablePlugin
import io.noties.markwon.ext.tables.TableRowSpan
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import java.text.DateFormat
import java.util.*

// A page is inserted above the reader. A streamed reply grows below the reader.
// Only the latter depends on the auto-follow setting.
internal class ConversationAnchor {
    private var prepending = false
    private var sending = false

    fun onPrepend() { prepending = true }
    fun onSend() { sending = true }

    fun adjustment(previousMax: Int, max: Int, offset: Int, follow: Boolean): Int {
        val inserted = prepending
        prepending = false
        if (sending) {
            sending = false
            return (max - offset).coerceAtLeast(0)
        }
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

internal fun isCopyAction(id: Int) = id == android.R.id.copy || id == android.R.id.selectAll

private class CopyActions(private val selecting: (Boolean) -> Unit) : ActionMode.Callback {
    private fun filter(menu: Menu): Boolean {
        val size = menu.size()
        for (i in size - 1 downTo 0) {
            val id = menu.getItem(i).itemId
            if (!isCopyAction(id)) menu.removeItem(id)
        }
        return menu.size() != size
    }

    override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
        filter(menu)
        selecting(true)
        return true
    }

    override fun onPrepareActionMode(mode: ActionMode, menu: Menu) = filter(menu)
    override fun onActionItemClicked(mode: ActionMode, item: MenuItem) = false
    override fun onDestroyActionMode(mode: ActionMode) = selecting(false)
}

private const val CHAT_TEXT_SIZE_SP = 16

// Markwon learns cell heights on first draw. Give only the row spans
// the actual line width before TextView lays out the paragraph.
private class PendingTable(val content: Spanned, val rows: Array<out TableRowSpan>) {
    private val picture = Picture()

    fun measure(width: Int, paint: android.text.TextPaint) {
        val canvas = picture.beginRecording(width, 1)
        try {
            for (row in rows) {
                row.draw(canvas, content, content.getSpanStart(row), content.getSpanEnd(row),
                    0f, 0, 0, 1, paint)
            }
        } finally { picture.endRecording() }
    }
}

@Composable
internal fun Body(text: String) {
    // Replacing a TextView's spans clears its selection. Hold the displayed
    // Markdown until the user finishes selecting, then render the latest text.
    var selectedBody by remember { mutableStateOf<String?>(null) }
    val shown = selectedBody ?: text
    val context = LocalContext.current
    val markdown = remember(context) { Markwon.builder(context).usePlugin(TablePlugin.create(context)).build() }
    AndroidView(factory = { ctx -> object : TextView(ctx) {
        private var touching = false
        private var selecting = false
        private var pendingTable: PendingTable? = null

        fun render(value: String) {
            pendingTable = null
            if ('|' !in value) return markdown.setMarkdown(this, value)
            val parsed = markdown.toMarkdown(value)
            val rows = parsed.getSpans(0, parsed.length, TableRowSpan::class.java)
            if (rows.isEmpty()) {
                markdown.setParsedMarkdown(this, parsed)
            } else {
                pendingTable = PendingTable(parsed, rows)
                requestLayout()
            }
        }

        override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
            pendingTable?.let { table ->
                pendingTable = null
                val available = MeasureSpec.getSize(widthMeasureSpec) - paddingLeft - paddingRight
                if (available > 0 && MeasureSpec.getMode(widthMeasureSpec) == MeasureSpec.EXACTLY) runCatching {
                    table.measure(available, paint)
                }
                runCatching { markdown.setParsedMarkdown(this, table.content) }.onFailure { this.text = tag as? String }
            }
            super.onMeasure(widthMeasureSpec, heightMeasureSpec)
        }

        private fun holdText() {
            selectedBody = if (touching || selecting) tag as? String else null
        }

        init {
            customSelectionActionModeCallback = CopyActions { active ->
                selecting = active
                holdText()
            }
        }

        // Selection starts after the long-press timeout. A streamed update
        // between DOWN and that timeout would otherwise cancel the gesture.
        override fun dispatchTouchEvent(event: MotionEvent): Boolean {
            if (event.actionMasked == MotionEvent.ACTION_DOWN) {
                touching = true
                holdText()
            }
            val handled = super.dispatchTouchEvent(event)
            if (!handled || event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) {
                touching = false
                holdText()
            }
            return handled
        }
    }.apply {
        setTextColor(ink.toArgb())
        textSize = CHAT_TEXT_SIZE_SP.toFloat()
        setLineSpacing(4f, 1.1f)
        setTextIsSelectable(true)
        setTextClassifier(TextClassifier.NO_OP)
    } }, modifier = Modifier.fillMaxWidth(), update = { view ->
        if (view.tag != shown) {
            view.tag = shown
            runCatching { view.render(shown) }.onFailure { view.text = shown }
        }
    })
    val blocks = remember(shown) { codeBlocks(shown) }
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
internal fun OutgoingMessage(prompt: String, at: Long, status: String = "", spinning: Boolean = false,
                             actions: (@Composable () -> Unit)? = null) {
    Column(Modifier.fillMaxWidth().padding(start = 32.dp), horizontalAlignment = Alignment.End,
        verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            if (spinning) CircularProgressIndicator(Modifier.size(13.dp), strokeWidth = 1.5.dp, color = pine)
            if (status.isNotEmpty()) Label(status, if (actions != null) rust else pine)
            Label(if (at > 0) "我  " + messageTime(at) else "我")
        }
        SelectionContainer {
            Text(prompt, Modifier.background(mint, rounded).padding(15.dp), color = ink, fontSize = CHAT_TEXT_SIZE_SP.sp)
        }
        actions?.invoke()
    }
}

private const val desktopWaitHint = "消息尚未发送到 Cursor。解锁电脑或重连远程桌面后，Courier 会核对会话再发送。"

@Composable
fun TaskCard(task: Task, computer: String, showOpen: Boolean = true, pc: Pc? = null, open: () -> Unit) {
    var expanded by rememberSaveable(task.id) { mutableStateOf(false) }
    val receipt = pc?.takeIf { it.live(task.target) }?.turns?.get(task.target)?.codexReceipt(task)
    Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Label(computer + "  /  " + task.title, modifier = Modifier.weight(1f))
            val handled = pc != null && task.issueKey() in pc.clearedIssues
            Badge((if (receipt != null) "已接收" else task.statusLabel) + if (handled) " · 已处理" else "",
                !handled && task.status in issueStates || task.status == "question")
        }
        SelectionContainer {
            Text(task.prompt, fontWeight = FontWeight.Medium, maxLines = if (expanded) Int.MAX_VALUE else 2, overflow = TextOverflow.Ellipsis)
        }
        // Replace only the two legacy placeholders, and only with an independent desktop receipt.
        val body = when {
            task.waitingForDesktop -> desktopWaitHint
            receipt != null && !task.hasCodexAnswer() -> receipt
            else -> task.recordText()
        }
        if (expanded && task.steers.isNotEmpty()) {
            val chunks = splitAtSteers(body, List(task.steers.size) { task.steerOffsets.getOrNull(it) ?: 0 })
            task.steers.forEachIndexed { index, steer ->
                if (chunks[index].isNotBlank()) Body(chunks[index].removePrefix("\n\n"))
                OutgoingMessage(steer, 0L)
            }
            if (chunks.last().isNotBlank()) Body(chunks.last().removePrefix("\n\n"))
        } else if (body.isNotBlank()) {
            if (expanded) Body(body)
            else SelectionContainer { Text(body, maxLines = 3, overflow = TextOverflow.Ellipsis, color = muted) }
        }
        if (pc != null) key(task.id) {
            val app = LocalContext.current.applicationContext as CourierApp
            val key = task.issueKey()
            if (key != null && key !in pc.clearedIssues) TextButton({
                app.clearIssue(Destination(pc.endpoint.pin, task.target, task.session, task.id), key)
            }) { Text("清除异常") }
            TrackingAction(app, pc, task)
            if (expanded) ReplyImages(app, pc, task.images + task.imageArtifacts())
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
private fun CommandReviewButton(app: CourierApp, pc: Pc, target: ReviewTarget) {
    val ide = target.ide
    val lifecycle = (LocalContext.current as? ComponentActivity)?.lifecycle
    val scope = rememberCoroutineScope()
    var pending by remember { mutableStateOf<Job?>(null) }
    var review by remember { mutableStateOf<CommandReview?>(null) }
    var status by remember { mutableStateOf("") }
    var submitted by remember { mutableStateOf(false) }
    fun current() = app.visible && lifecycle?.currentState == Lifecycle.State.RESUMED &&
        app.reading == Destination(target.pin, target.target, target.session) &&
        ReviewTarget.current(app.pcs[target.pin], target.target) == target
    DisposableEffect(lifecycle) {
        fun clear() {
            pending?.cancel()
            review = null
            status = ""
        }
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_PAUSE) clear() }
        lifecycle?.addObserver(observer)
        onDispose { lifecycle?.removeObserver(observer); clear() }
    }
    fun request(message: org.json.JSONObject, inspect: Boolean) {
        if (pending != null || submitted || !current()) return
        status = ""
        val started = SystemClock.elapsedRealtime()
        val job = scope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            try {
                if (!current()) return@launch
                val response = app.request(target.pin, message)
                if (!isActive || !current()) return@launch
                when {
                    response.optString("type") == "error" -> status = CommandReview.error(response.optString("text"), ide)
                    inspect -> {
                        val result = CommandReview.read(target, response, message.getString("id"), started)
                        if (result == null) status = "无法完整显示命令，请在 $ide 核对。"
                        else if (SystemClock.elapsedRealtime() >= result.expiresAt) status = "审批已过期，请重新核对。"
                        else review = result
                    }
                    else -> {
                        submitted = true
                        status = response.optString("text").takeIf {
                            it == "已向 $ide 提交本次允许。" || it == "已向 $ide 提交跳过本次。"
                        } ?: "请在 $ide 核对处理结果，勿重复提交。"
                    }
                }
            } catch (_: Exception) {
                if (isActive && current()) status = if (inspect) "未读到完整命令，请在电脑上核对。"
                    else "无法确认 $ide 是否收到操作，请核对原会话，勿重复提交。"
            } finally { pending = null }
        }
        pending = job
        job.start()
    }
    if (status.isNotEmpty()) Label(status, if (submitted) pine else rust)
    if (!submitted) Button({ request(target.message("inspect"), true) }, Modifier.fillMaxWidth(),
        enabled = pending == null && review == null && lifecycle != null) {
        Text(if (pending == null) "审批" else "正在等待电脑响应…")
    }
    review?.let { item ->
        val turn = pc.turns.getValue(target.target)
        ReviewDialog(item, pc.endpoint.name, turn.title, close = { expired ->
            review = null
            if (expired) status = "审批已过期，请重新核对。"
        }) { choice ->
            if (review !== item || !current()) return@ReviewDialog
            review = null
            val message = item.confirm(target, choice, SystemClock.elapsedRealtime())
            if (message == null) status = "审批已过期，请重新核对。" else request(message, false)
        }
    }
}

@Composable
private fun ReviewDialog(item: CommandReview, computer: String, title: String,
                         close: (Boolean) -> Unit, submit: (ReviewChoice) -> Unit) {
    var confirmingSkip by remember(item) { mutableStateOf(false) }
    var checked by remember(item, confirmingSkip) { mutableStateOf(false) }
    var seconds by remember(item) { mutableStateOf(0L) }
    val scroll = remember(item) { ScrollState(0) }
    LaunchedEffect(item) {
        while (true) {
            val remaining = item.expiresAt - SystemClock.elapsedRealtime()
            if (remaining <= 0) { close(true); break }
            seconds = (remaining + 999L) / 1000
            delay(minOf(1000L, remaining))
        }
    }
    Dialog({ close(false) }, properties = DialogProperties(securePolicy = SecureFlagPolicy.SecureOn,
        dismissOnClickOutside = false, usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxWidth(.95f).fillMaxHeight(.92f), shape = rounded, color = Color.White) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(if (confirmingSkip) "确认${ReviewChoice.Deny.label}" else "审批",
                        Modifier.weight(1f), fontWeight = FontWeight.Bold, color = if (confirmingSkip) rust else ink)
                    Label("${seconds} 秒", rust)
                    TextButton({ close(false) }) { Text("关闭") }
                }
                Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(scroll),
                    verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("电脑  $computer · ${item.target.ide}")
                    Text("会话  $title")
                    Label(item.target.session)
                    Label("工作目录")
                    Text(item.cwd, fontFamily = FontFamily.Monospace)
                    Label("完整命令")
                    Text(item.command, Modifier.fillMaxWidth().background(fog).padding(10.dp),
                        fontFamily = FontFamily.Monospace, color = ink)
                    Text("命令可能修改文件或访问网络。请先查看完整命令，再决定是否允许执行。", color = rust)
                }
                val read = scroll.value == scroll.maxValue && seconds > 0
                if (!read) Label("请滑到末尾查看完整命令。", rust)
                if (!confirmingSkip) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton({ confirmingSkip = true }, Modifier.weight(1f), enabled = read) {
                            Text(ReviewChoice.Deny.label)
                        }
                        Button({ submit(ReviewChoice.AllowOnce) }, Modifier.weight(1f), enabled = read) {
                            Text(ReviewChoice.AllowOnce.label)
                        }
                    }
                } else {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(checked, { checked = it }, enabled = read)
                        Text("我确认跳过本次命令", fontWeight = FontWeight.Bold, color = rust)
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TextButton({ confirmingSkip = false }) { Text("返回") }
                        Button({ submit(ReviewChoice.Deny) }, Modifier.weight(1f), enabled = read && checked,
                            colors = ButtonDefaults.buttonColors(containerColor = rust)) { Text("确认${ReviewChoice.Deny.label}") }
                    }
                }
            }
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
    val failedSend = task?.takeIf { activity.issueKey != null &&
        (it.status == "failed" || it.status == "unconfirmed") && it.turnId.isBlank() }
    val arriving = failedSend ?: task?.takeIf { it.awaitingView(turn) }
    val currentTask = if (arriving == null) task else pc.tasks.firstOrNull {
        it.turnId.isNotBlank() && it.turnId == turn?.turnId && it.matches(turn)
    }
    val replying = arriving == null && (turn?.busy == true || running)
    val approvalKind = turn?.approval
    val reviewTarget = if (approvalKind != null) ReviewTarget.current(pc, target) else null
    val approval = approvalKind != null
    val idle = live && !running && turn?.busy == false && turn.question.isBlank() && !turn.readOnly && !approval
    val local = target == "codex:local"
    val nativeCursor = turn?.cursorWindow == true
    val answering = live && turn?.canAnswer == true
    val lane = pc.lanes.find { it.target == target && it.session == turn?.session }
    val switchable = idle || (local && live && "parallel" in pc.features) || (nativeCursor && live && !running && turn?.minimized == false && !answering) ||
        (local && live && task?.status != "running" && turn?.stop == false && (!answering || turn.asyncQuestion))
    val draftId = remember(id, target, turn?.draftScope) { draftKey(id, target, turn?.draftScope.orEmpty()) }
    val primary = pc.composerAction(turn, idle, lane)
    var sendChoice by remember(draftId, live, turn?.readOnly, "outbox" in pc.features, approval, answering, turn?.questionHidden) {
        mutableStateOf<SendChoice?>(null)
    }
    val saved = app.drafts[draftId]
    val draft = saved.text
    val pending = saved.ticket.takeIf { it.isNotEmpty() }
    val editable = app.drafts.ready && !saved.locked
    val readingKey = if (turn != null && turn.historyOrigin.isNotEmpty())
        draftKey(id, target, turn.historySession) else draftId
    val scroll = remember(readingKey) { ScrollState(Int.MAX_VALUE) }
    val anchor = remember(scroll) { ConversationAnchor() }
    val destination = remember(draftId) { Destination(id, target, turn?.draftScope.orEmpty()) }
    val unreadCount = app.replies.count(destination)
    val reading = remember(scroll) {
        Reading(scroll, app, readingKey, ticket.isBlank(), app.replies.firstUnread(destination, pc))
    }
    // A bare receipt (notably shared Steer) can precede both task and view.
    // Keep the local copy scoped to this conversation until either catches up.
    var sent by remember(draftId) { mutableStateOf(saved.takeIf { pending != null }) }
    val phonePositions = remember(draftId, turn?.turnId) { mutableStateMapOf<Int, Pair<String, Int>>() }
    var sentHistory by remember(id, target, turn?.historySession) { mutableStateOf<SentHistory?>(null) }
    fun edit(value: String, key: String = draftId) {
        app.drafts.put(key, Draft(value.take(16000), turn?.revision.orEmpty(), previousTurn = turn?.turnId.orEmpty()))
    }
    var files by remember(turn?.draftScope) { mutableStateOf(false) }
    var projectPicker by remember(id, target) { mutableStateOf(false) }
    val answerScope = key(draftId) { rememberCoroutineScope() }
    var submitting by remember(draftId) { mutableStateOf<QuestionAnswers?>(null) }
    var syncing by remember(draftId) { mutableStateOf(false) }
    var historyEpoch by remember(readingKey) { mutableIntStateOf(0) }
    val canLoad = turn != null && turn.historySession.isNotBlank() && ("history" in pc.features || !live)
    var historyStatus by remember(turn?.historyKey(id), historyEpoch, pc.lastOnline) { mutableStateOf("同步中") }
    val canSync = live && !syncing && pending == null && submitting == null
    fun syncConversation() {
        if (!canSync || syncing) return
        syncing = true
        answerScope.launch {
            try {
                val note = app.resync(id, turn)
                if (app.drafts[draftId].ticket.isBlank() && !running) {
                    sent = null
                    sentHistory = null
                    phonePositions.clear()
                }
                historyEpoch++
                app.note(note)
            } catch (_: TimeoutCancellationException) {
                app.note("同步超时，未重发消息。")
            } catch (e: Exception) {
                ensureActive()
                app.note(if (e is IllegalStateException) e.message ?: "同步失败" else "同步失败，请检查连接后重试。")
            } finally { syncing = false }
        }
    }
    val editingAnswers = remember(draftId, live, pc.lastOnline, turn?.turnId, turn?.revision,
        turn?.question, turn?.choices, answering) {
        if (turn != null && answering) QuestionAnswers(turn) else null
    }
    val answers = submitting?.takeIf { turn != null && it.sameCard(turn) } ?: editingAnswers
    var custom by rememberSaveable(id, target) { mutableStateOf<AnswerTarget?>(null) }
    val issueKey = activity?.issueKey
    val failure = task?.takeIf { issueKey != null && it.status in issueStates }
    var showList by remember(id, target) { mutableStateOf(false) }
    var confirm by remember(id, target) { mutableStateOf("") }
    LaunchedEffect(live, turn?.stop) { if (confirm == "stop" && (!live || turn?.stop != true)) confirm = "" }
    val switchScope = rememberCoroutineScope()
    val switchAction = remember(id, target) { SwitchAction() }
    LaunchedEffect(live, pc.lastOnline) { if (live) switchAction.clear() }
    val switching = switchAction.pending
    val switchProblem = switchAction.problem
    fun switchTo(key: String?) {
        if (!switchable || !live) return
        switchAction.start(switchScope, { app.switchSession(pc, target, key) }) {
            showList = false
            projectPicker = false
            confirm = ""
        }
    }
    fun command(type: String) = obj("type" to type, "target" to target, "revision" to (turn?.revision ?: ""))
    fun action(index: Int) {
        if (app.pcs[id]?.turns?.get(target)?.approval != null) return
        app.send(id, command("control").put("index", index))
    }
    fun finishAnswers(sheet: QuestionAnswers) {
        if (submitting != null || !sheet.ready) return
        submitting = sheet
        answerScope.launch {
            try {
                app.submitAnswers(pc, sheet)
            } catch (e: Exception) {
                coroutineContext.ensureActive()
                app.note(if (e is IllegalStateException && e !is TimeoutCancellationException)
                    e.message.orEmpty() else "回答尚未确认，请先核对当前会话。")
            } finally {
                submitting = null
            }
        }
    }
    if (!approval) custom?.let { form ->
        var text by rememberSaveable(form) { mutableStateOf(answers?.custom(form.group).orEmpty()) }
        val waiting = submitting != null
        val current = form.matches(pc)
        val close = { if (!waiting) custom = null }
        AlertDialog(onDismissRequest = close, title = {
            Text(form.group?.let { "第 $it 题 · 自定义回答" } ?: "自定义回答")
        }, text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth(), readOnly = waiting,
                    placeholder = { Text("输入你的方案或回答") }, minLines = 3, maxLines = 6)
                when {
                    waiting -> Label("正在提交回答…", pine)
                    !current -> Label("问题已变化或连接中断。请复制回答，返回会话核对。", rust)
                    text.trim().length > 16000 -> Label("回答不能超过 16000 字。", rust)
                    else -> Label("填入后，点「完成回复」才会发送。")
                }
            }
        }, confirmButton = {
            Button({
                if (form.matches(app.pcs[id]) && answers != null && submitting == null) {
                    answers.fill(form.group, text)
                    custom = null
                } else app.note("请核对当前问题和回答。")
            }, enabled = current && !waiting && text.trim().length in 1..16000) {
                Text("填入回答")
            }
        }, dismissButton = { TextButton(close, enabled = !waiting) { Text("取消") } })
    }
    fun submit(ticket: String, steer: Boolean = false, source: Draft = saved) {
        // A second tap may arrive before Compose has disabled the send button.
        val latestPc = app.pcs[id] ?: return
        val latest = latestPc.turns[target] ?: return
        if (switching || (!steer && (latest.agentQueue != null || latest.agentQueueUnknown)) ||
            app.drafts[draftId] != saved || turn == null || !latestPc.live(target) ||
            latest.draftScope != turn.draftScope || latest.revision != turn.revision || latest.turnId != turn.turnId) return
        val bound = if (source.locked) {
            if (steer || ticket != source.ticket || !source.canRetry(latestPc, turn)) return
            source
        } else source.forComposerSend(turn, steer) ?: return
        val message = command(if (steer) "steer" else "send").put("id", ticket).put("text", bound.text.trim())
        if (steer) {
            if (primary?.allowsSteer != true || latest.turnId != turn.turnId) return
            message.put("session", turn.session).put("turnId", turn.turnId)
            if ("steerPosition" in pc.features) message.put("position", turn.text.length)
        }
        val outgoing = bound.copy(ticket = ticket, queueTicket = "", retry = false, rejected = false, steer = steer,
            sentAt = System.currentTimeMillis(), previousTurn = turn.turnId, steerPosition = if (steer) turn.text.length else 0,
            steerCount = if (steer) turn.additions(currentTask?.takeIf { it.turnId == turn.turnId }).size else 0)
        if (saved.queuePending || !app.drafts.ready) return
        if (!steer) sentHistory = turn.beforeSend(outgoing, currentTask)
        sent = outgoing
        reading.restoreId = null
        anchor.onSend()
        app.transferScope.launch {
            if (!app.drafts.persist(draftId, outgoing)) {
                if (app.drafts[draftId] == outgoing) {
                    app.drafts.put(draftId, saved)
                    sent = null
                    sentHistory = null
                }
                return@launch
            }
            if (app.drafts[draftId] != outgoing) return@launch
            val selected = app.pcs[id]?.turns?.get(target)
            if (selected?.draftScope != turn.draftScope || selected.turnId != turn.turnId || selected.revision != turn.revision ||
                (!steer && (selected.agentQueue != null || selected.agentQueueUnknown)) ||
                !app.send(id, message)) app.drafts.receipt(id, ticket, false, rejected = true)
        }
    }
    LaunchedEffect(id, target, turn?.draftScope, live) {
        if (live) app.rememberSession(Destination(id, target, turn.draftScope))
    }
    LaunchedEffect(pending, saved.retry, pc.online) {
        val ticket = pending ?: return@LaunchedEffect
        if (saved.retry || !pc.online) return@LaunchedEffect
        kotlinx.coroutines.delay(if (saved.steer) 22000L else 9000L)
        if ("receipts" in pc.features) {
            app.send(id, obj("type" to "receipt", "id" to ticket))
            kotlinx.coroutines.delay(9000)
        }
        app.drafts.receipt(id, ticket, false)
    }
    if (files && turn != null) key(draftId) {
        FilePanel(app, pc, editable && !turn.readOnly && !answering && !approval, { files = false }) { attachment ->
            val current = app.drafts[draftId]
            val value = (current.text.trimEnd() + "\n" + attachment).trimStart()
            if (current.locked || value.length > 16000) app.note("请先处理原草稿或减少输入内容。")
            else {
                edit(value)
                files = false
            }
        }
    }

    var favorites by remember(draftId) { mutableStateOf(false) }
    var commands by remember(draftId) { mutableStateOf(false) }
    var options by remember(draftId) { mutableStateOf(false) }
    fun insert(value: String) {
        val cur = app.drafts[draftId]
        val text = if (cur.text.isBlank()) value else cur.text.trimEnd() + "\n" + value
        if (text.length > 16000 || cur.locked) { app.note("请先处理原草稿或缩短内容。"); return }
        edit(text)
    }
    val canEdit = live && turn?.readOnly == false && !answering && !approval && editable
    if (favorites) MessageShelf(app, id) { favorites = false }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(end = 6.dp, top = 6.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回") }
            Column(Modifier.weight(1f)) {
                Text(turn?.title ?: window?.title ?: "窗口已关闭", fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Label(pc.endpoint.name + " · " + pc.via.ifBlank { window?.ide.orEmpty() } + " · " + when {
                    !pc.online -> pc.status
                    !live -> "等待窗口"
                    syncing -> "正在重新同步"
                    turn?.minimized == true -> "窗口已最小化"
                    turn?.readOnly == true -> "只读"
                    pending != null -> saved.deliveryLabel(pc.online)
                    activity?.pending == true || activity?.busy == true || activity?.state == "received" -> activity.label
                    failure != null -> statusText(failure.status)
                    activity?.problem == true || activity?.state == "stopped" -> activity.label
                    nativeCursor && turn.prompt.isBlank() && turn.text.isBlank() &&
                        app.recentHistory.peek(turn.historyKey(id))?.source == "tasks" -> "仅任务记录"
                    local && turn?.session.isNullOrEmpty() -> "新对话"
                    pc.replaying -> "同步中"
                    canLoad && historyStatus.isNotBlank() -> historyStatus
                    else -> "已同步"
                }, pine)
            }
            if ("files" in pc.features && turn != null) TextButton({ files = true }, enabled = pc.online) { Text("文件") }
            TextButton({
                switchAction.clear()
                showList = true
            }, enabled = live) { Text("会话") }
            IconButton({
                switchAction.clear()
                if (local && "codexProjects" in pc.features) {
                    if (app.loadSessions(id, target)) projectPicker = true
                } else confirm = "new"
            }, enabled = if (nativeCursor) idle else switchable) { Icon(Icons.Default.Add, "新对话") }
        }
        if ("usage" in pc.features && (local || target.startsWith("cursor:")) && live) {
            key(id, target, pc.lastOnline) { UsageStrip(app, id, target) }
        }
        val useTask = currentTask?.showsCurrentTurn(turn) == true
        val confirmed = currentTask?.takeIf { it.turnId.isNotBlank() && it.turnId == turn?.turnId }
        val prompt = turn?.displayPrompt(currentTask).orEmpty()
        val additions = turn?.additions(confirmed).orEmpty()
        val localSend = if (pending != null) saved else sent
        val state = if (turn == null) Echo.Show else localSend?.echo(turn, task, additions)
        val echo = localSend?.takeIf { state == Echo.Show }
        LaunchedEffect(sent?.ticket, state, pending) {
            if (pending == null && state == Echo.Settled) {
                sent?.takeIf { it.steer && it.previousTurn == turn?.turnId }?.let { draft ->
                    phonePositions[draft.steerCount] = draft.text.trim() to draft.steerPosition
                }
                sent = null
            }
        }
        val liveAnswer = if (useTask) currentTask!!.text else turn?.text.orEmpty()
        val livePictures = if (useTask) currentTask!!.images + currentTask.imageArtifacts()
            else (turn?.images.orEmpty() + currentTask?.takeIf { it.turnId == turn?.turnId }?.images.orEmpty() +
                currentTask?.imageArtifacts().orEmpty()).distinct()
        // Start at the newest message until a previously saved reading anchor is available.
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
        val restoreAt = reading.restoreId?.let { reading.points[it] }
        LaunchedEffect(restoreAt, reading, live) {
            if (restoreAt != null && reading.restoreId != null) {
                follow = false
                withFrameNanos { }
                reading.restore(restoreAt)
            }
        }
        LaunchedEffect(reading) {
            snapshotFlow { scroll.isScrollInProgress }.collect { moving ->
                if (moving) reading.restoreId = null
                else if (scroll.maxValue != Int.MAX_VALUE) reading.save()
            }
        }
        // Opening the chat or receiving an off-screen reply is not a read.
        // Let the restored anchor and the final Markdown layout settle first.
        LaunchedEffect(reading, unreadCount, app.visible, live, pc.replaying, ticket) {
            if (!app.visible || !live || pc.replaying || unreadCount == 0 || ticket.isNotEmpty()) return@LaunchedEffect
            snapshotFlow {
                reading.restoreId == null && scroll.maxValue != Int.MAX_VALUE && reading.points.isNotEmpty() &&
                    !scroll.isScrollInProgress && !scroll.canScrollForward
            }.collectLatest { bottom ->
                if (bottom) {
                    delay(350)
                    app.replies.markRead(destination)
                    reading.save()
                }
            }
        }
        DisposableEffect(reading) { onDispose { reading.save() } }
        CompositionLocalProvider(LocalReading provides reading) {
        Box(Modifier.weight(1f).onGloballyPositioned { reading.viewport = it.positionInRoot().y.toInt() }) {
            Column(Modifier.fillMaxSize().conversationScroll(scroll, anchor, follow).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.Bottom)) {
                if (!live && turn != null) Label("只读缓存")
                val seeking = ticket.isNotBlank() && task?.id != ticket && ticket != "turn:" + turn?.turnId
                // Native history belongs to the session. A queue receipt or a new turn
                // must not discard pages, selection, search or the reading position.
                val history = if (turn != null && canLoad) key(turn.historyKey(id), historyEpoch, pc.lastOnline) {
                    conversationHistory(app, pc, turn, currentTask, arriving, prompt, sentHistory,
                        { historyStatus = it }, scroll, anchor, if (seeking) ticket else "", consumed) { follow = false }
                } else null
                val archived = history?.archived == true
                val recovered = history?.reply?.takeUnless { useTask || replying }
                val rawAnswer = recovered?.text ?: liveAnswer.ifBlank { turn?.savedCodexReply(currentTask).orEmpty() }
                val answer = if (live && !archived) turn.replyBeforeQuestion(rawAnswer, task) else rawAnswer
                val pictures = if (recovered == null) livePictures else (livePictures + recovered.images).distinct()
                if (seeking && !canLoad && !pc.replaying) TaskFallback(pc, ticket, target, turn?.draftScope, consumed)
                if (!seeking && ticket.isNotBlank()) LaunchedEffect(ticket) {
                    scroll.scrollTo(scroll.maxValue)
                    consumed()
                }
                if (!archived && prompt.isNotBlank() && echo?.coversCursorPreview(turn) != true) {
                    val at = turn?.startedAt?.takeIf { it > 0 && !useTask }
                        ?: currentTask?.takeIf { it.prompt.trim() == prompt.trim() }?.startedAt ?: 0
                    Box(Modifier.fillMaxWidth().readingMark(turn?.turnId.orEmpty().ifBlank { currentTask?.id.orEmpty() })) {
                        val sending = currentTask?.status == "sending" && live
                        OutgoingMessage(prompt, at, if (sending) currentTask.receiptLabel() else "", spinning = sending)
                    }
                }
                val localBubble: @Composable (Draft) -> Unit = { message ->
                    LocalMessage(message, pc, turn, accepted = pending == null, retry = {
                        val latest = app.pcs[id]
                        if (latest != null && turn != null && saved.canRetry(latest, turn)) submit(saved.ticket)
                    }, restore = {
                        if (app.drafts[draftId] == saved) {
                            sent = null
                            edit(draft)
                        }
                    })
                }
                val pendingSteer = echo?.takeIf { !archived && it.steer && it.previousTurn == turn?.turnId }
                val positions = additionOffsets(turn?.steers.orEmpty(), turn?.steerOffsets.orEmpty(), confirmed)
                val cuts = additions.mapIndexed { index, message ->
                    // Keep the tap position until the PC supplies transcript positions.
                    positions.getOrNull(index)
                        ?: phonePositions[index]?.takeIf { it.first == message }?.second
                        ?: sent?.takeIf { it.steer && it.steerCount == index && it.text.trim() == message }?.steerPosition
                        ?: 0
                } + listOfNotNull(pendingSteer?.steerPosition)
                val parts = remember(answer, recovered, cuts) {
                    val full = if (recovered != null && cuts.isNotEmpty()) joinAnswer(recovered.steps, answer) else answer
                    splitAtSteers(full, cuts)
                }
                if (!archived) cuts.indices.forEach { index ->
                    key(draftId, turn?.turnId, index) {
                        EarlierReply(parts[index], replying, turn?.turnId.orEmpty())
                        if (index < additions.size) OutgoingMessage(additions[index], 0L)
                        else if (pendingSteer != null) localBubble(pendingSteer)
                    }
                }
                val tail = if (cuts.isEmpty()) answer else parts.last().removePrefix("\n\n")
                if (!archived && (tail.isNotBlank() || pictures.isNotEmpty())) Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(16.dp)) {
                    val split = when {
                        // Keep explanations interleaved with public step summaries visible while paused.
                        approvalKind == Approval.Cursor -> "" to tail
                        recovered != null && cuts.isEmpty() -> recovered.steps to recovered.text
                        else -> {
                            val offset = when {
                                recovered != null -> joinAnswer(recovered.steps, recovered.text).length - recovered.text.length
                                useTask || turn?.text.isNullOrBlank() -> currentTask?.finalStart ?: -1
                                else -> turn.finalStart
                            }
                            val relative = offset - (parts.last().length - tail.length) - (cuts.lastOrNull() ?: 0)
                            remember(tail, relative) { splitAnswer(tail, relative) }
                        }
                    }
                    if (split.first.isNotBlank()) {
                        key(draftId, turn?.turnId, prompt) {
                            ExecutionSteps(split.first, replying, turn?.turnId.orEmpty())
                        }
                    }
                    if (split.second.isNotBlank()) {
                        val at = recovered?.finishedAt?.takeIf { it > 0 }
                            ?: turn?.finishedAt?.takeIf { it > 0 && !useTask } ?: currentTask?.takeIf { it.prompt.trim() == prompt.trim() }?.at ?: 0
                        val label = when {
                            approvalKind == Approval.Cursor -> "审批前的进展"
                            replying -> "AI 回复中"
                            turn?.question.isNullOrBlank() -> "最终结果"
                            else -> "AI 回答"
                        }
                        Label(label + "  " + messageTime(at), pine)
                        key(draftId, turn?.turnId, prompt, approvalKind) { Body(split.second) }
                    }
                    ReplyImages(app, pc, pictures)
                } else if (live && !archived && !pc.replaying && echo == null && arriving == null &&
                    turn.busy && (pending == null || task?.id == pending)) {
                    turn.liveActivityLabel(currentTask)?.let { label ->
                        Row(Modifier.padding(start = 6.dp, top = 4.dp, bottom = 4.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(9.dp)) {
                            CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 1.6.dp, color = pine)
                            Text(label, color = pine, fontSize = 14.sp)
                        }
                    }
                } else if (answer.isBlank() && live && history != null && echo == null && !useTask && (local || nativeCursor) &&
                    !turn.readOnly && !turn.questionHidden && turn.question.isBlank() && turn.questionHint.isBlank() &&
                    !turn.busy && !running && prompt.isNotBlank() && turn.state !in setOf("failed", "stopped") &&
                    task?.status !in setOf("failed", "unconfirmed", "stopped", "executionFailed", "question")) {
                    if (failure == null) Label(turn.codexReceipt(task) ?:
                        if (local) "暂未读取到 Codex 回复，请先核对原会话。" else "电脑会话里已有这条消息，暂未读到回复。")
                    TextButton(history.reload, enabled = !history.loading) {
                        Text(if (history.loading) "正在读取…" else "重新读取回复")
                    }
                }
                if (task != null) key(task.id) {
                    if (failedSend != null && issueKey != null && pending == null) {
                        OutgoingMessage(failedSend.prompt, failedSend.startedAt, failedSend.statusLabel) {
                            val retry = failedSend.canResubmit(pc, turn, saved)
                            if (failedSend.status == "unconfirmed") Label(failedSend.recordText())
                            else if (failedSend.text.isNotBlank()) Label(failedSend.recordText(), rust)
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                if (failedSend.status == "unconfirmed") TextButton(::syncConversation, enabled = canSync) {
                                    Text(if (syncing) "同步中…" else "重新同步")
                                }
                                if (retry) TextButton({
                                    val latest = app.pcs[id] ?: return@TextButton
                                    if (failedSend.canResubmit(latest, turn, app.drafts[draftId]))
                                        submit(UUID.randomUUID().toString(), source = Draft(failedSend.prompt, turn.revision))
                                }) { Text("重试") }
                                if (failedSend.status == "failed" && draft.isEmpty() && canEdit) TextButton({
                                    if (app.drafts[draftId] == saved) edit(failedSend.prompt)
                                }) { Text("放回输入框") }
                                IconButton({
                                    app.clearIssue(Destination(id, target, turn.draftScope, failedSend.id), issueKey)
                                }) { Icon(Icons.Default.Close, "清除异常", tint = muted) }
                            }
                        }
                    } else if (arriving != null && failedSend == null) {
                        val status = when {
                            !live -> ""
                            arriving.status == "sending" -> arriving.receiptLabel()
                            arriving.status == "queued" -> arriving.statusLabel
                            else -> ""
                        }
                        OutgoingMessage(arriving.prompt, arriving.startedAt, status, live && arriving.status == "sending")
                        if (arriving.waitingForDesktop) Label(desktopWaitHint, pine)
                    }
                    ArtifactCards(app, pc, task)
                    TrackingAction(app, pc, task)
                }
                if (echo != null && pendingSteer == null) localBubble(echo)
                if (live && !turn.minimized && !turn.questionHidden && (!turn.readOnly || turn.session.isBlank()) &&
                    turn.question.isEmpty() && turn.showHint(task)) Label(turn.questionHint, pine)
                if (live && turn.minimized && !approval) OutlinedButton({ action(-5) }) { Text("还原 Cursor 窗口") }
                if (live && turn.questionHidden) OutlinedButton({ action(-5) }) { Text("展开问题") }
                if (!live && turn != null && turn.question.isNotBlank() && !answer.endsWith(turn.question)) {
                    SelectionContainer { Text(turn.question, fontWeight = FontWeight.Medium) }
                }
                if (live && approvalKind == Approval.Codex) {
                    Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Badge(approvalKind.label, true)
                        Text(approvalKind.notice, fontWeight = FontWeight.Medium)
                    }
                } else if (live && !approval && turn.question.isNotBlank()) {
                    Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Badge(if (nativeCursor) "Cursor 提问" else if (turn.asyncQuestion) "Codex 提问" else statusText("question"), true)
                        if (turn.asyncQuestion || nativeCursor || !answer.endsWith(turn.question))
                            SelectionContainer { Text(turn.question, fontWeight = FontWeight.Medium) }
                        if (turn.questionHint.isNotBlank() && !nativeCursor) Label(turn.questionHint)
                        if (nativeCursor && turn.customAnswered.isNotEmpty() && submitting == null)
                            Label("第 " + turn.customAnswered.joinToString("、") + " 题已在 Cursor 填写。")
                        turn.choices.forEachIndexed { i, option ->
                            val checked = answers?.selected(i) ?: (i in turn.selected)
                            OutlinedButton({ if (submitting == null) answers?.choose(i) }, Modifier.fillMaxWidth(),
                                enabled = submitting == null && answers != null,
                                colors = ButtonDefaults.outlinedButtonColors(containerColor = if (checked) mint else Color.Transparent)) {
                                Text((if (checked) "✓  " else "") + option)
                            }
                        }
                        turn.customTargets.forEach { group ->
                            val value = answers?.custom(group)
                            OutlinedButton({
                                if (submitting == null) custom = AnswerTarget(id, turn, group)
                            }, Modifier.fillMaxWidth(), enabled = submitting == null,
                                colors = ButtonDefaults.outlinedButtonColors(containerColor = if (value != null) mint else Color.Transparent)) {
                                Text((group?.let { "第 $it 题 · " } ?: "") +
                                    if (value != null) "✓ $value" else "自定义回答", maxLines = 3, overflow = TextOverflow.Ellipsis)
                            }
                        }
                        if (turn.asyncQuestion) TextButton({ action(-4) }, enabled = submitting == null) { Text("收起问题") }
                        if (answers != null) Button({ finishAnswers(answers) }, Modifier.fillMaxWidth(),
                            enabled = submitting == null && answers.ready) {
                            if (submitting != null) {
                                CircularProgressIndicator(Modifier.size(15.dp), strokeWidth = 2.dp)
                                Spacer(Modifier.width(8.dp))
                            }
                            Text(if (submitting != null) "正在提交…" else "完成回复")
                        }
                    }
                }
                if (idle && editable) {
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
            }, Modifier.align(Alignment.BottomCenter).padding(6.dp)) {
                Text(if (unreadCount > 0) "$unreadCount 条新回复  ↓" else "回到最新")
            }
        }
        }
        // Download progress and completion belong to the file, never to the composer.
        Transfers(app, id) { _, _ -> false }
        if (commands && turn != null && canEdit) CommandBar(app,id,turn,::insert)
        if (issueKey != null && live && failedSend == null) {
            Column(Modifier.fillMaxWidth().background(Color(0xFFFFF2EA)).padding(horizontal = 16.dp, vertical = 8.dp)) {
                Text(if (failure == null) activity.label else statusText(failure.status) + " · " + failure.prompt,
                    color = rust, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (failure != null) Text(failure.recordText(), maxLines = 3, overflow = TextOverflow.Ellipsis, fontSize = 14.sp)
                Row {
                    if (draft.isBlank() && failure?.status == "failed") TextButton({
                        edit(failure.prompt)
                    }) { Text("放回输入框") }
                    TextButton({
                        app.clearIssue(Destination(id, target, turn.draftScope, task?.id.orEmpty()), issueKey)
                    }) { Text("清除异常") }
                }
            }
        }
        if (turn != null && live && !turn.readOnly) key(draftId, approval) {
            if (!approval) app.incoming?.let { share ->
                if (!share.choose) key(share.id) { ImportShare(app, pc, turn, share, draftId, editable && !answering) }
            }
            if ("outbox" in pc.features && turn.session.isNotEmpty())
                QueueControls(app, pc, turn, lane, draftId, idle, sendChoice,
                    steer = { submit(UUID.randomUUID().toString(), steer = true) }) { sendChoice = null }
        }
        if (turn != null && turn.stop && live) TextButton({ confirm = "stop" }, Modifier.align(Alignment.End)) { Text("停止任务", color = rust) }
        if (pending != null && echo == null && saved.retry) {
            TextButton({
                if (app.drafts[draftId] == saved) {
                    sent = null
                    edit(draft)
                }
            }) { Text("回执未确认，恢复编辑") }
        }
        if (saved.queuePending && sendChoice == null) TextButton({
            app.send(id, obj("type" to "receipt", "id" to saved.queueTicket))
        }, enabled = pc.online) { Text("核对排队结果") }
        if ((reviewTarget != null || approvalKind == Approval.Cursor) && live) {
            // Keep the action visible even while reading earlier messages or when auto-follow is off.
            Column(Modifier.fillMaxWidth().background(Color.White).padding(horizontal = 16.dp, vertical = 8.dp)) {
                if (reviewTarget != null) key(reviewTarget) { CommandReviewButton(app, pc, reviewTarget) }
                else Label("Cursor 待审批 · " + pc.cursorReviewHint(turn), rust)
            }
        } else if (approvalKind != null) {
            Label(if (!live) "离线记录 · 等待同步" else "${approvalKind.label} · 仅可在电脑上处理",
                rust, Modifier.fillMaxWidth().background(Color.White).padding(16.dp))
        } else Row(Modifier.fillMaxWidth().background(Color.White).padding(horizontal = 6.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Box {
                IconButton({ options = true }) { Icon(Icons.Default.MoreVert, "快捷指令与阅读工具", tint = pine) }
                DropdownMenu(options, { options = false }) {
                    DropdownMenuItem({ Text(if (syncing) "同步中…" else "重新同步") }, {
                        options = false
                        syncConversation()
                    }, enabled = canSync)
                    if (canEdit) DropdownMenuItem({ Text(if (commands) "隐藏快捷指令" else "快捷指令") }, {
                        commands = !commands; options = false
                    })
                    val hasFavorites = app.drafts.favorites(id).isNotEmpty()
                    if (hasFavorites)
                        DropdownMenuItem({ Text("消息收藏") }, { favorites = true; options = false })
                    if (canEdit || hasFavorites) HorizontalDivider()
                    DropdownMenuItem({ Text(if (reading.collapse) "展开历史回答" else "折叠历史回答") }, {
                        reading.collapse = !reading.collapse; options = false
                    })
                    DropdownMenuItem({ Text("上一条提问") }, {
                        options = false; follow = false; scope.launch { reading.move(false) }
                    })
                    DropdownMenuItem({ Text("下一条提问") }, {
                        options = false; follow = false; scope.launch { reading.move(true) }
                    })
                    DropdownMenuItem({ Text("回到最新") }, {
                        options = false; follow = autoFollow; scope.launch { scroll.scrollTo(scroll.maxValue) }
                    })
                }
            }
            if (turn?.readOnly != true && (!answering || turn.canWriteAnswer)) {
                val queueFull = primary == ComposerAction.Queue && (lane?.items?.size ?: 0) >= 20
                // A question can interrupt an ordinary draft. Keep its answer in a separate slot.
                val answeringHere = primary == ComposerAction.Answer && turn != null
                val inputKey = if (answeringHere) "$draftId.answer" else draftId
                val input = if (answeringHere) app.drafts[inputKey].answerInput(turn) else saved
                OutlinedTextField(if (pending == null) input.text else "", {
                    if (!app.drafts[draftId].locked) edit(it, inputKey)
                }, Modifier.weight(1f), enabled = turn != null && editable && submitting == null, shape = rounded,
                    placeholder = {
                        Text(when (primary) {
                            ComposerAction.Answer -> answers?.composerGroup?.let { "填写第 $it 题的回答" }
                                ?: if (nativeCursor) "填写其他答案" else "输入回答"
                            ComposerAction.Choose -> "补充要求或安排下一项"
                            ComposerAction.Steer -> "补充当前任务"
                            ComposerAction.Queue -> if (queueFull) "队列已满" else "输入下一项任务"
                            ComposerAction.Send -> "回复或下发任务"
                            null -> "等待窗口就绪"
                        })
                    }, maxLines = 5)
                Spacer(Modifier.width(8.dp))
                Button({
                    when (primary) {
                        ComposerAction.Steer -> submit(UUID.randomUUID().toString(), steer = true)
                        ComposerAction.Answer -> if (answers != null && submitting == null && app.drafts[inputKey] == input) {
                            val group = answers.composerGroup
                            if (AnswerTarget(id, answers.original, group).matches(app.pcs[id])) {
                                answers.fill(group, input.text)
                                edit("", inputKey)
                            } else app.note("问题已变化，请重新核对。")
                        }
                        ComposerAction.Choose, ComposerAction.Queue -> turn?.let {
                            sendChoice = SendChoice(saved, it.turnId, lane?.version, pc.offersSteer(it))
                        }
                        ComposerAction.Send -> submit(UUID.randomUUID().toString())
                        null -> Unit
                    }
                }, enabled = editable && turn != null && primary?.enabled(input, turn, lane) == true &&
                    sendChoice == null && submitting == null,
                    contentPadding = PaddingValues(horizontal = if (primary == ComposerAction.Choose) 10.dp else 14.dp, vertical = 10.dp)) {
                    Text(if (queueFull) "已满" else primary?.label ?: "发送", maxLines = 1)
                    if (primary == ComposerAction.Choose) Icon(Icons.Default.ArrowDropDown, "选择发送方式", Modifier.size(18.dp))
                }
            } else Label(if (turn?.readOnly == true) "只读" else "请在上方选择答案")
        }
    }
    if (projectPicker && turn != null) ProjectPicker(pc, turn, switchable, switching, switchProblem,
        { if (!switching) projectPicker = false }) { key -> switchTo(key.ifEmpty { null }) }
    if (showList) SessionPicker(app, pc, target, switchable, switching, switchProblem,
        dismiss = { if (!switching) showList = false }, choose = ::switchTo)
    if (confirm.isNotEmpty()) {
        val revision = remember(confirm, switchProblem) { turn?.revision }
        AlertDialog(onDismissRequest = { if (!switching) confirm = "" }, title = {
            Text(if (confirm != "new") "停止当前任务？" else if (local) "在 Courier 项目中新建对话？" else "在此窗口新建对话？")
        }, text = {
            Column {
                Text(pc.endpoint.name + " · " + (turn?.title ?: ""))
                if (switching) LinearProgressIndicator(Modifier.fillMaxWidth())
                else if (confirm == "new" && switchProblem.isNotEmpty()) Label(switchProblem, rust)
            }
        }, confirmButton = {
            TextButton({
                if (turn?.revision != revision) {
                    app.note("会话状态已变化，请重试。")
                    confirm = ""
                } else if (confirm == "new") switchTo(null)
                else {
                    action(-1)
                    confirm = ""
                }
            }, enabled = live && !switching && if (confirm == "new") switchable else turn?.stop == true) {
                Text(if (confirm == "stop") "停止任务" else "确认")
            }
        }, dismissButton = { TextButton({ confirm = "" }, enabled = !switching) { Text("取消") } })
    }
}

@Composable
internal fun EarlierReply(text: String, running: Boolean, turnId: String) {
    if (text.isBlank()) return
    Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(16.dp)) {
        val (steps, body) = remember(text) { splitAnswer(text.removePrefix("\n\n")) }
        if (steps.isNotBlank()) ExecutionSteps(steps, running, turnId)
        if (body.isNotBlank()) {
            Label("AI 回复", pine)
            Body(body)
        }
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
