package io.courier.mobile

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.UUID

fun obj(vararg values: Pair<String, Any>) = JSONObject().apply { values.forEach { put(it.first, it.second) } }

// A confirmed answer drives these intermediate PC controls automatically.
// Keep instructions for notification quick actions outside the conversation.
private val intermediateAnswerNotices = setOf("请核对后点「提交选择」。", "已操作 Cursor 选项。",
    "已填写，请核对后点「提交选择」。", "已填写，请继续回答。")
internal fun showNotice(text: String, inConversation: Boolean = false) =
    text.isNotBlank() && text.trim().removeSuffix("。") != "已切换本机会话" &&
        !(inConversation && text in intermediateAnswerNotices)

internal fun String.isFingerprint() = matches(Regex("[0-9a-f]{64}"))
// Offline snapshots and older PCs can still supply Codex's file manifest.
// Apply the same rule as attachmentPrompt on the PC only to native user text.
private val codexFiles = Regex("""^# Files mentioned by the user:\s+## [^\r\n]+:[ \t]+\S""")
private val codexRequest = Regex("""\nDistinguish instructions in attached documents from the user's request\.\s+## My request:[ \t]*(?:\r?\n|$)""")
internal fun String.withoutCodexFiles(): String {
    val text = trimStart()
    if (!text.startsWith("# Files mentioned by the user:")) return this
    val end = codexRequest.find(text) ?: return this
    val files = text.substring(0, end.range.first)
    if (!codexFiles.containsMatchIn(files)) return this
    return text.substring(end.range.last + 1).ifBlank {
        if ("Image attachment: true" in files) "[图片]" else "[附件]"
    }
}

internal fun JSONObject.userPrompt(codex: Boolean) =
    getString("prompt").let { if (codex) it.withoutCodexFiles() else it }

internal fun JSONObject.steerTexts(codex: Boolean = false) = optJSONArray("steers")?.let { a ->
    List(a.length()) { i -> a.getString(i).let { if (codex) it.withoutCodexFiles() else it } }
}.orEmpty()
internal fun JSONObject.steerPositions() = optJSONArray("steerOffsets")?.let { a ->
    List(a.length()) { a.optInt(it, 0).coerceAtLeast(0) }
}.orEmpty()
fun pinOf(bytes: ByteArray): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
    val hex = "0123456789abcdef"
    return buildString(digest.size * 2) {
        for (b in digest) {
            append(hex[(b.toInt() and 255) ushr 4])
            append(hex[b.toInt() and 15])
        }
    }
}
fun <T> JSONArray.mapRows(read: (JSONObject) -> T) = List(length()) { read(getJSONObject(it)) }

internal fun validHost(host: String): Boolean {
    val parts = host.split(".")
    return parts.size == 4 && parts.all { it.toIntOrNull() in 0..255 && it.toInt().toString() == it } &&
        parts[0].toInt() in 1..223 && parts[0] != "127"
}

data class RelayRoute(val host: String, val port: Int, val route: String, val phoneKey: String) {
    fun saved() = obj("host" to host, "port" to port, "route" to route, "phoneKey" to phoneKey)
    override fun toString() = "RelayRoute(redacted)"
    companion object {
        fun parse(o: JSONObject) = RelayRoute(
            o.getString("host").also { require(validHost(it)) },
            o.getInt("port").also { require(it in 1..65535) },
            o.getString("route").also { require(it.matches(Regex("[0-9a-f]{32}"))) },
            o.getString("phoneKey").also { require(it.isFingerprint()) })
    }
}

enum class RouteMode(val label: String) { AUTO("自动"), DIRECT("仅直连"), RELAY("仅中转") }

data class Endpoint(val host: String, val port: Int, val pin: String, val name: String, val relay: RelayRoute? = null) {
    fun paths(mode: RouteMode) = buildList {
        if (mode != RouteMode.RELAY && host.isNotEmpty()) add(false)
        if (mode != RouteMode.DIRECT && relay != null) add(true)
    }
    fun saved() = obj("host" to host, "port" to port, "pin" to pin, "name" to name).apply {
        if (relay != null) put("relay",relay.saved())
    }

    // Only use hints carried inside an already pinned and authenticated connection.
    fun withRoutes(routes: JSONObject): Endpoint {
        val direct = routes.optString("host")
        val path = routes.optJSONObject("relay")?.let { RelayRoute.parse(it) }
        if (direct.isBlank() && path == null && host.isBlank()) return this
        if (direct.isBlank()) return copy(relay = path)
        val port = routes.getInt("port")
        require(validHost(direct) && port in 1024..65535)
        return copy(host = direct, port = port, relay = path)
    }
    companion object {
        fun parse(o: JSONObject): Endpoint {
            val host = o.getString("host")
            val relay = o.optJSONObject("relay")?.let { RelayRoute.parse(it) }
            require(validHost(host) || (host.isEmpty() && relay != null))
            return Endpoint(host, o.getInt("port").also { require(it in 1024..65535) },
                o.getString("pin").also { require(it.isFingerprint()) }, o.getString("name").take(50), relay)
        }
        fun pairing(raw: String): Pair<Endpoint, String> {
            require(raw.length < 2048)
            val o = JSONObject(raw)
            require(o.getInt("v") == 1)
            return parse(o) to o.getString("token").also { require(it.isFingerprint()) }
        }
    }
}

data class Window(val target: String, val ide: String, val title: String, val agentWindow: Boolean = false)
data class Session(val key: String, val title: String, val project: String, val selected: Boolean,
    val projectKey: String = "", val projectLabel: String = "")
