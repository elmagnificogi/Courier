package io.courier.mobile

import android.content.Context
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import java.util.UUID
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.text.DateFormat
import java.util.Date

private val CourierApp.bookmarks get() = getSharedPreferences("sessions", Context.MODE_PRIVATE)
internal fun readClearedIssues(value: String?): Set<String> =
    value?.split(',')?.filter { it.isFingerprint() }?.toSet().orEmpty()

internal fun CourierApp.clearedIssues(pin: String): Set<String> =
    readClearedIssues(bookmarks.getString("$pin.issues", null))

internal fun CourierApp.clearIssue(dest: Destination, key: String) {
    val pc = pcs[dest.pin] ?: return
    val next = pc.clearIssue(key)
    if (next === pc) return
    pcs[dest.pin] = next
    bookmarks.edit().putString("${dest.pin}.issues", next.clearedIssues.joinToString(",")).apply()
    val notice = unread[dest.tag]
    if (notice != null && notice.status in issueStates && notice.dest.task == dest.task) markRead(dest.tag)
}

fun CourierApp.lastOpened() = runCatching {
    val saved = JSONObject(bookmarks.getString("last", null) ?: return@runCatching null)
    Destination(saved.getString("pin"), saved.getString("target"), saved.getString("session"))
}.getOrNull()

fun CourierApp.rememberSession(d: Destination) {
    if (d.session.isBlank()) return
    val last = lastOpened()
    if (last?.tag == d.tag) return
    val key = d.pin + ".recent"
    val recent = (listOf(d.tag) + bookmarks.getString(key, "").orEmpty().lines().filter { it.isNotBlank() }).take(32)
    bookmarks.edit().putString("last",
        obj("pin" to d.pin, "target" to d.target, "session" to d.session).toString())
        .putString(key, recent.joinToString("\n")).apply()
    cache.schedule(d.pin)
}

// Only immutable PC state and local preferences are read by the cache worker.
internal fun CourierApp.cacheRank(pc: Pc): SessionRank {
    val pin = pc.endpoint.pin
    val last = lastOpened()?.tag
    val recent = bookmarks.getString("$pin.recent", "").orEmpty().lines()
    val active = mutableSetOf<Pair<String, String>>()
    for (task in pc.tasks) if (task.unfinished) active.add(task.target to task.session)
    for (turn in pc.turns.values) if (turn.busy || turn.approval != null || turn.question.isNotBlank())
        active.add(turn.target to turn.historySession)
    for (lane in pc.lanes) if (lane.items.isNotEmpty()) active.add(lane.target to lane.session)
    val flags = mutableMapOf<String, Int>()
    for ((key, value) in bookmarks.all) if (key.startsWith("$pin.") && value is Int) flags[key] = value
    return CachePriority(pin, last, recent, flags, active)
}

// Value equality allows a truncated list to be reused across stream updates,
// but a change in any of the ranking inputs immediately reselects its rows.
internal data class CachePriority(
    val pin: String, val last: String?, val recent: List<String>, val flags: Map<String, Int>,
    val active: Set<Pair<String, String>>
) : SessionRank {
    override fun invoke(target: String, key: String): Int {
        val session = key.removePrefix("history:")
        val tag = Destination(pin, target, session).tag
        val marks = if (flags.isEmpty()) 0 else flags.getOrDefault(draftKey(pin, target, session), 0) or
            flags.getOrDefault(draftKey(pin, target, "history:$session"), 0)
        return historyPriority(last == tag, false, marks, recent, tag) +
            if (target to session in active || target to key in active) 2048 else 0
    }
}

internal fun CourierApp.priorityHistory(pc: Pc): List<Turn> {
    val pin = pc.endpoint.pin
    val last = lastOpened()?.tag
    val recent = bookmarks.getString(pin + ".recent", "").orEmpty().lines()
    return pc.windows.mapNotNull { pc.turns[it.target] }
        .filter { pc.live(it.target) && it.session.isNotBlank() && it.historyOrigin.isEmpty() && !it.minimized }
        .sortedByDescending { turn ->
            val tag = Destination(pin, turn.target, turn.draftScope).tag
            val flags = marks(pin, turn.target, turn.session)
            historyPriority(last == tag, unread.containsKey(tag), flags, recent, tag)
        }.take(2)
}

