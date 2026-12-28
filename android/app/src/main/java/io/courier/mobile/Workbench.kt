package io.courier.mobile

import android.content.Context
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONObject
import java.text.DateFormat
import java.util.Date

private val CourierApp.bookmarks get() = getSharedPreferences("sessions", Context.MODE_PRIVATE)
fun CourierApp.lastOpened() = runCatching {
    val saved = JSONObject(bookmarks.getString("last", null) ?: return@runCatching null)
    Destination(saved.getString("pin"), saved.getString("target"), saved.getString("session"))
}.getOrNull()

fun CourierApp.rememberSession(d: Destination) {
    if (d.session.isNotBlank()) bookmarks.edit().putString("last",
        obj("pin" to d.pin, "target" to d.target, "session" to d.session).toString()).apply()
}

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
    val rank: Int, val at: Long, val since: Long = 0, val problem: Boolean = false)

fun dashboard(pc: Pc): List<DeskRow> {
    val pin = pc.endpoint.pin
    val latest = pc.tasks.distinctBy { it.target to it.session }
    val rows = mutableListOf<DeskRow>()
    if (!pc.online || pc.windows.isEmpty()) rows.add(DeskRow(Destination(pin, "", ""), pc.endpoint.name,
        if (pc.online) "暂无窗口" else pc.status, if (pc.online) "在线" else "离线", 2, 0,
        if (pc.online) 0 else pc.offlineSince, problem = !pc.online))
    for (w in pc.windows) {
        val v = pc.turns[w.target] ?: continue
        val t = latest.find { it.target == w.target && it.session == v.draftScope &&
            (it.inFlight || it.prompt.trim() == v.prompt.trim() ||
                it.status in listOf("failed", "interrupted") && it.at >= maxOf(v.startedAt, v.finishedAt)) }
        val live = pc.live(w.target)
        val pending = live && (v.question.isNotBlank() ||
            !v.busy && !v.readOnly && (t?.status == "question" || v.text.trimEnd().lastOrNull() in listOf('?', '？')))
        val busy = live && (v.busy || t?.inFlight == true)
        val status = when {
            !live -> "只读缓存"
            pending -> "待回答"
            t?.desktopPending == true -> statusText(t.status)
            busy -> "执行中"
            v.readOnly -> "只读"
            t != null && t.status != "question" -> statusText(t.status)
            v.text.isNotBlank() -> "已回复"
            else -> "空闲"
        }
        rows.add(DeskRow(Destination(pin, w.target, v.draftScope, t?.id.orEmpty()), v.title.ifBlank { w.title },
            v.question.ifBlank { t?.prompt ?: v.prompt.ifBlank { w.title } }, status,
            when { pending -> 0; busy -> 1; live -> 3; else -> 5 }, t?.at ?: maxOf(v.startedAt, v.finishedAt),
            if (busy && !pending) v.startedAt.takeIf { it > 0 } ?: t?.takeIf { it.inFlight }?.startedAt ?: pc.busySince[w.target] ?: 0 else 0,
            problem = live && !pending && !busy && t?.status in listOf("failed", "interrupted")))
    }
    for (t in latest) {
        if (pc.turns[t.target]?.draftScope == t.session) continue
        val active = pc.online && (t.inFlight || t.status == "question")
        rows.add(DeskRow(Destination(pin, t.target, t.session, t.id), t.title, t.prompt,
            if (pc.online) statusText(t.status) else "离线记录",
            when { !active -> 4; t.inFlight -> 1; else -> 0 }, t.at, if (active && t.inFlight) t.startedAt else 0,
            problem = pc.online && t.status in listOf("failed", "interrupted")))
    }
    if (rows.isEmpty()) rows.add(DeskRow(Destination(pin, "", ""), pc.endpoint.name, "正在读取窗口…", "在线", 2, 0))
    return rows
}

