package io.courier.mobile

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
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
import androidx.compose.ui.window.Dialog

data class RecentProject(val key: String, val label: String, val count: Int, val current: Boolean)

fun recentProjects(rows: List<Session>, turn: Turn, query: String): List<RecentProject> {
    val selected = turn.projectKey.ifEmpty { rows.firstOrNull { it.key == turn.session }?.projectKey.orEmpty() }
    return rows.filter { it.projectKey.isNotBlank() && it.projectLabel.isNotBlank() }
        .groupBy { it.projectKey }
        .map { (key, group) -> RecentProject(key, group.first().projectLabel, group.size, key == selected) }
        .filter { it.label.contains(query.trim(), ignoreCase = true) }
        .sortedByDescending { it.current }
}

@Composable
fun ProjectPicker(pc: Pc, turn: Turn, enabled: Boolean, switching: Boolean, problem: String, dismiss: () -> Unit, choose: (String) -> Unit) {
    val rows = pc.sessions[turn.target]
    var query by remember { mutableStateOf("") }
    val projects = remember(rows, turn.session, turn.projectKey, query) { recentProjects(rows.orEmpty(), turn, query) }
    Dialog(onDismissRequest = dismiss) {
        Column(Modifier.fillMaxWidth().fillMaxHeight(.8f).background(Color.White, rounded).padding(18.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("新建 Codex 对话", fontSize = 21.sp, fontWeight = FontWeight.Bold)
            Label(pc.endpoint.name)
            if (switching) LinearProgressIndicator(Modifier.fillMaxWidth())
            else if (problem.isNotEmpty()) Label(problem, rust)
            OutlinedTextField(query, { query = it }, Modifier.fillMaxWidth(), singleLine = true,
                placeholder = { Text("搜索近期项目") })
            LazyColumn(Modifier.weight(1f)) {
                if (query.isBlank()) item {
                    TextButton({ choose("") }, enabled = enabled && !switching) { Text("使用 Courier 工作目录") }
                    HorizontalDivider(color = fog)
                }
                if (projects.isEmpty()) item {
                    Label(when {
                        rows == null -> "正在读取这台电脑的近期项目…"
                        query.isBlank() -> "暂无可用的本机项目。"
                        else -> "没有匹配的项目。"
                    }, modifier = Modifier.padding(vertical = 14.dp))
                }
                items(projects, key = { it.key }) { project ->
                    Column(Modifier.fillMaxWidth().clickable(enabled = enabled && !switching) { choose(project.key) }
                        .padding(vertical = 14.dp)) {
                        Text(project.label, maxLines = 2, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.Medium)
                        Label((if (project.current) "当前项目 · " else "") + project.count + " 条近期对话",
                            if (project.current) pine else muted)
                    }
                    HorizontalDivider(color = fog)
                }
            }
            TextButton(dismiss, Modifier.align(Alignment.End), enabled = !switching) { Text("取消") }
        }
    }
}