internal fun historyPriority(last: Boolean, unread: Boolean, flags: Int, recent: List<String>, tag: String): Int =
    (if (last) 512 else 0) + (if (unread) 256 else 0) + (flags and (PINNED or FAVORITE)) * 64 +
        recent.count { it == tag } + recent.indexOf(tag).let { if (it < 0) 0 else 32 - it }

fun CourierApp.forgetSessions(pin: String) {
    val edit = bookmarks.edit()
    if (lastOpened()?.pin == pin) edit.remove("last")
    bookmarks.all.keys.filter { it.startsWith(pin + ".") }.forEach { edit.remove(it) }
    edit.apply()
}

fun CourierApp.marks(pin: String, target: String, key: String) = bookmarks.getInt(draftKey(pin, target, key), 0)
fun CourierApp.mark(pin: String, target: String, key: String, value: Int) {
    val id = draftKey(pin, target, key)
    bookmarks.edit().apply { if (value == 0) remove(id) else putInt(id, value) }.apply()
    cache.schedule(pin)
}

fun messageTime(at: Long) = if (at > 0)
    DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(at)) else ""

private fun elapsed(from: Long, now: Long): String {
    val minutes = (now - from) / 60000
    return when {
        from <= 0 -> ""
        minutes < 1 -> "不到 1 分钟"
        minutes < 60 -> "$minutes 分钟"
        else -> (minutes / 60).toString() + " 小时 " + minutes % 60 + " 分钟"
    }
}

data class DeskRow(val dest: Destination, val title: String, val preview: String, val status: String,
    val rank: Int, val at: Long, val since: Long = 0, val problem: Boolean = false, val issueKey: String? = null)

// Connection changes are not conversation activity. Keep cached rows below
// online results, including search matches, and device notices at the end.
private const val CACHED_RANK = 7
private const val DEVICE_RANK = 8
internal val deskOrder = compareBy<DeskRow> { it.rank }.thenByDescending { it.at }

fun dashboard(pc: Pc): List<DeskRow> {
    val pin = pc.endpoint.pin
    val latest = pc.tasks.distinctBy { it.target to it.session }
    val rows = mutableListOf<DeskRow>()
    if (!pc.online || pc.windows.isEmpty()) rows.add(DeskRow(Destination(pin, "", ""), pc.endpoint.name,
        if (pc.online) "暂无窗口" else pc.status, if (pc.online) "在线" else "离线", DEVICE_RANK, 0,
        if (pc.online) 0 else pc.offlineSince, problem = !pc.online))
    for (w in pc.windows) {
        val v = pc.turns[w.target] ?: continue
        val activity = pc.activity(v)
        val t = activity.task
        val live = pc.live(w.target)
        val pending = activity.pending
        val busy = activity.busy
        val status = activity.label
        rows.add(DeskRow(Destination(pin, w.target, v.draftScope, t?.id.orEmpty()), v.title.ifBlank { w.title },
            v.question.ifBlank { if (activity.state == "handled") v.prompt else t?.prompt ?: v.prompt.ifBlank { w.title } }, status,
            when { !live -> CACHED_RANK; pending -> 0; busy -> 1; else -> 3 }, t?.at ?: maxOf(v.startedAt, v.finishedAt),
            when {
                !busy || pending -> 0
                t?.waitingForDesktop == true -> t.startedAt
                else -> v.startedAt.takeIf { it > 0 } ?: t?.takeIf { it.inFlight }?.startedAt ?: pc.busySince[w.target] ?: 0
            },
            problem = activity.problem, issueKey = activity.issueKey))
    }
    // A ready socket can still be replaying old tasks, including resolved questions.
    val tasksSynced = pc.online && !pc.replaying
    for (t in latest) {
        if (pc.turns[t.target]?.draftScope == t.session) continue
        // Filter after grouping, otherwise an earlier failure in this chat reappears.
        val issueKey = t.issueKey()
        if (issueKey != null && issueKey in pc.clearedIssues) continue
        val active = tasksSynced && (t.inFlight || t.status == "question")
        rows.add(DeskRow(Destination(pin, t.target, t.session, t.id), t.title, t.prompt,
            when { !pc.online -> "离线记录"; pc.replaying -> "同步中"; else -> t.statusLabel },
            when { !tasksSynced -> CACHED_RANK; !active -> 4; t.inFlight -> 1; else -> 0 },
            t.at, if (active && t.inFlight) t.startedAt else 0,
            problem = tasksSynced && issueKey != null, issueKey = if (tasksSynced) issueKey else null))
    }
    if (rows.isEmpty()) rows.add(DeskRow(Destination(pin, "", ""), pc.endpoint.name, "正在读取窗口…", "在线", DEVICE_RANK, 0))
    return rows
}

