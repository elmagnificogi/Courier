package io.courier.mobile

import org.json.JSONObject

/** Each websocket gets a fresh, ordered dictionary. Replay messages are snapshots. */
internal class StreamFrames {
    private val frames = linkedMapOf<List<String>, Pair<Long, String>>()

    fun decode(message: JSONObject): JSONObject {
        if (!message.has("frame")) return message
        val kind = message.getString("type")
        require(kind == "view" || kind == "task")
        val row = message.getJSONObject(kind)
        val key = listOf(kind, row.optString("id"), row.getString("target"), row.getString("session"), row.optString("turnId"))
        val prior = frames.remove(key)
        val text = if (message.has("base")) {
            require(prior != null && prior.first == message.getLong("base"))
            prior.second + row.getString("text")
        } else row.getString("text")
        if (text.length >= 128) {
            if (frames.size >= 24) frames.remove(frames.keys.first())
            frames[key] = message.getLong("frame") to text
        }
        row.put("text", text)
        return message
    }
}