enum class DeskFilter(val label: String) {
    All("全部"), Questions("待回答"), Running("进行中"), Problems("异常");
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

// Cursor's live tab keys need not be session IDs. Only index its known history
// records here. Opening an unrelated window by title would be ambiguous.
fun Pc.searchDesk(query: String): List<DeskRow> {
    val rows = dashboard(this)
    if (query.isEmpty()) return rows
    val hostMatch = endpoint.name.contains(query, true)
    val indexed = historyTargets().flatMap { target ->
        sessions[target].orEmpty().mapNotNull { row ->
            if (target != "codex:local" && !row.key.startsWith("history:")) return@mapNotNull null
            val session = row.key.removePrefix("history:")
            if (session.isBlank()) return@mapNotNull null
            val project = row.projectLabel.ifEmpty { row.project }
            if (!hostMatch && !row.title.contains(query, true) && !project.contains(query, true)) return@mapNotNull null
            DeskRow(Destination(endpoint.pin, target, session), row.title, project,
                if (target == "codex:local") "近期会话" else "只读历史", 6, 0)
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
    val rows = all.filter(filter::accepts).sortedWith(compareBy<DeskRow> { it.rank }.thenByDescending { it.at })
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
            if (row.dest.target.isEmpty()) devices(row.dest.pin) else app.destination = row.dest
        }.padding(16.dp), verticalArrangement = Arrangement.spacedBy(7.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                val ide = row.dest.target.substringBefore(':').replaceFirstChar { it.uppercase() }
                Label(listOf(pc.endpoint.name, ide, pc.via).filter(String::isNotBlank).joinToString("  /  "), pine, Modifier.weight(1f))
                Badge(row.status, row.rank == 0 || row.problem)
            }
            Text(row.title, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (row.preview.isNotBlank() && row.preview != row.title)
                Text(row.preview, color = muted, maxLines = 2, overflow = TextOverflow.Ellipsis, fontSize = 14.sp)
            if (row.since > 0) Label(row.status + " · " + elapsed(row.since, now))
            else if (row.at > 0) Label(messageTime(row.at))
        }
    }
}

@Composable
fun TaskLanding(app: CourierApp, pc: Pc, d: Destination, back: () -> Unit) {
    val turn = pc.turns[d.target]
    val live = pc.live(d.target)
    val task = pc.tasks.find { it.id == d.task && it.session == d.session && it.target == d.target }
        ?: pc.tasks.find { it.session == d.session && it.target == d.target }
    LaunchedEffect(live, d) {
        if (live) app.send(d.pin, obj("type" to "sessions", "target" to d.target))
    }
    val draft = d.target == "codex:local" && d.session.startsWith("project:")
    val row = pc.sessions[d.target]?.find {
        if (draft) it.projectKey == d.session else it.key == d.session || it.key == "history:" + d.session
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(18.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        TextButton(back) { Text("‹  返回") }
        Text(pc.endpoint.name, fontSize = 22.sp, fontWeight = FontWeight.Bold)
        when {
            !live -> Label("窗口离线")
            row != null && draft -> Label("对话未创建")
            row != null && row.key.startsWith("history:") -> Label("只读历史")
            row != null && d.target != "codex:local" -> Label("电脑已切换会话")
            row == null && pc.sessions[d.target] == null -> Label("正在读取…")
            row == null -> Label("找不到原会话，请在电脑上打开后再试。")
        }
        if (row != null && turn != null && live) Button({
            app.send(d.pin, obj("type" to "switch", "target" to d.target, "revision" to turn.revision,
                "key" to if (draft) row.projectKey else row.key))
        }) { Text(if (draft) "返回项目 · " + row.projectLabel else "打开会话 · " + row.title) }
        if (task != null) TaskCard(task, pc.endpoint.name, showOpen = false, open = back)
        if (!pc.online) OutlinedButton({ app.reconnect(d.pin) }) { Text("重连电脑") }
    }
}