enum class DeskFilter(val label: String) {
    All("全部"), Questions("待处理"), Running("进行中"), Problems("异常");
    fun accepts(row: DeskRow) = when (this) {
        All -> true
        Questions -> row.rank == 0
        Running -> row.rank == 1
        Problems -> row.problem
    }
}

fun Task.matchesSearch(computer: String, query: String) = query.isEmpty() ||
    computer.contains(query, true) || title.contains(query, true) || prompt.contains(query, true) || text.contains(query, true)

fun Pc.historyTargets() = windows.map { it.target }.filter {
    live(it) && (it == "codex:local" || it.startsWith("cursor:uia-"))
}.distinct()

// Agents exposes addressable project/chat keys. Ordinary Cursor's open
// tab keys can differ from transcript IDs, so only index its history.
fun Pc.searchDesk(query: String): List<DeskRow> {
    val rows = dashboard(this)
    if (query.isEmpty()) return rows
    val hostMatch = endpoint.name.contains(query, true)
    val indexed = historyTargets().flatMap { target ->
        val agents = windows.any { it.target == target && it.agentWindow }
        sessions[target].orEmpty().mapNotNull { row ->
            if (row.key == "live" || row.key.startsWith("project:")) return@mapNotNull null
            if (target != "codex:local" && !agents && !row.key.startsWith("history:")) return@mapNotNull null
            val session = row.key.removePrefix("history:")
            if (session.isBlank()) return@mapNotNull null
            val project = row.projectLabel.ifEmpty { row.project }
            if (!hostMatch && !row.title.contains(query, true) && !project.contains(query, true)) return@mapNotNull null
            DeskRow(Destination(endpoint.pin, target, session), row.title, project,
                if (target == "codex:local") "本机会话" else if (agents) "Cursor Agents" else "只读历史", 6, 0)
        }
    }
    val ids = indexed.mapTo(mutableSetOf()) { it.dest.target to it.dest.session }
    return (rows.filter { hostMatch || it.title.contains(query, true) || it.preview.contains(query, true) ||
        (it.dest.target to it.dest.session) in ids } + indexed).distinctBy { it.dest.target to it.dest.session }
}

