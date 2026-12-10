package com.cellular.rtmonitor

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject
import java.io.OutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

/**
 * Persistent, append-only store of every RF sample (one per >= ~1 s).
 * Lives in SQLite so it survives app exit / process kill and scales to millions of rows.
 * Only [clear] ever deletes data.
 */
class SampleStore(context: Context) :
    SQLiteOpenHelper(context.applicationContext, "rf_samples.db", null, 3) {

    companion object {
        /** Column order used for rows sent to JS and for CSV export. */
        val COLS = listOf(
            "id", "ts", "lat", "lon", "acc", "rat", "tech", "band", "plmn", "pci", "gnb", "arfcn",
            "tac", "ta", "rsrp", "rsrq", "sinr", "rssi", "tx", "ho", "nb"
        )
        private const val MIN_INTERVAL_MS = 900L
        /** ~22 m grid used to aggregate observations per cell per place. */
        private const val GRID_DEG = 0.0002

        /** Column order of rows returned by [cellObs]. */
        val OBS_COLS = listOf(
            "tech", "plmn", "gnb", "pci", "arfcn", "band", "gx", "gy", "n", "sumLat", "sumLon", "sumRsrp", "maxRsrp", "minRsrp",
            "sumRsrq", "nRsrq", "sumSinr", "nSinr", "sumRssi", "nRssi", "sumTa", "nTa", "firstTs", "lastTs"
        )

        private const val CREATE_OBS = """CREATE TABLE IF NOT EXISTS cell_obs(
                tech TEXT NOT NULL, plmn TEXT NOT NULL, gnb INTEGER NOT NULL, pci INTEGER NOT NULL, arfcn INTEGER NOT NULL,
                band TEXT, gx INTEGER NOT NULL, gy INTEGER NOT NULL,
                n INTEGER NOT NULL, sumLat REAL NOT NULL, sumLon REAL NOT NULL,
                sumRsrp REAL NOT NULL, maxRsrp REAL NOT NULL, minRsrp REAL NOT NULL,
                sumRsrq REAL NOT NULL DEFAULT 0, nRsrq INTEGER NOT NULL DEFAULT 0,
                sumSinr REAL NOT NULL DEFAULT 0, nSinr INTEGER NOT NULL DEFAULT 0,
                sumRssi REAL NOT NULL DEFAULT 0, nRssi INTEGER NOT NULL DEFAULT 0,
                sumTa REAL NOT NULL DEFAULT 0, nTa INTEGER NOT NULL DEFAULT 0,
                firstTs INTEGER NOT NULL, lastTs INTEGER NOT NULL,
                PRIMARY KEY (tech, plmn, gnb, pci, arfcn, gx, gy))"""
    }

    private val writer = Executors.newSingleThreadExecutor()
    private val count = AtomicLong(-1)
    @Volatile private var lastInsertTs = 0L

    init {
        setWriteAheadLoggingEnabled(true)
        writer.execute { count.set(queryCount()) }
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """CREATE TABLE samples(
                id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
                lat REAL, lon REAL, acc REAL,
                rat TEXT, tech TEXT, band TEXT, plmn TEXT,
                pci INTEGER, gnb INTEGER, arfcn INTEGER, tac INTEGER, ta INTEGER,
                rsrp REAL, rsrq REAL, sinr REAL, rssi REAL, tx REAL, ho INTEGER, nb INTEGER, nbj TEXT)"""
        )
        db.execSQL("CREATE INDEX idx_samples_ts ON samples(ts)")
        db.execSQL(CREATE_OBS)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 3) {
            try { db.execSQL("ALTER TABLE samples ADD COLUMN nbj TEXT") } catch (_: Exception) {}   // neighbors of handover reads
        }
        if (oldVersion < 2) {
            db.execSQL(CREATE_OBS)
            // build the permanent observation table from samples recorded before this version
            try {
                db.execSQL(
                    """INSERT OR IGNORE INTO cell_obs(tech,plmn,gnb,pci,arfcn,band,gx,gy,n,sumLat,sumLon,sumRsrp,maxRsrp,minRsrp,
                         sumRsrq,nRsrq,sumSinr,nSinr,sumRssi,nRssi,sumTa,nTa,firstTs,lastTs)
                       SELECT IFNULL(tech,''), substr(IFNULL(plmn,''),1,6), IFNULL(gnb,-1), IFNULL(pci,-1), IFNULL(arfcn,-1), MAX(band),
                         CAST(ROUND(lat/$GRID_DEG) AS INTEGER), CAST(ROUND(lon/$GRID_DEG) AS INTEGER),
                         COUNT(*), SUM(lat), SUM(lon), SUM(rsrp), MAX(rsrp), MIN(rsrp),
                         IFNULL(SUM(rsrq),0), COUNT(rsrq), IFNULL(SUM(sinr),0), COUNT(sinr), IFNULL(SUM(rssi),0), COUNT(rssi),
                         IFNULL(SUM(ta),0), COUNT(ta), MIN(ts), MAX(ts)
                       FROM samples WHERE lat IS NOT NULL AND lon IS NOT NULL AND rsrp IS NOT NULL
                       GROUP BY 1,2,3,4,5,7,8"""
                )
            } catch (_: Exception) {}
        }
    }

    private fun queryCount(): Long = try {
        readableDatabase.rawQuery("SELECT COUNT(*) FROM samples", null).use { c -> if (c.moveToFirst()) c.getLong(0) else 0L }
    } catch (_: Exception) { 0L }

    /** " AND ts>=? AND ts<=?" clause for an optional time range (0 = open). */
    private fun rangeSql(from: Long, to: Long, col: String = "ts"): Pair<String, List<String>> {
        var s = ""; val a = ArrayList<String>()
        if (from > 0) { s += " AND $col>=?"; a.add(from.toString()) }
        if (to > 0) { s += " AND $col<=?"; a.add(to.toString()) }
        return s to a
    }

    private fun countWhere(sql: String, args: List<String>): Long = try {
        readableDatabase.rawQuery(sql, args.toTypedArray()).use { c -> if (c.moveToFirst()) c.getLong(0) else 0L }
    } catch (_: Exception) { 0L }

    fun hoCount(from: Long = 0, to: Long = 0): Long {
        val (r, a) = rangeSql(from, to)
        return countWhere("SELECT COUNT(*) FROM samples WHERE ho=1$r", a)
    }

    fun total(): Long {
        val v = count.get()
        return if (v >= 0) v else queryCount().also { count.set(it) }
    }

    fun total(from: Long, to: Long): Long {
        if (from <= 0 && to <= 0) return total()
        val (r, a) = rangeSql(from, to)
        return countWhere("SELECT COUNT(*) FROM samples WHERE 1=1$r", a)
    }

    private fun num(o: JSONObject, k: String): Double? {
        if (o.isNull(k) || !o.has(k)) return null
        val d = o.optDouble(k, Double.NaN)
        return if (d.isNaN() || d >= 2147483647.0) null else d
    }

    /** Stores one sample from a telemetry payload. Throttles to ~1 Hz. */
    fun addFromPayload(payload: JSONObject, lat: Double?, lon: Double?, acc: Float?) {
        val now = System.currentTimeMillis()
        val sc = payload.optJSONObject("servingCell") ?: JSONObject()
        // a handover read is always kept, even if it arrives right after the previous sample
        if (!sc.optBoolean("handoverOccurred", false) && now - lastInsertTs < MIN_INTERVAL_MS) return
        // Every read is stored exactly as the modem reported it; missing fields stay empty (NULL), nothing is filled in.
        val rsrp = num(sc, "rsrp"); val rsrq = num(sc, "rsrq"); val sinr = num(sc, "sinr"); val rssi = num(sc, "rssi")
        lastInsertTs = now
        val ho = sc.optBoolean("handoverOccurred", false)
        val nb = payload.optJSONArray("neighbors")?.length() ?: 0
        val cv = ContentValues().apply {
            put("ts", now)
            if (lat != null && lon != null) { put("lat", lat); put("lon", lon); if (acc != null) put("acc", acc.toDouble()) }
            put("rat", sc.optString("rat")); put("tech", sc.optString("tech")); put("band", sc.optString("band"))
            put("plmn", payload.optString("plmn"))
            num(sc, "pci")?.let { put("pci", it.toLong()) }
            num(sc, "gnb")?.let { put("gnb", it.toLong()) }
            num(sc, "arfcn")?.let { put("arfcn", it.toLong()) }
            num(sc, "tac")?.let { put("tac", it.toLong()) }
            num(sc, "ta")?.let { put("ta", it.toLong()) }
            rsrp?.let { put("rsrp", it) }; rsrq?.let { put("rsrq", it) }
            sinr?.let { put("sinr", it) }; rssi?.let { put("rssi", it) }
            num(sc, "txPower")?.let { put("tx", it) }
            put("ho", if (ho) 1 else 0); put("nb", nb)
            if (ho) payload.optJSONArray("neighbors")?.let { put("nbj", it.toString()) }   // full neighbor list at the handover
        }
        val plmnNum = Regex("(\\d{3})-?(\\d{2,3})").find(payload.optString("plmn"))?.let { "${it.groupValues[1]}-${it.groupValues[2]}" } ?: ""
        val tsNow = now
        writer.execute {
            try {
                writableDatabase.insert("samples", null, cv)
                count.incrementAndGet()
            } catch (_: Exception) {}
            // permanent per-cell / per-place aggregate (never deleted by "clear")
            if (lat != null && lon != null && rsrp != null) {
                try {
                    upsertObs(sc.optString("tech"), plmnNum, sc.optString("band"),
                        num(sc, "gnb")?.toLong() ?: -1L, num(sc, "pci")?.toLong() ?: -1L, num(sc, "arfcn")?.toLong() ?: -1L,
                        lat, lon, rsrp, rsrq, sinr, rssi, num(sc, "ta"), tsNow)
                } catch (_: Exception) {}
            }
        }
    }

    private fun upsertObs(
        tech: String, plmn: String, band: String, gnb: Long, pci: Long, arfcn: Long,
        lat: Double, lon: Double, rsrp: Double, rsrq: Double?, sinr: Double?, rssi: Double?, ta: Double?, ts: Long
    ) {
        val db = writableDatabase
        val gx = Math.round(lat / GRID_DEG); val gy = Math.round(lon / GRID_DEG)
        val upd = db.compileStatement(
            """UPDATE cell_obs SET n=n+1, sumLat=sumLat+?, sumLon=sumLon+?, sumRsrp=sumRsrp+?, maxRsrp=MAX(maxRsrp,?), minRsrp=MIN(minRsrp,?),
               sumRsrq=sumRsrq+?, nRsrq=nRsrq+?, sumSinr=sumSinr+?, nSinr=nSinr+?, sumRssi=sumRssi+?, nRssi=nRssi+?,
               sumTa=sumTa+?, nTa=nTa+?, lastTs=?, band=?
               WHERE tech=? AND plmn=? AND gnb=? AND pci=? AND arfcn=? AND gx=? AND gy=?"""
        )
        var i = 1
        upd.bindDouble(i++, lat); upd.bindDouble(i++, lon); upd.bindDouble(i++, rsrp); upd.bindDouble(i++, rsrp); upd.bindDouble(i++, rsrp)
        upd.bindDouble(i++, rsrq ?: 0.0); upd.bindLong(i++, if (rsrq != null) 1 else 0)
        upd.bindDouble(i++, sinr ?: 0.0); upd.bindLong(i++, if (sinr != null) 1 else 0)
        upd.bindDouble(i++, rssi ?: 0.0); upd.bindLong(i++, if (rssi != null) 1 else 0)
        upd.bindDouble(i++, ta ?: 0.0); upd.bindLong(i++, if (ta != null) 1 else 0)
        upd.bindLong(i++, ts); upd.bindString(i++, band)
        upd.bindString(i++, tech); upd.bindString(i++, plmn); upd.bindLong(i++, gnb); upd.bindLong(i++, pci); upd.bindLong(i++, arfcn)
        upd.bindLong(i++, gx); upd.bindLong(i++, gy)
        if (upd.executeUpdateDelete() == 0) {
            val cv = ContentValues().apply {
                put("tech", tech); put("plmn", plmn); put("band", band); put("gnb", gnb); put("pci", pci); put("arfcn", arfcn)
                put("gx", gx); put("gy", gy); put("n", 1); put("sumLat", lat); put("sumLon", lon)
                put("sumRsrp", rsrp); put("maxRsrp", rsrp); put("minRsrp", rsrp)
                put("sumRsrq", rsrq ?: 0.0); put("nRsrq", if (rsrq != null) 1 else 0)
                put("sumSinr", sinr ?: 0.0); put("nSinr", if (sinr != null) 1 else 0)
                put("sumRssi", rssi ?: 0.0); put("nRssi", if (rssi != null) 1 else 0)
                put("sumTa", ta ?: 0.0); put("nTa", if (ta != null) 1 else 0)
                put("firstTs", ts); put("lastTs", ts)
            }
            db.insert("cell_obs", null, cv)
        }
    }

    /** The permanent observation aggregates (one row per cell per ~22 m place). Rows follow [OBS_COLS]. */
    fun cellObs(): String {
        val out = JSONArray()
        try {
            readableDatabase.rawQuery("SELECT ${OBS_COLS.joinToString(",")} FROM cell_obs", null)
                .use { c -> while (c.moveToNext()) out.put(rowToJson(c)) }
        } catch (_: Exception) {}
        return out.toString()
    }

    private fun rowToJson(c: android.database.Cursor): JSONArray {
        val a = JSONArray()
        for (i in 0 until c.columnCount) {
            when (c.getType(i)) {
                android.database.Cursor.FIELD_TYPE_NULL -> a.put(JSONObject.NULL)
                android.database.Cursor.FIELD_TYPE_INTEGER -> a.put(c.getLong(i))
                android.database.Cursor.FIELD_TYPE_FLOAT -> a.put(c.getDouble(i))
                else -> a.put(c.getString(i))
            }
        }
        return a
    }

    private fun query(where: String, args: List<String>, order: String, limit: Int): String {
        val out = JSONArray()
        try {
            readableDatabase.rawQuery(
                "SELECT ${COLS.joinToString(",")} FROM samples WHERE 1=1 $where ORDER BY id $order LIMIT $limit", args.toTypedArray()
            ).use { c -> while (c.moveToNext()) out.put(rowToJson(c)) }
        } catch (_: Exception) {}
        return out.toString()
    }

    /** Newest-first page of rows older than [beforeId] (0 = from the newest), optionally limited to a time range. */
    fun page(beforeId: Long, limit: Int, from: Long = 0, to: Long = 0): String {
        val (r, a) = rangeSql(from, to)
        val args = ArrayList<String>(); var w = r
        if (beforeId > 0) { w += " AND id<?"; args.addAll(a); args.add(beforeId.toString()) } else args.addAll(a)
        return query(w, args, "DESC", limit.coerceIn(1, 2000))
    }

    /** Rows newer than [afterId], newest-first. */
    fun since(afterId: Long, limit: Int, from: Long = 0, to: Long = 0): String {
        val (r, a) = rangeSql(from, to)
        return query(" AND id>?$r", listOf(afterId.toString()) + a, "DESC", limit.coerceIn(1, 2000))
    }

    /** Oldest-first chunk starting after [afterId] — used to stream history to the analyzers. */
    fun chunkAsc(afterId: Long, limit: Int, from: Long = 0, to: Long = 0): String {
        val (r, a) = rangeSql(from, to)
        return query(" AND id>?$r", listOf(afterId.toString()) + a, "ASC", limit.coerceIn(1, 5000))
    }

    /**
     * Handovers: each row is the handover read ("to") followed by the previous read ("from"), 2 x COLS columns.
     * Newest first. [beforeId] pages by the handover read's id.
     */
    fun hoPage(beforeId: Long, limit: Int, from: Long = 0, to: Long = 0): String {
        val out = JSONArray()
        try {
            val (r, a) = rangeSql(from, to, "a.ts")
            val args = ArrayList<String>(a); var w = r
            if (beforeId > 0) { w += " AND a.id<?"; args.add(beforeId.toString()) }
            val cols = COLS.joinToString(",") { "a.$it" } + "," + COLS.joinToString(",") { "b.$it" } + ",a.nbj"
            readableDatabase.rawQuery(
                """SELECT $cols FROM samples a
                   LEFT JOIN samples b ON b.id = (SELECT MAX(id) FROM samples WHERE id < a.id)
                   WHERE a.ho=1 $w ORDER BY a.id DESC LIMIT ${limit.coerceIn(1, 2000)}""", args.toTypedArray()
            ).use { c -> while (c.moveToNext()) out.put(rowToJson(c)) }
        } catch (_: Exception) {}
        return out.toString()
    }

    fun clear() {
        writer.execute {
            try {
                writableDatabase.execSQL("DELETE FROM samples")
                writableDatabase.execSQL("DELETE FROM sqlite_sequence WHERE name='samples'")
                count.set(0)
            } catch (_: Exception) {}
        }
    }

    private fun csvEsc(s: String?): String {
        if (s == null) return ""
        return if (s.any { it == ',' || it == '"' || it == '\n' }) "\"" + s.replace("\"", "\"\"") + "\"" else s
    }

    private val iso = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
    private val localFmt = SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US)

    private val SAMPLE_HEAD = "timestamp,local_time,epoch_ms,lat,lon,gps_acc_m,rat,tech,band,plmn,pci,gnb,arfcn,tac,ta,rsrp,rsrq,sinr,rssi,tx_power,handover,neighbors"
    private val HO_FIELDS = listOf("tech", "band", "pci", "enb_gnb", "arfcn", "tac", "ta", "rsrp", "rsrq", "sinr", "rssi", "tx_power")
    private val HO_HEAD = "ho_no,timestamp,local_time,epoch_ms,lat,lon,gps_acc_m,plmn," +
        HO_FIELDS.joinToString(",") { "from_$it" } + "," + HO_FIELDS.joinToString(",") { "to_$it" } + ",neighbors,sample_id,neighbors_detail"

    /** "pci:tech:arfcn:rsrp|..." summary of a stored neighbor list. */
    private fun nbDetail(json: String): String = try {
        val a = JSONArray(json)
        (0 until a.length()).joinToString("|") { i ->
            val o = a.getJSONObject(i)
            "${o.opt("pci") ?: ""}:${o.optString("tech")}:${o.opt("arfcn") ?: ""}:${if (o.isNull("rsrp")) "" else o.opt("rsrp")}"
        }
    } catch (_: Exception) { "" }

    private class Ev(val ts: Long, val category: String, val direction: String, val title: String, val summary: String)

    private fun parseEvents(events: JSONArray?, from: Long, to: Long): List<Ev> {
        val l = ArrayList<Ev>()
        if (events != null) for (i in 0 until events.length()) {
            val o = events.optJSONObject(i) ?: continue
            val ts = o.optLong("ts", 0)
            if ((from > 0 && ts < from) || (to > 0 && ts > to)) continue
            l.add(Ev(ts, o.optString("category"), o.optString("direction"), o.optString("title"), o.optString("summary")))
        }
        l.sortBy { it.ts }
        return l
    }

    /**
     * Streams the rows that match [kind] (rf = samples, ho = handovers, sys = events, all = samples + events merged by time)
     * within [from]..[to] (0 = open). CSV or JSON. Returns the number of rows written.
     */
    fun export(out: OutputStream, json: Boolean, kind: String = "rf", from: Long = 0, to: Long = 0, events: JSONArray? = null): Long {
        val w = out.bufferedWriter(Charsets.UTF_8)
        var n = 0L
        val evs = if (kind == "sys" || kind == "all") parseEvents(events, from, to) else emptyList()
        if (json) w.write("{\"exportedAt\":\"${iso.format(Date())}\",\"kind\":\"$kind\",\"rows\":[\n")
        else {
            w.write('\uFEFF'.code)
            w.write(when (kind) {
                "ho" -> HO_HEAD
                "sys" -> "timestamp,local_time,epoch_ms,category,direction,title,summary"
                "all" -> "type,$SAMPLE_HEAD,event_category,event_direction,event_title,event_summary"
                else -> SAMPLE_HEAD
            } + "\n")
        }
        fun emit(csv: String, obj: () -> JSONObject) {
            if (json) { if (n > 0) w.write(",\n"); w.write(obj().toString()) } else { w.write(csv); w.write("\n") }
            n++
        }
        fun evRow(e: Ev, withType: Boolean) {
            val d = Date(e.ts)
            val csv = if (withType)
                "SYS," + iso.format(d) + "," + localFmt.format(d) + "," + e.ts + ",".repeat(20) + csvEsc(e.category) + "," + csvEsc(e.direction) + "," + csvEsc(e.title) + "," + csvEsc(e.summary)
            else
                iso.format(d) + "," + localFmt.format(d) + "," + e.ts + "," + csvEsc(e.category) + "," + csvEsc(e.direction) + "," + csvEsc(e.title) + "," + csvEsc(e.summary)
            emit(csv) {
                JSONObject().put("type", "SYS").put("timestamp", iso.format(d)).put("epoch_ms", e.ts)
                    .put("category", e.category).put("direction", e.direction).put("title", e.title).put("summary", e.summary)
            }
        }

        when (kind) {
            "sys" -> evs.forEach { evRow(it, false) }
            "ho" -> {
                val (r, a) = rangeSql(from, to, "a.ts")
                val cols = COLS.joinToString(",") { "a.$it" } + "," + COLS.joinToString(",") { "b.$it" } + ",a.nbj"
                readableDatabase.rawQuery(
                    """SELECT $cols FROM samples a LEFT JOIN samples b ON b.id = (SELECT MAX(id) FROM samples WHERE id < a.id)
                       WHERE a.ho=1 $r ORDER BY a.id ASC""", a.toTypedArray()
                ).use { c ->
                    val k = COLS.size
                    fun s(i: Int): String = if (c.isNull(i)) "" else c.getString(i)
                    // index map inside one COLS block: tech=6 band=7 plmn=8 pci=9 gnb=10 arfcn=11 tac=12 ta=13 rsrp=14 rsrq=15 sinr=16 rssi=17 tx=18
                    val idxs = listOf(6, 7, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18)
                    while (c.moveToNext()) {
                        val ts = c.getLong(1); val d = Date(ts)
                        val from_ = idxs.map { s(k + it) }; val to_ = idxs.map { s(it) }
                        val csv = (listOf((n + 1).toString(), iso.format(d), localFmt.format(d), ts.toString(), s(2), s(3), s(4), csvEsc(s(8))) +
                            from_.mapIndexed { i, v -> if (i < 2) csvEsc(v) else v } + to_.mapIndexed { i, v -> if (i < 2) csvEsc(v) else v } +
                            listOf(s(20), s(0), csvEsc(nbDetail(s(2 * k))))).joinToString(",")
                        emit(csv) {
                            val o = JSONObject().put("ho_no", n + 1).put("timestamp", iso.format(d)).put("epoch_ms", ts)
                            listOf("lat" to 2, "lon" to 3, "gps_acc_m" to 4, "plmn" to 8, "neighbors" to 20, "sample_id" to 0).forEach { (nm, i) -> if (!c.isNull(i)) o.put(nm, s(i)) }
                            if (!c.isNull(2 * k)) o.put("neighbors_list", try { JSONArray(s(2 * k)) } catch (_: Exception) { s(2 * k) })
                            HO_FIELDS.forEachIndexed { j, f ->
                                if (!c.isNull(k + idxs[j])) o.put("from_$f", s(k + idxs[j]))
                                if (!c.isNull(idxs[j])) o.put("to_$f", s(idxs[j]))
                            }
                            o
                        }
                    }
                }
            }
            else -> {
                val (r, a) = rangeSql(from, to)
                var ei = 0
                readableDatabase.rawQuery("SELECT ${COLS.joinToString(",")} FROM samples WHERE 1=1 $r ORDER BY id ASC", a.toTypedArray()).use { c ->
                    fun s(i: Int): String = if (c.isNull(i)) "" else c.getString(i)
                    while (c.moveToNext()) {
                        val ts = c.getLong(1); val d = Date(ts)
                        while (kind == "all" && ei < evs.size && evs[ei].ts <= ts) evRow(evs[ei++], true)
                        val row = listOf(iso.format(d), localFmt.format(d), ts.toString(), s(2), s(3), s(4), csvEsc(s(5)), csvEsc(s(6)),
                            csvEsc(s(7)), csvEsc(s(8)), s(9), s(10), s(11), s(12), s(13), s(14), s(15), s(16), s(17), s(18), s(19), s(20)).joinToString(",")
                        emit(if (kind == "all") "RF,$row,,,," else row) {
                            val arr = rowToJson(c)
                            val o = JSONObject()
                            if (kind == "all") o.put("type", if (c.getInt(19) == 1) "RF-HO" else "RF")
                            o.put("timestamp", iso.format(d)); o.put("epoch_ms", ts)
                            for (i in 2 until COLS.size) if (!c.isNull(i)) o.put(COLS[i], arr.get(i))
                            o
                        }
                    }
                }
                while (kind == "all" && ei < evs.size) evRow(evs[ei++], true)
            }
        }
        if (json) w.write("\n]}\n")
        w.flush()
        return n
    }
}
