package io.courier.mobile

import org.json.JSONObject

/** The immutable text snapshots used for the handshake also seed this socket's decoder. */
internal class StreamBases(private val bodies: Map<List<String>, String> = emptyMap()) {
    private val proofs = bodies.mapValues { pinOf(it.value.toByteArray()) }
    val header = bodies.entries.joinToString(",") { (key, text) ->
        val scope = pinOf(key.joinToString("") { "${it.length}:$it" }.toByteArray())
        "$scope:${text.length}:${proofs.getValue(key)}"
    }
    fun verified(key: List<String>, proof: String): String {
        check(proofs[key] == proof)
        return bodies.getValue(key)
    }

    companion object {
        fun from(pc: Pc): StreamBases {
            val entries = linkedMapOf<List<String>, String>()
            fun add(key: List<String>, text: String) {
                if (entries.size < 8 && text.length in 128..160000 && key[3].isNotEmpty() &&
                    (key[1].isNotEmpty() || key[4].isNotEmpty())) entries[key] = text
            }
            pc.tasks.filter { it.unfinished }.take(4).forEach {
                add(listOf("task", it.id, it.target, it.session, it.turnId), it.text)
            }
            pc.turns.values.sortedByDescending { it.busy }.forEach {
                add(listOf("view", "", it.target, it.session, it.turnId), it.text)
            }
            return StreamBases(entries)
        }
    }
}

internal class StreamFrames(private val bases: StreamBases = StreamBases()) {
    private val frames = linkedMapOf<List<String>, Pair<Long, String>>()

    fun decode(message: JSONObject): JSONObject {
        if (!message.has("frame")) return message
        val kind = message.getString("type")
        require(kind == "view" || kind == "task")
        val row = message.getJSONObject(kind)
        val key = listOf(kind, row.optString("id"), row.getString("target"), row.getString("session"), row.optString("turnId"))
        val prior = frames.remove(key)
        val text = if (message.has("resumed")) {
            require(prior == null && !message.has("base"))
            bases.verified(key, message.getString("resumed")) + row.getString("text")
        } else if (message.has("base")) {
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