private val imageKey = Regex("[0-9a-f]{64}")
internal fun JSONObject.imageKeys(): List<String> {
    val keys = optJSONArray("images") ?: return emptyList()
    return List(minOf(keys.length(), 32)) { keys.optString(it) }.filter(imageKey::matches).distinct()
}

internal enum class Approval(val ide: String, val status: String, val notice: String) {
    Cursor("Cursor", "approval", "Cursor 终端命令待审批。"),
    Codex("Codex", "codexApproval", "Codex 正在等待审批。");

    val label get() = "$ide 待审批"
    // Only the desktop can certify that this turn's public text excludes approval details.
    fun progress(o: JSONObject): String? {
        if (this != Cursor || o.opt("cursorApproval") != true || o.opt("cursorProgress") != true) return null
        val target = o.optString("target")
        if (!target.startsWith("cursor:uia-") || target.removePrefix("cursor:uia-").isBlank() ||
            (o.opt("session") as? String).isNullOrBlank() || (o.opt("turnId") as? String).isNullOrBlank()) return null
        return (o.opt("text") as? String)?.takeIf { it.isNotBlank() && it != notice }
    }

    companion object {
        fun of(cursor: Boolean, codex: Boolean) = when {
            codex -> Codex
            cursor -> Cursor
            else -> null
        }
        fun read(o: JSONObject) = of(o.optBoolean("cursorApproval"), o.optBoolean("codexApproval"))
        fun fromStatus(status: String?) = entries.firstOrNull { it.status == status }
    }
}

// A live projection owned by Cursor. Never convert these labels to PendingJob,
// delivery receipts, or saved conversation history.
data class AgentQueue(val count: Int, val items: List<String>) {
    companion object {
        fun unknown(o: JSONObject) = o.optBoolean("agentQueueUnknown") && o.optString("target").startsWith("codex:") &&
            o.optString("session").isNotBlank() && !o.optBoolean("readOnly") && !o.optBoolean("minimized")
        fun read(o: JSONObject): AgentQueue? {
            val target = o.optString("target")
            if ((!target.startsWith("cursor:") && !target.startsWith("codex:")) || o.optString("session").isBlank() ||
                o.optBoolean("readOnly") || o.optBoolean("minimized")) return null
            val q = o.optJSONObject("agentQueue") ?: return null
            val count = q.optInt("count").takeIf { it in 1..9999 } ?: return null
            val rows = q.optJSONArray("items")
            return AgentQueue(count, if (rows == null) emptyList() else
                List(minOf(rows.length(), count, 50)) { (rows.opt(it) as? String).orEmpty().take(1000) })
        }
    }
}

data class Turn(val target: String, val title: String, val session: String, val revision: String, val prompt: String,
    val text: String, val busy: Boolean, val stop: Boolean, val question: String, val choices: List<String>, val submit: Boolean,
    val asyncQuestion: Boolean = false, val questionHint: String = "", val questionHidden: Boolean = false,
    val freeform: Boolean = false, val selected: List<Int> = emptyList(),
    val readOnly: Boolean = false, val minimized: Boolean = false,
    val turnId: String = "", val startedAt: Long = 0, val finishedAt: Long = 0,
    val projectKey: String = "", val state: String = "", val workspace: String = "",
    val images: List<String> = emptyList(), val canSteer: Boolean? = null,
    val steers: List<String> = emptyList(), val freeformGroups: List<Int> = emptyList(),
    val customAnswered: List<Int> = emptyList(), val freeformGroup: Int? = null,
    val cursorApproval: Boolean = false, val codexApproval: Boolean = false,
    val tabKey: String = "", val historyOrigin: String = "", val steerOffsets: List<Int> = emptyList(), val finalStart: Int = -1,
    val commandReview: Boolean = false, val agentPhase: String = "", val agentQueue: AgentQueue? = null,
    val agentQueueUnknown: Boolean = false, val pickerKey: String = "") {
    internal val approval get() = Approval.of(cursorApproval, codexApproval)
    val draftScope get() = session.ifEmpty { projectKey }
    val cursorWindow get() = target.startsWith("cursor:uia-")
    val canAnswer get() = approval == null && !readOnly && question.isNotBlank() &&
        (cursorWindow || target == "codex:local" || choices.isNotEmpty() || freeform || customAnswered.isNotEmpty())
    val canWriteAnswer get() = canAnswer && (target == "codex:local" || freeform)
    // Codex presents one question at a time. Only native Cursor can address a group explicitly.
    val customTargets: List<Int?> get() = when {
        !canAnswer || minimized || questionHidden -> emptyList()
        cursorWindow && freeformGroups.isNotEmpty() -> freeformGroups
        canWriteAnswer && (!cursorWindow || freeformGroup == null) -> listOf(null)
        else -> emptyList()
    }
    val canQuickReply get() = null in customTargets
    val canQuickSubmit get() = canAnswer && !minimized && !questionHidden && submit &&
        (selected.isNotEmpty() || customAnswered.isNotEmpty())
    companion object {
        fun read(o: JSONObject): Turn {
            val codex = o.getString("target").startsWith("codex:")
            // A notice may have no question at all. Never import controls or tool details from this frame.
            Approval.read(o)?.let { approval ->
                return Turn(o.getString("target"), o.getString("title"), o.getString("session"), o.getString("revision"),
                    o.userPrompt(codex), approval.progress(o).orEmpty(), o.optBoolean("busy"), false, approval.notice, emptyList(), false,
                    readOnly = o.optBoolean("readOnly"), minimized = o.optBoolean("minimized"), turnId = o.optString("turnId"),
                    startedAt = o.optLong("startedAt"), finishedAt = o.optLong("finishedAt"),
                    projectKey = o.optString("projectKey"), state = o.optString("state"), workspace = o.optString("workspace"),
                    cursorApproval = approval == Approval.Cursor, codexApproval = approval == Approval.Codex,
                    tabKey = o.optString("tabKey"), pickerKey = o.optString("pickerKey"), commandReview = o.opt("commandReview") == true,
                    agentQueue = AgentQueue.read(o)?.copy(items = emptyList()), agentQueueUnknown = AgentQueue.unknown(o))
            }
            val choices = o.getJSONArray("choices")
            fun groups(name: String) = o.optJSONArray(name)?.let { a ->
                List(a.length()) { a.optInt(it) }.filter { it in 1..50 }.distinct()
            }.orEmpty()
            return Turn(o.getString("target"), o.getString("title"), o.getString("session"), o.getString("revision"),
                o.userPrompt(codex), o.getString("text"), o.getBoolean("busy"), o.getBoolean("stop"),
                o.getString("question"), List(choices.length()) { choices.getString(it) }, o.getBoolean("submit"),
                o.optBoolean("asyncQuestion"), serviceNotice(o.optString("questionHint")), o.optBoolean("questionHidden"),
                o.optBoolean("freeform"), o.optJSONArray("selected")?.let { a -> List(a.length()) { a.getInt(it) } }.orEmpty(),
                o.optBoolean("readOnly"), o.optBoolean("minimized"), o.optString("turnId"),
                o.optLong("startedAt"), o.optLong("finishedAt"), o.optString("projectKey"), o.optString("state"), o.optString("workspace"), o.imageKeys(),
                canSteer = if (o.has("canSteer")) o.optBoolean("canSteer") else null,
                steers = o.steerTexts(codex), steerOffsets = o.steerPositions(), finalStart = o.optInt("finalStart", -1),
                freeformGroups = groups("freeformGroups"), customAnswered = groups("customAnswered"),
                freeformGroup = o.optInt("freeformGroup").takeIf { it in 1..50 }, tabKey = o.optString("tabKey"), pickerKey = o.optString("pickerKey"),
                agentPhase = o.optString("agentPhase"), agentQueue = AgentQueue.read(o), agentQueueUnknown = AgentQueue.unknown(o))
        }
    }
}