fun LazyListScope.workbench(app: CourierApp, pcs: List<Pc>, now: Long, query: String, filter: DeskFilter,
    select: (DeskFilter) -> Unit, devices: (String) -> Unit) {
    val last = app.lastOpened()
    val all = pcs.flatMap { it.searchDesk(query) }
    val rows = all.filter(filter::accepts).sortedWith(deskOrder)
    item(key = "filters") {
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(7.dp)) {
            DeskFilter.entries.forEach { scope ->
                val count = all.count(scope::accepts)
                FilterChip(filter == scope, { select(scope) }, { Text(scope.label + " " + count) })
            }
        }
    }
    if (rows.isEmpty()) item {
        Label(if (query.isNotEmpty()) "未找到匹配项" else "暂无任务")
    }
    if (last != null && last.pin in app.pcs && query.isEmpty() && filter == DeskFilter.All) item {
        val title = rows.find { it.dest.tag == last.tag }?.title
        val name = listOfNotNull(app.pcs[last.pin]?.endpoint?.name, title).joinToString(" · ")
        FilledTonalButton({ app.destination = last }, Modifier.fillMaxWidth()) {
            Text("继续上次会话  ·  $name", maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
    items(rows, key = { it.dest.tag }) { row ->
        val pc = app.pcs[row.dest.pin] ?: return@items
        Column(Modifier.fillMaxWidth().background(Color.White, rounded).clickable {
            if (row.dest.target.isEmpty()) devices(row.dest.pin)
            else app.destination = if (row.problem || row.rank == 0 || query.isNotBlank()) row.dest
                else row.dest.copy(task = "")
        }.padding(16.dp), verticalArrangement = Arrangement.spacedBy(7.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                val ide = row.dest.target.substringBefore(':').replaceFirstChar { it.uppercase() }
                Label(listOf(pc.endpoint.name, ide, pc.via).filter(String::isNotBlank).joinToString("  /  "), pine, Modifier.weight(1f))
                val count = app.replies.count(row.dest)
                if (count > 0) Text("$count 条未读  ", color = Color(0xFFBD322A), fontSize = 13.sp)
                else if (app.unread.containsKey(row.dest.tag)) Text("●  ", color = Color(0xFFBD322A))
                Badge(row.status, row.rank == 0 || row.problem)
            }
            Text(row.title, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (row.preview.isNotBlank() && row.preview != row.title)
                Text(row.preview, color = muted, maxLines = 2, overflow = TextOverflow.Ellipsis, fontSize = 14.sp)
            if (row.since > 0) {
                Label(row.status + " · " + elapsed(row.since, now))
                if (row.dest.task.isNotEmpty() && row.at > 0 && now - row.at >= 15 * 60000L)
                    Label("已有 " + elapsed(row.at, now) + " 未收到新进度，可打开会话核对", rust)
            }
            else if (row.issueKey != null) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Label(messageTime(row.at), modifier = Modifier.weight(1f))
                    TextButton({ app.clearIssue(row.dest, row.issueKey) }) { Text("清除异常") }
                }
            } else if (row.at > 0) Label(messageTime(row.at))
        }
    }
}

// A task links to a session ID, not a title. Cursor history and Codex
// project drafts use different keys from ordinary chat tabs.
internal fun Destination.switchKey(rows: List<Session>): String? {
    if (session.isBlank()) return null // An empty switch creates a new chat.
    if (target == "codex:local" && session.startsWith("project:"))
        return session.takeIf { rows.any { it.projectKey == session } }
    if (target.startsWith("cursor:uia-")) {
        if (session == "live" || session.startsWith("history:")) return null
        val history = "history:$session"
        if (rows.any { it.key == history }) return history
    }
    return session.takeIf { rows.any { it.key == session } }
}

// Never synthesize a switch for a project, a new chat or an unverified CDP
// tab. New PCs can resolve a saved ID themselves before changing selection.
internal fun Destination.lookupKey(pc: Pc): String? {
    if (pin != pc.endpoint.pin || !pc.live(target)) return null
    val window = pc.windows.firstOrNull { it.target == target } ?: return null
    if ("sessionLookup" in pc.features && "switchAck" in pc.features && session.isNotBlank() &&
        session != "live" && !session.startsWith("history:") && !session.startsWith("project:")) {
        if (target == "codex:local" || target.startsWith("cursor:uia-") && window.agentWindow) return session
        if (target.startsWith("cursor:uia-") && session.matches(Regex("(?i)[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")))
            return "history:$session"
    }
    if (target in pc.staleSessions) return null
    return switchKey(pc.sessions[target].orEmpty())
}

internal fun Destination.switchCommand(from: Pc, current: Pc): JSONObject? {
    val turn = current.turns[target] ?: return null
    if (pin != current.endpoint.pin || pin != from.endpoint.pin || !current.live(target) ||
        !from.live(target) || from.lastOnline != current.lastOnline || matches(current) ||
        from.turns[target]?.draftScope != turn.draftScope) return null
    val key = lookupKey(current) ?: return null
    return obj("type" to "switch", "target" to target, "revision" to turn.revision, "key" to key)
}

@Composable
internal fun OpenSession(app: CourierApp, pc: Pc, d: Destination, back: () -> Unit) {
    val live = pc.live(d.target)
    var sent by rememberSaveable { mutableStateOf(false) }
    var attempt by remember { mutableIntStateOf(0) }
    var error by remember(live, pc.online, pc.lastOnline, attempt) { mutableStateOf("") }

    // Home opens Conversation only after the requested view arrives. Streaming
    // frames, a rotation or a reconnect must not repeat an issued switch.
    LaunchedEffect(live, pc.online, pc.lastOnline, attempt) {
        if (!pc.online) return@LaunchedEffect
        if (!live) {
            if (attempt > 0) app.send(d.pin, obj("type" to "refresh"))
            delay(8000)
            error = "暂时无法读取原窗口。"
            return@LaunchedEffect
        }
        try {
            val ack = "switchAck" in pc.features
            if (!sent) {
                val from = app.pcs[d.pin] ?: return@LaunchedEffect
                if (attempt > 0 || d.lookupKey(from) == null) {
                    // The shared request owns its inactivity timeout. A large
                    // index can legitimately arrive over many slower pages.
                    val loaded = if (!app.loadSessions(d.pin, d.target, refresh = attempt > 0)) false else {
                        val current = snapshotFlow { app.pcs[d.pin] }.first { it == null || d.target !in it.sessionRequests }
                        current != null && current.live(d.target) && d.target !in current.sessionErrors &&
                            d.target !in current.staleSessions && d.target in current.sessions
                    }
                    if (!loaded) {
                        error = "暂时无法读取会话列表。"
                        return@LaunchedEffect
                    }
                }
                val current = app.pcs[d.pin] ?: return@LaunchedEffect
                if (d.matches(current)) return@LaunchedEffect
                val command = d.switchCommand(from, current)
                if (command == null) {
                    error = "无法打开原会话，请重试或在电脑上查看。"
                    return@LaunchedEffect
                }
                sent = true
                if (ack) {
                    // Another refresh may be in flight when the switch succeeds.
                    // Reject immediately on error, but allow the matching view to follow its ack.
                    val matched = withTimeoutOrNull(12000) {
                        app.request(d.pin, command.put("id", UUID.randomUUID().toString()))
                        snapshotFlow { app.pcs[d.pin]?.let(d::matches) == true }.first { it }
                    }
                    if (matched == true) return@LaunchedEffect
                    error = "尚未收到原会话的内容。"
                    return@LaunchedEffect
                }
                if (!app.send(d.pin, command)) {
                    error = "无法打开原会话，请重试。"
                    return@LaunchedEffect
                }
            }
            delay(12000)
            error = "尚未收到原会话的内容。"
        } catch (failure: Exception) {
            currentCoroutineContext().ensureActive()
            error = (failure as? IllegalStateException)?.message.orEmpty().ifBlank { "连接中断，请重试。" }
        }
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(18.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        TextButton(back) { Text("‹  返回") }
        if (pc.online && error.isEmpty()) {
            LinearProgressIndicator(Modifier.fillMaxWidth())
            return@Column
        }
        Text(pc.endpoint.name, fontSize = 22.sp, fontWeight = FontWeight.Bold)
        Label(if (pc.online) error else "电脑离线")
        if (pc.online) OutlinedButton({ sent = false; attempt++ }) { Text("重试") }
        else OutlinedButton({ app.reconnect(d.pin) }) { Text("重连电脑") }
        val task = pc.tasks.find { (d.task.isEmpty() || it.id == d.task) && it.session == d.session && it.target == d.target }
        LaunchedEffect(task?.id) { if (task != null) app.markRead(d.tag) }
        if (task != null) TaskCard(task, pc.endpoint.name, showOpen = false, pc = pc, open = back)
        else if (d.task.isNotBlank()) Label("原任务未同步或已过期。")
    }
}
