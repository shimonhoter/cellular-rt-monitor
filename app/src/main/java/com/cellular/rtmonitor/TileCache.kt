package com.cellular.rtmonitor

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * On-device cache for the two kinds of map tiles the UI uses, so the map and the line-of-sight tool work without a network:
 *  - OSM  : https://tile.openstreetmap.org/{z}/{x}/{y}.png          (base map)
 *  - DEM  : https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png   (elevation, SRTM based)
 * WebView requests for these URLs are answered from disk (and stored on first use); a bulk "download area" is also provided.
 */
class TileCache(private val ctx: Context) {

    enum class Kind(val dir: String) {
        OSM("osm2"),      // "osm2": the first-generation cache was poisoned with "Access blocked" images and is discarded
        CARTO("carto"),   // fallback street map used when OSM refuses the request
        DEM("dem")        // terrain
    }

    companion object {
        private const val TAG = "TileCache"
        /**
         * OpenStreetMap services require an HTTP User-Agent that identifies the application, and they answer unidentified or
         * blocked clients with a "Access blocked" image (HTTP 200!). A package-style identifier is accepted.
         */
        const val UA = "com.cellular.rtmonitor/4.2 (Android)"
        private const val OSM_MAX_BYTES = 300L * 1024 * 1024
        val ISRAEL = doubleArrayOf(29.45, 34.2, 33.35, 35.95)   // south, west, north, east

        fun tileXY(lat: Double, lon: Double, z: Int): Pair<Int, Int> {
            val n = 1 shl z
            val x = ((lon + 180.0) / 360.0 * n).toInt().coerceIn(0, n - 1)
            val latRad = Math.toRadians(lat.coerceIn(-85.0, 85.0))
            val y = ((1.0 - Math.log(Math.tan(latRad) + 1.0 / Math.cos(latRad)) / Math.PI) / 2.0 * n).toInt().coerceIn(0, n - 1)
            return x to y
        }
    }

    private val root = File(ctx.filesDir, "tiles")

    init { try { File(root, "osm").deleteRecursively() } catch (_: Exception) {} }   // legacy, possibly poisoned cache
    private val writes = AtomicInteger(0)

    class Match(val kind: Kind, val z: Int, val x: Int, val y: Int, val url: String) {
        val rel get() = "$z/$x/$y.png"
    }

    fun match(uri: Uri): Match? {
        val host = uri.host ?: return null
        val seg = uri.pathSegments ?: return null
        return try {
            if (host == "tile.openstreetmap.org" && seg.size == 3 && seg[2].endsWith(".png")) {
                Match(Kind.OSM, seg[0].toInt(), seg[1].toInt(), seg[2].removeSuffix(".png").toInt(), uri.toString())
            } else if (host.endsWith(".basemaps.cartocdn.com") && seg.size == 5 && seg[0] == "rastertiles" && seg[1] == "voyager" && seg[4].endsWith(".png")) {
                Match(Kind.CARTO, seg[2].toInt(), seg[3].toInt(), seg[4].removeSuffix(".png").toInt(), uri.toString())
            } else if (host == "s3.amazonaws.com" && seg.size == 6 && seg[0] == "elevation-tiles-prod" && seg[1] == "terrarium" && seg[5].endsWith(".png")) {
                Match(Kind.DEM, seg[2].toInt(), seg[3].toInt(), seg[4].toInt(), uri.toString())
            } else null
        } catch (_: NumberFormatException) { null }
    }

    fun fileFor(kind: Kind, rel: String) = File(File(root, kind.dir), rel)

    fun isOnline(): Boolean = try {
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val caps = cm.getNetworkCapabilities(cm.activeNetwork)
        caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    } catch (_: Exception) { true }

    private fun urlFor(kind: Kind, z: Int, x: Int, y: Int) =
        when (kind) {
            Kind.OSM -> "https://tile.openstreetmap.org/$z/$x/$y.png"
            Kind.CARTO -> "https://a.basemaps.cartocdn.com/rastertiles/voyager/$z/$x/$y.png"
            Kind.DEM -> "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/$z/$x/$y.png"
        }

    @Volatile private var failStreak = 0
    @Volatile private var lastFailTs = 0L

    /** True when the device has a network AND recent tile requests have not been failing in a row (captive portal, dead link). */
    fun isEffectivelyOnline(): Boolean {
        if (!isOnline()) return false
        return !(failStreak >= 3 && System.currentTimeMillis() - lastFailTs < 15000)
    }

    private fun noteResult(ok: Boolean) {
        if (ok) failStreak = 0 else { failStreak++; lastFailTs = System.currentTimeMillis() }
    }

    private enum class Fetch { UPDATED, NOT_MODIFIED, FAILED }

    /** Downloads [url] into [dest] (atomically). When [dest] already exists a conditional request avoids re-downloading unchanged tiles. */
    private fun fetch(url: String, dest: File, conditional: Boolean = false): Fetch {
        var c: HttpURLConnection? = null
        return try {
            c = (URL(url).openConnection() as HttpURLConnection).apply {
                connectTimeout = 5000; readTimeout = 8000
                setRequestProperty("User-Agent", UA)
                if (conditional && dest.exists()) ifModifiedSince = dest.lastModified()
            }
            val code = c.responseCode
            if (code == 304) { dest.setLastModified(System.currentTimeMillis()); noteResult(true); return Fetch.NOT_MODIFIED }
            if (code != 200) { noteResult(false); return Fetch.FAILED }
            // OSM answers refused clients with HTTP 200 plus an "Access blocked" picture: never accept or cache that
            if (c.getHeaderField("X-Blocked") != null) { Log.w(TAG, "blocked by tile server: ${c.getHeaderField("X-Blocked")}"); noteResult(false); return Fetch.FAILED }
            val ctype = c.contentType ?: ""
            if (!ctype.startsWith("image/")) { noteResult(false); return Fetch.FAILED }
            dest.parentFile?.mkdirs()
            val tmp = File(dest.parentFile, dest.name + ".part")
            c.inputStream.use { i -> tmp.outputStream().use { o -> i.copyTo(o) } }
            if (!tmp.renameTo(dest)) { tmp.delete(); noteResult(false); return Fetch.FAILED }
            noteResult(true)
            Fetch.UPDATED
        } catch (e: Exception) {
            Log.w(TAG, "fetch failed $url: ${e.message}")
            noteResult(false)
            Fetch.FAILED
        } finally { c?.disconnect() }
    }