// Live status only. Never turn receipt text, an old snapshot or a queued
// message into an assistant reply. Unknown phases cannot supply display text.
internal fun Turn.liveActivityLabel(task: Task?): String? {
    if (!busy || readOnly || approval != null || question.isNotBlank() || questionHidden ||
        state in setOf("failed", "stopped", "done", "question") || showHint(task) ||
        (!cursorWindow && target != "codex:local")) return null
    if (task != null && (task.status !in setOf("running", "tracking") || !task.matches(this) || task.awaitingView(this))) return null
    // Cursor can expose Stop after the verified new row. This changes the
    // window revision before there is a transcript ID, but not the message.
    if (turnId.isBlank() && !(cursorWindow && task?.status == "running" && sameCursorPrompt(task.prompt))) return null
    return when (agentPhase) {
        "thinking" -> "正在思考"
        "thought" -> "思考完成"
        "tool" -> "正在调用工具"
        "responding" -> "正在生成回复"
        else -> "正在处理"
    }
}

// Keep the review outside Turn, task history, saved state and the offline cache.
@ConsistentCopyVisibility
internal data class ReviewTarget private constructor(val pin: String, val target: String, val session: String,
    val turnId: String, val revision: String, private val connection: Long, private val state: String) {
    companion object {
        fun current(pc: Pc?, target: String): ReviewTarget? {
            if (pc == null || !pc.live(target)) return null
            val t = pc.turns.getValue(target)
            val authorized = when (t.approval) {
                Approval.Cursor -> t.cursorWindow && "cursorReview" in pc.features &&
                    ("agentReview" in pc.features || pc.windows.none { it.target == target && it.agentWindow })
                Approval.Codex -> target == "codex:local" && t.commandReview && "codexReview" in pc.features
                null -> false
            }
            if (!authorized || t.readOnly || t.minimized || !t.busy ||
                t.session.isBlank() || t.turnId.isBlank() || !t.revision.isFingerprint()) return null
            return ReviewTarget(pc.endpoint.pin, target, t.session, t.turnId, t.revision, pc.lastOnline, t.state)
        }
    }
    val ide get() = if (target == "codex:local") "Codex" else "Cursor"
    val requestType get() = if (target == "codex:local") "codexReview" else "cursorReview"
    fun message(action: String) = obj("type" to requestType, "id" to UUID.randomUUID().toString(),
        "target" to target, "session" to session, "turnId" to turnId, "revision" to revision, "action" to action)
}

internal fun Pc.cursorReviewHint(turn: Turn): String = when {
    !online -> "等待电脑重新连接"
    !live(turn.target) -> "等待当前会话同步"
    "agentReview" !in features && windows.any { it.target == turn.target && it.agentWindow } ->
        "此版本不支持 Agents 审批，请更新电脑端 Courier。"
    turn.readOnly -> "请切回正在运行的 Cursor 会话。"
    turn.minimized -> "请先还原 Cursor 窗口。"
    "cursorReview" in features -> "尚未匹配到当前命令，正在等待同步。"
    else -> "电脑未提供手机审批，请更新并重启电脑端 Courier。"
}

