package io.courier.mobile

import android.database.sqlite.SQLiteDatabase
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec

// One private database per paired PC. Only the row kind and position are
// visible to SQLite. The encrypted manifest binds every row to this snapshot.
internal object CacheRows {
    private val kinds = listOf("windows", "turns", "tasks", "history")

    fun split(snapshot: ByteArray): Map<String, ByteArray> {
        val root = JSONObject(snapshot.decodeToString())
        val records = linkedMapOf<String, ByteArray>()
        val manifest = JSONArray()
        fun put(id: String, value: JSONObject) {
            val bytes = value.toString().toByteArray()
            records[id] = bytes
            manifest.put(obj("key" to id, "digest" to pinOf(bytes)))
        }
        for (kind in kinds) {
            val array = root.remove(kind) as? JSONArray ?: continue
            for (i in 0 until array.length()) {
                val record = array.getJSONObject(i)
                if (kind == "history") {
                    val messages = record.remove("rows") as JSONArray
                    put("history/$i", record)
                    for (j in 0 until messages.length()) put("messages/$i/$j", messages.getJSONObject(j))
                } else put("$kind/$i", record)
            }
        }
        records["snapshot"] = root.put("records", manifest).toString().toByteArray()
        return records
    }

    fun join(records: Map<String, ByteArray>): ByteArray {
        val root = JSONObject(records.getValue("snapshot").decodeToString())
        val manifest = root.remove("records") as JSONArray
        check(records.size == manifest.length() + 1)
        for (kind in kinds) root.put(kind, JSONArray())
        for (i in 0 until manifest.length()) {
            val item = manifest.getJSONObject(i)
            val id = item.getString("key")
            val bytes = records.getValue(id)
            check(pinOf(bytes) == item.getString("digest"))
            val row = JSONObject(bytes.decodeToString())
            when (val kind = id.substringBefore('/')) {
                "messages" -> root.getJSONArray("history").getJSONObject(id.split('/')[1].toInt())
                    .getJSONArray("rows").put(row)
                "history" -> root.getJSONArray(kind).put(row.put("rows", JSONArray()))
                else -> root.getJSONArray(kind).put(row)
            }
        }
        return root.toString().toByteArray()
    }
}

// Accessed only from OfflineCache's single I/O executor. A per-PC data key
// wrapped by AndroidKeyStore avoids a hardware round trip per historical turn.
internal class ConversationDatabase(private val file: File, private val pin: String, private val master: SecretKey) {
    // Android's default corruption handler deletes the database. Let the cache
    // owner isolate just this PC after all connections have closed instead.
    private val onCorrupt = android.database.DatabaseErrorHandler { }
    private val digests = mutableMapOf<String, ByteArray>()

    private fun key(db: SQLiteDatabase, create: Boolean): SecretKey {
        val scope = "courier-db-key/$pin"
        db.rawQuery("SELECT data FROM cache WHERE slot='key'", null).use {
            if (it.moveToFirst()) return SecretKeySpec(SnapshotCodec.open(it.getBlob(0), master, scope), "AES")
        }
        check(create)
        digests.clear()
        val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        db.execSQL("INSERT INTO cache VALUES ('key',?)", arrayOf(SnapshotCodec.seal(key.encoded, master, scope)))
        return key
    }

    fun write(snapshot: ByteArray) {
        val rows = CacheRows.split(snapshot)
        val hashes = rows.mapValues { MessageDigest.getInstance("SHA-256").digest(it.value) }
        SQLiteDatabase.openOrCreateDatabase(file.path, null, onCorrupt).use { db ->
            db.execSQL("PRAGMA auto_vacuum=FULL")
            db.execSQL("CREATE TABLE IF NOT EXISTS cache(slot TEXT PRIMARY KEY, data BLOB NOT NULL)")
            db.beginTransaction()
            try {
                val secret = key(db, true)
                val existing = mutableSetOf<String>()
                db.rawQuery("SELECT slot FROM cache WHERE slot <> 'key'", null).use {
                    while (it.moveToNext()) existing.add(it.getString(0))
                }
                for (slot in existing - rows.keys) db.delete("cache", "slot=?", arrayOf(slot))
                for ((slot, data) in rows) {
                    if (slot in existing && hashes.getValue(slot).contentEquals(digests[slot])) continue
                    db.execSQL("INSERT OR REPLACE INTO cache VALUES (?,?)",
                        arrayOf(slot, SnapshotCodec.seal(data, secret, "$pin/$slot")))
                }
                db.setTransactionSuccessful()
            } finally { db.endTransaction() }
        }
        digests.clear()
        digests.putAll(hashes)
    }

    fun read(): ByteArray = SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE, onCorrupt).use { db ->
        val secret = key(db, false)
        val rows = mutableMapOf<String, ByteArray>()
        db.rawQuery("SELECT slot,data FROM cache WHERE slot <> 'key'", null).use {
            while (it.moveToNext()) {
                val slot = it.getString(0)
                rows[slot] = try { SnapshotCodec.open(it.getBlob(1), secret, "$pin/$slot") }
                catch (e: javax.crypto.AEADBadTagException) { throw InvalidSnapshot(e) }
            }
        }
        val snapshot = try { CacheRows.join(rows) }
        catch (e: Exception) { throw InvalidSnapshot(e) }
        digests.clear()
        for ((slot, data) in rows) digests[slot] = MessageDigest.getInstance("SHA-256").digest(data)
        snapshot
    }
}
