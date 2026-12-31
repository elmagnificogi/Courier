package io.courier.mobile

import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import kotlinx.coroutines.*
import java.util.UUID

// The draft key already scopes an edit to one PC, window and conversation.
// Bind the revision at the tap, without rewriting drafts on every stream frame.
internal fun Draft.forComposerSend(turn: Turn, steer: Boolean): Draft? {
    if (locked || text.isBlank() || turn.revision.isBlank() || turn.readOnly || turn.approval != null ||
        turn.question.isNotBlank() || turn.questionHidden) return null
    if (steer) {
        if (!turn.busy || turn.turnId.isBlank()) return null
        // Older drafts have no turn ID. Only trust an exact snapshot in that case.
        if (previousTurn.isBlank()) {
            if (revision != turn.revision) return null
        } else if (previousTurn != turn.turnId) return null
    } else if (turn.busy || turn.state == "running") return null
    return if (revision == turn.revision) this else copy(revision = turn.revision)
}

internal fun Draft.answerInput(turn: Turn) =
    if (previousTurn == turn.turnId && revision == turn.revision) this else Draft()

internal enum class ComposerAction(val label: String) {
    Send("发送"), Choose("追加 / 排队"), Steer("立即追加"), Queue("排队"), Answer("填入回答");

    val allowsSteer get() = this == Steer || this == Choose

    fun enabled(draft: Draft, turn: Turn, lane: JobLane?): Boolean {
        if (draft.text.isBlank() || draft.locked) return false
        // A streaming response can change the revision between keystrokes.
        // Enqueue is confirmed separately against its original turn and lane.
        return when (this) {
            Choose -> Steer.enabled(draft, turn, lane) || Queue.enabled(draft, turn, lane)
            Queue -> lane?.heldSteer.isNullOrEmpty() && (lane?.items?.size ?: 0) < 20
            Send, Steer -> draft.forComposerSend(turn, this == Steer) != null
            Answer -> draft.revision == turn.revision && draft.previousTurn == turn.turnId
        }
    }
}

// Reserve the same two dialog actions while the PC checks a shared writer.
// A late capability update must not move Steer under a finger about to queue.
internal fun Pc.offersSteer(turn: Turn) =
    "steer" in features && turn.target == "codex:local" && turn.busy &&
        turn.session.isNotBlank() && turn.turnId.isNotBlank() && live(turn.target) &&
        !turn.readOnly && turn.approval == null && turn.question.isBlank() && !turn.questionHidden

internal fun Pc.composerAction(turn: Turn?, idle: Boolean, lane: JobLane?): ComposerAction? = when {
    turn == null || !live(turn.target) || turn.readOnly || turn.approval != null -> null
    turn.canWriteAnswer -> ComposerAction.Answer
    turn.question.isNotBlank() || turn.questionHidden -> null
    idle && !turn.busy && turn.state != "running" && lane == null && turn.agentQueue == null && !turn.agentQueueUnknown -> ComposerAction.Send
    offersSteer(turn) && (turn.canSteer ?: turn.stop) ->
        if ("outbox" in features && (lane?.items?.size ?: 0) < 20) ComposerAction.Choose else ComposerAction.Steer
    "outbox" in features && turn.session.isNotBlank() && lane?.heldSteer.isNullOrEmpty() -> ComposerAction.Queue
    else -> null
}

internal fun Pc.canQueue(turn: Turn, idle: Boolean, lane: JobLane?) =
    lane?.heldSteer.isNullOrEmpty() && composerAction(turn, idle, lane) in setOf(ComposerAction.Queue, ComposerAction.Choose)

internal data class SendChoice(val draft: Draft, val turnId: String, val version: String?, val offerSteer: Boolean) {
    fun matches(turn: Turn, lane: JobLane?, saved: Draft) =
        draft == saved && ComposerAction.Queue.enabled(draft, turn, lane) &&
            turnId == turn.turnId && version == lane?.version

    // Shared Codex can confirm steering after the user has opened the queue dialog.
    // A newly available choice still needs an explicit tap on this exact draft and turn.
    fun canSteer(turn: Turn, saved: Draft, action: ComposerAction?) =
        offerSteer && action?.allowsSteer == true && draft == saved && turnId == turn.turnId &&
            ComposerAction.Steer.enabled(draft, turn, null)
}