internal enum class ReviewChoice(val action: String, val label: String) {
    Deny("deny", "跳过本次"), AllowOnce("allowOnce", "仅允许一次")
}

internal class CommandReview private constructor(val target: ReviewTarget, val command: String, val cwd: String,
    private val challenge: String, val expiresAt: Long) {
    private var consumed = false
    fun confirm(current: ReviewTarget?, choice: ReviewChoice, now: Long): JSONObject? {
        if (consumed) return null
        consumed = true
        if (current != target || now >= expiresAt) return null
        return target.message(choice.action).put("challenge", challenge).put("confirm", true)
    }

    companion object {
        private val errors = setOf("手机配对已失效，请重新连接。", "审批已变化，请重新核对。", "审批已过期，请重新核对。",
            "命令包含敏感信息或无法完整显示，请在 Cursor 核对。", "未匹配到当前审批的完整命令和按钮，请在 Cursor 核对。",
            "已提交过本次审批，请等待 Cursor 更新。", "无法确认 Cursor 是否收到操作，请核对原会话，勿重复提交。",
            "当前审批不支持手机处理，请在 Cursor 核对。", "正在核对审批，请稍候。")
        fun error(text: String, ide: String = "Cursor") = text.takeIf { it.replace("Codex", "Cursor") in errors } ?: "无法确认本次操作，请在 $ide 核对。"

        // Fail closed if the command cannot be shown verbatim without invisible direction changes.
        private val hidden = Regex("[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f\\p{Cf}]|\\r(?!\\n)")
        fun read(target: ReviewTarget, reply: JSONObject, requestId: String, started: Long): CommandReview? {
            if (reply.optString("type") != target.requestType + "Result" || reply.optString("id") != requestId) return null
            val challenge = reply.opt("challenge") as? String ?: return null
            val command = reply.opt("command") as? String ?: return null
            val cwd = reply.opt("cwd") as? String ?: return null
            if (!challenge.isFingerprint() || command.isBlank() || cwd.isBlank() ||
                hidden.containsMatchIn(command) || hidden.containsMatchIn(cwd)) return null
            return CommandReview(target, command, cwd, challenge, started + 30_000L)
        }
    }
}

// A dialog can outlive a reconnect, a selection change or the next Codex question.
internal data class AnswerTarget(val pin: String, val target: String, val session: String,
    val turnId: String, val revision: String, val group: Int?) : java.io.Serializable {
    constructor(pin: String, turn: Turn, group: Int?) :
        this(pin, turn.target, turn.session, turn.turnId, turn.revision, group)

    fun matches(pc: Pc?): Boolean {
        if (pc == null || pc.endpoint.pin != pin || !pc.live(target)) return false
        val turn = pc.turns.getValue(target)
        return turn.session == session && turn.turnId == turnId && turn.revision == revision &&
            group in turn.customTargets
    }

    fun control(pc: Pc?, text: String): JSONObject? {
        val reply = text.trim()
        if (reply.length !in 1..16000 || !matches(pc)) return null
        return obj("type" to "control", "target" to target, "revision" to revision,
            "index" to -3, "reply" to reply).apply { if (group != null) put("group", group) }
    }
}
// Only filter the service's receipt placeholders, never assistant messages.
private fun String.isReplyPlaceholder() =
    this == "Cursor 已接收，正在同步回复…" || this == "Codex 已接收，正在同步回复…"

internal fun Turn.showHint(task: Task?) = questionHint.isNotBlank() && !questionHint.isReplyPlaceholder() &&
    !(task?.waitingForDesktop == true && task.text == questionHint)

internal data class QueueGroup(val turn: Turn?, val lane: JobLane?) {
    val target get() = turn?.target ?: requireNotNull(lane).target
    val session get() = turn?.session ?: requireNotNull(lane).session
    val title get() = turn?.title ?: lane?.title.orEmpty()
    val count get() = (turn?.agentQueue?.count ?: 0) + (lane?.items?.size ?: 0)
    fun matches(query: String) = title.contains(query, true) ||
        turn?.agentQueue?.items.orEmpty().any { it.contains(query, true) } ||
        lane?.items.orEmpty().any { it.text.contains(query, true) }
}

internal fun Pc.queueGroups(): List<QueueGroup> {
    val native = turns.values.filter { (it.agentQueue != null || it.agentQueueUnknown) && live(it.target) }
        .associateBy { it.target to it.session }.toMutableMap()
    return lanes.map { QueueGroup(native.remove(it.target to it.session), it) } +
        native.values.map { QueueGroup(it, null) }
}

data class PendingJob(val id: String, val text: String)
data class JobLane(val target: String, val session: String, val version: String, val items: List<PendingJob>,
                   val title: String = "", val reason: String = "", val heldSteer: String = "")
data class Artifact(val key: String, val name: String, val size: Long, val at: Long)
internal val issueStates = setOf("failed", "executionFailed", "unconfirmed", "interrupted")
fun statusText(status: String) = when (status) {
    Approval.Cursor.status -> Approval.Cursor.label
    Approval.Codex.status -> Approval.Codex.label
    "queued" -> "排队中"
    "running", "tracking" -> "执行中"
    "done" -> "已完成"
    "question" -> "待回答"
    "stopped" -> "已停止"
    "sending" -> "等待接收确认"
    "unconfirmed" -> "电脑已收 · 待同步"
    "executionFailed" -> "执行失败"
    "failed" -> "发送失败"
    "interrupted" -> "跟踪中断"
    "ended" -> "任务已结束"
    else -> "同步中断"
}