    /**
     * Network first: while online every tile comes from the live server (a conditional request, so unchanged tiles are not
     * downloaded again) and the cache is refreshed. Only when there is no network (or the server cannot be reached) the cached
     * copy is served. Null if offline and the tile was never cached.
     */
    fun obtain(m: Match): File? {
        val f = fileFor(m.kind, m.rel)
        val have = f.exists() && f.length() > 0
        // a tile fetched seconds ago is not requested again (panning back and forth)
        if (have && System.currentTimeMillis() - f.lastModified() < 10 * 60 * 1000L) return f
        if (isEffectivelyOnline()) {
            val r = fetch(m.url, f, conditional = have)
            if (r != Fetch.FAILED) {
                if (r == Fetch.UPDATED && m.kind != Kind.DEM && writes.incrementAndGet() % 200 == 0) trimOsm()
                return f
            }
        }
        return if (have) f else null
    }

    private fun trimOsm() {
        try {
            val files = listOf(Kind.OSM, Kind.CARTO).flatMap { File(root, it.dir).walkTopDown().filter { f -> f.isFile }.toList() }
            var total = files.sumOf { it.length() }
            if (total <= OSM_MAX_BYTES) return
            for (f in files.sortedBy { it.lastModified() }) {
                total -= f.length(); f.delete()
                if (total <= OSM_MAX_BYTES * 0.8) break
            }
        } catch (_: Exception) {}
    }

    fun stats(): String {
        val o = JSONObject()
        for (k in Kind.values()) {
            var n = 0L; var b = 0L
            File(root, k.dir).walkTopDown().filter { it.isFile && it.name.endsWith(".png") }.forEach { n++; b += it.length() }
            o.put(k.name.lowercase(), JSONObject().put("tiles", n).put("bytes", b))
        }
        o.put("online", isEffectivelyOnline()).put("downloading", downloading.get())
        return o.toString()
    }

    fun clear(kind: Kind) { File(root, kind.dir).deleteRecursively() }

    /* ----------------------------- bulk download ----------------------------- */
    private val downloading = AtomicBoolean(false)
    private val cancel = AtomicBoolean(false)

    fun cancelDownload() { cancel.set(true) }

    fun tileCount(b: DoubleArray, zMin: Int, zMax: Int): Long {
        var n = 0L
        for (z in zMin..zMax) {
            val (x0, y0) = tileXY(b[2], b[1], z); val (x1, y1) = tileXY(b[0], b[3], z)
            n += (x1 - x0 + 1).toLong() * (y1 - y0 + 1)
        }
        return n
    }

    /**
     * Starts downloading every missing tile of the bounds [south, west, north, east] for zoom zMin..zMax.
     * Returns "" when started, otherwise a user-facing error. [onProgress] gets (done, total, failed, finished).
     */
    fun startDownload(kind: Kind, b: DoubleArray, zMin: Int, zMax: Int, onProgress: (Long, Long, Long, Boolean) -> Unit): String {
        if (!isOnline()) return "אין חיבור לרשת — ההורדה דורשת אינטרנט"
        if (downloading.get()) return "הורדה אחרת כבר פעילה"
        val total = tileCount(b, zMin, zMax)
        val cap = if (kind != Kind.DEM) 800L else 6000L
        if (total > cap) return "האזור גדול מדי ($total אריחים, מקסימום $cap) — הקטן את האזור או את טווח הזום"
        downloading.set(true); cancel.set(false)
        val jobs = ArrayList<Triple<Int, Int, Int>>()
        for (z in zMin..zMax) {
            val (x0, y0) = tileXY(b[2], b[1], z); val (x1, y1) = tileXY(b[0], b[3], z)
            for (x in x0..x1) for (y in y0..y1) jobs.add(Triple(z, x, y))
        }
        val threads = if (kind != Kind.DEM) 2 else 6          // be polite to the public OSM servers
        val pool = Executors.newFixedThreadPool(threads)
        val done = AtomicInteger(0); val failed = AtomicInteger(0)
        Thread {
            val futures = jobs.map { (z, x, y) ->
                pool.submit(Runnable {
                    if (cancel.get()) return@Runnable
                    val f = fileFor(kind, "$z/$x/$y.png")
                    if (!(f.exists() && f.length() > 0)) {
                        if (fetch(urlFor(kind, z, x, y), f) == Fetch.FAILED) failed.incrementAndGet()
                        if (kind != Kind.DEM) try { Thread.sleep(150) } catch (_: InterruptedException) {}
                    }
                    val d = done.incrementAndGet()
                    if (d % 20 == 0) onProgress(d.toLong(), total, failed.get().toLong(), false)
                })
            }
            futures.forEach { try { it.get() } catch (_: Exception) {} }
            pool.shutdown()
            if (kind != Kind.DEM) trimOsm()
            downloading.set(false)
            onProgress(done.get().toLong(), total, failed.get().toLong(), true)
        }.start()
        return ""
    }
}