internal enum class QueueAction(val label: String, val op: String) {
    Steer("立即追加", "queueSteer"),
    Restore("恢复排队", "restore"), Remove("移除", "cancel"), Skip("跳过首项", "skip"), Clear("清空队列", "clear"), Resume("继续执行", "resume")
}

// The task list has no composer. It may only steer the same live, selected chat.
internal fun Pc.queueSteerTurn(lane: JobLane?): Turn? {
    if (lane == null || "queueSteer" !in features || replaying || lane.heldSteer.isNotEmpty()) return null
    return turns[lane.target]?.takeIf { it.session == lane.session && offersSteer(it) && (it.canSteer ?: it.stop) }
}

internal data class QueueConfirmation(val action: QueueAction, val job: PendingJob, val version: String,
                                      val revision: String, val turnId: String = "") {
    fun matches(lane: JobLane?, currentRevision: String): Boolean {
        if (lane == null || lane.version != version) return false
        return when (action) {
            QueueAction.Steer -> job in lane.items && lane.heldSteer.isEmpty() && revision == currentRevision
            QueueAction.Restore -> job in lane.items && lane.heldSteer == job.id
            QueueAction.Remove -> job in lane.items
            QueueAction.Skip, QueueAction.Clear -> lane.items.firstOrNull() == job
            QueueAction.Resume -> lane.items.firstOrNull() == job && currentRevision == revision
        }
    }

    val itemId get() = when (action) {
        QueueAction.Restore, QueueAction.Remove, QueueAction.Skip, QueueAction.Steer -> job.id
        QueueAction.Clear, QueueAction.Resume -> null
    }

    fun steerCommand(pc: Pc, target: String, session: String): org.json.JSONObject? {
        val lane = pc.lanes.find { it.target == target && it.session == session } ?: return null
        val turn = pc.queueSteerTurn(lane) ?: return null
        if (action != QueueAction.Steer || turnId != turn.turnId || !matches(lane, turn.revision)) return null
        return obj("type" to action.op, "id" to UUID.randomUUID().toString(), "target" to target,
            "session" to session, "turnId" to turnId, "revision" to revision, "version" to version,
            "item" to job.id, "position" to turn.text.length.coerceAtMost(160000))
    }
}

internal enum class TrackingOption(val label: String, val action: String) {
    CancelWait("取消等待", "detach"), Resume("重新跟踪", "resume")
}

internal fun Task.trackingOption(): TrackingOption? = when {
    waitingForDesktop -> TrackingOption.CancelWait
    status == "interrupted" && turnId.isNotEmpty() &&
        (target == "codex:local" || target.startsWith("cursor:uia-")) -> TrackingOption.Resume
    else -> null
}

@Composable
private fun QueueMenu(description: String, enabled: Boolean, version: String?,
                      actions: List<QueueAction>, select: (QueueAction) -> Unit) {
    var expanded by remember(version, enabled) { mutableStateOf(false) }
    Box {
        IconButton({ expanded = true }, enabled = enabled) { Icon(Icons.Default.MoreVert, description) }
        DropdownMenu(expanded, { expanded = false }) {
            for (action in actions) DropdownMenuItem(
                text = { Text(action.label, color = if (action == QueueAction.Skip) ink else rust) },
                onClick = {
                    expanded = false
                    select(action)
                })
        }
    }
}

@Composable
private fun agentQueuePreview(app: CourierApp, pc: Pc, turn: Turn, queue: AgentQueue): AgentQueue {
    // Count-only pills expose their labels when the user opens the queue.
    // Keep the snapshot local to this dialog. A new turn or count invalidates it.
    val pin = pc.endpoint.pin
    var preview by remember(pin, turn.target, turn.session, turn.revision, queue) { mutableStateOf(queue) }
    if (!turn.cursorWindow || queue.items.isNotEmpty() || turn.approval != null || turn.question.isNotBlank() ||
        "agentQueue" !in pc.features) return queue
    var reload by remember { mutableIntStateOf(0) }
    var loading by remember { mutableStateOf(false) }
    LaunchedEffect(pin, turn.target, turn.session, turn.revision, queue, reload) {
        loading = true
        try {
            val response = app.request(pin, obj("type" to "agentQueue", "id" to UUID.randomUUID().toString(),
                "target" to turn.target, "session" to turn.session, "revision" to turn.revision, "count" to queue.count))
            if (response.optString("target") == turn.target && response.optString("session") == turn.session &&
                response.optString("revision") == turn.revision)
                preview = AgentQueue.read(response)?.takeIf { it.count == queue.count } ?: queue
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            preview = queue
        } finally { loading = false }
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Label(if (loading) "正在读取 Cursor 队列…" else "Cursor 队列快照", pine)
        TextButton({ reload++ }, enabled = !loading) { Text("刷新") }
    }
    return preview
}