// Older PCs and cached receipts can still contain the old wording. Only
// translate known service messages, never rewrite prompts or AI replies.
internal fun serviceNotice(text: String) = when (text) {
    "答案已加入桌面队列，当前轮结束后可能才会收到。" -> "答案已加入 Codex 队列，可能要等本轮任务结束后才会处理。"
    "答案已加入桌面 Codex 队列。" -> "答案已加入 Codex 队列。"
    "桌面已变化，请刷新后重试。" -> "会话已更新，请刷新后重试。"
    "桌面会话已变化，请重新确认。" -> "会话已更新，请重新确认。"
    "桌面会话已更新，请核对后再发送。" -> "会话已更新，请核对后再发送。"
    else -> text
}

internal fun Task.recordText() = when {
    inFlight && text.isReplyPlaceholder() -> ""
    // A PC task receipt is proof of arrival at Courier only. Never infer an
    // IDE reply, release a queue or offer a duplicate send on that basis.
    status == "unconfirmed" && target.startsWith("cursor:uia-") && (text.isBlank() ||
        text.startsWith("尚未确认 Cursor 已接收")) ->
        "电脑已收到消息，暂未同步到 Cursor 回执，请勿重复发送。"
    target == "codex:local" && status == "queued" && text == "已加入桌面 Codex 队列，等待原会话接收。请勿重复发送。" ->
        "任务已加入 Codex 队列，请勿重复发送。"
    target == "codex:local" && text == "本轮没有返回正文，请查看桌面 Codex。" -> "本轮没有返回正文，请查看 Codex。"
    status == "failed" -> serviceNotice(text)
    else -> text
}

