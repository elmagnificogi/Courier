package io.courier.mobile

import org.json.JSONArray
import org.json.JSONObject

internal fun JSONObject.sessionRow() = Session(getString("key"), getString("title"), getString("project"),
    getBoolean("selected"), optString("projectKey"), optString("projectLabel"))

internal fun Pc.sessionQuery(target: String, request: String, refresh: Boolean): JSONObject {
    val msg = obj("type" to "sessions", "target" to target)
    if ("sessionRefresh" in features || "sessionVersions" in features) {
        msg.put("request", request).put("refresh", refresh)
        if ("sessionDelta" in features) msg.put("delta", true)
        if (!refresh && "sessionVersions" in features && target in sessions)
            sessionVersions[target]?.let { msg.put("known", it) }
    } else if ("switchAck" in features) msg.put("id", request)
    return msg
}

private fun JSONArray.keysList() = List(length()) { getString(it) }

private fun applyChanges(previous: List<Session>, rows: List<Session>, msg: JSONObject): List<Session> {
    val index = previous.associateByTo(linkedMapOf()) { it.key }
    require(index.size == previous.size)
    for (key in msg.getJSONArray("removed").keysList()) require(index.remove(key) != null)
    for (row in rows) index[row.key] = row
    val selected = msg.getJSONArray("selected").keysList().toSet()
    val order = msg.optJSONArray("order")?.keysList() ?: index.keys.toList()
    require(order.size == index.size && order.toSet() == index.keys && index.keys.containsAll(selected))
    return order.map { key ->
        val row = index.getValue(key)
        if (row.selected == (key in selected)) row else row.copy(selected = key in selected)
    }
}

// The displayed list can be a mix of new pages and cached rows. Keep
// the pre-refresh snapshot available to offline writers until the last page.
data class SavedSessionList(val rows: List<Session>, val version: String?, val savedAt: Long?)

internal fun Pc.listForCache(target: String) = stableLists[target] ?:
    SavedSessionList(sessions[target].orEmpty(), sessionVersions[target], sessionSavedAt[target])

internal class SessionTimeout(private val now: () -> Long) {
    private var last = now()
    fun progress() { last = now() }
    fun remaining() = (30_000L - (now() - last)).coerceAtLeast(0L)
}

internal fun Pc.sessionFailure(target: String) = copy(
    sessionRequests = sessionRequests - target, sessionErrors = sessionErrors + target,
    sessionOffsets = sessionOffsets - target, staleSessions = staleSessions + target, sessionVersions = sessionVersions - target)

internal fun Pc.receiveSessions(m: JSONObject): Pc {
    val target = m.getString("target")
    val pending = sessionRequests[target]
    val request = m.optString("request").ifEmpty { m.optString("id") }
    if (request.isNotEmpty()) {
        if (request != pending) return this
    } else if ("sessionVersions" in features || "sessionRefresh" in features || "switchAck" in features) return this
    if (m.getString("type") == "sessionError") return sessionFailure(target)
    val version = m.optString("version").takeIf { it.isFingerprint() }
    val previous = sessions[target]
    if (m.optBoolean("unchanged")) {
        if (version == null || version != sessionVersions[target] || previous == null) return sessionFailure(target)
        return copy(stableLists = stableLists - target,
            sessionSavedAt = sessionSavedAt + (target to System.currentTimeMillis()),
            sessionRequests = sessionRequests - target, sessionOffsets = sessionOffsets - target,
            sessionErrors = sessionErrors - target, staleSessions = staleSessions - target)
    }
    val partial = m.optBoolean("partial")
    val incomplete = m.optBoolean("incomplete")
    val offset = m.optInt("offset", 0)
    val rows = runCatching {
        val incoming = m.getJSONArray("rows").mapRows { it.sessionRow() }
        require(offset == (sessionOffsets[target] ?: 0) && offset in 0..previous.orEmpty().size)
        when {
            m.has("base") -> {
                require(!partial && !incomplete && !m.has("offset") && version != null && previous != null &&
                    m.getString("base") == sessionVersions[target])
                applyChanges(previous, incoming, m)
            }
            offset > 0 -> previous.orEmpty().take(offset) + incoming
            else -> incoming
        }
    }.getOrElse { return sessionFailure(target) }
    // A preview or a partial page never authorizes deletions. Keep the newly
    // loaded prefix in wire order, ahead of any old rows yet to be checked.
    val display = if (partial || incomplete)
        (rows + previous.orEmpty().map { if (it.selected) it.copy(selected = false) else it }).distinctBy { it.key }
    else rows
    val stable = when {
        !partial && !incomplete -> stableLists - target
        target in stableLists -> stableLists
        else -> stableLists + (target to listForCache(target))
    }
    return copy(sessions = sessions + (target to display), stableLists = stable,
        sessionSavedAt = if (partial || incomplete) sessionSavedAt else sessionSavedAt + (target to System.currentTimeMillis()),
        sessionErrors = if (incomplete) sessionErrors + target else sessionErrors - target,
        staleSessions = if (partial || incomplete) staleSessions + target else staleSessions - target,
        sessionVersions = if (!partial && !incomplete && version != null)
            sessionVersions + (target to version) else sessionVersions - target,
        sessionOffsets = if (partial && m.has("offset")) sessionOffsets + (target to rows.size) else sessionOffsets - target,
        sessionRequests = if (partial) sessionRequests + (target to (pending ?: "")) else sessionRequests - target)
}