@Composable
private fun QueueMessage(index: Int, text: String, modifier: Modifier = Modifier) {
    var expanded by rememberSaveable(text) { mutableStateOf(false) }
    var truncated by remember(text) { mutableStateOf(false) }
    Column(modifier) {
        Text("${index + 1}. " + text.ifBlank { "未提供文字预览" },
            maxLines = if (expanded) Int.MAX_VALUE else 5,
            overflow = TextOverflow.Ellipsis,
            onTextLayout = { if (!expanded) truncated = it.hasVisualOverflow })
        if (truncated || expanded) {
            TextButton({ expanded = !expanded }) { Text(if (expanded) "收起" else "展开") }
        }
    }
}

@Composable
internal fun QueueControls(app: CourierApp, pc: Pc, turn: Turn?, lane: JobLane?, draftId: String = "",
                          idle: Boolean = false, request: SendChoice? = null, fromTasks: Boolean = false,
                          steer: (() -> Unit)? = null, closeRequest: () -> Unit = {}) {
    val target = turn?.target ?: lane?.target ?: return
    val session = turn?.session ?: lane?.session ?: return
    val title = turn?.title ?: lane?.title.orEmpty()
    val revisionNow = turn?.revision ?: "0".repeat(64)
    val pin = pc.endpoint.pin
    val extraDraft = remember(pin, target, session) { draftKey(pin, target, session) + ".enqueue" }
    val extra = app.drafts[extraDraft]
    var open by remember(pin, target, session) { mutableStateOf(false) }
    var editing by remember { mutableStateOf<String?>(null) }
    var value by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    val jobs = lane?.items.orEmpty()
    val nativeName = if (target.startsWith("codex:")) "Codex" else "Cursor"
    val native = turn?.agentQueue
    val checking = turn?.agentQueueUnknown == true
    val count = QueueGroup(turn, lane).count
    val held = lane?.heldSteer.orEmpty()
    val canAdd = !fromTasks && app.drafts.ready && turn != null && turn.approval == null && held.isEmpty()
    fun change(op: String, item: String? = null, source: Draft? = null, promote: QueueConfirmation? = null) {
        if (busy) return
        val command = if (promote != null) {
            app.pcs[pin]?.let { promote.steerCommand(it, target, session) } ?: run {
                app.note("会话或队列已变化，未追加。")
                return
            }
        } else obj("type" to "outbox", "op" to op, "id" to UUID.randomUUID().toString(),
            "target" to target, "session" to session, "revision" to revisionNow,
            "version" to lane?.version.orEmpty(), "item" to item.orEmpty(), "text" to (source?.text ?: value).trim())
            .apply {
                if (item.isNullOrEmpty()) remove("item")
                if (op != "add" && op != "edit") remove("text")
            }
        val reliable = op == "add" && "queueReceipts" in pc.features
        val key = if (source != null) draftId else extraDraft
        val prior = app.drafts[key]
        if (reliable && (prior.locked || source != null && prior != source)) return
        val content = source ?: Draft(value, revisionNow)
        val ticket = prior.queueTicket.takeIf { prior.text == content.text && it.isNotEmpty() }
            ?: command.getString("id")
        if (reliable) command.put("id", ticket)
        busy = true
        // The request belongs to this phone, even after navigating away.
        app.transferScope.launch {
            try {
                if (reliable) {
                    val waiting = content.copy(queueTicket = ticket, retry = false)
                    if (!app.drafts.persist(key, waiting)) {
                        if (app.drafts[key] == waiting) app.drafts.put(key, prior)
                        return@launch
                    }
                    if (app.drafts[key] != waiting) {
                        closeRequest()
                        return@launch
                    }
                }
                app.request(pin, command)
                if (promote != null) open = false
                if (source != null) {
                    if (!reliable && app.drafts[draftId] == source) app.drafts.put(draftId, Draft(), immediate = true)
                    closeRequest()
                }
                editing = null
                value = ""
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
                if (reliable) {
                    if (e is IllegalStateException && e !is LinkLost && e !is TimeoutCancellationException)
                        app.drafts.receipt(pin, ticket, false, rejected = true)
                    else if (app.pcs[pin]?.online == true)
                        app.send(pin, obj("type" to "receipt", "id" to ticket))
                    closeRequest()
                }
                if (!reliable || e !is LinkLost) {
                    app.note(if (e is IllegalStateException && e !is TimeoutCancellationException)
                        e.message.orEmpty() else "连接中断，请核对队列。")
                }
            } finally { busy = false }
        }
    }
    if (request != null && turn != null && turn.approval == null) {
        val saved = app.drafts[draftId]
        val queueReady = pc.canQueue(turn, idle, lane) && request.matches(turn, lane, saved)
        val steerReady = steer != null && request.canSteer(turn, saved, pc.composerAction(turn, idle, lane))
        AlertDialog(onDismissRequest = { if (!busy) closeRequest() },
            title = { Text(if (request.offerSteer) "选择发送方式" else "加入队列") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Label(pc.endpoint.name + " · " + title, pine)
                    Text(request.draft.text, Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()))
                    when {
                        busy -> LinearProgressIndicator(Modifier.fillMaxWidth())
                        held.isNotEmpty() -> Label("上一条追加结果待确认，已暂停排队。请返回队列核对。", rust)
                        !queueReady && !steerReady -> Label("会话或队列已变化，请返回核对。", rust)
                        !queueReady -> Label("队列已变化，仍可追加到当前任务。", rust)
                        request.offerSteer && !steerReady -> Label("当前任务暂时无法追加，排队后将在本轮结束后发送。", rust)
                        request.offerSteer -> Label("立即追加会补充当前任务。排队后将在本轮结束后发送，排在第 ${jobs.size + 1} 位。")
                        turn.target == "codex:local" && turn.busy -> Label("本轮仅可排队，加入后排在第 ${jobs.size + 1} 位。")
                        checking -> Label("正在核对 Codex 队列，确认空闲后才会自动发送。")
                        native != null -> Label("$nativeName 已排队 ${native.count} 条，本条将加入 Courier 待发送队列。")
                        else -> Label("加入后排在第 ${jobs.size + 1} 位。")
                    }
                }
            },
            confirmButton = {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton({
                        if (app.drafts[draftId] == request.draft) change("add", source = request.draft)
                    }, enabled = queueReady && !busy) { Text(if (request.offerSteer) "排队" else "确认加入") }
                    if (request.offerSteer) Button({
                        if (!busy && app.drafts[draftId] == request.draft) {
                            closeRequest()
                            steer?.invoke()
                        }
                    }, enabled = steerReady && !busy) { Text("立即追加") }
                }
            },
            dismissButton = { TextButton(closeRequest, enabled = !busy) { Text("返回") } })
    }
    if (!open && !checking && count == 0 && extra.text.isBlank() && (!canAdd || turn?.question.isNullOrBlank() && turn?.questionHidden != true)) return
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        if (fromTasks || turn == null) Column(Modifier.weight(1f)) {
            Label(pc.endpoint.name + " · " + title, pine)
            (native?.items?.firstOrNull()?.takeIf { it.isNotBlank() } ?: jobs.firstOrNull()?.text)?.let {
                Text(it, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        TextButton({ open = true }, enabled = pc.online) {
            if (checking) {
                CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
                Spacer(Modifier.width(6.dp))
            }
            Text(when {
                checking && count == 0 -> "队列核对中"
                checking -> "队列 · $count · 核对中"
                native != null && jobs.isEmpty() -> "$nativeName 队列 · $count"
                else -> "队列 · $count"
            })
        }
        if (!fromTasks && !checking && native != null && jobs.isNotEmpty())
            Label("$nativeName ${native.count} · Courier ${jobs.size}", pine)
        if (!fromTasks && turn != null) Spacer(Modifier.weight(1f))
        if (!checking && native == null && idle && jobs.isNotEmpty()) Text(lane?.reason.orEmpty().ifBlank { "核对后可继续" }, Modifier.weight(2f), color = muted, maxLines = 2)
    }
    if (!open) return
    val steerTurn = pc.queueSteerTurn(lane)
    // Confirmation belongs to this opening of this exact queue. Reopening or
    // receiving a new version must never restore a previous selection.
    var confirm by remember(pin, target, session, lane?.version) { mutableStateOf<QueueConfirmation?>(null) }
    fun ask(action: QueueAction, job: PendingJob) {
        if (busy || editing != null || lane == null || job !in jobs) return
        confirm = if (action == QueueAction.Steer) {
            val current = steerTurn ?: return
            QueueConfirmation(action, job, lane.version, current.revision, current.turnId)
        } else QueueConfirmation(action, job, lane.version, revisionNow)
    }
    fun close() {
        if (busy) return
        editing = null; value = ""; confirm = null; open = false
    }
    // Compose 1.7 measures usePlatformDefaultWidth=false against the full display,
    // even when the system gives the window less space. Keep platform measurement.
    Dialog(onDismissRequest = { close() }, properties = DialogProperties(decorFitsSystemWindows = false)) {
        val window = (LocalView.current.parent as DialogWindowProvider).window
        DisposableEffect(window) {
            window.setLayout(MATCH_PARENT, MATCH_PARENT)
            onDispose { }
        }
        Surface(color = fog, modifier = Modifier.fillMaxSize()) {
            Column(Modifier.fillMaxSize().safeDrawingPadding().padding(start = 16.dp, top = 16.dp, end = 16.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(if (checking && count == 0) "队列核对中" else "队列 · $count", Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                    if (jobs.isNotEmpty() && "queueActions" in pc.features) {
                        QueueMenu("队列操作", !busy && editing == null, lane?.version,
                            if (held.isEmpty()) listOf(QueueAction.Skip, QueueAction.Clear) else listOf(QueueAction.Clear)) { ask(it, jobs.first()) }
                    }
                    TextButton({ close() }, enabled = !busy) { Text("返回") }
                }
                Label(pc.endpoint.name + " · " + title, pine)
                val snapshot = if (native != null) agentQueuePreview(app, pc, turn, native) else null
                if (checking) Label("正在核对 Codex 队列，已暂停自动发送。", pine)
                else if (jobs.isNotEmpty()) Label(lane?.reason.orEmpty().ifBlank { "电脑按顺序执行。前一项失败、停止或会话变化后暂停。" })
                if (turn == null && lane != null && held.isEmpty() && lane.target.startsWith("cursor:uia-") &&
                    "moveQueue" in pc.features && pc.online && pc.windows.none { it.target == lane.target }) {
                    MoveQueue(app, pc, lane, !busy && editing == null)
                } else if (turn == null && jobs.isNotEmpty() && steerTurn == null && held.isEmpty()) Label("可在原会话核对后继续执行。")
                if (turn != null && jobs.isNotEmpty() && pc.offersSteer(turn) && "queueSteer" !in pc.features)
                    Label("更新电脑端 Courier 后，可将排队消息立即追加到当前任务。")
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                if (editing != null) {
                    val item = editing.orEmpty()
                    OutlinedTextField(value, { if (it.length <= 16000) value = it },
                        Modifier.fillMaxWidth().padding(top = 12.dp), minLines = 3, maxLines = 7,
                        enabled = !busy, label = { Text(if (item.isEmpty()) "新任务" else "修改任务") })
                    Row {
                        TextButton({ editing = null }, enabled = !busy) { Text("取消") }
                        Button({ change(if (item.isEmpty()) "add" else "edit", item) },
                            enabled = !busy && !extra.locked && value.isNotBlank() && (item.isEmpty() || jobs.any { it.id == item })) {
                            Text(if (item.isEmpty()) "确认加入" else "保存修改")
                        }
                    }
                } else {
                    Row(Modifier.horizontalScroll(rememberScrollState())) {
                        if (extra.queuePending) TextButton({
                            app.send(pin, obj("type" to "receipt", "id" to extra.queueTicket))
                        }, enabled = !busy && pc.online) { Text("核对排队结果") }
                        else if (canAdd) TextButton({ value = extra.text; editing = "" },
                            enabled = !busy && !extra.locked && jobs.size < 20) {
                            Text(if (extra.text.isNotBlank()) "恢复草稿" else "新增任务")
                        }
                        if (!checking && native == null && canAdd && jobs.isNotEmpty() && idle) TextButton({ ask(QueueAction.Resume, jobs.first()) }, enabled = !busy) { Text("继续执行") }
                    }
                }
                LazyColumn(Modifier.weight(1f).fillMaxWidth(), contentPadding = PaddingValues(bottom = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (!checking && count == 0) item { Label("此会话没有待发送任务") }
                    if (snapshot != null) {
                        item { Label(if (checking) "上次读取 · ${snapshot.count}（只读）" else "$nativeName 已排队 · ${snapshot.count}（只读）", pine) }
                        itemsIndexed(snapshot.items) { index, text ->
                            QueueMessage(index, text, Modifier.fillMaxWidth().background(Color.White, rounded).padding(14.dp))
                        }
                        if (snapshot.items.size < snapshot.count) item {
                            Label(if (snapshot.items.isEmpty()) "$nativeName 当前仅显示排队数量"
                                else "另有 ${snapshot.count - snapshot.items.size} 条未显示")
                        }
                    }
                    if (jobs.isNotEmpty()) item { Label("Courier 待发送 · ${jobs.size}", pine) }
                    itemsIndexed(jobs, key = { _, job -> job.id }) { index, job ->
                        Column(Modifier.fillMaxWidth().background(Color.White, rounded).padding(14.dp)) {
                            val enabled = !busy && editing == null && held.isEmpty()
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                QueueMessage(index, job.text, Modifier.weight(1f))
                                if (steerTurn != null) TextButton({ ask(QueueAction.Steer, job) }, enabled = enabled) {
                                    Text("立即追加")
                                }
                            }
                            Row(Modifier.horizontalScroll(rememberScrollState())) {
                                TextButton({ change("up", job.id) }, enabled = enabled && index > 0) { Text("上移") }
                                TextButton({ change("down", job.id) }, enabled = enabled && index < jobs.lastIndex) { Text("下移") }
                                TextButton({ editing = job.id; value = job.text }, enabled = enabled) { Text("修改") }
                                if (held == job.id && "queueRestore" in pc.features)
                                    TextButton({ ask(QueueAction.Restore, job) }, enabled = !busy && editing == null) { Text("恢复排队") }
                                QueueMenu("第 ${index + 1} 项操作", enabled || (held == job.id && !busy && editing == null), lane?.version,
                                    listOf(QueueAction.Remove)) { ask(it, job) }
                            }
                        }
                    }
                }
            }
        }
    }
    val selected = confirm ?: return
    AlertDialog(onDismissRequest = { confirm = null },
        title = { Text(when (selected.action) {
            QueueAction.Steer -> "追加到当前任务？"
            QueueAction.Clear -> "清空 Courier 的 ${jobs.size} 条待发送任务？"
            QueueAction.Skip -> "跳过首项并保留其余任务？"
            QueueAction.Resume -> "在当前会话继续执行队列？"
            QueueAction.Restore -> "确定 Codex 未收到这条追加？恢复后会按原顺序发送。"
            QueueAction.Remove -> "移除待发送任务？"
        }) },
        text = {
            if (selected.action == QueueAction.Steer) Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Label(pc.endpoint.name + " · " + title, pine)
                Text(selected.job.text, Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()))
                Label("追加成功后，这条消息会从队列移除，其他消息顺序不变。")
            } else Text(title + "\n" + selected.job.text.take(220))
        },
        confirmButton = { TextButton({
            if (selected.action == QueueAction.Steer) change(selected.action.op, promote = selected)
            else if (!selected.matches(lane, revisionNow)) app.note("队列或会话已变化，请重新核对。")
            else change(selected.action.op, selected.itemId)
            confirm = null
        }, enabled = !busy) { Text(selected.action.label) } },
        dismissButton = { TextButton({ confirm = null }) { Text("取消") } })
}