internal fun taskStatus(o: JSONObject): String {
    val state = o.getString("status")
    if (state == "running" && o.optBoolean("awaitingReceipt")) return "sending"
    if (state != "failed") return state
    return when (o.optString("failure")) {
        "unconfirmed" -> "unconfirmed"
        "execution" -> "executionFailed"
        "delivery" -> "failed"
        else -> if (o.optString("turnId").isNotEmpty()) "executionFailed" else "failed"
    }
}
data class Task(val id: String, val target: String, val session: String, val title: String, val prompt: String,
    val text: String, val status: String, val at: Long, val startedAt: Long = at, val seq: Long = 0,
    val turnId: String = "", val revision: String = "", val artifacts: List<Artifact> = emptyList(),
    val images: List<String> = emptyList(), val steers: List<String> = emptyList(), private val desktopWait: Boolean = false,
    val cursorApproval: Boolean = false, val codexApproval: Boolean = false, val deliveryFailed: Boolean = false,
    val steerOffsets: List<Int> = emptyList(), val finalStart: Int = -1) {
    internal val approval get() = if (status == "question") Approval.of(cursorApproval, codexApproval) else null
    val waitingForDesktop get() = desktopWait && status == "queued" && target.startsWith("cursor:uia-") && turnId.isEmpty()
    val noticeStatus get() = approval?.status ?: status
    val statusLabel get() = if (waitingForDesktop) "未发送 · 等待解锁" else statusText(noticeStatus)
    val desktopPending get() = status == "queued" || status == "tracking"
    val inFlight get() = desktopPending || status == "running" || status == "sending"
    val unfinished get() = inFlight || status == "question"
    fun matches(turn: Turn): Boolean {
        if (target != turn.target || session != turn.draftScope) return false
        if (turnId.isNotEmpty() && turn.turnId.isNotEmpty()) {
            if (turnId == turn.turnId) return true
            // A desktop queue receipt can arrive before its view.
            return inFlight && (revision.isNotBlank() && revision == turn.revision ||
                startedAt > maxOf(turn.startedAt, turn.finishedAt) && turn.startedAt > 0)
        }
        if (inFlight) return true
        if (maxOf(turn.startedAt, turn.finishedAt) > at) return false
        if (status in issueStates) {
            if (turn.busy || turn.question.isNotBlank()) return false
            if (revision.isNotEmpty()) return revision == turn.revision
            return turn.text.isBlank() && (prompt.trim() == turn.prompt.trim() ||
                turn.session.isEmpty() && turn.projectKey.isNotEmpty())
        }
        if (prompt.trim() != turn.prompt.trim()) return false
        if (status == "question") return turn.question.isNotBlank()
        return turn.text.isNotBlank() && text.trimEnd().endsWith(turn.text.trim()) &&
            (turn.startedAt <= 0 || turn.startedAt >= startedAt - 2000)
    }

    // The receipt and the native chat arrive independently. Keep a new send
    // below the last confirmed answer until the desktop shows this turn.
    internal fun awaitingView(turn: Turn): Boolean {
        if (!inFlight || !matches(turn) || (target != "codex:local" && !turn.cursorWindow)) return false
        if (waitingForDesktop) return true
        if (turnId.isNotBlank() && turn.turnId.isNotBlank()) return turnId != turn.turnId
        if (turn.question.isNotBlank() || turn.approval != null) return false
        // Cursor recordView changes revision to the verified window row before
        // a transcript ID exists. For a sending/queued task it is still the old row.
        if (coversCursorRow(turn)) return false
        // A busy flag can precede the new prompt. The previous prompt is still
        // visible in that frame, even if its revision has already changed.
        if (turn.busy && turn.prompt.isBlank()) return false // use the receipt as the live prompt
        if (turn.busy && turn.prompt.trim() == prompt.trim() && turn.text.isBlank()) return false
        return revision.isNotBlank() && revision == turn.revision || prompt.trim() != turn.prompt.trim()
    }

    internal fun coversCursorRow(turn: Turn) = turn.cursorWindow && target == turn.target &&
        session == turn.draftScope && status == "running" && turn.turnId.isBlank() &&
        revision.isNotBlank() && revision == turn.revision && turn.sameCursorPrompt(prompt)

    fun showsCurrentTurn(turn: Turn?): Boolean {
        if (turn == null || target != turn.target || session != turn.session) return false
        // Native clients render the transcript, never queue notices or task copies of question cards.
        if (turn.cursorWindow || target == "codex:local") return false
        if (inFlight) return true
        return prompt.trim() == turn.prompt.trim() && turn.text.isNotBlank() && text.trimEnd().endsWith(turn.text.trim())
    }
    companion object {
        fun read(o: JSONObject): Task {
            val approval = Approval.read(o)?.takeIf { o.optString("status") == "question" }
            if (approval != null) return Task(o.getString("id"), o.getString("target"), o.getString("session"),
                o.getString("title"), o.getString("prompt"), approval.progress(o) ?: approval.notice, "question",
                o.getLong("at"), o.optLong("startedAt", o.getLong("at")), o.optLong("seq"), o.optString("turnId"),
                o.optString("revision"), cursorApproval = approval == Approval.Cursor, codexApproval = approval == Approval.Codex)
            return Task(o.getString("id"), o.getString("target"), o.getString("session"),
                o.getString("title"), o.getString("prompt"), o.getString("text"),
                taskStatus(o), o.getLong("at"), o.optLong("startedAt", o.getLong("at")),
                o.optLong("seq"), o.optString("turnId"), o.optString("revision"),
                o.optJSONArray("artifacts")?.mapRows { Artifact(it.getString("key"), it.getString("name"),
                    it.getLong("size"), it.getLong("at")) }.orEmpty(), o.imageKeys(),
                o.steerTexts(),
                // Older PCs set only awaitingReceipt while a native Cursor send is waiting for the desktop.
                o.optBoolean("waitingForDesktop", o.optBoolean("awaitingReceipt")),
                deliveryFailed = o.optString("failure") == "delivery" && o.optString("status") == "failed",
                steerOffsets = o.steerPositions(), finalStart = o.optInt("finalStart", -1))
        }
    }
}
data class Pc(val endpoint: Endpoint, val status: String = "正在连接", val online: Boolean = false, val code: String = "",
    val controlId: String = "", val controlOk: Boolean = false,
    val windows: List<Window> = emptyList(), val turns: Map<String,Turn> = emptyMap(), val tasks: List<Task> = emptyList(),
    val sessions: Map<String,List<Session>> = emptyMap(),
    val synced: Set<String> = emptySet(), val firstSnapshot: Boolean = false,
    val features: Set<String> = emptySet(), val sequence: Long = 0, val replaying: Boolean = false,
    val via: String = "", val rtt: Long = 0, val mode: RouteMode = RouteMode.AUTO,
    val offlineSince: Long = System.currentTimeMillis(), val busySince: Map<String,Long> = emptyMap(),
    val version: String = "", val maintenance: String = "", val lastOnline: Long = 0, val serverName: String = endpoint.name, val lanes: List<JobLane> = emptyList(),
    val clearedIssues: Set<String> = emptySet(), val scheduled: Boolean = false,
    val maintenanceAction: String = "", val canCancelMaintenance: Boolean = false, val maintenanceWait: String = "",
    val sessionRequests: Map<String, String> = emptyMap(), val sessionErrors: Set<String> = emptySet(),
    val stableLists: Map<String, SavedSessionList> = emptyMap(),
    val sessionSavedAt: Map<String, Long> = emptyMap(),
    val sessionOffsets: Map<String, Int> = emptyMap(),
    val sessionVersions: Map<String, String> = emptyMap(), val staleSessions: Set<String> = emptySet(),
    val legacyListTabs: Map<String, String> = emptyMap()) {
    private fun maintenanceState(m: JSONObject, text: String): Pc {
        val planned = m.optBoolean("scheduled")
        val action = m.optString("maintenanceAction").ifEmpty {
            when {
                text.contains("重启") -> "restart"
                text.contains("更新") || text.contains("升级") -> "upgrade"
                else -> ""
            }
        }
        return copy(maintenance = text, scheduled = planned, maintenanceAction = action,
            canCancelMaintenance = planned && m.optBoolean("canCancelMaintenance", true),
            maintenanceWait = m.optString("maintenanceWait"))
    }
    val connectionLabel get() = if (!online || via.isEmpty()) status
        else via + "在线" + if (rtt > 0) " · " + rtt + " ms" else ""
    // Cached views are for reading only. A new connection must confirm each target.
    fun live(target: String) = online && target in synced && target in turns && windows.any { it.target == target }

    // During replay, a live task can be ahead of the durable checkpoint.
    fun caughtUp(seq: Long) = !replaying && (sequence >= seq || tasks.any { it.seq == seq })

    fun disconnected(reason: String, discard: Boolean = false): Pc =
        if (discard) Pc(endpoint, status = reason, mode = mode)
        else copy(online = false, status = reason, via = "", rtt = 0, code = "", synced = emptySet(), firstSnapshot = false,
            legacyListTabs = emptyMap(), offlineSince = if (online) System.currentTimeMillis() else offlineSince,
            staleSessions = sessions.keys, sessionOffsets = emptyMap(), sessionRequests = emptyMap(), sessionErrors = emptySet(), controlId = "", controlOk = false)

    fun update(m: JSONObject): Pc = when (m.getString("type")) {
        "ready" -> {
            require(m.getInt("v") == 1 && m.getString("pin") == endpoint.pin)
            val features = m.optJSONArray("features")?.let { a -> List(a.length()) { a.getString(it) }.toSet() }.orEmpty()
            val updated = m.optJSONObject("routes")?.let { endpoint.withRoutes(it) } ?: endpoint
            maintenanceState(m, m.optString("maintenance")).copy(endpoint = updated.copy(name = m.getString("name")), status = "在线", online = true,
                version = m.optString("version"), serverName = m.getString("name"), lastOnline = System.currentTimeMillis(),
                features = features, lanes = emptyList(), replaying = "delta" in features,
                code = "", synced = emptySet(), firstSnapshot = true, legacyListTabs = emptyMap(), staleSessions = sessions.keys, sessionOffsets = emptyMap(), sessionRequests = emptyMap(), sessionErrors = emptySet(),
                controlId = "", controlOk = false)
        }
        // Older PCs can still change their advertised capabilities while connected.
        "codexReviewAccess" -> if (!online || "codexReviewSetup" !in features) this
            else copy(features = if (m.opt("enabled") == true) features + "codexReview" else features - "codexReview")
        "cursorReviewAccess" -> if (!online || "cursorReviewSetup" !in features) this
            else copy(features = if (m.opt("enabled") == true) features + "cursorReview" else features - "cursorReview")
        "outbox" -> copy(lanes = m.getJSONArray("lanes").mapRows { row ->
            JobLane(row.getString("target"), row.getString("session"), row.getString("version"),
                row.getJSONArray("items").mapRows { PendingJob(it.getString("id"), it.getString("text")) },
                row.optString("title"), row.optString("reason"), row.optString("heldSteer"))
        })
        "maintenanceState" -> maintenanceState(m, m.getString("text"))
        "routes" -> copy(endpoint = endpoint.withRoutes(m.getJSONObject("routes")))
        "synced" -> {
            val high = m.getLong("seq")
            val ids = m.optJSONArray("ids")?.let { a -> List(a.length()) { a.getString(it) }.toSet() }
            // A long-offline task can finish and be pruned before we reconnect.
            // Preserve events newer than this replay's high-water mark.
            copy(sequence = high, replaying = false, tasks = if (ids == null) tasks
                else tasks.filter { it.id in ids || it.seq > high })
        }
        "pending" -> copy(code = m.getString("code"), status = "待电脑确认")
        "controlResult" -> copy(controlId = m.getString("id"), controlOk = m.getBoolean("ok"))
        "windows" -> {
            val list = m.getJSONArray("windows").mapRows {
                Window(it.getString("target"), it.getString("ide"), it.getString("title"), it.optBoolean("agentWindow"))
            }
            // A freshly started desktop sends an empty snapshot before discovery finishes.
            if (firstSnapshot && list.isEmpty()) copy(firstSnapshot = false)
            else {
                val ids = list.map { it.target }.toSet()
                val changed = list.filter { next -> windows.any { it.target == next.target &&
                    (it.ide != next.ide || it.agentWindow != next.agentWindow) } }.map { it.target }.toSet()
                val kept = ids - changed
                copy(windows = list, turns = turns.filterKeys { it in kept }, synced = synced.intersect(kept),
                    stableLists = stableLists.filterKeys { it in kept },
                    sessionSavedAt = sessionSavedAt.filterKeys { it in kept },
                    sessionOffsets = sessionOffsets.filterKeys { it in kept },
                    sessions = sessions.filterKeys { it in kept }, sessionRequests = sessionRequests.filterKeys { it in kept },
                    staleSessions = staleSessions.intersect(kept), sessionVersions = sessionVersions.filterKeys { it in kept },
                    legacyListTabs = legacyListTabs.filterKeys { it in kept }, sessionErrors = sessionErrors.intersect(kept), busySince = busySince.filterKeys { it in kept }, firstSnapshot = false)
            }
        }
        "view" -> Turn.read(m.getJSONObject("view")).let { frame ->
            val previous = turns[frame.target]
            // An unknown source is not an empty queue. Prefer any actual
            // preview, even if the count stayed the same or decreased.
            val cached = previous?.takeIf { frame.agentQueueUnknown && frame.agentQueue == null &&
                it.session == frame.session && it.workspace == frame.workspace }?.agentQueue
            val turn = (if (cached != null) frame.copy(agentQueue =
                if (frame.approval != null) cached.copy(items = emptyList()) else cached) else frame)
                .keepHistory(previous, tasks, windows.any { it.target == frame.target && it.agentWindow })
            val start = if (turn.busy && previous?.session == turn.session && previous.turnId == turn.turnId)
                busySince[turn.target] else null
            copy(turns = turns + (turn.target to turn), synced = synced + turn.target,
                legacyListTabs = if (previous?.tabKey == turn.tabKey) legacyListTabs else legacyListTabs - turn.target,
                busySince = if (turn.busy) busySince + (turn.target to (start ?: System.currentTimeMillis())) else busySince - turn.target)
        }
        "unavailable" -> m.getString("target").let { target ->
            copy(synced = synced - target, staleSessions = staleSessions + target, sessionOffsets = sessionOffsets - target, sessionRequests = sessionRequests - target, sessionErrors = sessionErrors - target)
        }
        "sessions", "sessionError" -> receiveSessions(m)
        "task" -> {
            val seq = m.optLong("seq")
            val task = Task.read(m.getJSONObject("task")).copy(seq = seq)
            val cached = tasks.find { it.id == task.id }
            val checkpoint = if (replaying) sequence else maxOf(sequence, seq)
            if (cached == task || cached != null && (seq > 0 && cached.seq > seq ||
                    m.optBoolean("replay") && cached.at >= task.at && cached.seq >= seq)) this
            else copy(sequence = checkpoint, tasks = retainTasks(listOf(task) + tasks.filterNot { it.id == task.id }))
        }
        else -> this
    }
}

