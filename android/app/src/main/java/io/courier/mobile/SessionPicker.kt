package io.courier.mobile

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import kotlinx.coroutines.flow.first
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// Existing per-session bookmark bits in the phone's preferences.
internal const val FAVORITE = 1
internal const val PINNED = 2

internal enum class SessionFilter(val label: String, val mask: Int) {
    All("全部", 0), Pinned("置顶", PINNED), Favorites("收藏", FAVORITE);

    fun accepts(marks: Int) = marks and mask == mask
}

internal data class MarkedSession(val row: Session, val marks: Int)

internal fun List<MarkedSession>.matchingSessions(query: String): List<MarkedSession> {
    val text = query.trim()
    if (text.isEmpty()) return this
    return filter { (row) ->
        row.title.contains(text, true) || row.project.contains(text, true) || row.projectLabel.contains(text, true)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SessionPicker(app: CourierApp, pc: Pc, target: String, switchable: Boolean,
                           switching: Boolean, problem: String, dismiss: () -> Unit, choose: (String) -> Unit) {
    val pin = pc.endpoint.pin
    val live = pc.live(target)
    val legacyTab = pc.legacyTab(target)
    LaunchedEffect(pin, target, pc.lastOnline, live, legacyTab) {
        if (!live) return@LaunchedEffect
        if (legacyTab != null && target in pc.sessionRequests) {
            snapshotFlow { app.pcs[pin]?.sessionRequests?.get(target) }.first { it == null }
            if (app.pcs[pin]?.legacyTab(target) != legacyTab) return@LaunchedEffect
        }
        app.loadSessions(pin, target, refresh = legacyTab != null)
    }
    val sessions = pc.sessions[target]
    val loading = target in pc.sessionRequests
    val failed = target in pc.sessionErrors
    var query by rememberSaveable(pin, target) { mutableStateOf("") }
    var filter by rememberSaveable(pin, target) { mutableStateOf(SessionFilter.All) }
    var revision by remember(pin, target) { mutableIntStateOf(0) }
    val selected = pc.pickerSelection(target)
    val rows = remember(pin, target, sessions, revision, selected) {
        sessions.orEmpty().map { row ->
            val current = row.key == selected
            MarkedSession(if (current == row.selected) row else row.copy(selected = current), app.marks(pin, target, row.key))
        }
            .sortedByDescending { it.marks }
    }
    val matches = remember(rows, query) { rows.matchingSessions(query) }
    val visible = remember(matches, filter) { matches.filter { filter.accepts(it.marks) } }
    val list = rememberLazyListState()
    LaunchedEffect(query, filter) { list.scrollToItem(0) }

    // A cached list can put the old tab first. LazyColumn normally keeps
    // that key visible when the fresh list inserts the current tab above it.
    // Preserve the top edge, but never move a reader already scrolling.
    val topBeforeRefresh = remember(list) {
        derivedStateOf { !list.canScrollBackward && !list.isScrollInProgress }
    }.value
    LaunchedEffect(visible.firstOrNull()?.row?.key) {
        if (topBeforeRefresh && !list.isScrollInProgress) list.requestScrollToItem(0)
    }

    val locked by rememberUpdatedState(switching)
    ModalBottomSheet(onDismissRequest = dismiss, sheetState = rememberModalBottomSheetState(
        skipPartiallyExpanded = true, confirmValueChange = { !locked || it != SheetValue.Hidden }),
        containerColor = Color.White, contentColor = ink, dragHandle = null) {
        Column(Modifier.fillMaxWidth().fillMaxHeight(.91f)) {
            Row(Modifier.fillMaxWidth().padding(start = 20.dp, end = 8.dp, top = 8.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Text("切换会话", Modifier.weight(1f), fontWeight = FontWeight.Bold, fontSize = 21.sp)
                if (!switchable && !switching) Label("仅查看")
                IconButton({ app.loadSessions(pin, target, refresh = true) }, enabled = live && !loading && !switching) {
                    Icon(Icons.Filled.Refresh, "刷新会话")
                }
                IconButton(dismiss, enabled = !switching) { Icon(Icons.Filled.Close, "关闭", tint = muted) }
            }
            if (switching) LinearProgressIndicator(Modifier.fillMaxWidth())
            else if (problem.isNotEmpty()) Label(problem, rust, modifier = Modifier.padding(horizontal = 16.dp))
            TextField(query, { query = it }, Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 6.dp),
                singleLine = true, shape = RoundedCornerShape(14.dp),
                placeholder = { Text("搜索标题或项目", color = muted, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                leadingIcon = { Icon(Icons.Filled.Search, null, tint = muted) },
                trailingIcon = if (query.isEmpty()) null else {
                    { IconButton({ query = "" }) { Icon(Icons.Filled.Close, "清空搜索", tint = muted) } }
                },
                colors = TextFieldDefaults.colors(focusedContainerColor = fog, unfocusedContainerColor = fog,
                    focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent))
            PrimaryTabRow(selectedTabIndex = filter.ordinal, containerColor = Color.White,
                divider = { HorizontalDivider(color = fog) }) {
                SessionFilter.entries.forEach { tab ->
                    val count = remember(matches, tab) { matches.count { tab.accepts(it.marks) } }
                    Tab(selected = filter == tab, onClick = { filter = tab }, selectedContentColor = pine,
                        unselectedContentColor = muted) {
                        Row(Modifier.heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(tab.label, fontSize = 15.sp, fontWeight = if (filter == tab) FontWeight.Bold else FontWeight.Normal)
                            if (sessions != null) Text(count.toString(), fontSize = 13.sp)
                        }
                    }
                }
            }
            LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = list,
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp)) {
                if (visible.isEmpty() && !loading && !failed) item {
                    Label(when {
                        sessions == null -> "正在读取…"
                        query.isNotBlank() -> "没有匹配的会话"
                        filter == SessionFilter.Pinned -> "暂无置顶会话"
                        filter == SessionFilter.Favorites -> "暂无收藏会话"
                        target == "codex:local" -> "暂无会话"
                        else -> "请在电脑上展开会话列表。"
                    }, modifier = Modifier.padding(horizontal = 12.dp, vertical = 24.dp))
                }
                items(visible, key = { it.row.key }) { item ->
                    SessionRow(item, !switching && switchable && live && (target !in pc.staleSessions || "sessionLookup" in pc.features), Modifier.animateItem(), choose) { flag ->
                        app.mark(pin, target, item.row.key, item.marks xor flag)
                        revision++
                    }
                }
                if (loading || failed || !live) item {
                    Label(when {
                        !live -> "等待重新连接"
                        failed -> "会话读取未完成，点右上角刷新"
                        sessions.isNullOrEmpty() -> "正在读取…"
                        target in pc.staleSessions -> "正在核对会话…"
                        else -> "正在加载剩余会话…"
                    },
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp))
                }
            }
        }
    }
}

@Composable
private fun SessionRow(item: MarkedSession, switchable: Boolean, modifier: Modifier, choose: (String) -> Unit,
                       toggle: (Int) -> Unit) {
    val (row, marks) = item
    val pinned = SessionFilter.Pinned.accepts(marks)
    val favorite = SessionFilter.Favorites.accepts(marks)
    val project = row.projectLabel.ifBlank { row.project }
    val inactive = Color(0xFF788D89)
    Column(modifier) {
        Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp))
            .background(if (row.selected) Color(0xFFE5F6F0) else Color.Transparent),
            verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f).heightIn(min = 68.dp)
                .clickable(enabled = switchable && !row.selected, onClickLabel = "切换会话") { choose(row.key) }
                .padding(start = 12.dp, top = 11.dp, bottom = 11.dp, end = 4.dp),
                verticalArrangement = Arrangement.spacedBy(3.dp, Alignment.CenterVertically)) {
                Text(row.title.ifBlank { "未命名会话" }, color = if (row.selected) pine else ink, maxLines = 2,
                    overflow = TextOverflow.Ellipsis, fontWeight = if (row.selected) FontWeight.Bold else FontWeight.Medium,
                    fontSize = 16.sp, lineHeight = 22.sp)
                if (row.selected || project.isNotBlank()) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        if (row.selected) {
                            Icon(Icons.Filled.Check, null, Modifier.size(14.dp), tint = pine)
                            Label(if (project.isBlank()) "当前" else "当前 ·", pine)
                        }
                        if (project.isNotBlank()) Text(project, fontSize = 13.sp, lineHeight = 18.sp,
                            color = muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
            IconToggleButton(pinned, { toggle(PINNED) }) {
                Icon(if (pinned) filledPin else outlinePin, if (pinned) "取消置顶" else "置顶",
                    Modifier.size(21.dp).rotate(38f), tint = if (pinned) pine else inactive)
            }
            IconToggleButton(favorite, { toggle(FAVORITE) }) {
                Icon(if (favorite) filledStar else outlineStar, if (favorite) "取消收藏" else "收藏",
                    Modifier.size(21.dp), tint = if (favorite) Color(0xFFDB8B0C) else inactive)
            }
        }
        if (!row.selected) HorizontalDivider(Modifier.padding(horizontal = 12.dp), color = fog)
    }
}

private const val PIN_PATH = "M7 3H17L16 5V10L19 13V15H5V13L8 10V5Z M12 15V22"
private const val STAR_PATH = "M12 2.5L14.98 8.63L21.7 9.5L16.8 14.24L18 21L12 17.7L6 21L7.2 14.24L2.3 9.5L9.02 8.63Z"

private val outlinePin = markIcon("Pin", PIN_PATH, false)
private val filledPin = markIcon("Pin", PIN_PATH, true)
private val outlineStar = markIcon("Star", STAR_PATH, false)
private val filledStar = markIcon("Star", STAR_PATH, true)

private fun markIcon(name: String, path: String, filled: Boolean): ImageVector =
    ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f).addPath(
        pathData = PathParser().parsePathString(path).toNodes(),
        fill = if (filled) SolidColor(Color.Black) else null,
        stroke = SolidColor(Color.Black), strokeLineWidth = 1.85f,
        strokeLineJoin = StrokeJoin.Round, strokeLineCap = StrokeCap.Round
    ).build()