@Composable
internal fun TrackingAction(app: CourierApp, pc: Pc, task: Task) {
    if (!pc.online || "tracking" !in pc.features) return
    val option = task.trackingOption() ?: return
    val scope = rememberCoroutineScope()
    var confirm by remember(task.id, option) { mutableStateOf(false) }
    val label = option.label
    TextButton({ confirm = true }) { Text(label) }
    if (confirm) AlertDialog(onDismissRequest = { confirm = false }, title = { Text(label + "？") },
        text = { Text(when (option) {
            TrackingOption.CancelWait -> "取消后，电脑解锁时不会再重试。已发出的消息无法撤回。"
            TrackingOption.Resume -> "只查找原会话的这一轮记录，不会重新发送任务。"
        }) },
        confirmButton = { TextButton({
            confirm = false
            scope.launch {
                try {
                    app.request(pc.endpoint.pin, obj("type" to "tracking", "task" to task.id,
                        "action" to option.action, "id" to UUID.randomUUID().toString()))
                } catch (e: Exception) {
                    currentCoroutineContext().ensureActive()
                    app.note(e.message ?: "请核对任务状态。")
                }
            }
        }) { Text(label) } },
        dismissButton = { TextButton({ confirm = false }) { Text(if (task.waitingForDesktop) "继续等待" else "取消") } })
}