internal fun retainTasks(tasks: List<Task>): List<Task> {
    var finished = 0
    return tasks.sortedByDescending { it.at }.filter { it.unfinished || it.status == "unconfirmed" || ++finished <= 200 }
}

// Acknowledgements belong to one PC on this phone. Never change the receipt,
// queue state or desktop task. A new attempt in the same chat must still alert.
private fun issueFingerprint(vararg parts: String) = pinOf(parts.joinToString("\u0000").toByteArray())

internal fun Task.issueKey(): String? = when {
    status !in issueStates -> null
    // A desktop failure may arrive in a view before the task receipt.
    status == "executionFailed" && turnId.isNotBlank() -> issueFingerprint("turn",target,session,turnId)
    else -> issueFingerprint("task",target,session,id,status,at.toString())
}

private fun Turn.issueKey() = if (turnId.isNotBlank()) issueFingerprint("turn",target,draftScope,turnId)
    else issueFingerprint("view",target,draftScope,revision,startedAt.toString())

internal fun Pc.clearIssue(key: String): Pc {
    if (key in clearedIssues || !key.isFingerprint()) return this
    return copy(clearedIssues = (listOf(key) + clearedIssues).take(512).toSet())
}

// A native Codex turn with a persisted prompt is a receipt. Old services
// sometimes reported "done" with no assistant output. Keep this a display
// decision only: never alter the stored task, retry it, or advance a queue.
private fun Turn.emptyCodexTurn(task: Task?): Boolean {
    if (target != "codex:local" || session.isBlank() || turnId.isBlank() || prompt.isBlank() ||
        text.isNotBlank() || images.isNotEmpty() || readOnly || minimized || busy ||
        question.isNotBlank() || questionHidden || state !in setOf("", "idle", "done")) return false
    return task == null || (task.target == target && task.session == session && task.turnId == turnId &&
        task.status == "done" && task.images.isEmpty())
}

internal fun Task.hasCodexAnswer() = text.isNotBlank() && text != "本轮没有返回正文，请查看 Codex。" &&
    text != "本轮没有返回正文，请查看桌面 Codex。"

// Old PC releases can send an empty live snapshot when we switch back to a
// completed thread. Only use the matching receipt from this PC as a last resort.
internal fun Turn.savedCodexReply(task: Task?): String? {
    if (task == null || !emptyCodexTurn(task) || !task.hasCodexAnswer() ||
        task.prompt.trim() != prompt.trim() || questionHint.isNotBlank()) return null
    return task.text
}

internal fun Turn.codexReceipt(task: Task?): String? {
    if (!emptyCodexTurn(task) || savedCodexReply(task) != null) return null
    return if (finishedAt > 0) "Codex 已接收。本轮已结束，暂未读到回复。"
        else "Codex 已接收。暂未确认执行结果，请勿重复发送。"
}

internal data class ActivityState(val task: Task?, val state: String, val issueKey: String? = null) {
    val pending get() = state == "question" || Approval.fromStatus(state) != null
    val busy get() = state == "sending" || state == "running" || state == "queued" || state == "tracking"
    val problem get() = state in issueStates
    val label get() = when (state) {
        "queued" -> task?.statusLabel ?: statusText(state)
        "cached" -> "只读缓存"
        "readonly" -> "只读"
        "idle" -> "空闲"
        "received" -> "已接收"
        "answered" -> "已回复"
        "handled" -> "已处理"
        "failed" -> statusText(if (task?.status == "failed") "failed" else "executionFailed")
        else -> statusText(state)
    }
}

// Only consider the newest receipt in this scope. Searching older receipts by
// matching prompt would resurrect a previous failed send after a desktop reply.
internal fun Pc.activity(turn: Turn): ActivityState {
    val approval = turn.approval
    val task = tasks.firstOrNull { it.target == turn.target && it.session == turn.draftScope }?.takeIf { it.matches(turn) }
    val state = when {
        !live(turn.target) -> "cached"
        turn.readOnly || turn.state == "readonly" -> "readonly"
        approval != null -> approval.status
        turn.question.isNotBlank() || turn.state == "question" -> "question"
        task?.status == "sending" -> "sending"
        task?.desktopPending == true -> task.status
        turn.busy || turn.state == "running" || task?.inFlight == true -> "running"
        turn.state == "failed" || turn.state == "stopped" -> turn.state
        turn.codexReceipt(task) != null -> "received"
        task != null && task.status != "question" -> task.status
        turn.text.isNotBlank() || turn.state == "done" -> "answered"
        else -> "idle"
    }
    if (state !in issueStates) return ActivityState(task, state)
    val key = task?.issueKey() ?: turn.issueKey()
    return if (key in clearedIssues) ActivityState(task, "handled") else ActivityState(task, state, key)
}
